import { postMessage, readBoard } from "../board.ts"
import { acquireLeases, heartbeatLeases, listHolderWritePaths, listLeases, releaseLeases } from "../leases.ts"
import { mentionKeysFor } from "../mentions.ts"
import { applyPolicyRedact } from "../policy.ts"
import { isInsideRealRoot, normalizeRelPath, redactSecrets } from "../security.ts"
import { capSet, shiftSwarmClock } from "../store.ts"
import type {
  BarrierRecord, DiagCode, LeaseMode, LeaseRecord, MessageKind, ModelRef, QueuedSpec, SwarmRecord, WorkerRecord, WorkspaceMode,
} from "../types.ts"
import {
  bKey, BOOL_COLS, BREAKER_REASONS, clearSwarmPrompts, dfsMap, hasOwn, isLive, isNum, isRec, isStr,
  MAX_QUEUE_JSON_BYTES, modelKey, monoNow, putBounded, ROLE_COORD, ROLE_WORKER,
  throwErr, toSec, trimStr, WORKER_SELECT_COLS, type CoordWait, type PauseInfo, type RuntimeCtx, type SwarmMeta,
} from "./types.ts"

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"])
const VALID_WS = new Set<WorkspaceMode>(["inherit", "worktree"])
const VALID_LM = new Set<LeaseMode>(["read", "write"])

export function rowToRecord<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (k === "seq_head" || k === "queue_json" || (/^(?:pause|plan|deps)/.test(k) && v == null)) continue
    if (k === "wait_for_json") out.waitFor = JSON.parse(String(v || "[]"))
    else if (k === "plan_json" || k === "deps_json") {
      try { const parsed = JSON.parse(String(v)); if (k[0] === "p" || (Array.isArray(parsed) && parsed.length)) out[k[0] === "p" ? "plan" : "deps"] = parsed } catch {}
    } else out[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = BOOL_COLS.has(k) ? !!v : (v ?? null)
  }
  return out as T
}

export function extractErrorInfo(err: unknown) {
  const asObj = (v: unknown): Record<string, unknown> => (isRec(v) ? v : {})
  const e = asObj(err), data = asObj(e.data), cause = asObj(e.cause), resp = asObj(e.response)
  const sources = [e, data, cause, asObj(cause.cause), resp]
  const type = String(e.type ?? data.type ?? cause.type ?? e.name ?? "")
  let status = 0, code = "", msg = "", origin: string | null = null
  const grabUrl = (c: unknown) => {
    if (origin || !isStr(c)) return
    const m = /https?:\/\/[a-zA-Z0-9._:\-[\]]+/.exec(c)
    if (m) try { const u = new URL(m[0]); if (/^https?:$/.test(u.protocol)) origin = u.origin } catch {}
  }
  for (const x of sources) {
    if (!status) status = isNum(x.status) ? x.status : isNum(x.statusCode) ? x.statusCode : 0
    if (isStr(x.code) && x.code) code += ` ${x.code}`
    if (isStr(x.message) && x.message) msg += ` ${x.message}`
    grabUrl(x.url)
  }
  if (isStr(e.reason) && e.reason) msg += ` ${e.reason}`
  if (resp.body != null) try { msg += ` ${isStr(resp.body) ? resp.body : JSON.stringify(resp.body)}` } catch {}
  msg = isStr(err) ? err : trimStr(msg); grabUrl(msg); const codeTrim = trimStr(code)
  const errnoRe = /^(?:E(?:NOENT|ACCES|PERM|BUSY|NOTEMPTY|EXIST|CONN(?:RESET|REFUSED)|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|PROTO)|SQLITE_(?:BUSY|CORRUPT|NOTADB))$/
  return {
    type, status, code: codeTrim, message: msg,
    errno: codeTrim.split(/\s+/).find((x) => errnoRe.test(x)),
    httpStatus: status >= 100 && status <= 599 ? Math.floor(status) : undefined, origin,
  }
}

export function createDbHelpers(ctx: RuntimeCtx) {
  const { deps, state } = ctx, st = deps.store, cfg = deps.config
  const now = () => (deps.now ? deps.now() : Date.now())
  const mono = () => (deps.now ? deps.now() : monoNow())
  const tx = <T>(fn: () => T) => st.transaction(fn)
  const get = (sql: string, ...args: unknown[]): Record<string, any> | null => st.get<Record<string, any>>(sql, ...(args as any))
  const all = (sql: string, ...args: unknown[]): Record<string, any>[] => st.all<Record<string, any>>(sql, ...(args as any))
  const run = (sql: string, ...args: unknown[]) => st.run(sql, ...(args as any))
  const insertInto = (table: string, cols: string, ...args: unknown[]) =>
    run(`INSERT ${table} (${cols}) VALUES (${"?,".repeat(cols.split(",").length).slice(0, -1)})`, ...args)
  const count = (sql: string, ...args: unknown[]) => +(Object.values(get(sql, ...args) ?? {})[0] ?? 0)
  const exists = (sql: string, ...args: unknown[]) => !!get(`SELECT 1 ${sql} LIMIT 1`, ...args)
  const getCtxSession = (sid: string) => deps.getCtx(sid)?.session
  const callSession = (sid: string, method: keyof NonNullable<import("../types.ts").V2Context["session"]>, args?: Record<string, unknown>) =>
    (getCtxSession(sid)?.[method] as ((a: Record<string, unknown>) => Promise<unknown>) | undefined)?.({ sessionID: sid, ...args })
  const interruptSession = (sid: string) => callSession(sid, "interrupt", { resume: false })?.catch(() => {})
  const maxConc = () => Math.min(32, Math.max(0, Math.floor(cfg.max_concurrent))) || 1
  const emitUi = (ev: string, data: unknown) => deps.emitUi?.(ev, data)
  const emitSwarm = (ev: string, swarmId: string) => emitUi(ev, { swarmId })
  const emitRoster = (swarmId: string) => emitSwarm("roster.updated", swarmId)
  const emitSwarmUpdated = (data: unknown) => emitUi("swarm.updated", data)
  const notifySwarmsChanged = () => deps.onSwarmsChanged?.(count("SELECT COUNT(*) FROM swarms WHERE status='active'"))
  const redactText = (text: string, sid?: string) => redactSecrets(text, { extraPatterns: cfg.redact_patterns, policyRedact: (x) => applyPolicyRedact(x, sid) })
  const sanitizeRoleLabel = (val: unknown, sid?: string): string | undefined => {
    const cleaned = trimStr(val).replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    return cleaned ? redactText(cleaned, sid).slice(0, 64) : undefined
  }
  const recordDiag = (code: DiagCode, op: string, swarmId?: string, worker?: string, err?: unknown) => {
    const parsed = err !== undefined ? extractErrorInfo(err) : null
    const entry: Record<string, unknown> = { ts: now(), code, op }
    if (swarmId) entry.swarm_id = swarmId
    if (worker) entry.worker = worker
    if (parsed?.errno) entry.errno = parsed.errno
    if (parsed?.httpStatus) entry.status = parsed.httpStatus
    state.diagRing.push(entry as unknown as import("../types.ts").DiagEntry)
    if (state.diagRing.length > 32) state.diagRing.shift()
  }
  const recordSendErr = (op: string, swarmId: string, worker: string | undefined, err: unknown) => {
    state.counters.send_err++; recordDiag("SEND_ERR", op, swarmId, worker, err)
  }
  const getSwarmMeta = (swarmId: string): SwarmMeta | null => {
    const row = get("SELECT * FROM swarms WHERE id=?", swarmId)
    return row ? { swarm: rowToRecord<SwarmRecord>(row), head: +(row.seq_head ?? 0), coordRead: +(row.coord_read_seq ?? 0) } : null
  }
  const getSwarm = (swarmId: string) => getSwarmMeta(swarmId)?.swarm ?? null
  const getActiveSwarm = (swarmId: string) => { const sw = getSwarm(swarmId); return sw && sw.status === "active" ? sw : null }
  const resolveSwarm = (sid?: string, activeOnly = false): SwarmRecord | null => {
    if (sid === "") return null
    const direct = sid ? (getSwarm(sid) ?? (() => { const b = deps.getBinding(sid); return b ? getSwarm(b.swarmId) : null })()) : null
    if (direct) return activeOnly && direct.status === "stopped" ? null : direct
    const row = sid
      ? (activeOnly ? null : get("SELECT * FROM swarms WHERE coordinator_session_id=? ORDER BY updated_at DESC LIMIT 1", sid))
      : get("SELECT * FROM swarms WHERE status IN ('active','paused') ORDER BY status ASC,updated_at DESC LIMIT 1")
    return row ? rowToRecord<SwarmRecord>(row) : null
  }
  const requireBinding = (sid: string) => deps.getBinding(sid) ?? throwErr("no active swarm")
  const headSeq = (swarmId: string) => count("SELECT seq_head FROM swarms WHERE id=?", swarmId)
  interface QueueLookup { done: Set<string>; merged: Set<string>; leases: readonly LeaseRecord[]; repoRoot: string }
  const makeQueueLookup = (swarmId: string, rows: readonly WorkerRecord[]): QueueLookup => ({
    done: doneSet(swarmId),
    merged: new Set(rows.filter((w) => w.mergedAt != null).map((w) => w.name)),
    leases: listLeases(st, swarmId, { now: now() }),
    repoRoot: getSwarm(swarmId)?.repoRoot ?? ".",
  })
  const computeQueuedReason = (w: WorkerRecord, ql?: QueueLookup): string | undefined => {
    if (w.state !== "queued") return undefined
    const k = bKey(w.swarmId, w.name), spec = state.queuedSpecs.get(k)
    const needLookup = !!(w.deps?.length || (spec && (spec.leases?.length || spec.readLeases?.length)))
    if (!needLookup) return "slot"
    const ctxQ = ql ?? (() => {
      const rows = all(`SELECT ${WORKER_SELECT_COLS} FROM workers WHERE swarm_id=? ORDER BY created_at ASC`, w.swarmId).map((r) => rowToRecord<WorkerRecord>(r))
      return makeQueueLookup(w.swarmId, rows)
    })()
    if (w.deps?.length) {
      const missing = w.deps.filter((d) => !ctxQ.done.has(d) && !ctxQ.merged.has(d))
      if (missing.length) return `dep:${missing.slice(0, 2).join(",")}${missing.length > 2 ? `+${missing.length - 2}` : ""}`
    }
    if (spec && (spec.leases?.length || spec.readLeases?.length)) {
      const act = ctxQ.leases, rr = ctxQ.repoRoot
      const check = (ps: string[] | undefined, wr: boolean) => {
        if (!ps?.length) return undefined
        for (const p of ps) {
          const n = normalizeRelPath(p, rr)?.replace(/\/+$/, "")
          if (n == null) continue
          const hit = act.find((l) => l.worker !== w.name && (wr || l.mode === "write") && n === l.path)
            ?? act.find((l) => l.worker !== w.name && (wr || l.mode === "write") && (n === "" || l.path === "" || n.startsWith(`${l.path}/`) || l.path.startsWith(`${n}/`)))
          if (hit) return hit.worker
        }
        return undefined
      }
      const holder = check(spec.leases, spec.leaseMode === "write") ?? check(spec.readLeases, false)
      if (holder) return `lease:${holder}`
    }
    return "slot"
  }
  const enrichWorker = (w: WorkerRecord, ql?: QueueLookup): WorkerRecord => {
    const k = bKey(w.swarmId, w.name), pInfo = state.pauseInfo.get(k), sv = state.salvageMap.get(k)
    const rl = state.roleLabels.get(k) ?? (w.roleLabel ? sanitizeRoleLabel(w.roleLabel) : undefined)
    const pp = state.pendingPrompts.get(k)?.[0]
    const ri = w.sessionId && !w.sessionId.startsWith("queued:") ? state.retryInfos.get(w.sessionId) : undefined
    const qr = w.state === "queued" ? computeQueuedReason(w, ql) : undefined
    if (!pInfo && !sv && rl === w.roleLabel && !pp && !ri && !qr) return w
    const out: WorkerRecord = { ...w, pauseReason: pInfo?.reason ?? w.pauseReason }
    if (sv) { out.salvageRef = sv.refName; out.salvage = sv }
    if (rl !== undefined) out.roleLabel = rl
    if (pp) out.pendingPrompt = { id: pp.id, kind: pp.kind, action: pp.action, summary: pp.summary, since: pp.since }
    if (ri) out.retryInfo = { ...ri }
    if (qr) out.queuedReason = qr
    return out
  }
  const getWorker = (swarmId: string, name: string): WorkerRecord | null => {
    const row = get(`SELECT ${WORKER_SELECT_COLS} FROM workers WHERE swarm_id=? AND name=?`, swarmId, name)
    return row ? enrichWorker(rowToRecord<WorkerRecord>(row)) : null
  }
  const listWorkers = (swarmId: string): WorkerRecord[] => {
    const raw = all(`SELECT ${WORKER_SELECT_COLS} FROM workers WHERE swarm_id=? ORDER BY created_at ASC`, swarmId).map((r) => rowToRecord<WorkerRecord>(r))
    const needsQ = raw.some((w) => w.state === "queued" && (w.deps?.length || (() => { const s = state.queuedSpecs.get(bKey(swarmId, w.name)); return !!(s && (s.leases?.length || s.readLeases?.length)) })()))
    const ql = needsQ ? makeQueueLookup(swarmId, raw) : undefined
    return raw.map((r) => enrichWorker(r, ql))
  }
  const updateSwarm = (swarmId: string, setClause: string, ...args: unknown[]) => run(`UPDATE swarms SET ${setClause},updated_at=? WHERE id=?`, ...args, now(), swarmId)
  const updateWorker = (swarmId: string, name: string, setClause: string, ...args: unknown[]) =>
    run(`UPDATE workers SET ${setClause},updated_at=? WHERE swarm_id=? AND name=?`, ...args, now(), swarmId, name)
  const pauseWorkerRow = (swarmId: string, name: string, wState: string, reason: string | null, extra = "") =>
    updateWorker(swarmId, name, `state='${wState}',pause_reason=?${extra}`, reason)
  const insertWorker = (
    swarmId: string, name: string, sid: string, agent: string, model: ModelRef | null, variant: string | undefined,
    workspace: WorkspaceMode, wtPath: string | null, branch: string | null, baseRef: string | null, wState: string,
    readOnly: boolean | undefined, lastRead: number, ts: number, fallbackIdx: number, depsList: string[],
    roleLabel?: string, queueJson?: string | null,
  ) => insertInto(
    "INTO workers", `${WORKER_SELECT_COLS},queue_json`,
    swarmId, name, sid, agent, model ? modelKey(model) : null, (model ? model.variant : undefined) ?? variant ?? null,
    workspace, wtPath, branch, baseRef, wState, readOnly ? 1 : 0, 0, 1, 0, lastRead, ts, 0, 0, fallbackIdx, ts, ts,
    null, null, null, null, depsList.length ? JSON.stringify(depsList) : null, roleLabel ?? null, queueJson ?? null,
  )
  const serializeQueueSpec = (spec: QueuedSpec, sid?: string): { ok: true; json: string } | { ok: false; reason: string } => {
    const clean: QueuedSpec = {
      brief: redactText(spec.brief, sid), slice: spec.slice !== undefined ? redactText(spec.slice, sid) : undefined,
      agent: spec.agent, model: spec.model, fallbackIndex: spec.fallbackIndex, variant: spec.variant,
      workspace: spec.workspace, baseRef: spec.baseRef, leases: spec.leases, readLeases: spec.readLeases,
      leaseMode: spec.leaseMode, readOnly: spec.readOnly, dependsOn: spec.dependsOn, callerSessionId: spec.callerSessionId,
      adoptName: spec.adoptName, roleLabel: spec.roleLabel ? sanitizeRoleLabel(spec.roleLabel, sid) : undefined,
    }
    const json = JSON.stringify(clean)
    return Buffer.byteLength(json) <= MAX_QUEUE_JSON_BYTES ? { ok: true, json } : { ok: false, reason: "queue_json exceeds 64KB cap" }
  }
  const saveQueueSpec = (swarmId: string, name: string, spec: QueuedSpec, sid?: string) => {
    const s = serializeQueueSpec(spec, sid); if (!s.ok) return s
    updateWorker(swarmId, name, "queue_json=?", s.json); return { ok: true as const }
  }
  const clearQueueSpec = (swarmId: string, name: string) => { run("UPDATE workers SET queue_json=NULL WHERE swarm_id=? AND name=?", swarmId, name) }
  const loadQueueSpec = (swarmId: string, name: string, repoRoot: string): { ok: true; spec: QueuedSpec } | { ok: false; reason: string } => {
    const row = get("SELECT queue_json FROM workers WHERE swarm_id=? AND name=?", swarmId, name)
    const raw = row?.queue_json; if (!isStr(raw) || !raw) return { ok: false, reason: "missing queue_json" }
    if (Buffer.byteLength(raw) > MAX_QUEUE_JSON_BYTES) return { ok: false, reason: "queue_json oversized" }
    let parsed: unknown; try { parsed = JSON.parse(raw) } catch { return { ok: false, reason: "invalid queue_json" } }
    if (!isRec(parsed)) return { ok: false, reason: "queue_json not object" }
    for (const k of Object.keys(parsed)) if (BAD_KEYS.has(k)) return { ok: false, reason: `forbidden key: ${k}` }
    const g = (k: string) => (hasOwn(parsed, k) ? parsed[k] : undefined)
    const brief = g("brief"), agent = g("agent"), ws = g("workspace"), lm = g("leaseMode"), csid = g("callerSessionId"), dp = g("dependsOn")
    if (!isStr(brief) || !isStr(agent) || !isStr(ws) || !VALID_WS.has(ws as WorkspaceMode) || !isStr(lm) || !VALID_LM.has(lm as LeaseMode) || !isStr(csid))
      return { ok: false, reason: "invalid queue_json fields" }
    if (!Array.isArray(dp) || !dp.every(isStr)) return { ok: false, reason: "invalid queue_json dependsOn" }
    const checkPaths = (arr: unknown): string[] | undefined | null => {
      if (arr === undefined) return undefined; if (!Array.isArray(arr) || arr.length > 128) return null
      const out: string[] = []
      for (const p of arr) {
        if (!isStr(p)) return null
        const n = normalizeRelPath(p, repoRoot); if (n === null) return null
        if (n && !isInsideRealRoot(requireAbs(repoRoot, n), repoRoot)) return null
        out.push(n || ".")
      }
      return out
    }
    const leases = checkPaths(g("leases")), readLeases = checkPaths(g("readLeases"))
    if (leases === null || readLeases === null) return { ok: false, reason: "invalid queue_json lease path" }
    const mrRaw = g("model"), model: ModelRef | null = mrRaw == null ? null
      : isRec(mrRaw) && isStr(mrRaw.providerID) && isStr(mrRaw.id) && mrRaw.providerID && mrRaw.id
        ? { providerID: mrRaw.providerID, id: mrRaw.id, ...(isStr(mrRaw.variant) && mrRaw.variant ? { variant: mrRaw.variant } : {}) } : null
    if (mrRaw != null && !model) return { ok: false, reason: "invalid queue_json model" }
    return {
      ok: true,
      spec: {
        brief, slice: isStr(g("slice")) ? g("slice") as string : undefined, agent, model,
        fallbackIndex: isNum(g("fallbackIndex")) ? Math.max(0, Math.floor(g("fallbackIndex") as number)) : 0,
        variant: isStr(g("variant")) ? g("variant") as string : undefined,
        workspace: ws as WorkspaceMode, baseRef: isStr(g("baseRef")) ? g("baseRef") as string : undefined,
        leases, readLeases, leaseMode: lm as LeaseMode, readOnly: g("readOnly") === true,
        dependsOn: dp as string[], callerSessionId: csid,
        adoptName: isStr(g("adoptName")) ? g("adoptName") as string : undefined,
        roleLabel: isStr(g("roleLabel")) ? sanitizeRoleLabel(g("roleLabel")) : undefined,
      },
    }
  }
  const setPostCompact = (swarmId: string) => { updateSwarm(swarmId, "post_compact=1") }
  const consumePostCompact = (swarmId: string) => { run("UPDATE swarms SET post_compact=0 WHERE id=? AND post_compact=1", swarmId) }
  const postMsg = (swarmId: string, sender: string, kind: MessageKind, mentions: string[], text: string, replyTo: number | null = null, sessionId?: string) =>
    postMessage(st, { swarmId, sender, kind, mentions, text, replyTo, sessionId, redactOptions: { extraPatterns: cfg.redact_patterns } })
  const pushSystem = (swarmId: string, text: string, mentions: string[] = [], kind: MessageKind = "system") =>
    postMsg(swarmId, "system", kind, mentions, text, null, getSwarm(swarmId)?.coordinatorSessionId)
  const pushBlocker = (swarmId: string, msg: string) => pushSystem(swarmId, `@${ROLE_COORD} [blocker] ${msg}`, [ROLE_COORD], "blocker")
  const unreadMsgs = (swarmId: string, name: string, since: number, mentionsOnly: boolean) =>
    readBoard(st, { swarmId, since, excludeSender: name, mentions: mentionsOnly ? mentionKeysFor(name) : undefined }).messages
  const clearPauseFlags = (swarmId: string, name: string, mask = 3) => {
    const k = bKey(swarmId, name); if (mask & 1) state.pauseInfo.delete(k); if (mask & 2) state.stalled.delete(k)
  }
  const clearSwarmCaches = (swarmId: string, allCaches = false) => {
    const prefix = `${swarmId}:`
    if (allCaches) clearSwarmPrompts(state, swarmId)
    const maps: Array<{ keys(): Iterable<string>; delete(k: string): boolean }> = allCaches
      ? [state.pauseInfo, state.salvageMap, state.savedLeases, state.queuedSpecs, state.rePinged, state.stalled, state.pendingModels, state.roleLabels, state.streamReset, state.sseIsolated]
      : [state.pauseInfo, state.salvageMap, state.rePinged]
    for (const c of maps) for (const k of c.keys()) if (k.startsWith(prefix)) c.delete(k)
  }
  const clearSessionCaches = (sid: string) => {
    for (const c of [state.busy, state.waking, state.polls, state.retryCount, state.retryInfos, state.waitStrikes, state.turnGen, state.selfInterrupt, state.stage2ResetAt, state.stage2Gen, state.pendingAutoResume]) c.delete(sid)
  }
  const markBusy = (sid: string) => putBounded(state.busy, sid, mono(), 256)
  const inFlight = (sid: string) => state.busy.has(sid) || state.waking.has(sid)
  const clearDeadlock = (swarmId: string) => { state.stalled.delete(`${swarmId}:deadlock`); state.idleSince.delete(swarmId) }
  const clearMerged = (swarmId: string, name: string) => updateWorker(swarmId, name, "merged_at=NULL,merged_commit=NULL,merged_branch_sha=NULL")
  const advanceCoordRead = (swarmId: string, seq: number, exactPrev = false) => {
    if (seq <= 0) return
    run(`UPDATE swarms SET coord_read_seq=${exactPrev ? "? WHERE id=? AND coord_read_seq=?" : "MAX(coord_read_seq,?) WHERE id=?"}`, seq, swarmId, ...(exactPrev ? [seq - 1] : []))
  }
  const reviveWorkerRow = (swarmId: string, name: string, ts: number, extra = "") => {
    const sql = `UPDATE workers SET state='waiting',dirty=0,pause_reason=NULL,wait_since=MAX(wait_since,last_read_seq),` +
      `last_activity_at=?,nudge_count=0${extra},updated_at=? WHERE swarm_id=? AND name=? AND state IN ('paused','stopped')`
    const changed = run(sql, ts, ts, swarmId, name).changes
    if (!changed) return false
    const k = bKey(swarmId, name), w = getWorker(swarmId, name); if (w) { state.pendingAutoResume.delete(w.sessionId); state.stage2ResetAt.delete(w.sessionId) }
    state.streamReset.delete(k); state.sseIsolated.delete(k); clearPauseFlags(swarmId, name); heartbeatLeases(st, swarmId, name, cfg.lease_ttl_ms, ts); return true
  }
  const hasBarrier = (swarmId: string, waiter: string) => exists("FROM barriers WHERE swarm_id=? AND status='open' AND waiter=?", swarmId, waiter)
  const listOpenBarriers = (swarmId: string): BarrierRecord[] =>
    all("SELECT * FROM barriers WHERE swarm_id=? AND status='open' ORDER BY created_at ASC", swarmId).map((r) => rowToRecord<BarrierRecord>(r))
  const upsertBarrier = (id: string, swarmId: string, waiter: string, wfJson: string, notify: string, status: string, afterSeq: number, ts = now()) =>
    insertInto("OR REPLACE INTO barriers", "id,swarm_id,waiter,wait_for_json,notify,status,after_seq,created_at", id, swarmId, waiter, wfJson, notify, status, afterSeq, ts)
  const cancelBarriers = (where: string, ...args: unknown[]) => run(`UPDATE barriers SET status='cancelled',fired_at=? WHERE ${where}`, now(), ...args)
  const cancelWaiterBarriers = (swarmId: string, waiter: string, cond = "status='open'") => cancelBarriers("swarm_id=? AND waiter=? AND " + cond, swarmId, waiter)
  const setParkRow = (swarmId: string, since: number, mentionsOnly: boolean, ts = now()) =>
    upsertBarrier(`pk_${swarmId}`, swarmId, ROLE_COORD, "[]", mentionsOnly ? "1" : "0", "parked", since, ts)
  const clearParkRow = (swarmId: string) => cancelWaiterBarriers(swarmId, ROLE_COORD, "status='parked'")
  const getCoordPark = (swarmId: string): CoordWait | undefined => {
    const cached = state.coordWaits.get(swarmId); if (cached) return cached
    const row = get("SELECT after_seq,notify FROM barriers WHERE swarm_id=? AND waiter=? AND status='parked' LIMIT 1", swarmId, ROLE_COORD)
    if (!row) return undefined
    const v: CoordWait = { since: +(row.after_seq ?? 0), mentionsOnly: row.notify !== "0", dirty: false }
    putBounded(state.coordWaits, swarmId, v, 256); return v
  }
  const parkCoord = (swarmId: string, since: number, mentionsOnly: boolean, ts = now()) => {
    const prev = state.coordWaits.get(swarmId); state.coordDirty.delete(swarmId)
    putBounded(state.coordWaits, swarmId, { since, mentionsOnly: prev?.dirty ? prev.mentionsOnly : mentionsOnly, dirty: !!prev?.dirty }, 256)
    putBounded(state.lastPark, swarmId, { since, mentionsOnly }, 256); setParkRow(swarmId, since, mentionsOnly, ts)
  }
  const doneSet = (swarmId: string) => new Set(all("SELECT DISTINCT sender FROM messages WHERE swarm_id=? AND kind='done'", swarmId).map((r) => String(r.sender)))
  const depFailed = (swarmId: string, name: string, w = getWorker(swarmId, name)) => {
    if (!w) return true; const rsn = w.state === "paused" ? (state.pauseInfo.get(bKey(swarmId, name))?.reason ?? w.pauseReason) : w.pauseReason
    return !isLive(w) || w.state === "stopped" || !!(w.state === "paused" && rsn && BREAKER_REASONS.has(rsn))
  }
  const depMet = (swarmId: string, name: string) => exists("FROM messages WHERE swarm_id=? AND sender=? AND kind='done'", swarmId, name) || (() => { const w = getWorker(swarmId, name); return !!(w && w.mergedAt != null) })()
  const depFailedNow = (swarmId: string, name: string) => !depMet(swarmId, name) && depFailed(swarmId, name)
  const depAdj = (ws: readonly WorkerRecord[], extra?: ReadonlyArray<[string, string[]]>) => {
    const adj = new Map<string, string[]>(); for (const w of ws) if (w.deps?.length) adj.set(w.name, w.deps)
    for (const [n, p] of extra ?? []) adj.set(n, p); return adj
  }
  const lastDispatchSeq = (swarmId: string, target: string, waiter: string) => {
    const ks = mentionKeysFor(target, false), ph = ks.map(() => "?").join(",")
    const sql = `SELECT COALESCE(MAX(m.seq),0) FROM messages m JOIN message_mentions mm ON mm.swarm_id=m.swarm_id AND mm.seq=m.seq ` +
      `WHERE m.swarm_id=? AND mm.target IN (${ph}) AND (m.kind='brief' OR (m.sender IN ('${ROLE_COORD}',?) AND m.kind='post') OR (m.sender='system' AND m.body LIKE '%[steer]%'))`
    return count(sql, swarmId, ...ks, waiter)
  }
  const barrierStatus = (swarmId: string, targets: readonly string[], after = 0, waiter = ROLE_COORD) => {
    const done: string[] = [], failed: string[] = [], pending: string[] = [], salvage: Record<string, unknown> = {}
    let blocker: PauseInfo | undefined
    for (const t of targets) {
      if (exists("FROM messages WHERE swarm_id=? AND sender=? AND kind='done' AND seq>?", swarmId, t, Math.max(after, lastDispatchSeq(swarmId, t, waiter)))) { done.push(t); continue }
      const w = getWorker(swarmId, t)
      const pi = w && w.state === "paused" ? (state.pauseInfo.get(bKey(swarmId, t)) ?? (w.pauseReason ? { reason: w.pauseReason } : undefined)) : undefined
      const isBrk = !!(pi && BREAKER_REASONS.has(pi.reason))
      if (w && (!isLive(w) || w.state === "stopped" || isBrk)) {
        failed.push(t); if (isBrk && !blocker) blocker = pi
        const sv = state.salvageMap.get(bKey(swarmId, t))
        if (sv || w.branch) salvage[t] = {
          reason: pi?.reason ?? w.pauseReason ?? w.state, branch: w.branch, lastSeq: w.lastReadSeq,
          ...(sv ? { salvageRef: sv.refName, salvageSha: sv.commitSha, dirtyCount: sv.dirtyCount, dirtyFiles: sv.dirtyFiles?.slice(0, 12) } : {}),
        }
      } else pending.push(t)
    }
    return { done, failed, pending, blocker, salvage }
  }
  const hasBarrierCycle = (swarmId: string, waiter: string, targets: readonly string[]) => {
    const adj = new Map<string, string[]>(); for (const b of listOpenBarriers(swarmId)) if (b.waiter !== waiter) adj.set(b.waiter, b.waitFor)
    return targets.includes(waiter) || dfsMap(adj, targets).has(waiter)
  }
  const shiftClock = (swarmId: string, dt: number, ts = now()) => {
    if (!isNum(dt) || dt <= 0) return; shiftSwarmClock(st, swarmId, dt, ts)
    const id = state.idleSince.get(swarmId); if (id !== undefined) state.idleSince.set(swarmId, Math.min(ts, id + Math.floor(dt)))
  }
  const sampleClock = () => {
    if (deps.now) return; const w = Date.now(), m = monoNow(), jump = w - state.lastWall - (m - state.lastMono)
    state.lastWall = w; state.lastMono = m
    if (jump > 5_000) { for (const r of all("SELECT id FROM swarms WHERE status='active'")) shiftClock(r.id, jump, w); recordDiag("CLOCK_SHIFT", "clock") }
  }
  const budgetPct = (sw: SwarmRecord) => {
    sampleClock(); const ref = sw.status === "paused" && sw.pausedAt != null ? sw.pausedAt : now()
    return Math.max(sw.maxMinutes > 0 ? (Math.max(0, ref - sw.createdAt) / 60_000 / sw.maxMinutes) * 100 : 0,
      sw.maxTokens > 0 ? (sw.tokensUsed / sw.maxTokens) * 100 : 0, sw.maxCostUsd && sw.maxCostUsd > 0 ? (sw.costUsd / sw.maxCostUsd) * 100 : 0)
  }
  const countStates = (ws: readonly WorkerRecord[]) => {
    let working = 0, waiting = 0, paused = 0, killed = 0, queued = 0
    for (const w of ws) { if (w.state === "working") working++; else if (w.state === "waiting") waiting++; else if (w.state === "paused") paused++; else if (w.state === "killed") killed++; else if (w.state === "queued") queued++ }
    return { working, waiting, paused, killed, queued }
  }
  const saveWriteLeases = (swarmId: string, name: string) => {
    const ls = listHolderWritePaths(st, swarmId, name, now()); if (ls.length) putBounded(state.savedLeases, bKey(swarmId, name), ls, 256)
  }
  const getAdoptLeases = (swarmId: string, name: string) => {
    const cur = listHolderWritePaths(st, swarmId, name, now()), mem = state.savedLeases.get(bKey(swarmId, name)), sv = state.salvageMap.get(bKey(swarmId, name))
    return cur.length ? cur : mem?.length ? mem : sv?.dirtyFiles?.length ? sv.dirtyFiles : ["."]
  }
  const clearPumpTimer = (swarmId: string) => { const t = state.pumpTimers.get(swarmId); if (t) { clearTimeout(t); state.pumpTimers.delete(swarmId) } }
  const topoOrderWorkers = (ws: readonly WorkerRecord[]) => {
    const by = new Map(ws.map((w) => [w.name, w])), seen = new Set<string>(), out: WorkerRecord[] = []
    const visit = (w: WorkerRecord) => { if (seen.has(w.name)) return; seen.add(w.name); for (const d of w.deps ?? []) { const x = by.get(d); if (x) visit(x) }; out.push(w) }
    for (const w of [...ws].sort((a, b) => a.createdAt - b.createdAt)) visit(w); return out
  }
  return {
    now, mono, tx, get, all, run, insertInto, count, exists, getCtxSession, callSession, interruptSession, maxConc,
    emitUi, emitSwarm, emitRoster, emitSwarmUpdated, notifySwarmsChanged, redactText, sanitizeRoleLabel,
    recordDiag, recordSendErr, getSwarmMeta, getSwarm, getActiveSwarm, resolveSwarm, requireBinding, headSeq,
    getWorker, listWorkers, updateSwarm, updateWorker, pauseWorkerRow, insertWorker, serializeQueueSpec,
    saveQueueSpec, clearQueueSpec, loadQueueSpec, setPostCompact, consumePostCompact, postMsg, pushSystem, pushBlocker,
    unreadMsgs, clearPauseFlags, clearSwarmCaches, clearSessionCaches, markBusy, inFlight, clearDeadlock, clearMerged,
    advanceCoordRead, reviveWorkerRow, hasBarrier, listOpenBarriers, upsertBarrier, cancelBarriers, cancelWaiterBarriers,
    setParkRow, clearParkRow, getCoordPark, parkCoord, doneSet, depFailed, depMet, depFailedNow, depAdj,
    lastDispatchSeq, barrierStatus, hasBarrierCycle, shiftClock, sampleClock, budgetPct, countStates,
    saveWriteLeases, getAdoptLeases, clearPumpTimer, topoOrderWorkers,
    acquireLeases: (swarmId: string, worker: string, repoRoot: string, paths: string[], mode: LeaseMode, workspace: WorkspaceMode, ts: number) =>
      acquireLeases(st, { swarmId, worker, repoRoot, paths, mode, workspace, ttlMs: cfg.lease_ttl_ms, now: ts }),
    releaseLeases: (swarmId: string, worker: string, reason: string) => releaseLeases(st, swarmId, worker, reason as any),
    listLeases: (swarmId: string, ts = now()) => listLeases(st, swarmId, { now: ts }),
    heartbeat: (swarmId: string, worker: string, ts = now()) => heartbeatLeases(st, swarmId, worker, cfg.lease_ttl_ms, ts),
    listWritePaths: (swarmId: string, worker: string, ts = now()) => listHolderWritePaths(st, swarmId, worker, ts),
  }
}
const requireAbs = (root: string, rel: string) => `${root.replace(/[\\/]+$/, "")}/${rel}`
export type DbHelpers = ReturnType<typeof createDbHelpers>
export { WORKER_SELECT_COLS }
