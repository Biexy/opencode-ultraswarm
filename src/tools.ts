import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { stripToolLoopGuard as stL } from "./charter.ts"
import { fetchModelRows as fMR, parseModelSpec as pMS, type AddWorkersInput } from "./runtime.ts"
import { MAX_POST_BYTES as MPB } from "./security.ts"
import {
  type BarrierRecord as Br, type LeaseRecord as Lr, type MergeMode as Mm, type MessageKind as Mk, type SessionBinding as Sb,
  type SwarmConfig as Sc, type SwarmPlan as Sp, type SwarmRecord as Sw, type V2Context as V2, type V2ToolContext as Vc, type V2ToolDefinition as Vd,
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
  config: Sc; ctx?: V2; resolveBinding: (s: S) => Sb | null | undefined; getCurrentModel?: (s: S) => S | null | undefined; setTitle: F; setPlan?: (s: S, p: Sp | null) => M
  getStatus: (s: S) => M<StatusPayload | R | null>; getBreakers?: (s: S) => Brk[]; addWorker: (s: S, a: AddWorkerArgs, ca?: S) => M; killWorker: (s: S, n: S, f?: B) => M
  stopSwarm: (s: S, f?: B) => M; switchModel: (s: S, n: S | undefined, m: S, f?: B) => M; mergeWorker: (s: S, n: S, m: Mm, msg?: S) => M
  postMessage: F<{ text: S; kind?: Mk; replyTo?: N }>; readBoard: F<Ra>; wait: F<{ since?: N; mentionsOnly?: B; waitFor?: S[] }>
}

const iA = Array.isArray, iO = (v: U): v is R => !!(v && typeof v === "object" && !iA(v)), iS = (v: U): v is S => typeof v === "string", jS = JSON.stringify, U0 = undefined, N0 = null
const TY: Record<S, JsonSchema["type"]> = { b: "boolean", o: "object", s: "string", i: "integer", a: "array" }
const tr = (v: U) => (iS(v) ? v.trim() : ""), er = (error: S): Vr => ({ content: jS({ ok: false, error }), metadata: { error: true } }), em = (e: U) => (e instanceof Error ? e.message : String(e))
const ok = (d: U): Vr => {
  const o = iO(d) && iS(d.hint) && d.hint.length > 100 ? { ...d, hint: d.hint.slice(0, 100) } : d
  return iO(o) && o.ok === false ? { content: jS(o), metadata: { error: true } } : { content: jS(o) }
}
const rq = (a: Ra, k: S) => { const v = String(a[k] ?? "").trim(); if (!v) throw new Error(`${k} required`); return v }
const stR = (r: U) => (r == N0 ? er("no active swarm") : ok(iO(r) && !("ok" in r) ? { ok: true, ...r } : r))

const vI = (s: JsonSchema, v: U, p = "input"): S | null => {
  const t = s.type, m = (x: S) => `${p} ${x}`, rg = (x: N, lo?: N, hi?: N) => (lo !== U0 && x < lo ? m(`<${lo}`) : hi !== U0 && x > hi ? m(`>${hi}`) : N0)
  if (t === "object") {
    if (!iO(v)) return m("not object")
    for (const k of s.required ?? []) if (v[k] === U0) return `${p}.${k} required`
    for (const [k, vl] of Object.entries(v)) if (vl !== U0) {
      const sb = s.properties?.[k], r = sb ? vI(sb, vl, `${p}.${k}`) : s.additionalProperties === false ? `unknown ${p}.${k}` : N0
      if (r) return r
    }
    return N0
  }
  if (t === "string") { if (!iS(v)) return m("not str"); const r = rg(v.length, s.minLength, s.maxLength); if (r) return r }
  else if (t === "integer" || t === "number") return typeof v !== "number" || !Number.isFinite(v) || (t === "integer" && !Number.isInteger(v)) ? m(`not ${t}`) : rg(v, s.minimum, s.maximum)
  else if (t === "boolean") return typeof v !== "boolean" ? m("not bool") : N0
  else if (t === "array") {
    if (!iA(v)) return m("not array"); const r = rg(v.length, s.minItems, s.maxItems); if (r) return r
    if (s.items) for (let i = 0; i < v.length; i++) { const e = vI(s.items, v[i], `${p}[${i}]`); if (e) return e }
  }
  return s.enum && !s.enum.includes(v as S) ? m("bad enum") : N0
}

const dO = (sp: S, r?: S[]): JsonSchema => {
  const pr: Record<S, JsonSchema> = {}
  for (const ln of sp.split("~")) {
    const [k, t, d, a = "", b = "", c = ""] = ln.split("|"), o: Ra = { type: TY[t], description: d }
    if (t === "s") { if (c) o.enum = c.split(" "); else { o.minLength = 1; if (a) o.maxLength = +a } }
    else if (t === "i") { if (a) o.minimum = +a; if (b) o.maximum = +b }
    else if (t === "a") {
      if (a) o.minItems = +a; if (b) o.maxItems = +b
      o.items = c === "i" ? { type: "integer", minimum: 1 } : c === "o" ? { type: "object" } : { type: "string", minLength: 1, maxLength: +c }
    }
    pr[k] = o
  }
  return { type: "object", additionalProperties: false, ...(r ? { required: r } : {}), properties: pr }
}

const SC: Record<ToolName, JsonSchema> = {
  swarm: dO(
    "action|s|A|||title status add kill model models merge stop plan guide~title|s|T|120~name|s|W|24~brief|s|Task|16000~model|s|M|160~" +
    "tier|s|Tier|32~variant|s|Var|32~agent|s|Ag|64~workspace|s|WS|||inherit worktree~base_ref|s|Ref|120~adopt|s|Dead|120~n|i|Sh|1|64~" +
    "homogeneous|b|n>1~tasks|a|Sl|1|64|4000~depends_on|a|Dep|1|64|24~leases|a|Ls||128|400~shard_leases|a|SL|1|128|400~" +
    "read_leases|a|Rd||128|400~lease_mode|s|Md|||read write~read_only|b|RO~dry_run|b|Dry~mode|s|Mg|||check ff squash~" +
    "message|s|Msg|200~force|b|F~goal|o|G~threads|a|Th|1|32|o~topic|s|Tp|32", ["action"],
  ),
  board_post: dO(`text|s|<=4KB;@name|${MPB}~kind|s|K|||post done blocker~reply_to|i|Seq|1`, ["text"]),
  board_read: dO("since|i|seq>|0~seqs|a|S|1|100|i~limit|i|Max|1|100~kind|s|K|||brief post done blocker system~from|s|F|32~summary|b|1L~full|b|All~status|b|R"),
  swarm_wait: dO("since|i|Seq|0~mentions_only|b|M~wait_for|a|Wait|1|64|24"),
}

let pb: Map<S, S> | null = N0
const rdG = (tp?: S) => {
  try {
    if (!pb) {
      pb = new Map()
      for (const p of fs.readFileSync(fileURLToPath(new URL("../docs/PLAYBOOK.md", import.meta.url)), "utf8").split(/^## /m).slice(1)) {
        const i = p.indexOf("\n"), k = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase(); if (k) pb.set(k, `## ${p.trim()}`)
      }
    }
  } catch (e) { return { ok: false, error: `playbook: ${em(e)}` } }
  const ts = [...pb.keys()], k = (tp ?? "").trim().toLowerCase()
  if (!k) return { ok: true, topics: ts, guide: `Topics: ${ts.map((t) => { const b = /\*\*([^*\n]+?):\*\*/.exec(pb!.get(t) ?? ""); return b ? `${t} (${b[1]})` : t }).join("; ")}. Call swarm({action:"guide",topic:"<name>"}).` }
  const ms = ts.filter((t) => t.startsWith(k)), h = pb.get(k) ?? (ms.length === 1 ? pb.get(ms[0]) : U0)
  return h ? { ok: true, topic: k, content: h } : { ok: false, error: `unknown topic: ${k}`, topics: ts }
}

const pM = async (ctx: V2 | undefined, cfg: Sc, cur: S | null = N0, ms = 2_000, brk?: Brk[]): Promise<ModelsProbeResult> => {
  const bs: ModelsProbeResult = { ok: true, current: cur, tiers: { ...cfg.tiers }, fallbacks: [...cfg.fallback_models], available_count: N0, ...(brk?.length ? { breakers: brk } : {}) }
  const rs = await fMR(ctx, ms); if (!rs) return bs
  const kn = new Set<S>(); for (const r of rs) if (iO(r) && iS(r.id)) { kn.add(r.id); if (iS(r.providerID) && r.providerID) kn.add(`${r.providerID}/${r.id}`) }
  const iv = [...new Set([...Object.values(cfg.tiers), ...cfg.fallback_models].filter((m) => !kn.has(m) && !kn.has(m.split(/[#@:]/)[0] ?? m)))]
  return { ...bs, available_count: rs.length, ...(iv.length ? { invalid: iv } : {}) }
}

const wr = (name: ToolName, d0: S, fn: (s: S, a: Ra, c: Vc) => Promise<Vr>): Vd => ({
  name, description: d0, input: SC[name] as U as R, options: { codemode: false },
  async execute(rw, c) {
    const s = tr(c?.sessionID); if (!s) return er("missing sessionID")
    const a = (rw ?? {}) as Ra, ve = vI(SC[name], a); if (ve) return er(ve)
    try { return await fn(s, a, c) } catch (e) { return er(em(e)) }
  },
})

const cST = (d: SwarmToolDeps): Vd[] => [
  wr("swarm", "Coord.", async (s, a, c) => {
    const b = d.resolveBinding(s), k = String(a.action), nm = () => rq(a, "name")
    if (b && b.role !== "coordinator") return er("coordinator-only")
    if (k === "guide") return ok(rdG(tr(a.topic)))
    if (k === "models") return ok(await pM(d.ctx, d.config, d.getCurrentModel?.(s) ?? N0, 2_000, d.getBreakers?.(s)))
    if (!b) return er("no active swarm")
    if (k === "status") return stR(await d.getStatus(s))
    if (k === "model") {
      const m = rq(a, "model"), v = tr(a.variant), p = v && !m.includes(":") ? `${m}:${v}` : m
      if (!a.force) {
        const bs = d.getBreakers?.(s), r = bs?.length ? pMS(p, d.config.tiers) : N0
        const h = bs?.find((x) => x.key === p || (r && (x.key === `${r.providerID}/${r.id}` || x.key === `${r.providerID}/*`)))
        if (h) return er(`${h.key} exhausted (${h.code ?? h.kind}, ${h.ttl_s}s)`)
      }
      return ok(await d.switchModel(s, a.name, p, !!a.force))
    }
    const cam = (o: Ra) => Object.fromEntries(Object.entries(o).map(([x, v]) => [x.replace(/_([a-z])/g, (_, y) => y.toUpperCase()), v]))
    return ok(await (
      k === "title" ? d.setTitle(s, rq(a, "title"))
      : k === "plan" ? (d.setPlan ? d.setPlan(s, { ...(iO(a.goal) ? { goal: a.goal as any } : {}), threads: iA(a.threads) ? a.threads : [] }) : { ok: false, error: "no plan" })
      : k === "kill" ? d.killWorker(s, nm(), !!a.force)
      : k === "merge" ? ((m, g) => (g ? d.mergeWorker(s, nm(), m, g) : d.mergeWorker(s, nm(), m)))((a.mode ?? "check") as Mm, tr(a.message))
      : k === "stop" ? (a.force ? d.stopSwarm(s, true) : d.stopSwarm(s))
      : d.addWorker(s, { ...cam(a), name: nm(), brief: rq(a, "brief"), baseRef: a.base_ref || a.adopt } as AddWorkerArgs, c.agent)
    ))
  }),
  wr("board_post", "Post+@name.", async (s, a) => ok(await d.postMessage(s, { text: stL(rq(a, "text")), kind: a.kind, replyTo: a.reply_to }))),
  wr("board_read", "Read board.", async (s, a) => (a.status ? stR(await d.getStatus(s)) : ok(await d.readBoard(s, a)))),
  wr("swarm_wait", "Wait/park.", async (s, a) => ok(await d.wait(s, { since: a.since, mentionsOnly: a.mentions_only, waitFor: a.wait_for }))),
]
export { vI as validateInput, SC as SWARM_SCHEMAS, pM as probeModels, rdG as readGuide, cST as createSwarmTools }
