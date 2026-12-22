import { readBoard } from "./board.ts"
import {
  COORDINATOR_CHARTER, WORKER_CHARTER, canInjectDelta as cID, ensureCoordinatorCharter, ensureWorkerCharter,
  getCoordinatorCharter as gCC, getWorkerCharter as gWC,
  removeSystemBlock as rSB, stripSwarmTaggedParts, upsertEphemeralDelta,
} from "./charter.ts"
import { autoTitle as aT, createSwarmCommand, type DiffCommandReply } from "./commands.ts"
import { loadConfig } from "./config.ts"
import { checkFileAccess, heartbeatLeases, pathsOverlap as pOv } from "./leases.ts"
import { getRegistry, type InstanceSlot } from "./registry.ts"
import { buildBoardSnapshot, SWARM_RPC, type RpcSnapshot, type RpcWorker } from "./rpc.ts"
import { createRuntime, parseModelSpec, type SwarmRuntime } from "./runtime.ts"
import {
  execFile, fs, GIT_RO_ENV, isInsideRealRoot as iIR, isValidWorkerName as vWN, normalizeRelPath as nRp, path, WORKER_NAME_RE as WNR,
} from "./security.ts"
import { capSet } from "./store.ts"
import { createSwarmTools, type StatusPayload } from "./tools.ts"
import {
  EPHEMERAL_META_KEY as EK, PLUGIN_ID, TOOL_NAMES,
  type AddWaveWorkerSpec, type CallerContext, type MergeMode, type RecipeSpec, type RecipeWorkerSpec, type SwarmPlan, type SwarmRecord,
  type UiSnapshotInput, type V2Context, type WorkerDiffStat, type WorkerRecord,
} from "./types.ts"
import { tryGitHead, worktreeDiffStat, worktreesRoot } from "./worktree.ts"

type S = string; type N = number; type B = boolean; type U = unknown; type R = Record<S, U>
const [NAS, INH, KL, CH, RD, PB] = "no active swarm|inherit|killed|changed|read|post @coordinator [blocker]".split("|")
const O = Object, U0 = undefined, WK = "worktree", ST = "stopped", CO = "coordinator", W = "worker", oK = { ok: true as const }, NA = "unavailable"
const { join: pj, resolve } = path, iN = Number.isInteger
const iS = (v: U): v is S => typeof v === "string", iF = (v: U) => typeof v === "function", iA = Array.isArray
const oJ = (v: U): v is R => !!(v && typeof v === "object" && !iA(v)), ts = (v: U) => (iS(v) ? v.trim() : ""), lo = (v: U) => ts(v).toLowerCase()
const er = (m: S): never => { throw new Error(m) }
const M = <K = S, V = any>() => new Map<K, V>(), kF = (a: S, b = "") => `${a}\0${b}`, nw = Date.now, pf = () => performance.now()
const mS = (m: any) => (m.providerID && iS(m.providerID) ? `${m.providerID}/${m.id}` : m.id)

const SN = "[SWARM STOPPED: tools unloaded; run /swarm <task>]"
const WT = /^(?:(?:bigboy_)?(?:write|edit)|(?:apply_)?patch|(?:multi|notebook)_?edit|delete|remove|move|rename)$/
const BT = /^(?:board_(?:read|post)|swarm(?:_wait)?)$/
const PK = /^(?:(?:file|old|new|notebook)_?path|target_?file|dest(?:ination)?|path)$/i
const PU = /^(?:\*\*\*\s+(?:(?:Update|Add|Delete) File|Move to):|(?:---|\+\+\+)\s+(?:[ab]\/)?)\s*([^\t\r\n]+)$/gm
const GR = /^diff --git a\/(.+?) b\/(.+)$/gm
const nt = (e: R) => lo(e.tool).replace(/-/g, "_"), sf = (e: R) => `${e.sessionID ?? ""}`, cS = (w: any): S => w?.coordinatorSessionId || ""
const cl0 = (i: U): [U, U] => (oJ(i) ? [i.client, i.clientId] : [U0, U0])
const pt = <V>(m: Map<S, V>, k: S, v: V, n: N) => { !m.has(k) && m.size >= n && m.delete(m.keys().next().value!); m.set(k, v) }
const nz = <T extends object>(o: T) => (O.keys(o).length ? o : U0)
const op0 = (o: R) => O.fromEntries(O.entries(o).filter(([, v]) => v))
const uw = (ws: readonly WorkerRecord[]) => ws.filter((w) => w.worktreePath && !w.mergedAt && w.state !== KL)
const um = (ws: readonly WorkerRecord[]) => uw(ws).map(({ name, branch, worktreePath }) => ({ name, branch, worktreePath }))
const sl0 = (ws: readonly WorkerRecord[]) => ws.filter((w) => /^(?:killed|stopped)$/.test(w.state) || (w.workspace === WK && w.mergedAt != null)).length
const iw = (dd: S, d: S) => { const r = worktreesRoot(dd); return fs.existsSync(r) && iIR(d, r) && resolve(d) !== resolve(r) }
const xP = (i: U) => {
  if (!oJ(i)) return [] as S[]
  const o: S[] = [], a = (v: U) => { const s = ts(v).replace(/^"(.*)"$/, "$1").trim(); s && !/^\/?dev\/null$/.test(s) && o.push(s) }
  const sc = (x: R) => { for (const k in x) PK.test(k) && a(x[k]) }
  sc(i)
  for (const l of [i.files, i.edits]) if (iA(l)) for (const x of l) iS(x) ? a(x) : oJ(x) && sc(x)
  for (const k of ["patchText", "patch", "diff"]) {
    const t = i[k]; if (!iS(t)) continue
    for (const r of [PU, GR]) { r.lastIndex = 0; for (let m: RegExpExecArray | null; (m = r.exec(t));) { a(m[1]); m[2] && a(m[2]) } }
  }
  return o
}

const RR = /^[a-z0-9][a-z0-9_-]{0,31}$/i, sL = (v: U, n: N) => ts(v).slice(0, n)
const clN = (v: U) => lo(v).replace(/^@/, "")
const sA = (v: U, l = 0) => (iA(v) ? v.map((x) => (l ? clN(x) : ts(x))).filter(Boolean) : [])
const exS = (w: { name: S; tasks?: readonly S[]; n?: N }) => {
  const tn = w.tasks?.length ?? 0, n = tn || (w.n ?? 1)
  if (tn > 64 || !iN(n) || n < 1 || n > 64) er(`bad n/tasks: ${w.name}`)
  return n > 1 || tn ? Array.from({ length: n }, (_, k) => `${w.name}-${k + 1}`) : [w.name]
}
const tSort = <T extends { name: S; dependsOn?: readonly S[]; tasks?: readonly S[]; n?: N }>(items: readonly T[], ex?: ReadonlySet<S>, f?: (m: S) => never) => {
  const bad = f ?? er, by = M<S, T>(), mk = M<S, N>(), ord: T[] = [], anc = M<S, Set<S>>()
  for (const w of items) {
    by.has(w.name) && bad(`dup ${w.name}`); by.set(w.name, w)
    for (const s of exS(w)) by.set(s, w)
  }
  const vs = (w: T): Set<S> => {
    const c = mk.get(w.name) ?? 0; if (c === 2) return anc.get(w.name)!; c && bad(`cycle ${w.name}`); mk.set(w.name, 1)
    const s = new Set<S>()
    for (const dp of w.dependsOn ?? []) {
      const t = by.get(dp)
      if (!t) { if (ex?.has(dp)) continue; bad(`dep ${dp}`) }
      s.add(t!.name); for (const a of vs(t!)) s.add(a)
    }
    mk.set(w.name, 2); anc.set(w.name, s); ord.push(w); return s
  }
  for (const w of items) vs(w)
  return { ord, anc }
}
const gRS = async (rr: S, dd: S, hasGit: B) => {
  let br = "-", dy = false
  if (hasGit) {
    const out = await new Promise<S>((res) => execFile(
      "git", ["-c", "core.fsmonitor=false", "status", "--porcelain", "-b", "--untracked-files=no"],
      { cwd: rr, timeout: 1500, windowsHide: true, env: { ...process.env, ...GIT_RO_ENV } },
      (e, o) => res(e ? "" : `${o || ""}`),
    ))
    const ls = out.split(/\r?\n/).filter(Boolean)
    if (ls[0]?.startsWith("## ")) {
      const h = ls[0].slice(3).split("...")[0].trim()
      br = h && !/^(?:No commits yet|HEAD\b)/i.test(h) ? h.slice(0, 64) : "-"
    }
    dy = ls.some((l) => !l.startsWith("## "))
  }
  let top: S[] = []
  try { top = fs.readdirSync(rr).filter((n) => !/^(?:\.git|node_modules)$/.test(n)).sort().slice(0, 12) } catch {}
  return `Repo: git=${hasGit ? "yes" : "no"} branch=${br} dirty=${dy ? "yes" : "no"} default_ws=${hasGit ? WK : INH} top=[${top.join(",")}]`
}
const xLeases = (w: AddWaveWorkerSpec, cnt: N) => {
  const o = [...(w.leases ?? [])], sl0 = w.shardLeases ?? w.shard_leases ?? []
  for (let k = 0; k < cnt; k++) for (const p of sl0) o.push(p.replace(/\{i\}/g, `${k + 1}`).replace(/\{task\}/g, w.tasks?.[k] ?? ""))
  return o
}
const BR: Record<S, RecipeSpec> = O.fromEntries((
  "feature|Plan,impl,verify|arch::Plan~impl:1,arch:Build+test @arch~verify:impl:Audit @impl;" +
  "review|Review|correctness::Logic~security::Security~synth:correctness,security:Synth @correctness @security;" +
  "redteam|Audit|recon::Surface~exploit:recon:Repro @recon~harden:exploit:Fix @exploit;" +
  "bugfix|Fix|repro::Repro~fix:1,repro:Fix+test @repro~check:fix:Verify @fix"
).split(";").map((r) => {
  const [name, description, ws] = r.split("|")
  return [name, {
    name, description, title: name[0].toUpperCase() + name.slice(1),
    workers: ws.split("~").map((x): RecipeWorkerSpec => {
      const [n, m, b] = x.split(":"), ps = m ? m.split(",") : [], wt = ps[0] === "1", dp = wt ? ps.slice(1) : ps
      return { name: n, workspace: wt ? WK : INH, ...op0({ leases: wt && ["."], readOnly: !wt, dependsOn: dp.length && dp }), brief: `${b}: {{task}}` } as RecipeWorkerSpec
    }),
  }]
}))
const lS0 = (p: S) => fs.lstatSync(p, { throwIfNoEntry: false })
const lR = (r: S, rr: S): RecipeSpec => {
  const name = lo(r), b = (m: S): never => er(`recipe ${name || r}: ${m}`)
  RR.test(name) || b("name")
  const op = pj(resolve(rr), ".opencode"), sd = pj(op, "swarms"), fp = pj(sd, `${name}.json`), st = lS0(fp)
  if (!st) return O.hasOwn(BR, name) ? BR[name] : b(`unknown (${O.keys(BR)})`)
  ;([st, lS0(sd), lS0(op)].some((x) => x?.isSymbolicLink()) || !iIR(fp, sd)) && b("path")
  ;(st.isFile() && st.size <= 16384) || b(">16KB")
  let d: any; try { d = JSON.parse(fs.readFileSync(fp, "utf8")) } catch { b("JSON") }
  const rw = oJ(d) && iA(d.workers) ? d.workers : []; (rw.length && rw.length <= 32) || b("workers")
  const ws: RecipeWorkerSpec[] = [], sn = new Set<S>()
  for (const w of rw) {
    oJ(w) || b("worker")
    const n = clN(w.name), br = ts(w.brief), wk = w.workspace
    if (!vWN(n) || sn.has(n) || !br || br.length > 4e3 || (wk != null && wk !== INH && wk !== WK)) b(n)
    const ls = sA(w.leases).slice(0, 64), dp = sA(w.dependsOn ?? w.depends_on, 1); sn.add(n)
    ws.push({
      name: n, brief: br, workspace: wk === WK ? WK : INH,
      ...op0({ leases: ls.length && ls, dependsOn: dp.length && dp, readOnly: (w.readOnly ?? w.read_only) === true, role: sL(w.role, 48), roleLabel: sL(w.roleLabel ?? w.role_label, 64), tier: sL(w.tier, 32), model: sL(w.model, 120) }),
    } as RecipeWorkerSpec)
  }
  const { ord } = tSort(ws, U0, b)
  return { name, description: sL(d.description, 160) || name, ...op0({ title: sL(d.title, 80) }), workers: ord }
}

const mR = (sw: SwarmRecord, ws: readonly WorkerRecord[], head: N, budgetPct: N, barriers: N, barrierTargets: S[], unmerged: N, ex: any = {}): RpcSnapshot => {
  const s = sl0(ws), qn = ex.queuedCount ?? ws.filter((w) => w.state === "queued").length, pv = ex.planView, aP = iA(pv)
  const pT = ex.planTotal ?? (aP ? pv.length : 0), pD = ex.planDone ?? (aP ? pv.filter((t: any) => t.status === "done").length : 0)
  const bOn = iA(ex.blockedOn) ? ex.blockedOn : ws.filter((w) => !!w.pendingPrompt).map((w) => w.name)
  const pC = ex.permCount ?? bOn.length
  const eM = op0({ endedAt: ex.endedAt ?? sw.endedAt, endedReason: ex.endedReason ?? sw.endedReason })
  const { id, title = "", status, coordinatorSessionId, createdAt, maxMinutes, tokensUsed, maxTokens, turnsUsed, pauseReason, pausedAt } = sw
  return {
    swarm: { id, title, status, coordinatorSessionId, createdAt, maxMinutes, tokensUsed, maxTokens, turnsUsed, ...op0({ pauseReason, pausedAt }), ...eM },
    head, budgetPct, barriers, barrierTargets, unmerged,
    workers: ws.map(({ name, sessionId = "", state, model = null, turnsUsed: t, workspace: w, mergedAt = null, pauseReason: p = null, readOnly, roleLabel, salvageRef, baseRef, deps, pendingPrompt, queuedReason, retryInfo }): RpcWorker => ({
      name, sessionId: !sessionId || sessionId.startsWith("queued:") ? "" : sessionId, state, model, turnsUsed: t, turns: t,
      workspace: w, ws: w, mergedAt, pauseReason: p, ...op0({ readOnly, roleLabel, salvageRef, baseRef, deps: deps?.length && deps, pendingPrompt, queuedReason, retryInfo }),
    })),
    clockPaused: !!(ex.clockPaused ?? sw.clockPaused ?? status !== "active"), settled: s, settledCount: s,
    ...(pT > 0 && { planDone: pD, planTotal: pT, ...op0({ planView: aP && pv }) }),
    ...op0({ queuedCount: qn, permCount: pC, blockedOn: bOn.length && bOn, postStop: !!(ex.postStop || sw.postStop) }), ...eM,
  }
}

export async function setup(ctx?: V2Context): Promise<() => Promise<void>> {
  if (!ctx?.session || !ctx.tool) return async () => {}
  const lc = ctx.location, dir = lc?.directory || lc?.project?.directory || process.cwd()
  const cfg = loadConfig(dir, ctx.options), g = getRegistry(), sl = g.register(dir, ctx, cfg), dr = sl.dir
  const { sessions: ss, sessionOwners: so, runtimes: rt0, callers: cs, stoppedCoords: sc, rpcTimers: rT, lastSwarms: lS, diffCache: dC } = g
  const ds: any[] = [], dg = M<S, N>(), r0 = M<S, [S, S]>(), df = M<S, any>(), D = (s: InstanceSlot) => s.dataDirKey, P = (s: InstanceSlot) => s.dataDir, gS = (b: any): S => b.swarmId
  const sC = (i: S, p: CallerContext) => { const n = { ...cs.get(i), ...p }; (n.model || n.agent || n.variant) && pt(cs, i, n, 256) }
  const tr = async (p?: Promise<any>) => { const r = await p?.catch(() => 0); iF(r?.dispose) && ds.push(() => r.dispose()) }
  const H = (x: any, k: S, f: any) => tr(x?.hook?.(k, f)), T = (x: any, f: (d: any) => void) => tr(x?.transform?.((d: any) => iF(d?.add) && f(d)))
  const iD = (k: S) => g.instanceForDataDir(k), hC = () => g.hasActiveClient(), st = (s: InstanceSlot) => g.getStore(P(s), D(s))
  const rB = (s: InstanceSlot, i: S, x?: R) => readBoard(st(s), { swarmId: i, limit: 500, maxBytes: 262144, ...x })
  const ow = (i?: S) => { const k = i && so.get(i); return (k && iD(k)) || sl }, G = (i: S) => (i ? ss.get(i) : U0), rq = (i: S) => G(i) ?? er(NAS)
  const lG = (i: S) => (i ? g.getLastSwarmForSession(i) : null)
  const gr = (k: S) => rt0.get(k) as SwarmRuntime | undefined, hR = () => !!(hC() && g.rpcReg?.emit), gC = () => g.getContextForDir(dr) ?? ctx
  const bD = (k: S, i?: S) => {
    g.clearDiffCache(k, i); const p = kF(k, i)
    if (i) return pt(dg, p, (dg.get(p) ?? 0) + 1, 64), void df.delete(p)
    for (const x of dg.keys()) x.startsWith(p) && dg.set(x, (dg.get(x) ?? 0) + 1)
    for (const x of df.keys()) x.startsWith(p) && df.delete(x)
  }
  const gD = async (s: InstanceSlot, i: S, rr: S, ws: readonly WorkerRecord[]) => {
    const us = uw(ws).filter((w) => w.workspace === WK); if (!us.length) return U0
    const k = kF(D(s), i), h = dC.get(k); if (h && pf() - h.at < 3e3) return nz(h.stats)
    const gn = dg.get(k) ?? 0, fl = df.get(k); if (fl?.g === gn) return fl.p
    const p = (async () => {
      const o: Record<S, WorkerDiffStat> = {}; let j = 0
      await Promise.all([0, 1, 2, 3].slice(0, us.length).map(async () => {
        for (let w; (w = us[j++]);) { const d: any = await worktreeDiffStat({ ...w, repoRoot: rr, dataDir: P(s) }).catch(() => 0); d && (o[w.name] = d) }
      }))
      ;(dg.get(k) ?? 0) === gn && pt(dC, k, { at: pf(), stats: o }, 32)
      return nz(o)
    })().finally(() => df.get(k)?.p === p && df.delete(k))
    df.set(k, { g: gn, p }); return p
  }
  const bT = (rt: SwarmRuntime, i: S, bs: ReadonlyArray<{ waitFor?: S[]; afterSeq?: N }>) => {
    const o: S[] = []
    for (const b of bs) if (b.waitFor?.length) for (const t of rt.pendingTargets(i, b.waitFor, b.afterSeq ?? 0)) if (iS(t) && t && !o.includes(t) && o.push(t) >= 16) return o
    return o
  }
  const rL = (l?: UiSnapshotInput | null) => (l?.swarm ? mR(l.swarm, l.workers, l.headSeq ?? 0, l.swarm.budgetPct ?? 0, 0, [], l.unmerged ?? uw(l.workers).length, { ...l, postStop: true, clockPaused: true }) : null)
  const rS = (i: S, k: S, c0?: S) => {
    const rt: any = gr(k), sn = rt?.getStatus(i), a = !!sn && sn.swarm.status !== ST
    if (!a) { const l = lS.get(k); if (l?.swarm && (l.swarm.id === i || (c0 && cS(l.swarm) === c0))) return rL(l) }
    if (!sn) return null
    const bs = sn.barriers ?? [], ws = sn.workers
    return mR(sn.swarm, ws, sn.head, sn.budgetPct ?? 0, bs.length, a && bs.length && rt ? bT(rt, i, bs) : [], uw(ws).length, { ...sn, ...op0({ clockPaused: !a, planView: sn.planView ?? rt?.derivePlanView?.(i) }) })
  }
  const tR = (i: S) => { const b = G(i); if (b) { const s = ow(i); rs(s); return rS(gS(b), D(s), i) }; return rL(lG(i)) }
  const qC = (i: S, k: S, h?: S) => {
    if (!i || !hR()) return
    const c = h || r0.get(i)?.[1] || [...ss].find(([, b]) => gS(b) === i && b.role === CO)?.[0] || cS(lS.get(k)?.swarm)
    r0.set(i, [k, c]); if (rT.has(i)) return
    const tm = setTimeout(() => {
      rT.delete(i); const m = r0.get(i); r0.delete(i); if (!hC()) return
      const sn = rS(i, m?.[0] ?? k, m?.[1] ?? c), t0 = cS(sn?.swarm) || m?.[1] || c
      t0 && void g.emitRpc(CH, { sessionID: t0, snapshot: sn })
    }, 150)
    tm.unref?.(); rT.set(i, tm)
  }
  const eR = (k: S, d: U) => {
    if (!hR() || !oJ(d)) return
    const v = d.swarmId ?? d.id, i = iS(v) ? v : "", c = cS(d) || (iA(d.sids) && iS(d.sids[0]) ? d.sids[0] : "")
    i ? qC(i, k, c) : c && G(c) && qC(gS(G(c)), k, c)
  }
  const rs = (s: InstanceSlot) => {
    const k = D(s), c = gr(k); if (c) return c
    const rt = createRuntime({
      store: st(s), config: s.config, recovered: g.recovered,
      getCtx: (i) => (i ? g.getContextForSession(i, s.ctx) : g.getContextForDir(s.dir)),
      bindSession: (i, b) => g.bindSession(i, b, k), unbindSession: (i) => g.unbindSession(i), getBinding: G,
      getCaller: (i) => cs.get(i), onModelChanged: (i, r) => sC(i, { model: mS(r), variant: r.variant }),
      onSwarmsChanged: (n) => g.setDirActiveCount(k, n),
      onSwarmStopped: (c0, r) => { r !== "coordinator_deleted" && capSet(sc, c0, 128) },
      emitUi: (ev, d) => {
        const jo = oJ(d)
        if (ev === "toast" && hR() && jo) return void g.emitRpc("toast", d)
        ev === "checkpoint.updated" && bD(k, jo && iS(d.swarmId) ? d.swarmId : U0)
        if (ev === "swarm.updated" && jo && d.status === ST && iS(d.id)) {
          const i = d.id, sn: any = rt.getStatus(i)
          if (sn) {
            const { swarm, workers, leases, head, budgetPct, planView } = sn
            const em = { clockPaused: true, postStop: true, endedAt: swarm.updatedAt || nw(), endedReason: iS(d.reason) ? d.reason : ST, settledCount: sl0(workers) }
            g.setLastSwarm(k, {
              swarm: { ...swarm, budgetPct, ...em }, workers, leases, messages: rB(s, i).messages, headSeq: head, barriers: [], unmerged: uw(workers).length,
              ...op0({ diffStats: nz(dC.get(kF(k, i))?.stats ?? {}), planView }), ...em,
            })
          }
          g.releaseSwarmLock(k, i); bD(k, i)
        }
        eR(k, d)
      },
    })
    rt0.set(k, rt); return rt
  }
  const ro = (i: S) => rs(ow(i)), op = (i: S, k: S, ...a: U[]) => (ro(i) as any)[k](gS(rq(i)), ...a)
  const wD = async (i: S, k: S, ...a: U[]) => { const s = ow(i), d = gS(rq(i)), r = await (rs(s) as any)[k](d, ...a); bD(D(s), d); return r }
  const fn = (k: S) => (i: S, ...a: U[]) => (ro(i) as any)[k]?.(i, ...a), oF = (k: S) => (i: S, ...a: U[]) => op(i, k, ...a), wF = (k: S) => (i: S, ...a: U[]) => wD(i, k, ...a)
  const gSt = (i: S): StatusPayload | null => { const b = G(i), n = b ? ro(i).getStatus(gS(b)) : null; return n ? { ok: true, ...n, unmerged: um(n.workers) } : null }
  const sS = async (i: S, f?: B, sk?: B) => {
    const s = ow(i), b = G(i); if (!b) return { stopped: false }
    const rt = rs(s), sw = gS(b), stopped = await rt.stopSwarm(sw, ST, f, sk && b.role === CO), sn = rt.getStatus(sw)
    bD(D(s), sw); return { stopped, unmerged: sn ? um(sn.workers) : [] }
  }
  const lV = (rt: any, i: S) => rt.getLatestSwarmStatus?.({ ...op0({ sessionID: i }), omitMsgs: true })
  const bM = (i: S, x: any) => !i || (!!x?.swarm && (cS(x.swarm) === i || !!x.workers?.some((w: any) => w.sessionId === i)))
  const tS = (i: S) => {
    const s = ow(i), k = D(s), c0 = iD(k) ?? s, rt: any = rs(c0), l = i ? lG(i) : lS.get(k)
    const lv = i && ss.has(i) ? U0 : lV(rt, i)
    return [c0, rt, l, (G(i)?.swarmId) || (bM(i, lv) && lv?.swarm?.id) || l?.swarm?.id || ""] as const
  }
  const qR = async (i: S, k: S, a: U, f: R, rK: S) => {
    const [, rt, , tg] = tS(i), r = tg ? await rt[k]?.(tg, ...(iA(a) ? a : [a])) : U0
    return { ok: !!r?.ok, ...f, ...(r?.worker && { worker: r.worker }), [rK]: iS(r?.[rK]) ? r[rK] : "", ...op0({ truncated: !!r?.truncated, error: tg ? r?.error ?? (!r ? NA : "") : NAS }) }
  }
  const gd = async (i: S, w0: U, sv?: B): Promise<DiffCommandReply> => {
    const w = lo(w0)
    return WNR.test(w) ? qR(i, "getWorkerDiff", [w, !!sv], { worker: w }, "diff") as Promise<DiffCommandReply> : { ok: false, worker: w, diff: "", error: "invalid worker" }
  }
  const gp = async (i: S, q0: U) => (iN(q0) && (q0 as N) > 0 ? qR(i, "getSpoolMessage", q0, { seq: q0 }, "body") : { ok: false, seq: 0, body: "", error: "invalid seq" })
  const sh = {
    ctx: { get model() { return gC().model }, get session() { return gC().session } } as V2Context, getStatus: gSt,
    killWorker: (i: S, n: S, f?: B) => wD(i, "killWorker", n, KL, f), mergeWorker: wF("merge") as (i: S, n: S, m: MergeMode, g?: S) => any,
    switchModel: async (i: S, n: S | undefined, m: S, f?: B) => {
      const s = ow(i), b = G(i); if (b) return rs(s).switchModel(gS(b), n, m, U0, f)
      if (n) er(NAS)
      const r = parseModelSpec(m, s.config.tiers) ?? er(`invalid model: ${m}`)
      await g.getContextForSession(i, s.ctx)?.session?.switchModel?.({ sessionID: i, model: r })
      sC(i, { model: mS(r), variant: r.variant }); return { ok: true, model: r }
    },
  }
  const cl = (e: R) => oJ(e) && !g.seenHookEvents.has(e) && (g.seenHookEvents.add(e), true), cI = (e: R) => (cl(e) ? sf(e) : "")
  const wb = (i: S, b: any) => { const s = ow(i); return { i, b, s, st: st(s) } }
  const pl = (x: any, t: S) => t === "board_read" && gr(D(x.s))?.isPollingRead(x.i)
  const hb = (x: any, t?: N) => heartbeatLeases(x.st, gS(x.b), x.b.name, x.s.config.lease_ttl_ms, t)
  const bS = async (s: InstanceSlot, si = ""): Promise<UiSnapshotInput> => {
    const k = D(s), c0 = iD(k) ?? s, lv0 = lV(rs(c0), si), lv = bM(si, lv0) ? lv0 : null
    if (!lv?.swarm) return (si ? lG(si) : lS.get(k)) || { swarm: null, headSeq: 0, workers: [], leases: [], messages: [], barriers: [], unmerged: 0 }
    const { swarm: sw, workers: ws } = lv, d0 = lv.diffStats ?? await gD(c0, sw.id, sw.repoRoot, ws)
    return { ...lv, messages: rB(c0, sw.id).messages, unmerged: lv.unmerged ?? uw(ws).length, settledCount: lv.settledCount ?? sl0(ws), ...op0({ diffStats: d0 }) }
  }
  const ri = (i: U) => (g.touchClient(...cl0(i)), oJ(i) ? ts(i.sessionID) : "")
  const s0 = ss.size
  await g.hydrateAsync(P(sl), D(sl), Math.max(12e4, sl.config.stall_nudge_ms))
  const fr = await g.ensureRpc(SWARM_RPC, {
    snapshot: async (i: U) => { const d = ri(i); return d ? tR(d) : null },
    board: async (i: U) => { const d = ri(i), sn = await bS(ow(d), d); return sn.swarm ? buildBoardSnapshot(sn) : null },
    diff: async (i: U) => gd(ri(i), oJ(i) ? i.worker : "", !!(oJ(i) && i.salvage)),
    spool: async (i: U) => gp(ri(i), oJ(i) ? i.seq : 0),
    control: async (i: U) => {
      const no = (message: S) => ({ ok: false, message }), d = ri(i); if (!d) return no("missing sessionID")
      const s = ow(d), cf = (rs(s) as any).applyControl; if (!iF(cf)) return no(NA)
      try { const r = await cf({ ...(i as R), sessionID: d }); /^(?:merge(?:_all)?|kill|stop|respawn)$/.test(ts((i as R).action)) && bD(D(s)); return r }
      catch (e: any) { return no(e?.message ?? `${e}`) }
    },
    doctor: async (i: U) => g.diagnose(ow(ri(i))), ping: async (i: U) => (ri(i), oK), bye: async (i: U) => (g.dropClient(...cl0(i)), oK),
  })
  ;(ss.size > s0 || fr) && g.rpcReg && await g.emitRpc(CH, { sessionID: "*", snapshot: null })
  const oE = async (tp: S, d: R) => {
    if (tp === "global.disposed") return g.dropClient()
    const i = `${d.sessionID ?? (d.form as any)?.sessionID ?? (d.info as any)?.id ?? ""}`, e = tp.startsWith("session.") ? tp.slice(8) : ""
    i && (e === "deleted" ? (sc.delete(i), cs.delete(i)) : e === "agent.selected" && ts(d.agent) && sC(i, { agent: ts(d.agent) }))
    const k = i ? so.get(i) : "", s = k ? iD(k) : U0; if (!s) return
    if (e === "moved" && iS(d.directory)) { const b = G(i); if (b?.role === W && b.worktreePath) { if (!iw(P(s), d.directory)) return; b.worktreePath = d.directory } }
    const rt = rs(s); if (e === "idle") return void rt.onTurnEnd?.(i)
    await rt.onEvent(tp, d)
  }
  g.setWatchdog(async (j) => { g.ensureEventPump(oE); for (const k of [...g.activeDirs.keys()]) { const s = iD(k); s && await rs(s).tickWatchdog(j) } })
  g.ensureEventPump(oE)
  await T(ctx.tool, (d) => {
    for (const x of createSwarmTools({
      ...sh, config: cfg, resolveBinding: (i) => G(i) ?? null, getCurrentModel: (i) => cs.get(i)?.model ?? null,
      isParkedTurn: (i) => !!gr(D(ow(i)))?.isParkedTurn?.(i),
      getBreakers: (i) => gr(D(ow(i)))?.getDiagSnapshot().breakers ?? [], setTitle: oF("setTitle"), setPlan: fn("setPlan"),
      stopSwarm: (i, f) => sS(i, f, true), postMessage: fn("post"), wait: fn("wait"),
      addWorker: async (i, a: any, ca) => {
        const c = cs.get(i), rt: any = ro(i), cal = { ...c, agent: c?.agent || ca }, fE = (error: S) => ({ ok: false, error })
        if (!iA(a.workers)) return rt.addWorkers(i, a, cal)
        if (a.name != null || a.brief != null) return fE("Pass workers[] OR name+brief, not both.")
        const rw = a.workers as AddWaveWorkerSpec[]; if (!rw.length || rw.length > 32) return fE("workers[] 1..32")
        const id = gS(rq(i)), sn = rt.getStatus(id); if (!sn) return fE(NAS)
        const ws0 = sn.workers, ex = new Set<S>(ws0.map((w: WorkerRecord) => w.name)), lc = ws0.filter((w: WorkerRecord) => w.state !== KL).length
        const se = new Set<S>(), nm0: any[] = [], aS: S[] = [], rr = sn.swarm.repoRoot
        for (const x of rw) {
          if (!oJ(x)) return fE("wave item must be object")
          const n = clN(x.name), br = ts(x.brief), ro0 = (x.readOnly ?? x.read_only) === true, tk = iA(x.tasks) ? x.tasks : U0
          if ((x.n !== U0 && (typeof x.n !== "number" || !iN(x.n) || x.n < 1 || x.n > 64)) || (tk && tk.length > 64)) return fE(`bad n/tasks for ${n}`)
          const dp = sA(x.dependsOn ?? x.depends_on, 1), sls = exS({ name: n, tasks: tk, n: x.n })
          if (!vWN(n) || sls.some((s) => !vWN(s))) return fE(`invalid worker name: ${x.name}`)
          for (const s of sls) { if (ex.has(s) || se.has(s)) return fE(`worker exists: ${s}`); se.add(s); aS.push(s) }
          if (!br || br.length > 16e3) return fE(`brief required for ${n}`)
          if (!ro0 && !tk?.length && br.length < 30) return fE(`writer brief too short for ${n}: files, verify, done`)
          const md = ro0 || (x.leaseMode ?? x.lease_mode) === RD ? RD : "write", bR = ts(x.baseRef ?? x.base_ref ?? x.adopt)
          const ls = md === "write" ? xLeases(x, sls.length).map((p) => (p === "." ? "" : nRp(p, rr)?.replace(/\/+$/, "") ?? null)) : []
          if (ls.includes(null)) return fE(`bad lease for ${n}`)
          nm0.push({
            ...x, name: n, brief: br, readOnly: ro0, dependsOn: dp.length ? dp : U0, roleLabel: sL(x.roleLabel ?? x.role_label ?? x.role, 64) || U0,
            model: x.model ?? a.model, tier: x.tier ?? a.tier, ...(bR && { baseRef: bR.startsWith("@") ? clN(bR) : bR }), __ls: ls as S[],
          })
        }
        if (sn.swarm.spawnsThisTurn + aS.length > 64) return fE("max_spawns (64)")
        if (lc + aS.length > cfg.max_total) return fE(`max_total (${cfg.max_total})`)
        let sr: { ord: any[]; anc: Map<S, Set<S>> }; try { sr = tSort(nm0, ex) } catch (e: any) { return fE(e?.message ?? `${e}`) }
        const { ord, anc } = sr
        for (let p = 0; p < ord.length; p++) for (let q = p + 1; q < ord.length; q++) {
          const u = ord[p], v = ord[q]; if (anc.get(u.name)?.has(v.name) || anc.get(v.name)?.has(u.name)) continue
          for (const x of u.__ls) for (const y of v.__ls) if (pOv(x, y)) return fE(`write lease overlap: ${u.name} vs ${v.name} (${x || "."})`)
        }
        if (a.dryRun ?? a.dry_run) return { ok: true, dryRun: true, names: aS, count: aS.length }
        const cr: S[] = [], ow0: WorkerRecord[] = [], oQ: S[] = []
        const rb = async (err: S, fw: S, r?: any) => {
          const k = D(ow(i)), rbF: S[] = []
          for (const n of [...cr].reverse()) {
            const rr0 = await rt.rollbackWorker(id, n).catch((e: any) => ({ ok: false, error: e?.message ?? `${e}` }))
            if (!rr0?.ok) rbF.push(n)
          }
          cr.length && (bD(k, id), qC(id, k, i))
          const okRb = rbF.length ? cr.filter((n) => !rbF.includes(n)) : cr
          return { ...fE(err), ...op0({ hint: r?.hint, conflicts: r?.conflicts, rollbackFailed: rbF.length && rbF }), failedWorker: fw, rolledBack: okRb }
        }
        for (const { __ls, ...sp } of ord) try {
          const r = await rt.addWorkers(i, sp, cal); if (!r?.ok) return await rb(r?.reason ?? r?.error ?? "wave spawn failed", sp.name, r)
          for (const w of r.workers ?? []) { cr.push(w.name); ow0.push(w) }
          for (const qn of r.queued ?? []) oQ.push(qn)
        } catch (e: any) { return await rb(e?.message ?? `${e}`, sp.name) }
        return { ok: true, workers: ow0, ...(oQ.length && { queued: oQ }) }
      },
      readBoard: (i, a) => { const id = gS(rq(i)), s = ow(i), r = readBoard(st(s), { swarmId: id, ...a }), h = rs(s).noteBoardRead(i, id, a, r); return h ? { ...r, hint: h } : r },
    })) d.add(x)
  })
  await T(ctx.command, (d) => {
    d.add(createSwarmCommand({
      ...sh, getRepoRoot: () => dr, stopSwarm: sS, killAll: (i, f) => wD(i, "killAll", KL, f),
      isActive: (i) => ss.has(i), hasActiveClient: hC, listModels: (i) => ro(i).listModels?.() ?? [], getDiff: gd,
      getBoard: (i, o) => {
        const [c0, rt, l, tg] = tS(i), sn = tg ? rt.getStatus(tg) : null, sw = sn?.swarm ?? l?.swarm; if (!sw) return null
        const br = rB(c0, sw.id, { limit: o.limit, ...(o.since != null && { since: o.since }), ...op0({ from: o.worker }), maxBytes: 131072 })
        return { swarm: sw, workers: sn?.workers ?? l?.workers ?? [], leases: sn?.leases ?? [], messages: br.messages, headSeq: br.head }
      },
      diagnose: (i, p) => g[p ? "pruneDoctor" : "diagnose"](ow(i)), writeReport: (i) => g.writeReport(ow(i)),
      respawnWorker: async (i, n, m) => { const s = ow(i), r = await (rs(s) as any).respawnWorker?.(i, n, m); bD(D(s), G(i)?.swarmId); return r ?? { ok: false, error: NA } },
      notify: (message, variant, sessionID) => hR() && g.emitRpc("toast", { title: "Swarm", message, variant, sessionID }),
      saveCheckpoint: wF("saveCheckpoint"), listCheckpoints: oF("listCheckpoints"),
      restoreCheckpoint: (i, c, f) => wD(i, "restoreCheckpoint", c, { force: f }),
      pause: oF("pause"), resume: (i, a) => op(i, "resume", a.name, a.extend), steer: oF("steer"),
      startSwarm: async (i, { task, repoRoot, title, recipe }) => {
        G(i)?.role === W && er("workers cannot start a nested swarm"); sc.delete(i)
        const s = ow(i), rr = repoRoot ?? s.dir, rc0 = recipe ? lR(recipe, rr) : null, k = D(s)
        const rt: any = rs(s), ex = rt.getSwarmBySession(i); ex || await rt.checkStartPolicy?.(i)
        const gh = await tryGitHead(rr, P(s)), repoSnapshot = ex ? U0 : await gRS(rr, P(s), !!gh)
        const rc = rc0 && !gh ? { ...rc0, workers: rc0.workers.map((w) => (w.workspace === WK ? { ...w, workspace: INH as any } : w)) } : rc0
        const tt = (title ?? (rc ? `${rc.title ?? rc.name}${task ? `: ${aT(task)}` : ""}` : aT(task))).slice(0, 80)
        const sw = rt.startSwarm({ coordinatorSessionId: i, repoRoot: rr, title: tt }), sp: S[] = []
        lS.delete(k); g.acquireSwarmLock(P(s), k, sw.id).catch(() => 0)
        if (rc) {
          const { name: rN, description: rD, workers: rW } = rc
          rt.setPlan?.(i, { goal: { title: sw.title || rN, line: rD }, threads: rW.map(({ name, role, roleLabel }) => ({ id: name, title: roleLabel || role || name, tasks: [name] })) } as SwarmPlan)
          for (const w of rW) {
            const r = await rt.addWorkers(i, { ...w, brief: w.brief.replace(/\{\{task\}\}/g, () => task || rD) }, cs.get(i))
            r?.ok === false && er(`recipe ${rN}/${w.name}: ${r.reason ?? r.error ?? "failed"}`); sp.push(w.name)
          }
        }
        return { swarm: sw, created: !ex, ...(repoSnapshot && { repoSnapshot }), ...(sp.length && { spawned: sp }) }
      },
    }))
  })
  await H(ctx.session, "context", (ev: R) => {
    if (!cl(ev)) return
    const i = sf(ev), b = G(i), { model: m, agent, tools, system: sy, messages: ms } = ev as any
    if (i) {
      const p: CallerContext = {}, s0 = ts(m), ag = ts(agent)
      oJ(m) && iS(m.id) ? ((p.model = mS(m)), ts(m.variant) && (p.variant = m.variant as S)) : s0 && (p.model = s0)
      ag && (p.agent = ag); (p.model || ag) && sC(i, p)
      b && p.model && ro(i).syncModelFromContext?.(i, (oJ(m) ? m : p.model) as any)
    }
    const hd: readonly S[] = !b ? TOOL_NAMES : b.role === W ? ["swarm"] : []
    hd.length && tools && (iA(tools) ? (ev.tools = tools.filter((t) => !hd.includes(iS(t) ? t : t?.name))) : oJ(tools) && hd.forEach((k) => delete tools[k]))
    iA(sy) && (b?.role === CO ? ensureCoordinatorCharter(sy) : b?.role === W ? ensureWorkerCharter(sy) : sy.length && (rSB(sy, gCC()), rSB(sy, COORDINATOR_CHARTER), rSB(sy, gWC()), rSB(sy, WORKER_CHARTER)))
    if (iA(ms) && ms.length) { const d = b ? ro(i).buildContextDelta(i, cID(ms)) : i && sc.delete(i) ? SN : ""; d && upsertEphemeralDelta(ms, d) }
  })
  await H(ctx.session, "retry", async (ev: R) => { const i = cI(ev); i && ss.has(i) && await ro(i).onRetry(i, ev) })
  await H(ctx.session, "compaction", (ev: R) => {
    if (!cl(ev)) return
    const i = sf(ev), ms = ev.messages as any[]; i && ss.has(i) && ro(i).noteCompaction(i)
    if (!iA(ms)) return
    stripSwarmTaggedParts(ms)
    for (let j = ms.length; j--;) {
      const m = ms[j], md = m?.metadata
      if (md?.[EK] !== true || md.bigboyEphemeral) continue
      !iA(m.content) || !m.content.length ? ms.splice(j, 1) : delete md[EK]
    }
  })
  await H(ctx.tool, "execute.before", (ev: R) => {
    const i = cI(ev), b = G(i); if (!b) return; const t = nt(ev), wt = WT.test(t)
    if (b.role === CO) { wt && er('coordinator cannot edit directly; call swarm({action:"add", workers:[...]})'); return }
    const x = wb(i, b), si = gS(b), nm = b.name; pl(x, t) || hb(x); if (!wt) return
    const w = rs(x.s).getWorker(si, nm); w?.readOnly && er(`read-only worker cannot write; ${PB} instead`)
    const ps = xP(ev.input ?? ev.args); ps.length || er(`write tool ${t} missing path`)
    for (const tp of ps) {
      const r = checkFileAccess(x.st, { swarmId: si, worker: nm, repoRoot: b.worktreePath ?? b.repoRoot, targetPath: tp, mode: "write", requireOwnLease: w?.workspace === WK || U0 })
      r.ok || er(`${r.reason}; stay in leases or ${PB}`)
    }
  })
  await H(ctx.tool, "execute.after", (ev: R) => {
    const i = cI(ev), b = G(i); if (b?.role !== W) return; const x = wb(i, b), t = nt(ev), si = gS(b); if (pl(x, t)) return
    hb(x, nw()); rs(x.s).noteActivity?.(i)
    b.worktreePath && !BT.test(t) && bD(D(x.s), si)
  })
  let dn = 0
  return async () => { if (dn) return; dn = 1; for (const d of ds.splice(0)) try { await d() } catch {}; await g.release(sl) }
}
export { BR as BUILTIN_RECIPES, lR as loadSwarmRecipe }
export default { id: PLUGIN_ID, setup }
