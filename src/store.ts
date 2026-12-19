import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { hardenWinDir } from "./security.ts"

type S = string; type N = number; type B = boolean; type A = any; type Rec = Record<S, unknown>; type Tx = <T>(f: () => T) => T
export type SqlParam = S | N | bigint | Uint8Array | B | null | undefined; export type SqliteDriver = "bun:sqlite" | "node:sqlite"
export interface OpenStoreOptions { dataDir?: S; onCorrupt?: (p: S) => void }
export interface CloseStoreOptions { foreignLocks?: B }
export interface SqlRunResult { changes: N; lastInsertRowid: N }
export interface SqlStatement { run(...p: SP[]): SqlRunResult; get<T = Rec>(...p: SP[]): T | null; all<T = Rec>(...p: SP[]): T[] }
export interface SqlDb { exec(s: S): void; prepare(s: S): SqlStatement; transaction: Tx; tx: Tx; close(o?: C): void }
export interface DbHealth { quickCheck: S; fkViolations: N; indexesOk: B; bytes: { db: N; wal: N } }
export interface PruneResult { ids: S[]; refs: { repoRoot: S; refName: S }[] }
type SP = SqlParam; type O = OpenStoreOptions; type C = CloseStoreOptions; type SS = SwarmStore

const pR = path.resolve, pD = path.dirname, ex = fs.existsSync, rm = fs.rmSync, SV = 4, SI = /^[a-z0-9_-]{1,64}$/i
const P = (s: S) => `PRAGMA ${s}`, IDX = (n: S, b: S) => `CREATE INDEX IF NOT EXISTS idx_${n} ON ${b};`
const PRAG = "busy_timeout=5000,synchronous=NORMAL,foreign_keys=ON,wal_autocheckpoint=1000,journal_size_limit=16777216,temp_store=MEMORY".split(",").map((x) => `${P(x)};`).join("")
const RD_RE = /^\s*(?:SELECT|EXPLAIN|PRAGMA\s+(?:[a-z_]+\s*(?:;|$)|(?:table_info|index_list|quick_check|foreign_key_check)\b))/i
const DY_RE = /^\s*EXPLAIN\b|\bIN\s*\(\s*\?(?:\s*,\s*\?){2,}\s*\)/i
const TB = (n: S, b: S) => `CREATE TABLE IF NOT EXISTS ${n}(${b});`, PK = " PRIMARY KEY", SW = "swarm_id", CA = "created_at", UA = "updated_at"
const T = " TEXT", I = " INTEGER", N0 = " NOT NULL", D = `${N0} DEFAULT `, TN = `${T}${N0}`, IN = `${I}${N0}`, Z = `${I}${D}0`, TD = (v: S) => `${T}${D}'${v}'`
const FK = `${SW}${TN} REFERENCES swarms(id) ON DELETE CASCADE`
const V3 = [TB("checkpoints", `id${T}${PK},${FK},label${T},reason${TN},head_sha${T},ref_name${T},state_json${TN},${CA}${IN}`), IDX("checkpoints_swarm", `checkpoints(${SW},${CA})`)].join("\n")
const V4: [S, S][] = [
  ["mm_swarm_seq", `message_mentions(${SW},seq)`], ["workers_created", `workers(${SW},${CA})`],
  ["messages_done", `messages(${SW},sender,seq) WHERE kind='done'`], ["barriers_open_ts", `barriers(${SW},status,${CA},waiter)`],
]
const V4I = V4.map(([n, b]) => IDX(n, b)).join("\n")
export const SCHEMA_SQL = [
  TB("swarms", `id${T}${PK},title${TD("")},repo_root${TN},coordinator_session_id${TN},status${TD("active")},seq_head${Z},${CA}${IN},${UA}${IN},` +
    `max_minutes${I}${D}45,max_tokens${I}${D}2000000,max_cost_usd REAL,tokens_used${Z},turns_used${Z},cost_usd REAL${D}0,budget_warned${Z},` +
    `spawns_this_turn${Z},coord_read_seq${Z},pause_reason${T},paused_at${I}`),
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_swarms_active_coord ON swarms(coordinator_session_id) WHERE status IN ('active','paused');",
  IDX("swarms_status", `swarms(status,${UA})`), IDX("swarms_repo", "swarms(repo_root)"),
  TB("workers", `${FK},name${TN},session_id${TN} UNIQUE,agent${TD("")},model${T},variant${T},workspace${TD("inherit")},worktree_path${T},branch${T},` +
    `base_ref${T},state${TD("working")},read_only${Z},wait_since${Z},mentions_only${I}${D}1,dirty${Z},last_read_seq${Z},last_activity_at${IN},` +
    `nudge_count${Z},turns_used${Z},fallback_index${Z},${CA}${IN},${UA}${IN},merged_at${I},merged_commit${T},merged_branch_sha${T},pause_reason${T},${PK}(${SW},name)`),
  IDX("workers_state", `workers(${SW},state)`),
  TB("messages", `${FK},seq${IN},ts${IN},sender${TN},kind${TN},mentions_json${TD("[]")},reply_to${I},body${TN},summary${TD("")},spool_path${T},sha256${T},byte_len${Z},${PK}(${SW},seq)`),
  IDX("messages_kind", `messages(${SW},kind,seq)`), IDX("messages_sender", `messages(${SW},sender,seq)`),
  TB("message_mentions", `${SW}${TN},seq${IN},target${TN},${PK}(${SW},target,seq),FOREIGN KEY(${SW},seq) REFERENCES messages(${SW},seq) ON DELETE CASCADE`),
  TB("leases", `${FK},norm_path${TN},mode${TN},holder${TN},workspace${TD("inherit")},expires_at${IN},${CA}${IN},${PK}(${SW},norm_path,holder)`),
  IDX("leases_holder", `leases(${SW},holder)`), IDX("leases_exp", `leases(${SW},expires_at)`),
  TB("barriers", `id${T}${PK},${FK},waiter${TN},wait_for_json${TN},notify${T},status${TD("open")},${CA}${IN},fired_at${I},after_seq${Z}`),
  IDX("barriers_open", `barriers(${SW},status)`), V3, V4I, `${P(`user_version=${SV}`)};`,
].join("\n")

let drv: { C: new (f: S) => A; n: SqliteDriver } | null = null
const eM = (e: A) => String(e?.message ?? e)
function lDrv() {
  if (drv) return drv
  const req = createRequire(import.meta.url), pv: A = process.versions; let bE = ""
  if (pv.bun) {
    try { const C = req("bun:sqlite")?.Database; if (typeof C === "function") return (drv = { C, n: "bun:sqlite" }) }
    catch (e) { bE = eM(e) }
  }
  const [mj, mn] = String(pv.node ?? "0.0").split(".").map((x) => parseInt(x, 10) || 0)
  if (mj < 22 || (mj === 22 && mn < 13)) throw new Error(`needs Bun or Node >=22.13 (${pv.node})`)
  try { const C = req("node:sqlite")?.DatabaseSync; if (typeof C === "function") return (drv = { C, n: "node:sqlite" }); throw new Error("no DatabaseSync") }
  catch (e) { throw new Error(`no SQLite (${bE}; ${eM(e)})`) }
}

const chS = (p: S, m: N) => { if (process.platform !== "win32") try { fs.chmodSync(p, m) } catch {} }
const eD = (d: S) => { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); chS(d, 0o700); hardenWinDir(d) }
const ch6 = (p: S) => chS(p, 0o600), chW = (p: S) => { ch6(`${p}-wal`); ch6(`${p}-shm`) }, sz = (p: S) => { try { return fs.statSync(p).size } catch { return 0 } }
const os = (r: A, q: S, a?: 1): A => { const s = r.prepare(q); try { return a ? s.all() : s.get() } finally { s.finalize?.() } }
const rdV = (r: A) => Number(os(r, P("user_version"))?.user_version ?? 0)
const bd = (ps: SP[]) => ps.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p))
const nR = <T>(r: unknown) => (r && typeof r === "object" && !Object.getPrototypeOf(r) ? { ...r } : r) as T
const cR = (r: A, d: SqliteDriver) => (d === "bun:sqlite" ? r.close(false) : r.close())
const isCor = (e: A, w: B) => {
  if (!e || typeof e !== "object") return false
  const ec = Number(e.errcode ?? e.errno)
  return ec === 11 || ec === 26 || (ec === 10 && w) || /SQLITE_(?:CORRUPT|NOTADB)|not a database|malformed/i.test(`${e.code ?? ""} ${e.message ?? ""}`)
}
function qDb(p: S) {
  const t = `${Date.now()}`, dst = `${p}.corrupt.${t}`
  for (const s of [p, `${p}-wal`, `${p}-shm`]) {
    if (!ex(s)) continue
    const d = `${s}.corrupt.${t}`
    try { fs.renameSync(s, d) } catch { try { fs.copyFileSync(s, d) } catch {}; try { rm(s, { force: true }) } catch {} }
  }
  return dst
}
const vOk = (v: N) => { if (v > SV) throw new Error(`DB schema version ${v} > ${SV}; upgrade opencode-ultraswarm`); if (v < 0) throw new Error(`invalid DB schema version ${v}`) }
function inTx(r: A, m: B, fn: () => void) {
  if (!m) r.exec(P("journal_mode=WAL"))
  r.exec("BEGIN IMMEDIATE;"); try { fn(); r.exec("COMMIT;") } catch (e) { try { r.exec("ROLLBACK;") } catch {}; throw e }
}

export class SwarmStore implements SqlDb {
  readonly driver: SqliteDriver; readonly dbPath: S; readonly dataDir: S
  private r: A; private m: B; private sm = new Map<S, A>()
  private rc = 1; private cl = false; private td = 0; private d: B; private w: B
  constructor(r: A, driver: SqliteDriver, dbPath: S, dataDir: S, d = false, w = false) {
    this.r = r; this.driver = driver; this.dbPath = dbPath; this.dataDir = dataDir; this.m = dbPath === ":memory:"; this.d = d; this.w = this.m || w
  }
  get refCount() { return this.rc }
  get closed() { return this.cl }
  private ok() { if (this.cl) throw new Error("SwarmStore is closed") }
  private ws<T>(q: S, fn: (s: A) => T): T {
    this.ok(); const { r, sm } = this
    if (DY_RE.test(q)) { const s = r.prepare(q); try { return fn(s) } finally { try { s.finalize?.() } catch {} } }
    let s = sm.get(q)
    if (!s) {
      if (sm.size >= 128) { const k = sm.keys().next().value; if (k !== undefined) { try { sm.get(k)?.finalize?.() } catch {}; sm.delete(k) } }
      s = r.prepare(q); sm.set(q, s)
    }
    return fn(s)
  }
  private eW() { if (!this.w && !this.td) { this.r.exec(P("journal_mode=WAL")); chW(this.dbPath); this.w = true } }
  private mw(q?: S) { if (!q || !RD_RE.test(q)) { this.eW(); this.d = true } }
  prepare(q: S): SqlStatement { return { run: (...p) => this.run(q, ...p), get: <T = Rec>(...p: SP[]) => this.get<T>(q, ...p), all: <T = Rec>(...p: SP[]) => this.all<T>(q, ...p) } }
  exec(q: S) { this.ok(); this.mw(q); this.r.exec(q) }
  run(q: S, ...p: SP[]): SqlRunResult { this.mw(); const x = this.ws(q, (s) => s.run(...bd(p))); return { changes: Number(x.changes), lastInsertRowid: Number(x.lastInsertRowid) } }
  get<T = Rec>(q: S, ...p: SP[]) { this.mw(q); const x = this.ws(q, (s) => s.get(...bd(p))); return x == null ? null : nR<T>(x) }
  all<T = Rec>(q: S, ...p: SP[]) { this.mw(q); return this.ws(q, (s) => s.all(...bd(p))).map((x: unknown) => nR<T>(x)) }
  transaction<T>(fn: () => T): T {
    this.ok(); const d = this.td, r = this.r, sp = `SAVEPOINT sp_${d}`; if (!d) this.eW()
    r.exec(d ? sp : "BEGIN IMMEDIATE"); this.td = d + 1
    try { const out = fn(); if (out instanceof Promise) throw new Error("tx must be sync"); r.exec(d ? `RELEASE ${sp}` : "COMMIT"); return out }
    catch (e) { try { r.exec(d ? `ROLLBACK TO ${sp};RELEASE ${sp}` : "ROLLBACK") } catch {}; throw e }
    finally { this.td = d }
  }
  tx<T>(fn: () => T) { return this.transaction(fn) }
  retain() { this.ok(); this.rc++; return this }
  release(o?: C) {
    if (this.cl || (this.rc = Math.max(0, this.rc - 1)) > 0) return false
    const { r, sm } = this
    for (const s of sm.values()) try { s.finalize?.() } catch {}
    sm.clear()
    if (!this.m && !o?.foreignLocks && (this.d || sz(`${this.dbPath}-wal`) > 0)) {
      try { r.exec(`${P("busy_timeout=0")};${P("wal_checkpoint(TRUNCATE)")};`); if (!os(r, "SELECT 1 FROM swarms WHERE status IN ('active','paused') LIMIT 1")) r.exec(P("journal_mode=DELETE")) } catch {}
    }
    try { cR(r, this.driver) } finally { this.cl = true }
    return true
  }
  close(o?: C) { this.release(o) }
  forceClose(o?: C) { if (!this.cl) { this.rc = 1; this.release(o) } }
}

function mig(r: A, m: B) {
  inTx(r, m, () => {
    const cur = rdV(r), w = "workers", sw = "swarms", sn = new Map<S, Set<S>>(); vOk(cur)
    const add = (cs: [S, S, S][]) => {
      for (const [t, c, d] of cs) {
        let s = sn.get(t); if (!s) sn.set(t, s = new Set(os(r, P(`table_info(${t})`), 1).map((x: A) => String(x?.name ?? ""))))
        if (!s.has(c)) { r.exec(`ALTER TABLE ${t} ADD COLUMN ${c}${d};`); s.add(c) }
      }
    }
    if (cur < 2) add([[w, "merged_at", I], [w, "merged_commit", T], [w, "merged_branch_sha", T], ["barriers", "after_seq", Z], [sw, "coord_read_seq", Z]])
    if (cur < 3) r.exec(V3)
    if (cur < 4) add([[w, "pause_reason", T], [sw, "pause_reason", T], [sw, "paused_at", I]])
    r.exec(V4I)
    if (cur < SV) r.exec(P(`user_version=${SV}`))
  })
}
function oInt(dbPath: S, o: O | undefined, ret: B): SS {
  const m = dbPath === ":memory:", res = m ? ":memory:" : pR(dbPath), dd = o?.dataDir != null ? (o.dataDir && pR(o.dataDir)) : m ? "" : pD(res), e0 = !m && ex(res)
  if (!m && !e0) eD(pD(res))
  if (dd && dd !== pD(res)) eD(dd)
  const { C, n } = lDrv(); let r: A = null
  try {
    const db = new C(res); r = db; if (!m) ch6(res); db.exec(PRAG)
    if (e0 && !m) {
      const qr = os(db, P("quick_check(1)")), qc = qr ? String(Object.values(qr)[0] ?? "") : ""
      if (qc.toLowerCase() !== "ok") throw Object.assign(new Error(`SQLITE_CORRUPT: ${qc}`), { errcode: 11 })
    }
    const v = rdV(db); vOk(v); let mut = false
    if (!v) { inTx(db, m, () => { if (!rdV(db)) db.exec(SCHEMA_SQL) }); mut = true }
    else if (v < SV) { mig(db, m); mut = true }
    else if (!os(db, "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_barriers_open_ts'")) { inTx(db, m, () => db.exec(V4I)); mut = true }
    if (!m && (mut || !e0)) chW(res)
    return new SwarmStore(db, n, res, dd, mut, mut)
  } catch (e) {
    if (r) try { cR(r, n) } catch {}
    if (!ret && !m && isCor(e, sz(`${res}-wal`) > 0)) { const q = qDb(res); try { o?.onCorrupt?.(q) } catch {}; return oInt(dbPath, o, true) }
    throw e
  }
}

export const openStore = (dbPath: S, o?: O) => oInt(dbPath, o, false)
export function checkDbHealth(s: SS): DbHealth {
  let q = "error", f = 0, ok = false; const ns = V4.map(([n]) => `idx_${n}`)
  try { const r = s.get(P("quick_check(1)")); q = r ? String(Object.values(r)[0] ?? "error") : "error" } catch {}
  try { f = s.all(P("foreign_key_check")).length } catch { f = -1 }
  try { ok = s.all(`SELECT name FROM sqlite_master WHERE type='index' AND name IN (${ns.map(() => "?").join(",")})`, ...ns).length === ns.length } catch {}
  return { quickCheck: q, fkViolations: f, indexesOk: ok, bytes: s.dbPath === ":memory:" ? { db: 0, wal: 0 } : { db: sz(s.dbPath), wal: sz(`${s.dbPath}-wal`) } }
}
export const capSet = (s: Set<S>, k: S, max = 128) => { if (!s.has(k) && s.size >= max) s.delete(s.keys().next().value!); s.add(k) }
export const shiftSwarmClock = (s: SS, id: S, dt: N, ts: N) => {
  const d = Math.floor(dt); if (d <= 0) return
  const m = (k: S) => `${k}=MIN(?,${k}+?)`, u = (t: S, c: S, w: S, ...a: SP[]) => s.run(`UPDATE ${t} SET ${c} WHERE ${w}`, ...a)
  u("swarms", `${m(CA)},${m(UA)}`, "id=?", ts, d, ts, d, id)
  u("workers", m("last_activity_at"), `${SW}=? AND state='working'`, ts, d, id)
  u("leases", "expires_at=expires_at+?", `${SW}=? AND norm_path!=?`, d, id, "\0scoped")
  u("barriers", m(CA), `${SW}=? AND status='open'`, ts, d, id)
}
export function pruneFinishedSwarms(s: SS, keep = 25): PruneResult {
  const rs = s.all<A>(`SELECT id,repo_root FROM swarms WHERE status='stopped' ORDER BY ${UA} DESC LIMIT -1 OFFSET ?`, Math.max(0, Math.floor(keep)))
  if (!rs.length) return { ids: [], refs: [] }
  const ids: S[] = rs.map((r) => r.id), refs: PruneResult["refs"] = []
  for (const r of rs) s.tx(() => {
    for (const c of s.all<A>(`SELECT ref_name FROM checkpoints WHERE ${SW}=? AND ref_name IS NOT NULL`, r.id)) if (c.ref_name) refs.push({ repoRoot: r.repo_root, refName: c.ref_name })
    for (const t of ["message_mentions", "checkpoints"]) s.run(`DELETE FROM ${t} WHERE ${SW}=?`, r.id)
    s.run("DELETE FROM swarms WHERE id=? AND status='stopped'", r.id)
  })
  if (s.dataDir) for (const id of ids) if (SI.test(id)) try { rm(path.join(s.dataDir, "posts", id), { recursive: true, force: true }) } catch {}
  return { ids, refs }
}
export { SV as SCHEMA_VERSION, SI as SAFE_ID_RE, chS as chmodSafe, eD as ensurePrivateDir }
