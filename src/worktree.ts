import { execFile, spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { assertValidWorkerName as aWn, isCaseInsensitiveFs as cIf, isDisallowedMergePath as badM, isInsideRealRoot as iIR, normalizeRelPath as nRp, unwrapWinVerbatim as uw } from "./security.ts"
import type { MergeMode, SalvageInfo, UiDiffFile, WorkerDiffStat, WorkspaceMode } from "./types.ts"

type S = string; type N = number; type B = boolean; type SN = S | null; type P<T> = Promise<T>
type WR = { repoRoot: S; dataDir: S; worktreePath?: SN; branch?: SN; baseRef?: SN }
type WN = { cwd: S; dataDir: S; swarmId: S; workerName: S; baseRef?: S; worktreeLinkPaths?: readonly S[]; worktree_link_paths?: readonly S[] }
interface GO { ms?: N; nc?: B; ro?: B; sym?: B; env?: Record<S, S>; in?: S }
export interface WorkspaceInfo { workspace: WorkspaceMode; directory: S; repoRoot: SN; branch: SN; baseRef: SN }
export interface WorktreeInspection { exists: B; dirtyFiles: S[]; branchSha: SN; baseSha: SN; aheadCount: N; clean: B }
export interface MergeResult { ok: B; mode: MergeMode; clean: B; merged: B; files: S[]; violations: S[]; conflicts: S[]; dirtyFiles?: S[]; tree?: S; commit?: S; reason?: S }
export interface ParsedDiffNumstat { files: N; ins: N; del: N; entries: UiDiffFile[]; truncated: B }

const WIN = process.platform === "win32", PE = process.env, { resolve: pR, join: pJ, dirname: pD } = path
const { existsSync: ex, rmSync: rm, readdirSync: rd, statSync: stS, lstatSync: lS, rmdirSync: rmd } = fs, WT = "worktree", US = "ultraswarm", RP = "rev-parse", AU = "already up to date"
const SW_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i, RF_RE = /^[a-z0-9][a-z0-9._/-]{0,199}$/i, SH_RE = /^[0-9a-f]{7,64}$/i, CK_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i
const NM_RE = /^(\d+|-)\t(\d+|-)\t(.*)$/, R_MS = [150, 400, 900, 2e3], R_RE = /E(?:PERM|BUSY|NOTEMPTY|ACCES)|(?:Permission|Access is) denied|Directory not empty|cannot remove|being used/i
const NE = ["--no-ext-diff", "--no-textconv"], DF = ["--no-renames", ...NE], RO: GO = { ro: true }, UE = `${US}@local`
const IE = { GIT_AUTHOR_NAME: US, GIT_AUTHOR_EMAIL: UE, GIT_COMMITTER_NAME: US, GIT_COMMITTER_EMAIL: UE }
const acC = new Map<S, B>(), cfC = new Map<S, S>(), lks = new Map<S, P<void>>()
const BC = "core.fsmonitor=false,gc.auto=0,gc.autoDetach=false,core.packedRefsTimeout=5000,core.longpaths=true".split(",")

const slp = (ms: N) => new Promise<void>((r) => setTimeout(r, ms)), eM = (e: any) => String(e?.message ?? e), wR = (d: S) => pJ(pR(d), `${WT}s`)
const ns = (p: S) => (WIN ? path.toNamespacedPath(pR(p)) : p), mk = (d: S) => (fs.mkdirSync(d, { recursive: true, mode: 0o700 }), d)
const rdD = (d: S) => rd(d, { withFileTypes: true }), rmF = (p: S, rt?: 1) => rm(ns(p), { recursive: true, force: true, ...(rt ? { maxRetries: 6, retryDelay: 250 } : {}) })
const pC = <V>(m: Map<S, V>, k: S, v: V) => { if (m.size >= 64) m.delete(m.keys().next().value!); m.set(k, v) }
const ck = (re: RegExp, v: S, k: S) => { if (!re.test(v)) throw new Error(`bad ${k}: ${v}`); return v }
const aSw = (v: S) => ck(SW_RE, v, "swarmId"), aSh = (v: S) => ck(SH_RE, v, "sha"), aRf = (v: S) => { if (v.includes("..")) throw new Error(`bad ref: ${v}`); return ck(RF_RE, v, "ref") }
const bL = (s: S) => Buffer.byteLength(s), to = (f: () => void, ms: N) => { const t = setTimeout(f, ms); t.unref?.(); return t }
const clP = (s: S, l?: B) => { const n = s.replace(/\\/g, "/").replace(/^\.\//, ""); return l ? n.toLowerCase() : n }, zS = (s: S) => s.split("\0")
const inR = (p: S, r: S) => iIR(p, r) && pR(p) !== pR(r), tS = async <T>(f: () => P<T>, fb: T) => { try { return await f() } catch { return fb } }
const rH0 = (c: S, d: S, r: S) => gT(c, d, [RP, "--verify", r]), rm0 = (p: S) => { try { rm(p, { force: true }) } catch {} }
const slU = (s: S, cap: N, sf: S) => {
  if (bL(s) <= cap) return s
  const b = Buffer.from(s); let e = Math.max(0, cap - bL(sf)); while (e > 0 && (b[e] & 0xc0) === 0x80) e--; return `${b.subarray(0, e)}${sf}`
}
const rk = (rr: S) => { let r: S; try { r = uw((fs.realpathSync.native ?? fs.realpathSync)(rr)) } catch { r = pR(rr) }; return WIN ? r.toLowerCase() : r }
const lk = async <T>(rr: S, fn: () => P<T>) => {
  const k = rk(rr), pr = lks.get(k) ?? Promise.resolve(); let rl!: () => void
  const t = pr.catch(() => {}).then(() => new Promise<void>((r) => { rl = r })); lks.set(k, t); await pr.catch(() => {})
  try { return await fn() } finally { rl(); if (lks.get(k) === t) lks.delete(k) }
}
const g = (cwd: S, dd: S, a: S[], o: GO = {}) => {
  const cs = [...BC, ...(o.sym !== false ? ["core.symlinks=false"] : []), `core.hooksPath=${mk(pJ(pR(dd), "empty-hooks"))}`, ...(o.nc ? ["core.autocrlf=false"] : [])]
  const env = { ...PE, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...(o.ro ? { GIT_OPTIONAL_LOCKS: "0" } : {}), ...o.env }, cmd = a[0] ?? "", hi = o.in !== undefined
  return new Promise<{ stdout: S; stderr: S }>((res, rej) => {
    const c = spawn("git", [...cs.flatMap((x) => ["-c", x]), ...a], { cwd, shell: false, stdio: [hi ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, detached: !WIN, env })
    let out = "", err = "", n = 0, dn = false, kd = false, gr: any, ab: Error | undefined
    const dst = () => { for (const s of [c.stdin, c.stdout, c.stderr]) try { s?.destroy() } catch {} }
    if (hi) { c.stdin?.on("error", () => {}); c.stdin?.end(o.in) }
    const fin = (e?: Error) => { if (dn) return; dn = true; clearTimeout(tm); clearTimeout(gr); if (kd) dst(); e ? rej(Object.assign(e, { stdout: out, stderr: err })) : res({ stdout: out, stderr: err }) }
    const kt = (rs: Error) => {
      if (kd || dn) return; kd = true; ab = rs; const p = c.pid
      if (p && c.exitCode === null) {
        if (WIN) execFile("taskkill", ["/PID", `${p}`, "/T", "/F"], { windowsHide: true, timeout: 3e3 }, (e) => { if (e) try { c.kill() } catch {} }).unref?.()
        else try { process.kill(-p, "SIGKILL") } catch { try { c.kill("SIGKILL") } catch {} }
      }
      gr = to(() => { dst(); fin(rs) }, 400)
    }
    const tm = to(() => kt(new Error(`git ${cmd} timeout`)), o.ms ?? 3e4)
    ;[c.stdout, c.stderr].forEach((s, i) => s?.setEncoding("utf8").on("data", (d: S) => {
      if (!dn && !kd) { if ((n += bL(d)) > 8388608) kt(new Error("git maxBuffer")); else if (i) err += d; else out += d }
    }))
    c.on("error", fin).on("close", (cd, sg) => fin(ab ?? (cd === 0 ? undefined : Object.assign(new Error(err.trim() || `git ${cmd} (${sg ?? cd})`), { code: cd }))))
  })
}
const gO = async (c: S, d: S, a: S[], o: GO = RO) => (await g(c, d, a, o)).stdout
const gT = async (c: S, d: S, a: S[], o: GO = RO) => (await gO(c, d, a, o)).trim()
const okG = (c: S, d: S, a: S[], o: GO = RO) => tS(async () => (await g(c, d, a, o), true), false)
const rv = rH0, lsO = (r: S, d: S) => gO(r, d, ["ls-files", "--others", "-z", "--"])
const ct = (rr: S, dd: S, tr: S, p: S, msg: S, env?: Record<S, S>) => gT(rr, dd, ["-c", "commit.gpgsign=false", "commit-tree", tr, "-p", p, "-m", msg], { sym: false, env })
const pP = (s: S) => {
  const o: S[] = [], ps = zS(s)
  for (let i = 0; i < ps.length; i++) { const p = ps[i]; if (p.length >= 4) { o.push(p.slice(3)); if (/[RC]/.test(p[0] + p[1])) i++ } }
  return o
}
const stZ = async (c: S, d: S, a: B, nc: B) => pP(await gO(c, d, ["status", "--porcelain", "-z", a ? "-uall" : "-uno"], { nc, ro: true, sym: a }))
const dR = (s: S) => {
  const o: [S, S, S][] = [], ps = zS(s)
  for (let i = 0; i < ps.length; i++) {
    const h = ps[i].replace(/^\n+/, ""); if (h[0] !== ":") continue
    const [om, nm, , , st] = h.slice(1).split(" "), f = ps[i + 1]; if (om && nm && st && f != null) { o.push([om, nm, f]); i++ }
  }
  return o
}
const cfgP = async (rr: S, dd: S) => {
  const k = rk(rr), h = cfC.get(k); if (h && ex(h)) return h
  const dr = pJ(rr, ".git", "config"); try { if (stS(dr).isFile()) return pC(cfC, k, dr), dr } catch {}
  return tS(async () => { const w = await gT(rr, dd, [RP, "--git-path", "config"]); if (!w) return null; const p = pR(rr, w); pC(cfC, k, p); return p }, null)
}
const noCr = async (rr: S, dd: S) => {
  let k: SN = null
  try { const p = await cfgP(rr, dd); if (p) { const s = stS(p); k = [rk(rr), p, s.mtimeMs, s.size, PE.GIT_CONFIG_GLOBAL, PE.GIT_CONFIG_SYSTEM, PE.GIT_CONFIG_NOSYSTEM].join("|") } } catch {}
  if (k && acC.has(k)) return acC.get(k)!
  const f = await tS(async () => !/^(?:local|worktree)$/i.test((await gT(rr, dd, ["config", "--show-scope", "--get", "core.autocrlf"])).split(/\s+/, 1)[0] ?? ""), true)
  if (k) pC(acC, k, f); return f
}
const unl = (d: S, lv = 0) => {
  if (lv > 24 || !ex(d)) return
  let es: fs.Dirent[]
  try { es = rdD(d) } catch (e: any) { if (e?.code === "ENOENT") return; throw e }
  for (const e of es) if (lv > 0 || e.name !== ".git") {
    const f = pJ(d, e.name), nf = ns(f); let st: fs.Stats
    try { st = lS(nf) } catch (x: any) { if (x?.code === "ENOENT") continue; throw x }
    if (st.isSymbolicLink()) try { fs.unlinkSync(nf) } catch { rmd(nf) }
    else if (st.isDirectory()) unl(f, lv + 1)
  }
}
const lnkP = async (rr: S, dd: S, wp: S, ps?: readonly S[]) => {
  if (!ps?.length) return
  const sn = new Set<S>(), ok = (a: S[]) => okG(rr, dd, a)
  for (const raw of ps.slice(0, 16)) {
    const rel = raw && raw !== "." ? nRp(raw, rr)?.replace(/\/+$/, "") : ""
    if (!rel || badM(rel) || sn.has(rel)) continue
    sn.add(rel); const src = pJ(rr, rel), dst = pJ(wp, rel); if (!inR(src, rr) || !inR(dst, wp) || ex(dst)) continue
    try { const st = lS(ns(src)); if (!st.isDirectory() || st.isSymbolicLink()) continue } catch { continue }
    const spec = cIf(rr) ? `:(icase)${rel}` : rel
    if (!(await ok(["check-ignore", "-q", "--", rel])) || await ok(["ls-files", "--error-unmatch", "--", spec])) continue
    const dp = pD(dst); if (!inR(dp, wp) && pR(dp) !== pR(wp)) continue
    mk(dp); try { fs.symlinkSync(src, dst, WIN ? "junction" : "dir") } catch {}
  }
}
const rmD = (wp: S, dd: S) => {
  if (!ex(wp)) return; unl(wp)
  try { rmF(wp, 1); return } catch (e) { if (!R_RE.test(eM(e)) || !ex(wp)) throw e }
  const dst = pJ(mk(pJ(wR(dd), ".trash")), `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`); fs.renameSync(wp, dst); try { rmF(dst, 1) } catch {}
}
const rG = async (d: S, dd: S) => {
  const rr = await tS(() => gT(d, dd, [RP, "--show-toplevel"]), ""); if (!rr) throw new Error(`${WT} isolation requires git repo: ${d}`)
  try { return { repoRoot: pR(rr), head: await rv(rr, dd, "HEAD") } } catch { throw new Error(`${WT} isolation requires HEAD: ${rr}`) }
}
const cW = async (o: WN): P<WorkspaceInfo> => {
  const { cwd, dataDir: dd, swarmId, workerName, baseRef: bf } = o, sw = aSw(swarmId), w = aWn(workerName), { repoRoot: rr, head } = await rG(cwd, dd)
  return lk(rr, async () => {
    const b0 = bf ? await rv(rr, dd, `${aRf(bf)}^{commit}`) : head, wr = mk(wR(dd)), wp = pJ(wr, sw, w)
    if (!inR(wp, wr)) throw new Error(`${WT} escapes root`)
    mk(pD(wp)); const br = aRf(`${US}/${sw}/${w}`); await g(rr, dd, [WT, "add", "-b", br, "--", wp, b0], { nc: await noCr(rr, dd) })
    await lnkP(rr, dd, wp, o.worktreeLinkPaths ?? o.worktree_link_paths)
    return { workspace: WT, directory: wp, repoRoot: rr, branch: br, baseRef: b0 }
  })
}
const resolveWorkspace = async (o: WN & { workspace?: WorkspaceMode }) =>
  (o.workspace ?? "inherit") === "inherit" ? { workspace: "inherit" as const, directory: pR(o.cwd), repoRoot: null, branch: null, baseRef: null } : cW(o)
const rmW = (o: { repoRoot?: SN; dataDir: S; worktreePath: S; branch?: SN; deleteBranch?: B }) => {
  const { repoRoot: rr, dataDir: dd, worktreePath: wp, branch: br } = o, hr = !!(rr && ex(rr))
  if (!inR(wp, wR(dd))) throw new Error(`refusing to remove path outside ${WT}s root`)
  const run = async () => {
    let le: unknown = null
    for (let i = 0; i < R_MS.length; i++) try {
      unl(wp); if (hr) try { await g(rr!, dd, [WT, "remove", "--force", "--", wp]) } catch (e) { if (!ex(wp) && R_RE.test(eM(e))) throw e }
      rmD(wp, dd); le = null; break
    } catch (e) { le = e; if (i + 1 < R_MS.length && R_RE.test(eM(e))) await slp(R_MS[i]); else break }
    if (hr) await okG(rr!, dd, [WT, "prune"], {})
    try { rmd(pD(wp)) } catch {}
    return { removed: !ex(wp) && le === null, branchDeleted: !!(o.deleteBranch && br && hr && await okG(rr!, dd, ["branch", "-D", "--", aRf(br)], {})) }
  }
  return hr ? lk(rr!, run) : run()
}
const infR = (wt: S) => {
  try {
    const m = /^gitdir:\s*(.+)$/i.exec(fs.readFileSync(pJ(wt, ".git"), "utf8").trim()), gd = m ? pR(wt, m[1].trim()) : null
    const c = gd && path.basename(pD(gd)).toLowerCase() === `${WT}s` ? pR(gd, "../../..") : null; return c && ex(pJ(c, ".git")) ? c : null
  } catch { return null }
}
const revC = (rr: S, dd: S, r: S): P<SN> => tS(async () => (await rv(rr, dd, `${aRf(r)}^{commit}`)) || null, null)
const iW = async ({ repoRoot: rr, dataDir: dd, worktreePath: wp, branch: br, baseRef: bf }: WR): P<WorktreeInspection> => {
  const e = !!(wp && ex(wp)), rc = (r: S) => revC(rr, dd, r); let df: S[] = [], ok = !e
  if (e) try { df = await stZ(wp!, dd, true, await noCr(rr, dd)); ok = true } catch { ok = false }
  const bS = br ? await rc(br) : null, rS = bf ? await rc(bf) : bS && await rc("HEAD")
  const ah = bS && rS && bS !== rS ? await tS(async () => Math.max(0, parseInt(await gT(rr, dd, ["rev-list", "--count", `${rS}..${bS}`]), 10) || 0), 0) : 0
  return { exists: e, dirtyFiles: df, branchSha: bS, baseSha: rS, aheadCount: ah, clean: ok && !df.length }
}
const sW = async (o: { repoRoot: S; dataDir: S; swarmId: S; workerName: S; worktreePath: S; reason: S }): P<SalvageInfo | null> => {
  const { repoRoot: rr, dataDir: dd, worktreePath: wp } = o; if (!wp || !ex(wp)) return null
  const sw = aSw(o.swarmId), w = aWn(o.workerName), nc = await noCr(rr, dd), df = await stZ(wp, dd, true, nc); if (!df.length) return null
  const rI = pR(wp, await gT(wp, dd, [RP, "--git-path", "index"])), tI = pJ(mk(pJ(pR(dd), "tmp")), `${sw}-${w}-${process.pid}-${crypto.randomBytes(4).toString("hex")}.idx`)
  try {
    if (ex(rI)) fs.copyFileSync(rI, tI)
    const env = { ...IE, GIT_INDEX_FILE: tI, GIT_OPTIONAL_LOCKS: "0" }; await g(wp, dd, ["add", "-A", "--", "."], { nc, env })
    const tr = await gT(wp, dd, ["write-tree"], { env }), par = await rv(wp, dd, "HEAD^{commit}"), pT = await rv(wp, dd, "HEAD^{tree}")
    if (!tr || tr === pT) return null
    const sha = await ct(rr, dd, tr, par, `${US} salvage: ${w} (${o.reason})`, env), rf = cR(sw, `wip-${w}-salvage`)
    if (!(await gUR(rr, dd, rf, sha))) throw new Error(`salvage ref failed: ${rf}`)
    return { refName: rf, commitSha: sha, dirtyCount: df.length, dirtyFiles: df.slice(0, 12) }
  } finally { rm0(tI); rm0(`${tI}.lock`) }
}
const sO = async (dd: S, pred: (id: S) => B) => {
  const rt = wR(dd), sw: S[] = []; if (!ex(rt)) return sw
  const td = pJ(rt, ".trash"); if (ex(td)) { for (const e of rdD(td)) try { const p = pJ(td, e.name); unl(p); rmF(p) } catch {}; try { rmd(td) } catch {} }
  for (const s of rdD(rt)) if (s.isDirectory() && SW_RE.test(s.name) && pred(s.name))
    for (const w of rdD(pJ(rt, s.name))) if (w.isDirectory()) {
      const wp = pJ(rt, s.name, w.name), rr = infR(wp); if (!rr) continue
      const br = await tS(() => gT(wp, dd, ["symbolic-ref", "--short", "HEAD"]), "")
      const ins = await iW({ repoRoot: rr, dataDir: dd, worktreePath: wp, branch: br || `${US}/${s.name}/${w.name}` })
      if (ins.clean && ins.branchSha && ins.baseSha && ins.aheadCount === 0 && (await rmW({ repoRoot: rr, dataDir: dd, worktreePath: wp })).removed) sw.push(wp)
    }
  return sw
}
const mW = (o: WR & { branch: S; baseCommit?: SN; mode: MergeMode; leasedPaths: S[]; message?: S }): P<MergeResult> => {
  const { repoRoot: rr, dataDir: dd, mode: m, worktreePath: wp } = o, br = aRf(o.branch)
  return lk(rr, async () => {
    const nc = await noCr(rr, dd), gR = (a: S[]) => gO(rr, dd, a)
    const mr = (ok: B, reason?: S, x?: Partial<MergeResult>): MergeResult => ({ ok, mode: m, clean: ok, merged: false, files: [], violations: [], conflicts: [], ...(reason ? { reason } : {}), ...x })
    const dF = (d: S[], k: S, vp = k, x?: Partial<MergeResult>) => d.length ? mr(false, `${k} (${d.length}): ${d.slice(0, 5).join(", ")}`, { ...x, dirtyFiles: d, violations: d.map((f) => `${vp}: ${f}`) }) : null
    if (wp && ex(wp)) { const r = dF(await stZ(wp, dd, true, nc), `dirty ${WT}`); if (r) return r }
    const b0 = dF(await stZ(rr, dd, false, nc), "dirty base"); if (b0) return b0
    let hd = "", bS = "", tr = ""
    try { hd = await rv(rr, dd, "HEAD^{commit}") } catch { return mr(false, "unborn HEAD") }
    try { bS = await rv(rr, dd, `${br}^{commit}`) } catch { return mr(false, `no branch: ${br}`) }
    if (m === "ff" && bS === hd) return mr(true, AU, { commit: hd })
    try { tr = zS(await gR(["merge-tree", "--write-tree", "--name-only", "-z", "--", hd, br]))[0].trim() }
    catch (e: any) {
      if (e?.code !== 1) return mr(false, eM(e))
      const ps = zS(String(e.stdout ?? "")), nd = ps.indexOf("", 1), cs = [...new Set(ps.slice(1, nd > 1 ? nd : 1).filter(Boolean))]
      return mr(false, "merge conflict", { conflicts: cs.length ? cs : [eM(e)] })
    }
    const rw = ["--raw", "-z", ...DF], es = dR(await gR(["diff-tree", "-r", ...rw, hd, tr, "--"]))
    const fe = m === "ff" ? dR(await gR(["log", "-m", ...rw, "--format=", `${hd}..${br}`, "--"])) : [], fs0 = es.map((e) => e[2])
    if (!es.length && !fe.length) return mr(true, m === "ff" ? AU : "already matches HEAD", { tree: tr })
    const fl = cIf(rr), lss: S[] = [], vs: S[] = [], sn = new Set<S>()
    for (const p of o.leasedPaths) { const n = !p || p === "." ? "" : nRp(p, rr)?.replace(/\/+$/, ""); if (n != null) lss.push(n) }
    for (const [om, nm, f] of [...es, ...fe]) {
      const n = clP(f), c = fl ? n.toLowerCase() : n
      const msg = badM(n, om) || badM(n, nm) || n.startsWith("..") || path.isAbsolute(n) ? `forbidden path/mode: ${n} (${om}->${nm})`
        : !lss.some((l) => !l || c === l || c.startsWith(`${l}/`)) ? `unleased path: ${n}` : ""
      if (msg && !sn.has(msg)) { sn.add(msg); vs.push(msg) }
    }
    if (vs.length) return mr(false, vs[0], { files: fs0, violations: vs })
    const tc = new Set(fs0.map((f) => clP(f, fl)))
    const col = zS(await lsO(rr, dd)).filter((f) => {
      if (!f) return false; const nf = clP(f, fl); if (tc.has(nf)) return true
      for (const t of tc) if (nf.startsWith(`${t}/`) || t.startsWith(`${nf}/`)) return true; return false
    })
    const cr = dF(col, "untracked collision", "untracked", { files: fs0 }); if (cr) return cr
    if (m === "check") return mr(true, undefined, { files: fs0, tree: tr })
    try {
      const msg = o.message?.trim() || `swarm: merge ${br}`, tgt = m === "ff" ? br : await ct(rr, dd, tr, hd, msg).catch(() => ct(rr, dd, tr, hd, msg, IE))
      await g(rr, dd, ["merge", "--ff-only", "--no-overwrite-ignore", "--", tgt], { nc, sym: false })
    } catch (e) { return mr(false, m === "ff" ? "fast-forward not possible" : eM(e), { clean: true, files: fs0, tree: tr }) }
    const nh = await rv(rr, dd, "HEAD")
    return m === "ff" && nh === hd ? mr(true, AU, { tree: tr, commit: nh }) : mr(true, undefined, { merged: true, files: fs0, tree: tr, commit: nh })
  })
}
const cR = (sw: S, id: S) => { if (!CK_RE.test(id)) throw new Error(`bad ckpt id: ${id}`); return aRf(`refs/${US}/ckpt/${aSw(sw)}/${id}`) }
const tH = (d: S, dd: S) => tS(() => rG(d, dd), null)
const hC = async (rr: S, dd: S, s: S) => SH_RE.test(s) && okG(rr, dd, ["cat-file", "-e", `${s}^{commit}`])
const iA = async (rr: S, dd: S, a: S, d = "HEAD") => SH_RE.test(a) && okG(rr, dd, ["merge-base", "--is-ancestor", a, aRf(d)])
const hS = (rr: S, dd: S) => tS(async () => (await gT(rr, dd, ["symbolic-ref", "-q", "HEAD"])) || null, null)
const okRf = (r: S) => r.startsWith(`refs/${US}/ckpt/`) || r.startsWith(`refs/heads/${US}/`)
const gU = (rr: S, dd: S, r: S, s?: SN) => tS(async () => { const sf = aRf(r); return okRf(sf) && okG(rr, dd, s ? ["update-ref", sf, aSh(s)] : ["update-ref", "-d", sf], {}) }, false)
const gUR = (rr: S, dd: S, r: S, s?: SN) => lk(rr, () => gU(rr, dd, r, s))
const bD = async (rr: S, dd: S, refs: readonly S[]) => {
  const vs: S[] = [], sn = new Set<S>(); for (const r of refs) try { const sf = aRf(r); if (okRf(sf) && !sn.has(sf)) { sn.add(sf); vs.push(sf) } } catch {}
  return !vs.length ? 0 : lk(rr, async () => {
    if (await okG(rr, dd, ["update-ref", "--stdin", "-z"], { in: vs.map((r) => `delete ${r}\0\0`).join("") })) return vs.length
    let n = 0; for (const r of vs) if (await gU(rr, dd, r)) n++; return n
  })
}
const fD = (rr: S, dd: S, ref: S, base = "HEAD", maxBytes = 65536): P<{ ok: B; diff?: S; truncated?: B; error?: S }> =>
  tS<{ ok: B; diff?: S; truncated?: B; error?: S }>(async () => {
    const raw = await gO(rr, dd, ["diff", ...NE, "--no-color", `${aRf(base || "HEAD")}..${aRf(ref)}`, "--"], { ms: 1e4, ro: true })
    const diff = slU(raw, Math.min(262144, Math.max(256, Math.floor(maxBytes))), "\n... [truncated]")
    return { ok: true, diff, ...(diff !== raw ? { truncated: true } : {}) }
  }, { ok: false, error: "diff failed" })
const bR = async (rr: S, dd: S, sha: S) => {
  const s = aSh(sha), fl = cIf(rr), dirty = await stZ(rr, dd, false, await noCr(rr, dd))
  const ch = new Set(zS(await gO(rr, dd, ["diff", "--name-only", "-z", ...NE, "HEAD", s, "--"])).filter(Boolean).map((x) => clP(x, fl)))
  return { dirty, untracked: zS(await lsO(rr, dd)).filter((f) => f && ch.has(clP(f, fl))) }
}
const rH = (rr: S, dd: S, s: S) => lk(rr, async () => { try { if (stS(pJ(rr, ".git")).isFile()) unl(rr) } catch {}; await g(rr, dd, ["reset", "--hard", aSh(s)], { nc: await noCr(rr, dd), sym: false }) })
const rB = (rr: S, dd: S, br: S, sha: S, wp?: SN) => lk(rr, () => tS(async () => {
  const b = aRf(br), s = aSh(sha); if (!b.startsWith(`${US}/`) || !(await hC(rr, dd, s))) return false
  return wp && ex(wp) ? (unl(wp), okG(wp, dd, ["reset", "--hard", s], { nc: await noCr(rr, dd) })) : gU(rr, dd, `refs/heads/${b}`, s)
}, false))
const pDN = (out: S, max = 64): ParsedDiffNumstat => {
  let fl = 0, ins = 0, del = 0, tr = false; const es: UiDiffFile[] = [], z = out.includes("\0"), ps = z ? zS(out) : out.split(/\r?\n/)
  for (let i = 0; i < ps.length; i++) {
    const m = NM_RE.exec(ps[i]); if (!m) continue; let p = m[3]; if (z && !p && i + 2 < ps.length) p = ps[i += 2]; if (!p) continue
    const b = m[1] === "-" || m[2] === "-", x = b ? 0 : +m[1], y = b ? 0 : +m[2]; fl++; ins += x; del += y
    es.length < max ? es.push({ path: p, adds: x, dels: y, ...(b ? { binary: true } : {}) }) : (tr = true)
  }
  return { files: fl, ins, del, entries: es, truncated: tr }
}
const dS = ({ repoRoot: rr, dataDir: dd, worktreePath: wp, branch: br, baseRef: bf }: WR): P<WorkerDiffStat | null> => tS(async () => {
  const uW = !!(wp && ex(wp)) && !!(bf || !br), cwd = uW ? wp! : rr, bs = bf ? aRf(bf) : "HEAD", sp = uW ? bs : (br ? `${bs}...${aRf(br)}` : ""); if (!cwd || !sp) return null
  const { files, ins, del, entries: es, truncated: tr } = pDN(await gO(cwd, dd, ["diff", "--numstat", "-z", ...DF, "--no-color", sp, "--"], { ms: 3e3, ro: true }))
  return { files, ins, del, stat: slU(es.map((e) => ` ${e.path} | ${e.binary ? "Bin" : `+${e.adds} -${e.dels}`}`).join("\n"), 2048, "..."), entries: es, ...(tr ? { truncated: tr } : {}) }
}, null)

export {
  CK_RE as CKPT_ID_RE, wR as worktreesRoot, rG as resolveGitRepo, resolveWorkspace, cW as createWorktree, rmW as removeWorktree,
  iW as inspectWorktree, sW as salvageWorktree, sO as sweepOrphanWorktrees, mW as mergeWorktree, cR as ckptRefName, tH as tryGitHead, revC as gitCommitSha,
  hC as gitHasCommit, iA as gitIsAncestor, hS as gitHeadSymbolicRef, gUR as gitUpdateRef, bD as batchDeleteRefs, fD as getWorktreeFullDiff,
  bR as gitBaseRestoreCheck, rH as gitResetHard, rB as gitRepointBranch, pDN as parseDiffNumstat, dS as worktreeDiffStat,
}
