import { normalizeRelPath } from "./security.ts"
import type { SwarmStore } from "./store.ts"
import type { LeaseMode, LeaseRecord, WorkspaceMode } from "./types.ts"

export type ReleaseReason = "done" | "kill" | "session.deleted" | "merge" | "explicit"
export interface LeaseConflict { path: string; worker: string; holder: string; mode: LeaseMode; expiresAt: number }
export type AcquireResult = { ok: true; leases: LeaseRecord[] } | { ok: false; reason: string; conflict?: LeaseConflict }
export type AccessResult = { ok: true; path: string } | { ok: false; reason: string; conflict?: LeaseConflict }
interface LeaseRow { swarm_id: string; norm_path: string; mode: LeaseMode; holder: string; workspace: WorkspaceMode; expires_at: number; created_at: number }

const PRUNE_SQL = `DELETE FROM leases WHERE swarm_id = ? AND expires_at <= ? AND NOT (workspace = 'worktree' AND mode = 'write') AND NOT EXISTS (SELECT 1 FROM workers w WHERE w.swarm_id = leases.swarm_id AND w.name = leases.holder AND w.state IN ('working','paused'))`
const ACTIVE_SQL = `SELECT l.swarm_id, l.norm_path, l.mode, l.holder, l.workspace, l.expires_at, l.created_at FROM leases l WHERE l.swarm_id = ? AND (l.expires_at > ? OR (l.workspace = 'worktree' AND l.mode = 'write') OR EXISTS (SELECT 1 FROM workers w WHERE w.swarm_id = l.swarm_id AND w.name = l.holder AND w.state IN ('working','paused')))`
const ALL_SQL = `SELECT swarm_id, norm_path, mode, holder, workspace, expires_at, created_at FROM leases WHERE swarm_id = ?`
const UPSERT_SQL = `INSERT INTO leases (swarm_id, norm_path, mode, holder, workspace, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(swarm_id, norm_path, holder) DO UPDATE SET mode = excluded.mode, workspace = excluded.workspace, expires_at = excluded.expires_at`
const DEL_ALL = `DELETE FROM leases WHERE swarm_id = ? AND holder = ?`
const DEL_SOFT = `DELETE FROM leases WHERE swarm_id = ? AND holder = ? AND (mode = 'read' OR workspace = 'inherit')`

const toRecord = (r: LeaseRow): LeaseRecord => ({ swarmId: r.swarm_id, path: r.norm_path, worker: r.holder, mode: r.mode, workspace: r.workspace, grantedAt: r.created_at, expiresAt: r.expires_at })
export const pathsOverlap = (a: string, b: string): boolean => a === b || a === "" || b === "" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
const covers = (leasePath: string, targetPath: string): boolean => leasePath === "" || targetPath === leasePath || targetPath.startsWith(`${leasePath}/`)
function normLeaseTarget(raw: string, repoRoot: string): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null
  const rel = normalizeRelPath(raw.trim(), repoRoot)
  return rel === null ? null : rel.replace(/\/+$/, "")
}
function findConflict(rows: LeaseRow[], norm: string, worker: string, mode: LeaseMode): LeaseConflict | null {
  for (const r of rows) {
    if (r.holder === worker || (mode === "read" && r.mode !== "write")) continue
    if (pathsOverlap(norm, r.norm_path)) return { path: r.norm_path, worker: r.holder, holder: r.holder, mode: r.mode, expiresAt: r.expires_at }
  }
  return null
}
export function pruneExpiredLeases(store: SwarmStore, swarmId: string, now = Date.now()): number {
  return store.run(PRUNE_SQL, swarmId, now).changes
}
export function acquireLeases(store: SwarmStore, opts: {
  swarmId: string; holder?: string; worker?: string; repoRoot: string; paths: readonly string[]; mode?: LeaseMode; workspace?: WorkspaceMode; ttlMs: number; now?: number
}): AcquireResult {
  const worker = opts.worker ?? opts.holder ?? ""
  if (!worker) return { ok: false, reason: "lease worker/holder is required" }
  const mode: LeaseMode = opts.mode ?? "write", workspace: WorkspaceMode = opts.workspace ?? "inherit"
  const now = opts.now ?? Date.now(), expiresAt = now + Math.max(1_000, Math.trunc(opts.ttlMs))
  const normalized: string[] = [], seen = new Set<string>()
  for (const raw of opts.paths) {
    const n = normLeaseTarget(raw, opts.repoRoot)
    if (n === null) return { ok: false, reason: `invalid or escaped lease path: ${raw}` }
    if (!seen.has(n)) { seen.add(n); normalized.push(n) }
  }
  if (!normalized.length) return { ok: true, leases: [] }
  return store.transaction(() => {
    store.run(PRUNE_SQL, opts.swarmId, now)
    const active = store.all<LeaseRow>(ALL_SQL, opts.swarmId)
    for (const n of normalized) {
      const c = findConflict(active, n, worker, mode)
      if (c) return { ok: false, reason: `lease conflict on ${n || "."}: held (${c.mode}) by ${c.worker} on ${c.path || "."}`, conflict: c }
    }
    const granted: LeaseRecord[] = []
    for (const n of normalized) {
      store.run(UPSERT_SQL, opts.swarmId, n, mode, worker, workspace, expiresAt, now)
      granted.push({ swarmId: opts.swarmId, path: n, worker, mode, workspace, grantedAt: now, expiresAt })
    }
    return { ok: true, leases: granted }
  })
}
export function heartbeatLeases(store: SwarmStore, swarmId: string, worker: string, ttlMs: number, now = Date.now()): number {
  return store.run(`UPDATE leases SET expires_at = ? WHERE swarm_id = ? AND holder = ?`, now + Math.max(1_000, Math.trunc(ttlMs)), swarmId, worker).changes
}
export function releaseLeases(store: SwarmStore, swarmId: string, worker: string, reason: ReleaseReason, opts?: { repoRoot?: string; paths?: readonly string[] }): number {
  const keepWt = reason === "done" || reason === "session.deleted"
  if (opts?.paths?.length && opts.repoRoot) {
    const sql = `${keepWt ? DEL_SOFT : DEL_ALL} AND norm_path = ?`
    return store.transaction(() => {
      let total = 0
      for (const raw of opts.paths as readonly string[]) {
        const n = normLeaseTarget(raw, opts.repoRoot as string)
        if (n !== null) total += store.run(sql, swarmId, worker, n).changes
      }
      return total
    })
  }
  return store.run(keepWt ? DEL_SOFT : DEL_ALL, swarmId, worker).changes
}
export function listLeases(store: SwarmStore, swarmId: string, opts?: { worker?: string; holder?: string; mode?: LeaseMode; now?: number }): LeaseRecord[] {
  const who = opts?.worker ?? opts?.holder
  return store.all<LeaseRow>(ACTIVE_SQL, swarmId, opts?.now ?? Date.now())
    .filter((r) => (!who || r.holder === who) && (!opts?.mode || r.mode === opts.mode))
    .map(toRecord)
}
export const listHolderWritePaths = (store: SwarmStore, swarmId: string, worker: string, now = Date.now()): string[] =>
  listLeases(store, swarmId, { worker, mode: "write", now }).map((l) => l.path)
export function checkFileAccess(store: SwarmStore, opts: {
  swarmId: string; worker?: string; holder?: string; repoRoot: string; targetPath: string; mode: LeaseMode; readOnly?: boolean; requireOwnLease?: boolean; now?: number
}): AccessResult {
  const worker = opts.worker ?? opts.holder ?? ""
  if (opts.readOnly && opts.mode === "write") return { ok: false, reason: "read-only worker cannot write files" }
  const norm = normLeaseTarget(opts.targetPath, opts.repoRoot)
  if (norm === null) return { ok: false, reason: `path escapes repo root or uses disallowed syntax: ${opts.targetPath}` }
  const active = store.all<LeaseRow>(ACTIVE_SQL, opts.swarmId, opts.now ?? Date.now())
  const conflict = findConflict(active, norm, worker, opts.mode)
  if (conflict) return { ok: false, reason: `lease conflict on ${norm || "."}: held (${conflict.mode}) by ${conflict.worker}`, conflict }
  if (opts.mode === "write") {
    const own = active.filter((r) => r.holder === worker && r.mode === "write")
    if ((opts.requireOwnLease ?? own.length > 0) && !own.some((r) => covers(r.norm_path, norm))) {
      return { ok: false, reason: `path is outside ${worker}'s write leases: ${norm || "."}` }
    }
  }
  return { ok: true, path: norm }
}
