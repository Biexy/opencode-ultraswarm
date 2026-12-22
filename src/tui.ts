// @ts-ignore host-provided by OpenCode TUI runtime
import { createElement, insert, setProp } from "@opentui/solid"
// @ts-ignore host-provided by OpenCode TUI runtime
import { createSignal } from "solid-js"
import { SWARM_RPC, type RpcChanged, type RpcSnapshot, type RpcToast, type RpcWorker } from "./rpc.ts"

type P = Record<string, unknown>
type SM = Map<string, RpcSnapshot | null>
const CAP = 128, PM = 24e4, BG = "backgroundColor", BL = "billing_exhausted", PS = "paused", WT = "worktree", WK = "working", QD = "queued", ST = "stopped", SD = "settled"
const fx: P = { flexShrink: 0 }, bd0: P = { ...fx, attributes: 1 }, h0: P = { flexDirection: "row", ...fx }
const sr: P = { flexShrink: 1, minWidth: 0, truncate: true }, fl: P = { flexGrow: 1, ...sr }
const rw0: P = { flexDirection: "row", gap: 1, minWidth: 0 }, cl0: P = { flexDirection: "column", width: "100%", minWidth: 0, paddingBottom: 1 }
const p0: P = { paddingLeft: 0 }, p1: P = { paddingLeft: 1 }, p2: P = { paddingLeft: 2 }
const PT: Record<string, string> = {
  [BL]: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst",
  budget: "bud", max_turns: "turn", interrupted: "int", halted: "halt", stalled: "stl", coordinator_failed: "err",
}
const GL: Record<string, string> = { [WK]: "●", waiting: "○", [PS]: "◐", [QD]: "◌" }
const WD = [[4352, 4447], [9001, 9002], [11904, 12350], [12352, 42191], [44032, 55203], [63744, 64255], [65040, 65135], [65281, 65376], [65504, 65510], [126976, 262141]]
const iE = (r?: string | null) => r === BL || r === "halted" || r === "coordinator_failed"
const iM = (w: RpcWorker) => w.workspace === WT && !!w.mergedAt
const iS = (w: RpcWorker) => w.state === ST || w.state === "killed" || (w.state === "waiting" && iM(w))
const pR = (w: any) => w.pauseReason, pP = (w: any) => w.pendingPrompt, sI = (w: any) => w.sessionId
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
const rk = (w: any) =>
  pP(w) ? -1 : w.state === WK ? 0 : w.state === PS ? (pR(w) === BL || pR(w) === "rate_limited" ? 1 : 2)
  : w.state === "waiting" ? (w.workspace === WT ? (w.mergedAt ? 6 : 3) : 4)
  : w.state === QD ? 5 : w.state === ST ? 7 : 8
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
const bx = (p: P, ...k: unknown[]) => el("box", p, ...k)
const rw = (p: P, ...k: unknown[]) => bx({ ...rw0, ...p }, ...k)
const tx = (s: string, fg?: unknown, p?: P) => el("text", { fg, wrapMode: "none", ...p }, s)
const ct0 = (v: unknown) => String(v || "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim()

export async function setup(ctx: any): Promise<() => Promise<void>> {
  if (!ctx?.ui?.slot || !ctx?.client?.rpc) return async () => {}
  let rpc: any
  try { rpc = ctx.client.rpc(SWARM_RPC) } catch { return async () => {} }
  if (!rpc) return async () => {}

  const cli = { client: "tui" as const, clientId: `tui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }
  const [sn, sS] = createSignal<SM>(new Map())
  const [uS, sU] = createSignal<P>({ open: 1 })
  const snS = new Set<string>(), bs = new Set<string>(), of0: Array<() => void> = []
  let dd = false, aS = "", gn = 0, lp = 0
  const lc = () => { const d = ctx.location?.directory ?? ctx.client?.directory; return d ? { location: { directory: d } } : undefined }
  const pg = (fc = false) => {
    const t = Date.now()
    if (dd || (!fc && t - lp < PM)) return
    lp = t
    try { Promise.resolve(rpc.ping?.(cli, lc())).catch(() => { lp = 0 }) } catch { lp = 0 }
  }
  const ev = (c: { size: number; keys(): IterableIterator<string>; delete(k: string): boolean }, pn?: string, dr?: Set<string>) => {
    if (c.size < CAP) return
    for (const k of c.keys()) if (k !== aS && k !== pn) { c.delete(k); dr?.delete(k); return }
    const k = c.keys().next().value; if (k !== undefined) { c.delete(k); dr?.delete(k) }
  }
  const mk = (s: string) => { if (!s) return; if (snS.has(s)) snS.delete(s); else ev(snS); snS.add(s) }
  const pt = (m: SM, k: string, v: RpcSnapshot | null, pn?: string) => { if (!k) return; if (m.has(k)) m.delete(k); else ev(m, pn, snS); m.set(k, v) }
  const sSn = (sid: string, sp: RpcSnapshot | null) => {
    const pv = (sn() as SM).get(sid), m = new Map<string, RpcSnapshot | null>(sn() as SM), cs = sp?.swarm.coordinatorSessionId
    if (sp) {
      for (const w of sp.workers) if (sI(w)) pt(m, sI(w), sp, cs)
      pt(m, sid, sp, cs); if (cs) pt(m, cs, sp, cs)
    } else {
      pt(m, sid, null)
      if (pv?.swarm?.id) for (const [k, v] of m) if (v?.swarm?.id === pv.swarm.id) m.set(k, null)
    }
    if (aS && m.has(aS)) { const av = m.get(aS)!; m.delete(aS); m.set(aS, av) }
    sS(m)
  }
  const en = (sid: string) => {
    if (dd || !sid || snS.has(sid) || bs.has(sid) || typeof rpc.snapshot !== "function") return
    const g = gn; bs.add(sid)
    Promise.resolve(rpc.snapshot({ sessionID: sid, ...cli }, lc()))
      .then((s) => { if (dd || g !== gn) return; mk(sid); sSn(sid, (s ?? null) as RpcSnapshot | null) })
      .catch(() => {}).finally(() => { if (g === gn) bs.delete(sid) })
  }
  const rs = () => { gn++; snS.clear(); bs.clear(); pg(true); if (aS) en(aS) }
  const nv = (id: string) => (e?: any) => {
    if (iL(e) && !ctx.renderer?.getSelection?.()?.getSelectedText?.()) ctx.ui?.router?.navigate?.({ type: "session", sessionID: id })
  }
  const bd = (src: any, e: string, fn: (raw?: any) => void) => {
    try { const o = src?.on?.(e, (r: any) => { if (!dd) fn(r) }); if (typeof o === "function") of0.push(o) } catch {}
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
      try { const s = ctx.storage?.store?.("view", { initial: { open: true, [SD]: false } }); if (s?.[0] && typeof s[1] === "function") st = s } catch {}
      const [bW, sB0] = createSignal(0), iK = (k: string) => k === "open" || k === SD
      const gF = (k: string) => (iK(k) && st ? (k === "open" ? st[0].open !== false : !!st[0][k]) : !!uS()[k])
      const tF = (k: string) => oD(() => {
        if (iK(k) && st) sf(() => st[1]((m: any) => { m[k] = !gF(k) }))
        else sU((v: P) => ({ ...v, [k]: !gF(k) }))
      })
      const rt = bx({ flexDirection: "column", width: "100%", minWidth: 0 })
      setProp(rt, "onSizeChange", (e?: any) => { if (dd) return; const w = nP(e?.width) || nP((rt as P).width); if (w && w !== bW()) sB0(w) })
      insert(rt, () => {
        const sid = typeof props?.sessionID === "function" ? props.sessionID() : props?.sessionID
        aS = sid ?? ""
        if (!sid) { setProp(rt, "visible", false); return null }
        en(sid)
        const sp = sn().get(sid), s0 = sp?.swarm, um = sp?.unmerged ?? 0
        const ip = !!(sp && s0?.status === ST && (sp.postStop || um > 0))
        if (!sp || !s0 || (s0.status !== "active" && s0.status !== PS && !ip)) { setProp(rt, "visible", false); return null }
        setProp(rt, "visible", true)
        const rw1 = nP(ctx.renderer?.width)
        const W = cW0(nP(props?.width) || nP(bW() || (rt as P).width) || nP(ctx.ui?.sidebarWidth) || (rw1 ? (rw1 <= 48 ? rw1 : Math.min(37, Math.round(rw1 * 0.28))) : 37))
        const th = ctx.theme, tb = th?.text?.base, tm = th?.text, fb = tm?.feedback, bg = th?.background, df = th?.diff, ws = sp.workers
        const L = ctx.themeMode === "light", sOk = fb?.success?.base, cI = L ? "#1D5FD6" : fb?.info?.base, lt = (a: unknown, b: unknown) => (L ? a ?? b : b)
        const cOk = L ? (df?.text?.added ?? (sOk ? th?.decrease?.(sOk, 3) : sOk) ?? sOk) : sOk
        const cP = lt(th?.syntax?.function ?? "#1D5FD6", tm?.action?.primary?.selected ?? cI), cE = lt(df?.text?.removed, fb?.error?.base)
        const cW = L ? "#945800" : fb?.warning?.base, cM = lt(df?.lineNumber?.text, tm?.muted), hv = lt(bg?.raised?.max, bg?.raised?.high), sl = bg?.selection ?? hv
        const ho = (r: any, b?: unknown) => {
          setProp(r, "onMouseOver", () => { if (hv !== undefined) setProp(r, BG, hv) })
          setProp(r, "onMouseOut", (e?: any) => { if (!iB(r, e)) setProp(r, BG, b) })
          return r
        }
        const op = gF(ip ? "post" : "open"), ac = s0.status === "active"
        const pT = sp.planTotal ?? 0, pD = sp.planDone ?? 0, pS = pT > 0 ? `${pD}/${pT}✓` : "", pN = pS && tx(pS, pD >= pT ? cOk : cM, fx), iC = (w: any) => !!(sI(w) && sid === sI(w))
        let hd: unknown, wk = 0, pn = 0, pN2 = (sp as any).permCount ?? 0, qW = 0, mA = 0, pE = iE(pR(s0)), pC0 = 0
        for (const w of ws) {
          if (pP(w)) pC0++
          if (w.state === WK) wk++
          else if (w.state === PS) { pn++; if (iE(pR(w))) pE = true }
          else if (w.state === QD) qW++
          if (iM(w)) mA++
        }
        pN2 = Math.max(pN2, pC0)
        if (ip) {
          const pC = `#${sp.head} · ${mA ? `${mA}wt✓` : `${ws.length}w`}`
          const n0 = pN && W - 9 - pC.length >= sz(pS) ? pN : 0, pM = W - 9 - pC.length - (n0 ? sz(pS) : 0)
          hd = rw(
            { onMouseDown: tF("post") }, tx("✓", um ? cW : cOk, fx), tx("Swarm", tb, bd0),
            pM > 0 && tx(clp(um ? `done · ${um}u` : "done", pM), um ? cW : cM, fl), n0, tx(pC, cM, fx),
          )
        } else {
          const sg = s0.status === PS && pR(s0) ? PT[pR(s0)] ?? "" : ""
          const pmG = pN2 ? `!${pN2}p` : "", pG = pn ? `!${pn}` : "", uS0 = um ? `${um}u` : ""
          const bs0 = op ? (pmG ? [pmG] : []) : [pmG, pG, uS0].filter(Boolean), sL = bs0.join(" · ").length, ct = `#${sp.head} · ${wk}/${ws.length}`
          const n0 = pN && W - (sL ? 10 + sL : 9) - ct.length >= sz(pS) + (sL ? 0 : 2) ? pN : 0
          const gH = s0.status === PS ? "◐" : "●", sF = `${gH} ${s0.status}${sg ? ` ${sg}` : ""}`
          const sA = W - (sL ? 10 + sL : 9) - ct.length - (n0 ? sz(pS) : 0)
          const sX = sA < 1 ? "" : sw(sF) <= sA ? sF : sg && sw(`${gH} ${sg}`) <= sA ? `${gH} ${sg}` : clp(sg ? `${gH} ${sg}` : sL ? `${gH} ${s0.status}` : sF, sA)
          const sB = sL > 0 && bx({ ...h0, ...fl, ...(sX && sw(sX) < sA ? p1 : {}) }, ...bs0.flatMap((t, i) => [i && tx(" · ", cM, fx), tx(t, t === pG && pE ? cE : cW, fx)]))
          hd = rw(
            { onMouseDown: tF("open") }, tx(op ? "▾" : "▸", tb, fx), tx("Swarm", tb, bd0),
            sX && tx(sX, ac ? cOk : iE(pR(s0)) ? cE : cW, sB ? sr : fl), sB, n0, tx(ct, cM, fx),
          )
        }
        if (!op) return bx(cl0, hd)
        const cs = s0.coordinatorSessionId, tt = s0.title?.trim()
        const sb = !!cs && sid !== cs && ho(rw({ ...p2, onMouseUp: nv(cs) }, tx("← coord", cP, fx), tt && tx("·", cM, fx), tt && tx(clp(tt, W - 12), cM, fl)))
        const rT = sp.clockPaused || !ac ? (s0.pausedAt ?? s0.endedAt ?? sp.endedAt ?? Date.now()) : Date.now()
        const mn = Math.max(0, Math.round((rT - s0.createdAt) / 6e4))
        const pc = Math.max(0, sp.budgetPct ?? 0, s0.maxMinutes > 0 ? (mn / s0.maxMinutes) * 100 : 0, s0.maxTokens > 0 ? (s0.tokensUsed / s0.maxTokens) * 100 : 0)
        const fy = pc <= 0 ? 0 : Math.min(4, Math.ceil(Math.min(100, pc) / 25))
        const qN = sp.queuedCount ?? qW, uT = um ? `· ${um}u` : "", bT = sp.barriers ? `· ${sp.barriers}b` : ""
        const bA = W - 7 - sz(uT) - sz(bT), qL = qN ? `${qN}q` : ""
        const qT = qL ? (bA - qL.length - 3 >= 14 ? `· ${qL}` : bA - qL.length - 1 >= 14 ? qL : "") : ""
        const bu = rw(
          p2, bx(h0, fy && tx("━".repeat(fy), pc >= 100 ? cE : pc >= 80 ? cW : cI), fy < 4 && tx("─".repeat(4 - fy), cM)),
          tx(clp(`${mn}/${s0.maxMinutes}m · ${fT(s0.tokensUsed)}`, Math.max(1, bA - sz(qT))).replace(/[ ·]+…$/, "…"), cM, sr), uT && tx(uT, cW, fx), bT && tx(bT, cI, fx), qT && tx(qT, cM, fx),
        )
        const br0 = sp.barrierTargets?.length ? fB(sp.barrierTargets, W - 8) : ""
        const br = br0 ? rw(p2, tx("wait:", cM, fx), tx(br0, cI, fl)) : 0
        const so = [...ws].sort((a, b) => rk(a) - rk(b)), lW: any[] = [], sW: any[] = [], pL: any[] = [], oL: any[] = []
        let mN = 0
        for (const w of so) {
          if (iS(w) && !pP(w) && !iC(w)) { sW.push(w); if (iM(w)) mN++ }
          else { lW.push(w); (iC(w) || pP(w) || w.state === PS ? pL : oL).push(w) }
        }
        const cF = so.length > 6 && sW.length >= 2, sS1 = gF(SD), cL = lW.length > 10 && !gF("live")
        const lV = cL ? [...pL, ...oL.slice(0, Math.max(0, 10 - pL.length))] : lW, lH = lW.length - lV.length
        const rs0 = (cF && !sS1 ? lV : [...lV, ...sW]).map((w: any) => {
          const s = w.state, cr = iC(w), dw = s === "killed" || s === ST, mg = iM(w), pm = pP(w), pr = pR(w)
          const pe = iE(pr), gc = pm ? cW : s === WK ? cOk : s === PS ? (pe ? cE : cW) : cM
          const wp = pm ? (pm.kind === "ask" ? "ask" : "perm") : (s === PS && pr ? PT[pr] ?? "" : "")
          const tS = `${String(w.turns ?? w.turnsUsed ?? 0).padStart(2)}t`, tl = mg ? "wt✓" : w.workspace === WT ? "wt " : "  ·"
          const mL = sz(wp) + tS.length + 4, nm = clp((w.name || "?").replace(/^@/, ""), Math.max(4, W - 5 - mL)), mA0 = W - 6 - sw(nm) - mL
          const rl = bx(h0, wp && tx(wp, pe && !pm ? cE : cW, fx), wp && tx(" ", cM, fx), tx(`${tS} `, cM, fx), tx(tl, mg ? cOk : cM, fx))
          const cl = !!sI(w)?.startsWith("ses"), mN0 = sh(w.model), lb = ct0(w.roleLabel)
          const md = s === QD ? (ct0(w.queuedReason) || lb || mN0) : W >= 44 && lb && mA0 >= 22 ? `${lb}·${mN0}` : mN0
          const r = rw(
            { ...(cr ? p0 : p2), [BG]: cr ? sl : undefined, ...(cl ? { onMouseUp: nv(sI(w)) } : {}) },
            cr && tx("▸", cP, fx), tx(pm ? "◐" : GL[s] ?? "×", gc, fx),
            tx(nm, cr ? cP : dw ? cM : tb, { ...(mA0 >= 5 ? sr : fl), ...(cr ? { attributes: 1 } : {}) }),
            mA0 >= 5 && tx(clp(md, mA0), cM, fl), rl,
          )
          return cr || !cl ? r : ho(r)
        })
        const tg = (k: string, s: string) => ho(rw({ ...p2, onMouseDown: tF(k) }, tx(clp(s, W - 2), cM, fl)))
        const eN = sW.length - mN, dt = mN && eN ? ` (${mN} wt✓ · ${eN} end)` : mN ? ` (${mN} wt✓)` : ""
        return bx(cl0, hd, sb, bu, br, ...rs0, lH > 0 && tg("live", `▸ +${lH} active/${QD}`), cF && tg(SD, `${sS1 ? "▾" : "▸"} +${sW.length} ${SD}${sS1 ? "" : dt}`))
      })
      return rt
    },
  })
  if (typeof off === "function") of0.push(off)

  return async () => {
    if (dd) return
    dd = true
    if (ka != null) globalThis.clearInterval?.(ka)
    sf(() => rpc.bye?.(cli, lc()))
    for (const o of of0.splice(0)) try { o() } catch {}
    snS.clear(); bs.clear()
  }
}

export default { id: "opencode-ultraswarm.tui", setup }
