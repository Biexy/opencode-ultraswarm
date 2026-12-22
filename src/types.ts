declare global { const __USW_VER__: string | undefined }
export const PLUGIN_ID = "opencode-ultraswarm", REGISTRY_SYMBOL = Symbol.for("opencode.ultraswarm.registry"), POLICY_SYMBOL = Symbol.for("opencode.swarm.policy"), EPHEMERAL_META_KEY = "ultraswarmEphemeral"
export const TOOL_NAMES = ["swarm", "board_post", "board_read", "swarm_wait"] as const, WORKER_TOOL_NAMES = ["board_post", "board_read", "swarm_wait"] as const
export const V2_EVENT_TYPES = [
  "session.created", "session.deleted", "session.moved", "session.agent.selected",
  "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.ended",
  "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled",
] as const

export type SwarmStatus = "active" | "paused" | "stopped"
export type WorkerState = "queued" | "working" | "waiting" | "paused" | "stopped" | "killed"
export type DerivedThreadStatus = "pending" | "active" | "blocked" | "unmerged" | "done"
export type PauseReason =
  | "manual" | "budget" | "billing_exhausted" | "rate_limited" | "network_offline"
  | "restarted" | "interrupted" | "max_turns" | "halted" | "deleted" | "coordinator_failed"
export type PauseReasonValue = PauseReason | (string & {})
export type WorkspaceMode = "inherit" | "worktree"
export type MessageKind = "brief" | "post" | "done" | "blocker" | "system"
export type LeaseMode = "read" | "write"
export type MergeMode = "check" | "ff" | "squash"
export type BarrierStatus = "open" | "parked" | "fired" | "cancelled"
export type PolicyDecision = boolean | { allowed: boolean; reason?: string }
export type DiagCode =
  | "DB_OPEN_CORRUPT" | "DB_MIGRATE_ERR" | "LOCK_FOREIGN_PID" | "LOCK_STALE"
  | "PREMERGE_CKPT_FAIL" | "ALL_MODELS_EXHAUSTED" | "MODEL_HOP_OK" | "MODEL_HOP_FAIL"
  | "NETWORK_OFFLINE" | "NETWORK_RECOVERED" | "RPC_DROP" | "RPC_REG_FAIL"
  | "SEND_ERR" | "PRUNE_ERR" | "PUMP_ERR" | "CKPT_ERR" | "SALVAGE_OK" | "SALVAGE_FAIL"
  | "SSE_BP_DROP" | "GIT_ERR" | "SPOOL_CORRUPT"
  | "WATCHDOG_ERR" | "ORPHAN_WT_DIRTY" | "POLICY_DENY" | "POLICY_HALT"
  | "BUSY_EXPIRED" | "CLOCK_SHIFT" | "STALL_DETECTED" | "QUEUE_SPEC_CORRUPT" | "INTERRUPT_TIMEOUT" | "RETRY_CONFLICT"

export interface ModelRef { providerID: string; id: string; variant?: string }
export interface CallerContext { agent?: string; model?: string; variant?: string }
export interface SalvageInfo { refName: string; commitSha: string; dirtyCount: number; branch?: string | null; dirtyFiles?: string[] }
export interface DiagEntry { ts?: number; age_s?: number; code: DiagCode; op: string; swarm_id?: string; worker?: string; errno?: string; status?: number }
export interface DoctorCounters { rpc_drops: number; send_err: number; prune_err: number; pump_err: number; ckpt_err: number; sse_bp_drops: number; git_err: number }
export interface DoctorReport {
  v: string; schema: number
  host: {
    runtime: string; platform: string; uptime_s: number; mem_mb: { rss: number; heap_used: number }
    v2_caps: { create: boolean; update: boolean; move: boolean; interrupt: boolean; synthetic: boolean; switchModel: boolean; rpc: boolean; events: boolean; models: boolean }
    coexist: { policies: number; pump_alive: boolean; watchdog_on: boolean; rpc_bound: boolean; clients: { tui: number; gui: number } }
  }
  db: {
    driver: string; quick_check: string; fk_violations: number
    bytes: { db: number; wal: number; spools: number; spool_files: number }
    counts: { active: number; paused: number; stopped: number; workers_live: number; messages: number; leases: number; barriers_open: number }
    indexes_ok: boolean
  }
  locks_and_ui: {
    pid_locks: Array<{ swarm_id: string; pid_self: boolean; alive: boolean; age_s: number }>
    stale_locks: number; foreign_locks: number
    ui: { running: boolean; port: number | null; clients: number; url_file: "ok" | "missing" | "stale" }
  }
  worktrees_and_refs: {
    active_wt: number; unmerged_stopped_wt: number; orphan_clean_wt: number
    orphan_dirty_wt: Array<{ id: string; dirty_count: number; ahead: number }>
    orphan_branches: number; orphan_ckpt_refs: number
  }
  breakers: Array<{ key: string; kind: string; ttl_s: number; code?: string }>
  registry: { instances: number; sessions: number; callers: number; diff_cache: number; rpc_timers: number; busy: number }
  counters: DoctorCounters
  last_errors: DiagEntry[]
}
export interface PlanThread { id: string; title: string; goal?: string; tasks: string[] }
export interface SwarmPlan { goal?: { title: string; line?: string }; threads: PlanThread[] }
export interface DerivedThreadView { id: string; title: string; status: DerivedThreadStatus; done: number; total: number; workers: string[] }
export type WaitForSpec = string[] | "all"
export interface MergeOptions { all?: boolean; mode?: MergeMode; message?: string }
export interface AddWaveWorkerSpec {
  name: string; brief: string; role?: string; roleLabel?: string; role_label?: string; workspace?: WorkspaceMode
  leases?: string[]; shardLeases?: string[]; shard_leases?: string[]; readLeases?: string[]; read_leases?: string[]
  leaseMode?: LeaseMode; lease_mode?: LeaseMode; readOnly?: boolean; read_only?: boolean
  dependsOn?: string[]; depends_on?: string[]; tasks?: string[]; n?: number; homogeneous?: boolean
  agent?: string; model?: string; tier?: string; variant?: string; baseRef?: string; base_ref?: string; adopt?: string
}
export interface RecipeWorkerSpec {
  name: string; role?: string; roleLabel?: string; workspace?: WorkspaceMode; leases?: string[]; readOnly?: boolean
  dependsOn?: string[]; brief: string; tier?: string; model?: string
}
export interface RecipeSpec { name: string; description: string; title?: string; workers: RecipeWorkerSpec[] }
export interface SwarmRecord {
  id: string; title: string; repoRoot: string; coordinatorSessionId: string; status: SwarmStatus; createdAt: number; updatedAt: number
  maxMinutes: number; maxTokens: number; maxCostUsd: number | null; tokensUsed: number; turnsUsed: number; costUsd: number; budgetWarned: boolean; spawnsThisTurn: number; coordReadSeq?: number
  pauseReason?: PauseReasonValue | null; pausedAt?: number | null
  budgetPct?: number; clockPaused?: boolean; postStop?: boolean; endedAt?: number | null; endedReason?: string | null; settledCount?: number; baseRef?: string | null
  plan?: SwarmPlan | null; postCompact?: boolean
}
export interface PendingPrompt { id?: string; kind: "perm" | "ask"; action: string; summary: string; since: number }
export interface RetryInfo { attempt: number; delayMs: number; reason: string; at: number }
export interface WorkerRecord {
  swarmId: string; name: string; sessionId: string; agent: string; model: string | null; variant: string | null; workspace: WorkspaceMode
  worktreePath: string | null; branch: string | null; baseRef: string | null; state: WorkerState; readOnly?: boolean; waitSince: number; mentionsOnly: boolean
  dirty: boolean; lastReadSeq: number; lastActivityAt: number; nudgeCount: number; turnsUsed: number; fallbackIndex: number; createdAt: number; updatedAt: number
  mergedAt?: number | null; mergedCommit?: string | null; mergedBranchSha?: string | null; pauseReason?: PauseReasonValue | null
  salvageRef?: string | null; salvage?: SalvageInfo | null; deps?: string[]; adoptFrom?: string | null; roleLabel?: string | null
  pendingPrompt?: PendingPrompt; queuedReason?: string; retryInfo?: RetryInfo
}
export interface MessageRecord { swarmId: string; seq: number; ts: number; sender: string; kind: MessageKind; mentions: string[]; replyTo: number | null; body: string; spoolPath: string | null; sha256: string | null }
export interface LeaseRecord { swarmId: string; path: string; worker: string; mode: LeaseMode; workspace: WorkspaceMode; grantedAt: number; expiresAt: number }
export interface BarrierRecord { id: string; swarmId: string; waiter: string; waitFor: string[]; notify: string | null; status: BarrierStatus; afterSeq?: number; createdAt: number; firedAt: number | null }
export interface CheckpointRecord { id: string; swarmId: string; label: string | null; reason: string; headSha: string | null; refName: string | null; stateJson: string; createdAt: number }
export interface SwarmBudgetConfig { max_minutes: number; max_tokens: number; max_cost_usd?: number }
export interface SwarmConfig {
  data_dir: string; max_concurrent: number; max_total: number; max_turns_per_worker: number; default_workspace: WorkspaceMode
  lease_ttl_ms: number; stall_nudge_ms: number; budget: SwarmBudgetConfig; tiers: Record<string, string>; fallback_models: string[]; redact_patterns: string[]
  worktree_link_paths?: string[]
}
export interface SpawnPolicyRequest { callerSessionId: string; rootSessionId: string; swarmId: string; worker: string; agent: string; workspace: WorkspaceMode; activeCount: number }
export interface SpawnNotifyInfo { parentSessionId: string; childSessionId: string; swarmId: string; worker: string; agent: string; worktreePath?: string | null }
export interface SwarmPolicy {
  id: string; isHalted?: (rootSessionId: string) => boolean | Promise<boolean>; redact?: (text: string, sessionId?: string) => string
  canSpawn?: (req: SpawnPolicyRequest) => PolicyDecision | Promise<PolicyDecision>
  onSpawn?: (info: SpawnNotifyInfo) => void
}
export interface RegistrySymbolApi {
  isCoordinatorParked(sid: string): boolean
  isWorkerSession(sid: string): boolean
  getWorktreePath(sid: string): string | null
  haltSession(sid: string): Promise<boolean> | boolean
}
export interface SessionBinding { swarmId: string; role: "coordinator" | "worker"; name: string; repoRoot: string; worktreePath: string | null }
export interface UiBarrier { waiter: string; targets: string[]; sinceSeq: number }
export interface UiDiffFile { path: string; adds: number; dels: number; binary?: boolean }
export interface WorkerDiffStat { files: number; ins: number; del: number; stat: string; entries?: UiDiffFile[]; truncated?: boolean; salvageRef?: string | null; baseRef?: string | null }
export interface UiStats {
  headSeq: number; tokens: number; turns: number; elapsedMs: number; budgetPct: number; costUsd: number
  maxTokens: number; maxMinutes: number; maxCostUsd: number | null; clockPaused?: boolean
}
export interface UiSnapshotInput {
  swarm: SwarmRecord | null; workers: readonly WorkerRecord[]; leases: readonly LeaseRecord[]; messages: readonly MessageRecord[]; headSeq?: number; now?: number
  barriers?: readonly UiBarrier[]; unmerged?: number; diffStats?: Readonly<Record<string, WorkerDiffStat>>
  clockPaused?: boolean; postStop?: boolean; endedAt?: number | null; endedReason?: string | null; settledCount?: number; salvageRef?: string | null; baseRef?: string | null
  planView?: DerivedThreadView[]; queuedCount?: number
}
export interface QueuedSpec {
  brief: string; slice?: string; agent: string; model: ModelRef | null; fallbackIndex: number; variant?: string
  workspace: WorkspaceMode; baseRef?: string; leases?: string[]; readLeases?: string[]; leaseMode: LeaseMode
  readOnly?: boolean; dependsOn: string[]; callerSessionId: string; permissions?: unknown; adoptName?: string; roleLabel?: string
}
export interface UnmergedWorktree { name: string; branch: string | null; worktreePath: string | null }
export interface StatusPayload {
  ok?: boolean; swarm: SwarmRecord; head: number; workers: WorkerRecord[]; leases: LeaseRecord[]
  budgetPct?: number; barriers?: BarrierRecord[]; unmerged?: UnmergedWorktree[]; parked?: boolean; hint?: string
  permCount?: number; blockedOn?: string[]
}
export interface UiSnapshot extends Omit<UiSnapshotInput, "now" | "headSeq"> { stats: UiStats }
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
  readonly command?: {
    transform?: (cb: (draft: {
      add?: (def: { name: string; description?: string; execute: (input: { sessionID?: string; prompt?: { text?: string }; delivery?: string }) => Promise<void> }) => void
    }) => void | Promise<void>) => Promise<V2Registration>
  }
  readonly session?: {
    hook?: (name: "context" | "compaction" | "prompt" | "retry", cb: (event: Record<string, unknown>) => Promise<void> | void) => Promise<V2Registration>
    create?: (input: Record<string, unknown>) => Promise<unknown>; update?: (input: Record<string, unknown>) => Promise<unknown>
    remove?: (input: { sessionID: string }) => Promise<unknown>; move?: (input: { sessionID: string; directory: string }) => Promise<unknown>
    interrupt?: (input: { sessionID: string; resume?: boolean }) => Promise<unknown>; get?: (input: { sessionID: string }) => Promise<unknown>; list?: (input?: Record<string, unknown>) => Promise<unknown>
    wait?: (input: { sessionID: string }) => Promise<void>; messages?: (input: Record<string, unknown>) => Promise<unknown>; context?: (input: { sessionID: string }) => Promise<Array<Record<string, unknown>>>
    prompt?: (input: { sessionID: string; text: string; delivery?: "steer" | "queue"; resume?: boolean; metadata?: Record<string, unknown> }) => Promise<unknown>
    synthetic?: (input: { sessionID: string; text: string; description?: string; delivery?: "steer" | "queue"; resume?: boolean; metadata?: Record<string, unknown> }) => Promise<unknown>
    switchModel?: (input: { sessionID: string; model: ModelRef }) => Promise<unknown>; switchAgent?: (input: { sessionID: string; agent: string }) => Promise<unknown>
  }
  readonly event?: { subscribe?: (options?: { types?: readonly string[] }) => AsyncIterable<Record<string, unknown>> }
  readonly rpc?: {
    register?: (def: unknown, handlers: Record<string, (input: any, ctx?: any) => Promise<unknown>>) => Promise<{ dispose?: () => Promise<void> | void; events?: { emit?: (name: string, payload: unknown) => Promise<void> | void } }>
  }
}
