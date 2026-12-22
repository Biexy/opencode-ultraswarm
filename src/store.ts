import { createRequire } from "node:module"
import { fs, hardenWinDir, path } from "./security.ts"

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

const pR = path.resolve, pD = path.dirname, ex = fs.existsSync, rm = fs.rmSync, SV = 6, SI = /^[a-z0-9_-]{1,64}$/i
const P = (s: S) => `PRAGMA ${s}`, IDX = (n: S, b: S) => `CREATE INDEX IF NOT EXISTS idx_${n} ON ${b};`, W_TR = P("wal_checkpoint(TRUNCATE)")
const SM_I = "SELECT 1 FROM sqlite_master WHERE type='index' AND name"
const PRAG = "busy_timeout=5000,synchronous=NORMAL,foreign_keys=ON,wal_autocheckpoint=1000,journal_size_limit=16777216,temp_store=MEMORY".split(",").map((x) => `${P(x)};`).join("")
const RD_RE = /^\s*(?:SELECT|EXPLAIN|PRAGMA\s+(?:[a-z_]+\s*(?:;|$)|(?:table_info|index_list|quick_check|foreign_key_check)\b))/i
const DY_RE = /^\s*EXPLAIN\b|\bIN\s*\(\s*\?(?:\s*,\s*\?){4,}\s*\)/i
const TB = (n: S, b: S) => `CREATE TABLE IF NOT EXISTS ${n}(${b});`, PK = " PRIMARY KEY", SW = "swarm_id", CA = "created_at", UA = "updated_at"
const T = " TEXT", I = " INTEGER", N0 = " NOT NULL", D = `${N0} DEFAULT `, TN = `${T}${N0}`, IN = `${I}${N0}`, Z = `${I}${D}0`, TD = (v: S) => `${T}${D}'${v}'`
const FK = `${SW}${TN} REFERENCES swarms(id) ON DELETE CASCADE`
const V3 = [TB("checkpoints", `id${T}${PK},${FK},label${T},reason${TN},head_sha${T},ref_name${T},state_json${TN},${CA}${IN}`), IDX("checkpoints_swarm", `checkpoints(${SW},${CA})`)].join("\n")
const V4: [S, S][] = [
  ["mm_swarm_seq", `message_mentions(${SW},seq)`], ["workers_created", `workers(${SW},${CA})`],
  ["messages_done", `messages(${SW},sender,seq) WHERE kind='done'`], ["barriers_open_ts", `barriers(${SW},status,${CA},waiter)`],
  ["workers_sched", `workers(${SW},state,${CA},dirty)`],
]
const V4I = V4.map(([n, b]) => IDX(n, b)).join("\n")
export const SCHEMA_SQL = [
  TB("swarms", `id${T}${PK},title${TD("")},repo_root${TN},coordinator_session_id${TN},status${TD("active")},seq_head${Z},${CA}${IN},${UA}${IN},` +
    `max_minutes${I}${D}45,max_tokens${I}${D}2000000,max_cost_usd REAL,tokens_used${Z},turns_used${Z},cost_usd REAL${D}0,budget_warned${Z},` +
    `spawns_this_turn${Z},coord_read_seq${Z},pause_reason${T},paused_at${I},plan_json${T},post_compact${Z}`),
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_swarms_active_coord ON swarms(coordinator_session_id) WHERE status IN ('active','paused');",
  IDX("swarms_status", `swarms(status,${UA})`), IDX("swarms_repo", "swarms(repo_root)"),
  TB("workers", `${FK},name${TN},session_id${TN} UNIQUE,agent${TD("")},model${T},variant${T},workspace${TD("inherit")},worktree_path${T},branch${T},` +
    `base_ref${T},state${TD("working")},read_only${Z},wait_since${Z},mentions_only${I}${D}1,dirty${Z},last_read_seq${Z},last_activity_at${IN},` +
    `nudge_count${Z},turns_used${Z},fallback_index${Z},${CA}${IN},${UA}${IN},merged_at${I},merged_commit${T},merged_branch_sha${T},pause_reason${T},deps_json${T},role_label${T},queue_json${T},${PK}(${SW},name)`),
  TB("messages", `${FK},seq${IN},ts${IN},sender${TN},kind${TN},mentions_json${TD("[]")},reply_to${I},body${TN},summary${TD("")},spool_path${T},sha256${T},byte_len${Z},${PK}(${SW},seq)`),
  IDX("messages_kind", `messages(${SW},kind,seq)`), IDX("messages_sender", `messages(${SW},sender,seq)`),
  TB("message_mentions", `${SW}${TN},seq${IN},target${TN},${PK}(${SW},target,seq),FOREIGN KEY(${SW},seq) REFERENCES messages(${SW},seq) ON DELETE CASCADE`),
  TB("leases", `${FK},norm_path${TN},mode${TN},holder${TN},workspace${TD("inherit")},expires_at${IN},${CA}${IN},${PK}(${SW},norm_path,holder)`),
  IDX("leases_holder", `leases(${SW},holder)`), IDX("leases_exp", `leases(${SW},expires_at)`),
  TB("barriers", `id${T}${PK},${FK},waiter${TN},wait_for_json${TN},notify${T},status${TD("open")},${CA}${IN},fired_at${I},after_seq${Z}`),
  V3, V4I, `${P(`user_version=${SV}`)};`,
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

const r = (f: () => void) => { try { f() } catch {} }
const chS = (p: S, m: N) => { if (process.platform !== "win32") r(() => fs.chmodSync(p, m)) }
const eD = (d: S) => { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); chS(d, 0o700); hardenWinDir(d) }
const ch6 = (p: S) => chS(p, 0o600), chW = (p: S) => { ch6(`${p}-wal`); ch6(`${p}-shm`) }, sz = (p: S) => { try { return fs.statSync(p).size } catch { return 0 } }
const os = (d: A, q: S, a?: 1): A => { const s = d.prepare(q); try { return a ? s.all() : s.get() } finally { s.finalize?.() } }
const rdV = (d: A) => Number(os(d, P("user_version"))?.user_version ?? 0)
const bd = (ps: SP[]) => ps.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p))
const nR = <T>(x: unknown) => (x && typeof x === "object" && !Object.getPrototypeOf(x) ? { ...x } : x) as T
const cR = (d: A, n: SqliteDriver) => (n === "bun:sqlite" ? d.close(false) : d.close())
const isCor = (e: A, w: B) => {
  if (!e || typeof e !== "object") return false
  const ec = Number(e.errcode ?? e.errno)
  return ec === 11 || ec === 26 || (ec === 10 && w) || /SQLITE_(?:CORRUPT|NOTADB)|not a database|malformed/i.test(`${e.code ?? ""} ${e.message ?? ""}`)
}
const qDb = (p: S) => {
  const t = `${Date.now()}`, dst = `${p}.corrupt.${t}`
  for (const s of [p, `${p}-wal`, `${p}-shm`]) if (ex(s)) {
    const d = `${s}.corrupt.${t}`
    try { fs.renameSync(s, d) } catch { r(() => fs.copyFileSync(s, d)); r(() => rm(s, { force: true })) }
  }
  return dst
}
const vOk = (v: N) => { if (v > SV) throw new Error(`DB schema version ${v} > ${SV}; upgrade opencode-ultraswarm`); if (v < 0) throw new Error(`invalid DB schema version ${v}`) }
const inTx = (d: A, m: B, fn: () => void) => {
  if (!m) d.exec(P("journal_mode=WAL"))
  d.exec("BEGIN IMMEDIATE;"); try { fn(); d.exec("COMMIT;") } catch (e) { r(() => d.exec("ROLLBACK;")); throw e }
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
    this.ok(); const { r: d, sm } = this
    if (DY_RE.test(q)) { const s = d.prepare(q); try { return fn(s) } finally { r(() => s.finalize?.()) } }
    let s = sm.get(q)
    if (!s) {
      if (sm.size >= 128) { const k = sm.keys().next().value; if (k !== undefined) { r(() => sm.get(k)?.finalize?.()); sm.delete(k) } }
      sm.set(q, s = d.prepare(q))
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
    this.ok(); const d = this.td, db = this.r, sp = `SAVEPOINT sp_${d}`; if (!d) this.eW()
    db.exec(d ? sp : "BEGIN IMMEDIATE"); this.td = d + 1
    try { const out = fn(); if (out instanceof Promise) throw new Error("tx must be sync"); db.exec(d ? `RELEASE ${sp}` : "COMMIT"); return out }
    catch (e) { r(() => db.exec(d ? `ROLLBACK TO ${sp};RELEASE ${sp}` : "ROLLBACK")); throw e }
    finally { this.td = d }
  }
  tx<T>(fn: () => T) { return this.transaction(fn) }
  retain() { this.ok(); this.rc++; return this }
  release(o?: C) {
    if (this.cl || (this.rc = Math.max(0, this.rc - 1)) > 0) return false
    const { r: db, sm, dbPath: f } = this
    for (const s of sm.values()) r(() => s.finalize?.())
    sm.clear()
    if (!this.m && !o?.foreignLocks && (this.d || sz(`${f}-wal`) > 0))
      r(() => { db.exec(`${P("busy_timeout=0")};${W_TR};`); if (!os(db, "SELECT 1 FROM swarms WHERE status IN ('active','paused') LIMIT 1")) db.exec(P("journal_mode=DELETE")) })
    try { cR(db, this.driver) } finally { this.cl = true }
    return true
  }
  close(o?: C) { this.release(o) }
  forceClose(o?: C) { if (!this.cl) { this.rc = 1; this.release(o) } }
}

const mig = (db: A, m: B) => inTx(db, m, () => {
  const cur = rdV(db), w = "workers", sw = "swarms", sn = new Map<S, Set<S>>(); vOk(cur)
  const add = (cs: [S, S, S][]) => {
    for (const [t, c, d] of cs) {
      let s = sn.get(t); if (!s) sn.set(t, s = new Set(os(db, P(`table_info(${t})`), 1).map((x: A) => String(x?.name ?? ""))))
      if (!s.has(c)) { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}${d};`); s.add(c) }
    }
  }
  if (cur < 2) add([[w, "merged_at", I], [w, "merged_commit", T], [w, "merged_branch_sha", T], ["barriers", "after_seq", Z], [sw, "coord_read_seq", Z]])
  if (cur < 3) db.exec(V3)
  if (cur < 4) add([[w, "pause_reason", T], [sw, "pause_reason", T], [sw, "paused_at", I]])
  if (cur < 5) add([[sw, "plan_json", T], [w, "deps_json", T]])
  if (cur < 6) add([[sw, "post_compact", Z], [w, "role_label", T], [w, "queue_json", T]])
  db.exec(V4I); if (cur < SV) db.exec(P(`user_version=${SV}`))
})
const oInt = (p: S, o: O | undefined, ret: B): SS => {
  const m = p === ":memory:", f = m ? ":memory:" : pR(p), dd = o?.dataDir != null ? (o.dataDir && pR(o.dataDir)) : m ? "" : pD(f), e0 = !m && ex(f)
  if (!m && !e0) eD(pD(f)); if (dd && dd !== pD(f)) eD(dd)
  const { C, n } = lDrv(); let d0: A = null
  try {
    const db = d0 = new C(f); if (!m) ch6(f); db.exec(PRAG)
    if (e0 && !m) {
      const qr = os(db, P("quick_check(1)")), qc = qr ? String(Object.values(qr)[0] ?? "") : ""
      if (qc.toLowerCase() !== "ok") throw Object.assign(new Error(`SQLITE_CORRUPT: ${qc}`), { errcode: 11 })
    }
    const v = rdV(db); vOk(v); let mut = false
    if (!v) { inTx(db, m, () => { if (!rdV(db)) db.exec(SCHEMA_SQL) }); mut = true }
    else if (v < SV) {
      if (!m && ex(f)) {
        let busy = 0
        for (let i = 0; i < 2; i++) {
          const ck = os(db, W_TR)
          busy = Number(ck?.busy ?? (ck ? Object.values(ck)[0] : 0))
          if (!busy) break
          if (i === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
        }
        if (busy) throw new Error(`DB_MIGRATE_ERR: WAL busy during v${v}->v${SV} backup; close other opencode-ultraswarm processes and retry`)
        const b = `${f}.bak.v${v}`; fs.copyFileSync(f, b); ch6(b); hardenWinDir(pD(b))
      }
      mig(db, m); mut = true
    } else if (!os(db, `${SM_I}='idx_workers_sched'`)) { inTx(db, m, () => db.exec(V4I)); mut = true }
    if (!m && (mut || !e0)) chW(f)
    return new SwarmStore(db, n, f, dd, mut, mut)
  } catch (e) {
    if (d0) r(() => cR(d0, n))
    if (!ret && !m && isCor(e, sz(`${f}-wal`) > 0)) { const q = qDb(f); r(() => o?.onCorrupt?.(q)); return oInt(p, o, true) }
    throw e
  }
}

const openStore = (dbPath: S, o?: O) => oInt(dbPath, o, false)
const checkDbHealth = (s: SS): DbHealth => {
  let q = "error", f = 0, ok = false; const ns = V4.map(([n]) => `idx_${n}`)
  r(() => { const x = s.get(P("quick_check(1)")); q = x ? String(Object.values(x)[0] ?? "error") : "error" })
  try { f = s.all(P("foreign_key_check")).length } catch { f = -1 }
  r(() => { ok = s.all(`${SM_I} IN (${"?,".repeat(ns.length).slice(0, -1)})`, ...ns).length === ns.length })
  return { quickCheck: q, fkViolations: f, indexesOk: ok, bytes: s.dbPath === ":memory:" ? { db: 0, wal: 0 } : { db: sz(s.dbPath), wal: sz(`${s.dbPath}-wal`) } }
}
const up = (s: SS, t: S, c: S, w: S, ...a: SP[]) => s.run(`UPDATE ${t} SET ${c} WHERE ${w}`, ...a)
const capSet = (s: Set<S>, k: S, max = 128) => { if (!s.has(k) && s.size >= max) s.delete(s.keys().next().value!); s.add(k) }
const shiftSwarmClock = (s: SS, id: S, dt: N, ts: N) => {
  const d = Math.floor(dt); if (d <= 0) return
  const m = (k: S) => `${k}=MIN(?,${k}+?)`
  up(s, "swarms", `${m(CA)},${m(UA)}`, "id=?", ts, d, ts, d, id)
  up(s, "workers", m("last_activity_at"), `${SW}=? AND state='working'`, ts, d, id)
  up(s, "leases", "expires_at=expires_at+?", `${SW}=? AND norm_path!=?`, d, id, "\x01scoped")
  up(s, "barriers", m(CA), `${SW}=? AND status='open'`, ts, d, id)
}
const pruneFinishedSwarms = (s: SS, keep = 25): PruneResult => {
  const ps = s.all<A>(`SELECT id FROM swarms WHERE status='paused' AND COALESCE(paused_at,${UA}) BETWEEN 1 AND ?`, Date.now() - 864e5)
  for (const p of ps) s.tx(() => {
    up(s, "swarms", "status='stopped',pause_reason=COALESCE(pause_reason,'archived')", "id=?", p.id)
    up(s, "workers", "state='stopped',queue_json=NULL", `${SW}=? AND state NOT IN ('stopped','killed')`, p.id)
    up(s, "barriers", "status='cancelled'", `${SW}=? AND status IN ('open','parked')`, p.id)
  })
  const rs = s.all<A>(`SELECT id,repo_root FROM swarms WHERE status='stopped' ORDER BY ${UA} DESC LIMIT -1 OFFSET ?`, Math.max(0, Math.floor(keep)))
  if (!rs.length) return { ids: [], refs: [] }
  const ids: S[] = rs.map((x: A) => x.id), refs: PruneResult["refs"] = []
  for (const x of rs) s.tx(() => {
    for (const c of s.all<A>(`SELECT ref_name FROM checkpoints WHERE ${SW}=? AND ref_name IS NOT NULL`, x.id)) if (c.ref_name) refs.push({ repoRoot: x.repo_root, refName: c.ref_name })
    for (const t of ["message_mentions", "checkpoints"]) s.run(`DELETE FROM ${t} WHERE ${SW}=?`, x.id)
    s.run("DELETE FROM swarms WHERE id=? AND status='stopped'", x.id)
  })
  if (s.dataDir) for (const id of ids) if (SI.test(id)) r(() => rm(path.join(s.dataDir, "posts", id), { recursive: true, force: true }))
  return { ids, refs }
}
export { SV as SCHEMA_VERSION, SI as SAFE_ID_RE, chS as chmodSafe, eD as ensurePrivateDir, openStore, checkDbHealth, capSet, shiftSwarmClock, pruneFinishedSwarms }
