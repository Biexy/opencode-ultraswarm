import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { basename as bn, dirname as dn, join as pj, resolve as rsP } from "node:path"
import { getSwarmPolicies } from "./policy.ts"
import { WORKER_NAME_RE as WNR } from "./security.ts"
import {
  SCHEMA_VERSION, SAFE_ID_RE as SIR, capSet, checkDbHealth as cDH, chmodSafe as cS, ensurePrivateDir as ePD, openStore, shiftSwarmClock,
  type SwarmStore,
} from "./store.ts"
import {
  REGISTRY_SYMBOL, V2_EVENT_TYPES,
  type CallerContext, type DiagCode, type DiagEntry, type DoctorCounters, type DoctorReport, type RegistrySymbolApi,
  type SessionBinding, type SwarmConfig, type UiSnapshotInput, type V2Context, type WorkerDiffStat,
} from "./types.ts"
import { batchDeleteRefs, inspectWorktree, removeWorktree, sweepOrphanWorktrees, worktreesRoot } from "./worktree.ts"

type S = string; type N = number; type B = boolean; type U = unknown; type R = Record<S, U>
const [DO, PE, HY] = "DB_OPEN_CORRUPT,PUMP_ERR,hydrate".split(",") as [DiagCode, DiagCode, S]
const DBF = "swarm.db", CTL = 6e5, NO = "network_offline", C0 = "coordinator", K0 = "worker", O = Object, P0 = Promise, J = JSON
const PV = typeof __USW_VER__ === "string" ? __USW_VER__ : (() => {
  try { return J.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version } catch { return "0.5.2" }
})()
const pr = process, WIN = pr.platform === "win32", rpN = fs.realpathSync.native ?? fs.realpathSync
const ex = fs.existsSync, nw = Date.now, rn = Math.round, mx = Math.max, oF = O.fromEntries, oa = O.assign
const M = <K = S, V = any>() => new Map<K, V>(), Z = <T = S>() => new Set<T>()
const vs = <T>(m: Map<any, T>) => m.values(), va = <T>(m: Map<any, T>) => [...vs(m)]
const iS = (v: U): v is S => typeof v === "string", iN = (v: U): v is N => typeof v === "number", iF = (v: U) => typeof v === "function"
const q = <T>(f: () => T, d?: T): T => { try { return f() } catch { return d as T } }
const ER = /^(?:(?:E|ERR_|SQLITE_)[A-Z0-9_]{1,32})$/, OR = /^[a-z][a-z0-9_.:-]{0,23}$/
const WS = "WHERE swarm_id=?", OP = "status IN('open','parked')", WQ = "state!='killed'", SL = "SELECT ", ST = "stopped"
const CKS = "rpc_drops,send_err,prune_err,pump_err,ckpt_err,sse_bp_drops,git_err", CK = CKS.split(",") as (keyof DoctorCounters)[]
const zO = (s: S) => oF(s.split(",").map((k) => [k, 0])) as any
const nk = (c: S) => (WIN ? c.toLowerCase() : c), mn = () => performance.now(), dbP = (d: S) => pj(d, DBF)
const h12 = (s: S) => createHash("sha256").update(s).digest("hex").slice(0, 12), dR = (r: U) => q(() => (r as any)?.dispose?.())
const cP = (p: S): S => q(() => rpN(p)) ?? rsP(p), pK = (p: S): S => nk(cP(p)), kF = (a: S, b: S) => `${a}\0${b}`
const l1 = <T>(i: Iterable<T>, f: (v: T) => B) => { let h: T | undefined; for (const v of i) f(v) && (h = v); return h }
const pt = <V>(m: Map<S, V>, k: S, v: V, n: N) => { m.delete(k); m.size >= n && m.delete(m.keys().next().value!); m.set(k, v) }
const ls = (d: S) => q(() => fs.readdirSync(d, { withFileTypes: true }), []), dK = (e: fs.Dirent) => e.isDirectory() && SIR.test(e.name)
const rF = (p: S) => q(() => fs.readFileSync(p, "utf8").trim(), ""), rm = (p: S, r = false) => q(() => fs.rmSync(p, { force: true, recursive: r }))
const wPF = (f: S, b: S, rt = false) => {
  let tp = ""
  try {
    ePD(dn(f)); tp = `${f}.${pr.pid}.${(Math.random() * 1e9) | 0}.tmp`
    fs.writeFileSync(tp, b, { mode: 0o600, flag: "wx" }); cS(tp, 0o600)
    for (const d of rt ? [15, 45, 120, 0] : [0]) {
      try { fs.renameSync(tp, f); tp = ""; break }
      catch (e: any) { if (!d || !/^E(?:PERM|BUSY|ACCES)$/.test(e?.code)) throw e; q(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d)) }
    }
    cS(f, 0o600); return f
  } catch (e) { tp && rm(tp); throw e }
}
const tC = (v: U) => (iS(v) ? v.trim().slice(0, 64) : ""), cl = (v: U, r: RegExp, n: N) => `${v ?? ""}`.replace(r, "").slice(0, n)
const ag = (n: N, t0?: N) => mx(0, rn((n - (t0 ?? n)) / 1e3)), mb = (n: N) => rn(n / 1048576)
const lD = (dd: S) => pj(dd, "locks"), lM = (dd: S, id: S) => pj(lD(dd), `${id}.json`)
const lE = (dd: S, dk: S, id: S) => {
  if (WIN) return `\\\\.\\pipe\\usw-${h12(dk)}-${id}`
  const p = pj(lD(dd), `${id}.sock`); return Buffer.byteLength(p) <= 96 ? p : pj(tmpdir(), `usw-${h12(dk)}-${id}.sock`)
}
const mD = (code: DiagCode, op: S, x?: any, n?: N): DiagEntry => {
  const o = iS(op) ? op.trim() : "", c = x?.err?.code, e = x?.errno && ER.test(x.errno) ? x.errno : iS(c) && ER.test(c) ? c : "", s = x?.status
  return {
    code, op: OR.test(o) ? o : "op",
    ...(n != null ? { age_s: iN(x?.age_s) ? mx(0, rn(x.age_s)) : ag(n, x?.ts) } : { ts: nw() }),
    ...(x?.swarm_id && SIR.test(x.swarm_id) && { swarm_id: x.swarm_id }),
    ...(x?.worker && WNR.test(x.worker) && { worker: x.worker }),
    ...(e && { errno: e }), ...((s | 0) === s && s >= 100 && s <= 599 && { status: s }),
  }
}
const prb = (x: any, ms = 80) =>
  iS(x) && !WIN && !ex(x) ? P0.resolve(false) : new P0<B>((r) => {
    let d = 0; const sk = net.connect(x); sk.unref?.()
    const f = (ok: B) => !d && ((d = 1), clearTimeout(tm), q(() => sk.destroy()), r(ok))
    const tm = setTimeout(() => f(false), ms); tm.unref?.()
    sk.once("connect", () => f(true)).once("error", (e: any) => f(/^E(?:ACCES|PERM)$/.test(e?.code)))
  })
const clS = (st: SwarmStore, f: B) => { try { st.close({ foreignLocks: f }); st.closed || st.forceClose({ foreignLocks: f }) } catch { q(() => st.forceClose()) } }
const infR = (wt: S) => {
  const m = /^gitdir:\s*(.+)$/i.exec(rF(pj(wt, ".git"))), gd = m ? rsP(wt, m[1].trim()) : null
  const c = gd && bn(dn(gd)).toLowerCase() === "worktrees" ? rsP(gd, "../../..") : null
  return c && ex(pj(c, ".git")) ? c : null
}
const gRf = (cwd: S) => new P0<S[]>((r) => execFile(
  "git", ["-c", "core.fsmonitor=false", "for-each-ref", "--format=%(refname)", "refs/heads/ultraswarm", "refs/ultraswarm/ckpt"],
  { cwd, timeout: 2e3, windowsHide: true, env: { ...pr.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } },
  (e, o) => r(e ? [] : `${o || ""}`.trim().split(/\r?\n/).filter(Boolean)),
))

export interface InstanceSlot { id: N; dir: S; dirKey: S; dataDir: S; dataDirKey: S; projKey?: S; ctx: V2Context; config: SwarmConfig; disposed: B }
export type EventDispatch = (t: S, d: R, e: R) => Promise<void> | void
export interface ClientEntry { kind: "tui" | "gui"; at: N }
type LE = { s: net.Server; ep: S; mp: S; id: S; dk: S; at: N }

export class SwarmRegistry implements RegistrySymbolApi {
  instances = M<N, InstanceSlot>(); stores = M<S, SwarmStore>(); runtimes = M()
  sessions = M<S, SessionBinding>(); sessionOwners = M<S, S>(); activeDirs = M<S, N>(); seenHookEvents = new WeakSet<object>()
  callers = M<S, CallerContext>(); stoppedCoords = Z(); rpcTimers = M<S, any>(); recovered = Z()
  clients = M<S, ClientEntry>(); lastSwarms = M<S, UiSnapshotInput>(); diffCache = M<S, { at: N; stats: Record<S, WorkerDiffStat> }>()
  counters: DoctorCounters = zO(CKS)
  diagRing: DiagEntry[] = []
  rpcReg: { ownerId: N; dispose?: () => any; emit?: (n: S, p: U) => any } | null = null
  get tuiSeen() { return this.hasActiveClient() }
  hy = Z(); ev = Z(); cc = M<S, S>(); lk = M<S, LE>(); lp = M<S, Promise<B>>(); lkg = M<S, N>()
  nid = 1; lg = 0; pm: any = null; ef: EventDispatch | null = null; rd: U = null; rh: any = null; rp: any = null
  wd: any = null; wf: ((j: N) => any) | null = null; wa = 0; wb = false
  get pumpOwnerId() { return this.pm?.id ?? null }
  get hasWatchdog() { return !!this.wd }

  cn(p: S) { const m = this.cc, a = rsP(p), h = m.get(a); if (h) return h; const r = q(() => rpN(a)); r && pt(m, a, r, 256); return r ?? a }
  ko(p: S) { return nk(this.cn(p)) }
  dg(c: DiagCode, o: S, err?: U) { this.recordDiag(c, o, err ? { err } : undefined) }
  register(dir: S, ctx: V2Context, config: SwarmConfig): InstanceSlot {
    const t = this, d = t.cn(dir), dd = rsP(config.data_dir), p0 = ctx.location?.project?.canonical ?? ctx.location?.project?.directory
    const s: InstanceSlot = { id: t.nid++, dir: d, dirKey: nk(d), dataDir: dd, dataDirKey: t.ko(dd), projKey: p0 ? t.ko(p0) : "", ctx, config, disposed: false }
    t.instances.set(s.id, s); return s
  }
  opS(dd: S, op: S) { return openStore(dbP(dd), { dataDir: dd, onCorrupt: () => this.dg(DO, op) }) }
  getStore(dd: S, k = this.ko(dd)) { const t = this, m = t.stores; let s = m.get(k); if (!s || s.closed) m.set(k, s = t.opS(dd, "open")); return s }
  bindSession(s: S, b: SessionBinding, dk: S) { this.sessions.set(s, b); this.sessionOwners.set(s, dk) }
  unbindSession(s: S) { this.sessions.delete(s); this.sessionOwners.delete(s) }

  recordDiag(c: DiagCode, op: S, x?: any) {
    const t = this, dg = t.diagRing; dg.length >= 32 && dg.shift(); dg.push(mD(c, op, x))
    const l = c.toLowerCase(), k = CK.find((v) => v === l || v === `${l}s`); k && t.counters[k]++
  }
  setLastSwarm(dk: S, s: UiSnapshotInput) { pt(this.lastSwarms, dk, s, 16) }
  getLastSwarmForSession(i: S) {
    if (!i) return null
    for (const s of vs(this.lastSwarms)) if (s.swarm?.coordinatorSessionId === i || s.workers.some((w) => w.sessionId === i)) return s
    return null
  }

  async acquireSwarmLock(dd: S, dk: S, i: S) {
    if (!SIR.test(i)) return false
    const t = this, k = kF(dk, i), g = t.lg, cg = () => t.lkg.get(k) ?? 0, kg = cg(); if (t.lk.has(k)) return true
    const pd = t.lp.get(k); if (pd) return pd
    const p = (async () => {
      const ep = lE(dd, dk, i), mp = lM(dd, i); ePD(dn(mp))
      if (!WIN && ex(ep)) { if (await prb(ep) || t.lg !== g || cg() !== kg) return false; rm(ep) }
      const s = net.createServer((c) => c.destroy()).unref()
      const ok = await new P0<B>((r) => {
        const f = (v: B) => { s.removeAllListeners(); v || q(() => s.close()); r(v) }
        s.once("error", () => f(false)).once("listening", () => f(true)); try { s.listen(ep) } catch { f(false) }
      })
      if (!ok || t.lg !== g || cg() !== kg) { ok && (q(() => s.close()), WIN || rm(ep)); return false }
      const at = nw(); q(() => wPF(mp, J.stringify({ pid: pr.pid, swarmId: i, startedAt: at })))
      t.lk.set(k, { s, ep, mp, id: i, dk, at }); return true
    })().finally(() => t.lp.get(k) === p && t.lp.delete(k))
    t.lp.set(k, p); return p
  }
  releaseSwarmLock(dk: S, i: S) {
    const t = this, k = kF(dk, i), e = t.lk.get(k); pt(t.lkg, k, (t.lkg.get(k) ?? 0) + 1, 256); t.lp.delete(k); if (!e) return
    t.lk.delete(k); q(() => e.s.close()); rm(e.mp); WIN || rm(e.ep)
  }
  async probeLocks(dd: S, dk: S, sw = false) {
    const t = this, fg = Z(), ld = lD(dd), mt = M<S, [N?, N?]>(), rs: any[] = []; let st = 0
    for (const e of vs(t.lk)) e.dk === dk && mt.set(e.id, [pr.pid, e.at])
    for (const f of ls(ld)) {
      const m = (f.isFile() || f.isSocket()) && /^([\w-]{1,64})\.(json|sock)$/.exec(f.name); if (!m) continue
      const i = m[1], c = mt.get(i); c || mt.set(i, [])
      m[2][0] === "j" && !c?.[0] && q(() => { const j = J.parse(rF(pj(ld, f.name))); mt.set(i, [+j.pid || 0, +j.startedAt || 0]) })
    }
    const t0 = nw()
    await P0.all([...mt].map(async ([i, m]) => {
      const own = t.lk.has(kF(dk, i)), ep = lE(dd, dk, i), al = own || await prb(ep)
      rs.push({ swarm_id: i, pid_self: own || m[0] === pr.pid, alive: al, age_s: m[1] ? ag(t0, m[1]) : 0 })
      al ? own || fg.add(i) : (st++, sw && (rm(lM(dd, i)), WIN || rm(ep)))
    }))
    return { foreign: fg, stale: st, records: rs }
  }

  async hydrateAsync(dd: S, k = this.ko(dd), sm = 18e4) {
    const t = this; if (t.hy.has(k)) return t.activeDirs.size
    const l = ex(lD(dd)) ? await t.probeLocks(dd, k, true) : null
    l?.stale && t.dg("LOCK_STALE", HY); l?.foreign.size && t.dg("LOCK_FOREIGN_PID", HY)
    return t.hydrate(dd, k, sm, l?.foreign)
  }

  hydrate(dd: S, k = this.ko(dd), sm = 18e4, fg: ReadonlySet<S> = Z()) {
    const t = this, ad = t.activeDirs; if (t.hy.has(k)) return ad.size
    t.hy.add(k)
    const lv = Z(), kn = Z(); let ok = true
    if (t.stores.has(k) || ex(dbP(dd))) {
      try {
        const st = t.getStore(dd, k), ts = nw(), qa = (q0: S, ...a: any[]) => st.all<any>(q0, ...a)
        let a = 0, n = 0
        for (const sw of qa(`${SL}* FROM swarms`)) {
          const i = sw.id, aw = sw.status === "active"; kn.add(i)
          if (sw.status === ST) continue
          if (fg.has(i)) { lv.add(i); continue }
          const ws = qa(`${SL}* FROM workers ${WS} AND ${WQ}`, i), age = ts - mx(sw.created_at, sw.updated_at)
          if (aw && !ws.length && !sw.seq_head && sm > 0 && age >= sm && !st.get<any>(
            `${SL}1 FROM workers ${WS} UNION ALL ${SL}1 FROM barriers ${WS} AND ${OP} LIMIT 1`, i, i,
          )) { st.run("UPDATE swarms SET status='stopped',updated_at=? WHERE id=?", ts, i); continue }
          const hw = ws.some((w: any) => w.state === "working"), g = aw && (ws.length || sw.seq_head) ? age : 0
          if (hw || g > 6e4) st.tx(() => {
            hw && st.run(`UPDATE workers SET state='paused',pause_reason='restarted',dirty=0,wait_since=MAX(wait_since,last_read_seq),updated_at=? ${WS} AND state='working'`, ts, i)
            g > 6e4 && g < 1e13 && shiftSwarmClock(st, i, g, ts)
          })
          ;(hw || sw.pause_reason === NO || ws.some((w: any) => w.pause_reason === NO)) && capSet(t.recovered, i)
          n++; lv.add(i); aw && a++
          t.acquireSwarmLock(dd, k, i).catch(() => 0)
          const bn = (s: S, role: any, name: S, worktreePath: S | null = null) => t.bindSession(s, { swarmId: i, role, name, repoRoot: sw.repo_root, worktreePath }, k)
          bn(sw.coordinator_session_id, C0, C0)
          for (const w of ws) w.pause_reason !== "deleted" && bn(w.session_id, K0, w.name, w.worktree_path)
        }
        a > 0 && ad.set(k, a)
        n || (t.stores.delete(k), clS(st, fg.size > 0))
      } catch (e) { ok = false; t.dg(DO, HY, e) }
    }
    if (ok) {
      const pd = pj(dd, "posts")
      for (const e of ls(pd)) dK(e) && !kn.has(e.name) && !fg.has(e.name) && rm(pj(pd, e.name), true)
      ex(worktreesRoot(dd)) && sweepOrphanWorktrees(dd, (i) => !lv.has(i) && !fg.has(i)).catch(() => 0)
    }
    t.sw(); return ad.size
  }

  sw() { this.syncWatchdog() }
  clW() { const t = this; t.wd && (clearInterval(t.wd), (t.wd = null), (t.wa = 0), (t.wb = false)) }
  setDirActiveCount(dk: S, n: N) { const t = this; n > 0 ? t.activeDirs.set(dk, n) : t.activeDirs.delete(dk); t.sw() }
  setWatchdog(fn: ((j: N) => any) | null, ms = 3e4) { this.wf = fn; this.syncWatchdog(ms) }
  syncWatchdog(ms = 3e4) {
    const t = this
    if (t.activeDirs.size > 0 && !t.wd && t.wf) {
      t.wa = nw()
      ;(t.wd = setInterval(() => {
        if (t.wb) return
        const n = nw(), j = t.wa && n - t.wa > ms * 2 ? n - t.wa - ms : 0; t.wa = n; t.wb = true
        return P0.resolve(t.wf?.(j)).catch((e) => t.dg("WATCHDOG_ERR", "watchdog", e)).finally(() => { t.wb = false })
      }, ms)).unref?.()
    } else t.activeDirs.size || t.clW()
  }

  touchClient(c?: U, ci?: U, ta?: N) {
    const t = this, k = c === "gui" ? "gui" : "tui", ts = iN(ci) ? ci : (ta ?? mn()), cl0 = t.clients
    cl0.size >= 32 && t.clientCounts(ts); pt(cl0, tC(ci) || `legacy:${k}`, { kind: k, at: ts }, 32)
  }
  dropClient(c?: U, ci?: U) {
    const t = this, i = tC(ci), cl0 = t.clients
    i ? cl0.delete(i) : c === "tui" || c === "gui" ? cl0.delete(`legacy:${c}`) : cl0.clear()
    t.hasActiveClient() || t.clearRpcTimers()
  }
  clientCounts(ts = mn(), ttl = CTL) {
    const o = { tui: 0, gui: 0 }, cl0 = this.clients
    for (const [k, v] of cl0) ts - v.at <= ttl ? o[v.kind]++ : cl0.delete(k)
    return o
  }
  hasActiveClient(ts = mn(), ttl = CTL) { const o = this.clientCounts(ts, ttl); return o.tui + o.gui > 0 }
  clearDiffCache(dk: S, i?: S) { const p = kF(dk, i ?? ""), dc = this.diffCache; for (const k of dc.keys()) (i ? k === p : k.startsWith(p)) && dc.delete(k) }
  async emitRpc(n: S, p: U) { const f = this.rpcReg?.emit; if (!f) return false; try { await f(n, p); return true } catch (e) { this.dg("RPC_DROP", "emit", e); return false } }
  clearRpcTimers() { const r = this.rpcTimers; for (const t of vs(r)) clearTimeout(t); r.clear() }
  own(f: (s: InstanceSlot) => U) { return va(this.instances).find((s) => iF(f(s))) }
  async ensureRpc(d: U, h: any) {
    const t = this, ins = t.instances; t.rd = d; t.rh = h
    if (t.rpcReg && ins.has(t.rpcReg.ownerId)) return false
    if (t.rp) { await t.rp; return false }
    const ow = t.own((s) => s.ctx.rpc?.register); if (!ow) return false
    let a = false
    const run = (async () => {
      try {
        const r = await ow.ctx.rpc!.register!(d, h)
        if (!ins.has(ow.id) || (t.rpcReg && ins.has(t.rpcReg.ownerId))) return void await r?.dispose?.()
        t.rpcReg = { ownerId: ow.id, dispose: r?.dispose?.bind(r), emit: r?.events?.emit?.bind(r.events) }; a = true
      } catch (e) { t.dg("RPC_REG_FAIL", "rpc", e) }
    })()
    t.rp = run; try { await run; return a } finally { t.rp === run && (t.rp = null) }
  }
  sp() { const p = this.pm; this.pm = null; q(() => p?.it?.return?.()) }
  ensureEventPump(h: EventDispatch) {
    const t = this; t.ef = h; if (t.pm && t.instances.has(t.pm.id)) return
    const ow = t.own((s) => s.ctx.event?.subscribe)
    let sb: any; try { sb = ow?.ctx.event?.subscribe?.({ types: [...V2_EVENT_TYPES, "session.idle"] }) } catch (e) { t.dg(PE, "sub", e); return }
    if (!ow || !sb) return
    const st: any = { id: ow.id }; t.pm = st; t.rP(st, sb)
  }
  async rP(st: any, sb: any) {
    const t = this; let it: any
    try {
      it = (await sb)[Symbol.asyncIterator](); if (t.pm !== st) return; st.it = it
      while (t.pm === st) {
        const { value: v, done } = await it.next()
        if (done || t.pm !== st) break; if (!v || typeof v !== "object") continue
        const d = (v.data ?? v.properties ?? v) as R, e = v.id ?? d.eventID
        if (iS(e) || iN(e)) { const k = `${e}`; if (t.ev.has(k)) continue; capSet(t.ev, k, 512) }
        const tp = `${v.type ?? ""}`; if (tp === "session.execution.interrupted" && d.reason === "shutdown") continue
        try { await t.ef?.(tp, d, v) } catch (e) { t.dg(PE, "dispatch", e) }
      }
    } catch (e) { t.dg(PE, "pump", e) } finally { t.pm === st && (t.pm = null); try { await it?.return?.() } catch {} }
  }

  rts(i: S) { const t = this, k = t.sessionOwners.get(i), m = t.runtimes; return [...new Set([k && m.get(k), ...vs(m)])].filter(Boolean) as any[] }
  stO(i: S) { const t = this, b = t.sessions.get(i), k = t.sessionOwners.get(i), st = k ? t.stores.get(k) : undefined; return b && st && !st.closed ? { b, st } : null }
  isCoordinatorParked(s: S): B {
    const t = this
    return q(() => {
      if (!s) return false
      if (t.rts(s).some((r) => r.isCoordinatorParked?.(s))) return true
      const x = t.stO(s)
      return !!(x?.b.role === C0 && x.st.get<any>(
        `${SL}1 FROM swarms s,barriers b WHERE s.id=? AND b.swarm_id=s.id AND s.status='active' AND b.waiter='coordinator' AND b.status='parked'`, x.b.swarmId,
      ))
    }, false)
  }
  hasActiveSwarm(s: S): B { return q(() => !!s && this.sessions.has(s), false) }
  isWorkerSession(s: S): B { const t = this; return q(() => !!s && (t.sessions.get(s)?.role === K0 || t.rts(s).some((r) => !!r.isWorkerSession?.(s))), false) }
  getWorktreePath(s: S): S | null {
    const t = this
    return q(() => { const b: any = s ? t.sessions.get(s) : 0; return (b?.role === K0 && b.worktreePath) || (s && t.rts(s).map((r) => r.getWorktreePath?.(s)).find(Boolean)) || null }, null)
  }
  async haltSession(s: S): Promise<B> {
    if (!s) return false; let ok = false
    try {
      for (const r of this.rts(s)) (await r.haltSession?.(s)) && (ok = true)
      const x = ok ? 0 : this.stO(s)
      if (x) {
        const ts = nw(), i = x.b.swarmId
        ok = x.st.run("UPDATE swarms SET status='paused',pause_reason='halted',paused_at=COALESCE(paused_at,?),updated_at=? WHERE id=? AND status='active'", ts, ts, i).changes > 0
        x.st.run(`UPDATE barriers SET status='cancelled',fired_at=? ${WS} AND ${OP}`, ts, i)
      }
    } catch {}
    return ok
  }

  async diag(sl: InstanceSlot, P = false) {
    const t = this, n0 = nw(), mm = pr.memoryUsage(), { ctx: c, dataDirKey: dk, dataDir: dd, dir } = sl, s = c.session
    const rd = q(() => (t.runtimes.get(dk) as any)?.getDiagSnapshot?.()), lk = await t.probeLocks(dd, dk, P), fg = lk.foreign
    let pW = 0, pR = 0, pL = 0, dv = "none", qc = "none", fk = 0, ix = true, a0 = 0, u0 = 0, o0 = 0, ob = 0, oc = 0
    const dB = zO("db,wal,spools,spool_files"), dC = zO("active,paused,stopped,workers_live,messages,leases,barriers_open"), od: any[] = []
    const aI = Z(), kI = Z(), cR = Z(), tW = Z(), ds = Z(), dp = dbP(dd)
    let st = t.stores.get(dk), tp = 0, ok = !ex(dp) && !st
    if ((!st || st.closed) && ex(dp)) try { st = t.opS(dd, "diagnose"); tp = 1 } catch { qc = "open_error" }
    if (st && !st.closed) {
      try {
        const qa = (q0: S) => st!.all<any>(q0), sc = (x: S, k: S) => `(${SL}COUNT(*)FROM ${x})${k}`, h = cDH(st)
        dv = st.driver; qc = h.quickCheck; fk = h.fkViolations; ix = h.indexesOk; oa(dB, h.bytes)
        for (const r of qa(`${SL}id,status s FROM swarms`)) { kI.add(r.id); r.s in dC && dC[r.s]++; r.s !== ST && aI.add(r.id) }
        oa(dC, st.get<any>(`${SL}${sc("messages", "messages")},${sc("leases", "leases")},${sc(`barriers WHERE ${OP}`, "barriers_open")}`) ?? {})
        for (const { i, n, s: s0, p, m } of qa(`${SL}swarm_id i,name n,state s,worktree_path p,merged_at m FROM workers`)) {
          if (s0 === "killed") continue
          s0 !== ST && dC.workers_live++
          p && (aI.has(i) ? (a0++, tW.add(`${i}/${n}`)) : m == null && (u0++, tW.add(`${i}/${n}`)))
        }
        for (const r of qa(`${SL}ref_name r FROM checkpoints WHERE ref_name IS NOT NULL`)) cR.add(r.r)
        ok = true
        P && !dC.active && !fg.size && (q(() => st!.exec("PRAGMA wal_checkpoint(TRUNCATE)")), oa(dB, cDH(st).bytes), (pL = 1))
      } catch { qc === "none" && (qc = "error") } finally { tp && clS(st, fg.size > 0) }
    }
    const cP0 = P && ok, pd = pj(dd, "posts")
    for (const d of ls(pd)) if (dK(d)) {
      const n = d.name, p = pj(pd, n)
      if (cP0 && !kI.has(n) && !fg.has(n)) { rm(p, true); continue }
      for (const f of ls(p)) f.isFile() && f.name.endsWith(".md") && q(() => { dB.spools += fs.statSync(pj(p, f.name)).size; dB.spool_files++ })
    }
    const wr = worktreesRoot(dd), iW0 = (o: any) => inspectWorktree({ dataDir: dd, ...o }).catch(() => null), okW = (r: any) => !!(r?.branchSha && r.baseSha && !r.aheadCount)
    for (const d of ls(wr)) if (dK(d) && !aI.has(d.name) && !fg.has(d.name)) {
      const di = d.name, wd = pj(wr, di)
      for (const w of ls(wd)) {
        const i = `${di}/${w.name}`; if (!w.isDirectory() || !WNR.test(w.name) || tW.has(i)) continue
        const wp = pj(wd, w.name), rr = infR(wp), bo = rr ? { repoRoot: rr, worktreePath: wp, branch: `ultraswarm/${i}` } : null, r = bo ? await iW0(bo) : null
        if (rr && r?.clean && okW(r)) cP0 && ((await removeWorktree({ ...bo!, dataDir: dd, deleteBranch: true }).catch(() => 0)) as any)?.removed ? pW++ : o0++
        else { ds.add(i); od.length < 16 && od.push({ id: i, dirty_count: r?.dirtyFiles.length || (r?.clean ? 0 : 1), ahead: r?.aheadCount ?? 0 }) }
      }
    }
    if (ex(dir)) {
      const rl: S[] = []
      for (const r of await gRf(dir)) {
        const m = /^refs\/(heads\/ultraswarm|ultraswarm\/ckpt)\/([^/]+)\/(.+)$/.exec(r); if (!m || fg.has(m[2])) continue
        if (m[1][0] === "h") {
          if (kI.has(m[2])) continue
          cP0 && !ds.has(`${m[2]}/${m[3]}`) && okW(await iW0({ repoRoot: dir, branch: `ultraswarm/${m[2]}/${m[3]}` })) ? rl.push(r) : ob++
        } else if (!cR.has(r) && !aI.has(m[2]) && !(kI.has(m[2]) && /^wip-.+-salvage$/.test(m[3]))) cP0 ? rl.push(r) : oc++
      }
      if (rl.length) { pR = await batchDeleteRefs(dir, dd, rl); ob += rl.length - pR }
    }
    const rc = rd?.counters ?? {}, bv = (pr.versions as any).bun
    const report: DoctorReport = {
      v: PV, schema: SCHEMA_VERSION,
      host: {
        runtime: bv ? `bun/${bv}` : `node/${pr.versions.node}`, platform: `${pr.platform}-${pr.arch}`, uptime_s: rn(pr.uptime()),
        mem_mb: { rss: mb(mm.rss), heap_used: mb(mm.heapUsed) },
        v2_caps: { ...oF("create,update,move,interrupt,synthetic,switchModel".split(",").map((k) => [k, iF((s as any)?.[k])])), rpc: iF(c.rpc?.register), events: iF(c.event?.subscribe), models: iF(c.model?.list) } as any,
        coexist: { policies: getSwarmPolicies().length, pump_alive: !!t.pm, watchdog_on: !!t.wd, rpc_bound: !!t.rpcReg, clients: t.clientCounts() },
      },
      db: { driver: dv, quick_check: qc, fk_violations: fk, bytes: dB, counts: dC, indexes_ok: ix },
      locks_and_ui: { pid_locks: lk.records, stale_locks: P ? 0 : lk.stale, foreign_locks: fg.size, ui: { running: false, port: null, clients: 0, url_file: "missing" } },
      worktrees_and_refs: { active_wt: a0, unmerged_stopped_wt: u0, orphan_clean_wt: o0, orphan_dirty_wt: od, orphan_branches: ob, orphan_ckpt_refs: oc },
      breakers: (rd?.breakers ?? []).slice(0, 16).map(({ key, kind, ttl_s, code }: any) => ({
        key: cl(key, /[^\w./*:-]/g, 64), kind: cl(kind, /[^a-z_]/g, 32), ttl_s: mx(0, rn(+ttl_s || 0)), ...(code && { code: cl(code, /[^A-Z0-9_]/g, 24) }),
      })),
      registry: { instances: t.instances.size, sessions: t.sessions.size, callers: t.callers.size, diff_cache: t.diffCache.size, rpc_timers: t.rpcTimers.size, busy: rd?.busy ?? 0 },
      counters: oF(CK.map((k) => [k, t.counters[k] + (rc[k] ?? 0)])) as unknown as DoctorCounters,
      last_errors: [...t.diagRing, ...(rd?.lastErrors ?? [])].filter((e) => !e.code.endsWith("_OK")).map((e) => mD(e.code, e.op, e, n0)).sort((a, b) => (a.age_s ?? 0) - (b.age_s ?? 0)).slice(0, 16),
    }
    return { report, pruned: { locks: P ? lk.stale : 0, wt: pW, refs: pR, wal: pL } }
  }
  diagnose(sl: InstanceSlot): Promise<DoctorReport> { return this.diag(sl).then((r) => r.report) }
  pruneDoctor(sl: InstanceSlot) { return this.diag(sl, true) }
  async writeReport(sl: InstanceSlot) {
    const r = await this.diagnose(sl)
    return { file: wPF(pj(sl.dataDir, "reports", `diag-${nw()}.json`), J.stringify(r)), report: r }
  }

  instanceForDataDir(dk: S) { return l1(vs(this.instances), (s) => s.dataDirKey === dk) }
  getContextForDir(d?: S) {
    const t = this, k = d ? t.ko(d) : "", v = va(t.instances)
    return ((k && (l1(v, (s) => s.dirKey === k) ?? l1(v, (s) => s.projKey === k))) || v.at(-1))?.ctx
  }
  getContextForSession(s: S, fb?: V2Context) {
    const t = this, b = t.sessions.get(s), g = (p?: S | null) => p && t.getContextForDir(p)
    return g(b?.worktreePath) || g(b?.repoRoot) || fb || t.getContextForDir()
  }
  async release(sl: InstanceSlot) {
    const t = this, dk = sl.dataDirKey, i = sl.id, rg = t.rpcReg; if (sl.disposed) return
    sl.disposed = true; t.instances.delete(i)
    t.pm?.id === i && (t.sp(), t.ef && t.ensureEventPump(t.ef))
    if (rg?.ownerId === i) {
      t.rpcReg = null; t.clearRpcTimers(); try { await rg.dispose?.() } catch {}
      t.rd && t.rh && await t.ensureRpc(t.rd, t.rh)
      t.rpcReg || t.dropClient()
    }
    if (!t.instanceForDataDir(dk)) {
      dR(t.runtimes.get(dk)); t.clearDiffCache(dk)
      for (const m of [t.runtimes, t.hy, t.activeDirs, t.lastSwarms]) m.delete(dk)
      for (const [si, o] of t.sessionOwners) o === dk && (t.recovered.delete(t.sessions.get(si)?.swarmId ?? ""), t.unbindSession(si))
      t.lg++; for (const e of va(t.lk)) e.dk === dk && t.releaseSwarmLock(dk, e.id)
      const st = t.stores.get(dk); t.stores.delete(dk)
      st && clS(st, ex(lD(sl.dataDir)) && (await t.probeLocks(sl.dataDir, dk)).foreign.size > 0)
      t.sw()
    }
    t.instances.size || t.closeAll()
  }
  closeAll() {
    const t = this, rg = t.rpcReg
    t.sp(); t.rpcReg = null; rg && q(() => rg.dispose?.()); t.dropClient(); t.clW()
    for (const s of vs(t.instances)) s.disposed = true
    for (const r of vs(t.runtimes)) dR(r)
    t.lg++; for (const e of va(t.lk)) t.releaseSwarmLock(e.dk, e.id)
    for (const st of vs(t.stores)) q(() => st.forceClose())
    for (const v of O.values(t)) (v instanceof Map || v instanceof Set) && v.clear()
    t.diagRing.length = 0; t.ef = t.wf = t.rd = t.rh = t.rp = null
  }
}
export const getRegistry = (): SwarmRegistry => ((globalThis as any)[REGISTRY_SYMBOL] ??= new SwarmRegistry())
export { wPF as writePrivateFile, DBF as DB_FILENAME, CTL as CLIENT_TTL_MS, PV as PLUGIN_VERSION, cP as canonPath, pK as pathKey }
