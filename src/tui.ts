// @ts-ignore host-provided by OpenCode TUI runtime
import { createElement, insert, setProp } from "@opentui/solid"
// @ts-ignore host-provided by OpenCode TUI runtime
import { createSignal } from "solid-js"
import { SWARM_RPC, type RpcChanged, type RpcSnapshot, type RpcToast, type RpcWorker } from "./rpc.ts"

type P = Record<string, unknown>
type Snap = RpcSnapshot & { barrierTargets?: string[] }
type SM = Map<string, Snap | null>
const CAP = 64, F_CAP = 128, W = 37, BG = "backgroundColor", BILL = "billing_exhausted", PS = "paused", WT = "worktree", CLI = { client: "tui" }
const FIX: P = { flexShrink: 0 }, H: P = { flexDirection: "row", ...FIX }, SHR: P = { flexShrink: 1, minWidth: 0, truncate: true }, FLEX: P = { flexGrow: 1, ...SHR }
const ROW: P = { flexDirection: "row", gap: 1, minWidth: 0 }, P0: P = { paddingLeft: 0 }, P1: P = { paddingLeft: 1 }, P2: P = { paddingLeft: 2 }
const PTAG: Record<string, string> = { [BILL]: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst" }
const GL: Record<string, string> = { working: "●", waiting: "○", [PS]: "◐" }
const clip = (s: string, n: number) => (n < 1 ? "" : s.length > n ? `${s.slice(0, n - 1)}…` : s)
const rank = (w: RpcWorker) => (w.state === "working" ? 0 : w.state === PS ? (w.pauseReason === BILL || w.pauseReason === "rate_limited" ? 1 : 2) : w.state === "waiting" ? (w.workspace === WT && w.mergedAt ? 4 : 3) : 5)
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
  const ping = () => safe(() => rpc.ping?.(CLI, loc()))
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
    if (m) {
      ctx.ui?.toast?.show?.({ title: t.title ?? "Swarm", message: m, variant: t.variant ?? "info", ...(t.sessionID ? { sessionID: t.sessionID } : {}), ...(/\n|#token=/.test(m) ? { duration: 12000 } : {}) })
      ping()
    }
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
        const th = ctx.theme, tx = th?.text, fb = tx?.feedback, bg = th?.background, df = th?.diff, sx = th?.syntax, sw = snap.swarm, open = isOpen()
        const isL = ctx.themeMode === "light", sOk = fb?.success?.base, cI = fb?.info?.base, lt = (a: unknown, b: unknown) => (isL ? a ?? b : b)
        const cOk = isL ? (df?.text?.added ?? (sOk ? th?.decrease?.(sOk, 3) : sOk) ?? sOk) : sOk
        const cP = lt(sx?.function, tx?.action?.primary?.selected ?? cI), cE = lt(df?.text?.removed, fb?.error?.base)
        const cW = lt(sx?.type, fb?.warning?.base), cM = lt(df?.lineNumber?.text, tx?.muted)
        const hovBg = lt(bg?.raised?.max, bg?.raised?.high), selBg = bg?.selection ?? hovBg
        const hover = (r: any, base?: unknown) => {
          setProp(r, "onMouseOver", () => { if (hovBg !== undefined) setProp(r, BG, hovBg) })
          setProp(r, "onMouseOut", (e?: any) => { if (!inBox(r, e)) setProp(r, BG, base) })
          return r
        }
        const sp = sw.status === PS && sw.pauseReason ? PTAG[sw.pauseReason] ?? "" : ""
        let wk = 0, pn = 0, pErr = sw.pauseReason === BILL
        for (const w of snap.workers) { if (w.state === "working") wk++; else if (w.state === PS) { pn++; if (w.pauseReason === BILL) pErr = true } }
        const pTag = pn > 0 ? `!${pn}` : "", uShort = snap.unmerged > 0 ? `${snap.unmerged}u` : "", both = pTag && uShort
        const sumLen = open ? 0 : pTag.length + uShort.length + (both ? 3 : 0), cnt = `#${snap.head} · ${wk}/${snap.workers.length}`
        const stFull = `● ${sw.status}${sp ? ` ${sp}` : ""}`, stAv = W - (sumLen ? 10 + sumLen : 9) - cnt.length
        const stTxt = stFull.length <= stAv ? stFull : clip(sumLen ? `● ${sw.status}` : stFull, Math.max(1, stAv))
        const sumBox = sumLen > 0 && el("box", { flexDirection: "row", ...FLEX, ...(stTxt.length < stAv ? P1 : {}) }, pTag && txt(pTag, pErr ? cE : cW, FIX), both && txt(" · ", cM, FIX), uShort && txt(uShort, cW, FIX))
        const hdr = row(
          { onMouseDown: (e?: any) => { if (isLeft(e)) toggle() } },
          txt(open ? "▾" : "▸", tx?.base, FIX), txt("Swarm", tx?.base, { ...FIX, attributes: 1 }),
          txt(stTxt, sw.status === "active" ? cOk : cW, sumBox ? SHR : FLEX), sumBox, txt(cnt, cM, FIX),
        )
        if (!open) return hdr
        const csid = sw.coordinatorSessionId, ttl = sw.title?.trim()
        const sub = !!csid && sid !== csid && hover(row({ ...P2, onMouseUp: nav(csid) }, txt("← coord", cP, FIX), ttl && txt("·", cM, FIX), ttl && txt(clip(ttl, W - 12), cM, FLEX)))
        const mins = Math.max(0, Math.round((Date.now() - sw.createdAt) / 6e4))
        const pct = Math.max(0, sw.maxMinutes > 0 ? (mins / sw.maxMinutes) * 100 : 0, sw.maxTokens > 0 ? (sw.tokensUsed / sw.maxTokens) * 100 : 0)
        const fill = Math.min(5, Math.round(Math.min(100, pct) / 20))
        const uTxt = snap.unmerged > 0 ? `· ${snap.unmerged} unm` : "", bTxt = snap.barriers > 0 ? `· ${snap.barriers} bar` : ""
        const budAv = W - 8 - (uTxt ? uTxt.length + 1 : 0) - (bTxt ? bTxt.length + 1 : 0)
        const bud = row(
          P2, el("box", H, fill && txt("━".repeat(fill), pct >= 100 ? cE : pct >= 80 ? cW : cI), fill < 5 && txt("─".repeat(5 - fill), cM)),
          txt(clip(`${mins}/${sw.maxMinutes}m · ${fmtTok(sw.tokensUsed)}`, Math.max(1, budAv)), cM, SHR), uTxt && txt(uTxt, cW, FIX), bTxt && txt(bTxt, cI, FIX),
        )
        const bt = snap.barrierTargets?.filter(Boolean)
        const bar = bt?.length ? row(P2, txt("wait:", cM, FIX), txt(clip(bt.slice(0, 6).map((x) => `@${x}`).join(", "), W - 8), cI, FLEX)) : 0
        const rows = [...snap.workers].sort((a, b) => rank(a) - rank(b)).map((w) => {
          const st = w.state, isCur = !!w.sessionId && sid === w.sessionId, dead = st === "killed" || st === "stopped", mg = w.workspace === WT && !!w.mergedAt
          const gc = st === "working" ? cOk : st === "waiting" ? cI : st === PS ? (w.pauseReason === BILL ? cE : cW) : st === "killed" ? cE : cM
          const wp = st === PS && w.pauseReason ? PTAG[w.pauseReason] ?? "" : "", pre = `${wp ? `${wp} ` : ""}${w.turnsUsed}t `
          const tail = mg ? "wt✓" : w.workspace === WT ? "wt" : "inh", mLen = pre.length + tail.length
          const nm = clip(`@${w.name}`, Math.max(4, W - 5 - mLen)), modAv = W - 6 - nm.length - mLen
          const r = row(
            { ...(isCur ? P0 : P2), [BG]: isCur ? selBg : undefined, ...(w.sessionId ? { onMouseUp: nav(w.sessionId) } : {}) },
            isCur && txt("▸", cP, FIX), txt(GL[st] ?? "×", gc, FIX),
            txt(nm, isCur ? cP : dead ? cM : tx?.base, { ...(modAv >= 2 ? FIX : FLEX), ...(isCur ? { attributes: 1 } : {}) }),
            modAv >= 2 && txt(clip(short(w.model), modAv), cM, FLEX),
            mg ? el("box", H, txt(pre, cM), txt("wt✓", cOk)) : txt(`${pre}${tail}`, cM, FIX),
          )
          return isCur ? r : hover(r)
        })
        return el("box", { flexDirection: "column", minWidth: 0 }, hdr, sub, bud, bar, ...rows)
      })
      return root
    },
  })
  if (typeof offSlot === "function") offs.push(offSlot)

  return async () => { if (disposed) return; disposed = true; safe(() => rpc.bye?.(CLI, loc())); for (const o of offs.splice(0)) try { o() } catch {} fetched.clear(); inFlight.clear() }
}

export default { id: "opencode-ultraswarm.tui", setup }