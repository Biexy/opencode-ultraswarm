import type { DerivedThreadView, PauseReasonValue, PendingPrompt, RetryInfo, UiSnapshot, UiSnapshotInput, WorkspaceMode } from "./types.ts"

const A = <T = unknown>() => ({ "~standard": { version: 1 as const, vendor: "usw", validate: (value: unknown) => ({ value: value as T }) } })
const M = <I, O>() => ({ input: A<I>(), output: A<O>() }), E = <T>() => ({ schema: A<T>() })
const O = "barriers,unmerged,diffStats,clockPaused,postStop,endedAt,endedReason,settledCount,salvageRef,baseRef,planView,queuedCount,permCount,blockedOn".split(",")

export const SWARM_RPC_ID = "ultraswarm.v1"
export interface RpcWorker {
  name: string; sessionId: string; state: string; model: string | null; turnsUsed: number
  workspace: string; mergedAt?: number | null; pauseReason?: PauseReasonValue | null
  turns?: number; ws?: WorkspaceMode | (string & {}); readOnly?: boolean; roleLabel?: string | null; salvageRef?: string | null; baseRef?: string | null; deps?: string[]
  pendingPrompt?: PendingPrompt; queuedReason?: string; retryInfo?: RetryInfo
}
export type RpcClientKind = "tui" | "gui"
export interface RpcClientInput { client?: RpcClientKind; clientId?: string }
export interface RpcSnapshotInput extends RpcClientInput { sessionID?: string }
export interface RpcBoardInput extends RpcClientInput { sessionID?: string }
export interface RpcDiffInput extends RpcClientInput { sessionID?: string; worker: string; salvage?: boolean }
export interface RpcDiffResult { ok: boolean; worker: string; diff: string; truncated?: boolean; error?: string }
export interface RpcSpoolInput extends RpcClientInput { sessionID?: string; seq: number }
export interface RpcSpoolResult { ok: boolean; seq: number; body: string; truncated?: boolean; error?: string }
export type RpcControlAction = "merge" | "merge_all" | "pause" | "resume" | "kill" | "stop" | "respawn" | "model"
export interface RpcControlInput extends RpcClientInput {
  sessionID: string; action: RpcControlAction; target?: string; model?: string; force?: boolean; extend?: boolean
}
export interface RpcControlResult { ok: boolean; message: string; data?: Record<string, unknown> }
export interface RpcSwarmSummary {
  id: string; title: string; status: string; coordinatorSessionId: string; createdAt: number
  maxMinutes: number; tokensUsed: number; maxTokens: number; turnsUsed: number
  pauseReason?: PauseReasonValue; pausedAt?: number | null; endedAt?: number | null; endedReason?: string | null; baseRef?: string | null
}
export interface RpcSnapshot {
  swarm: RpcSwarmSummary
  head: number; budgetPct: number; barriers: number; barrierTargets: string[]; unmerged: number; workers: RpcWorker[]
  clockPaused?: boolean; postStop?: boolean; endedAt?: number | null; endedReason?: string | null; settled?: number; settledCount?: number
  queuedCount?: number; permCount?: number; blockedOn?: string[]; planDone?: number; planTotal?: number; planView?: DerivedThreadView[]
}
export interface RpcToast { title?: string; message: string; variant: "info" | "success" | "warning" | "error"; sessionID?: string }
export interface RpcChanged { sessionID: string; snapshot: RpcSnapshot | null }

export function buildBoardSnapshot(i: UiSnapshotInput): UiSnapshot {
  const { swarm: w, workers, leases, messages } = i, s = w?.status, M0 = Math.max
  let q = +(i.headSeq ?? 0) || 0
  for (const m of messages) if (+m.seq > q) q = +m.seq
  const e = !w ? 0 : s === "stopped" ? i.endedAt ?? w.endedAt ?? w.updatedAt : s === "paused" ? w.pausedAt ?? w.updatedAt : i.now ?? Date.now()
  const a = w ? M0(0, e - w.createdAt) : 0, p = (u: number, m: number | null) => (m! > 0 ? (u * 100) / m! : 0)
  const t = w?.tokensUsed ?? 0, m = w?.maxTokens ?? 0, n = w?.maxMinutes ?? 0, c = w?.costUsd ?? 0, d = w?.maxCostUsd ?? null
  const o: UiSnapshot = {
    swarm: w, workers: workers.map((x) => (x.sessionId?.startsWith("queued:") ? { ...x, sessionId: "" } : x)), leases, messages: messages.slice(-500),
    stats: { headSeq: q, tokens: t, turns: w?.turnsUsed ?? 0, elapsedMs: a, budgetPct: w ? Math.round(M0(p(t, m), p(a, n * 6e4), p(c, d))) : 0, costUsd: c, maxTokens: m, maxMinutes: n, maxCostUsd: d },
  }
  if (i.clockPaused ?? w?.clockPaused ?? (w && s !== "active")) o.stats.clockPaused = true
  for (const k of O) { const v = (i as any)[k]; if (v !== undefined) (o as any)[k] = Array.isArray(v) ? [...v] : v }
  return o
}

export const SWARM_RPC = {
  id: SWARM_RPC_ID,
  methods: {
    snapshot: M<RpcSnapshotInput, RpcSnapshot | null>(), board: M<RpcBoardInput, UiSnapshot | null>(),
    diff: M<RpcDiffInput, RpcDiffResult>(), spool: M<RpcSpoolInput, RpcSpoolResult>(),
    control: M<RpcControlInput, RpcControlResult>(), doctor: M<RpcClientInput, Record<string, unknown>>(),
    ping: M<RpcClientInput, { ok: true }>(), bye: M<RpcClientInput, { ok: true }>(),
  },
  events: { changed: E<RpcChanged>(), toast: E<RpcToast>() },
} as const
