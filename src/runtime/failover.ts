import { isSessionHalted } from "../policy.ts"
import type { ModelRef, SessionBinding, V2Context } from "../types.ts"
import { extractErrorInfo, type DbHelpers } from "./db.ts"
import {
  bKey, capStr, cleanObj, isNum, isRec, isStr, modelKey, PROBE_DELAYS, putBounded, ROLE_COORD, ROLE_WORKER,
  toSec, trimStr, TTL_BILLING_MS, TTL_RL_MS, VARIANT_ORDER, type ExhaustEntry, type ProviderErrorInfo,
  type ProviderErrorKind, type RuntimeCtx,
} from "./types.ts"

const BILL_TYPE = /^(?:go-access|quota|budget-limit|model-budget-limit|go-limit|free-limit|chatgpt-(?:workspace-)?limit)$/
const CREDITS_RE = /insufficient[_ -]?(?:balance|credits|funds)|payment required|out of credits/i
const BILL_RE = /insufficient[_ -]?quota|billing|quota[_ -]?exhausted|package has expired|free usage exceeded|"1113"|"130[89]"|"1310"/i
const AUTH_RE = /revoked|invalid.*key|deactivated|subscription[\s\S]{0,40}(?:ended|expired)|workspace.*ended/i
const RETRY_RE = /retry (?:after|in)|per (?:minute|second)|\b[rt]pm\b/i
const EOF_RE = /without finish_reason|unexpected eof|premature close/i
const RL_RE = /rate[_ -]?limit|too many requests|overloaded|capacity|resource[_ -]?exhausted|\b429\b|\b503\b/i
const NET_RE = /\b(?:E(?:NOTFOUND|AI_AGAIN|PIPE|PROTO|(?:SOCKET)?TIMEDOUT|CONN(?:RESET|REFUSED|ABORTED)|(?:HOST|NET)UNREACH)|UND_ERR_\w*(?:TIMEOUT|SOCKET|ABORTED))\b/i
const NET2_RE = /ERR_(?:(?:SOCKET_CONNECTION|TLS_HANDSHAKE)_TIMEOUT|STREAM_PREMATURE_CLOSE)|FailedToOpenSocket|UnableToConnect/i
const NET3_RE = /fetch failed|no such host|socket hang up|cannot connect|network(?: is)? (?:unreachable|error|down)|connection ?(?:reset|refused|closed)|tls handshake/i

export const parseModelSpec = (spec: string, tiers: Record<string, string> = {}, explicitVar?: string): ModelRef | null => {
  const t = trimStr(spec), ci = !t.includes("/") ? t.indexOf(":") : -1, base = ci > 0 ? t.slice(0, ci) : ""
  const tHit = isStr(tiers[t]) ? tiers[t] : "", bHit = !tHit && base && isStr(tiers[base]) ? tiers[base] : ""
  const raw = trimStr(tHit || bHit || t), slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) return null
  const rest = raw.slice(slash + 1), colon = rest.indexOf(":")
  const variant = trimStr(explicitVar) || (bHit ? trimStr(t.slice(ci + 1)) : "") || (colon > 0 ? rest.slice(colon + 1) : "")
  return cleanObj({ providerID: raw.slice(0, slash), id: colon > 0 ? rest.slice(0, colon) : rest, variant: variant || undefined })
}

export const fetchModelRows = async (v2Ctx: V2Context | undefined, ms = 2_000): Promise<Record<string, unknown>[] | null> => {
  const md = v2Ctx?.model; if (typeof md?.list !== "function") return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const raw = await Promise.race([
      Promise.resolve(md.list()),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(0), ms); timer.unref?.() }),
    ])
    return Array.isArray(raw) ? raw : isRec(raw) && Array.isArray(raw.data) ? raw.data : null
  } catch { return null } finally { if (timer) clearTimeout(timer) }
}

export const classifyProviderError = (err: unknown): ProviderErrorInfo => {
  const { type, status, code, message } = extractErrorInfo(err)
  const reason = type || (status ? `HTTP ${status}` : capStr(message || "provider error", 80))
  const mk = (kind: ProviderErrorKind, scope: "provider" | "model" = "provider"): ProviderErrorInfo => ({ kind, scope, reason })
  if (type.startsWith("provider.") && BILL_TYPE.test(type.slice(9))) return mk("hard_billing", type === "provider.model-budget-limit" ? "model" : "provider")
  if (status === 402) return mk("hard_billing")
  if (type === "provider.invalid-output" && EOF_RE.test(message)) return mk("network_offline")
  if (status === 502 || status === 504 || (status >= 520 && status <= 524)) return mk("transient_rate_limit")
  const isNet = type === "provider.transport" || type === "provider.timeout" || EOF_RE.test(message) || NET_RE.test(`${code} ${message}`)
  if (!(status >= 400 && status < 500 && status !== 408) && (isNet || NET2_RE.test(`${code} ${message}`) || NET3_RE.test(message) || ((status === 0 || status === 408) && /timed? ?out/i.test(message))))
    return mk("network_offline")
  const isAi = /^AI\.Error/i.test(type), isAuth = AUTH_RE.test(message), isCred = CREDITS_RE.test(message), is429 = status === 429 || /\b429\b/.test(message)
  if ((type === "provider.auth" || status === 401 || status === 403 || isAi) && isAuth) return mk("hard_billing")
  if ((status === 401 || status === 403 || is429 || isAi || /\b40[13]\b/.test(message)) && (isCred || BILL_RE.test(message)) && !(is429 && RETRY_RE.test(message)))
    return mk("hard_billing", status === 401 || isCred || isAuth ? "provider" : "model")
  return mk(type === "provider.rate-limit" || status === 429 || status === 503 || RL_RE.test(message) ? "transient_rate_limit" : "other", "model")
}

export const readModelRef = (v: unknown): ModelRef | null =>
  isRec(v) && isStr(v.providerID) && isStr(v.id) && v.providerID && v.id
    ? cleanObj({ providerID: v.providerID, id: v.id, variant: isStr(v.variant) && v.variant ? v.variant : undefined }) : null

export const fitVariant = (from: ModelRef | null, target: ModelRef, allowed: Set<string> | null): ModelRef => {
  let v = from && from.providerID !== target.providerID ? target.variant : (target.variant ?? from?.variant)
  if (v && allowed !== null && !allowed.has(v)) {
    const idx = VARIANT_ORDER.indexOf(v); v = undefined
    for (let j = idx - 1; j >= 0; j--) if (allowed.has(VARIANT_ORDER[j])) { v = VARIANT_ORDER[j]; break }
  }
  return cleanObj({ providerID: target.providerID, id: target.id, variant: v })
}

export function createFailover(ctx: RuntimeCtx, db: DbHelpers) {
  const { deps, state } = ctx, { tiers, fallback_models: fallbacks } = deps.config
  const parseRef = (spec: string, variant?: string) => parseModelSpec(spec, tiers, variant)
  const isExhausted = (spec: string): ExhaustEntry | null => {
    const r = parseRef(spec), check = (k: string) => {
      const e = state.exhausted.get(k); return !e ? null : db.mono() >= e.monoUntil ? (state.exhausted.delete(k), null) : e
    }
    return r ? check(`${r.providerID}/*`) ?? check(modelKey(r)) : check(spec)
  }
  const markExhausted = (spec: string | null | undefined, info: ProviderErrorInfo, err?: unknown, ttlMs?: number) => {
    if (state.offlineAt > 0) return
    const r = spec && info.kind !== "other" && info.kind !== "network_offline" ? parseRef(spec) : null; if (!r) return
    const ttl = info.kind === "hard_billing" ? TTL_BILLING_MS : (ttlMs ? Math.min(TTL_BILLING_MS, Math.max(TTL_RL_MS, Math.floor(ttlMs))) : TTL_RL_MS)
    const p = err !== undefined ? extractErrorInfo(err) : null
    putBounded(state.exhausted, info.scope === "provider" ? `${r.providerID}/*` : modelKey(r), {
      until: db.now() + ttl, monoUntil: db.mono() + ttl, reason: info.reason, kind: info.kind,
      code: p?.httpStatus ? `HTTP_${p.httpStatus}` : (p?.errno ?? (info.kind === "hard_billing" ? "BILLING_EXHAUSTED" : "RATE_LIMIT")),
    })
  }
  const clearExhausted = (spec?: string) => {
    if (!spec) { state.exhausted.clear(); return }
    const r = parseRef(spec); if (r) { state.exhausted.delete(modelKey(r)); state.exhausted.delete(`${r.providerID}/*`) }
  }
  const nextFallback = (skipKey: string | null, fromIdx = 0) => {
    for (let i = Math.max(0, fromIdx); i < fallbacks.length; i++) {
      const r = parseRef(fallbacks[i]), key = r ? modelKey(r) : ""
      if (r && key !== skipKey && !isExhausted(key)) return { ref: r, idx: i, key }
    }
    return null
  }
  const getVariants = async (sid: string, key: string): Promise<Set<string> | null> => {
    const t = db.mono()
    if (state.variantsAt > 0 && t - state.variantsAt < 300_000 && state.variantCache.has(key)) return state.variantCache.get(key) ?? null
    const rows = await fetchModelRows(deps.getCtx(sid), 1_000); if (!rows) return null
    state.variantCache.clear(); state.variantsAt = t
    for (const r of rows) if (isRec(r) && isStr(r.id) && isStr(r.providerID) && r.providerID) {
      state.variantCache.set(modelKey(r as unknown as ModelRef),
        Array.isArray(r.variants) ? new Set(r.variants.map((x) => (isRec(x) && isStr(x.id) ? x.id : "")).filter(Boolean)) : null)
    }
    return state.variantCache.get(key) ?? null
  }
  const isCoordExhausted = (coordSid: string) => { const m = deps.getCaller?.(coordSid)?.model; return !!(m && isExhausted(m)) }
  const classifyErr = (err: unknown): ProviderErrorInfo => {
    const info = classifyProviderError(err)
    if (state.offlineAt > 0 && info.kind === "transient_rate_limit" && info.scope === "provider") return { kind: "network_offline", scope: "provider", reason: info.reason }
    if (info.kind === "network_offline") { const ori = extractErrorInfo(err).origin; if (ori && state.probeOrigins.size < 8) state.probeOrigins.add(ori) }
    return info
  }
  const currentModelRef = (sid: string, b: SessionBinding, evModel?: unknown): ModelRef | null => {
    const ref = readModelRef(evModel); if (ref) return ref
    const cur = b.role === ROLE_WORKER ? db.getWorker(b.swarmId, b.name) : deps.getCaller?.(sid)
    return cur?.model ? parseRef(cur.model, cur.variant ?? undefined) : null
  }
  const syncModelFromContext = (sid: string, model: string | ModelRef | null | undefined) => {
    const r = isStr(model) ? parseRef(model) : readModelRef(model), b = r ? deps.getBinding(sid) : undefined
    if (!r || !b || b.role !== ROLE_WORKER) return
    const w = db.getWorker(b.swarmId, b.name), key = modelKey(r), v = r.variant ?? null
    if (w && w.state !== "killed" && (w.model !== key || v !== (w.variant ?? null))) {
      db.updateWorker(b.swarmId, b.name, "model=?,variant=?", key, v); db.emitRoster(b.swarmId)
    }
  }
  const noteCoordModelSwitch = (sid: string, model: ModelRef) => {
    clearExhausted(modelKey(model)); const b = deps.getBinding(sid)
    if (b?.role === ROLE_COORD) { state.coordFallback.delete(b.swarmId); db.clearPauseFlags(b.swarmId, ROLE_COORD, 1); state.coordDeferred.delete(b.swarmId) }
  }
  const tryModelHop = async (sid: string, b: SessionBinding, cur: ModelRef | null): Promise<ModelRef | null> => {
    const curKey = cur ? modelKey(cur) : null, wn = b.role === ROLE_WORKER ? b.name : undefined
    if (wn) {
      const kb = bKey(b.swarmId, wn), pending = state.pendingModels.get(kb)
      if (pending) {
        state.pendingModels.delete(kb); const pk = modelKey(pending)
        if (pk !== curKey && !isExhausted(pk)) {
          try {
            const next = fitVariant(cur, pending, await getVariants(sid, pk))
            await db.callSession(sid, "switchModel", { model: next })
            db.updateWorker(b.swarmId, wn, "model=?,variant=?,fallback_index=0", pk, next.variant ?? null)
            db.pushSystem(b.swarmId, `${b.name} fallback ${pk}`); db.recordDiag("MODEL_HOP_OK", "hop", b.swarmId, wn); return next
          } catch (e) { db.recordDiag("MODEL_HOP_FAIL", "hop", b.swarmId, wn, e) }
        }
      }
    }
    for (let i = wn ? (db.getWorker(b.swarmId, wn)?.fallbackIndex ?? 0) : (state.coordFallback.get(b.swarmId) ?? 0);;) {
      const fb = nextFallback(curKey, i); if (!fb) return null; i = fb.idx + 1
      const next = fitVariant(cur, fb.ref, await getVariants(sid, fb.key))
      try {
        await db.callSession(sid, "switchModel", { model: next })
        if (wn) db.updateWorker(b.swarmId, wn, "model=?,variant=?,fallback_index=?", fb.key, next.variant ?? null, i)
        else { putBounded(state.coordFallback, b.swarmId, i); deps.onModelChanged?.(sid, next) }
        db.pushSystem(b.swarmId, `${b.name} fallback ${fb.key}`); db.recordDiag("MODEL_HOP_OK", "hop", b.swarmId, wn); return next
      } catch (e) { db.recordDiag("MODEL_HOP_FAIL", "hop", b.swarmId, wn, e) }
    }
  }
  const runOfflineProbe = async () => {
    const list = db.all("SELECT * FROM swarms WHERE status='paused' AND pause_reason=?", "network_offline")
    if (!list.length) { state.offlineAt = state.probeStep = state.flapCount = 0; return }
    let ok = false; const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 3_000); tm.unref?.()
    try { const r = await fetch(state.probeOrigins.values().next().value ?? "https://models.dev", { method: "HEAD", redirect: "manual", signal: ac.signal }); ok = r.status >= 200 && r.status < 500 } catch {} finally { clearTimeout(tm) }
    if (!ok) { state.probeStep = Math.min(state.probeStep + 1, 2); armOfflineProbe(); return }
    const ts = db.now(), dt = state.offlineAt > 0 ? Math.max(0, ts - state.offlineAt) : 0
    state.offlineAt = state.probeStep = 0; state.lastResumeAt = ts
    if (dt > 0) for (const e of state.exhausted.values()) { e.until += dt; e.monoUntil += dt }
    for (const row of list) if (row.pause_reason !== "manual" && !(await isSessionHalted(row.coordinator_session_id))) {
      if (row.paused_at == null && dt > 0) db.shiftClock(row.id, dt, ts)
      db.recordDiag("NETWORK_RECOVERED", "probe", row.id); await ctx.hooks.resume(row.id, undefined, false, true)
    }
  }
  const armOfflineProbe = () => {
    if (state.probeTimer || state.flapCount >= 5 || !db.exists("FROM swarms WHERE status='paused' AND pause_reason=?", "network_offline")) {
      if (!state.probeTimer && state.flapCount < 5) state.offlineAt = state.probeStep = 0; return
    }
    const ms = Math.max(1_000, Math.round(PROBE_DELAYS[Math.min(state.probeStep, 2)] * (0.85 + Math.random() * 0.3)))
    state.probeTimer = setTimeout(() => { state.probeTimer = null; void runOfflineProbe() }, ms); state.probeTimer.unref?.()
  }
  const onRetry = async (sid: string, ev: Record<string, any>) => {
    if (!isRec(ev)) return; const b = deps.getBinding(sid); if (!b || !db.getActiveSwarm(b.swarmId)) return
    const evAttempt = isNum(ev.attempt) ? ev.attempt : 0, attempt = Math.max((state.retryCount.get(sid) ?? 0) + 1, evAttempt)
    putBounded(state.retryCount, sid, attempt, 256)
    const dc = isRec(ev.decision) ? ev.decision : {}, delay = isNum(dc.delay) ? dc.delay : 0
    const info = classifyErr(ev.error); if (info.kind === "other") return
    const noteRetry = (dMs: number) => { putBounded(state.retryInfos, sid, { attempt, delayMs: dMs, reason: info.reason, at: db.now() }, 256); db.emitRoster(b.swarmId) }
    const clearRetry = () => { if (state.retryInfos.delete(sid)) db.emitRoster(b.swarmId) }
    const evModel = readModelRef(ev.model), curRef = currentModelRef(sid, b), ttl = delay > TTL_RL_MS ? delay : undefined
    if (dc.retry === false && info.kind !== "hard_billing") { clearRetry(); if (info.kind !== "network_offline") markExhausted(curRef ? modelKey(curRef) : null, info, ev.error, ttl); return }
    if (dc.retry === true && evModel && curRef && modelKey(evModel) !== modelKey(curRef)) {
      markExhausted(modelKey(curRef), info, ev.error, ttl); syncModelFromContext(sid, evModel)
      if (b.role === ROLE_COORD) deps.onModelChanged?.(sid, evModel); noteRetry(delay); return
    }
    const cur = evModel ?? curRef
    if (info.kind === "network_offline") {
      if (dc.retry === true && delay > 5_000) { db.recordDiag("RETRY_CONFLICT", "retry", b.swarmId, b.role === ROLE_WORKER ? b.name : undefined); noteRetry(delay); return }
      if (attempt === 1 && !state.offlineAt && delay <= 5_000) {
        const d = delay >= 1 && delay <= 5_000 ? delay : 800 + Math.floor(Math.random() * 401)
        ev.decision = { retry: true, delay: d }; noteRetry(d); return
      }
      const hop = extractErrorInfo(ev.error).status === 200 && !state.offlineAt ? await tryModelHop(sid, b, cur) : null
      if (hop) { ev.model = hop; ev.error = null; ev.decision = { retry: true, delay: 250 }; noteRetry(250) }
      else { ev.decision = { retry: false }; clearRetry() }
      return
    }
    if (info.kind === "transient_rate_limit" && attempt < 2 && delay <= 15_000) {
      const d = Math.min(delay || 1_500, 5_000) + Math.floor(Math.random() * 500)
      ev.decision = { retry: true, delay: d }; noteRetry(d); return
    }
    markExhausted(cur ? modelKey(cur) : null, info, ev.error, ttl); const hop = await tryModelHop(sid, b, cur)
    if (hop) { ev.model = hop; ev.error = null; ev.decision = { retry: true, delay: 250 }; noteRetry(250) }
    else { ev.decision = { retry: false }; clearRetry(); db.recordDiag("ALL_MODELS_EXHAUSTED", "retry", b.swarmId, b.role === ROLE_WORKER ? b.name : undefined, ev.error) }
  }
  const listModels = async () => {
    const rows = await fetchModelRows(deps.getCtx(), 2_000), ts = db.now(), seen = new Set<string>()
    const out: Array<{ id: string; provider: string; blocked?: boolean; ttlS?: number; reason?: string }> = []
    const add = (provider: string, id: string) => {
      const full = provider ? `${provider}/${id}` : id; if (!id || seen.has(full)) return; seen.add(full)
      const e = isExhausted(full); out.push(cleanObj({ id, provider, blocked: e ? true : undefined, ttlS: e ? toSec(e.until, ts) : undefined, reason: e?.code }))
    }
    if (rows) for (const r of rows) if (isRec(r) && isStr(r.id)) add(isStr(r.providerID) ? r.providerID : "", r.id)
    if (!out.length) for (const s of [...Object.values(tiers), ...fallbacks, ...state.exhausted.keys()]) { const r = parseRef(s); if (r) add(r.providerID, r.id) }
    return out
  }
  return {
    parseRef, isExhausted, markExhausted, clearExhausted, nextFallback, getVariants, isCoordExhausted,
    classifyErr, currentModelRef, syncModelFromContext, noteCoordModelSwitch, tryModelHop, armOfflineProbe, onRetry, listModels,
  }
}
export type Failover = ReturnType<typeof createFailover>
