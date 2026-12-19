import { stripToolLoopGuard as stL } from "./charter.ts"
import { fetchModelRows as fMR, type AddWorkersInput } from "./runtime.ts"
import { MAX_POST_BYTES as MPB } from "./security.ts"
import {
  type BarrierRecord as Br, type LeaseRecord as Lr, type MergeMode as Mm, type MessageKind as Mk, type SessionBinding as Sb,
  type SwarmConfig as Sc, type SwarmRecord as Sw, type V2Context as V2, type V2ToolContext as Vc, type V2ToolDefinition as Vd,
  type V2ToolResult as Vr, type WorkerRecord as Wk, TOOL_NAMES,
} from "./types.ts"

export { stL as stripToolLoopGuard }
type S = string; type N = number; type B = boolean; type U = unknown; type R = Record<S, U>; type Ra = Record<S, any>
type M<T = U> = T | Promise<T>; type Brk = { key: S; kind: S; ttl_s: N; code?: S }; type F<A = S, T = U> = (s: S, a: A) => M<T>
export type ToolName = (typeof TOOL_NAMES)[number]; export type AddWorkerArgs = AddWorkersInput
export interface JsonSchema {
  type?: "object" | "string" | "number" | "integer" | "boolean" | "array"; description?: S; properties?: Record<S, JsonSchema>; required?: readonly S[]; additionalProperties?: B
  enum?: readonly (S | N | B)[]; items?: JsonSchema; minLength?: N; maxLength?: N; minimum?: N; maximum?: N; minItems?: N; maxItems?: N
}
export interface UnmergedWorktree { name: S; branch: S | null; worktreePath: S | null }
export interface StatusPayload { ok?: B; swarm: Sw; head: N; workers: Wk[]; leases: Lr[]; budgetPct?: N; barriers?: Br[]; unmerged?: UnmergedWorktree[] }
export interface ModelsProbeResult { ok: true; current: S | null; tiers: Record<S, S>; fallbacks: S[]; available_count: N | null; invalid?: S[]; breakers?: Brk[] }
export interface SwarmToolDeps {
  config: Sc; ctx?: V2; resolveBinding: (s: S) => Sb | null | undefined; getCurrentModel?: (s: S) => S | null | undefined; setTitle: F
  getStatus: (s: S) => M<StatusPayload | R | null>; getBreakers?: (s: S) => Brk[]; addWorker: (s: S, a: AddWorkerArgs, ca?: S) => M; killWorker: (s: S, n: S, f?: B) => M
  stopSwarm: (s: S, f?: B) => M; switchModel: (s: S, n: S | undefined, m: S) => M; mergeWorker: (s: S, n: S, m: Mm, msg?: S) => M
  postMessage: F<{ text: S; kind?: Mk; replyTo?: N }>; readBoard: F<Ra>; wait: F<{ since?: N; mentionsOnly?: B; waitFor?: S[] }>
}

const iA = Array.isArray, iO = (v: U): v is R => Boolean(v && typeof v === "object" && !iA(v)), iS = (v: U): v is S => typeof v === "string", jS = JSON.stringify
const tr = (v: U) => (iS(v) ? v.trim() : ""), er = (error: S): Vr => ({ content: jS({ ok: false, error }), metadata: { error: true } })
const ok = (d: U): Vr => {
  const o = iO(d) && iS(d.hint) && d.hint.length > 100 ? { ...d, hint: d.hint.slice(0, 100) } : d
  return iO(o) && o.ok === false ? { content: jS(o), metadata: { error: true } } : { content: jS(o) }
}
const rq = (a: Ra, k: S) => { const v = String(a[k] ?? "").trim(); if (!v) throw new Error(`${k} required`); return v }
const stR = (r: U) => (r == null ? er("no active swarm") : ok(iO(r) && !("ok" in r) ? { ok: true, ...r } : r))

const vI = (s: JsonSchema, v: U, p = "input"): S | null => {
  const { type: t, minLength: a, maxLength: b, minimum: c, maximum: d, minItems: e, maxItems: f, enum: en } = s, m = (x: S) => `${p} ${x}`
  if (t === "object") {
    if (!iO(v)) return m("not object")
    for (const k of s.required ?? []) if (v[k] === undefined) return `${p}.${k} required`
    for (const [k, vl] of Object.entries(v)) if (vl !== undefined) {
      const sb = s.properties?.[k]; if (!sb) { if (s.additionalProperties === false) return `unknown ${p}.${k}`; continue }
      const r = vI(sb, vl, `${p}.${k}`); if (r) return r
    }
    return null
  }
  if (t === "string") return !iS(v) ? m("not str") : a !== undefined && v.length < a ? m(`<${a}`) : b !== undefined && v.length > b ? m(`>${b}`) : en && !en.includes(v) ? m("bad enum") : null
  if (t === "integer" || t === "number") return typeof v !== "number" || !Number.isFinite(v) || (t === "integer" && !Number.isInteger(v)) ? m(`not ${t}`) : c !== undefined && v < c ? m(`<${c}`) : d !== undefined && v > d ? m(`>${d}`) : null
  if (t === "boolean") return typeof v !== "boolean" ? m("not bool") : null
  if (t === "array") {
    if (!iA(v)) return m("not array"); if (e !== undefined && v.length < e) return m(`<${e}`); if (f !== undefined && v.length > f) return m(`>${f}`)
    if (s.items) for (let i = 0; i < v.length; i++) { const r = vI(s.items, v[i], `${p}[${i}]`); if (r) return r }
  }
  return en && !en.includes(v as S) ? m("bad enum") : null
}

const dO = (sp: S, req?: S[]): JsonSchema => {
  const properties: Record<S, JsonSchema> = {}
  for (const ln of sp.split("~")) {
    const [k, t, d, a = "", b = "", c = ""] = ln.split("|")
    properties[k] = t === "b" ? { type: "boolean", description: d }
      : t === "s" ? { type: "string", description: d, ...(c ? { enum: c.split(" ") } : { minLength: 1, ...(a ? { maxLength: +a } : {}) }) }
      : t === "i" ? { type: "integer", description: d, ...(a !== "" ? { minimum: +a } : {}), ...(b !== "" ? { maximum: +b } : {}) }
      : { type: "array", description: d, items: c === "i" ? { type: "integer", minimum: 1 } : { type: "string", minLength: 1, maxLength: +c }, ...(a ? { minItems: +a } : {}), ...(b ? { maxItems: +b } : {}) }
  }
  return { type: "object", additionalProperties: false, ...(req ? { required: req } : {}), properties }
}

const SC: Record<ToolName, JsonSchema> = {
  swarm: dO(
    "action|s|Action|||title status add kill model models merge stop~title|s|Title|120~name|s|Worker|24~brief|s|Task/done|16000~model|s|Tier/provider/id[:v]|160~" +
    "tier|s|Tier|32~variant|s|Variant|32~agent|s|Agent|64~workspace|s|inherit/worktree|||inherit worktree~base_ref|s|Ref/dead worker|120~n|i|Shards|1|8~" +
    "homogeneous|b|n>1 w/o tasks~tasks|a|Slices|1|8|4000~leases|a|Leases||64|400~read_leases|a|Read leases||64|400~lease_mode|s|read/write|||read write~" +
    "read_only|b|No edits~dry_run|b|Preflight~mode|s|check/ff/squash|||check ff squash~message|s|Merge msg|200~force|b|Drop unmerged", ["action"],
  ),
  board_post: dO(`text|s|<=4KB; @name wakes next actor|${MPB}~kind|s|done/blocker|||post done blocker~reply_to|i|Parent seq|1`, ["text"]),
  board_read: dO("since|i|seq>since|0~seqs|a|Exact seqs|1|100|i~limit|i|Max(20)|1|100~kind|s|Kind|||brief post done blocker system~from|s|Sender|32~summary|b|1-line~full|b|Expand >4KB~status|b|Roster"),
  swarm_wait: dO("since|i|Highest seen seq (omit w/ wait_for)|0~mentions_only|b|Default true~wait_for|a|Barrier workers|1|16|24"),
}

const pM = async (ctx: V2 | undefined, cfg: Sc, cur: S | null = null, ms = 2_000, brk?: Brk[]): Promise<ModelsProbeResult> => {
  const bs: ModelsProbeResult = { ok: true, current: cur, tiers: { ...cfg.tiers }, fallbacks: [...cfg.fallback_models], available_count: null, ...(brk?.length ? { breakers: brk } : {}) }
  const rs = await fMR(ctx, ms); if (!rs) return bs
  const kn = new Set<S>(); for (const r of rs) if (iO(r) && iS(r.id)) { kn.add(r.id); if (iS(r.providerID) && r.providerID) kn.add(`${r.providerID}/${r.id}`) }
  const iv = [...new Set([...Object.values(cfg.tiers), ...cfg.fallback_models].filter((m) => !kn.has(m) && !kn.has(m.split(/[#@:]/)[0] ?? m)))]
  return { ...bs, available_count: rs.length, ...(iv.length ? { invalid: iv } : {}) }
}

const wr = (name: ToolName, description: S, fn: (s: S, a: Ra, c: Vc) => Promise<Vr>): Vd => ({
  name, description, input: SC[name] as U as R, options: { codemode: false },
  async execute(raw, c) {
    const s = tr(c?.sessionID); if (!s) return er("missing sessionID")
    const a = (raw ?? {}) as Ra, ve = vI(SC[name], a); if (ve) return er(ve)
    try { return await fn(s, a, c) } catch (e) { return er(e instanceof Error ? e.message : String(e)) }
  },
})

const cST = (d: SwarmToolDeps): Vd[] => [
  wr("swarm", "Coordinator control (title|status|add|kill|model|models|merge|stop).", async (s, a, c) => {
    const b = d.resolveBinding(s), k = String(a.action), nm = () => rq(a, "name")
    if (b && b.role !== "coordinator") return er("swarm is coordinator-only")
    if (k === "models") return ok(await pM(d.ctx, d.config, d.getCurrentModel?.(s) ?? null, 2_000, d.getBreakers?.(s)))
    if (!b) return er("no active swarm; run /swarm <task>")
    if (k === "status") return stR(await d.getStatus(s))
    return ok(await (
      k === "title" ? d.setTitle(s, rq(a, "title"))
      : k === "kill" ? d.killWorker(s, nm(), !!a.force)
      : k === "model" ? ((m, v) => d.switchModel(s, a.name, v && !m.includes(":") ? `${m}:${v}` : m))(rq(a, "model"), tr(a.variant))
      : k === "merge" ? ((m, g) => (g ? d.mergeWorker(s, nm(), m, g) : d.mergeWorker(s, nm(), m)))((a.mode ?? "check") as Mm, tr(a.message))
      : k === "stop" ? (a.force ? d.stopSwarm(s, true) : d.stopSwarm(s))
      : d.addWorker(s, { ...a, name: nm(), brief: rq(a, "brief"), baseRef: a.base_ref, readLeases: a.read_leases, leaseMode: a.lease_mode, readOnly: a.read_only, dryRun: a.dry_run }, c.agent)
    ))
  }),
  wr("board_post", "Post & wake @mentions (next actor only). kind='done'|'blocker'.", async (s, a) => ok(await d.postMessage(s, { text: stL(rq(a, "text")), kind: a.kind, replyTo: a.reply_to }))),
  wr("board_read", "Read board or roster (status=true), oldest first, <=16KB. Never poll.", async (s, a) => (a.status ? stR(await d.getStatus(s)) : ok(await d.readBoard(s, a)))),
  wr("swarm_wait", "Sleep until post or wait_for [done] (omit since w/ wait_for). On parked:true end turn (0 calls).", async (s, a) => ok(await d.wait(s, { since: a.since, mentionsOnly: a.mentions_only, waitFor: a.wait_for }))),
]
export { vI as validateInput, SC as SWARM_SCHEMAS, pM as probeModels, cST as createSwarmTools }
