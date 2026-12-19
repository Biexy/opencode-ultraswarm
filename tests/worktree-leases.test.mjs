import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../src/store.ts';
import {
  acquireLeases,
  checkFileAccess,
  heartbeatLeases,
  listHolderWritePaths,
  listLeases,
  pathsOverlap,
  releaseLeases,
} from '../src/leases.ts';
import {
  createWorktree,
  inspectWorktree,
  mergeWorktree,
  removeWorktree,
  resolveGitRepo,
  resolveWorkspace,
  sweepOrphanWorktrees,
} from '../src/worktree.ts';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';
import { makeTempDir, rmTempDir } from './helpers/mock-v2-host.mjs';

function seedSwarmAndWorker(store, swarmId, workerName, state = 'working') {
  const now = Date.now();
  if (!store.get('SELECT id FROM swarms WHERE id = ?', swarmId)) {
    store.run(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
       VALUES (?, 't', '/r', ?, 'active', 0, ?, ?, 45, 2000000, NULL, 0, 0, 0, 0, 0)`,
      swarmId, `coord-${swarmId}`, now, now,
    );
  }
  store.run(
    `INSERT OR REPLACE INTO workers (swarm_id, name, session_id, agent, workspace, state, read_only, wait_since, mentions_only, dirty, last_read_seq, last_activity_at, nudge_count, turns_used, fallback_index, created_at, updated_at)
     VALUES (?, ?, ?, 'big-boy', 'inherit', ?, 0, 0, 1, 0, 0, ?, 0, 0, 0, ?, ?)`,
    swarmId, workerName, `ses-${swarmId}-${workerName}`, state, now, now, now,
  );
}

test('leases: shared read vs exclusive write, atomic overlap rollback, TTL protection while working, asymmetric release, checkFileAccess', () => {
  const dir = makeTempDir('us-lease-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const store = openStore(path.join(dir, 'swarm.db'), { dataDir: dir });
  try {
    seedSwarmAndWorker(store, 'sw1', 'w1', 'working');
    seedSwarmAndWorker(store, 'sw1', 'w2', 'working');

    assert.equal(pathsOverlap('src', 'src/a.ts'), true);
    assert.equal(pathsOverlap('src/a.ts', 'src/b.ts'), false);
    assert.equal(pathsOverlap('src/a', 'src/ab'), false);

    const t0 = 1_000_000;
    // Shared reads allowed across workers
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w1', repoRoot: repoDir, paths: ['src/a.ts'], mode: 'read', ttlMs: 10_000, now: t0 }).ok, true);
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, paths: ['src/a.ts'], mode: 'read', ttlMs: 10_000, now: t0 }).ok, true);

    // Exclusive write fails while another holds read
    const conflict = acquireLeases(store, { swarmId: 'sw1', worker: 'w1', repoRoot: repoDir, paths: ['src/b.ts', 'src/a.ts'], mode: 'write', ttlMs: 10_000, now: t0 });
    assert.equal(conflict.ok, false);
    // Atomic rollback: w1 must NOT have kept src/b.ts
    assert.deepEqual(listHolderWritePaths(store, 'sw1', 'w1', t0), []);

    // Path traversal rejected
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w1', repoRoot: repoDir, paths: ['../escape.ts'], mode: 'write', ttlMs: 10_000, now: t0 }).ok, false);

    // Release w2 read -> w1 acquires inherit write on src/
    releaseLeases(store, 'sw1', 'w2', 'done');
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w1', repoRoot: repoDir, paths: ['src'], mode: 'write', workspace: 'inherit', ttlMs: 1_000, now: t0 }).ok, true);

    // Expired lease is NOT stolen while w1 is 'working'
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, paths: ['src/x.ts'], mode: 'write', ttlMs: 1_000, now: t0 + 50_000 }).ok, false);

    // Heartbeat extends TTL; waiting and paused workers remain protected from expired-lease stealing (v0.4.1)
    assert.equal(heartbeatLeases(store, 'sw1', 'w1', 10_000, t0 + 100), 2);
    store.run('UPDATE workers SET state = ? WHERE swarm_id = ? AND name = ?', 'waiting', 'sw1', 'w1');
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, paths: ['src/x.ts'], mode: 'write', workspace: 'worktree', ttlMs: 10_000, now: t0 + 50_000 }).ok, false);
    store.run('UPDATE workers SET state = ? WHERE swarm_id = ? AND name = ?', 'paused', 'sw1', 'w1');
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, paths: ['src/x.ts'], mode: 'write', workspace: 'worktree', ttlMs: 10_000, now: t0 + 50_000 }).ok, false);
    // Once w1 is 'stopped' and expired, w2 can claim
    store.run('UPDATE workers SET state = ? WHERE swarm_id = ? AND name = ?', 'stopped', 'sw1', 'w1');
    assert.equal(acquireLeases(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, paths: ['src/x.ts'], mode: 'write', workspace: 'worktree', ttlMs: 10_000, now: t0 + 50_000 }).ok, true);

    // Asymmetric release: worktree write lease stays held on 'done', releases on 'merge'
    assert.equal(releaseLeases(store, 'sw1', 'w2', 'done'), 0);
    assert.equal(listHolderWritePaths(store, 'sw1', 'w2', t0 + 50_000).length, 1);
    assert.equal(checkFileAccess(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, targetPath: 'src/x.ts', mode: 'write', readOnly: true, now: t0 + 50_000 }).ok, false);
    assert.equal(checkFileAccess(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, targetPath: 'src/x.ts', mode: 'write', now: t0 + 50_000 }).ok, true);
    assert.equal(checkFileAccess(store, { swarmId: 'sw1', worker: 'w2', repoRoot: repoDir, targetPath: 'src/other.ts', mode: 'write', now: t0 + 50_000 }).ok, false);
    assert.equal(releaseLeases(store, 'sw1', 'w2', 'merge'), 1);
    assert.equal(listLeases(store, 'sw1', { worker: 'w2', now: t0 + 50_000 }).length, 0);
  } finally {
    store.forceClose();
    rmTempDir(dir);
  }
});

test('worktree: non-git fail-closed, untracked dirty fail-closed, git diff --raw -z mode rejection (120000/.gitmodules/unleased), clean ff & squash, conflict no-mutate, orphan sweep', { timeout: 30_000 }, async () => {
  const dataDir = makeTempDir('us-wt-data-');
  const nonGit = makeTempDir('us-nongit-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n' });
  try {
    // Non-git fails closed on worktree, succeeds on inherit
    await assert.rejects(() => resolveGitRepo(nonGit, dataDir));
    await assert.rejects(() => resolveWorkspace({ workspace: 'worktree', cwd: nonGit, dataDir, swarmId: 'sw1', workerName: 'w1' }));
    const inh = await resolveWorkspace({ workspace: 'inherit', cwd: nonGit, dataDir, swarmId: 'sw1', workerName: 'w1' });
    assert.equal(inh.workspace, 'inherit');

    // Reserved worker name rejected
    await assert.rejects(() => createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw1', workerName: 'con' }));

    // Create worktree for w1
    const wt1 = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw1', workerName: 'w1' });
    assert.equal(wt1.workspace, 'worktree');
    assert.ok(fs.existsSync(wt1.directory));

    // Untracked file in worktree fails merge closed via -uall
    fs.writeFileSync(path.join(wt1.directory, 'src/untracked.txt'), 'temp\n', 'utf8');
    const dirtyWt = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch, baseCommit: wt1.baseRef, mode: 'check', leasedPaths: ['src/a.txt', 'src/untracked.txt'] });
    assert.equal(dirtyWt.ok, false);
    assert.ok((dirtyWt.dirtyFiles || []).length >= 1);
    fs.unlinkSync(path.join(wt1.directory, 'src/untracked.txt'));

    // Unleased path rejected
    fs.writeFileSync(path.join(wt1.directory, 'src/b.txt'), 'unleased\n', 'utf8');
    gitSync(wt1.directory, ['add', 'src/b.txt']);
    gitSync(wt1.directory, ['commit', '-m', 'touch b']);
    const unleased = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch, baseCommit: wt1.baseRef, mode: 'check', leasedPaths: ['src/a.txt'] });
    assert.equal(unleased.ok, false);
    assert.ok(unleased.violations.length >= 1);

    // .gitmodules rejected even if leased
    gitSync(wt1.directory, ['reset', '--hard', wt1.baseRef]);
    fs.writeFileSync(path.join(wt1.directory, '.gitmodules'), '[submodule "x"]\n', 'utf8');
    gitSync(wt1.directory, ['add', '.gitmodules']);
    gitSync(wt1.directory, ['commit', '-m', 'add gitmodules']);
    const gm = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch, baseCommit: wt1.baseRef, mode: 'check', leasedPaths: ['.gitmodules'] });
    assert.equal(gm.ok, false);

    // 120000 symlink staged directly via git update-index rejected even if leased (works on Windows without symlink privileges!)
    gitSync(wt1.directory, ['reset', '--hard', wt1.baseRef]);
    const blobSha = gitSync(wt1.directory, ['rev-parse', 'HEAD:src/a.txt']);
    gitSync(wt1.directory, ['update-index', '--add', '--cacheinfo', '120000', blobSha, 'src/link']);
    gitSync(wt1.directory, ['commit', '-m', 'add symlink']);
    gitSync(wt1.directory, ['-c', 'core.symlinks=false', 'checkout', '--', 'src/link']);
    const sym = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch, baseCommit: wt1.baseRef, mode: 'check', leasedPaths: ['src/link'] });
    assert.equal(sym.ok, false, '120000 symlink must be rejected via git diff --raw -z');
    assert.equal(sym.dirtyFiles, undefined, 'symlink worktree must be clean so diff --raw -z mode gate fires');
    assert.ok(sym.violations.some((v) => v.includes('forbidden path/mode') && v.includes('120000')), `expected forbidden 120000 violation, got ${JSON.stringify(sym.violations)}`);

    // Clean commit on src/a.txt -> dirty tracked base blocks ff, while unrelated untracked base file is preserved
    gitSync(wt1.directory, ['reset', '--hard', wt1.baseRef]);
    fs.writeFileSync(path.join(wt1.directory, 'src/a.txt'), 'a-from-w1\n', 'utf8');
    gitSync(wt1.directory, ['add', 'src/a.txt']);
    gitSync(wt1.directory, ['commit', '-m', 'update a']);

    fs.writeFileSync(path.join(repo.dir, 'src/b.txt'), 'dirty-base\n', 'utf8');
    const blockedDirtyBase = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch, baseCommit: wt1.baseRef, mode: 'ff', leasedPaths: ['src/a.txt'] });
    assert.equal(blockedDirtyBase.ok, false);
    gitSync(repo.dir, ['checkout', '--', 'src/b.txt']);

    fs.writeFileSync(path.join(repo.dir, 'keep-untracked.txt'), 'keep\n', 'utf8');
    const ffOk = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch, baseCommit: wt1.baseRef, mode: 'ff', leasedPaths: ['src/a.txt'] });
    assert.equal(ffOk.ok, true);
    assert.equal(ffOk.merged, true);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'a-from-w1\n');
    assert.equal(fs.readFileSync(path.join(repo.dir, 'keep-untracked.txt'), 'utf8'), 'keep\n');

    // Second worktree on conflicting src/a.txt -> merge fails without mutating base tree
    const wt2 = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw2', workerName: 'w2', baseRef: repo.baseSha });
    fs.writeFileSync(path.join(wt2.directory, 'src/a.txt'), 'conflict-w2\n', 'utf8');
    gitSync(wt2.directory, ['add', 'src/a.txt']);
    gitSync(wt2.directory, ['commit', '-m', 'conflict a']);
    const conf = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt2.directory, branch: wt2.branch, baseCommit: wt2.baseRef, mode: 'squash', leasedPaths: ['src/a.txt'], message: 'squash' });
    assert.equal(conf.ok, false);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'a-from-w1\n');

    // Orphan sweep removes only stopped swarm (sw1), leaves active sw2 untouched
    const swept = await sweepOrphanWorktrees(dataDir, (sid) => sid === 'sw1');
    assert.ok(swept.length >= 1);
    assert.equal(fs.existsSync(wt1.directory), false);
    assert.equal(fs.existsSync(wt2.directory), true);

    const rm2 = await removeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt2.directory, branch: wt2.branch, deleteBranch: true });
    assert.equal(rm2.removed, true);
  } finally {
    repo.cleanup();
    rmTempDir(nonGit);
    rmTempDir(dataDir);
  }
});

test('worktree v0.2.0: inspectWorktree, empty-diff-vs-HEAD & ff no-op, dirty-skip sweepOrphanWorktrees, cached autocrlf scope probe', { timeout: 30_000 }, async () => {
  const dataDir = makeTempDir('us-wt2-data-');
  const cfgDir = makeTempDir('us-wt2-cfg-');
  const repo = createTempGitRepo({ 'src/a.txt': 'line1\nline2\n' });
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
  try {
    // 1. inspectWorktree on clean, dirty, and ahead branch + empty-diff squash & ff no-op
    const wt = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-i', workerName: 'wi' });
    const inspClean = await inspectWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt.directory, branch: wt.branch });
    assert.equal(inspClean.exists, true);
    assert.equal(inspClean.clean, true);
    assert.deepEqual(inspClean.dirtyFiles, []);
    assert.equal(inspClean.aheadCount, 0);

    fs.writeFileSync(path.join(wt.directory, 'untracked.txt'), 'x\n', 'utf8');
    const inspDirty = await inspectWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt.directory, branch: wt.branch });
    assert.equal(inspDirty.clean, false);
    assert.ok(inspDirty.dirtyFiles.length >= 1);

    // sweepOrphanWorktrees skips dirty stopped worktree (-uall)
    const skippedSweep = await sweepOrphanWorktrees(dataDir, () => true);
    assert.equal(skippedSweep.length, 0);
    assert.equal(fs.existsSync(wt.directory), true, 'dirty orphan worktree must be skipped');

    fs.unlinkSync(path.join(wt.directory, 'untracked.txt'));
    fs.writeFileSync(path.join(wt.directory, 'src/a.txt'), 'line1\nline2-mod\n', 'utf8');
    gitSync(wt.directory, ['add', 'src/a.txt']);
    gitSync(wt.directory, ['commit', '-m', 'mod a']);

    const inspAhead = await inspectWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt.directory, branch: wt.branch });
    assert.equal(inspAhead.aheadCount, 1);

    // Squash merge once -> merged: true; re-squash -> empty-diff-vs-HEAD merged: false; ff when already at HEAD -> merged: false
    const sq1 = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt.directory, branch: wt.branch, baseCommit: wt.baseRef, mode: 'squash', leasedPaths: ['src/a.txt'], message: 'sq1' });
    assert.equal(sq1.ok, true);
    assert.equal(sq1.merged, true);
    const sq2 = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt.directory, branch: wt.branch, baseCommit: wt.baseRef, mode: 'squash', leasedPaths: ['src/a.txt'], message: 'sq2' });
    assert.equal(sq2.ok, true);
    assert.equal(sq2.merged, false);

    const wtFf = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-ff', workerName: 'wff' });
    const ffNoop = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wtFf.directory, branch: wtFf.branch, baseCommit: wtFf.baseRef, mode: 'ff', leasedPaths: ['src/a.txt'] });
    assert.equal(ffNoop.ok, true);
    assert.equal(ffNoop.merged, false);

    // Strict v0.5.0 sweepOrphanWorktrees skips squash-merged branches whose branch ref is aheadCount=1 relative to HEAD (prevents unmerged commit loss)
    const sweptClean = await sweepOrphanWorktrees(dataDir, () => true);
    assert.equal(sweptClean.length, 1, 'only 0-ahead ff-merged worktree may be auto-swept');
    assert.equal(fs.existsSync(wt.directory), true, 'aheadCount=1 squash-merged worktree must be preserved by strict sO()');
    assert.equal(fs.existsSync(wtFf.directory), false);
    assert.ok(gitSync(repo.dir, ['branch', '--list', wtFf.branch]).includes(wtFf.branch), 'sweepOrphanWorktrees must keep branch (deleteBranch: false)');
    await removeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wt.directory, branch: wt.branch, deleteBranch: true });
    gitSync(repo.dir, ['branch', '-D', wtFf.branch]);

    // 2. autocrlf cached scope probe: non-local true -> -c core.autocrlf=false (LF); local true -> respected (CRLF on win32)
    const globalCfg = path.join(cfgDir, 'gitconfig');
    fs.writeFileSync(globalCfg, '[core]\n\tautocrlf = true\n[user]\n\tname = Test\n\temail = t@example.test\n', 'utf8');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    gitSync(repo.dir, ['config', '--unset', 'core.autocrlf']);

    const wtLf = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-lf', workerName: 'wlf' });
    const lfBytes = fs.readFileSync(path.join(wtLf.directory, 'src/a.txt'));
    assert.equal(lfBytes.includes(13), false, 'non-local core.autocrlf=true must be overridden to LF');
    // Merging back with non-local autocrlf=true must keep repoRoot status -uno clean and LF
    fs.writeFileSync(path.join(wtLf.directory, 'src/a.txt'), 'line1\nline2-lf\n', 'utf8');
    gitSync(wtLf.directory, ['add', 'src/a.txt']);
    gitSync(wtLf.directory, ['commit', '-m', 'lf update']);
    const lfMerge = await mergeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wtLf.directory, branch: wtLf.branch, baseCommit: wtLf.baseRef, mode: 'squash', leasedPaths: ['src/a.txt'], message: 'lf sq' });
    assert.equal(lfMerge.ok, true);
    assert.equal(lfMerge.merged, true);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt')).includes(13), false, 'squash merge under non-local autocrlf=true must stay LF');
    await removeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wtLf.directory, branch: wtLf.branch, deleteBranch: true });

    // Set local core.autocrlf=true (cache invalidates via .git/config mtime/size)
    gitSync(repo.dir, ['config', '--local', 'core.autocrlf', 'true']);
    // Touch mtime forward in case filesystem timestamp granularity matches prior write
    const gitCfgPath = path.join(repo.dir, '.git', 'config');
    const st = fs.statSync(gitCfgPath);
    fs.utimesSync(gitCfgPath, new Date(st.atimeMs + 2000), new Date(st.mtimeMs + 2000));
    const wtLocal = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-loc', workerName: 'wloc' });
    const locBytes = fs.readFileSync(path.join(wtLocal.directory, 'src/a.txt'));
    assert.equal(locBytes.includes(13), true, 'explicit local core.autocrlf=true must be respected');
    await removeWorktree({ repoRoot: repo.dir, dataDir, worktreePath: wtLocal.directory, branch: wtLocal.branch, deleteBranch: true });
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
    repo.cleanup();
    rmTempDir(cfgDir);
    rmTempDir(dataDir);
  }
});
