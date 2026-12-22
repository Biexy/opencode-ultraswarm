import { formatWorkerInitPrompt } from "../charter.ts"
import { pathsOverlap } from "../leases.ts"
import { expandPoolTargets, mentionKeysFor } from "../mentions.ts"
import { checkPolicyCanSpawn, getSwarmPolicies, isSessionHalted, notifyPolicySpawn } from "../policy.ts"
import { assertValidWorkerName, fs } from "../security.ts"
import { pruneFinishedSwarms } from "../store.ts"
import type { CallerContext, LeaseMode, LeaseRecord, ModelRef, QueuedSpec, SwarmRecord, WorkerRecord, WorkspaceMode } from "../types.ts"
import { batchDeleteRefs, gitCommitSha, removeWorktree, resolveWorkspace, tryGitHead, type WorkspaceInfo } from "../worktree.ts"
import type { DbHelpers } from "./db.ts"
import { fitVariant, type Failover } from "./failover.ts"
import {
  bKey, cleanObj, clearWorkerPrompts, dfsMap, errMsg, errObj, failObj, isLive, isQueued, isRec, isStr, isUnusableCoordPause,
  isWorktree, modelKey, normLeasePath, normWorker, notFoundMsg, putBounded, ROLE_COORD, ROLE_WORKER,
  SCOPED_SENTINEL, sleep, toSec, trimStr, WS_WORKTREE, type AddWorkersInput, type RuntimeCtx,
} from "./types.ts"

const VALID_EFFECTS = new Set(["allow", "deny", "ask"])
export const sanitizePermissions = (raw: unknown): Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> | undefined => {
  if (!Array.isArray(raw)) return undefined
  const out: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> = []
  for (const r of raw) {
    if (!isRec(r) || !isStr(r.action) || !r.action.trim() || !isStr(r.resource) || !r.resource.trim() || !isStr(r.effect) || !VALID_EFFECTS.has(r.effect)) continue
    out.push({ action: r.action, resource: r.resource, effect: r.effect as "allow" | "deny" | "ask" })
  }
  return out.length ? out : undefined
}

const expandShardLeases = (rw: string[] | undefined, sh: string[] | undefined, idx: number, total: number, task?: string): string[] | undefined => {
  const tok = trimStr(task).split(/\s+/)[0]?.replace(/[^a-z0-9._/-]/gi, "").replace(/^\/+|\/+$/g, "") || ""
  const sub = (p: string) => p.replace(/\{i\}/g, `${idx + 1}`).replace(/\{task\}/g, tok)
  return sh?.length ? (sh.some((p) => /\{(?:i|task)\}/.test(p)) ? sh.map(sub).filter(Boolean) : sh.length === total ? [sh[idx]] : sh.map(sub).filter(Boolean))
    : rw?.length ? rw.map(sub).filter(Boolean) : undefined
}
const leasesOverlap = (ls: string[] | undefined, rd: string[] | undefined, wr: boolean, act: readonly LeaseRecord[], rr: string, skip?: string) => {
  const chk = (xs: string[] | undefined, w: boolean) =>
    !!(xs?.length && act.some((a) => a.worker !== skip && (w || a.mode === "write") && xs.some((p) => { const n = normLeasePath(p, rr); return n != null && pathsOverlap(n, a.path) })))
  return chk(ls, wr) || chk(rd, false)
}

export function createSpawner(ctx: RuntimeCtx, db: DbHelpers, fo: Failover) {
  const { deps, state } = ctx, cfg = deps.config, dd = cfg.data_dir
  const rmWt = (rr: string | null, wp: string, br: string | null) =>
    removeWorktree({ repoRoot: rr, dataDir: dd, worktreePath: wp, branch: br, deleteBranch: true }).catch(() => ({ removed: false, branchDeleted: false }))
  const cleanupWorker = async (id: string, name: string, sid: string, wp: string | null, br: string | null, rr: string, delRow = true) => {
    const k = bKey(id, name)
    clearWorkerPrompts(state, id, name)
    state.queuedSpecs.delete(k); state.pendingModels.delete(k); state.roleLabels.delete(k); state.streamReset.delete(k); state.sseIsolated.delete(k)
    db.releaseLeases(id, name, "kill"); db.clearPauseFlags(id, name, 1)
    if (sid && !sid.startsWith("queued:")) {
      await db.interruptSession(sid); db.clearSessionCaches(sid); deps.unbindSession(sid)
      await db.callSession(sid, "remove")?.catch(() => {})
    }
    if (wp) await rmWt(rr, wp, br)
    if (delRow) db.run("DELETE FROM workers WHERE swarm_id=? AND name=?", id, name)
  }
  const retireWorker = async (sw: SwarmRecord, w: WorkerRecord, finalState: "killed" | "stopped", dropWt: boolean, preInterrupted = false) => {
    const k = bKey(sw.id, w.name), queued = isQueued(w)
    clearWorkerPrompts(state, sw.id, w.name)
    state.queuedSpecs.delete(k); state.pendingModels.delete(k); state.roleLabels.delete(k); state.streamReset.delete(k); state.sseIsolated.delete(k)
    if (dropWt) db.saveWriteLeases(sw.id, w.name)
    if (!queued) {
      if (!preInterrupted) { await db.interruptSession(w.sessionId); if (isWorktree(w) && w.worktreePath && dropWt) await sleep(150) }
      await db.callSession(w.sessionId, "update", { archived: true })?.catch(() => {})
    }
    db.releaseLeases(sw.id, w.name, dropWt ? "kill" : "done")
    if (isWorktree(w) && w.worktreePath && dropWt) {
      const rm = await rmWt(sw.repoRoot, w.worktreePath, w.branch)
      const sets = [rm.removed && "worktree_path=NULL", rm.branchDeleted && "branch=NULL"].filter(Boolean) as string[]
      if (sets.length) db.updateWorker(sw.id, w.name, sets.join(","))
    }
    db.clearPauseFlags(sw.id, w.name, 1); db.pauseWorkerRow(sw.id, w.name, finalState, null, ",dirty=0,queue_json=NULL")
    if (!queued) { db.clearSessionCaches(w.sessionId); deps.unbindSession(w.sessionId) }
  }
  const checkStartPolicy = (sid: string) => {
    const policies = getSwarmPolicies(); if (!policies.length) return null
    const req = { callerSessionId: sid, rootSessionId: sid, swarmId: "", worker: ROLE_COORD, agent: deps.getCaller?.(sid)?.agent ?? "", workspace: cfg.default_workspace, activeCount: 0 }
    const pending: Array<Promise<[import("../types.ts").DiagCode, string] | null>> = [], HALT: [import("../types.ts").DiagCode, string] = ["POLICY_HALT", "halted"]
    const run = (fn: () => unknown, ok: (v: unknown) => [import("../types.ts").DiagCode, string] | null, fail: (e: unknown) => [import("../types.ts").DiagCode, string]) => {
      let r: unknown; try { r = fn() } catch (e) { const x = fail(e); db.recordDiag(x[0], "start"); throw new Error(x[1]) }
      if (typeof (r as any)?.then === "function") pending.push((r as any).then(ok, fail))
      else { const x = ok(r); if (x) { db.recordDiag(x[0], "start"); throw new Error(x[1]) } }
    }
    for (const p of policies) {
      run(() => p.isHalted?.(sid), (v) => (v ? HALT : null), () => HALT)
      run(() => p.canSpawn?.(req), (v) => (v === false || (isRec(v) && "allowed" in v && !v.allowed)
        ? ["POLICY_DENY", (isRec(v) && v.reason != null ? String(v.reason) : "") || `deny ${p.id}`] : null),
      (e) => ["POLICY_DENY", `${p.id}: ${errMsg(e)}`])
    }
    return pending.length ? Promise.all(pending).then((xs) => xs.find(Boolean) ?? null) : null
  }
  const launchWorker = async (id: string, sw: SwarmRecord, name: string, spec: QueuedSpec, fromQueue: boolean) => {
    const ses = db.getCtxSession(spec.callerSessionId); if (!ses?.create) throw new Error("no session.create")
    const rr = sw.repoRoot, ts = db.now(), ad = spec.adoptName ? db.getWorker(id, spec.adoptName) : null
    let loc: WorkspaceInfo | null = null, wp: string | null = null, cid = "", granted: LeaseRecord[] = [], adInfo: any
    try {
      let baseRef = spec.baseRef, origBase: string | null | undefined
      if (ad) {
        const sv = (await ctx.hooks.salvageWorktreeSafe(sw, ad, `adopt_${name}`)) ?? state.salvageMap.get(bKey(id, ad.name)) ?? null
        baseRef = sv?.commitSha ?? (sv ? null : await gitCommitSha(rr, dd, `refs/ultraswarm/ckpt/${id}/wip-${ad.name}-salvage`).catch(() => null))
          ?? (ad.branch ? await gitCommitSha(rr, dd, ad.branch) : null) ?? ad.baseRef ?? undefined
        origBase = ad.baseRef ?? undefined
        const adIns = await ctx.hooks.worktreeCheck(sw, ad).catch(() => null)
        adInfo = { from: ad.name, sha: baseRef, ahead: adIns?.info?.aheadCount ?? 0, dirtyFiles: sv?.dirtyFiles, lastSeq: ad.lastReadSeq }
      }
      loc = await resolveWorkspace({ workspace: spec.workspace, cwd: rr, dataDir: dd, swarmId: id, workerName: name, baseRef, worktree_link_paths: cfg.worktree_link_paths })
      const { directory: dir, workspace: liveWs, branch, baseRef: locBase } = loc; wp = liveWs === WS_WORKTREE ? dir : null
      const acquire = (ps: string[], mode: LeaseMode) => {
        const rRoot = loc!.repoRoot ?? rr, r = db.acquireLeases(id, name, rRoot, ps, mode, liveWs, ts)
        if (r.ok) return r.leases
        if (mode === "read" && spec.dependsOn.length && r.conflict) {
          const skip = new Set([...dfsMap(db.depAdj(db.listWorkers(id)), spec.dependsOn)].filter((x) => db.depMet(id, x)))
          const act = db.listLeases(id, ts), norms: string[] = []
          for (const rw of ps) { const n = normLeasePath(rw, rRoot); if (n === null) throw new Error(`bad path: ${rw}`); if (!norms.includes(n)) norms.push(n) }
          for (const x of norms) {
            const c = act.find((l) => l.worker !== name && !skip.has(l.worker) && l.mode === "write" && pathsOverlap(x, l.path))
            if (c) throw Object.assign(new Error(`conflict ${x || "."}: ${c.worker}`), { conflicts: [`${x || "."} conflicts with ${c.worker}:${c.path || "."}`], hint: "Leases hold." })
          }
          const exp = ts + Math.max(1e3, Math.floor(cfg.lease_ttl_ms))
          const upsert = "INSERT INTO leases VALUES (?,?,?,?,?,?,?) ON CONFLICT(swarm_id,norm_path,holder) DO UPDATE SET mode=excluded.mode,workspace=excluded.workspace,expires_at=excluded.expires_at"
          const out = norms.map((x) => (db.run(upsert, id, x, mode, name, liveWs, exp, ts), { swarmId: id, path: x, worker: name, mode, workspace: liveWs, grantedAt: ts, expiresAt: exp }))
          db.run("INSERT OR IGNORE INTO leases VALUES (?,?,'read',?,'inherit',?,?)", id, SCOPED_SENTINEL, name, 864e13, ts); return out
        }
        throw Object.assign(new Error(r.reason), { conflicts: [r.conflict ? `${r.conflict.path || "."} conflicts with ${r.conflict.worker}:${r.conflict.path || "."}` : r.reason], hint: "Leases hold." })
      }
      db.tx(() => {
        if (ad) {
          db.saveWriteLeases(id, ad.name); db.releaseLeases(id, ad.name, "kill"); db.pauseWorkerRow(id, ad.name, "killed", "adopted", ",dirty=0,queue_json=NULL")
          if (!isQueued(ad)) { db.clearSessionCaches(ad.sessionId); deps.unbindSession(ad.sessionId) }
        }
        if (spec.readLeases?.length) granted = acquire(spec.readLeases, "read")
        if (spec.leases?.length) { const wr = acquire(spec.leases, spec.leaseMode); granted = [...granted.filter((g) => !wr.some((x) => x.path === g.path)), ...wr] }
      })
      const briefMsg = db.postMsg(id, ROLE_COORD, "brief", [name], `@${name} ${spec.brief}${spec.slice ? `\n\nSlice: ${spec.slice}` : ""}`, null, spec.callerSessionId)
      db.advanceCoordRead(id, briefMsg.seq, true)
      const meta = { ultraswarm: { swarmId: id, coordinatorSessionId: spec.callerSessionId, worker: name, role: ROLE_WORKER } }
      const rawPerms = spec.permissions ?? (fromQueue
        ? await db.callSession(spec.callerSessionId, "get")?.then((x: any) => { const y = x?.data ?? x; return isRec(y) ? y.permissions : undefined }).catch(() => undefined)
        : undefined)
      const perms = sanitizePermissions(rawPerms)
      const rl = spec.roleLabel ? db.sanitizeRoleLabel(spec.roleLabel, spec.callerSessionId) : undefined
      const res = (await ses.create(cleanObj({
        location: { directory: dir }, directory: dir, agent: spec.agent || undefined,
        model: spec.model ?? undefined, permissions: perms, title: `${sw.title || id}:${name}`, metadata: meta,
      }))) as Record<string, any>
      const rd = res?.data ?? res, createdDir = res?.location?.directory ?? res?.directory ?? rd?.location?.directory ?? rd?.directory
      cid = String(res?.id ?? res?.sessionID ?? rd?.id ?? ""); if (!cid) throw new Error(`no session id: ${name}`)
      if (wp && isStr(createdDir) && !sameDirCheck(createdDir, dir)) { if (typeof ses.move !== "function") throw new Error("wt mismatch; no session.move"); await db.callSession(cid, "move", { directory: dir }) }
      if (spec.agent) await db.callSession(cid, "switchAgent", { agent: spec.agent })?.catch(() => {})
      if (spec.model) await db.callSession(cid, "switchModel", { model: spec.model })?.catch(() => {})
      if (fromQueue) db.updateWorker(id, name, "session_id=?,state='working',model=?,variant=?,worktree_path=?,branch=?,base_ref=?,last_read_seq=?,last_activity_at=?,fallback_index=?,role_label=?,queue_json=NULL",
        cid, spec.model ? modelKey(spec.model) : null, (spec.model ? spec.model.variant : undefined) ?? spec.variant ?? null, wp, branch, origBase ?? locBase, briefMsg.seq, ts, spec.fallbackIndex, rl ?? null)
      else db.insertWorker(id, name, cid, spec.agent, spec.model, spec.variant, liveWs, wp, branch, origBase ?? locBase, "working", spec.readOnly, briefMsg.seq, ts, spec.fallbackIndex, spec.dependsOn, rl, null)
      deps.bindSession(cid, { swarmId: id, role: ROLE_WORKER, name, repoRoot: rr, worktreePath: wp })
      if (rl) putBounded(state.roleLabels, bKey(id, name), rl, 512)
      notifyPolicySpawn({ parentSessionId: spec.callerSessionId, childSessionId: cid, swarmId: id, worker: name, agent: spec.agent, worktreePath: wp })
      db.markBusy(cid); state.lastLaunchAt.set(id, db.mono())
      try {
        const initTxt = formatWorkerInitPrompt({
          brief: spec.brief, slice: spec.slice, name, roleLabel: rl, swarmId: id,
          briefSeq: briefMsg.seq, leases: granted, worktree: wp, branch, readOnly: spec.readOnly, adopted: adInfo,
        })
        await ctx.hooks.sendSessionText(cid, initTxt, "queue")
      }
      catch (e) { db.recordSendErr(fromQueue ? "pump" : "add", id, name, e); throw e }
      if (ad && ad.worktreePath && (await rmWt(rr, ad.worktreePath, ad.branch)).removed) db.updateWorker(id, ad.name, "worktree_path=NULL,branch=NULL")
    } catch (e) { await cleanupWorker(id, name, cid, wp, loc?.branch ?? null, loc?.repoRoot ?? rr, !fromQueue); if (fromQueue) db.clearQueueSpec(id, name); throw e }
  }
  const addWorkers = async (sid: string, r: AddWorkersInput, callerArg?: CallerContext) => {
    const b = deps.getBinding(sid), sw = b ? db.getSwarm(b.swarmId) : null
    const pre = !b ? "no active swarm" : b.role !== ROLE_COORD ? "nested blocked" : !r.brief?.trim() ? "brief required" : !sw || sw.status !== "active" ? `swarm ${sw?.status ?? "missing"}` : ""
    if (pre) return failObj(pre)
    const id = sw!.id, rr = sw!.repoRoot, cs = sw!.coordinatorSessionId
    state.waitStrikes.delete(sid); state.coordWaits.delete(id); db.clearParkRow(id)
    if (await isSessionHalted(cs)) { db.recordDiag("POLICY_HALT", "add", id); return failObj("halted") }
    const baseName = normWorker(r.name), tks = r.tasks, tn = tks?.length ?? 0, total = tn || (r.n ?? 1)
    const names = Array.from({ length: total }, (_, i) => (total > 1 || tn ? `${baseName}-${i + 1}` : baseName))
    const ws = db.listWorkers(id), { working, killed } = db.countStates(ws), mc = db.maxConc()
    const lim = !tn && total > 1 && !r.homogeneous ? "Pass tasks[] or homogeneous:true when n>1." : total < 1 || total > 64 ? "1..64 shards"
      : sw!.spawnsThisTurn + total > 64 ? "max 64" : ws.length - killed + total > cfg.max_total ? `max_total (${cfg.max_total})` : ""
    if (lim) return failObj(lim)
    if (!r.readOnly && !tn && r.brief.trim().length < 30) return failObj("writer brief too short: include files, verify cmd, done")
    const cal = callerArg ?? deps.getCaller?.(sid), agent = trimStr(r.agent || cal?.agent), mode: LeaseMode = r.readOnly ? "read" : (r.leaseMode ?? "write")
    const rSh = r.shardLeases ?? r.shard_leases, rRd = r.readLeases ?? r.read_leases, rBase = r.baseRef || r.base_ref || r.adopt
    const rl = db.sanitizeRoleLabel(r.roleLabel ?? r.role_label ?? r.role, cs)
    const shardRead = !!(r.readOnly && !r.leases?.length && !rSh?.length && rRd?.length && (rRd.length === total || rRd.some((p) => /\{(?:i|task)\}/.test(p))))
    const globalRead = shardRead ? undefined : rRd
    const shardLs0 = names.map((_, i) => expandShardLeases(r.leases, shardRead ? rRd : rSh, i, total, tks?.[i]))
    const adCand = total === 1 && rBase && (r.workspace ?? WS_WORKTREE) === WS_WORKTREE ? ws.find((w) => w.name === normWorker(rBase) && w.state !== "working" && w.state !== "waiting" && w.state !== "queued") : undefined
    const adLeases = adCand ? db.getAdoptLeases(id, adCand.name) : undefined
    const hasWriteLs = mode === "write" && (shardLs0.some((x) => !!x?.length) || !!adLeases?.length)
    const wsMode: WorkspaceMode = r.workspace ?? (r.readOnly || !hasWriteLs ? "inherit" : (await tryGitHead(rr, dd) ? WS_WORKTREE : "inherit"))
    const tierModel = r.tier ? cfg.tiers[r.tier] : undefined, rawModel = r.model ?? tierModel ?? cal?.model, inheritM = !r.model && !tierModel && !!cal?.model
    for (const nm of names) {
      assertValidWorkerName(nm); const ex = ws.find((w) => w.name === nm)
      if (ex) return failObj(`worker exists: ${nm}`, undefined, `Use name:"${nm}-2" (or adopt:"${nm}").`)
      const dec = await checkPolicyCanSpawn({ callerSessionId: sid, rootSessionId: cs, swarmId: id, worker: nm, agent, workspace: wsMode, activeCount: working })
      if (!dec.allowed) { db.recordDiag("POLICY_DENY", "add", id, nm); return failObj(dec.reason ?? `denied ${nm}`) }
    }
    const rDeps = (r.dependsOn ?? r.depends_on)?.map(normWorker), depsList = rDeps?.length ? expandPoolTargets(rDeps, ws.filter(isLive).map((w) => w.name)) : []
    if (depsList.length) {
      const known = new Set(ws.map((w) => w.name)), unk = depsList.find((x) => !known.has(x))
      if (unk) return failObj(`unknown depends_on: ${unk}`, undefined, "Spawn upstream first or use add({workers:[...]}).")
      if (names.some((x) => dfsMap(db.depAdj(ws, names.map((y) => [y, depsList])), depsList).has(x))) return failObj("depends_on cycle", undefined, "Remove circular depends_on edge and retry add.")
      const fd = depsList.find((x) => db.depFailedNow(id, x)); if (fd) return failObj(`depends_on failed: ${fd}`, undefined, "Respawn failed upstream or remove from depends_on.")
    }
    const adW = wsMode === WS_WORKTREE ? adCand : undefined, cfs: string[] = [], depA = depsList.length ? dfsMap(db.depAdj(ws), depsList) : new Set<string>()
    const shardLs = shardLs0.map((x) => x ?? (adW ? adLeases : undefined)), act = db.listLeases(id), batchW: Array<[string, string]> = []
    for (let i = -1; i < total; i++) {
      const xs = i < 0 ? globalRead : shardLs[i], m: LeaseMode = i < 0 ? "read" : mode, wn = i < 0 ? "" : names[i]
      if (xs && xs.length > 128) cfs.push(i < 0 ? "read_leases > 128" : "leases > 128")
      if (i >= 0 && wsMode === WS_WORKTREE && mode === "write" && !xs?.length) cfs.push("worktree needs leases[]")
      for (const rw of xs ?? []) {
        const n = normLeasePath(rw, rr); if (n === null) { cfs.push(`bad lease: ${rw}`); continue }
        for (const l of act) if ((!adW || l.worker !== adW.name) && !depA.has(l.worker) && (m === "write" || l.mode === "write") && pathsOverlap(n, l.path)) cfs.push(`${rw} conflicts with ${l.worker}:${l.path}`)
        if (m === "write") { if (batchW.some(([o, p]) => o !== wn && pathsOverlap(n, p))) cfs.push("shared write lease"); batchW.push([wn, n]) }
      }
    }
    let mr = rawModel ? fo.parseRef(rawModel, r.variant) : null, fi = 0
    if (mr) {
      if (inheritM && !r.variant) { const iv = mr.variant ?? cal?.variant; if (iv === "max") { if (r.readOnly) mr.variant = "high"; else delete mr.variant } else if (iv && !mr.variant) mr.variant = iv }
      const mk = modelKey(mr), ex = fo.isExhausted(mk)
      if (ex) { const alt = fo.nextFallback(mk); if (!alt) cfs.push(`${mk} exhausted (${ex.reason}, retry in ${toSec(ex.until, db.now())}s)`); else { mr = fitVariant(mr, alt.ref, await fo.getVariants(sid, alt.key)); fi = alt.idx + 1 } }
      else if (inheritM && mr.variant) { const vs = await fo.getVariants(sid, mk); if (vs !== null) mr = fitVariant(mr, mr, vs) }
    }
    const hint = !tn && r.brief.trim().length < 40 ? "Brief <40c." : undefined
    if (r.dryRun) return cleanObj({ ok: !cfs.length, dryRun: true, names, workspace: wsMode, conflicts: cfs, hint: !cfs.length ? hint : undefined })
    if (cfs.length) {
      const c0 = cfs[0], ch = c0.includes("exhausted") ? 'Call swarm({action:"models"}) and pass an active model.'
        : c0.includes("needs leases") ? 'Pass disjoint leases:["src/..."] or workspace:"inherit".'
        : c0.includes("conflict") || c0.includes("shared write") ? 'Use disjoint leases[], read_only:true, or depends_on:["<holder>"].' : undefined
      return failObj(c0, cfs, ch)
    }
    if (!db.getCtxSession(sid)?.create) return failObj("no session.create")
    let perms: unknown; try { const x = await db.callSession(sid, "get") as any, y = x?.data ?? x; if (isRec(y)) perms = sanitizePermissions(y.permissions) } catch {}
    const out: WorkerRecord[] = [], ts = db.now(), depsOk = !depsList.length || depsList.every((x) => db.depMet(id, x))
    let workCount = working, spawned = 0, launchIdx = 0, anyQueued = false
    for (let i = 0; i < total; i++) {
      const nm = names[i], ls = shardLs[i]
      const spec: QueuedSpec = {
        brief: r.brief, slice: tks?.[i], agent, model: mr, fallbackIndex: fi, variant: r.variant, workspace: wsMode,
        baseRef: rBase, leases: ls, readLeases: globalRead, leaseMode: mode, readOnly: r.readOnly,
        dependsOn: depsList, callerSessionId: sid, permissions: perms, adoptName: adW?.name, roleLabel: rl,
      }
      const canLaunch = depsOk && !leasesOverlap(ls, globalRead, mode === "write", act, rr, adW?.name) && workCount < mc
      try {
        if (canLaunch) { if (launchIdx++ > 0 && total > 2) await sleep(200); await launchWorker(id, sw!, nm, spec, false); workCount++ }
        else {
          const qSer = db.serializeQueueSpec(spec, cs); if (!qSer.ok) throw new Error(qSer.reason)
          db.insertWorker(id, nm, `queued:${id}:${nm}`, agent, mr, r.variant, wsMode, null, null, rBase ?? null, "queued", r.readOnly, db.headSeq(id), ts, fi, depsList, rl, qSer.json)
          state.queuedSpecs.set(bKey(id, nm), spec); if (rl) putBounded(state.roleLabels, bKey(id, nm), rl, 512); anyQueued = true
        }
        db.updateSwarm(id, "spawns_this_turn=spawns_this_turn+1"); spawned++; out.push(db.getWorker(id, nm)!)
      } catch (err) {
        for (const z of [...out].reverse()) await cleanupWorker(id, z.name, z.sessionId, z.worktreePath, z.branch, rr)
        if (spawned > 0) db.updateSwarm(id, "spawns_this_turn=MAX(0,spawns_this_turn-?)", spawned)
        const eo = isRec(err) ? err : {}
        return failObj(errMsg(err), Array.isArray(eo.conflicts) ? eo.conflicts as string[] : undefined, isStr(eo.hint) ? eo.hint : undefined)
      }
    }
    const queuedNames = out.filter((w) => w.state === "queued").map((w) => w.name)
    db.clearDeadlock(id); db.emitRoster(id); if (anyQueued && depsOk) void ctx.hooks.pumpScheduler(id)
    return cleanObj({ ok: true as boolean, workers: out, queued: queuedNames.length ? queuedNames : undefined, hint })
  }
  const respawnWorker = async (sid: string, deadName: string, modelOverride?: string) => {
    const sw = db.resolveSwarm(sid, true); if (!sw) return failObj("no active swarm"); if (sw.status !== "active") return failObj(`swarm ${sw.status}`)
    const dn = normWorker(deadName), dw = db.getWorker(sw.id, dn); if (!dw) return failObj(notFoundMsg(deadName))
    if (dw.state === "working" || dw.state === "waiting" || dw.state === "queued") return failObj(`worker ${dn} is ${dw.state}`)
    const existing = new Set(db.listWorkers(sw.id).map((w) => w.name)), m = /^(.+)-(\d+)$/.exec(dn), stem = (m ? m[1] : dn).slice(0, 20)
    let k = m ? +m[2] + 1 : 2; while (existing.has(`${stem}-${k}`)) k++
    const bm = db.get("SELECT m.body FROM messages m JOIN message_mentions mm ON mm.swarm_id=m.swarm_id AND mm.seq=m.seq WHERE m.swarm_id=? AND m.kind='brief' AND mm.target=? ORDER BY m.seq DESC LIMIT 1", sw.id, dn)
    const brief = isStr(bm?.body) ? bm.body.replace(new RegExp(`^@${dn}\\s+`, "i"), "").trim() : `Resume @${dn}.`
    const ls = isWorktree(dw) ? db.getAdoptLeases(sw.id, dn) : db.listWritePaths(sw.id, dn, db.now())
    const model = trimStr(modelOverride) || (dw.model && !fo.isExhausted(dw.model) ? dw.model : undefined)
    const r = await addWorkers(sw.coordinatorSessionId, {
      name: `${stem}-${k}`, brief, roleLabel: dw.roleLabel ?? undefined, workspace: dw.workspace,
      baseRef: dn, adopt: dn, model, agent: dw.agent || undefined, readOnly: dw.readOnly, leases: ls.length ? ls : undefined,
    })
    return r.ok ? { ok: true as boolean, replaced: dn, worker: (r as any).workers?.[0], workers: (r as any).workers } : r
  }
  const killWorker = async (id: string, name: string, reason = "killed", force = false): Promise<Record<string, any>> => {
    const sw = db.getSwarm(id), n0 = normWorker(name); if (sw && n0 === "all") return killAll(id, reason, force)
    const one = async (w: WorkerRecord) => {
      const blocked = (error: string, df?: string[]) => cleanObj({
        ok: false as boolean, error, branch: w.branch, worktreePath: w.worktreePath,
        dirtyFiles: df?.length ? df : undefined, hint: 'Run swarm({action:"merge",name}) first, or kill with force:true.',
      })
      const done = async (salvage?: import("../types.ts").SalvageInfo) => {
        db.clearPauseFlags(id, w.name, 2); state.waitStrikes.delete(sw!.coordinatorSessionId)
        db.pushSystem(id, `killed ${w.name} (${reason}${salvage ? `, salvaged ${salvage.refName}` : ""})`)
        await ctx.hooks.evaluateBarriers(id); db.emitRoster(id); await ctx.hooks.pumpScheduler(id)
        return cleanObj({ ok: true as boolean, killed: w.name, salvage })
      }
      if (isQueued(w)) {
        const k = bKey(id, w.name); state.queuedSpecs.delete(k); state.roleLabels.delete(k); state.streamReset.delete(k)
        db.pauseWorkerRow(id, w.name, "killed", null, ",dirty=0,queue_json=NULL"); return done()
      }
      if (isWorktree(w) && (w.worktreePath || w.branch) && !force && isLive(w)) {
        const z = await ctx.hooks.worktreeCheck(sw!, w).catch((e) => ({ info: null, ok: false, dirty: false, err: errMsg(e) }))
        if ((z as any).err) return blocked(`inspect failed: ${(z as any).err}`)
        if (w.mergedAt != null && (z.dirty || !z.ok)) db.clearMerged(id, w.name)
        if (z.dirty) return blocked(`dirty worktree (${z.info.dirtyFiles.length || "unverified"})`, z.info.dirtyFiles)
        if (!z.ok && (z.info.aheadCount > 0 || !!(w.branch && ((z.info.exists && !z.info.branchSha) || (z.info.branchSha && !z.info.baseSha))))) return blocked(`unmerged commits (${z.info.aheadCount})`)
      }
      const sv = (force ? await ctx.hooks.salvageWorktreeSafe(sw!, w, "force_kill") : null) ?? undefined
      await retireWorker(sw!, w, "killed", true); return done(sv)
    }
    if (!sw) return errObj(notFoundMsg(name)); const exact = db.getWorker(id, n0); if (exact) return one(exact)
    const pool = db.listWorkers(id).filter((x) => isLive(x) && mentionKeysFor(x.name, false).includes(n0))
    if (!pool.length) return errObj(notFoundMsg(name))
    const killed: string[] = [], blocked: Array<{ name: string; error: string }> = []
    for (const x of pool) { const r: any = await one(x); if (r.ok) killed.push(x.name); else blocked.push({ name: x.name, error: r.error ?? "blocked" }) }
    return cleanObj({ ok: !blocked.length as boolean, killed: killed.length === 1 && !blocked.length ? killed[0] : killed, blocked: blocked.length ? blocked : undefined, error: blocked[0]?.error })
  }
  const killAll = async (id: string, reason = "killed", force = false) => {
    const killed: string[] = [], blocked: Record<string, any>[] = []
    for (const w of db.listWorkers(id)) if (isLive(w)) { const r = await killWorker(id, w.name, reason, force); if (r.ok) killed.push(w.name); else blocked.push({ name: w.name, error: r.error ?? "blocked" }) }
    return { ok: !blocked.length, killed, blocked }
  }
  const rollbackWorker = async (id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
    const sw = db.getSwarm(id), w = db.getWorker(id, normWorker(name))
    if (!sw || !w) return { ok: false, error: notFoundMsg(name) }
    if (!["queued", "working", "waiting"].includes(w.state) || w.turnsUsed !== 0 || w.mergedAt != null) return { ok: false, error: `cannot rollback ${w.name} (${w.state})` }
    if (!isQueued(w)) {
      await db.interruptSession(w.sessionId); db.clearSessionCaches(w.sessionId); deps.unbindSession(w.sessionId)
      await db.callSession(w.sessionId, "remove")?.catch(() => {})
    }
    if (isWorktree(w) && w.worktreePath) {
      const rm = await rmWt(sw.repoRoot, w.worktreePath, w.branch)
      if (!rm.removed) return { ok: false, error: `worktree cleanup failed: ${w.name}` }
    }
    const deleted = db.tx(() => {
      db.releaseLeases(id, w.name, "kill")
      const res = db.run("DELETE FROM workers WHERE swarm_id=? AND name=? AND state IN ('queued','working','waiting') AND turns_used=0 AND merged_at IS NULL", id, w.name)
      if (res.changes > 0) db.updateSwarm(id, "spawns_this_turn=MAX(0,spawns_this_turn-1)")
      return res.changes > 0
    })
    if (deleted) {
      const k = bKey(id, w.name); clearWorkerPrompts(state, id, w.name)
      for (const c of [state.queuedSpecs, state.pendingModels, state.roleLabels, state.pauseInfo, state.savedLeases]) c.delete(k)
      state.streamReset.delete(k); state.sseIsolated.delete(k); state.stalled.delete(k); db.emitRoster(id)
    }
    return deleted ? { ok: true } : { ok: false, error: `rollback race: ${w.name}` }
  }
  const stopSwarm = async (id: string, reason = "stopped", force = false, skipCoord = false) => {
    const sw = db.getSwarm(id); if (!sw) return false
    const allW = db.listWorkers(id), cs = sw.coordinatorSessionId, live = allW.filter(isLive)
    const sids = [cs, ...allW.filter((w) => !isQueued(w)).map((w) => w.sessionId)]
    db.clearPumpTimer(id); state.lastLaunchAt.delete(id); state.pumpRerun.delete(id)
    db.updateSwarm(id, "status='stopped',pause_reason=NULL,paused_at=NULL,post_compact=0")
    db.cancelBarriers("swarm_id=? AND status IN ('open','parked')", id)
    const toInt = [...(!skipCoord ? [cs] : []), ...live.filter((w) => !isQueued(w)).map((w) => w.sessionId)]
    if (toInt.length) await Promise.all(toInt.map((s) => db.interruptSession(s)))
    const drops = new Map<string, boolean>(); let anyDrop = false
    for (const w of live) {
      let dr = force && isWorktree(w) && !!w.worktreePath
      if (!dr && isWorktree(w) && w.worktreePath && w.mergedAt != null) {
        try { const z = await ctx.hooks.worktreeCheck(sw, w); if ((z.ok || (!z.info.exists && !z.info.branchSha && w.mergedBranchSha != null)) && !z.dirty) dr = true; else db.clearMerged(id, w.name) }
        catch { db.clearMerged(id, w.name) }
      }
      if (dr) anyDrop = true; drops.set(w.name, dr)
    }
    if (anyDrop && toInt.length) await sleep(150)
    for (const w of live) { const dr = drops.get(w.name) === true; if (force && dr) await ctx.hooks.salvageWorktreeSafe(sw, w, "force_stop"); await retireWorker(sw, w, "stopped", dr, true) }
    for (const w of allW) if (!isLive(w) && w.worktreePath && (await rmWt(sw.repoRoot, w.worktreePath, w.branch)).removed) db.updateWorker(id, w.name, "worktree_path=NULL")
    for (const [s, p] of state.polls) if (p.swarmId === id) state.polls.delete(s)
    db.clearSwarmCaches(id, true)
    for (const m of [state.coordFallback, state.coordWaits, state.lastPark, state.coordDirty, state.idleSince, state.recovered, state.coordDeferred]) m.delete(id)
    db.clearSessionCaches(cs); deps.unbindSession(cs); db.notifySwarmsChanged()
    deps.onSwarmStopped?.(cs, reason); db.emitSwarmUpdated({ id, status: "stopped", reason, sids })
    try {
      const refMap = new Map<string, string[]>()
      for (const r of pruneFinishedSwarms(deps.store, 25).refs) if (r.repoRoot && r.refName) refMap.set(r.repoRoot, [...(refMap.get(r.repoRoot) ?? []), r.refName])
      for (const [rr, refs] of refMap) await batchDeleteRefs(rr, dd, refs)
    } catch (e) { state.counters.prune_err++; db.recordDiag("PRUNE_ERR", "stop", id, undefined, e) }
    return true
  }
  const switchModel = async (id: string, name: string | undefined, spec: string | ModelRef, variant?: string, force = false): Promise<ModelRef & { deferred?: number }> => {
    const r = isStr(spec) ? fo.parseRef(spec, variant) : spec; if (!r) throw new Error(`invalid model ${spec}; call swarm({action:"models"}) for provider/id`)
    const tgt = normWorker(name ?? ""), key = modelKey(r), sw = db.getSwarm(id), vr = r.variant ?? null
    if (!tgt || tgt === ROLE_COORD) {
      if (!sw) throw new Error("no active swarm"); const cs = sw.coordinatorSessionId
      await db.callSession(cs, "switchModel", { model: r }); deps.onModelChanged?.(cs, r); fo.noteCoordModelSwitch(cs, r)
      await (sw.status === "paused" && isUnusableCoordPause(sw.pauseReason) ? ctx.hooks.resume(id) : ctx.hooks.pumpScheduler(id)); db.emitRoster(id); return r
    }
    const all = tgt === "all", exact = all ? null : db.getWorker(id, tgt)
    if (exact && (!isLive(exact) || exact.state === "stopped")) throw new Error(`worker ${tgt} is ${exact.state}`)
    const targets = exact ? [exact] : db.listWorkers(id).filter((x) => isLive(x) && x.state !== "stopped" && (all || mentionKeysFor(x.name, false).includes(tgt)))
    if (!targets.length) throw new Error(notFoundMsg(name ?? tgt))
    const autoUnpause = !!(sw && sw.status === "paused" && isUnusableCoordPause(sw.pauseReason)); fo.clearExhausted(key)
    let deferred = 0, needResume = false
    for (const w of targets) {
      const wn = w.name, kb = bKey(id, wn), queued = isQueued(w), pr = w.state === "paused" ? (state.pauseInfo.get(kb)?.reason ?? w.pauseReason) : null
      if (!queued && !force && (w.state === "working" || db.inFlight(w.sessionId))) { putBounded(state.pendingModels, kb, r, 256); deferred++; continue }
      state.pendingModels.delete(kb)
      if (queued) {
        const q = state.queuedSpecs.get(kb) ?? (() => { const ld = db.loadQueueSpec(id, wn, sw?.repoRoot ?? "."); return ld.ok ? ld.spec : undefined })()
        if (q) { q.model = r; q.fallbackIndex = 0; q.variant = r.variant; state.queuedSpecs.set(kb, q); db.saveQueueSpec(id, wn, q, sw?.coordinatorSessionId) }
      } else await db.callSession(w.sessionId, "switchModel", { model: r })
      db.clearPauseFlags(id, wn, 1); db.updateWorker(id, wn, "model=?,variant=?,fallback_index=0", key, vr)
      if (!queued && (pr === "billing_exhausted" || pr === "rate_limited" || pr === "interrupted" || pr === "stalled")) {
        if (autoUnpause) needResume = true
        else if (db.reviveWorkerRow(id, wn, db.now())) await ctx.hooks.scheduleWake(id, wn, `model ${key}; resume`, { force: true })
      }
    }
    await (needResume ? ctx.hooks.resume(id) : ctx.hooks.pumpScheduler(id)); db.emitRoster(id)
    return deferred ? { ...r, deferred } : r
  }
  return { checkStartPolicy, launchWorker, addWorkers, respawnWorker, killWorker, killAll, rollbackWorker, retireWorker, cleanupWorker, stopSwarm, switchModel, leasesOverlap, rmWt }
}
const sameDirCheck = (a: string, b: string) => { const x = a.replace(/\\/g, "/").replace(/\/+$/, ""), y = b.replace(/\\/g, "/").replace(/\/+$/, ""); return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y }
export type Spawner = ReturnType<typeof createSpawner>
