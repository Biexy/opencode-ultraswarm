import { COORDINATOR_ACTIVATION_HINT } from "./charter.ts"
import type { StatusPayload, UnmergedWorktree } from "./tools.ts"
import type { CheckpointRecord, DoctorReport, MergeMode, SwarmRecord, UiHandle, V2Context } from "./types.ts"

type S = string; type B = boolean; type N = number; type U = unknown; type M<T> = T | Promise<T>; type RV = [S, NotifyVariant?, S?]; type F<R = U> = (s: S) => M<R>
export type NotifyVariant = "info" | "success" | "warning" | "error"
export interface KillAllReply { ok: B; killed: S[]; blocked: Array<{ name: S; error: S }> }
export interface MergeCommandReply {
  ok: B; mode: MergeMode; clean: B; merged: B; files: S[]
  violations?: S[]; conflicts?: S[]; commit?: S; reason?: S; hint?: S
}
export interface ModelListEntry { id: S; provider: S; blocked?: B; ttlS?: N; reason?: S }
export type ParsedSwarmCommand =
  | { op: "help" | "status" | "ui_start" | "ui_stop" | "models" | "doctor" }
  | { op: "stop"; force: B } | { op: "start"; task: S } | { op: "error"; message: S }
  | { op: "kill"; name: S; force: B } | { op: "pause"; name?: S } | { op: "resume"; name?: S; extend: B }
  | { op: "steer"; name: S; text: S } | { op: "model"; name?: S; model: S }
  | { op: "merge"; name?: S; all: B; mode: MergeMode }
  | { op: "ckpt_list" } | { op: "ckpt_save"; label?: S } | { op: "ckpt_restore"; id: S; force: B }
export interface SwarmCommandDeps {
  ctx: V2Context; getRepoRoot?: () => S; stopUi: () => M<B>; isActive?: (s: S) => B; hasActiveClient?: () => B
  notify?: (t: S, v: NotifyVariant, s: S) => M<B>
  startSwarm: (s: S, i: { task: S; repoRoot?: S; title?: S }) => M<SwarmRecord | { swarm: SwarmRecord; created?: B }>
  getStatus: F<StatusPayload | null>; stopSwarm: (s: S, f?: B) => M<{ stopped: B; unmerged?: UnmergedWorktree[] }>
  killWorker: (s: S, n: S, f?: B) => M<U>; killAll?: (s: S, f?: B) => M<KillAllReply>
  mergeWorker?: (s: S, n: S, m: MergeMode) => M<MergeCommandReply>
  listModels?: F<ModelListEntry[]>; diagnose?: F<DoctorReport>
  pause: (s: S, n?: S) => M<U>; resume: (s: S, i: { name?: S; extend: B }) => M<U>; steer: (s: S, n: S, t: S) => M<U>
  switchModel: (s: S, n: S | undefined, m: S) => M<U>; startUi: F<Pick<UiHandle, "url" | "port">>
  writeUiUrl?: (s: S, u: S) => M<S | null>
  saveCheckpoint?: (s: S, i: { label?: S; reason: S }) => M<CheckpointRecord>; listCheckpoints?: F<CheckpointRecord[]>
  restoreCheckpoint?: (s: S, id: S, f?: B) => M<{ ok: B; id?: S; headSha?: S; preRestoreId?: S; repointed?: S[]; failedRepoint?: S[]; error?: S }>
}

const HLP = `opencode-ultraswarm:
  /swarm [--] <task> | status | stop [--force]
  /swarm merge <name|--all> [--ff|--squash|--check]
  /swarm kill <name|all> [--force] | pause [name] | resume [name] [--extend]
  /swarm steer <name> <msg> | model [name] <model> | models
  /swarm checkpoint [save [label]|list|restore <id> [--force]]
  /swarm ui [stop] | doctor | help`

const SUBS = "help,status,stop,kill,pause,resume,steer,model,models,merge,checkpoint,ckpt,ui,doctor".split(",")
const LR = /^(?:(?:please|(?:can|could|would) you|let'?s|i (?:want|need)(?: you)? to|help(?: me)?(?: to)?)\s+)+/i
const UIH = "Swarm UI (read-only, loopback):", OK = "success", WN = "warning", IF = "info", ER = "error", CK = "Checkpoints"
const DESC = "Start/control ultraswarm (status|merge|stop|kill|pause|resume|steer|model|models|checkpoint|ui|doctor|help)"
const iF = (s: S) => s.startsWith("-"), oN = (s: S) => { const n = s.replace(/^@/, "").toLowerCase(); return n && !iF(s) && !iF(n) ? n : "" }
const one = (a: S[]) => (a.length === 1 ? oN(a[0]) : ""), fl = (a: S[], f: S) => [a.includes(f), a.filter((x) => x !== f)] as const
const us = (s: S): ParsedSwarmCommand => ({ op: "error", message: `Usage: /swarm ${s}` })
const sh = (s?: S | null, fb = "") => (s ? s.slice(0, 8) : fb), qt = (s?: S | null) => (s ? ` "${s}"` : "")
const kv = (o: object) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" "), jn = (a: any[], s = "\n") => a.filter(Boolean).join(s)
const sl = <T>(a: readonly T[], n: N, f: (x: T) => S = String) => a.slice(0, n).map(f).join(",")

function ed(a: S, b: S) {
  if (Math.abs(a.length - b.length) > 2) return 3
  const d = [...Array(b.length + 1).keys()]
  for (let i = 1; i <= a.length; i++) {
    let p = d[0]; d[0] = i
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t }
  }
  return d[b.length]
}

function aT(task: S): S {
  const t = `${task ?? ""}`.trim(), c = t.replace(/```[\s\S]*?```|https?:\/\/\S+/gi, " ").replace(/[*_`#>[\]]+/g, " ").trim()
  const ws = ((c.split(/\r?\n|[.!?]\s+/, 1)[0]?.replace(LR, "").trim() ?? "") || c).split(/\s+/).filter(Boolean)
  if (!ws.length) return t.slice(0, 48)
  let o = ""
  for (const w of ws.slice(0, 6)) { const n = o ? `${o} ${w}` : w; if (n.length > 48) break; o = n }
  return o || ws[0].slice(0, 48)
}

function pSC(rawText: S, opts?: { active?: B }): ParsedSwarmCommand {
  const act = opts?.active ?? true, cl = `${rawText ?? ""}`.trim().replace(/^\/swarm(?:\s+|$)/i, "").trim()
  if (!cl || /^(?:help|-h|--help)$/i.test(cl)) return { op: "help" }
  if (cl === "--") return us("-- <task>")
  const es = /^--\s+([\s\S]+)$/.exec(cl); if (es) return { op: "start", task: es[1].trim() }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(cl), h = (m?.[1] ?? "").toLowerCase(), rs = (m?.[2] ?? "").trim(), ps = rs ? rs.split(/\s+/) : []
  const pe = (u: S): ParsedSwarmCommand => (!act && ps.length > 0 && !ps.some(iF) ? { op: "start", task: cl } : us(u))
  switch (h) {
    case "status": case "models": case "doctor": return !rs ? { op: h } : pe(h)
    case "stop": return !rs || rs === "--force" ? { op: "stop", force: !!rs } : pe("stop [--force]")
    case "ui": return !rs ? { op: "ui_start" } : rs.toLowerCase() === "stop" ? { op: "ui_stop" } : pe("ui [stop]")
    case "merge": {
      const u = "merge <name|--all> [--ff|--squash|--check]"; let all = false, mode: MergeMode | null = null; const ns: S[] = []
      for (const p of ps) {
        if (p === "--all") all = true
        else if (/^--(?:ff|squash|check)$/.test(p)) { const nx = p.slice(2) as MergeMode; if (mode && mode !== nx) return us(u); mode = nx }
        else if (iF(p)) return us(u)
        else ns.push(p)
      }
      const name = all ? "" : one(ns)
      return (all ? ns.length : !name) ? pe(u) : { op: "merge", ...(name && { name }), all, mode: mode ?? "squash" }
    }
    case "kill": { const [force, ns] = fl(ps, "--force"), name = one(ns); return name ? { op: "kill", name, force } : pe("kill <name|all> [--force] (use /swarm stop to stop the whole swarm)") }
    case "pause": { const n = one(ps); return !ps.length || n ? { op: "pause", ...(n && { name: n }) } : pe("pause [name]") }
    case "resume": { const [extend, ns] = fl(ps, "--extend"), n = one(ns); return !ns.length || n ? { op: "resume", ...(n && { name: n }), extend } : pe("resume [name] [--extend]") }
    case "steer": { const sm = /^@?(\S+)\s+([\s\S]+)$/.exec(rs), name = sm?.[1] ? oN(sm[1]) : ""; return sm && name && sm[2] ? { op: "steer", name, text: sm[2].trim() } : pe("steer <name> <msg>") }
    case "model": {
      const u = "model [name] <model>", ok = (s: S) => act || s.includes("/")
      if (ps.some(iF)) return us(u)
      const n = ps.length === 2 ? oN(ps[0]) : "", md = ps.length === 1 ? ps[0] : n ? ps[1] : ""
      return md && ok(md) ? { op: "model", ...(n && { name: n }), model: md } : pe(u)
    }
    case "checkpoint": case "ckpt":
      if (h === "ckpt" && !/^(?:|list|save|restore)$/i.test(ps[0] ?? "")) break
      const u = "checkpoint [save [label]|list|restore <id> [--force]]", sub = (ps[0] ?? "list").toLowerCase()
      if (sub === "list") return ps.length <= 1 ? { op: "ckpt_list" } : pe(u)
      if (sub === "save") { const label = rs.slice(ps[0].length).trim(); return iF(label) ? us(u) : { op: "ckpt_save", ...(label && { label }) } }
      if (sub === "restore") { const [force, ids] = fl(ps.slice(1), "--force"); return ids.length === 1 && !iF(ids[0]) ? { op: "ckpt_restore", id: ids[0], force } : pe(u) }
      return pe(u)
  }
  if (!act && !ps.length && h.length >= 3 && !iF(h)) {
    let b = "", bd = 3; for (const s of SUBS) { const d = ed(h, s); if (d > 0 && d < bd) { bd = d; b = s } }
    if (b) return { op: "error", message: `Unknown "/swarm ${h}". Did you mean /swarm ${b}? Use /swarm -- ${h} for a task.` }
  }
  return { op: "start", task: cl }
}

function fSS(sn: StatusPayload, nw = Date.now()): S {
  const s = sn.swarm, m = Math.max(0, Math.round((nw - s.createdAt) / 6e4)), st = (x: S, r?: S | null) => (x === "paused" && r ? `${x}:${r}` : x)
  const c = s.maxCostUsd !== null ? ` cost=$${s.costUsd.toFixed(3)}/$${s.maxCostUsd}` : s.costUsd > 0 ? ` cost=$${s.costUsd.toFixed(3)}` : ""
  const bs = sn.barriers?.length ? ` | Barriers (${sn.barriers.length}): ${sn.barriers.map((b) => `${b.waiter}->[${b.waitFor.join(",")}]`).join(", ")}` : ""
  const wR = (w: StatusPayload["workers"][N]) =>
    `  - ${w.name} [${st(w.state, w.pauseReason)}] ws=${w.workspace === "worktree" ? (w.mergedAt ? "worktree:merged" : "worktree:unmerged") : w.workspace} model=${w.model ?? "default"} turns=${w.turnsUsed} read=#${w.lastReadSeq}`
  return [
    `Swarm ${s.id} [${st(s.status, s.pauseReason)}]${qt(s.title)} | head=#${sn.head}`,
    `Budget: ${m}/${s.maxMinutes}m | tokens=${s.tokensUsed}/${s.maxTokens} | turns=${s.turnsUsed}${c}`,
    `Workers (${sn.workers.length}) | Leases (${sn.leases.length})${bs}:`,
    ...sn.workers.map(wR), ...(sn.unmerged?.length ? [`Unmerged: ${sn.unmerged.map((u) => u.name).join(", ")}`] : []),
  ].join("\n")
}

function fDR(r: DoctorReport): S {
  const kb = (b: N) => `${Math.round(b / 1024)}KB`, yn = (v: B) => (v ? "on" : "off")
  const { host: h, db, locks_and_ui: lk, worktrees_and_refs: wt } = r
  const { coexist: cx, mem_mb: mm } = h, bt = db.bytes, ui = lk.ui, od = wt.orphan_dirty_wt, vv = Object.values(h.v2_caps)
  return `Swarm doctor v${r.v} (s${r.schema}) ${h.runtime} ${h.platform} up=${h.uptime_s}s mem=${mm.rss}/${mm.heap_used}MB
Host: caps=${vv.filter(Boolean).length}/${vv.length} pol=${cx.policies} pump=${yn(cx.pump_alive)} wd=${yn(cx.watchdog_on)} rpc=${yn(cx.rpc_bound)} cli=${cx.clients.tui}t/${cx.clients.gui}g
DB: ${db.driver} qc=${db.quick_check} fk=${db.fk_violations} idx=${db.indexes_ok ? "ok" : "bad"} db=${kb(bt.db)} wal=${kb(bt.wal)} sp=${kb(bt.spools)}(${bt.spool_files})
Rows: ${kv(db.counts)}
Locks: n=${lk.pid_locks.length} stale=${lk.stale_locks} fg=${lk.foreign_locks} UI:${ui.running ? `on(:${ui.port ?? "?"},${ui.clients}c)` : "off"} url=${ui.url_file}
WT: act=${wt.active_wt} unm=${wt.unmerged_stopped_wt} oc=${wt.orphan_clean_wt} od=${od.length}${od.length ? ` [${sl(od, 4, (d) => `${d.id}:${d.dirty_count}d/${d.ahead}a`)}]` : ""} br=${wt.orphan_branches} ck=${wt.orphan_ckpt_refs}
Breakers: ${sl(r.breakers, 4, (b) => `${b.key}(${b.kind},${b.ttl_s}s)`) || "none"}
Reg: ${kv(r.registry)}
Cnt: ${kv(r.counters)}
Errors: ${sl(r.last_errors, 3, (e) => `${e.code}@${e.op}${e.status || e.errno ? `:${e.status || e.errno}` : ""}(${e.age_s ?? 0}s)`) || "none"}`
}

const rUT = (s: S): S => s.replace(/#token=[^\s"'<>]+/gi, "#token=[redacted]")
const dOf = (t: S) => {
  const ls = rUT(t).trim().split(/\r?\n/).map((l) => l.trim().replace(/^-\s+/, "").replace(/\s{2,}/g, " ")).filter(Boolean)
  if (!ls.length) return "swarm"
  let f = ls[0]; if (ls.length > 1 && (f.endsWith(":") || f.length < 72)) for (let i = 1; i < ls.length && i < 4 && f.length < 116; i++) f += ` · ${ls[i]}`
  return f.length <= 120 ? f : `${f.slice(0, 117)}...`
}
async function em(c: V2Context, sid: S, t: S, st: B, ds?: S) {
  const sf = rUT(t), s = c.session, p = { sessionID: sid, text: sf, resume: st, delivery: "steer" as const }
  if ((st ? !s?.prompt : !!s?.synthetic) && s?.synthetic) await s.synthetic({ ...p, description: dOf(ds ?? sf) })
  else if (s?.prompt) await s.prompt(p)
}
const cM = (r: any, v: S, n: S | undefined, np: S, ok: S): RV => {
  const w = n ? `Worker ${n}` : ""
  return r !== false && r?.ok !== false ? [ok, OK] : r?.reason === "not_found" ? [w ? `${w} not found.` : `No active swarm to ${v}.`, WN] : [`${w || "Swarm"} ${np}.`, IF]
}
const fM = (n: S, r: MergeCommandReply): RV => {
  if (!r.ok) {
    const dt = r.conflicts?.length ? ` [${sl(r.conflicts, 4)}]` : r.violations?.length ? ` [${r.violations.slice(0, 3).join("; ")}]` : ""
    return [`Merge ${n} (${r.mode}) blocked: ${r.reason ?? "failed"}${dt}${r.hint ? `\n${r.hint}` : ""}`, WN]
  }
  const nf = `${r.files.length} file(s)`
  return r.mode === "check" ? [`Merge check ${n}: clean (${nf})${r.reason ? ` — ${r.reason}` : ""}.`, IF]
    : r.merged ? [`Merged ${n} (${r.mode}): ${nf}${r.commit ? ` (${sh(r.commit)})` : ""}.`, OK]
    : [`Merge ${n}: ${r.reason ?? "nothing to merge"}.`, IF]
}

export function createSwarmCommand(d: SwarmCommandDeps) {
  return {
    name: "swarm", description: DESC,
    async execute(i: { sessionID?: S; prompt?: { text?: S }; delivery?: S }): Promise<void> {
      const sid = typeof i?.sessionID === "string" ? i.sessionID.trim() : ""; if (!sid) return
      const p = pSC(i?.prompt?.text ?? "", { active: d.isActive ? !!d.isActive(sid) : true })
      const rp = async (t: S, v: NotifyVariant = IF, ds?: S) => { if (d.notify && (await d.notify(t, v, sid)) === true) return; await em(d.ctx, sid, t, false, ds) }
      const ua = (l: S): RV => [`${l} unavailable.`, ER]
      const run = async (): Promise<RV | void> => {
        switch (p.op) {
          case "help": return [HLP, IF, DESC]
          case "error": return [p.message, ER]
          case "status": { const sn = await d.getStatus(sid); return [sn ? fSS(sn) : "No active swarm. Run /swarm <task>."] }
          case "merge": {
            if (!d.mergeWorker) return ua("Merge")
            if (!p.all) return fM(p.name!, await d.mergeWorker(sid, p.name!, p.mode))
            const sn = await d.getStatus(sid); if (!sn) return ["No active swarm.", WN]
            const tg = (sn.unmerged ?? sn.workers.filter((w) => w.workspace === "worktree" && w.worktreePath && !w.mergedAt && w.state !== "killed")).map((w) => w.name)
            if (!tg.length) return ["No unmerged worktrees."]
            const ok: S[] = [], bd: S[] = []
            for (const n of tg) { const r = await d.mergeWorker(sid, n, p.mode), [l] = fM(n, r); (r.ok ? ok : bd).push(`  - ${l.replace(/\n/g, " — ")}`) }
            return [[`Merge --all (${p.mode}): ${ok.length}/${tg.length} ok${bd.length ? `, ${bd.length} blocked` : ""}:`, ...ok, ...bd].join("\n"), bd.length ? WN : p.mode === "check" ? IF : OK]
          }
          case "models": {
            if (!d.listModels) return ua("Models")
            const rs = await d.listModels(sid); if (!rs.length) return ["No models reported."]
            const bk = rs.filter((m) => m.blocked), ok = rs.filter((m) => !m.blocked), lb = (m: ModelListEntry) => (m.provider ? `${m.provider}/${m.id}` : m.id)
            return [[
              `Models (${rs.length}${bk.length ? `, ${bk.length} tripped` : ""}):`,
              ...bk.slice(0, 8).map((m) => `  ! ${lb(m)} [tripped${m.ttlS ? ` ${m.ttlS}s` : ""}${m.reason ? `: ${m.reason}` : ""}]`),
              ...ok.slice(0, 12).map((m) => `  - ${lb(m)}`), ...(ok.length > 12 ? [`  ... +${ok.length - 12} more`] : []),
            ].join("\n"), bk.length ? WN : IF]
          }
          case "doctor": {
            if (!d.diagnose) return ua("Doctor")
            const r = await d.diagnose(sid), { db, locks_and_ui: l, worktrees_and_refs: w } = r
            const bad = !/^(?:ok|none)$/.test(db.quick_check) || db.fk_violations > 0
            const wn = !!(l.stale_locks || l.foreign_locks || w.orphan_dirty_wt.length || r.breakers.length || Object.values(r.counters).some(Boolean))
            return [fDR(r), bad ? ER : wn ? WN : OK]
          }
          case "stop": {
            const r = p.force ? await d.stopSwarm(sid, true) : await d.stopSwarm(sid), un = r.unmerged
            const ex = un?.length ? `\nUnmerged worktrees (kept):\n${un.map((u) => `  - ${u.name}: ${u.branch ?? "?"} (${u.worktreePath ?? "?"})`).join("\n")}` : ""
            return [r.stopped ? `Swarm stopped.${ex}` : "No active swarm to stop.", !r.stopped ? IF : un?.length ? WN : OK]
          }
          case "kill": {
            if (p.name === "all" && d.killAll) {
              const r = await d.killAll(sid, p.force)
              const o = jn([
                r.killed.length && `Killed ${r.killed.length} worker(s): ${r.killed.join(", ")}.`,
                r.blocked.length && `Blocked (retry with --force): ${r.blocked.map((b) => `${b.name}: ${b.error}`).join("; ")}.`,
              ])
              return [o || "No active workers.", !o ? IF : r.blocked.length ? WN : OK]
            }
            const r: any = await d.killWorker(sid, p.name, p.force)
            if (r === false) return [`Worker ${p.name} not found.`, WN]
            if (r?.ok === false) {
              const h = (r.hint || "").replace(/\bforce:true\b/g, "--force")
              return [`Kill blocked: ${r.error ?? p.name}\n${h.includes("--force") ? h : `${h ? `${h} ` : ""}Retry: /swarm kill ${p.name} --force`}`, WN]
            }
            return [`Killed worker ${p.name}.`, OK]
          }
          case "pause": return cM(await d.pause(sid, p.name), "pause", p.name, "already paused/inactive", p.name ? `Paused worker ${p.name}.` : "Paused swarm.")
          case "resume": return cM(
            await d.resume(sid, { name: p.name, extend: p.extend }), "resume", p.name, p.name ? "is not paused or stopped" : "is already active",
            `Resumed ${p.name ?? "swarm"}${p.extend ? " (budget extended)" : ""}.`,
          )
          case "steer": { const ok = (await d.steer(sid, p.name, p.text)) !== false; return [ok ? `Sent steer to @${p.name}.` : `Worker @${p.name} not found.`, ok ? OK : WN] }
          case "model": { await d.switchModel(sid, p.name, p.model); return [`Switched ${p.name ?? "coordinator"} model to ${p.model}.`, OK] }
          case "ckpt_save": {
            if (!d.saveCheckpoint) return ua(CK)
            const c = await d.saveCheckpoint(sid, { label: p.label, reason: "manual" })
            return [`Saved checkpoint ${c.id} (${sh(c.headSha, "state-only")})${qt(c.label)}.`, OK]
          }
          case "ckpt_list": {
            if (!d.listCheckpoints) return ua(CK)
            const cs = await d.listCheckpoints(sid); if (!cs.length) return ["No checkpoints."]
            return [[`Checkpoints (${cs.length}):`, ...cs.map((c) => `  - ${c.id} ${new Date(c.createdAt).toISOString().slice(11, 19)}Z ${c.reason} ${sh(c.headSha, "no-git")}${qt(c.label)}`)].join("\n")]
          }
          case "ckpt_restore": {
            if (!d.restoreCheckpoint) return ua(CK)
            const r = await d.restoreCheckpoint(sid, p.id, p.force); if (!r.ok) return [`Restore blocked: ${r.error ?? p.id}`, WN]
            const tl = jn([r.preRestoreId && `pre-restore ${r.preRestoreId}`, r.repointed?.length && `repointed ${r.repointed.join(",")}`, r.failedRepoint?.length && `failed repoint ${r.failedRepoint.join(",")}`], "; ")
            return [`Restored ${p.id} (${sh(r.headSha)})${tl ? `; ${tl}` : ""}.`, r.failedRepoint?.length ? WN : OK]
          }
          case "ui_stop": { const ok = !!(await d.stopUi()); return [ok ? "Swarm UI stopped." : "Swarm UI not running.", ok ? OK : IF] }
          case "ui_start": {
            const u = await d.startUi(sid), f = d.writeUiUrl ? await d.writeUiUrl(sid, u.url) : null
            if (d.notify && (await d.notify(`${UIH} ${u.url}\nKeep #token private; /swarm ui stop to close.`, IF, sid)) === true) return
            const bs = u.port ? `http://127.0.0.1:${u.port}/` : u.url.replace(/#.*$/, "")
            return void await em(d.ctx, sid, f ? `${UIH} ${bs} | URL (0600): ${f}\nOpen file URL directly; removed on /swarm ui stop.` : `${UIH} ${bs}\nToken omitted; attach TUI/GUI or /swarm ui stop.`, false)
          }
          case "start": {
            const tt = aT(p.task), rs = await d.startSwarm(sid, { task: p.task, repoRoot: d.getRepoRoot?.(), title: tt })
            const sw = "swarm" in rs ? rs.swarm : rs, cr = !("swarm" in rs) || rs.created !== false
            if (d.hasActiveClient?.()) {
              if (d.notify) try { await d.notify(`Swarm ${sw.id} (${cr ? "started" : "active"}): ${sw.title || tt}`, OK, sid) } catch {}
              return void await em(d.ctx, sid, p.task, true)
            }
            return void await em(d.ctx, sid, `${COORDINATOR_ACTIVATION_HINT}\n\nSwarm ${sw.id} (${cr ? "started" : "already active"}).\nTask:\n${p.task}`, true)
          }
        }
      }
      try { const r = await run(); if (r) await rp(...r) } catch (e) { await rp(`Swarm error: ${e instanceof Error ? e.message : String(e)}`, ER) }
    },
  }
}
export { HLP as SWARM_HELP_TEXT, aT as autoTitle, pSC as parseSwarmCommand, fSS as formatSwarmStatus, fDR as formatDoctorReport, rUT as redactUiToken }
