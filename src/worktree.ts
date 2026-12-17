import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { assertValidWorkerName, isDisallowedMergePath, isInsideRealRoot, normalizeRelPath } from "./security.ts"
import type { MergeMode, WorkerDiffStat, WorkspaceMode } from "./types.ts"

const MAX_GIT_BUF = 8 * 1024 * 1024
const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const GIT_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/
const SHA_RE = /^[0-9a-f]{7,64}$/i
export const CKPT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i
const RETRY_DELAYS_MS = [100, 250, 500]
const RETRY_ERR_RE = /EPERM|EBUSY|ENOTEMPTY|EACCES|Permission denied|Access is denied|Directory not empty|cannot remove|being used/i
const MAX_AUTOCRLF_CACHE = 64
const autocrlfCache = new Map<string, boolean>()

export interface WorkspaceInfo { workspace: WorkspaceMode; directory: string; repoRoot: string | null; branch: string | null; baseRef: string | null }
export interface WorktreeInspection { exists: boolean; dirtyFiles: string[]; branchSha: string | null; baseSha: string | null; aheadCount: number; clean: boolean }
export interface MergeResult { ok: boolean; mode: MergeMode; clean: boolean; merged: boolean; files: string[]; violations: string[]; conflicts: string[]; dirtyFiles?: string[]; tree?: string; commit?: string; reason?: string }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const worktreesRoot = (dataDir: string): string => path.join(path.resolve(dataDir), "worktrees")
const assertSwarmId = (id: string): string => { if (!SWARM_ID_RE.test(id)) throw new Error(`invalid swarmId: ${id}`); return id }
const assertGitRef = (ref: string): string => { if (!GIT_REF_RE.test(ref) || ref.includes("..")) throw new Error(`invalid git ref: ${ref}`); return ref }
const emptyHooksDir = (dataDir: string): string => { const d = path.join(path.resolve(dataDir), "empty-hooks"); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d }
const failMerge = (mode: MergeMode, reason: string, extra: Partial<MergeResult> = {}): MergeResult =>
  ({ ok: false, mode, clean: false, merged: false, files: [], violations: [], conflicts: [], reason, ...extra })

async function git(
  cwd: string,
  dataDir: string,
  args: string[],
  opts: { timeout?: number; noAutoCrlf?: boolean } = {},
): Promise<{ stdout: string; stderr: string }> {
  const argv = [
    "-c", "core.symlinks=false",
    "-c", `core.hooksPath=${emptyHooksDir(dataDir)}`,
    "-c", "core.longpaths=true",
    ...(opts.noAutoCrlf ? ["-c", "core.autocrlf=false"] : []),
    ...args,
  ]
  return new Promise((res, rej) => {
    const c = spawn("git", argv, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: opts.timeout ?? 30_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } })
    let out = "", err = "", n = 0, done = false
    const fin = (e?: Error) => { if (done) return; done = true; e ? rej(Object.assign(e, { stdout: out, stderr: err })) : res({ stdout: out, stderr: err }) }
    const on = (ie: boolean) => (s: string) => { if ((n += Buffer.byteLength(s, "utf8")) > MAX_GIT_BUF) { c.kill(); fin(new Error("git maxBuffer exceeded")) } else if (ie) err += s; else out += s }
    c.stdout?.setEncoding("utf8").on("data", on(false)); c.stderr?.setEncoding("utf8").on("data", on(true))
    c.on("error", fin).on("close", (code, sig) => fin(code === 0 ? undefined : Object.assign(new Error(err.trim() || `git ${args[0] ?? ""} failed (${sig ?? code})`), { code })))
  })
}
function autocrlfCacheKey(repoRoot: string): string | null {
  try {
    const st = fs.statSync(path.join(repoRoot, ".git", "config"))
    const norm = process.platform === "win32" ? path.resolve(repoRoot).toLowerCase() : path.resolve(repoRoot)
    const envTag = `${process.env.GIT_CONFIG_GLOBAL ?? ""}|${process.env.GIT_CONFIG_SYSTEM ?? ""}|${process.env.GIT_CONFIG_NOSYSTEM ?? ""}`
    return `${norm}|${st.mtimeMs}|${st.size}|${envTag}`
  } catch {
    return null
  }
}
async function shouldForceNoAutoCrlf(repoRoot: string, dataDir: string): Promise<boolean> {
  const key = autocrlfCacheKey(repoRoot)
  if (key !== null) {
    const hit = autocrlfCache.get(key)
    if (hit !== undefined) return hit
  }
  let forceFalse = true
  try {
    const out = (await git(repoRoot, dataDir, ["config", "--show-scope", "--get", "core.autocrlf"])).stdout.trim()
    const scope = out.split(/\s+/, 1)[0]?.toLowerCase() ?? ""
    if (scope === "local" || scope === "worktree") forceFalse = false
  } catch {
    forceFalse = true
  }
  if (key !== null) {
    if (autocrlfCache.size >= MAX_AUTOCRLF_CACHE) {
      const oldest = autocrlfCache.keys().next().value
      if (oldest !== undefined) autocrlfCache.delete(oldest)
    }
    autocrlfCache.set(key, forceFalse)
  }
  return forceFalse
}
function parseDiffRawZ(stdout: string): Array<{ oldMode: string; newMode: string; status: string; file: string }> {
  const out: Array<{ oldMode: string; newMode: string; status: string; file: string }> = [], parts = stdout.split("\0")
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const hdr = parts[i]
    if (!hdr.startsWith(":")) continue
    const [oldMode, newMode, , , status] = hdr.slice(1).split(" ")
    if (oldMode && newMode && status) out.push({ oldMode, newMode, status, file: parts[i + 1] })
  }
  return out
}
function parsePorcelainZ(stdout: string): string[] {
  const out: string[] = [], parts = stdout.split("\0")
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]
    if (p.length < 4) continue
    out.push(p.slice(3))
    if (p[0] === "R" || p[0] === "C" || p[1] === "R" || p[1] === "C") i += 1
  }
  return out
}
export async function resolveGitRepo(dir: string, dataDir: string): Promise<{ repoRoot: string; head: string }> {
  let repoRoot = "", head = ""
  try { repoRoot = (await git(dir, dataDir, ["rev-parse", "--show-toplevel"])).stdout.trim() }
  catch { throw new Error(`worktree isolation requires a git repository: ${dir}`) }
  if (!repoRoot) throw new Error(`worktree isolation requires a git repository: ${dir}`)
  try { head = (await git(repoRoot, dataDir, ["rev-parse", "--verify", "HEAD"])).stdout.trim() }
  catch { throw new Error(`worktree isolation requires an existing HEAD commit in ${repoRoot}`) }
  return { repoRoot: path.resolve(repoRoot), head }
}
export async function resolveWorkspace(opts: { workspace?: WorkspaceMode; cwd: string; dataDir: string; swarmId: string; workerName: string; baseRef?: string }): Promise<WorkspaceInfo> {
  if ((opts.workspace ?? "inherit") === "inherit") return { workspace: "inherit", directory: path.resolve(opts.cwd), repoRoot: null, branch: null, baseRef: null }
  return createWorktree(opts)
}
export async function createWorktree(opts: { cwd: string; dataDir: string; swarmId: string; workerName: string; baseRef?: string }): Promise<WorkspaceInfo> {
  const swarmId = assertSwarmId(opts.swarmId), worker = assertValidWorkerName(opts.workerName)
  const { repoRoot, head } = await resolveGitRepo(opts.cwd, opts.dataDir)
  const baseRef = opts.baseRef ? (await git(repoRoot, opts.dataDir, ["rev-parse", "--verify", `${assertGitRef(opts.baseRef)}^{commit}`])).stdout.trim() : head
  const wtRoot = worktreesRoot(opts.dataDir), wtPath = path.join(wtRoot, swarmId, worker)
  fs.mkdirSync(wtRoot, { recursive: true, mode: 0o700 })
  if (!isInsideRealRoot(wtPath, wtRoot) || path.resolve(wtPath) === path.resolve(wtRoot)) throw new Error("worktree path escapes worktrees root")
  fs.mkdirSync(path.dirname(wtPath), { recursive: true, mode: 0o700 })
  const branch = assertGitRef(`ultraswarm/${swarmId}/${worker}`)
  const noAutoCrlf = await shouldForceNoAutoCrlf(repoRoot, opts.dataDir)
  await git(repoRoot, opts.dataDir, ["worktree", "add", "-b", branch, "--", wtPath, baseRef], { noAutoCrlf })
  return { workspace: "worktree", directory: wtPath, repoRoot, branch, baseRef }
}
export async function removeWorktree(opts: { repoRoot?: string | null; dataDir: string; worktreePath: string; branch?: string | null; deleteBranch?: boolean }): Promise<{ removed: boolean; branchDeleted: boolean }> {
  const wtRoot = worktreesRoot(opts.dataDir), hasRepo = Boolean(opts.repoRoot && fs.existsSync(opts.repoRoot))
  if (!isInsideRealRoot(opts.worktreePath, wtRoot) || path.resolve(opts.worktreePath) === path.resolve(wtRoot)) throw new Error("refusing to remove path outside worktrees root")
  let lastErr: unknown = null
  for (let i = 0; i < RETRY_DELAYS_MS.length; i += 1) {
    try {
      if (hasRepo) {
        try { await git(opts.repoRoot as string, opts.dataDir, ["worktree", "remove", "--force", "--", opts.worktreePath]) }
        catch (e) { if (fs.existsSync(opts.worktreePath)) fs.rmSync(opts.worktreePath, { recursive: true, force: true }); else if (RETRY_ERR_RE.test(errMsg(e))) throw e }
      } else if (fs.existsSync(opts.worktreePath)) {
        fs.rmSync(opts.worktreePath, { recursive: true, force: true })
      }
      lastErr = null; break
    } catch (e) {
      lastErr = e
      if (i + 1 < RETRY_DELAYS_MS.length && RETRY_ERR_RE.test(errMsg(e))) await sleep(RETRY_DELAYS_MS[i])
      else break
    }
  }
  if (hasRepo) { try { await git(opts.repoRoot as string, opts.dataDir, ["worktree", "prune"]) } catch {} }
  try { fs.rmdirSync(path.dirname(opts.worktreePath)) } catch {}
  let branchDeleted = false
  if (opts.deleteBranch && opts.branch && hasRepo) {
    try { await git(opts.repoRoot as string, opts.dataDir, ["branch", "-D", "--", assertGitRef(opts.branch)]); branchDeleted = true } catch {}
  }
  return { removed: !fs.existsSync(opts.worktreePath) && lastErr === null, branchDeleted }
}
function inferRepoRoot(wtDir: string): string | null {
  try {
    const m = /^gitdir:\s*(.+)$/i.exec(fs.readFileSync(path.join(wtDir, ".git"), "utf8").trim()), gd = m ? path.resolve(wtDir, m[1].trim()) : null
    const cand = gd && path.basename(path.dirname(gd)).toLowerCase() === "worktrees" ? path.resolve(gd, "../../..") : null
    return cand && fs.existsSync(path.join(cand, ".git")) ? cand : null
  } catch { return null }
}
async function revParseCommit(repoRoot: string, dataDir: string, ref: string): Promise<string | null> {
  try {
    const safe = assertGitRef(ref)
    const out = (await git(repoRoot, dataDir, ["rev-parse", "--verify", `${safe}^{commit}`])).stdout.trim()
    return out || null
  } catch {
    return null
  }
}
export async function inspectWorktree(opts: {
  repoRoot: string
  dataDir: string
  worktreePath?: string | null
  branch?: string | null
  baseRef?: string | null
}): Promise<WorktreeInspection> {
  const exists = Boolean(opts.worktreePath && fs.existsSync(opts.worktreePath))
  let dirtyFiles: string[] = []
  let statusOk = !exists
  if (exists) {
    try {
      const noAutoCrlf = await shouldForceNoAutoCrlf(opts.repoRoot, opts.dataDir)
      const out = (await git(opts.worktreePath as string, opts.dataDir, ["status", "--porcelain", "-z", "-uall"], { noAutoCrlf })).stdout
      dirtyFiles = parsePorcelainZ(out)
      statusOk = true
    } catch {
      statusOk = false
    }
  }
  const branchSha = opts.branch ? await revParseCommit(opts.repoRoot, opts.dataDir, opts.branch) : null
  const baseSha = opts.baseRef
    ? await revParseCommit(opts.repoRoot, opts.dataDir, opts.baseRef)
    : (branchSha ? await revParseCommit(opts.repoRoot, opts.dataDir, "HEAD") : null)
  let aheadCount = 0
  if (branchSha && baseSha && branchSha !== baseSha) {
    try {
      const raw = (await git(opts.repoRoot, opts.dataDir, ["rev-list", "--count", `${baseSha}..${branchSha}`])).stdout.trim()
      const n = Number.parseInt(raw, 10)
      aheadCount = Number.isFinite(n) && n >= 0 ? n : 0
    } catch {
      aheadCount = 0
    }
  }
  return { exists, dirtyFiles, branchSha, baseSha, aheadCount, clean: statusOk && dirtyFiles.length === 0 }
}
export async function sweepOrphanWorktrees(dataDir: string, shouldSweep: (swarmId: string) => boolean): Promise<string[]> {
  const root = worktreesRoot(dataDir), swept: string[] = []
  if (!fs.existsSync(root)) return swept
  for (const s of fs.readdirSync(root, { withFileTypes: true })) {
    if (!s.isDirectory() || !SWARM_ID_RE.test(s.name) || !shouldSweep(s.name)) continue
    for (const w of fs.readdirSync(path.join(root, s.name), { withFileTypes: true })) {
      if (!w.isDirectory()) continue
      const wtPath = path.join(root, s.name, w.name)
      const repoRoot = inferRepoRoot(wtPath)
      if (repoRoot) {
        const insp = await inspectWorktree({ repoRoot, dataDir, worktreePath: wtPath })
        if (!insp.clean) continue
      }
      if ((await removeWorktree({ repoRoot, dataDir, worktreePath: wtPath, deleteBranch: false })).removed) swept.push(wtPath)
    }
  }
  return swept
}
export async function mergeWorktree(opts: {
  repoRoot: string; dataDir: string; worktreePath?: string | null; branch: string
  baseRef?: string | null; baseCommit?: string | null; mode: MergeMode; leasedPaths: string[]; message?: string
}): Promise<MergeResult> {
  const { repoRoot, dataDir, mode } = opts, branch = assertGitRef(opts.branch)
  const hasWt = Boolean(opts.worktreePath && fs.existsSync(opts.worktreePath))
  const noAutoCrlf = (hasWt || mode !== "check") ? await shouldForceNoAutoCrlf(repoRoot, dataDir) : false
  if (hasWt) {
    const wtOut = (await git(opts.worktreePath as string, dataDir, ["status", "--porcelain", "-z", "-uall"], { noAutoCrlf })).stdout
    const wtDirty = parsePorcelainZ(wtOut)
    if (wtDirty.length) return failMerge(mode, `dirty worktree (${wtDirty.length}): ${wtDirty.slice(0, 5).join(", ")}`, { dirtyFiles: wtDirty, violations: wtDirty.map((f) => `dirty worktree: ${f}`) })
  }
  if (mode !== "check") {
    const baseDirty = parsePorcelainZ((await git(repoRoot, dataDir, ["status", "--porcelain", "-z", "-uno"])).stdout)
    if (baseDirty.length) return failMerge(mode, `dirty base tree (${baseDirty.length}): ${baseDirty.slice(0, 5).join(", ")}`, { dirtyFiles: baseDirty, violations: baseDirty.map((f) => `dirty base: ${f}`) })
  }
  const head = (await git(repoRoot, dataDir, ["rev-parse", "--verify", "HEAD"])).stdout.trim()
  const base = opts.baseCommit ?? opts.baseRef ? assertGitRef((opts.baseCommit ?? opts.baseRef) as string) : head
  const entries = parseDiffRawZ((await git(repoRoot, dataDir, ["diff", "--raw", "-z", "--no-renames", `${base}...${branch}`, "--"])).stdout)
  const files = entries.map((e) => e.file)
  if (!entries.length) return { ok: true, mode, clean: true, merged: false, files: [], violations: [], conflicts: [], reason: "no changes" }
  const leases = opts.leasedPaths.map((p) => (p === "." || p === "" ? "" : normalizeRelPath(p, repoRoot)?.replace(/\/+$/, "") ?? null)).filter((x): x is string => x !== null)
  const violations: string[] = []
  for (const e of entries) {
    const norm = e.file.replace(/\\/g, "/").replace(/^\.\//, ""), low = norm.toLowerCase()
    if (isDisallowedMergePath(norm, e.oldMode) || isDisallowedMergePath(norm, e.newMode) || low.endsWith("/.gitmodules") || norm.startsWith("..") || path.isAbsolute(norm)) {
      violations.push(`forbidden path/mode: ${norm} (${e.oldMode}->${e.newMode})`)
    } else if (!leases.some((l) => { const c = process.platform === "win32" ? low : norm; return l === "" || c === l || c.startsWith(`${l}/`) })) {
      violations.push(`unleased path: ${norm}`)
    }
  }
  if (violations.length) return failMerge(mode, violations[0], { files, violations })
  let tree = ""
  try { tree = (await git(repoRoot, dataDir, ["merge-tree", "--write-tree", "--", head, branch])).stdout.split(/\r?\n/, 1)[0].trim() }
  catch (e) {
    const out = String((e as { stdout?: string })?.stdout ?? "")
    const conflicts = [...new Set(out.split(/\r?\n/).map((l) => /^[0-7]{6} [0-9a-f]{40} [1-3]\t(.+)$/.exec(l)?.[1]).filter((x): x is string => Boolean(x)))]
    return failMerge(mode, "merge conflict", { files, conflicts: conflicts.length ? conflicts : [errMsg(e)] })
  }
  if (mode !== "ff") {
    const headTree = (await git(repoRoot, dataDir, ["rev-parse", "--verify", "HEAD^{tree}"])).stdout.trim()
    if (tree === headTree) {
      return { ok: true, mode, clean: true, merged: false, files: [], violations: [], conflicts: [], tree, reason: "already matches HEAD" }
    }
  }
  if (mode === "check") return { ok: true, mode, clean: true, merged: false, files, violations: [], conflicts: [], tree }
  try {
    if (mode === "ff") {
      await git(repoRoot, dataDir, ["merge", "--ff-only", "--", branch], { noAutoCrlf })
    } else {
      await git(repoRoot, dataDir, ["merge", "--squash", "--", branch], { noAutoCrlf })
      const msg = opts.message?.trim() || `swarm: merge ${branch}`
      await git(repoRoot, dataDir, ["commit", "-m", msg], { noAutoCrlf })
    }
  } catch (e) {
    if (mode === "squash") { try { await git(repoRoot, dataDir, ["reset", "--hard", "HEAD"], { noAutoCrlf }) } catch {} }
    return failMerge(mode, mode === "ff" ? "fast-forward not possible" : errMsg(e), { clean: mode === "ff", files, tree })
  }
  const newHead = (await git(repoRoot, dataDir, ["rev-parse", "--verify", "HEAD"])).stdout.trim()
  if (mode === "ff" && newHead === head) {
    return { ok: true, mode, clean: true, merged: false, files: [], violations: [], conflicts: [], tree, commit: newHead, reason: "already up to date" }
  }
  return { ok: true, mode, clean: true, merged: true, files, violations: [], conflicts: [], tree, commit: newHead }
}
const assertSha = (sha: string) => { if (!SHA_RE.test(sha)) throw new Error(`invalid commit sha: ${sha}`); return sha }
const normRel = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s)
export const ckptRefName = (swarmId: string, id: string): string => {
  if (!CKPT_ID_RE.test(id)) throw new Error(`invalid checkpoint id: ${id}`)
  return assertGitRef(`refs/ultraswarm/ckpt/${assertSwarmId(swarmId)}/${id}`)
}
export async function tryGitHead(dir: string, dataDir: string): Promise<{ repoRoot: string; head: string } | null> {
  try { return await resolveGitRepo(dir, dataDir) } catch { return null }
}
export const gitCommitSha = revParseCommit
export async function gitHasCommit(repoRoot: string, dataDir: string, sha: string): Promise<boolean> {
  if (!SHA_RE.test(sha)) return false
  try { await git(repoRoot, dataDir, ["cat-file", "-e", `${sha}^{commit}`]); return true } catch { return false }
}
export async function gitUpdateRef(repoRoot: string, dataDir: string, ref: string, sha?: string | null): Promise<boolean> {
  try {
    const safe = assertGitRef(ref)
    if (!safe.startsWith("refs/ultraswarm/ckpt/") && !safe.startsWith("refs/heads/ultraswarm/")) return false
    await git(repoRoot, dataDir, sha ? ["update-ref", safe, assertSha(sha)] : ["update-ref", "-d", safe])
    return true
  } catch { return false }
}
export async function gitBaseRestoreCheck(repoRoot: string, dataDir: string, targetSha: string): Promise<{ dirty: string[]; untracked: string[] }> {
  const sha = assertSha(targetSha)
  const dirty = parsePorcelainZ((await git(repoRoot, dataDir, ["status", "--porcelain", "-z", "-uno"])).stdout)
  const changed = new Set((await git(repoRoot, dataDir, ["diff", "--name-only", "-z", "HEAD", sha, "--"])).stdout.split("\0").filter(Boolean).map(normRel))
  const others = (await git(repoRoot, dataDir, ["ls-files", "--others", "--exclude-standard", "-z"])).stdout.split("\0").filter(Boolean)
  return { dirty, untracked: others.filter((f) => changed.has(normRel(f))) }
}
export async function gitResetHard(repoRoot: string, dataDir: string, sha: string): Promise<void> {
  const noAutoCrlf = await shouldForceNoAutoCrlf(repoRoot, dataDir)
  await git(repoRoot, dataDir, ["reset", "--hard", assertSha(sha)], { noAutoCrlf })
}
export async function gitRepointBranch(repoRoot: string, dataDir: string, branch: string, sha: string, wtPath?: string | null): Promise<boolean> {
  try {
    const br = assertGitRef(branch), s = assertSha(sha)
    if (!br.startsWith("ultraswarm/") || !(await gitHasCommit(repoRoot, dataDir, s))) return false
    if (wtPath && fs.existsSync(wtPath)) {
      const noAutoCrlf = await shouldForceNoAutoCrlf(repoRoot, dataDir)
      await git(wtPath, dataDir, ["reset", "--hard", s], { noAutoCrlf })
      return true
    }
    return await gitUpdateRef(repoRoot, dataDir, `refs/heads/${br}`, s)
  } catch { return false }
}
const MAX_DIFF_STAT_BYTES = 2_048, NUMSTAT_RE = /^(\d+|-)\t(\d+|-)\t/
export async function worktreeDiffStat(opts: {
  repoRoot: string; dataDir: string; worktreePath?: string | null; branch?: string | null; baseRef?: string | null
}): Promise<WorkerDiffStat | null> {
  try {
    const hasWt = Boolean(opts.worktreePath && fs.existsSync(opts.worktreePath))
    const useWt = hasWt && Boolean(opts.baseRef || !opts.branch)
    const cwd = useWt ? (opts.worktreePath as string) : opts.repoRoot
    const base = opts.baseRef ? assertGitRef(opts.baseRef) : "HEAD"
    const spec = useWt ? base : (opts.branch ? `${base}...${assertGitRef(opts.branch)}` : "")
    if (!cwd || !spec) return null
    const { stdout } = await git(cwd, opts.dataDir, ["diff", "--numstat", "--stat=72,56", "--no-color", spec, "--"], { timeout: 3_000 })
    let files = 0, ins = 0, del = 0, inStat = false
    const statLines: string[] = []
    for (const ln of stdout.split(/\r?\n/)) {
      const m = !inStat ? NUMSTAT_RE.exec(ln) : null
      if (m) { files += 1; if (m[1] !== "-") ins += Number(m[1]); if (m[2] !== "-") del += Number(m[2]) }
      else { inStat = true; statLines.push(ln) }
    }
    let stat = statLines.join("\n").trimEnd()
    if (Buffer.byteLength(stat, "utf8") > MAX_DIFF_STAT_BYTES) {
      let s = stat.slice(0, MAX_DIFF_STAT_BYTES)
      while (s.length && Buffer.byteLength(s, "utf8") > MAX_DIFF_STAT_BYTES - 3) s = s.slice(0, -1)
      if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1)
      stat = `${s}...`
    }
    return { files, ins, del, stat }
  } catch { return null }
}
