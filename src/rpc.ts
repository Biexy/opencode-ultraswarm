import type { PauseReasonValue, WorkspaceMode } from "./types.ts"

const anySchema = <T = unknown>() => ({ "~standard": { version: 1 as const, vendor: "usw", validate: (value: unknown) => ({ value: value as T }) } })

export const SWARM_RPC_ID = "ultraswarm.v1"
export interface RpcWorker {
  name: string; sessionId: string; state: string; model: string | null; turnsUsed: number
  workspace: string; mergedAt?: number | null; pauseReason?: PauseReasonValue | null
  turns?: number; ws?: WorkspaceMode | (string & {}); readOnly?: boolean; salvageRef?: string | null; baseRef?: string | null
}
export type RpcClientKind = "tui" | "gui"
export interface RpcClientInput { client?: RpcClientKind; clientId?: string }
export interface RpcSnapshotInput extends RpcClientInput { sessionID?: string }
export interface RpcSwarmSummary {
  id: string; title: string; status: string; coordinatorSessionId: string; createdAt: number
  maxMinutes: number; tokensUsed: number; maxTokens: number; turnsUsed: number
  pauseReason?: PauseReasonValue; pausedAt?: number | null; endedAt?: number | null; endedReason?: string | null; baseRef?: string | null
}
export interface RpcSnapshot {
  swarm: RpcSwarmSummary
  head: number; budgetPct: number; barriers: number; barrierTargets: string[]; unmerged: number; workers: RpcWorker[]
  clockPaused?: boolean; postStop?: boolean; endedAt?: number | null; endedReason?: string | null; settled?: number; settledCount?: number
}
export interface RpcToast { title?: string; message: string; variant: "info" | "success" | "warning" | "error"; sessionID?: string }
export interface RpcChanged { sessionID: string; snapshot: RpcSnapshot | null }

export const SWARM_RPC = {
  id: SWARM_RPC_ID,
  methods: {
    snapshot: { input: anySchema<RpcSnapshotInput>(), output: anySchema<RpcSnapshot | null>() },
    ping: { input: anySchema<RpcClientInput>(), output: anySchema<{ ok: true }>() },
    bye: { input: anySchema<RpcClientInput>(), output: anySchema<{ ok: true }>() },
  },
  events: {
    changed: { schema: anySchema<RpcChanged>() },
    toast: { schema: anySchema<RpcToast>() },
  },
} as const
