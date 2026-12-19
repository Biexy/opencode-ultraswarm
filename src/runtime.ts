import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { postMessage, readBoard as rBd, type BoardReadItem, type ReadBoardResult } from "./board.ts"
import { formatBoardFrame, formatWakeupDelta, formatWorkerInitPrompt } from "./charter.ts"
import { redactUiToken } from "./commands.ts"
import { acquireLeases as aLs, heartbeatLeases, listHolderWritePaths as lHW, listLeases, pathsOverlap as pOv, pruneExpiredLeases, releaseLeases } from "./leases.ts"
import { inferMessageKind, mentionKeysFor as mK, parseMentions } from "./mentions.ts"
import { applyPolicyRedact, checkPolicyCanSpawn, getSwarmPolicies, isSessionHalted as iSH, notifyPolicySpawn } from "./policy.ts"
import { assertValidWorkerName, normalizeRelPath, redactSecrets } from "./security.ts"
import { capSet as cSt0, pruneFinishedSwarms, shiftSwarmClock, type SwarmStore } from "./store.ts"
import type {
  BarrierRecord as Br, CallerContext as Cc, CheckpointRecord as Ck, DiagCode as Dc, DiagEntry as De, DoctorCounters as Dct,
  LeaseMode as Lm, LeaseRecord as Lr, MergeMode as Mm, MessageKind as Mk, ModelRef as Mr, SalvageInfo as Si, SessionBinding as Sb,
  SwarmConfig as Sc, SwarmRecord as Sw, UiBarrier as Ub, UiSnapshotInput as Usi, V2Context as V2, WorkerRecord as Wk, WorkspaceMode as Wm,
} from "./types.ts"
import {
  CKPT_ID_RE as ckIR, ckptRefName, gitBaseRestoreCheck, gitCommitSha as gCS, gitHasCommit, gitRepointBranch, gitResetHard,
  gitUpdateRef, inspectWorktree, mergeWorktree, removeWorktree, resolveWorkspace, salvageWorktree, tryGitHead as tGH, type MergeResult, type WorkspaceInfo,
} from "./worktree.ts"
type S = string; type N = number; type B = boolean; type U = unknown; type R = Record<S, U>; type Ra = Record<S, any>; type Tm = ReturnType<typeof setTimeout>
type MR = MergeResult & { hint?: S }; type CW = { s: N; m: B; d: B }; type WO = { fc?: B; ap?: B }
type PL = { i: S; h: N; n: N; g: S }; type EX = { u: N; m: N; r: S; k: ProviderErrorKind; c: S }; type PI = { reason: S; provider?: S; model?: S }
export interface RuntimeDeps {
  store: SwarmStore; config: Sc; getCtx: (s?: S) => V2 | undefined; bindSession: (s: S, b: Sb) => void; unbindSession: (s: S) => void
  getBinding: (s: S) => Sb | undefined; getCaller?: (s: S) => Cc | undefined; onModelChanged?: (s: S, r: Mr) => void
  onSwarmsChanged?: (n: N) => void; onSwarmStopped?: (c: S, r: S) => void; emitUi?: (e: S, d: U) => void; recovered?: Set<S>; now?: () => N }
export type ProviderErrorKind = "hard_billing" | "transient_rate_limit" | "network_offline" | "other"
export interface ProviderErrorInfo { kind: ProviderErrorKind; scope: "provider" | "model"; reason: S }
export interface AddWorkersInput {
  name: S; brief: S; tasks?: S[]; n?: N; homogeneous?: B; agent?: S; model?: S; tier?: S; variant?: S
  workspace?: Wm; baseRef?: S; leases?: S[]; readLeases?: S[]; leaseMode?: Lm; readOnly?: B; dryRun?: B }
export interface WaitInput { since?: N; mentionsOnly?: B; waitFor?: S[] }
export interface WaitResult {
  ok?: B; parked: B; since: N; head: N; nextSince: N; after_seq?: N; messages?: BoardReadItem[]; barrier_met?: B; barrier_broken?: B
  reason?: S; provider?: S; model?: S; done?: S[]; pending?: S[]; failed?: S[]; salvage?: R; error?: S; hint?: S }
const { max: mx, min: mn0, floor: fl0, round: rn0, ceil: cl0 } = Math, isA = Array.isArray, jS = JSON.stringify, U0 = undefined, N0 = null, sTo = setTimeout
const isS = (v: U): v is S => typeof v === "string", isN = (v: U): v is N => typeof v === "number" && Number.isFinite(v), isR = (v: U): v is R => !!(v && typeof v === "object" && !isA(v))
const C = "coordinator", W = "worktree", WK = "worker", A0 = "active", W0 = "working", I0 = "waiting", S0 = "stopped", K0 = "killed", P0 = "paused", B0 = "blocker"
const BE = "billing_exhausted", RL = "rate_limited", NO = "network_offline" as const, RS = "restarted", DL = "deleted", CF = "coordinator_failed"
const HB0 = "hard_billing" as const, TRL = "transient_rate_limit" as const, SE = "no active swarm", SWI = "swarm_id=? AND ", WR = `${SWI}name=?`, AP = "status IN ('active','paused')"
const SA = "status='active'", PRN = "pause_reason=NULL", WPN = "worktree_path=NULL", FBR = `FROM barriers WHERE ${SWI}`, BO = `${FBR}status='open'`, FSW = "FROM swarms WHERE ", FWK = "FROM workers WHERE "
const FCK = "FROM checkpoints WHERE swarm_id=?", FMM = "FROM messages m JOIN message_mentions mm ON mm.swarm_id=m.swarm_id AND mm.seq=m.seq WHERE m.swarm_id=? "
const WSM = "wait_since=MAX(wait_since,last_read_seq)", LA = "last_activity_at=?", LRM = "last_read_seq=MAX(last_read_seq,?)", OD = " ORDER BY created_at DESC,rowid DESC"
const TB = 900_000, TR = 60_000, PRD = [5_000, 15_000, 30_000], VO = ["low", "medium", "high", "max"], NF = { ok: false, reason: "not_found" as const }, NP = { ok: false, reason: "noop" as const }, OK = { ok: true }
const BT = new Set("go-access quota budget-limit model-budget-limit go-limit free-limit chatgpt-limit chatgpt-workspace-limit".split(" "))
const BRK = new Set([BE, RL, "max_turns", "interrupted", "manual", "stalled", RS]), BLC = new Set(["budget_warned", "read_only", "mentions_only", "dirty"])
const ENO = /^(?:E(?:NOENT|ACCES|PERM|BUSY|NOTEMPTY|EXIST|CONN(?:RESET|REFUSED)|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|PROTO)|SQLITE_(?:BUSY|CORRUPT|NOTADB))$/
const CRD = /insufficient[_ -]?(?:balance|credits|funds)|payment required|out of credits/i
const BLL = /insufficient[_ -]?quota|billing|quota[_ -]?exhausted|package has expired|free usage exceeded|"1113"|"130[89]"|"1310"/i
const AUT = /revoked|invalid.*key|deactivated|subscription[\s\S]{0,40}(?:ended|expired)|workspace.*ended/i
const SHR = /retry (?:after|in)|per (?:minute|second)|\b[rt]pm\b/i, EOF = /without finish_reason|unexpected eof|premature close/i
const NET = new RegExp(
  "\\b(?:E(?:NOTFOUND|AI_AGAIN|PIPE|PROTO|(?:SOCKET)?TIMEDOUT|CONN(?:RESET|REFUSED|ABORTED)|(?:HOST|NET)UNREACH)|UND_ERR_\\w*(?:TIMEOUT|SOCKET|ABORTED)" +
  "|ERR_(?:(?:SOCKET_CONNECTION|TLS_HANDSHAKE)_TIMEOUT|STREAM_PREMATURE_CLOSE)|FailedToOpenSocket|UnableToConnect)\\b" +
  "|fetch failed|no such host|socket hang up|cannot connect|network(?: is)? (?:unreachable|error|down)|connection ?(?:reset|refused|closed)|tls handshake", "i", )
const RLR = /rate[_ -]?limit|too many requests|overloaded|capacity|resource[_ -]?exhausted|\b429\b|\b503\b/i, URLR = /https?:\/\/[a-zA-Z0-9._:\-[\]]+/
const SC: Record<S, S> = { working: "work", waiting: "wait", paused: "paused", stopped: "stop" }
const PT: Record<S, S> = Object.fromEntries(
  "network_offline:net restarted:rst billing_exhausted:bill rate_limited:rl max_turns:turn interrupted:int manual:man stalled:stl halted:hlt"
    .split(" ").map((x) => { const [k, v] = x.split(":"); return [k, `P:${v}`] }), )
const HK = "Merge or force:true.", HB = "Check status or respawn w/ base_ref.", HBR = "Brief <40c: goal, files, done."
const MH: Array<[S, S]> = [["dirty worktree", "Commit/clean wt."], ["dirty base", "Commit/stash base."], ["unleased", "Revert unleased."], ["fast-forward", "Use mode='squash'."]]
const sDir = (a: S, b: S) => { const x = path.resolve(a), y = path.resolve(b); return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y }
const eM = (e: U) => (e instanceof Error ? e.message : String(e)), uid = (p: S) => `${p}_${crypto.randomBytes(6).toString("hex")}`
const num = (v: U) => (isN(v) ? v : 0), str = (v: U) => (v == N0 ? N0 : String(v)), clp = (v: N, h: N) => mn0(h, mx(0, fl0(v)))
const cap = (s: S, n: N) => (s.length <= n ? s : `${s.slice(0, n - 3)}...`), slp = (ms: N) => new Promise<void>((r) => { sTo(r, ms) })
const cln = <T extends Ra>(o: T): T => { for (const k in o) if (o[k] === U0) delete o[k]; return o }
const put = <K, V>(m: Map<K, V>, k: K, v: V, c = 128) => { if (m.has(k)) m.delete(k); else if (m.size >= c) { const f = m.keys().next().value; if (f !== U0) m.delete(f) }; m.set(k, v) }
const fl = (reason: S, conflicts?: S[], hint?: S) => cln({ ok: false as B, reason, conflicts, hint })
const mkM = (mode: Mm, ok: B, reason: S, x?: Partial<MR>): MR => ({ ok, mode, clean: ok, merged: false, files: [], violations: [], conflicts: [], reason, ...x })
const mH = (r: MergeResult) => r.ok ? U0 : r.conflicts.length ? "Resolve conflict or respawn." : MH.find(([k]) => (r.reason ?? "").includes(k))?.[1]
const mkK = (r: Mr) => `${r.providerID}/${r.id}`, mM = <V = N, K = S>() => new Map<K, V>(), mSt = <T = S>() => new Set<T>(), ttlS = (u: N, t: N) => mx(1, cl0((u - t) / 1000))
const bBk = (b: { dn: S[]; fd: S[]; pd: S[]; bl0?: PI; sv0: R }, barrier?: S) => cln({
  barrier_broken: true, barrier, reason: b.bl0?.reason, provider: b.bl0?.provider, model: b.bl0?.model,
  failed: b.fd, done: b.dn, pending: b.pd, salvage: Object.keys(b.sv0).length ? b.sv0 : U0, hint: HB, })
const mR = <T>(r: R): T => {
  const o: R = {}
  for (const [k, v] of Object.entries(r)) {
    if (k === "seq_head" || ((k === "pause_reason" || k === "paused_at") && v == N0)) continue
    if (k === "wait_for_json") o.waitFor = JSON.parse(String(v || "[]")); else o[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = BLC.has(k) ? !!v : (v ?? N0) }
  return o as T }
const pMS = (sp: S, tiers: Record<S, S> = {}, ev?: S): Mr | null => {
  const t = sp.trim(), ci = !t.includes("/") ? t.indexOf(":") : -1, b0 = ci > 0 ? t.slice(0, ci) : "", t0 = isS(tiers[t]) ? tiers[t] : ""
  const hit = !t0 && b0 && isS(tiers[b0]) ? tiers[b0] : "", rw = (t0 || hit || t).trim(), s = rw.indexOf("/"); if (s <= 0 || s === rw.length - 1) return N0
  const providerID = rw.slice(0, s), rt = rw.slice(s + 1), c = rt.indexOf(":"), id = c > 0 ? rt.slice(0, c) : rt, variant = ev?.trim() || (hit ? t.slice(ci + 1).trim() : "") || (c > 0 ? rt.slice(c + 1) : "")
  return cln({ providerID, id, variant: variant || U0 }) }
const fMR = async (ctx: V2 | undefined, ms = 2_000): Promise<R[] | null> => {
  const md = ctx?.model; if (typeof md?.list !== "function") return N0; let tm: Tm | undefined
  try {
    const rw = await Promise.race([Promise.resolve(md.list()), new Promise<never>((_, j) => { tm = sTo(() => j(0), ms); tm.unref?.() })])
    return isA(rw) ? rw : isR(rw) && isA(rw.data) ? rw.data : N0
  } catch { return N0 } finally { if (tm) clearTimeout(tm) } }
const ePt = (err: U) => {
  const o = (v: U): R => (isR(v) ? v : {}), e = o(err), da = o(e.data), ca = o(e.cause), cc = o(ca.cause), rp = o(e.response), xs = [e, da, ca, cc, rp]
  const g = (k: S) => xs.map((x) => x[k]).filter((v): v is S => isS(v) && !!v).join(" ")
  const t = String(e.type ?? da.type ?? ca.type ?? e.name ?? ""), st = xs.flatMap((x) => [x.status, x.statusCode]).find(isN) ?? 0, cd = g("code")
  let bd = ""; if (isS(rp.body)) bd = rp.body; else if (rp.body != N0) try { bd = jS(rp.body) } catch {}
  const m = isS(err) ? err : [g("message"), isS(e.reason) ? e.reason : "", bd].filter(Boolean).join(" "); let ori: S | null = N0
  for (const c of [...xs.map((x) => x.url), m]) if (isS(c)) {
    const u = URLR.exec(c); if (u) try { const p = new URL(u[0]); if (/^https?:$/.test(p.protocol)) { ori = p.origin; break } } catch {} }
  return { t, st, cd, m, eno: cd.split(/\s+/).find((x) => ENO.test(x)), hst: st >= 100 && st <= 599 ? fl0(st) : U0, ori } }
const cPE = (err: U): ProviderErrorInfo => {
  const { t, st, cd, m } = ePt(err), r = t || (st ? `HTTP ${st}` : cap(m || "provider error", 80)), mk = (kind: ProviderErrorKind, scope: "provider" | "model" = "provider") => ({ kind, scope, reason: r })
  if (t.startsWith("provider.") && BT.has(t.slice(9))) return mk(HB0, t === "provider.model-budget-limit" ? "model" : "provider")
  if (st === 402) return mk(HB0); if (t === "provider.invalid-output" && EOF.test(m)) return mk(NO)
  if (st === 502 || st === 504 || (st >= 520 && st <= 524)) return mk(TRL)
  if (!(st >= 400 && st < 500 && st !== 408) && (t === "provider.transport" || t === "provider.timeout" || EOF.test(m) || NET.test(`${cd} ${m}`) || ((st === 0 || st === 408) && /timed? ?out/i.test(m)))) return mk(NO)
  const ai = /^AI\.Error/i.test(t), au = AUT.test(m), cr = CRD.test(m), i4 = st === 429 || /\b429\b/.test(m)
  if ((t === "provider.auth" || st === 401 || st === 403 || ai) && au) return mk(HB0)
  if ((st === 401 || st === 403 || i4 || ai || /\b40[13]\b/.test(m)) && (cr || BLL.test(m)) && !(i4 && SHR.test(m))) return mk(HB0, st === 401 || cr || au ? "provider" : "model")
  return mk(t === "provider.rate-limit" || st === 429 || st === 503 || RLR.test(m) ? TRL : "other", "model") }
const fitV = (f: Mr | null, { providerID, id, variant: tv }: Mr, vs: Set<S> | null): Mr => {
  let v = f && f.providerID !== providerID ? tv : (tv ?? f?.variant)
  if (v && vs !== N0 && !vs.has(v)) { const o = VO.indexOf(v); v = U0; for (let j = o - 1; j >= 0; j--) if (vs.has(VO[j])) { v = VO[j]; break } }
  return cln({ providerID, id, variant: v }) }
const refO = (v: U): Mr | null => isR(v) && isS(v.providerID) && isS(v.id) && v.providerID && v.id ? cln({ providerID: v.providerID, id: v.id, variant: isS(v.variant) && v.variant ? v.variant : U0 }) : N0
const cRt = (d: RuntimeDeps) => {
  const st = d.store, cfg = d.config, dd = cfg.data_dir, lTtl = cfg.lease_ttl_ms, mtW = cfg.max_turns_per_worker, fbs = cfg.fallback_models, trs = cfg.tiers, rPt = cfg.redact_patterns
  const gB = d.getBinding, gC = d.getCtx, oS = (s: S) => gC(s)?.session, sc = (s: S, m: keyof NonNullable<V2["session"]>, x?: R) => (oS(s)?.[m] as ((a: R) => Promise<U>) | undefined)?.({ sessionID: s, ...x })
  const cS = (x: Sw) => x.coordinatorSessionId, wP = (w: Wk) => w.worktreePath, isW = (w: Wk) => w.workspace === W, isRn = (w: Wk) => w.state === P0 && (w.pauseReason === NO || w.pauseReason === RS)
  const bs = mM(), wg = mSt(), cd = mSt(), sl = mSt(), cw = mM<CW>(), lp = mM<{ s: N; m: B }>(), pl = mM<PL>(), cm = mM<1>(), id0 = mM()
  const ex = mM<EX>(), pr = mM<PI>(), cf = mM(), rc = mM(), ws0 = mM(), tg = mM(), sv = mM<Si>(), rP = mSt(), cD = mM<S>(), pO = mSt(), vc = mM<Set<S> | null>(), rec = d.recovered ?? mSt(), dg: De[] = []
  const cnt: Dct = { rpc_drops: 0, send_err: 0, prune_err: 0, pump_err: 0, ckpt_err: 0, sse_bp_drops: 0, git_err: 0 }
  let vAt = 0, oAt = 0, pSt = 0, flp = 0, lRs = 0, nTm: Tm | null = N0
  const nw = () => (d.now ? d.now() : Date.now()), mn = () => (d.now ? d.now() : (globalThis.performance?.now() ?? Date.now())); let lW = nw(), lM = mn()
  const em = (e: S, x: U) => d.emitUi?.(e, x), emI = (e: S, swarmId: S) => em(e, { swarmId }), er = (i: S) => emI("roster.updated", i), es = (x: U) => em("swarm.updated", x)
  const q = (s: S, ...v: U[]) => st.get<Ra>(s, ...(v as any)), qa = (s: S, ...v: U[]) => st.all<Ra>(s, ...(v as any)), qr = (s: S, ...v: U[]) => st.run(s, ...(v as any))
  const qn = (s: S, ...v: U[]) => +(Object.values(q(s, ...v) ?? {})[0] ?? 0), gQ = (s: S, ...v: U[]) => !!q(`SELECT 1 ${s} LIMIT 1`, ...v), qS = (w: S, ...v: U[]) => q(`SELECT * ${FSW}${w}`, ...v)
  const qaS = (w: S, ...v: U[]) => qa(`SELECT * ${FSW}${w}`, ...v).map(mR<Sw>), rB = (s: S) => { const b = gB(s); if (!b) throw new Error(SE); return b }
  const bk = (i: S, n: S) => `${i}:${n}`, mC = () => clp(cfg.max_concurrent, 8) || 1, dBK = (i: S, n: S, f = 3) => { const k = bk(i, n); if (f & 1) pr.delete(k); if (f & 2) sl.delete(k) }
  const gU = (rr: S, r: S, sh: S | null) => gitUpdateRef(rr, dd, r, sh), rel = (i: S, n: S, r: S) => releaseLeases(st, i, n, r)
  const hb = (i: S, n: S, t = nw()) => heartbeatLeases(st, i, n, lTtl, t), lsL = (i: S, t = nw()) => listLeases(st, i, { now: t }), syN = () => { d.onSwarmsChanged?.(qn(`SELECT COUNT(*) ${FSW}${SA}`)) }
  const rDg = (code: Dc, op: S, swarm_id?: S, worker?: S, err?: U) => {
    const p = err !== U0 ? ePt(err) : N0
    dg.push(cln({ ts: nw(), code, op, swarm_id: swarm_id || U0, worker: worker || U0, errno: p?.eno, status: p?.hst })); if (dg.length > 32) dg.shift() }
  const clErr = (e: U) => {
    const i = cPE(e); if (oAt > 0 && i.kind === TRL && i.scope === "provider") return { kind: NO, scope: "provider" as const, reason: i.reason }
    if (i.kind === NO) { const o = ePt(e).ori; if (o && pO.size < 8) pO.add(o) }; return i }
  const rdx = (t: S, s?: S) => redactSecrets(t, { extraPatterns: rPt, policyRedact: (x) => applyPolicyRedact(x, s) })
  const pm = (swarmId: S, sender: S, kind: Mk, mentions: S[], text: S, replyTo: N | null = N0, sessionId?: S) => postMessage(st, { swarmId, sender, kind, mentions, text, replyTo, sessionId, redactOptions: { extraPatterns: rPt } })
  const sy = (i: S, t: S, m: S[] = [], k: Mk = "system") => pm(i, "system", k, m, t, N0, gs(i)?.coordinatorSessionId), sB = (i: S, m: S) => sy(i, `@${C} [blocker] ${m}`, [C], B0)
  const bE = async (i: S, t: S, sk = false) => { sB(i, t); const br = await eB(i), sw = gs(i); if (!sk && !br.w.has(C) && sw?.status === A0 && !cE(cS(sw)) && !cD.has(i)) await wk(i, C, t, { fc: true }) }
  const us = (i: S, c: S, ...v: U[]) => qr(`UPDATE swarms SET ${c},updated_at=? WHERE id=?`, ...v, nw(), i), uw = (i: S, n: S, c: S, ...v: U[]) => qr(`UPDATE workers SET ${c},updated_at=? WHERE ${WR}`, ...v, nw(), i, n)
  const pw = (i: S, n: S, s: S, p: S | null, x = "") => uw(i, n, `state='${s}',pause_reason=?${x}`, p), pS = (i: S, r: S) => ps(i, U0, r)
  const pW = async (i: S, sw: Sw | null, w: Wk, st1: S, p: S, svT: S | 0, fm: (r: S) => S, sk = false) => {
    const s = svT && sw ? await tSv(sw, w, svT) : N0; pw(i, w.name, st1, p, ",dirty=0")
    if (st1 === P0 && (p === "interrupted" || p === "stalled")) put(pr, bk(i, w.name), { reason: p }); er(i); await bE(i, fm(s ? s.refName : ""), sk); await fD(i) }
  const clM = (i: S, n: S) => uw(i, n, "merged_at=NULL,merged_commit=NULL,merged_branch_sha=NULL"), clD = (i: S) => { sl.delete(`${i}:deadlock`); id0.delete(i) }
  const shf = (i: S, dt: N, ts = nw()) => { if (isN(dt) && dt > 0) { shiftSwarmClock(st, i, dt, ts); const t = id0.get(i); if (t !== U0) id0.set(i, mn0(ts, t + fl0(dt))) } }
  const sC = () => {
    if (d.now) return; const w = Date.now(), m = globalThis.performance?.now() ?? w, j = (w - lW) - (m - lM); lW = w; lM = m
    if (j > 5_000) { for (const r of qa(`SELECT id ${FSW}${SA}`)) shf(r.id, j, w); rDg("CLOCK_SHIFT", "clock") } }
  const rv = (i: S, n: S, ts: N, x = "") => {
    if (!qr(`UPDATE workers SET state='waiting',dirty=1,${PRN},${WSM},${LA}${x},updated_at=? WHERE ${WR} AND state IN ('paused','stopped')`, ts, ts, i, n).changes) return false
    dBK(i, n); hb(i, n, ts); return true }
  const aC = (i: S, sq: N, c = 0) => { if (sq > 0) qr(`UPDATE swarms SET coord_read_seq=${c ? "? WHERE id=? AND coord_read_seq=?" : "MAX(coord_read_seq,?) WHERE id=?"}`, sq, i, ...(c ? [sq - 1] : [])) }
  const intr = (s: S) => sc(s, "interrupt", { resume: false })?.catch(() => {}), ur = (i: S, n: S, s: N, m: B) => rBd(st, { swarmId: i, since: s, excludeSender: n, mentions: m ? mK(n) : U0 }).messages
  const hB = (i: S, w: S) => gQ(`${BO} AND waiter=?`, i, w), brs = (i: S) => qa(`SELECT * ${BO} ORDER BY created_at ASC`, i).map(mR<Br>)
  const iBr = (id: S, sw: S, w: S, wf: S, nt: S, st1: S, af: N, t = nw()) => qr("INSERT OR REPLACE INTO barriers (id,swarm_id,waiter,wait_for_json,notify,status,after_seq,created_at) VALUES (?,?,?,?,?,?,?,?)", id, sw, w, wf, nt, st1, af, t)
  const cBr = (w: S, ...v: U[]) => qr(`UPDATE barriers SET status='cancelled',fired_at=? WHERE ${w}`, nw(), ...v)
  const sPk = (i: S, s: N, m: B, t = nw()) => iBr(`pk_${i}`, i, C, "[]", m ? "1" : "0", "parked", s, t), cPk = (i: S) => cBr(`${SWI}waiter=? AND status='parked'`, i, C)
  const gPk = (i: S) => {
    const c = cw.get(i); if (c) return c; const r = q(`SELECT after_seq,notify ${FBR}waiter=? AND status='parked' LIMIT 1`, i, C); if (!r) return U0
    const v: CW = { s: +(r.after_seq ?? 0), m: r.notify !== "0", d: false }; put(cw, i, v, 256); return v }
  const pC = (i: S, s: N, m: B, t = nw()) => { cd.delete(i); put(cw, i, { s, m, d: false }, 256); put(lp, i, { s, m }, 256); sPk(i, s, m, t) }
  const mBs = (s: S) => put(bs, s, mn(), 256), dS = (s: S) => { for (const x of [bs, wg, pl, cm, rc, ws0, tg] as Ra[]) x.delete(s) }
  const dC = (i: S, c?: CW, f?: B) => { if (c) c.d = true; else if (f) cSt0(cd, i, 256) }, inF = (s: S) => bs.has(s) || wg.has(s)
  const ins = (sw: Sw, w: Wk, wp: B) => inspectWorktree({ repoRoot: sw.repoRoot, dataDir: dd, worktreePath: wp ? wP(w) : U0, branch: w.branch, baseRef: w.baseRef })
  const rmW = (repoRoot: S | null, worktreePath: S, branch: S | null) => removeWorktree({ repoRoot, dataDir: dd, worktreePath, branch, deleteBranch: true }).catch(() => ({ removed: false, branchDeleted: false }))
  const tSv = async (sw: Sw, w: Wk, reason: S) => {
    const worktreePath = wP(w); if (!isW(w) || !worktreePath || !fs.existsSync(worktreePath)) return N0
    try { const i = await salvageWorktree({ repoRoot: sw.repoRoot, dataDir: dd, swarmId: sw.id, workerName: w.name, worktreePath, reason }); if (i) { put(sv, bk(sw.id, w.name), i); rDg("SALVAGE_OK", reason, sw.id, w.name) }; return i }
    catch (e) { cnt.git_err += 1; rDg("SALVAGE_FAIL", reason, sw.id, w.name, e); return N0 } }
  const wCk = async (sw: Sw, w: Wk) => { const i = await ins(sw, w, true); return { i, ok: w.mergedAt != N0 && w.mergedBranchSha != N0 && i.branchSha === w.mergedBranchSha, dt: i.exists && !i.clean } }
  const sf = (i: S) => { const r = qS("id=?", i); return r ? { sw: mR<Sw>(r), h: +(r.seq_head ?? 0), rd: +(r.coord_read_seq ?? 0) } : N0 }, gs = (i: S) => sf(i)?.sw ?? N0, pmR = (s: S, v?: S) => pMS(s, trs, v)
  const wR = (w: Wk) => { const k = bk(w.swarmId, w.name), r = pr.get(k), s = sv.get(k); return !r && !s ? w : cln({ ...w, pauseReason: r?.reason ?? w.pauseReason, salvageRef: s?.refName, salvage: s }) }
  const gw = (i: S, n: S) => { const r = q(`SELECT * ${FWK}${WR}`, i, n); return r ? wR(mR<Wk>(r)) : N0 }, lw = (i: S) => qa(`SELECT * ${FWK}swarm_id=? ORDER BY created_at ASC`, i).map((r) => wR(mR<Wk>(r)))
  const clP = (i: S, a = 0) => { const p = `${i}:`; for (const c of (a ? [pr, sv, rP, sl] : [pr, sv, rP]) as Ra[]) for (const k of [...c.keys()]) if (k.startsWith(p)) c.delete(k) }
  const isE = (s: S) => { const r = pmR(s), g = (k: S) => { const e = ex.get(k); return !e ? N0 : mn() >= e.m ? (ex.delete(k), N0) : e }; return r ? g(`${r.providerID}/*`) ?? g(mkK(r)) : g(s) }
  const mEx = (s: S | null | undefined, i: ProviderErrorInfo, err?: U, ttl?: N) => {
    if (oAt > 0) return; const r = s && i.kind !== "other" && i.kind !== NO ? pmR(s) : N0; if (!r) return
    const t = i.kind === HB0 ? TB : (ttl ? mn0(TB, mx(TR, fl0(ttl))) : TR), p = err !== U0 ? ePt(err) : N0
    put(ex, i.scope === "provider" ? `${r.providerID}/*` : mkK(r), { u: nw() + t, m: mn() + t, r: i.reason, k: i.kind, c: p?.hst ? `HTTP_${p.hst}` : (p?.eno ?? (i.kind === HB0 ? "BILLING_EXHAUSTED" : "RATE_LIMIT")) }) }
  const clE = (s?: S) => { const r = s ? pmR(s) : N0; if (!s) ex.clear(); else if (r) { ex.delete(mkK(r)); ex.delete(`${r.providerID}/*`) } }
  const nFb = (sk: S | null, fm = 0) => { for (let i = mx(0, fm); i < fbs.length; i++) { const r = pmR(fbs[i]), k = r ? mkK(r) : ""; if (r && k !== sk && !isE(k)) return { r, i, k } }; return N0 }
  const gV = async (s: S, k: S) => {
    const t = mn(); if (vAt > 0 && t - vAt < 300_000 && vc.has(k)) return vc.get(k) ?? N0
    const rs = await fMR(gC(s), 1_000); if (!rs) return N0; vc.clear(); vAt = t
    for (const r of rs) if (isR(r) && isS(r.id) && isS(r.providerID) && r.providerID) vc.set(`${r.providerID}/${r.id}`, isA(r.variants) ? new Set(r.variants.map((x) => (isR(x) && isS(x.id) ? x.id : "")).filter(Boolean)) : N0)
    return vc.get(k) ?? N0 }
  const cE = (cs: S) => { const m = d.getCaller?.(cs)?.model; return !!(m && isE(m)) }, hS = (i: S) => qn(`SELECT seq_head ${FSW}id=?`, i)
  const bP = ({ status, pausedAt, createdAt, maxMinutes, maxTokens, tokensUsed, maxCostUsd, costUsd }: Sw) => {
    sC(); const rn = status === P0 && pausedAt != N0 ? pausedAt : nw()
    return mx(maxMinutes > 0 ? (mx(0, rn - createdAt) / 60_000 / maxMinutes) * 100 : 0, maxTokens > 0 ? (tokensUsed / maxTokens) * 100 : 0, maxCostUsd && maxCostUsd > 0 ? (costUsd / maxCostUsd) * 100 : 0) }
  const mKs = (t: S) => { const ks = mK(t, false); return { ks, ph: ks.map(() => "?").join(",") } }
  const lD = (i: S, t: S, w: S) => {
    const { ks, ph } = mKs(t)
    return qn(`SELECT COALESCE(MAX(m.seq),0) ${FMM}AND mm.target IN (${ph}) AND (m.kind='brief' OR (m.sender IN ('${C}',?) AND m.kind='post') OR (m.sender='system' AND m.body LIKE '%[steer]%'))`, i, ...ks, w) }
  const bSt = (i: S, ts: readonly S[], a = 0, wr = C) => {
    const dn: S[] = [], fd: S[] = [], pd: S[] = [], sv0: R = {}; let bl0: PI | undefined
    for (const t of ts) {
      if (gQ(`FROM messages WHERE ${SWI}sender=? AND kind='done' AND seq>?`, i, t, mx(a, lD(i, t, wr)))) { dn.push(t); continue }
      const w = gw(i, t), p = w?.state === P0 ? (pr.get(bk(i, t)) ?? (w.pauseReason ? { reason: w.pauseReason } : U0)) : U0, bk0 = !!(p && BRK.has(p.reason))
      if (w && (w.state === K0 || w.state === S0 || bk0)) {
        fd.push(t); if (bk0 && !bl0) bl0 = p; const s = sv.get(bk(i, t)), { branch, lastReadSeq: lastSeq, pauseReason, state } = w
        if (s || branch) sv0[t] = cln({ reason: p?.reason ?? pauseReason ?? state, branch, lastSeq, salvageRef: s?.refName, salvageSha: s?.commitSha, dirtyCount: s?.dirtyCount, dirtyFiles: s?.dirtyFiles?.slice(0, 12) })
      } else pd.push(t) }
    return { dn, fd, pd, bl0, sv0 } }
  const hCy = (i: S, w: S, ts: readonly S[]) => {
    if (ts.includes(w)) return true; const ad = mM<S[]>(); for (const b of brs(i)) if (b.waiter !== w) ad.set(b.waiter, b.waitFor)
    const sn0 = mSt(), sk = [...ts]; while (sk.length) { const x = sk.pop()!; if (x === w) return true; if (!sn0.has(x)) { sn0.add(x); for (const n of ad.get(x) ?? []) sk.push(n) } }; return false }
  const sn = async (s: S, t: S, delivery: "queue" | "steer", resume = true) => {
    const x = oS(s), p = { sessionID: s, text: redactUiToken(t), resume, delivery, metadata: { ultraswarmInternal: true } }
    if (x?.synthetic) await x.synthetic(p); else if (x?.prompt) await x.prompt(p); else throw new Error("no prompt/synthetic") }
  const rt = async (sw: Sw, w: Wk, st1: "killed" | "stopped", dr: B, pre = false) => {
    const { sessionId: s, name: n, worktreePath: wp, branch: br } = w, iw = isW(w)
    if (!pre) { await intr(s); if (iw && wp && dr) await slp(150) }; await sc(s, "update", { archived: true })?.catch(() => {}); rel(sw.id, n, dr ? "kill" : "done")
    if (iw && wp && dr) { const rm = await rmW(sw.repoRoot, wp, br), cl = [rm.removed ? WPN : "", rm.branchDeleted ? "branch=NULL" : ""].filter(Boolean); if (cl.length) uw(sw.id, n, cl.join(",")) }
    dBK(sw.id, n, 1); pw(sw.id, n, st1, N0, ",dirty=0"); dS(s); d.unbindSession(s) }
  const cSt = (ws: readonly Wk[]) => { let wk = 0, wt = 0, ps = 0, kl = 0; for (const { state: x } of ws) if (x === W0) wk++; else if (x === I0) wt++; else if (x === P0) ps++; else if (x === K0) kl++; return { wk, wt, ps, kl } }
  const aPb = () => {
    if (nTm || flp >= 5 || !gQ(`${FSW}status='paused' AND pause_reason=?`, NO)) { if (!nTm && flp < 5) oAt = pSt = 0; return }
    nTm = sTo(() => { nTm = N0; void rPb() }, mx(1_000, rn0(PRD[mn0(pSt, 2)] * (0.85 + Math.random() * 0.3)))); nTm.unref?.() }
  const rPb = async () => {
    const ls = qaS("status='paused' AND pause_reason=?", NO); if (!ls.length) { oAt = pSt = flp = 0; return }
    let ok = false; const ac = new AbortController(), tm = sTo(() => ac.abort(), 3_000); tm.unref?.()
    try { const r = await fetch(pO.values().next().value ?? "https://models.dev", { method: "HEAD", redirect: "manual", signal: ac.signal }); ok = r.status >= 200 && r.status < 500 } catch {} finally { clearTimeout(tm) }
    if (!ok) { pSt = mn0(pSt + 1, 2); aPb(); return }
    const ts = nw(), dt = oAt > 0 ? mx(0, ts - oAt) : 0; oAt = pSt = 0; lRs = ts; if (dt > 0) for (const e of ex.values()) { e.u += dt; e.m += dt }
    for (const sw of ls) if (sw.pauseReason !== "manual" && !(await iSH(cS(sw)))) { if (sw.pausedAt == N0 && dt > 0) shf(sw.id, dt, ts); rDg("NETWORK_RECOVERED", "probe", sw.id); await rs(sw.id, U0, false, true) } }
  const icp = (s: S) => gQ(`FROM swarms s JOIN barriers b ON b.swarm_id=s.id WHERE s.coordinator_session_id=? AND s.${SA} AND b.waiter='coordinator' AND b.status='parked'`, s)
  const smf = (s: S, m: S | Mr | null | undefined) => {
    const r = isS(m) ? pmR(m) : refO(m), b = r ? gB(s) : U0; if (!r || !b || b.role !== WK) return
    const { swarmId: id, name: nm } = b, w = gw(id, nm), k = mkK(r); if (w && w.state !== K0 && (w.model !== k || (r.variant ?? N0) !== (w.variant ?? N0))) { uw(id, nm, "model=?,variant=?", k, r.variant ?? N0); er(id) } }
  const oT = (s: S) => {
    ws0.delete(s); const b = gB(s); if (!b || b.role !== C) return; const x = sf(b.swarmId); if (!x || x.sw.status !== A0 || inF(s) || cw.has(x.sw.id) || icp(s)) return
    const { sw: { id }, rd } = x; if (hB(id, C) || lw(id).some((w) => w.state === W0 || w.state === I0)) { const p = lp.get(id); pC(id, mx(rd, p?.s ?? 0), p?.m ?? true) } }
  const gS = (i: S) => { sC(); const x = sf(i); return x ? { swarm: x.sw, head: x.h, budgetPct: bP(x.sw), workers: lw(i), leases: lsL(i), barriers: brs(i) } : N0 }
  const cPl = (s: S) => {
    const ps0 = getSwarmPolicies(); if (!ps0.length) return N0
    const rq = { callerSessionId: s, rootSessionId: s, swarmId: "", worker: C, agent: d.getCaller?.(s)?.agent ?? "", workspace: cfg.default_workspace, activeCount: 0 }
    const pd: Array<Promise<[Dc, S] | null>> = [], H = "halted by policy"
    const ck = (fn: () => U, okF: (v: U) => [Dc, S] | null, erF: (e: U) => [Dc, S]) => {
      let r: U; try { r = fn() } catch (e) { const d0 = erF(e); rDg(d0[0], "start"); throw new Error(d0[1]) }
      if (r && typeof (r as Promise<U>).then === "function") pd.push((r as Promise<U>).then(okF, erF))
      else { const d0 = okF(r); if (d0) { rDg(d0[0], "start"); throw new Error(d0[1]) } } }
    for (const x of ps0) {
      ck(() => x.isHalted?.(s), (v) => (v ? ["POLICY_HALT", H] : N0), () => ["POLICY_HALT", H])
      ck(() => x.canSpawn?.(rq), (v) => (v === false || (isR(v) && "allowed" in v && !v.allowed) ? ["POLICY_DENY", (isR(v) && str(v.reason)) || `policy deny ${x.id}`] : N0), (e) => ["POLICY_DENY", `policy ${x.id}: ${eM(e)}`]) }
    return pd.length ? Promise.all(pd).then((xs) => xs.find(Boolean) ?? N0) : N0 }
  const eB = async (id: S) => {
    const f: S[] = [], w = mSt()
    for (const { id: bid, waitFor: wf, notify, waiter, afterSeq } of brs(id)) {
      const who = notify ?? waiter
      const o = st.transaction(() => {
        if (q("SELECT status FROM barriers WHERE id=?", bid)?.status !== "open") return N0
        const st0 = bSt(id, wf, afterSeq ?? 0, waiter); if (!st0.fd.length && st0.dn.length !== wf.length) return N0
        const bk0 = st0.fd.length > 0; if (bk0) cBr("id=?", bid); else qr("UPDATE barriers SET status='fired',fired_at=? WHERE id=?", nw(), bid)
        const nt = jS(bk0 ? bBk(st0, bid) : { barrier_met: true, barrier: bid, done: wf }); sy(id, `@${who} ${nt}`, [who], bk0 ? B0 : "system"); return { bl0: st0.bl0, nt } })
      if (!o) continue; f.push(bid)
      const sw = gs(id); if (!(who === C && ((o.bl0 && sw && cE(cS(sw)) && !nFb(N0)) || cD.has(id))) && await wk(id, who, o.nt, { fc: true })) w.add(who) }
    return { f, w } }
  const wk = async (id: S, nm: S, nt?: S, o?: WO) => {
    const x = sf(id), sw = x?.sw, isC = nm === C; if (!sw || (sw.status !== A0 && !(o?.ap && isC && sw.status === P0))) return false
    const w = isC ? N0 : gw(id, nm), c = isC ? gPk(id) : U0; if (isC ? (!c && !o?.fc) : (!w || (w.state !== I0 && w.state !== W0))) return false
    const cs = cS(sw), s = isC ? cs : w!.sessionId; if (inF(s) || (!isC && w!.state !== I0)) { if (isC) dC(id, c, o?.fc); else uw(id, nm, "dirty=1"); return false }
    wg.add(s); const g = tg.get(s) ?? 0
    try {
      if (await iSH(cs)) return false
      const sn0 = isC ? (c ? c.s : x!.rd) : w!.waitSince, ps0 = ur(id, nm, sn0, isC ? (c ? c.m : true) : w!.mentionsOnly); if (!ps0.length && !nt) return false
      const dl = formatWakeupDelta({ headSeq: hS(id), state: sw.status, budgetPct: bP(sw), posts: ps0, note: nt })
      if (isC) { if (c) c.d = false; cd.delete(id); cw.delete(id); lp.delete(id); cPk(id) } else uw(id, nm, `state='working',dirty=0,${LA}`, nw())
      mBs(s); await sn(s, dl.text, "queue"); const m = dl.deliveredMaxSeq > 0 ? dl.deliveredMaxSeq : sn0
      if (isC) aC(id, m); else { if (m > 0) uw(id, nm, LRM, m); id0.delete(id) }; return true
    } catch (e) {
      cnt.send_err += 1; rDg("SEND_ERR", "wake", id, isC ? U0 : nm, e)
      if ((tg.get(s) ?? 0) === g) { bs.delete(s); if (!isC) uw(id, nm, "state='waiting',dirty=1") }; if (isC) dC(id, c, o?.fc); return false
    } finally { wg.delete(s) } }
  const kW = async (id: S, nm: S, rsn = "killed", f = false) => {
    const sw = gs(id), w = gw(id, nm); if (!sw || !w) return { ok: false as B, error: `worker not found: ${nm}` }
    const { branch, worktreePath, state: t } = w, bK = (error: S, df?: S[]) => cln({ ok: false as B, error, branch, worktreePath, dirtyFiles: df?.length ? df : U0, hint: HK })
    if (isW(w) && (worktreePath || branch) && !f && t !== K0) {
      try {
        const { i, ok, dt } = await wCk(sw, w); if (w.mergedAt != N0 && (dt || !ok)) clM(id, nm)
        if (dt) return bK(`dirty worktree (${i.dirtyFiles.length || "unverified"})`, i.dirtyFiles)
        if (!ok && (i.aheadCount > 0 || !!(branch && ((i.exists && !i.branchSha) || (i.branchSha && !i.baseSha))))) return bK(`unmerged commits (${i.aheadCount})`)
      } catch (e) { return bK(`inspect failed: ${eM(e)}`) } }
    const salvage = (f ? await tSv(sw, w, "force_kill") : N0) ?? U0; await rt(sw, w, K0, true); dBK(id, nm, 2); ws0.delete(cS(sw))
    sy(id, `killed ${nm} (${rsn}${salvage ? `, salvaged ${salvage.refName}` : ""})`); await eB(id); er(id); return cln({ ok: true as B, killed: nm, salvage }) }
  const stS = async (id: S, rsn = "stopped", f = false, skC = false) => {
    const sw = gs(id); if (!sw) return false; const aW0 = lw(id), cs = cS(sw), sids = [cs, ...aW0.map((w) => w.sessionId)], lv = aW0.filter((w) => w.state !== K0)
    us(id, `status='stopped',${PRN},paused_at=NULL`); cBr(`${SWI}status IN ('open','parked')`, id)
    const toI = [...(!skC ? [cs] : []), ...lv.map((w) => w.sessionId)]; if (toI.length) await Promise.all(toI.map(intr))
    const drs = mM<B>(); let aD = false
    for (const w of lv) {
      let dr = f && isW(w) && !!wP(w)
      if (!dr && isW(w) && wP(w) && w.mergedAt != N0) {
        try { const { i, ok, dt } = await wCk(sw, w); if ((ok || (!i.exists && !i.branchSha && w.mergedBranchSha != N0)) && !dt) dr = true; else clM(id, w.name) } catch { clM(id, w.name) } }
      if (dr) aD = true; drs.set(w.name, dr) }
    if (aD && toI.length) await slp(150)
    for (const w of lv) { const dr = drs.get(w.name) === true; if (f && dr) await tSv(sw, w, "force_stop"); await rt(sw, w, S0, dr, true) }
    for (const { state, name, worktreePath: wp, branch } of aW0) if (state === K0 && wp && (await rmW(sw.repoRoot, wp, branch)).removed) uw(id, name, WPN)
    for (const [s, p] of [...pl]) if (p.i === id) pl.delete(s)
    clP(id, 1); for (const m of [cf, cw, lp, cd, id0, rec, cD] as Ra[]) m.delete(id)
    dS(cs); d.unbindSession(cs); syN(); d.onSwarmStopped?.(cs, rsn); es({ id, status: "stopped", reason: rsn, sids })
    try { for (const r of pruneFinishedSwarms(st, 25).refs) await gU(r.repoRoot, r.refName, N0) } catch (e) { cnt.prune_err += 1; rDg("PRUNE_ERR", "stop", id, U0, e) }
    return true }
  const ps = async (id: S, nm?: S, rsn = "manual") => {
    if (nm) { const w = gw(id, nm); if (!w) return NF; if (w.state === K0 || w.state === S0 || w.state === P0) return NP; pw(id, nm, P0, rsn); await intr(w.sessionId); er(id); return OK }
    const sw = gs(id); if (!sw || sw.status === S0) return NF; const wP0 = sw.status === P0, p = wP0 ? (sw.pauseReason ?? rsn) : rsn
    us(id, "status='paused',pause_reason=?,paused_at=COALESCE(paused_at,?)", p, nw()); cw.delete(id); cd.delete(id); cPk(id); cD.delete(id)
    const rw = lw(id).filter((w) => w.state === W0); for (const w of rw) pw(id, w.name, P0, rsn)
    await Promise.all([intr(cS(sw)), ...rw.map((w) => intr(w.sessionId))]); if (rsn === NO) aPb()
    syN(); es(cln({ id, status: P0, reason: rsn === "manual" ? U0 : p })); return wP0 && !rw.length ? NP : OK }
  const rs = async (id: S, nm?: S, ext = false, auto = false) => {
    const sw = gs(id); if (!sw || sw.status === S0) return NF; const one = nm ? gw(id, nm) : N0; if (nm && !one) return NF
    const ts = nw(), cb = cfg.budget, wA = sw.status === A0, wR0 = sw.pauseReason, exT = `fallback_index=0,turns_used=MAX(0,turns_used-${mtW})`
    if (!nm && !wA) { if (sw.pausedAt != N0) shf(id, ts - sw.pausedAt, ts); us(id, `${SA},${PRN},paused_at=NULL`); syN() }
    if (ext) {
      const hc = !!(cb.max_cost_usd && sw.maxCostUsd != N0)
      us(id, `max_minutes=max_minutes+?,max_tokens=max_tokens+?${hc ? ",max_cost_usd=max_cost_usd+?" : ""},budget_warned=0`, cb.max_minutes, cb.max_tokens, ...(hc ? [cb.max_cost_usd] : [])); clE(); cf.delete(id); clP(id) }
    if (!nm) { dBK(id, C, 1); rec.delete(id); cD.delete(id); if (!auto) flp = 0; if (wR0 === NO) oAt = pSt = 0 }
    clD(id); let n = 0, wn = 0; const nt = wR0 === NO ? "resumed offline; check git status" : "resumed", mc = mC()
    for (const { name: wN, state: wS, pauseReason: wPr, model: wM } of one ? [one] : lw(id)) {
      if (wS === P0 || (wS === S0 && wPr !== DL)) {
        if (!ext && !nm && wS === P0 && wPr === BE && wM && isE(wM)) continue
        if (rv(id, wN, ts, ext ? `,${exT}` : "")) { n++; if (wn < mc) { if (wR0 === NO && wn > 0) await slp(250); if (await wk(id, wN, nt)) wn++ } }
      } else if (ext) uw(id, wN, exT) }
    if (nm && n > 0 && gs(id)?.status === A0 && !lw(id).some(isRn)) rec.delete(id)
    await eB(id); const cs = cS(sw), cc = gPk(id), toC = (m: BoardReadItem) => !m.mentions.length || m.mentions.includes(C) || m.mentions.includes("all")
    const wC = wR0 === NO || wR0 === CF || (!hB(id, C) && ur(id, C, cc ? cc.s : (sf(id)?.rd ?? 0), false).some((m) => (m.kind === B0 && toC(m)) || (m.kind === "done" && (cc?.m === false || toC(m)))))
    if (!nm && !inF(cs) && !cE(cs) && wC && await wk(id, C, nt, { fc: true })) n++
    if (!nm || n > 0) er(id); return (nm ? !n && !ext : wA && !ext && !n) ? NP : OK }
  const cRf = (s: S, { role, swarmId, name }: Sb, evM?: U) => {
    const m = refO(evM); if (m) return m
    if (role === WK) { const w = gw(swarmId, name); return w?.model ? pmR(w.model, w.variant ?? U0) : N0 }
    const c = d.getCaller?.(s); return c?.model ? pmR(c.model, c.variant) : N0 }
  const tHp = async (s: S, { swarmId: id, name, role }: Sb, cur: Mr | null) => {
    const ck = cur ? mkK(cur) : N0, wn = role === WK ? name : U0
    for (let i = wn ? (gw(id, wn)?.fallbackIndex ?? 0) : (cf.get(id) ?? 0);;) {
      const f = nFb(ck, i); if (!f) return N0; i = f.i + 1; const nx = fitV(cur, f.r, await gV(s, f.k))
      try {
        await sc(s, "switchModel", { model: nx }); if (wn) uw(id, wn, "model=?,variant=?,fallback_index=?", f.k, nx.variant ?? N0, i); else { put(cf, id, i); d.onModelChanged?.(s, nx) }
        sy(id, `${name} fallback ${f.k}`); rDg("MODEL_HOP_OK", "hop", id, wn); return nx
      } catch (e) { rDg("MODEL_HOP_FAIL", "hop", id, wn, e) } } }
  const sCk = async (id: S, o: { label?: S; reason: S; protectId?: S }) => {
    const x = sf(id); if (!x) throw new Error(SE); const sw = x.sw, ts = nw(), cid = uid("ck"), l0 = String(o.label ?? "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64)
    const lb = l0 ? rdx(l0, cS(sw)).slice(0, 64) : N0, gi = await tGH(sw.repoRoot, dd), ws = []
    for (const { name, state, workspace, branch, worktreePath, mergedAt, mergedBranchSha, model, variant } of lw(id).slice(0, 64)) {
      ws.push({ name, state, workspace, branch, branchSha: gi && branch ? await gCS(gi.repoRoot, dd, branch) : N0, worktreePath, mergedAt: mergedAt ?? N0, mergedSha: mergedBranchSha ?? N0, model, variant }) }
    const sj = jS({
      seqHead: x.h, coordReadSeq: x.rd, workers: ws,
      leases: lsL(id, ts).slice(0, 256).map(({ path: p, worker, mode, workspace }) => ({ path: p, worker, mode, workspace })),
      barriers: brs(id).slice(0, 64).map(({ id: bi, waiter, waitFor, afterSeq }) => ({ id: bi, waiter, waitFor, afterSeq: afterSeq ?? 0 })),
    }), rsn = String(o.reason || "manual").slice(0, 32); let hs: S | null = N0, rn: S | null = N0
    if (gi) { hs = gi.head; rn = ckptRefName(id, cid); if (!(await gU(gi.repoRoot, rn, hs))) throw new Error(`failed to pin checkpoint ref: ${rn}`) }
    try { qr("INSERT INTO checkpoints (id,swarm_id,label,reason,head_sha,ref_name,state_json,created_at) VALUES (?,?,?,?,?,?,?,?)", cid, id, lb, rsn, hs, rn, sj, ts) }
    catch (e) { if (gi && rn) await gU(gi.repoRoot, rn, N0); cnt.ckpt_err += 1; rDg("CKPT_ERR", "ckpt", id, U0, e); throw e }
    const all = qa(`SELECT id,ref_name ${FCK}${OD}`, id)
    if (all.length > 16) {
      const kp = new Set(all.slice(0, 16).map((r) => r.id)); if (o.protectId && !kp.has(o.protectId) && all.some((r) => r.id === o.protectId)) { kp.delete(all[15].id); kp.add(o.protectId) }
      for (const r of all) if (!kp.has(r.id)) { qr("DELETE FROM checkpoints WHERE id=?", r.id); if (r.ref_name) await gU(gi?.repoRoot ?? sw.repoRoot, r.ref_name, N0) } }
    emI("checkpoint.updated", id); return { id: cid, swarmId: id, label: lb, reason: rsn, headSha: hs, refName: rn, stateJson: sj, createdAt: ts } }
  const mg = async (id: S, nm: S, md: Mm, msg?: S): Promise<MR> => {
    const sw = gs(id), w = gw(id, nm); if (!sw || !w) throw new Error(`worker ${nm} no worktree`)
    const { branch, worktreePath, mergedAt: ma, mergedCommit: mc0, baseRef } = w
    if (ma != N0) {
      const am = () => mkM(md, true, "already merged", { commit: mc0 ?? U0 }); if (!branch || !worktreePath) return am()
      try {
        const { i, ok, dt } = await wCk(sw, w); if (ok && !dt) return am(); clM(id, nm)
        return dt ? mkM(md, false, "dirty worktree after merge", { dirtyFiles: i.dirtyFiles, violations: i.dirtyFiles.map((f) => `dirty worktree: ${f}`), hint: MH[0][1] })
          : mkM(md, false, "committed after merge", { hint: "Respawn or re-lease." })
      } catch (e) { return mkM(md, false, `inspect failed: ${eM(e)}`) } }
    if (!isW(w) || !worktreePath || !branch) throw new Error(`worker ${nm} no worktree`)
    if (md !== "check") {
      try { await sCk(id, { reason: "pre_merge", label: `pre-merge ${nm}` }) }
      catch (e) { cnt.ckpt_err += 1; rDg("PREMERGE_CKPT_FAIL", "merge", id, nm, e); return mkM(md, false, `pre-merge ckpt failed: ${eM(e)}`, { hint: "Fix git state." }) } }
    const tip = async () => (await ins(sw, w, false).catch(() => N0))?.branchSha ?? N0, pre = md !== "check" ? await tip() : N0
    const r = await mergeWorktree({ repoRoot: sw.repoRoot, dataDir: dd, worktreePath, branch, baseRef, mode: md, leasedPaths: lHW(st, id, nm, nw()), message: msg })
    if (r.ok && md !== "check") {
      rel(id, nm, "merge"); uw(id, nm, "merged_at=?,merged_commit=?,merged_branch_sha=?", nw(), r.commit ?? N0, pre ?? await tip())
      clD(id); ws0.delete(cS(sw)); sy(id, `merged ${nm} (${md}, ${r.files.length}f${r.reason ? `: ${r.reason}` : ""})`); er(id) }
    const h = mH(r); return h ? { ...r, hint: h } : r }
  const cB = async (id: S) => {
    sC(); const sw = gs(id); if (!sw || sw.status !== A0) return; const pc = bP(sw)
    if (pc >= 100) { await pS(id, "budget"); sB(id, `budget ${rn0(pc)}% paused (/swarm resume --extend)`); await wk(id, C, "budget auto-paused", { fc: true, ap: true }) }
    else if (pc >= 80 && !sw.budgetWarned) { qr("UPDATE swarms SET budget_warned=1 WHERE id=?", id); sy(id, `@${C} budget warning: ${rn0(pc)}%.`, [C]) } }
  const fD = async (id: S) => { const r = cD.get(id); if (r && !cSt(lw(id)).wk) { cD.delete(id); await pS(id, r) } }
  return {
    getSwarm: gs, getSwarmBySession: (s: S) => { const b = gB(s); return b ? gs(b.swarmId) : N0 }, getWorker: gw, listWorkers: lw, headSeq: hS, budgetPct: bP,
    noteCompaction: (s: S) => { if (gB(s)?.role === C) put(cm, s, 1) }, isPollingRead: (s: S) => (pl.get(s)?.n ?? 0) >= 3, getStatus: gS, isCoordinatorParked: icp,
    isWorkerSession: (s: S) => { const b = gB(s); return b ? b.role === WK : gQ(`FROM workers w JOIN swarms s ON s.id=w.swarm_id WHERE w.session_id=? AND s.${AP} AND w.state!='killed'`, s) },
    getWorktreePath: (s: S) => gB(s)?.worktreePath ?? str(q(`SELECT worktree_path ${FWK}session_id=? LIMIT 1`, s)?.worktree_path),
    haltSession: async (s: S) => {
      const b = gB(s), r = !b ? qS(`coordinator_session_id=? AND ${SA} LIMIT 1`, s) : N0, sw = b ? gs(b.swarmId) : r ? mR<Sw>(r) : N0
      return sw?.status === A0 ? (rDg("POLICY_HALT", "halt", sw.id), (await pS(sw.id, "halted")).ok) : false },
    syncModelFromContext: smf, onTurnEnd: oT, checkStartPolicy: async (s: S) => { const e = await cPl(s); if (e) { rDg(e[0], "start"); throw new Error(e[1]) } },
    setTitle: (i: S, t: S) => { us(i, "title=?", rdx(t, gs(i)?.coordinatorSessionId).slice(0, 120)); const sw = gs(i); if (sw) es(sw); return sw },
    scheduleWake: wk, killWorker: kW, stopSwarm: stS, pause: ps, resume: rs, merge: mg, mergeWorker: mg, saveCheckpoint: sCk,
    listCheckpoints: (id: S) => qa(`SELECT * ${FCK}${OD} LIMIT 16`, id).map(mR<Ck>),
    noteCoordModelSwitch: (s: S, r: Mr) => { clE(mkK(r)); const b = gB(s); if (b?.role === C) { cf.delete(b.swarmId); dBK(b.swarmId, C, 1) } },
    pendingTargets: (i: S, ts: readonly S[], a = 0) => bSt(i, ts, a).pd,
    dispose: () => {
      if (nTm) { clearTimeout(nTm); nTm = N0 }; for (const x of [bs, wg, cw, lp, cd, sl, pl, cm, id0, ex, pr, cf, rc, ws0, tg, sv, rP, cD, pO, vc]) x.clear()
      dg.length = 0; if (!d.recovered) rec.clear(); vAt = oAt = pSt = flp = lRs = 0 },
    noteBoardRead: (s: S, i: S, a: R | undefined, r: Pick<ReadBoardResult, "head" | "messages" | "nextSince">) => {
      if (a?.status === true) return U0; const sq = isA(a?.seqs) && a.seqs.length > 0, hS0 = isN(a?.since), b = gB(s)
      if (b && hS0 && !sq && !a?.kind && !a?.from && r.nextSince > 0) {
        const x = fl0(a.since), m = mn0(r.head, r.nextSince); if (b.role === C) { if (x <= (sf(i)?.rd ?? 0)) aC(i, m) } else if (x <= (gw(i, b.name)?.lastReadSeq ?? 0)) uw(i, b.name, LRM, m) }
      if (sq || a?.full === true) return U0
      const e0 = !r.messages.length, g = e0 ? "0" : `${a?.since ?? ""}|${a?.kind ?? ""}|${a?.from ?? ""}|${r.nextSince}`, p = pl.get(s), n = p && p.i === i && p.h === r.head && p.g === g ? p.n + 1 : 1
      put(pl, s, { i, h: r.head, n, g }); return n < 3 ? U0 : `${e0 ? "No posts" : "Repeat"} (${n}x #${r.head}); swarm_wait({since:${r.head}}).`.slice(0, 100) },
    buildContextDelta: (s: S) => {
      const b = gB(s), x = b ? sf(b.swarmId) : N0; if (!b || !x) return ""; const { sw, h, rd } = x, pc = clp(rn0(bP(sw)), 999)
      if (b.role === WK) {
        const w = gw(sw.id, b.name)
        return cap(`[SWARM | you=${b.name} | head=#${h} | ${w?.state ?? sw.status} | read=#${w?.lastReadSeq ?? 0} | budget=${pc}%${(w?.readOnly ? "|ro" : "") + (w && isW(w) ? "|wt" : "")}]`, 160) }
      const ws = lw(sw.id), bs0 = brs(sw.id), { wk: wk0, kl } = cSt(ws), lv = ws.filter((w) => w.state !== K0), um = lv.filter((w) => wP(w) && !w.mergedAt).map((w) => w.name)
      const ls = [`[SWARM ${sw.id} | head=#${h} | unread=${mx(0, h - rd)} | read=#${rd} | ${sw.status} | budget=${pc}% | conc=${wk0}/${mC()}]`]
      if (ws.length) {
        const f = ({ name, state, pauseReason: p, worktreePath: wp, mergedAt, readOnly }: Wk) =>
          `${name}(${[(state === P0 && p && PT[p]) || SC[state] || state, wp ? (mergedAt ? "merged" : "wt") : "", readOnly ? "ro" : ""].filter(Boolean).join(",")})`
        ls.push(`Roster: ${lv.slice(0, 8).map(f).join(" ") || "none"}${lv.length > 8 ? ` +${lv.length - 8}` : ""}${kl ? ` +${kl}k` : ""}`) }
      if (um.length) ls.push(`Unmerged: ${um.slice(0, 6).join(",")}${um.length > 6 ? ` +${um.length - 6}` : ""}`)
      if (bs0.length) ls.push(`Barriers: ${bs0.slice(0, 2).map((br) => `[${br.waitFor.join(",")}]@${br.afterSeq ?? 0}`).join(" ")}${bs0.length > 2 ? " +more" : ""}`)
      if (rec.delete(sw.id)) ls.push(`Recovered: ${lv.filter(isRn).map((w) => `${w.name}(${PT[w.pauseReason!]})`).slice(0, 6).join(",") || sw.pauseReason || RS}; /swarm resume.`)
      if (cm.delete(s)) ls.push("Post-compaction: board_read(summary=true)."); return cap(ls.join("\n"), 600) },
    getLatestSwarmStatus: (s?: S | { sessionID?: S; omitMsgs?: B }, o?: B | { omitMsgs?: B }): Usi | null => {
      const s0 = isS(s) ? s : isR(s) && isS(s.sessionID) ? s.sessionID : U0, om = isR(s) ? !!s.omitMsgs : isR(o) ? !!o.omitMsgs : !!o
      const i = (s0 ? gB(s0)?.swarmId : U0) ?? q(`SELECT id ${FSW}${AP} ORDER BY status ASC,updated_at DESC LIMIT 1`)?.id, x = i ? gS(i) : N0; if (!x) return N0
      const { swarm: sw, head: headSeq, budgetPct, workers, leases, barriers: bs0 } = x, clockPaused = sw.status === P0; let unmerged = 0, settledCount = 0
      for (const { workspace, worktreePath, mergedAt, state } of workers) { if (workspace === W && worktreePath && !mergedAt && state !== K0) unmerged++; if (state === K0 || state === S0 || mergedAt != N0) settledCount++ }
      const barriers: Ub[] = bs0.map((b) => ({ waiter: b.waiter, targets: bSt(sw.id, b.waitFor, b.afterSeq ?? 0, b.waiter).pd, sinceSeq: b.afterSeq ?? 0 })).sort((a, z) => a.sinceSeq - z.sinceSeq || a.waiter.localeCompare(z.waiter))
      return { swarm: { ...sw, budgetPct, clockPaused, settledCount }, workers, leases, messages: om ? [] : rBd(st, { swarmId: sw.id, limit: 100 }).messages, headSeq, now: nw(), barriers, unmerged, clockPaused, settledCount } },
    getDiagSnapshot: () => {
      const t = nw(), m = mn(), breakers: Array<{ key: S; kind: S; ttl_s: N; code: S }> = []
      for (const [key, e] of [...ex]) if (m >= e.m) ex.delete(key); else breakers.push({ key, kind: e.k, ttl_s: ttlS(e.u, t), code: e.c })
      return { counters: { ...cnt }, lastErrors: dg.map(({ ts: t0, ...r }) => ({ age_s: mx(0, rn0((t - (t0 ?? t)) / 1000)), ...r })), breakers, busy: bs.size } },
    listModels: async () => {
      const rs = await fMR(gC(), 2_000), t = nw(), sn0 = mSt(), out: Array<{ id: S; provider: S; blocked?: B; ttlS?: N; reason?: S }> = []
      const ad = (provider: S, id: S) => {
        const f = provider ? `${provider}/${id}` : id; if (!id || sn0.has(f)) return; sn0.add(f); const e = isE(f)
        out.push(cln({ id, provider, blocked: e ? true : U0, ttlS: e ? ttlS(e.u, t) : U0, reason: e?.c })) }
      if (rs) for (const r of rs) if (isR(r) && isS(r.id)) ad(isS(r.providerID) ? r.providerID : "", r.id)
      if (!out.length) for (const s of [...Object.values(trs), ...fbs, ...ex.keys()]) { const r = pmR(s); if (r) ad(r.providerID, r.id) }
      return out },
    startSwarm: (i: { coordinatorSessionId: S; repoRoot: S; title?: S; maxMinutes?: N; maxTokens?: N; maxCostUsd?: N }) => {
      const cs = i.coordinatorSessionId, pD = cPl(cs), pv = qS(`coordinator_session_id=? AND ${AP}`, cs)
      const bd = (sw: Sw) => { d.bindSession(cS(sw), { swarmId: sw.id, role: C, name: C, repoRoot: sw.repoRoot, worktreePath: N0 }); return sw }
      if (pv) return bd(mR<Sw>(pv)); const ts = nw(), id = uid("sw"), cb = cfg.budget
      qr("INSERT INTO swarms (id,title,repo_root,coordinator_session_id,created_at,updated_at,max_minutes,max_tokens,max_cost_usd) VALUES (?,?,?,?,?,?,?,?,?)",
        id, rdx(i.title ?? "", cs).slice(0, 120), path.resolve(i.repoRoot), cs, ts, ts, i.maxMinutes ?? cb.max_minutes, i.maxTokens ?? cb.max_tokens, i.maxCostUsd ?? cb.max_cost_usd ?? N0)
      const sw = bd(gs(id)!); syN(); es(sw); if (pD) void pD.then((e) => { if (e) { rDg(e[0], "start", id); return pS(id, "halted") } }).catch(() => {}); return sw },
    addWorkers: async (s: S, rq: AddWorkersInput, ca?: Cc) => {
      const b = gB(s), sw = b ? gs(b.swarmId) : N0
      const pre = !b ? SE : b.role !== C ? "nested spawn blocked (max_depth=1)" : !rq.brief?.trim() ? "brief required" : !sw || sw.status !== A0 ? `swarm ${sw?.status ?? "missing"}` : ""
      if (pre) return fl(pre); ws0.delete(s); const { id, repoRoot } = sw!, cs = cS(sw!); if (await iSH(cs)) { rDg("POLICY_HALT", "add", id); return fl("halted by policy") }
      const { name: rN, brief: rB0, tasks: tks, baseRef: rBr, leases: rL, readLeases: rRl, readOnly, variant: rV } = rq, tn = tks?.length ?? 0, n = tn || (rq.n ?? 1)
      const sp = Array.from({ length: n }, (_, i) => ({ n: n > 1 || tn ? `${rN}-${i + 1}` : rN, s: tks?.[i] })), ws = lw(id), { wk: wk0, kl } = cSt(ws), mc = mC()
      const lim = !tn && n > 1 && !rq.homogeneous ? "n>1 needs tasks/homogeneous" : n < 1 || n > 8 ? "shards 1..8"
        : sw!.spawnsThisTurn + sp.length > 6 ? "max_spawns_per_turn (6)" : wk0 + sp.length > mc ? `max_concurrent (${mc})` : ws.length - kl + sp.length > cfg.max_total ? `max_total (${cfg.max_total})` : ""
      if (lim) return fl(lim); const cal = ca ?? d.getCaller?.(s), workspace: Wm = rq.workspace ?? cfg.default_workspace, agent = (rq.agent || cal?.agent || "").trim()
      const tm = rq.tier ? trs[rq.tier] : U0, rawM = rq.model ?? tm ?? cal?.model, inh = !rq.model && !tm && !!cal?.model
      for (const x of sp) {
        assertValidWorkerName(x.n); const exW = ws.find((w) => w.name === x.n); if (exW) return fl(`worker exists: ${x.n}`, U0, exW.state === K0 ? `Retired; use ${x.n}-2.` : U0)
        const dc = await checkPolicyCanSpawn({ callerSessionId: s, rootSessionId: cs, swarmId: id, worker: x.n, agent, workspace, activeCount: wk0 })
        if (!dc.allowed) { rDg("POLICY_DENY", "add", id, x.n); return fl(dc.reason ?? `denied ${x.n}`) } }
      const adW = sp.length === 1 && workspace === W && rBr ? ws.find((w) => w.name === rBr.trim().toLowerCase() && w.state !== W0 && w.state !== I0) : U0
      const eL = rL?.length ? rL : (adW ? lHW(st, id, adW.name, nw()) : U0), md: Lm = readOnly ? "read" : (rq.leaseMode ?? "write"), cfs: S[] = []
      if (workspace === W && md === "write" && !eL?.length) cfs.push("worktree needs leases[]")
      if (eL?.length || rRl?.length) {
        const act = lsL(id)
        for (const [xs, m] of [[eL, md], [rRl, "read"]] as [S[] | undefined, Lm][]) for (const rw of xs ?? []) {
          const r0 = isS(rw) && rw.trim() ? normalizeRelPath(rw.trim(), repoRoot)?.replace(/\/+$/, "") ?? N0 : N0
          if (r0 === N0) cfs.push(`bad lease: ${rw}`)
          else for (const l of act) if ((!adW || l.worker !== adW.name) && (m === "write" || l.mode === "write") && pOv(r0, l.path)) cfs.push(`${rw} conflicts with ${l.worker}:${l.path}`) }
        if (md === "write" && eL?.length && sp.length > 1) cfs.push("no shared write leases") }
      const hint = !tn && rB0.trim().length < 40 ? HBR : U0
      if (rq.dryRun) return cln({ ok: !cfs.length, dryRun: true, names: sp.map((x) => x.n), workspace, conflicts: cfs, hint: !cfs.length ? hint : U0 })
      if (cfs.length) return fl(cfs[0], cfs); const ses = oS(s); if (!ses?.create) return fl("no session.create"); let mr = rawM ? pmR(rawM, rV) : N0, fbI = 0
      if (mr) {
        if (inh && !rV) { const iv = mr.variant ?? cal?.variant; if (iv === "max") { if (readOnly) mr.variant = "high"; else delete mr.variant } else if (iv && !mr.variant) mr.variant = iv }
        const mk = mkK(mr), e = isE(mk)
        if (e) { const al = nFb(mk); if (!al) return fl(`${mk} exhausted (${e.r})`); mr = fitV(mr, al.r, await gV(s, al.k)); fbI = al.i + 1 }
        else if (inh && mr.variant) { const vs = await gV(s, mk); if (vs !== N0) mr = fitV(mr, mr, vs) } }
      let pP: U; try { const x = await sc(s, "get") as Ra, y = x?.data ?? x; if (isR(y)) pP = y.permissions ?? y.permission } catch {}
      const out: Wk[] = [], ts = nw(), gD = (o: Ra) => o?.location?.directory ?? o?.directory; let spn = 0
      for (const x of sp) {
        const name = x.n; let loc: WorkspaceInfo | null = N0, wp: S | null = N0, cid = "", gr: Lr[] = [], adI: any
        try {
          let sR = rBr, oB: S | null | undefined
          if (adW) {
            const { name: an, branch: ab, baseRef: abr, lastReadSeq: alr } = adW
            const sv0 = (await tSv(sw!, adW, `adopt_${name}`)) ?? sv.get(bk(id, an)) ?? N0, bS = ab ? await gCS(repoRoot, dd, ab) : N0
            const ai = await ins(sw!, adW, false).catch(() => N0); sR = sv0?.commitSha ?? bS ?? abr ?? U0; oB = abr ?? U0
            adI = { from: an, sha: sR, ahead: ai?.aheadCount ?? 0, dirtyFiles: sv0?.dirtyFiles, lastSeq: alr } }
          loc = await resolveWorkspace({ workspace, cwd: repoRoot, dataDir: dd, swarmId: id, workerName: name, baseRef: sR })
          const { directory: dr, workspace: lw0, branch, baseRef: lr0 } = loc; wp = lw0 === W ? dr : N0
          const aq = (paths: S[], mode: Lm) => {
            const r = aLs(st, { swarmId: id, worker: name, repoRoot: loc!.repoRoot ?? repoRoot, paths, mode, workspace: lw0, ttlMs: lTtl, now: ts })
            if (!r.ok) throw Object.assign(new Error(r.reason), { conflicts: [r.conflict ? `${r.conflict.path || "."} conflicts with ${r.conflict.worker}:${r.conflict.path || "."}` : r.reason], hint: "WT leases hold till merge/kill." })
            return r.leases }
          st.transaction(() => {
            if (adW) { rel(id, adW.name, "kill"); pw(id, adW.name, K0, "adopted", ",dirty=0") }
            if (rRl?.length) gr.push(...aq(rRl, "read")); if (eL?.length) { const wl = aq(eL, md); gr = [...gr.filter((g) => !wl.some((w) => w.path === g.path)), ...wl] } })
          const bm = pm(id, C, "brief", [name], `@${name} ${rB0}${x.s ? `\n\nSlice: ${x.s}` : ""}`, N0, s); aC(id, bm.seq, 1)
          const res = (await ses.create(cln({
            location: { directory: dr }, directory: dr, agent: agent || U0, model: mr ?? U0, permissions: pP,
            title: `${sw!.title || id}:${name}`, metadata: { ultraswarm: { swarmId: id, coordinatorSessionId: s, worker: name, role: WK } },
          }))) as Ra, rd = res?.data ?? res; cid = String(res?.id ?? res?.sessionID ?? rd?.id ?? ""); if (!cid) throw new Error(`no session id: ${name}`)
          const cD0 = gD(res) ?? gD(rd)
          if (wp && isS(cD0) && !sDir(cD0, dr)) { if (typeof ses.move !== "function") throw new Error("wt mismatch; no session.move"); await sc(cid, "move", { directory: dr }) }
          if (agent) await sc(cid, "switchAgent", { agent })?.catch(() => {}); if (mr) await sc(cid, "switchModel", { model: mr })?.catch(() => {})
          qr(
            "INSERT INTO workers (swarm_id,name,session_id,agent,model,variant,workspace,worktree_path,branch,base_ref,read_only,last_read_seq,last_activity_at,fallback_index,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            id, name, cid, agent, mr ? mkK(mr) : N0, mr?.variant ?? rV ?? N0, lw0, wp, branch, oB ?? lr0, readOnly ? 1 : 0, bm.seq, ts, fbI, ts, ts, )
          us(id, "spawns_this_turn=spawns_this_turn+1"); spn += 1; d.bindSession(cid, { swarmId: id, role: WK, name, repoRoot, worktreePath: wp })
          notifyPolicySpawn({ parentSessionId: s, childSessionId: cid, swarmId: id, worker: name, agent, worktreePath: wp }); mBs(cid)
          try { await sn(cid, formatWorkerInitPrompt({ brief: rB0, slice: x.s, name, swarmId: id, briefSeq: bm.seq, leases: gr, worktree: wp, branch, readOnly, adopted: adI }), "queue") }
          catch (se) { cnt.send_err += 1; rDg("SEND_ERR", "add", id, name, se); throw se }
          if (adW && wP(adW) && (await rmW(repoRoot, wP(adW)!, adW.branch)).removed) uw(id, adW.name, `${WPN},branch=NULL`)
          out.push(gw(id, name)!)
        } catch (err) {
          for (const p of [{ name, sessionId: cid, r0: loc?.repoRoot ?? repoRoot, worktreePath: wp, branch: loc?.branch ?? N0 }, ...[...out].reverse().map((z) => ({ ...z, r0: repoRoot }))]) {
            rel(id, p.name, "kill"); dBK(id, p.name, 1); if (p.sessionId) { await intr(p.sessionId); dS(p.sessionId); d.unbindSession(p.sessionId); await sc(p.sessionId, "remove")?.catch(() => {}) }
            if (p.worktreePath) await rmW(p.r0, p.worktreePath, p.branch); qr(`DELETE ${FWK}${WR}`, id, p.name) }
          if (spn > 0) us(id, "spawns_this_turn=MAX(0,spawns_this_turn-?)", spn); const eo = isR(err) ? err : {}
          return fl(eM(err), isA(eo.conflicts) ? eo.conflicts as S[] : U0, isS(eo.hint) ? eo.hint : U0) } }
      clD(id); er(id); return cln({ ok: true as B, workers: out, hint }) },
    post: async (s: S, i: { text: S; kind?: Mk; replyTo?: N | null }) => {
      const { name: nm, role, swarmId: id } = rB(s), isC = role === C, ts = nw()
      const rw = parseMentions(i.text, { allowAll: true }), sa = !isC && rw.includes("all"), ms = isC ? rw : rw.filter((m) => m !== "all")
      const kd = inferMessageKind(i.text, i.kind), message = pm(id, nm, kd, ms, i.text, i.replyTo ?? N0, s); pl.delete(s); clD(id)
      if (isC) { aC(id, message.seq, 1); ws0.delete(s) }
      else { uw(id, nm, `${LA},${LRM}`, ts, message.seq); dBK(id, nm, 2); if (kd === "done") rel(id, nm, "done"); else hb(id, nm, ts) }
      const { f: barriersFired, w: sn0 } = await eB(id), woke = [...sn0], qd: S[] = [], ws = lw(id), x = sf(id), sw = x?.sw, act = sw?.status === A0
      const kn = new Set<S>([C, ...(isC ? ["all"] : [])]); for (const w of ws) for (const k of mK(w.name, false)) kn.add(k)
      const unk = ms.filter((m) => !kn.has(m)); let rv0 = false
      for (const w0 of ws) {
        if (w0.name === nm || sn0.has(w0.name)) continue; const w = gw(id, w0.name); if (!w || w.state === K0) continue
        const { name: n, state: t, sessionId: s1, pauseReason: p } = w, xp = mK(n, false).some((k) => ms.includes(k))
        if (t !== I0 && t !== W0) { if (act && xp && !inF(s1) && (t === P0 ? p === NO || p === RS : t === S0 && p !== DL) && rv(id, n, ts)) { rv0 = true; if (await wk(id, n)) woke.push(n) }; continue }
        if (kd !== B0 && hB(id, n)) continue; if (!w.mentionsOnly || xp || ms.includes("all")) { if (await wk(id, n)) woke.push(n); else if (t === W0 || inF(s1)) qd.push(n) } }
      if (rv0) er(id); const cB0 = !isC && !sn0.has(C) && hB(id, C), cs = sw ? cS(sw) : "", toC = !ms.length || ms.includes(C)
      let c = gPk(id); if (!c && cB0) { c = { s: x?.rd ?? 0, m: true, d: false }; put(cw, id, c, 256) }
      if (!isC && !sn0.has(C) && !cE(cs) && !cD.has(id) && ((kd === B0 && toC) || (!cB0 && (!c ? ms.includes(C) : (!c.m || ms.includes(C)))))) {
        const nt = kd === B0 && !ms.length ? formatBoardFrame(message) : U0
        if (c) { if (await wk(id, C, nt)) woke.push(C); else if (cs && inF(cs)) qd.push(C) } else if (cs && inF(cs)) { cSt0(cd, id, 256); qd.push(C) } else if (await wk(id, C, nt, { fc: true })) woke.push(C) }
      const hint = unk.length ? `Unknown: ${unk.slice(0, 2).join(",")}` : sa ? "@all is coord-only." : woke.length || qd.length || barriersFired.length ? U0
        : ms.length ? "Target not woken." : !isC && kd === "done" ? "Tag peer on [done]." : kd === "post" && ws.some((w) => w.state === I0) ? "No @mention; peers asleep." : U0
      em("board.post", message); return cln({ message, woke, barriersFired, queued: qd.length ? qd : U0, unknown_mentions: unk.length ? unk : U0, stripped_all: sa || U0, hint }) },
    wait: (s: S, i: WaitInput): WaitResult => {
      const { swarmId: id, name: nm, role } = rB(s), x = sf(id); if (!x) throw new Error(SE); pl.delete(s)
      const h = x.h, isC = role === C, mo = i.mentionsOnly !== false, cur = isC ? x.rd : (gw(id, nm)?.lastReadSeq ?? 0), hS0 = isN(i.since)
      const oh = (v: N) => (!hS0 && h > 0 ? `Pass since=${v}.` : U0); let sn0 = clp(hS0 ? i.since! : cur, h), aS: N | undefined
      const wR0 = (z: Partial<WaitResult>): WaitResult => cln({ parked: false, since: sn0, head: h, nextSince: h, ...z })
      if (i.waitFor?.length) {
        const ts = [...new Set(i.waitFor.map((t) => t.trim().toLowerCase()).filter(Boolean))], kn = new Set(lw(id).map((w) => w.name)), uk = ts.filter((t) => !kn.has(t))
        if (!ts.length || uk.length) return wR0({ ok: false, error: uk.length ? `unknown wait_for: ${uk.join(",")}` : "wait_for empty", hint: "Check status." })
        if (hCy(id, nm, ts)) return wR0({ ok: false, nextSince: sn0, error: "wait_for cycle", hint: "Break cycle." })
        const md = mn0(...ts.map((t) => lD(id, t, nm))); aS = md > 0 ? mn0(h, md) : cur; if (!hS0) sn0 = clp(cur > 0 ? cur : aS, h)
        const cut = aS, im = st.transaction((): WaitResult | null => {
          const st0 = bSt(id, ts, cut, nm); if (st0.fd.length) return wR0({ nextSince: sn0, after_seq: cut, ...bBk(st0) })
          if (st0.dn.length === ts.length) return wR0({ nextSince: sn0, after_seq: cut, barrier_met: true, done: st0.dn, hint: oh(h) })
          cBr(`${SWI}waiter=? AND status='open'`, id, nm); iBr(uid("br"), id, nm, jS(ts), nm, "open", cut); return N0 })
        if (im) return im
      } else {
        const ms = ur(id, nm, sn0, mo); if (ms.length) { const l = ms[ms.length - 1].seq; if (isC) aC(id, l); else uw(id, nm, LRM, l); return wR0({ nextSince: l, messages: ms, hint: oh(l) }) } }
      if (isC) {
        pC(id, sn0, mo); const n = (ws0.get(s) ?? 0) + 1; put(ws0, s, n, 256); er(id)
        if (n >= 2) { if (n >= 3) void intr(s); return wR0({ ok: false, parked: true, after_seq: aS, error: "STOP_TURN_NOW", hint: n >= 3 ? "Interrupted spin." : "Parked; end turn (0 calls)." }) }
        return wR0({ parked: true, after_seq: aS, hint: oh(h) ?? "Parked; end turn (0 calls)." }) }
      uw(id, nm, "state='waiting',wait_since=?,mentions_only=?,dirty=0", sn0, mo ? 1 : 0); er(id); return wR0({ parked: true, after_seq: aS, hint: oh(h) }) },
    killAll: async (id: S, rsn = "killed", f = false) => {
      const killed: S[] = [], blocked: Array<{ name: S; error: S }> = []
      for (const { state, name } of lw(id)) if (state !== K0) { const r = await kW(id, name, rsn, f); if (r.ok) killed.push(name); else blocked.push({ name, error: r.error ?? "blocked" }) }
      return { ok: !blocked.length, killed, blocked } },
    steer: async (id: S, nm: S, t: S) => {
      const w = gw(id, nm); if (!w || w.state === K0) return false; cBr(`${SWI}waiter=? AND status='open'`, id, nm); sy(id, `@${nm} [steer] ${t}`, [nm])
      try { await sn(w.sessionId, `[SWARM STEER] ${t}`, "steer", !(w.state === P0 && w.pauseReason === "manual")); return true } catch (e) { cnt.send_err += 1; rDg("SEND_ERR", "steer", id, nm, e); return false } },
    switchModel: async (id: S, nm: S, sp: S, v?: S) => {
      const w = gw(id, nm), r = pmR(sp, v); if (!w) throw new Error(`worker not found: ${nm}`); if (!r) throw new Error(`invalid model: ${sp}`)
      const p = w.state === P0 ? (pr.get(bk(id, nm))?.reason ?? w.pauseReason) : N0; await sc(w.sessionId, "switchModel", { model: r })
      const k = mkK(r); dBK(id, nm, 1); clE(k); uw(id, nm, `model=?,variant=?,fallback_index=0,${PRN}`, k, r.variant ?? N0)
      if ((p === BE || p === RL || p === "interrupted") && rv(id, nm, nw())) await wk(id, nm, `model ${k}; resume`, { fc: true }); er(id); return r },
    restoreCheckpoint: async (id: S, cId: S, o: { force?: B } = {}) => {
      const no = (error: S) => ({ ok: false as B, error }), vId = ckIR.test(cId), sw = vId ? gs(id) : N0, rr = sw ? q(`SELECT * ${FCK} AND id=?`, id, cId) : N0, ck = rr ? mR<Ck>(rr) : N0
      const e0 = !vId ? `invalid checkpoint id: ${cId}` : !sw ? SE : !ck ? `checkpoint not found: ${cId}` : !ck.headSha ? "checkpoint state-only" : ""; if (e0) return no(e0)
      const gi = await tGH(sw!.repoRoot, dd); if (!gi) return no("not a git repo"); const gr0 = gi.repoRoot, headSha = ck!.headSha!, gH = (sh: S) => gitHasCommit(gr0, dd, sh)
      if (!(await gH(headSha))) return no(`missing commit: ${headSha}`); let pd: { workers?: Ra[]; leases?: Ra[] }; try { pd = JSON.parse(ck!.stateJson) } catch { return no("corrupt checkpoint") }
      const ckT = async (dr: S, sh: S, wt0?: S) => {
        try {
          const { dirty: dt, untracked: ut } = await gitBaseRestoreCheck(dr, dd, sh)
          return ut.length ? `untracked collision${wt0 ? ` in worktree ${wt0}` : ""}: ${ut.slice(0, 5).join(", ")}`
            : dt.length && !o.force ? `dirty ${wt0 ? `worktree ${wt0}` : "base"} (${dt.length}): ${dt.slice(0, 5).join(", ")}; --force` : N0
        } catch (e) { return eM(e) } }
      const bE0 = await ckT(gr0, headSha); if (bE0) return no(bE0); const lvW = lw(id).filter((w) => w.state !== K0), run = lvW.filter((w) => w.state === W0)
      if (run.length && !o.force) return no(`working workers active (${run.map((w) => w.name).join(", ")}); --force`)
      const rm = new Map((isA(pd.workers) ? pd.workers : []).map((w) => [String(w.name ?? ""), w]))
      for (const { name, branch, worktreePath: wp } of lvW) {
        const rw = rm.get(name); if (rw?.branchSha && branch?.startsWith("ultraswarm/") && wp && fs.existsSync(wp) && await gH(String(rw.branchSha))) { const e = await ckT(wp, String(rw.branchSha), name); if (e) return no(e) } }
      const lv = new Set(lvW.map((w) => w.name)), ts = nw(), cl = lsL(id, ts), wt0 = (isA(pd.leases) ? pd.leases : []).filter((l) => l && l.mode === "write" && isS(l.worker) && lv.has(l.worker) && isS(l.path))
      for (let i = 0; i < wt0.length; i++) {
        const l = wt0[i], p = l.path.replace(/\/+$/, ""), c = [...cl, ...wt0.slice(0, i)].find((x) => x.worker !== l.worker && pOv(p, x.path.replace(/\/+$/, "")))
        if (c) return no(`lease conflict on ${p || "."}: ${l.worker} vs ${c.worker}`) }
      let preRestoreId: S | undefined; if (o.force) { for (const w of run) await ps(id, w.name); if (run.length) await slp(150); preRestoreId = (await sCk(id, { reason: "pre_restore", label: `pre-restore ${cId}`, protectId: cId })).id }
      await gitResetHard(gr0, dd, headSha); const repointed: S[] = [], fp: S[] = []
      for (const { name, branch, worktreePath } of lvW) { const rw = rm.get(name); if (rw?.branchSha && branch) { if (await gitRepointBranch(gr0, dd, branch, String(rw.branchSha), worktreePath)) repointed.push(name); else fp.push(name) } }
      try {
        st.transaction(() => {
          for (const { name, mergedAt, mergedBranchSha } of lvW) if (mergedAt != N0) { const rw = rm.get(name); if (!rw || rw.mergedAt == N0 || rw.mergedSha !== mergedBranchSha) clM(id, name) }
          for (const l of wt0) {
            const r = aLs(st, { swarmId: id, worker: l.worker, repoRoot: gr0, paths: [l.path || "."], mode: "write", workspace: l.workspace === W ? W : "inherit", ttlMs: lTtl, now: ts })
            if (!r.ok) throw new Error(r.reason) } })
      } catch (e) { return no(eM(e)) }
      emI("checkpoint.updated", id); er(id); return cln({ ok: true as B, id: cId, headSha, preRestoreId, repointed, failedRepoint: fp.length ? fp : U0 }) },
    onRetry: async (s: S, ev: Ra) => {
      if (!isR(ev)) return; const b = gB(s); if (!b || gs(b.swarmId)?.status !== A0) return
      const at = (rc.get(s) ?? 0) + 1; put(rc, s, at, 256); const dc = isR(ev.decision) ? ev.decision : {}, dl = num(dc.delay), inf = clErr(ev.error); if (inf.kind === "other") return
      if (inf.kind === NO) { ev.decision = at === 1 && !oAt && dl <= 5_000 && dc.retry !== false ? { retry: true, delay: 800 + fl0(Math.random() * 401) } : { retry: false }; return }
      const eM0 = refO(ev.model), rM0 = cRf(s, b), ttl = dl > TR ? dl : U0
      if (dc.retry === true && eM0 && rM0 && mkK(eM0) !== mkK(rM0)) { mEx(mkK(rM0), inf, ev.error, ttl); smf(s, eM0); if (b.role === C) d.onModelChanged?.(s, eM0); return }
      const cur = eM0 ?? rM0; if (inf.kind === TRL && at < 2 && dl <= 15_000 && dc.retry !== false) { ev.decision = { retry: true, delay: mn0(dl || 1_500, 5_000) + fl0(Math.random() * 500) }; return }
      mEx(cur ? mkK(cur) : N0, inf, ev.error, ttl); const hp = await tHp(s, b, cur)
      if (hp) { ev.model = hp; ev.error = N0; ev.decision = { retry: true, delay: 250 } } else { ev.decision = { retry: false }; rDg("ALL_MODELS_EXHAUSTED", "retry", b.swarmId, b.role === WK ? b.name : U0, ev.error) } },
    onEvent: async (tp: S, da: Ra) => {
      const s = String(da?.sessionID ?? da?.info?.id ?? ""), b = s ? gB(s) : U0; if (!b || !tp.startsWith("session.")) return
      const ts = nw(), { swarmId: id, name: nm, role } = b, ev = tp.slice(8), ex0 = ev.startsWith("execution.") ? ev.slice(10) : "", isC = role === C
      if (ex0 && ex0 !== "started") { bs.delete(s); rc.delete(s) }
      if (ex0 === "started") {
        if (!isC) { const w = gw(id, nm); if (w?.state === P0 && w.pauseReason === "manual") { bs.delete(s); void intr(s); return } }
        put(tg, s, (tg.get(s) ?? 0) + 1, 256); mBs(s)
        if (!isC) { dBK(id, nm); uw(id, nm, `state='working',${PRN},${LA},nudge_count=0`, ts); hb(id, nm, ts) } else { ws0.delete(s); if (cw.get(id)?.d) cSt0(cd, id, 256); cw.delete(id); cPk(id); us(id, "spawns_this_turn=0") }
        er(id)
      } else if (ex0 === "succeeded") {
        ws0.delete(s); us(id, "turns_used=turns_used+1"); er(id)
        if (!isC) {
          uw(id, nm, `turns_used=turns_used+1,${LA}`, ts); const w = gw(id, nm), sw = gs(id)
          if (w && w.turnsUsed >= mtW) { await intr(w.sessionId); await pW(id, sw, w, P0, "max_turns", "max_turns", (r) => `${nm} max_turns (${mtW}${r ? `, salvaged ${r}` : ""})`) }
          else if (w) { if (w.state === W0 && !wg.has(s)) uw(id, nm, `state='waiting',${WSM}`); if (w.dirty) await wk(id, nm); await fD(id) }
        } else { const wd = cd.delete(id), c = cw.get(id); if (c?.d) await wk(id, C); else if (wd && !cD.has(id)) await wk(id, C, U0, { fc: true }); else oT(s) }
        await cB(id)
      } else if (ex0 === "failed") {
        const eo = da?.error ?? da?.reason ?? "execution failed", w = isC ? N0 : gw(id, nm), inf = clErr(eo), sw0 = gs(id)
        const ms0 = eM(da?.error?.message ?? eo).slice(0, 160), cur = cRf(s, b, da?.model), ck = cur ? mkK(cur) : N0, rsn = inf.kind === HB0 ? BE : inf.kind === TRL ? RL : ""
        if (isC && (!sw0 || sw0.status === S0 || (sw0.status === P0 && sw0.pauseReason === (rsn || (inf.kind === NO ? NO : CF))))) return
        if (inf.kind === NO) {
          if (lRs > 0 && ts - lRs < 30_000) { flp += 1; pSt = mx(pSt, 1) }; if (!oAt) oAt = ts; rDg("NETWORK_OFFLINE", flp >= 5 ? "flap_latch" : "event", id, isC ? U0 : nm, eo); cSt0(rec, id)
          if (!isC && (!w || w.state === K0)) return
          if (isC) await pS(id, NO); else { dBK(id, nm, 1); pw(id, nm, P0, NO, `,dirty=0,${WSM}`); er(id) }
          sB(id, `${isC ? C : nm} ${NO}: ${ms0}`); if (!isC) { const sw = gs(id); if (sw?.status === A0 && !cSt(lw(id)).wk && !inF(cS(sw))) await pS(id, NO) }; return }
        if (rsn && (isC || w)) {
          mEx(ck, inf, eo); const hp = await tHp(s, b, cur)
          if (hp) { if (!isC) uw(id, nm, "state='waiting',dirty=1"); await wk(id, nm, `fallback ${mkK(hp)}; resume`, isC ? { fc: true } : U0); return }
          put(pr, bk(id, nm), { reason: rsn, provider: cur?.providerID, model: ck ?? U0 }) }
        const fx = (t: S) => `/swarm model ${t}<p/id> && /swarm resume`
        if (isC) {
          const wk0 = cSt(lw(id)).wk; if (rsn && wk0 > 0) { cD.set(id, rsn); cSt0(cd, id, 256); sPk(id, sf(id)?.rd ?? 0, true, ts); sB(id, `${C} ${rsn}: ${ms0} (${wk0} running)`); return }
          await pS(id, rsn || CF); sB(id, `${C} failed${rsn ? ` (${rsn})` : ""}: ${ms0}. ${rsn ? fx("") : "/swarm resume"}`); return }
        if (!w) return
        if (rsn) {
          const sw = gs(id), cs = sw ? cS(sw) : "", m = cs ? d.getCaller?.(cs)?.model : U0
          const aR = !!(nFb(N0) || (m && !isE(m)) || lw(id).some((o) => o.name !== nm && (o.state === W0 || o.state === I0) && o.model && !isE(o.model)))
          const nR = !!(sw?.status === A0 && !aR); if (nR) await pS(id, rsn)
          await pW(id, sw0, w, P0, rsn, rsn, (r) => `${nm} paused (${rsn}${ck ? `: ${ck}` : ""}${r ? `, salvaged ${r}` : ""}): ${ms0}. ${fx(`${nm} `)}`, nR || !!(cs && cE(cs) && !nFb(N0)))
        } else await pW(id, sw0, w, S0, "failed", "failed", (r) => `${nm} failed${r ? ` (salvaged ${r})` : ""}: ${ms0}`)
      } else if (ex0 === "interrupted") {
        if (da?.reason === "shutdown") return
        if (isC) { if (gs(id)?.status === A0 && lw(id).some((w) => w.state === W0)) { await pS(id, "interrupted"); await eB(id) } }
        else { const w = gw(id, nm); if (w?.state === W0) await pW(id, N0, w, P0, "interrupted", 0, () => `${nm} interrupted.`); else if (w?.state === I0 && w.dirty) await wk(id, nm) }
      } else if (ev === "step.ended") {
        rc.delete(s); flp = 0; if (!isC) { uw(id, nm, LA, ts); dBK(id, nm, 2) }
        const t = da?.tokens ?? {}, sp = isN(t.input) || isN(t.output) || isN(t.reasoning)
        const ad = mx(0, sp ? num(t.input) + num(t.output) + num(t.reasoning) : num(t.total) - num(t.cache?.read)), cs0 = mx(0, num(da?.cost))
        if (ad > 0 || cs0 > 0) { us(id, "tokens_used=tokens_used+?,cost_usd=cost_usd+?", ad, cs0); emI("budget.updated", id); await cB(id) }
      } else if (ev === "deleted") {
        dS(s); if (isC) { await stS(id, "coordinator_deleted"); return }
        const sw = gs(id), w = gw(id, nm), sv0 = sw && w ? await tSv(sw, w, DL) : N0, ck = !sv0 && sw && w && isW(w) && wP(w) ? await wCk(sw, w).catch(() => N0) : N0
        const fr = !!(ck && !ck.dt && ck.i.aheadCount === 0); dBK(id, nm, 1); rel(id, nm, fr ? "kill" : "session.deleted"); pw(id, nm, S0, DL, ",dirty=0"); d.unbindSession(s); er(id)
        await bE(id, `${nm} deleted${sv0 ? ` (salvaged ${sv0.refName})` : w && wP(w) && !fr ? " (wt kept)" : ""}.`); await fD(id)
      } else if (ev === "moved" && !isC && isS(da?.directory) && gw(id, nm)?.workspace === W) uw(id, nm, "worktree_path=?", da.directory)
      else if (ev === "agent.selected" && !isC && isS(da?.agent)) uw(id, nm, "agent=?", da.agent) },
    tickWatchdog: async (jMs = 0) => {
      sC(); const ts = nw(), mt = mn(), nd = mx(10_000, cfg.stall_nudge_ms), gT = mx(nd * 2, 300_000)
      for (const [s, t0] of [...bs]) if (mt - t0 >= gT) { bs.delete(s); const b = gB(s); rDg("BUSY_EXPIRED", "watchdog", b?.swarmId, b?.role === WK ? b.name : U0) }
      for (const sw0 of qaS(SA)) {
        const id = sw0.id; if (jMs > 0) shf(id, jMs, ts); const sw = jMs > 0 ? (gs(id) ?? sw0) : sw0, cs = cS(sw); if (await iSH(cs)) { await pS(id, "halted"); continue }
        pruneExpiredLeases(st, id, ts); await cB(id); if (gs(id)?.status !== A0) continue; await eB(id); const ws = lw(id)
        if (!ws.length && !brs(id).length && !inF(cs) && ts - mx(sw.createdAt, sw.updatedAt) >= mx(120_000, nd)) { await stS(id, "idle_empty"); continue }
        if ((cd.has(id) || cw.get(id)?.d) && !inF(cs) && !cE(cs) && !cD.has(id)) await wk(id, C, U0, { fc: true })
        for (const w of ws) {
          const { name: n, state: t, sessionId: s1, lastActivityAt: la, nudgeCount: nc0 } = w
          if (t === I0 && w.dirty && !inF(s1)) { await wk(id, n); continue }; if (t !== W0 || ts - la < nd) continue; const k = bk(id, n)
          if (nc0 < 2 && ts - la < nd * 2) {
            try { await sn(s1, `[SWARM WATCHDOG] Idle ${rn0((ts - la) / 1000)}s; report or [blocker].`, "steer"); uw(id, n, `nudge_count=nudge_count+1,${LA}`, ts); continue }
            catch (e) { cnt.send_err += 1; rDg("SEND_ERR", "watchdog", id, n, e) } }
          if (!sl.has(k)) { cSt0(sl, k, 256); await intr(s1); await pW(id, sw, w, P0, "stalled", "stalled", (r) => `${n} stalled (nudges=${nc0}${r ? `, salvaged ${r}` : ""})`) } }
        const w2 = lw(id), { wk: wk0, wt: wt0, ps: ps0 } = cSt(w2), dk = `${id}:deadlock`; if (wk0 > 0) { id0.delete(id); continue }; if (!(wt0 + ps0)) continue
        if (ps0 > 0 && w2.some(isRn)) { id0.delete(id); if (!inF(cs) && w2.some((w) => w.state === P0 && w.pauseReason === NO)) await pS(id, NO); continue }
        const h0 = qn(`SELECT COUNT(*) ${BO} AND created_at<=?`, id, ts - nd) > 0, nb = !h0 && !inF(cs) && (!!gPk(id) || wt0 > 0 || ps0 > 0)
        if (!nb) id0.delete(id); else if (!id0.has(id)) put(id0, id, ts, 256)
        if (!sl.has(dk) && (h0 || (nb && ts - id0.get(id)! >= nd))) {
          let d0: S | null = N0
          for (const b of brs(id)) if (hCy(id, b.waiter, b.waitFor)) { d0 = `[stall] wait_for cycle: ${b.waiter}->[${b.waitFor.join(",")}]`; break }
          const mQ = (x: S, ...v: U[]) => q(`SELECT seq,sender,kind FROM messages WHERE ${SWI}sender!=? AND ${x} ORDER BY seq DESC LIMIT 1`, id, C, ...v)
          if (!d0) { const uc = mQ("seq>?", sw.coordReadSeq ?? 0); if (uc) d0 = `[stall] unread coord #${uc.seq} (${uc.sender} ${uc.kind})` }
          if (!d0) for (const { name: n, state: t, pauseReason: p, lastReadSeq: l } of w2) if (t === I0 || t === P0) {
            const { ks, ph } = mKs(n), um = q(`SELECT m.seq ${FMM}AND m.sender!=? AND m.seq>? AND mm.target IN (${ph}) ORDER BY m.seq DESC LIMIT 1`, id, n, l, ...ks)
            if (!um) continue; const rk = `${id}:${n}:${um.seq}`
            if (t === I0 && !rP.has(rk)) { cSt0(rP, rk, 256); await wk(id, n, `re-ping #${um.seq}`); d0 = ""; break }
            d0 = `[stall] unanswered @${n} #${um.seq} (${t}${p ? `:${p}` : ""}); /swarm model ${n}`; break }
          if (d0 === N0) {
            const ua = mQ("kind IN ('done','post') AND mentions_json='[]'")
            d0 = ua ? `[stall] unaddressed #${ua.seq} (${ua.sender} ${ua.kind}); no @mention` : `[stall] deadlocked (0 working, ${wt0} waiting, ${ps0} paused${h0 ? ", open barrier" : ""})` }
          if (d0) { cSt0(sl, dk, 256); rDg("STALL_DETECTED", "watchdog", id); sB(id, d0); await wk(id, C, d0, { fc: true }) } } } }, } }
export { pMS as parseModelSpec, fMR as fetchModelRows, cPE as classifyProviderError, cRt as createRuntime }
export type SwarmRuntime = ReturnType<typeof cRt>; type Rt<K extends keyof SwarmRuntime> = Awaited<ReturnType<SwarmRuntime[K]>>
export type CtrlResult = Rt<"pause">; export type KillAllResult = Rt<"killAll">; export type RestoreResult = Rt<"restoreCheckpoint">
export type AddWorkersResult = Rt<"addWorkers">; export type PostResult = Rt<"post">; export type KillWorkerResult = Rt<"killWorker">
export type SwarmStatusSnapshot = NonNullable<ReturnType<SwarmRuntime["getStatus"]>>
