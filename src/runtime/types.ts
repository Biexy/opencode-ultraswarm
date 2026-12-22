import type { BoardReadItem } from "../board.ts"
import type { MergeResult } from "../worktree.ts"
import { crypto, normalizeRelPath } from "../security.ts"
import type {
  BarrierRecord, CallerContext, DiagCode, DiagEntry, DoctorCounters, LeaseMode, LeaseRecord,
  MessageKind, ModelRef, PendingPrompt, QueuedSpec, RetryInfo, SalvageInfo, SessionBinding,
  SwarmConfig, SwarmRecord, V2Context, WorkerRecord, WorkspaceMode,
} from "../types.ts"

export type ProviderErrorKind = "hard_billing" | "transient_rate_limit" | "network_offline" | "other"
export interface ProviderErrorInfo { kind: ProviderErrorKind; scope: "provider" | "model"; reason: string }
export interface RuntimeDeps {
  store: import("../store.ts").SwarmStore; config: SwarmConfig; getCtx: (sid?: string) => V2Context | undefined
  bindSession: (sid: string, binding: SessionBinding) => void; unbindSession: (sid: string) => void
  getBinding: (sid: string) => SessionBinding | undefined; getCaller?: (sid: string) => CallerContext | undefined
  onModelChanged?: (sid: string, model: ModelRef) => void; onSwarmsChanged?: (activeCount: number) => void
  onSwarmStopped?: (coordSid: string, reason: string) => void; emitUi?: (event: string, data: unknown) => void
  recovered?: Set<string>; now?: () => number
}
export interface AddWorkersInput {
  name: string; brief: string; role?: string; roleLabel?: string; role_label?: string; workers?: AddWorkersInput[]
  tasks?: string[]; n?: number; homogeneous?: boolean; agent?: string; model?: string; tier?: string; variant?: string
  workspace?: WorkspaceMode; baseRef?: string; base_ref?: string; adopt?: string
  leases?: string[]; shardLeases?: string[]; shard_leases?: string[]; readLeases?: string[]; read_leases?: string[]
  leaseMode?: LeaseMode; readOnly?: boolean; dryRun?: boolean; dependsOn?: string[]; depends_on?: string[]
}
export interface WaitInput { since?: number; mentionsOnly?: boolean; waitFor?: string[] | "all" }
export interface WaitResult {
  ok?: boolean; parked: boolean; since: number; head: number; nextSince: number; after_seq?: number
  messages?: BoardReadItem[]; barrier_met?: boolean; barrier_broken?: boolean; reason?: string; provider?: string
  model?: string; done?: string[]; pending?: string[]; waiting_on?: string[]; failed?: string[]
  salvage?: Record<string, unknown>; error?: string; hint?: string
}
export type MergeResultEx = MergeResult & {
  hint?: string; mergedWorkers?: string[]; failed?: Array<{ name: string; reason: string; conflicts?: string[]; violations?: string[] }>
}
export interface CoordWait { since: number; mentionsOnly: boolean; dirty: boolean }
export interface WakeOpts { force?: boolean; allowPaused?: boolean }
export interface PollEntry { swarmId: string; head: number; count: number; key: string }
export interface ExhaustEntry { until: number; monoUntil: number; reason: string; kind: ProviderErrorKind; code: string }
export interface PauseInfo { reason: string; provider?: string; model?: string }
export interface SelfInterruptEntry { at: number; gen: number }
export interface PendingPromptEntry extends PendingPrompt { id: string; notified?: boolean; timer?: ReturnType<typeof setTimeout> }
export interface SwarmMeta { swarm: SwarmRecord; head: number; coordRead: number }

export interface RuntimeState {
  busy: Map<string, number>; waking: Set<string>; coordDirty: Set<string>; stalled: Set<string>
  coordWaits: Map<string, CoordWait>; lastPark: Map<string, { since: number; mentionsOnly: boolean }>
  polls: Map<string, PollEntry>; idleSince: Map<string, number>; queuedSpecs: Map<string, QueuedSpec>
  savedLeases: Map<string, string[]>; pumping: Set<string>; pumpRerun: Set<string>
  pumpTimers: Map<string, ReturnType<typeof setTimeout>>; lastLaunchAt: Map<string, number>
  exhausted: Map<string, ExhaustEntry>; pauseInfo: Map<string, PauseInfo>; coordFallback: Map<string, number>
  retryCount: Map<string, number>; waitStrikes: Map<string, number>; turnGen: Map<string, number>
  salvageMap: Map<string, SalvageInfo>; rePinged: Set<string>; coordDeferred: Map<string, string>
  probeOrigins: Set<string>; variantCache: Map<string, Set<string> | null>; pendingModels: Map<string, ModelRef>
  selfInterrupt: Map<string, SelfInterruptEntry>; stage2ResetAt: Map<string, number>
  stage2Gen: Map<string, number>; streamReset: Set<string>; sseIsolated: Set<string>; pendingAutoResume: Map<string, number>
  roleLabels: Map<string, string>; pendingPrompts: Map<string, PendingPromptEntry[]>; retryInfos: Map<string, RetryInfo>
  recovered: Set<string>; diagRing: DiagEntry[]; counters: DoctorCounters
  variantsAt: number; offlineAt: number; probeStep: number; flapCount: number; lastResumeAt: number
  probeTimer: ReturnType<typeof setTimeout> | null; lastWall: number; lastMono: number
}

export interface RuntimeHooks {
  evaluateBarriers: (swarmId: string) => Promise<{ fired: string[]; woke: Set<string> }>
  scheduleWake: (swarmId: string, name: string, note?: string, opts?: WakeOpts) => Promise<boolean>
  pumpScheduler: (swarmId: string) => Promise<void>
  drainCoord: (swarmId: string, sid: string, fallbackPump?: boolean) => Promise<void>
  onTurnEnd: (sid: string) => void
  blockerEscalation: (swarmId: string, text: string, skipCoord?: boolean) => Promise<void>
  finishDeferredPause: (swarmId: string) => Promise<void>
  pause: (swarmId: string, name?: string, reason?: string) => Promise<{ ok: boolean; reason?: string }>
  resume: (swarmId: string, name?: string, extend?: boolean, auto?: boolean) => Promise<{ ok: boolean; reason?: string }>
  stopSwarm: (swarmId: string, reason?: string, force?: boolean, skipCoord?: boolean) => Promise<boolean>
  killWorker: (swarmId: string, name: string, reason?: string, force?: boolean) => Promise<Record<string, any>>
  killAll: (swarmId: string, reason?: string, force?: boolean) => Promise<{ ok: boolean; killed: string[]; blocked: Record<string, any>[] }>
  rollbackWorker: (swarmId: string, name: string) => Promise<{ ok: boolean; error?: string }>
  checkBudget: (swarmId: string) => Promise<void>
  armOfflineProbe: () => void
  saveCheckpoint: (swarmId: string, opts: { label?: string; reason: string; protectId?: string }) => Promise<any>
  salvageWorktreeSafe: (swarm: SwarmRecord, worker: WorkerRecord, reason: string) => Promise<SalvageInfo | null>
  worktreeCheck: (swarm: SwarmRecord, worker: WorkerRecord) => Promise<{ info: any; ok: boolean; dirty: boolean }>
  pauseWorkerAndNotify: (
    swarmId: string, swarm: SwarmRecord | null, worker: WorkerRecord, state: string,
    reason: string, salvageReason: string | 0, formatMsg: (suffix: string) => string, skipCoord?: boolean,
  ) => Promise<void>
  switchModel: (swarmId: string, name: string | undefined, spec: string | ModelRef, variant?: string, force?: boolean) => Promise<ModelRef & { deferred?: number }>
  sendSessionText: (sid: string, text: string, delivery: "queue" | "steer", resume?: boolean) => Promise<void>
}

export interface RuntimeCtx { deps: RuntimeDeps; state: RuntimeState; hooks: RuntimeHooks }

export const ROLE_COORD = "coordinator", ROLE_WORKER = "worker", WS_WORKTREE = "worktree"
export const PARKED_HINT = "Parked; end turn (0 tools).", TTL_BILLING_MS = 900_000, TTL_RL_MS = 60_000
export const PROBE_DELAYS = [5_000, 15_000, 30_000], VARIANT_ORDER = ["low", "medium", "high", "max"]
export const RES_NOT_FOUND = { ok: false, reason: "not_found" as const }, RES_NOOP = { ok: false, reason: "noop" as const }, RES_OK = { ok: true }
export const MAX_QUEUE_JSON_BYTES = 65_536, SCOPED_SENTINEL = "\x01scoped"
export const BREAKER_REASONS = new Set(["billing_exhausted", "rate_limited", "max_turns", "interrupted", "manual", "stalled", "restarted", "dependency_failed"])
export const BOOL_COLS = new Set(["budget_warned", "read_only", "mentions_only", "dirty", "post_compact"])
export const WORKER_SELECT_COLS =
  "swarm_id,name,session_id,agent,model,variant,workspace,worktree_path,branch,base_ref,state,read_only," +
  "wait_since,mentions_only,dirty,last_read_seq,last_activity_at,nudge_count,turns_used,fallback_index," +
  "created_at,updated_at,merged_at,merged_commit,merged_branch_sha,pause_reason,deps_json,role_label"
export const STATE_SHORT: Record<string, string> = { queued: "queue", working: "work", waiting: "wait", stopped: "stop" }
export const PAUSE_TITLE: Record<string, string> = {
  network_offline: "P:net", restarted: "P:rst", billing_exhausted: "P:bill", rate_limited: "P:rl",
  max_turns: "P:turn", interrupted: "P:int", manual: "P:man", stalled: "P:stl", halted: "P:hlt", dependency_failed: "P:dep",
}
export const MERGE_HINTS: Array<[string, string]> = [
  ["dirty worktree", "Ask worker to git add+commit, then retry merge."],
  ["dirty base", "Clean/commit base repo, then retry swarm merge."],
  ["unleased", "Ask worker to revert unleased files, or kill(force:true)."],
  ["fast-forward", 'Retry swarm({action:"merge", name, mode:"squash"}).'],
  ["untracked", "Remove conflicting untracked base files, then retry merge."],
]

export const isStr = (v: unknown): v is string => typeof v === "string"
export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
export const isRec = (v: unknown): v is Record<string, unknown> => !!(v && typeof v === "object" && !Array.isArray(v))
export const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
export const trimStr = (v: unknown) => (isStr(v) ? v.trim() : "")
export const normWorker = (s: string) => trimStr(s).toLowerCase().replace(/^@/, "")
export const numOr0 = (v: unknown) => (isNum(v) ? v : 0)
export const capStr = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 3)}...`)
export const clamp = (v: number, hi: number) => Math.min(hi, Math.max(0, Math.floor(v)))
export const toSec = (until: number, nowMs: number) => Math.max(1, Math.ceil((until - nowMs) / 1000))
export const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms) })
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
export const genId = (prefix: string) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`
export const notFoundMsg = (name: string) => `worker not found: ${name}`
export const throwErr: (msg: string) => never = (msg) => { throw new Error(msg) }
export const stripSlash = (s: string) => s.replace(/\/+$/, "")
export const normLeasePath = (p: string, root: string) => { const t = trimStr(p); return t ? normalizeRelPath(t, root)?.replace(/\/+$/, "") ?? null : null }
export const sameDir = (a: string, b: string) => {
  const x = stripSlash(a.replace(/\\/g, "/")), y = stripSlash(b.replace(/\\/g, "/"))
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y
}
export const cleanObj = <T extends Record<string, any>>(o: T): T => { for (const k in o) if (o[k] === undefined) delete o[k]; return o }
export const failObj = (reason: string, conflicts?: string[], hint?: string) => cleanObj({ ok: false as boolean, reason, conflicts, hint })
export const errObj = (error: string) => ({ ok: false as boolean, error })
export const putBounded = <K, V>(map: Map<K, V>, key: K, val: V, cap = 128) => {
  if (!map.delete(key) && map.size >= cap) { const first = map.keys().next().value; if (first !== undefined) map.delete(first) }
  map.set(key, val)
}
export const makeMergeResult = (mode: import("../types.ts").MergeMode, ok: boolean, reason: string, extra?: Partial<MergeResultEx>): MergeResultEx => ({
  ok, mode, clean: ok, merged: false, files: [], violations: [], conflicts: [], reason, ...extra,
})
export const mergeHint = (r: MergeResult) =>
  r.ok ? undefined : r.conflicts.length ? "Check diff, resolve or kill(force:true) and respawn." : MERGE_HINTS.find(([k]) => (r.reason ?? "").includes(k))?.[1]
export const dfsMap = (adj: Map<string, string[]>, starts: readonly string[]) => {
  const seen = new Set<string>(), stack = [...starts]
  while (stack.length) {
    const cur = stack.pop()!
    if (!seen.has(cur)) { seen.add(cur); for (const next of adj.get(cur) ?? []) stack.push(next) }
  }
  return seen
}
export const makeBarrierBroken = (b: { done: string[]; failed: string[]; pending: string[]; blocker?: PauseInfo; salvage: Record<string, unknown> }, barrier?: string) => cleanObj({
  barrier_broken: true, barrier, reason: b.blocker?.reason, provider: b.blocker?.provider, model: b.blocker?.model,
  failed: b.failed, done: b.done, pending: b.pending, salvage: Object.keys(b.salvage).length ? b.salvage : undefined,
  hint: 'Call swarm({action:"status"}), then model/respawn/kill failed workers.',
})
export const isLive = (w: WorkerRecord) => w.state !== "killed"
export const isQueued = (w: WorkerRecord) => w.state === "queued" || w.sessionId.startsWith("queued:")
export const isWorktree = (w: WorkerRecord) => w.workspace === WS_WORKTREE
export const isRecoverablePause = (w: WorkerRecord) => w.state === "paused" && (w.pauseReason === "network_offline" || w.pauseReason === "restarted")
export const isUnusableCoordPause = (reason: string | null | undefined) => reason === "billing_exhausted" || reason === "rate_limited" || reason === "coordinator_failed"
export const bKey = (swarmId: string, name: string) => `${swarmId}:${name}`
export const monoNow = () => globalThis.performance?.now() ?? Date.now()
export const modelKey = (m: ModelRef) => `${m.providerID}/${m.id}`

export const clearWorkerPrompts = (state: RuntimeState, swarmId: string, name: string) => {
  const k = bKey(swarmId, name), xs = state.pendingPrompts.get(k)
  if (!xs) return false
  for (const x of xs) if (x.timer) clearTimeout(x.timer)
  state.pendingPrompts.delete(k)
  return xs.length > 0
}
export const clearSwarmPrompts = (state: RuntimeState, swarmId: string) => {
  const prefix = `${swarmId}:`
  for (const [k, xs] of [...state.pendingPrompts]) {
    if (!k.startsWith(prefix)) continue
    for (const x of xs) if (x.timer) clearTimeout(x.timer)
    state.pendingPrompts.delete(k)
  }
}
export const clearAllPrompts = (state: RuntimeState) => {
  for (const xs of state.pendingPrompts.values()) for (const x of xs) if (x.timer) clearTimeout(x.timer)
  state.pendingPrompts.clear()
}

export function createRuntimeState(deps: RuntimeDeps): RuntimeState {
  const wall = deps.now ? deps.now() : Date.now(), mono = deps.now ? deps.now() : monoNow()
  return {
    busy: new Map(), waking: new Set(), coordDirty: new Set(), stalled: new Set(),
    coordWaits: new Map(), lastPark: new Map(), polls: new Map(), idleSince: new Map(),
    queuedSpecs: new Map(), savedLeases: new Map(), pumping: new Set(), pumpRerun: new Set(),
    pumpTimers: new Map(), lastLaunchAt: new Map(), exhausted: new Map(), pauseInfo: new Map(),
    coordFallback: new Map(), retryCount: new Map(), waitStrikes: new Map(), turnGen: new Map(),
    salvageMap: new Map(), rePinged: new Set(), coordDeferred: new Map(), probeOrigins: new Set(),
    variantCache: new Map(), pendingModels: new Map(), selfInterrupt: new Map(), stage2ResetAt: new Map(),
    stage2Gen: new Map(), streamReset: new Set(), sseIsolated: new Set(), pendingAutoResume: new Map(),
    roleLabels: new Map(), pendingPrompts: new Map(), retryInfos: new Map(),
    recovered: deps.recovered ?? new Set(), diagRing: [],
    counters: { rpc_drops: 0, send_err: 0, prune_err: 0, pump_err: 0, ckpt_err: 0, sse_bp_drops: 0, git_err: 0 },
    variantsAt: 0, offlineAt: 0, probeStep: 0, flapCount: 0, lastResumeAt: 0, probeTimer: null, lastWall: wall, lastMono: mono,
  }
}
