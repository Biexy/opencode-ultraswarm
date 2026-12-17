export const PLUGIN_ID = "opencode-ultraswarm", REGISTRY_SYMBOL = Symbol.for("opencode.ultraswarm.registry"), POLICY_SYMBOL = Symbol.for("opencode.swarm.policy"), EPHEMERAL_META_KEY = "ultraswarmEphemeral"
export const TOOL_NAMES = ["swarm", "board_post", "board_read", "swarm_wait"] as const, WORKER_TOOL_NAMES = ["board_post", "board_read", "swarm_wait"] as const
export const V2_EVENT_TYPES = [
  "session.created", "session.deleted", "session.moved", "session.agent.selected",
  "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.ended",
] as const

export type SwarmStatus = "active" | "paused" | "stopped"; export type WorkerState = "working" | "waiting" | "paused" | "stopped" | "killed"
export type WorkspaceMode = "inherit" | "worktree"; export type MessageKind = "brief" | "post" | "done" | "blocker" | "system"
export type LeaseMode = "read" | "write"; export type MergeMode = "check" | "ff" | "squash"; export type BarrierStatus = "open" | "fired" | "cancelled"
export type PolicyDecision = boolean | { allowed: boolean; reason?: string }
export interface ModelRef { providerID: string; id: string; variant?: string }
export interface CallerContext { agent?: string; model?: string; variant?: string }
export interface SwarmRecord {
  id: string; title: string; repoRoot: string; coordinatorSessionId: string; status: SwarmStatus; createdAt: number; updatedAt: number
  maxMinutes: number; maxTokens: number; maxCostUsd: number | null; tokensUsed: number; turnsUsed: number; costUsd: number; budgetWarned: boolean; spawnsThisTurn: number; coordReadSeq?: number
  pauseReason?: string | null; pausedAt?: number | null
}
export interface WorkerRecord {
  swarmId: string; name: string; sessionId: string; agent: string; model: string | null; variant: string | null; workspace: WorkspaceMode
  worktreePath: string | null; branch: string | null; baseRef: string | null; state: WorkerState; readOnly?: boolean; waitSince: number; mentionsOnly: boolean
  dirty: boolean; lastReadSeq: number; lastActivityAt: number; nudgeCount: number; turnsUsed: number; fallbackIndex: number; createdAt: number; updatedAt: number
  mergedAt?: number | null; mergedCommit?: string | null; mergedBranchSha?: string | null; pauseReason?: string | null
}
export interface MessageRecord { swarmId: string; seq: number; ts: number; sender: string; kind: MessageKind; mentions: string[]; replyTo: number | null; body: string; spoolPath: string | null; sha256: string | null }
export interface LeaseRecord { swarmId: string; path: string; worker: string; mode: LeaseMode; workspace: WorkspaceMode; grantedAt: number; expiresAt: number }
export interface BarrierRecord { id: string; swarmId: string; waiter: string; waitFor: string[]; notify: string | null; status: BarrierStatus; afterSeq?: number; createdAt: number; firedAt: number | null }
export interface CheckpointRecord { id: string; swarmId: string; label: string | null; reason: string; headSha: string | null; refName: string | null; stateJson: string; createdAt: number }
export interface SwarmBudgetConfig { max_minutes: number; max_tokens: number; max_cost_usd?: number }
export interface SwarmConfig {
  data_dir: string; max_concurrent: number; max_total: number; max_turns_per_worker: number; default_workspace: WorkspaceMode
  lease_ttl_ms: number; stall_nudge_ms: number; ui_idle_ttl_ms: number; budget: SwarmBudgetConfig; tiers: Record<string, string>; fallback_models: string[]; redact_patterns: string[]
}
export interface SpawnPolicyRequest { callerSessionId: string; rootSessionId: string; swarmId: string; worker: string; agent: string; workspace: WorkspaceMode; activeCount: number }
export interface SwarmPolicy {
  id: string; isHalted?: (rootSessionId: string) => boolean | Promise<boolean>; redact?: (text: string, sessionId?: string) => string
  canSpawn?: (req: SpawnPolicyRequest) => PolicyDecision | Promise<PolicyDecision>
  onSpawn?: (info: { parentSessionId: string; childSessionId: string; swarmId: string; worker: string; agent: string }) => void
}
export interface SessionBinding { swarmId: string; role: "coordinator" | "worker"; name: string; repoRoot: string; worktreePath: string | null }
export interface UiBarrier { waiter: string; targets: string[]; sinceSeq: number }
export interface WorkerDiffStat { files: number; ins: number; del: number; stat: string }
export interface UiHandle { url: string; port: number; close: () => Promise<void>; publish: (event: string, data: unknown) => void }
export interface V2Registration { dispose(): Promise<void> | void }
export interface V2ToolResult { content: string; metadata?: Record<string, unknown> }
export interface V2ToolContext { readonly sessionID: string; readonly messageID?: string; readonly agent?: string; readonly id?: string; readonly signal?: AbortSignal; readonly abort?: AbortSignal }
export interface V2ToolDefinition {
  name: string; description: string; input: Record<string, unknown>; options?: { codemode?: boolean; namespace?: string; permission?: string }
  execute: (input: Record<string, unknown>, context: V2ToolContext) => Promise<V2ToolResult>
}
export interface V2Context {
  readonly app?: { readonly name?: string; readonly version?: string }; readonly options?: Record<string, unknown>; readonly model?: { readonly list?: (input?: unknown) => Promise<unknown> }
  readonly location?: { readonly directory?: string; readonly project?: { readonly id?: string; readonly directory?: string; readonly canonical?: string } }
  readonly tool?: {
    transform?: (cb: (draft: { add?: (def: V2ToolDefinition) => void; update?: (id: string, fn: (def: V2ToolDefinition) => void) => void }) => void | Promise<void>) => Promise<V2Registration>
    hook?: (name: "execute.before" | "execute.after", cb: (event: Record<string, unknown>) => Promise<void> | void) => Promise<V2Registration>
  }
  readonly command?: { transform?: (cb: (draft: { add?: (def: { name: string; description?: string; execute: (input: { sessionID?: string; prompt?: { text?: string }; delivery?: string }) => Promise<void> }) => void }) => void | Promise<void>) => Promise<V2Registration> }
  readonly session?: {
    hook?: (name: "context" | "compaction" | "prompt" | "retry", cb: (event: Record<string, unknown>) => Promise<void> | void) => Promise<V2Registration>
    create?: (input: Record<string, unknown>) => Promise<unknown>; remove?: (input: { sessionID: string }) => Promise<unknown>; move?: (input: { sessionID: string; directory: string }) => Promise<unknown>
    interrupt?: (input: { sessionID: string; resume?: boolean }) => Promise<unknown>; get?: (input: { sessionID: string }) => Promise<unknown>; list?: (input?: Record<string, unknown>) => Promise<unknown>
    wait?: (input: { sessionID: string }) => Promise<void>; messages?: (input: Record<string, unknown>) => Promise<unknown>; context?: (input: { sessionID: string }) => Promise<Array<Record<string, unknown>>>
    prompt?: (input: { sessionID: string; text: string; delivery?: "steer" | "queue"; resume?: boolean; metadata?: Record<string, unknown> }) => Promise<unknown>
    synthetic?: (input: { sessionID: string; text: string; description?: string; delivery?: "steer" | "queue"; resume?: boolean; metadata?: Record<string, unknown> }) => Promise<unknown>
    switchModel?: (input: { sessionID: string; model: ModelRef }) => Promise<unknown>; switchAgent?: (input: { sessionID: string; agent: string }) => Promise<unknown>
  }
  readonly event?: { subscribe?: (options?: { types?: readonly string[] }) => AsyncIterable<Record<string, unknown>> }
  readonly rpc?: { register?: (def: unknown, handlers: Record<string, (input: any, ctx?: any) => Promise<unknown>>) => Promise<{ dispose?: () => Promise<void> | void; events?: { emit?: (name: string, payload: unknown) => Promise<void> | void } }> }
}
