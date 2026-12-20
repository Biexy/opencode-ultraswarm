// @ts-ignore host-provided by OpenCode TUI runtime
import { createElement, insert, setProp } from "@opentui/solid"
// @ts-ignore host-provided by OpenCode TUI runtime
import { createSignal } from "solid-js"
import { SWARM_RPC, type RpcChanged, type RpcSnapshot, type RpcToast, type RpcWorker } from "./rpc.ts"

type P = Record<string, unknown>
type SM = Map<string, RpcSnapshot | null>
const CAP = 128, PM = 24e4, BG = "backgroundColor", BL = "billing_exhausted", PS = "paused", WT = "worktree"
const FX: P = { flexShrink: 0 }, BD: P = { ...FX, attributes: 1 }, H: P = { flexDirection: "row", ...FX }
const SR: P = { flexShrink: 1, minWidth: 0, truncate: true }, FL: P = { flexGrow: 1, ...SR }
const RW: P = { flexDirection: "row", gap: 1, minWidth: 0 }, CL: P = { flexDirection: "column", width: "100%", minWidth: 0, paddingBottom: 1 }
const P0: P = { paddingLeft: 0 }, P1: P = { paddingLeft: 1 }, P2: P = { paddingLeft: 2 }
const PT: Record<string, string> = {
  [BL]: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst",
  budget: "bud", max_turns: "turn", interrupted: "int", halted: "halt", stalled: "stl", coordinator_failed: "err",
}
const GL: Record<string, string> = { working: "●", waiting: "○", [PS]: "◐", queued: "◌" }
const WD = [[4352, 4447], [9001, 9002], [11904, 12350], [12352, 42191], [44032, 55203], [63744, 64255], [65040, 65135], [65281, 65376], [65504, 65510], [126976, 262141]]
const iE = (r?: string | null) => r === BL || r === "halted" || r === "coordinator_failed"
const iM = (w: RpcWorker) => w.workspace === WT && !!w.mergedAt
const iS = (w: RpcWorker) => w.state === "stopped" || w.state === "killed" || (w.state === "waiting" && iM(w))
const cw = (c: number) =>
  c < 32 || (c > 126 && c < 160) || (c >= 768 && c <= 879) || (c >= 65024 && c <= 65039) || (c >= 8203 && c <= 8205) || c === 65279 ? 0
  : c >= 4352 && WD.some(([a, b]) => c >= a && c <= b) ? 2 : 1
const sw = (s: string) => { let w = 0; for (const c of s) w += cw(c.codePointAt(0)!); return w }
const clp = (s: string, n: number) => {
  if (n < 1) return ""
  if (sw(s) <= n) return s
  if (n === 1) return "…"
  let o = "", w = 0
  for (const c of s) { const k = cw(c.codePointAt(0)!); if (w + k > n - 1) break; o += c; w += k }
  return `${o}…`
}
const fB = (ls: string[], n: number) => {
  const cs = ls.map((x) => x.replace(/^@/, "")).filter(Boolean)
  if (!cs.length) return ""
  const all = cs.join(", ")
  if (sw(all) <= n) return all
  const o: string[] = []
  let u = 0
  for (let i = 0; i < cs.length; i++) {
    const sf = i < cs.length - 1 ? ` +${cs.length - i - 1}` : "", sp = o.length ? 2 : 0, av = n - u - sp - sf.length
    const it = clp(cs[i], cs.length > 2 ? Math.min(12, av) : av), iw = sw(it)
    if (av < 3 || u + sp + iw + sf.length > n) break
    o.push(it); u += sp + iw
  }
  const r = cs.length - o.length, sf = r > (o.length ? 0 : 1) ? ` +${o.length ? r : r - 1}` : ""
  return o.length ? `${o.join(", ")}${sf}` : `${clp(cs[0], Math.max(1, n - sf.length))}${sf}`
}
const rk = (w: RpcWorker) =>
  w.state === "working" ? 0 : w.state === PS ? (w.pauseReason === BL || w.pauseReason === "rate_limited" ? 1 : 2)
  : w.state === "waiting" ? (w.workspace === WT ? (w.mergedAt ? 6 : 3) : 4)
  : w.state === "queued" ? 5 : w.state === "stopped" ? 7 : 8
const fT = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n > 0 ? n : 0))
const sh = (m: string | null) => (m || "default").replace(/^.*\//, "").replace(/[-:](?:free|latest|preview)$/i, "").replace("deepseek-", "ds-").replace("claude-", "cl-").replace("gemini-", "gm-")
const iL = (e?: any) => e?.button === undefined || e.button === 0
const oD = (f: () => void) => (e?: any) => { if (iL(e)) f() }
const sz = (s: string) => (s ? s.length + 1 : 0)
const sf = (f: () => unknown) => { try { Promise.resolve(f()).catch(() => {}) } catch {} }
const nP = (v: unknown) => { const x = typeof v === "function" ? v() : v; return typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.floor(x) : 0 }
const cW0 = (n: number) => Math.max(24, Math.min(48, n))
const iB = (r: any, e: any) => r.screenX != null && e?.x != null && e.y != null && e.x >= r.screenX && e.x < r.screenX + r.width && e.y >= r.screenY && e.y < r.screenY + r.height
const el = (t: string, p: P, ...ks: unknown[]) => {
  const n = createElement(t)
  for (const [k, v] of Object.entries(p)) if (v !== undefined) setProp(n, k, v)
  for (const c of ks) if (c) insert(n, c)
  return n
}
const rw = (p: P, ...k: unknown[]) => el("box", { ...RW, ...p }, ...k)
const tx = (s: string, fg?: unknown, p?: P) => el("text", { fg, wrapMode: "none", ...p }, s)

export async function setup(ctx: any): Promise<() => Promise<void>> {
  if (!ctx?.ui?.slot || !ctx?.client?.rpc) return async () => {}
  let rpc: any
  try { rpc = ctx.client.rpc(SWARM_RPC) } catch { return async () => {} }
  if (!rpc) return async () => {}

  const cli = { client: "tui" as const, clientId: `tui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }
  const [sn, setSn] = createSignal<SM>(new Map())
  const [uS, setUS] = createSignal({ open: true, settled: false, post: false })
  const snS = new Set<string>(), bs = new Set<string>(), offs: Array<() => void> = []
  let dead = false, aS = "", gen = 0, lp = 0
  const lc = () => { const d = ctx.location?.directory ?? ctx.client?.directory; return d ? { location: { directory: d } } : undefined }
  const pg = (fc = false) => {
    const t = Date.now()
    if (dead || (!fc && t - lp < PM)) return
    lp = t
    try { Promise.resolve(rpc.ping?.(cli, lc())).catch(() => { lp = 0 }) } catch { lp = 0 }
  }
  const ev = (c: { size: number; keys(): IterableIterator<string>; delete(k: string): boolean }, pin?: string, dr?: Set<string>) => {
    if (c.size < CAP) return
    for (const k of c.keys()) if (k !== aS && k !== pin) { c.delete(k); dr?.delete(k); return }
    const k = c.keys().next().value; if (k !== undefined) { c.delete(k); dr?.delete(k) }
  }
  const mk = (s: string) => { if (!s) return; if (snS.has(s)) snS.delete(s); else ev(snS); snS.add(s) }
  const pt = (m: SM, k: string, v: RpcSnapshot | null, pin?: string) => { if (!k) return; if (m.has(k)) m.delete(k); else ev(m, pin, snS); m.set(k, v) }
  const sSn = (sid: string, sp: RpcSnapshot | null) => {
    const pv = (sn() as SM).get(sid), m = new Map<string, RpcSnapshot | null>(sn() as SM), cs = sp?.swarm.coordinatorSessionId
    if (sp) {
      for (const w of sp.workers) if (w.sessionId) pt(m, w.sessionId, sp, cs)
      pt(m, sid, sp, cs); if (cs) pt(m, cs, sp, cs)
    } else {
      pt(m, sid, null)
      if (pv?.swarm?.id) for (const [k, v] of m) if (v?.swarm?.id === pv.swarm.id) m.set(k, null)
    }
    if (aS && m.has(aS)) { const av = m.get(aS)!; m.delete(aS); m.set(aS, av) }
    setSn(m)
  }
  const en = (sid: string) => {
    if (dead || !sid || snS.has(sid) || bs.has(sid) || typeof rpc.snapshot !== "function") return
    const g = gen; bs.add(sid)
    Promise.resolve(rpc.snapshot({ sessionID: sid, ...cli }, lc()))
      .then((s) => { if (dead || g !== gen) return; mk(sid); sSn(sid, (s ?? null) as RpcSnapshot | null) })
      .catch(() => {}).finally(() => { if (g === gen) bs.delete(sid) })
  }
  const rs = () => { gen++; snS.clear(); bs.clear(); pg(true); if (aS) en(aS) }
  const nv = (id: string) => (e?: any) => {
    if (iL(e) && !ctx.renderer?.getSelection?.()?.getSelectedText?.()) ctx.ui?.router?.navigate?.({ type: "session", sessionID: id })
  }
  const bd = (src: any, e: string, fn: (raw?: any) => void) => {
    try { const o = src?.on?.(e, (r: any) => { if (!dead) fn(r) }); if (typeof o === "function") offs.push(o) } catch {}
  }
  pg(true)
  const ka = globalThis.setInterval?.(() => pg(), PM)
  ;(ka as { unref?: () => void } | undefined)?.unref?.()
  bd(rpc.events, "toast", (raw) => {
    const t = (raw?.data ?? raw) as RpcToast | undefined, m = t?.message
    if (m) {
      ctx.ui?.toast?.show?.({ title: t.title ?? "Swarm", message: m, variant: t.variant ?? "info", duration: 4e3, ...(t.sessionID ? { sessionID: t.sessionID } : {}) })
      pg(true)
    }
  })
  bd(rpc.events, "changed", (raw) => {
    const c = (raw?.data ?? raw) as RpcChanged | undefined
    pg()
    if (c?.sessionID === "*") rs()
    else if (c?.sessionID) { mk(c.sessionID); sSn(c.sessionID, c.snapshot ?? null) }
  })
  bd(ctx.data, "server.connected", rs)
  bd(ctx.data, "global.disposed", () => snS.clear())

  const off = ctx.ui.slot({
    append: "sidebar.content",
    render: (props: { sessionID?: string | (() => string | undefined); width?: number | (() => number | undefined) }) => {
      let st: any = null
      try { const s = ctx.storage?.store?.("view", { initial: { open: true, settled: false } }); if (s?.[0] && typeof s[1] === "function") st = s } catch {}
      const [bW, setBW] = createSignal(0)
      const gF = (k: "open" | "settled" | "post") => (k !== "post" && st ? (k === "open" ? st[0].open !== false : !!st[0][k]) : uS()[k])
      const tF = (k: "open" | "settled" | "post") => oD(() => {
        if (k !== "post" && st) sf(() => st[1]((m: any) => { m[k] = !gF(k) }))
        else setUS((v: { open: boolean; settled: boolean; post: boolean }) => ({ ...v, [k]: !v[k] }))
      })
      const rt = el("box", { flexDirection: "column", width: "100%", minWidth: 0 })
      setProp(rt, "onSizeChange", (e?: any) => { if (dead) return; const w = nP(e?.width) || nP((rt as P).width); if (w && w !== bW()) setBW(w) })
      insert(rt, () => {
        const sid = typeof props?.sessionID === "function" ? props.sessionID() : props?.sessionID
        aS = sid ?? ""
        if (!sid) { setProp(rt, "visible", false); return null }
        en(sid)
        const sp = sn().get(sid), s0 = sp?.swarm, um = sp?.unmerged ?? 0
        const ip = !!(sp && s0?.status === "stopped" && (sp.postStop || um > 0))
        if (!sp || !s0 || (s0.status !== "active" && s0.status !== "paused" && !ip)) { setProp(rt, "visible", false); return null }
        setProp(rt, "visible", true)
        const prW = nP(props?.width), rtW = nP(bW() || (rt as P).width), sbW = nP(ctx.ui?.sidebarWidth), rnW = nP(ctx.renderer?.width)
        const W = cW0(prW || rtW || sbW || (rnW ? (rnW <= 48 ? rnW : Math.min(37, Math.round(rnW * 0.28))) : 37))
        const th = ctx.theme, t0 = th?.text, fb = t0?.feedback, bg = th?.background, df = th?.diff, sx = th?.syntax, ws = sp.workers
        const L = ctx.themeMode === "light", sOk = fb?.success?.base, cI = L ? "#1D5FD6" : fb?.info?.base, lt = (a: unknown, b: unknown) => (L ? a ?? b : b)
        const cOk = L ? (df?.text?.added ?? (sOk ? th?.decrease?.(sOk, 3) : sOk) ?? sOk) : sOk
        const cP = lt(sx?.function ?? "#1D5FD6", t0?.action?.primary?.selected ?? cI), cE = lt(df?.text?.removed, fb?.error?.base)
        const cW = L ? "#945800" : fb?.warning?.base, cM = lt(df?.lineNumber?.text, t0?.muted), hv = lt(bg?.raised?.max, bg?.raised?.high), sl = bg?.selection ?? hv
        const ho = (r: any, b?: unknown) => {
          setProp(r, "onMouseOver", () => { if (hv !== undefined) setProp(r, BG, hv) })
          setProp(r, "onMouseOut", (e?: any) => { if (!iB(r, e)) setProp(r, BG, b) })
          return r
        }
        const op = gF(ip ? "post" : "open"), ac = s0.status === "active"
        const pT = sp.planTotal ?? 0, pD = sp.planDone ?? 0, pS = pT > 0 ? `${pD}/${pT}✓` : "", pN = pS && tx(pS, pD >= pT ? cOk : cM, FX)
        let hd: unknown, wk = 0, pn = 0, qW = 0, mA = 0, pE = iE(s0.pauseReason)
        for (const w of ws) {
          if (w.state === "working") wk++
          else if (w.state === PS) { pn++; if (iE(w.pauseReason)) pE = true }
          else if (w.state === "queued") qW++
          if (iM(w)) mA++
        }
        if (ip) {
          const pC = `#${sp.head} · ${mA ? `${mA}wt✓` : `${ws.length}w`}`
          const pN0 = pN && W - 9 - pC.length >= sz(pS) ? pN : 0, pM = W - 9 - pC.length - (pN0 ? sz(pS) : 0)
          hd = rw(
            { onMouseDown: tF("post") }, tx("✓", um ? cW : cOk, FX), tx("Swarm", t0?.base, BD),
            pM > 0 && tx(clp(um ? `done · ${um}u` : "done", pM), um ? cW : cM, FL), pN0, tx(pC, cM, FX),
          )
        } else {
          const sg = s0.status === PS && s0.pauseReason ? PT[s0.pauseReason] ?? "" : ""
          const pG = pn ? `!${pn}` : "", uS0 = um ? `${um}u` : "", bt = pG && uS0
          const sL = op ? 0 : pG.length + uS0.length + (bt ? 3 : 0), ct = `#${sp.head} · ${wk}/${ws.length}`
          const pN0 = pN && W - (sL ? 10 + sL : 9) - ct.length >= sz(pS) + (sL ? 0 : 2) ? pN : 0
          const gH = s0.status === PS ? "◐" : "●", sF = `${gH} ${s0.status}${sg ? ` ${sg}` : ""}`
          const sA = W - (sL ? 10 + sL : 9) - ct.length - (pN0 ? sz(pS) : 0)
          const sX = sA < 1 ? "" : sw(sF) <= sA ? sF : sg && sw(`${gH} ${sg}`) <= sA ? `${gH} ${sg}` : clp(sg ? `${gH} ${sg}` : sL ? `${gH} ${s0.status}` : sF, sA)
          const sB = sL > 0 && el("box", { flexDirection: "row", ...FL, ...(sX && sw(sX) < sA ? P1 : {}) }, pG && tx(pG, pE ? cE : cW, FX), bt && tx(" · ", cM, FX), uS0 && tx(uS0, cW, FX))
          hd = rw(
            { onMouseDown: tF("open") }, tx(op ? "▾" : "▸", t0?.base, FX), tx("Swarm", t0?.base, BD),
            sX && tx(sX, ac ? cOk : iE(s0.pauseReason) ? cE : cW, sB ? SR : FL), sB, pN0, tx(ct, cM, FX),
          )
        }
        if (!op) return el("box", CL, hd)
        const cs = s0.coordinatorSessionId, tt = s0.title?.trim()
        const sb = !!cs && sid !== cs && ho(rw({ ...P2, onMouseUp: nv(cs) }, tx("← coord", cP, FX), tt && tx("·", cM, FX), tt && tx(clp(tt, W - 12), cM, FL)))
        const rT = sp.clockPaused || !ac ? (s0.pausedAt ?? s0.endedAt ?? sp.endedAt ?? Date.now()) : Date.now()
        const mn = Math.max(0, Math.round((rT - s0.createdAt) / 6e4))
        const pc = Math.max(0, sp.budgetPct ?? 0, s0.maxMinutes > 0 ? (mn / s0.maxMinutes) * 100 : 0, s0.maxTokens > 0 ? (s0.tokensUsed / s0.maxTokens) * 100 : 0)
        const fl = pc <= 0 ? 0 : Math.min(4, Math.ceil(Math.min(100, pc) / 25))
        const qN = sp.queuedCount ?? qW, uT = um ? `· ${um}u` : "", bT = sp.barriers ? `· ${sp.barriers}b` : ""
        const bA = W - 7 - sz(uT) - sz(bT), qL = qN ? `${qN}q` : ""
        const qT = qL ? (bA - qL.length - 3 >= 14 ? `· ${qL}` : bA - qL.length - 1 >= 14 ? qL : "") : ""
        const bu = rw(
          P2, el("box", H, fl && tx("━".repeat(fl), pc >= 100 ? cE : pc >= 80 ? cW : cI), fl < 4 && tx("─".repeat(4 - fl), cM)),
          tx(clp(`${mn}/${s0.maxMinutes}m · ${fT(s0.tokensUsed)}`, Math.max(1, bA - sz(qT))).replace(/[ ·]+…$/, "…"), cM, SR), uT && tx(uT, cW, FX), bT && tx(bT, cI, FX), qT && tx(qT, cM, FX),
        )
        const bx = sp.barrierTargets?.length ? fB(sp.barrierTargets, W - 8) : ""
        const br = bx ? rw(P2, tx("wait:", cM, FX), tx(bx, cI, FL)) : 0
        const so = [...ws].sort((a, b) => rk(a) - rk(b)), lW: RpcWorker[] = [], sW: RpcWorker[] = []
        let mN = 0
        for (const w of so) {
          if (iS(w) && !(w.sessionId && sid === w.sessionId)) { sW.push(w); if (iM(w)) mN++ }
          else lW.push(w)
        }
        const cF = so.length > 6 && sW.length >= 2, shS = gF("settled")
        const rs0 = (cF && !shS ? lW : so).map((w) => {
          const s = w.state, cr = !!(w.sessionId && sid === w.sessionId), dw = s === "killed" || s === "stopped", mg = iM(w)
          const pe = iE(w.pauseReason), gc = s === "working" ? cOk : s === PS ? (pe ? cE : cW) : cM
          const wp = s === PS && w.pauseReason ? PT[w.pauseReason] ?? "" : ""
          const tS = `${String((w.turns ?? w.turnsUsed ?? 0) + (s === "working" ? 1 : 0)).padStart(2)}t`, tl = mg ? "wt✓" : w.workspace === WT ? "wt " : "  ·"
          const mL = sz(wp) + tS.length + 4, nm = clp((w.name || "?").replace(/^@/, ""), Math.max(4, W - 5 - mL)), mA0 = W - 6 - sw(nm) - mL
          const rl = el("box", H, wp && tx(wp, pe ? cE : cW, FX), wp && tx(" ", cM, FX), tx(`${tS} `, cM, FX), tx(tl, mg ? cOk : cM, FX))
          const r = rw(
            { ...(cr ? P0 : P2), [BG]: cr ? sl : undefined, ...(w.sessionId ? { onMouseUp: nv(w.sessionId) } : {}) },
            cr && tx("▸", cP, FX), tx(GL[s] ?? "×", gc, FX),
            tx(nm, cr ? cP : dw ? cM : t0?.base, { ...(mA0 >= 5 ? SR : FL), ...(cr ? { attributes: 1 } : {}) }),
            mA0 >= 5 && tx(clp(sh(w.model), mA0), cM, FL), rl,
          )
          return cr ? r : ho(r)
        })
        let fd: unknown = 0
        if (cF) {
          const eN = sW.length - mN, dt = mN && eN ? ` (${mN} wt✓ · ${eN} end)` : mN ? ` (${mN} wt✓)` : ""
          fd = ho(rw({ ...P2, onMouseDown: tF("settled") }, tx(clp(`${shS ? "▾" : "▸"} +${sW.length} settled${shS ? "" : dt}`, W - 2), cM, FL)))
        }
        return el("box", CL, hd, sb, bu, br, ...rs0, fd)
      })
      return rt
    },
  })
  if (typeof off === "function") offs.push(off)

  return async () => {
    if (dead) return
    dead = true
    if (ka != null) globalThis.clearInterval?.(ka)
    sf(() => rpc.bye?.(cli, lc()))
    for (const o of offs.splice(0)) try { o() } catch {}
    snS.clear(); bs.clear()
  }
}

export default { id: "opencode-ultraswarm.tui", setup }
