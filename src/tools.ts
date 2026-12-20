import { getPlaybookMap as gPb, stripToolLoopGuard as stL } from "./charter.ts"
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
  enum?: readonly (S | N | B)[]; items?: JsonSchema; anyOf?: readonly JsonSchema[]; minLength?: N; maxLength?: N; minimum?: N; maximum?: N; minItems?: N; maxItems?: N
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

const O = Object, BP = /^(?:__proto__|constructor|prototype)$/, iA = Array.isArray
const iO = (v: U): v is R => !!(v && typeof v === "object" && !iA(v)), iS = (v: U): v is S => typeof v === "string", jS = JSON.stringify, U0 = undefined, N0 = null
const TY: Record<S, JsonSchema["type"]> = { b: "boolean", o: "object", s: "string", i: "integer", a: "array" }
const tr = (v: U) => (iS(v) ? v.trim() : ""), er = (error: S): Vr => ({ content: jS({ ok: false, error }), metadata: { error: true } }), em = (e: U) => (e instanceof Error ? e.message : String(e))
const ok = (d: U): Vr => {
  const o = iO(d) && iS(d.hint) && d.hint.length > 100 ? { ...d, hint: d.hint.slice(0, 100) } : d
  return iO(o) && o.ok === false ? { content: jS(o), metadata: { error: true } } : { content: jS(o) }
}
const clN = (v: U) => tr(v).replace(/^@/, "").toLowerCase()
const rq = (a: Ra, k: S, h?: S) => { const v = String(a[k] ?? "").trim(); if (!v) throw new Error(h ?? `${k} required`); return v }
const stR = (r: U) => (r == N0 ? er("no active swarm; start via /swarm <task>") : ok(iO(r) && !("ok" in r) ? { ok: true, ...r } : r))

const vI = (s: JsonSchema, v: U, p = "input"): S | null => {
  const m = (x: S) => `${p} ${x}`, rg = (x: N, lo?: N, hi?: N) => (lo !== U0 && x < lo ? m(`<${lo}`) : hi !== U0 && x > hi ? m(`>${hi}`) : N0)
  if (s.anyOf) return s.anyOf.some((x) => !vI(x, v, p)) ? N0 : m(s.description ? `(${s.description})` : "bad type")
  const t = s.type
  if (t === "object") {
    if (!iO(v)) return m("not object")
    for (const k of s.required ?? []) if (v[k] === U0) return `${p}.${k} required`
    for (const [k, vl] of O.entries(v)) if (vl !== U0) {
      const sp = s.properties, sb = sp && O.hasOwn(sp, k) ? sp[k] : U0
      const r = sb ? vI(sb, vl, `${p}.${k}`) : s.additionalProperties === false ? `unknown ${p}.${k}; valid: ${O.keys(sp ?? {}).slice(0, 8).join(",")}` : N0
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
  return s.enum && !s.enum.includes(v as S) ? `${p}: use ${s.enum.join("|")}` : N0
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
    "action|s|A|||title status add kill model models merge stop plan guide~title|s|T|120~name|s|Slug|24~roleLabel|s|Role|64~brief|s|Task|16000~model|s|M|160~" +
    "tier|s|Tier|32~variant|s|Var|32~agent|s|Profile|64~workspace|s|Auto|||inherit worktree~base_ref|s|Ref|120~adopt|s|Dead|120~n|i|Sh|1|64~" +
    "homogeneous|b|n>1~tasks|a|Sl|1|64|4000~depends_on|a|Dep|1|64|24~leases|a|Ls||128|400~shard_leases|a|SL|1|128|400~" +
    "read_leases|a|Rd||128|400~lease_mode|s|Md|||read write~read_only|b|RO~dry_run|b|Dry~mode|s|squash|||check ff squash~" +
    "message|s|Msg|200~force|b|F~all|b|All~goal|o|G~threads|a|Th|1|32|o~workers|a|DAG|1|32|o~topic|s|Tp|32", ["action"],
  ),
  board_post: dO(`text|s|<=4KB;@name|${MPB}~kind|s|K|||post done blocker~reply_to|i|Seq|1`, ["text"]),
  board_read: dO("since|i|seq>|0~seqs|a|S|1|100|i~limit|i|Max|1|100~kind|s|K|||brief post done blocker system~from|s|F|32~summary|b|1L~full|b|All~status|b|R"),
  swarm_wait: {
    ...dO("since|i|Seq|0~mentions_only|b|M"),
    properties: {
      ...dO("since|i|Seq|0~mentions_only|b|M").properties,
      wait_for: { description: "\"all\"|[slugs]", anyOf: [{ type: "string", enum: ["all"] }, { type: "array", minItems: 1, maxItems: 64, items: { type: "string", minLength: 1, maxLength: 24 } }] },
    },
  },
}

const SYN: Record<ToolName, Record<S, S>> = {
  swarm: {
    role: "roleLabel", role_label: "roleLabel", dependsOn: "depends_on", readOnly: "read_only",
    shardLeases: "shard_leases", readLeases: "read_leases", leaseMode: "lease_mode", baseRef: "base_ref", adoptFrom: "base_ref", dryRun: "dry_run",
  },
  swarm_wait: { waitFor: "wait_for", mentionsOnly: "mentions_only" },
  board_post: { replyTo: "reply_to" },
  board_read: {},
}
const normA = (nm: ToolName, o: R): R => {
  const mp = SYN[nm]; if (!iO(o) || !O.keys(mp).length) return o
  const r: R = {}
  for (const [k, v] of O.entries(o)) {
    if (BP.test(k)) throw new Error(`bad key: ${k}`)
    const ck = O.hasOwn(mp, k) ? mp[k] : k
    if (ck === k || !O.hasOwn(r, ck)) r[ck] = k === "workers" && iA(v) ? v.map((w) => (iO(w) ? normA(nm, w) : w)) : v
  }
  return r
}

const rdG = (tp?: S) => {
  const pb = gPb(), ts = [...pb.keys()], k = tr(tp).toLowerCase()
  if (!ts.length) return { ok: false, error: "playbook unavailable" }
  if (!k) return { ok: true, topics: ts, guide: `Topics: ${ts.map((t) => { const b = /\*\*([^*\n]+?):\*\*/.exec(pb.get(t) ?? ""); return b ? `${t} (${b[1]})` : t }).join("; ")}. Call swarm({action:"guide",topic:"<name>"}).` }
  const ms = ts.filter((t) => t.startsWith(k)), h = pb.get(k) ?? (ms.length === 1 ? pb.get(ms[0]) : U0)
  return h ? { ok: true, topic: k, content: h } : { ok: false, error: `unknown topic ${k}; call swarm({action:"guide"}) for topics`, topics: ts }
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
    try { const a = normA(name, (rw ?? {}) as R) as Ra, ve = vI(SC[name], a); return ve ? er(ve) : await fn(s, a, c) } catch (e) { return er(em(e)) }
  },
})

const cST = (d: SwarmToolDeps): Vd[] => [
  wr("swarm", "Coord: add(workers[]|name+brief), merge/kill(name|all), status, stop.", async (s, a, c) => {
    const b = d.resolveBinding(s), k = String(a.action), nm = () => clN(rq(a, "name", 'Pass name:"<worker>" or all:true.'))
    const tg = () => {
      const n = clN(a.name || a.agent); if (a.all && n && n !== "all") throw new Error('Pass all:true OR name:"<worker>", not both.')
      if (a.all) return "all"; if (n) return n; throw new Error('Pass name:"<worker>" or all:true.')
    }
    if (b && b.role !== "coordinator") return er("coordinator-only; use board_post, board_read, or swarm_wait")
    if (k === "guide") return ok(rdG(tr(a.topic)))
    if (k === "models") return ok(await pM(d.ctx, d.config, d.getCurrentModel?.(s) ?? N0, 2_000, d.getBreakers?.(s)))
    if (!b) return er("no active swarm; start via /swarm <task>")
    if (k === "status") return stR(await d.getStatus(s))
    if (k === "model") {
      const m = rq(a, "model", 'Pass model:"<provider/id>" (call swarm({action:"models"})).'), v = tr(a.variant), p = v && !m.includes(":") ? `${m}:${v}` : m
      if (!a.force) {
        const bs = d.getBreakers?.(s), r = bs?.length ? pMS(p, d.config.tiers) : N0
        const h = bs?.find((x) => x.key === p || (r && (x.key === `${r.providerID}/${r.id}` || x.key === `${r.providerID}/*`)))
        if (h) return er(`${h.key} exhausted (${h.code ?? h.kind}, ${h.ttl_s}s); call swarm({action:"models"}) or force:true`)
      }
      return ok(await d.switchModel(s, clN(a.name || a.agent) || U0, p, !!a.force))
    }
    const cam = (o: Ra) => Object.fromEntries(Object.entries(o).map(([x, v]) => [x === "roleLabel" ? x : x.replace(/_([a-z])/g, (_, y) => y.toUpperCase()), v]))
    const addArgs = () => {
      if (a.workers !== U0) {
        if (a.name !== U0 || a.brief !== U0) throw new Error("Pass workers[] OR name+brief, not both.")
        return { ...cam(a), workers: (a.workers as Ra[]).map((w) => (iO(w) ? cam(w) : w)) } as AddWorkerArgs
      }
      const rB = tr(a.base_ref || a.adopt), brN = rB ? (rB.startsWith("@") ? clN(rB) : rB) : U0
      const nb = { name: nm(), brief: rq(a, "brief", 'Pass name+brief or workers[] to swarm({action:"add",...}).') }
      return { ...cam(a), ...nb, ...(brN && { baseRef: brN }) } as AddWorkerArgs
    }
    return ok(await (
      k === "title" ? d.setTitle(s, rq(a, "title"))
      : k === "plan" ? (d.setPlan ? d.setPlan(s, { ...(iO(a.goal) ? { goal: a.goal as any } : {}), threads: iA(a.threads) ? a.threads : [] }) : { ok: false, error: "no plan" })
      : k === "kill" ? d.killWorker(s, tg(), !!a.force)
      : k === "merge" ? ((t, m, g) => (g ? d.mergeWorker(s, t, m, g) : d.mergeWorker(s, t, m)))(tg(), (a.mode ?? "squash") as Mm, tr(a.message))
      : k === "stop" ? (a.force ? d.stopSwarm(s, true) : d.stopSwarm(s))
      : d.addWorker(s, addArgs(), c.agent)
    ))
  }),
  wr("board_post", "Post<=4KB; @name wakes; [done]/[blocker].", async (s, a) => ok(await d.postMessage(s, { text: stL(rq(a, "text")), kind: a.kind, replyTo: a.reply_to }))),
  wr("board_read", "Read board (status=roster).", async (s, a) => (a.status ? stR(await d.getStatus(s)) : ok(await d.readBoard(s, a)))),
  wr("swarm_wait", "Park; parked:true=end turn (0 tools).", async (s, a) => ok(await d.wait(s, {
    since: a.since, mentionsOnly: a.mentions_only,
    waitFor: a.wait_for === "all" ? ["all"] : iA(a.wait_for) ? a.wait_for.map(clN).filter(Boolean) : U0,
  }))),
]
export { vI as validateInput, SC as SWARM_SCHEMAS, pM as probeModels, rdG as readGuide, cST as createSwarmTools }
