import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { dirname, join as pj, resolve } from "node:path"
import { getSwarmPolicies } from "./policy.ts"
import { WORKER_NAME_RE } from "./security.ts"
import {
  SCHEMA_VERSION, SAFE_ID_RE, capSet, checkDbHealth, chmodSafe, ensurePrivateDir, openStore, shiftSwarmClock,
  type SwarmStore,
} from "./store.ts"
import {
  REGISTRY_SYMBOL, V2_EVENT_TYPES,
  type CallerContext, type DiagCode, type DiagEntry, type DoctorCounters, type DoctorReport, type RegistrySymbolApi,
  type SessionBinding, type SwarmConfig, type UiHandle, type UiSnapshotInput, type V2Context, type WorkerDiffStat,
} from "./types.ts"
import { inspectWorktree, sweepOrphanWorktrees, worktreesRoot } from "./worktree.ts"

type S = string; type N = number; type B = boolean; type U = unknown; type R = Record<S, U>
const DBF = "swarm.db", CTL = 6e5, PV = "0.4.1"
const pr = process, WIN = pr.platform === "win32", NO = "network_offline", rpN = fs.realpathSync.native ?? fs.realpathSync
const ex = fs.existsSync, now = Date.now, rnd = Math.round, mx = Math.max, oF = Object.fromEntries, oa = Object.assign
const M = <K = S, V = any>() => new Map<K, V>(), Z = <T = S>() => new Set<T>()
const iS = (v: U): v is S => typeof v === "string", iN = (v: U): v is N => typeof v === "number", iF = (v: U) => typeof v === "function"
const q = <T>(f: () => T, d?: T): T => { try { return f() } catch { return d as T } }
const E_RE = /^(?:(?:E|ERR_|SQLITE_)[A-Z0-9_]{1,32})$/, O_RE = /^[a-z][a-z0-9_.:-]{0,23}$/, U_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/#token=/
const WS = "WHERE swarm_id=?", OP = "status IN('open','parked')"
const CK = "rpc_drops,send_err,prune_err,pump_err,ckpt_err,sse_bp_drops,git_err".split(",") as (keyof DoctorCounters)[]
const nk = (c: S) => (WIN ? c.toLowerCase() : c), mn = () => performance.now(), dbP = (d: S) => pj(d, DBF)
const h12 = (s: S) => createHash("sha256").update(s).digest("hex").slice(0, 12), dRt = (r: U) => q(() => (r as any)?.dispose?.())
const cP = (p: S): S => q(() => rpN(p)) ?? resolve(p), pK = (p: S): S => nk(cP(p))
const l1 = <T>(it: Iterable<T>, f: (v: T) => B) => { let h: T | undefined; for (const v of it) if (f(v)) h = v; return h }
const put = <V>(m: Map<S, V>, k: S, v: V, n: N) => { m.delete(k); if (m.size >= n) m.delete(m.keys().next().value!); m.set(k, v) }
const ls = (d: S) => q(() => fs.readdirSync(d, { withFileTypes: true }), []), dOk = (e: fs.Dirent) => e.isDirectory() && SAFE_ID_RE.test(e.name)
const rdF = (p: S) => q(() => fs.readFileSync(p, "utf8").trim(), ""), rm = (p: S, r = false) => q(() => fs.rmSync(p, { force: true, recursive: r }))
const tC = (v: U) => (iS(v) ? v.trim().slice(0, 64) : ""), cln = (v: U, r: RegExp, n: N) => String(v ?? "").replace(r, "").slice(0, n)
const ag = (nw: N, t0?: N) => mx(0, rnd((nw - (t0 ?? nw)) / 1e3))
const lD = (dd: S) => pj(dd, "locks"), lM = (dd: S, id: S) => pj(lD(dd), `${id}.json`)
const lE = (dd: S, dk: S, id: S) => {
  if (WIN) return `\\\\.\\pipe\\usw-${h12(dk)}-${id}`
  const p = pj(lD(dd), `${id}.sock`); return Buffer.byteLength(p) <= 96 ? p : pj(tmpdir(), `usw-${h12(dk)}-${id}.sock`)
}
function mkD(code: DiagCode, op: S, x?: any, nw?: N): DiagEntry {
  const o = iS(op) ? op.trim() : "", e: DiagEntry = { code, op: O_RE.test(o) ? o : "op" }
  const c = x?.err?.code, en = x?.errno && E_RE.test(x.errno) ? x.errno : iS(c) && E_RE.test(c) ? c : "", st = x?.status
  if (nw != null) e.age_s = iN(x?.age_s) ? mx(0, rnd(x.age_s)) : ag(nw, x?.ts); else e.ts = now()
  if (x?.swarm_id && SAFE_ID_RE.test(x.swarm_id)) e.swarm_id = x.swarm_id
  if (x?.worker && WORKER_NAME_RE.test(x.worker)) e.worker = x.worker
  if (en) e.errno = en
  if ((st | 0) === st && st >= 100 && st <= 599) e.status = st
  return e
}
const prb = (x: any, ms = 80) =>
  iS(x) && !WIN && !ex(x) ? Promise.resolve(false) : new Promise<B>((res) => {
    let d = 0; const sk = net.connect(x); sk.unref?.()
    const f = (ok: B) => { if (!d) { d = 1; clearTimeout(tm); q(() => sk.destroy()); res(ok) } }
    const tm = setTimeout(() => f(false), ms); tm.unref?.()
    sk.once("connect", () => f(true)).once("error", (e: any) => f(/^E(?:ACCES|PERM)$/.test(e?.code)))
  })
const clS = (st: SwarmStore, f: B) => { try { st.close({ foreignLocks: f }); if (!st.closed) st.forceClose({ foreignLocks: f }) } catch { q(() => st.forceClose()) } }
async function uSt(dd: S, pt?: N): Promise<"ok" | "missing" | "stale"> {
  const f = pj(dd, "ui-url.txt"); if (!ex(f)) return "missing"
  const p = +(U_RE.exec(rdF(f))?.[1] ?? 0)
  return (pt && p === pt) || (p > 0 && p < 65536 && await prb({ host: "127.0.0.1", port: p })) ? "ok" : "stale"
}
const gRf = (cwd: S) => new Promise<S[]>((res) => {
  execFile("git", ["-c", "core.fsmonitor=false", "for-each-ref", "--format=%(refname)", "refs/heads/ultraswarm", "refs/ultraswarm/ckpt"], {
    cwd, timeout: 2e3, windowsHide: true, env: { ...pr.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  }, (e, o) => { const s = e ? "" : `${o || ""}`.trim(); res(s ? s.split(/\r?\n/) : []) })
})

export interface InstanceSlot { id: N; dir: S; dirKey: S; dataDir: S; dataDirKey: S; projKey?: S; ctx: V2Context; config: SwarmConfig; disposed: B }
export type EventDispatch = (t: S, d: R, e: R) => Promise<void> | void
export type RegisteredUiHandle = UiHandle & { clients?: () => N }
export interface ClientEntry { kind: "tui" | "gui"; at: N }
type LE = { s: net.Server; ep: S; mp: S; id: S; dk: S; at: N }

export class SwarmRegistry implements RegistrySymbolApi {
  instances = M<N, InstanceSlot>(); stores = M<S, SwarmStore>(); runtimes = M(); uis = M<S, RegisteredUiHandle>()
  sessions = M<S, SessionBinding>(); sessionOwners = M<S, S>(); activeDirs = M<S, N>(); seenHookEvents = new WeakSet<object>()
  callers = M<S, CallerContext>(); stoppedCoords = Z(); rpcTimers = M<S, any>(); recovered = Z()
  clients = M<S, ClientEntry>(); lastSwarms = M<S, UiSnapshotInput>(); diffCache = M<S, { at: N; stats: Record<S, WorkerDiffStat> }>()
  counters = oF(CK.map((k) => [k, 0])) as unknown as DoctorCounters
  diagRing: DiagEntry[] = []
  rpcReg: { ownerId: N; dispose?: () => any; emit?: (n: S, p: U) => any } | null = null
  get tuiSeen() { return this.hasActiveClient() }
  hy = Z(); ev = Z(); cc = M<S, S>(); lk = M<S, LE>(); lp = M<S, Promise<B>>(); lkg = M<S, N>()
  nid = 1; lg = 0; pm: any = null; ef: EventDispatch | null = null; rd: U = null; rh: any = null; rp: any = null
  wd: any = null; wf: ((j: N) => any) | null = null; wa = 0; wb = false
  get pumpOwnerId() { return this.pm?.id ?? null }
  get hasWatchdog() { return this.wd !== null }

  cn(p: S) {
    const a = resolve(p), h = this.cc.get(a); if (h) return h
    const r = q(() => rpN(a)); if (r) put(this.cc, a, r, 256); return r ?? a
  }
  ko(p: S) { return nk(this.cn(p)) }
  dg(c: DiagCode, o: S, err?: U) { this.recordDiag(c, o, err ? { err } : undefined) }
  register(dir: S, ctx: V2Context, config: SwarmConfig): InstanceSlot {
    const d = this.cn(dir), dd = resolve(config.data_dir), p0 = ctx.location?.project?.canonical ?? ctx.location?.project?.directory
    const s: InstanceSlot = { id: this.nid++, dir: d, dirKey: nk(d), dataDir: dd, dataDirKey: this.ko(dd), projKey: p0 ? this.ko(p0) : "", ctx, config, disposed: false }
    this.instances.set(s.id, s); return s
  }
  opS(dd: S, op: S) { return openStore(dbP(dd), { dataDir: dd, onCorrupt: () => this.dg("DB_OPEN_CORRUPT", op) }) }
  getStore(dd: S, k = this.ko(dd)) { let s = this.stores.get(k); if (!s || s.closed) this.stores.set(k, s = this.opS(dd, "open")); return s }
  bindSession(sid: S, b: SessionBinding, dk: S) { this.sessions.set(sid, b); this.sessionOwners.set(sid, dk) }
  unbindSession(sid: S) { this.sessions.delete(sid); this.sessionOwners.delete(sid) }

  recordDiag(code: DiagCode, op: S, x?: any) {
    if (this.diagRing.length >= 32) this.diagRing.shift(); this.diagRing.push(mkD(code, op, x))
    const l = code.toLowerCase(), k = CK.find((c) => c === l || c === `${l}s`); if (k) this.counters[k]++
  }
  setLastSwarm(dk: S, snap: UiSnapshotInput) { put(this.lastSwarms, dk, snap, 16) }
  getLastSwarmForSession(sid: S) {
    for (const s of this.lastSwarms.values()) if (sid && (s.swarm?.coordinatorSessionId === sid || s.workers.some((w) => w.sessionId === sid))) return s
    return null
  }

  async acquireSwarmLock(dd: S, dk: S, id: S) {
    if (!SAFE_ID_RE.test(id)) return false
    const t = this, k = `${dk}\0${id}`, g = t.lg, kg = t.lkg.get(k) ?? 0; if (t.lk.has(k)) return true
    const pd = t.lp.get(k); if (pd) return pd
    const p = (async () => {
      const ep = lE(dd, dk, id), mp = lM(dd, id); ensurePrivateDir(dirname(mp))
      if (!WIN && ex(ep)) { if (await prb(ep) || t.lg !== g || (t.lkg.get(k) ?? 0) !== kg) return false; rm(ep) }
      const s = net.createServer((c) => c.destroy()); s.unref()
      const ok = await new Promise<B>((res) => {
        const f = (v: B) => { s.removeAllListeners(); if (!v) q(() => s.close()); res(v) }
        s.once("error", () => f(false)).once("listening", () => f(true)); try { s.listen(ep) } catch { f(false) }
      })
      if (!ok || t.lg !== g || (t.lkg.get(k) ?? 0) !== kg) { if (ok) { q(() => s.close()); if (!WIN) rm(ep) }; return false }
      const at = now()
      q(() => { fs.writeFileSync(mp, JSON.stringify({ pid: pr.pid, swarmId: id, startedAt: at }), { mode: 0o600 }); chmodSafe(mp, 0o600) })
      t.lk.set(k, { s, ep, mp, id, dk, at }); return true
    })().finally(() => { if (t.lp.get(k) === p) t.lp.delete(k) })
    t.lp.set(k, p); return p
  }
  releaseSwarmLock(dk: S, id: S) {
    const k = `${dk}\0${id}`; put(this.lkg, k, (this.lkg.get(k) ?? 0) + 1, 256); this.lp.delete(k)
    const e = this.lk.get(k); if (!e) return
    this.lk.delete(k); q(() => e.s.close()); rm(e.mp); if (!WIN) rm(e.ep)
  }
  async probeLocks(dd: S, dk: S, swp = false) {
    const t = this, fg = Z(), ld = lD(dd), mt = M<S, [N?, N?]>(), records: any[] = []; let stale = 0
    for (const e of t.lk.values()) if (e.dk === dk) mt.set(e.id, [pr.pid, e.at])
    for (const f of ls(ld)) {
      const m = (f.isFile() || f.isSocket()) && /^([\w-]{1,64})\.(json|sock)$/.exec(f.name); if (!m) continue
      const id = m[1], cur = mt.get(id); if (!cur) mt.set(id, [])
      if (m[2][0] === "j" && !cur?.[0]) q(() => { const j = JSON.parse(rdF(pj(ld, f.name))); mt.set(id, [iN(j.pid) ? j.pid : 0, iN(j.startedAt) ? j.startedAt : 0]) })
    }
    const nw = now()
    await Promise.all([...mt].map(async ([id, m]) => {
      const own = t.lk.has(`${dk}\0${id}`), ep = lE(dd, dk, id), alive = own || await prb(ep)
      records.push({ swarm_id: id, pid_self: own || m[0] === pr.pid, alive, age_s: m[1] ? ag(nw, m[1]) : 0 })
      if (alive) { if (!own) fg.add(id) } else { stale++; if (swp) { rm(lM(dd, id)); if (!WIN) rm(ep) } }
    }))
    return { foreign: fg, stale, records }
  }

  async hydrateAsync(dd: S, k = this.ko(dd), sm = 18e4) {
    const t = this; if (t.hy.has(k)) return t.activeDirs.size
    const l = ex(lD(dd)) ? await t.probeLocks(dd, k, true) : null
    if (l?.stale) t.dg("LOCK_STALE", "hydrate")
    if (l?.foreign.size) t.dg("LOCK_FOREIGN_PID", "hydrate")
    if (!t.uis.has(k) && await uSt(dd) === "stale") rm(pj(dd, "ui-url.txt"))
    return t.hydrate(dd, k, sm, l?.foreign)
  }

  hydrate(dd: S, k = this.ko(dd), sm = 18e4, fg: ReadonlySet<S> = Z()) {
    const t = this, ad = t.activeDirs; if (t.hy.has(k)) return ad.size
    t.hy.add(k)
    const lv = Z(), kn = Z(); let ok = true
    if (t.stores.has(k) || ex(dbP(dd))) {
      try {
        const st = t.getStore(dd, k), ts = now()
        for (const r of st.all<any>("SELECT id FROM swarms")) kn.add(r.id)
        let act = 0, n = 0
        for (const sw of st.all<any>("SELECT * FROM swarms WHERE status!='stopped'")) {
          const id = sw.id, actW = sw.status === "active"
          if (fg.has(id)) { lv.add(id); continue }
          const ws = st.all<any>(`SELECT * FROM workers ${WS} AND state!='killed'`, id), age = ts - mx(sw.created_at, sw.updated_at)
          if (actW && !ws.length && !sw.seq_head && sm > 0 && age >= sm && !st.get<any>(
            `SELECT 1 FROM workers ${WS} UNION ALL SELECT 1 FROM barriers ${WS} AND ${OP} LIMIT 1`, id, id,
          )) { st.run("UPDATE swarms SET status='stopped',updated_at=? WHERE id=?", ts, id); continue }
          const hw = ws.some((w: any) => w.state === "working"), g = actW && (ws.length || sw.seq_head) ? age : 0
          if (hw || g > 6e4) st.tx(() => {
            if (hw) st.run(`UPDATE workers SET state='paused',pause_reason='restarted',dirty=0,wait_since=MAX(wait_since,last_read_seq),updated_at=? ${WS} AND state='working'`, ts, id)
            if (g > 6e4 && g < 1e13) shiftSwarmClock(st, id, g, ts)
          })
          if (hw || sw.pause_reason === NO || ws.some((w: any) => w.pause_reason === NO)) capSet(t.recovered, id)
          n++; lv.add(id); if (actW) act++
          void t.acquireSwarmLock(dd, k, id).catch(() => {})
          const bnd = (s: S, role: any, name: S, worktreePath: S | null = null) => t.bindSession(s, { swarmId: id, role, name, repoRoot: sw.repo_root, worktreePath }, k)
          bnd(sw.coordinator_session_id, "coordinator", "coordinator")
          for (const w of ws) if (w.pause_reason !== "deleted") bnd(w.session_id, "worker", w.name, w.worktree_path)
        }
        if (act > 0) ad.set(k, act)
        if (!n) { t.stores.delete(k); clS(st, fg.size > 0) }
      } catch (err) { ok = false; t.dg("DB_OPEN_CORRUPT", "hydrate", err) }
    }
    if (ok) {
      const pd = pj(dd, "posts")
      for (const e of ls(pd)) if (dOk(e) && !kn.has(e.name) && !fg.has(e.name)) rm(pj(pd, e.name), true)
      if (ex(worktreesRoot(dd))) void sweepOrphanWorktrees(dd, (id) => !lv.has(id) && !fg.has(id)).catch(() => {})
    }
    t.syncWatchdog(); return ad.size
  }

  clW() { if (this.wd) { clearInterval(this.wd); this.wd = null; this.wa = 0; this.wb = false } }
  setDirActiveCount(dk: S, n: N) { n > 0 ? this.activeDirs.set(dk, n) : this.activeDirs.delete(dk); this.syncWatchdog() }
  setWatchdog(fn: ((j: N) => any) | null, ms = 3e4) { this.wf = fn; this.syncWatchdog(ms) }
  syncWatchdog(ms = 3e4) {
    const t = this
    if (t.activeDirs.size > 0 && !t.wd && t.wf) {
      t.wa = now()
      t.wd = setInterval(() => {
        if (t.wb) return
        const n = now(), j = t.wa && n - t.wa > ms * 2 ? n - t.wa - ms : 0; t.wa = n; t.wb = true
        return Promise.resolve(t.wf?.(j)).catch((err) => t.dg("WATCHDOG_ERR", "watchdog", err)).finally(() => { t.wb = false })
      }, ms)
      t.wd.unref?.()
    } else if (!t.activeDirs.size) t.clW()
  }

  touchClient(c?: U, ci?: U, ta?: N) {
    const k = c === "gui" ? "gui" : "tui", ts = iN(ci) ? ci : (ta ?? mn())
    if (this.clients.size >= 32) this.clientCounts(ts)
    put(this.clients, tC(ci) || `legacy:${k}`, { kind: k, at: ts }, 32)
  }
  dropClient(c?: U, ci?: U) {
    const id = tC(ci), cl = this.clients
    id ? cl.delete(id) : c === "tui" || c === "gui" ? cl.delete(`legacy:${c}`) : cl.clear()
    if (!this.hasActiveClient()) this.clearRpcTimers()
  }
  clientCounts(ts = mn(), ttl = CTL) {
    const o = { tui: 0, gui: 0 }
    for (const [k, v] of this.clients) ts - v.at <= ttl ? o[v.kind]++ : this.clients.delete(k)
    return o
  }
  hasActiveClient(ts = mn(), ttl = CTL) { const o = this.clientCounts(ts, ttl); return o.tui + o.gui > 0 }
  clearDiffCache(dk: S, id?: S) { const p = `${dk}\0${id ?? ""}`; for (const k of this.diffCache.keys()) if (id ? k === p : k.startsWith(p)) this.diffCache.delete(k) }
  async emitRpc(n: S, p: U) { const f = this.rpcReg?.emit; if (!f) return false; try { await f(n, p); return true } catch (err) { this.dg("RPC_DROP", "emit", err); return false } }
  clearRpcTimers() { for (const t of this.rpcTimers.values()) clearTimeout(t); this.rpcTimers.clear() }
  own(f: (s: InstanceSlot) => U) { return [...this.instances.values()].find((s) => iF(f(s))) }
  async ensureRpc(def: U, h: any) {
    const t = this, ins = t.instances; t.rd = def; t.rh = h
    if (t.rpcReg && ins.has(t.rpcReg.ownerId)) return false
    if (t.rp) { await t.rp; return false }
    const ow = t.own((s) => s.ctx.rpc?.register); if (!ow) return false
    let add = false
    const run = (async () => {
      try {
        const r = await ow.ctx.rpc!.register!(def, h)
        if (!ins.has(ow.id) || (t.rpcReg && ins.has(t.rpcReg.ownerId))) return void await r?.dispose?.()
        t.rpcReg = { ownerId: ow.id, dispose: r?.dispose?.bind(r), emit: r?.events?.emit?.bind(r.events) }
        add = true
      } catch (err) { t.dg("RPC_REG_FAIL", "rpc", err) }
    })()
    t.rp = run; try { await run; return add } finally { if (t.rp === run) t.rp = null }
  }
  sp() { const p = this.pm; this.pm = null; q(() => { void p?.it?.return?.() }) }
  ensureEventPump(h: EventDispatch) {
    const t = this; t.ef = h; if (t.pm && t.instances.has(t.pm.id)) return
    const ow = t.own((s) => s.ctx.event?.subscribe)
    let sub: any; try { sub = ow?.ctx.event?.subscribe?.({ types: [...V2_EVENT_TYPES, "session.idle"] }) } catch (err) { t.dg("PUMP_ERR", "sub", err); return }
    if (!ow || !sub) return
    const st: any = { id: ow.id }; t.pm = st; void t.rP(st, sub)
  }
  async rP(st: any, sub: any) {
    const t = this; let it: any
    try {
      it = (await sub)[Symbol.asyncIterator](); if (t.pm !== st) return; st.it = it
      while (t.pm === st) {
        const { value: v, done } = await it.next()
        if (done || t.pm !== st) break; if (!v || typeof v !== "object") continue
        const d = (v.data ?? v.properties ?? v) as R, ei = v.id ?? d.eventID
        if (iS(ei) || iN(ei)) { const k = String(ei); if (t.ev.has(k)) continue; capSet(t.ev, k, 512) }
        const tp = String(v.type ?? ""); if (tp === "session.execution.interrupted" && d.reason === "shutdown") continue
        try { await t.ef?.(tp, d, v) } catch (err) { t.dg("PUMP_ERR", "dispatch", err) }
      }
    } catch (err) { t.dg("PUMP_ERR", "pump", err) } finally { if (t.pm === st) t.pm = null; try { await it?.return?.() } catch {} }
  }

  rts(id: S) { const k = this.sessionOwners.get(id); return [...new Set([k && this.runtimes.get(k), ...this.runtimes.values()])].filter(Boolean) as any[] }
  stO(id: S) { const b = this.sessions.get(id), k = this.sessionOwners.get(id), st = k ? this.stores.get(k) : undefined; return b && st && !st.closed ? { b, st } : null }
  isCoordinatorParked(s: S): B {
    return q(() => {
      if (!s) return false
      if (this.rts(s).some((r) => r.isCoordinatorParked?.(s))) return true
      const x = this.stO(s)
      return !!(x?.b.role === "coordinator" && x.st.get<any>(
        "SELECT 1 FROM swarms s,barriers b WHERE s.id=? AND b.swarm_id=s.id AND s.status='active' AND b.waiter='coordinator' AND b.status='parked'", x.b.swarmId,
      ))
    }, false)
  }
  hasActiveSwarm(s: S): B { return q(() => !!s && this.sessions.has(s), false) }
  isWorkerSession(s: S): B { return q(() => !!s && (this.sessions.get(s)?.role === "worker" || this.rts(s).some((r) => !!r.isWorkerSession?.(s))), false) }
  getWorktreePath(s: S): S | null {
    return q(() => { const b = s ? this.sessions.get(s) : 0; return (b && b.role === "worker" && b.worktreePath) || (s && this.rts(s).map((r) => r.getWorktreePath?.(s)).find(Boolean)) || null }, null)
  }
  async haltSession(sid: S): Promise<B> {
    if (!sid) return false; let ok = false
    try {
      for (const r of this.rts(sid)) if (await r.haltSession?.(sid)) ok = true
      const x = !ok ? this.stO(sid) : null
      if (x) {
        const ts = now()
        ok = x.st.run("UPDATE swarms SET status='paused',pause_reason='halted',paused_at=COALESCE(paused_at,?),updated_at=? WHERE id=? AND status='active'", ts, ts, x.b.swarmId).changes > 0
        x.st.run(`UPDATE barriers SET status='cancelled',fired_at=? ${WS} AND ${OP}`, ts, x.b.swarmId)
      }
    } catch {}
    return ok
  }

  async diagnose(sl: InstanceSlot): Promise<DoctorReport> {
    const t = this, nw = now(), mm = pr.memoryUsage(), { ctx: c, dataDirKey: dk, dataDir: dd, dir } = sl, s = c.session
    const rd = q(() => (t.runtimes.get(dk) as any)?.getDiagSnapshot?.()), lk = await t.probeLocks(dd, dk, false), fg = lk.foreign
    const dB = { db: 0, wal: 0, spools: 0, spool_files: 0 }, dC = { active: 0, paused: 0, stopped: 0, workers_live: 0, messages: 0, leases: 0, barriers_open: 0 }
    const db = { driver: "none", quick_check: "none", fk_violations: 0, bytes: dB, counts: dC, indexes_ok: true }
    const oD: any[] = [], wt = { active_wt: 0, unmerged_stopped_wt: 0, orphan_clean_wt: 0, orphan_dirty_wt: oD, orphan_branches: 0, orphan_ckpt_refs: 0 }
    const pd = pj(dd, "posts")
    for (const d of ls(pd)) if (dOk(d)) {
      const p = pj(pd, d.name)
      for (const f of ls(p)) if (f.isFile() && f.name.endsWith(".md")) q(() => { dB.spools += fs.statSync(pj(p, f.name)).size; dB.spool_files++ })
    }
    const [aI, kI, cR, tW] = [0, 1, 2, 3].map(() => Z()), dp = dbP(dd)
    let st = t.stores.get(dk), tmp = 0
    if ((!st || st.closed) && ex(dp)) { try { st = t.opS(dd, "diagnose"); tmp = 1 } catch { db.quick_check = "open_error" } }
    if (st && !st.closed) {
      try {
        db.driver = st.driver; const h = checkDbHealth(st); db.quick_check = h.quickCheck; db.fk_violations = h.fkViolations; db.indexes_ok = h.indexesOk; oa(dB, h.bytes)
        for (const r of st.all<any>("SELECT id,status s FROM swarms")) { kI.add(r.id); if (r.s in dC) (dC as any)[r.s]++; if (r.s !== "stopped") aI.add(r.id) }
        oa(dC, st.get<any>(
          `SELECT(SELECT COUNT(*)FROM workers WHERE state NOT IN('stopped','killed'))workers_live,(SELECT COUNT(*)FROM messages)messages,(SELECT COUNT(*)FROM leases)leases,(SELECT COUNT(*)FROM barriers WHERE ${OP})barriers_open`,
        ) ?? {})
        for (const { i, n, m } of st.all<any>("SELECT swarm_id i,name n,merged_at m FROM workers WHERE worktree_path IS NOT NULL AND state!='killed'")) {
          const a = aI.has(i); if (a || m == null) { a ? wt.active_wt++ : wt.unmerged_stopped_wt++; tW.add(`${i}/${n}`) }
        }
        for (const r of st.all<any>("SELECT ref_name r FROM checkpoints WHERE ref_name IS NOT NULL")) cR.add(r.r)
      } catch { if (db.quick_check === "none") db.quick_check = "error" } finally { if (tmp) clS(st, fg.size > 0) }
    }
    const ui = t.uis.get(dk), us = await uSt(dd, ui?.port), wr = worktreesRoot(dd)
    for (const d of ls(wr)) if (dOk(d) && !aI.has(d.name) && !fg.has(d.name)) {
      const di = d.name, wd = pj(wr, di)
      for (const w of ls(wd)) {
        const id = `${di}/${w.name}`; if (!w.isDirectory() || !WORKER_NAME_RE.test(w.name) || tW.has(id)) continue
        const r = await inspectWorktree({ repoRoot: dir, dataDir: dd, worktreePath: pj(wd, w.name), branch: `ultraswarm/${id}` }).catch(() => null)
        if (r?.clean && !r.aheadCount) wt.orphan_clean_wt++; else if (oD.length < 16) oD.push({ id, dirty_count: r ? r.dirtyFiles.length || (r.clean ? 0 : 1) : 1, ahead: r?.aheadCount ?? 0 })
      }
    }
    if (ex(dir)) for (const r of await gRf(dir)) {
      const m = /^refs\/(heads\/ultraswarm|ultraswarm\/ckpt)\/([^/]+)\//.exec(r); if (!m || fg.has(m[2])) continue
      if (m[1][0] === "h") { if (!kI.has(m[2])) wt.orphan_branches++ } else if (!cR.has(r) && !aI.has(m[2])) wt.orphan_ckpt_refs++
    }
    const rc = rd?.counters ?? {}, bv = (pr.versions as any).bun
    return {
      v: PV, schema: SCHEMA_VERSION,
      host: {
        runtime: bv ? `bun/${bv}` : `node/${pr.versions.node}`, platform: `${pr.platform}-${pr.arch}`, uptime_s: rnd(pr.uptime()),
        mem_mb: { rss: rnd(mm.rss / (1 << 20)), heap_used: rnd(mm.heapUsed / (1 << 20)) },
        v2_caps: {
          ...oF("create,update,move,interrupt,synthetic,switchModel".split(",").map((k) => [k, iF((s as any)?.[k])])),
          rpc: iF(c.rpc?.register), events: iF(c.event?.subscribe), models: iF(c.model?.list),
        } as any,
        coexist: { policies: getSwarmPolicies().length, pump_alive: !!t.pm, watchdog_on: !!t.wd, rpc_bound: !!t.rpcReg, clients: t.clientCounts() },
      },
      db,
      locks_and_ui: { pid_locks: lk.records, stale_locks: lk.stale, foreign_locks: fg.size, ui: { running: !!ui, port: ui?.port ?? null, clients: ui?.clients?.() ?? 0, url_file: us } },
      worktrees_and_refs: wt,
      breakers: (rd?.breakers ?? []).slice(0, 16).map((b: any) => ({
        key: cln(b.key, /[^\w./*:-]/g, 64), kind: cln(b.kind, /[^a-z_]/g, 32),
        ttl_s: mx(0, rnd(+b.ttl_s || 0)), ...(b.code && { code: cln(b.code, /[^A-Z0-9_]/g, 24) }),
      })),
      registry: { instances: t.instances.size, sessions: t.sessions.size, callers: t.callers.size, diff_cache: t.diffCache.size, rpc_timers: t.rpcTimers.size, busy: rd?.busy ?? 0 },
      counters: oF(CK.map((k) => [k, t.counters[k] + (rc[k] ?? 0)])) as unknown as DoctorCounters,
      last_errors: [...t.diagRing, ...(rd?.lastErrors ?? [])].map((e) => mkD(e.code, e.op, e, nw)).sort((a, b) => (a.age_s ?? 0) - (b.age_s ?? 0)).slice(0, 16),
    }
  }

  instanceForDataDir(dk: S) { return l1(this.instances.values(), (s) => s.dataDirKey === dk) }
  getContextForDir(d?: S) {
    const k = d ? this.ko(d) : "", v = [...this.instances.values()]
    return ((k && (l1(v, (s) => s.dirKey === k) ?? l1(v, (s) => s.projKey === k))) || v[v.length - 1])?.ctx
  }
  getContextForSession(sid: S, fb?: V2Context) {
    const b = this.sessions.get(sid), g = (p?: S | null) => p && this.getContextForDir(p)
    return g(b?.worktreePath) || g(b?.repoRoot) || fb || this.getContextForDir()
  }
  async release(sl: InstanceSlot) {
    const t = this, dk = sl.dataDirKey; if (sl.disposed) return
    sl.disposed = true; t.instances.delete(sl.id)
    if (t.pm?.id === sl.id) { t.sp(); if (t.ef) t.ensureEventPump(t.ef) }
    const rg = t.rpcReg
    if (rg?.ownerId === sl.id) {
      t.rpcReg = null; t.clearRpcTimers(); try { await rg.dispose?.() } catch {}
      if (t.rd && t.rh) await t.ensureRpc(t.rd, t.rh)
      if (!t.rpcReg) t.dropClient()
    }
    let uc: Promise<void> | undefined
    if (!t.instanceForDataDir(dk)) {
      const ui = t.uis.get(dk); t.uis.delete(dk); if (ui) uc = Promise.resolve(ui.close()).catch(() => {})
      dRt(t.runtimes.get(dk)); t.clearDiffCache(dk)
      for (const m of [t.runtimes, t.hy, t.activeDirs, t.lastSwarms]) m.delete(dk)
      for (const [sid, o] of t.sessionOwners) if (o === dk) { t.recovered.delete(t.sessions.get(sid)?.swarmId ?? ""); t.unbindSession(sid) }
      t.lg++; for (const e of [...t.lk.values()]) if (e.dk === dk) t.releaseSwarmLock(dk, e.id)
      const st = t.stores.get(dk); t.stores.delete(dk)
      if (st) clS(st, ex(lD(sl.dataDir)) ? (await t.probeLocks(sl.dataDir, dk, false)).foreign.size > 0 : false)
      t.syncWatchdog()
    }
    if (!t.instances.size) t.closeAll()
    if (uc) await uc
  }
  closeAll() {
    const t = this, rg = t.rpcReg
    t.sp(); t.clearRpcTimers(); t.rpcReg = null; if (rg) q(() => { void rg.dispose?.() }); t.dropClient(); t.clW()
    for (const s of t.instances.values()) s.disposed = true
    for (const u of t.uis.values()) q(() => { void u.close() })
    for (const r of t.runtimes.values()) dRt(r)
    t.lg++; for (const e of [...t.lk.values()]) t.releaseSwarmLock(e.dk, e.id)
    for (const st of t.stores.values()) q(() => st.forceClose())
    for (const v of Object.values(t)) if (v instanceof Map || v instanceof Set) v.clear()
    t.diagRing.length = 0; t.ef = t.wf = t.rd = t.rh = t.rp = null
  }
}
export const getRegistry = (): SwarmRegistry => ((globalThis as any)[REGISTRY_SYMBOL] ??= new SwarmRegistry())
export { DBF as DB_FILENAME, CTL as CLIENT_TTL_MS, PV as PLUGIN_VERSION, cP as canonPath, pK as pathKey }
