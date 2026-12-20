import { postMessage as pMg, readBoard as rBd, type BoardReadItem, type ReadBoardResult } from "./board.ts"
import { formatBoardFrame as fBF, formatWakeupDelta as fWD, formatWorkerInitPrompt as fWI, sliceUtf8 as sU8 } from "./charter.ts"
import { acquireLeases as aLs, heartbeatLeases as hLs, listHolderWritePaths as lHW, listLeases as lLs, pathsOverlap as pOv, pruneExpiredLeases as pEL, releaseLeases as rLs } from "./leases.ts"
import { expandPoolTargets as xP0, inferMessageKind as iMK, mentionKeysFor as mK, parseMentions as pMn } from "./mentions.ts"
import { applyPolicyRedact as aPR, checkPolicyCanSpawn as cPS, getSwarmPolicies as gSP, isSessionHalted as iSH, notifyPolicySpawn as nPS } from "./policy.ts"
import type { RpcControlInput as Rci, RpcControlResult as Rcr } from "./rpc.ts"
import { assertValidWorkerName as aVN, crypto, fs, normalizeRelPath as nRp, path, redactSecrets as rSc } from "./security.ts"
import { capSet as cS0, pruneFinishedSwarms as pFS, shiftSwarmClock as sSC, type SwarmStore } from "./store.ts"
import type {
  BarrierRecord as Br, CallerContext as Cc, CheckpointRecord as Ck, DerivedThreadStatus as Dts, DerivedThreadView as Dtv, DiagCode as Dc, DiagEntry as De,
  DoctorCounters as Dct, LeaseMode as Lm, LeaseRecord as Lr, MergeMode as Mm, MessageKind as Mk, ModelRef as Mr, SalvageInfo as Si,
  SessionBinding as Sb, SwarmConfig as Sc, SwarmPlan as Sp, SwarmRecord as Sw, UiBarrier as Ub, UiSnapshotInput as Usi, V2Context as V2,
  WorkerRecord as Wk, WorkspaceMode as Wm,
} from "./types.ts"
import {
  batchDeleteRefs as bDR, CKPT_ID_RE as ckR, ckptRefName as cRN, getWorktreeFullDiff as gFD, gitBaseRestoreCheck as gRC, gitCommitSha as gCS, gitHasCommit as gHC,
  gitRepointBranch as gRB, gitResetHard as gRH, gitUpdateRef as gUR, inspectWorktree as iWt, mergeWorktree as mWt, removeWorktree as rmW0, resolveWorkspace as rWs,
  salvageWorktree as sWt, tryGitHead as tGH, type MergeResult, type WorkspaceInfo,
} from "./worktree.ts"
type S = string; type N = number; type B = boolean; type U = unknown; type R = Record<S, U>; type Ra = Record<S, any>; type Tm = ReturnType<typeof setTimeout>
type MR = MergeResult & { hint?: S; mergedWorkers?: S[]; failed?: Array<{ name: S; reason: S; conflicts?: S[]; violations?: S[] }> }; type CW = { s: N; m: B; d: B }; type WO = { fc?: B; ap?: B }
type PL = { i: S; h: N; n: N; g: S }; type EX = { u: N; m: N; r: S; k: ProviderErrorKind; c: S }; type PI = { reason: S; provider?: S; model?: S }
type QP = [S, S | undefined, S, Mr | null, N, S | undefined, Wm, S | undefined, S[] | undefined, S[] | undefined, Lm, B | undefined, S[], S, U, S | undefined, S | undefined]
export interface RuntimeDeps {
  store: SwarmStore; config: Sc; getCtx: (s?: S) => V2 | undefined; bindSession: (s: S, b: Sb) => void; unbindSession: (s: S) => void
  getBinding: (s: S) => Sb | undefined; getCaller?: (s: S) => Cc | undefined; onModelChanged?: (s: S, r: Mr) => void
  onSwarmsChanged?: (n: N) => void; onSwarmStopped?: (c: S, r: S) => void; emitUi?: (e: S, d: U) => void; recovered?: Set<S>; now?: () => N }
export type ProviderErrorKind = "hard_billing" | "transient_rate_limit" | "network_offline" | "other"
export interface ProviderErrorInfo { kind: ProviderErrorKind; scope: "provider" | "model"; reason: S }
export interface AddWorkersInput {
  name: S; brief: S; role?: S; roleLabel?: S; role_label?: S; workers?: AddWorkersInput[]
  tasks?: S[]; n?: N; homogeneous?: B; agent?: S; model?: S; tier?: S; variant?: S
  workspace?: Wm; baseRef?: S; base_ref?: S; adopt?: S; leases?: S[]; shardLeases?: S[]; shard_leases?: S[]
  readLeases?: S[]; read_leases?: S[]; leaseMode?: Lm; readOnly?: B; dryRun?: B; dependsOn?: S[]; depends_on?: S[] }
export interface WaitInput { since?: N; mentionsOnly?: B; waitFor?: S[] | "all" }
export interface WaitResult {
  ok?: B; parked: B; since: N; head: N; nextSince: N; after_seq?: N; messages?: BoardReadItem[]; barrier_met?: B; barrier_broken?: B
  reason?: S; provider?: S; model?: S; done?: S[]; pending?: S[]; waiting_on?: S[]; failed?: S[]; salvage?: R; error?: S; hint?: S }
const { max: mx, min: mn0, floor: fl0, round: rn0, ceil: cl0 } = Math, iA = Array.isArray, jS = JSON.stringify, jP = JSON.parse, oV = Object.values, oE = Object.entries, S1 = String
const U0 = undefined, N0 = null, sT = setTimeout, Z = (a: { length: N }) => a.length, ic = (a: { includes: (x: any) => B }, x: U) => a.includes(x), s2 = (a: S, b: S) => a.startsWith(b)
const iS = (v: U): v is S => typeof v === "string", iN = (v: U): v is N => typeof v === "number" && Number.isFinite(v)
const iR = (v: U): v is R => !!(v && typeof v === "object" && !iA(v)), lc = (s: S) => s.toLowerCase(), sl = <T extends S | readonly unknown[]>(a: T, n: N) => a.slice(0, n) as T
const C = "coordinator", W = "worktree", WK = "worker", A0 = "active", Q0 = "queued", W0 = "working", I0 = "waiting", S0 = "stopped", K0 = "killed", P0 = "paused", B0 = "blocker"
const BE = "billing_exhausted", RL = "rate_limited", NO = "network_offline" as const, RS = "restarted", DL = "deleted", CF = "coordinator_failed", DF = "dependency_failed"
const PV = "provider" as const, I1 = "interrupted", MN = "manual" as const, SL = "stalled", FL = "failed", WT = "write" as const, DN = "done" as const, AL = "all", PR = "provider.", DY = "dirty=1", SY = "system" as const, ST0 = "start"
const mS = <T = S>(a?: Iterable<T>) => new Set<T>(a)
const HB = "hard_billing" as const, TL = "transient_rate_limit" as const, SE = "no active swarm", SI = "swarm_id=? AND ", WR = `${SI}name=?`, AP = "status IN ('active','paused')"
const SA = "status='active'", SP = "status='paused'", PN = "pause_reason=NULL", WP = "worktree_path", D0 = ",dirty=0", SM = "switchModel", CS = "coordinator_session_id"
const SW = "state='working'", ST = "state='waiting'", FI = "fallback_index", TU = "turns_used", TN = "spawns_this_turn", OP = "status='open'", PK = "status='parked'"
const FB = `FROM barriers WHERE ${SI}`, BO = `${FB}${OP}`, FS = "FROM swarms WHERE ", FW = "FROM workers WHERE ", FM = `FROM messages WHERE ${SI}`
const FC = "FROM checkpoints WHERE swarm_id=?", FX = "FROM messages m JOIN message_mentions mm ON mm.swarm_id=m.swarm_id AND mm.seq=m.seq WHERE m.swarm_id=? "
const WM = "wait_since=MAX(wait_since,last_read_seq)", LA = "last_activity_at=?", LR = "last_read_seq=MAX(last_read_seq,?)", OD = " ORDER BY created_at DESC,rowid DESC"
const WC = `swarm_id,name,session_id,agent,model,variant,workspace,${WP},branch,base_ref,state,read_only,last_read_seq,last_activity_at,${FI},created_at,updated_at,deps_json`
const TB = 900_000, TR = 60_000, PD = [5_000, 15_000, 30_000], VO = ["low", "medium", "high", "max"], NF = { ok: false, reason: "not_found" as const }, NP = { ok: false, reason: "noop" as const }, OK = { ok: true }
const BT = /^(?:go-access|quota|budget-limit|model-budget-limit|go-limit|free-limit|chatgpt-(?:workspace-)?limit)$/
const BK = mS([BE, RL, "max_turns", I1, MN, SL, RS, DF]), BC = mS(["budget_warned", "read_only", "mentions_only", "dirty"])
const UR = /https?:\/\/[a-zA-Z0-9._:\-[\]]+/, WNR = /^[a-z0-9][a-z0-9_-]{0,23}$/, EN = /^(?:E(?:NOENT|ACCES|PERM|BUSY|NOTEMPTY|EXIST|CONN(?:RESET|REFUSED)|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|PROTO)|SQLITE_(?:BUSY|CORRUPT|NOTADB))$/
const CR = /insufficient[_ -]?(?:balance|credits|funds)|payment required|out of credits/i
const BL = /insufficient[_ -]?quota|billing|quota[_ -]?exhausted|package has expired|free usage exceeded|"1113"|"130[89]"|"1310"/i
const AU = /revoked|invalid.*key|deactivated|subscription[\s\S]{0,40}(?:ended|expired)|workspace.*ended/i, SH = /retry (?:after|in)|per (?:minute|second)|\b[rt]pm\b/i
const EF = /without finish_reason|unexpected eof|premature close/i, RR = /rate[_ -]?limit|too many requests|overloaded|capacity|resource[_ -]?exhausted|\b429\b|\b503\b/i
const NT = /\b(?:E(?:NOTFOUND|AI_AGAIN|PIPE|PROTO|(?:SOCKET)?TIMEDOUT|CONN(?:RESET|REFUSED|ABORTED)|(?:HOST|NET)UNREACH)|UND_ERR_\w*(?:TIMEOUT|SOCKET|ABORTED))\b/i
const NT2 = /ERR_(?:(?:SOCKET_CONNECTION|TLS_HANDSHAKE)_TIMEOUT|STREAM_PREMATURE_CLOSE)|FailedToOpenSocket|UnableToConnect/i
const NT3 = /fetch failed|no such host|socket hang up|cannot connect|network(?: is)? (?:unreachable|error|down)|connection ?(?:reset|refused|closed)|tls handshake/i
const SC: Record<S, S> = { queued: "queue", working: "work", waiting: "wait", stopped: "stop" }, PH = "Parked; end turn (0 tools)."
const PT: Record<S, S> = {
  network_offline: "P:net", restarted: "P:rst", billing_exhausted: "P:bill", rate_limited: "P:rl", max_turns: "P:turn",
  interrupted: "P:int", manual: "P:man", stalled: "P:stl", halted: "P:hlt", dependency_failed: "P:dep",
}
const MH: Array<[S, S]> = [
  ["dirty worktree", "Ask worker to git add+commit, then retry merge."],
  ["dirty base", "Clean/commit base repo, then retry swarm merge."],
  ["unleased", "Ask worker to revert unleased files, or kill(force:true)."],
  ["fast-forward", 'Retry swarm({action:"merge", name, mode:"squash"}).'],
  ["untracked", "Remove conflicting untracked base files, then retry merge."],
]
const sD = (a: S, b: S) => { const x = path.resolve(a), y = path.resolve(b); return process.platform === "win32" ? lc(x) === lc(y) : x === y }
const eM = (e: U) => (e instanceof Error ? e.message : S1(e)), id1 = (p: S) => `${p}_${crypto.randomBytes(6).toString("hex")}`, nf = (n: S) => `worker not found: ${n}`
const cT = clearTimeout, fE = fs.existsSync, dF = (x: { dirtyFiles: S[] }) => x.dirtyFiles, bS = (x: { branchSha?: S | null }) => x.branchSha
const nm0 = (v: U) => (iN(v) ? v : 0), st0 = (v: U) => (v == N0 ? N0 : S1(v)), cp = (v: N, h: N) => mn0(h, mx(0, fl0(v))), tr = (v: U) => (iS(v) ? v.trim() : "")
const cap = (s: S, n: N) => (s.length <= n ? s : `${sl(s, n - 3)}...`), slp = (ms: N) => new Promise<void>((r) => { sT(r, ms) }), fB = <T>(a: T[]) => a.filter(Boolean)
const cl = <T extends Ra>(o: T): T => { for (const k in o) if (o[k] === U0) delete o[k]; return o }, dl = (m: Ra, k: U) => m.delete(k), wN = (a: readonly Wk[]) => a.map((w) => w.name)
const th: (m: S) => never = (m) => { throw new Error(m) }, zV = () => {}, zN = () => N0
const pt = <K, V>(m: Map<K, V>, k: K, v: V, c = 128) => { if (!dl(m, k) && m.size >= c) { const f = m.keys().next().value; if (f !== U0) dl(m, f) }; m.set(k, v) }
const fl = (reason: S, conflicts?: S[], hint?: S) => cl({ ok: false as B, reason, conflicts, hint }), eO = (error: S) => ({ ok: false as B, error })
const mM0 = (mode: Mm, ok: B, reason: S, x?: Partial<MR>): MR => ({ ok, mode, clean: ok, merged: false, files: [], violations: [], conflicts: [], reason, ...x })
const mH = (r: MergeResult) => r.ok ? U0 : Z(r.conflicts) ? "Check diff, resolve or kill(force:true) and respawn." : MH.find(([k]) => ic(r.reason ?? "", k))?.[1]
const pI = (r: { providerID: S }) => r.providerID, vR = <T extends { variant?: S | null }>(x: T): T["variant"] => x.variant
const mK1 = (r: Mr) => `${pI(r)}/${r.id}`, mM = <V = N, K = S>() => new Map<K, V>(), tS = (u: N, t: N) => mx(1, cl0((u - t) / 1000))
const nP = (s: S) => s.replace(/\/+$/, ""), nW = (s: S) => lc(tr(s)).replace(/^@/, ""), pN = (p: S, r: S) => { const t = tr(p); return t ? nRp(t, r)?.replace(/\/+$/, "") ?? N0 : N0 }
const dfs = (ad: Map<S, S[]>, s0: readonly S[]) => { const sn = mS(), sk = [...s0]; while (Z(sk)) { const c = sk.pop()!; if (!sn.has(c)) { sn.add(c); for (const n of ad.get(c) ?? []) sk.push(n) } }; return sn }
const tOrd = (ws: readonly Wk[]) => {
  const by = new Map(ws.map((w) => [w.name, w])), sn = mS(), out: Wk[] = []
  const vis = (w: Wk) => { if (sn.has(w.name)) return; sn.add(w.name); for (const d of w.deps ?? []) { const x = by.get(d); if (x) vis(x) }; out.push(w) }
  for (const w of [...ws].sort((a, b) => a.createdAt - b.createdAt)) vis(w); return out }
const bB = (b: { dn: S[]; fd: S[]; pd: S[]; bl?: PI; sv: R }, barrier?: S) => cl({
  barrier_broken: true, barrier, reason: b.bl?.reason, provider: b.bl?.provider, model: b.bl?.model,
  failed: b.fd, done: b.dn, pending: b.pd, salvage: Object.keys(b.sv).length ? b.sv : U0, hint: 'Call swarm({action:"status"}), then model/respawn/kill failed workers.' })
const mR = <T>(r: R): T => {
  const o: R = {}
  for (const [k, v] of oE(r)) {
    if (k === "seq_head" || (/^(?:pause|plan|deps)/.test(k) && v == N0)) continue
    if (k === "wait_for_json") o.waitFor = jP(S1(v || "[]"))
    else if (k === "plan_json" || k === "deps_json") try { const a = jP(S1(v)); if (k[0] === "p" || (iA(a) && Z(a))) o[k[0] === "p" ? "plan" : "deps"] = a } catch {}
    else o[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = BC.has(k) ? !!v : (v ?? N0) }
  return o as T }
const pMS = (sp: S, ts: Record<S, S> = {}, ev?: S): Mr | null => {
  const t = tr(sp), ci = !ic(t, "/") ? t.indexOf(":") : -1, b0 = ci > 0 ? sl(t, ci) : "", t0 = iS(ts[t]) ? ts[t] : ""
  const h = !t0 && b0 && iS(ts[b0]) ? ts[b0] : "", rw = tr(t0 || h || t), s = rw.indexOf("/"); if (s <= 0 || s === Z(rw) - 1) return N0
  const rt = rw.slice(s + 1), c = rt.indexOf(":"), v = tr(ev) || (h ? tr(t.slice(ci + 1)) : "") || (c > 0 ? rt.slice(c + 1) : "")
  return cl({ providerID: sl(rw, s), id: c > 0 ? sl(rt, c) : rt, variant: v || U0 }) }
const fMR = async (ctx: V2 | undefined, ms = 2_000): Promise<R[] | null> => {
  const md = ctx?.model; if (typeof md?.list !== "function") return N0; let tm: Tm | undefined
  try {
    const rw = await Promise.race([Promise.resolve(md.list()), new Promise<never>((_, j) => { tm = sT(() => j(0), ms); tm.unref?.() })])
    return iA(rw) ? rw : iR(rw) && iA(rw.data) ? rw.data : N0
  } catch { return N0 } finally { if (tm) cT(tm) } }
const eP = (err: U) => {
  const o = (v: U): R => (iR(v) ? v : {}), e = o(err), ca = o(e.cause), rp = o(e.response), xs = [e, o(e.data), ca, o(ca.cause), rp]
  const t = S1(e.type ?? xs[1].type ?? ca.type ?? e.name ?? ""), gU = (c: U) => { if (!ori && iS(c)) { const u = UR.exec(c); if (u) try { const p = new URL(u[0]); if (/^https?:$/.test(p.protocol)) ori = p.origin } catch {} } }
  let st = 0, cd = "", m = "", ori: S | null = N0
  for (const x of xs) {
    if (!st) st = iN(x.status) ? x.status : iN(x.statusCode) ? x.statusCode : 0
    if (iS(x.code) && x.code) cd += ` ${x.code}`; if (iS(x.message) && x.message) m += ` ${x.message}`; gU(x.url) }
  if (iS(e.reason) && e.reason) m += ` ${e.reason}`; if (rp.body != N0) try { m += ` ${iS(rp.body) ? rp.body : jS(rp.body)}` } catch {}
  m = iS(err) ? err : tr(m); gU(m); const c0 = tr(cd)
  return { t, st, cd: c0, m, eno: c0.split(/\s+/).find((x) => EN.test(x)), hst: st >= 100 && st <= 599 ? fl0(st) : U0, ori } }
const cPE = (err: U): ProviderErrorInfo => {
  const { t, st, cd, m } = eP(err), r = t || (st ? `HTTP ${st}` : cap(m || "provider error", 80)), mk = (kind: ProviderErrorKind, scope: "provider" | "model" = PV) => ({ kind, scope, reason: r })
  if (s2(t, PR) && BT.test(t.slice(9))) return mk(HB, t === `${PR}model-budget-limit` ? "model" : PV)
  if (st === 402) return mk(HB); if (t === `${PR}invalid-output` && EF.test(m)) return mk(NO)
  if (st === 502 || st === 504 || (st >= 520 && st <= 524)) return mk(TL)
  const net = t === `${PR}transport` || t === `${PR}timeout` || EF.test(m) || NT.test(`${cd} ${m}`)
  if (!(st >= 400 && st < 500 && st !== 408) && (net || NT2.test(`${cd} ${m}`) || NT3.test(m) || ((st === 0 || st === 408) && /timed? ?out/i.test(m)))) return mk(NO)
  const ai = /^AI\.Error/i.test(t), au = AU.test(m), cr = CR.test(m), i4 = st === 429 || /\b429\b/.test(m)
  if ((t === `${PR}auth` || st === 401 || st === 403 || ai) && au) return mk(HB)
  if ((st === 401 || st === 403 || i4 || ai || /\b40[13]\b/.test(m)) && (cr || BL.test(m)) && !(i4 && SH.test(m))) return mk(HB, st === 401 || cr || au ? PV : "model")
  return mk(t === `${PR}rate-limit` || st === 429 || st === 503 || RR.test(m) ? TL : "other", "model") }
const fV = (f: Mr | null, { providerID: p, id, variant: tv }: Mr, vs: Set<S> | null): Mr => {
  let v = f && pI(f) !== p ? tv : (tv ?? (f ? vR(f) : U0))
  if (v && vs !== N0 && !vs.has(v)) { const o = VO.indexOf(v); v = U0; for (let j = o - 1; j >= 0; j--) if (vs.has(VO[j])) { v = VO[j]; break } }
  return cl({ providerID: p, id, variant: v ?? U0 }) }
const rO = (v: U): Mr | null => iR(v) && iS(v.providerID) && iS(v.id) && v.providerID && v.id ? cl({ providerID: v.providerID, id: v.id, variant: iS(v.variant) && v.variant ? v.variant : U0 }) : N0
const cRt = (d: RuntimeDeps) => {
  const { store: st, config: cfg, getBinding: gB, getCtx: gC, unbindSession: ub } = d
  const { data_dir: dd, lease_ttl_ms: lT, max_turns_per_worker: mW, fallback_models: fbs, tiers: trs, redact_patterns: rPt } = cfg
  const tx = <T>(f: () => T) => st.transaction(f)
  const oS = (s: S) => gC(s)?.session, sc = (s: S, m: keyof NonNullable<V2["session"]>, x?: R) => (oS(s)?.[m] as ((a: R) => Promise<U>) | undefined)?.({ sessionID: s, ...x })
  const cS = (x: { coordinatorSessionId: S }) => x.coordinatorSessionId, rR = <T extends { repoRoot: S }>(x: T) => x.repoRoot
  const wP = (w: Wk) => w.worktreePath, sI = (w: { sessionId: S }) => w.sessionId, pZ = (w: { pauseReason?: S | null }) => w.pauseReason
  const mA = (w: { mergedAt?: N | null }) => w.mergedAt, iW = (w: Wk) => w.workspace === W, wS = (w: Wk) => w.state === S0, sQ = (w: Wk) => w.state === Q0, iQ = (w: Wk) => sQ(w) || s2(sI(w), "queued:")
  const iP = (w: Wk) => w.state === P0, wK = (w: Wk) => w.state === W0, wI = (w: Wk) => w.state === I0
  const sA = (x: { status: S }) => x.status === A0, sP = (x: { status: S }) => x.status === P0, sS = (x: { status: S }) => x.status === S0
  const iU = (p: S | null | undefined) => p === BE || p === RL || p === CF
  const iL = (w: Wk) => w.state !== K0, iRn = (w: Wk) => iP(w) && (pZ(w) === NO || pZ(w) === RS), rM = () => globalThis.performance?.now() ?? Date.now()
  const bs = mM(), wg = mS(), cd = mS(), sl0 = mS(), cw = mM<CW>(), lp = mM<{ s: N; m: B }>(), pl = mM<PL>(), cm = mM<1>(), id0 = mM(), qp = mM<QP>(), svL = mM<S[]>(), pmp = mS(), pmR = mS(), pTm = mM<Tm>(), lLn = mM<N>()
  const ex = mM<EX>(), pr = mM<PI>(), cf = mM(), rc = mM(), ws0 = mM(), tg = mM(), sv = mM<Si>(), rP = mS(), cD = mM<S>()
  const pO = mS(), vc = mM<Set<S> | null>(), pM = mM<Mr>(), si = mM<N>(), rlb = mM<S>(), rec = d.recovered ?? mS(), dg: De[] = []
  const cnt: Dct = { rpc_drops: 0, send_err: 0, prune_err: 0, pump_err: 0, ckpt_err: 0, sse_bp_drops: 0, git_err: 0 }
  let vAt = 0, oAt = 0, pSt = 0, flp = 0, lRs = 0, nTm: Tm | null = N0
  const nw = () => (d.now ? d.now() : Date.now()), mn = () => (d.now ? d.now() : rM()); let lW = nw(), lM = mn()
  const em = (e: S, x: U) => d.emitUi?.(e, x), eI = (e: S, swarmId: S) => em(e, { swarmId }), er = (i: S) => eI("roster.updated", i), es = (x: U) => em("swarm.updated", x)
  const q = (s: S, ...v: U[]) => st.get<Ra>(s, ...(v as any)), qa = (s: S, ...v: U[]) => st.all<Ra>(s, ...(v as any)), qr = (s: S, ...v: U[]) => st.run(s, ...(v as any))
  const iQ0 = (t: S, c: S, ...v: U[]) => qr(`INSERT ${t} (${c}) VALUES (${"?,".repeat(c.split(",").length).slice(0, -1)})`, ...v)
  const qL = (s: S, ...v: U[]) => q(`SELECT * ${s}`, ...v), qaL = (s: S, ...v: U[]) => qa(`SELECT * ${s}`, ...v)
  const qn = (s: S, ...v: U[]) => +(oV(q(s, ...v) ?? {})[0] ?? 0), gQ = (s: S, ...v: U[]) => !!q(`SELECT 1 ${s} LIMIT 1`, ...v), qS = (w: S, ...v: U[]) => qL(FS + w, ...v)
  const qaS = (w: S, ...v: U[]) => qaL(FS + w, ...v).map(mR<Sw>), rB = (s: S) => gB(s) ?? th(SE)
  const bk = (i: S, n: S) => `${i}:${n}`, mC = () => cp(cfg.max_concurrent, 32) || 1, dB = (i: S, n: S, f = 3) => { const k = bk(i, n); if (f & 1) dl(pr, k); if (f & 2) dl(sl0, k) }
  const gC0 = (rr: S, x: S) => gCS(rr, dd, x), rl = (i: S, n: S, r: S) => rLs(st, i, n, r as any)
  const aL = (swarmId: S, worker: S, repoRoot: S, paths: S[], mode: Lm, workspace: Wm, now: N) => aLs(st, { swarmId, worker, repoRoot, paths, mode, workspace, ttlMs: lT, now })
  const iWk = (id: S, n: S, sid: S, a: S, m: Mr | null, v: S | undefined, w: Wm, wp: S | null, br: S | null, bR: S | null, s1: S, o: B | undefined, lr: N, t: N, f: N, dp: S[]) =>
    iQ0("INTO workers", WC, id, n, sid, a, m ? mK1(m) : N0, (m ? vR(m) : U0) ?? v ?? N0, w, wp, br, bR, s1, o ? 1 : 0, lr, t, f, t, t, Z(dp) ? jS(dp) : N0)
  const wO = (rr: S | null, w?: Wk, wp?: B) => ({ repoRoot: rr, dataDir: dd, ...(w ? { worktreePath: wp ? wP(w) : U0, branch: w.branch, baseRef: w.baseRef } : {}) })
  const svW = (i: S, n: S) => { const l = lHW(st, i, n, nw()); if (Z(l)) pt(svL, bk(i, n), l, 256) }
  const alL = (i: S, n: S) => { const a = lHW(st, i, n, nw()), m = svL.get(bk(i, n)), s = sv.get(bk(i, n)); return Z(a) ? a : m?.length ? m : s?.dirtyFiles?.length ? s.dirtyFiles : ["."] }
  const hb = (i: S, n: S, t = nw()) => hLs(st, i, n, lT, t), lL = (i: S, t = nw()) => lLs(st, i, { now: t }), syN = () => { d.onSwarmsChanged?.(qn(`SELECT COUNT(*) ${FS}${SA}`)) }
  const dg1 = (code: Dc, op: S, swarm_id?: S, worker?: S, err?: U) => {
    const p = err !== U0 ? eP(err) : N0; dg.push(cl({ ts: nw(), code, op, swarm_id: swarm_id || U0, worker: worker || U0, errno: p?.eno, status: p?.hst })); if (Z(dg) > 32) dg.shift() }
  const sE = (o: S, i: S, n: S | undefined, e: U) => { cnt.send_err++; dg1("SEND_ERR", o, i, n, e) }
  const cE0 = (e: U) => {
    const i = cPE(e); if (oAt > 0 && i.kind === TL && i.scope === PV) return { kind: NO, scope: PV, reason: i.reason }
    if (i.kind === NO) { const o = eP(e).ori; if (o && pO.size < 8) pO.add(o) }; return i }
  const rx = (t: S, s?: S) => rSc(t, { extraPatterns: rPt, policyRedact: (x) => aPR(x, s) })
  const sRlb = (v: U, s?: S) => { const t = tr(v).replace(/[\r\n\t\x00-\x1f\x7f]+/g, " "); return t ? sl(rx(t, s), 64) : U0 }
  const pm = (swarmId: S, sender: S, kind: Mk, mentions: S[], text: S, replyTo: N | null = N0, sessionId?: S) => pMg(st, { swarmId, sender, kind, mentions, text, replyTo, sessionId, redactOptions: { extraPatterns: rPt } })
  const sy = (i: S, t: S, m: S[] = [], k: Mk = SY) => pm(i, SY, k, m, t, N0, gs(i)?.coordinatorSessionId), sB = (i: S, m: S) => sy(i, `@${C} [blocker] ${m}`, [C], B0)
  const bE = async (i: S, t: S, sk = false) => { sB(i, t); const br = await eB(i), sw = wA(i); if (!sk && !br.w.has(C) && sw && cC(i, cS(sw))) await wF(i, t, { fc: true }) }
  const us = (i: S, c: S, ...v: U[]) => qr(`UPDATE swarms SET ${c},updated_at=? WHERE id=?`, ...v, nw(), i), uw = (i: S, n: S, c: S, ...v: U[]) => qr(`UPDATE workers SET ${c},updated_at=? WHERE ${WR}`, ...v, nw(), i, n)
  const pw = (i: S, n: S, s: S, p: S | null, x = "") => uw(i, n, `state='${s}',pause_reason=?${x}`, p), pS = (i: S, r: S) => ps(i, U0, r)
  const pW = async (i: S, sw: Sw | null, w: Wk, s1: S, p: S, svT: S | 0, fm: (r: S) => S, sk = false) => {
    const s = svT && sw ? await tS0(sw, w, svT) : N0; pw(i, w.name, s1, p, D0)
    if (s1 === P0 && (p === I1 || p === SL)) pt(pr, bk(i, w.name), { reason: p }); er(i); await bE(i, fm(s ? `, salvaged ${s.refName}` : ""), sk); await fD(i); await pSc(i) }
  const clM = (i: S, n: S) => uw(i, n, "merged_at=NULL,merged_commit=NULL,merged_branch_sha=NULL"), clD = (i: S) => { dl(sl0, `${i}:deadlock`); dl(id0, i) }
  const shf = (i: S, dt: N, ts = nw()) => { if (iN(dt) && dt > 0) { sSC(st, i, dt, ts); const t = id0.get(i); if (t !== U0) id0.set(i, mn0(ts, t + fl0(dt))) } }
  const sC = () => { if (d.now) return; const w = Date.now(), m = rM(), j = w - lW - (m - lM); lW = w; lM = m; if (j > 5_000) { for (const r of qa(`SELECT id ${FS}${SA}`)) shf(r.id, j, w); dg1("CLOCK_SHIFT", "clock") } }
  const rv = (i: S, n: S, ts: N, x = "") => {
    if (!qr(`UPDATE workers SET ${ST},${DY},${PN},${WM},${LA},nudge_count=0${x},updated_at=? WHERE ${WR} AND state IN ('paused','stopped')`, ts, ts, i, n).changes) return false
    dB(i, n); hb(i, n, ts); return true }
  const aC = (i: S, sq: N, c = 0) => { if (sq > 0) qr(`UPDATE swarms SET coord_read_seq=${c ? "? WHERE id=? AND coord_read_seq=?" : "MAX(coord_read_seq,?) WHERE id=?"}`, sq, i, ...(c ? [sq - 1] : [])) }
  const iN0 = (s: S) => sc(s, "interrupt", { resume: false })?.catch(zV), ur = (i: S, n: S, s: N, m: B) => rBd(st, { swarmId: i, since: s, excludeSender: n, mentions: m ? mK(n) : U0 }).messages
  const hB = (i: S, w: S) => gQ(`${BO} AND waiter=?`, i, w), brs = (i: S): Br[] => qaL(`${BO} ORDER BY created_at ASC`, i).map(mR<Br>)
  const iBr = (id: S, sw: S, w: S, wf: S, nt: S, s1: S, af: N, t = nw()) => iQ0("OR REPLACE INTO barriers", "id,swarm_id,waiter,wait_for_json,notify,status,after_seq,created_at", id, sw, w, wf, nt, s1, af, t)
  const cBr = (w: S, ...v: U[]) => qr(`UPDATE barriers SET status='cancelled',fired_at=? WHERE ${w}`, nw(), ...v), qB = (i: S, w: S, r = OP) => cBr(`${SI}waiter=? AND ${r}`, i, w)
  const sPk = (i: S, s: N, m: B, t = nw()) => iBr(`pk_${i}`, i, C, "[]", m ? "1" : "0", "parked", s, t), cPk = (i: S) => qB(i, C, PK)
  const gPk = (i: S) => {
    const c = cw.get(i); if (c) return c; const r = q(`SELECT after_seq,notify ${FB}waiter=? AND ${PK} LIMIT 1`, i, C); if (!r) return U0
    const v: CW = { s: +(r.after_seq ?? 0), m: r.notify !== "0", d: false }; pt(cw, i, v, 256); return v }
  const pC = (i: S, s: N, m: B, t = nw()) => { const o = cw.get(i); dl(cd, i); pt(cw, i, { s, m: o?.d ? o.m : m, d: !!o?.d }, 256); pt(lp, i, { s, m }, 256); sPk(i, s, m, t) }
  const mB = (s: S) => pt(bs, s, mn(), 256), dS = (s: S) => { for (const x of [bs, wg, pl, cm, rc, ws0, tg, si]) dl(x, s) }
  const dC = (i: S, c?: CW, f?: B) => { if (c) c.d = true; else if (f) cS0(cd, i, 256) }, inF = (s: S) => bs.has(s) || wg.has(s)
  const ins = (sw: Sw, w: Wk, wp: B) => iWt(wO(rR(sw), w, wp) as any)
  const rmW = (rr: S | null, wp: S, br: S | null) => rmW0({ ...wO(rr), worktreePath: wp, branch: br, deleteBranch: true }).catch(() => ({ removed: false, branchDeleted: false }))
  const cP = (i: S) => { const t = pTm.get(i); if (t) { cT(t); dl(pTm, i) } }
  const drC = async (id: S, s: S, f?: 1) => {
    const c = cw.get(id)
    if (!cE(s) && !cD.has(id)) { const wd = dl(cd, id); if (c?.d) { await wk(id, C); return }; if (wd) { await wF(id, U0, { fc: true }); return } }
    if (f) await pSc(id); else oT(s) }
  const wF = (i: S, t?: S, o?: WO) => wk(i, C, t, o)
  const kCl = async (id: S, n: S, s0: S, wp: S | null, br: S | null, rr: S, del = 1) => {
    const k = bk(id, n); dl(qp, k); dl(pM, k); dl(rlb, k); rl(id, n, "kill"); dB(id, n, 1)
    if (s0 && !s2(s0, "queued:")) { await iN0(s0); dS(s0); ub(s0); await sc(s0, "remove")?.catch(zV) }
    if (wp) await rmW(rr, wp, br); if (del) qr(`DELETE ${FW}${WR}`, id, n) }
  const tS0 = async (sw: Sw, w: Wk, rsn: S) => {
    const wp = wP(w); if (!iW(w) || !wp || !fE(wp)) return N0
    try { const i = await sWt({ ...wO(rR(sw)), swarmId: sw.id, workerName: w.name, worktreePath: wp, reason: rsn } as any); if (i) { pt(sv, bk(sw.id, w.name), i); dg1("SALVAGE_OK", rsn, sw.id, w.name) }; return i }
    catch (e) { cnt.git_err += 1; dg1("SALVAGE_FAIL", rsn, sw.id, w.name, e); return N0 } }
  const wCk = async (sw: Sw, w: Wk) => { const i = await ins(sw, w, true); return { i, ok: mA(w) != N0 && w.mergedBranchSha != N0 && bS(i) === w.mergedBranchSha, dt: i.exists && !i.clean } }
  const sf = (i: S) => { const r = qS("id=?", i); return r ? { sw: mR<Sw>(r), h: +(r.seq_head ?? 0), rd: +(r.coord_read_seq ?? 0) } : N0 }, gs = (i: S) => sf(i)?.sw ?? N0, pmR0 = (s: S, v?: S) => pMS(s, trs, v)
  const rSw = (s?: S, act = 0): Sw | null => {
    if (s === "") return N0
    const a = s ? (gs(s) ?? (() => { const b = gB(s); return b ? gs(b.swarmId) : N0 })()) : N0; if (a) return act && sS(a) ? N0 : a
    const r = s ? (act ? N0 : qS(`${CS}=? ORDER BY updated_at DESC LIMIT 1`, s)) : qS(`${AP} ORDER BY status ASC,updated_at DESC LIMIT 1`); return r ? mR<Sw>(r) : N0 }
  const wR = (w: Wk) => { const k = bk(w.swarmId, w.name), r = pr.get(k), s = sv.get(k), rl0 = rlb.get(k); return !r && !s && !rl0 ? w : cl({ ...w, pauseReason: r?.reason ?? pZ(w), salvageRef: s?.refName, salvage: s, roleLabel: rl0 }) }
  const gw = (i: S, n: S) => { const r = qL(FW + WR, i, n); return r ? wR(mR<Wk>(r)) : N0 }, lw = (i: S): Wk[] => qaL(`${FW}swarm_id=? ORDER BY created_at ASC`, i).map((r: Ra) => wR(mR<Wk>(r)))
  const clP = (i: S, a = 0) => { const p = `${i}:`; for (const c of (a ? [pr, sv, svL, qp, rP, sl0, pM, rlb] : [pr, sv, rP]) as Ra[]) for (const k of c.keys()) if (s2(k, p)) dl(c, k) }
  const dSk = (i: S) => mS(qa(`SELECT DISTINCT sender ${FM}kind='done'`, i).map((r: Ra) => S1(r.sender)))
  const dfW = (i: S, n: S, w = gw(i, n)) => { if (!w) return true; const p = iP(w) ? (pr.get(bk(i, n))?.reason ?? pZ(w)) : pZ(w); return !iL(w) || wS(w) || !!(iP(w) && p && BK.has(p)) }
  const dMt = (i: S, n: S) => gQ(`${FM}sender=? AND kind='done'`, i, n) || (() => { const w = gw(i, n); return !!(w && mA(w) != N0) })()
  const dFl = (i: S, n: S) => !dMt(i, n) && dfW(i, n)
  const dAd = (ws: readonly Wk[], ex0?: ReadonlyArray<[S, S[]]>) => { const a = mM<S[]>(); for (const w of ws) if (w.deps?.length) a.set(w.name, w.deps); for (const [n, p] of ex0 ?? []) a.set(n, p); return a }
  const cU8 = (s: S, n = 65536) => { const r = sU8(s, n); return { t: r.text, tr: r.truncated } }
  const xPl = (ws: readonly Wk[], ts: readonly S[]) => {
    const lv = wN(ws.filter(iL)), al = wN(ws), o = mS(); for (const t of xP0(ts, lv)) for (const x of ic(lv, t) ? [t] : xP0([t], al)) o.add(x); return [...o] }
  const xSL = (rw: S[] | undefined, sh: S[] | undefined, i: N, n0: N, s0?: S): S[] | undefined => {
    const t0 = tr(s0).split(/\s+/)[0]?.replace(/[^a-z0-9._/-]/gi, "").replace(/^\/+|\/+$/g, "") || "", sb = (p: S) => p.replace(/\{i\}/g, `${i + 1}`).replace(/\{task\}/g, t0)
    return sh?.length ? (sh.some((p) => /\{(?:i|task)\}/.test(p)) ? fB(sh.map(sb)) : Z(sh) === n0 ? [sh[i]] : fB(sh.map(sb))) : rw?.length ? fB(rw.map(sb)) : U0 }
  const ovL = (l: S[] | undefined, r: S[] | undefined, wr: B, act: readonly Lr[], rr: S, sk?: S) => {
    const c = (xs: S[] | undefined, w: B) => !!(xs?.length && act.some((a) => a.worker !== sk && (w || a.mode === WT) && xs.some((p) => { const n = pN(p, rr); return n != N0 && pOv(n, a.path) })))
    return c(l, wr) || c(r, false) }
  const wA = (id: S) => { const s = gs(id); return s && sA(s) ? s : N0 }
  const mH0 = (n: S, k: S) => ic(mK(n, false), k)
  const dPv = (sw: Sw, ws: readonly Wk[]): Dtv[] => {
    const ts = sw.plan?.threads; if (!ts?.length) return []
    const ds = dSk(sw.id)
    return ts.map(({ id, title, tasks }) => {
      const mw: Wk[] = [], sn = mS(); let u = 0, d0 = 0, b = 0, a = 0, m = 0
      for (const k of tasks ?? []) {
        const t = lc(tr(k)); if (!t) continue; const e = ws.find((w) => w.name === t), ms = e ? [e] : ws.filter((w) => mH0(w.name, t))
        if (Z(ms)) for (const w of ms) { if (!sn.has(w.name)) { sn.add(w.name); mw.push(w) } } else u++ }
      for (const w of mw) {
        const { state: t, pauseReason: p, mergedAt: x, name: n } = w, iw = iW(w), dn = ds.has(n)
        t === P0 || (t === S0 && /failed|deleted|dependency_failed/.test(p ?? "")) ? b++
          : t === K0 || t === S0 || (iw && x != N0) || (!iw && t === I0 && dn) ? d0++
          : iw && x == N0 && dn ? m++ : (t === W0 || t === I0) && a++ }
      const total = Z(mw) + u, status: Dts = total && d0 === total ? DN : b ? "blocked" : a ? "active" : m ? "unmerged" : "pending"
      return { id, title, status, done: d0, total, workers: wN(mw) } }) }
  const pF = (pv: Dtv[]) => ({ planView: pv, planDone: pv.filter((t) => t.status === DN).length, planTotal: Z(pv) })
  const isE = (s: S) => { const r = pmR0(s), g = (k: S) => { const e = ex.get(k); return !e ? N0 : mn() >= e.m ? (dl(ex, k), N0) : e }; return r ? g(`${pI(r)}/*`) ?? g(mK1(r)) : g(s) }
  const mEx = (s: S | null | undefined, i: ProviderErrorInfo, err?: U, ttl?: N) => {
    if (oAt > 0) return; const r = s && i.kind !== "other" && i.kind !== NO ? pmR0(s) : N0; if (!r) return
    const t = i.kind === HB ? TB : (ttl ? mn0(TB, mx(TR, fl0(ttl))) : TR), p = err !== U0 ? eP(err) : N0
    pt(ex, i.scope === PV ? `${pI(r)}/*` : mK1(r), { u: nw() + t, m: mn() + t, r: i.reason, k: i.kind, c: p?.hst ? `HTTP_${p.hst}` : (p?.eno ?? (i.kind === HB ? "BILLING_EXHAUSTED" : "RATE_LIMIT")) }) }
  const clE = (s?: S) => { const r = s ? pmR0(s) : N0; if (!s) ex.clear(); else if (r) { dl(ex, mK1(r)); dl(ex, `${pI(r)}/*`) } }
  const nFb = (sk: S | null, fm = 0) => { for (let i = mx(0, fm); i < Z(fbs); i++) { const r = pmR0(fbs[i]), k = r ? mK1(r) : ""; if (r && k !== sk && !isE(k)) return { r, i, k } }; return N0 }
  const gV = async (s: S, k: S) => {
    const t = mn(); if (vAt > 0 && t - vAt < 300_000 && vc.has(k)) return vc.get(k) ?? N0
    const rs = await fMR(gC(s), 1_000); if (!rs) return N0; vc.clear(); vAt = t
    for (const r of rs) if (iR(r) && iS(r.id) && iS(r.providerID) && r.providerID) vc.set(mK1(r as any), iA(r.variants) ? mS(fB(r.variants.map((x) => (iR(x) && iS(x.id) ? x.id : "")))) : N0)
    return vc.get(k) ?? N0 }
  const cE = (cs: S) => { const m = d.getCaller?.(cs)?.model; return !!(m && isE(m)) }, hS = (i: S) => qn(`SELECT seq_head ${FS}id=?`, i)
  const bP = ({ status: s, pausedAt: p, createdAt: c, maxMinutes: mm, maxTokens: mt, tokensUsed: tu, maxCostUsd: mc, costUsd: cu }: Sw) => {
    sC(); const rn = s === P0 && p != N0 ? p : nw()
    return mx(mm > 0 ? (mx(0, rn - c) / 60_000 / mm) * 100 : 0, mt > 0 ? (tu / mt) * 100 : 0, mc && mc > 0 ? (cu / mc) * 100 : 0) }
  const cC = (i: S, cs: S) => !inF(cs) && !cE(cs) && !cD.has(i)
  const rD = async (sw: Sw, w: Wk): Promise<Ra> => { try { return await wCk(sw, w) } catch (e) { return { e: eM(e) } } }
  const mKs = (t: S) => { const ks = mK(t, false); return { ks, ph: ks.map(() => "?").join(",") } }
  const lD = (i: S, t: S, w: S) => {
    const { ks, ph } = mKs(t)
    return qn(`SELECT COALESCE(MAX(m.seq),0) ${FX}AND mm.target IN (${ph}) AND (m.kind='brief' OR (m.sender IN ('${C}',?) AND m.kind='post') OR (m.sender='system' AND m.body LIKE '%[steer]%'))`, i, ...ks, w) }
  const bSt = (i: S, ts: readonly S[], a = 0, wr = C) => {
    const dn: S[] = [], fd: S[] = [], pd: S[] = [], sv0: R = {}; let bl: PI | undefined
    for (const t of ts) {
      if (gQ(`${FM}sender=? AND kind='done' AND seq>?`, i, t, mx(a, lD(i, t, wr)))) { dn.push(t); continue }
      const w = gw(i, t), p = w && iP(w) ? (pr.get(bk(i, t)) ?? (pZ(w) ? { reason: pZ(w)! } : U0)) : U0, b0 = !!(p && BK.has(p.reason))
      if (w && (!iL(w) || wS(w) || b0)) {
        fd.push(t); if (b0 && !bl) bl = p; const s = sv.get(bk(i, t)), { branch, lastReadSeq: lastSeq, pauseReason, state } = w
        if (s || branch) sv0[t] = cl({ reason: p?.reason ?? pauseReason ?? state, branch, lastSeq, salvageRef: s?.refName, salvageSha: s?.commitSha, dirtyCount: s?.dirtyCount, dirtyFiles: s?.dirtyFiles && sl(s.dirtyFiles, 12) })
      } else pd.push(t) }
    return { dn, fd, pd, bl, sv: sv0 } }
  const hCy = (i: S, w: S, ts: readonly S[]) => { const ad = mM<S[]>(); for (const b of brs(i)) if (b.waiter !== w) ad.set(b.waiter, b.waitFor); return ic(ts, w) || dfs(ad, ts).has(w) }
  const sn = async (s: S, t: S, delivery: "queue" | "steer", resume = true) => {
    const x = oS(s), k = x?.synthetic ? "synthetic" : x?.prompt ? "prompt" : ""; if (!k) th("no send"); await (x as Ra)[k]({ sessionID: s, text: t, resume, delivery, metadata: { ultraswarmInternal: true } }) }
  const rt = async (sw: Sw, w: Wk, s1: "killed" | "stopped", dr: B, pre = false) => {
    const { sessionId: s, name: n, branch: br } = w, wp = wP(w), iw = iW(w), q0 = iQ(w), k = bk(sw.id, n); dl(qp, k); dl(pM, k); dl(rlb, k); if (dr) svW(sw.id, n)
    if (!q0) { if (!pre) { await iN0(s); if (iw && wp && dr) await slp(150) }; await sc(s, "update", { archived: true })?.catch(zV) }
    rl(sw.id, n, dr ? "kill" : DN)
    if (iw && wp && dr) { const { removed: r0, branchDeleted: b0 } = await rmW(rR(sw), wp, br), c = fB([r0 && `${WP}=NULL`, b0 && "branch=NULL"]); if (Z(c)) uw(sw.id, n, c.join(",")) }
    dB(sw.id, n, 1); pw(sw.id, n, s1, N0, D0); if (!q0) { dS(s); ub(s) } }
  const cSt = (ws: readonly Wk[]) => {
    let wk = 0, wt = 0, ps = 0, kl = 0, qd = 0
    for (const w of ws) { const x = w.state; if (x === W0) wk++; else if (x === I0) wt++; else if (x === P0) ps++; else if (x === K0) kl++; else if (x === Q0) qd++ }
    return { wk, wt, ps, kl, qd } }
  const aPb = () => {
    if (nTm || flp >= 5 || !gQ(`${FS}${SP} AND pause_reason=?`, NO)) { if (!nTm && flp < 5) oAt = pSt = 0; return }
    nTm = sT(() => { nTm = N0; void rPb() }, mx(1_000, rn0(PD[mn0(pSt, 2)] * (0.85 + Math.random() * 0.3)))); nTm.unref?.() }
  const rPb = async () => {
    const ls = qaS(`${SP} AND pause_reason=?`, NO); if (!Z(ls)) { oAt = pSt = flp = 0; return }
    let ok = false; const ac = new AbortController(), tm = sT(() => ac.abort(), 3_000); tm.unref?.()
    try { const r = await fetch(pO.values().next().value ?? "https://models.dev", { method: "HEAD", redirect: MN, signal: ac.signal }); ok = r.status >= 200 && r.status < 500 } catch {} finally { cT(tm) }
    if (!ok) { pSt = mn0(pSt + 1, 2); aPb(); return }
    const ts = nw(), dt = oAt > 0 ? mx(0, ts - oAt) : 0; oAt = pSt = 0; lRs = ts; if (dt > 0) for (const e of ex.values()) { e.u += dt; e.m += dt }
    for (const sw of ls) if (pZ(sw) !== MN && !(await iSH(cS(sw)))) { if (sw.pausedAt == N0 && dt > 0) shf(sw.id, dt, ts); dg1("NETWORK_RECOVERED", "probe", sw.id); await rs(sw.id, U0, false, true) } }
  const icp = (s: S) => gQ(`FROM swarms s JOIN barriers b ON b.swarm_id=s.id WHERE s.${CS}=? AND s.${SA} AND b.waiter='coordinator' AND b.${PK}`, s)
  const smf = (s: S, m: S | Mr | null | undefined) => {
    const r = iS(m) ? pmR0(m) : rO(m), b = r ? gB(s) : U0; if (!r || !b || b.role !== WK) return
    const { swarmId: i, name: n } = b, w = gw(i, n), k = mK1(r), v = vR(r) ?? N0; if (w && iL(w) && (w.model !== k || v !== (vR(w) ?? N0))) { uw(i, n, "model=?,variant=?", k, v); er(i) } }
  const oT = (s: S) => {
    dl(ws0, s); const b = gB(s); if (!b || b.role !== C) return; const x = sf(b.swarmId); if (!x || x.sw.status !== A0 || inF(s) || cw.has(x.sw.id) || icp(s)) return
    const i = x.sw.id; if (hB(i, C) || lw(i).some((w) => wK(w) || wI(w) || sQ(w))) { const p = lp.get(i); pC(i, mx(x.rd, p?.s ?? 0), p?.m ?? true) } }
  const gS = (i: S) => {
    sC(); const x = sf(i); if (!x) return N0; const ws = lw(i), pv = dPv(x.sw, ws)
    return { swarm: x.sw, head: x.h, budgetPct: bP(x.sw), workers: ws, leases: lL(i), barriers: brs(i), queuedCount: cSt(ws).qd, ...(Z(pv) ? pF(pv) : {}) } }
  const cPl = (s: S) => {
    const p0 = gSP(); if (!Z(p0)) return N0
    const rq = { callerSessionId: s, rootSessionId: s, swarmId: "", worker: C, agent: d.getCaller?.(s)?.agent ?? "", workspace: cfg.default_workspace, activeCount: 0 }
    const pd: Array<Promise<[Dc, S] | null>> = [], H: [Dc, S] = ["POLICY_HALT", "halted"]
    const go = (fn: () => U, ok: (v: U) => [Dc, S] | null, e0: (e: U) => [Dc, S]) => {
      let r: U; try { r = fn() } catch (e) { const x = e0(e); dg1(x[0], ST0); th(x[1]) }
      if (typeof (r as any)?.then === "function") pd.push((r as any).then(ok, e0)); else { const x = ok(r); if (x) { dg1(x[0], ST0); th(x[1]) } } }
    for (const x of p0) {
      go(() => x.isHalted?.(s), (v) => (v ? H : N0), () => H)
      go(() => x.canSpawn?.(rq), (v) => (v === false || (iR(v) && "allowed" in v && !v.allowed) ? ["POLICY_DENY", (iR(v) && st0(v.reason)) || `deny ${x.id}`] : N0), (e) => ["POLICY_DENY", `${x.id}: ${eM(e)}`]) }
    return Z(pd) ? Promise.all(pd).then((xs) => xs.find(Boolean) ?? N0) : N0 }
  const eB = async (id: S) => {
    const f: S[] = [], w = mS()
    for (const { id: bi, waitFor: wf, notify: nt0, waiter: wt, afterSeq: as } of brs(id)) {
      const who = nt0 ?? wt
      const o = tx(() => {
        if (q("SELECT status FROM barriers WHERE id=?", bi)?.status !== "open") return N0
        const s0 = bSt(id, wf, as ?? 0, wt); if (!Z(s0.fd) && Z(s0.dn) !== Z(wf)) return N0
        const b0 = Z(s0.fd) > 0; if (b0) cBr("id=?", bi); else qr("UPDATE barriers SET status='fired',fired_at=? WHERE id=?", nw(), bi)
        const nt = jS(b0 ? bB(s0, bi) : { barrier_met: true, barrier: bi, done: wf }); sy(id, `@${who} ${nt}`, [who], b0 ? B0 : SY); return { bl: s0.bl, nt } })
      if (!o) continue; f.push(bi)
      const sw = gs(id); if (!(who === C && ((o.bl && sw && cE(cS(sw)) && !nFb(N0)) || cD.has(id))) && await wk(id, who, o.nt, { fc: true })) w.add(who) }
    return { f, w } }
  const wk = async (id: S, n: S, nt?: S, o?: WO) => {
    const x = sf(id), sw = x?.sw, isC = n === C; if (!sw || (!sA(sw) && !(o?.ap && isC && sP(sw)))) return false
    const w = isC ? N0 : gw(id, n), c = isC ? gPk(id) : U0; if (isC ? (!c && !o?.fc) : (!w || (w.state !== I0 && w.state !== W0))) return false
    const cs = cS(sw), s = isC ? cs : sI(w!); if (inF(s) || (!isC && !wI(w!))) { if (isC) dC(id, c, o?.fc); else uw(id, n, DY); return false }
    wg.add(s); const g = tg.get(s) ?? 0
    try {
      if (await iSH(cs)) return false
      const s0 = isC ? (c ? c.s : x!.rd) : w!.waitSince, p0 = ur(id, n, s0, isC ? (c ? c.m : true) : w!.mentionsOnly)
      const nt0 = nt ?? (!isC && w!.nudgeCount >= 2 ? "stream reset; continue or post [blocker]" : U0); if (!Z(p0) && !nt0) return false
      const d0 = fWD({ headSeq: hS(id), state: sw.status, budgetPct: bP(sw), posts: p0, note: nt0 })
      if (isC) { if (c) c.d = false; dl(cd, id); dl(cw, id); dl(lp, id); dl(ws0, cs); cPk(id) } else uw(id, n, `${SW}${D0},${LA}`, nw())
      mB(s); await sn(s, d0.text, "queue"); const m = d0.deliveredMaxSeq > 0 ? d0.deliveredMaxSeq : s0
      if (isC) aC(id, m); else { if (m > 0) uw(id, n, LR, m); dl(id0, id) }; return true
    } catch (e) {
      sE("wake", id, isC ? U0 : n, e); if ((tg.get(s) ?? 0) === g) { dl(bs, s); if (!isC) uw(id, n, `${ST},${DY}`) }; if (isC) dC(id, c, o?.fc); return false
    } finally { dl(wg, s) } }
  const lnW = async (id: S, sw: Sw, n: S, q0: QP, frQ: B) => {
    const [b, s0, ag, mr, fi, rV, ws, rBr, eL, rR0, md, ro, dp, cs, pP, aN, rLb] = q0, ses = oS(cs); if (!ses?.create) th("no session.create")
    const rr = rR(sw), ts = nw(), ad = aN ? gw(id, aN) : N0; let loc: WorkspaceInfo | null = N0, wp: S | null = N0, cid = "", gr: Lr[] = [], adI: any
    try {
      let sR = rBr, oB: S | null | undefined
      if (ad) {
        const { name: an, branch: ab, baseRef: abr, lastReadSeq: alr } = ad, s1 = (await tS0(sw, ad, `adopt_${n}`)) ?? sv.get(bk(id, an)) ?? N0
        sR = s1?.commitSha ?? (s1 ? N0 : await gC0(rr, cRN(id, `wip-${an}-salvage`)).catch(zN)) ?? (ab ? await gC0(rr, ab) : N0) ?? abr ?? U0; oB = abr ?? U0
        adI = { from: an, sha: sR, ahead: (await ins(sw, ad, false).catch(zN))?.aheadCount ?? 0, dirtyFiles: s1?.dirtyFiles, lastSeq: alr } }
      loc = await rWs({ workspace: ws, cwd: rr, dataDir: dd, swarmId: id, workerName: n, baseRef: sR, worktree_link_paths: cfg.worktree_link_paths })
      const { directory: dr, workspace: lw0, branch: br, baseRef: lr0 } = loc; wp = lw0 === W ? dr : N0
      const aq = (ps: S[], m: Lm) => {
        const rr0 = loc!.repoRoot ?? rr, r = aL(id, n, rr0, ps, m, lw0, ts)
        if (r.ok) return r.leases
        if (m === "read" && Z(dp) && r.conflict) {
          const sk = mS([...dfs(dAd(lw(id)), dp)].filter((x) => dMt(id, x))), act = lL(id, ts), ns: S[] = []
          for (const rw of ps) { const x = pN(rw, rr0); if (x === N0) th(`bad path: ${rw}`); if (!ic(ns, x)) ns.push(x) }
          for (const x of ns) {
            const c = act.find((l) => l.worker !== n && !sk.has(l.worker) && l.mode === WT && pOv(x, l.path))
            if (c) throw Object.assign(new Error(`conflict ${x || "."}: ${c.worker}`), { conflicts: [`${x || "."} conflicts with ${c.worker}:${c.path || "."}`], hint: "Leases hold." }) }
          const exp = ts + mx(1e3, fl0(lT)), U = "INSERT INTO leases VALUES (?,?,?,?,?,?,?) ON CONFLICT(swarm_id,norm_path,holder) DO UPDATE SET mode=excluded.mode,workspace=excluded.workspace,expires_at=excluded.expires_at"
          const out = ns.map((x) => (qr(U, id, x, m, n, lw0, exp, ts), { swarmId: id, path: x, worker: n, mode: m, workspace: lw0, grantedAt: ts, expiresAt: exp }))
          qr("INSERT OR IGNORE INTO leases VALUES (?,?,'read',?,'inherit',?,?)", id, "\x01scoped", n, 864e13, ts); return out }
        throw Object.assign(new Error(r.reason), { conflicts: [r.conflict ? `${r.conflict.path || "."} conflicts with ${r.conflict.worker}:${r.conflict.path || "."}` : r.reason], hint: "Leases hold." }) }
      tx(() => {
        if (ad) { svW(id, ad.name); rl(id, ad.name, "kill"); pw(id, ad.name, K0, "adopted", D0); if (!iQ(ad)) { dS(sI(ad)); ub(sI(ad)) } }
        if (rR0?.length) gr = aq(rR0, "read"); if (eL?.length) { const w = aq(eL, md); gr = [...gr.filter((g) => !w.some((x) => x.path === g.path)), ...w] } })
      const bm = pm(id, C, "brief", [n], `@${n} ${b}${s0 ? `\n\nSlice: ${s0}` : ""}`, N0, cs); aC(id, bm.seq, 1)
      const md0 = { ultraswarm: { swarmId: id, coordinatorSessionId: cs, worker: n, role: WK } }
      const res = (await ses!.create!(cl({ location: { directory: dr }, directory: dr, agent: ag || U0, model: mr ?? U0, permissions: pP, title: `${sw.title || id}:${n}`, metadata: md0 }))) as Ra
      const rd = res?.data ?? res, cD0 = res?.location?.directory ?? res?.directory ?? rd?.location?.directory ?? rd?.directory; cid = S1(res?.id ?? res?.sessionID ?? rd?.id ?? ""); if (!cid) th(`no session id: ${n}`)
      if (wp && iS(cD0) && !sD(cD0, dr)) { if (typeof ses!.move !== "function") th("wt mismatch; no session.move"); await sc(cid, "move", { directory: dr }) }
      if (ag) await sc(cid, "switchAgent", { agent: ag })?.catch(zV); if (mr) await sc(cid, SM, { model: mr })?.catch(zV)
      if (frQ) uw(id, n, `session_id=?,${SW},model=?,variant=?,${WP}=?,branch=?,base_ref=?,last_read_seq=?,${LA},${FI}=?`, cid, mr ? mK1(mr) : N0, (mr ? vR(mr) : U0) ?? rV ?? N0, wp, br, oB ?? lr0, bm.seq, ts, fi)
      else iWk(id, n, cid, ag, mr, rV, lw0, wp, br, oB ?? lr0, W0, ro, bm.seq, ts, fi, dp)
      d.bindSession(cid, { swarmId: id, role: WK, name: n, repoRoot: rr, worktreePath: wp }); if (rLb) pt(rlb, bk(id, n), rLb, 512)
      nPS({ parentSessionId: cs, childSessionId: cid, swarmId: id, worker: n, agent: ag, worktreePath: wp }); mB(cid); lLn.set(id, rM())
      try { await sn(cid, fWI({ brief: b, slice: s0, name: n, roleLabel: rLb, swarmId: id, briefSeq: bm.seq, leases: gr, worktree: wp, branch: br, readOnly: ro, adopted: adI }), "queue") }
      catch (e) { sE(frQ ? "pump" : "add", id, n, e); throw e }
      if (ad && wP(ad) && (await rmW(rr, wP(ad)!, ad.branch)).removed) uw(id, ad.name, `${WP}=NULL,branch=NULL`)
    } catch (e) { await kCl(id, n, cid, wp, loc?.branch ?? N0, loc?.repoRoot ?? rr, frQ ? 0 : 1); throw e } }
  const pSc = async (id: S): Promise<void> => {
    if (pmp.has(id)) { pmR.add(id); return }; const sw = wA(id); if (!sw || await iSH(cS(sw))) return; pmp.add(id)
    try {
      const cs = cS(sw); if ((cd.has(id) || cw.get(id)?.d) && cC(id, cs)) await wF(id, U0, { fc: true })
      const ws = lw(id), mc = mC(), fS = mS(), wm = new Map(ws.map((w) => [w.name, w])), ds = dSk(id); let wN0 = cSt(ws).wk, s0L = 0
      const mt = (x: S) => { const w = wm.get(x); return ds.has(x) || !!(w && mA(w) != N0) }
      for (const { name: n, state: t, dirty: dy, sessionId: s1, model: m } of ws) if (t === I0 && dy && !inF(s1) && wN0 < mc) {
        if (m && isE(m)) continue; if (await wk(id, n)) wN0++ }
      for (const { name: n, state: t, deps: dp } of ws) if (t === Q0 && dp?.length) {
        const fd = dp.find((x) => fS.has(x) || (!mt(x) && dfW(id, x, wm.get(x)))); if (!fd) continue; fS.add(n); dl(qp, bk(id, n)); pw(id, n, S0, DF, D0); er(id); await bE(id, `${n} ${DF}: ${fd}`) }
      let act = lL(id)
      for (const { name: n, state: t, deps: dp } of ws) {
        if (t !== Q0 || fS.has(n)) continue; if (wN0 >= mc) break; if (dp?.length && !dp.every(mt)) continue
        const k = bk(id, n), sp = qp.get(k); if (!sp) { pw(id, n, P0, RS, D0); er(id); await eB(id); continue }
        let m = sp[3]; if (m && isE(mK1(m))) { const a = nFb(mK1(m)); if (!a) continue; m = fV(m, a.r, await gV(sp[13], a.k)); sp[3] = m; sp[4] = a.i + 1 }
        const aF = sp[10] !== WT && dp?.length ? (() => { const dA = dfs(dAd(ws), dp); return act.filter((l) => !(dA.has(l.worker) && mt(l.worker))) })() : act
        if (ovL(sp[8], sp[9], sp[10] === WT, aF, rR(sw))) continue
        const wM = 200 - (rM() - (lLn.get(id) ?? 0))
        if (s0L++ > 0 && (lLn.get(id) ?? 0) > 0 && wM > 0) { if (!pTm.has(id)) { const tm = sT(() => { dl(pTm, id); void pSc(id) }, cl0(wM)); tm.unref?.(); pTm.set(id, tm) }; break }
        try { const sN = wA(id); if (!sN) break; await lnW(id, sN, n, sp, true); dl(qp, k); act = lL(id); wN0++; er(id) }
        catch (e) { dl(qp, k); pw(id, n, S0, FL, D0); pmR.add(id); er(id); await bE(id, `${n} launch failed: ${eM(e)}`) } }
    } catch (e) { cnt.pump_err++; dg1("PUMP_ERR", "pump", id, U0, e) } finally { dl(pmp, id); if (dl(pmR, id)) queueMicrotask(() => { void pSc(id) }) } }
  const kW = async (id: S, nm: S, rsn = K0, f = false) => {
    const sw = gs(id), n0 = nW(nm); if (sw && n0 === AL) return kA(id, rsn, f)
    const one = async (w: Wk) => {
      const { name: n, branch: br } = w, wp = wP(w)
      const bK = (error: S, df?: S[]) => cl({ ok: false as B, error, branch: br, worktreePath: wp, dirtyFiles: df?.length ? df : U0, hint: 'Run swarm({action:"merge",name}) first, or kill with force:true.' })
      const dn = async (salvage?: Si) => {
        dB(id, n, 2); dl(ws0, cS(sw!)); sy(id, `killed ${n} (${rsn}${salvage ? `, salvaged ${salvage.refName}` : ""})`)
        await eB(id); er(id); await pSc(id); return cl({ ok: true as B, killed: n, salvage }) }
      if (iQ(w)) { const k = bk(id, n); dl(qp, k); dl(rlb, k); pw(id, n, K0, N0, D0); return dn() }
      if (iW(w) && (wp || br) && !f && iL(w)) {
        const z = await rD(sw!, w); if (z.e) return bK(`inspect failed: ${z.e}`)
        const { i, ok, dt } = z; if (mA(w) != N0 && (dt || !ok)) clM(id, n)
        if (dt) return bK(`dirty worktree (${Z(dF(i)) || "unverified"})`, dF(i))
        if (!ok && (i.aheadCount > 0 || !!(br && ((i.exists && !bS(i)) || (bS(i) && !i.baseSha))))) return bK(`unmerged commits (${i.aheadCount})`) }
      const sv0 = (f ? await tS0(sw!, w, "force_kill") : N0) ?? U0; await rt(sw!, w, K0, true); return dn(sv0) }
    const w = sw ? gw(id, n0) : N0; if (!sw) return eO(nf(nm)); if (w) return one(w)
    const sh = lw(id).filter((x) => iL(x) && mH0(x.name, n0)); if (!Z(sh)) return eO(nf(nm))
    const killed: S[] = [], blocked: Array<{ name: S; error: S }> = []
    for (const x of sh) { const r = await one(x); if (r.ok) killed.push(x.name); else blocked.push({ name: x.name, error: (r as Ra).error ?? "blocked" }) }
    return cl({ ok: !Z(blocked) as B, killed: Z(killed) === 1 && !Z(blocked) ? killed[0] : killed, blocked: Z(blocked) ? blocked : U0, error: blocked[0]?.error }) }
  const stS = async (id: S, rsn = "stopped", f = false, skC = false) => {
    const sw = gs(id); if (!sw) return false; const aW = lw(id), cs = cS(sw), qA = aW.filter((w) => !iQ(w)), sids = [cs, ...qA.map(sI)], lv = aW.filter(iL)
    cP(id); dl(lLn, id); dl(pmR, id)
    us(id, `status='stopped',${PN},paused_at=NULL`); cBr(`${SI}status IN ('open','parked')`, id)
    const toI = [...(!skC ? [cs] : []), ...lv.filter((w) => !iQ(w)).map(sI)]; if (Z(toI)) await Promise.all(toI.map(iN0))
    const drs = mM<B>(); let aD = false
    for (const w of lv) {
      let dr = f && iW(w) && !!wP(w)
      if (!dr && iW(w) && wP(w) && mA(w) != N0) try { const { i, ok, dt } = await wCk(sw, w); if ((ok || (!i.exists && !bS(i) && w.mergedBranchSha != N0)) && !dt) dr = true; else clM(id, w.name) } catch { clM(id, w.name) }
      if (dr) aD = true; drs.set(w.name, dr) }
    if (aD && Z(toI)) await slp(150)
    for (const w of lv) { const dr = drs.get(w.name) === true; if (f && dr) await tS0(sw, w, "force_stop"); await rt(sw, w, S0, dr, true) }
    for (const w of aW) if (!iL(w) && wP(w) && (await rmW(rR(sw), wP(w)!, w.branch)).removed) uw(id, w.name, `${WP}=NULL`)
    for (const [s, p] of pl) if (p.i === id) dl(pl, s)
    clP(id, 1); for (const m of [cf, cw, lp, cd, id0, rec, cD]) dl(m, id)
    dS(cs); ub(cs); syN(); d.onSwarmStopped?.(cs, rsn); es({ id, status: S0, reason: rsn, sids })
    try { const mp = mM<S[]>(); for (const r of pFS(st, 25).refs) if (r.repoRoot && r.refName) mp.set(r.repoRoot, [...(mp.get(r.repoRoot) ?? []), r.refName]); for (const [rr, a] of mp) await bDR(rr, dd, a) }
    catch (e) { cnt.prune_err++; dg1("PRUNE_ERR", "stop", id, U0, e) }
    return true }
  const ps = async (id: S, nm?: S, rsn: S = MN) => {
    if (nm) { const w = gw(id, nW(nm)); if (!w) return NF; if (!iL(w) || wS(w) || iP(w)) return NP; pw(id, w.name, P0, rsn); if (!iQ(w)) { dl(si, sI(w)); await iN0(sI(w)) }; er(id); return OK }
    const sw = gs(id); if (!sw || sS(sw)) return NF; const wP0 = sP(sw), p = wP0 ? (pZ(sw) ?? rsn) : rsn; cP(id)
    us(id, `${SP},pause_reason=?,paused_at=COALESCE(paused_at,?)`, p, nw()); dl(cw, id); dl(cd, id); cPk(id); dl(cD, id)
    const rw = lw(id).filter(wK); for (const w of rw) pw(id, w.name, P0, rsn)
    dl(si, cS(sw)); for (const w of rw) dl(si, sI(w))
    await Promise.all([iN0(cS(sw)), ...rw.map((w) => iN0(sI(w)))]); if (rsn === NO) aPb()
    syN(); es(cl({ id, status: P0, reason: rsn === MN ? U0 : p })); return wP0 && !Z(rw) ? NP : OK }
  const rs = async (id: S, nm?: S, ext = false, auto = false) => {
    const sw = gs(id); if (!sw || sS(sw)) return NF; const one = nm ? gw(id, nm) : N0; if (nm && !one) return NF
    const ts = nw(), cb = cfg.budget, a0 = sA(sw), wR0 = pZ(sw), exT = `${FI}=0,${TU}=MAX(0,${TU}-${mW})`
    if (!nm && !a0) { if (sw.pausedAt != N0) shf(id, ts - sw.pausedAt, ts); us(id, `${SA},${PN},paused_at=NULL`); syN() }
    if (ext) {
      const hc = !!(cb.max_cost_usd && sw.maxCostUsd != N0)
      us(id, `max_minutes=max_minutes+?,max_tokens=max_tokens+?${hc ? ",max_cost_usd=max_cost_usd+?" : ""},budget_warned=0`, cb.max_minutes, cb.max_tokens, ...(hc ? [cb.max_cost_usd] : [])); clE(); dl(cf, id); clP(id) }
    if (!nm) { dB(id, C, 1); dl(rec, id); dl(cD, id); if (!auto) flp = 0; if (wR0 === NO) oAt = pSt = 0 }
    clD(id); let n = 0, wn = 0; const nt = wR0 === NO ? "resumed offline" : "resumed", mc = mC()
    for (const w of one ? [one] : lw(id)) {
      const { name: wN0, state: t, pauseReason: wP1, model: wM } = w
      if (t === P0 && iQ(w)) { pw(id, wN0, Q0, N0); n++; continue }
      if (t === P0 || (t === S0 && wP1 !== DL && wP1 !== DF)) {
        let wM0 = wM; const kb = bk(id, wN0), pm0 = !iQ(w) ? pM.get(kb) : U0
        if (pm0) {
          dl(pM, kb); const pk = mK1(pm0)
          if (!isE(pk)) { await sc(sI(w), SM, { model: pm0 }); uw(id, wN0, `model=?,variant=?,${FI}=0`, pk, vR(pm0) ?? N0); dB(id, wN0, 1); wM0 = pk } }
        if (!ext && !nm && t === P0 && wP1 === BE && wM0 && isE(wM0)) continue
        if (rv(id, wN0, ts, ext ? `,${exT}` : "")) { n++; if (wn < mc) { if (wR0 === NO && wn > 0) await slp(250); if (await wk(id, wN0, nt)) wn++ } }
      } else if (ext && !iQ(w)) uw(id, wN0, exT) }
    if (nm && n > 0 && wA(id) && !lw(id).some(iRn)) dl(rec, id)
    await eB(id); await pSc(id); const cs = cS(sw), cc = gPk(id), toC = (m: BoardReadItem) => !Z(m.mentions) || ic(m.mentions, C) || ic(m.mentions, AL)
    const wC = wR0 === NO || iU(wR0) || (!hB(id, C) && ur(id, C, cc ? cc.s : (sf(id)?.rd ?? 0), false).some((m) => (m.kind === B0 && toC(m)) || (m.kind === DN && (cc?.m === false || toC(m)))))
    if (!nm && !inF(cs) && !cE(cs) && wC && await wF(id, nt, { fc: true })) n++
    if (!nm || n > 0) er(id); return (nm ? !n && !ext : a0 && !ext && !n) ? NP : OK }
  const cRf = (s: S, { role, swarmId: i, name: n }: Sb, evM?: U) => {
    const r = rO(evM); if (r) return r; const c = role === WK ? gw(i, n) : d.getCaller?.(s); return c?.model ? pmR0(c.model, vR(c) ?? U0) : N0 }
  const tHp = async (s: S, { swarmId: id, name, role }: Sb, cur: Mr | null) => {
    const ck = cur ? mK1(cur) : N0, wn = role === WK ? name : U0
    if (wn) {
      const kb = bk(id, wn), pm0 = pM.get(kb)
      if (pm0) {
        dl(pM, kb); const pk = mK1(pm0)
        if (pk !== ck && !isE(pk)) try {
          const nx = fV(cur, pm0, await gV(s, pk))
          await sc(s, SM, { model: nx }); uw(id, wn, `model=?,variant=?,${FI}=0`, pk, vR(nx) ?? N0)
          sy(id, `${name} fallback ${pk}`); dg1("MODEL_HOP_OK", "hop", id, wn); return nx
        } catch (e) { dg1("MODEL_HOP_FAIL", "hop", id, wn, e) } } }
    for (let i = wn ? (gw(id, wn)?.fallbackIndex ?? 0) : (cf.get(id) ?? 0);;) {
      const f = nFb(ck, i); if (!f) return N0; i = f.i + 1; const nx = fV(cur, f.r, await gV(s, f.k))
      try {
        await sc(s, SM, { model: nx }); if (wn) uw(id, wn, `model=?,variant=?,${FI}=?`, f.k, vR(nx) ?? N0, i); else { pt(cf, id, i); d.onModelChanged?.(s, nx) }
        sy(id, `${name} fallback ${f.k}`); dg1("MODEL_HOP_OK", "hop", id, wn); return nx
      } catch (e) { dg1("MODEL_HOP_FAIL", "hop", id, wn, e) } } }
  const sCk = async (id: S, o: { label?: S; reason: S; protectId?: S }) => {
    const x = sf(id); if (!x) th(SE); const sw = x.sw, ts = nw(), cid = id1("ck"), l0 = sl(tr(S1(o.label ?? "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")), 64)
    const lb = l0 ? sl(rx(l0, cS(sw)), 64) : N0, gi = await tGH(rR(sw), dd), ws = []
    for (const { name, state, workspace, branch, worktreePath, mergedAt: ma, mergedBranchSha: ms, model, variant } of sl(lw(id), 64))
      ws.push({ name, state, workspace, branch, branchSha: gi && branch ? await gC0(rR(gi), branch) : N0, worktreePath, mergedAt: ma ?? N0, mergedSha: ms ?? N0, model, variant })
    const sj = jS({
      seqHead: x.h, coordReadSeq: x.rd, workers: ws, leases: sl(lL(id, ts), 256).map(({ path: p, worker, mode, workspace }) => ({ path: p, worker, mode, workspace })),
      barriers: sl(brs(id), 64).map(({ id: i, waiter, waitFor, afterSeq }) => ({ id: i, waiter, waitFor, afterSeq: afterSeq ?? 0 })), })
    const rsn = sl(S1(o.reason || MN), 32); let hs: S | null = N0, rn: S | null = N0
    if (gi) { hs = gi.head; rn = cRN(id, cid); if (!(await gUR(rR(gi), dd, rn, hs))) th(`failed to pin checkpoint ref: ${rn}`) }
    try { iQ0("INTO checkpoints", "id,swarm_id,label,reason,head_sha,ref_name,state_json,created_at", cid, id, lb, rsn, hs, rn, sj, ts) }
    catch (e) { if (gi && rn) await gUR(rR(gi), dd, rn, N0); cnt.ckpt_err++; dg1("CKPT_ERR", "ckpt", id, U0, e); throw e }
    const a = qa(`SELECT id,ref_name ${FC}${OD}`, id)
    if (Z(a) > 16) {
      const kp = mS(sl(a, 16).map((r: Ra) => r.id)), d0: S[] = []
      if (o.protectId && !kp.has(o.protectId) && a.some((r: Ra) => r.id === o.protectId)) { dl(kp, a[15].id); kp.add(o.protectId) }
      for (const r of a) if (!kp.has(r.id)) { qr("DELETE FROM checkpoints WHERE id=?", r.id); if (r.ref_name) d0.push(r.ref_name) }
      if (Z(d0)) await bDR(gi ? rR(gi) : rR(sw), dd, d0) }
    eI("checkpoint.updated", id); return { id: cid, swarmId: id, label: lb, reason: rsn, headSha: hs, refName: rn, stateJson: sj, createdAt: ts } }
  const mgA = async (id: S, m: Mm, g?: S): Promise<MR> => {
    const sw = gs(id); if (!sw) th(SE)
    const cs = tOrd(lw(id).filter((w) => iW(w) && wP(w) && w.branch && !mA(w) && iL(w)))
    if (!Z(cs)) return mM0(m, true, "no unmerged worktrees")
    const files: S[] = [], viol: S[] = [], conf: S[] = [], failed: Array<{ name: S; reason: S; conflicts?: S[]; violations?: S[] }> = []
    for (const w of cs) {
      const r = await mWt({ ...(wO(rR(sw), w, true) as any), mode: "check", leasedPaths: lHW(st, id, w.name, nw()), message: g })
      files.push(...r.files); viol.push(...r.violations); conf.push(...r.conflicts)
      if (!r.ok) failed.push(cl({ name: w.name, reason: r.reason ?? "check failed", conflicts: Z(r.conflicts) ? r.conflicts : U0, violations: Z(r.violations) ? r.violations : U0 })) }
    if (Z(failed)) {
      const r0 = failed[0].reason
      return mM0(m, false, `preflight failed: ${failed[0].name} (${r0})`, {
        files, violations: viol, conflicts: conf, failed,
        hint: mH({ ok: false, mode: m, clean: false, merged: false, files, violations: viol, conflicts: conf, reason: r0 }) ?? "Resolve or respawn.", }) }
    if (m === "check") return mM0(m, true, `${Z(cs)} clean`, { files, mergedWorkers: wN(cs) })
    const done: S[] = [], mf: S[] = []; let lc0: S | undefined
    for (const w of cs) {
      const r = await mg(id, w.name, m, g); mf.push(...r.files)
      if (!r.ok) return { ...r, mergedWorkers: done, failed: [{ name: w.name, reason: r.reason ?? "fail" }] }
      done.push(w.name); if (r.commit) lc0 = r.commit }
    return mM0(m, true, `merged ${Z(done)}`, { merged: true, files: mf, mergedWorkers: done, commit: lc0 }) }
  const mg = async (id: S, n: S, m: Mm, g?: S): Promise<MR> => {
    const n0 = nW(n); if (n0 === AL) return mgA(id, m, g)
    const sw = gs(id), w = gw(id, n0); if (!sw || !w) th(`unknown worker ${n0}; call swarm({action:"status"})`)
    const { branch: br, mergedAt: ma, mergedCommit: mc0 } = w!, wp = wP(w!)
    if (ma != N0) {
      const am = () => mM0(m, true, "already merged", { commit: mc0 ?? U0 }); if (!br || !wp) return am()
      const z = await rD(sw!, w!); if (z.e) return mM0(m, false, `inspect failed: ${z.e}`)
      const { i, ok, dt } = z; if (ok && !dt) return am(); clM(id, n0)
      return dt ? mM0(m, false, "dirty worktree after merge", { dirtyFiles: dF(i), violations: dF(i).map((f: S) => `dirty worktree: ${f}`), hint: MH[0][1] })
        : mM0(m, false, "committed after merge", { hint: `Kill(force:true) and spawn ${n0}-2 with adopt:"${n0}".` }) }
    if (!iW(w!) || !wp || !br) th(`worker ${n0} uses inherit (no worktree); skip merge, call kill`)
    if (m !== "check") try { await sCk(id, { reason: "pre_merge", label: `pre-merge ${n0}` }) } catch (e) {
      cnt.ckpt_err++; dg1("PREMERGE_CKPT_FAIL", "merge", id, n0, e); return mM0(m, false, `pre-merge ckpt failed: ${eM(e)}`, { hint: "Fix git." }) }
    const tip = async () => { const z = await ins(sw!, w!, false).catch(zN); return z ? bS(z) ?? N0 : N0 }, pre = m !== "check" ? await tip() : N0
    const r = await mWt({ ...(wO(rR(sw!), w!, true) as any), mode: m, leasedPaths: lHW(st, id, n0, nw()), message: g })
    if (r.ok && m !== "check") {
      rl(id, n0, "merge"); uw(id, n0, "merged_at=?,merged_commit=?,merged_branch_sha=?", nw(), r.commit ?? N0, pre ?? await tip())
      clD(id); dl(ws0, cS(sw!)); sy(id, `merged ${n0} (${m}, ${Z(r.files)}f${r.reason ? `: ${r.reason}` : ""})`); er(id); await pSc(id) }
    const h = mH(r); return h ? { ...r, hint: h } : r }
  const cB = async (id: S) => {
    sC(); const sw = wA(id); if (!sw) return; const p = bP(sw)
    if (p >= 100) { await pS(id, "budget"); sB(id, `budget ${rn0(p)}% paused (--extend)`); await wk(id, C, "budget paused", { fc: true, ap: true }) }
    else if (p >= 80 && !sw.budgetWarned) { qr("UPDATE swarms SET budget_warned=1 WHERE id=?", id); sy(id, `@${C} budget ${rn0(p)}%.`, [C]) } }
  const fD = async (id: S) => { const r = cD.get(id); if (r && !cSt(lw(id)).wk) { dl(cD, id); await pS(id, r) } }
  const kA = async (id: S, rsn = K0, f = false) => {
    const k: S[] = [], b: Ra[] = []; for (const w of lw(id)) if (iL(w)) { const r = await kW(id, w.name, rsn, f); r.ok ? k.push(w.name) : b.push({ name: w.name, error: (r as Ra).error ?? "blocked" }) }
    return { ok: !Z(b), killed: k, blocked: b } }
  const swM = async (id: S, n: S | undefined, sp: S | Mr, v?: S, f = false): Promise<Mr & { deferred?: N }> => {
    const r = iS(sp) ? pmR0(sp, v) : sp; if (!r) th(`invalid model ${sp}; call swarm({action:"models"}) for provider/id`)
    const t = lc(tr(n)).replace(/^@/, ""), k = mK1(r!), sw = gs(id), vr = vR(r!) ?? N0
    if (!t || t === C) {
      if (!sw) th(SE); const cs = cS(sw!); await sc(cs, SM, { model: r! }); d.onModelChanged?.(cs, r!); nCM(cs, r!)
      await (sP(sw!) && iU(pZ(sw!)) ? rs(id) : pSc(id)); er(id); return r! }
    const all = t === AL, e = all ? N0 : gw(id, t)
    if (e && (!iL(e) || wS(e))) th(`worker ${t} is ${e.state}`)
    const ts = e ? [e] : lw(id).filter((x) => iL(x) && x.state !== S0 && (all || mH0(x.name, t)))
    if (!Z(ts)) th(nf(n ?? t))
    const au = !!(sw && sP(sw) && iU(pZ(sw))); clE(k); let d0 = 0, uP = false
    for (const w of ts) {
      const wn = w.name, kb = bk(id, wn), q0 = iQ(w), p = iP(w) ? (pr.get(kb)?.reason ?? pZ(w)) : N0
      if (!q0 && !f && (wK(w) || inF(sI(w)))) { pt(pM, kb, r!, 256); d0++; continue }
      dl(pM, kb); if (q0) { const x = qp.get(kb); if (x) { x[3] = r!; x[4] = 0; x[5] = vR(r!) } } else await sc(sI(w), SM, { model: r! })
      dB(id, wn, 1); uw(id, wn, `model=?,variant=?,${FI}=0`, k, vr)
      if (!q0 && (p === BE || p === RL || p === I1 || p === SL)) { if (au) uP = true; else if (rv(id, wn, nw())) await wk(id, wn, `model ${k}; resume`, { fc: true }) } }
    await (uP ? rs(id) : pSc(id)); er(id); return d0 ? { ...r!, deferred: d0 } : r! }
  const nCM = (s: S, r: Mr) => { clE(mK1(r)); const b = gB(s); if (b?.role === C) { dl(cf, b.swarmId); dB(b.swarmId, C, 1); dl(cD, b.swarmId) } }
  const sPl = (s: S, p0: Sp | null) => {
    const sw = rSw(s, 1); if (!sw) return fl(SE); const id = sw.id, cs = cS(sw), ct = (v: U, n: N) => (tr(v) ? sl(rx(tr(v), cs), n) : "")
    const dn = (plan: Sp | null) => {
      us(id, "plan_json=?", plan ? jS(plan) : N0); const u = gs(id)!, pv = plan ? dPv(u, lw(id)) : []; es(u); er(id)
      return { ok: true as B, plan, ...pF(pv) } }
    if (p0 === N0) return dn(N0); if (!iR(p0) || !iA(p0.threads) || !Z(p0.threads) || Z(p0.threads) > 32) return fl("1..32 threads")
    const ths = []
    for (const r of p0.threads) {
      if (!iR(r)) return fl("bad thread"); const tid = sl(tr(r.id), 32), tt = ct(r.title, 120); if (!tid || !tt) return fl("need id+title")
      ths.push(cl({ id: tid, title: tt, goal: ct(r.goal, 160) || U0, tasks: iA(r.tasks) ? sl([...mS(fB(r.tasks.filter(iS).map((x) => lc(tr(x)))))], 64) : [] })) }
    const gt = iS(p0.goal) ? ct(p0.goal, 120) : iR(p0.goal) ? ct(p0.goal.title, 120) : ""
    return dn(cl({ goal: gt ? cl({ title: gt, line: iR(p0.goal) ? ct(p0.goal.line, 160) || U0 : U0 }) : U0, threads: ths })) }
  const gWD = async (s: S, nm: S, sv0 = false): Promise<{ ok: B; worker: S; diff: S; truncated?: B; error?: S }> => {
    const q0 = lc(tr(nm)), f = (e: S, w = q0) => ({ ok: false, worker: w, diff: "", error: e })
    if (!WNR.test(q0)) return f(`bad worker: ${nm}`)
    const sw = rSw(s), w = sw ? gw(sw.id, q0) : N0; if (!sw || !w) return f(nf(nm))
    const sr = w.salvageRef ?? sv.get(bk(sw.id, w.name))?.refName, rf = sv0 ? (sr ?? cRN(sw.id, `wip-${w.name}-salvage`)) : (w.branch ?? sr)
    if (!rf) return f(`no ref: ${w.name}`, w.name)
    const r = await gFD(rR(sw), dd, rf, w.baseRef ?? "HEAD", 65536); if (!r.ok) return f(r.error ?? "diff failed", w.name)
    const c = cU8(rx(r.diff ?? "", cS(sw))); return cl({ ok: true, worker: w.name, diff: c.t, truncated: (r.truncated || c.tr) || U0 }) }
  const gSp = async (s: S, sq: N): Promise<{ ok: B; seq: N; body: S; truncated?: B; error?: S }> => {
    const sw = rSw(s), f = (e: S) => ({ ok: false, seq: sq, body: "", error: e })
    if (!sw) return f(SE); if (!Number.isInteger(sq) || sq <= 0) return f("bad seq")
    const m = rBd(st, { swarmId: sw.id, seqs: [sq], full: true, maxBytes: 262144 }).messages[0]; if (!m) return f(`#${sq} not found`)
    if (m.spoolPath && m.truncated && Buffer.byteLength(m.body) <= 4096) return f("spool missing or corrupt")
    const c = cU8(m.body); return cl({ ok: true, seq: sq, body: c.t, truncated: (m.truncated || c.tr) || U0 }) }
  const addW = async (s: S, r: AddWorkersInput, ca?: Cc) => {
    const b = gB(s), sw = b ? gs(b.swarmId) : N0, pre = !b ? SE : b.role !== C ? "nested blocked" : !r.brief?.trim() ? "brief required" : !sw || sw.status !== A0 ? `swarm ${sw?.status ?? "missing"}` : ""
    if (pre) return fl(pre); const id = sw!.id, rr = rR(sw!), cs = cS(sw!); dl(ws0, s); dl(cw, id); cPk(id); if (await iSH(cs)) { dg1("POLICY_HALT", "add", id); return fl("halted") }
    const rN = nW(r.name), rB0 = r.brief, tks = r.tasks, rL = r.leases, ro = r.readOnly, rV = r.variant
    const rR0 = r.readLeases ?? r.read_leases, rBr = r.baseRef || r.base_ref || r.adopt, rLb = sRlb(r.roleLabel ?? r.role_label ?? r.role, cs)
    const rSh = r.shardLeases ?? r.shard_leases, rDp = (r.dependsOn ?? r.depends_on)?.map(nW), tn = tks?.length ?? 0, n = tn || (r.n ?? 1)
    const ns = Array.from({ length: n }, (_, i) => (n > 1 || tn ? `${rN}-${i + 1}` : rN)), ws = lw(id), { wk: wk0, kl } = cSt(ws), mc = mC()
    const lim = !tn && n > 1 && !r.homogeneous ? "Pass tasks[] or homogeneous:true when n>1." : n < 1 || n > 64 ? "1..64 shards"
      : sw!.spawnsThisTurn + n > 64 ? "max 64" : Z(ws) - kl + n > cfg.max_total ? `max_total (${cfg.max_total})` : ""
    if (lim) return fl(lim)
    if (!ro && !tn && Z(tr(rB0)) < 30) return fl("writer brief too short: include files, verify cmd, done")
    const cal = ca ?? d.getCaller?.(s), ag = tr(r.agent || cal?.agent), md: Lm = ro ? "read" : (r.leaseMode ?? WT)
    const shR = !!(ro && !rL?.length && !rSh?.length && rR0?.length && (Z(rR0) === n || rR0.some((p) => /\{(?:i|task)\}/.test(p))))
    const gR0 = shR ? U0 : rR0, eLs0 = ns.map((_, i) => xSL(rL, shR ? rR0 : rSh, i, n, tks?.[i]))
    const adC = n === 1 && rBr && (r.workspace ?? W) === W ? ws.find((w) => w.name === nW(rBr) && !wK(w) && !wI(w) && w.state !== Q0) : U0
    const adL = adC ? alL(id, adC.name) : U0, hasWL = md === WT && (eLs0.some((x) => !!x?.length) || !!adL?.length)
    const wsM: Wm = r.workspace ?? (ro || !hasWL ? "inherit" : (await tGH(rr, dd) ? W : "inherit"))
    const tm = r.tier ? trs[r.tier] : U0, rawM = r.model ?? tm ?? cal?.model, inh = !r.model && !tm && !!cal?.model
    for (const nm of ns) {
      aVN(nm); const e = ws.find((w) => w.name === nm); if (e) return fl(`worker exists: ${nm}`, U0, `Use name:"${nm}-2" (or adopt:"${nm}").`)
      const dc = await cPS({ callerSessionId: s, rootSessionId: cs, swarmId: id, worker: nm, agent: ag, workspace: wsM, activeCount: wk0 })
      if (!dc.allowed) { dg1("POLICY_DENY", "add", id, nm); return fl(dc.reason ?? `denied ${nm}`) } }
    const dp = rDp?.length ? xPl(ws, rDp) : []
    if (Z(dp)) {
      const kn = mS(wN(ws)), uk = dp.find((x) => !kn.has(x)); if (uk) return fl(`unknown depends_on: ${uk}`, U0, "Spawn upstream first or use add({workers:[...]}).")
      if (ns.some((x) => dfs(dAd(ws, ns.map((y) => [y, dp])), dp).has(x))) return fl("depends_on cycle", U0, "Remove circular depends_on edge and retry add.")
      const fd = dp.find((x) => dFl(id, x)); if (fd) return fl(`depends_on failed: ${fd}`, U0, "Respawn failed upstream or remove from depends_on.") }
    const adW = wsM === W ? adC : U0, cfs: S[] = [], depA = Z(dp) ? dfs(dAd(ws), dp) : mS()
    const eLs = eLs0.map((x) => x ?? (adW ? adL : U0)), act = lL(id), bW: Array<[S, S]> = []
    for (let i = -1; i < n; i++) {
      const xs = i < 0 ? gR0 : eLs[i], m: Lm = i < 0 ? "read" : md, wn = i < 0 ? "" : ns[i]
      if (xs && Z(xs) > 128) cfs.push(i < 0 ? "read_leases > 128" : "leases > 128")
      if (i >= 0 && wsM === W && md === WT && !xs?.length) cfs.push("worktree needs leases[]")
      for (const rw of xs ?? []) {
        const x = pN(rw, rr); if (x === N0) { cfs.push(`bad lease: ${rw}`); continue }
        for (const l of act) if ((!adW || l.worker !== adW.name) && !depA.has(l.worker) && (m === WT || l.mode === WT) && pOv(x, l.path)) cfs.push(`${rw} conflicts with ${l.worker}:${l.path}`)
        if (m === WT) { if (bW.some(([o, p]) => o !== wn && pOv(x, p))) cfs.push("shared write lease"); bW.push([wn, x]) } } }
    let mr = rawM ? pmR0(rawM, rV) : N0, fi = 0
    if (mr) {
      if (inh && !rV) { const iv = vR(mr) ?? (cal ? vR(cal) : U0); if (iv === "max") { if (ro) mr.variant = "high"; else delete mr.variant } else if (iv && !vR(mr)) mr.variant = iv }
      const mk = mK1(mr), e = isE(mk)
      if (e) { const al = nFb(mk); if (!al) cfs.push(`${mk} exhausted (${e.r}, retry in ${tS(e.u, nw())}s)`); else { mr = fV(mr, al.r, await gV(s, al.k)); fi = al.i + 1 } }
      else if (inh && vR(mr)) { const vs = await gV(s, mk); if (vs !== N0) mr = fV(mr, mr, vs) } }
    const hint = !tn && Z(tr(rB0)) < 40 ? "Brief <40c." : U0
    if (r.dryRun) return cl({ ok: !Z(cfs), dryRun: true, names: ns, workspace: wsM, conflicts: cfs, hint: !Z(cfs) ? hint : U0 })
    if (Z(cfs)) {
      const c0 = cfs[0], ch = ic(c0, "exhausted") ? 'Call swarm({action:"models"}) and pass an active model.'
        : ic(c0, "needs leases") ? 'Pass disjoint leases:["src/..."] or workspace:"inherit".'
        : ic(c0, "conflict") || ic(c0, "shared write") ? 'Use disjoint leases[], read_only:true, or depends_on:["<holder>"].' : U0
      return fl(c0, cfs, ch) }
    if (!oS(s)?.create) return fl("no session.create")
    let pP: U; try { const x = await sc(s, "get") as Ra, y = x?.data ?? x; if (iR(y)) pP = y.permissions ?? y.permission } catch {}
    const out: Wk[] = [], ts = nw(), dOk = !Z(dp) || dp.every((x) => dMt(id, x)); let wN0 = wk0, spn = 0, ln0 = 0, aQ = 0
    for (let i = 0; i < n; i++) {
      const nm = ns[i], eL = eLs[i], spec: QP = [rB0, tks?.[i], ag, mr, fi, rV, wsM, rBr, eL, gR0, md, ro, dp, s, pP, adW?.name, rLb]
      const can = dOk && !ovL(eL, gR0, md === WT, act, rr, adW?.name) && wN0 < mc
      try {
        if (can) { if (ln0++ > 0 && n > 2) await slp(200); await lnW(id, sw!, nm, spec, false); wN0++ }
        else { iWk(id, nm, `queued:${id}:${nm}`, ag, mr, rV, wsM, N0, N0, rBr ?? N0, Q0, ro, hS(id), ts, fi, dp); qp.set(bk(id, nm), spec); if (rLb) pt(rlb, bk(id, nm), rLb, 512); aQ = 1 }
        us(id, `${TN}=${TN}+1`); spn++; out.push(gw(id, nm)!)
      } catch (err) {
        for (const z of [...out].reverse()) await kCl(id, z.name, sI(z), wP(z), z.branch, rr)
        if (spn > 0) us(id, `${TN}=MAX(0,${TN}-?)`, spn); const eo = iR(err) ? err : {}
        return fl(eM(err), iA(eo.conflicts) ? eo.conflicts as S[] : U0, iS(eo.hint) ? eo.hint : U0) } }
    const qd = wN(out.filter(sQ))
    clD(id); er(id); if (aQ && dOk) void pSc(id); return cl({ ok: true as B, workers: out, queued: Z(qd) ? qd : U0, hint }) }
  const rSp = async (s: S, dN: S, md?: S) => {
    const sw = rSw(s, 1); if (!sw) return fl(SE); if (sw.status !== A0) return fl(`swarm ${sw.status}`)
    const dn = nW(dN), dw = gw(sw.id, dn); if (!dw) return fl(nf(dN))
    if (wK(dw) || wI(dw) || sQ(dw)) return fl(`worker ${dn} is ${dw.state}`)
    const exN = mS(wN(lw(sw.id))), m0 = /^(.+)-(\d+)$/.exec(dn), b0 = sl(m0 ? m0[1] : dn, 20)
    let k0 = m0 ? +m0[2] + 1 : 2; while (exN.has(`${b0}-${k0}`)) k0++
    const bm = q(`SELECT m.body ${FX}AND m.kind='brief' AND mm.target=? ORDER BY m.seq DESC LIMIT 1`, sw.id, dn)
    const br = iS(bm?.body) ? tr(bm.body.replace(new RegExp(`^@${dn}\\s+`, "i"), "")) : `Resume @${dn}.`
    const ls0 = iW(dw) ? alL(sw.id, dn) : lHW(st, sw.id, dn, nw()), model = tr(md) || (dw.model && !isE(dw.model) ? dw.model : U0)
    const r = await addW(cS(sw), { name: `${b0}-${k0}`, brief: br, roleLabel: dw.roleLabel ?? U0, workspace: dw.workspace, baseRef: dn, adopt: dn, model, agent: dw.agent || U0, readOnly: dw.readOnly, leases: Z(ls0) ? ls0 : U0 })
    return r.ok ? { ok: true as B, replaced: dn, worker: (r as Ra).workers?.[0], workers: (r as Ra).workers } : r }
  const aCt = async (i: Rci): Promise<Rcr> => {
    const o = (ok: B, message: S, data?: R): Rcr => cl({ ok, message, data })
    try {
      const sw = rSw(i.sessionID, 1); if (!sw) return o(false, SE)
      const id = sw.id, t = lc(tr(i.target)), f = !!i.force, a = i.action, q0 = () => t || th("target required"); let r: any
      if (a === "pause" || a === "resume") return r = await (a === "pause" ? ps(id, t || U0) : rs(id, t || U0, !!i.extend)), o(r.ok, r.ok ? `${a}d ${t || "swarm"}` : r.reason ?? "noop")
      if (a === "stop") return r = await stS(id, S0, f), o(r, r ? S0 : "fail")
      if (a === "kill") return r = t === AL ? await kA(id, K0, f) : await kW(id, q0(), K0, f), o(r.ok, r.ok ? `killed ${t}` : r.error ?? r.blocked?.[0]?.error ?? "blocked", r)
      if (a === "merge") return r = await mg(id, q0(), "squash"), o(r.ok, r.ok ? `merged ${t}` : r.reason ?? "fail", r)
      if (a === "merge_all") { r = await mgA(id, "squash"); return o(r.ok, r.ok ? r.reason ?? "merged" : r.reason ?? "fail", { merged: r.mergedWorkers ?? [], failed: r.failed ?? [] }) }
      if (a === "respawn") return r = await rSp(id, q0(), i.model), o(!!r.ok, r.ok ? `respawned ${t}->${r.worker?.name}` : r.reason ?? "fail", r)
      if (a === "model") {
        const m = tr(i.model), r0 = m ? pmR0(m) : N0; if (!r0) return o(false, m ? `bad model: ${m}` : "model required")
        const k = mK1(r0), e = isE(k); if (e && !f) return o(false, `${k} exhausted (${e.c}, ${tS(e.u, nw())}s)`)
        r = await swM(id, t || C, m, U0, f); const df = +(r.deferred ?? 0)
        return o(true, `${t || C}->${mK1(r)}${df ? ` (${df} deferred)` : ""}`, cl({ model: r, deferred: df || U0 })) }
      return o(false, `unknown: ${a}`)
    } catch (e) { return o(false, eM(e)) } }
  return {
    getSwarm: gs, getSwarmBySession: (s: S) => { const b = gB(s); return b ? gs(b.swarmId) : N0 }, getWorker: gw, listWorkers: lw, headSeq: hS, budgetPct: bP,
    noteCompaction: (s: S) => { if (gB(s)?.role === C) pt(cm, s, 1) }, isPollingRead: (s: S) => (pl.get(s)?.n ?? 0) >= 3, getStatus: gS, isCoordinatorParked: icp,
    isWorkerSession: (s: S) => { const b = gB(s); return b ? b.role === WK : gQ(`FROM workers w JOIN swarms s ON s.id=w.swarm_id WHERE w.session_id=? AND s.${AP} AND w.state!='killed'`, s) },
    getWorktreePath: (s: S) => gB(s)?.worktreePath ?? st0(q(`SELECT ${WP} ${FW}session_id=? LIMIT 1`, s)?.worktree_path),
    haltSession: async (s: S) => {
      const b = gB(s), r = !b ? qS(`${CS}=? AND ${SA} LIMIT 1`, s) : N0, sw = b ? gs(b.swarmId) : r ? mR<Sw>(r) : N0
      return sw && sA(sw) ? (dg1("POLICY_HALT", "halt", sw.id), (await pS(sw.id, "halted")).ok) : false },
    syncModelFromContext: smf, onTurnEnd: oT,
    noteActivity: (s: S) => { const b = gB(s); if (b?.role === WK) { const w = gw(b.swarmId, b.name); if (w && wK(w)) { uw(b.swarmId, b.name, `${LA},nudge_count=0`, nw()); dB(b.swarmId, b.name, 2) } } },
    checkStartPolicy: async (s: S) => { const e = await cPl(s); if (e) { dg1(e[0], ST0); th(e[1]) } },
    setTitle: (i: S, t: S) => { us(i, "title=?", sl(rx(t, gs(i)?.coordinatorSessionId), 120)); const sw = gs(i); if (sw) es(sw); return sw },
    setPlan: sPl, derivePlanView: (s: S) => { const sw = rSw(s); return sw ? dPv(sw, lw(sw.id)) : [] }, pumpScheduler: pSc,
    respawnWorker: rSp, getWorkerDiff: gWD, getSpoolMessage: gSp, applyControl: aCt,
    scheduleWake: wk, killWorker: kW, stopSwarm: stS, pause: ps, resume: rs, merge: mg, mergeWorker: mg, saveCheckpoint: sCk,
    listCheckpoints: (id: S) => qaL(`${FC}${OD} LIMIT 16`, id).map(mR<Ck>), noteCoordModelSwitch: nCM, pendingTargets: (i: S, ts: readonly S[], a = 0) => bSt(i, ts, a).pd,
    dispose: () => {
      if (nTm) { cT(nTm); nTm = N0 }; for (const t of pTm.values()) cT(t)
      for (const x of [bs, wg, cw, lp, cd, sl0, pl, cm, id0, ex, pr, cf, rc, ws0, tg, sv, svL, qp, pmp, pmR, pTm, lLn, rP, cD, pO, vc, pM, si, rlb]) x.clear()
      dg.length = 0; if (!d.recovered) rec.clear(); vAt = oAt = pSt = flp = lRs = 0 },
    noteBoardRead: (s: S, i: S, a: R | undefined, r: Pick<ReadBoardResult, "head" | "messages" | "nextSince">) => {
      if (a?.status === true) return U0; const sq = iA(a?.seqs) && Z(a.seqs) > 0, h0 = iN(a?.since), b = gB(s)
      if (b && h0 && !sq && !a?.kind && !a?.from && r.nextSince > 0) {
        const x = fl0(a!.since as N), m = mn0(r.head, r.nextSince); if (b.role === C) { if (x <= (sf(i)?.rd ?? 0)) aC(i, m) } else if (x <= (gw(i, b.name)?.lastReadSeq ?? 0)) uw(i, b.name, LR, m) }
      if (b && (ws0.get(s) ?? 0) >= 1) return PH
      if (sq || a?.full === true) return U0
      const e0 = !Z(r.messages), g = e0 ? "0" : `${a?.since ?? ""}|${a?.kind ?? ""}|${a?.from ?? ""}|${r.nextSince}`, p = pl.get(s), n = p && p.i === i && p.h === r.head && p.g === g ? p.n + 1 : 1
      pt(pl, s, { i, h: r.head, n, g }); return n < 3 ? U0 : sl(`${e0 ? "No posts" : "Repeat"} (${n}x #${r.head}); swarm_wait({since:${r.head}}).`, 100) },
    buildContextDelta: (s: S, canInject = true) => {
      const b = gB(s); if (!b || !canInject || (ws0.get(s) ?? 0) > 0) return ""
      const x = sf(b.swarmId); if (!x) return ""; const { sw, h, rd } = x, pc = cp(rn0(bP(sw)), 999)
      if (b.role === WK) {
        const w = gw(sw.id, b.name); if (w && wI(w) && inF(s)) return ""
        return cap(`[SWARM | you=${b.name} | head=#${h} | ${w?.state ?? sw.status} | read=#${w?.lastReadSeq ?? 0} | budget=${pc}%${(w?.readOnly ? "|ro" : "") + (w && iW(w) ? "|wt" : "")}]`, 160) }
      const ws = lw(sw.id), bA = qaL(`${FB}status IN ('open','parked') ORDER BY created_at ASC`, sw.id)
      const bs0: Br[] = bA.filter((r: Ra) => r.status === "open").map(mR<Br>), pk0 = cw.has(sw.id) || bA.some((r: Ra) => r.status === "parked" && r.waiter === C)
      const { wk: wk0, kl, qd } = cSt(ws), lv = ws.filter(iL), um = wN(lv.filter((w) => wP(w) && !mA(w)))
      const ls = [`[SWARM ${sw.id} | head=#${h} | unread=${mx(0, h - rd)} | read=#${rd} | ${sw.status}${pk0 ? "|parked" : ""} | budget=${pc}% | conc=${wk0}/${mC()}${qd ? ` | q=${qd}` : ""}]`]
      if (dl(cm, s)) ls.push("Post-compaction: board_read(summary=true).")
      if (Z(ws)) {
        const f = ({ name: n, state: t, pauseReason: p, worktreePath: wp, mergedAt: ma, readOnly: ro }: Wk) =>
          `${n}(${fB([(t === P0 && p && PT[p]) || SC[t] || t, wp ? (ma ? "merged" : "wt") : "", ro ? "ro" : ""]).join(",")})`
        ls.push(`Roster: ${sl(lv, 8).map(f).join(" ") || "none"}${Z(lv) > 8 ? ` +${Z(lv) - 8}` : ""}${kl ? ` +${kl}k` : ""}`) }
      if (Z(um)) ls.push(`Unmerged: ${sl(um, 6).join(",")}${Z(um) > 6 ? ` +${Z(um) - 6}` : ""}`)
      if (Z(bs0)) ls.push(`Barriers: ${sl(bs0, 2).map((br) => `[${br.waitFor.join(",")}]@${br.afterSeq ?? 0}`).join(" ")}${Z(bs0) > 2 ? " +more" : ""}`)
      if (dl(rec, sw.id)) ls.push(`Recovered: ${sl(lv.filter(iRn).map((w) => `${w.name}(${PT[pZ(w)!]})`), 6).join(",") || pZ(sw) || RS}; /swarm resume.`)
      return cap(ls.join("\n"), 600) },
    getLatestSwarmStatus: (s?: S | { sessionID?: S; omitMsgs?: B }, o?: B | { omitMsgs?: B }): Usi | null => {
      const s0 = iS(s) ? s : iR(s) && iS(s.sessionID) ? s.sessionID : U0, om = iR(s) ? !!s.omitMsgs : iR(o) ? !!o.omitMsgs : !!o
      const sw0 = s0 !== U0 ? rSw(s0, 1) : rSw(), x = sw0 ? gS(sw0.id) : N0; if (!x) return N0
      const { swarm: sw, head: hs, budgetPct: bp, workers: ws, leases: ls, barriers: bs0, queuedCount: qc, planView: pv } = x, cp0 = sP(sw); let um = 0, sc0 = 0
      for (const w of ws) { const ma = mA(w), t = w.state; if (iW(w) && wP(w) && !ma && iL(w)) um++; if (t === K0 || t === S0 || ma != N0) sc0++ }
      const br: Ub[] = bs0.map((b) => ({ waiter: b.waiter, targets: bSt(sw.id, b.waitFor, b.afterSeq ?? 0, b.waiter).pd, sinceSeq: b.afterSeq ?? 0 })).sort((a, z) => a.sinceSeq - z.sinceSeq || a.waiter.localeCompare(z.waiter))
      return cl({
        swarm: { ...sw, budgetPct: bp, clockPaused: cp0, settledCount: sc0 }, workers: ws, leases: ls, messages: om ? [] : rBd(st, { swarmId: sw.id, limit: 100 }).messages,
        headSeq: hs, now: nw(), barriers: br, unmerged: um, clockPaused: cp0, settledCount: sc0, queuedCount: qc || U0, planView: pv, }) },
    getDiagSnapshot: () => {
      const t = nw(), m = mn(), b: Array<{ key: S; kind: S; ttl_s: N; code: S }> = []
      for (const [key, e] of [...ex]) if (m >= e.m) dl(ex, key); else b.push({ key, kind: e.k, ttl_s: tS(e.u, t), code: e.c })
      return { counters: { ...cnt }, lastErrors: dg.map(({ ts: t0, ...r }) => ({ age_s: mx(0, rn0((t - (t0 ?? t)) / 1000)), ...r })), breakers: b, busy: bs.size } },
    listModels: async () => {
      const rs = await fMR(gC(), 2_000), t = nw(), sn = mS(), out: Array<{ id: S; provider: S; blocked?: B; ttlS?: N; reason?: S }> = []
      const ad = (provider: S, id: S) => {
        const f = provider ? `${provider}/${id}` : id; if (!id || sn.has(f)) return; sn.add(f)
        const e = isE(f); out.push(cl({ id, provider, blocked: e ? true : U0, ttlS: e ? tS(e.u, t) : U0, reason: e?.c })) }
      if (rs) for (const r of rs) if (iR(r) && iS(r.id)) ad(iS(r.providerID) ? r.providerID : "", r.id)
      if (!Z(out)) for (const s of [...oV(trs), ...fbs, ...ex.keys()]) { const r = pmR0(s); if (r) ad(pI(r), r.id) }
      return out },
    startSwarm: (i: { coordinatorSessionId: S; repoRoot: S; title?: S; maxMinutes?: N; maxTokens?: N; maxCostUsd?: N }) => {
      const cs = cS(i), pD = cPl(cs), pv = qS(`${CS}=? AND ${AP}`, cs)
      const bd = (sw: Sw) => { d.bindSession(cS(sw), { swarmId: sw.id, role: C, name: C, repoRoot: rR(sw), worktreePath: N0 }); return sw }
      if (pv) return bd(mR<Sw>(pv)); const ts = nw(), id = id1("sw"), cb = cfg.budget
      iQ0("INTO swarms", `id,title,repo_root,${CS},created_at,updated_at,max_minutes,max_tokens,max_cost_usd`,
        id, sl(rx(i.title ?? "", cs), 120), path.resolve(rR(i)), cs, ts, ts, i.maxMinutes ?? cb.max_minutes, i.maxTokens ?? cb.max_tokens, i.maxCostUsd ?? cb.max_cost_usd ?? N0)
      const sw = bd(gs(id)!); syN(); es(sw); if (pD) void pD.then((e) => { if (e) { dg1(e[0], ST0, id); return pS(id, "halted") } }).catch(zV); return sw },
    addWorkers: addW,
    post: async (s: S, i: { text: S; kind?: Mk; replyTo?: N | null }) => {
      const { name: n0, role, swarmId: id } = rB(s), C0 = role === C, T = nw(), L = wN(lw(id).filter(iL))
      const r = pMn(i.text, { allowAll: true }), a = !C0 && ic(r, AL), m = xP0(C0 ? r : r.filter((x) => x !== AL), L), M = mS(m)
      const k = iMK(i.text, i.kind), message = pm(id, n0, k, m, i.text, i.replyTo ?? N0, s); dl(pl, s); clD(id)
      if (C0) { aC(id, message.seq, 1); dl(ws0, s); dl(cw, id); cPk(id) } else { dl(ws0, s); uw(id, n0, `${LA},${LR}`, T, message.seq); dB(id, n0, 2); if (k === DN) rl(id, n0, DN); else hb(id, n0, T) }
      const { f, w: S } = await eB(id), woke = [...S], q0: S[] = [], ws = lw(id), x = sf(id), sw = x?.sw, A = !!(sw && sA(sw))
      const K = mS([C, ...(C0 ? [AL] : [])]); for (const w of ws) for (const y of mK(w.name, false)) K.add(y)
      const u = m.filter((y) => !K.has(y)), mc = mC(), ha = M.has(AL), kB = k === B0; let v = false, wn = cSt(ws).wk
      for (const w0 of ws) {
        if (w0.name === n0 || S.has(w0.name)) continue; const w = gw(id, w0.name); if (!w || !iL(w) || iQ(w)) continue
        const { name: n, state: t, sessionId: s1, pauseReason: p } = w, xp = mK(n, false).some((y) => M.has(y))
        if (t !== I0 && t !== W0) {
          if (A && xp && !inF(s1) && (t === P0 ? p === NO || p === RS : t === S0 && p !== DL && p !== DF) && rv(id, n, T)) {
            v = true; if (wn < mc && await wk(id, n)) { woke.push(n); wn++ } else uw(id, n, DY) }
          continue }
        if (!kB && hB(id, n)) continue
        if (!w.mentionsOnly || xp || ha) {
          if (ha && !xp && !kB && t === I0 && wn >= mc) { uw(id, n, DY); q0.push(n) }
          else if (await wk(id, n)) { woke.push(n); if (t === I0) wn++ } else if (t === W0 || inF(s1)) q0.push(n) } }
      if (v) er(id); const B = !C0 && !S.has(C) && hB(id, C), cs = sw ? cS(sw) : "", tC = !Z(m) || M.has(C)
      let c = gPk(id); if (!c && B) { c = { s: x?.rd ?? 0, m: true, d: false }; pt(cw, id, c, 256) }
      if (!C0 && !S.has(C) && !cE(cs) && !cD.has(id) && ((k === B0 && tC) || (!B && (!c ? M.has(C) : (!c.m || M.has(C)))))) {
        const nt = k === B0 && !Z(m) ? fBF(message) : U0; if (nt && c) c.m = false
        if (c) { if (await wF(id, nt)) woke.push(C); else if (cs && inF(cs)) q0.push(C) } else if (cs && inF(cs)) { cS0(cd, id, 256); q0.push(C) } else if (await wF(id, nt, { fc: true })) woke.push(C) }
      if (k === DN && A) await pSc(id)
      const hint = Z(u) ? `Unknown @${sl(u, 2).join(",")}; check swarm({action:"status"}) names.` : a ? "@all is coordinator-only; tag specific @<worker> instead." : Z(woke) || Z(q0) || Z(f) ? U0
        : Z(m) ? "Target busy/paused; message queued, call swarm_wait."
        : !C0 && k === DN ? "No one woken; post again tagging @<peer> or @coordinator."
        : k === "post" && ws.some(wI) ? "No @mention; tag @<name> to wake a waiting worker." : U0
      em("board.post", message); return cl({ message, woke, barriersFired: f, queued: Z(q0) ? q0 : U0, unknown_mentions: Z(u) ? u : U0, stripped_all: a || U0, hint }) },
    wait: (s: S, i: WaitInput): WaitResult => {
      const { swarmId: id, name: n, role } = rB(s), x = sf(id); if (!x) th(SE); dl(pl, s)
      const h = x.h, C0 = role === C, m = i.mentionsOnly !== false, u = C0 ? x.rd : (gw(id, n)?.lastReadSeq ?? 0), H = iN(i.since)
      const wf0 = i.waitFor === AL ? [AL] : i.waitFor, o = (v: N) => (!H && !wf0?.length && h > 0 ? `Pass since=${v}.` : U0); let q0 = cp(H ? i.since! : u, h), a: N | undefined, wOn: S[] | undefined
      const R0 = (z: Partial<WaitResult>): WaitResult => cl({ parked: false, since: q0, head: h, nextSince: h, ...z })
      if (wf0?.length) {
        const W1 = lw(id), isAll = Z(wf0) === 1 && nW(wf0[0]) === AL, ts = isAll ? wN(W1.filter((w) => iL(w) && w.name !== n)) : xPl(W1, wf0.map(nW))
        const K = mS(wN(W1)), uk = ts.filter((t) => !K.has(t))
        if (!Z(ts) || Z(uk)) return R0({
          ok: false, error: Z(uk) ? `unknown wait_for: ${uk.join(",")}` : "wait_for empty",
          hint: Z(uk) ? 'Call swarm({action:"status"}) or use wait_for:"all".' : 'Spawn workers via swarm({action:"add",...}) before waiting.',
        })
        if (hCy(id, n, ts)) return R0({ ok: false, nextSince: q0, error: "wait_for cycle", hint: "Omit cyclic targets or use swarm_wait({since})." })
        const ds0 = ts.map((t) => lD(id, t, n)).filter((v) => v > 0), d0 = Z(ds0) ? mn0(...ds0) : 0; a = d0 > 0 ? mn0(h, d0) : u; if (!H) q0 = cp(u > 0 ? u : a, h)
        const c = a, im = tx((): WaitResult | null => {
          const s0 = bSt(id, ts, c, n); if (Z(s0.fd)) return R0({ nextSince: q0, after_seq: c, ...bB(s0) })
          if (Z(s0.dn) === Z(ts)) return R0({ nextSince: q0, after_seq: c, barrier_met: true, done: s0.dn, hint: o(h) })
          wOn = s0.pd; qB(id, n); iBr(id1("br"), id, n, jS(ts), n, "open", c); return N0 })
        if (im) return im
      } else { const ms = ur(id, n, q0, m); if (Z(ms)) { const l = ms[Z(ms) - 1].seq; if (C0) aC(id, l); else uw(id, n, LR, l); return R0({ nextSince: l, messages: ms, hint: o(l) }) } }
      if (C0) pC(id, q0, m); else uw(id, n, `${ST},wait_since=?,mentions_only=?${D0}`, q0, m ? 1 : 0)
      const k = (ws0.get(s) ?? 0) + 1; pt(ws0, s, k, 256); er(id)
      if (k >= 2) { if (k >= 3) { pt(si, s, mn(), 256); void iN0(s) }; return R0({ ok: false, parked: true, after_seq: a, waiting_on: wOn, error: "STOP_TURN_NOW", hint: k >= 3 ? "Interrupted spin." : PH }) }
      return R0({ parked: true, after_seq: a, waiting_on: wOn, hint: PH }) },
    killAll: kA,
    steer: async (id: S, n: S, t: S) => {
      const w = gw(id, n); if (!w || !iL(w) || iQ(w)) return false; qB(id, n); sy(id, `@${n} [steer] ${t}`, [n])
      try { await sn(sI(w), `[SWARM STEER] ${t}`, "steer", !(iP(w) && pZ(w) === MN)); return true } catch (e) { sE("steer", id, n, e); return false } },
    switchModel: swM,
    restoreCheckpoint: async (id: S, ci: S, o: { force?: B } = {}) => {
      const v = ckR.test(ci), s = v ? gs(id) : N0, r = s ? qL(`${FC} AND id=?`, id, ci) : N0, k = r ? mR<Ck>(r) : N0
      const e0 = !v ? `invalid checkpoint id: ${ci}` : !s ? SE : !k ? `checkpoint not found: ${ci}` : !k.headSha ? "checkpoint state-only" : ""; if (e0) return eO(e0)
      const g = await tGH(rR(s!), dd); if (!g) return eO("not a git repo"); const G = rR(g), h = k!.headSha!, gH = (x: S) => gHC(G, dd, x)
      if (!(await gH(h))) return eO(`missing commit: ${h}`); let p: { workers?: Ra[]; leases?: Ra[] }; try { p = jP(k!.stateJson) } catch { return eO("corrupt checkpoint") }
      const ct = async (dr: S, sh: S, wt?: S) => {
        try {
          const { dirty: dt, untracked: ut } = await gRC(dr, dd, sh)
          return Z(ut) ? `untracked collision${wt ? ` in worktree ${wt}` : ""}: ${sl(ut, 5).join(", ")}`
            : Z(dt) && !o.force ? `dirty ${wt ? `worktree ${wt}` : "base"} (${Z(dt)}): ${sl(dt, 5).join(", ")}; --force` : N0
        } catch (e) { return eM(e) } }
      const b0 = await ct(G, h); if (b0) return eO(b0); const W1 = lw(id).filter(iL), R1 = W1.filter(wK)
      if (Z(R1) && !o.force) return eO(`working workers active (${wN(R1).join(",")}); --force`)
      const M = new Map((iA(p.workers) ? p.workers : []).map((w) => [S1(w.name ?? ""), w]))
      for (const w of W1) {
        const rw = M.get(w.name), sh = rw && bS(rw) ? S1(bS(rw)) : "", wp = wP(w)
        if (sh && w.branch && s2(w.branch, "ultraswarm/") && wp && fE(wp) && await gH(sh)) { const e = await ct(wp, sh, w.name); if (e) return eO(e) } }
      const L = mS(wN(W1)), T = nw(), C0 = lL(id, T), K = (iA(p.leases) ? p.leases : []).filter((l) => l?.mode === WT && iS(l.worker) && L.has(l.worker) && iS(l.path))
      for (let i = 0; i < Z(K); i++) {
        const l = K[i], x = nP(l.path), c = (C0 as Ra[]).concat(sl(K, i)).find((y: Ra) => y.worker !== l.worker && pOv(x, nP(y.path)))
        if (c) return eO(`lease conflict ${x || "."}: ${l.worker}/${c.worker}`) }
      let P: S | undefined; if (o.force) { for (const w of R1) await ps(id, w.name); if (Z(R1)) await slp(150); P = (await sCk(id, { reason: "pre_restore", label: `pre-restore ${ci}`, protectId: ci })).id }
      await gRH(G, dd, h); const a: S[] = [], b: S[] = []
      for (const w of W1) { const rw = M.get(w.name); if (rw?.branchSha && w.branch) (await gRB(G, dd, w.branch, S1(rw.branchSha), wP(w)) ? a : b).push(w.name) }
      try {
        tx(() => {
          for (const w of W1) if (mA(w) != N0) { const rw = M.get(w.name); if (!rw || rw.mergedAt == N0 || rw.mergedSha !== w.mergedBranchSha) clM(id, w.name) }
          for (const l of K) { const x = aL(id, l.worker, G, [l.path || "."], WT, l.workspace === W ? W : "inherit", T); if (!x.ok) th(x.reason) } })
      } catch (e) { return eO(eM(e)) }
      eI("checkpoint.updated", id); er(id); return cl({ ok: true as B, id: ci, headSha: h, preRestoreId: P, repointed: a, failedRepoint: Z(b) ? b : U0 }) },
    onRetry: async (s: S, e: Ra) => {
      if (!iR(e)) return; const b = gB(s); if (!b || !wA(b.swarmId)) return
      const a = (rc.get(s) ?? 0) + 1; pt(rc, s, a, 256); const dc = iR(e.decision) ? e.decision : {}, d0 = nm0(dc.delay), f = cE0(e.error); if (f.kind === "other") return
      if (f.kind === NO) { e.decision = a === 1 && !oAt && d0 <= 5_000 && dc.retry !== false ? { retry: true, delay: 800 + fl0(Math.random() * 401) } : { retry: false }; return }
      const eM0 = rO(e.model), rM0 = cRf(s, b), ttl = d0 > TR ? d0 : U0
      if (dc.retry === true && eM0 && rM0 && mK1(eM0) !== mK1(rM0)) { mEx(mK1(rM0), f, e.error, ttl); smf(s, eM0); if (b.role === C) d.onModelChanged?.(s, eM0); return }
      const cur = eM0 ?? rM0; if (f.kind === TL && a < 2 && d0 <= 15_000 && dc.retry !== false) { e.decision = { retry: true, delay: mn0(d0 || 1_500, 5_000) + fl0(Math.random() * 500) }; return }
      mEx(cur ? mK1(cur) : N0, f, e.error, ttl); const h = await tHp(s, b, cur)
      if (h) { e.model = h; e.error = N0; e.decision = { retry: true, delay: 250 } } else { e.decision = { retry: false }; dg1("ALL_MODELS_EXHAUSTED", "retry", b.swarmId, b.role === WK ? b.name : U0, e.error) } },
    onEvent: async (t: S, a: Ra) => {
      const s = S1(a?.sessionID ?? a?.info?.id ?? ""), b = s ? gB(s) : U0; if (!b || !s2(t, "session.")) return
      const T = nw(), { swarmId: id, name: n, role } = b, v = t.slice(8), x = s2(v, "execution.") ? v.slice(10) : "", C0 = role === C
      const W1 = () => gw(id, n), S2 = () => gs(id), L1 = () => lw(id)
      if (x && x !== "started") { dl(bs, s); dl(rc, s); if (x !== I1) dl(si, s) }
      if (x === "started") {
        dl(si, s)
        if (!C0) { const w = W1(); if (w && iP(w) && (pZ(w) === MN || ((pZ(w) === I1 || pZ(w) === SL) && T - w.updatedAt < 5_000))) { dl(bs, s); void iN0(s); return } }
        pt(tg, s, (tg.get(s) ?? 0) + 1, 256); mB(s)
        if (!C0) { dl(ws0, s); dB(id, n); uw(id, n, `${SW},${PN},${LA}`, T); hb(id, n, T) } else { dl(ws0, s); if (cw.get(id)?.d) cS0(cd, id, 256); dl(cw, id); cPk(id); us(id, `${TN}=0`) }
        er(id)
      } else if (x === "succeeded") {
        dl(ws0, s); us(id, `${TU}=${TU}+1`); er(id)
        if (!C0) {
          uw(id, n, `${TU}=${TU}+1,${LA}`, T); const w = W1()
          if (w && w.turnsUsed >= mW) { await iN0(sI(w)); await pW(id, S2(), w, P0, "max_turns", "max_turns", (r) => `${n} max_turns (${mW}${r})`) }
          else if (w) {
            if (wK(w) && !wg.has(s)) uw(id, n, `${ST},${WM}`)
            const kb = bk(id, n), pm0 = pM.get(kb); if (pm0) { dl(pM, kb); await swM(id, n, pm0, U0, true) }
            if (!pm0 && w.dirty) await wk(id, n); await fD(id); await pSc(id) }
        } else await drC(id, s)
        await cB(id)
      } else if (x === FL) {
        const eo = a?.error ?? a?.reason ?? FL, w = C0 ? N0 : W1(), f = cE0(eo), sw = S2()
        const m0 = sl(eM(a?.error?.message ?? eo), 160), cur = cRf(s, b, a?.model), ck = cur ? mK1(cur) : N0, rsn = f.kind === HB ? BE : f.kind === TL ? RL : ""
        if (C0 && (!sw || sS(sw) || (sP(sw) && pZ(sw) === (rsn || (f.kind === NO ? NO : CF))))) return
        if (f.kind === NO) {
          if (lRs > 0 && T - lRs < 30_000) { flp += 1; pSt = mx(pSt, 1) }; if (!oAt) oAt = T; dg1("NETWORK_OFFLINE", flp >= 5 ? "flap_latch" : "event", id, C0 ? U0 : n, eo); cS0(rec, id)
          if (!C0 && (!w || !iL(w))) return
          if (C0) await pS(id, NO); else { dB(id, n, 1); pw(id, n, P0, NO, `${D0},${WM}`); er(id) }
          sB(id, `${C0 ? C : n} ${NO}: ${m0}`); if (!C0 && sw && sA(sw) && !cSt(L1()).wk && !inF(cS(sw))) await pS(id, NO); return }
        if (rsn && (C0 || w)) {
          mEx(ck, f, eo); const h = await tHp(s, b, cur)
          if (h) { if (!C0) uw(id, n, `${ST},${DY}`); await wk(id, n, `fallback ${mK1(h)}; resume`, C0 ? { fc: true } : U0); return }
          pt(pr, bk(id, n), { reason: rsn, provider: cur ? pI(cur) : U0, model: ck ?? U0 }) }
        const fx = (y: S) => `/swarm model ${y}<p/id> && /swarm resume`
        if (C0) {
          const w0 = cSt(L1()).wk; if (rsn && w0 > 0) { cD.set(id, rsn); cS0(cd, id, 256); sPk(id, sf(id)?.rd ?? 0, true, T); sB(id, `${C} ${rsn}: ${m0} (${w0} running)`); return }
          await pS(id, rsn || CF); sB(id, `${C} failed${rsn ? ` (${rsn})` : ""}: ${m0}. ${rsn ? fx("") : "/swarm resume"}`); return }
        if (!w) return
        if (rsn) {
          const cs = sw ? cS(sw) : "", m = cs ? d.getCaller?.(cs)?.model : U0
          const aR = !!(nFb(N0) || (m && !isE(m)) || L1().some((o) => o.name !== n && (wK(o) || wI(o)) && o.model && !isE(o.model)))
          const nR = !!(sw && sA(sw) && !aR); if (nR) await pS(id, rsn)
          await pW(id, sw, w, P0, rsn, rsn, (r) => `${n} paused (${rsn}${ck ? `: ${ck}` : ""}${r}): ${m0}. ${fx(`${n} `)}`, nR || !!(cs && cE(cs) && !nFb(N0)))
        } else await pW(id, sw, w, S0, FL, FL, (r) => `${n} failed${r}: ${m0}`)
      } else if (x === I1) {
        if (a?.reason === "shutdown") return
        const it = si.get(s); dl(si, s)
        if (it !== U0 && mn() - it < 15_000) {
          dl(ws0, s)
          if (C0) { const sw = S2(); if (sw && sA(sw) && !cE(cS(sw))) await drC(id, s, 1) } else { const w = W1(); if (w && wI(w) && w.dirty) await wk(id, n) }
          return }
        if (C0) { const sw = S2(); if (sw && sA(sw) && L1().some(wK)) { await pS(id, I1); await eB(id) } }
        else { const w = W1(); if (w && wK(w)) await pW(id, N0, w, P0, I1, 0, () => `${n} interrupted.`); else if (w && wI(w) && w.dirty) await wk(id, n) }
      } else if (v === "step.ended") {
        dl(rc, s); flp = 0; if (!C0) { uw(id, n, `${LA},nudge_count=0`, T); dB(id, n, 2) }
        const { input: i0, output: o0, reasoning: r0, total: t0, cache: ch } = a?.tokens ?? {}
        const ad = mx(0, iN(i0) || iN(o0) || iN(r0) ? nm0(i0) + nm0(o0) + nm0(r0) : nm0(t0) - nm0(ch?.read)), c0 = mx(0, nm0(a?.cost))
        if (ad > 0 || c0 > 0) { us(id, "tokens_used=tokens_used+?,cost_usd=cost_usd+?", ad, c0); eI("budget.updated", id); await cB(id) }
      } else if (v === "deleted") {
        dS(s); if (C0) { await stS(id, "coordinator_deleted"); return }
        const sw = S2(), w = W1(), sv0 = sw && w ? await tS0(sw, w, DL) : N0, ck = !sv0 && sw && w && iW(w) && wP(w) ? await wCk(sw, w).catch(zN) : N0
        const fr = !!(ck && !ck.dt && ck.i.aheadCount === 0); svW(id, n); dl(pM, bk(id, n)); dB(id, n, 1); rl(id, n, fr ? "kill" : "session.deleted"); pw(id, n, S0, DL, D0); ub(s); er(id)
        await bE(id, `${n} deleted${sv0 ? ` (salvaged ${sv0.refName})` : w && wP(w) && !fr ? " (wt kept)" : ""}.`); await fD(id); await pSc(id)
      } else if (v === "moved" && !C0 && iS(a?.directory) && W1()?.workspace === W) uw(id, n, `${WP}=?`, a.directory)
      else if (v === "agent.selected" && !C0 && iS(a?.agent)) uw(id, n, "agent=?", a.agent) },
    tickWatchdog: async (j = 0) => {
      sC(); const T = nw(), M = mn(), d0 = mx(10_000, cfg.stall_nudge_ms), g = mx(d0 * 2, 300_000)
      for (const r of qa(`SELECT id ${FS}${SP} AND COALESCE(paused_at,updated_at) BETWEEN 1 AND ?`, T - 86_400_000)) await stS(r.id, "auto_archived_24h", false, true)
      for (const [s, t] of [...bs]) if (M - t >= g) { dl(bs, s); const b = gB(s); dg1("BUSY_EXPIRED", "watchdog", b?.swarmId, b?.role === WK ? b.name : U0) }
      for (const s0 of qaS(SA)) {
        const id = s0.id; if (j > 0) shf(id, j, T); const sw = j > 0 ? (gs(id) ?? s0) : s0, c = cS(sw); if (await iSH(c)) { await pS(id, "halted"); continue }
        pEL(st, id, T); await cB(id); if (!wA(id)) continue; await eB(id); await pSc(id); const w0 = lw(id)
        if (!Z(w0) && !brs(id).length && !inF(c) && T - mx(sw.createdAt, sw.updatedAt) >= mx(120_000, d0)) { await stS(id, "idle_empty"); continue }
        for (const w of w0) {
          const { name: n, state: t, sessionId: s1, lastActivityAt: l, nudgeCount: nc } = w, wt = nc > 0 ? mn0(d0, 90_000) : d0
          if (t === I0 && w.dirty && !inF(s1)) { await wk(id, n); continue }; if (t !== W0 || T - l < wt) continue; const k = bk(id, n)
          if (nc === 0) {
            try { await sn(s1, `[SWARM] Idle ${rn0((T - l) / 1000)}s; report/[blocker].`, "steer", false); uw(id, n, `nudge_count=1,${LA}`, T); continue }
            catch (e) { sE("watchdog", id, n, e) }
          } else if (nc === 1) {
            pt(si, s1, mn(), 256); uw(id, n, `${ST},dirty=1,nudge_count=2,${WM},${LA}`, T); er(id); await iN0(s1); continue }
          if (!sl0.has(k)) { cS0(sl0, k, 256); await iN0(s1); await pW(id, sw, w, P0, SL, SL, (r) => `${n} stalled (nudges=${nc}${r})`) } }
        const w1 = lw(id), { wk: a, wt: b, ps: p, qd: q0 } = cSt(w1), dk = `${id}:deadlock`; if (a > 0) { dl(id0, id); continue }; if (!(b + p + q0)) continue
        if (p > 0 && w1.some(iRn)) { dl(id0, id); if (!inF(c) && w1.some((w) => iP(w) && pZ(w) === NO)) await pS(id, NO); continue }
        const h = qn(`SELECT COUNT(*) ${BO} AND created_at<=?`, id, T - d0) > 0, nb = !h && !inF(c) && (!!gPk(id) || b > 0 || p > 0 || q0 > 0)
        if (!nb) dl(id0, id); else if (!id0.has(id)) pt(id0, id, T, 256)
        if (!sl0.has(dk) && (h || (nb && T - id0.get(id)! >= d0))) {
          let z: S | null = N0
          for (const br of brs(id)) if (hCy(id, br.waiter, br.waitFor)) { z = `[stall] wait_for cycle: ${br.waiter}->[${br.waitFor.join(",")}]`; break }
          const mQ = (x: S, ...v: U[]) => q(`SELECT seq,sender,kind ${FM}sender!=? AND ${x} ORDER BY seq DESC LIMIT 1`, id, C, ...v)
          if (!z) { const u = mQ("seq>?", sw.coordReadSeq ?? 0); if (u) z = `[stall] unread coord #${u.seq} (${u.sender} ${u.kind})` }
          if (!z) for (const { name: n, state: t, pauseReason: r, lastReadSeq: l } of w1) if (t === I0 || t === P0) {
            const { ks, ph } = mKs(n), u = q(`SELECT m.seq ${FX}AND m.sender!=? AND m.seq>? AND mm.target IN (${ph}) ORDER BY m.seq DESC LIMIT 1`, id, n, l, ...ks)
            if (!u) continue; const rk = `${id}:${n}:${u.seq}`
            if (t === I0 && !rP.has(rk)) { cS0(rP, rk, 256); await wk(id, n, `re-ping #${u.seq}`); z = ""; break }
            z = `[stall] unanswered @${n} #${u.seq} (${t}${r ? `:${r}` : ""}); /swarm model ${n}`; break }
          if (z === N0) {
            const u = mQ("kind IN ('done','post') AND mentions_json='[]'")
            z = u ? `[stall] unaddressed #${u.seq} (${u.sender} ${u.kind})` : `[stall] deadlock (${b}w/${p}p${h ? "/br" : ""})` }
          if (z) { cS0(sl0, dk, 256); dg1("STALL_DETECTED", "watchdog", id); sB(id, z); await wF(id, z, { fc: true }) } } } }, } }
export { pMS as parseModelSpec, fMR as fetchModelRows, cPE as classifyProviderError, cRt as createRuntime }
export type SwarmRuntime = ReturnType<typeof cRt>; type Rt<K extends keyof SwarmRuntime> = Awaited<ReturnType<SwarmRuntime[K]>>
export type CtrlResult = Rt<"pause">; export type KillAllResult = Rt<"killAll">; export type RestoreResult = Rt<"restoreCheckpoint">
export type AddWorkersResult = Rt<"addWorkers">; export type PostResult = Rt<"post">; export type KillWorkerResult = Rt<"killWorker">
export type SwarmStatusSnapshot = NonNullable<ReturnType<SwarmRuntime["getStatus"]>>
