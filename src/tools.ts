import { fetchModelRows } from "./runtime.ts"
import { MAX_POST_BYTES } from "./security.ts"
import { type BarrierRecord, type LeaseMode, type LeaseRecord, type MergeMode, type MessageKind, type SessionBinding, type SwarmConfig, type SwarmRecord, type V2Context, type V2ToolContext, type V2ToolDefinition, type V2ToolResult, type WorkerRecord, type WorkspaceMode, TOOL_NAMES } from "./types.ts"

type Maybe<T> = T | Promise<T>
export type ToolName = (typeof TOOL_NAMES)[number]
export interface JsonSchema {
  type?: "object" | "string" | "number" | "integer" | "boolean" | "array"; description?: string; properties?: Record<string, JsonSchema>
  required?: readonly string[]; additionalProperties?: boolean; enum?: readonly (string | number | boolean)[]; items?: JsonSchema
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number; minItems?: number; maxItems?: number
}
export interface AddWorkerArgs {
  name: string; brief: string; tasks?: string[]; n?: number; homogeneous?: boolean; agent?: string
  model?: string; workspace?: WorkspaceMode; baseRef?: string; leases?: string[]; readLeases?: string[]
  leaseMode?: LeaseMode; readOnly?: boolean; dryRun?: boolean
}
export interface UnmergedWorktree { name: string; branch: string | null; worktreePath: string | null }
export interface StatusPayload {
  ok?: boolean; swarm: SwarmRecord; head: number; workers: WorkerRecord[]; leases: LeaseRecord[]
  budgetPct?: number; barriers?: BarrierRecord[]; unmerged?: UnmergedWorktree[]
}
export interface ModelsProbeResult {
  ok: true; current: string | null; tiers: Record<string, string>; fallbacks: string[]; available_count: number | null; invalid?: string[]
}
export interface SwarmToolDeps {
  config: SwarmConfig; ctx?: V2Context; resolveBinding: (sessionId: string) => SessionBinding | null | undefined
  getCurrentModel?: (sessionId: string) => string | null | undefined; setTitle: (sessionId: string, title: string) => Maybe<unknown>
  getStatus: (sessionId: string) => Maybe<StatusPayload | Record<string, unknown> | null>
  addWorker: (sessionId: string, args: AddWorkerArgs, callerAgent?: string) => Maybe<unknown>
  killWorker: (sessionId: string, name: string, force?: boolean) => Maybe<unknown>; stopSwarm: (sessionId: string, force?: boolean) => Maybe<unknown>
  switchModel: (sessionId: string, name: string | undefined, model: string) => Maybe<unknown>
  mergeWorker: (sessionId: string, name: string, mode: MergeMode) => Maybe<unknown>
  postMessage: (sessionId: string, input: { text: string; kind?: MessageKind; replyTo?: number }) => Maybe<unknown>
  readBoard: (sessionId: string, input: { since?: number; seqs?: number[]; limit?: number; kind?: MessageKind; from?: string; summary?: boolean; full?: boolean }) => Maybe<unknown>
  wait: (sessionId: string, input: { since?: number; mentionsOnly?: boolean; waitFor?: string[] }) => Maybe<unknown>
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v))
const errRes = (error: string): V2ToolResult => ({ content: JSON.stringify({ ok: false, error }), metadata: { error: true } })
const okRes = (data: unknown): V2ToolResult => {
  const out = isObj(data) && typeof data.hint === "string" && data.hint.length > 100 ? { ...data, hint: data.hint.slice(0, 100) } : data
  return isObj(out) && out.ok === false ? { content: JSON.stringify(out), metadata: { error: true } } : { content: JSON.stringify(out) }
}
const reqStr = (a: Record<string, unknown>, k: string): string => { const v = String(a[k] ?? "").trim(); if (!v) throw new Error(`${k} is required`); return v }
const statusRes = (r: unknown): V2ToolResult => (r == null ? errRes("no active swarm for this session") : okRes(isObj(r) && !("ok" in r) ? { ok: true, ...r } : r))
const stripVariant = (spec: string): string => spec.split(/[#@:]/)[0] ?? spec

export function validateInput(s: JsonSchema, v: unknown, loc = "input"): string | null {
  if (s.type === "object") {
    if (!isObj(v)) return `${loc} must be an object`
    for (const k of s.required ?? []) if (v[k] === undefined) return `${loc}.${k} is required`
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue
      const sub = s.properties?.[k]
      if (!sub) { if (s.additionalProperties === false) return `unknown field: ${loc}.${k}`; continue }
      const err = validateInput(sub, val, `${loc}.${k}`); if (err) return err
    }
    return null
  }
  if (s.type === "string") {
    if (typeof v !== "string") return `${loc} must be a string`
    if (s.minLength !== undefined && v.length < s.minLength) return `${loc} length < ${s.minLength}`
    if (s.maxLength !== undefined && v.length > s.maxLength) return `${loc} length > ${s.maxLength}`
  } else if (s.type === "integer" || s.type === "number") {
    if (typeof v !== "number" || !Number.isFinite(v)) return `${loc} must be a number`
    if (s.type === "integer" && !Number.isInteger(v)) return `${loc} must be an integer`
    if (s.minimum !== undefined && v < s.minimum) return `${loc} must be >= ${s.minimum}`
    if (s.maximum !== undefined && v > s.maximum) return `${loc} must be <= ${s.maximum}`
  } else if (s.type === "boolean") {
    if (typeof v !== "boolean") return `${loc} must be a boolean`
  } else if (s.type === "array") {
    if (!Array.isArray(v)) return `${loc} must be an array`
    if (s.minItems !== undefined && v.length < s.minItems) return `${loc} needs >= ${s.minItems} items`
    if (s.maxItems !== undefined && v.length > s.maxItems) return `${loc} allows <= ${s.maxItems} items`
    if (s.items) for (let i = 0; i < v.length; i++) { const e = validateInput(s.items, v[i], `${loc}[${i}]`); if (e) return e }
  }
  return s.enum && !s.enum.includes(v as string) ? `${loc} must be one of: ${s.enum.join(", ")}` : null
}

const S = (description?: string, x: Partial<JsonSchema> = {}): JsonSchema => ({ type: "string", ...(description ? { description } : {}), ...x })
const I = (description?: string, x: Partial<JsonSchema> = {}): JsonSchema => ({ type: "integer", ...(description ? { description } : {}), ...x })
const B = (description?: string): JsonSchema => ({ type: "boolean", ...(description ? { description } : {}) })
const A = (items: JsonSchema, description?: string, x: Partial<JsonSchema> = {}): JsonSchema => ({ type: "array", items, ...(description ? { description } : {}), ...x })

export const SWARM_SCHEMAS: Record<ToolName, JsonSchema> = {
  swarm: {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: S("Lifecycle action", { enum: ["title", "status", "add", "kill", "model", "models", "merge", "stop"] }),
      title: S("Swarm title", { minLength: 1, maxLength: 120 }), name: S("Worker name", { minLength: 1, maxLength: 24 }),
      brief: S("Task & done criteria", { minLength: 1, maxLength: 16_000 }), model: S("Tier or provider/id[:variant]", { minLength: 1, maxLength: 160 }),
      agent: S("Existing agent", { minLength: 1, maxLength: 64 }), workspace: S("Default inherit", { enum: ["inherit", "worktree"] }),
      base_ref: S("Worktree base ref", { minLength: 1, maxLength: 120 }), n: I("Homogeneous count", { minimum: 1, maximum: 8 }),
      homogeneous: B("Allow n>1 without tasks"), tasks: A(S(undefined, { minLength: 1, maxLength: 4_000 }), "Per-shard slices", { minItems: 1, maxItems: 8 }),
      leases: A(S(undefined, { minLength: 1, maxLength: 400 }), "Leased paths", { maxItems: 64 }),
      read_leases: A(S(undefined, { minLength: 1, maxLength: 400 }), "Extra read-leased paths", { maxItems: 64 }),
      lease_mode: S("Default write", { enum: ["read", "write"] }), read_only: B("Deny file edits"),
      dry_run: B("Check caps/leases only"), mode: S("Default check", { enum: ["check", "ff", "squash"] }), force: B("Delete unmerged worktree"),
    },
  },
  board_post: { type: "object", additionalProperties: false, required: ["text"], properties: { text: S("Body (<=4KB inline)", { minLength: 1, maxLength: MAX_POST_BYTES }), kind: S("Default inferred", { enum: ["post", "done", "blocker"] }), reply_to: I("Parent seq", { minimum: 1 }) } },
  board_read: {
    type: "object", additionalProperties: false,
    properties: {
      since: I("seq > since", { minimum: 0 }), seqs: A(I(undefined, { minimum: 1 }), "Exact seqs", { minItems: 1, maxItems: 100 }),
      limit: I("Max posts (20)", { minimum: 1, maximum: 100 }), kind: S("Filter kind", { enum: ["brief", "post", "done", "blocker", "system"] }),
      from: S("Filter sender", { minLength: 1, maxLength: 32 }), summary: B("First-line index"), full: B("Expand spooled >4KB"), status: B("Return roster"),
    },
  },
  swarm_wait: { type: "object", additionalProperties: false, properties: { since: I("Highest seen seq", { minimum: 0 }), mentions_only: B("Default true"), wait_for: A(S(undefined, { minLength: 1, maxLength: 24 }), "Barrier workers", { minItems: 1, maxItems: 16 }) } },
}

export async function probeModels(ctx: V2Context | undefined, config: SwarmConfig, current: string | null = null, timeoutMs = 2_000): Promise<ModelsProbeResult> {
  const base: ModelsProbeResult = { ok: true, current, tiers: { ...config.tiers }, fallbacks: [...config.fallback_models], available_count: null }
  const rows = await fetchModelRows(ctx, timeoutMs); if (!rows) return base
  const known = new Set<string>()
  for (const r of rows) { if (isObj(r) && typeof r.id === "string") { known.add(r.id); if (typeof r.providerID === "string" && r.providerID) known.add(`${r.providerID}/${r.id}`) } }
  const invalid = [...new Set([...Object.values(config.tiers), ...config.fallback_models].filter((m) => !known.has(m) && !known.has(stripVariant(m))))]
  return { ...base, available_count: rows.length, ...(invalid.length ? { invalid } : {}) }
}

function wrap(name: ToolName, description: string, fn: (sid: string, a: Record<string, unknown>, ctx: V2ToolContext) => Promise<V2ToolResult>): V2ToolDefinition {
  return {
    name, description, input: SWARM_SCHEMAS[name] as unknown as Record<string, unknown>, options: { codemode: false },
    async execute(raw, context) {
      const sid = typeof context?.sessionID === "string" ? context.sessionID.trim() : ""; if (!sid) return errRes("missing sessionID in tool context")
      const args = raw ?? {}, verr = validateInput(SWARM_SCHEMAS[name], args); if (verr) return errRes(verr)
      try { return await fn(sid, args, context) } catch (e) { return errRes(e instanceof Error ? e.message : String(e)) }
    },
  }
}

export function createSwarmTools(deps: SwarmToolDeps): V2ToolDefinition[] {
  return [
    wrap("swarm", "Coordinator swarm control (title|status|add|kill|model|models|merge|stop). Manage workers, leases, merges. Prefer board_post/swarm_wait for chat. Compact JSON.", async (sid, a, ctx) => {
      const binding = deps.resolveBinding(sid), act = String(a.action)
      if (binding && binding.role !== "coordinator") return errRes("swarm tool is coordinator-only")
      if (act === "models") return okRes(await probeModels(deps.ctx, deps.config, deps.getCurrentModel?.(sid) ?? null))
      if (!binding) return errRes("no active swarm for this session; run /swarm <task> first (or /swarm help)")
      if (act === "status") return statusRes(await deps.getStatus(sid))
      if (act === "title") return okRes(await deps.setTitle(sid, reqStr(a, "title")))
      if (act === "kill") return okRes(await deps.killWorker(sid, reqStr(a, "name"), a.force === true))
      if (act === "model") return okRes(await deps.switchModel(sid, a.name as string | undefined, reqStr(a, "model")))
      if (act === "merge") return okRes(await deps.mergeWorker(sid, reqStr(a, "name"), (a.mode as MergeMode | undefined) ?? "check"))
      if (act === "stop") return okRes(a.force === true ? await deps.stopSwarm(sid, true) : await deps.stopSwarm(sid))
      return okRes(await deps.addWorker(sid, {
        name: reqStr(a, "name"), brief: reqStr(a, "brief"), tasks: a.tasks as string[] | undefined, n: a.n as number | undefined,
        homogeneous: a.homogeneous as boolean | undefined, agent: a.agent as string | undefined, model: a.model as string | undefined,
        workspace: a.workspace as WorkspaceMode | undefined, baseRef: a.base_ref as string | undefined, leases: a.leases as string[] | undefined,
        readLeases: a.read_leases as string[] | undefined, leaseMode: a.lease_mode as LeaseMode | undefined,
        readOnly: a.read_only as boolean | undefined, dryRun: a.dry_run as boolean | undefined,
      }, ctx.agent))
    }),
    wrap("board_post", "Post to board & wake @mentions. Spools >4KB. Use kind='done'/[done]. Returns message, woke, barriersFired.", async (sid, a) => okRes(
      await deps.postMessage(sid, { text: reqStr(a, "text"), kind: a.kind as MessageKind | undefined, replyTo: a.reply_to as number | undefined }),
    )),
    wrap("board_read", "Read board posts or roster (status=true), oldest first, <=16KB. Filter with since, seqs, limit, kind, from, summary, full. Returns head, messages, hasMore, nextSince.", async (sid, a) => (
      a.status === true ? statusRes(await deps.getStatus(sid)) : okRes(await deps.readBoard(sid, {
        since: a.since as number | undefined, seqs: a.seqs as number[] | undefined, limit: a.limit as number | undefined,
        kind: a.kind as MessageKind | undefined, from: a.from as string | undefined, summary: a.summary as boolean | undefined, full: a.full as boolean | undefined,
      }))
    )),
    wrap("swarm_wait", "Non-blocking sleep until matching post or wait_for workers finish. Returns unread delta if seq>since, else parked:true (0 idle tokens). Never poll.", async (sid, a) => okRes(
      await deps.wait(sid, { since: typeof a.since === "number" ? a.since : undefined, mentionsOnly: a.mentions_only as boolean | undefined, waitFor: a.wait_for as string[] | undefined }),
    )),
  ]
}
