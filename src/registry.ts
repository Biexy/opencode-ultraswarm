import fs from "node:fs"
import path from "node:path"
import { capSet, openStore, shiftSwarmClock, type SwarmStore } from "./store.ts"
import { REGISTRY_SYMBOL, V2_EVENT_TYPES, type CallerContext, type SessionBinding, type SwarmConfig, type UiHandle, type V2Context, type WorkerDiffStat } from "./types.ts"
import { sweepOrphanWorktrees } from "./worktree.ts"

export const DB_FILENAME = "swarm.db", CLIENT_TTL_MS = 10 * 60_000
const MAX_SEEN = 512, MAX_CANON = 256, NO = "network_offline", CLIENT_KINDS = ["tui", "gui"] as const
const normKey = (c: string): string => (process.platform === "win32" ? c.toLowerCase() : c)
const disposeRt = (rt: unknown): void => { try { (rt as { dispose?: () => void } | undefined)?.dispose?.() } catch {} }
export const canonPath = (p: string): string => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
export const pathKey = (p: string): string => normKey(canonPath(p))
function latestWhere<T>(it: Iterable<T>, pred: (v: T) => boolean): T | undefined { let h: T | undefined; for (const v of it) if (pred(v)) h = v; return h }
export interface InstanceSlot { id: number; dir: string; dirKey: string; dataDir: string; dataDirKey: string; projKey?: string; ctx: V2Context; config: SwarmConfig; disposed: boolean }
export type EventDispatch = (type: string, data: Record<string, unknown>, env: Record<string, unknown>) => Promise<void> | void
type EventIter = AsyncIterator<Record<string, unknown>>
type EventSub = AsyncIterable<Record<string, unknown>> | Promise<AsyncIterable<Record<string, unknown>>>
interface PumpState { ownerId: number; iter?: EventIter }
interface RpcHandle { ownerId: number; dispose?: () => Promise<void> | void; emit?: (name: string, payload: unknown) => Promise<void> | void }

export class SwarmRegistry {
  readonly instances = new Map<number, InstanceSlot>(); readonly stores = new Map<string, SwarmStore>()
  readonly runtimes = new Map<string, unknown>(); readonly uis = new Map<string, UiHandle>()
  readonly sessions = new Map<string, SessionBinding>(); readonly sessionOwners = new Map<string, string>()
  readonly activeDirs = new Map<string, number>(); readonly seenHookEvents = new WeakSet<object>()
  readonly callers = new Map<string, CallerContext>(); readonly stoppedCoords = new Set<string>()
  readonly rpcTimers = new Map<string, ReturnType<typeof setTimeout>>(); readonly recovered = new Set<string>()
  readonly clients: { tui?: number; gui?: number } = {}
  readonly diffCache = new Map<string, { at: number; stats: Record<string, WorkerDiffStat> }>()
  rpcReg: RpcHandle | null = null
  get tuiSeen(): boolean { return this.hasActiveClient() }
  private readonly hydrated = new Set<string>(); private readonly seenEvents = new Set<string>()
  private readonly canonCache = new Map<string, string>()
  private nextId = 1; private pump: PumpState | null = null; private eventHandler: EventDispatch | null = null
  private rpcDef: unknown = null; private rpcHandlers: Record<string, (i: any, c?: any) => Promise<unknown>> | null = null; private rpcPending: Promise<void> | null = null
  private watchdog: ReturnType<typeof setInterval> | null = null; private watchdogFn: ((jumpMs: number) => void | Promise<void>) | null = null; private wdAt = 0
  get pumpOwnerId(): number | null { return this.pump?.ownerId ?? null }
  get hasWatchdog(): boolean { return this.watchdog !== null }
  private canon(p: string): string {
    const a = path.resolve(p), h = this.canonCache.get(a)
    if (h !== undefined) return h
    try {
      const r = fs.realpathSync(a)
      if (this.canonCache.size >= MAX_CANON) this.canonCache.delete(this.canonCache.keys().next().value!)
      this.canonCache.set(a, r); return r
    } catch { return a }
  }
  private keyOf(p: string): string { return normKey(this.canon(p)) }
  register(dir: string, ctx: V2Context, config: SwarmConfig): InstanceSlot {
    const d = this.canon(dir), dd = path.resolve(config.data_dir), pr = ctx.location?.project?.canonical ?? ctx.location?.project?.directory
    const slot: InstanceSlot = { id: this.nextId++, dir: d, dirKey: normKey(d), dataDir: dd, dataDirKey: this.keyOf(dd), projKey: pr ? this.keyOf(pr) : "", ctx, config, disposed: false }
    this.instances.set(slot.id, slot); return slot
  }
  getStore(dataDir: string, key?: string): SwarmStore { const k = key ?? this.keyOf(dataDir); let s = this.stores.get(k); if (!s || s.closed) this.stores.set(k, s = openStore(path.join(dataDir, DB_FILENAME), { dataDir })); return s }
  bindSession(sid: string, b: SessionBinding, dk: string): void { this.sessions.set(sid, b); this.sessionOwners.set(sid, dk) }
  unbindSession(sid: string): void { this.sessions.delete(sid); this.sessionOwners.delete(sid) }
  hydrate(dataDir: string, keyOverride?: string, staleMs = 180_000): number {
    const key = keyOverride ?? this.keyOf(dataDir)
    if (this.hydrated.has(key)) return this.activeDirs.size
    this.hydrated.add(key)
    const liveIds = new Set<string>(); let dbOk = true
    if (this.stores.has(key) || fs.existsSync(path.join(dataDir, DB_FILENAME))) {
      try {
        const st = this.getStore(dataDir, key), ts = Date.now()
        type SwR = { id: string; repo_root: string; coordinator_session_id: string; status: string; seq_head: number; created_at: number; updated_at: number; pause_reason: string | null }
        type WkR = { name: string; session_id: string; worktree_path: string | null; state: string; pause_reason: string | null }
        const swarms = st.all<SwR>("SELECT id,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at,pause_reason FROM swarms WHERE status IN ('active','paused')")
        let active = 0, live = 0
        for (const sw of swarms) {
          const ws = st.all<WkR>("SELECT name,session_id,worktree_path,state,pause_reason FROM workers WHERE swarm_id=? AND state!='killed'", sw.id)
          if (sw.status === "active" && !ws.length && !sw.seq_head && staleMs > 0 && ts - Math.max(sw.created_at, sw.updated_at) >= staleMs) {
            const busy = st.get<{ x: number }>("SELECT EXISTS(SELECT 1 FROM workers WHERE swarm_id=?) OR EXISTS(SELECT 1 FROM barriers WHERE swarm_id=? AND status='open') AS x", sw.id, sw.id)?.x
            if (!busy) { st.run("UPDATE swarms SET status='stopped',updated_at=? WHERE id=?", ts, sw.id); continue }
          }
          const hadW = ws.some((w) => w.state === "working"), gap = sw.status === "active" && (ws.length || sw.seq_head) ? ts - Math.max(sw.created_at, sw.updated_at) : 0
          if (hadW || gap > 60_000) st.tx(() => {
            if (hadW) st.run("UPDATE workers SET state='paused',pause_reason='restarted',dirty=0,wait_since=MAX(wait_since,last_read_seq),updated_at=? WHERE swarm_id=? AND state='working'", ts, sw.id)
            if (Number.isFinite(gap) && gap > 60_000) shiftSwarmClock(st, sw.id, gap, ts)
          })
          if (hadW || sw.pause_reason === NO || ws.some((w) => w.pause_reason === NO)) capSet(this.recovered, sw.id)
          live += 1; liveIds.add(sw.id); if (sw.status === "active") active += 1
          this.bindSession(sw.coordinator_session_id, { swarmId: sw.id, role: "coordinator", name: "coordinator", repoRoot: sw.repo_root, worktreePath: null }, key)
          for (const w of ws) if (w.pause_reason !== "deleted") this.bindSession(w.session_id, { swarmId: sw.id, role: "worker", name: w.name, repoRoot: sw.repo_root, worktreePath: w.worktree_path }, key)
        }
        if (active > 0) this.activeDirs.set(key, active)
        if (live === 0) { this.stores.delete(key); st.forceClose() }
      } catch { dbOk = false }
    }
    if (dbOk && fs.existsSync(path.join(dataDir, "worktrees"))) void sweepOrphanWorktrees(dataDir, (id) => !liveIds.has(id)).catch(() => {})
    this.syncWatchdog(); return this.activeDirs.size
  }
  setDirActiveCount(dk: string, count: number): void { if (count > 0) this.activeDirs.set(dk, count); else this.activeDirs.delete(dk); this.syncWatchdog() }
  setWatchdog(fn: ((jumpMs: number) => void | Promise<void>) | null, ms = 30_000): void { this.watchdogFn = fn; this.syncWatchdog(ms) }
  syncWatchdog(ms = 30_000): void {
    if (this.activeDirs.size > 0 && !this.watchdog && this.watchdogFn) {
      this.wdAt = Date.now()
      this.watchdog = setInterval(() => { const t = Date.now(), j = this.wdAt > 0 && t - this.wdAt > ms * 2 ? t - this.wdAt - ms : 0; this.wdAt = t; void Promise.resolve(this.watchdogFn?.(j)).catch(() => {}) }, ms)
      this.watchdog.unref?.()
    } else if (this.activeDirs.size === 0 && this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; this.wdAt = 0 }
  }
  touchClient(client?: unknown, ts = Date.now()): void { this.clients[client === "gui" ? "gui" : "tui"] = ts }
  dropClient(client?: unknown): void {
    if (client === "tui" || client === "gui") delete this.clients[client]
    else { delete this.clients.tui; delete this.clients.gui }
    if (!this.hasActiveClient()) this.clearRpcTimers()
  }
  hasActiveClient(ts = Date.now(), ttl = CLIENT_TTL_MS): boolean {
    let ok = false
    for (const k of CLIENT_KINDS) {
      const t = this.clients[k]
      if (t !== undefined) { if (ts - t <= ttl) ok = true; else delete this.clients[k] }
    }
    return ok
  }
  clearDiffCache(dk: string): void { for (const k of this.diffCache.keys()) if (k.startsWith(`${dk}\0`)) this.diffCache.delete(k) }
  async emitRpc(name: string, payload: unknown): Promise<boolean> {
    const f = this.rpcReg?.emit; if (!f) return false
    try { await f(name, payload); return true } catch { this.dropClient(); return false }
  }
  clearRpcTimers(): void { for (const t of this.rpcTimers.values()) clearTimeout(t); this.rpcTimers.clear() }
  async ensureRpc(def: unknown, handlers: Record<string, (i: any, c?: any) => Promise<unknown>>): Promise<boolean> {
    this.rpcDef = def; this.rpcHandlers = handlers
    if (this.rpcReg && this.instances.has(this.rpcReg.ownerId)) return false
    if (this.rpcPending) { await this.rpcPending; return false }
    const owner = latestWhere(this.instances.values(), (s) => typeof s.ctx.rpc?.register === "function")
    if (!owner) return false
    let added = false
    const run = (async () => {
      try {
        const r = await owner.ctx.rpc!.register!(def, handlers)
        if (!this.instances.has(owner.id) || (this.rpcReg && this.instances.has(this.rpcReg.ownerId))) { try { await r?.dispose?.() } catch {}; return }
        this.rpcReg = { ownerId: owner.id, dispose: r?.dispose ? () => r.dispose!() : undefined, emit: r?.events?.emit ? (n, p) => r.events!.emit!(n, p) : undefined }
        added = true
      } catch {}
    })()
    this.rpcPending = run; try { await run; return added } finally { if (this.rpcPending === run) this.rpcPending = null }
  }
  private stopPump(): void { const p = this.pump; this.pump = null; try { void p?.iter?.return?.() } catch {} }
  ensureEventPump(handler: EventDispatch): void {
    this.eventHandler = handler
    if (this.pump && this.instances.has(this.pump.ownerId)) return
    const owner = latestWhere(this.instances.values(), (s) => typeof s.ctx.event?.subscribe === "function")
    let sub: EventSub | undefined
    try { sub = owner?.ctx.event?.subscribe?.({ types: V2_EVENT_TYPES }) as EventSub | undefined } catch { return }
    if (!owner || !sub) return
    const state: PumpState = { ownerId: owner.id }; this.pump = state; void this.runPump(state, sub)
  }
  private async runPump(state: PumpState, sub: EventSub): Promise<void> {
    let iter: EventIter | undefined
    try {
      iter = (await sub)[Symbol.asyncIterator](); if (this.pump !== state) return; state.iter = iter
      while (this.pump === state) {
        const { value, done } = await iter.next()
        if (done) break; if (this.pump !== state || !value || typeof value !== "object") continue
        const data = ((value.data ?? value.properties ?? value) as Record<string, unknown>) || {}, eid = value.id ?? data.eventID
        if (typeof eid === "string" || typeof eid === "number") {
          const k = String(eid); if (this.seenEvents.has(k)) continue; capSet(this.seenEvents, k, MAX_SEEN)
        }
        const type = String(value.type ?? "")
        if (type === "session.execution.interrupted" && data.reason === "shutdown") continue
        try { await this.eventHandler?.(type, data, value) } catch {}
      }
    } catch {} finally { if (this.pump === state) this.pump = null; try { await iter?.return?.() } catch {} }
  }
  instanceForDataDir(dk: string): InstanceSlot | undefined { return latestWhere(this.instances.values(), (s) => s.dataDirKey === dk) }
  getContextForDir(dir?: string): V2Context | undefined {
    const key = dir ? this.keyOf(dir) : ""
    const hit = key
      ? latestWhere(this.instances.values(), (s) => s.dirKey === key)
        ?? latestWhere(this.instances.values(), (s) => (s.projKey ?? "") === key)
      : undefined
    return (hit ?? latestWhere(this.instances.values(), () => true))?.ctx
  }
  getContextForSession(sid: string, fb?: V2Context): V2Context | undefined {
    const b = this.sessions.get(sid)
    return (b?.worktreePath && this.getContextForDir(b.worktreePath)) || (b?.repoRoot && this.getContextForDir(b.repoRoot)) || fb || this.getContextForDir()
  }
  async release(slot: InstanceSlot): Promise<void> {
    if (slot.disposed) return
    slot.disposed = true; this.instances.delete(slot.id)
    if (this.pump?.ownerId === slot.id) { this.stopPump(); if (this.eventHandler) this.ensureEventPump(this.eventHandler) }
    if (this.rpcReg?.ownerId === slot.id) {
      const d = this.rpcReg.dispose; this.rpcReg = null; this.clearRpcTimers(); try { await d?.() } catch {}
      if (this.rpcDef && this.rpcHandlers) await this.ensureRpc(this.rpcDef, this.rpcHandlers)
      if (!this.rpcReg) this.dropClient()
    }
    let uiClose: Promise<void> | undefined
    if (!this.instanceForDataDir(slot.dataDirKey)) {
      const ui = this.uis.get(slot.dataDirKey); this.uis.delete(slot.dataDirKey); if (ui) uiClose = Promise.resolve(ui.close()).catch(() => {})
      disposeRt(this.runtimes.get(slot.dataDirKey)); this.clearDiffCache(slot.dataDirKey)
      this.runtimes.delete(slot.dataDirKey); this.hydrated.delete(slot.dataDirKey); this.activeDirs.delete(slot.dataDirKey)
      for (const [sid, dk] of this.sessionOwners) if (dk === slot.dataDirKey) { this.recovered.delete(this.sessions.get(sid)?.swarmId ?? ""); this.unbindSession(sid) }
      const st = this.stores.get(slot.dataDirKey); this.stores.delete(slot.dataDirKey); try { st?.forceClose() } catch {}
      this.syncWatchdog()
    }
    if (this.instances.size === 0) this.closeAll()
    if (uiClose) await uiClose
  }
  closeAll(): void {
    this.stopPump(); this.clearRpcTimers(); if (this.rpcReg) { try { void this.rpcReg.dispose?.() } catch {}; this.rpcReg = null }; this.dropClient()
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; this.wdAt = 0 }
    for (const s of this.instances.values()) s.disposed = true
    for (const ui of this.uis.values()) try { void ui.close() } catch {}
    for (const rt of this.runtimes.values()) disposeRt(rt)
    for (const st of this.stores.values()) try { st.forceClose() } catch {}
    const maps = [this.instances, this.uis, this.runtimes, this.stores, this.sessions, this.sessionOwners, this.activeDirs, this.hydrated, this.seenEvents, this.canonCache, this.callers, this.stoppedCoords, this.recovered, this.diffCache]
    for (const m of maps) m.clear()
    this.eventHandler = null; this.watchdogFn = null; this.rpcDef = null; this.rpcHandlers = null; this.rpcPending = null
  }
}
export const getRegistry = (): SwarmRegistry => { const g = globalThis as Record<symbol, unknown>; return (g[REGISTRY_SYMBOL] as SwarmRegistry | undefined) ?? (g[REGISTRY_SYMBOL] = new SwarmRegistry()) }
