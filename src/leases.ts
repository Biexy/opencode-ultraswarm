import { isDisallowedMergePath as badM, normalizeRelPath as nRp } from "./security.ts"
import type { SwarmStore } from "./store.ts"
import type { LeaseMode, LeaseRecord, WorkspaceMode } from "./types.ts"

type S = string; type N = number; type B = boolean; type SS = SwarmStore; type RS = readonly S[]
export type ReleaseReason = "done" | "kill" | "session.deleted" | "merge" | "explicit"
export interface LeaseConflict { path: S; worker: S; holder: S; mode: LeaseMode; expiresAt: N }
export type AcquireResult = { ok: true; leases: LeaseRecord[] } | { ok: false; reason: S; conflict?: LeaseConflict }
export type AccessResult = { ok: true; path: S } | { ok: false; reason: S; conflict?: LeaseConflict }
type WO = { swarmId: S; holder?: S; worker?: S; repoRoot: S; now?: N }

const SEN = "\x01scoped", G_RE = /[*?[]/, SW = "swarm_id", NP = "norm_path", L = "FROM leases", W = `WHERE ${SW}=?`, NQ = `${NP}!=?`
const LV = (a: S) => `EXISTS (SELECT 1 FROM workers w WHERE w.${SW}=${a}.${SW} AND w.name=${a}.holder AND w.state IN ('queued','working','waiting','paused'))`
const P_Q = `DELETE ${L} ${W} AND ${NQ} AND expires_at<=? AND NOT (workspace='worktree' AND mode='write') AND NOT ${LV("leases")}`
const A_Q = `SELECT * ${L} l ${W} AND (l.${NP}=? OR l.expires_at>? OR (l.workspace='worktree' AND l.mode='write') OR ${LV("l")})`
const U_Q = `INSERT INTO leases VALUES (?,?,?,?,?,?,?) ON CONFLICT(${SW},${NP},holder) DO UPDATE SET mode=excluded.mode,workspace=excluded.workspace,expires_at=excluded.expires_at`
const no = (reason: S, conflict?: LeaseConflict) => ({ ok: false as const, reason, ...(conflict ? { conflict } : {}) })
const exT = (t: N, n: N) => n + Math.max(1e3, Math.trunc(t))

const pOv = (a: S, b: S) => a === b || !a || !b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
const nT = (raw: S, rt: S, gl = true) => {
  if (typeof raw !== "string" || !raw.trim()) return null
  const s = raw.trim(); if (gl && G_RE.test(s)) return null
  const r = nRp(s, rt); return r === null ? null : r.replace(/\/+$/, "")
}
const fC = (rs: any[], n: S, w: S, m: LeaseMode) => {
  for (const r of rs) { const p = r.norm_path; if (p !== SEN && r.holder !== w && (m !== "read" || r.mode === "write") && pOv(n, p)) return { path: p, worker: r.holder, holder: r.holder, mode: r.mode, expiresAt: r.expires_at } }
  return null
}
const pruneExpiredLeases = (s: SS, id: S, now = Date.now()) => s.run(P_Q, id, SEN, now).changes
const acquireLeases = (s: SS, o: WO & { paths: RS; mode?: LeaseMode; workspace?: WorkspaceMode; ttlMs: N }): AcquireResult => {
  const { swarmId: id, repoRoot: rt } = o, w = o.worker ?? o.holder ?? ""; if (!w) return no("holder required")
  const m = o.mode ?? "write", ws = o.workspace ?? "inherit", now = o.now ?? Date.now(), exp = exT(o.ttlMs, now), ns: S[] = [], sn = new Set<S>()
  for (const raw of o.paths) { const n = nT(raw, rt); if (n === null) return no(`bad path: ${raw}`); if (!sn.has(n)) { sn.add(n); ns.push(n) } }
  return !ns.length ? { ok: true, leases: [] } : s.tx(() => {
    s.run(P_Q, id, SEN, now); const act = s.all<any>(`SELECT * ${L} ${W}`, id)
    for (const n of ns) { const c = fC(act, n, w, m); if (c) return no(`conflict ${n || "."}: ${c.worker}`, c) }
    const out: LeaseRecord[] = ns.map((n) => (s.run(U_Q, id, n, m, w, ws, exp, now), { swarmId: id, path: n, worker: w, mode: m, workspace: ws, grantedAt: now, expiresAt: exp }))
    s.run("INSERT OR IGNORE INTO leases VALUES (?,?,'read',?,'inherit',?,?)", id, SEN, w, 864e13, now)
    return { ok: true, leases: out }
  })
}
const heartbeatLeases = (s: SS, id: S, w: S, ttl: N, now = Date.now()) =>
  s.run(`UPDATE leases SET expires_at=? ${W} AND holder=? AND ${NQ}`, exT(ttl, now), id, w, SEN).changes
const releaseLeases = (s: SS, id: S, w: S, rsn: ReleaseReason, o?: { repoRoot?: S; paths?: RS }) => {
  if (rsn === "kill" && !o?.paths?.length) return s.run(`DELETE ${L} ${W} AND holder=?`, id, w).changes
  const b = `DELETE ${L} ${W} AND holder=? AND ${NQ}${rsn === "done" || rsn === "session.deleted" ? " AND (mode='read' OR workspace='inherit')" : ""}`
  return o?.paths?.length && o.repoRoot ? s.tx(() => {
    let t = 0; for (const x of o.paths!) { const n = nT(x, o.repoRoot!); if (n !== null) t += s.run(`${b} AND ${NP}=?`, id, w, SEN, n).changes }; return t
  }) : s.run(b, id, w, SEN).changes
}
const lsL = (s: SS, id: S, o?: { worker?: S; holder?: S; mode?: LeaseMode; now?: N }): LeaseRecord[] => {
  const w = o?.worker ?? o?.holder, ts = o?.now ?? Date.now()
  return (w ? s.all<any>(`${A_Q} AND l.holder=?`, id, SEN, ts, w) : s.all<any>(A_Q, id, SEN, ts))
    .filter((r: any) => r.norm_path !== SEN && (!o?.mode || r.mode === o.mode))
    .map((r: any) => ({ swarmId: r.swarm_id, path: r.norm_path, worker: r.holder, mode: r.mode, workspace: r.workspace, grantedAt: r.created_at, expiresAt: r.expires_at }))
}
const listHolderWritePaths = (s: SS, id: S, w: S, now = Date.now()) => lsL(s, id, { worker: w, mode: "write", now }).map((l) => l.path)
const checkFileAccess = (s: SS, o: WO & { targetPath: S; mode: LeaseMode; readOnly?: B; requireOwnLease?: B; scopedWrites?: B }): AccessResult => {
  const w = o.worker ?? o.holder ?? ""; if (o.readOnly && o.mode === "write") return no("read-only")
  const n = nT(o.targetPath, o.repoRoot, false); if (n === null) return no(`bad path: ${o.targetPath}`)
  if (o.mode === "write" && badM(n)) return no(`forbidden: ${n}`)
  const act = s.all<any>(A_Q, o.swarmId, SEN, o.now ?? Date.now()), c = fC(act, n, w, o.mode)
  if (c) return no(`conflict ${n || "."}: ${c.worker}`, c)
  if (o.mode === "write") {
    const oa = act.filter((r: any) => r.holder === w)
    const ok = oa.some((r: any) => r.norm_path !== SEN && r.mode === "write" && (!r.norm_path || n === r.norm_path || n.startsWith(`${r.norm_path}/`)))
    if ((o.requireOwnLease ?? (!!o.scopedWrites || oa.length > 0)) && !ok) return no(`outside leases: ${n || "."}`)
  }
  return { ok: true, path: n }
}
export { pOv as pathsOverlap, lsL as listLeases, pruneExpiredLeases, acquireLeases, heartbeatLeases, releaseLeases, listHolderWritePaths, checkFileAccess }
