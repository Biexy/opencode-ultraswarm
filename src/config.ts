import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDisallowedMergePath as badM, isUncOrDevicePath as iU, unwrapWinVerbatim as uw } from "./security.ts"
import type { SwarmConfig } from "./types.ts"

type S = string; type N = number; type R = Record<S, unknown>
const pR = path.resolve, pJ = path.join, H = () => (process.platform === "win32" ? ts(E.USERPROFILE) || ts(E.HOME) : ts(E.HOME)) || os.homedir(), E = process.env, fin = Number.isFinite, LP = "worktree_link_paths", OC = "opencode"
const io = (v: unknown): v is R => !!v && typeof v === "object" && !Array.isArray(v)
const ts = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const pn = (v: unknown) => (typeof v === "number" && fin(v) && v > 0 ? v : undefined)
const ci = (v: unknown, fb: N, lo: N, hi: N) => { const n = typeof v === "number" ? Math.trunc(v) : NaN; return fin(n) ? Math.min(hi, Math.max(lo, n)) : fb }
const rj = (f: S): R => { if (!fs.existsSync(f)) return {}; const p: unknown = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); return io(p) ? p : {} }
const sl = (v: unknown, m: N) => Array.isArray(v) ? v.flatMap((x) => { const s = ts(x); return s && x.length <= 200 ? [s] : [] }).slice(0, m) : []
const eH = (r: S) => r === "~" ? H() : r.startsWith("~/") || r.startsWith("~\\") ? pJ(H(), r.slice(2)) : r
const sD = (r: S) => { const s = r.trim(); if (iU(s)) throw new Error("Invalid data_dir: UNC or device"); return pR(eH(uw(s))) }
const dD = () => { const e = ts(E.ULTRASWARM_DATA_DIR); return e ? sD(e) : pJ(H(), ".local", "share", `${OC}-ultraswarm`) }
const uC = () => {
  const o = ts(E.OPENCODE_CONFIG_DIR); if (o) return pR(eH(o))
  const x = ts(E.XDG_CONFIG_HOME); return x ? pJ(pR(eH(x)), OC) : pJ(H(), ".config", OC)
}
const vLp = (v: unknown) => {
  if (v === undefined) return
  const er = (m = "") => { throw new Error(`Invalid ${LP}${m ? `: ${m}` : ""}`) }
  if (!Array.isArray(v)) er()
  const o: S[] = [], sn = new Set<S>()
  for (const x of v as unknown[]) {
    const s = ts(x), n = s.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "")
    if (!s || (x as S).length > 200 || iU(s) || /^[\\/]/.test(s) || s.includes(":") || /(?:^|\/)\.{0,2}(?:\/|$)/.test(n) || badM(n)) er(s)
    if (!sn.has(n)) { sn.add(n); o.push(n); if (o.length >= 16) break }
  }
  return o
}
function nC(raw: R = {}): SwarmConfig {
  const b = io(raw.budget) ? raw.budget : {}, mc = pn(b.max_cost_usd), tiers: Record<S, S> = {}, dd = ts(raw.data_dir), c = ci(raw.max_concurrent, 8, 1, 32)
  if (io(raw.tiers)) for (const [k, v] of Object.entries(raw.tiers)) { const t = ts(v); if (t) tiers[k] = t }
  const r: SwarmConfig = {
    data_dir: "", max_concurrent: c, max_total: Math.max(c, ci(raw.max_total, 64, 1, 128)), max_turns_per_worker: ci(raw.max_turns_per_worker, 25, 1, 100),
    default_workspace: raw.default_workspace === "worktree" ? "worktree" : "inherit", lease_ttl_ms: ci(raw.lease_ttl_ms, 6e5, 1e4, 36e5),
    stall_nudge_ms: ci(raw.stall_nudge_ms, 18e4, 15e3, 18e5),
    budget: { max_minutes: ci(b.max_minutes, 45, 1, 480), max_tokens: ci(b.max_tokens, 2e6, 1e4, 5e7), ...(mc ? { max_cost_usd: mc } : {}) },
    tiers, fallback_models: sl(raw.fallback_models, 8), redact_patterns: sl(raw.redact_patterns, 16),
  }
  for (const k of Object.keys(raw)) if (!Object.hasOwn(r, k) && k !== "$schema" && k !== LP && k !== "ui_idle_ttl_ms") throw new Error(`Unknown config key: ${k}`)
  const lp = vLp(raw[LP]); if (lp) r[LP] = lp
  r.data_dir = dd ? sD(dd) : dD(); return r
}
const dC = () => nC(), bO = (x: R) => (io(x.budget) ? x.budget : {})
function mB(gb: R, pb: R, ob: R) {
  const o: R = { ...gb }, mn = Math.min
  for (const [k, df] of [["max_minutes", 45], ["max_tokens", 2e6]] as const) { const p = pn(pb[k]); if (p) o[k] = mn(pn(gb[k]) ?? df, p) }
  const gc = pn(gb.max_cost_usd), pc = pn(pb.max_cost_usd), mc = gc && pc ? mn(gc, pc) : gc ?? pc
  if (mc) o.max_cost_usd = mc
  return { ...o, ...ob }
}
export function loadConfig(repoDir?: S, ov?: R): SwarmConfig {
  const g = rj(pJ(uC(), "ultraswarm.json")), p: R = repoDir ? { ...rj(pJ(repoDir, `.${OC}`, "ultraswarm.json")) } : {}, o = io(ov) ? ov : {}
  delete p.data_dir
  const m: R = { ...g, ...p, ...o }
  if (g.budget || p.budget || o.budget) m.budget = mB(bO(g), bO(p), bO(o))
  return nC(m)
}
export { eH as expandHome, dD as defaultDataDir, dC as defaultConfig, nC as normalizeConfig, uC as userConfigDir }
