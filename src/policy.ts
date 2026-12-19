import {
  POLICY_SYMBOL, REGISTRY_SYMBOL,
  type PolicyDecision, type RegistrySymbolApi, type SpawnNotifyInfo, type SpawnPolicyRequest, type SwarmPolicy,
} from "./types.ts"

export { POLICY_SYMBOL, REGISTRY_SYMBOL }
export type { PolicyDecision, RegistrySymbolApi, SpawnNotifyInfo, SpawnPolicyRequest, SwarmPolicy }

const policyList = (): SwarmPolicy[] => { const g = globalThis as Record<symbol, unknown>; return Array.isArray(g[POLICY_SYMBOL]) ? (g[POLICY_SYMBOL] as SwarmPolicy[]) : (g[POLICY_SYMBOL] = []) }
export const getSwarmPolicies = (): readonly SwarmPolicy[] => policyList()
export function unregisterSwarmPolicy(id: string): void { const l = policyList(), i = l.findIndex((p) => p.id === id); if (i >= 0) l.splice(i, 1) }
export function registerSwarmPolicy(policy: SwarmPolicy): () => void {
  const l = policyList(), i = l.findIndex((p) => p.id === policy.id); if (i >= 0) l[i] = policy; else l.push(policy)
  return () => unregisterSwarmPolicy(policy.id)
}
export async function isSessionHalted(rootSessionId: string): Promise<boolean> {
  for (const p of policyList()) if (p.isHalted) { try { if (await p.isHalted(rootSessionId)) return true } catch { return true } }
  return false
}
export function applyPolicyRedact(text: string, sessionId?: string): string {
  let out = text
  for (const p of policyList()) if (p.redact) { try { const n = p.redact(out, sessionId); if (typeof n === "string") out = n } catch {} }
  return out
}
export async function checkPolicyCanSpawn(req: SpawnPolicyRequest): Promise<{ allowed: boolean; reason?: string }> {
  for (const p of policyList()) if (p.canSpawn) {
    try {
      const r = await p.canSpawn(req)
      if (r === false) return { allowed: false, reason: `denied by policy ${p.id}` }
      if (r && typeof r === "object" && !r.allowed) return { allowed: false, reason: r.reason || `denied by policy ${p.id}` }
    } catch (e) { return { allowed: false, reason: `policy ${p.id} error: ${e instanceof Error ? e.message : String(e)}` } }
  }
  return { allowed: true }
}
export function notifyPolicySpawn(info: SpawnNotifyInfo): void {
  for (const p of policyList()) { try { p.onSpawn?.(info) } catch {} }
}
