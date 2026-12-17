import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { postMessage, readBoard, type BoardReadItem, type ReadBoardResult } from "./board.ts"
import { formatWakeupDelta, formatWorkerInitPrompt } from "./charter.ts"
import { redactUiToken } from "./commands.ts"
import { acquireLeases, heartbeatLeases, listHolderWritePaths, listLeases, pathsOverlap, pruneExpiredLeases, releaseLeases } from "./leases.ts"
import { inferMessageKind, mentionKeysFor, parseMentions } from "./mentions.ts"
import { checkPolicyCanSpawn, isSessionHalted, notifyPolicySpawn } from "./policy.ts"
import { assertValidWorkerName, normalizeRelPath, redactSecrets } from "./security.ts"
import { capSet, pruneFinishedSwarms, shiftSwarmClock, type SwarmStore } from "./store.ts"
import type {
  BarrierRecord, CallerContext, CheckpointRecord, LeaseMode, LeaseRecord, MergeMode, MessageKind, ModelRef,
  SessionBinding, SwarmConfig, SwarmRecord, SwarmStatus, V2Context, WorkerRecord, WorkerState, WorkspaceMode,
} from "./types.ts"
import {
  CKPT_ID_RE, ckptRefName, gitBaseRestoreCheck, gitCommitSha, gitHasCommit, gitRepointBranch, gitResetHard, gitUpdateRef,
  inspectWorktree, mergeWorktree, removeWorktree, resolveWorkspace, tryGitHead, type MergeResult, type WorkspaceInfo,
} from "./worktree.ts"

const MAX_C = 8, MAX_S = 8, MAX_T = 6, CAP = 128, CKPT_CAP = 16, C = "coordinator", W = "worktree", WK = "worker"
const SW_ERR = "no active swarm for caller session", ALR_M = "already merged", WK_ROW = "swarm_id=? AND name=?"
const S_W = "working", S_I = "waiting", S_S = "stopped", S_K = "killed", S_P = "paused", K_B = "blocker", S_A = "active"
const BR_OPEN = "FROM barriers WHERE swarm_id=? AND status='open'"
const BR_CAN = "UPDATE barriers SET status='cancelled',fired_at=? WHERE "
const SW_SEL = "SELECT * FROM swarms WHERE ", WK_SEL = "SELECT * FROM workers WHERE "
const TTL_B = 900_000, TTL_R = 60_000, V_TTL = 300_000, IDLE_MS = 120_000, BE = "billing_exhausted", RL = "rate_limited", NO = "network_offline" as const, RS = "restarted", DL = "deleted", CF = "coordinator_failed"
const WSM = "wait_since=MAX(wait_since,last_read_seq)"
const NF: CtrlResult = { ok: false, reason: "not_found" }, NP: CtrlResult = { ok: false, reason: "noop" }, OK: CtrlResult = { ok: true }
const V_ORD = ["low", "medium", "high", "max"]
const BILL_T = new Set(["go-access", "quota", "budget-limit", "model-budget-limit", "go-limit", "free-limit", "chatgpt-limit", "chatgpt-workspace-limit"])
const CRED_RE = /insufficient[_ -]?(?:balance|credits|funds)|payment required|out of credits/i
const BILL_RE = /insufficient[_ -]?quota|billing|quota[_ -]?exhausted|package has expired|free usage exceeded|"1113"|"130[89]"|"1310"/i
const AUTH_RE = /revoked|invalid.*key|deactivated|subscription[\s\S]{0,40}(?:ended|expired)|workspace.*ended/i
const SHORT_RE = /retry (?:after|in)|per (?:minute|second)|\b[rt]pm\b/i
const NET_RE = /\b(?:E(?:NOTFOUND|AI_AGAIN|PIPE|(?:SOCKET)?TIMEDOUT|CONN(?:RESET|REFUSED|ABORTED)|(?:HOST|NET)UNREACH)|UND_ERR_\w*(?:TIMEOUT|SOCKET)|ERR_SOCKET_CONNECTION_TIMEOUT|FailedToOpenSocket|UnableToConnect)\b|fetch failed|no such host|socket hang up|cannot connect|network(?: is)? (?:unreachable|error|down)|connection ?(?:reset|refused|closed)/i
const RL_RE = /rate[_ -]?limit|too many requests|overloaded|capacity|resource[_ -]?exhausted|\b429\b|\b503\b/i
const SC: Record<string, string> = { working: "W", waiting: "I", paused: "P", stopped: "S" }
const PR_TAG: Record<string, string> = { network_offline: "P:net", restarted: "P:rst", billing_exhausted: "P:bill", rate_limited: "P:rl" }
const H_KILL = "Merge first or retry with force:true.", H_BAR = "Check status; respawn or wait pending."
const H_BRIEF = "Short brief (<40c): add goal, files, no-touch, done."
const M_HINTS: Array<[string, string]> = [
  ["dirty worktree", "Commit/clean worktree, then retry."], ["dirty base", "Commit/stash base edits, then retry."],
  ["unleased", "Revert unleased file or respawn."], ["fast-forward", "Retry merge with mode='squash'."],
]
const sameDir = (a: string, b: string) => { const x = path.resolve(a), y = path.resolve(b); return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y }
const eMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const uid = (p: string) => `${p}_${crypto.randomBytes(6).toString("hex")}`
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
const str = (v: unknown) => (v == null ? null : String(v))
const optN = (v: unknown) => (v == null ? null : +v)
const clamp = (v: number, hi: number) => Math.min(hi, Math.max(0, Math.floor(v)))
const cap = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 3)}...`)
const putCap = <K, V>(m: Map<K, V>, k: K, v: V) => {
  if (!m.has(k) && m.size >= CAP) { const f = m.keys().next().value; if (f !== undefined) m.delete(f) }
  m.set(k, v)
}
const fail = (reason: string, conflicts?: string[]): AddWorkersResult => (conflicts ? { ok: false, reason, conflicts } : { ok: false, reason })
const mkM = (mode: MergeMode, ok: boolean, reason: string, x?: Partial<MergeRes>): MergeRes =>
  ({ ok, mode, clean: ok, merged: false, files: [], violations: [], conflicts: [], reason, ...x })
const mHint = (r: MergeResult) => r.ok ? undefined : r.conflicts.length ? "Resolve conflict or respawn." : M_HINTS.find(([k]) => (r.reason ?? "").includes(k))?.[1]

export interface RuntimeDeps {
  store: SwarmStore; config: SwarmConfig; getCtx: (sid?: string) => V2Context | undefined
  bindSession: (sid: string, b: SessionBinding) => void; unbindSession: (sid: string) => void; getBinding: (sid: string) => SessionBinding | undefined
  getCaller?: (sid: string) => CallerContext | undefined; onModelChanged?: (sid: string, ref: ModelRef) => void
  onSwarmsChanged?: (activeCount: number) => void; onSwarmStopped?: (coordSid: string, reason: string) => void
  emitUi?: (event: string, data: unknown) => void; recovered?: Set<string>; now?: () => number
}
export type ProviderErrorKind = "hard_billing" | "transient_rate_limit" | "network_offline" | "other"
export interface ProviderErrorInfo { kind: ProviderErrorKind; scope: "provider" | "model"; reason: string }
export interface CtrlResult { ok: boolean; reason?: "not_found" | "noop" }
export interface KillAllResult { ok: boolean; killed: string[]; blocked: Array<{ name: string; error: string }> }
export interface RestoreResult { ok: boolean; id?: string; headSha?: string; preRestoreId?: string; repointed?: string[]; failedRepoint?: string[]; error?: string }
export interface AddWorkersInput {
  name: string; brief: string; tasks?: string[]; n?: number; homogeneous?: boolean; agent?: string; model?: string; tier?: string
  variant?: string; workspace?: WorkspaceMode; baseRef?: string; leases?: string[]; readLeases?: string[]; leaseMode?: LeaseMode; readOnly?: boolean; dryRun?: boolean
}
export interface AddWorkersResult { ok: boolean; dryRun?: boolean; workers?: WorkerRecord[]; names?: string[]; workspace?: WorkspaceMode; conflicts?: string[]; reason?: string; hint?: string }
export interface PostResult { message: BoardReadItem; woke: string[]; queued?: string[]; unknown_mentions?: string[]; stripped_all?: boolean; barriersFired: string[]; hint?: string }
export interface WaitInput { since?: number; mentionsOnly?: boolean; waitFor?: string[] }
export interface WaitResult {
  ok?: boolean; parked: boolean; since: number; head: number; nextSince: number; after_seq?: number; messages?: BoardReadItem[]
  barrier_met?: boolean; barrier_broken?: boolean; reason?: string; provider?: string; model?: string
  done?: string[]; pending?: string[]; failed?: string[]; error?: string; hint?: string
}
export interface KillWorkerResult { ok: boolean; killed?: string; error?: string; branch?: string | null; worktreePath?: string | null; dirtyFiles?: string[]; hint?: string }
export interface SwarmStatusSnapshot { swarm: SwarmRecord; head: number; budgetPct: number; workers: WorkerRecord[]; leases: LeaseRecord[]; barriers: BarrierRecord[] }
type MergeRes = MergeResult & { hint?: string }
type Row = Record<string, unknown>
type CW = { since: number; mo: boolean; dirty: boolean }
type WOpts = { fc?: boolean; ap?: boolean }
type Poll = { id: string; head: number; n: number; sig: string }
type ExhEntry = { until: number; reason: string; kind: ProviderErrorKind }
type PauseInfo = { reason: string; provider?: string; model?: string }

const optP = (v: unknown) => (v != null ? { pauseReason: String(v) } : {})
const mapS = (r: Row): SwarmRecord => ({
  id: String(r.id), title: String(r.title ?? ""), repoRoot: String(r.repo_root), coordinatorSessionId: String(r.coordinator_session_id),
  status: r.status as SwarmStatus, coordReadSeq: +(r.coord_read_seq ?? 0), createdAt: +r.created_at!, updatedAt: +r.updated_at!,
  maxMinutes: +r.max_minutes!, maxTokens: +r.max_tokens!, maxCostUsd: optN(r.max_cost_usd),
  tokensUsed: +r.tokens_used!, turnsUsed: +r.turns_used!, costUsd: +r.cost_usd!, budgetWarned: !!r.budget_warned, spawnsThisTurn: +r.spawns_this_turn!,
  ...optP(r.pause_reason), ...(r.paused_at != null ? { pausedAt: +r.paused_at } : {}),
})
const mapW = (r: Row): WorkerRecord => ({
  swarmId: String(r.swarm_id), name: String(r.name), sessionId: String(r.session_id), agent: String(r.agent ?? ""), model: str(r.model), variant: str(r.variant),
  workspace: r.workspace as WorkspaceMode, worktreePath: str(r.worktree_path), branch: str(r.branch), baseRef: str(r.base_ref), state: r.state as WorkerState,
  readOnly: !!r.read_only, mergedAt: optN(r.merged_at), mergedCommit: str(r.merged_commit), mergedBranchSha: str(r.merged_branch_sha),
  waitSince: +r.wait_since!, mentionsOnly: !!r.mentions_only, dirty: !!r.dirty, lastReadSeq: +r.last_read_seq!, lastActivityAt: +r.last_activity_at!,
  nudgeCount: +r.nudge_count!, turnsUsed: +r.turns_used!, fallbackIndex: +r.fallback_index!, createdAt: +r.created_at!, updatedAt: +r.updated_at!, ...optP(r.pause_reason),
})
const mapB = (r: Row): BarrierRecord => ({
  id: String(r.id), swarmId: String(r.swarm_id), waiter: String(r.waiter), waitFor: JSON.parse(String(r.wait_for_json || "[]")),
  notify: str(r.notify), status: r.status as BarrierRecord["status"], afterSeq: +(r.after_seq ?? 0), createdAt: +r.created_at!, firedAt: optN(r.fired_at),
})
const mapC = (r: Row): CheckpointRecord => ({
  id: String(r.id), swarmId: String(r.swarm_id), label: str(r.label), reason: String(r.reason),
  headSha: str(r.head_sha), refName: str(r.ref_name), stateJson: String(r.state_json), createdAt: +r.created_at!,
})

export function parseModelSpec(spec: string, tiers: Record<string, string> = {}, explicitVariant?: string): ModelRef | null {
  const raw = (tiers[spec] ?? spec).trim(), s = raw.indexOf("/")
  if (s <= 0 || s === raw.length - 1) return null
  const providerID = raw.slice(0, s), rest = raw.slice(s + 1), c = rest.indexOf(":")
  const id = c > 0 ? rest.slice(0, c) : rest, variant = explicitVariant ?? (c > 0 ? rest.slice(c + 1) : undefined)
  return variant ? { providerID, id, variant } : { providerID, id }
}

const isRec = (v: unknown): v is Row => Boolean(v && typeof v === "object" && !Array.isArray(v))
const mkKey = (r: ModelRef) => `${r.providerID}/${r.id}`
export async function fetchModelRows(ctx: V2Context | undefined, ms = 2_000): Promise<Row[] | null> {
  const md = ctx?.model; if (typeof md?.list !== "function") return null
  let tm: ReturnType<typeof setTimeout> | undefined
  try {
    const raw = await Promise.race([Promise.resolve(md.list()), new Promise<never>((_, j) => { tm = setTimeout(() => j(0), ms) })])
    return Array.isArray(raw) ? raw : isRec(raw) && Array.isArray(raw.data) ? raw.data : null
  } catch { return null } finally { if (tm) clearTimeout(tm) }
}
export function classifyProviderError(err: unknown): ProviderErrorInfo {
  const e = isRec(err) ? err : {}, da = isRec(e.data) ? e.data : {}, ca = isRec(e.cause) ? e.cause : {}, cc = isRec(ca.cause) ? ca.cause : {}, rp = isRec(e.response) ? e.response : {}
  const t = String(e.type ?? da.type ?? ca.type ?? e.name ?? ""), st = [e.status, e.statusCode, da.status, da.statusCode, ca.status, rp.status].find((v): v is number => typeof v === "number" && Number.isFinite(v)) ?? 0
  let body = ""; if (typeof rp.body === "string") body = rp.body; else if (rp.body != null) try { body = JSON.stringify(rp.body) } catch {}
  const cat = (xs: unknown[]) => xs.filter((x): x is string => typeof x === "string" && !!x).join(" ")
  const code = cat([e.code, da.code, ca.code, cc.code]), msg = typeof err === "string" ? err : cat([e.message, da.message, ca.message, cc.message, e.reason, body])
  const r = t || (st ? `HTTP ${st}` : cap(msg || "provider error", 80)), hb = (s: "provider" | "model"): ProviderErrorInfo => ({ kind: "hard_billing", scope: s, reason: r })
  if (t.startsWith("provider.") && BILL_T.has(t.slice(9))) return hb(t === "provider.model-budget-limit" ? "model" : "provider")
  if (st === 402) return hb("provider")
  if (!(st >= 400 && st < 500 && st !== 408) && (t === "provider.transport" || t === "provider.timeout" || NET_RE.test(`${code} ${msg}`) || ((st === 0 || st === 408) && /timed? ?out/i.test(msg)))) return { kind: NO, scope: "provider", reason: r }
  const ai = /^AI\.Error/i.test(t), auth = AUTH_RE.test(msg), cred = CRED_RE.test(msg), i429 = st === 429 || /\b429\b/.test(msg)
  if ((t === "provider.auth" || st === 401 || st === 403 || ai) && auth) return hb("provider")
  if ((st === 401 || st === 403 || i429 || ai || /\b(?:401|403)\b/.test(msg)) && (cred || BILL_RE.test(msg)) && !(i429 && SHORT_RE.test(msg))) return hb(st === 401 || cred || auth ? "provider" : "model")
  return t === "provider.rate-limit" || st === 429 || st === 503 || RL_RE.test(msg) ? { kind: "transient_rate_limit", scope: "model", reason: r } : { kind: "other", scope: "model", reason: r }
}
const fitV = (from: ModelRef | null, to: ModelRef, vs: Set<string> | null): ModelRef => {
  let v = from && from.providerID !== to.providerID ? to.variant : (to.variant ?? from?.variant)
  if (v && vs !== null && !vs.has(v)) { const oi = V_ORD.indexOf(v); v = undefined; for (let j = oi - 1; j >= 0; j--) if (vs.has(V_ORD[j])) { v = V_ORD[j]; break } }
  return v ? { providerID: to.providerID, id: to.id, variant: v } : { providerID: to.providerID, id: to.id }
}
const refObj = (v: unknown): ModelRef | null => isRec(v) && typeof v.providerID === "string" && typeof v.id === "string" && v.providerID && v.id
  ? (typeof v.variant === "string" && v.variant ? { providerID: v.providerID, id: v.id, variant: v.variant } : { providerID: v.providerID, id: v.id }) : null

export function createRuntime(d: RuntimeDeps) {
  const st = d.store, cfg = d.config
  const busy = new Set<string>(), wkng = new Set<string>(), cDir = new Set<string>(), stl = new Set<string>()
  const cw = new Map<string, CW>(), poll = new Map<string, Poll>(), cmp = new Map<string, 1>(), idle = new Map<string, number>()
  const exh = new Map<string, ExhEntry>(), pRsn = new Map<string, PauseInfo>(), cFb = new Map<string, number>()
  const vCache = new Map<string, Set<string> | null>(), rec = d.recovered ?? new Set<string>()
  let vCacheAt = 0
  const now = () => (d.now ? d.now() : Date.now()), emit = (ev: string, data: unknown) => d.emitUi?.(ev, data), er = (id: string) => emit("roster.updated", { swarmId: id }), es = (x: unknown) => emit("swarm.updated", x)
  const q = <T = Row>(sql: string, ...v: unknown[]) => st.get<T>(sql, ...(v as any))
  const qa = <T = Row>(sql: string, ...v: unknown[]) => st.all<T>(sql, ...(v as any))
  const qr = (sql: string, ...v: unknown[]) => st.run(sql, ...(v as any))
  const reqB = (sid: string) => { const b = d.getBinding(sid); if (!b) throw new Error(SW_ERR); return b }
  const maxC = () => clamp(cfg.max_concurrent, MAX_C) || 1
  const syncN = () => { d.onSwarmsChanged?.(+(q<{ n: number }>("SELECT COUNT(*) AS n FROM swarms WHERE status='active'")?.n ?? 0)) }
  const pm = (id: string, sender: string, kind: MessageKind, mentions: string[], text: string, replyTo: number | null = null, sessionId?: string) =>
    postMessage(st, { swarmId: id, sender, kind, mentions, text, replyTo, sessionId, ...(sessionId ? { redactOptions: { extraPatterns: cfg.redact_patterns } } : {}) })
  const sys = (id: string, text: string, m: string[] = [], k: MessageKind = "system") => pm(id, "system", k, m, text)
  const blk = async (id: string, text: string, note?: string, o?: WOpts) => { sys(id, `@${C} [blocker] ${text}`, [C], K_B); await wake(id, C, note ?? text, { fc: true, ...o }) }
  const us = (id: string, c: string, ...v: unknown[]) => qr(`UPDATE swarms SET ${c},updated_at=? WHERE id=?`, ...v, now(), id)
  const uw = (id: string, nm: string, c: string, ...v: unknown[]) => qr(`UPDATE workers SET ${c},updated_at=? WHERE ${WK_ROW}`, ...v, now(), id, nm)
  const clrM = (id: string, nm: string) => uw(id, nm, "merged_at=NULL,merged_commit=NULL,merged_branch_sha=NULL")
  const clrDl = (id: string) => { stl.delete(`${id}:deadlock`); idle.delete(id) }
  const shift = (id: string, dt: number, ts = now()) => { if (Number.isFinite(dt) && dt > 0) { shiftSwarmClock(st, id, dt, ts); const t = idle.get(id); if (t !== undefined) idle.set(id, Math.min(ts, t + Math.floor(dt))) } }
  const revW = (id: string, nm: string, ts: number, ex = "") => { pRsn.delete(`${id}:${nm}`); stl.delete(`${id}:${nm}`); heartbeatLeases(st, id, nm, cfg.lease_ttl_ms, ts); uw(id, nm, `state='waiting',dirty=1,pause_reason=NULL,${WSM},last_activity_at=?${ex}`, ts) }
  const advC = (id: string, seq: number) => { if (seq > 0) qr("UPDATE swarms SET coord_read_seq=MAX(coord_read_seq,?) WHERE id=?", seq, id) }
  const intr = (sid: string) => d.getCtx(sid)?.session?.interrupt?.({ sessionID: sid, resume: false }).catch(() => {})
  const unread = (id: string, nm: string, since: number, mo: boolean) => readBoard(st, { swarmId: id, since, excludeSender: nm, mentions: mo ? mentionKeysFor(nm) : undefined }).messages
  const hasDone = (id: string, nm: string, a = 0) => Boolean(q("SELECT 1 AS ok FROM messages WHERE swarm_id=? AND sender=? AND kind='done' AND seq>? LIMIT 1", id, nm, a))
  const hasBar = (id: string, wr: string) => Boolean(q(`SELECT 1 AS ok ${BR_OPEN} AND waiter=? LIMIT 1`, id, wr))
  const bars = (id: string) => qa(`SELECT * ${BR_OPEN} ORDER BY created_at ASC`, id).map(mapB)
  const dropSid = (sid: string) => { busy.delete(sid); wkng.delete(sid); poll.delete(sid); cmp.delete(sid) }
  const dirtyC = (id: string, cur?: CW, fc?: boolean) => { if (cur) cur.dirty = true; else if (fc) cDir.add(id) }
  const inF = (sid: string) => busy.has(sid) || wkng.has(sid)
  const insp = (sw: SwarmRecord, w: WorkerRecord, wp: boolean) =>
    inspectWorktree({ repoRoot: sw.repoRoot, dataDir: cfg.data_dir, worktreePath: wp ? w.worktreePath : undefined, branch: w.branch, baseRef: w.baseRef })
  const rmWt = (repo: string | null, wp: string, br: string | null) =>
    removeWorktree({ repoRoot: repo, dataDir: cfg.data_dir, worktreePath: wp, branch: br, deleteBranch: true }).catch(() => ({ removed: false, branchDeleted: false }))
  const wtChk = async (sw: SwarmRecord, w: WorkerRecord) => {
    const info = await insp(sw, w, true)
    return { info, okSha: w.mergedAt != null && w.mergedBranchSha != null && info.branchSha === w.mergedBranchSha, dirty: info.exists && !info.clean }
  }
  const sf = (id: string) => { const r = q(`${SW_SEL}id=?`, id); return r ? { sw: mapS(r), head: +(r.seq_head ?? 0), read: +(r.coord_read_seq ?? 0) } : null }
  const gs = (id: string) => sf(id)?.sw ?? null
  const pmR = (s: string, v?: string) => parseModelSpec(s, cfg.tiers, v)
  const withR = (w: WorkerRecord): WorkerRecord => { const r = pRsn.get(`${w.swarmId}:${w.name}`); return r ? { ...w, pauseReason: r.reason } : w }
  const gw = (id: string, nm: string) => { const r = q(`${WK_SEL}${WK_ROW}`, id, nm); return r ? withR(mapW(r)) : null }
  const lw = (id: string) => qa(`${WK_SEL}swarm_id=? ORDER BY created_at ASC`, id).map((r) => withR(mapW(r)))
  const clrP = (id: string) => { for (const k of [...pRsn.keys()]) if (k.startsWith(`${id}:`)) pRsn.delete(k) }
  const chkE = (k: string) => { const e = exh.get(k); if (!e) return null; if (e.until <= now()) { exh.delete(k); return null }; return e }
  const isE = (s: string) => { const r = pmR(s); return r ? chkE(`${r.providerID}/*`) ?? chkE(mkKey(r)) : chkE(s) }
  const markE = (s: string | null | undefined, i: ProviderErrorInfo) => {
    const r = s && i.kind !== "other" && i.kind !== NO ? pmR(s) : null; if (!r) return
    putCap(exh, i.scope === "provider" ? `${r.providerID}/*` : mkKey(r), { until: now() + (i.kind === "hard_billing" ? TTL_B : TTL_R), reason: i.reason, kind: i.kind })
  }
  const clrE = (s?: string) => { const r = s ? pmR(s) : null; if (!s) exh.clear(); else if (r) { exh.delete(mkKey(r)); exh.delete(`${r.providerID}/*`) } }
  const nextFb = (skip: string | null, from = 0) => {
    for (let i = Math.max(0, from); i < cfg.fallback_models.length; i++) {
      const ref = pmR(cfg.fallback_models[i]), k = ref ? mkKey(ref) : ""
      if (ref && k !== skip && !isE(k)) return { ref, idx: i, k }
    }
    return null
  }
  const getV = async (sid: string, k: string): Promise<Set<string> | null> => {
    const ts = now(); if (vCacheAt > 0 && ts - vCacheAt < V_TTL && vCache.has(k)) return vCache.get(k) ?? null
    const rows = await fetchModelRows(d.getCtx(sid), 1_000); if (!rows) return null
    vCache.clear(); vCacheAt = ts
    for (const r of rows) if (isRec(r) && typeof r.id === "string" && typeof r.providerID === "string" && r.providerID) {
      vCache.set(`${r.providerID}/${r.id}`, Array.isArray(r.variants) ? new Set(r.variants.map((x) => (isRec(x) && typeof x.id === "string" ? x.id : "")).filter(Boolean)) : null)
    }
    return vCache.get(k) ?? null
  }
  const bPay = (b?: PauseInfo) => b ? { reason: b.reason, ...(b.provider ? { provider: b.provider } : {}), ...(b.model ? { model: b.model } : {}) } : {}
  const cExh = (csid: string) => { const m = d.getCaller?.(csid)?.model; return Boolean(m && isE(m)) }
  const anyRun = (id: string, skip: string, csid: string) => {
    const m = d.getCaller?.(csid)?.model
    return Boolean(nextFb(null) || (m && !isE(m)) || lw(id).some((o) => o.name !== skip && (o.state === S_W || o.state === S_I) && o.model && !isE(o.model)))
  }
  const headSeq = (id: string) => +(q<{ seq_head: number }>("SELECT seq_head FROM swarms WHERE id=?", id)?.seq_head ?? 0)
  const budgetPct = (sw: SwarmRecord) => Math.max(
    sw.maxMinutes > 0 ? (Math.max(0, now() - sw.createdAt) / 60_000 / sw.maxMinutes) * 100 : 0,
    sw.maxTokens > 0 ? (sw.tokensUsed / sw.maxTokens) * 100 : 0,
    sw.maxCostUsd && sw.maxCostUsd > 0 ? (sw.costUsd / sw.maxCostUsd) * 100 : 0,
  )
  const barSt = (id: string, ts: readonly string[], a = 0) => {
    const done: string[] = [], failed: string[] = [], pending: string[] = []
    let bill: PauseInfo | undefined
    for (const t of ts) {
      if (hasDone(id, t, a)) { done.push(t); continue }
      const w = gw(id, t), pr = w?.state === S_P ? (pRsn.get(`${id}:${t}`) ?? (w.pauseReason ? { reason: w.pauseReason } : undefined)) : undefined
      const brk = Boolean(pr && (pr.reason === BE || pr.reason === RL))
      if (w && (w.state === S_K || w.state === S_S || brk)) { failed.push(t); if (brk && !bill) bill = pr }
      else pending.push(t)
    }
    return { done, failed, pending, bill }
  }
  const lastDisp = (id: string, tgt: string, wr: string) => {
    const ks = mentionKeysFor(tgt, true)
    const r = q<{ s: number }>(
      `SELECT COALESCE(MAX(m.seq),0) AS s FROM messages m JOIN message_mentions mm ON mm.swarm_id=m.swarm_id AND mm.seq=m.seq WHERE m.swarm_id=? ` +
      `AND mm.target IN (${ks.map(() => "?").join(",")}) AND (m.kind='brief' OR (m.sender IN ('${C}',?) AND m.kind='post') OR (m.sender='system' AND m.body LIKE '%[steer]%'))`,
      id, ...ks, wr,
    )
    return +(r?.s ?? 0)
  }
  const send = async (sessionID: string, text: string, delivery: "queue" | "steer") => {
    const s = d.getCtx(sessionID)?.session, p = { sessionID, text: redactUiToken(text), resume: true, delivery, metadata: { ultraswarmInternal: true } }
    if (s?.synthetic) await s.synthetic(p); else if (s?.prompt) await s.prompt(p); else throw new Error("no session prompt/synthetic")
  }
  const retire = async (sw: SwarmRecord, w: WorkerRecord, state: "killed" | "stopped", drop: boolean) => {
    const ws = w.sessionId, nm = w.name, isW = w.workspace === W
    await intr(ws); releaseLeases(st, sw.id, nm, drop ? "kill" : "done")
    if (isW && w.worktreePath && drop) {
      const rm = await rmWt(sw.repoRoot, w.worktreePath, w.branch)
      const cl = [rm.removed ? "worktree_path=NULL" : "", rm.branchDeleted ? "branch=NULL" : ""].filter(Boolean)
      if (cl.length) uw(sw.id, nm, cl.join(","))
    }
    pRsn.delete(`${sw.id}:${nm}`); uw(sw.id, nm, "state=?,dirty=0,pause_reason=NULL", state); dropSid(ws); d.unbindSession(ws)
  }
  const countSt = (ws: readonly WorkerRecord[]) => {
    let wk = 0, wt = 0, ps = 0, kl = 0
    for (const w of ws) { const x = w.state; if (x === S_W) wk++; else if (x === S_I) wt++; else if (x === S_P) ps++; else if (x === S_K) kl++ }
    return { wk, wt, ps, kl }
  }
  const noteCompaction = (sid: string) => { if (d.getBinding(sid)?.role === C) putCap(cmp, sid, 1) }
  const noteBoardRead = (sid: string, id: string, a: Record<string, unknown> | undefined, r: Pick<ReadBoardResult, "head" | "messages" | "nextSince">) => {
    if (a?.status === true) return undefined
    const sq = Array.isArray(a?.seqs) && a.seqs.length > 0
    if (d.getBinding(sid)?.role === C && !sq && !a?.kind && !a?.from && r.nextSince > 0) advC(id, Math.min(r.head, r.nextSince))
    if (sq || a?.full === true) return undefined
    const em = !r.messages.length, sig = em ? "0" : `${a?.since ?? ""}|${a?.kind ?? ""}|${a?.from ?? ""}|${r.nextSince}`
    const p = poll.get(sid), n = p && p.id === id && p.head === r.head && p.sig === sig ? p.n + 1 : 1
    putCap(poll, sid, { id, head: r.head, n, sig })
    return n < 3 ? undefined : `${em ? "No new posts" : "Repeated read"} (${n}x at #${r.head}). Call swarm_wait({since:${r.head}}).`.slice(0, 100)
  }
  const isPollingRead = (sid: string) => (poll.get(sid)?.n ?? 0) >= 3
  const dispose = () => { for (const x of [busy, wkng, cw, cDir, stl, poll, cmp, idle, exh, pRsn, cFb, vCache]) x.clear(); if (!d.recovered) rec.clear(); vCacheAt = 0 }
  const buildContextDelta = (sid: string) => {
    const b = d.getBinding(sid), s = b ? sf(b.swarmId) : null
    if (!b || !s) return ""
    const { sw, head, read } = s, pct = clamp(Math.round(budgetPct(sw)), 999)
    if (b.role === WK) {
      const w = gw(sw.id, b.name), fl = (w?.readOnly ? "|ro" : "") + (w?.workspace === W ? "|wt" : "")
      return cap(`[SWARM | you=${b.name} | head=#${head} | ${w?.state ?? sw.status} | read=#${w?.lastReadSeq ?? 0} | budget=${pct}%${fl}]`, 160)
    }
    const ws = lw(sw.id), bs = bars(sw.id), { wk, kl } = countSt(ws)
    const lv = ws.filter((w) => w.state !== S_K), unm = lv.filter((w) => w.worktreePath && !w.mergedAt).map((w) => w.name)
    const ls = [`[SWARM ${sw.id} | head=#${head} | unread=${Math.max(0, head - read)} | read=#${read} | ${sw.status} | budget=${pct}% | conc=${wk}/${maxC()}]`]
    if (ws.length) {
      const f = (w: WorkerRecord) => `${w.name}(${[(w.state === S_P && w.pauseReason && PR_TAG[w.pauseReason]) || SC[w.state] || w.state, w.worktreePath ? (w.mergedAt ? "mg" : "wt") : "", w.readOnly ? "ro" : ""].filter(Boolean).join(",")})`
      ls.push(`Roster: ${lv.slice(0, 8).map(f).join(" ") || "none"}${lv.length > 8 ? ` +${lv.length - 8}` : ""}${kl ? ` +${kl}k` : ""}`)
    }
    if (unm.length) ls.push(`Unmerged: ${unm.slice(0, 6).join(",")}${unm.length > 6 ? ` +${unm.length - 6}` : ""}`)
    if (bs.length) ls.push(`Barriers: ${bs.slice(0, 2).map((br) => `[${br.waitFor.join(",")}]@${br.afterSeq ?? 0}`).join(" ")}${bs.length > 2 ? " +more" : ""}`)
    if (rec.delete(sw.id)) {
      const rp = lv.filter((w) => w.state === S_P && (w.pauseReason === RS || w.pauseReason === NO)).map((w) => `${w.name}(${PR_TAG[w.pauseReason!]})`)
      ls.push(`Recovered: ${rp.slice(0, 6).join(",") || sw.pauseReason || RS}; /swarm resume.`)
    }
    if (cmp.delete(sid)) ls.push("Post-compaction: call board_read(summary=true) if missing.")
    return cap(ls.join("\n"), 600)
  }
  const getStatus = (id: string): SwarmStatusSnapshot | null => {
    const s = sf(id)
    return s ? { swarm: s.sw, head: s.head, budgetPct: budgetPct(s.sw), workers: lw(id), leases: listLeases(st, id, { now: now() }), barriers: bars(id) } : null
  }
  const startSwarm = (i: { coordinatorSessionId: string; repoRoot: string; title?: string; maxMinutes?: number; maxTokens?: number; maxCostUsd?: number }): SwarmRecord => {
    const prev = q(`${SW_SEL}coordinator_session_id=? AND status IN ('active','paused')`, i.coordinatorSessionId)
    const bind = (sw: SwarmRecord) => { d.bindSession(sw.coordinatorSessionId, { swarmId: sw.id, role: C, name: C, repoRoot: sw.repoRoot, worktreePath: null }); return sw }
    if (prev) return bind(mapS(prev))
    const ts = now(), id = uid("sw"), cb = cfg.budget
    qr(
      "INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at,max_minutes,max_tokens,max_cost_usd) VALUES (?,?,?,?,'active',0,?,?,?,?,?)",
      id, (i.title ?? "").slice(0, 120), path.resolve(i.repoRoot), i.coordinatorSessionId, ts, ts, i.maxMinutes ?? cb.max_minutes, i.maxTokens ?? cb.max_tokens, i.maxCostUsd ?? cb.max_cost_usd ?? null,
    )
    const sw = bind(gs(id)!); syncN(); es(sw); return sw
  }
  const setTitle = (id: string, title: string) => { us(id, "title=?", title.slice(0, 120)); const sw = gs(id); if (sw) es(sw); return sw }
  const addWorkers = async (sid: string, req: AddWorkersInput, callerArg?: CallerContext): Promise<AddWorkersResult> => {
    const b = d.getBinding(sid)
    if (!b) return fail(SW_ERR)
    if (b.role !== C) return fail("workers cannot spawn nested (max_depth=1)")
    if (!req.brief?.trim()) return fail("brief is required")
    const sw = gs(b.swarmId)
    if (!sw || sw.status !== S_A) return fail(`swarm is ${sw?.status ?? "missing"}`)
    const id = sw.id, csid = sw.coordinatorSessionId, repo = sw.repoRoot
    if (await isSessionHalted(csid)) return fail("session halted by policy")
    const tks = req.tasks, tn = tks?.length ?? 0, n = tn || (req.n ?? 1)
    if (!tn && n > 1 && !req.homogeneous) return fail("n > 1 requires tasks[] or homogeneous=true")
    if (n < 1 || n > MAX_S) return fail(`shard count must be 1..${MAX_S}`)
    const specs = tn ? tks!.map((slice, i) => ({ name: `${req.name}-${i + 1}`, slice }))
      : n > 1 ? [...Array(n)].map((_, i) => ({ name: `${req.name}-${i + 1}`, slice: undefined })) : [{ name: req.name, slice: undefined }]
    const ws = lw(id), { wk, kl } = countSt(ws), al = ws.length - kl, mc = maxC()
    if (sw.spawnsThisTurn + specs.length > MAX_T) return fail(`exceeds max_spawns_per_turn (${MAX_T})`)
    if (wk + specs.length > mc) return fail(`exceeds max_concurrent (${mc})`)
    if (al + specs.length > cfg.max_total) return fail(`exceeds max_total (${cfg.max_total})`)
    const caller = callerArg ?? d.getCaller?.(sid)
    const workspace: WorkspaceMode = req.workspace ?? cfg.default_workspace, agent = (req.agent || caller?.agent || "").trim()
    const tierM = req.tier ? cfg.tiers[req.tier] : undefined
    const rawM = req.model ?? tierM ?? caller?.model, inheritedM = !req.model && !tierM && Boolean(caller?.model)
    for (const s of specs) {
      const nm = s.name
      assertValidWorkerName(nm)
      if (ws.some((w) => w.name === nm)) return fail(`worker already exists: ${nm}`)
      const dec = await checkPolicyCanSpawn({ callerSessionId: sid, rootSessionId: csid, swarmId: id, worker: nm, agent, workspace, activeCount: wk })
      if (!dec.allowed) return fail(dec.reason ?? `spawn denied for ${nm}`)
    }
    const mode: LeaseMode = req.readOnly ? "read" : (req.leaseMode ?? "write"), cf: string[] = []
    if (workspace === W && mode === "write" && !req.leases?.length) cf.push("worktree writers require non-empty leases[]")
    if (req.leases?.length || req.readLeases?.length) {
      const act = listLeases(st, id, { now: now() })
      const chk = (raw: string, m: LeaseMode) => {
        const rel = typeof raw === "string" && raw.trim() ? normalizeRelPath(raw.trim(), repo)?.replace(/\/+$/, "") ?? null : null
        if (rel === null) cf.push(`invalid lease path: ${raw}`)
        else for (const l of act) if ((m === "write" || l.mode === "write") && pathsOverlap(rel, l.path)) cf.push(`${raw} conflicts with ${l.worker}:${l.path}`)
      }
      for (const r of req.leases ?? []) chk(r, mode)
      for (const r of req.readLeases ?? []) chk(r, "read")
      if (mode === "write" && req.leases?.length && specs.length > 1) cf.push("shared write leases disallowed across shards")
    }
    const bh = !tn && req.brief.trim().length < 40 ? H_BRIEF : undefined
    if (req.dryRun) return { ok: !cf.length, dryRun: true, names: specs.map((s) => s.name), workspace, conflicts: cf, ...(!cf.length && bh ? { hint: bh } : {}) }
    if (cf.length) return fail(cf[0], cf)
    const ses = d.getCtx(sid)?.session
    if (!ses?.create) return fail("host session.create unavailable")
    let mr = rawM ? pmR(rawM, req.variant) : null, fbIdx = 0
    if (mr && inheritedM && !req.variant) {
      const iv = mr.variant ?? caller?.variant
      if (iv === "max") { if (req.readOnly) mr.variant = "high"; else delete mr.variant }
      else if (iv && !mr.variant) mr.variant = iv
    }
    if (mr) {
      const mk = mkKey(mr), ex = isE(mk)
      if (ex) {
        const alt = nextFb(mk); if (!alt) return fail(`model ${mk} exhausted (${ex.reason}); no healthy fallback`)
        mr = fitV(mr, alt.ref, await getV(sid, alt.k)); fbIdx = alt.idx + 1
      } else if (inheritedM && mr.variant) { const vs = await getV(sid, mk); if (vs !== null) mr = fitV(mr, mr, vs) }
    }
    const out: WorkerRecord[] = [], ts = now(); let spawned = 0
    for (const s of specs) {
      const nm = s.name
      let loc: WorkspaceInfo | null = null, wp: string | null = null, cid = "", gr: LeaseRecord[] = []
      try {
        loc = await resolveWorkspace({ workspace, cwd: repo, dataDir: cfg.data_dir, swarmId: id, workerName: nm, baseRef: req.baseRef })
        const dir = loc.directory; wp = loc.workspace === W ? dir : null
        const acq = (ps: string[], m: LeaseMode) => {
          const r = acquireLeases(st, { swarmId: id, worker: nm, repoRoot: loc!.repoRoot ?? repo, paths: ps, mode: m, workspace: loc!.workspace, ttlMs: cfg.lease_ttl_ms, now: ts })
          if (!r.ok) throw new Error(r.reason); return r.leases
        }
        if (req.readLeases?.length) gr.push(...acq(req.readLeases, "read"))
        if (req.leases?.length) { const wl = acq(req.leases, mode); gr = [...gr.filter((g) => !wl.some((w) => w.path === g.path)), ...wl] }
        const bm = pm(id, C, "brief", [nm], `@${nm} ${req.brief}${s.slice ? `\n\nSlice: ${s.slice}` : ""}`, null, sid)
        const res = (await ses.create({
          parentID: sid, location: { directory: dir }, directory: dir, agent: agent || undefined, ...(mr ? { model: mr } : {}), title: `${sw.title || id}:${nm}`,
        })) as Record<string, any>
        const rd = res?.data ?? res
        cid = String(res?.id ?? res?.sessionID ?? rd?.id ?? "")
        if (!cid) throw new Error(`session.create returned no id for ${nm}`)
        const cDir0 = res?.location?.directory ?? res?.directory ?? rd?.location?.directory ?? rd?.directory
        if (wp && typeof cDir0 === "string" && !sameDir(cDir0, dir)) {
          if (typeof ses.move !== "function") throw new Error("worktree mismatch and no session.move")
          await ses.move({ sessionID: cid, directory: dir })
        }
        if (agent) await ses.switchAgent?.({ sessionID: cid, agent }).catch(() => {})
        if (mr) await ses.switchModel?.({ sessionID: cid, model: mr }).catch(() => {})
        qr(
          "INSERT INTO workers (swarm_id,name,session_id,agent,model,variant,workspace,worktree_path,branch,base_ref,state,read_only,last_read_seq,last_activity_at,fallback_index,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'working',?,?,?,?,?,?)",
          id, nm, cid, agent, mr ? `${mr.providerID}/${mr.id}` : null, mr?.variant ?? req.variant ?? null, loc.workspace, wp, loc.branch, loc.baseRef, req.readOnly ? 1 : 0, bm.seq, ts, fbIdx, ts, ts,
        )
        us(id, "spawns_this_turn=spawns_this_turn+1"); spawned += 1
        d.bindSession(cid, { swarmId: id, role: WK, name: nm, repoRoot: repo, worktreePath: wp })
        notifyPolicySpawn({ parentSessionId: sid, childSessionId: cid, swarmId: id, worker: nm, agent }); busy.add(cid)
        await send(cid, formatWorkerInitPrompt({ brief: req.brief, slice: s.slice, name: nm, swarmId: id, briefSeq: bm.seq, leases: gr, worktree: wp, branch: loc.branch, readOnly: req.readOnly }), "queue")
          .catch(() => { busy.delete(cid) })
        out.push(gw(id, nm)!)
      } catch (err) {
        const rb = async (rnm: string, rsid: string, rrepo: string | null, rwp: string | null, rbr: string | null) => {
          releaseLeases(st, id, rnm, "kill"); pRsn.delete(`${id}:${rnm}`)
          if (rsid) { await intr(rsid); dropSid(rsid); d.unbindSession(rsid); await ses.remove?.({ sessionID: rsid }).catch(() => {}) }
          if (rwp) await rmWt(rrepo, rwp, rbr)
          qr(`DELETE FROM workers WHERE ${WK_ROW}`, id, rnm)
        }
        await rb(nm, cid, loc?.repoRoot ?? repo, wp, loc?.branch ?? null)
        for (let k = out.length - 1; k >= 0; k--) { const pw = out[k]; await rb(pw.name, pw.sessionId, repo, pw.worktreePath, pw.branch) }
        if (spawned > 0) us(id, "spawns_this_turn=MAX(0,spawns_this_turn-?)", spawned)
        return fail(eMsg(err))
      }
    }
    clrDl(id); er(id)
    return { ok: true, workers: out, ...(bh ? { hint: bh } : {}) }
  }
  const post = async (sid: string, input: { text: string; kind?: MessageKind; replyTo?: number | null }): Promise<PostResult> => {
    const b = reqB(sid), nm = b.name, isC = b.role === C, ts = now(), id = b.swarmId
    const raw = parseMentions(input.text, { allowAll: true }), sa = !isC && raw.includes("all"), ms = isC ? raw : raw.filter((m) => m !== "all")
    const kind = inferMessageKind(input.text, input.kind), message = pm(id, nm, kind, ms, input.text, input.replyTo ?? null, sid)
    poll.delete(sid); clrDl(id)
    if (!isC) {
      uw(id, nm, "last_activity_at=?,last_read_seq=MAX(last_read_seq,?)", ts, message.seq); stl.delete(`${id}:${nm}`)
      if (kind === "done") releaseLeases(st, id, nm, "done"); else heartbeatLeases(st, id, nm, cfg.lease_ttl_ms, ts)
    }
    const { fired: bf, woke: seen } = await evalBars(id), woke = [...seen], qd: string[] = [], ws = lw(id), s = sf(id), sw = s?.sw, act = sw?.status === S_A
    const kn = new Set<string>([C, ...(isC ? ["all"] : [])])
    for (const w of ws) for (const k of mentionKeysFor(w.name, false)) kn.add(k)
    const unk = ms.filter((m) => !kn.has(m)); let rev = false
    for (const w of ws) {
      if (w.name === nm || seen.has(w.name)) continue
      const exp = mentionKeysFor(w.name, false).some((k) => ms.includes(k)), pr = w.pauseReason
      if (w.state !== S_I && w.state !== S_W) {
        if (act && exp && (w.state === S_P ? pr === NO || pr === RS : w.state === S_S && pr !== DL)) { revW(id, w.name, ts); rev = true; w.state = await wake(id, w.name) ? (woke.push(w.name), S_W) : S_I }
        continue
      }
      if (kind !== K_B && hasBar(id, w.name)) continue
      if (!w.mentionsOnly || exp || ms.includes("all")) { if (await wake(id, w.name)) woke.push(w.name); else if (w.state === S_W || inF(w.sessionId)) qd.push(w.name) }
    }
    if (rev) er(id)
    const cBar = !isC && !seen.has(C) && hasBar(id, C), csid = sw?.coordinatorSessionId ?? ""; let cur = cw.get(id); if (!cur && cBar) cw.set(id, cur = { since: s?.read ?? 0, mo: true, dirty: false })
    if (!isC && !seen.has(C) && (kind === K_B || (!cBar && (!cur || !cur.mo || ms.includes(C))))) {
      if (cur) { if (await wake(id, C)) woke.push(C); else if (csid && inF(csid)) qd.push(C) }
      else if ((kind === K_B || ms.includes(C)) && csid && inF(csid)) { cDir.add(id); qd.push(C) }
    }
    const hint = unk.length ? `Unknown mention: ${unk.slice(0, 2).join(",")}`
      : sa ? "@all is coord-only; tag @name."
      : woke.length || qd.length || bf.length ? undefined
      : ms.length ? "Target not woken; check status."
      : !isC && kind === "done" ? "No @mention on [done]; tag peer."
      : kind === "post" && ws.some((w) => w.state === S_I) ? "No @mention; peers stay asleep." : undefined
    emit("board.post", message)
    return { message, woke, barriersFired: bf, ...(qd.length ? { queued: qd } : {}), ...(unk.length ? { unknown_mentions: unk } : {}), ...(sa ? { stripped_all: true } : {}), ...(hint ? { hint } : {}) }
  }
  const wait = (sid: string, input: WaitInput): WaitResult => {
    const b = reqB(sid), s = sf(b.swarmId)
    if (!s) throw new Error(SW_ERR)
    poll.delete(sid)
    const id = b.swarmId, nm = b.name, head = s.head, isC = b.role === C, mo = input.mentionsOnly !== false
    const cur = isC ? s.read : (gw(id, nm)?.lastReadSeq ?? 0), hasS = typeof input.since === "number" && Number.isFinite(input.since)
    const oh = (x: number) => (!hasS && head > 0 ? { hint: `Pass since=${x} next time.` } : {})
    let since = clamp(hasS ? input.since! : cur, head), aSeq: number | undefined
    if (input.waitFor?.length) {
      const ts = [...new Set(input.waitFor.map((t) => t.trim().toLowerCase()).filter(Boolean))]
      const kn = new Set(lw(id).map((w) => w.name)), unk = ts.filter((t) => !kn.has(t))
      if (!ts.length || unk.length) {
        return { ok: false, parked: false, since, head, nextSince: head, error: unk.length ? `unknown wait_for: ${unk.join(",")}` : "wait_for empty", hint: "Check swarm status." }
      }
      if (hasS) aSeq = since
      else { const md = Math.min(...ts.map((t) => lastDisp(id, t, nm))); aSeq = md > 0 ? Math.min(head, md) : clamp(cur, head); since = clamp(cur > 0 ? cur : aSeq, head) }
      const cut = aSeq, base = { parked: false, since, head, nextSince: head, after_seq: cut }
      const imm = st.transaction((): WaitResult | null => {
        const { done, failed, pending, bill } = barSt(id, ts, cut)
        if (failed.length) return { ...base, barrier_broken: true, ...bPay(bill), done, pending, failed, hint: H_BAR }
        if (done.length === ts.length) return { ...base, barrier_met: true, done, ...oh(head) }
        const t0 = now()
        qr(`${BR_CAN}swarm_id=? AND waiter=? AND status='open'`, t0, id, nm)
        qr("INSERT INTO barriers (id,swarm_id,waiter,wait_for_json,notify,status,after_seq,created_at) VALUES (?,?,?,?,?,'open',?,?)", uid("br"), id, nm, JSON.stringify(ts), nm, cut, t0)
        return null
      })
      if (imm) return imm
    } else {
      const ms = unread(id, nm, since, mo)
      if (ms.length) {
        const last = ms[ms.length - 1].seq
        if (isC) advC(id, last); else uw(id, nm, "last_read_seq=MAX(last_read_seq,?)", last)
        return { parked: false, since, head, nextSince: last, messages: ms, ...oh(last) }
      }
    }
    if (isC) { cDir.delete(id); cw.set(id, { since, mo, dirty: false }) }
    else uw(id, nm, "state='waiting',wait_since=?,mentions_only=?,dirty=0", since, mo ? 1 : 0)
    er(id)
    return { parked: true, since, head, nextSince: head, ...(aSeq !== undefined ? { after_seq: aSeq } : {}), ...oh(head) }
  }
  const evalBars = async (id: string) => {
    const fired: string[] = [], woke = new Set<string>(), ts = now()
    for (const br of bars(id)) {
      const bid = br.id, wf = br.waitFor
      const out = st.transaction(() => {
        if (q<{ status: string }>("SELECT status FROM barriers WHERE id=?", bid)?.status !== "open") return null
        const { done, failed, pending, bill } = barSt(id, wf, br.afterSeq ?? 0)
        if (failed.length) { qr(`${BR_CAN}id=?`, ts, bid); return { brk: true, done, failed, pending, bill } }
        if (done.length === wf.length) { qr("UPDATE barriers SET status='fired',fired_at=? WHERE id=?", ts, bid); return { brk: false, done: wf, failed, pending, bill: undefined } }
        return null
      })
      if (!out) continue
      fired.push(bid)
      const who = br.notify ?? br.waiter
      const pay = out.brk ? { barrier_broken: true, barrier: bid, ...bPay(out.bill), failed: out.failed, done: out.done, pending: out.pending, hint: H_BAR } : { barrier_met: true, barrier: bid, done: out.done }
      const note = JSON.stringify(pay)
      sys(id, `@${who} ${note}`, [who], out.brk ? K_B : "system")
      const sw = gs(id), skip = who === C && out.bill && sw && cExh(sw.coordinatorSessionId) && !nextFb(null)
      if (!skip && await wake(id, who, note, { fc: true })) woke.add(who)
    }
    return { fired, woke }
  }
  const wake = async (id: string, nm: string, note?: string, o?: WOpts): Promise<boolean> => {
    const s = sf(id), sw = s?.sw, isC = nm === C
    if (!sw || (sw.status !== S_A && !(o?.ap && isC && sw.status === S_P))) return false
    const w = isC ? null : gw(id, nm), cur = isC ? cw.get(id) : undefined
    if (isC ? (!cur && !o?.fc) : (!w || (w.state !== S_I && w.state !== S_W))) return false
    const csid = sw.coordinatorSessionId, sid = isC ? csid : w!.sessionId
    if (inF(sid) || (!isC && w!.state !== S_I)) { if (isC) dirtyC(id, cur, o?.fc); else uw(id, nm, "dirty=1"); return false }
    if (await isSessionHalted(csid)) return false
    wkng.add(sid)
    try {
      const since = isC ? (cur ? cur.since : s!.read) : w!.waitSince, posts = unread(id, nm, since, isC ? (cur ? cur.mo : true) : w!.mentionsOnly)
      if (!posts.length && !note) return false
      const mx = posts.length ? posts[posts.length - 1].seq : since
      if (isC) { if (cur) cur.dirty = false; cDir.delete(id) }
      else uw(id, nm, "state='working',dirty=0,last_activity_at=?", now())
      busy.add(sid)
      await send(sid, formatWakeupDelta({ headSeq: headSeq(id), state: sw.status, budgetPct: budgetPct(sw), posts, note }), "queue")
      if (isC) { if (cur) cur.since = Math.max(cur.since, mx); advC(id, mx) }
      else { if (mx > 0) uw(id, nm, "last_read_seq=MAX(last_read_seq,?)", mx); idle.delete(id) }
      return true
    } catch { busy.delete(sid); if (isC) dirtyC(id, cur, o?.fc); else uw(id, nm, "state='waiting',dirty=1"); return false }
    finally { wkng.delete(sid) }
  }
  const killWorker = async (id: string, nm: string, reason = "killed", force = false): Promise<KillWorkerResult> => {
    const sw = gs(id), w = gw(id, nm)
    if (!sw || !w) return { ok: false, error: `worker not found: ${nm}` }
    const blkK = (error: string, dirtyFiles?: string[]) =>
      ({ ok: false, error, branch: w.branch, worktreePath: w.worktreePath, ...(dirtyFiles?.length ? { dirtyFiles } : {}), hint: H_KILL })
    if (w.workspace === W && (w.worktreePath || w.branch) && !force && w.state !== S_K) {
      try {
        const { info, okSha, dirty } = await wtChk(sw, w)
        if (w.mergedAt != null && (dirty || !okSha)) clrM(id, nm)
        const unv = Boolean(w.branch && ((info.exists && !info.branchSha) || (info.branchSha && !info.baseSha)))
        if (dirty) return blkK(`dirty worktree (${info.dirtyFiles.length || "unverified"})`, info.dirtyFiles)
        if (!okSha && (info.aheadCount > 0 || unv)) return blkK(`unmerged commits (${info.aheadCount})`)
      } catch (e) { return blkK(`inspect failed: ${eMsg(e)}`) }
    }
    await retire(sw, w, S_K, true); stl.delete(`${id}:${nm}`); sys(id, `worker ${nm} killed (${reason})`)
    await evalBars(id); er(id); return { ok: true, killed: nm }
  }
  const killAll = async (id: string, reason = "killed", force = false): Promise<KillAllResult> => {
    const killed: string[] = [], blocked: Array<{ name: string; error: string }> = []
    for (const w of lw(id)) {
      if (w.state === S_K) continue
      const r = await killWorker(id, w.name, reason, force)
      if (r.ok) killed.push(w.name); else blocked.push({ name: w.name, error: r.error ?? "blocked" })
    }
    return { ok: blocked.length === 0, killed, blocked }
  }
  const stopSwarm = async (id: string, reason = "stopped", force = false, skipCoord = false): Promise<boolean> => {
    const sw = gs(id)
    if (!sw) return false
    const allW = lw(id), csid = sw.coordinatorSessionId, sids = [csid, ...allW.map((w) => w.sessionId)]
    us(id, "status='stopped',pause_reason=NULL,paused_at=NULL"); qr(`${BR_CAN}swarm_id=? AND status='open'`, now(), id)
    if (!skipCoord) await intr(csid)
    for (const w of allW) {
      if (w.state === S_K) continue
      let drop = force && w.workspace === W && Boolean(w.worktreePath)
      if (!drop && w.workspace === W && w.worktreePath && w.mergedAt != null) {
        try { const { info, okSha, dirty } = await wtChk(sw, w); if ((okSha || (!info.exists && !info.branchSha && w.mergedBranchSha != null)) && !dirty) drop = true; else clrM(id, w.name) }
        catch { clrM(id, w.name) }
      }
      await retire(sw, w, S_S, drop)
    }
    for (const k of [...stl]) if (k.startsWith(`${id}:`)) stl.delete(k)
    for (const [sid, p] of [...poll]) if (p.id === id) poll.delete(sid)
    clrP(id); cFb.delete(id); cw.delete(id); cDir.delete(id); idle.delete(id); rec.delete(id)
    dropSid(csid); d.unbindSession(csid)
    for (const r of pruneFinishedSwarms(st, 25).refs) await gitUpdateRef(r.repoRoot, cfg.data_dir, r.refName, null)
    syncN(); d.onSwarmStopped?.(csid, reason)
    es({ id, status: "stopped", reason, sids }); return true
  }
  const pause = async (id: string, nm?: string, rsn = "manual"): Promise<CtrlResult> => {
    if (nm) {
      const w = gw(id, nm); if (!w) return NF
      if (w.state === S_K || w.state === S_S || w.state === S_P) return NP
      uw(id, nm, "state='paused',pause_reason=?", rsn); await intr(w.sessionId); er(id); return OK
    }
    const sw = gs(id); if (!sw || sw.status === S_S) return NF
    const wasP = sw.status === S_P, pr = wasP ? (sw.pauseReason ?? rsn) : rsn
    us(id, "status='paused',pause_reason=?,paused_at=COALESCE(paused_at,?)", pr, now()); await intr(sw.coordinatorSessionId)
    let n = 0; for (const w of lw(id)) if (w.state === S_W && (await pause(id, w.name, rsn)).ok) n++
    syncN(); es({ id, status: S_P, ...(rsn === "manual" ? {} : { reason: pr }) }); return wasP && !n ? NP : OK
  }
  const resume = async (id: string, nm?: string, extend = false): Promise<CtrlResult> => {
    const sw = gs(id); if (!sw || sw.status === S_S) return NF
    const one = nm ? gw(id, nm) : null; if (nm && !one) return NF
    const ts = now(), cb = cfg.budget, wasA = sw.status === S_A, wasR = sw.pauseReason
    if (!nm && !wasA) { if (sw.pausedAt != null) shift(id, ts - sw.pausedAt, ts); us(id, "status='active',pause_reason=NULL,paused_at=NULL"); syncN() }
    if (extend) { us(id, "max_minutes=max_minutes+?,max_tokens=max_tokens+?,budget_warned=0", cb.max_minutes, cb.max_tokens); clrE(); cFb.delete(id); clrP(id) }
    if (!nm) { pRsn.delete(`${id}:${C}`); rec.delete(id) }
    clrDl(id); let n = 0
    for (const w of one ? [one] : lw(id)) {
      if (w.state === S_P || (w.state === S_S && w.pauseReason !== DL)) {
        if (!extend && !nm && w.state === S_P && w.pauseReason === BE && w.model && isE(w.model)) continue
        n++; revW(id, w.name, ts, extend ? ",fallback_index=0" : ""); await wake(id, w.name, "resumed")
      } else if (extend) uw(id, w.name, "fallback_index=0")
    }
    if (nm && n > 0 && gs(id)?.status === S_A && !lw(id).some((w) => w.state === S_P && (w.pauseReason === RS || w.pauseReason === NO))) rec.delete(id)
    await evalBars(id)
    const csid = sw.coordinatorSessionId, cc = cw.get(id)
    const toC = (m: BoardReadItem) => !m.mentions.length || m.mentions.includes(C) || m.mentions.includes("all")
    const wakeC = wasR === NO || wasR === CF || (!hasBar(id, C) && unread(id, C, cc ? cc.since : (sf(id)?.read ?? 0), false)
      .some((m) => (m.kind === K_B && toC(m)) || (m.kind === "done" && (cc?.mo === false || toC(m)))))
    if (!nm && !inF(csid) && !cExh(csid) && wakeC && await wake(id, C, "resumed", { fc: true })) n++
    if (!nm || n > 0) er(id)
    return (nm ? !n && !extend : wasA && !extend && !n) ? NP : OK
  }
  const steer = async (id: string, nm: string, text: string): Promise<boolean> => {
    const w = gw(id, nm)
    if (!w || w.state === S_K) return false
    sys(id, `@${nm} [steer] ${text}`, [nm]); await send(w.sessionId, `[SWARM STEER] ${text}`, "steer").catch(() => {}); return true
  }
  const switchModel = async (id: string, nm: string, spec: string, variant?: string): Promise<ModelRef> => {
    const w = gw(id, nm), ref = pmR(spec, variant)
    if (!w) throw new Error(`worker not found: ${nm}`); if (!ref) throw new Error(`invalid model spec: ${spec}`)
    await d.getCtx(w.sessionId)?.session?.switchModel?.({ sessionID: w.sessionId, model: ref })
    const k = mkKey(ref); pRsn.delete(`${id}:${nm}`); clrE(k)
    uw(id, nm, "model=?,variant=?,fallback_index=0,pause_reason=NULL", k, ref.variant ?? null); er(id); return ref
  }
  const noteCoordModelSwitch = (sid: string, ref: ModelRef) => {
    clrE(mkKey(ref)); const b = d.getBinding(sid); if (b?.role === C) { cFb.delete(b.swarmId); pRsn.delete(`${b.swarmId}:${C}`) }
  }
  const curRefOf = (sid: string, b: SessionBinding, evM?: unknown): ModelRef | null => {
    const m = refObj(evM); if (m) return m
    if (b.role === WK) { const w = gw(b.swarmId, b.name); return w?.model ? pmR(w.model, w.variant ?? undefined) : null }
    const cc = d.getCaller?.(sid); return cc?.model ? pmR(cc.model, cc.variant) : null
  }
  const tryHop = async (sid: string, b: SessionBinding, cur: ModelRef | null): Promise<ModelRef | null> => {
    const ck = cur ? mkKey(cur) : null
    for (let i = b.role === WK ? (gw(b.swarmId, b.name)?.fallbackIndex ?? 0) : (cFb.get(b.swarmId) ?? 0);;) {
      const f = nextFb(ck, i); if (!f) return null; i = f.idx + 1
      const next = fitV(cur, f.ref, await getV(sid, f.k))
      try {
        await d.getCtx(sid)?.session?.switchModel?.({ sessionID: sid, model: next })
        if (b.role === WK) uw(b.swarmId, b.name, "model=?,variant=?,fallback_index=?", f.k, next.variant ?? null, i)
        else { putCap(cFb, b.swarmId, i); d.onModelChanged?.(sid, next) }
        sys(b.swarmId, `${b.name} switched to fallback ${f.k}`); return next
      } catch {}
    }
  }
  const onRetry = async (sid: string, ev: Record<string, any>): Promise<void> => {
    if (!isRec(ev.decision) || ev.decision.retry !== false) return
    const b = d.getBinding(sid); if (!b || gs(b.swarmId)?.status !== S_A) return
    const info = classifyProviderError(ev.error); if (info.kind === "other" || info.kind === NO) return
    const cur = curRefOf(sid, b, ev.model); markE(cur ? mkKey(cur) : null, info)
    if (await tryHop(sid, b, cur)) ev.decision = { retry: true, delay: 250 }
  }
  const merge = async (id: string, nm: string, mode: MergeMode, message?: string): Promise<MergeRes> => {
    const sw = gs(id), w = gw(id, nm)
    if (!sw || !w) throw new Error(`worker ${nm} has no worktree`)
    if (w.mergedAt != null) {
      const am = () => mkM(mode, true, ALR_M, { commit: w.mergedCommit ?? undefined })
      if (!w.branch || !w.worktreePath) return am()
      try {
        const { info, okSha, dirty } = await wtChk(sw, w)
        if (okSha && !dirty) return am()
        clrM(id, nm)
        if (dirty) return mkM(mode, false, "dirty worktree after merge", { dirtyFiles: info.dirtyFiles, violations: info.dirtyFiles.map((f) => `dirty worktree: ${f}`), hint: M_HINTS[0][1] })
        return mkM(mode, false, "committed after merge; re-lease first", { hint: "Respawn or re-lease first." })
      } catch (e) { return mkM(mode, false, `inspect failed: ${eMsg(e)}`) }
    }
    if (w.workspace !== W || !w.worktreePath || !w.branch) throw new Error(`worker ${nm} has no worktree`)
    if (mode !== "check") { try { await saveCheckpoint(id, { reason: "pre_merge", label: `pre-merge ${nm}` }) } catch {} }
    const tip = async () => (await insp(sw, w, false).catch(() => null))?.branchSha ?? null, pre = mode !== "check" ? await tip() : null
    const res = await mergeWorktree({ repoRoot: sw.repoRoot, dataDir: cfg.data_dir, worktreePath: w.worktreePath, branch: w.branch, baseRef: w.baseRef, mode, leasedPaths: listHolderWritePaths(st, id, nm, now()), message })
    if (res.merged) {
      releaseLeases(st, id, nm, "merge"); uw(id, nm, "merged_at=?,merged_commit=?,merged_branch_sha=?", now(), res.commit ?? null, pre ?? await tip())
      clrDl(id); sys(id, `merged ${nm} (${mode}): ${res.files.length} files`); er(id)
    }
    const hint = mHint(res); return hint ? { ...res, hint } : res
  }
  const cleanLbl = (raw?: string) => {
    const s = String(raw ?? "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64)
    return s ? redactSecrets(s, { extraPatterns: cfg.redact_patterns }).slice(0, 64) : null
  }
  const saveCheckpoint = async (id: string, opts: { label?: string; reason: string; protectId?: string }): Promise<CheckpointRecord> => {
    const s = sf(id); if (!s) throw new Error(SW_ERR)
    const sw = s.sw, ts = now(), cid = uid("ck"), label = cleanLbl(opts.label), gi = await tryGitHead(sw.repoRoot, cfg.data_dir)
    const workers = []
    for (const w of lw(id).slice(0, 64)) {
      const branchSha = gi && w.branch ? await gitCommitSha(gi.repoRoot, cfg.data_dir, w.branch) : null
      workers.push({ name: w.name, state: w.state, workspace: w.workspace, branch: w.branch, branchSha, worktreePath: w.worktreePath, mergedAt: w.mergedAt ?? null, mergedSha: w.mergedBranchSha ?? null, model: w.model, variant: w.variant })
    }
    const leases = listLeases(st, id, { now: ts }).slice(0, 256).map((l) => ({ path: l.path, worker: l.worker, mode: l.mode, workspace: l.workspace }))
    const barriers = bars(id).slice(0, 64).map((b) => ({ id: b.id, waiter: b.waiter, waitFor: b.waitFor, afterSeq: b.afterSeq ?? 0 }))
    const stateJson = JSON.stringify({ seqHead: s.head, coordReadSeq: s.read, workers, leases, barriers })
    let headSha: string | null = null, refName: string | null = null
    const rsn = String(opts.reason || "manual").slice(0, 32)
    if (gi) { headSha = gi.head; refName = ckptRefName(id, cid); if (!(await gitUpdateRef(gi.repoRoot, cfg.data_dir, refName, headSha))) throw new Error(`failed to pin checkpoint ref ${refName}`) }
    try { qr("INSERT INTO checkpoints (id,swarm_id,label,reason,head_sha,ref_name,state_json,created_at) VALUES (?,?,?,?,?,?,?,?)", cid, id, label, rsn, headSha, refName, stateJson, ts) }
    catch (e) { if (gi && refName) await gitUpdateRef(gi.repoRoot, cfg.data_dir, refName, null); throw e }
    const all = qa<{ id: string; ref_name: string | null }>("SELECT id,ref_name FROM checkpoints WHERE swarm_id=? ORDER BY created_at DESC,rowid DESC", id)
    if (all.length > CKPT_CAP) {
      const keep = new Set<string>(all.slice(0, CKPT_CAP).map((r) => r.id))
      if (opts.protectId && !keep.has(opts.protectId) && all.some((r) => r.id === opts.protectId)) {
        for (let i = CKPT_CAP - 1; i >= 0; i--) if (all[i].id !== opts.protectId) { keep.delete(all[i].id); break }
        keep.add(opts.protectId)
      }
      for (const r of all) if (!keep.has(r.id)) {
        qr("DELETE FROM checkpoints WHERE id=?", r.id)
        if (r.ref_name) await gitUpdateRef(gi?.repoRoot ?? sw.repoRoot, cfg.data_dir, r.ref_name, null)
      }
    }
    emit("checkpoint.updated", { swarmId: id })
    return { id: cid, swarmId: id, label, reason: rsn, headSha, refName, stateJson, createdAt: ts }
  }
  const listCheckpoints = (id: string): CheckpointRecord[] =>
    qa("SELECT * FROM checkpoints WHERE swarm_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?", id, CKPT_CAP).map(mapC)
  const restoreCheckpoint = async (id: string, ckptId: string, opts: { force?: boolean } = {}): Promise<RestoreResult> => {
    const no = (error: string): RestoreResult => ({ ok: false, error })
    if (!CKPT_ID_RE.test(ckptId)) return no(`invalid checkpoint id: ${ckptId}`)
    const sw = gs(id); if (!sw) return no(SW_ERR)
    const rr = q("SELECT * FROM checkpoints WHERE swarm_id=? AND id=?", id, ckptId); if (!rr) return no(`checkpoint not found: ${ckptId}`)
    const ck = mapC(rr); if (!ck.headSha) return no("checkpoint is state-only (no git commit)")
    const gi = await tryGitHead(sw.repoRoot, cfg.data_dir); if (!gi) return no("not a git repository")
    if (!(await gitHasCommit(gi.repoRoot, cfg.data_dir, ck.headSha))) return no(`missing git object: ${ck.headSha}`)
    let parsed: { workers?: Array<Record<string, any>>; leases?: Array<Record<string, any>> }
    try { parsed = JSON.parse(ck.stateJson) } catch { return no("corrupt checkpoint state") }
    const chkTree = async (dir: string, sha: string, wt?: string) => {
      try {
        const { dirty, untracked } = await gitBaseRestoreCheck(dir, cfg.data_dir, sha)
        if (untracked.length) return `untracked collision${wt ? ` in worktree ${wt}` : ""}: ${untracked.slice(0, 5).join(", ")}`
        if (dirty.length && !opts.force) return `dirty ${wt ? `worktree ${wt}` : "base tree"} (${dirty.length}): ${dirty.slice(0, 5).join(", ")}; retry with --force`
        return null
      } catch (e) { return eMsg(e) }
    }
    const baseErr = await chkTree(gi.repoRoot, ck.headSha); if (baseErr) return no(baseErr)
    const ws = lw(id), running = ws.filter((w) => w.state === S_W)
    if (running.length && !opts.force) return no(`working workers active (${running.map((w) => w.name).join(", ")}); pause first or retry with --force`)
    const recMap = new Map((Array.isArray(parsed.workers) ? parsed.workers : []).map((w) => [String(w.name ?? ""), w]))
    for (const w of ws) {
      const rec = w.state !== S_K ? recMap.get(w.name) : undefined
      if (rec?.branchSha && w.branch?.startsWith("ultraswarm/") && w.worktreePath && fs.existsSync(w.worktreePath) && await gitHasCommit(gi.repoRoot, cfg.data_dir, String(rec.branchSha))) {
        const wErr = await chkTree(w.worktreePath, String(rec.branchSha), w.name); if (wErr) return no(wErr)
      }
    }
    const live = new Set(ws.filter((w) => w.state !== S_K).map((w) => w.name)), ts = now()
    const want = (Array.isArray(parsed.leases) ? parsed.leases : []).filter((l) => l && l.mode === "write" && typeof l.worker === "string" && live.has(l.worker) && typeof l.path === "string")
    const curL = listLeases(st, id, { now: ts })
    for (let i = 0; i < want.length; i++) {
      const l = want[i], p = l.path.replace(/\/+$/, "")
      const c = curL.find((x) => x.worker !== l.worker && pathsOverlap(p, x.path))
      if (c) return no(`lease conflict on ${p || "."}: held (${c.mode}) by ${c.worker}`)
      const dup = want.slice(0, i).find((o) => o.worker !== l.worker && pathsOverlap(p, o.path.replace(/\/+$/, "")))
      if (dup) return no(`lease conflict in checkpoint on ${p || "."}: ${l.worker} vs ${dup.worker}`)
    }
    let preRestoreId: string | undefined
    if (opts.force) {
      for (const w of running) await pause(id, w.name)
      preRestoreId = (await saveCheckpoint(id, { reason: "pre_restore", label: `pre-restore ${ckptId}`, protectId: ckptId })).id
    }
    await gitResetHard(gi.repoRoot, cfg.data_dir, ck.headSha)
    const repointed: string[] = [], failedRepoint: string[] = []
    for (const w of ws) {
      const rec = w.state !== S_K ? recMap.get(w.name) : undefined
      if (!rec?.branchSha || !w.branch) continue
      if (await gitRepointBranch(gi.repoRoot, cfg.data_dir, w.branch, String(rec.branchSha), w.worktreePath)) repointed.push(w.name)
      else failedRepoint.push(w.name)
    }
    try {
      st.transaction(() => {
        for (const w of ws) {
          if (w.state === S_K || w.mergedAt == null) continue
          const rec = recMap.get(w.name)
          if (!rec || rec.mergedAt == null || rec.mergedSha !== w.mergedBranchSha) clrM(id, w.name)
        }
        for (const l of want) {
          const r = acquireLeases(st, { swarmId: id, worker: l.worker, repoRoot: gi.repoRoot, paths: [l.path || "."], mode: "write", workspace: l.workspace === W ? W : "inherit", ttlMs: cfg.lease_ttl_ms, now: ts })
          if (!r.ok) throw new Error(r.reason)
        }
      })
    } catch (e) { return no(eMsg(e)) }
    emit("checkpoint.updated", { swarmId: id }); er(id)
    return { ok: true, id: ckptId, headSha: ck.headSha, ...(preRestoreId ? { preRestoreId } : {}), repointed, ...(failedRepoint.length ? { failedRepoint } : {}) }
  }
  const checkBudget = async (id: string) => {
    const sw = gs(id)
    if (!sw || sw.status !== S_A) return
    const pct = budgetPct(sw)
    if (pct >= 100) { await pause(id, undefined, "budget"); await blk(id, `budget ${Math.round(pct)}% reached; auto-paused (/swarm resume --extend).`, "budget auto-paused", { ap: true }) }
    else if (pct >= 80 && !sw.budgetWarned) { qr("UPDATE swarms SET budget_warned=1 WHERE id=?", id); sys(id, `@${C} budget warning: ${Math.round(pct)}% used.`, [C]) }
  }
  const onEvent = async (type: string, data: Record<string, any>) => {
    const sid = String(data?.sessionID ?? data?.info?.id ?? ""), b = sid ? d.getBinding(sid) : undefined
    if (!b) return
    const ts = now(), id = b.swarmId, nm = b.name, role = b.role, ev = type.replace(/^session\./, "")
    if (ev === "execution.started") {
      busy.add(sid)
      if (role === C) { if (cw.get(id)?.dirty) cDir.add(id); cw.delete(id); us(id, "spawns_this_turn=0") }
      else { pRsn.delete(`${id}:${nm}`); uw(id, nm, "state='working',pause_reason=NULL,last_activity_at=?,nudge_count=0", ts); stl.delete(`${id}:${nm}`); heartbeatLeases(st, id, nm, cfg.lease_ttl_ms, ts) }
      er(id)
    } else if (ev === "execution.succeeded") {
      busy.delete(sid); us(id, "turns_used=turns_used+1"); er(id)
      if (role === WK) {
        uw(id, nm, "turns_used=turns_used+1,last_activity_at=?", ts); const w = gw(id, nm)
        if (w && w.turnsUsed >= cfg.max_turns_per_worker) { await pause(id, nm, "max_turns"); await blk(id, `${nm} hit max_turns_per_worker (${cfg.max_turns_per_worker})`) }
        else if (w) { if (w.state === S_W) uw(id, nm, `state='waiting',${WSM}`); if (w.dirty) await wake(id, nm) }
      } else {
        const wd = cDir.delete(id), cur = cw.get(id)
        if (cur?.dirty) await wake(id, C)
        else if (wd) await wake(id, C, undefined, { fc: true })
        else if (!cur && hasBar(id, C)) cw.set(id, { since: sf(id)?.read ?? 0, mo: true, dirty: false })
      }
      await checkBudget(id)
    } else if (ev === "execution.failed") {
      busy.delete(sid)
      const eo = data?.error ?? data?.reason ?? "execution failed", info = classifyProviderError(eo), isC = role === C
      const msg = eMsg(data?.error?.message ?? eo), cur = curRefOf(sid, b, data?.model), ck = cur ? mkKey(cur) : null
      const rsn = info.kind === "hard_billing" ? BE : info.kind === "transient_rate_limit" ? RL : ""
      if (isC && (gs(id)?.status ?? S_S) === S_S) return
      if (info.kind === NO) {
        if (isC) { capSet(rec, id); await pause(id, undefined, NO); sys(id, `@${C} [blocker] ${C} offline (${NO}): ${msg.slice(0, 200)}.`, [C], K_B); return }
        const w = gw(id, nm); if (!w || w.state === S_K) return
        capSet(rec, id); pRsn.delete(`${id}:${nm}`); uw(id, nm, `state='paused',pause_reason=?,dirty=0,${WSM}`, NO); er(id)
        sys(id, `@${C} [blocker] ${nm} offline (${NO}): ${msg.slice(0, 160)}.`, [C], K_B)
        const sw = gs(id); if (sw?.status === S_A && !countSt(lw(id)).wk && !inF(sw.coordinatorSessionId)) await pause(id, undefined, NO)
        return
      }
      if (rsn && (isC || gw(id, nm))) {
        markE(ck, info); const hp = await tryHop(sid, b, cur)
        if (hp) { if (!isC) uw(id, nm, "state='waiting',dirty=1"); await wake(id, nm, `fallback ${mkKey(hp)}; resume`, isC ? { fc: true } : undefined); return }
        putCap(pRsn, `${id}:${nm}`, { reason: rsn, provider: cur?.providerID, model: ck ?? undefined })
      }
      const fix = (t: string) => `Run /swarm model ${t}<provider/id> and /swarm resume.`
      if (isC) {
        await pause(id, undefined, rsn || CF)
        sys(id, `@${C} [blocker] ${C} failed${rsn ? ` (${rsn})` : ""}: ${msg.slice(0, 200)}. Swarm paused. ${rsn ? fix("") : "Check error and run /swarm resume."}`, [C], K_B); return
      }
      if (rsn && gw(id, nm)) {
        uw(id, nm, "state='paused',pause_reason=?,dirty=0", rsn); er(id)
        const sw = gs(id), noRun = Boolean(sw?.status === S_A && !anyRun(id, nm, sw.coordinatorSessionId))
        if (noRun) await pause(id, undefined, rsn)
        const br = await evalBars(id), bt = `${nm} paused (${rsn}${ck ? `: ${ck}` : ""}): ${msg.slice(0, 160)}. ${fix(`${nm} `)}`
        sys(id, `@${C} [blocker] ${bt}`, [C], K_B)
        if (!noRun && !br.woke.has(C) && sw && !(cExh(sw.coordinatorSessionId) && !nextFb(null))) await wake(id, C, bt, { fc: true })
        return
      }
      const ft = `${nm} failed: ${msg.slice(0, 240)}`
      uw(id, nm, "state='stopped',pause_reason=NULL,dirty=0"); sys(id, `@${C} [blocker] ${ft}`, [C], K_B); er(id)
      if (!(await evalBars(id)).woke.has(C)) await wake(id, C, ft, { fc: true })
    } else if (ev === "execution.interrupted") {
      busy.delete(sid); if (data?.reason === "shutdown") return
      if (role === C) { if (gs(id)?.status === S_A) for (const w of lw(id)) if (w.state === S_W) await intr(w.sessionId) }
      else if (gw(id, nm)?.dirty) await wake(id, nm)
    } else if (ev === "step.ended") {
      if (role === WK) { uw(id, nm, "last_activity_at=?", ts); stl.delete(`${id}:${nm}`) }
      const t = data?.tokens ?? {}, sp = Number.isFinite(t.input) || Number.isFinite(t.output) || Number.isFinite(t.reasoning)
      const add = Math.max(0, sp ? num(t.input) + num(t.output) + num(t.reasoning) : num(t.total) - num(t.cache?.read)), cost = Math.max(0, num(data?.cost))
      if (add > 0 || cost > 0) { us(id, "tokens_used=tokens_used+?,cost_usd=cost_usd+?", add, cost); emit("budget.updated", { swarmId: id }); await checkBudget(id) }
    } else if (ev === "deleted") {
      dropSid(sid)
      if (role === C) await stopSwarm(id, "coordinator_deleted")
      else { pRsn.delete(`${id}:${nm}`); releaseLeases(st, id, nm, "session.deleted"); uw(id, nm, "state='stopped',pause_reason='deleted',dirty=0"); d.unbindSession(sid); await evalBars(id) }
    } else if (ev === "moved" && role === WK && typeof data?.directory === "string" && gw(id, nm)?.workspace === W) uw(id, nm, "worktree_path=?", data.directory)
    else if (ev === "agent.selected" && role === WK && typeof data?.agent === "string") uw(id, nm, "agent=?", data.agent)
  }
  const tickWatchdog = async (jumpMs = 0) => {
    const ts = now(), nd = Math.max(10_000, cfg.stall_nudge_ms)
    for (const sw0 of qa(`${SW_SEL}status='active'`).map(mapS)) {
      const id = sw0.id
      if (jumpMs > 0) shift(id, jumpMs, ts)
      const sw = jumpMs > 0 ? (gs(id) ?? sw0) : sw0, csid = sw.coordinatorSessionId
      if (await isSessionHalted(csid)) { await pause(id, undefined, "halted"); continue }
      pruneExpiredLeases(st, id, ts); await checkBudget(id)
      if (gs(id)?.status !== S_A) continue
      const ws = lw(id)
      if (!ws.length && !bars(id).length && !inF(csid) && ts - Math.max(sw.createdAt, sw.updatedAt) >= Math.max(IDLE_MS, nd)) {
        await stopSwarm(id, "idle_empty"); continue
      }
      for (const w of ws) {
        if (w.state !== S_W || ts - w.lastActivityAt < nd) continue
        const k = `${id}:${w.name}`
        if (w.nudgeCount < 2 && ts - w.lastActivityAt < nd * 2) {
          uw(id, w.name, "nudge_count=nudge_count+1,last_activity_at=?", ts)
          await send(w.sessionId, `[SWARM WATCHDOG] Idle ${Math.round((ts - w.lastActivityAt) / 1000)}s. Report progress or [blocker].`, "steer").catch(() => {})
        } else if (!stl.has(k)) { stl.add(k); await blk(id, `${w.name} stalled (nudges=${w.nudgeCount})`, `${w.name} stalled`) }
      }
      const { wk, wt, ps } = countSt(ws), dk = `${id}:deadlock`
      if (wk > 0) { idle.delete(id); continue }
      if (!wt && !ps) continue
      if (ps > 0 && ws.some((w) => w.state === S_P && (w.pauseReason === NO || w.pauseReason === RS))) { idle.delete(id); if (!inF(csid) && ws.some((w) => w.state === S_P && w.pauseReason === NO)) await pause(id, undefined, NO); continue }
      const hb = wt > 0 && +(q<{ n: number }>(`SELECT COUNT(*) AS n ${BR_OPEN} AND created_at<=?`, id, ts - nd)?.n ?? 0) > 0
      const nb = !hb && cw.has(id)
      if (!nb) idle.delete(id)
      else if (!idle.has(id)) putCap(idle, id, ts)
      if (!stl.has(dk) && (hb || (nb && ts - idle.get(id)! >= nd))) {
        stl.add(dk)
        await blk(id, `swarm deadlocked (0 working, ${wt} waiting, ${hb ? "open barrier" : `${ps} paused`})`, "deadlock")
      }
    }
  }
  return {
    getSwarm: gs, getSwarmBySession: (sid: string) => { const b = d.getBinding(sid); return b ? gs(b.swarmId) : null },
    getWorker: gw, listWorkers: lw, headSeq, budgetPct, noteCompaction, noteBoardRead, isPollingRead, dispose,
    buildContextDelta, getStatus, startSwarm, setTitle, addWorkers, post, wait, scheduleWake: wake,
    killWorker, killAll, stopSwarm, pause, resume, steer, switchModel, noteCoordModelSwitch, merge,
    saveCheckpoint, listCheckpoints, restoreCheckpoint, onEvent, onRetry, tickWatchdog,
    pendingTargets: (id: string, ts: readonly string[], a = 0) => barSt(id, ts, a).pending,
  }
}
export type SwarmRuntime = ReturnType<typeof createRuntime>
