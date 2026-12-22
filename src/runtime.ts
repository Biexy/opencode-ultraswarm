import { path } from "./security.ts"
import { createContextHelpers } from "./runtime/context.ts"
import { createDbHelpers } from "./runtime/db.ts"
import { classifyProviderError, createFailover, fetchModelRows, parseModelSpec } from "./runtime/failover.ts"
import { createMergeHelpers, derivePlanView } from "./runtime/merge.ts"
import { createScheduler } from "./runtime/scheduler.ts"
import { createSpawner } from "./runtime/spawner.ts"
import {
  bKey, cleanObj, clearAllPrompts, createRuntimeState, genId, normWorker, ROLE_COORD, toSec,
  type AddWorkersInput, type ProviderErrorInfo, type ProviderErrorKind,
  type RuntimeCtx, type RuntimeDeps, type RuntimeHooks, type WaitInput, type WaitResult,
} from "./runtime/types.ts"
import { createWatchdog } from "./runtime/watchdog.ts"
import type { SwarmRecord } from "./types.ts"

export function createRuntime(deps: RuntimeDeps) {
  const state = createRuntimeState(deps)
  const ctx = { deps, state, hooks: {} as RuntimeHooks } as RuntimeCtx
  const db = createDbHelpers(ctx)
  const fo = createFailover(ctx, db)
  const cx = createContextHelpers(ctx, db)
  const sp = createSpawner(ctx, db, fo)
  const sch = createScheduler(ctx, db, fo, sp)
  const mg = createMergeHelpers(ctx, db)
  const wd = createWatchdog(ctx, db, fo, sp, mg)

  Object.assign(ctx.hooks, {
    evaluateBarriers: sch.evaluateBarriers, scheduleWake: sch.scheduleWake, pumpScheduler: sch.pumpScheduler,
    drainCoord: sch.drainCoord, onTurnEnd: sch.onTurnEnd, blockerEscalation: sch.blockerEscalation,
    finishDeferredPause: sch.finishDeferredPause, pause: wd.pause, resume: wd.resume, stopSwarm: sp.stopSwarm,
    killWorker: sp.killWorker, killAll: sp.killAll, rollbackWorker: sp.rollbackWorker, checkBudget: wd.checkBudget,
    armOfflineProbe: fo.armOfflineProbe, saveCheckpoint: mg.saveCheckpoint, salvageWorktreeSafe: mg.salvageWorktreeSafe,
    worktreeCheck: mg.worktreeCheck, pauseWorkerAndNotify: wd.pauseWorkerAndNotify, switchModel: sp.switchModel,
    sendSessionText: sch.sendSessionText,
  })

  return {
    getSwarm: db.getSwarm,
    getSwarmBySession: (sid: string) => { const b = deps.getBinding(sid); return b ? db.getSwarm(b.swarmId) : null },
    getWorker: db.getWorker, listWorkers: db.listWorkers, headSeq: db.headSeq, budgetPct: db.budgetPct,
    noteCompaction: cx.noteCompaction, isPollingRead: (sid: string) => (state.polls.get(sid)?.count ?? 0) >= 3,
    isParkedTurn: sch.isParkedTurn, getStatus: mg.getStatus,
    isCoordinatorParked: (sid: string) => db.exists("FROM swarms s JOIN barriers b ON b.swarm_id=s.id WHERE s.coordinator_session_id=? AND s.status='active' AND b.waiter='coordinator' AND b.status='parked'", sid),
    isWorkerSession: (sid: string) => {
      const b = deps.getBinding(sid)
      return b ? b.role === "worker" : db.exists("FROM workers w JOIN swarms s ON s.id=w.swarm_id WHERE w.session_id=? AND s.status IN ('active','paused') AND w.state!='killed'", sid)
    },
    getWorktreePath: (sid: string) => deps.getBinding(sid)?.worktreePath ?? db.get("SELECT worktree_path FROM workers WHERE session_id=? LIMIT 1", sid)?.worktree_path ?? null,
    haltSession: async (sid: string) => {
      const b = deps.getBinding(sid), row = !b ? db.get("SELECT * FROM swarms WHERE coordinator_session_id=? AND status='active' LIMIT 1", sid) : null
      const sw = b ? db.getSwarm(b.swarmId) : row ? db.getSwarm(String(row.id)) : null
      return sw && sw.status === "active" ? (db.recordDiag("POLICY_HALT", "halt", sw.id), (await wd.pause(sw.id, undefined, "halted")).ok) : false
    },
    syncModelFromContext: fo.syncModelFromContext, onTurnEnd: sch.onTurnEnd, noteActivity: wd.noteActivity,
    checkStartPolicy: async (sid: string) => { const e = await sp.checkStartPolicy(sid); if (e) { db.recordDiag(e[0], "start"); throw new Error(e[1]) } },
    setTitle: (id: string, title: string) => { db.updateSwarm(id, "title=?", db.redactText(title, db.getSwarm(id)?.coordinatorSessionId).slice(0, 120)); const sw = db.getSwarm(id); if (sw) db.emitSwarmUpdated(sw); return sw },
    setPlan: wd.setPlan, derivePlanView: (sid: string) => { const sw = db.resolveSwarm(sid); return sw ? derivePlanView(db, sw, db.listWorkers(sw.id)) : [] },
    pumpScheduler: sch.pumpScheduler, respawnWorker: sp.respawnWorker, getWorkerDiff: mg.getWorkerDiff,
    getSpoolMessage: mg.getSpoolMessage, applyControl: wd.applyControl, scheduleWake: sch.scheduleWake,
    killWorker: sp.killWorker, killAll: sp.killAll, rollbackWorker: sp.rollbackWorker, stopSwarm: sp.stopSwarm,
    pause: wd.pause, resume: wd.resume, merge: mg.merge, mergeWorker: mg.merge, saveCheckpoint: mg.saveCheckpoint,
    listCheckpoints: mg.listCheckpoints, restoreCheckpoint: mg.restoreCheckpoint, noteCoordModelSwitch: fo.noteCoordModelSwitch,
    pendingTargets: (id: string, ts: readonly string[], after = 0) => db.barrierStatus(id, ts, after).pending,
    noteBoardRead: cx.noteBoardRead, buildContextDelta: cx.buildContextDelta, getLatestSwarmStatus: mg.getLatestSwarmStatus,
    getDiagSnapshot: () => {
      const ts = db.now(), mono = db.mono(), breakers: Array<{ key: string; kind: string; ttl_s: number; code: string }> = []
      for (const [key, e] of [...state.exhausted]) if (mono >= e.monoUntil) state.exhausted.delete(key); else breakers.push({ key, kind: e.kind, ttl_s: toSec(e.until, ts), code: e.code })
      return { counters: { ...state.counters }, lastErrors: state.diagRing.map(({ ts: t0, ...r }) => ({ age_s: Math.max(0, Math.round((ts - (t0 ?? ts)) / 1000)), ...r })), breakers, busy: state.busy.size }
    },
    listModels: fo.listModels,
    startSwarm: (input: { coordinatorSessionId: string; repoRoot: string; title?: string; maxMinutes?: number; maxTokens?: number; maxCostUsd?: number }) => {
      const cs = input.coordinatorSessionId, pPol = sp.checkStartPolicy(cs), prev = db.get("SELECT * FROM swarms WHERE coordinator_session_id=? AND status IN ('active','paused')", cs)
      const bind = (sw: SwarmRecord) => { deps.bindSession(sw.coordinatorSessionId, { swarmId: sw.id, role: ROLE_COORD, name: ROLE_COORD, repoRoot: sw.repoRoot, worktreePath: null }); return sw }
      if (prev) return bind(db.getSwarm(String(prev.id))!)
      const ts = db.now(), id = genId("sw"), cb = deps.config.budget
      db.insertInto("INTO swarms", "id,title,repo_root,coordinator_session_id,created_at,updated_at,max_minutes,max_tokens,max_cost_usd",
        id, db.redactText(input.title ?? "", cs).slice(0, 120), path.resolve(input.repoRoot), cs, ts, ts, input.maxMinutes ?? cb.max_minutes, input.maxTokens ?? cb.max_tokens, input.maxCostUsd ?? cb.max_cost_usd ?? null)
      const sw = bind(db.getSwarm(id)!); db.notifySwarmsChanged(); db.emitSwarmUpdated(sw)
      if (pPol) void pPol.then((e) => { if (e) { db.recordDiag(e[0], "start", id); return wd.pause(id, undefined, "halted") } }).catch(() => {})
      return sw
    },
    addWorkers: sp.addWorkers, post: sch.post, wait: sch.wait,
    steer: async (id: string, name: string, text: string) => {
      const w = db.getWorker(id, normWorker(name)); if (!w || w.state === "killed" || w.state === "queued") return false
      db.cancelWaiterBarriers(id, w.name); db.pushSystem(id, `@${w.name} [steer] ${text}`, [w.name])
      try { await sch.sendSessionText(w.sessionId, `[SWARM STEER] ${text}`, "steer", !(w.state === "paused" && w.pauseReason === "manual")); return true }
      catch (e) { db.recordSendErr("steer", id, w.name, e); return false }
    },
    switchModel: sp.switchModel, onRetry: fo.onRetry, onEvent: wd.onEvent, tickWatchdog: wd.tickWatchdog,
    dispose: () => {
      if (state.probeTimer) { clearTimeout(state.probeTimer); state.probeTimer = null }
      for (const t of state.pumpTimers.values()) clearTimeout(t)
      clearAllPrompts(state)
      for (const x of Object.values(state)) if (x instanceof Map || x instanceof Set) { if (x !== state.recovered || !deps.recovered) x.clear() }
      state.diagRing.length = 0; state.variantsAt = state.offlineAt = state.probeStep = state.flapCount = state.lastResumeAt = 0
    },
  }
}

export { parseModelSpec, fetchModelRows, classifyProviderError }
export type { RuntimeDeps, ProviderErrorKind, ProviderErrorInfo, AddWorkersInput, WaitInput, WaitResult }
export type SwarmRuntime = ReturnType<typeof createRuntime>
type Rt<K extends keyof SwarmRuntime> = Awaited<ReturnType<SwarmRuntime[K]>>
export type CtrlResult = Rt<"pause">; export type KillAllResult = Rt<"killAll">; export type RestoreResult = Rt<"restoreCheckpoint">
export type AddWorkersResult = Rt<"addWorkers">; export type PostResult = Rt<"post">; export type KillWorkerResult = Rt<"killWorker">
export type SwarmStatusSnapshot = NonNullable<ReturnType<SwarmRuntime["getStatus"]>>
