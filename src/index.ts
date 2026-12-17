import fs from "node:fs"
import path from "node:path"
import { readBoard } from "./board.ts"
import {
  COORDINATOR_CHARTER, WORKER_CHARTER, ensureCoordinatorCharter, ensureWorkerCharter,
  removeSystemBlock, stripSwarmTaggedParts, upsertEphemeralDelta,
} from "./charter.ts"
import { createSwarmCommand } from "./commands.ts"
import { loadConfig } from "./config.ts"
import { checkFileAccess, heartbeatLeases } from "./leases.ts"
import { getRegistry, type InstanceSlot } from "./registry.ts"
import { SWARM_RPC, type RpcSnapshot } from "./rpc.ts"
import { createRuntime, parseModelSpec, type SwarmRuntime } from "./runtime.ts"
import { chmodSafe, ensurePrivateDir } from "./store.ts"
import { createSwarmTools, type StatusPayload } from "./tools.ts"
import { EPHEMERAL_META_KEY, PLUGIN_ID, TOOL_NAMES, type CallerContext, type SessionBinding, type UiBarrier, type UiHandle, type V2Context, type V2Registration, type WorkerDiffStat, type WorkerRecord } from "./types.ts"
import { createUiController } from "./ui.ts"
import { worktreeDiffStat } from "./worktree.ts"

const UI_URL_FILE = "ui-url.txt", DIFF_TTL_MS = 3_000
const uiUrlPath = (dd: string) => path.join(dd, UI_URL_FILE)
const rmUiUrl = (dd: string) => { try { fs.rmSync(uiUrlPath(dd), { force: true }) } catch {} }
function writeUiUrlFile(dd: string, url: string): string | null {
  try {
    const f = uiUrlPath(dd); ensurePrivateDir(dd); fs.rmSync(f, { force: true })
    fs.writeFileSync(f, `${url}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" }); chmodSafe(f, 0o600); return f
  } catch { return null }
}

const STOP_NOTE = "[SWARM STOPPED: swarm tools unloaded; run /swarm <task> or use subagent/direct tools]"
const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit", "multi_edit", "notebook_edit", "notebookedit", "delete", "remove", "move", "rename", "bigboy_write", "bigboy_edit"])
const PATH_KEYS = ["filePath", "file_path", "path", "target_file", "targetFile", "destination", "dest", "oldPath", "newPath", "old_path", "new_path"]
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm
const normTool = (ev: Record<string, unknown>) => String(ev.tool ?? "").trim().toLowerCase().replace(/-/g, "_")
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v))
const unmergedOf = (ws: readonly WorkerRecord[]) =>
  ws.filter((w) => w.worktreePath && !w.mergedAt && w.state !== "killed")
    .map((w) => ({ name: w.name, branch: w.branch, worktreePath: w.worktreePath }))
function extractPaths(input: unknown): string[] {
  if (!isObj(input)) return []
  const out: string[] = [], push = (v: unknown) => { if (typeof v === "string" && v.trim()) out.push(v.trim()) }
  for (const k of PATH_KEYS) push(input[k])
  if (Array.isArray(input.files)) for (const f of input.files) { if (typeof f === "string") push(f); else if (isObj(f)) for (const k of ["path", "filePath", "file_path"]) push(f[k]) }
  for (const k of ["patchText", "patch", "diff"]) if (typeof input[k] === "string") { PATCH_FILE_RE.lastIndex = 0; for (let m: RegExpExecArray | null; (m = PATCH_FILE_RE.exec(input[k])) !== null;) push(m[1]) }
  return out
}

export async function setup(ctx?: V2Context): Promise<() => Promise<void>> {
  if (!ctx?.session || !ctx.tool) return async () => {}
  const dir = ctx.location?.directory || ctx.location?.project?.directory || process.cwd()
  const config = loadConfig(dir, ctx.options), reg = getRegistry(), slot = reg.register(dir, ctx, config)
  const disposers: Array<() => Promise<void> | void> = []
  const capEvict = (c: { size: number; keys(): IterableIterator<string>; delete(k: string): boolean }, max: number, has: boolean) => { if (!has && c.size >= max) c.delete(c.keys().next().value!) }
  const setCaller = (sid: string, p: CallerContext) => {
    const n: CallerContext = { ...reg.callers.get(sid), ...p }
    if (!n.model && !n.agent && !n.variant) return
    capEvict(reg.callers, 256, reg.callers.has(sid)); reg.callers.set(sid, n)
  }
  const track = async (p: Promise<V2Registration> | undefined) => { try { const r = await p; if (typeof r?.dispose === "function") disposers.push(() => r.dispose()) } catch {} }
  const storeOf = (s: InstanceSlot) => reg.getStore(s.dataDir, s.dataDirKey)
  const toRpcSnap = (sid: string): RpcSnapshot | null => {
    const sn = getStatus(sid); if (!sn) return null
    const sw = sn.swarm, bt: string[] = [], bs = sn.barriers ?? [], rt = bs.length ? rtOf(sid) : null
    for (const b of bs) {
      for (const t of b.waitFor?.length ? rt!.pendingTargets(sw.id, b.waitFor, b.afterSeq ?? 0) : []) if (typeof t === "string" && t && !bt.includes(t)) { bt.push(t); if (bt.length >= 3) break }
      if (bt.length >= 3) break
    }
    return {
      swarm: { id: sw.id, title: sw.title ?? "", status: sw.status, coordinatorSessionId: sw.coordinatorSessionId, createdAt: sw.createdAt, maxMinutes: sw.maxMinutes, tokensUsed: sw.tokensUsed, maxTokens: sw.maxTokens, turnsUsed: sw.turnsUsed, ...(sw.pauseReason ? { pauseReason: sw.pauseReason } : {}) },
      head: sn.head, budgetPct: sn.budgetPct ?? 0, barriers: sn.barriers?.length ?? 0, barrierTargets: bt, unmerged: sn.unmerged?.length ?? 0,
      workers: sn.workers.map((w) => ({ name: w.name, sessionId: w.sessionId ?? "", state: w.state, model: w.model ?? null, turnsUsed: w.turnsUsed, workspace: w.workspace, mergedAt: w.mergedAt ?? null, pauseReason: w.pauseReason ?? null })),
    }
  }
  const getDiffStats = async (s: InstanceSlot, swId: string, repoRoot: string, ws: readonly WorkerRecord[]) => {
    const unm = ws.filter((w) => w.workspace === "worktree" && w.worktreePath && !w.mergedAt && w.state !== "killed")
    if (!unm.length) return undefined
    const ck = `${s.dataDirKey}\0${swId}`, ts = Date.now(), hit = reg.diffCache.get(ck)
    if (hit && ts - hit.at < DIFF_TTL_MS) return Object.keys(hit.stats).length ? hit.stats : undefined
    const stats: Record<string, WorkerDiffStat> = {}
    await Promise.all(unm.slice(0, 16).map(async (w) => {
      const d = await worktreeDiffStat({ repoRoot, dataDir: s.dataDir, worktreePath: w.worktreePath, branch: w.branch, baseRef: w.baseRef })
      if (d) stats[w.name] = d
    }))
    capEvict(reg.diffCache, 32, reg.diffCache.has(ck)); reg.diffCache.set(ck, { at: Date.now(), stats })
    return Object.keys(stats).length ? stats : undefined
  }
  const queueChanged = (sid: string) => {
    if (!sid || !reg.hasActiveClient() || !reg.rpcReg?.emit || reg.rpcTimers.has(sid)) return
    if (reg.rpcTimers.size >= 64) { const k = reg.rpcTimers.keys().next().value!; clearTimeout(reg.rpcTimers.get(k)); reg.rpcTimers.delete(k) }
    const tm = setTimeout(() => { reg.rpcTimers.delete(sid); if (reg.hasActiveClient()) void reg.emitRpc("changed", { sessionID: sid, snapshot: toRpcSnap(sid) }) }, 250)
    tm.unref?.(); reg.rpcTimers.set(sid, tm)
  }
  const emitRpcFor = (data: unknown) => {
    if (!reg.hasActiveClient() || !reg.rpcReg?.emit || !isObj(data)) return
    if (typeof data.coordinatorSessionId === "string") queueChanged(data.coordinatorSessionId)
    if (Array.isArray(data.sids)) for (const x of data.sids) if (typeof x === "string") queueChanged(x)
    const swId = typeof data.swarmId === "string" ? data.swarmId : typeof data.id === "string" ? data.id : ""
    if (swId) for (const [k, b] of reg.sessions) if (b.swarmId === swId) queueChanged(k)
  }
  const rtForSlot = (s: InstanceSlot): SwarmRuntime => {
    const c = reg.runtimes.get(s.dataDirKey) as SwarmRuntime | undefined; if (c) return c
    const rt = createRuntime({
      store: storeOf(s), config: s.config, recovered: reg.recovered,
      getCtx: (sid) => (sid ? reg.getContextForSession(sid, s.ctx) : reg.getContextForDir(s.dir)),
      bindSession: (sid, b) => reg.bindSession(sid, b, s.dataDirKey), unbindSession: (sid) => reg.unbindSession(sid), getBinding: (sid) => reg.sessions.get(sid),
      getCaller: (sid) => reg.callers.get(sid),
      onModelChanged: (sid, ref) => setCaller(sid, { model: `${ref.providerID}/${ref.id}`, variant: ref.variant }),
      onSwarmsChanged: (n) => reg.setDirActiveCount(s.dataDirKey, n),
      onSwarmStopped: (csid, r) => { rmUiUrl(s.dataDir); if (r !== "coordinator_deleted") { capEvict(reg.stoppedCoords, 128, reg.stoppedCoords.has(csid)); reg.stoppedCoords.add(csid) } },
      emitUi: (ev, data) => {
        if (ev === "roster.updated" || ev === "message.posted" || ev === "board.post") reg.clearDiffCache(s.dataDirKey)
        reg.uis.get(s.dataDirKey)?.publish(ev, data); emitRpcFor(data)
      },
    })
    reg.runtimes.set(s.dataDirKey, rt); return rt
  }
  const ownerSlot = (sid?: string): InstanceSlot => (sid && reg.sessionOwners.get(sid) ? reg.instanceForDataDir(reg.sessionOwners.get(sid)!) : undefined) ?? slot
  const reqBind = (sid: string): SessionBinding => { const b = reg.sessions.get(sid); if (!b) throw new Error("no active swarm for this session; run /swarm <task> first (or /swarm help)"); return b }
  const getStatus = (sid: string): StatusPayload | null => {
    const b = reg.sessions.get(sid), snap = b ? rtForSlot(ownerSlot(sid)).getStatus(b.swarmId) : null
    return snap
      ? { ok: true, swarm: snap.swarm, head: snap.head, budgetPct: snap.budgetPct, workers: snap.workers, leases: snap.leases, barriers: snap.barriers, unmerged: unmergedOf(snap.workers) }
      : null
  }
  const killWorker = (sid: string, name: string, force = false) => rtForSlot(ownerSlot(sid)).killWorker(reqBind(sid).swarmId, name, "killed", force)
  const killAll = (sid: string, force = false) => rtForSlot(ownerSlot(sid)).killAll(reqBind(sid).swarmId, "killed", force)
  const stopSwarm = async (sid: string, force = false, skipCoord = false) => {
    const s = ownerSlot(sid), b = reg.sessions.get(sid)
    if (!b) { if (!reg.activeDirs.has(s.dataDirKey)) rmUiUrl(s.dataDir); return { stopped: false } }
    const rt = rtForSlot(s), stopped = await rt.stopSwarm(b.swarmId, "stopped", force, skipCoord && b.role === "coordinator"), snap = rt.getStatus(b.swarmId)
    return { stopped, unmerged: snap ? unmergedOf(snap.workers) : [] }
  }
  const switchModel = async (sid: string, name: string | undefined, model: string) => {
    const s = ownerSlot(sid); if (name) return rtForSlot(s).switchModel(reqBind(sid).swarmId, name, model)
    const ref = parseModelSpec(model, s.config.tiers); if (!ref) throw new Error(`invalid model spec: ${model}`)
    await reg.getContextForSession(sid, s.ctx)?.session?.switchModel?.({ sessionID: sid, model: ref })
    setCaller(sid, { model: `${ref.providerID}/${ref.id}`, variant: ref.variant })
    if (reg.sessions.has(sid)) { rtForSlot(s).noteCoordModelSwitch(sid, ref); queueChanged(sid) }
    return { ok: true, model: ref }
  }
  const liveCtx: V2Context = { get model() { return (reg.getContextForDir(slot.dir) ?? ctx).model }, get session() { return (reg.getContextForDir(slot.dir) ?? ctx).session } }
  const claim = (ev: Record<string, unknown>): boolean => (isObj(ev) && !reg.seenHookEvents.has(ev) ? (reg.seenHookEvents.add(ev), true) : false)
  const workerCtx = (ev: Record<string, unknown>) => {
    const sid = claim(ev) ? String(ev.sessionID ?? "") : "", b = sid ? reg.sessions.get(sid) : undefined
    if (!b || b.role !== "worker") return null
    const s = ownerSlot(sid); return { sid, b, s, st: storeOf(s) }
  }
  const rtOf = (sid: string) => rtForSlot(ownerSlot(sid))
  const isPolling = (s: InstanceSlot, sid: string) => Boolean((reg.runtimes.get(s.dataDirKey) as SwarmRuntime | undefined)?.isPollingRead(sid))

  const s0 = reg.sessions.size
  reg.hydrate(slot.dataDir, slot.dataDirKey, Math.max(120_000, slot.config.stall_nudge_ms))
  const hyd = reg.sessions.size > s0
  const freshRpc = await reg.ensureRpc(SWARM_RPC, {
    snapshot: async (i) => { reg.touchClient(isObj(i) ? i.client : undefined); const sid = isObj(i) && typeof i.sessionID === "string" ? i.sessionID.trim() : ""; return sid ? toRpcSnap(sid) : null },
    ping: async (i) => { reg.touchClient(isObj(i) ? i.client : undefined); return { ok: true as const } },
    bye: async (i) => { reg.dropClient(isObj(i) ? i.client : undefined); return { ok: true as const } },
  })
  if ((hyd || freshRpc) && reg.rpcReg) await reg.emitRpc("changed", { sessionID: "*", snapshot: null })
  const onEvt = async (type: string, data: Record<string, unknown>) => {
    if (type === "global.disposed") { reg.dropClient(); return }
    const sid = String(data.sessionID ?? (isObj(data.info) ? data.info.id : "") ?? "")
    if (type === "session.deleted" && sid) { reg.stoppedCoords.delete(sid); reg.callers.delete(sid) }
    else if (type === "session.agent.selected" && sid && typeof data.agent === "string" && data.agent.trim()) setCaller(sid, { agent: data.agent.trim() })
    const dk = sid ? reg.sessionOwners.get(sid) : undefined; if (!dk) return
    if (type === "session.moved" && typeof data.directory === "string") { const b = reg.sessions.get(sid); if (b?.role === "worker" && b.worktreePath) b.worktreePath = data.directory }
    const s = reg.instanceForDataDir(dk); if (s) await rtForSlot(s).onEvent(type, data)
  }
  reg.setWatchdog(async (j) => { reg.ensureEventPump(onEvt); for (const dk of [...reg.activeDirs.keys()]) { const s = reg.instanceForDataDir(dk); if (s) await rtForSlot(s).tickWatchdog(j) } })
  reg.ensureEventPump(onEvt)
  await track(ctx.tool.transform?.((draft) => {
    if (typeof draft?.add !== "function") return
    for (const def of createSwarmTools({
      config, ctx: liveCtx, resolveBinding: (sid) => reg.sessions.get(sid) ?? null, getCurrentModel: (sid) => reg.callers.get(sid)?.model ?? null,
      setTitle: (sid, t) => rtOf(sid).setTitle(reqBind(sid).swarmId, t), killWorker, switchModel, stopSwarm: (sid, f) => stopSwarm(sid, f, true),
      getStatus: (sid) => getStatus(sid) ?? (() => { throw new Error("no active swarm for this session") })(),
      addWorker: (sid, a, ca) => { const c = reg.callers.get(sid); return rtOf(sid).addWorkers(sid, a, { agent: c?.agent || ca, model: c?.model, variant: c?.variant }) },
      mergeWorker: (sid, n, m) => rtOf(sid).merge(reqBind(sid).swarmId, n, m), postMessage: (sid, i) => rtOf(sid).post(sid, i),
      wait: (sid, i) => rtOf(sid).wait(sid, { since: i.since, mentionsOnly: i.mentionsOnly, waitFor: i.waitFor }),
      readBoard: (sid, i) => {
        const b = reqBind(sid), s = ownerSlot(sid), st = storeOf(s), res = readBoard(st, { swarmId: b.swarmId, ...i })
        if (b.role === "worker" && res.messages.length) st.run("UPDATE workers SET last_read_seq=MAX(last_read_seq,?) WHERE swarm_id=? AND name=?", res.messages[res.messages.length - 1].seq, b.swarmId, b.name)
        const h = rtForSlot(s).noteBoardRead(sid, b.swarmId, i, res)
        return h ? { ...res, hint: h } : res
      },
    })) draft.add(def)
  }))
  await track(ctx.command?.transform?.((draft) => {
    if (typeof draft?.add !== "function") return
    draft.add(createSwarmCommand({
      ctx: liveCtx, getRepoRoot: () => slot.dir, getStatus, stopSwarm, killWorker, killAll, switchModel,
      notify: async (message, variant, sessionID) => (reg.hasActiveClient() && reg.rpcReg?.emit ? reg.emitRpc("toast", { title: "Swarm", message, variant, sessionID }) : false),
      writeUiUrl: (sid, url) => writeUiUrlFile(ownerSlot(sid).dataDir, url),
      saveCheckpoint: (sid, i) => rtOf(sid).saveCheckpoint(reqBind(sid).swarmId, i),
      listCheckpoints: (sid) => rtOf(sid).listCheckpoints(reqBind(sid).swarmId),
      restoreCheckpoint: (sid, id, force) => rtOf(sid).restoreCheckpoint(reqBind(sid).swarmId, id, { force }),
      startSwarm: (sid, { task, repoRoot }) => {
        if (reg.sessions.get(sid)?.role === "worker") throw new Error("workers cannot start a nested swarm")
        reg.stoppedCoords.delete(sid)
        const rt = rtForSlot(slot), existed = Boolean(rt.getSwarmBySession(sid))
        return { swarm: rt.startSwarm({ coordinatorSessionId: sid, repoRoot: repoRoot ?? slot.dir, title: task.slice(0, 80) }), created: !existed }
      },
      pause: (sid, n) => rtOf(sid).pause(reqBind(sid).swarmId, n), resume: (sid, i) => rtOf(sid).resume(reqBind(sid).swarmId, i.name, i.extend), steer: (sid, n, t) => rtOf(sid).steer(reqBind(sid).swarmId, n, t),
      startUi: async (sid) => {
        const s = ownerSlot(sid), ex = reg.uis.get(s.dataDirKey); if (ex) return ex
        const raw = await createUiController({
          idleTtlMs: s.config.ui_idle_ttl_ms, onIdleStop: () => { reg.uis.delete(s.dataDirKey); rmUiUrl(s.dataDir) },
          getSnapshot: async () => {
            const snap = getStatus(sid)
            const messages = snap ? readBoard(storeOf(s), { swarmId: snap.swarm.id, limit: 100 }).messages : []
            const barriers: UiBarrier[] = snap?.barriers.length
              ? snap.barriers.map((b) => ({ waiter: b.waiter, targets: rtForSlot(s).pendingTargets(snap.swarm.id, b.waitFor, b.afterSeq ?? 0), sinceSeq: b.afterSeq ?? 0 }))
                .sort((a, b) => a.sinceSeq - b.sinceSeq || a.waiter.localeCompare(b.waiter) || a.targets.join(",").localeCompare(b.targets.join(",")))
              : []
            const diffStats = snap ? await getDiffStats(s, snap.swarm.id, snap.swarm.repoRoot, snap.workers) : undefined
            return {
              swarm: snap?.swarm ?? null, headSeq: snap?.head ?? 0, workers: snap?.workers ?? [], leases: snap?.leases ?? [],
              messages, barriers, unmerged: snap?.unmerged?.length ?? 0, ...(diffStats ? { diffStats } : {}),
            }
          },
        }).start()
        const h: UiHandle = { url: raw.url, port: raw.port, publish: raw.publish, close: async () => { rmUiUrl(s.dataDir); try { await raw.close() } finally { rmUiUrl(s.dataDir) } } }
        reg.uis.set(s.dataDirKey, h); return h
      },
      stopUi: async () => {
        const k = reg.uis.has(slot.dataDirKey) ? slot.dataDirKey : reg.uis.size === 1 ? reg.uis.keys().next().value : undefined
        const h = k ? reg.uis.get(k) : undefined; if (!k || !h) { rmUiUrl(slot.dataDir); return false }
        reg.uis.delete(k); await h.close(); return true
      },
    }))
  }))
  await track(ctx.session.hook?.("context", (ev) => {
    if (!claim(ev)) return
    const sid = String(ev.sessionID ?? ""), b = sid ? reg.sessions.get(sid) : undefined
    if (sid) {
      const patch: CallerContext = {}
      if (isObj(ev.model) && typeof ev.model.id === "string") {
        patch.model = typeof ev.model.providerID === "string" && ev.model.providerID ? `${ev.model.providerID}/${ev.model.id}` : ev.model.id
        patch.variant = typeof ev.model.variant === "string" && ev.model.variant ? ev.model.variant : undefined
      }
      if (typeof ev.agent === "string" && ev.agent.trim()) patch.agent = ev.agent.trim()
      if ("model" in patch || "agent" in patch) setCaller(sid, patch)
    }
    const hide: readonly string[] = !b ? TOOL_NAMES : b.role === "worker" ? ["swarm"] : []
    if (hide.length && ev.tools) {
      if (Array.isArray(ev.tools)) ev.tools = ev.tools.filter((t) => !hide.includes(typeof t === "string" ? t : String((t as { name?: string })?.name ?? "")))
      else if (isObj(ev.tools)) for (const k of hide) delete ev.tools[k]
    }
    if (Array.isArray(ev.system)) {
      const sys = ev.system as Array<{ type?: string; text?: string } | string>
      if (b?.role === "coordinator") ensureCoordinatorCharter(sys)
      else if (b?.role === "worker") ensureWorkerCharter(sys)
      else if (sys.length) { removeSystemBlock(sys, COORDINATOR_CHARTER); removeSystemBlock(sys, WORKER_CHARTER) }
    }
    if (Array.isArray(ev.messages) && ev.messages.length) {
      const msgs = ev.messages as Array<{ role?: string; content?: unknown[] }>
      if (b) upsertEphemeralDelta(msgs, rtOf(sid).buildContextDelta(sid))
      else if (sid && reg.stoppedCoords.delete(sid)) upsertEphemeralDelta(msgs, STOP_NOTE)
    }
  }))
  await track(ctx.session.hook?.("retry", async (ev) => {
    if (!claim(ev)) return
    const sid = String(ev.sessionID ?? "")
    if (sid && reg.sessions.has(sid)) await rtOf(sid).onRetry(sid, ev)
  }))
  await track(ctx.session.hook?.("compaction", (ev) => {
    if (!claim(ev)) return
    const sid = String(ev.sessionID ?? "")
    if (sid && reg.sessions.has(sid)) rtOf(sid).noteCompaction(sid)
    if (!Array.isArray(ev.messages)) return
    stripSwarmTaggedParts(ev.messages as Array<{ content?: unknown[] }>)
    for (let i = ev.messages.length - 1; i >= 0; i--) {
      const m = ev.messages[i]
      if (!isObj(m) || !isObj(m.metadata) || m.metadata[EPHEMERAL_META_KEY] !== true || m.metadata.bigboyEphemeral) continue
      if (!Array.isArray(m.content) || m.content.length === 0) ev.messages.splice(i, 1)
      else delete m.metadata[EPHEMERAL_META_KEY]
    }
  }))
  await track(ctx.tool.hook?.("execute.before", (ev) => {
    const wc = workerCtx(ev); if (!wc) return
    const tool = normTool(ev)
    if (!(tool === "board_read" && isPolling(wc.s, wc.sid))) heartbeatLeases(wc.st, wc.b.swarmId, wc.b.name, wc.s.config.lease_ttl_ms)
    if (!WRITE_TOOLS.has(tool)) return
    const w = rtForSlot(wc.s).getWorker(wc.b.swarmId, wc.b.name); if (w?.readOnly) throw new Error("read-only worker cannot write files")
    for (const p of extractPaths(ev.input ?? ev.args)) {
      const r = checkFileAccess(wc.st, {
        swarmId: wc.b.swarmId, worker: wc.b.name, repoRoot: wc.b.worktreePath ?? wc.b.repoRoot,
        targetPath: p, mode: "write", readOnly: w?.readOnly, requireOwnLease: w?.workspace === "worktree" || undefined,
      })
      if (!r.ok) throw new Error(r.reason)
    }
  }))
  await track(ctx.tool.hook?.("execute.after", (ev) => {
    const wc = workerCtx(ev); if (!wc) return
    if (normTool(ev) === "board_read" && isPolling(wc.s, wc.sid)) return
    const ts = Date.now(); heartbeatLeases(wc.st, wc.b.swarmId, wc.b.name, wc.s.config.lease_ttl_ms, ts)
    wc.st.run("UPDATE workers SET last_activity_at=?, updated_at=? WHERE swarm_id=? AND name=?", ts, ts, wc.b.swarmId, wc.b.name)
  }))
  let disposed = false
  return async () => { if (disposed) return; disposed = true; for (const d of disposers.splice(0)) { try { await d() } catch {} }; await reg.release(slot) }
}
export default { id: PLUGIN_ID, setup }
