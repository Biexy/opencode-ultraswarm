import { POLICY_SYMBOL as PS, REGISTRY_SYMBOL as RS, type PolicyDecision, type RegistrySymbolApi, type SpawnNotifyInfo, type SpawnPolicyRequest, type SwarmPolicy } from "./types.ts"

const gL = (): SwarmPolicy[] => { const g = globalThis as Record<symbol, unknown>; return Array.isArray(g[PS]) ? (g[PS] as SwarmPolicy[]) : (g[PS] = []) }
const rm = (id: string) => { const l = gL(), i = l.findIndex((p) => p.id === id); if (i >= 0) l.splice(i, 1) }
const ad = (p: SwarmPolicy) => { const l = gL(), i = l.findIndex((x) => x.id === p.id); i < 0 ? l.push(p) : (l[i] = p); return () => rm(p.id) }
const hlt = async (r: string) => {
  for (const p of gL()) if (p.isHalted) try { if (await p.isHalted(r)) return true } catch { return true }
  return false
}
const red = (t: string, s?: string) => {
  for (const p of gL()) if (p.redact) try { const n = p.redact(t, s); if (typeof n === "string") t = n } catch {}
  return t
}
const cS = async (q: SpawnPolicyRequest): Promise<{ allowed: boolean; reason?: string }> => {
  for (const p of gL()) if (p.canSpawn) try {
    const r = await p.canSpawn(q)
    if (r === false || (r && typeof r === "object" && !r.allowed)) return { allowed: false, reason: (r && typeof r === "object" && r.reason) || `denied by policy ${p.id}` }
  } catch (e) { return { allowed: false, reason: `policy ${p.id} error: ${e instanceof Error ? e.message : e}` } }
  return { allowed: true }
}
const nS = (i: SpawnNotifyInfo) => { for (const p of gL()) try { p.onSpawn?.(i) } catch {} }

export {
  PS as POLICY_SYMBOL, RS as REGISTRY_SYMBOL, gL as getSwarmPolicies, rm as unregisterSwarmPolicy,
  ad as registerSwarmPolicy, hlt as isSessionHalted, red as applyPolicyRedact, cS as checkPolicyCanSpawn, nS as notifyPolicySpawn,
}
export type { PolicyDecision, RegistrySymbolApi, SpawnNotifyInfo, SpawnPolicyRequest, SwarmPolicy }
