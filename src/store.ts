import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

export type SqlParam = string | number | bigint | Uint8Array | boolean | null | undefined; export type SqliteDriver = "bun:sqlite" | "node:sqlite"
export interface OpenStoreOptions { dataDir?: string }; export interface SqlRunResult { changes: number; lastInsertRowid: number }
export interface SqlStatement {
  run(...params: SqlParam[]): SqlRunResult; get<T = Record<string, unknown>>(...params: SqlParam[]): T | null; all<T = Record<string, unknown>>(...params: SqlParam[]): T[]
}
export interface SqlDb {
  exec(sql: string): void; prepare(sql: string): SqlStatement
  transaction<T>(fn: () => T): T; tx<T>(fn: () => T): T; close(): void
}
interface RawStmt {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]; finalize?: () => void
}
interface RawDb { exec(sql: string): void; prepare(sql: string): RawStmt; close(throwOnError?: boolean): void }
type RawDbCtor = new (filename: string) => RawDb

const MAX_CACHED_STMTS = 128, CONN_PRAGMAS = "PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;", READ_SQL_RE = /^\s*(SELECT|EXPLAIN)\b/i
export const SCHEMA_VERSION = 4
export const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
export interface PruneResult { ids: string[]; refs: Array<{ repoRoot: string; refName: string }> }
const V3_SQL = [
  "CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, label TEXT, reason TEXT NOT NULL, head_sha TEXT, ref_name TEXT, state_json TEXT NOT NULL, created_at INTEGER NOT NULL);",
  "CREATE INDEX IF NOT EXISTS idx_checkpoints_swarm ON checkpoints(swarm_id, created_at);",
]
export const SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', repo_root TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', seq_head INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, max_minutes INTEGER NOT NULL DEFAULT 45, max_tokens INTEGER NOT NULL DEFAULT 2000000, max_cost_usd REAL, tokens_used INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, budget_warned INTEGER NOT NULL DEFAULT 0, spawns_this_turn INTEGER NOT NULL DEFAULT 0, coord_read_seq INTEGER NOT NULL DEFAULT 0, pause_reason TEXT, paused_at INTEGER);",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_swarms_active_coord ON swarms(coordinator_session_id) WHERE status IN ('active','paused');",
  "CREATE INDEX IF NOT EXISTS idx_swarms_status ON swarms(status, updated_at);",
  "CREATE INDEX IF NOT EXISTS idx_swarms_repo ON swarms(repo_root);",
  "CREATE TABLE IF NOT EXISTS workers (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, name TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL DEFAULT '', model TEXT, variant TEXT, workspace TEXT NOT NULL DEFAULT 'inherit', worktree_path TEXT, branch TEXT, base_ref TEXT, state TEXT NOT NULL DEFAULT 'working', read_only INTEGER NOT NULL DEFAULT 0, wait_since INTEGER NOT NULL DEFAULT 0, mentions_only INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL, nudge_count INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, fallback_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, merged_at INTEGER, merged_commit TEXT, merged_branch_sha TEXT, pause_reason TEXT, PRIMARY KEY (swarm_id, name));",
  "CREATE INDEX IF NOT EXISTS idx_workers_state ON workers(swarm_id, state);",
  "CREATE TABLE IF NOT EXISTS messages (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, body TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', spool_path TEXT, sha256 TEXT, byte_len INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (swarm_id, seq));",
  "CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages(swarm_id, kind, seq);",
  "CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(swarm_id, sender, seq);",
  "CREATE TABLE IF NOT EXISTS message_mentions (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (swarm_id, target, seq), FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE);",
  "CREATE TABLE IF NOT EXISTS leases (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, norm_path TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT 'inherit', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, norm_path, holder));",
  "CREATE INDEX IF NOT EXISTS idx_leases_holder ON leases(swarm_id, holder);",
  "CREATE INDEX IF NOT EXISTS idx_leases_exp ON leases(swarm_id, expires_at);",
  "CREATE TABLE IF NOT EXISTS barriers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, waiter TEXT NOT NULL, wait_for_json TEXT NOT NULL, notify TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, fired_at INTEGER, after_seq INTEGER NOT NULL DEFAULT 0);",
  "CREATE INDEX IF NOT EXISTS idx_barriers_open ON barriers(swarm_id, status);",
  ...V3_SQL,
  `PRAGMA user_version = ${SCHEMA_VERSION};`,
].join("\n")

type ColSpec = readonly [string, string, string]
const V2_COLUMNS: readonly ColSpec[] = [
  ["workers", "merged_at", "INTEGER"], ["workers", "merged_commit", "TEXT"], ["workers", "merged_branch_sha", "TEXT"],
  ["barriers", "after_seq", "INTEGER NOT NULL DEFAULT 0"], ["swarms", "coord_read_seq", "INTEGER NOT NULL DEFAULT 0"],
]
const V4_COLUMNS: readonly ColSpec[] = [["workers", "pause_reason", "TEXT"], ["swarms", "pause_reason", "TEXT"], ["swarms", "paused_at", "INTEGER"]]

let cachedDriver: { Ctor: RawDbCtor; name: SqliteDriver } | null = null
function loadSqliteDriver(): { Ctor: RawDbCtor; name: SqliteDriver } {
  if (cachedDriver) return cachedDriver
  const req = createRequire(import.meta.url)
  let bunErr = ""
  if ((process.versions as Record<string, string | undefined>).bun) {
    try { const mod = req("bun:sqlite") as { Database?: RawDbCtor }; if (typeof mod?.Database === "function") return (cachedDriver = { Ctor: mod.Database, name: "bun:sqlite" }) }
    catch (err) { bunErr = err instanceof Error ? err.message : String(err) }
  }
  const [maj, min] = (process.versions.node ?? "0.0").split(".").map((n) => Number.parseInt(n, 10) || 0)
  if (maj < 22 || (maj === 22 && min < 13)) throw new Error(`opencode-ultraswarm: needs Bun (bun:sqlite) or Node >=22.13; got Node ${process.versions.node}`)
  try { const mod = req("node:sqlite") as { DatabaseSync?: RawDbCtor }; if (typeof mod?.DatabaseSync === "function") return (cachedDriver = { Ctor: mod.DatabaseSync, name: "node:sqlite" }); throw new Error("missing DatabaseSync export") }
  catch (err) { throw new Error(`opencode-ultraswarm: no SQLite driver (bun: ${bunErr}; node: ${err instanceof Error ? err.message : String(err)})`) }
}

export function chmodSafe(target: string, mode: number): void { if (process.platform === "win32") return; try { fs.chmodSync(target, mode) } catch {} }
export function ensurePrivateDir(dir: string): void { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSafe(dir, 0o700) }
const hasNonEmptyWal = (dbPath: string): boolean => { try { return fs.statSync(`${dbPath}-wal`).size > 0 } catch { return false } }
const oneShotGet = (raw: RawDb, sql: string): unknown => { const s = raw.prepare(sql); try { return s.get() } finally { s.finalize?.() } }
const oneShotAll = (raw: RawDb, sql: string): unknown[] => { const s = raw.prepare(sql); try { return s.all() } finally { s.finalize?.() } }
const readUserVersion = (raw: RawDb): number =>
  Number((oneShotGet(raw, "PRAGMA user_version") as { user_version?: number | bigint } | null)?.user_version ?? 0)
const bind = (params: SqlParam[]): unknown[] => params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p))
const normRow = <T>(r: unknown): T => (r && typeof r === "object" && Object.getPrototypeOf(r) === null ? { ...(r as Record<string, unknown>) } : r) as T
const normGet = <T>(r: unknown): T | null => (r === null || r === undefined ? null : normRow<T>(r))
const normRun = (r: { changes: number | bigint; lastInsertRowid: number | bigint }): SqlRunResult => ({ changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) })

export class SwarmStore implements SqlDb {
  readonly driver: SqliteDriver; readonly dbPath: string; readonly dataDir: string
  private readonly raw: RawDb; private readonly isMemory: boolean
  private readonly stmts = new Map<string, RawStmt>()
  private _refCount = 1; private _closed = false; private txDepth = 0; private dirty: boolean; private walReady: boolean

  constructor(raw: RawDb, driver: SqliteDriver, dbPath: string, dataDir: string, dirty = false, walReady = false) {
    this.raw = raw; this.driver = driver; this.dbPath = dbPath; this.dataDir = dataDir; this.isMemory = dbPath === ":memory:"; this.dirty = dirty; this.walReady = this.isMemory || walReady
  }
  get refCount(): number { return this._refCount }
  get closed(): boolean { return this._closed }
  private assertOpen(): void { if (this._closed) throw new Error("SwarmStore is closed") }
  private rawStmt(sql: string): RawStmt {
    this.assertOpen()
    let s = this.stmts.get(sql)
    if (s) return s
    if (this.stmts.size >= MAX_CACHED_STMTS) {
      const oldest = this.stmts.keys().next().value
      if (oldest !== undefined) { try { this.stmts.get(oldest)?.finalize?.() } catch {}; this.stmts.delete(oldest) }
    }
    s = this.raw.prepare(sql); this.stmts.set(sql, s); return s
  }
  private ensureWal(): void { if (!this.walReady && this.txDepth === 0) { this.raw.exec("PRAGMA journal_mode=WAL;"); chmodSafe(`${this.dbPath}-wal`, 0o600); chmodSafe(`${this.dbPath}-shm`, 0o600); this.walReady = true } }
  private markWrite(sql?: string): void { if (!sql || !READ_SQL_RE.test(sql)) { this.ensureWal(); this.dirty = true } }
  prepare(sql: string): SqlStatement {
    return {
      run: (...p) => { this.markWrite(); return normRun(this.rawStmt(sql).run(...bind(p))) },
      get: <T = Record<string, unknown>>(...p: SqlParam[]) => { this.markWrite(sql); return normGet<T>(this.rawStmt(sql).get(...bind(p))) },
      all: <T = Record<string, unknown>>(...p: SqlParam[]) => { this.markWrite(sql); return this.rawStmt(sql).all(...bind(p)).map((r) => normRow<T>(r)) },
    }
  }
  exec(sql: string): void { this.assertOpen(); this.markWrite(sql); this.raw.exec(sql) }
  run(sql: string, ...params: SqlParam[]): SqlRunResult { this.markWrite(); return normRun(this.rawStmt(sql).run(...bind(params))) }
  get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | null { this.markWrite(sql); return normGet<T>(this.rawStmt(sql).get(...bind(params))) }
  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] { this.markWrite(sql); return this.rawStmt(sql).all(...bind(params)).map((r) => normRow<T>(r)) }
  transaction<T>(fn: () => T): T {
    this.assertOpen(); const d = this.txDepth; if (d === 0) this.ensureWal()
    this.raw.exec(d === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT sp_${d}`)
    this.txDepth = d + 1
    try { const out = fn(); this.raw.exec(d === 0 ? "COMMIT" : `RELEASE SAVEPOINT sp_${d}`); return out }
    catch (err) { try { this.raw.exec(d === 0 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT sp_${d}; RELEASE SAVEPOINT sp_${d}`) } catch {}; throw err }
    finally { this.txDepth = d }
  }
  tx<T>(fn: () => T): T { return this.transaction(fn) }
  retain(): this { this.assertOpen(); this._refCount += 1; return this }
  release(): boolean {
    if (this._closed || (this._refCount = Math.max(0, this._refCount - 1)) > 0) return false
    for (const s of this.stmts.values()) { try { s.finalize?.() } catch {} }
    this.stmts.clear()
    if (!this.isMemory && (this.dirty || hasNonEmptyWal(this.dbPath))) {
      try { this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);"); if (!oneShotGet(this.raw, "SELECT 1 FROM swarms WHERE status IN ('active','paused') LIMIT 1")) this.raw.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE;") } catch {}
    }
    if (this.driver === "bun:sqlite") this.raw.close(false); else this.raw.close()
    this._closed = true; return true
  }
  close(): void { this.release() }
  forceClose(): void { if (!this._closed) { this._refCount = 1; this.release() } }
}

function migrate(raw: RawDb): void {
  raw.exec("PRAGMA journal_mode=WAL;")
  raw.exec("BEGIN IMMEDIATE;")
  try {
    const cur = readUserVersion(raw)
    if (cur > SCHEMA_VERSION) {
      throw new Error(`opencode-ultraswarm: unsupported DB schema version ${cur} (max ${SCHEMA_VERSION})`)
    }
    const seen = new Map<string, Set<string>>(), add = (cs: readonly ColSpec[]) => {
      for (const [t, c, d] of cs) {
        let s = seen.get(t); if (!s) seen.set(t, s = new Set(oneShotAll(raw, `PRAGMA table_info(${t})`).map((r) => String((r as { name?: unknown })?.name ?? ""))))
        if (!s.has(c)) { raw.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d};`); s.add(c) }
      }
    }
    if (cur < 2) add(V2_COLUMNS)
    if (cur < 3) for (const sql of V3_SQL) raw.exec(sql)
    if (cur < 4) add(V4_COLUMNS)
    if (cur < SCHEMA_VERSION) raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
    raw.exec("COMMIT;")
  } catch (err) {
    try { raw.exec("ROLLBACK;") } catch {}
    throw err
  }
}

export function openStore(dbPath: string, opts?: OpenStoreOptions): SwarmStore {
  const isMem = dbPath === ":memory:", resolved = isMem ? ":memory:" : path.resolve(dbPath)
  const dataDir = opts?.dataDir !== undefined ? (opts.dataDir ? path.resolve(opts.dataDir) : "") : (isMem ? "" : path.dirname(resolved))
  const existed = !isMem && fs.existsSync(resolved)
  if (!isMem && !existed) ensurePrivateDir(path.dirname(resolved))
  if (dataDir && dataDir !== path.dirname(resolved)) ensurePrivateDir(dataDir)
  const { Ctor, name } = loadSqliteDriver(), raw = new Ctor(resolved)
  try {
    if (!isMem) chmodSafe(resolved, 0o600)
    raw.exec(CONN_PRAGMAS)
    const ver = readUserVersion(raw)
    if (ver < 0 || ver > SCHEMA_VERSION) {
      throw new Error(`opencode-ultraswarm: unsupported DB schema version ${ver} (max ${SCHEMA_VERSION})`)
    }
    let mutated = false
    if (ver === 0) {
      raw.exec("PRAGMA journal_mode=WAL;")
      raw.exec(SCHEMA_SQL)
      mutated = true
    } else if (ver < SCHEMA_VERSION) {
      migrate(raw)
      mutated = true
    }
    if (!isMem && (mutated || !existed)) { chmodSafe(`${resolved}-wal`, 0o600); chmodSafe(`${resolved}-shm`, 0o600) }
    return new SwarmStore(raw, name, resolved, dataDir, mutated, mutated)
  } catch (err) { try { name === "bun:sqlite" ? raw.close(false) : raw.close() } catch {}; throw err }
}

export const capSet = (s: Set<string>, k: string, max = 128): void => { if (!s.has(k) && s.size >= max) s.delete(s.keys().next().value!); s.add(k) }
export const shiftSwarmClock = (s: SwarmStore, id: string, dt: number, ts: number): void => {
  const d = Math.floor(dt); if (d <= 0) return
  const m = (k: string) => `${k}=MIN(?,${k}+?)`
  s.run(`UPDATE swarms SET ${m("created_at")},${m("updated_at")} WHERE id=?`, ts, d, ts, d, id)
  s.run(`UPDATE workers SET ${m("last_activity_at")} WHERE swarm_id=? AND state='working'`, ts, d, id)
  s.run("UPDATE leases SET expires_at=expires_at+? WHERE swarm_id=?", d, id)
  s.run(`UPDATE barriers SET ${m("created_at")} WHERE swarm_id=? AND status='open'`, ts, d, id)
}

export const pruneFinishedSwarms = (store: SwarmStore, keep = 25): PruneResult => {
  const rows = store.all<{ id: string; repo_root: string }>("SELECT id, repo_root FROM swarms WHERE status = 'stopped' ORDER BY updated_at DESC LIMIT -1 OFFSET ?", Math.max(0, Math.floor(keep)))
  if (!rows.length) return { ids: [], refs: [] }
  const ids = rows.map((r) => r.id), refs: Array<{ repoRoot: string; refName: string }> = []
  store.tx(() => {
    for (const r of rows) {
      for (const c of store.all<{ ref_name: string | null }>("SELECT ref_name FROM checkpoints WHERE swarm_id = ? AND ref_name IS NOT NULL", r.id)) {
        if (c.ref_name) refs.push({ repoRoot: r.repo_root, refName: c.ref_name })
      }
      store.run("DELETE FROM checkpoints WHERE swarm_id = ?", r.id)
      store.run("DELETE FROM swarms WHERE id = ? AND status = 'stopped'", r.id)
    }
  })
  if (store.dataDir) for (const id of ids) if (SAFE_ID_RE.test(id)) { try { fs.rmSync(path.join(store.dataDir, "posts", id), { recursive: true, force: true }) } catch {} }
  return { ids, refs }
}
