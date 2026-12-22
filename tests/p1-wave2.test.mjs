import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setup } from '../src/index.ts';
import { parseSwarmCommand } from '../src/commands.ts';
import { SWARM_RPC } from '../src/rpc.ts';
import { classifyProviderError } from '../src/runtime.ts';
import { SCHEMA_VERSION, openStore, pruneFinishedSwarms } from '../src/store.ts';
import { getRegistry } from '../src/registry.ts';
import { createMockV2Host, makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parseRes = (r) => JSON.parse(r.content);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openRawSqlite(filename) {
  const req = createRequire(import.meta.url);
  if (process.versions.bun) return new (req('bun:sqlite').Database)(filename);
  return new (req('node:sqlite').DatabaseSync)(filename);
}

const V2_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', repo_root TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', seq_head INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, max_minutes INTEGER NOT NULL DEFAULT 45, max_tokens INTEGER NOT NULL DEFAULT 2000000, max_cost_usd REAL, tokens_used INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, budget_warned INTEGER NOT NULL DEFAULT 0, spawns_this_turn INTEGER NOT NULL DEFAULT 0, coord_read_seq INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE IF NOT EXISTS workers (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, name TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL DEFAULT '', model TEXT, variant TEXT, workspace TEXT NOT NULL DEFAULT 'inherit', worktree_path TEXT, branch TEXT, base_ref TEXT, state TEXT NOT NULL DEFAULT 'working', read_only INTEGER NOT NULL DEFAULT 0, wait_since INTEGER NOT NULL DEFAULT 0, mentions_only INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL, nudge_count INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, fallback_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, merged_at INTEGER, merged_commit TEXT, merged_branch_sha TEXT, PRIMARY KEY (swarm_id, name));",
  "CREATE TABLE IF NOT EXISTS messages (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, body TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', spool_path TEXT, sha256 TEXT, byte_len INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (swarm_id, seq));",
  "CREATE TABLE IF NOT EXISTS message_mentions (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (swarm_id, target, seq));",
  "CREATE TABLE IF NOT EXISTS leases (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, norm_path TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT 'inherit', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, norm_path, holder));",
  "CREATE TABLE IF NOT EXISTS barriers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, waiter TEXT NOT NULL, wait_for_json TEXT NOT NULL, notify TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, fired_at INTEGER, after_seq INTEGER NOT NULL DEFAULT 0);",
  'PRAGMA user_version = 2;',
].join('\n');

test('P1-1: SCHEMA_VERSION=6 v2->v6 additive migration preserves rows & pruneFinishedSwarms returns checkpoint refs', () => {
  assert.equal(SCHEMA_VERSION, 6);
  const dir = makeTempDir('us-p1-v23-');
  const dbPath = path.join(dir, 'swarm.db');
  const raw = openRawSqlite(dbPath);
  const now = Date.now();
  const execRun = (sql, ...args) => { const s = raw.prepare(sql); try { s.run(...args); } finally { s.finalize?.(); } };
  try {
    raw.exec(V2_SCHEMA_SQL);
    execRun(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, coord_read_seq)
       VALUES ('sw-keep', 'keep', '/repo-k', 'ck', 'stopped', 7, ?, ?, 5)`,
      now, now,
    );
    execRun(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at)
       VALUES ('sw-old', 'old', '/repo-o', 'co', 'stopped', 2, ?, ?)`,
      now - 1000, now - 1000,
    );
  } finally {
    raw.close();
  }

  const st = openStore(dbPath, { dataDir: dir });
  try {
    assert.equal(st.get('PRAGMA user_version').user_version, 6);
    assert.deepEqual(st.get('SELECT id, title, seq_head, coord_read_seq FROM swarms WHERE id=?', 'sw-keep'), { id: 'sw-keep', title: 'keep', seq_head: 7, coord_read_seq: 5 });
    const cols = st.all('PRAGMA table_info(checkpoints)').map((r) => r.name);
    for (const c of ['id', 'swarm_id', 'label', 'reason', 'head_sha', 'ref_name', 'state_json', 'created_at']) assert.ok(cols.includes(c));
    st.run(
      `INSERT INTO checkpoints (id, swarm_id, label, reason, head_sha, ref_name, state_json, created_at)
       VALUES ('ck_1', 'sw-old', 'lbl', 'manual', 'deadbeef', 'refs/ultraswarm/ckpt/sw-old/ck_1', '{}', ?)`,
      now,
    );
    const pruned = pruneFinishedSwarms(st, 1);
    assert.deepEqual(pruned.ids, ['sw-old']);
    assert.deepEqual(pruned.refs, [{ repoRoot: '/repo-o', refName: 'refs/ultraswarm/ckpt/sw-old/ck_1' }]);
    assert.equal(st.get("SELECT COUNT(*) AS n FROM checkpoints WHERE swarm_id='sw-old'").n, 0);
  } finally {
    st.forceClose();
    rmTempDir(dir);
  }
});

test('P1-2: /swarm checkpoint parser strict validation & non-git state-only degradation', async () => {
  assert.deepEqual(parseSwarmCommand('checkpoint'), { op: 'ckpt_list' });
  assert.deepEqual(parseSwarmCommand('checkpoint list'), { op: 'ckpt_list' });
  assert.deepEqual(parseSwarmCommand('checkpoint save'), { op: 'ckpt_save' });
  assert.deepEqual(parseSwarmCommand('checkpoint save before refactor'), { op: 'ckpt_save', label: 'before refactor' });
  assert.deepEqual(parseSwarmCommand('checkpoint restore ck_1'), { op: 'ckpt_restore', id: 'ck_1', force: false });
  assert.deepEqual(parseSwarmCommand('checkpoint restore --force ck_1'), { op: 'ckpt_restore', id: 'ck_1', force: true });
  for (const bad of ['checkpoint list extra', 'checkpoint save --bad', 'checkpoint restore', 'checkpoint restore --force', 'checkpoint restore ck_1 --bad', 'checkpoint restore -x', 'checkpoint diff ck_1', 'checkpoint --bad']) {
    assert.equal(parseSwarmCommand(bad).op, 'error', `expected error: ${bad}`);
  }

  // Non-git repo degrades to state-only save and fail-closed restore
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p1-ng-data-');
  const plainDir = makeTempDir('us-p1-ng-dir-');
  const host = createMockV2Host({ omitRpc: true });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: plainDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'c-ng', directory: plainDir });
    await host.invokeCommand('swarm', 'non-git ckpt', { sessionID: 'c-ng' });
    await host.invokeCommand('swarm', 'checkpoint save snap-1', { sessionID: 'c-ng' });
    const savedMsg = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.match(savedMsg, /state-only/);
    const cid = savedMsg.match(/ck_[0-9a-f]+/)[0];
    await host.invokeCommand('swarm', `checkpoint restore ${cid}`, { sessionID: 'c-ng' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Restore blocked:.*state-only/i);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(dataDir);
    rmTempDir(plainDir);
  }
});

test('P1-3: auto pre_merge checkpoint, fail-closed restore checks, --force restore (HEAD/branch/merged_*/leases), lease conflict & cap-16 GC', { timeout: 60_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p1-ck-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'v0\n', 'src/b.txt': 'b0\n' });
  const host = createMockV2Host({ omitRpc: true });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    host.seedSession({ id: 'c-ck', directory: repo.dir });
    await host.invokeCommand('swarm', 'ckpt test', { sessionID: 'c-ck' });
    const head0 = gitSync(repo.dir, ['rev-parse', 'HEAD']).trim();

    const w1 = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w1', brief: 'Edit src/a.txt cleanly and commit before done.', workspace: 'worktree', leases: ['src/a.txt'] }, { sessionID: 'c-ck' })).workers[0];
    fs.writeFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'v1\n', 'utf8');
    gitSync(w1.worktreePath, ['add', 'src/a.txt']);
    gitSync(w1.worktreePath, ['commit', '-m', 'w1 v1']);
    const brSha1 = gitSync(w1.worktreePath, ['rev-parse', 'HEAD']).trim();

    // Squash merge writes automatic pre_merge checkpoint at head0
    const mRes = parseRes(await host.invokeTool('swarm', { action: 'merge', name: 'w1', mode: 'squash' }, { sessionID: 'c-ck' }));
    assert.equal(mRes.merged, true);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'v1\n');

    // Add a second commit on w1 branch AND add a new file on main so we can test branch repoint + untracked collision
    fs.writeFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'v2\n', 'utf8');
    gitSync(w1.worktreePath, ['add', 'src/a.txt']);
    gitSync(w1.worktreePath, ['commit', '-m', 'w1 v2']);

    await host.invokeCommand('swarm', 'checkpoint list', { sessionID: 'c-ck' });
    const listTxt = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.match(listTxt, /pre_merge/);
    const preMergeId = listTxt.match(/ck_[0-9a-f]+/)[0];

    // Invalid ID & unknown ID fail-closed (even with --force)
    await host.invokeCommand('swarm', 'checkpoint restore ../evil --force', { sessionID: 'c-ck' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Restore blocked:.*invalid/i);
    await host.invokeCommand('swarm', 'checkpoint restore ck_deadbeef0000 --force', { sessionID: 'c-ck' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Restore blocked:.*not found/i);

    // Working worker blocks restore without --force
    await host.invokeCommand('swarm', `checkpoint restore ${preMergeId}`, { sessionID: 'c-ck' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /working workers active/i);

    // Pause w1, then dirty base blocks without --force
    await host.invokeCommand('swarm', 'pause w1', { sessionID: 'c-ck' });
    host.emit('session.execution.interrupted', { sessionID: w1.sessionId, reason: 'user' });
    await host.flushMicrotasks();
    fs.writeFileSync(path.join(repo.dir, 'src/b.txt'), 'dirty\n', 'utf8');
    await host.invokeCommand('swarm', `checkpoint restore ${preMergeId}`, { sessionID: 'c-ck' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /dirty base/i);
    gitSync(repo.dir, ['checkout', '--', 'src/b.txt']);

    // Untracked collision blocks even with --force (commit a file removal then place untracked file with same name)
    fs.writeFileSync(path.join(repo.dir, 'src/c.txt'), 'c0\n', 'utf8');
    gitSync(repo.dir, ['add', 'src/c.txt']);
    gitSync(repo.dir, ['commit', '-m', 'add c']);
    await host.invokeCommand('swarm', 'checkpoint save with-c', { sessionID: 'c-ck' });
    const withCId = host.calls.synthetic[host.calls.synthetic.length - 1].text.match(/ck_[0-9a-f]+/)[0];
    gitSync(repo.dir, ['rm', 'src/c.txt']);
    gitSync(repo.dir, ['commit', '-m', 'rm c']);
    fs.writeFileSync(path.join(repo.dir, 'src/c.txt'), 'untracked-blocker\n', 'utf8');
    await host.invokeCommand('swarm', `checkpoint restore ${withCId} --force`, { sessionID: 'c-ck' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /untracked collision/i);
    fs.unlinkSync(path.join(repo.dir, 'src/c.txt'));

    // Lease conflict: w2 acquires src/a.txt after w1 merged -> restore preMergeId fails closed BEFORE resetting HEAD
    const w2 = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w2', brief: 'Hold lease on src/a.txt to verify conflict block.', leases: ['src/a.txt'] }, { sessionID: 'c-ck' })).workers[0];
    await host.invokeCommand('swarm', `checkpoint restore ${preMergeId} --force`, { sessionID: 'c-ck' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /lease conflict/i);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'v1\n', 'HEAD must NOT change on lease conflict');
    await host.invokeCommand('swarm', 'kill w2', { sessionID: 'c-ck' });

    // Resume w1 so it's working + dirty base -> --force pauses w1, writes pre_restore, resets HEAD, repoints w1 branch, clears merged_*, re-acquires write lease
    await host.invokeCommand('swarm', 'resume w1', { sessionID: 'c-ck' });
    fs.writeFileSync(path.join(repo.dir, 'src/b.txt'), 'dirty-force\n', 'utf8');
    const int0 = host.calls.interrupt.length;
    await host.invokeCommand('swarm', `checkpoint restore ${preMergeId} --force`, { sessionID: 'c-ck' });
    const rMsg = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.match(rMsg, /Restored/);
    assert.match(rMsg, /pre-restore ck_/);
    assert.ok(host.calls.interrupt.slice(int0).some((i) => i.sessionID === w1.sessionId));
    assert.equal(gitSync(repo.dir, ['rev-parse', 'HEAD']).trim(), head0);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'v0\n');
    assert.equal(gitSync(w1.worktreePath, ['rev-parse', 'HEAD']).trim(), brSha1);
    const stAfter = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-ck' }));
    const w1a = stAfter.workers.find((w) => w.name === 'w1');
    assert.equal(w1a.state, 'paused');
    assert.equal(w1a.mergedAt, null);
    assert.ok(stAfter.leases.some((l) => l.worker === 'w1' && l.mode === 'write' && l.path === 'src/a.txt'));

    // Cap 16 GC: batch-seed 13 checkpoints + refs (3 already exist = 16), then run 2 real saves -> 16 remain & oldest evicted (incl. git ref)
    const swId = stAfter.swarm.id;
    const store = [...getRegistry().stores.values()][0];
    const seedLines = [];
    for (let i = 0; i < 13; i++) {
      const sid = `ck_seed_${String(i).padStart(2, '0')}`;
      const ref = `refs/ultraswarm/ckpt/${swId}/${sid}`;
      store.run(
        `INSERT INTO checkpoints (id, swarm_id, label, reason, head_sha, ref_name, state_json, created_at)
         VALUES (?, ?, ?, 'manual', ?, ?, '{}', ?)`,
        sid, swId, `seed-${i}`, head0, ref, 1000 + i,
      );
      seedLines.push(`update ${ref} ${head0}\n`);
    }
    execFileSync('git', ['update-ref', '--stdin'], { cwd: repo.dir, input: seedLines.join(''), stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    // Also backdate preMergeId older than seeds so it is evicted first
    store.run('UPDATE checkpoints SET created_at = 500 WHERE id = ?', preMergeId);
    await host.invokeCommand('swarm', 'checkpoint save real-1', { sessionID: 'c-ck' });
    await host.invokeCommand('swarm', 'checkpoint save real-2', { sessionID: 'c-ck' });
    const rt = [...getRegistry().runtimes.values()][0];
    const all = rt.listCheckpoints(swId);
    assert.equal(all.length, 16);
    const refs = gitSync(repo.dir, ['for-each-ref', '--format=%(refname)', `refs/ultraswarm/ckpt/${swId}`]).trim().split(/\r?\n/).filter(Boolean);
    assert.equal(refs.length, 16);
    assert.equal(refs.includes(`refs/ultraswarm/ckpt/${swId}/${preMergeId}`), false, 'evicted git ref must be deleted');
    assert.equal(refs.includes(`refs/ultraswarm/ckpt/${swId}/ck_seed_00`), false, 'second oldest evicted ref must be deleted');

    // Prune refs when stopSwarm prunes old stopped swarms
    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-ck' });
    store.run('UPDATE swarms SET updated_at = 1 WHERE id = ?', swId);
    const now = Date.now();
    for (let i = 0; i < 25; i++) {
      store.run(
        `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at)
         VALUES (?, 't', ?, ?, 'stopped', 0, ?, ?)`,
        `sw_pad_${i}`, repo.dir, `cp_${i}`, now + i, now + i,
      );
    }
    host.seedSession({ id: 'c-trigger', directory: repo.dir });
    await host.invokeCommand('swarm', 'trigger prune', { sessionID: 'c-trigger' });
    await host.invokeCommand('swarm', 'stop', { sessionID: 'c-trigger' });
    const refsAfterPrune = gitSync(repo.dir, ['for-each-ref', '--format=%(refname)', `refs/ultraswarm/ckpt/${swId}`]).trim();
    assert.equal(refsAfterPrune, '', 'pruneFinishedSwarms + stopSwarm must delete pruned checkpoint git refs');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('P1-4: ctx.rpc zero-LLM toast bridge, headless fallback, <=4Hz changed coalescing, and multi-setup promotion', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p1-rpc-data-');
  const repoDir = makeTempDir('us-p1-rpc-repo-');
  const host = createMockV2Host({ failRpcEmit: (name) => failToast && name === 'toast' });
  let failToast = false;
  let d1, d2;
  try {
    // Concurrent setup() calls share a single rpc.register (no leaked handle)
    [d1, d2] = await Promise.all([
      setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } })),
      setup(host.makeContext({ directory: path.join(repoDir, 'sub'), options: { data_dir: dataDir } })),
    ]);
    assert.equal(host.calls.rpcRegisters, 1, 'concurrent multi-setup shares 1 RPC registration');
    assert.equal(host.getRpcDef().id, SWARM_RPC.id);
    assert.ok(SWARM_RPC.events.changed.schema['~standard']);
    assert.ok(SWARM_RPC.events.toast.schema['~standard']);
    assert.equal(getRegistry().rpcTimers.size, 0, '0 RPC timers when idle');

    // Before TUI pings/snapshots (headless): /swarm help uses synthetic fallback
    host.seedSession({ id: 'c-r', directory: repoDir });
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-r' });
    assert.equal(host.calls.synthetic.length, 1);
    assert.equal(host.calls.rpcEvents.filter((e) => e.name === 'toast').length, 0);

    // TUI calls ping -> tuiSeen=true; /swarm status emits RPC toast & 0 synthetic!
    assert.deepEqual(await host.callRpc('ping'), { ok: true });
    assert.equal(await host.callRpc('snapshot', { sessionID: 'c-r' }), null);
    const syn0 = host.calls.synthetic.length;
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-r' });
    assert.equal(host.calls.synthetic.length, syn0, 'TUI-attached control reply must skip synthetic');
    const toasts = host.calls.rpcEvents.filter((e) => e.name === 'toast');
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].payload.sessionID, 'c-r');
    assert.equal(toasts[0].payload.variant, 'info');

    // When RPC toast emit rejects, notify returns false, drops active clients, and falls back to synthetic
    failToast = true;
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-r' });
    assert.equal(host.calls.synthetic.length, syn0 + 1, 'failed RPC toast must fall back to synthetic');
    failToast = false;
    assert.deepEqual(await host.callRpc('ping'), { ok: true });

    // Burst mutations coalesce to <= 4Hz (1 trailing changed event per 250ms)
    host.calls.rpcEvents.length = 0;
    await host.invokeCommand('swarm', 'rpc burst', { sessionID: 'c-r' });
    for (let i = 0; i < 6; i++) await host.invokeTool('board_post', { text: `msg ${i}` }, { sessionID: 'c-r' });
    assert.equal(host.calls.rpcEvents.filter((e) => e.name === 'changed').length, 0);
    await sleep(320);
    const ch1 = host.calls.rpcEvents.filter((e) => e.name === 'changed' && e.payload.sessionID === 'c-r');
    assert.equal(ch1.length, 1, `expected 1 coalesced changed event, got ${ch1.length}`);
    assert.equal(ch1[0].payload.snapshot.head, 6);

    // Effect Schema.Json regression (#255): snapshot() and changed payloads must never contain undefined values
    const assertNoUndefined = (val, p = '$') => {
      assert.notEqual(val, undefined, `unexpected undefined at ${p}`);
      if (Array.isArray(val)) val.forEach((v, i) => assertNoUndefined(v, `${p}[${i}]`));
      else if (val && typeof val === 'object') for (const [k, v] of Object.entries(val)) assertNoUndefined(v, `${p}.${k}`);
    };
    assertNoUndefined(ch1[0].payload, 'changed[0]');
    host.calls.rpcEvents.length = 0;
    await host.invokeTool('swarm', {
      action: 'add', name: 'wjson', read_only: true,
      brief: 'Goal: verify RPC snapshot emits strict JSON values with zero undefined fields.',
    }, { sessionID: 'c-r' });
    const snap = await host.callRpc('snapshot', { sessionID: 'c-r' });
    assertNoUndefined(snap, 'snapshot');
    const wj = snap.workers.find((w) => w.name === 'wjson');
    assert.ok(wj, 'expected spawned worker in snapshot');
    assert.equal(wj.model, null);
    assert.equal(wj.mergedAt, null);
    assert.equal(wj.pauseReason, null);
    assert.equal(typeof wj.sessionId, 'string');
    assert.equal(typeof snap.swarm.title, 'string');
    await sleep(320);
    const ch2 = host.calls.rpcEvents.filter((e) => e.name === 'changed' && e.payload.sessionID === 'c-r');
    assert.ok(ch2.length >= 1, 'expected changed event after worker spawn');
    assertNoUndefined(ch2[ch2.length - 1].payload, 'changed[worker]');
    const rt = [...getRegistry().runtimes.values()][0];
    const origGetStatus = rt.getStatus;
    rt.getStatus = (id) => {
      const s = origGetStatus(id);
      return s && {
        ...s,
        swarm: { ...s.swarm, title: undefined, pauseReason: undefined },
        workers: s.workers.map((w) => ({ ...w, sessionId: undefined, model: undefined, mergedAt: undefined, pauseReason: undefined })),
      };
    };
    try {
      const nullSnap = await host.callRpc('snapshot', { sessionID: 'c-r' });
      assertNoUndefined(nullSnap, 'snapshot[absent]');
      assert.equal(nullSnap.swarm.title, '');
      assert.equal(Object.hasOwn(nullSnap.swarm, 'pauseReason'), false);
      assert.deepEqual(
        [nullSnap.workers[0].sessionId, nullSnap.workers[0].model, nullSnap.workers[0].mergedAt, nullSnap.workers[0].pauseReason],
        ['', null, null, null],
      );
    } finally {
      rt.getStatus = origGetStatus;
    }

    // Disposing owner promotes slot 2; disposing slot 2 clears rpcReg & tuiSeen
    await d1(); d1 = undefined;
    assert.equal(host.calls.rpcRegisters, 2);
    await d2(); d2 = undefined;
    assert.equal(getRegistry().tuiSeen, false);
    assert.equal(getRegistry().rpcTimers.size, 0);
  } finally {
    if (d1) await d1();
    if (d2) await d2();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('P1-5: built dist/tui.js has 0 sqlite/runtime/timer imports, native ctx.theme sidebar, collapse/nav/hover/toast & R6 resync', async () => {
  const tuiPath = path.join(ROOT, 'dist', 'tui.js');
  const code = fs.readFileSync(tuiPath, 'utf8');
  assert.ok(code.length > 0 && Buffer.byteLength(code, 'utf8') <= 12_288);
  assert.match(code, /from\s+["']@opentui\/solid["']/);
  assert.match(code, /from\s+["']solid-js["']/);
  assert.equal(/sqlite|swarm\.db|node:|setTimeout|onClick|server\.instance\.disposed|session\.panel/.test(code), false, 'dist/tui.js must be DB/dead-API free');
  if (/\bsetInterval\b/.test(code)) {
    assert.equal(/\bclearInterval\b/.test(code), true, 'setInterval keepalive must call clearInterval on dispose');
    assert.equal(/\.unref\b/.test(code), true, 'setInterval keepalive must unref timer');
  }

  const tmp = makeTempDir('us-p1-tui-');
  const walkNodes = (n, out = []) => {
    if (!n || typeof n !== 'object') return out;
    out.push(n);
    for (const c of n.children || []) walkNodes(c, out);
    return out;
  };
  const nodeText = (n) => (typeof n === 'string' ? n : (n?.children || []).map(nodeText).join(''));
  try {
    fs.writeFileSync(path.join(tmp, 'solid.mjs'), `
      export function createSignal(init) {
        let v = init; const subs = new Set();
        return [() => { if (globalThis.__usTrack) subs.add(globalThis.__usTrack); return v; }, (nv) => { v = typeof nv === 'function' ? nv(v) : nv; for (const f of [...subs]) f(); }];
      }
    `, 'utf8');
    fs.writeFileSync(path.join(tmp, 'opentui.mjs'), `
      export function createElement(tag) { return { tag, props: {}, children: [] }; }
      export function setProp(el, k, v) { el.props[k] = v; }
      export function insert(el, child) {
        if (typeof child === 'function') {
          const run = () => { const prev = globalThis.__usTrack; globalThis.__usTrack = run; try { const out = child(); el.children = out == null ? [] : [out]; } finally { globalThis.__usTrack = prev; } };
          run();
        } else el.children.push(child);
      }
    `, 'utf8');
    const solidUrl = pathToFileURL(path.join(tmp, 'solid.mjs')).href;
    const { createSignal } = await import(solidUrl);
    const patched = code
      .replaceAll('"@opentui/solid"', JSON.stringify(pathToFileURL(path.join(tmp, 'opentui.mjs')).href))
      .replaceAll('"solid-js"', JSON.stringify(solidUrl));
    const entry = path.join(tmp, 'tui.mjs');
    fs.writeFileSync(entry, patched, 'utf8');
    const mod = await import(pathToFileURL(entry).href);
    assert.equal(mod.default.id, 'opencode-ultraswarm.tui');

    const listeners = {};
    const dataListeners = {};
    const toasts = [];
    const navs = [];
    const snapReq = [];
    const pingInputs = [];
    const byeInputs = [];
    let slotCfg = null;
    let pingCalls = 0;
    let byeCalls = 0;
    let themeReads = 0;
    let selectedText = '';
    let nextSnap = null;
    let resolveLateSnap = null;
    let storeMutations = 0;
    const makeTheme = (mode) => ({
      text: {
        base: `${mode}-base`, muted: `${mode}-muted`,
        action: { primary: { base: `${mode}-pri`, selected: `${mode}-sel-pri` } },
        feedback: { success: { base: `${mode}-ok` }, warning: { base: `${mode}-warn` }, error: { base: `${mode}-err` }, info: { base: `${mode}-info` } },
      },
      diff: {
        text: { added: `${mode}-diff-add`, removed: `${mode}-diff-rem` },
        lineNumber: { text: `${mode}-diff-ln` },
      },
      syntax: { function: `${mode}-syn-fn`, type: `${mode}-syn-type` },
      background: { selection: `${mode}-sel`, raised: { high: `${mode}-hov`, max: `${mode}-hov-max` } },
      decrease: (c, n) => `${c}-d${n}`,
    });
    const [themeSig, setThemeSig] = createSignal(makeTheme('dark'));
    const [modeSig, setModeSig] = createSignal('dark');
    const [openSig, setOpenSig] = createSignal(true);
    const [settledSig, setSettledSig] = createSignal(false);
    const viewStore = { get open() { return openSig(); }, get settled() { return settledSig(); } };

    const dispose = await mod.default.setup({
      location: { directory: '/repo' },
      get theme() { themeReads += 1; return themeSig(); },
      get themeMode() { return modeSig(); },
      renderer: { getSelection: () => ({ getSelectedText: () => selectedText }) },
      storage: {
        store(name, opts) {
          assert.equal(name, 'view');
          assert.deepEqual(opts, { initial: { open: true, settled: false } });
          return [viewStore, async (mutate) => {
            assert.equal(typeof mutate, 'function');
            storeMutations += 1;
            const draft = { open: openSig(), settled: settledSig() };
            mutate(draft);
            setOpenSig(draft.open);
            setSettledSig(draft.settled);
          }];
        },
      },
      data: {
        on(ev, fn) {
          assert.notEqual(ev, 'server.instance.disposed');
          dataListeners[ev] = fn;
          return () => { delete dataListeners[ev]; };
        },
      },
      client: {
        rpc(def) {
          assert.equal(def.id, SWARM_RPC.id);
          return {
            async ping(inp) { pingCalls += 1; pingInputs.push(inp); return { ok: true }; },
            async bye(inp) { byeCalls += 1; byeInputs.push(inp); return { ok: true }; },
            async snapshot({ sessionID }) {
              snapReq.push(sessionID);
              if (sessionID === 's-late') return new Promise((r) => { resolveLateSnap = r; });
              return nextSnap;
            },
            events: { on(ev, fn) { listeners[ev] = fn; return () => { delete listeners[ev]; }; } },
          };
        },
      },
      ui: {
        toast: { show(t) { toasts.push(t); } },
        router: { navigate(r) { navs.push(r); } },
        slot(cfg) {
          const placementKeys = ['append', 'prepend', 'before', 'after', 'replace'].filter((k) => k in cfg);
          assert.equal(placementKeys.length, 1, 'slot must have exactly 1 placement key');
          assert.equal(cfg.append, 'sidebar.content');
          slotCfg = cfg;
          return () => { slotCfg = null; };
        },
      },
    });

    assert.equal(pingCalls, 1, 'tui setup must ping() once so active client flips before sidebar renders');
    assert.equal(pingInputs[0]?.client, 'tui');
    assert.match(String(pingInputs[0]?.clientId || ''), /^tui-/);
    assert.equal(themeReads, 0, 'ctx.theme must not be read eagerly in setup()');
    assert.deepEqual(Object.keys(dataListeners).sort(), ['global.disposed', 'server.connected']);

    const [sidSig, setSidSig] = createSignal('s-1');
    const root = slotCfg.render({ get sessionID() { return sidSig(); } });
    await sleep(10);
    assert.deepEqual(snapReq, ['s-1']);
    assert.equal(root.children.length, 0, 'idle session must render empty/null');
    assert.equal(root.props.visible, false);
    assert.equal(themeReads, 0, 'ctx.theme must not be read while idle');

    // Toast event forwards sessionID only when present & uses 4000ms duration
    listeners.toast({ data: { title: 'Swarm', message: 'Swarm stopped.', variant: 'success' } });
    listeners.toast({ data: { title: 'Swarm', message: 'Worker done.', variant: 'info', sessionID: 'ses-w1' } });
    listeners.toast({ data: { title: 'Swarm', message: 'line 1\nline 2', variant: 'info' } });
    listeners.toast({ data: { title: 'Swarm', message: 'UI: http://127.0.0.1:4321/#token=abc', variant: 'info' } });
    assert.equal(toasts.length, 4);
    assert.equal('sessionID' in toasts[0], false);
    assert.equal(toasts[0].duration, 4000);
    assert.equal(toasts[1].sessionID, 'ses-w1');
    assert.equal(toasts[1].duration, 4000);
    assert.equal(toasts[2].duration, 4000);
    assert.equal(toasts[3].duration, 4000);

    // Active swarm with multiple states, merged worktree, pauseReason & long provider models
    const mkSnap = (over = {}) => ({
      swarm: { id: 'sw_1', title: 'Auth & TUI polish', status: 'active', coordinatorSessionId: 's-1', createdAt: Date.now() - 12 * 60_000, maxMinutes: 45, tokensUsed: 142_000, maxTokens: 2_000_000, turnsUsed: 9, ...over.swarm },
      head: 42, budgetPct: 27, barriers: 1, unmerged: 2,
      ...(over.barrierTargets ? { barrierTargets: over.barrierTargets } : {}),
      workers: over.workers ?? [
        { name: 'api', sessionId: 'ses-w1', state: 'working', model: 'anthropic/claude-sonnet-4-5-preview', turnsUsed: 4, workspace: 'worktree' },
        { name: 'tui', sessionId: 'ses-w2', state: 'waiting', model: 'deepseek/deepseek-v4.1-flash:free', turnsUsed: 2, workspace: 'worktree', mergedAt: Date.now() },
        { name: 'probe', sessionId: 'ses-w3', state: 'paused', pauseReason: 'billing_exhausted', model: 'google/gemini-2.5-pro:latest', turnsUsed: 5, workspace: 'inherit' },
        { name: 'netw', sessionId: 'ses-w4', state: 'paused', pauseReason: 'network_offline', model: null, turnsUsed: 1, workspace: 'inherit' },
        { name: 'rlw', sessionId: 'ses-w5', state: 'paused', pauseReason: 'rate_limited', model: 'p/m-free', turnsUsed: 1, workspace: 'inherit' },
        { name: 'rstw', sessionId: 'ses-w6', state: 'paused', pauseReason: 'restarted', model: 'o/x', turnsUsed: 1, workspace: 'inherit' },
        { name: 'dead', sessionId: 'ses-w7', state: 'killed', model: 'o/y', turnsUsed: 0, workspace: 'inherit' },
        { name: 'done', sessionId: 'ses-w8', state: 'stopped', model: 'o/z', turnsUsed: 0, workspace: 'inherit' },
      ],
    });
    listeners.changed({ data: { sessionID: 's-1', snapshot: mkSnap() } });
    assert.equal(root.props.visible, true);
    assert.ok(themeReads > 0, 'ctx.theme read lazily inside reactive insert()');
    const nodes = walkNodes(root);
    for (const n of nodes) {
      assert.equal('onClick' in n.props, false, 'dead onClick prop forbidden');
      assert.equal(n.tag, n.tag === 'span' ? 'NO_SPAN' : n.tag, 'avoid <span> with direct fg');
      if (n.tag === 'box') assert.equal('bg' in n.props, false, 'use backgroundColor instead of bg');
    }
    const hdr = nodes.find((n) => typeof n.props.onMouseDown === 'function');
    assert.ok(hdr);
    assert.match(nodeText(hdr), /^▾Swarm● active#42 · 1\/8$/);
    assert.equal(hdr.children[1].props.attributes, 1);
    assert.equal(hdr.children[2].props.fg, 'dark-ok');
    assert.equal(nodeText(root).includes('← coord'), false, 'coord tab omits back link');
    assert.equal(nodeText(root).includes('Auth & TUI polish'), false, 'coord tab omits duplicate session title');
    assert.ok(nodes.some((n) => n.tag === 'box' && nodeText(n) === '━━──' && n.children[0].props.fg === 'dark-info' && n.children[1].props.fg === 'dark-muted'));
    assert.ok(nodes.some((n) => nodeText(n) === '12/45m · 142k'));
    assert.ok(nodes.some((n) => nodeText(n) === '· 2u' && n.props.fg === 'dark-warn'));
    assert.ok(nodes.some((n) => nodeText(n) === '· 1b' && n.props.fg === 'dark-info'));
    // 8 workers with 3 settled auto-fold behind clickable ▸ +3 settled row; expand to inspect all 8 sorted rows
    const foldBtn = nodes.find((n) => n.tag === 'box' && typeof n.props.onMouseDown === 'function' && nodeText(n).includes('+3 settled'));
    assert.ok(foldBtn, 'settled workers (>6 total, >=2 settled) must auto-fold');
    foldBtn.props.onMouseDown({ button: 0 });
    assert.equal(settledSig(), true);
    const allNodes = walkNodes(root);
    assert.ok(allNodes.some((n) => nodeText(n) === 'cl-sonnet-4-5'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'ds-v4.1-flash'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'gm-2.5-pro'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'default'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'wt✓' && n.props.fg === 'dark-ok'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'bill  5t   ·'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'net  1t   ·'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'rl  1t   ·'));
    assert.ok(allNodes.some((n) => nodeText(n) === 'rst  1t   ·'));
    const workerRows = allNodes.filter((n) => n.tag === 'box' && typeof n.props.onMouseUp === 'function' && !nodeText(n).includes('← coord'));
    assert.deepEqual(
      workerRows.map((r) => nodeText(r.children[1])),
      ['api', 'probe', 'rlw', 'netw', 'rstw', 'tui', 'done', 'dead'],
      'worker rows must be urgency-sorted without @ prefix or mutating snapshot',
    );
    const probeRow = workerRows.find((n) => nodeText(n.children[1]) === 'probe');
    assert.equal(nodeText(probeRow.children[0]), '◐');
    assert.equal(probeRow.children[0].props.fg, 'dark-err', 'billing_exhausted paused glyph uses error');
    const netRow = workerRows.find((n) => nodeText(n.children[1]) === 'netw');
    assert.equal(netRow.children[0].props.fg, 'dark-warn', 'network_offline paused glyph uses warning');
    const deadRow = workerRows.find((n) => nodeText(n.children[1]) === 'dead');
    assert.equal(nodeText(deadRow.children[0]), '×');
    assert.equal(deadRow.children[0].props.fg, 'dark-muted', 'killed glyph uses muted');
    assert.equal(deadRow.children[1].props.fg, 'dark-muted', 'killed name must be dimmed');
    const doneRow = workerRows.find((n) => nodeText(n.children[1]) === 'done');
    assert.equal(nodeText(doneRow.children[0]), '×');
    assert.equal(doneRow.children[0].props.fg, 'dark-muted', 'stopped glyph uses muted');
    assert.equal(doneRow.children[1].props.fg, 'dark-muted', 'stopped name must be dimmed');

    // Hover backgroundColor mutation (with child-crossing bounds guard) + left-button & selection guards
    const apiRow = workerRows.find((n) => nodeText(n.children[1]) === 'api');
    apiRow.screenX = 10; apiRow.screenY = 5; apiRow.width = 30; apiRow.height = 1;
    assert.equal(apiRow.props.backgroundColor, undefined);
    apiRow.props.onMouseOver();
    assert.equal(apiRow.props.backgroundColor, 'dark-hov');
    apiRow.props.onMouseOut({ x: 15, y: 5 });
    assert.equal(apiRow.props.backgroundColor, 'dark-hov', 'child-crossing inside row bounds must not clear hover');
    apiRow.props.onMouseOut({ x: 15, y: 6 });
    assert.equal(apiRow.props.backgroundColor, undefined);
    apiRow.props.onMouseUp({ button: 2 });
    selectedText = 'dragged';
    apiRow.props.onMouseUp({ button: 0 });
    assert.equal(navs.length, 0);
    selectedText = '';
    apiRow.props.onMouseUp({ button: 0 });
    apiRow.props.onMouseUp();
    assert.deepEqual(navs, [{ type: 'session', sessionID: 'ses-w1' }, { type: 'session', sessionID: 'ses-w1' }]);

    // Collapse via onMouseDown (right-click ignored, left-click persists via draft fn)
    const mutBeforeCollapse = storeMutations;
    const hdr2 = allNodes.find((n) => typeof n.props.onMouseDown === 'function');
    hdr2.props.onMouseDown({ button: 2 });
    assert.equal(storeMutations, mutBeforeCollapse);
    hdr2.props.onMouseDown({ button: 0 });
    assert.equal(storeMutations, mutBeforeCollapse + 1);
    assert.equal(openSig(), false);
    assert.match(nodeText(root), /^▸Swarm● active!4 · 2u#42 · 1\/8$/);
    walkNodes(root).find((n) => typeof n.props.onMouseDown === 'function').props.onMouseDown({ button: 0 });
    assert.equal(openSig(), true);

    // Worker tab shows full-row ← coord & title + active rail + live light-mode token remap
    navs.length = 0;
    setSidSig('ses-w1');
    setModeSig('light');
    setThemeSig(makeTheme('light'));
    const wNodes = walkNodes(root);
    const subRow = wNodes.find((n) => n.tag === 'box' && typeof n.props.onMouseUp === 'function' && nodeText(n).includes('← coord'));
    assert.ok(subRow, '← coord navigation must live on the full sub row');
    const back = wNodes.find((n) => nodeText(n) === '← coord');
    assert.ok(back && back.props.fg === 'light-syn-fn');
    assert.ok(wNodes.some((n) => nodeText(n) === 'Auth & TUI polish' && n.props.truncate === true && n.props.wrapMode === 'none'));
    assert.ok(wNodes.some((n) => nodeText(n) === '● active' && n.props.fg === 'light-diff-add'), 'light mode uses diff.text.added for success');
    assert.ok(wNodes.some((n) => nodeText(n) === 'wt✓' && n.props.fg === 'light-diff-add'));
    assert.ok(wNodes.some((n) => nodeText(n) === '· 2u' && n.props.fg === '#945800'), 'light mode uses WCAG AA #945800 for warning');
    assert.ok(wNodes.some((n) => nodeText(n) === '· 1b' && n.props.fg === '#1D5FD6'), 'light mode uses WCAG AA #1D5FD6 for info');
    subRow.props.onMouseUp({ button: 0 });
    assert.deepEqual(navs, [{ type: 'session', sessionID: 's-1' }]);
    const curApi = wNodes.find((n) => n.tag === 'box' && typeof n.props.onMouseUp === 'function' && !nodeText(n).includes('← coord') && nodeText(n.children[2]) === 'api');
    assert.equal(curApi.props.paddingLeft, 0);
    assert.equal(curApi.props.backgroundColor, 'light-sel');
    assert.equal(nodeText(curApi.children[0]), '▸');
    assert.equal(curApi.children[0].props.fg, 'light-syn-fn');
    assert.equal(curApi.children[2].props.fg, 'light-syn-fn');
    assert.equal(curApi.children[2].props.attributes, 1);

    // Paused swarm pauseReason tag + barrier pulse + >=80% warning & >=100% error 4-cell budget gauge colors
    listeners.changed({ data: { sessionID: 'ses-w1', snapshot: mkSnap({ swarm: { status: 'paused', pauseReason: 'network_offline', tokensUsed: 1_600_000 }, barrierTargets: ['api', 'tui'] }) } });
    assert.match(nodeText(root), /◐ paused net/);
    assert.ok(walkNodes(root).some((n) => n.tag === 'box' && nodeText(n) === 'wait:api, tui'));
    assert.ok(walkNodes(root).some((n) => n.tag === 'box' && nodeText(n) === '━━━━' && n.children[0].props.fg === '#945800'));
    listeners.changed({ data: { sessionID: 'ses-w1', snapshot: mkSnap({ swarm: { tokensUsed: 2_500_000 } }) } });
    assert.ok(walkNodes(root).some((n) => n.tag === 'box' && nodeText(n) === '━━━━' && n.children.length === 1 && n.children[0].props.fg === 'light-diff-rem'));

    // R6 resync: server.connected, global.disposed, changed "*", and null snapshot clears stale snap
    // pingCalls is 5 here: 1 mount ping + 4 non-empty toast ack pings
    await sleep(10);
    snapReq.length = 0;
    nextSnap = null;
    listeners.changed({ data: { sessionID: 'ses-w1', snapshot: mkSnap() } });
    assert.equal(root.props.visible, true);
    dataListeners['global.disposed']();
    assert.equal(pingCalls, 5, 'global.disposed clears fetched without pinging');
    setSidSig('s-1');
    setSidSig('ses-w1');
    await sleep(10);
    assert.ok(snapReq.includes('s-1'), 'global.disposed clears fetched so next render re-fetches');
    snapReq.length = 0;
    listeners.changed({ data: { sessionID: 'ses-w1', snapshot: mkSnap() } });
    assert.equal(root.props.visible, true);
    dataListeners['server.connected']();
    await sleep(10);
    assert.equal(pingCalls, 6);
    assert.deepEqual(snapReq, ['ses-w1']);
    assert.equal(root.props.visible, false, 'null snapshot clears stale state');
    listeners.changed({ data: { sessionID: '*', snapshot: null } });
    await sleep(10);
    assert.equal(pingCalls, 7);
    assert.deepEqual(snapReq, ['ses-w1', 'ses-w1']);

    // In-flight snapshot + dispose cleanup (bye called once, idempotent)
    const lateRoot = slotCfg.render({ sessionID: 's-late' });
    await dispose();
    await dispose();
    assert.equal(byeCalls, 1, 'dispose must call rpc.bye once');
    assert.deepEqual(byeInputs[0], pingInputs[0]);
    resolveLateSnap?.(mkSnap({ swarm: { id: 'sw_x', title: 'x', coordinatorSessionId: 's-late' }, workers: [] }));
    await sleep(10);
    assert.equal(lateRoot.children.length, 0);
    assert.equal(Object.keys(listeners).length, 0);
    assert.equal(Object.keys(dataListeners).length, 0);
    assert.equal(slotCfg, null);

    // Headless fallback: no theme/renderer/data, throwing storage.store falls back to signal
    const hListeners = {};
    let hSlot = null;
    const hDispose = await mod.default.setup({
      storage: { store() { throw new Error('no storage'); } },
      client: { rpc: () => ({ ping: async () => ({ ok: true }), snapshot: async () => null, events: { on: (e, f) => { hListeners[e] = f; return () => { delete hListeners[e]; }; } } }) },
      ui: { toast: { show() {} }, router: { navigate() {} }, slot: (c) => { hSlot = c; return () => { hSlot = null; }; } },
    });
    const hRoot = hSlot.render({ sessionID: 'h-1' });
    hListeners.changed({ data: { sessionID: 'h-1', snapshot: mkSnap({ swarm: { coordinatorSessionId: 'h-1' }, workers: [] }) } });
    assert.equal(hRoot.props.visible, true);
    walkNodes(hRoot).find((n) => typeof n.props.onMouseDown === 'function').props.onMouseDown();
    assert.match(nodeText(hRoot), /^▸Swarm/);
    await hDispose();
  } finally {
    delete globalThis.__usTrack;
    rmTempDir(tmp);
  }
});

test('P1-6: worker worktree dirty/untracked collision blocks restore, failedRepoint surfaced, saveCheckpoint ref fail & insert rollback, error.name parity', { timeout: 60_000 }, async () => {
  assert.equal(classifyProviderError({ name: 'AI.Error.Authentication', message: 'subscription ended' }).kind, 'hard_billing');

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p1-wt-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'v0\n', 'src/w.txt': 'w0\n' });
  const host = createMockV2Host({ omitRpc: true });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'c-w', directory: repo.dir });
    await host.invokeCommand('swarm', 'wt safety', { sessionID: 'c-w' });
    const rt = [...getRegistry().runtimes.values()][0];
    const store = [...getRegistry().stores.values()][0];
    const swId = rt.getSwarmBySession('c-w').id;

    // 1. gitUpdateRef failure (conflicting file at .git/refs/ultraswarm/ckpt) fails closed with 0 DB rows
    const refsDir = path.join(repo.dir, '.git', 'refs', 'ultraswarm');
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(path.join(refsDir, 'ckpt'), 'block', 'utf8');
    await assert.rejects(() => rt.saveCheckpoint(swId, { reason: 'manual', label: 'blocked' }), /failed to pin checkpoint ref/i);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM checkpoints WHERE swarm_id=?', swId).n, 0);
    fs.unlinkSync(path.join(refsDir, 'ckpt'));

    // 2. SQLite INSERT throw deletes orphaned pinned git ref
    store.exec("CREATE TRIGGER ck_fail BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT, 'ck-boom'); END;");
    await assert.rejects(() => rt.saveCheckpoint(swId, { reason: 'manual', label: 'rollback' }), /ck-boom/);
    store.exec('DROP TRIGGER ck_fail;');
    assert.equal(gitSync(repo.dir, ['for-each-ref', '--format=%(refname)', `refs/ultraswarm/ckpt/${swId}`]).trim(), '');

    // 3. Worker worktree dirty edit & case-insensitive untracked collision block restore (HEAD, files, ckCount unchanged)
    const w1 = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w1', brief: 'Edit leased files in isolated worktree cleanly.', workspace: 'worktree', leases: ['src/a.txt', 'src/w.txt'] }, { sessionID: 'c-w' })).workers[0];
    fs.writeFileSync(path.join(w1.worktreePath, 'src/w.txt'), 'w-v1\n', 'utf8');
    gitSync(w1.worktreePath, ['add', 'src/w.txt']);
    gitSync(w1.worktreePath, ['commit', '-m', 'w1 v1']);
    const ck1 = await rt.saveCheckpoint(swId, { reason: 'manual', label: 'w1-v1' });

    // Remove src/w.txt on w1 branch and advance base HEAD
    gitSync(w1.worktreePath, ['rm', 'src/w.txt']);
    gitSync(w1.worktreePath, ['commit', '-m', 'w1 rm w']);
    await host.invokeCommand('swarm', 'pause w1', { sessionID: 'c-w' });
    fs.writeFileSync(path.join(repo.dir, 'src/a.txt'), 'base-v1\n', 'utf8');
    gitSync(repo.dir, ['add', 'src/a.txt']);
    gitSync(repo.dir, ['commit', '-m', 'base v1']);
    const baseHead = gitSync(repo.dir, ['rev-parse', 'HEAD']).trim();
    const ckCount0 = rt.listCheckpoints(swId).length;

    // Dirty tracked edit in worker worktree blocks force:false
    fs.writeFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'WT_DIRTY\n', 'utf8');
    const rDirty = await rt.restoreCheckpoint(swId, ck1.id, { force: false });
    assert.equal(rDirty.ok, false);
    assert.match(rDirty.error, /dirty worktree w1/i);
    assert.equal(gitSync(repo.dir, ['rev-parse', 'HEAD']).trim(), baseHead);
    assert.equal(fs.readFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'utf8'), 'WT_DIRTY\n');
    assert.equal(rt.listCheckpoints(swId).length, ckCount0);
    gitSync(w1.worktreePath, ['checkout', '--', 'src/a.txt']);

    // Case-insensitive untracked collision in worker worktree blocks BOTH force:false and force:true
    const colName = process.platform === 'win32' ? 'src/W.TXT' : 'src/w.txt';
    fs.writeFileSync(path.join(w1.worktreePath, colName), 'PRECIOUS\n', 'utf8');
    for (const force of [false, true]) {
      const rCol = await rt.restoreCheckpoint(swId, ck1.id, { force });
      assert.equal(rCol.ok, false, `force=${force} must fail closed on worker untracked collision`);
      assert.match(rCol.error, /untracked collision in worktree w1/i);
      assert.equal(gitSync(repo.dir, ['rev-parse', 'HEAD']).trim(), baseHead);
      assert.equal(fs.readFileSync(path.join(w1.worktreePath, colName), 'utf8'), 'PRECIOUS\n');
      assert.equal(rt.listCheckpoints(swId).length, ckCount0);
    }
    fs.unlinkSync(path.join(w1.worktreePath, colName));

    // Missing branchSha in checkpoint surfaces failedRepoint instead of silent omit
    const badState = JSON.parse(ck1.stateJson);
    badState.workers[0].branchSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    store.run('UPDATE checkpoints SET state_json=? WHERE id=?', JSON.stringify(badState), ck1.id);
    const rPart = await rt.restoreCheckpoint(swId, ck1.id, { force: false });
    assert.equal(rPart.ok, true);
    assert.deepEqual(rPart.failedRepoint, ['w1']);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});
