import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isUncOrDevicePath as iU, unwrapWinVerbatim as uw } from "./security.ts"
import type { SwarmConfig } from "./types.ts"

type S = string; type N = number; type Rec = Record<S, unknown>
const pR = path.resolve, pJ = path.join, H = os.homedir, E = process.env, fin = Number.isFinite
const io = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v)
const ts = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const pn = (v: unknown) => (typeof v === "number" && fin(v) && v > 0 ? v : undefined)
const ci = (v: unknown, fb: N, lo: N, hi: N) => { const n = typeof v === "number" ? Math.trunc(v) : NaN; return fin(n) ? Math.min(hi, Math.max(lo, n)) : fb }
const rj = (f: S): Rec => { if (!fs.existsSync(f)) return {}; const p: unknown = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); return io(p) ? p : {} }
const sl = (v: unknown, m: N) => Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" && x.length <= 200 && x.trim() ? [x.trim()] : [])).slice(0, m) : []
const eH = (r: S) => r === "~" ? H() : r.startsWith("~/") || r.startsWith("~\\") ? pJ(H(), r.slice(2)) : r
const sD = (r: S) => { const s = r.trim(); if (iU(s)) throw new Error("Invalid data_dir: UNC or device"); return pR(eH(uw(s))) }
const dD = () => { const e = ts(E.ULTRASWARM_DATA_DIR); return e ? sD(e) : pJ(H(), ".local", "share", "opencode-ultraswarm") }
const uC = () => {
  const o = ts(E.OPENCODE_CONFIG_DIR); if (o) return pR(eH(o))
  const x = ts(E.XDG_CONFIG_HOME); return x ? pJ(pR(eH(x)), "opencode") : pJ(H(), ".config", "opencode")
}
function nC(raw: Rec = {}): SwarmConfig {
  const b = io(raw.budget) ? raw.budget : {}, mc = pn(b.max_cost_usd), tiers: Record<S, S> = {}, dd = ts(raw.data_dir), c = ci(raw.max_concurrent, 3, 1, 8)
  if (io(raw.tiers)) for (const [k, v] of Object.entries(raw.tiers)) { const t = ts(v); if (t) tiers[k] = t }
  const res: SwarmConfig = {
    data_dir: "", max_concurrent: c, max_total: Math.max(c, ci(raw.max_total, 16, 1, 64)), max_turns_per_worker: ci(raw.max_turns_per_worker, 25, 1, 100),
    default_workspace: raw.default_workspace === "worktree" ? "worktree" : "inherit", lease_ttl_ms: ci(raw.lease_ttl_ms, 6e5, 1e4, 36e5),
    stall_nudge_ms: ci(raw.stall_nudge_ms, 18e4, 15e3, 18e5), ui_idle_ttl_ms: ci(raw.ui_idle_ttl_ms, 9e5, 3e4, 36e5),
    budget: { max_minutes: ci(b.max_minutes, 45, 1, 480), max_tokens: ci(b.max_tokens, 2e6, 1e4, 5e7), ...(mc ? { max_cost_usd: mc } : {}) },
    tiers, fallback_models: sl(raw.fallback_models, 8), redact_patterns: sl(raw.redact_patterns, 16),
  }
  for (const k of Object.keys(raw)) if (!(k in res) && k !== "$schema") throw new Error(`Unknown config key: ${k}`)
  res.data_dir = dd ? sD(dd) : dD(); return res
}
const dC = () => nC()
function mB(gb: Rec, pb: Rec, ob: Rec) {
  const out: Rec = { ...gb }
  for (const [k, df] of [["max_minutes", 45], ["max_tokens", 2e6]] as const) { const p = pn(pb[k]); if (p) out[k] = Math.min(pn(gb[k]) ?? df, p) }
  const gc = pn(gb.max_cost_usd), pc = pn(pb.max_cost_usd), mc = gc && pc ? Math.min(gc, pc) : gc ?? pc
  if (mc) out.max_cost_usd = mc
  return { ...out, ...ob }
}
export function loadConfig(repoDir?: S, overrides?: Rec): SwarmConfig {
  const g = rj(pJ(uC(), "ultraswarm.json")), p: Rec = repoDir ? { ...rj(pJ(repoDir, ".opencode", "ultraswarm.json")) } : {}
  delete p.data_dir
  const o = io(overrides) ? overrides : {}, m: Rec = { ...g, ...p, ...o }, bO = (x: Rec) => (io(x.budget) ? x.budget : {})
  if (g.budget || p.budget || o.budget) m.budget = mB(bO(g), bO(p), bO(o))
  return nC(m)
}
export { eH as expandHome, dD as defaultDataDir, dC as defaultConfig, nC as normalizeConfig, uC as userConfigDir }
