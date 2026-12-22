import { COORDINATOR_ACTIVATION_HINT, readPlaybookSection } from "./charter.ts"
import type { StatusPayload, UnmergedWorktree } from "./tools.ts"
import type { CheckpointRecord, DoctorReport, MergeMode, SwarmRecord, UiSnapshotInput, V2Context } from "./types.ts"

type S = string; type B = boolean; type N = number; type U = unknown; type M<T> = T | Promise<T>; type RV = [S, NotifyVariant?, S?]; type F<R = U> = (s: S) => M<R>
export type NotifyVariant = "info" | "success" | "warning" | "error"
export interface KillAllReply { ok: B; killed: S[]; blocked: Array<{ name: S; error: S }> }
export interface MergeCommandReply {
  ok: B; mode: MergeMode; clean: B; merged: B; files: S[]
  violations?: S[]; conflicts?: S[]; commit?: S; reason?: S; hint?: S
}
export interface ModelListEntry { id: S; provider: S; blocked?: B; ttlS?: N; reason?: S }
export interface DiffCommandReply { ok: B; worker: S; diff: S; truncated?: B; error?: S }
export type ParsedSwarmCommand =
  | { op: "help" | "status" | "models" }
  | { op: "board"; limit: N; worker?: S; since?: N } | { op: "diff"; name: S; salvage: B }
  | { op: "doctor"; prune?: B } | { op: "report"; json: B } | { op: "respawn"; name: S; model?: S }
  | { op: "stop"; force: B } | { op: "start"; task: S; recipe?: S } | { op: "error"; message: S }
  | { op: "kill"; name: S; force: B } | { op: "pause"; name?: S } | { op: "resume"; name?: S; extend: B }
  | { op: "steer"; name: S; text: S } | { op: "model"; name?: S; model: S; force: B }
  | { op: "merge"; name?: S; all: B; mode: MergeMode }
  | { op: "ckpt_list" } | { op: "ckpt_save"; label?: S } | { op: "ckpt_restore"; id: S; force: B }
export interface SwarmCommandDeps {
  ctx: V2Context; getRepoRoot?: () => S; isActive?: (s: S) => B; hasActiveClient?: () => B
  notify?: (t: S, v: NotifyVariant, s: S) => M<B>
  startSwarm: (s: S, i: { task: S; repoRoot?: S; title?: S; recipe?: S }) => M<SwarmRecord | { swarm: SwarmRecord; created?: B; spawned?: S[]; repoSnapshot?: S }>
  getStatus: F<StatusPayload | null>; stopSwarm: (s: S, f?: B) => M<{ stopped: B; unmerged?: UnmergedWorktree[] }>
  getBoard?: (s: S, i: { limit: N; worker?: S; since?: N }) => M<UiSnapshotInput | null>
  getDiff?: (s: S, n: S, sv?: B) => M<DiffCommandReply>
  killWorker: (s: S, n: S, f?: B) => M<U>; killAll?: (s: S, f?: B) => M<KillAllReply>
  respawnWorker?: (s: S, n: S, m?: S) => M<U>
  mergeWorker?: (s: S, n: S, m: MergeMode) => M<MergeCommandReply>
  listModels?: F<ModelListEntry[]>; diagnose?: (s: S, prune?: B) => M<DoctorReport | { report: DoctorReport; pruned?: Record<S, N> }>
  writeReport?: F<{ file: S; report: DoctorReport }>
  pause: (s: S, n?: S) => M<U>; resume: (s: S, i: { name?: S; extend: B }) => M<U>; steer: (s: S, n: S, t: S) => M<U>
  switchModel: (s: S, n: S | undefined, m: S, f?: B) => M<U>
  saveCheckpoint?: (s: S, i: { label?: S; reason: S }) => M<CheckpointRecord>; listCheckpoints?: F<CheckpointRecord[]>
  restoreCheckpoint?: (s: S, id: S, f?: B) => M<{ ok: B; id?: S; headSha?: S; preRestoreId?: S; repointed?: S[]; failedRepoint?: S[]; error?: S }>
}

const HLP = `ultraswarm: /swarm [-r|--recipe <n>] [--] <task>|status|stop [--force]
/swarm board [N] [--worker <w>] [--since <seq>]|diff <w> [--salvage]
merge <n|--all> [--ff|--squash|--check]|kill <n|all> [--force]
respawn <n> [--model <m>]|pause [n]|resume [n] [--extend]|steer <n> <msg>
model [n|all] <m> [--force]|models|checkpoint [save [l]|list|restore <id> [--force]]
doctor [--prune]|report [--json]|help`

const SUBS = "help,status,board,diff,stop,kill,respawn,pause,resume,steer,model,models,merge,checkpoint,ckpt,doctor,report".split(",")
const LR = /^(?:(?:please|(?:can|could|would) you|let'?s|i (?:want|need)(?: you)? to|help(?: me)?(?: to)?)\s+)+/i
const NOA = "No active swarm.", OK = "success", WN = "warning", IF = "info", ER = "error", MT = Math, B0 = Boolean, O = Object, iA = Array.isArray
const DESC = "Swarm (status|board|diff|merge|respawn|stop|kill|pause|resume|steer|model|models|checkpoint|doctor|report|help)"
const tr = (s: S) => s.trim(), lo = (s: S) => s.toLowerCase(), iF = (s: S) => s.startsWith("-"), ln = (a?: { length: N } | null) => a?.length ?? 0
const rz = (s: S, r: RegExp | S, x = "") => s.replace(r, x), oN = (s: S) => { const n = lo(rz(s, /^@/)); return n && !iF(s) && !iF(n) ? n : "" }
const one = (a: S[]) => (ln(a) === 1 ? oN(a[0]) : ""), fl = (a: S[], f: S) => [a.includes(f), a.filter((x) => x !== f)] as const
const us = (s: S): ParsedSwarmCommand => ({ op: "error", message: `Usage: /swarm ${s}` })
const sh = (s?: S | null, fb = "") => (s ? s.slice(0, 8) : fb), qt = (s?: S | null) => (s ? ` "${s}"` : "")
const kv = (o: object) => O.entries(o).map(([k, v]) => `${k}=${v}`).join(" "), jn = (a: any[], s = "\n") => a.filter(B0).join(s)
const sl = <T>(a: readonly T[], n: N, f: (x: T) => S = String, j = ",") => a.slice(0, n).map(f).join(j), jS = JSON.stringify
const flg = (ps: S[], k: N, a: S, b = a): readonly [S, N] => {
  const x = ps[k], p = x.startsWith(`${a}=`) ? a : x.startsWith(`${b}=`) ? b : ""
  return p ? [x.slice(ln(p) + 1), 0] : (x === a || x === b) && ps[k + 1] && !iF(ps[k + 1]) ? [ps[k + 1], 1] : ["", 0]
}
const ed = (a: S, b: S) => {
  const al = ln(a), bl = ln(b); if (MT.abs(al - bl) > 2) return 3
  const d = [...Array(bl + 1).keys()]
  for (let i = 1; i <= al; i++) {
    let p = d[0]; d[0] = i
    for (let j = 1; j <= bl; j++) { const t = d[j]; d[j] = MT.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t }
  }
  return d[bl]
}
const aT = (raw: S): S => {
  const t = tr(`${raw ?? ""}`), c = tr(rz(rz(t, /```[\s\S]*?```|https?:\/\/\S+/gi, " "), /[*_`#>[\]]+/g, " "))
  const ws = (tr(rz(c.split(/\r?\n|[.!?]\s+/, 1)[0], LR)) || c).split(/\s+/).filter(B0)
  if (!ln(ws)) return t.slice(0, 48)
  let o = ""
  for (const w of ws.slice(0, 6)) { const n = o ? `${o} ${w}` : w; if (ln(n) > 48) break; o = n }
  return o || ws[0].slice(0, 48)
}
const [UB, UR, UM, UD, FF] = "board [N] [-w <w>] [--since <seq>]\nrespawn <n> [--model <m>]\nmerge <n|--all> [--ff|--squash|--check]\nmodel [n|all] <m> [--force]\n--force".split("\n")
const pSC = (raw: S, o?: { active?: B }): ParsedSwarmCommand => {
  const a0 = o?.active ?? true, cl = tr(rz(tr(`${raw ?? ""}`), /^\/swarm(?:\s+|$)/i))
  if (!cl || /^(?:help|-h|--help)$/i.test(cl)) return { op: "help" }
  if (cl === "--") return us("-- <task>")
  const es = /^--\s+([\s\S]+)$/.exec(cl); if (es) return { op: "start", task: tr(es[1]) }
  const rc = /^(?:--recipe|-r)(?:$|=(\S*)|\s+(\S+))(?:\s+([\s\S]*))?$/i.exec(cl)
  if (rc) { const r = lo(tr(rc[1] ?? rc[2] ?? "")); return r ? { op: "start", task: rz(tr(rc[3] ?? ""), /^--\s+/), recipe: r } : us("-r <n> [task]") }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(cl), h = lo(m?.[1] ?? ""), rs = tr(m?.[2] ?? ""), ps = rs ? rs.split(/\s+/) : []
  const pe = (u: S): ParsedSwarmCommand => (!a0 && ln(ps) && !ps.some(iF) ? { op: "start", task: cl } : us(u))
  const s1 = (f: S, k: S, o0 = 0): ParsedSwarmCommand => (!rs || rs === f ? ({ op: h, ...((!o0 || rs) && { [k]: !!rs }) } as any) : pe(`${h} [${f}]`))
  const f1 = (f: S) => { const [v, ns] = fl(ps, f); return [v, one(ns), ns] as const }
  switch (h) {
    case "status": case "models": return rs ? pe(h) : { op: h }
    case "doctor": return s1("--prune", "prune", 1)
    case "report": return s1("--json", "json")
    case "stop": return s1(FF, "force")
    case "board": {
      let lm = 20, hL = 0, w = "", sn: N | undefined
      for (let k = 0; k < ln(ps); k++) {
        const x = ps[k], [wv, s1] = flg(ps, k, "--worker", "-w"), [sv, s2] = flg(ps, k, "--since")
        if (wv) { const n = oN(wv); if (w || !n) return us(UB); w = n; k += s1 }
        else if (sv) { const v = +sv; if (sn != null || (v | 0) !== v || v < 0) return us(UB); sn = v; k += s2 }
        else if (/^\d+$/.test(x) && !hL) { const v = +x; if (v < 1 || v > 100) return us(UB); lm = v; hL = 1 }
        else return iF(x) ? us(UB) : pe(UB)
      }
      return { op: h, limit: lm, ...(w && { worker: w }), ...(sn != null && { since: sn }) }
    }
    case "diff": { const [sv, n] = f1("--salvage"); return n ? { op: h, name: n, salvage: sv } : pe("diff <w> [--salvage]") }
    case "kill": { const [f, n] = f1(FF); return n ? { op: h, name: n, force: f } : pe("kill <name|all> [--force] (use /swarm stop to stop the whole swarm)") }
    case "resume": { const [e, n, ns] = f1("--extend"); return !ln(ns) || n ? { op: h, ...(n && { name: n }), extend: e } : pe("resume [n] [--extend]") }
    case "pause": { const n = one(ps); return !ln(ps) || n ? { op: h, ...(n && { name: n }) } : pe("pause [n]") }
    case "respawn": {
      let md = ""; const ns: S[] = []
      for (let k = 0; k < ln(ps); k++) {
        const x = ps[k], [v, sk] = flg(ps, k, "--model")
        if (v) { if (md) return us(UR); md = v; k += sk } else if (iF(x)) return us(UR); else ns.push(x)
      }
      const n = one(ns); return n ? { op: h, name: n, ...(md && { model: md }) } : pe(UR)
    }
    case "merge": {
      let all = false, md: MergeMode | null = null; const ns: S[] = []
      for (const p of ps) {
        if (p === "--all") all = true
        else if (/^--(?:ff|squash|check)$/.test(p)) { const nx = p.slice(2) as MergeMode; if (md && md !== nx) return us(UM); md = nx }
        else if (iF(p)) return us(UM)
        else ns.push(p)
      }
      const n = all ? "" : one(ns); return (all ? ln(ns) : !n) ? pe(UM) : { op: h, ...(n && { name: n }), all, mode: md ?? "squash" }
    }
    case "steer": { const sm = /^@?(\S+)\s+([\s\S]+)$/.exec(rs), n = sm?.[1] ? oN(sm[1]) : ""; return sm && n && sm[2] ? { op: h, name: n, text: tr(sm[2]) } : pe("steer <n> <msg>") }
    case "model": {
      const [f, ns] = fl(ps, FF); if (ns.some(iF)) return us(UD)
      const pl = ln(ns), n = pl === 2 ? oN(ns[0]) : "", md = pl === 1 ? ns[0] : n ? ns[1] : ""
      return md && (a0 || md.includes("/")) ? { op: h, ...(n && { name: n }), model: md, force: f } : pe(UD)
    }
    case "checkpoint": case "ckpt":
      if (h === "ckpt" && !/^(?:|list|save|restore)$/i.test(ps[0] ?? "")) break
      const u = "ckpt [save [l]|list|restore <id> [--force]]", sb = lo(ps[0] ?? "list")
      if (sb === "list") return ln(ps) <= 1 ? { op: "ckpt_list" } : pe(u)
      if (sb === "save") { const l = tr(rs.slice(ln(ps[0]))); return iF(l) ? us(u) : { op: "ckpt_save", ...(l && { label: l }) } }
      if (sb === "restore") { const [f, ids] = fl(ps.slice(1), FF); return ln(ids) === 1 && !iF(ids[0]) ? { op: "ckpt_restore", id: ids[0], force: f } : pe(u) }
      return pe(u)
  }
  if (!a0 && !ln(ps) && ln(h) >= 3 && !iF(h)) {
    let b = "", bd = 3; for (const s of SUBS) { const d = ed(h, s); d > 0 && d < bd && ((bd = d), (b = s)) }
    if (b) return { op: "error", message: `Unknown "/swarm ${h}". Did you mean /swarm ${b}? (use /swarm -- ${h})` }
  }
  return { op: "start", task: cl }
}
const hB = (raw: S): S => {
  const s = rz(tr(raw), /^(?:@[\w-]+\s+)?(?:\[[\w-]+\]\s+)?/)
  if (s[0] === "{") try {
    const o = JSON.parse(s)
    if (o && typeof o === "object" && !iA(o)) {
      const a = (k: S) => (iA(o[k]) && ln(o[k]) ? `${k}:${o[k]}` : "")
      if (o.barrier_broken) return jn([`Barrier broken: ${o.reason ?? "failed"}${o.model ? ` (${o.model})` : ""}`, a("failed"), a("pending"), a("done")], " | ")
      if (o.barrier_met) return jn(["Barrier met", a("done")], " | ")
      return O.entries(o).slice(0, 5).map(([k, v]) => `${k}=${v}`).join(" ")
    }
  } catch {}
  const c = rz(tr(raw), /\s+/g, " "); return ln(c) <= 160 ? c : `${c.slice(0, 157)}...`
}
const fBF = ({ swarm: sw, headSeq: hd = 0, messages: ms }: UiSnapshotInput): S => {
  if (!sw) return NOA
  const h = `Board ${sw.id} [${sw.status}]${qt(sw.title)} (head=#${hd}`
  return !ln(ms) ? `${h}): no messages.`
    : jn([`${h}, ${ln(ms)}):`, ...ms.map((m) => `  #${m.seq} ${m.sender} [${m.kind}]${m.replyTo ? ` ->#${m.replyTo}` : ""}: ${hB(m.body)}${m.spoolPath ? " [spooled]" : ""}`)])
}
const fSS = (sn: StatusPayload, n0 = Date.now()): S => {
  const { swarm: s, workers: ws } = sn, m = MT.max(0, MT.round((n0 - s.createdAt) / 6e4)), st = (x: S, r?: S | null) => (x === "paused" && r ? `${x}:${r}` : x)
  const cu = s.costUsd.toFixed(3), c = s.maxCostUsd !== null ? ` cost=$${cu}/$${s.maxCostUsd}` : s.costUsd > 0 ? ` cost=$${cu}` : ""
  const bs = ln(sn.barriers) ? ` | Barriers (${ln(sn.barriers)}): ${sn.barriers!.map((b) => `${b.waiter}->[${b.waitFor}]`).join(", ")}` : ""
  const pB = sn.permCount ? ` | Needs approval (${sn.permCount}): ${(sn.blockedOn ?? []).join(", ")}` : ""
  const wR = (w: StatusPayload["workers"][N]) => {
    const rL = w.roleLabel ? ` (${w.roleLabel})` : "", ws = w.workspace === "worktree" ? `worktree:${w.mergedAt ? "merged" : "unmerged"}` : w.workspace
    const pp = w.pendingPrompt, pT = pp ? ` ${pp.kind}=${pp.action}:${pp.summary} (${MT.max(0, MT.round((n0 - pp.since) / 1e3))}s)` : ""
    const stS = pp ? `${w.state}:${pp.kind}` : st(w.state, w.pauseReason) + (w.state === "queued" && w.queuedReason ? `(${w.queuedReason})` : "")
    return `  - ${w.name}${rL} [${stS}] ws=${ws} model=${w.model ?? "default"} turns=${w.turnsUsed} read=#${w.lastReadSeq}${pT}`
  }
  return jn([
    `Swarm ${s.id} [${st(s.status, s.pauseReason)}]${qt(s.title)} | head=#${sn.head}${pB}`,
    `Budget: ${m}/${s.maxMinutes}m | tokens=${s.tokensUsed}/${s.maxTokens} | turns=${s.turnsUsed}${c}`,
    `Workers (${ln(ws)}) | Leases (${ln(sn.leases)})${bs}:`,
    ...ws.map(wR), ln(sn.unmerged) && `Unmerged: ${sn.unmerged!.map((u) => u.name).join(", ")}`,
  ])
}
const fDR = (r: DoctorReport): S => {
  const kb = (b: N) => `${MT.round(b / 1024)}KB`, yn = (v: B) => (v ? "on" : "off")
  const { host: h, db, locks_and_ui: lk, worktrees_and_refs: wt } = r, { coexist: cx, mem_mb: mm } = h, bt = db.bytes, od = wt.orphan_dirty_wt, vv = O.values(h.v2_caps)
  const fe = (e: DoctorReport["last_errors"][N]) => `${e.code}@${e.op}${e.status || e.errno ? `:${e.status || e.errno}` : ""}(${e.age_s ?? 0}s)`
  return `Swarm doctor v${r.v} (s${r.schema}) ${h.runtime} ${h.platform} up=${h.uptime_s}s mem=${mm.rss}/${mm.heap_used}MB
Host: caps=${vv.filter(B0).length}/${ln(vv)} pol=${cx.policies} pump=${yn(cx.pump_alive)} wd=${yn(cx.watchdog_on)} rpc=${yn(cx.rpc_bound)} cli=${cx.clients.tui}t/${cx.clients.gui}g
DB: ${db.driver} qc=${db.quick_check} fk=${db.fk_violations} idx=${db.indexes_ok ? "ok" : "bad"} db=${kb(bt.db)} wal=${kb(bt.wal)} sp=${kb(bt.spools)}(${bt.spool_files})
Rows: ${kv(db.counts)}
Locks: n=${ln(lk.pid_locks)} stale=${lk.stale_locks} fg=${lk.foreign_locks}
WT: act=${wt.active_wt} unm=${wt.unmerged_stopped_wt} oc=${wt.orphan_clean_wt} od=${ln(od)}${ln(od) ? ` [${sl(od, 4, (d) => `${d.id}:${d.dirty_count}d/${d.ahead}a`)}]` : ""} br=${wt.orphan_branches} ck=${wt.orphan_ckpt_refs}
Breakers: ${sl(r.breakers, 4, (b) => `${b.key}(${b.kind},${b.ttl_s}s)`) || "none"}
Reg: ${kv(r.registry)}
Cnt: ${kv(r.counters)}
Errors: ${sl(r.last_errors, 3, fe) || "none"}`
}
const dOf = (t: S) => {
  const ls = tr(t).split(/\r?\n/).map((l) => rz(rz(tr(l), /^-\s+/), /\s{2,}/g, " ")).filter(B0)
  if (!ln(ls)) return "swarm"
  let f = ls[0]; if (ln(ls) > 1 && (f.endsWith(":") || ln(f) < 72)) for (let i = 1; i < ln(ls) && i < 4 && ln(f) < 116; i++) f += ` · ${ls[i]}`
  return ln(f) <= 120 ? f : `${f.slice(0, 117)}...`
}
const em = async (c: V2Context, s: S, t: S, st: B, ds?: S) => {
  const sn = c.session, p = { sessionID: s, text: t, resume: st, delivery: "steer" as const }
  if ((st ? !sn?.prompt : !!sn?.synthetic) && sn?.synthetic) await sn.synthetic({ ...p, description: dOf(ds ?? t) })
  else await sn?.prompt?.(p)
}
const bK = (l: S, r: S, h?: S): RV => [`${l} blocked: ${r}${h ? `\n${h}` : ""}`, WN]
const cM = (r: any, n: S | undefined, np: S, ok: S): RV => {
  const w = n ? `Worker ${n}` : ""
  return r !== false && r?.ok !== false ? [ok, OK] : r?.reason === "not_found" ? [w ? `${w} not found.` : NOA, WN] : [`${w || "Swarm"} ${np}.`, IF]
}
const fM = (n: S, r: MergeCommandReply): RV => {
  if (!r.ok) return bK(`Merge ${n} (${r.mode})`, `${r.reason ?? "failed"}${ln(r.conflicts) ? ` [${sl(r.conflicts!, 4)}]` : ln(r.violations) ? ` [${sl(r.violations!, 3, String, "; ")}]` : ""}`, r.hint)
  const nf = `${ln(r.files)}f`
  return r.mode === "check" ? [`Merge check ${n}: clean (${nf})${r.reason ? ` — ${r.reason}` : ""}.`, IF]
    : r.merged ? [`Merged ${n} (${r.mode}): ${nf}${r.commit ? ` (${sh(r.commit)})` : ""}.`, OK]
    : [`Merge ${n}: ${r.reason ?? "no changes"}.`, IF]
}

export function createSwarmCommand(d: SwarmCommandDeps) {
  return {
    name: "swarm", description: DESC,
    async execute(i: { sessionID?: S; prompt?: { text?: S }; delivery?: S }): Promise<void> {
      const s = typeof i?.sessionID === "string" ? tr(i.sessionID) : ""; if (!s) return
      const p = pSC(i?.prompt?.text ?? "", { active: d.isActive ? !!d.isActive(s) : true }), { name: pn, force: pf } = p as any
      const rp = async (t: S, v: NotifyVariant = IF, ds?: S) => { (await d.notify?.(t, v, s)) === true || await em(d.ctx, s, t, false, ds) }
      const gt = <K extends keyof SwarmCommandDeps>(k: K) => (d[k] ?? (() => { throw new Error(`${k} unavailable`) })()) as NonNullable<SwarmCommandDeps[K]>
      const run = async (): Promise<RV | void> => {
        switch (p.op) {
          case "help": return [HLP, IF, DESC]
          case "error": return [p.message, ER]
          case "status": { const n = await d.getStatus(s); return [n ? fSS(n) : NOA] }
          case "board": { const n = await gt("getBoard")(s, { limit: p.limit, ...(p.since != null && { since: p.since }), ...(p.worker && { worker: p.worker }) }); return [n ? fBF(n) : NOA] }
          case "diff": {
            const r = await gt("getDiff")(s, pn, p.salvage), hd = `Diff ${pn}${p.salvage ? " (salvage)" : ""}`
            return !r.ok ? [`${hd} failed: ${r.error ?? "unavailable"}`, WN] : [`${hd}${r.diff ? `${r.truncated ? " [truncated]" : ""}:\n${r.diff}` : ": empty."}`]
          }
          case "merge": {
            const mw = gt("mergeWorker"); if (!p.all) return fM(pn, await mw(s, pn, p.mode))
            const sn = await d.getStatus(s); if (!sn) return [NOA, WN]
            const tg = (sn.unmerged ?? sn.workers.filter((w) => w.worktreePath && !w.mergedAt && w.state !== "killed")).map((w) => w.name)
            if (!ln(tg)) return ["No unmerged worktrees."]
            const r: any = await mw(s, "all", p.mode), ms = iA(r?.mergedWorkers) ? r.mergedWorkers : []
            if (r?.ok) return [jn([`Merge --all (${p.mode}): ${ln(ms) || ln(tg)}/${ln(tg)} ok:`, ...tg.map((n) => `  - ${n}`)]), p.mode === "check" ? IF : OK]
            return [bK(`Merge --all (${p.mode})`, r?.reason ?? (r?.failed?.map?.((x: any) => x?.name ?? x).join(",") || "failed"), r?.hint)[0], WN]
          }
          case "models": {
            const rs = await gt("listModels")(s); if (!ln(rs)) return ["No models."]
            const bk = rs.filter((m) => m.blocked), ok = rs.filter((m) => !m.blocked), lb = (m: ModelListEntry) => (m.provider ? `${m.provider}/${m.id}` : m.id)
            return [jn([
              `Models (${ln(rs)}${ln(bk) ? `, ${ln(bk)} tripped` : ""}):`,
              ...bk.slice(0, 8).map((m) => `  ! ${lb(m)} [tripped${m.ttlS ? ` ${m.ttlS}s` : ""}${m.reason ? `: ${m.reason}` : ""}]`),
              ...ok.slice(0, 12).map((m) => `  - ${lb(m)}`), ln(ok) > 12 && `  +${ln(ok) - 12}`,
            ]), ln(bk) ? WN : IF]
          }
          case "doctor": {
            const res: any = await gt("diagnose")(s, p.prune), r: DoctorReport = res?.report ?? res, pr = res?.pruned, l = r.locks_and_ui
            const bad = !/^(?:ok|none)$/.test(r.db.quick_check) || r.db.fk_violations > 0
            const wn = !!(l.stale_locks || l.foreign_locks || ln(r.worktrees_and_refs.orphan_dirty_wt) || ln(r.breakers) || O.values(r.counters).some(B0))
            return [`${fDR(r)}${pr ? `\nPruned: ${kv(pr)}` : ""}`, bad ? ER : wn ? WN : OK]
          }
          case "report": { const { file, report } = await gt("writeReport")(s); return [`Report (0600): ${file}\n${p.json ? jS(report) : fDR(report)}`, OK] }
          case "respawn": {
            const r: any = await gt("respawnWorker")(s, pn, p.model), w = r?.worker
            return r?.ok === false ? bK("Respawn", r.error ?? pn, r.hint) : [`Respawned ${pn}${w?.name && w.name !== pn ? ` -> ${w.name}` : ""}${w?.model ? ` (${w.model})` : ""}.`, OK]
          }
          case "stop": {
            const r = pf ? await d.stopSwarm(s, true) : await d.stopSwarm(s), u = r.unmerged
            return [r.stopped ? `Swarm stopped.${ln(u) ? `\nUnmerged worktrees:\n${u!.map((x) => `  - ${x.name}: ${x.branch ?? "?"} (${x.worktreePath ?? "?"})`).join("\n")}` : ""}` : NOA, !r.stopped ? IF : ln(u) ? WN : OK]
          }
          case "kill": {
            if (pn === "all" && d.killAll) {
              const { killed: k, blocked: b } = await d.killAll(s, pf)
              const o = jn([ln(k) && `Killed ${ln(k)} worker(s): ${k.join(", ")}.`, ln(b) && `Blocked (--force): ${b.map((x) => `${x.name}: ${x.error}`).join("; ")}.`])
              return [o || "No active workers.", !o ? IF : ln(b) ? WN : OK]
            }
            const r: any = await d.killWorker(s, pn, pf); if (r === false) return [`Worker ${pn} not found.`, WN]
            if (r?.ok === false) { const h = rz(r.hint || "", /\bforce:true\b/g, "--force"); return bK("Kill", r.error ?? pn, h.includes("--force") ? h : `${h ? `${h} ` : ""}Retry: /swarm kill ${pn} --force`) }
            return [`Killed worker ${pn}.`, OK]
          }
          case "pause": return cM(await d.pause(s, pn), pn, "already paused/inactive", pn ? `Paused worker ${pn}.` : "Paused swarm.")
          case "resume": return cM(await d.resume(s, { name: pn, extend: p.extend }), pn, pn ? "is not paused or stopped" : "is already active", `Resumed ${pn ?? "swarm"}${p.extend ? " (extended)" : ""}.`)
          case "steer": { const ok = (await d.steer(s, pn, p.text)) !== false; return [ok ? `Steered @${pn}.` : `Worker @${pn} not found.`, ok ? OK : WN] }
          case "model": {
            const r: any = pf ? await d.switchModel(s, pn, p.model, true) : await d.switchModel(s, pn, p.model)
            return [`Model ${pn ?? "coordinator"} -> ${p.model}${r?.deferred > 0 ? ` (${r.deferred} deferred)` : ""}.`, OK]
          }
          case "ckpt_save": { const c = await gt("saveCheckpoint")(s, { label: p.label, reason: "manual" }); return [`Saved ${c.id} (${sh(c.headSha, "state-only")})${qt(c.label)}.`, OK] }
          case "ckpt_list": {
            const cs = await gt("listCheckpoints")(s); if (!ln(cs)) return ["No checkpoints."]
            return [jn([`Checkpoints (${ln(cs)}):`, ...cs.map((c) => `  - ${c.id} ${new Date(c.createdAt).toISOString().slice(11, 19)}Z ${c.reason} ${sh(c.headSha, "no-git")}${qt(c.label)}`)])]
          }
          case "ckpt_restore": {
            const r = await gt("restoreCheckpoint")(s, p.id, pf); if (!r.ok) return bK("Restore", r.error ?? p.id)
            const tl = jn([r.preRestoreId && `pre-restore ${r.preRestoreId}`, ln(r.repointed) && `repointed ${r.repointed}`, ln(r.failedRepoint) && `failed repoint ${r.failedRepoint}`], "; ")
            return [`Restored ${p.id} (${sh(r.headSha)})${tl ? `; ${tl}` : ""}.`, ln(r.failedRepoint) ? WN : OK]
          }
          case "start": {
            const tt = p.task ? aT(p.task) : "", rs: any = await d.startSwarm(s, { task: p.task, repoRoot: d.getRepoRoot?.(), ...(tt && { title: tt }), ...(p.recipe && { recipe: p.recipe }) })
            const sw = rs.swarm ?? rs, cr = rs.created !== false, sp = ln(rs.spawned) ? ` (${ln(rs.spawned)}w)` : "", bd = p.task || `Run recipe ${p.recipe ?? sw.title}`
            const hd = cr ? jn([rs.repoSnapshot, readPlaybookSection("turn0")], "\n\n") : ""
            if (d.hasActiveClient?.()) { try { await d.notify?.(`Swarm ${sw.id} (${cr ? "started" : "active"})${sp}: ${sw.title || tt}`, OK, s) } catch {}; return em(d.ctx, s, hd ? `${hd}\n\n${bd}` : bd, true) }
            return em(d.ctx, s, `${COORDINATOR_ACTIVATION_HINT}\n\n${hd ? `${hd}\n\n` : ""}Swarm ${sw.id} (${cr ? "started" : "already active"})${sp}.\nTask:\n${bd}`, true)
          }
        }
      }
      try { const r = await run(); r && await rp(...r) } catch (e) { await rp(`Swarm error: ${e instanceof Error ? e.message : String(e)}`, ER) }
    },
  }
}
export { HLP as SWARM_HELP_TEXT, aT as autoTitle, pSC as parseSwarmCommand, fSS as formatSwarmStatus, fBF as formatBoardFeed, fDR as formatDoctorReport }
