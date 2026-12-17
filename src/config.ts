import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SwarmConfig } from "./types.ts"

const KEYS = new Set(["data_dir", "max_concurrent", "max_total", "max_turns_per_worker", "default_workspace", "lease_ttl_ms", "stall_nudge_ms", "ui_idle_ttl_ms", "budget", "tiers", "fallback_models", "redact_patterns"])
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v))
const clampInt = (v: unknown, fb: number, lo: number, hi: number): number => { const n = typeof v === "number" ? Math.trunc(v) : Number.NaN; return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb }
const readJsonOpt = (file: string): Record<string, unknown> => {
  if (!fs.existsSync(file)) return {}
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); return isObj(parsed) ? parsed : {}
}
const strList = (v: unknown, max: number, maxLen = 200) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= maxLen).map((x) => x.trim()).slice(0, max) : []
export const expandHome = (raw: string): string =>
  raw === "~" ? os.homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(os.homedir(), raw.slice(2)) : raw
export const defaultDataDir = (): string => {
  const envDir = process.env.ULTRASWARM_DATA_DIR?.trim()
  return envDir ? path.resolve(expandHome(envDir)) : path.join(os.homedir(), ".local", "share", "opencode-ultraswarm")
}
export const defaultConfig = (): SwarmConfig => ({
  data_dir: defaultDataDir(), max_concurrent: 3, max_total: 16, max_turns_per_worker: 25,
  default_workspace: "inherit", lease_ttl_ms: 600_000, stall_nudge_ms: 180_000, ui_idle_ttl_ms: 900_000,
  budget: { max_minutes: 45, max_tokens: 2_000_000 }, tiers: {}, fallback_models: [], redact_patterns: [],
})
export function normalizeConfig(raw: Record<string, unknown> = {}): SwarmConfig {
  const base = defaultConfig()
  for (const k of Object.keys(raw)) if (!KEYS.has(k) && k !== "$schema") throw new Error(`Unknown config key: ${k}`)
  const b = isObj(raw.budget) ? raw.budget : {}
  const maxCost = typeof b.max_cost_usd === "number" && Number.isFinite(b.max_cost_usd) && b.max_cost_usd > 0 ? b.max_cost_usd : undefined
  const tiers: Record<string, string> = {}
  if (isObj(raw.tiers)) for (const [k, v] of Object.entries(raw.tiers)) if (typeof v === "string" && v.trim()) tiers[k] = v.trim()
  const maxConc = clampInt(raw.max_concurrent, base.max_concurrent, 1, 8)
  return {
    data_dir: typeof raw.data_dir === "string" && raw.data_dir.trim() ? path.resolve(expandHome(raw.data_dir.trim())) : base.data_dir,
    max_concurrent: maxConc, max_total: Math.max(maxConc, clampInt(raw.max_total, base.max_total, 1, 64)),
    max_turns_per_worker: clampInt(raw.max_turns_per_worker, base.max_turns_per_worker, 1, 100),
    default_workspace: raw.default_workspace === "worktree" ? "worktree" : "inherit",
    lease_ttl_ms: clampInt(raw.lease_ttl_ms, base.lease_ttl_ms, 10_000, 3_600_000),
    stall_nudge_ms: clampInt(raw.stall_nudge_ms, base.stall_nudge_ms, 15_000, 1_800_000),
    ui_idle_ttl_ms: clampInt(raw.ui_idle_ttl_ms, base.ui_idle_ttl_ms, 30_000, 3_600_000),
    budget: { max_minutes: clampInt(b.max_minutes, base.budget.max_minutes, 1, 480), max_tokens: clampInt(b.max_tokens, base.budget.max_tokens, 10_000, 50_000_000), ...(maxCost !== undefined ? { max_cost_usd: maxCost } : {}) },
    tiers, fallback_models: strList(raw.fallback_models, 8), redact_patterns: strList(raw.redact_patterns, 16),
  }
}
export const userConfigDir = (): string => {
  const oc = process.env.OPENCODE_CONFIG_DIR?.trim()
  if (oc) return path.resolve(expandHome(oc))
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  return xdg ? path.join(path.resolve(expandHome(xdg)), "opencode") : path.join(os.homedir(), ".config", "opencode")
}
export function loadConfig(repoDir?: string, overrides?: Record<string, unknown>): SwarmConfig {
  const g = readJsonOpt(path.join(userConfigDir(), "ultraswarm.json"))
  const p = repoDir ? readJsonOpt(path.join(repoDir, ".opencode", "ultraswarm.json")) : {}
  const o = isObj(overrides) ? overrides : {}
  const merged: Record<string, unknown> = { ...g, ...p, ...o }
  if (g.budget || p.budget || o.budget) merged.budget = { ...(isObj(g.budget) ? g.budget : {}), ...(isObj(p.budget) ? p.budget : {}), ...(isObj(o.budget) ? o.budget : {}) }
  return normalizeConfig(merged)
}
