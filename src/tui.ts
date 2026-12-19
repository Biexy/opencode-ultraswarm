// @ts-ignore host-provided by OpenCode TUI runtime
import { createElement, insert, setProp } from "@opentui/solid"
// @ts-ignore host-provided by OpenCode TUI runtime
import { createSignal } from "solid-js"
import { SWARM_RPC, type RpcChanged, type RpcSnapshot, type RpcToast, type RpcWorker } from "./rpc.ts"

type P = Record<string, unknown>
type SM = Map<string, RpcSnapshot | null>
const CAP = 128, F_CAP = 128, W = 37, PING_MS = 240_000, BG = "backgroundColor", BILL = "billing_exhausted", PS = "paused", WT = "worktree"
const FIX: P = { flexShrink: 0 }, BOLD: P = { ...FIX, attributes: 1 }, H: P = { flexDirection: "row", ...FIX }
const SHR: P = { flexShrink: 1, minWidth: 0, truncate: true }, FLEX: P = { flexGrow: 1, ...SHR }
const ROW: P = { flexDirection: "row", gap: 1, minWidth: 0 }, COL: P = { flexDirection: "column", minWidth: 0, paddingBottom: 1 }
const P0: P = { paddingLeft: 0 }, P1: P = { paddingLeft: 1 }, P2: P = { paddingLeft: 2 }
const PTAG: Record<string, string> = {
  [BILL]: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst",
  budget: "bud", max_turns: "turn", interrupted: "int", halted: "halt",
  stalled: "stl", coordinator_failed: "err",
}
const GL: Record<string, string> = { working: "●", waiting: "○", [PS]: "◐" }
const WD = [[4352, 4447], [9001, 9002], [11904, 12350], [12352, 42191], [44032, 55203], [63744, 64255], [65040, 65135], [65281, 65376], [65504, 65510], [126976, 262141]]
const isErr = (r?: string | null) => r === BILL || r === "halted" || r === "coordinator_failed"
const isMg = (w: RpcWorker) => w.workspace === WT && Boolean(w.mergedAt)
const isSet = (w: RpcWorker) => w.state === "stopped" || w.state === "killed" || (w.state === "waiting" && isMg(w))
const cw = (c: number) =>
  c < 32 || (c > 126 && c < 160) || (c >= 768 && c <= 879) || (c >= 65024 && c <= 65039) || (c >= 8203 && c <= 8205) || c === 65279 ? 0
  : c >= 4352 && WD.some(([a, b]) => c >= a && c <= b) ? 2 : 1
const swid = (s: string) => { let w = 0; for (const c of s) w += cw(c.codePointAt(0)!); return w }
const clipw = (s: string, n: number) => {
  if (n < 1) return ""
  if (swid(s) <= n) return s
  if (n === 1) return "…"
  let o = "", w = 0
  for (const c of s) { const k = cw(c.codePointAt(0)!); if (w + k > n - 1) break; o += c; w += k }
  return `${o}…`
}
const fmtBar = (list: string[], n: number) => {
  const cs = list.map((x) => x.replace(/^@/, "")).filter(Boolean)
  if (!cs.length) return ""
  const all = cs.join(", ")
  if (swid(all) <= n) return all
  const out: string[] = []
  let u = 0
  for (let i = 0; i < cs.length; i++) {
    const suf = i < cs.length - 1 ? ` +${cs.length - i - 1}` : "", sep = out.length ? 2 : 0, av = n - u - sep - suf.length
    const it = clipw(cs[i], cs.length > 2 ? Math.min(12, av) : av), iw = swid(it)
    if (av < 3 || u + sep + iw + suf.length > n) break
    out.push(it); u += sep + iw
  }
  const rem = cs.length - out.length
  if (out.length) return rem ? `${out.join(", ")} +${rem}` : out.join(", ")
  const suf = rem > 1 ? ` +${rem - 1}` : ""
  return `${clipw(cs[0], Math.max(1, n - suf.length))}${suf}`
}
const rank = (w: RpcWorker) =>
  w.state === "working" ? 0 : w.state === PS ? (w.pauseReason === BILL || w.pauseReason === "rate_limited" ? 1 : 2)
  : w.state === "waiting" ? (w.workspace === WT ? (w.mergedAt ? 5 : 3) : 4) : w.state === "stopped" ? 6 : 7
const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n > 0 ? n : 0))
const short = (m: string | null) => (m || "default").replace(/^.*\//, "").replace(/[-:](?:free|latest|preview)$/i, "").replace("deepseek-", "ds-").replace("claude-", "cl-").replace("gemini-", "gm-")
const isLeft = (e?: any) => e?.button === undefined || e.button === 0
const onDown = (fn: () => void) => (e?: any) => { if (isLeft(e)) fn() }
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

  const cli = { client: "tui" as const, clientId: `tui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }
  const [snaps, setSnaps] = createSignal<SM>(new Map())
  const [uiSt, setUiSt] = createSignal({ open: true, settled: false, post: false })
  const seen = new Set<string>(), busy = new Set<string>(), offs: Array<() => void> = []
  let dead = false, aSid = "", gen = 0, lp = 0
  const loc = () => { const d = ctx.location?.directory ?? ctx.client?.directory; return d ? { location: { directory: d } } : undefined }
  const ping = (force = false) => {
    const t = Date.now()
    if (dead || (!force && t - lp < PING_MS)) return
    lp = t
    try { Promise.resolve(rpc.ping?.(cli, loc())).catch(() => { lp = 0 }) } catch { lp = 0 }
  }
  const evict = (c: { size: number; keys(): IterableIterator<string>; delete(k: string): boolean }, max: number, pin?: string, drop?: Set<string>) => {
    if (c.size < max) return
    for (const k of c.keys()) if (k !== aSid && k !== pin) { c.delete(k); drop?.delete(k); return }
    const k = c.keys().next().value; if (k !== undefined) { c.delete(k); drop?.delete(k) }
  }
  const mark = (s: string) => { if (!s) return; if (seen.has(s)) seen.delete(s); else evict(seen, F_CAP); seen.add(s) }
  const put = (m: SM, k: string, v: RpcSnapshot | null, pin?: string) => { if (!k) return; if (m.has(k)) m.delete(k); else evict(m, CAP, pin, seen); m.set(k, v) }
  const setSnap = (sid: string, snap: RpcSnapshot | null) => {
    const prev = snaps().get(sid), m = new Map(snaps()), csid = snap?.swarm.coordinatorSessionId
    if (snap) {
      for (const w of snap.workers) if (w.sessionId) put(m, w.sessionId, snap, csid)
      put(m, sid, snap, csid)
      if (csid) put(m, csid, snap, csid)
    } else {
      put(m, sid, null)
      if (prev?.swarm?.id) for (const [k, v] of m) if (v?.swarm?.id === prev.swarm.id) m.set(k, null)
    }
    if (aSid && m.has(aSid)) { const av = m.get(aSid)!; m.delete(aSid); m.set(aSid, av) }
    setSnaps(m)
  }
  const ensure = (sid: string) => {
    if (dead || !sid || seen.has(sid) || busy.has(sid) || typeof rpc.snapshot !== "function") return
    const g = gen
    busy.add(sid)
    Promise.resolve(rpc.snapshot({ sessionID: sid, ...cli }, loc()))
      .then((s) => { if (dead || g !== gen) return; mark(sid); setSnap(sid, (s ?? null) as RpcSnapshot | null) })
      .catch(() => {}).finally(() => { if (g === gen) busy.delete(sid) })
  }
  const resync = () => { gen++; seen.clear(); busy.clear(); ping(true); if (aSid) ensure(aSid) }
  const nav = (sessionID: string) => (e?: any) => {
    if (isLeft(e) && !ctx.renderer?.getSelection?.()?.getSelectedText?.()) ctx.ui?.router?.navigate?.({ type: "session", sessionID })
  }
  const bind = (src: any, ev: string, fn: (raw?: any) => void) => {
    try { const o = src?.on?.(ev, (r: any) => { if (!dead) fn(r) }); if (typeof o === "function") offs.push(o) } catch {}
  }
  ping(true)
  const ka = globalThis.setInterval?.(() => ping(), PING_MS)
  ;(ka as { unref?: () => void } | undefined)?.unref?.()
  bind(rpc.events, "toast", (raw) => {
    const t = (raw?.data ?? raw) as RpcToast | undefined, m = t?.message
    if (m) {
      ctx.ui?.toast?.show?.({ title: t.title ?? "Swarm", message: m, variant: t.variant ?? "info", duration: 4000, ...(t.sessionID ? { sessionID: t.sessionID } : {}) })
      ping(true)
    }
  })
  bind(rpc.events, "changed", (raw) => {
    const c = (raw?.data ?? raw) as RpcChanged | undefined
    ping()
    if (c?.sessionID === "*") resync()
    else if (c?.sessionID) { mark(c.sessionID); setSnap(c.sessionID, c.snapshot ?? null) }
  })
  bind(ctx.data, "server.connected", resync)
  bind(ctx.data, "global.disposed", () => seen.clear())

  const offSlot = ctx.ui.slot({
    append: "sidebar.content",
    render: (props: { sessionID?: string | (() => string | undefined) }) => {
      let st: any = null
      try { const s = ctx.storage?.store?.("view", { initial: { open: true, settled: false } }); if (s?.[0] && typeof s[1] === "function") st = s } catch {}
      const getF = (k: "open" | "settled" | "post") => (k !== "post" && st ? (k === "open" ? st[0].open !== false : Boolean(st[0].settled)) : uiSt()[k])
      const togF = (k: "open" | "settled" | "post") => () => {
        if (k !== "post" && st) safe(() => st[1]((m: any) => { m[k] = !(k === "open" ? m.open ?? true : Boolean(m.settled)) }))
        else setUiSt((v) => ({ ...v, [k]: !v[k] }))
      }
      const root = el("box", { flexDirection: "column" })
      insert(root, () => {
        const sid = typeof props?.sessionID === "function" ? props.sessionID() : props?.sessionID
        aSid = sid ?? ""
        if (!sid) { setProp(root, "visible", false); return null }
        ensure(sid)
        const snap = snaps().get(sid), sw = snap?.swarm, unm = snap?.unmerged ?? 0
        const isPost = Boolean(snap && sw?.status === "stopped" && (snap.postStop || unm > 0))
        if (!snap || !sw || (sw.status !== "active" && sw.status !== "paused" && !isPost)) { setProp(root, "visible", false); return null }
        setProp(root, "visible", true)
        const th = ctx.theme, tx = th?.text, fb = tx?.feedback, bg = th?.background, df = th?.diff, sx = th?.syntax, ws = snap.workers
        const isL = ctx.themeMode === "light", sOk = fb?.success?.base, cI = isL ? "#1D5FD6" : fb?.info?.base, lt = (a: unknown, b: unknown) => (isL ? a ?? b : b)
        const cOk = isL ? (df?.text?.added ?? (sOk ? th?.decrease?.(sOk, 3) : sOk) ?? sOk) : sOk
        const cP = lt(sx?.function ?? "#1D5FD6", tx?.action?.primary?.selected ?? cI), cE = lt(df?.text?.removed, fb?.error?.base)
        const cW = isL ? "#945800" : fb?.warning?.base, cM = lt(df?.lineNumber?.text, tx?.muted), hovBg = lt(bg?.raised?.max, bg?.raised?.high), selBg = bg?.selection ?? hovBg
        const hover = (r: any, base?: unknown) => {
          setProp(r, "onMouseOver", () => { if (hovBg !== undefined) setProp(r, BG, hovBg) })
          setProp(r, "onMouseOut", (e?: any) => { if (!inBox(r, e)) setProp(r, BG, base) })
          return r
        }
        const open = getF(isPost ? "post" : "open"), act = sw.status === "active"
        let hdr: unknown
        if (isPost) {
          const mgAll = ws.filter(isMg).length, pCnt = `#${snap.head} · ${mgAll ? `${mgAll}wt✓` : `${ws.length}w`}`
          hdr = row(
            { onMouseDown: onDown(togF("post")) },
            txt("✓", unm ? cW : cOk, FIX), txt("Swarm", tx?.base, BOLD),
            txt(clipw(unm ? `done · ${unm}u` : "done", Math.max(1, W - 9 - pCnt.length)), unm ? cW : cM, FLEX), txt(pCnt, cM, FIX),
          )
        } else {
          const sp = sw.status === PS && sw.pauseReason ? PTAG[sw.pauseReason] ?? "" : ""
          let wk = 0, pn = 0, pErr = isErr(sw.pauseReason)
          for (const w of ws) { if (w.state === "working") wk++; else if (w.state === PS) { pn++; if (isErr(w.pauseReason)) pErr = true } }
          const pTag = pn ? `!${pn}` : "", uS = unm ? `${unm}u` : "", both = pTag && uS
          const sLen = open ? 0 : pTag.length + uS.length + (both ? 3 : 0), cnt = `#${snap.head} · ${wk}/${ws.length}`
          const gH = sw.status === PS ? "◐" : "●", stF = `${gH} ${sw.status}${sp ? ` ${sp}` : ""}`, stAv = W - (sLen ? 10 + sLen : 9) - cnt.length
          const stTxt = swid(stF) <= stAv ? stF : clipw(sLen ? `${gH} ${sw.status}` : stF, Math.max(1, stAv))
          const sumBox = sLen > 0 && el("box", { flexDirection: "row", ...FLEX, ...(swid(stTxt) < stAv ? P1 : {}) }, pTag && txt(pTag, pErr ? cE : cW, FIX), both && txt(" · ", cM, FIX), uS && txt(uS, cW, FIX))
          hdr = row(
            { onMouseDown: onDown(togF("open")) },
            txt(open ? "▾" : "▸", tx?.base, FIX), txt("Swarm", tx?.base, BOLD),
            txt(stTxt, act ? cOk : isErr(sw.pauseReason) ? cE : cW, sumBox ? SHR : FLEX), sumBox, txt(cnt, cM, FIX),
          )
        }
        if (!open) return el("box", COL, hdr)
        const csid = sw.coordinatorSessionId, ttl = sw.title?.trim()
        const sub = !!csid && sid !== csid && hover(row({ ...P2, onMouseUp: nav(csid) }, txt("← coord", cP, FIX), ttl && txt("·", cM, FIX), ttl && txt(clipw(ttl, W - 12), cM, FLEX)))
        const refTs = snap.clockPaused || !act ? (sw.pausedAt ?? sw.endedAt ?? snap.endedAt ?? Date.now()) : Date.now()
        const mins = Math.max(0, Math.round((refTs - sw.createdAt) / 6e4))
        const pct = Math.max(0, snap.budgetPct ?? 0, sw.maxMinutes > 0 ? (mins / sw.maxMinutes) * 100 : 0, sw.maxTokens > 0 ? (sw.tokensUsed / sw.maxTokens) * 100 : 0)
        const fill = pct <= 0 ? 0 : Math.min(4, Math.ceil(Math.min(100, pct) / 25))
        const uT = unm ? `· ${unm}u` : "", bT = snap.barriers ? `· ${snap.barriers}b` : ""
        const budAv = W - 7 - (uT ? uT.length + 1 : 0) - (bT ? bT.length + 1 : 0)
        const bud = row(
          P2, el("box", H, fill && txt("━".repeat(fill), pct >= 100 ? cE : pct >= 80 ? cW : cI), fill < 4 && txt("─".repeat(4 - fill), cM)),
          txt(clipw(`${mins}/${sw.maxMinutes}m · ${fmtTok(sw.tokensUsed)}`, Math.max(1, budAv)), cM, SHR), uT && txt(uT, cW, FIX), bT && txt(bT, cI, FIX),
        )
        const barTxt = snap.barrierTargets?.length ? fmtBar(snap.barrierTargets, W - 8) : ""
        const bar = barTxt ? row(P2, txt("wait:", cM, FIX), txt(barTxt, cI, FLEX)) : 0
        const sorted = [...ws].sort((a, b) => rank(a) - rank(b)), liveWs: RpcWorker[] = [], setWs: RpcWorker[] = []
        for (const w of sorted) (isSet(w) && !(w.sessionId && sid === w.sessionId) ? setWs : liveWs).push(w)
        const canFold = sorted.length > 6 && setWs.length >= 2, showS = getF("settled")
        const rows = (canFold && !showS ? liveWs : sorted).map((w) => {
          const s = w.state, cur = Boolean(w.sessionId && sid === w.sessionId), deadW = s === "killed" || s === "stopped", mg = isMg(w)
          const pE = isErr(w.pauseReason), gc = s === "working" ? cOk : s === PS ? (pE ? cE : cW) : cM
          const wp = s === PS && w.pauseReason ? PTAG[w.pauseReason] ?? "" : ""
          const tStr = `${String((w.turns ?? w.turnsUsed ?? 0) + (s === "working" ? 1 : 0)).padStart(2)}t`, tail = mg ? "wt✓" : w.workspace === WT ? "wt " : "  ·"
          const mLen = (wp ? wp.length + 1 : 0) + tStr.length + 4
          const nm = clipw((w.name || "?").replace(/^@/, ""), Math.max(4, W - 5 - mLen)), modAv = W - 6 - swid(nm) - mLen
          const rail = el("box", H, wp && txt(wp, pE ? cE : cW), wp && txt(" ", cM), txt(`${tStr} `, cM), txt(tail, mg ? cOk : cM))
          const r = row(
            { ...(cur ? P0 : P2), [BG]: cur ? selBg : undefined, ...(w.sessionId ? { onMouseUp: nav(w.sessionId) } : {}) },
            cur && txt("▸", cP, FIX), txt(GL[s] ?? "×", gc, FIX),
            txt(nm, cur ? cP : deadW ? cM : tx?.base, { ...(modAv >= 5 ? FIX : FLEX), ...(cur ? { attributes: 1 } : {}) }),
            modAv >= 5 && txt(clipw(short(w.model), modAv), cM, FLEX), rail,
          )
          return cur ? r : hover(r)
        })
        let foldRow: unknown = 0
        if (canFold) {
          const mgN = setWs.filter(isMg).length, endN = setWs.length - mgN
          const det = mgN && endN ? ` (${mgN} wt✓ · ${endN} end)` : mgN ? ` (${mgN} wt✓)` : ""
          foldRow = hover(row({ ...P2, onMouseDown: onDown(togF("settled")) }, txt(clipw(`${showS ? "▾" : "▸"} +${setWs.length} settled${showS ? "" : det}`, W - 2), cM, FLEX)))
        }
        return el("box", COL, hdr, sub, bud, bar, ...rows, foldRow)
      })
      return root
    },
  })
  if (typeof offSlot === "function") offs.push(offSlot)

  return async () => {
    if (dead) return
    dead = true
    if (ka != null) globalThis.clearInterval?.(ka)
    safe(() => rpc.bye?.(cli, loc()))
    for (const o of offs.splice(0)) try { o() } catch {}
    seen.clear(); busy.clear()
  }
}

export default { id: "opencode-ultraswarm.tui", setup }
