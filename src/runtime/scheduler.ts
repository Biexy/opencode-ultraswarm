import { formatBoardFrame, formatWakeupDelta } from "../charter.ts"
import { expandPoolTargets, inferMessageKind, mentionKeysFor, parseMentions } from "../mentions.ts"
import { isSessionHalted } from "../policy.ts"
import type { MessageKind, WorkerRecord } from "../types.ts"
import type { DbHelpers } from "./db.ts"
import { fitVariant, type Failover } from "./failover.ts"
import type { Spawner } from "./spawner.ts"
import {
  bKey, clamp, cleanObj, dfsMap, genId, isLive, isNum, isQueued, makeBarrierBroken,
  normWorker, PARKED_HINT, putBounded, ROLE_COORD, type RuntimeCtx, type WaitInput, type WaitResult, type WakeOpts,
} from "./types.ts"

export function createScheduler(ctx: RuntimeCtx, db: DbHelpers, fo: Failover, sp: Spawner) {
  const { deps, state } = ctx

  const isParkedTurn = (sid: string) => (state.waitStrikes.get(sid) ?? 0) >= 1
  const sendSessionText = async (sid: string, text: string, delivery: "queue" | "steer", resume = true) => {
    const ses = db.getCtxSession(sid), key = ses?.synthetic ? "synthetic" : ses?.prompt ? "prompt" : ""
    if (!key) throw new Error("no send")
    const stamp = db.mono()
    if (resume) putBounded(state.pendingAutoResume, sid, stamp, 256)
    try { await (ses as Record<string, any>)[key]({ sessionID: sid, text, resume, delivery, metadata: { ultraswarmInternal: true } }) }
    catch (e) { if (resume && state.pendingAutoResume.get(sid) === stamp) state.pendingAutoResume.delete(sid); throw e }
  }
  const canWakeCoord = (id: string, cs: string) => !db.inFlight(cs) && !fo.isCoordExhausted(cs) && !state.coordDeferred.has(id)
  const deferCoordWake = (id: string, cw?: { dirty: boolean }, force?: boolean) => { if (cw) cw.dirty = true; else if (force) { state.coordDirty.add(id) } }

  const scheduleWake = async (id: string, name: string, note?: string, opts?: WakeOpts): Promise<boolean> => {
    const meta = db.getSwarmMeta(id), sw = meta?.swarm, isC = name === ROLE_COORD
    if (!sw || (sw.status !== "active" && !(opts?.allowPaused && isC && sw.status === "paused"))) return false
    const w = isC ? null : db.getWorker(id, name), cw = isC ? db.getCoordPark(id) : undefined
    if (isC ? (!cw && !opts?.force) : (!w || (w.state !== "waiting" && w.state !== "working"))) return false
    const cs = sw.coordinatorSessionId, sid = isC ? cs : w!.sessionId
    if (db.inFlight(sid) || (!isC && w!.state !== "waiting")) {
      if (isC) deferCoordWake(id, cw, opts?.force); else db.updateWorker(id, name, "dirty=1"); return false
    }
    state.waking.add(sid); const gen = state.turnGen.get(sid) ?? 0
    try {
      if (await isSessionHalted(cs)) return false
      const since = isC ? (cw ? cw.since : meta!.coordRead) : w!.waitSince
      const posts = db.unreadMsgs(id, name, since, isC ? (cw ? cw.mentionsOnly : true) : w!.mentionsOnly)
      const k = bKey(id, name), hadReset = !isC && state.streamReset.has(k)
      const effNote = note ?? (hadReset ? "stream reset; continue or post [blocker]" : undefined)
      if (!posts.length && !effNote) return false
      const delta = formatWakeupDelta({ headSeq: db.headSeq(id), state: sw.status, budgetPct: db.budgetPct(sw), posts, note: effNote })
      if (isC) {
        if (cw) cw.dirty = false; state.coordDirty.delete(id); state.coordWaits.delete(id); state.lastPark.delete(id)
        state.waitStrikes.delete(cs); db.clearParkRow(id)
      } else db.updateWorker(id, name, "state='working',dirty=0,last_activity_at=?", db.now())
      db.markBusy(sid); await sendSessionText(sid, delta.text, "queue")
      if (hadReset) state.streamReset.delete(k)
      const maxSeq = delta.deliveredMaxSeq > 0 ? delta.deliveredMaxSeq : since
      if (isC) db.advanceCoordRead(id, maxSeq); else { if (maxSeq > 0) db.updateWorker(id, name, "last_read_seq=MAX(last_read_seq,?)", maxSeq); state.idleSince.delete(id) }
      return true
    } catch (e) {
      db.recordSendErr("wake", id, isC ? undefined : name, e)
      if ((state.turnGen.get(sid) ?? 0) === gen) { state.busy.delete(sid); if (!isC) db.updateWorker(id, name, "state='waiting',dirty=1") }
      if (isC) deferCoordWake(id, cw, opts?.force); return false
    } finally { state.waking.delete(sid) }
  }
  const evaluateBarriers = async (id: string) => {
    const fired: string[] = [], woke = new Set<string>()
    for (const br of db.listOpenBarriers(id)) {
      const who = br.notify ?? br.waiter
      const outcome = db.tx(() => {
        if (db.get("SELECT status FROM barriers WHERE id=?", br.id)?.status !== "open") return null
        const st0 = db.barrierStatus(id, br.waitFor, br.afterSeq ?? 0, br.waiter)
        if (!st0.failed.length && st0.done.length !== br.waitFor.length) return null
        const broken = st0.failed.length > 0
        if (broken) db.cancelBarriers("id=?", br.id); else db.run("UPDATE barriers SET status='fired',fired_at=? WHERE id=?", db.now(), br.id)
        const note = JSON.stringify(broken ? makeBarrierBroken(st0, br.id) : { barrier_met: true, barrier: br.id, done: br.waitFor })
        db.pushSystem(id, `@${who} ${note}`, [who], broken ? "blocker" : "system"); return { blocker: st0.blocker, note }
      })
      if (!outcome) continue; fired.push(br.id)
      const sw = db.getSwarm(id)
      if (!(who === ROLE_COORD && ((outcome.blocker && sw && fo.isCoordExhausted(sw.coordinatorSessionId) && !fo.nextFallback(null)) || state.coordDeferred.has(id))) && await scheduleWake(id, who, outcome.note, { force: true }))
        woke.add(who)
    }
    return { fired, woke }
  }
  const blockerEscalation = async (id: string, text: string, skipCoord = false) => {
    db.pushBlocker(id, text); const br = await evaluateBarriers(id), sw = db.getActiveSwarm(id)
    if (!skipCoord && !br.woke.has(ROLE_COORD) && sw && canWakeCoord(id, sw.coordinatorSessionId)) await scheduleWake(id, ROLE_COORD, text, { force: true })
  }
  const finishDeferredPause = async (id: string) => {
    const rsn = state.coordDeferred.get(id)
    if (rsn && !db.countStates(db.listWorkers(id)).working) { state.coordDeferred.delete(id); await ctx.hooks.pause(id, undefined, rsn) }
  }
  const onTurnEnd = (sid: string) => {
    state.waitStrikes.delete(sid); const b = deps.getBinding(sid); if (!b || b.role !== ROLE_COORD) return
    const meta = db.getSwarmMeta(b.swarmId); if (!meta || meta.swarm.status !== "active" || db.inFlight(sid) || state.coordWaits.has(b.swarmId)) return
    if (db.get("SELECT 1 FROM barriers WHERE swarm_id=? AND waiter=? AND status='parked' LIMIT 1", b.swarmId, ROLE_COORD)) return
    const id = b.swarmId
    if (db.hasBarrier(id, ROLE_COORD) || db.listWorkers(id).some((w) => w.state === "working" || w.state === "waiting" || w.state === "queued")) {
      const lp = state.lastPark.get(id); db.parkCoord(id, Math.max(meta.coordRead, lp?.since ?? 0), lp?.mentionsOnly ?? true)
    }
  }
  const drainCoord = async (id: string, sid: string, fallbackPump = false) => {
    const cw = state.coordWaits.get(id)
    if (!fo.isCoordExhausted(sid) && !state.coordDeferred.has(id)) {
      const wd = state.coordDirty.delete(id)
      if (cw?.dirty) { await scheduleWake(id, ROLE_COORD); return }
      if (wd) { await scheduleWake(id, ROLE_COORD, undefined, { force: true }); return }
    }
    if (fallbackPump) await pumpScheduler(id); else onTurnEnd(sid)
  }
  const pumpScheduler = async (id: string): Promise<void> => {
    if (state.pumping.has(id)) { state.pumpRerun.add(id); return }
    const sw = db.getActiveSwarm(id); if (!sw || await isSessionHalted(sw.coordinatorSessionId)) return
    state.pumping.add(id)
    try {
      const cs = sw.coordinatorSessionId
      if ((state.coordDirty.has(id) || state.coordWaits.get(id)?.dirty) && canWakeCoord(id, cs)) await scheduleWake(id, ROLE_COORD, undefined, { force: true })
      const ws = db.listWorkers(id), mc = db.maxConc(), failed = new Set<string>(), byName = new Map(ws.map((w) => [w.name, w])), done = db.doneSet(id)
      let workCount = db.countStates(ws).working, launched = 0
      const isMet = (x: string) => { const w = byName.get(x); return done.has(x) || !!(w && w.mergedAt != null) }
      for (const w of ws) if (w.state === "waiting" && w.dirty && !db.inFlight(w.sessionId) && workCount < mc) {
        if (w.model && fo.isExhausted(w.model)) continue
        if (await scheduleWake(id, w.name)) workCount++
      }
      for (const w of ws) if (w.state === "queued" && w.deps?.length) {
        const fd = w.deps.find((x) => failed.has(x) || (!isMet(x) && db.depFailed(id, x, byName.get(x)))); if (!fd) continue
        failed.add(w.name); const k = bKey(id, w.name); state.queuedSpecs.delete(k); db.clearQueueSpec(id, w.name)
        db.pauseWorkerRow(id, w.name, "stopped", "dependency_failed", ",dirty=0"); db.emitRoster(id); await blockerEscalation(id, `${w.name} dependency_failed: ${fd}`)
      }
      let act = db.listLeases(id)
      for (const w of ws) {
        if (w.state !== "queued" || failed.has(w.name)) continue; if (workCount >= mc) break
        if (w.deps?.length && !w.deps.every(isMet)) continue
        const k = bKey(id, w.name); let spec = state.queuedSpecs.get(k)
        if (!spec) {
          const loaded = db.loadQueueSpec(id, w.name, sw.repoRoot)
          if (!loaded.ok) {
            db.clearQueueSpec(id, w.name); db.pauseWorkerRow(id, w.name, "paused", "restarted", ",dirty=0")
            db.recordDiag("QUEUE_SPEC_CORRUPT", "pump", id, w.name); db.emitRoster(id); await evaluateBarriers(id); continue
          }
          spec = loaded.spec; state.queuedSpecs.set(k, spec)
        }
        let mr = spec.model
        if (mr && fo.isExhausted(`${mr.providerID}/${mr.id}`)) {
          const alt = fo.nextFallback(`${mr.providerID}/${mr.id}`); if (!alt) continue
          mr = fitVariant(mr, alt.ref, await fo.getVariants(spec.callerSessionId, alt.key)); spec.model = mr; spec.fallbackIndex = alt.idx + 1
        }
        const filteredAct = spec.leaseMode !== "write" && w.deps?.length ? (() => { const dA = dfsMap(db.depAdj(ws), w.deps!); return act.filter((l) => !(dA.has(l.worker) && isMet(l.worker))) })() : act
        if (sp.leasesOverlap(spec.leases, spec.readLeases, spec.leaseMode === "write", filteredAct, sw.repoRoot)) continue
        const waitMs = 200 - (db.mono() - (state.lastLaunchAt.get(id) ?? 0))
        if (launched++ > 0 && (state.lastLaunchAt.get(id) ?? 0) > 0 && waitMs > 0) {
          if (!state.pumpTimers.has(id)) { const tm = setTimeout(() => { state.pumpTimers.delete(id); void pumpScheduler(id) }, Math.ceil(waitMs)); tm.unref?.(); state.pumpTimers.set(id, tm) }
          break
        }
        try {
          const liveSw = db.getActiveSwarm(id); if (!liveSw) break
          await sp.launchWorker(id, liveSw, w.name, spec, true)
          state.queuedSpecs.delete(k); act = db.listLeases(id); workCount++; db.emitRoster(id)
        } catch (e) {
          state.queuedSpecs.delete(k); db.clearQueueSpec(id, w.name); db.pauseWorkerRow(id, w.name, "stopped", "failed", ",dirty=0")
          state.pumpRerun.add(id); db.emitRoster(id); await blockerEscalation(id, `${w.name} launch failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    } catch (e) { state.counters.pump_err++; db.recordDiag("PUMP_ERR", "pump", id, undefined, e) }
    finally { state.pumping.delete(id); if (state.pumpRerun.delete(id)) queueMicrotask(() => { void pumpScheduler(id) }) }
  }
  const post = async (sid: string, input: { text: string; kind?: MessageKind; replyTo?: number | null }) => {
    const { name: sender, role, swarmId: id } = db.requireBinding(sid), isC = role === ROLE_COORD, ts = db.now()
    const liveNames = db.listWorkers(id).filter(isLive).map((w) => w.name)
    const rawMentions = parseMentions(input.text, { allowAll: true }), strippedAll = !isC && rawMentions.includes("all")
    const mentions = expandPoolTargets(isC ? rawMentions : rawMentions.filter((x) => x !== "all"), liveNames), mSet = new Set(mentions)
    const kind = inferMessageKind(input.text, input.kind), message = db.postMsg(id, sender, kind, mentions, input.text, input.replyTo ?? null, sid)
    state.polls.delete(sid); db.clearDeadlock(id)
    if (isC) { db.advanceCoordRead(id, message.seq, true); state.waitStrikes.delete(sid); state.coordWaits.delete(id); db.clearParkRow(id) }
    else {
      state.waitStrikes.delete(sid); db.updateWorker(id, sender, "last_activity_at=?,last_read_seq=MAX(last_read_seq,?)", ts, message.seq)
      db.clearPauseFlags(id, sender, 2); if (kind === "done") db.releaseLeases(id, sender, "done"); else db.heartbeat(id, sender, ts)
    }
    const { fired, woke: wokeSet } = await evaluateBarriers(id), woke = [...wokeSet], queued: string[] = []
    const ws = db.listWorkers(id), meta = db.getSwarmMeta(id), sw = meta?.swarm, active = sw?.status === "active"
    const known = new Set([ROLE_COORD, ...(isC ? ["all"] : [])]); for (const w of ws) for (const k of mentionKeysFor(w.name, false)) known.add(k)
    const unknown = mentions.filter((y) => !known.has(y)), mc = db.maxConc(), hasAll = mSet.has("all"), isBlk = kind === "blocker"
    let revived = false, workCount = db.countStates(ws).working
    const canRevive = (w: WorkerRecord) => w.state === "paused"
      ? w.pauseReason === "network_offline" || w.pauseReason === "restarted"
      : w.state === "stopped" && w.pauseReason !== "deleted" && w.pauseReason !== "dependency_failed"
    for (const w0 of ws) {
      if (w0.name === sender || wokeSet.has(w0.name)) continue; const w = db.getWorker(id, w0.name); if (!w || !isLive(w) || isQueued(w)) continue
      const hit = mentionKeysFor(w.name, false).some((y) => mSet.has(y))
      if (w.state !== "waiting" && w.state !== "working") {
        if (active && hit && !db.inFlight(w.sessionId) && canRevive(w) && db.reviveWorkerRow(id, w.name, ts)) {
          revived = true; if (workCount < mc && await scheduleWake(id, w.name)) { woke.push(w.name); workCount++ } else db.updateWorker(id, w.name, "dirty=1")
        }
        continue
      }
      if (!isBlk && db.hasBarrier(id, w.name)) continue
      if (!w.mentionsOnly || hit || hasAll) {
        if (hasAll && !hit && !isBlk && w.state === "waiting" && workCount >= mc) { db.updateWorker(id, w.name, "dirty=1"); queued.push(w.name) }
        else if (await scheduleWake(id, w.name)) { woke.push(w.name); if (w.state === "waiting") workCount++ }
        else if (w.state === "working" || db.inFlight(w.sessionId)) queued.push(w.name)
      }
    }
    if (revived) db.emitRoster(id)
    const coordBlocked = !isC && !wokeSet.has(ROLE_COORD) && db.hasBarrier(id, ROLE_COORD), cs = sw?.coordinatorSessionId ?? ""
    const toCoord = !mentions.length || mSet.has(ROLE_COORD) || mSet.has("all")
    let cw = db.getCoordPark(id); if (!cw && coordBlocked) { cw = { since: meta?.coordRead ?? 0, mentionsOnly: true, dirty: false }; putBounded(state.coordWaits, id, cw, 256) }
    const coordWakeOk = !isC && !wokeSet.has(ROLE_COORD) && !fo.isCoordExhausted(cs) && !state.coordDeferred.has(id)
    if (coordWakeOk && ((isBlk && toCoord) || (!coordBlocked && (!cw ? mSet.has(ROLE_COORD) : (!cw.mentionsOnly || mSet.has(ROLE_COORD)))))) {
      const note = isBlk && !mentions.length ? formatBoardFrame(message) : undefined; if (note && cw) cw.mentionsOnly = false
      if (cw) { if (await scheduleWake(id, ROLE_COORD, note)) woke.push(ROLE_COORD); else if (cs && db.inFlight(cs)) queued.push(ROLE_COORD) }
      else if (cs && db.inFlight(cs)) { state.coordDirty.add(id); queued.push(ROLE_COORD) }
      else if (await scheduleWake(id, ROLE_COORD, note, { force: true })) woke.push(ROLE_COORD)
    }
    if (kind === "done" && active) await pumpScheduler(id)
    const hint = unknown.length ? `Unknown @${unknown.slice(0, 2).join(",")}; check swarm({action:"status"}) names.`
      : strippedAll ? "@all is coordinator-only; tag specific @<worker> instead."
      : woke.length || queued.length || fired.length ? undefined
      : mentions.length ? "Target busy/paused; message queued, call swarm_wait."
      : !isC && kind === "done" ? "No one woken; post again tagging @<peer> or @coordinator."
      : kind === "post" && ws.some((w) => w.state === "waiting") ? "No @mention; tag @<name> to wake a waiting worker." : undefined
    db.emitUi("board.post", message)
    return cleanObj({ message, woke, barriersFired: fired, queued: queued.length ? queued : undefined, unknown_mentions: unknown.length ? unknown : undefined, stripped_all: strippedAll || undefined, hint })
  }
  const wait = (sid: string, input: WaitInput): WaitResult => {
    const { swarmId: id, name, role } = db.requireBinding(sid), meta = db.getSwarmMeta(id); if (!meta) throw new Error("no active swarm")
    state.polls.delete(sid); const head = meta.head, isC = role === ROLE_COORD, mentionsOnly = input.mentionsOnly !== false
    const cursor = isC ? meta.coordRead : (db.getWorker(id, name)?.lastReadSeq ?? 0), hasSince = isNum(input.since)
    const wf0 = input.waitFor === "all" ? ["all"] : input.waitFor
    const sinceHint = (v: number) => (!hasSince && !wf0?.length && head > 0 ? `Pass since=${v}.` : undefined)
    let qSince = clamp(hasSince ? input.since! : cursor, head), afterSeq: number | undefined, waitingOn: string[] | undefined
    const makeRes = (z: Partial<WaitResult>): WaitResult => cleanObj({ parked: false, since: qSince, head, nextSince: head, ...z })
    if (wf0?.length) {
      const ws = db.listWorkers(id), isAll = wf0.length === 1 && normWorker(wf0[0]) === "all"
      const targets = isAll ? ws.filter((w) => isLive(w) && w.name !== name).map((w) => w.name) : expandPoolTargets(wf0.map(normWorker), ws.map((w) => w.name))
      const known = new Set(ws.map((w) => w.name)), unknown = targets.filter((t) => !known.has(t))
      if (!targets.length || unknown.length) return makeRes({
        ok: false, error: unknown.length ? `unknown wait_for: ${unknown.join(",")}` : "wait_for empty",
        hint: unknown.length ? 'Call swarm({action:"status"}) or use wait_for:"all".' : 'Spawn workers via swarm({action:"add",...}) before waiting.',
      })
      if (db.hasBarrierCycle(id, name, targets)) return makeRes({ ok: false, nextSince: qSince, error: "wait_for cycle", hint: "Omit cyclic targets or use swarm_wait({since})." })
      const dSeqs = targets.map((t) => db.lastDispatchSeq(id, t, name)).filter((v) => v > 0), dMin = dSeqs.length ? Math.min(...dSeqs) : 0
      afterSeq = dMin > 0 ? Math.min(head, dMin) : cursor; if (!hasSince) qSince = clamp(cursor > 0 ? cursor : afterSeq, head)
      const c = afterSeq, imm = db.tx((): WaitResult | null => {
        const s0 = db.barrierStatus(id, targets, c, name); if (s0.failed.length) return makeRes({ nextSince: qSince, after_seq: c, ...makeBarrierBroken(s0) })
        if (s0.done.length === targets.length) return makeRes({ nextSince: qSince, after_seq: c, barrier_met: true, done: s0.done, hint: sinceHint(head) })
        waitingOn = s0.pending; db.cancelWaiterBarriers(id, name)
        db.upsertBarrier(genId("br"), id, name, JSON.stringify(targets), name, "open", c); return null
      })
      if (imm) return imm
    } else {
      const msgs = db.unreadMsgs(id, name, qSince, mentionsOnly)
      if (msgs.length) {
        const last = msgs[msgs.length - 1].seq
        if (isC) db.advanceCoordRead(id, last); else db.updateWorker(id, name, "last_read_seq=MAX(last_read_seq,?)", last)
        return makeRes({ nextSince: last, messages: msgs, hint: sinceHint(last) })
      }
    }
    if (isC) db.parkCoord(id, qSince, mentionsOnly); else db.updateWorker(id, name, "state='waiting',wait_since=?,mentions_only=?,dirty=0", qSince, mentionsOnly ? 1 : 0)
    const strike = (state.waitStrikes.get(sid) ?? 0) + 1; putBounded(state.waitStrikes, sid, strike, 256); db.emitRoster(id)
    if (strike >= 2) {
      if (strike >= 3) { putBounded(state.selfInterrupt, sid, { at: db.mono(), gen: state.stage2Gen.get(sid) ?? 0 }, 256); void db.interruptSession(sid) }
      return makeRes({ ok: false, parked: true, after_seq: afterSeq, waiting_on: waitingOn, error: "STOP_TURN_NOW", hint: strike >= 3 ? "Interrupted spin." : PARKED_HINT })
    }
    return makeRes({ parked: true, after_seq: afterSeq, waiting_on: waitingOn, hint: PARKED_HINT })
  }
  return { isParkedTurn, sendSessionText, canWakeCoord, scheduleWake, evaluateBarriers, blockerEscalation, finishDeferredPause, onTurnEnd, drainCoord, pumpScheduler, post, wait }
}
export type Scheduler = ReturnType<typeof createScheduler>
