// @ts-ignore host-provided by OpenCode TUI runtime
import { createElement, insert, setProp } from "@opentui/solid"
// @ts-ignore host-provided by OpenCode TUI runtime
import { createSignal } from "solid-js"
import { SWARM_RPC, type RpcChanged, type RpcSnapshot, type RpcToast } from "./rpc.ts"

type P = Record<string, unknown>
type SM = Map<string, RpcSnapshot | null>
const CAP = 64, F_CAP = 128, BG = "backgroundColor"
const FIX: P = { flexShrink: 0 }, H: P = { flexDirection: "row", ...FIX }, SHR: P = { flexShrink: 1, minWidth: 0, truncate: true }, FLEX: P = { flexGrow: 1, ...SHR }
const ROW: P = { flexDirection: "row", gap: 1, minWidth: 0 }, P1: P = { paddingLeft: 1 }
const PTAG: Record<string, string> = { billing_exhausted: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst" }
const GL: Record<string, string> = { working: "●", waiting: "○", paused: "⏸" }
const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
const short = (m: string | null) => (m || "default").replace(/^.*\//, "").replace(/[-:](?:free|latest|preview)$/i, "").replace("deepseek-", "ds-").replace("claude-", "cl-").replace("gemini-", "gm-")
const isLeft = (e?: any) => e?.button === undefined || e.button === 0
const safe = (f: () => unknown) => { try { Promise.resolve(f()).catch(() => {}) } catch {} }
const inBox = (r: any, e: any) => r.screenX != null && e?.x != null && e.y != null && e.x >= r.screenX && e.x < r.screenX + r.width && e.y >= r.screenY && e.y < r.screenY + r.height
const el = (tag: string, p: P, ...kids: unknown[]) => {
  const n = createElement(tag)
  for (const [k, v] of Object.entries(p)) if (v !== undefined) setProp(n, k, v)
  for (const c of kids) if (c) insert(n, c)
  return n
}
const row = (p: P, ...k: unknown[]) => el("box", { ...ROW, ...p }, ...k)
const txt = (s: string, fg?: unknown, p?: P) => el("text", { fg, wrapMode: "none", ...p }, s)

export async function setup(ctx: any): Promise<() => Promise<void>> {
  if (!ctx?.ui?.slot || !ctx?.client?.rpc) return async () => {}
  let rpc: any
  try { rpc = ctx.client.rpc(SWARM_RPC) } catch { return async () => {} }
  if (!rpc) return async () => {}

  const [snaps, setSnaps] = createSignal<SM>(new Map())
  const [fbOpen, setFbOpen] = createSignal(true)
  const fetched = new Set<string>(), inFlight = new Set<string>(), offs: Array<() => void> = []
  let disposed = false, activeSid = "", gen = 0
  const loc = () => { const d = ctx.location?.directory ?? ctx.client?.directory; return d ? { location: { directory: d } } : undefined }
  const ping = () => safe(() => rpc.ping?.({}, loc()))
  const mark = (s: string) => { if (!fetched.has(s) && fetched.size >= F_CAP) fetched.delete(fetched.values().next().value!); fetched.add(s) }
  const put = (m: SM, k: string, v: RpcSnapshot | null) => { if (!m.has(k) && m.size >= CAP) m.delete(m.keys().next().value!); m.set(k, v) }
  const setSnap = (sid: string, snap: RpcSnapshot | null) => {
    const m = new Map(snaps())
    put(m, sid, snap)
    if (snap) {
      put(m, snap.swarm.coordinatorSessionId, snap)
      for (const w of snap.workers) if (w.sessionId) put(m, w.sessionId, snap)
    }
    setSnaps(m)
  }
  const ensure = (sid: string) => {
    if (disposed || !sid || fetched.has(sid) || inFlight.has(sid) || typeof rpc.snapshot !== "function") return
    const g = gen
    inFlight.add(sid)
    Promise.resolve(rpc.snapshot({ sessionID: sid }, loc()))
      .then((s) => { if (disposed || g !== gen) return; mark(sid); setSnap(sid, (s ?? null) as RpcSnapshot | null) })
      .catch(() => {}).finally(() => { if (g === gen) inFlight.delete(sid) })
  }
  const resync = () => { gen++; fetched.clear(); inFlight.clear(); ping(); if (activeSid) ensure(activeSid) }
  const nav = (sessionID: string) => (e?: any) => {
    if (isLeft(e) && !ctx.renderer?.getSelection?.()?.getSelectedText?.()) ctx.ui?.router?.navigate?.({ type: "session", sessionID })
  }
  const bind = (src: any, ev: string, fn: (raw?: any) => void) => {
    try { const o = src?.on?.(ev, (r: any) => { if (!disposed) fn(r) }); if (typeof o === "function") offs.push(o) } catch {}
  }
  ping()
  bind(rpc.events, "toast", (raw) => {
    const t = (raw?.data ?? raw) as RpcToast | undefined
    const m = t?.message
    if (m) ctx.ui?.toast?.show?.({ title: t.title ?? "Swarm", message: m, variant: t.variant ?? "info", ...(t.sessionID ? { sessionID: t.sessionID } : {}), ...(/\n|#token=/.test(m) ? { duration: 12000 } : {}) })
  })
  bind(rpc.events, "changed", (raw) => {
    const c = (raw?.data ?? raw) as RpcChanged | undefined
    if (c?.sessionID === "*") resync()
    else if (c?.sessionID) { mark(c.sessionID); setSnap(c.sessionID, c.snapshot ?? null) }
  })
  bind(ctx.data, "server.connected", resync)
  bind(ctx.data, "global.disposed", () => fetched.clear())

  const offSlot = ctx.ui.slot({
    append: "sidebar.content",
    render: (props: { sessionID?: string | (() => string | undefined) }) => {
      let isOpen = fbOpen, toggle = () => setFbOpen((v) => !v)
      try {
        const st = ctx.storage?.store?.("view", { initial: { open: true } })
        if (st?.[0] && typeof st[1] === "function") {
          isOpen = () => st[0].open !== false
          toggle = () => safe(() => st[1]((m: any) => { m.open = !(m.open ?? true) }))
        }
      } catch {}
      const root = el("box", { flexDirection: "column" })
      insert(root, () => {
        const sid = typeof props?.sessionID === "function" ? props.sessionID() : props?.sessionID
        activeSid = sid ?? ""
        if (!sid) { setProp(root, "visible", false); return null }
        ensure(sid)
        const snap = snaps().get(sid)
        if (!snap || (snap.swarm.status !== "active" && snap.swarm.status !== "paused")) { setProp(root, "visible", false); return null }
        setProp(root, "visible", true)
        const th = ctx.theme, tx = th?.text, fb = tx?.feedback, bg = th?.background, sw = snap.swarm, open = isOpen()
        const sOk = fb?.success?.base, cOk = (ctx.themeMode === "light" && sOk && th?.decrease?.(sOk, 3)) || sOk
        const cW = fb?.warning?.base, cE = fb?.error?.base, cI = fb?.info?.base, cM = tx?.muted, cP = tx?.action?.primary?.base
        const sp = sw.status === "paused" ? PTAG[(sw as any).pauseReason] ?? "" : "", wk = snap.workers.filter((w) => w.state === "working").length
        const hdr = row(
          { onMouseDown: (e?: any) => { if (isLeft(e)) toggle() } },
          txt(open ? "▼" : "▶", tx?.base, FIX), txt("Swarm", tx?.base, { ...FIX, attributes: 1 }),
          txt(`● ${sw.status}${sp ? ` ${sp}` : ""}`, sw.status === "active" ? cOk : cW, FLEX),
          txt(`#${snap.head} · ${wk}/${snap.workers.length}`, cM, FIX),
        )
        if (!open) return hdr
        const csid = sw.coordinatorSessionId, isW = !!csid && sid !== csid
        const sub = isW && row(P1, txt("← coord", cP, { ...FIX, onMouseUp: nav(csid) }), !!sw.title && txt(sw.title, cM, FLEX))
        const mins = Math.max(0, Math.round((Date.now() - sw.createdAt) / 6e4))
        const pct = Math.max(0, sw.maxMinutes > 0 ? (mins / sw.maxMinutes) * 100 : 0, sw.maxTokens > 0 ? (sw.tokensUsed / sw.maxTokens) * 100 : 0)
        const fill = Math.min(5, Math.round(Math.min(100, pct) / 20))
        const bud = row(
          P1, el("box", H, fill && txt("━".repeat(fill), pct >= 100 ? cE : pct >= 80 ? cW : cI), fill < 5 && txt("─".repeat(5 - fill), cM)),
          txt(`${mins}/${sw.maxMinutes}m · ${fmtTok(sw.tokensUsed)}`, cM, SHR),
          snap.unmerged > 0 && txt(`· ${snap.unmerged} unm`, cW, FIX), snap.barriers > 0 && txt(`· ${snap.barriers} bar`, cI, FIX),
        )
        const rows = snap.workers.map((w) => {
          const st = w.state, isCur = !!w.sessionId && sid === w.sessionId, mg = w.workspace === "worktree" && !!w.mergedAt
          const gc = st === "working" ? cOk : st === "waiting" ? cI : st === "paused" ? (w.pauseReason === "billing_exhausted" ? cE : cW) : st === "killed" ? cE : cM
          const wp = st === "paused" && w.pauseReason ? PTAG[w.pauseReason] ?? "" : "", pre = `${wp ? `${wp} ` : ""}${w.turnsUsed}t `
          const baseBg = isCur ? (bg?.selection ?? bg?.raised?.high) : undefined, hovBg = bg?.raised?.high
          const r = row(
            { ...P1, [BG]: baseBg, ...(w.sessionId ? { onMouseUp: nav(w.sessionId) } : {}) },
            txt(GL[st] ?? "✕", gc, FIX), txt(`@${w.name}`, isCur ? cP : tx?.base, isCur ? { ...FIX, attributes: 1 } : FIX),
            txt(short(w.model), cM, FLEX),
            mg ? el("box", H, txt(pre, cM), txt("wt✓", cOk)) : txt(`${pre}${w.workspace === "worktree" ? "wt" : "inh"}`, cM, FIX),
          )
          if (!isCur) {
            setProp(r, "onMouseOver", () => { if (hovBg !== undefined) setProp(r, BG, hovBg) })
            setProp(r, "onMouseOut", (e?: any) => { if (!inBox(r, e)) setProp(r, BG, baseBg) })
          }
          return r
        })
        return el("box", { flexDirection: "column", minWidth: 0 }, hdr, sub, bud, ...rows)
      })
      return root
    },
  })
  if (typeof offSlot === "function") offs.push(offSlot)

  return async () => { disposed = true; for (const o of offs.splice(0)) try { o() } catch {} fetched.clear(); inFlight.clear() }
}

export default { id: "opencode-ultraswarm:tui", setup }