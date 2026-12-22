import { readBoard } from "../board.ts"
import { sliceUtf8 } from "../charter.ts"
import { fs, WORKER_NAME_RE } from "../security.ts"
import type { CheckpointRecord, DerivedThreadStatus, DerivedThreadView, MergeMode, SalvageInfo, SwarmRecord, UiBarrier, UiSnapshotInput, WorkerRecord } from "../types.ts"
import {
  CKPT_ID_RE, ckptRefName, getWorktreeFullDiff, gitBaseRestoreCheck, gitCommitSha, gitHasCommit,
  gitRepointBranch, gitResetHard, gitUpdateRef, inspectWorktree, mergeWorktree, salvageWorktree, tryGitHead, batchDeleteRefs,
} from "../worktree.ts"
import { mentionKeysFor } from "../mentions.ts"
import { rowToRecord, type DbHelpers } from "./db.ts"
import {
  bKey, cleanObj, errMsg, errObj, genId, isLive, isStr, isWorktree, makeMergeResult, mergeHint,
  MERGE_HINTS, normWorker, notFoundMsg, putBounded, sleep, stripSlash, throwErr, type MergeResultEx, type RuntimeCtx,
} from "./types.ts"
import { pathsOverlap } from "../leases.ts"

export function derivePlanView(db: DbHelpers, sw: SwarmRecord, ws: readonly WorkerRecord[]): DerivedThreadView[] {
  const threads = sw.plan?.threads; if (!threads?.length) return []
  const done = db.doneSet(sw.id)
  return threads.map(({ id, title, tasks }) => {
    const matched: WorkerRecord[] = [], seen = new Set<string>(); let unknown = 0, doneCnt = 0, blk = 0, act = 0, unm = 0
    for (const k of tasks ?? []) {
      const t = k.trim().toLowerCase(); if (!t) continue
      const exact = ws.find((w) => w.name === t), hit = exact ? [exact] : ws.filter((w) => mentionKeysFor(w.name, false).includes(t))
      if (hit.length) for (const w of hit) { if (!seen.has(w.name)) { seen.add(w.name); matched.push(w) } } else unknown++
    }
    for (const w of matched) {
      const iw = isWorktree(w), isDone = done.has(w.name)
      if (w.state === "paused" || (w.state === "stopped" && /failed|deleted|dependency_failed/.test(w.pauseReason ?? ""))) blk++
      else if (w.state === "killed" || w.state === "stopped" || (iw && w.mergedAt != null) || (!iw && w.state === "waiting" && isDone)) doneCnt++
      else if (iw && w.mergedAt == null && isDone) unm++
      else if (w.state === "working" || w.state === "waiting") act++
    }
    const total = matched.length + unknown
    const status: DerivedThreadStatus = total && doneCnt === total ? "done" : blk ? "blocked" : act ? "active" : unm ? "unmerged" : "pending"
    return { id, title, status, done: doneCnt, total, workers: matched.map((w) => w.name) }
  })
}

export function createMergeHelpers(ctx: RuntimeCtx, db: DbHelpers) {
  const { deps, state } = ctx, dd = deps.config.data_dir
  const wtOpts = (repoRoot: string | null, w?: WorkerRecord, withPath = false) => ({
    repoRoot, dataDir: dd, ...(w ? { worktreePath: withPath ? w.worktreePath : undefined, branch: w.branch, baseRef: w.baseRef } : {}),
  })
  const inspectOne = (sw: SwarmRecord, w: WorkerRecord, withPath: boolean) => inspectWorktree(wtOpts(sw.repoRoot, w, withPath) as any)
  const salvageWorktreeSafe = async (sw: SwarmRecord, w: WorkerRecord, reason: string): Promise<SalvageInfo | null> => {
    if (!isWorktree(w) || !w.worktreePath || !fs.existsSync(w.worktreePath)) return null
    try {
      const info = await salvageWorktree({ ...wtOpts(sw.repoRoot), swarmId: sw.id, workerName: w.name, worktreePath: w.worktreePath, reason } as any)
      if (info) { putBounded(state.salvageMap, bKey(sw.id, w.name), info); db.recordDiag("SALVAGE_OK", reason, sw.id, w.name) }
      return info
    } catch (e) { state.counters.git_err++; db.recordDiag("SALVAGE_FAIL", reason, sw.id, w.name, e); return null }
  }
  const worktreeCheck = async (sw: SwarmRecord, w: WorkerRecord) => {
    const info = await inspectOne(sw, w, true)
    return { info, ok: w.mergedAt != null && w.mergedBranchSha != null && info.branchSha === w.mergedBranchSha, dirty: info.exists && !info.clean }
  }
  const safeCheck = async (sw: SwarmRecord, w: WorkerRecord) => {
    try { return { ...(await worktreeCheck(sw, w)), error: undefined as string | undefined } } catch (e) { return { info: null as any, ok: false, dirty: false, error: errMsg(e) } }
  }
  const saveCheckpoint = async (swarmId: string, opts: { label?: string; reason: string; protectId?: string }) => {
    const meta = db.getSwarmMeta(swarmId); if (!meta) throwErr("no active swarm")
    const sw = meta.swarm, ts = db.now(), cid = genId("ck")
    const rawLbl = String(opts.label ?? "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64)
    const label = rawLbl ? db.redactText(rawLbl, sw.coordinatorSessionId).slice(0, 64) : null
    const git = await tryGitHead(sw.repoRoot, dd), workers = []
    for (const w of db.listWorkers(swarmId).slice(0, 64)) {
      workers.push({
        name: w.name, state: w.state, workspace: w.workspace, branch: w.branch,
        branchSha: git && w.branch ? await gitCommitSha(git.repoRoot, dd, w.branch) : null,
        worktreePath: w.worktreePath, mergedAt: w.mergedAt ?? null, mergedSha: w.mergedBranchSha ?? null, model: w.model, variant: w.variant,
      })
    }
    const stateJson = JSON.stringify({
      seqHead: meta.head, coordReadSeq: meta.coordRead, workers,
      leases: db.listLeases(swarmId, ts).slice(0, 256).map(({ path, worker, mode, workspace }) => ({ path, worker, mode, workspace })),
      barriers: db.listOpenBarriers(swarmId).slice(0, 64).map(({ id, waiter, waitFor, afterSeq }) => ({ id, waiter, waitFor, afterSeq: afterSeq ?? 0 })),
    })
    const reason = String(opts.reason || "manual").slice(0, 32); let headSha: string | null = null, refName: string | null = null
    if (git) { headSha = git.head; refName = ckptRefName(swarmId, cid); if (!(await gitUpdateRef(git.repoRoot, dd, refName, headSha))) throwErr(`failed to pin checkpoint ref: ${refName}`) }
    try { db.insertInto("INTO checkpoints", "id,swarm_id,label,reason,head_sha,ref_name,state_json,created_at", cid, swarmId, label, reason, headSha, refName, stateJson, ts) }
    catch (e) { if (git && refName) await gitUpdateRef(git.repoRoot, dd, refName, null); state.counters.ckpt_err++; db.recordDiag("CKPT_ERR", "ckpt", swarmId, undefined, e); throw e }
    const rows = db.all("SELECT id,ref_name FROM checkpoints WHERE swarm_id=? ORDER BY created_at DESC,rowid DESC", swarmId)
    if (rows.length > 16) {
      const keep = new Set(rows.slice(0, 16).map((r) => r.id)), dropRefs: string[] = []
      if (opts.protectId && !keep.has(opts.protectId) && rows.some((r) => r.id === opts.protectId)) { keep.delete(rows[15].id); keep.add(opts.protectId) }
      for (const r of rows) if (!keep.has(r.id)) { db.run("DELETE FROM checkpoints WHERE id=?", r.id); if (r.ref_name) dropRefs.push(r.ref_name) }
      if (dropRefs.length) await batchDeleteRefs(git ? git.repoRoot : sw.repoRoot, dd, dropRefs)
    }
    db.emitSwarm("checkpoint.updated", swarmId)
    return { id: cid, swarmId, label, reason, headSha, refName, stateJson, createdAt: ts }
  }
  const mergeAll = async (swarmId: string, mode: MergeMode, message?: string): Promise<MergeResultEx> => {
    const sw = db.getSwarm(swarmId); if (!sw) throwErr("no active swarm")
    const cands = db.topoOrderWorkers(db.listWorkers(swarmId).filter((w) => isWorktree(w) && w.worktreePath && w.branch && w.mergedAt == null && isLive(w)))
    if (!cands.length) return makeMergeResult(mode, true, "no unmerged worktrees")
    const files: string[] = [], viol: string[] = [], conf: string[] = []
    const failed: Array<{ name: string; reason: string; conflicts?: string[]; violations?: string[] }> = []
    for (const w of cands) {
      const r = await mergeWorktree({ ...wtOpts(sw.repoRoot, w, true) as any, mode: "check", leasedPaths: db.listWritePaths(swarmId, w.name, db.now()), message })
      files.push(...r.files); viol.push(...r.violations); conf.push(...r.conflicts)
      if (!r.ok) failed.push(cleanObj({ name: w.name, reason: r.reason ?? "check failed", conflicts: r.conflicts.length ? r.conflicts : undefined, violations: r.violations.length ? r.violations : undefined }))
    }
    if (failed.length) {
      const r0 = failed[0].reason
      return makeMergeResult(mode, false, `preflight failed: ${failed[0].name} (${r0})`, {
        files, violations: viol, conflicts: conf, failed,
        hint: mergeHint({ ok: false, mode, clean: false, merged: false, files, violations: viol, conflicts: conf, reason: r0 }) ?? "Resolve or respawn.",
      })
    }
    if (mode === "check") return makeMergeResult(mode, true, `${cands.length} clean`, { files, mergedWorkers: cands.map((w) => w.name) })
    const done: string[] = [], mf: string[] = []; let lastCommit: string | undefined
    for (const w of cands) {
      const r = await merge(swarmId, w.name, mode, message); mf.push(...r.files)
      if (!r.ok) return { ...r, mergedWorkers: done, failed: [{ name: w.name, reason: r.reason ?? "fail" }] }
      done.push(w.name); if (r.commit) lastCommit = r.commit
    }
    return makeMergeResult(mode, true, `merged ${done.length}`, { merged: true, files: mf, mergedWorkers: done, commit: lastCommit })
  }
  const merge = async (swarmId: string, name: string, mode: MergeMode, message?: string): Promise<MergeResultEx> => {
    const n0 = normWorker(name); if (n0 === "all") return mergeAll(swarmId, mode, message)
    const sw = db.getSwarm(swarmId), w = db.getWorker(swarmId, n0)
    if (!sw || !w) throwErr(`unknown worker ${n0}; call swarm({action:"status"})`)
    if (w.mergedAt != null) {
      const already = () => makeMergeResult(mode, true, "already merged", { commit: w.mergedCommit ?? undefined })
      if (!w.branch || !w.worktreePath) return already()
      const z = await safeCheck(sw, w); if (z.error) return makeMergeResult(mode, false, `inspect failed: ${z.error}`)
      if (z.ok && !z.dirty) return already(); db.clearMerged(swarmId, n0)
      return z.dirty
        ? makeMergeResult(mode, false, "dirty worktree after merge", { dirtyFiles: z.info.dirtyFiles, violations: z.info.dirtyFiles.map((f: string) => `dirty worktree: ${f}`), hint: MERGE_HINTS[0][1] })
        : makeMergeResult(mode, false, "committed after merge", { hint: `Kill(force:true) and spawn ${n0}-2 with adopt:"${n0}".` })
    }
    if (!isWorktree(w) || !w.worktreePath || !w.branch) throwErr(`worker ${n0} uses inherit (no worktree); skip merge, call kill`)
    if (mode !== "check") try { await saveCheckpoint(swarmId, { reason: "pre_merge", label: `pre-merge ${n0}` }) }
    catch (e) { state.counters.ckpt_err++; db.recordDiag("PREMERGE_CKPT_FAIL", "merge", swarmId, n0, e); return makeMergeResult(mode, false, `pre-merge ckpt failed: ${errMsg(e)}`, { hint: "Fix git." }) }
    const tip = async () => (await inspectOne(sw, w, false).catch(() => null))?.branchSha ?? null
    const pre = mode !== "check" ? await tip() : null
    const res = await mergeWorktree({ ...wtOpts(sw.repoRoot, w, true) as any, mode, leasedPaths: db.listWritePaths(swarmId, n0, db.now()), message })
    if (res.ok && mode !== "check") {
      db.releaseLeases(swarmId, n0, "merge")
      db.updateWorker(swarmId, n0, "merged_at=?,merged_commit=?,merged_branch_sha=?", db.now(), res.commit ?? null, pre ?? await tip())
      db.clearDeadlock(swarmId); state.waitStrikes.delete(sw.coordinatorSessionId)
      db.pushSystem(swarmId, `merged ${n0} (${mode}, ${res.files.length}f${res.reason ? `: ${res.reason}` : ""})`)
      db.emitRoster(swarmId); await ctx.hooks.pumpScheduler(swarmId)
    }
    const hint = mergeHint(res); return hint ? { ...res, hint } : res
  }
  const restoreCheckpoint = async (swarmId: string, ckptId: string, opts: { force?: boolean } = {}) => {
    const valid = CKPT_ID_RE.test(ckptId), sw = valid ? db.getSwarm(swarmId) : null
    const row = sw ? db.get("SELECT * FROM checkpoints WHERE swarm_id=? AND id=?", swarmId, ckptId) : null
    const ck = row ? rowToRecord<CheckpointRecord>(row) : null
    if (!valid) return errObj(`invalid checkpoint id: ${ckptId}`)
    if (!sw) return errObj("no active swarm")
    if (!ck) return errObj(`checkpoint not found: ${ckptId}`)
    if (!ck.headSha) return errObj("checkpoint state-only")
    const git = await tryGitHead(sw.repoRoot, dd); if (!git) return errObj("not a git repo")
    const root = git.repoRoot, hasCommit = (sha: string) => gitHasCommit(root, dd, sha)
    if (!(await hasCommit(ck.headSha))) return errObj(`missing commit: ${ck.headSha}`)
    let parsed: { workers?: Record<string, any>[]; leases?: Record<string, any>[] }
    try { parsed = JSON.parse(ck.stateJson) } catch { return errObj("corrupt checkpoint") }
    const checkTree = async (dir: string, sha: string, wt?: string) => {
      try {
        const { dirty, untracked } = await gitBaseRestoreCheck(dir, dd, sha)
        return untracked.length ? `untracked collision${wt ? ` in worktree ${wt}` : ""}: ${untracked.slice(0, 5).join(", ")}`
          : dirty.length && !opts.force ? `dirty ${wt ? `worktree ${wt}` : "base"} (${dirty.length}): ${dirty.slice(0, 5).join(", ")}; --force` : null
      } catch (e) { return errMsg(e) }
    }
    const baseErr = await checkTree(root, ck.headSha); if (baseErr) return errObj(baseErr)
    const live = db.listWorkers(swarmId).filter(isLive), working = live.filter((w) => w.state === "working")
    if (working.length && !opts.force) return errObj(`working workers active (${working.map((w) => w.name).join(",")}); --force`)
    const snapMap = new Map((Array.isArray(parsed.workers) ? parsed.workers : []).map((w) => [String(w.name ?? ""), w]))
    for (const w of live) {
      const rw = snapMap.get(w.name), sha = rw?.branchSha ? String(rw.branchSha) : ""
      if (sha && w.branch?.startsWith("ultraswarm/") && w.worktreePath && fs.existsSync(w.worktreePath) && await hasCommit(sha)) {
        const e = await checkTree(w.worktreePath, sha, w.name); if (e) return errObj(e)
      }
    }
    const liveNames = new Set(live.map((w) => w.name)), ts = db.now(), curLeases = db.listLeases(swarmId, ts)
    const restoreLeases = (Array.isArray(parsed.leases) ? parsed.leases : []).filter((l) => l?.mode === "write" && isStr(l.worker) && liveNames.has(l.worker) && isStr(l.path))
    for (let i = 0; i < restoreLeases.length; i++) {
      const l = restoreLeases[i], p = stripSlash(l.path)
      const hit = (curLeases as Record<string, any>[]).concat(restoreLeases.slice(0, i)).find((y) => y.worker !== l.worker && pathsOverlap(p, stripSlash(y.path)))
      if (hit) return errObj(`lease conflict ${p || "."}: ${l.worker}/${hit.worker}`)
    }
    let preRestoreId: string | undefined
    if (opts.force) {
      for (const w of working) await ctx.hooks.pause(swarmId, w.name)
      if (working.length) await sleep(150)
      preRestoreId = (await saveCheckpoint(swarmId, { reason: "pre_restore", label: `pre-restore ${ckptId}`, protectId: ckptId })).id
    }
    await gitResetHard(root, dd, ck.headSha)
    const repointed: string[] = [], failedRepoint: string[] = []
    for (const w of live) { const rw = snapMap.get(w.name); if (rw?.branchSha && w.branch) (await gitRepointBranch(root, dd, w.branch, String(rw.branchSha), w.worktreePath) ? repointed : failedRepoint).push(w.name) }
    try {
      db.tx(() => {
        for (const w of live) if (w.mergedAt != null) { const rw = snapMap.get(w.name); if (!rw || rw.mergedAt == null || rw.mergedSha !== w.mergedBranchSha) db.clearMerged(swarmId, w.name) }
        for (const l of restoreLeases) { const r = db.acquireLeases(swarmId, l.worker, root, [l.path || "."], "write", l.workspace === "worktree" ? "worktree" : "inherit", ts); if (!r.ok) throwErr(r.reason) }
      })
    } catch (e) { return errObj(errMsg(e)) }
    db.emitSwarm("checkpoint.updated", swarmId); db.emitRoster(swarmId)
    return cleanObj({ ok: true as boolean, id: ckptId, headSha: ck.headSha, preRestoreId, repointed, failedRepoint: failedRepoint.length ? failedRepoint : undefined })
  }
  const getWorkerDiff = async (sid: string, name: string, salvageOnly = false) => {
    const qName = normWorker(name), fail = (e: string, w = qName) => ({ ok: false, worker: w, diff: "", error: e })
    if (!WORKER_NAME_RE.test(qName)) return fail(`bad worker: ${name}`)
    const sw = db.resolveSwarm(sid), w = sw ? db.getWorker(sw.id, qName) : null
    if (!sw || !w) return fail(notFoundMsg(name))
    const sr = w.salvageRef ?? state.salvageMap.get(bKey(sw.id, w.name))?.refName
    const ref = salvageOnly ? (sr ?? ckptRefName(sw.id, `wip-${w.name}-salvage`)) : (w.branch ?? sr)
    if (!ref) return fail(`no ref: ${w.name}`, w.name)
    const r = await getWorktreeFullDiff(sw.repoRoot, dd, ref, w.baseRef ?? "HEAD", 65536)
    if (!r.ok) return fail(r.error ?? "diff failed", w.name)
    const clipped = sliceUtf8(db.redactText(r.diff ?? "", sw.coordinatorSessionId), 65536)
    return cleanObj({ ok: true, worker: w.name, diff: clipped.text, truncated: (r.truncated || clipped.truncated) || undefined })
  }
  const getSpoolMessage = async (sid: string, seq: number) => {
    const sw = db.resolveSwarm(sid), fail = (e: string) => ({ ok: false, seq, body: "", error: e })
    if (!sw) return fail("no active swarm"); if (!Number.isInteger(seq) || seq <= 0) return fail("bad seq")
    const m = readBoard(deps.store, { swarmId: sw.id, seqs: [seq], full: true, maxBytes: 262144 }).messages[0]
    if (!m) return fail(`#${seq} not found`)
    if (m.spoolPath && m.truncated && Buffer.byteLength(m.body) <= 4096) return fail("spool missing or corrupt")
    const clipped = sliceUtf8(m.body, 65536)
    return cleanObj({ ok: true, seq, body: clipped.text, truncated: (m.truncated || clipped.truncated) || undefined })
  }
  const getStatus = (swarmId: string) => {
    db.sampleClock(); const meta = db.getSwarmMeta(swarmId); if (!meta) return null
    const ws = db.listWorkers(swarmId), pv = derivePlanView(db, meta.swarm, ws)
    const blockedOn = ws.filter((w) => !!w.pendingPrompt).map((w) => w.name)
    const parked = db.exists("FROM barriers WHERE swarm_id=? AND waiter='coordinator' AND status='parked'", swarmId)
    return {
      swarm: meta.swarm, head: meta.head, budgetPct: db.budgetPct(meta.swarm), workers: ws, leases: db.listLeases(swarmId),
      barriers: db.listOpenBarriers(swarmId), queuedCount: db.countStates(ws).queued,
      permCount: blockedOn.length, ...(blockedOn.length ? { blockedOn } : {}), ...(parked ? { parked: true } : {}),
      ...(pv.length ? { planView: pv, planDone: pv.filter((t) => t.status === "done").length, planTotal: pv.length } : {}),
    }
  }
  const getLatestSwarmStatus = (s?: string | { sessionID?: string; omitMsgs?: boolean }, o?: boolean | { omitMsgs?: boolean }): UiSnapshotInput | null => {
    const sid = isStr(s) ? s : typeof s === "object" && s && isStr(s.sessionID) ? s.sessionID : undefined
    const omit = typeof s === "object" && s ? !!s.omitMsgs : typeof o === "object" && o ? !!o.omitMsgs : !!o
    const sw0 = sid !== undefined ? db.resolveSwarm(sid, true) : db.resolveSwarm()
    const st0 = sw0 ? getStatus(sw0.id) : null; if (!st0) return null
    const clockPaused = st0.swarm.status === "paused"; let unmerged = 0, settled = 0
    for (const w of st0.workers) {
      if (isWorktree(w) && w.worktreePath && w.mergedAt == null && isLive(w)) unmerged++
      if (w.state === "killed" || w.state === "stopped" || w.mergedAt != null) settled++
    }
    const barriers: UiBarrier[] = st0.barriers
      .map((b) => ({ waiter: b.waiter, targets: db.barrierStatus(st0.swarm.id, b.waitFor, b.afterSeq ?? 0, b.waiter).pending, sinceSeq: b.afterSeq ?? 0 }))
      .sort((a, b) => a.sinceSeq - b.sinceSeq || a.waiter.localeCompare(b.waiter))
    return cleanObj({
      swarm: { ...st0.swarm, budgetPct: st0.budgetPct, clockPaused, settledCount: settled },
      workers: st0.workers, leases: st0.leases, messages: omit ? [] : readBoard(deps.store, { swarmId: st0.swarm.id, limit: 100 }).messages,
      headSeq: st0.head, now: db.now(), barriers, unmerged, clockPaused, settledCount: settled,
      queuedCount: st0.queuedCount || undefined, permCount: st0.permCount || undefined, blockedOn: st0.blockedOn, planView: st0.planView,
    })
  }
  const listCheckpoints = (swarmId: string) => db.all("SELECT * FROM checkpoints WHERE swarm_id=? ORDER BY created_at DESC,rowid DESC LIMIT 16", swarmId).map((r) => rowToRecord<CheckpointRecord>(r))
  return {
    wtOpts, inspectOne, salvageWorktreeSafe, worktreeCheck, safeCheck, saveCheckpoint, listCheckpoints,
    mergeAll, merge, restoreCheckpoint, getWorkerDiff, getSpoolMessage, getStatus, getLatestSwarmStatus,
  }
}
export type MergeHelpers = ReturnType<typeof createMergeHelpers>
