const anySchema = <T = unknown>() => ({ "~standard": { version: 1 as const, vendor: "usw", validate: (value: unknown) => ({ value: value as T }) } })

export const SWARM_RPC_ID = "ultraswarm.v1"
export interface RpcWorker {
  name: string; sessionId: string; state: string; model: string | null; turnsUsed: number
  workspace: string; mergedAt?: number | null; pauseReason?: string | null
}
export type RpcClientKind = "tui" | "gui"
export interface RpcClientInput { client?: RpcClientKind }
export interface RpcSnapshot {
  swarm: { id: string; title: string; status: string; coordinatorSessionId: string; createdAt: number; maxMinutes: number; tokensUsed: number; maxTokens: number; turnsUsed: number; pauseReason?: string }
  head: number; budgetPct: number; barriers: number; barrierTargets: string[]; unmerged: number; workers: RpcWorker[]
}
export interface RpcToast { title?: string; message: string; variant: "info" | "success" | "warning" | "error"; sessionID?: string }
export interface RpcChanged { sessionID: string; snapshot: RpcSnapshot | null }

export const SWARM_RPC = {
  id: SWARM_RPC_ID,
  methods: {
    snapshot: { input: anySchema<{ sessionID?: string; client?: RpcClientKind }>(), output: anySchema<RpcSnapshot | null>() },
    ping: { input: anySchema<RpcClientInput>(), output: anySchema<{ ok: true }>() },
    bye: { input: anySchema<RpcClientInput>(), output: anySchema<{ ok: true }>() },
  },
  events: {
    changed: { schema: anySchema<RpcChanged>() },
    toast: { schema: anySchema<RpcToast>() },
  },
} as const
