import { randomBytes } from "node:crypto"
import fs from "node:fs"
import { join as pj, resolve } from "node:path"
import { readBoard } from "./board.ts"
import {
  COORDINATOR_CHARTER, WORKER_CHARTER, ensureCoordinatorCharter, ensureWorkerCharter,
  removeSystemBlock, stripSwarmTaggedParts, upsertEphemeralDelta,
} from "./charter.ts"
import { autoTitle, createSwarmCommand } from "./commands.ts"
import { loadConfig } from "./config.ts"
import { checkFileAccess, heartbeatLeases } from "./leases.ts"
import { getRegistry, type InstanceSlot, type RegisteredUiHandle } from "./registry.ts"
import { SWARM_RPC, type RpcSnapshot, type RpcWorker } from "./rpc.ts"
import { createRuntime, parseModelSpec, type SwarmRuntime } from "./runtime.ts"
import { isInsideRealRoot } from "./security.ts"
import { capSet, chmodSafe, ensurePrivateDir } from "./store.ts"
import { createSwarmTools, type StatusPayload } from "./tools.ts"
import {
  EPHEMERAL_META_KEY, PLUGIN_ID, TOOL_NAMES,
  type CallerContext, type MergeMode, type SwarmRecord, type UiOptions, type UiSnapshotInput, type V2Context, type WorkerDiffStat, type WorkerRecord,
} from "./types.ts"
import { worktreeDiffStat, worktreesRoot } from "./worktree.ts"

type S = string; type N = number; type U = unknown; type R = Record<S, U>
const UI_MOD = ["./ui.js", "./ui.ts"] as const
const ldUi = () => import(UI_MOD[import.meta.url.endsWith(".ts") ? 1 : 0]) as Promise<any>
const iS = (v: U): v is S => typeof v === "string", iF = (v: U) => typeof v === "function", iA = Array.isArray
const obj = (v: U): v is R => !!(v && typeof v === "object" && !iA(v)), trS = (v: U) => (iS(v) ? v.trim() : "")
const q = <T>(f: () => T) => { try { return f() } catch { return undefined } }
const M = <K = S, V = any>() => new Map<K, V>(), kOf = (dk: S, id?: S) => `${dk}\0${id ?? ""}`
const rm = (p: S) => q(() => fs.rmSync(p, { force: true })), uP = (d: S) => pj(d, "ui-url.txt"), rmU = (d: S) => rm(uP(d))
const mS = (m: any) => (iS(m.providerID) && m.providerID ? `${m.providerID}/${m.id}` : m.id)

const SN = "[SWARM STOPPED: swarm tools unloaded; run /swarm <task> or use subagent/direct tools]"
const WT = /^(?:(?:bigboy_)?(?:write|edit)|(?:apply_)?patch|(?:multi|notebook)_?edit|delete|remove|move|rename)$/
const BT = /^(?:board_(?:read|post)|swarm(?:_wait)?)$/
const PK = /^(?:(?:file|old|new|notebook)_?path|target_?file|dest(?:ination)?|path)$/i
const PU = /^(?:\*\*\*\s+(?:(?:Update|Add|Delete) File|Move to):|(?:---|\+\+\+)\s+(?:[ab]\/)?)\s*([^\t\r\n]+)$/gm
const GR = /^diff --git a\/(.+?) b\/(.+)$/gm
const nt = (e: R) => String(e.tool ?? "").trim().toLowerCase().replace(/-/g, "_"), sidOf = (e: R) => String(e.sessionID ?? "")
const cli = (i: U): [U, U] => (obj(i) ? [i.client, i.clientId] : [undefined, undefined])
const put = <V>(m: Map<S, V>, k: S, v: V, n: N) => { if (!m.has(k) && m.size >= n) m.delete(m.keys().next().value!); m.set(k, v) }
const nz = <T extends object>(o: T) => (Object.keys(o).length ? o : undefined)
const unmW = (ws: readonly WorkerRecord[]) => ws.filter((w) => w.worktreePath && !w.mergedAt && w.state !== "killed")
const unm = (ws: readonly WorkerRecord[]) => unmW(ws).map(({ name, branch, worktreePath }) => ({ name, branch, worktreePath }))
const stl = (ws: readonly WorkerRecord[]) => ws.filter((w) => /^(?:killed|stopped)$/.test(w.state) || (w.workspace === "worktree" && w.mergedAt != null)).length
const inW = (dd: S, d: S) => { const r = worktreesRoot(dd); return fs.existsSync(r) && isInsideRealRoot(d, r) && resolve(d) !== resolve(r) }
function xP(i: U) {
  if (!obj(i)) return [] as S[]
  const o: S[] = []
  const a = (v: U) => { if (!iS(v)) return; const s = v.trim().replace(/^"(.*)"$/, "$1").trim(); if (s && !/^\/?dev\/null$/.test(s)) o.push(s) }
  const sc = (x: R) => { for (const k in x) if (PK.test(k)) a(x[k]) }
  sc(i)
  for (const l of [i.files, i.edits]) if (iA(l)) for (const x of l) { if (iS(x)) a(x); else if (obj(x)) sc(x) }
  for (const k of ["patchText", "patch", "diff"]) {
    const t = i[k]; if (!iS(t)) continue
    for (const r of [PU, GR]) { r.lastIndex = 0; for (let m: RegExpExecArray | null; (m = r.exec(t));) { a(m[1]); if (m[2]) a(m[2]) } }
  }
  return o
}

const opt = (o: R) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== false && v !== ""))
function mkR(sw: SwarmRecord, ws: readonly WorkerRecord[], head: N, budgetPct: N, barriers: N, barrierTargets: S[], unmerged: N, ex?: any): RpcSnapshot {
  const s = stl(ws), eM = opt({ endedAt: ex?.endedAt ?? sw.endedAt, endedReason: ex?.endedReason ?? sw.endedReason })
  const { id, title = "", status, coordinatorSessionId, createdAt, maxMinutes, tokensUsed, maxTokens, turnsUsed, pauseReason, pausedAt } = sw
  return {
    swarm: { id, title, status, coordinatorSessionId, createdAt, maxMinutes, tokensUsed, maxTokens, turnsUsed, ...opt({ pauseReason, pausedAt }), ...eM },
    head, budgetPct, barriers, barrierTargets, unmerged,
    workers: ws.map(({ name, sessionId = "", state, model = null, turnsUsed: t, workspace: w, mergedAt = null, pauseReason: p = null, readOnly, salvageRef, baseRef }): RpcWorker => ({
      name, sessionId, state, model, turnsUsed: t, turns: t, workspace: w, ws: w, mergedAt, pauseReason: p, ...opt({ readOnly, salvageRef, baseRef }),
    })),
    clockPaused: !!(ex?.clockPaused ?? sw.clockPaused ?? status !== "active"), settled: s, settledCount: s,
    ...opt({ postStop: !!(ex?.postStop || sw.postStop) }), ...eM,
  }
}

export async function setup(ctx?: V2Context): Promise<() => Promise<void>> {
  if (!ctx?.session || !ctx.tool) return async () => {}
  const dir = ctx.location?.directory || ctx.location?.project?.directory || process.cwd()
  const cfg = loadConfig(dir, ctx.options), g = getRegistry(), sl = g.register(dir, ctx, cfg), { dataDir: sDd, dataDirKey: sDk, dir: sDir } = sl
  const { sessions: ss, sessionOwners: so, runtimes: rts, uis, callers: cs, stoppedCoords: sc, rpcTimers: rT, lastSwarms: lS, diffCache: dC } = g
  const ds: any[] = [], dg = M<S, N>(), rm0 = M<S, any>(), df = M<S, any>()
  const sC = (id: S, p: CallerContext) => { const n = { ...cs.get(id), ...p }; if (n.model || n.agent || n.variant) put(cs, id, n, 256) }
  const tr = async (p?: Promise<any>) => { try { const r = await p; if (iF(r?.dispose)) ds.push(() => r.dispose()) } catch {} }
  const H = (x: any, k: S, f: any) => tr(x?.hook?.(k, f)), iD = (k: S) => g.instanceForDataDir(k), hC = () => g.hasActiveClient()
  const stO = (s: InstanceSlot) => g.getStore(s.dataDir, s.dataDirKey), rdB = (s: InstanceSlot, id: S) => readBoard(stO(s), { swarmId: id, limit: 500, maxBytes: 262144 }).messages
  const ow = (id?: S) => (id && so.get(id) ? iD(so.get(id)!) : undefined) ?? sl
  const rq = (id: S) => { const b = ss.get(id); if (!b) throw new Error("no active swarm for this session; run /swarm <task> first (or /swarm help)"); return b }
  const gRt = (dk: S) => rts.get(dk) as SwarmRuntime | undefined, hasR = () => !!(hC() && g.rpcReg?.emit), gC = () => g.getContextForDir(sDir) ?? ctx
  const bD = (dk: S, id?: S) => {
    g.clearDiffCache(dk, id); const p = kOf(dk, id)
    if (id) { put(dg, p, (dg.get(p) ?? 0) + 1, 64); df.delete(p); return }
    for (const m of [dg, df]) for (const k of [...m.keys()]) if (k.startsWith(p)) m === dg ? dg.set(k, (dg.get(k) ?? 0) + 1) : df.delete(k)
  }
  const gD = async (s: InstanceSlot, id: S, rr: S, ws: readonly WorkerRecord[]) => {
    const us = unmW(ws).filter((w) => w.workspace === "worktree"); if (!us.length) return undefined
    const k = kOf(s.dataDirKey, id), h = dC.get(k); if (h && performance.now() - h.at < 3e3) return nz(h.stats)
    const gn = dg.get(k) ?? 0, fl = df.get(k); if (fl && fl.g === gn) return fl.p
    const p = (async () => {
      const st: Record<S, WorkerDiffStat> = {}; let i = 0
      const run = async () => {
        for (let w; (w = us[i++]);) {
          const d = await worktreeDiffStat({ repoRoot: rr, dataDir: s.dataDir, worktreePath: w.worktreePath, branch: w.branch, baseRef: w.baseRef }).catch(() => null)
          if (d) st[w.name] = d
        }
      }
      await Promise.all([...Array(Math.min(4, us.length))].map(run))
      if ((dg.get(k) ?? 0) === gn) put(dC, k, { at: performance.now(), stats: st }, 32)
      return nz(st)
    })().finally(() => { if (df.get(k)?.p === p) df.delete(k) })
    df.set(k, { g: gn, p }); return p
  }
  const bT = (rt: SwarmRuntime, id: S, bs: ReadonlyArray<{ waitFor?: S[]; afterSeq?: N }>) => {
    const o: S[] = []
    for (const b of bs) for (const t of b.waitFor?.length ? rt.pendingTargets(id, b.waitFor, b.afterSeq ?? 0) : []) if (iS(t) && t && !o.includes(t) && o.push(t) >= 16) return o
    return o
  }
  const rL = (l?: UiSnapshotInput | null) => (l?.swarm
    ? mkR(l.swarm, l.workers, l.headSeq ?? 0, l.swarm.budgetPct ?? 0, 0, [], l.unmerged ?? unmW(l.workers).length, { postStop: true, endedAt: l.endedAt, endedReason: l.endedReason, clockPaused: true })
    : null)
  const rS = (id: S, dk: S, c0?: S) => {
    const rt = gRt(dk), sn = rt?.getStatus(id), act = !!sn && sn.swarm.status !== "stopped"
    if (!act) { const l = lS.get(dk); if (l?.swarm && (l.swarm.id === id || (c0 && l.swarm.coordinatorSessionId === c0))) return rL(l) }
    if (!sn) return null
    const bs = sn.barriers ?? []
    return mkR(sn.swarm, sn.workers, sn.head, sn.budgetPct ?? 0, bs.length, act && bs.length && rt ? bT(rt, id, bs) : [], unmW(sn.workers).length, act ? undefined : { clockPaused: true })
  }
  const tR = (id: S) => { const b = ss.get(id); if (b) { const s = ow(id); rtS(s); return rS(b.swarmId, s.dataDirKey, id) }; return rL(g.getLastSwarmForSession(id)) }
  const qC = (id: S, dk: S, h?: S) => {
    if (!id || !hasR()) return
    const c = h || rm0.get(id)?.cs || [...ss].find(([, b]) => b.swarmId === id && b.role === "coordinator")?.[0] || lS.get(dk)?.swarm?.coordinatorSessionId || ""
    rm0.set(id, { dk, cs: c }); if (rT.has(id)) return
    const tm = setTimeout(() => {
      rT.delete(id); const m = rm0.get(id); rm0.delete(id); if (!hC()) return
      const sn = rS(id, m?.dk ?? dk, m?.cs ?? c), ts = sn?.swarm.coordinatorSessionId || m?.cs || c
      if (ts) void g.emitRpc("changed", { sessionID: ts, snapshot: sn })
    }, 150)
    tm.unref?.(); rT.set(id, tm)
  }
  const eR = (dk: S, d: U) => {
    if (!hasR() || !obj(d)) return
    const id = iS(d.swarmId) ? d.swarmId : iS(d.id) ? d.id : ""
    const c = iS(d.coordinatorSessionId) ? d.coordinatorSessionId : iA(d.sids) && iS(d.sids[0]) ? d.sids[0] : ""
    if (id) qC(id, dk, c); else if (c) { const b = ss.get(c); if (b) qC(b.swarmId, dk, c) }
  }
  const rtS = (s: InstanceSlot) => {
    const dk = s.dataDirKey, c = gRt(dk); if (c) return c
    const rt = createRuntime({
      store: stO(s), config: s.config, recovered: g.recovered,
      getCtx: (id) => (id ? g.getContextForSession(id, s.ctx) : g.getContextForDir(s.dir)),
      bindSession: (id, b) => g.bindSession(id, b, dk), unbindSession: (id) => g.unbindSession(id), getBinding: (id) => ss.get(id),
      getCaller: (id) => cs.get(id), onModelChanged: (id, r) => sC(id, { model: mS(r), variant: r.variant }),
      onSwarmsChanged: (n) => g.setDirActiveCount(dk, n),
      onSwarmStopped: (c0, r) => { if (r !== "coordinator_deleted") capSet(sc, c0, 128) },
      emitUi: (ev, d) => {
        if (ev === "checkpoint.updated") bD(dk, obj(d) && iS(d.swarmId) ? d.swarmId : undefined)
        if (ev === "swarm.updated" && obj(d) && d.status === "stopped" && iS(d.id)) {
          const sn = rt.getStatus(d.id)
          if (sn) {
            const em = { clockPaused: true, postStop: true, endedAt: sn.swarm.updatedAt || Date.now(), endedReason: iS(d.reason) ? d.reason : "stopped", settledCount: stl(sn.workers) }
            const ca = nz(dC.get(kOf(dk, d.id))?.stats ?? {})
            g.setLastSwarm(dk, {
              swarm: { ...sn.swarm, budgetPct: sn.budgetPct, ...em }, workers: sn.workers, leases: sn.leases,
              messages: rdB(s, d.id), headSeq: sn.head, barriers: [], unmerged: unmW(sn.workers).length, ...(ca && { diffStats: ca }), ...em,
            })
          }
          g.releaseSwarmLock(dk, d.id); bD(dk, d.id)
        }
        uis.get(dk)?.publish(ev, d); eR(dk, d)
      },
    })
    rts.set(dk, rt); return rt
  }
  const rtO = (id: S) => rtS(ow(id)), op = (i: S, k: S, ...a: U[]) => (rtO(i) as any)[k](rq(i).swarmId, ...a)
  const wD = async (i: S, k: S, ...a: U[]) => { const s = ow(i), b = rq(i), r = await (rtS(s) as any)[k](b.swarmId, ...a); bD(s.dataDirKey, b.swarmId); return r }
  const gSt = (id: S): StatusPayload | null => { const b = ss.get(id), n = b ? rtO(id).getStatus(b.swarmId) : null; return n ? { ok: true, ...n, unmerged: unm(n.workers) } : null }
  const swS = async (id: S, f = false, sk = false) => {
    const s = ow(id), b = ss.get(id); if (!b) return { stopped: false }
    const rt = rtS(s), stopped = await rt.stopSwarm(b.swarmId, "stopped", f, sk && b.role === "coordinator"), sn = rt.getStatus(b.swarmId)
    bD(s.dataDirKey, b.swarmId); return { stopped, unmerged: sn ? unm(sn.workers) : [] }
  }
  const sh = {
    ctx: { get model() { return gC().model }, get session() { return gC().session } } as V2Context,
    killWorker: (i: S, n: S, f = false) => wD(i, "killWorker", n, "killed", f),
    mergeWorker: (i: S, n: S, m: MergeMode, g?: S) => wD(i, "merge", n, m, g),
    switchModel: async (id: S, nm: S | undefined, m: S) => {
      const s = ow(id); if (nm) return rtS(s).switchModel(rq(id).swarmId, nm, m)
      const r = parseModelSpec(m, s.config.tiers); if (!r) throw new Error(`invalid model spec: ${m}`)
      await g.getContextForSession(id, s.ctx)?.session?.switchModel?.({ sessionID: id, model: r })
      sC(id, { model: mS(r), variant: r.variant })
      const b = ss.get(id); if (b) { rtS(s).noteCoordModelSwitch(id, r); qC(b.swarmId, s.dataDirKey, id) }
      return { ok: true, model: r }
    },
  }
  const cl = (e: R) => (obj(e) && !g.seenHookEvents.has(e) ? (g.seenHookEvents.add(e), true) : false)
  const wc = (e: R) => { const id = cl(e) ? sidOf(e) : "", b = id ? ss.get(id) : undefined; if (!b || b.role !== "worker") return null; const s = ow(id); return { id, b, s, st: stO(s) } }
  const pol = (x: any, t: S) => t === "board_read" && gRt(x.s.dataDirKey)?.isPollingRead(x.id)
  const hb = (x: any, ts?: N) => heartbeatLeases(x.st, x.b.swarmId, x.b.name, x.s.config.lease_ttl_ms, ts)
  const wU = (dd: S, u: S) => {
    let tp = ""
    try {
      const f = uP(dd); ensurePrivateDir(dd)
      tp = pj(dd, `.ui-url.${process.pid}.${randomBytes(4).toString("hex")}.tmp`)
      fs.writeFileSync(tp, `${u}\n`, { mode: 0o600, flag: "wx" }); chmodSafe(tp, 0o600)
      for (const d of [15, 45, 120, 0]) {
        try { fs.renameSync(tp, f); tp = ""; break }
        catch (e) { if (d && /^E(?:PERM|BUSY|ACCES)$/.test((e as any)?.code ?? "")) { q(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d)); continue }; throw e }
      }
      chmodSafe(f, 0o600); return f
    } catch (err) { if (tp) rm(tp); g.recordDiag("UI_URL_WRITE_ERR", "write_url", { err }); return null }
  }

  const s0 = ss.size
  await g.hydrateAsync(sDd, sDk, Math.max(12e4, sl.config.stall_nudge_ms))
  const fr = await g.ensureRpc(SWARM_RPC, {
    snapshot: async (i) => { g.touchClient(...cli(i)); const id = obj(i) ? trS(i.sessionID) : ""; return id ? tR(id) : null },
    ping: async (i) => (g.touchClient(...cli(i)), { ok: true as const }),
    bye: async (i) => (g.dropClient(...cli(i)), { ok: true as const }),
  })
  if ((ss.size > s0 || fr) && g.rpcReg) await g.emitRpc("changed", { sessionID: "*", snapshot: null })
  const oE = async (tp: S, d: R) => {
    if (tp === "global.disposed") return g.dropClient()
    const id = String(d.sessionID ?? (obj(d.info) ? d.info.id : "") ?? "")
    if (id) {
      if (tp === "session.deleted") { sc.delete(id); cs.delete(id) }
      else if (tp === "session.agent.selected") { const a = trS(d.agent); if (a) sC(id, { agent: a }) }
    }
    const dk = id ? so.get(id) : "", s = dk ? iD(dk) : undefined; if (!s) return
    if (tp === "session.moved" && iS(d.directory)) {
      const b = ss.get(id); if (b?.role === "worker" && b.worktreePath) { if (!inW(s.dataDir, d.directory)) return; b.worktreePath = d.directory }
    }
    const rt = rtS(s); if (tp === "session.idle") return void rt.onTurnEnd?.(id)
    await rt.onEvent(tp, d); if (tp === "session.execution.succeeded") rt.onTurnEnd?.(id)
  }
  g.setWatchdog(async (j) => { g.ensureEventPump(oE); for (const dk of [...g.activeDirs.keys()]) { const s = iD(dk); if (s) await rtS(s).tickWatchdog(j) } })
  g.ensureEventPump(oE)
  await tr(ctx.tool.transform?.((d) => {
    if (!iF(d?.add)) return
    for (const x of createSwarmTools({
      ...sh, config: cfg, resolveBinding: (i) => ss.get(i) ?? null, getCurrentModel: (i) => cs.get(i)?.model ?? null,
      getBreakers: (i) => gRt(ow(i).dataDirKey)?.getDiagSnapshot().breakers ?? [], setTitle: (i, t) => op(i, "setTitle", t), stopSwarm: (i, f) => swS(i, f, true),
      getStatus: (i) => { const r = gSt(i); if (!r) throw new Error("no active swarm for this session"); return r },
      addWorker: (i, a, ca) => { const c = cs.get(i); return rtO(i).addWorkers(i, a, { ...c, agent: c?.agent || ca }) },
      postMessage: (i, a) => rtO(i).post(i, a), wait: (i, a) => rtO(i).wait(i, a),
      readBoard: (i, a) => { const b = rq(i), s = ow(i), r = readBoard(stO(s), { swarmId: b.swarmId, ...a }), h = rtS(s).noteBoardRead(i, b.swarmId, a, r); return h ? { ...r, hint: h } : r },
    })) d.add(x)
  }))
  await tr(ctx.command?.transform?.((d) => {
    if (!iF(d?.add)) return
    d.add(createSwarmCommand({
      ...sh, getRepoRoot: () => sDir, getStatus: gSt, stopSwarm: swS, killAll: (i, f = false) => wD(i, "killAll", "killed", f),
      isActive: (i) => ss.has(i), hasActiveClient: hC,
      listModels: async (i) => (await rtO(i).listModels?.()) ?? [], diagnose: (i) => g.diagnose(ow(i)),
      notify: (message, variant, sessionID) => (hasR() ? g.emitRpc("toast", { title: "Swarm", message, variant, sessionID }) : false),
      writeUiUrl: (i, u) => wU(ow(i).dataDir, u), saveCheckpoint: (i, a) => wD(i, "saveCheckpoint", a),
      listCheckpoints: (i) => op(i, "listCheckpoints"), restoreCheckpoint: (i, c, f) => wD(i, "restoreCheckpoint", c, { force: f }),
      pause: (i, n) => op(i, "pause", n), resume: (i, a) => op(i, "resume", a.name, a.extend), steer: (i, n, t) => op(i, "steer", n, t),
      startSwarm: async (id, { task, repoRoot, title }) => {
        if (ss.get(id)?.role === "worker") throw new Error("workers cannot start a nested swarm")
        sc.delete(id)
        const s = ow(id), rt = rtS(s), ex = rt.getSwarmBySession(id); if (!ex) await rt.checkStartPolicy?.(id)
        const sw = rt.startSwarm({ coordinatorSessionId: id, repoRoot: repoRoot ?? s.dir, title: (title ?? autoTitle(task)).slice(0, 80) })
        lS.delete(s.dataDirKey); void g.acquireSwarmLock(s.dataDir, s.dataDirKey, sw.id).catch(() => {})
        return { swarm: sw, created: !ex }
      },
      startUi: async (id) => {
        const s = ow(id), dk = s.dataDirKey, ex = uis.get(dk); if (ex) { wU(s.dataDir, ex.url); return ex }
        const uo: UiOptions = {
          idleTtlMs: s.config.ui_idle_ttl_ms, onIdleStop: () => { uis.delete(dk); rmU(s.dataDir) },
          getSnapshot: async () => {
            const c0 = iD(dk) ?? s, lv = rtS(c0).getLatestSwarmStatus?.({ omitMsgs: true })
            if (!lv?.swarm) return lS.get(dk) ?? { swarm: null, headSeq: 0, workers: [], leases: [], messages: [], barriers: [], unmerged: 0 }
            const sw = lv.swarm, ds0 = lv.diffStats ?? await gD(c0, sw.id, sw.repoRoot, lv.workers)
            return { ...lv, messages: rdB(c0, sw.id), unmerged: lv.unmerged ?? unmW(lv.workers).length, settledCount: lv.settledCount ?? stl(lv.workers), ...(ds0 && { diffStats: ds0 }) }
          },
        }
        const m = await ldUi(), ct = m.createUiController?.(uo), raw = ct ? await ct.start() : await m.startUiServer?.(uo)
        if (!raw) throw new Error("ui module missing export")
        wU(s.dataDir, raw.url)
        const h: RegisteredUiHandle = { ...raw, clients: () => ct?.status().clients ?? 0, close: async () => { try { await raw.close() } finally { rmU(s.dataDir) } } }
        uis.set(dk, h); return h
      },
      stopUi: async () => {
        const k = uis.has(sDk) ? sDk : uis.size === 1 ? [...uis.keys()][0] : "", h = k ? uis.get(k) : undefined
        if (!h) { rmU(sDd); return false }
        uis.delete(k); await h.close(); return true
      },
    }))
  }))
  await H(ctx.session, "context", (ev: R) => {
    if (!cl(ev)) return
    const id = sidOf(ev), b = id ? ss.get(id) : undefined
    if (id) {
      const p: CallerContext = {}, m = ev.model, ms = trS(m), ag = trS(ev.agent)
      if (obj(m) && iS(m.id)) { p.model = mS(m); if (iS(m.variant) && m.variant) p.variant = m.variant }
      else if (ms) p.model = ms
      if (ag) p.agent = ag
      if (p.model || ag) sC(id, p)
      if (b && p.model) rtO(id).syncModelFromContext?.(id, obj(m) ? (m as any) : p.model)
    }
    const hd: readonly S[] = !b ? TOOL_NAMES : b.role === "worker" ? ["swarm"] : []
    if (hd.length && ev.tools) {
      if (iA(ev.tools)) ev.tools = ev.tools.filter((t) => !hd.includes(iS(t) ? t : String((t as any)?.name ?? "")))
      else if (obj(ev.tools)) for (const k of hd) delete ev.tools[k]
    }
    if (iA(ev.system)) {
      const sy = ev.system as any[]
      b?.role === "coordinator" ? ensureCoordinatorCharter(sy) : b?.role === "worker" ? ensureWorkerCharter(sy) : sy.length && (removeSystemBlock(sy, COORDINATOR_CHARTER), removeSystemBlock(sy, WORKER_CHARTER))
    }
    if (iA(ev.messages) && ev.messages.length) {
      const d = b ? rtO(id).buildContextDelta(id) : id && sc.delete(id) ? SN : ""
      if (d) upsertEphemeralDelta(ev.messages as any[], d)
    }
  })
  await H(ctx.session, "retry", async (ev: R) => { if (!cl(ev)) return; const id = sidOf(ev); if (id && ss.has(id)) await rtO(id).onRetry(id, ev) })
  await H(ctx.session, "compaction", (ev: R) => {
    if (!cl(ev)) return
    const id = sidOf(ev); if (id && ss.has(id)) rtO(id).noteCompaction(id)
    if (!iA(ev.messages)) return
    stripSwarmTaggedParts(ev.messages as any[])
    for (let i = ev.messages.length - 1; i >= 0; i--) {
      const m = ev.messages[i] as any, md = m?.metadata
      if (md?.[EPHEMERAL_META_KEY] !== true || md.bigboyEphemeral) continue
      if (!iA(m.content) || !m.content.length) ev.messages.splice(i, 1); else delete md[EPHEMERAL_META_KEY]
    }
  })
  await H(ctx.tool, "execute.before", (ev: R) => {
    const x = wc(ev); if (!x) return; const t = nt(ev), { b, s, st } = x
    if (!pol(x, t)) hb(x)
    if (!WT.test(t)) return
    const w = rtS(s).getWorker(b.swarmId, b.name); if (w?.readOnly) throw new Error("read-only worker cannot write files")
    const ps = xP(ev.input ?? ev.args); if (!ps.length) throw new Error(`write tool ${t} missing verifiable target path`)
    for (const p of ps) {
      const r = checkFileAccess(st, { swarmId: b.swarmId, worker: b.name, repoRoot: b.worktreePath ?? b.repoRoot, targetPath: p, mode: "write", requireOwnLease: w?.workspace === "worktree" || undefined })
      if (!r.ok) throw new Error(r.reason)
    }
  })
  await H(ctx.tool, "execute.after", (ev: R) => {
    const x = wc(ev); if (!x) return; const t = nt(ev), { b, s, st } = x; if (pol(x, t)) return
    const ts = Date.now(); hb(x, ts)
    st.run("UPDATE workers SET last_activity_at=?,updated_at=? WHERE swarm_id=? AND name=?", ts, ts, b.swarmId, b.name)
    if (b.worktreePath && !BT.test(t)) bD(s.dataDirKey, b.swarmId)
  })
  let dn = false
  return async () => { if (dn) return; dn = true; for (const d of ds.splice(0)) try { await d() } catch {}; await g.release(sl) }
}
export default { id: PLUGIN_ID, setup }
