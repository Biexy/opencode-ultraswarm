import { pruneExpiredLeases } from "../leases.ts"
import { mentionKeysFor } from "../mentions.ts"
import { isSessionHalted } from "../policy.ts"
import type { RpcControlInput, RpcControlResult } from "../rpc.ts"
import type { SwarmPlan, SwarmRecord, WorkerRecord } from "../types.ts"
import { extractErrorInfo, type DbHelpers } from "./db.ts"
import type { Failover } from "./failover.ts"
import { derivePlanView, type MergeHelpers } from "./merge.ts"
import type { Spawner } from "./spawner.ts"
import {
  bKey, cleanObj, clearWorkerPrompts, errMsg, failObj, isLive, isNum, isQueued, isRec, isRecoverablePause, isStr,
  isUnusableCoordPause, isWorktree, modelKey, normWorker, PAUSE_TITLE, putBounded, RES_NOOP, RES_NOT_FOUND,
  RES_OK, ROLE_COORD, ROLE_WORKER, sleep, toSec, trimStr, type PendingPromptEntry, type RuntimeCtx,
} from "./types.ts"

export function createWatchdog(ctx: RuntimeCtx, db: DbHelpers, fo: Failover, sp: Spawner, mg: MergeHelpers) {
  const { deps, state } = ctx, cfg = deps.config, maxTurns = cfg.max_turns_per_worker

  const pauseWorkerAndNotify = async (
    id: string, sw: SwarmRecord | null, w: WorkerRecord, finalState: string, reason: string,
    svReason: string | 0, formatMsg: (suffix: string) => string, skipCoord = false,
  ) => {
    const sv = svReason && sw ? await mg.salvageWorktreeSafe(sw, w, svReason) : null
    db.pauseWorkerRow(id, w.name, finalState, reason, ",dirty=0")
    if (finalState === "paused" && (reason === "interrupted" || reason === "stalled")) putBounded(state.pauseInfo, bKey(id, w.name), { reason })
    db.emitRoster(id); await ctx.hooks.blockerEscalation(id, formatMsg(sv ? `, salvaged ${sv.refName}` : ""), skipCoord)
    await ctx.hooks.finishDeferredPause(id); await ctx.hooks.pumpScheduler(id)
  }
  const pause = async (id: string, name?: string, reason = "manual") => {
    if (name) {
      const w = db.getWorker(id, normWorker(name)); if (!w) return RES_NOT_FOUND
      if (!isLive(w) || w.state === "stopped" || w.state === "paused") return RES_NOOP
      db.pauseWorkerRow(id, w.name, "paused", reason)
      if (!isQueued(w)) {
        state.selfInterrupt.delete(w.sessionId); state.stage2ResetAt.delete(w.sessionId); state.pendingAutoResume.delete(w.sessionId)
        await db.interruptSession(w.sessionId)
      }
      db.emitRoster(id); return RES_OK
    }
    const sw = db.getSwarm(id); if (!sw || sw.status === "stopped") return RES_NOT_FOUND
    const alreadyPaused = sw.status === "paused", p = alreadyPaused ? (sw.pauseReason ?? reason) : reason
    db.clearPumpTimer(id)
    db.updateSwarm(id, "status='paused',pause_reason=?,paused_at=COALESCE(paused_at,?)", p, db.now())
    state.coordWaits.delete(id); state.coordDirty.delete(id); db.clearParkRow(id); state.coordDeferred.delete(id)
    const working = db.listWorkers(id).filter((w) => w.state === "working")
    for (const w of working) db.pauseWorkerRow(id, w.name, "paused", reason)
    for (const s of [sw.coordinatorSessionId, ...working.map((w) => w.sessionId)]) {
      state.selfInterrupt.delete(s); state.stage2ResetAt.delete(s); state.pendingAutoResume.delete(s)
    }
    await Promise.all([db.interruptSession(sw.coordinatorSessionId), ...working.map((w) => db.interruptSession(w.sessionId))])
    if (reason === "network_offline") fo.armOfflineProbe()
    db.notifySwarmsChanged(); db.emitSwarmUpdated(cleanObj({ id, status: "paused", reason: reason === "manual" ? undefined : p }))
    return alreadyPaused && !working.length ? RES_NOOP : RES_OK
  }
  const resume = async (id: string, name?: string, extend = false, auto = false) => {
    const sw = db.getSwarm(id); if (!sw || sw.status === "stopped") return RES_NOT_FOUND
    const one = name ? db.getWorker(id, normWorker(name)) : null; if (name && !one) return RES_NOT_FOUND
    const ts = db.now(), cb = cfg.budget, wasActive = sw.status === "active", prevReason = sw.pauseReason
    const extSql = `,fallback_index=0,turns_used=MAX(0,turns_used-${maxTurns})`
    if (!name && !wasActive) {
      if (sw.pausedAt != null) db.shiftClock(id, ts - sw.pausedAt, ts)
      db.updateSwarm(id, "status='active',pause_reason=NULL,paused_at=NULL"); db.notifySwarmsChanged()
    }
    if (extend) {
      const hasCost = !!(cb.max_cost_usd && sw.maxCostUsd != null)
      db.updateSwarm(id, `max_minutes=max_minutes+?,max_tokens=max_tokens+?${hasCost ? ",max_cost_usd=max_cost_usd+?" : ""},budget_warned=0`,
        cb.max_minutes, cb.max_tokens, ...(hasCost ? [cb.max_cost_usd] : []))
      fo.clearExhausted(); state.coordFallback.delete(id); db.clearSwarmCaches(id)
    }
    if (!name) {
      db.clearPauseFlags(id, ROLE_COORD, 1); state.recovered.delete(id); state.coordDeferred.delete(id)
      if (!auto) state.flapCount = 0; if (prevReason === "network_offline") state.offlineAt = state.probeStep = 0
    }
    db.clearDeadlock(id); let count = 0, wokeCount = 0; const note = prevReason === "network_offline" ? "resumed offline" : "resumed", mc = db.maxConc()
    for (const w of one ? [one] : db.listWorkers(id)) {
      if (w.state === "paused" && isQueued(w)) { db.pauseWorkerRow(id, w.name, "queued", null); count++; continue }
      if (w.state === "paused" || (w.state === "stopped" && w.pauseReason !== "deleted" && w.pauseReason !== "dependency_failed")) {
        let modelKeyCur = w.model; const kb = bKey(id, w.name), pending = !isQueued(w) ? state.pendingModels.get(kb) : undefined
        if (pending) {
          state.pendingModels.delete(kb); const pk = modelKey(pending)
          if (!fo.isExhausted(pk)) {
            await db.callSession(w.sessionId, "switchModel", { model: pending })
            db.updateWorker(id, w.name, "model=?,variant=?,fallback_index=0", pk, pending.variant ?? null)
            db.clearPauseFlags(id, w.name, 1); modelKeyCur = pk
          }
        }
        if (!extend && !name && w.state === "paused" && w.pauseReason === "billing_exhausted" && modelKeyCur && fo.isExhausted(modelKeyCur)) continue
        if (db.reviveWorkerRow(id, w.name, ts, extend ? extSql : "")) {
          count++
          if (wokeCount < mc) { if (prevReason === "network_offline" && wokeCount > 0) await sleep(250); if (await ctx.hooks.scheduleWake(id, w.name, note)) wokeCount++ }
        }
      } else if (extend && !isQueued(w)) db.updateWorker(id, w.name, `fallback_index=0,turns_used=MAX(0,turns_used-${maxTurns})`)
    }
    if (name && count > 0 && db.getActiveSwarm(id) && !db.listWorkers(id).some(isRecoverablePause)) state.recovered.delete(id)
    await ctx.hooks.evaluateBarriers(id); await ctx.hooks.pumpScheduler(id)
    const cs = sw.coordinatorSessionId, cw = db.getCoordPark(id), toCoord = (m: { mentions: string[] }) => !m.mentions.length || m.mentions.includes(ROLE_COORD) || m.mentions.includes("all")
    const wakeCoord = prevReason === "network_offline" || isUnusableCoordPause(prevReason)
      || (!db.hasBarrier(id, ROLE_COORD) && db.unreadMsgs(id, ROLE_COORD, cw ? cw.since : (db.getSwarmMeta(id)?.coordRead ?? 0), false)
        .some((m) => (m.kind === "blocker" && toCoord(m)) || (m.kind === "done" && (cw?.mentionsOnly === false || toCoord(m)))))
    if (!name && !db.inFlight(cs) && !fo.isCoordExhausted(cs) && wakeCoord && await ctx.hooks.scheduleWake(id, ROLE_COORD, note, { force: true })) count++
    if (!name || count > 0) db.emitRoster(id)
    return (name ? !count && !extend : wasActive && !extend && !count) ? RES_NOOP : RES_OK
  }
  const checkBudget = async (id: string) => {
    db.sampleClock(); const sw = db.getActiveSwarm(id); if (!sw) return; const pct = db.budgetPct(sw)
    if (pct >= 100) {
      await pause(id, undefined, "budget"); db.pushBlocker(id, `budget ${Math.round(pct)}% paused (--extend)`)
      await ctx.hooks.scheduleWake(id, ROLE_COORD, "budget paused", { force: true, allowPaused: true })
    } else if (pct >= 80 && !sw.budgetWarned) {
      db.run("UPDATE swarms SET budget_warned=1 WHERE id=?", id); db.pushSystem(id, `@${ROLE_COORD} budget ${Math.round(pct)}%.`, [ROLE_COORD])
    }
  }
  const setPlan = (sid: string, plan: SwarmPlan | null) => {
    const sw = db.resolveSwarm(sid, true); if (!sw) return failObj("no active swarm")
    const id = sw.id, cs = sw.coordinatorSessionId, clip = (v: unknown, n: number) => (trimStr(v) ? db.redactText(trimStr(v), cs).slice(0, n) : "")
    const commit = (p: SwarmPlan | null) => {
      db.updateSwarm(id, "plan_json=?", p ? JSON.stringify(p) : null)
      const u = db.getSwarm(id)!, pv = p ? derivePlanView(db, u, db.listWorkers(id)) : []
      db.emitSwarmUpdated(u); db.emitRoster(id)
      return { ok: true as boolean, plan: p, planView: pv, planDone: pv.filter((t) => t.status === "done").length, planTotal: pv.length }
    }
    if (plan === null) return commit(null)
    if (!isRec(plan) || !Array.isArray(plan.threads) || !plan.threads.length || plan.threads.length > 32) return failObj("1..32 threads")
    const threads = []
    for (const r of plan.threads) {
      if (!isRec(r)) return failObj("bad thread"); const tid = trimStr(r.id).slice(0, 32), title = clip(r.title, 120)
      if (!tid || !title) return failObj("need id+title")
      threads.push(cleanObj({ id: tid, title, goal: clip(r.goal, 160) || undefined, tasks: Array.isArray(r.tasks) ? [...new Set(r.tasks.filter(isStr).map((x) => x.trim().toLowerCase()).filter(Boolean))].slice(0, 64) : [] }))
    }
    const gTitle = isStr(plan.goal) ? clip(plan.goal, 120) : isRec(plan.goal) ? clip(plan.goal.title, 120) : ""
    return commit(cleanObj({ goal: gTitle ? cleanObj({ title: gTitle, line: isRec(plan.goal) ? clip(plan.goal.line, 160) || undefined : undefined }) : undefined, threads }))
  }
  const applyControl = async (input: RpcControlInput): Promise<RpcControlResult> => {
    const out = (ok: boolean, message: string, data?: Record<string, unknown>): RpcControlResult => cleanObj({ ok, message, data })
    try {
      const sw = db.resolveSwarm(input.sessionID, true); if (!sw) return out(false, "no active swarm")
      const id = sw.id, tgt = normWorker(input.target ?? ""), force = !!input.force, act = input.action
      const needTgt = () => { if (!tgt) throw new Error("target required"); return tgt }
      let r: any
      if (act === "pause" || act === "resume") return r = await (act === "pause" ? pause(id, tgt || undefined) : resume(id, tgt || undefined, !!input.extend)), out(r.ok, r.ok ? `${act}d ${tgt || "swarm"}` : r.reason ?? "noop")
      if (act === "stop") return r = await sp.stopSwarm(id, "stopped", force), out(r, r ? "stopped" : "fail")
      if (act === "kill") return r = tgt === "all" ? await sp.killAll(id, "killed", force) : await sp.killWorker(id, needTgt(), "killed", force), out(r.ok, r.ok ? `killed ${tgt}` : r.error ?? r.blocked?.[0]?.error ?? "blocked", r)
      if (act === "merge") return r = await mg.merge(id, needTgt(), "squash"), out(r.ok, r.ok ? `merged ${tgt}` : r.reason ?? "fail", r)
      if (act === "merge_all") return r = await mg.mergeAll(id, "squash"), out(r.ok, r.ok ? r.reason ?? "merged" : r.reason ?? "fail", { merged: r.mergedWorkers ?? [], failed: r.failed ?? [] })
      if (act === "respawn") return r = await sp.respawnWorker(id, needTgt(), input.model), out(!!r.ok, r.ok ? `respawned ${tgt}->${r.worker?.name}` : r.reason ?? "fail", r)
      if (act === "model") {
        const m = trimStr(input.model), ref = m ? fo.parseRef(m) : null; if (!ref) return out(false, m ? `bad model: ${m}` : "model required")
        const k = modelKey(ref), ex = fo.isExhausted(k); if (ex && !force) return out(false, `${k} exhausted (${ex.code}, ${toSec(ex.until, db.now())}s)`)
        r = await sp.switchModel(id, tgt || ROLE_COORD, m, undefined, force); const df = +(r.deferred ?? 0)
        return out(true, `${tgt || ROLE_COORD}->${modelKey(r)}${df ? ` (${df} deferred)` : ""}`, cleanObj({ model: r, deferred: df || undefined }))
      }
      return out(false, `unknown: ${act}`)
    } catch (e) { return out(false, errMsg(e)) }
  }
  const noteActivity = (sid: string) => {
    const b = deps.getBinding(sid); if (b?.role !== ROLE_WORKER) return
    state.retryInfos.delete(sid)
    const w = db.getWorker(b.swarmId, b.name); if (!w || w.state !== "working") return
    const k = bKey(b.swarmId, b.name); state.streamReset.delete(k); state.stage2ResetAt.delete(sid); state.selfInterrupt.delete(sid)
    db.updateWorker(b.swarmId, b.name, "last_activity_at=?,nudge_count=0", db.now()); db.clearPauseFlags(b.swarmId, b.name, 2)
  }
  const cleanSummary = (raw: string, sid?: string) => db.redactText(raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim(), sid).slice(0, 64)
  const handlePromptAsked = (id: string, name: string, sid: string, kind: "perm" | "ask", pId: string, action: string, summaryRaw: string) => {
    const k = bKey(id, name), ts = db.now(), list = state.pendingPrompts.get(k) ?? []
    const act = cleanSummary(action || (kind === "perm" ? "permission" : "form"), sid) || (kind === "perm" ? "permission" : "form")
    const summary = cleanSummary(summaryRaw || act, sid) || act
    const exist = list.find((x) => x.id === pId)
    if (exist) { exist.action = act; exist.summary = summary; db.emitRoster(id); return }
    const entry: PendingPromptEntry = { id: pId, kind, action: act, summary, since: ts }
    if (list.length >= 8) { const old = list.shift(); if (old?.timer) clearTimeout(old.timer) }
    list.push(entry); state.pendingPrompts.set(k, list); db.emitRoster(id)
    const graceMs = Math.min(5_000, Math.max(25, Math.floor((cfg.stall_nudge_ms || 180_000) / 36)))
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      const cur = state.pendingPrompts.get(k)
      if (!cur || !cur.includes(entry) || entry.notified) return
      const sw = db.getActiveSwarm(id); if (!sw) return
      entry.notified = true
      const label = kind === "perm" ? "permission" : "input"
      db.emitUi("toast", { title: kind === "perm" ? "Needs approval" : "Input needed", message: `${name} — ${act}: ${summary}`, variant: "warning", sessionID: sid })
      const note = `[${label}] @${name} waiting on ${act}: ${summary} — tell user to approve or deny in the ${name} tab; do not retry or kill.`
      db.pushSystem(id, note, [ROLE_COORD])
      void ctx.hooks.scheduleWake(id, ROLE_COORD, note)
    }, graceMs)
    entry.timer.unref?.()
  }
  const handlePromptResolved = (id: string, name: string, sid: string, reqId: string) => {
    const k = bKey(id, name), list = state.pendingPrompts.get(k); if (!list?.length) return
    const idx = reqId ? list.findIndex((x) => x.id === reqId) : (list.length === 1 ? 0 : -1)
    if (idx < 0) return
    const [removed] = list.splice(idx, 1); if (removed?.timer) clearTimeout(removed.timer)
    if (!list.length) state.pendingPrompts.delete(k)
    const ts = db.now(); state.streamReset.delete(k); state.retryInfos.delete(sid)
    db.updateWorker(id, name, "last_activity_at=?,nudge_count=0", ts); db.clearPauseFlags(id, name, 2)
    noteActivity(sid); db.emitRoster(id)
  }
  const onEvent = async (type: string, args: Record<string, any>) => {
    const fObj = isRec(args?.form) ? args.form : undefined
    const sid = String(args?.sessionID ?? fObj?.sessionID ?? args?.info?.id ?? ""), b = sid ? deps.getBinding(sid) : undefined
    if (!b) return
    const { swarmId: id, name, role } = b, isC = role === ROLE_COORD
    if (type === "permission.asked" || type === "form.created") {
      if (isC) return
      if (type === "permission.asked") {
        const pId = String(args?.id ?? args?.requestID ?? `${db.now()}`)
        const resStr = Array.isArray(args?.resources) ? args.resources.filter(isStr).join(", ") : ""
        handlePromptAsked(id, name, sid, "perm", pId, String(args?.action ?? "permission"), String(args?.message || resStr || args?.action || "permission"))
      } else {
        const f = fObj ?? args, fId = String(f?.id ?? `${db.now()}`)
        const fields = Array.isArray(f?.fields) ? f.fields.map((x: any) => (isRec(x) ? String(x.label ?? x.name ?? "") : "")).filter(Boolean).join(", ") : ""
        handlePromptAsked(id, name, sid, "ask", fId, "form", String(f?.title || fields || "input needed"))
      }
      return
    }
    if (type === "permission.replied" || type === "form.replied" || type === "form.cancelled") {
      if (!isC) handlePromptResolved(id, name, sid, String(args?.requestID ?? args?.id ?? ""))
      return
    }
    if (!type.startsWith("session.")) return
    const ts = db.now(), ev = type.slice(8), ex = ev.startsWith("execution.") ? ev.slice(10) : ""
    const getW = () => db.getWorker(id, name), getSw = () => db.getSwarm(id), listW = () => db.listWorkers(id)
    if (ex && ex !== "started") {
      state.busy.delete(sid); state.retryCount.delete(sid); state.retryInfos.delete(sid); state.stage2ResetAt.delete(sid)
      if (ex !== "interrupted") state.selfInterrupt.delete(sid)
      if (!isC && (ex === "succeeded" || ex === "failed" || ex === "interrupted")) clearWorkerPrompts(state, id, name)
    }
    if (ex === "started") {
      const siEntry = state.selfInterrupt.get(sid), hasResetGen = !!(siEntry && siEntry.gen > 0)
      if (!hasResetGen) state.selfInterrupt.delete(sid)
      state.stage2ResetAt.delete(sid)
      const autoAt = state.pendingAutoResume.get(sid); state.pendingAutoResume.delete(sid)
      if (!isC) {
        const w = getW(), implicit = args?.metadata?.ultraswarmInternal === true || (autoAt !== undefined && db.mono() - autoAt < 30_000)
        if (w && w.state === "paused" && (w.pauseReason === "manual" || ((w.pauseReason === "interrupted" || w.pauseReason === "stalled") && ts - w.updatedAt < 5_000 && implicit))) {
          state.busy.delete(sid); void db.interruptSession(sid); return
        }
      }
      putBounded(state.turnGen, sid, (state.turnGen.get(sid) ?? 0) + 1, 256); db.markBusy(sid); state.waitStrikes.delete(sid)
      if (!isC) { state.sseIsolated.delete(bKey(id, name)); db.clearPauseFlags(id, name); db.updateWorker(id, name, "state='working',pause_reason=NULL,last_activity_at=?", ts); db.heartbeat(id, name, ts) }
      else { if (state.coordWaits.get(id)?.dirty) state.coordDirty.add(id); state.coordWaits.delete(id); db.clearParkRow(id); db.updateSwarm(id, "spawns_this_turn=0") }
      db.emitRoster(id)
    } else if (ex === "succeeded") {
      state.waitStrikes.delete(sid); db.updateSwarm(id, "turns_used=turns_used+1"); db.emitRoster(id)
      if (!isC) {
        db.updateWorker(id, name, "turns_used=turns_used+1,last_activity_at=?", ts); const w = getW()
        if (w && w.turnsUsed >= maxTurns) { await db.interruptSession(w.sessionId); await pauseWorkerAndNotify(id, getSw(), w, "paused", "max_turns", "max_turns", (r) => `${name} max_turns (${maxTurns}${r})`) }
        else if (w) {
          if (w.state === "working" && !state.waking.has(sid)) db.updateWorker(id, name, "state='waiting',wait_since=MAX(wait_since,last_read_seq)")
          const kb = bKey(id, name), pm = state.pendingModels.get(kb); if (pm) { state.pendingModels.delete(kb); await sp.switchModel(id, name, pm, undefined, true) }
          if (!pm && w.dirty) await ctx.hooks.scheduleWake(id, name); await ctx.hooks.finishDeferredPause(id); await ctx.hooks.pumpScheduler(id)
        }
      } else await ctx.hooks.drainCoord(id, sid)
      await checkBudget(id)
    } else if (ex === "failed") {
      state.pendingAutoResume.delete(sid)
      const eo = args?.error ?? args?.reason ?? "failed", w = isC ? null : getW(), info = fo.classifyErr(eo), sw = getSw()
      const msg = errMsg(args?.error?.message ?? eo).slice(0, 160), cur = fo.currentModelRef(sid, b, args?.model)
      const ck = cur ? modelKey(cur) : null, rsn = info.kind === "hard_billing" ? "billing_exhausted" : info.kind === "transient_rate_limit" ? "rate_limited" : ""
      if (isC && (!sw || sw.status === "stopped" || (sw.status === "paused" && sw.pauseReason === (rsn || (info.kind === "network_offline" ? "network_offline" : "coordinator_failed"))))) return
      if (info.kind === "network_offline") {
        const sse200 = !isC && extractErrorInfo(eo).status === 200
        if (!sse200) {
          if (!isC) state.sseIsolated.delete(bKey(id, name))
          if (state.lastResumeAt > 0 && ts - state.lastResumeAt < 30_000) { state.flapCount++; state.probeStep = Math.max(state.probeStep, 1) }
          if (!state.offlineAt) state.offlineAt = ts; state.recovered.add(id)
        } else state.sseIsolated.add(bKey(id, name))
        db.recordDiag("NETWORK_OFFLINE", sse200 ? "sse_drop" : state.flapCount >= 5 ? "flap_latch" : "event", id, isC ? undefined : name, eo)
        if (!isC && (!w || !isLive(w))) return
        if (isC) await pause(id, undefined, "network_offline")
        else { db.clearPauseFlags(id, name, 1); db.pauseWorkerRow(id, name, "paused", "network_offline", ",dirty=0,wait_since=MAX(wait_since,last_read_seq)"); db.emitRoster(id) }
        db.pushBlocker(id, `${isC ? ROLE_COORD : name} network_offline: ${msg}`)
        if (!sse200 && !isC && sw && sw.status === "active" && !db.countStates(listW()).working && !db.inFlight(sw.coordinatorSessionId)) await pause(id, undefined, "network_offline")
        return
      }
      if (rsn && (isC || w)) {
        fo.markExhausted(ck, info, eo); const hop = await fo.tryModelHop(sid, b, cur)
        if (hop) { if (!isC) db.updateWorker(id, name, "state='waiting',dirty=1"); await ctx.hooks.scheduleWake(id, name, `fallback ${modelKey(hop)}; resume`, isC ? { force: true } : undefined); return }
        putBounded(state.pauseInfo, bKey(id, name), { reason: rsn, provider: cur?.providerID, model: ck ?? undefined })
      }
      const fixCmd = (y: string) => `/swarm model ${y}<p/id> && /swarm resume`
      if (isC) {
        const activeWk = db.countStates(listW()).working
        if (rsn && activeWk > 0) {
          state.coordDeferred.set(id, rsn); state.coordDirty.add(id); db.setParkRow(id, db.getSwarmMeta(id)?.coordRead ?? 0, true, ts)
          db.pushBlocker(id, `${ROLE_COORD} ${rsn}: ${msg} (${activeWk} running)`); return
        }
        await pause(id, undefined, rsn || "coordinator_failed"); db.pushBlocker(id, `${ROLE_COORD} failed${rsn ? ` (${rsn})` : ""}: ${msg}. ${rsn ? fixCmd("") : "/swarm resume"}`); return
      }
      if (!w) return
      if (rsn) {
        const cs = sw?.coordinatorSessionId ?? "", cm = cs ? deps.getCaller?.(cs)?.model : undefined
        const anyRun = !!(fo.nextFallback(null) || (cm && !fo.isExhausted(cm)) || listW().some((o) => o.name !== name && (o.state === "working" || o.state === "waiting") && o.model && !fo.isExhausted(o.model)))
        const noneRun = !!(sw && sw.status === "active" && !anyRun); if (noneRun) await pause(id, undefined, rsn)
        const skipC = noneRun || !!(cs && fo.isCoordExhausted(cs) && !fo.nextFallback(null))
        await pauseWorkerAndNotify(id, sw, w, "paused", rsn, rsn, (r) => `${name} paused (${rsn}${ck ? `: ${ck}` : ""}${r}): ${msg}. ${fixCmd(`${name} `)}`, skipC)
      } else await pauseWorkerAndNotify(id, sw, w, "stopped", "failed", "failed", (r) => `${name} failed${r}: ${msg}`)
    } else if (ex === "interrupted") {
      if (args?.reason === "shutdown") return
      const siEntry = state.selfInterrupt.get(sid); state.selfInterrupt.delete(sid)
      if (siEntry && db.mono() - siEntry.at < 15_000) {
        state.waitStrikes.delete(sid)
        if (isC) { const sw = getSw(); if (sw && sw.status === "active" && !fo.isCoordExhausted(sw.coordinatorSessionId)) await ctx.hooks.drainCoord(id, sid, true) }
        else { const w = getW(); if (w && w.state === "working") db.markBusy(sid); else if (w && w.state === "waiting" && w.dirty) await ctx.hooks.scheduleWake(id, name) }
        return
      }
      if (isC) { const sw = getSw(); if (sw && sw.status === "active" && listW().some((w) => w.state === "working")) { await pause(id, undefined, "interrupted"); await ctx.hooks.evaluateBarriers(id) } }
      else {
        const w = getW()
        if (w && w.state === "working") await pauseWorkerAndNotify(id, null, w, "paused", "interrupted", 0, () => `${name} interrupted.`)
        else if (w && w.state === "waiting" && w.dirty) await ctx.hooks.scheduleWake(id, name)
      }
    } else if (ev === "step.ended") {
      state.retryCount.delete(sid); state.retryInfos.delete(sid); state.selfInterrupt.delete(sid); state.flapCount = 0
      if (!isC) { state.streamReset.delete(bKey(id, name)); db.updateWorker(id, name, "last_activity_at=?,nudge_count=0", ts); db.clearPauseFlags(id, name, 2) }
      const { input, output, reasoning, total, cache } = args?.tokens ?? {}
      const hasParts = isNum(input) || isNum(output) || isNum(reasoning)
      const addTok = Math.max(0, hasParts ? (isNum(input) ? input : 0) + (isNum(output) ? output : 0) + (isNum(reasoning) ? reasoning : 0) : (isNum(total) ? total : 0) - (isNum(cache?.read) ? cache.read : 0))
      const addCost = Math.max(0, isNum(args?.cost) ? args.cost : 0)
      if (addTok > 0 || addCost > 0) { db.updateSwarm(id, "tokens_used=tokens_used+?,cost_usd=cost_usd+?", addTok, addCost); db.emitSwarm("budget.updated", id); await checkBudget(id) }
    } else if (ev === "deleted") {
      if (!isC) clearWorkerPrompts(state, id, name)
      db.clearSessionCaches(sid); if (isC) { await sp.stopSwarm(id, "coordinator_deleted"); return }
      const sw = getSw(), w = getW(), sv = sw && w ? await mg.salvageWorktreeSafe(sw, w, "deleted") : null
      const ck = !sv && sw && w && isWorktree(w) && w.worktreePath ? await mg.worktreeCheck(sw, w).catch(() => null) : null
      const fresh = !!(ck && !ck.dirty && ck.info.aheadCount === 0); db.saveWriteLeases(id, name)
      const k = bKey(id, name); state.pendingModels.delete(k); state.streamReset.delete(k); db.clearPauseFlags(id, name, 1)
      db.releaseLeases(id, name, fresh ? "kill" : "session.deleted"); db.pauseWorkerRow(id, name, "stopped", "deleted", ",dirty=0,queue_json=NULL"); deps.unbindSession(sid); db.emitRoster(id)
      await ctx.hooks.blockerEscalation(id, `${name} deleted${sv ? ` (salvaged ${sv.refName})` : w?.worktreePath && !fresh ? " (wt kept)" : ""}.`)
      await ctx.hooks.finishDeferredPause(id); await ctx.hooks.pumpScheduler(id)
    } else if (ev === "moved" && !isC && isStr(args?.directory) && getW()?.workspace === "worktree") db.updateWorker(id, name, "worktree_path=?", args.directory)
    else if (ev === "agent.selected" && !isC && isStr(args?.agent)) db.updateWorker(id, name, "agent=?", args.agent)
  }
  const tickWatchdog = async (jumpMs = 0) => {
    db.sampleClock(); const ts = db.now(), mono = db.mono(), d0 = Math.max(10_000, cfg.stall_nudge_ms), ghostMs = Math.max(d0 * 2, 300_000)
    const intTimeoutMs = Math.min(d0, 45_000)
    for (const r of db.all("SELECT id FROM swarms WHERE status='paused' AND COALESCE(paused_at,updated_at) BETWEEN 1 AND ?", ts - 86_400_000)) await sp.stopSwarm(r.id, "auto_archived_24h", false, true)
    for (const [s, resetAt] of [...state.stage2ResetAt]) if (mono - resetAt >= intTimeoutMs) {
      state.stage2ResetAt.delete(s); state.busy.delete(s)
      const gen = state.stage2Gen.get(s) ?? 1; putBounded(state.selfInterrupt, s, { at: mono, gen }, 256)
      const b = deps.getBinding(s); db.recordDiag("INTERRUPT_TIMEOUT", "watchdog", b?.swarmId, b?.role === ROLE_WORKER ? b.name : undefined)
    }
    for (const [s, started] of [...state.busy]) if (mono - started >= ghostMs) {
      state.busy.delete(s); const b = deps.getBinding(s); db.recordDiag("BUSY_EXPIRED", "watchdog", b?.swarmId, b?.role === ROLE_WORKER ? b.name : undefined)
    }
    for (const row of db.all("SELECT * FROM swarms WHERE status='active'")) {
      const id = row.id; if (jumpMs > 0) db.shiftClock(id, jumpMs, ts)
      const sw = db.getSwarm(id); if (!sw) continue; const cs = sw.coordinatorSessionId
      if (await isSessionHalted(cs)) { await pause(id, undefined, "halted"); continue }
      pruneExpiredLeases(deps.store, id, ts); await checkBudget(id); if (!db.getActiveSwarm(id)) continue
      await ctx.hooks.evaluateBarriers(id); await ctx.hooks.pumpScheduler(id); const w0 = db.listWorkers(id)
      if (!w0.length && !db.listOpenBarriers(id).length && !db.inFlight(cs) && ts - Math.max(sw.createdAt, sw.updatedAt) >= Math.max(120_000, d0)) { await sp.stopSwarm(id, "idle_empty"); continue }
      for (const w of w0) {
        const s1 = w.sessionId, nc = w.nudgeCount, waitT = nc > 0 ? Math.min(d0, 90_000) : d0
        if (w.state === "waiting" && w.dirty && !db.inFlight(s1)) { await ctx.hooks.scheduleWake(id, w.name); continue }
        const k = bKey(id, w.name)
        if (state.pendingPrompts.get(k)?.length) continue
        if (w.state !== "working" || ts - w.lastActivityAt < waitT) continue
        if (nc === 0) {
          try { await ctx.hooks.sendSessionText(s1, `[SWARM] Idle ${Math.round((ts - w.lastActivityAt) / 1000)}s; report/[blocker].`, "steer", false); db.updateWorker(id, w.name, "nudge_count=1,last_activity_at=?", ts); continue }
          catch (e) { db.recordSendErr("watchdog", id, w.name, e) }
        } else if (nc === 1) {
          const gen = (state.stage2Gen.get(s1) ?? 0) + 1; putBounded(state.stage2Gen, s1, gen, 256)
          putBounded(state.selfInterrupt, s1, { at: mono, gen }, 256); putBounded(state.stage2ResetAt, s1, mono, 256)
          state.streamReset.add(k); db.updateWorker(id, w.name, "state='waiting',dirty=1,nudge_count=2,wait_since=MAX(wait_since,last_read_seq),last_activity_at=?", ts); db.emitRoster(id)
          const hasInt = typeof db.getCtxSession(s1)?.interrupt === "function"
          if (!hasInt) { state.stage2ResetAt.delete(s1); state.busy.delete(s1) }
          else try { await db.getCtxSession(s1)!.interrupt!({ sessionID: s1, resume: false }) } catch { state.stage2ResetAt.delete(s1); state.busy.delete(s1) }
          continue
        }
        if (!state.stalled.has(k)) { state.stalled.add(k); await db.interruptSession(s1); await pauseWorkerAndNotify(id, sw, w, "paused", "stalled", "stalled", (r) => `${w.name} stalled (nudges=${nc}${r})`) }
      }
      const w1 = db.listWorkers(id), { working, waiting, paused, queued } = db.countStates(w1), dk = `${id}:deadlock`
      if (working > 0) { state.idleSince.delete(id); continue }; if (!(waiting + paused + queued)) continue
      if (paused > 0 && w1.some(isRecoverablePause)) {
        state.idleSince.delete(id)
        if (!db.inFlight(cs) && w1.some((w) => w.state === "paused" && w.pauseReason === "network_offline" && !state.sseIsolated.has(bKey(id, w.name)))) await pause(id, undefined, "network_offline")
        continue
      }
      const oldBar = db.count("SELECT COUNT(*) FROM barriers WHERE swarm_id=? AND status='open' AND created_at<=?", id, ts - d0) > 0
      const noBar = !oldBar && !db.inFlight(cs) && (!!db.getCoordPark(id) || waiting > 0 || paused > 0 || queued > 0)
      if (!noBar) state.idleSince.delete(id); else if (!state.idleSince.has(id)) putBounded(state.idleSince, id, ts, 256)
      if (!state.stalled.has(dk) && (oldBar || (noBar && ts - state.idleSince.get(id)! >= d0))) {
        let diag: string | null = null
        for (const br of db.listOpenBarriers(id)) if (db.hasBarrierCycle(id, br.waiter, br.waitFor)) { diag = `[stall] wait_for cycle: ${br.waiter}->[${br.waitFor.join(",")}]`; break }
        const msgQ = (where: string, ...args: unknown[]) => db.get(`SELECT seq,sender,kind FROM messages WHERE swarm_id=? AND sender!=? AND ${where} ORDER BY seq DESC LIMIT 1`, id, ROLE_COORD, ...args)
        if (!diag) { const u = msgQ("seq>?", sw.coordReadSeq ?? 0); if (u) diag = `[stall] unread coord #${u.seq} (${u.sender} ${u.kind})` }
        if (!diag) for (const w of w1) if (w.state === "waiting" || w.state === "paused") {
          const ks = mentionKeysFor(w.name, false), ph = ks.map(() => "?").join(",")
          const sql = `SELECT m.seq FROM messages m JOIN message_mentions mm ON mm.swarm_id=m.swarm_id AND mm.seq=m.seq ` +
            `WHERE m.swarm_id=? AND m.sender!=? AND m.seq>? AND mm.target IN (${ph}) ORDER BY m.seq DESC LIMIT 1`
          const u = db.get(sql, id, w.name, w.lastReadSeq, ...ks)
          if (!u) continue; const rk = `${id}:${w.name}:${u.seq}`
          if (w.state === "waiting" && !state.rePinged.has(rk)) { state.rePinged.add(rk); await ctx.hooks.scheduleWake(id, w.name, `re-ping #${u.seq}`); diag = ""; break }
          diag = `[stall] unanswered @${w.name} #${u.seq} (${w.state}${w.pauseReason ? `:${w.pauseReason}` : ""}); /swarm model ${w.name}`; break
        }
        if (diag === null) { const u = msgQ("kind IN ('done','post') AND mentions_json='[]'"); diag = u ? `[stall] unaddressed #${u.seq} (${u.sender} ${u.kind})` : `[stall] deadlock (${waiting}w/${paused}p${oldBar ? "/br" : ""})` }
        if (diag) { state.stalled.add(dk); db.recordDiag("STALL_DETECTED", "watchdog", id); db.pushBlocker(id, diag); await ctx.hooks.scheduleWake(id, ROLE_COORD, diag, { force: true }) }
      }
    }
  }
  return { pauseWorkerAndNotify, pause, resume, checkBudget, setPlan, applyControl, noteActivity, onEvent, tickWatchdog }
}
export type Watchdog = ReturnType<typeof createWatchdog>
