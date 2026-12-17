import { COORDINATOR_ACTIVATION_HINT } from "./charter.ts"
import type { StatusPayload, UnmergedWorktree } from "./tools.ts"
import type { CheckpointRecord, SwarmRecord, UiHandle, V2Context } from "./types.ts"

type Maybe<T> = T | Promise<T>
type CtrlRes = { ok?: boolean; reason?: string } | boolean | null | undefined
export type NotifyVariant = "info" | "success" | "warning" | "error"
export interface KillAllReply { ok: boolean; killed: string[]; blocked: Array<{ name: string; error: string }> }
export type ParsedSwarmCommand =
  | { op: "help" | "status" | "ui_start" | "ui_stop" } | { op: "stop"; force: boolean } | { op: "start"; task: string } | { op: "error"; message: string }
  | { op: "kill"; name: string; force: boolean } | { op: "pause"; name?: string } | { op: "resume"; name?: string; extend: boolean }
  | { op: "steer"; name: string; text: string } | { op: "model"; name?: string; model: string }
  | { op: "ckpt_list" } | { op: "ckpt_save"; label?: string } | { op: "ckpt_restore"; id: string; force: boolean }
export interface SwarmCommandDeps {
  ctx: V2Context; getRepoRoot?: () => string; stopUi: () => Maybe<boolean>
  notify?: (text: string, variant: NotifyVariant, sessionID: string) => Maybe<boolean>
  startSwarm: (sessionId: string, input: { task: string; repoRoot?: string }) => Maybe<SwarmRecord | { swarm: SwarmRecord; created?: boolean }>
  getStatus: (sessionId: string) => Maybe<StatusPayload | null>; stopSwarm: (sessionId: string, force?: boolean) => Maybe<{ stopped: boolean; unmerged?: UnmergedWorktree[] }>
  killWorker: (sessionId: string, name: string, force?: boolean) => Maybe<unknown>; killAll?: (sessionId: string, force?: boolean) => Maybe<KillAllReply>
  pause: (sessionId: string, name?: string) => Maybe<unknown>
  resume: (sessionId: string, input: { name?: string; extend: boolean }) => Maybe<unknown>; steer: (sessionId: string, name: string, text: string) => Maybe<unknown>
  switchModel: (sessionId: string, name: string | undefined, model: string) => Maybe<unknown>; startUi: (sessionId: string) => Maybe<Pick<UiHandle, "url" | "port">>
  writeUiUrl?: (sessionId: string, url: string) => Maybe<string | null>
  saveCheckpoint?: (sessionId: string, input: { label?: string; reason: string }) => Maybe<CheckpointRecord>
  listCheckpoints?: (sessionId: string) => Maybe<CheckpointRecord[]>
  restoreCheckpoint?: (sessionId: string, id: string, force?: boolean) => Maybe<{ ok: boolean; id?: string; headSha?: string; preRestoreId?: string; repointed?: string[]; failedRepoint?: string[]; error?: string }>
}

export const SWARM_HELP_TEXT = [
  "opencode-ultraswarm commands:",
  "  /swarm <task>                    Start swarm & enable swarm tools (swarm.add dry_run to preview)",
  "  /swarm status | stop [--force]   Show status or stop swarm (--force drops unmerged worktrees)",
  "  /swarm kill <name|all> [--force] Kill worker(s), release leases, remove worktree (--force if unmerged)",
  "  /swarm pause [name]              Pause swarm or one worker",
  "  /swarm resume [name] [--extend]  Resume swarm/worker (optionally extend budget)",
  "  /swarm steer <name> <msg>        Post @<name> steering message from operator",
  "  /swarm model [name] <model>      Switch model in place (tier key or provider/id)",
  "  /swarm checkpoint [save [lbl]|list|restore <id> [--force]]  Save, list, or restore checkpoints",
  "  /swarm ui [stop] | help          Start/stop read-only loopback UI (127.0.0.1) or show help",
].join("\n")

const normName = (s: string) => s.replace(/^@/, "").toLowerCase(), isF = (s: string) => s.startsWith("-")
const tok = (s: string) => (s ? s.split(/\s+/) : []), okN = (s: string) => { const n = normName(s); return n && !isF(s) && !isF(n) ? n : "" }
const use = (s: string): ParsedSwarmCommand => ({ op: "error", message: `Usage: /swarm ${s}` })
export function parseSwarmCommand(rawText: string): ParsedSwarmCommand {
  const cleaned = String(rawText ?? "").trim().replace(/^\/swarm(?:\s+|$)/i, "").trim()
  if (!cleaned || /^(?:help|-h|--help)$/i.test(cleaned)) return { op: "help" }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(cleaned), h = (m?.[1] ?? "").toLowerCase(), rest = (m?.[2] ?? "").trim(), ps = tok(rest)
  if (h === "status") return !rest ? { op: "status" } : use("status")
  if (h === "stop") return !rest || rest === "--force" ? { op: "stop", force: rest === "--force" } : use("stop [--force]")
  if (h === "ui") return !rest ? { op: "ui_start" } : rest.toLowerCase() === "stop" ? { op: "ui_stop" } : use("ui [stop]")
  if (h === "kill") {
    const force = ps.includes("--force"), ns = ps.filter((p) => p !== "--force"), nm = ns.length === 1 ? okN(ns[0]) : ""
    return nm ? { op: "kill", name: nm, force } : use("kill <name|all> [--force] (use /swarm stop to stop the whole swarm)")
  }
  if (h === "pause") { const nm = ps.length === 1 ? okN(ps[0]) : ""; return !ps.length ? { op: "pause" } : nm ? { op: "pause", name: nm } : use("pause [name]") }
  if (h === "resume") {
    const extend = ps.includes("--extend"), ns = ps.filter((p) => p !== "--extend"), nm = ns.length === 1 ? okN(ns[0]) : ""
    return !ns.length ? { op: "resume", extend } : nm ? { op: "resume", name: nm, extend } : use("resume [name] [--extend]")
  }
  if (h === "steer") { const sm = /^@?(\S+)\s+([\s\S]+)$/.exec(rest), nm = sm?.[1] ? okN(sm[1]) : ""; return sm && nm && sm[2] ? { op: "steer", name: nm, text: sm[2].trim() } : use("steer <name> <msg>") }
  if (h === "model") {
    if (ps.some(isF)) return use("model [name] <model>")
    if (ps.length === 1) return { op: "model", model: ps[0] }
    const nm = ps.length === 2 ? okN(ps[0]) : ""
    return nm && ps[1] ? { op: "model", name: nm, model: ps[1] } : use("model [name] <model>")
  }
  if (h === "checkpoint" || (h === "ckpt" && /^(?:|list|save|restore)$/i.test(ps[0] ?? ""))) {
    const u = "checkpoint [save [label] | list | restore <id> [--force]]", sub = (ps[0] ?? "list").toLowerCase()
    if (sub === "list") return ps.length <= 1 ? { op: "ckpt_list" } : use(u)
    if (sub === "save") { const lbl = rest.slice(ps[0].length).trim(); return isF(lbl) ? use(u) : { op: "ckpt_save", ...(lbl ? { label: lbl } : {}) } }
    if (sub === "restore") { const rp = ps.slice(1), force = rp.includes("--force"), ids = rp.filter((x) => x !== "--force"); return ids.length === 1 && !isF(ids[0]) ? { op: "ckpt_restore", id: ids[0], force } : use(u) }
    return use(u)
  }
  return { op: "start", task: cleaned }
}

export function formatSwarmStatus(snap: StatusPayload, now = Date.now()): string {
  const s = snap.swarm, mins = Math.max(0, Math.round((now - s.createdAt) / 60_000))
  const cost = s.maxCostUsd !== null ? ` cost=$${s.costUsd.toFixed(3)}/$${s.maxCostUsd}` : (s.costUsd > 0 ? ` cost=$${s.costUsd.toFixed(3)}` : "")
  const bars = snap.barriers?.length ? ` | Barriers (${snap.barriers.length}): ${snap.barriers.map((b) => `${b.waiter}->[${b.waitFor.join(",")}]`).join(", ")}` : ""
  const unm = snap.unmerged?.length ? [`Unmerged: ${snap.unmerged.map((u) => u.name).join(", ")}`] : []
  const ws = (w: StatusPayload["workers"][number]) => (w.workspace === "worktree" ? (w.mergedAt ? "worktree:merged" : "worktree:unmerged") : w.workspace)
  const stOf = (x: string, r?: string | null) => (x === "paused" && r ? `${x}:${r}` : x)
  return [
    `Swarm ${s.id} [${stOf(s.status, s.pauseReason)}]${s.title ? ` "${s.title}"` : ""} | head=#${snap.head}`,
    `Budget: ${mins}/${s.maxMinutes}m | tokens=${s.tokensUsed}/${s.maxTokens} | turns=${s.turnsUsed}${cost}`,
    `Workers (${snap.workers.length}) | Leases (${snap.leases.length})${bars}:`,
    ...snap.workers.map((w) => `  - ${w.name} [${stOf(w.state, w.pauseReason)}] ws=${ws(w)} model=${w.model ?? "default"} turns=${w.turnsUsed} read=#${w.lastReadSeq}`),
    ...unm,
  ].join("\n")
}

const HELP_DESC = "Swarm: <task> | status | stop | kill | pause | resume | steer | model | ckpt [save|list|restore] | ui [stop] | help"
export const redactUiToken = (s: string): string => s.replace(/#token=[^\s"'<>]+/gi, "#token=[redacted]")
const descOf = (t: string) => {
  const ls = redactUiToken(t).trim().split(/\r?\n/).map((l) => l.trim().replace(/^-\s+/, "").replace(/\s{2,}/g, " ")).filter(Boolean)
  if (!ls.length) return "swarm"
  let f = ls[0]
  if (ls.length > 1 && (f.endsWith(":") || f.length < 72)) {
    for (let i = 1; i < ls.length && i < 4 && f.length < 116; i++) f += ` · ${ls[i]}`
  }
  return f.length <= 120 ? f : `${f.slice(0, 117)}...`
}
async function emit(ctx: V2Context, sessionID: string, text: string, start: boolean, desc?: string): Promise<void> {
  const safe = redactUiToken(text), s = ctx.session
  const p = { sessionID, text: safe, resume: start, delivery: "steer" as const }, sp = { ...p, description: descOf(desc ?? safe) }
  if (start) { if (s?.prompt) await s.prompt(p); else if (s?.synthetic) await s.synthetic(sp) }
  else { if (s?.synthetic) await s.synthetic(sp); else if (s?.prompt) await s.prompt(p) }
}
const ctrlMsg = (r: CtrlRes, verb: string, nm: string | undefined, noop: string, ok: string): [string, NotifyVariant] => {
  if (r !== false && !(r && typeof r === "object" && r.ok === false)) return [ok, "success"]
  if (typeof r === "object" && r?.reason === "not_found") return [nm ? `Worker ${nm} not found.` : `No active swarm to ${verb}.`, "warning"]
  return [nm ? `Worker ${nm} ${noop}.` : `Swarm ${noop}.`, "info"]
}

export function createSwarmCommand(deps: SwarmCommandDeps) {
  return {
    name: "swarm", description: "Start or control an opencode-ultraswarm session (status, stop, kill, pause, resume, steer, model, checkpoint, ui, help)",
    async execute(input: { sessionID?: string; prompt?: { text?: string }; delivery?: string }): Promise<void> {
      const sid = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""; if (!sid) return
      const p = parseSwarmCommand(input?.prompt?.text ?? "")
      const reply = async (t: string, v: NotifyVariant = "info", desc?: string) => {
        if (deps.notify && (await deps.notify(t, v, sid)) === true) return
        await emit(deps.ctx, sid, t, false, desc)
      }
      try {
        if (p.op === "help") return await reply(SWARM_HELP_TEXT, "info", HELP_DESC)
        if (p.op === "error") return await reply(p.message, "error")
        if (p.op === "status") {
          const snap = await deps.getStatus(sid)
          if (!snap) return await reply("No active swarm. Start one with /swarm <task>.")
          const sw = snap.swarm, wk = snap.workers.filter((w) => w.state === "working").length
          const st = sw.status === "paused" && sw.pauseReason ? `${sw.status}:${sw.pauseReason}` : sw.status
          const sd = `Swarm ${sw.id} [${st}] #${snap.head} · ${wk}/${snap.workers.length}w${snap.unmerged?.length ? ` · ${snap.unmerged.length} unm` : ""}${snap.barriers?.length ? ` · ${snap.barriers.length} bar` : ""}`
          return await reply(formatSwarmStatus(snap), "info", sd)
        }
        if (p.op === "stop") {
          const r = p.force ? await deps.stopSwarm(sid, true) : await deps.stopSwarm(sid)
          const ex = r.unmerged?.length ? `\nUnmerged worktrees (kept):\n${r.unmerged.map((u) => `  - ${u.name}: ${u.branch ?? "?"} (${u.worktreePath ?? "?"})`).join("\n")}` : ""
          const sd = r.stopped && r.unmerged?.length ? `Swarm stopped · ${r.unmerged.length} unmerged kept: ${r.unmerged.map((u) => u.name).join(", ")}` : undefined
          return await reply(r.stopped ? `Swarm stopped.${ex}` : "No active swarm to stop.", !r.stopped ? "info" : r.unmerged?.length ? "warning" : "success", sd)
        }
        if (p.op === "kill") {
          if (p.name === "all" && deps.killAll) {
            const r = await deps.killAll(sid, p.force)
            const out = [r.killed.length ? `Killed ${r.killed.length} worker(s): ${r.killed.join(", ")}.` : "", r.blocked.length ? `Blocked (retry with --force): ${r.blocked.map((b) => `${b.name}: ${b.error}`).join("; ")}.` : ""].filter(Boolean).join("\n")
            return await reply(out || "No active workers to kill.", !out ? "info" : r.blocked.length ? "warning" : "success")
          }
          const r = await deps.killWorker(sid, p.name, p.force) as { ok?: boolean; error?: string; hint?: string } | boolean | null
          if (r === false) return await reply(`Worker ${p.name} not found.`, "warning")
          if (r && typeof r === "object" && r.ok === false) return await reply(`Kill blocked: ${r.error ?? p.name}${r.hint ? `\n${r.hint}` : ""}`, "warning")
          return await reply(`Killed worker ${p.name}.`, "success")
        }
        if (p.op === "pause") return await reply(...ctrlMsg(await deps.pause(sid, p.name) as CtrlRes, "pause", p.name, "is already paused or inactive", p.name ? `Paused worker ${p.name}.` : "Paused swarm."))
        if (p.op === "resume") return await reply(...ctrlMsg(await deps.resume(sid, { name: p.name, extend: p.extend }) as CtrlRes, "resume", p.name, p.name ? "is not paused or stopped" : "is already active", `Resumed ${p.name ?? "swarm"}${p.extend ? " (budget extended)" : ""}.`))
        if (p.op === "steer") { const ok = (await deps.steer(sid, p.name, p.text)) !== false; return await reply(ok ? `Sent steer to @${p.name}.` : `Worker @${p.name} not found or killed.`, ok ? "success" : "warning") }
        if (p.op === "model") { await deps.switchModel(sid, p.name, p.model); return await reply(`Switched ${p.name ?? "coordinator"} model to ${p.model}.`, "success") }
        if (p.op === "ckpt_save") {
          if (!deps.saveCheckpoint) return await reply("Checkpoints unavailable.", "error")
          const c = await deps.saveCheckpoint(sid, { label: p.label, reason: "manual" })
          return await reply(`Saved checkpoint ${c.id} (${c.headSha ? c.headSha.slice(0, 8) : "state-only"})${c.label ? ` "${c.label}"` : ""}.`, "success")
        }
        if (p.op === "ckpt_list") {
          if (!deps.listCheckpoints) return await reply("Checkpoints unavailable.", "error")
          const cs = await deps.listCheckpoints(sid)
          if (!cs.length) return await reply("No checkpoints.")
          const sd = `Checkpoints (${cs.length}): ${cs.map((c) => `${c.id}${c.label ? ` "${c.label}"` : ""}`).join(", ")}`
          const body = [`Checkpoints (${cs.length}):`, ...cs.map((c) => `  - ${c.id} ${new Date(c.createdAt).toISOString().slice(11, 19)}Z ${c.reason} ${c.headSha ? c.headSha.slice(0, 8) : "no-git"}${c.label ? ` "${c.label}"` : ""}`)].join("\n")
          return await reply(body, "info", sd)
        }
        if (p.op === "ckpt_restore") {
          if (!deps.restoreCheckpoint) return await reply("Checkpoints unavailable.", "error")
          const r = await deps.restoreCheckpoint(sid, p.id, p.force)
          if (!r.ok) return await reply(`Restore blocked: ${r.error ?? p.id}`, "warning")
          return await reply(`Restored ${p.id} (${(r.headSha ?? "").slice(0, 8)})${r.preRestoreId ? `; pre-restore ${r.preRestoreId}` : ""}${r.repointed?.length ? `; repointed ${r.repointed.join(",")}` : ""}${r.failedRepoint?.length ? `; failed repoint ${r.failedRepoint.join(",")}` : ""}.`, r.failedRepoint?.length ? "warning" : "success")
        }
        if (p.op === "ui_stop") { const ok = Boolean(await deps.stopUi()); return await reply(ok ? "Swarm UI stopped." : "Swarm UI is not running.", ok ? "success" : "info") }
        if (p.op === "ui_start") {
          const ui = await deps.startUi(sid)
          const full = `Swarm UI (read-only, loopback): ${ui.url}\nKeep the #token fragment private. Stop with /swarm ui stop (auto-stops on idle TTL).`
          if (deps.notify && (await deps.notify(full, "info", sid)) === true) return
          const base = ui.port ? `http://127.0.0.1:${ui.port}/` : ui.url.replace(/#.*$/, "")
          const file = deps.writeUiUrl ? await deps.writeUiUrl(sid, ui.url) : null
          const msg = file
            ? `Swarm UI (read-only, loopback): ${base} | full URL (0600): ${file}\nOpen the URL from that file directly. Removed on stop (/swarm ui stop or idle TTL).`
            : `Swarm UI (read-only, loopback): ${base}\nToken omitted from chat context; attach TUI/GUI or stop with /swarm ui stop.`
          return await emit(deps.ctx, sid, msg, false, file ? `Swarm UI: ${base} — URL in ${file}` : `Swarm UI: ${base} (token omitted)`)
        }
        const res = await deps.startSwarm(sid, { task: p.task, repoRoot: deps.getRepoRoot?.() })
        const sw = "swarm" in res ? res.swarm : res, created = "swarm" in res ? res.created !== false : true
        await emit(deps.ctx, sid, `${COORDINATOR_ACTIVATION_HINT}\n\nSwarm ${sw.id} (${created ? "started" : "already active"}).\nTask:\n${p.task}`, true)
      } catch (e) { await reply(`Swarm error: ${e instanceof Error ? e.message : String(e)}`, "error") }
    },
  }
}
