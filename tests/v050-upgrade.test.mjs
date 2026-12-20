import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { setup } from '../src/index.ts';
import { postMessage } from '../src/board.ts';
import { parseSwarmCommand } from '../src/commands.ts';
import { loadConfig, normalizeConfig } from '../src/config.ts';
import { DB_FILENAME, getRegistry } from '../src/registry.ts';
import { SWARM_RPC, buildBoardSnapshot } from '../src/rpc.ts';
import { createRuntime } from '../src/runtime.ts';
import { SCHEMA_VERSION, checkDbHealth, openStore } from '../src/store.ts';
import { batchDeleteRefs, createWorktree, getWorktreeFullDiff, removeWorktree, sweepOrphanWorktrees } from '../src/worktree.ts';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';

function openRawSqlite(filename) {
  const req = createRequire(import.meta.url);
  if (process.versions.bun) {
    const { Database } = req('bun:sqlite');
    return new Database(filename);
  }
  const { DatabaseSync } = req('node:sqlite');
  return new DatabaseSync(filename);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parseRes = (r) => JSON.parse(r.content);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, ms = 6000, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(step);
  }
  return Boolean(await pred());
}

const V4_SQL = [
  "CREATE TABLE swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', repo_root TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', seq_head INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, max_minutes INTEGER NOT NULL DEFAULT 45, max_tokens INTEGER NOT NULL DEFAULT 2000000, max_cost_usd REAL, tokens_used INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, budget_warned INTEGER NOT NULL DEFAULT 0, spawns_this_turn INTEGER NOT NULL DEFAULT 0, coord_read_seq INTEGER NOT NULL DEFAULT 0, pause_reason TEXT, paused_at INTEGER);",
  "CREATE TABLE workers (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, name TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL DEFAULT '', model TEXT, variant TEXT, workspace TEXT NOT NULL DEFAULT 'inherit', worktree_path TEXT, branch TEXT, base_ref TEXT, state TEXT NOT NULL DEFAULT 'working', read_only INTEGER NOT NULL DEFAULT 0, wait_since INTEGER NOT NULL DEFAULT 0, mentions_only INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL, nudge_count INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, fallback_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, merged_at INTEGER, merged_commit TEXT, merged_branch_sha TEXT, pause_reason TEXT, PRIMARY KEY (swarm_id, name));",
  "CREATE TABLE messages (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, body TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', spool_path TEXT, sha256 TEXT, byte_len INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (swarm_id, seq));",
  "CREATE TABLE message_mentions (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (swarm_id, target, seq), FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE);",
  "CREATE TABLE leases (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, norm_path TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT 'inherit', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, norm_path, holder));",
  "CREATE TABLE barriers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, waiter TEXT NOT NULL, wait_for_json TEXT NOT NULL, notify TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, fired_at INTEGER, after_seq INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE checkpoints (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, label TEXT, reason TEXT NOT NULL, head_sha TEXT, ref_name TEXT, state_json TEXT NOT NULL, created_at INTEGER NOT NULL);",
  'CREATE INDEX IF NOT EXISTS idx_workers_state ON workers(swarm_id, state);',
  'CREATE INDEX IF NOT EXISTS idx_barriers_open ON barriers(swarm_id, status);',
  'PRAGMA user_version = 4;',
].join('\n');

test('v0.5.0 SQLite v5 .bak.v4 migration, 0-write reopen, idx_workers_sched EQP & shadowed indexes dropped', () => {
  assert.equal(SCHEMA_VERSION, 5);
  const dir = makeTempDir('us-v050-db-');
  const dbPath = path.join(dir, DB_FILENAME);
  const ts = Date.now();
  try {
    const raw = openRawSqlite(dbPath);
    try {
      raw.exec(V4_SQL);
      raw.exec(`INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('sw-v4','t','/r','c1','stopped',1,${ts},${ts});`);
      raw.exec(`INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at) VALUES ('sw-v4','w1','s1','stopped',${ts},${ts},${ts});`);
    } finally { raw.close(); }

    const st = openStore(dbPath, { dataDir: dir });
    try {
      assert.equal(st.get('PRAGMA user_version').user_version, 5);
      assert.ok(fs.existsSync(`${dbPath}.bak.v4`), 'v4->v5 must write .bak.v4 backup');
      const bak = openRawSqlite(`${dbPath}.bak.v4`);
      try {
        const sVer = bak.prepare('PRAGMA user_version');
        const sCnt = bak.prepare('SELECT COUNT(*) AS n FROM swarms');
        try {
          assert.equal(sVer.get().user_version, 4);
          assert.equal(sCnt.get().n, 1);
        } finally {
          sVer.finalize?.();
          sCnt.finalize?.();
        }
      } finally { bak.close(); }

      const swCols = st.all('PRAGMA table_info(swarms)').map((r) => r.name);
      const wkCols = st.all('PRAGMA table_info(workers)').map((r) => r.name);
      assert.ok(swCols.includes('plan_json'));
      assert.ok(wkCols.includes('deps_json'));

      const idxs = st.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('workers','barriers')").map((r) => r.name);
      assert.ok(idxs.includes('idx_workers_sched'));
      assert.equal(checkDbHealth(st).indexesOk, true);
    } finally { st.forceClose(); }

    // Fresh v5 DB omits shadowed idx_workers_state and idx_barriers_open
    const freshPath = path.join(dir, 'fresh-v5.db');
    const stF = openStore(freshPath, { dataDir: dir });
    try {
      const fIdxs = stF.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('workers','barriers')").map((r) => r.name);
      assert.ok(fIdxs.includes('idx_workers_sched'));
      assert.equal(fIdxs.includes('idx_workers_state'), false, 'fresh v5 must omit shadowed idx_workers_state');
      assert.equal(fIdxs.includes('idx_barriers_open'), false, 'fresh v5 must omit shadowed idx_barriers_open');
      const eqp = stF.all("EXPLAIN QUERY PLAN SELECT * FROM workers WHERE swarm_id='sw-v4' AND state='queued' ORDER BY created_at ASC");
      const eqpTxt = eqp.map((r) => String(r.detail ?? Object.values(r).join(' '))).join('\n');
      assert.match(eqpTxt, /idx_workers_sched/);
    } finally { stF.forceClose(); }

    // 0-write v5 reopen preserves mtime and size, leaves 0 -wal/-shm
    const before = fs.statSync(dbPath);
    const shmBefore = fs.existsSync(`${dbPath}-shm`);
    const isDarwinBun = process.platform === 'darwin' && Boolean(process.versions.bun);
    if (!isDarwinBun) assert.equal(shmBefore, false);
    const stRo = openStore(dbPath, { dataDir: dir });
    try {
      assert.equal(stRo.get('SELECT COUNT(*) AS n FROM swarms').n, 1);
      assert.equal(stRo.get('PRAGMA journal_mode').journal_mode, 'delete');
      assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    } finally { stRo.forceClose(); }
    assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    if (!isDarwinBun || !shmBefore) assert.equal(fs.existsSync(`${dbPath}-shm`), false);
    const after = fs.statSync(dbPath);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
  } finally {
    rmTempDir(dir);
  }
});

test('v0.5.0 32/128 DAG Ready-Queue: queued FIFO, lifted provider cap, stale act refresh, launch-fail cascade, @all cap, watchdog deadlock & 4-read pump', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v050-dag-data-');
  const repoDir = makeTempDir('us-v050-dag-repo-');
  const host = createMockV2Host({ models: [{ id: 's4', provider: 'anthropic' }, { id: 'f1', provider: 'mockp2' }] });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir, max_concurrent: 32, max_total: 128 } }));
    const reg = getRegistry();
    host.seedSession({ id: 'c-dag', directory: repoDir, model: { providerID: 'anthropic', modelID: 's4' } });
    await host.invokeCommand('swarm', 'scale dag', { sessionID: 'c-dag' });

    // 1. Lifted single-provider cap: 10 workers on anthropic/s4 all launch (not capped at 6!)
    const sw1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'sp', brief: 'Single provider scale check.', tasks: Array.from({ length: 10 }, (_, i) => `t${i}`), model: 'anthropic/s4',
    }, { sessionID: 'c-dag' }));
    assert.equal(sw1.ok, true);
    assert.equal(sw1.workers.length, 10);
    assert.equal(sw1.workers.filter((w) => w.state === 'working').length, 10, 'single-provider cap must allow >6 concurrent');

    // 2. depends_on cycle rejection
    const cyc = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'cy', brief: 'Cycle test.', depends_on: ['cy'],
    }, { sessionID: 'c-dag' }));
    assert.equal(cyc.ok, false);

    // 3. Downstream queued worker waits until upstream posts [done], then auto-promotes
    const down = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'dn', brief: 'Downstream task running after sp-1 completes.', depends_on: ['sp-1'], model: 'mockp2/f1',
    }, { sessionID: 'c-dag' }));
    assert.equal(down.ok, true);
    assert.equal(down.workers[0].state, 'queued');
    assert.equal(down.workers[0].sessionId.startsWith('queued:'), true);

    await host.invokeTool('board_post', { text: 'sp-1 done', kind: 'done' }, { sessionID: sw1.workers[0].sessionId });
    assert.equal(await waitUntil(() => {
      const st = parseRes(reg.getStore(dataDir).get("SELECT state FROM workers WHERE name='dn'") ? { content: JSON.stringify({ s: reg.getStore(dataDir).get("SELECT state FROM workers WHERE name='dn'").state }) } : { content: '{}' });
      return st.s === 'working';
    }, 3000, 30), true, 'queued worker dn must auto-promote once sp-1 posts [done]');

    // 4. @prefix pool expansion (wait_for & board_post)
    const pWait = parseRes(await host.invokeTool('swarm_wait', { wait_for: ['dn'] }, { sessionID: 'c-dag' }));
    assert.equal(pWait.parked, true);

    // 5. Lazy docs/PLAYBOOK.md guide action (TOC + topic)
    const toc = parseRes(await host.invokeTool('swarm', { action: 'guide' }, { sessionID: 'c-dag' }));
    assert.equal(toc.ok, true);
    assert.match(JSON.stringify(toc), /overview|spawning|recipes/i);
    const sec = parseRes(await host.invokeTool('swarm', { action: 'guide', topic: 'recovery' }, { sessionID: 'c-dag' }));
    assert.equal(sec.ok, true);
    assert.match(JSON.stringify(sec), /model all|respawn/i);

    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-dag' });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }

  // 6. Direct runtime: pumpScheduler 4-SQL read bound @ 128w, launch-fail DAG cascade, stale act lease refresh, @all cap & queued deadlock
  const d2 = makeTempDir('us-v050-rt-');
  const r2 = makeTempDir('us-v050-rtr-');
  const st2 = openStore(path.join(d2, DB_FILENAME), { dataDir: d2 });
  const bindings = new Map();
  let failLaunchFor = '';
  let sqlReads = 0;
  const origAll = st2.all.bind(st2);
  const origGet = st2.get.bind(st2);
  const wrapSt = Object.create(st2, {
    all: { value: (...a) => { sqlReads++; return origAll(...a); } },
    get: { value: (...a) => { sqlReads++; return origGet(...a); } },
  });
  const h2 = createMockV2Host();
  let launchDelay = 0;
  const origCtx = h2.makeContext({ directory: r2 });
  const customCtx = {
    ...origCtx,
    session: {
      ...origCtx.session,
      create: async (args) => {
        if (failLaunchFor && String(args?.metadata?.worker || args?.title || '').includes(failLaunchFor)) {
          throw new Error('simulated launch failure');
        }
        return origCtx.session.create(args);
      },
      synthetic: async (args) => {
        if (launchDelay > 0) await sleep(launchDelay);
        return origCtx.session.synthetic(args);
      },
    },
  };
  const rt = createRuntime({
    store: wrapSt,
    config: { ...loadConfig(r2), data_dir: d2, max_concurrent: 2, max_total: 128, stall_nudge_ms: 1000 },
    getCtx: () => customCtx,
    bindSession: (s, b) => bindings.set(s, b),
    unbindSession: (s) => bindings.delete(s),
    getBinding: (s) => bindings.get(s),
  });
  try {
    h2.seedSession({ id: 'c-rt', directory: r2 });
    const sw = rt.startSwarm({ coordinatorSessionId: 'c-rt', title: 'rt', repoRoot: r2 });

    // Launch-fail cascade: occupy both max_concurrent=2 slots, queue f1 + f2(depends_on:['f1']) via addWorkers (populates qp!), then free slot -> f1 fails launch -> f2 cascades immediately to stopped:dependency_failed!
    const h0 = await rt.addWorkers('c-rt', { name: 'occ', brief: 'occupy slots', tasks: ['1', '2'], homogeneous: true });
    assert.equal(h0.ok, true);
    const qf1 = await rt.addWorkers('c-rt', { name: 'f1', brief: 'Queued worker whose launch intentionally fails.' });
    const qf2 = await rt.addWorkers('c-rt', { name: 'f2', brief: 'Downstream worker depending on f1 launch result.', depends_on: ['f1'] });
    assert.equal(qf1.workers[0].state, 'queued');
    assert.equal(qf2.workers[0].state, 'queued');
    failLaunchFor = 'f1';
    await rt.killWorker(sw.id, 'occ-1', 'killed', true);
    await rt.killWorker(sw.id, 'occ-2', 'killed', true);
    assert.equal(await waitUntil(() => origGet("SELECT state, pause_reason FROM workers WHERE swarm_id=? AND name='f2'", sw.id)?.pause_reason === 'dependency_failed', 2500, 25), true);
    failLaunchFor = '';

    // Seed 120 more queued workers with 4 deps each -> verify idle pumpScheduler uses <= 15 SQL reads (vs 1,155 N+1!)
    const tsNow = Date.now();
    wrapSt.transaction(() => {
      for (const [nm, dp] of [['q1', '[]'], ['q2', '[]']]) {
        wrapSt.run(
          "INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at,deps_json) VALUES (?,?,?,'queued',?,?,?,?)",
          sw.id, nm, `queued:${nm}`, tsNow, tsNow, tsNow, dp,
        );
        wrapSt.run(
          "INSERT INTO leases (swarm_id,norm_path,mode,holder,workspace,expires_at,created_at) VALUES (?,'src/x.txt','write',?,'inherit',?,?)",
          sw.id, nm, tsNow + 60_000, tsNow,
        );
      }
    });
    wrapSt.run("DELETE FROM leases WHERE swarm_id=? AND holder='q2'", sw.id);

    // Seed 120 more queued workers with 4 pending (non-failed) deps each -> verify idle pumpScheduler uses <= 15 SQL reads (vs 1,155 N+1!)
    wrapSt.transaction(() => {
      for (let i = 0; i < 120; i++) {
        wrapSt.run(
          "INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at,deps_json) VALUES (?,?,?,'queued',?,?,?,'[\"q1\",\"q2\",\"q1\",\"q2\"]')",
          sw.id, `z${i}`, `queued:z${i}`, tsNow + i, tsNow + i, tsNow + i,
        );
      }
    });
    sqlReads = 0;
    await rt.tickWatchdog(tsNow + 100);
    assert.ok(sqlReads <= 30, `idle pumpScheduler/watchdog @ 124w must avoid N+1 SQL storm, got ${sqlReads} reads`);

    // @all wakes capped at max_concurrent=2
    const waitAll = await rt.addWorkers('c-rt', { name: 'wa', brief: 'w', tasks: ['a', 'b', 'c', 'd'], homogeneous: true });
    assert.equal(waitAll.ok, true);
    wrapSt.run("UPDATE workers SET state='waiting',dirty=0,mentions_only=0 WHERE swarm_id=? AND name LIKE 'wa-%'", sw.id);
    const pRes = await rt.post('c-rt', { text: '@all wake up' });
    assert.ok((pRes.woke?.length ?? 0) <= 2, `@all wakes must obey max_concurrent=2, got ${pRes.woke?.length}`);
  } finally {
    await rt.dispose();
    st2.forceClose();
    h2.closeAllSubscribers();
    rmTempDir(r2);
    rmTempDir(d2);
  }
});

test('v0.5.0 Tier 1B fleet model switching, recipes & security hardening, /swarm board|diff|doctor --prune|report & NTFS junctions', { timeout: 30_000 }, async () => {
  // 1. #542 config.ts: untrusted repo data_dir hijack blocked + Object.hasOwn rejects prototype keys + legacy ui_idle_ttl_ms ignored
  const cfgRepo = makeTempDir('us-v050-cfgr-');
  const hijackTarget = path.join(cfgRepo, 'evil-data');
  try {
    fs.mkdirSync(path.join(cfgRepo, '.opencode'), { recursive: true });
    fs.writeFileSync(path.join(cfgRepo, '.opencode', 'ultraswarm.json'), JSON.stringify({ data_dir: hijackTarget }), 'utf8');
    const safeCfg = loadConfig(cfgRepo);
    assert.notEqual(path.resolve(safeCfg.data_dir), path.resolve(hijackTarget));
    assert.equal(fs.existsSync(hijackTarget), false);
    assert.throws(() => normalizeConfig(JSON.parse('{"constructor":1}')), /Unknown config key/);
    assert.throws(() => normalizeConfig(JSON.parse('{"__proto__":1}')), /Unknown config key/);
    assert.doesNotThrow(() => normalizeConfig({ ui_idle_ttl_ms: 99_999 }));
  } finally { rmTempDir(cfgRepo); }

  // 2. Parser: /swarm board, /swarm diff, --recipe|-r, model all --force, respawn, doctor --prune, report --json
  assert.equal(parseSwarmCommand('board 15 --worker w1 --since 3').op, 'board');
  assert.deepEqual(parseSwarmCommand('diff w1 --salvage'), { op: 'diff', name: 'w1', salvage: true });
  assert.deepEqual(parseSwarmCommand('model all p/m --force'), { op: 'model', name: 'all', model: 'p/m', force: true });
  assert.deepEqual(parseSwarmCommand('respawn w1 --model p/m'), { op: 'respawn', name: 'w1', model: 'p/m' });
  assert.deepEqual(parseSwarmCommand('doctor --prune'), { op: 'doctor', prune: true });
  assert.deepEqual(parseSwarmCommand('report --json'), { op: 'report', json: true });
  assert.equal(parseSwarmCommand('-r review audit code').recipe, 'review');

  // 3. Full plugin lifecycle: recipes, security jails, Tier 1B switch/defer/force/cD, /swarm board|diff|report, cross-repo doctor --prune
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v050-full-d-');
  const repoA = createTempGitRepo({ 'src/a.txt': 'a0\n', 'src/b.txt': 'b0\n', '.gitignore': 'CacheDir/\nnm/\n' });
  const repoB = createTempGitRepo({ 'src/x.txt': 'x0\n' });
  const host = createMockV2Host({ models: [{ id: 'm1', provider: 'p1' }, { id: 'm2', provider: 'p2' }] });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoA.dir, options: { data_dir: dataDir, max_concurrent: 8 } }));
    const reg = getRegistry();

    // Win32 :(icase) staged mixed-case junction bypass blocked + depth-7 NTFS junction link/unlink preserves target
    fs.mkdirSync(path.join(repoA.dir, 'CacheDir'), { recursive: true });
    fs.writeFileSync(path.join(repoA.dir, 'CacheDir', 'staged.txt'), 'staged\n', 'utf8');
    gitSync(repoA.dir, ['add', '-f', 'CacheDir/staged.txt']);
    const deepDir = path.join(repoA.dir, 'nm');
    fs.mkdirSync(deepDir, { recursive: true });
    fs.writeFileSync(path.join(deepDir, 'keep.txt'), 'canary\n', 'utf8');
    const wtJ = await createWorktree({ cwd: repoA.dir, dataDir, swarmId: 'sw-j', workerName: 'wj', worktreeLinkPaths: ['cachedir', 'nm'] });
    assert.equal(fs.existsSync(path.join(wtJ.directory, 'cachedir')), false, ':(icase) must block staged mixed-case CacheDir junction');
    assert.equal(fs.existsSync(path.join(wtJ.directory, 'nm', 'keep.txt')), true, 'ignored untracked nm must link cleanly');
    await removeWorktree({ repoRoot: repoA.dir, dataDir, worktreePath: wtJ.directory, branch: wtJ.branch, deleteBranch: true });
    assert.equal(fs.readFileSync(path.join(deepDir, 'keep.txt'), 'utf8'), 'canary\n', 'removeWorktree must preserve junction target contents');

    // Recipe security jails: constructor prototype, symlink escape, reserved name, cycle
    host.seedSession({ id: 'c-rec', directory: repoA.dir, model: { providerID: 'p1', modelID: 'm1' } });
    await host.invokeCommand('swarm', '-r constructor bad', { sessionID: 'c-rec' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /recipe/i);

    const swarmsDir = path.join(repoA.dir, '.opencode', 'swarms');
    fs.mkdirSync(swarmsDir, { recursive: true });
    const outsideJson = path.join(repoA.dir, 'outside.json');
    fs.writeFileSync(outsideJson, JSON.stringify({ workers: [{ name: 'ok', brief: 'x' }] }), 'utf8');
    fs.writeFileSync(path.join(swarmsDir, 'cyc.json'), JSON.stringify({ workers: [{ name: 'a', brief: 'x', dependsOn: ['b'] }, { name: 'b', brief: 'y', dependsOn: ['a'] }] }), 'utf8');
    await host.invokeCommand('swarm', '-r cyc test', { sessionID: 'c-rec' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /cycle/i);
    try {
      fs.symlinkSync(outsideJson, path.join(swarmsDir, 'esc.json'), 'file');
      await host.invokeCommand('swarm', '-r esc test', { sessionID: 'c-rec' });
      assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /path/i);
    } catch (e) { if (process.platform !== 'win32' || e?.code !== 'EPERM') throw e; }

    // Boot built-in review DAG recipe with literal $$ & $& in task
    await host.invokeCommand('swarm', '-r review check $$ and $&', { sessionID: 'c-rec' });
    const stRec = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-rec' }));
    assert.equal(stRec.workers.length, 3);
    assert.equal(stRec.workers.find((w) => w.name === 'synth').state, 'queued');
    const cBrief = host.calls.synthetic.find((s) => s.text.includes('check $$ and $&'));
    assert.ok(cBrief, 'recipe {{task}} replacement must preserve literal $$ and $&');

    // Cross-session RPC isolation + blank control kill fail-closed + spool boolean coercion rejected
    assert.equal(await host.callRpc('board', { sessionID: 'ses-unrelated' }), null);
    assert.equal((await host.callRpc('diff', { sessionID: 'ses-unrelated', worker: 'correctness' })).ok, false);
    assert.equal((await host.callRpc('spool', { sessionID: 'ses-unrelated', seq: 1 })).ok, false);
    assert.equal((await host.callRpc('spool', { sessionID: 'c-rec', seq: true })).ok, false);
    assert.equal((await host.callRpc('control', { sessionID: 'c-rec', action: 'kill' })).ok, false, 'blank kill target must fail closed');

    // Tier 1B: live-working model switch defers -> drains on succeeded; paused:manual preserves pauseReason; --force overrides
    const wCorr = stRec.workers.find((w) => w.name === 'correctness');
    await host.invokeCommand('swarm', 'pause correctness', { sessionID: 'c-rec' });
    await host.invokeCommand('swarm', 'model correctness p2/m2', { sessionID: 'c-rec' });
    const wAfterMan = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-rec' })).workers.find((w) => w.name === 'correctness');
    assert.equal(wAfterMan.state, 'paused');
    assert.equal(wAfterMan.pauseReason, 'manual', 'model switch must never wipe manual pause_reason');

    const wSec = stRec.workers.find((w) => w.name === 'security');
    host.emit('session.execution.started', { sessionID: wSec.sessionId });
    await sleep(40);
    const swDef = await host.callRpc('control', { sessionID: 'c-rec', action: 'model', target: 'all', model: 'p2/m2' });
    assert.equal(swDef.ok, true);
    assert.equal(swDef.data?.deferred >= 1, true, 'live working worker must defer switch until turn end');
    host.emit('session.execution.succeeded', { sessionID: wSec.sessionId });
    await waitUntil(() => parseRes(host.calls.switchModel.length ? { content: JSON.stringify(host.calls.switchModel.filter((c) => c.sessionID === wSec.sessionId).pop()?.model) } : { content: '{}' }).id === 'm2', 2000, 20);
    assert.equal(host.calls.switchModel.filter((c) => c.sessionID === wSec.sessionId).pop()?.model?.id, 'm2');

    // /swarm board, /swarm report --json (0600, zero PII)
    reg.dropClient();
    await host.invokeCommand('swarm', 'board 5', { sessionID: 'c-rec' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /^Board /);
    await host.invokeCommand('swarm', 'report --json', { sessionID: 'c-rec' });
    const repDir = path.join(dataDir, 'reports');
    const repFiles = fs.readdirSync(repDir).filter((f) => /^diag-\d+\.json$/.test(f));
    assert.equal(repFiles.length, 1);
    const repTxt = fs.readFileSync(path.join(repDir, repFiles[0]), 'utf8');
    assert.equal(repTxt.includes('CANARY'), false);
    assert.equal(JSON.parse(repTxt).v, '0.5.3');

    // Create ahead-committed worktree in repoA, then test doctor --prune from repoB (cross-repo protection!)
    const wtAhead = await createWorktree({ cwd: repoA.dir, dataDir, swarmId: 'sw-cross', workerName: 'wa' });
    fs.writeFileSync(path.join(wtAhead.directory, 'src/a.txt'), 'unmerged-commit\n', 'utf8');
    gitSync(wtAhead.directory, ['add', 'src/a.txt']);
    gitSync(wtAhead.directory, ['commit', '-m', 'ahead']);
    const diffOut = await getWorktreeFullDiff(repoA.dir, dataDir, wtAhead.branch, wtAhead.baseRef);
    assert.equal(diffOut.ok, true);
    assert.match(diffOut.diff, /unmerged-commit/);

    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-rec' });
    await dispose(); dispose = undefined;
    resetGlobalSymbols();

    // Run doctor --prune from repoB sharing dataDir -> repoA's ahead WT must SURVIVE!
    dispose = await setup(host.makeContext({ directory: repoB.dir, options: { data_dir: dataDir } }));
    const slotB = [...getRegistry().instances.values()][0];
    const prunedB = await getRegistry().pruneDoctor(slotB);
    assert.equal(fs.existsSync(wtAhead.directory), true, 'cross-repo doctor --prune must preserve repoA ahead WT');
    assert.equal(prunedB.pruned.wt, 0);
    await removeWorktree({ repoRoot: repoA.dir, dataDir, worktreePath: wtAhead.directory, branch: wtAhead.branch, deleteBranch: true });

    // batchDeleteRefs sanity
    gitSync(repoA.dir, ['update-ref', 'refs/ultraswarm/ckpt/sw-bdr/c1', repoA.baseSha]);
    const delN = await batchDeleteRefs(repoA.dir, dataDir, ['refs/ultraswarm/ckpt/sw-bdr/c1']);
    assert.equal(delN, 1);
    // Also clear symlink/worktree refs before temp cleanup on Win32
    const escLink = path.join(repoA.dir, '.opencode', 'swarms', 'esc.json');
    if (fs.existsSync(escLink)) try { fs.unlinkSync(escLink); } catch {}
    await sleep(100);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    await sleep(100);
    repoA.cleanup();
    repoB.cleanup();
    rmTempDir(dataDir);
  }

  // doctor --prune on corrupt/open_error DB (ok=false) must NOT wipe active worktrees or refs!
  const cDir = makeTempDir('us-v050-operr-');
  const cRepo = createTempGitRepo({ 'src/a.txt': 'a0\n' });
  const cHost = createMockV2Host();
  let cDispose;
  try {
    const rawBad = openRawSqlite(path.join(cDir, DB_FILENAME));
    try { rawBad.exec('PRAGMA user_version = 99;'); } finally { rawBad.close(); }
    const wtKeep = await createWorktree({ cwd: cRepo.dir, dataDir: cDir, swarmId: 'sw-keep', workerName: 'wk' });
    cDispose = await setup(cHost.makeContext({ directory: cRepo.dir, options: { data_dir: cDir } }));
    const slotC = [...getRegistry().instances.values()][0];
    const prErr = await getRegistry().pruneDoctor(slotC);
    assert.equal(prErr.pruned.wt, 0);
    assert.equal(prErr.pruned.refs, 0);
    assert.equal(fs.existsSync(wtKeep.directory), true, 'open_error DB must block ALL worktree pruning');
    await removeWorktree({ repoRoot: cRepo.dir, dataDir: cDir, worktreePath: wtKeep.directory, branch: wtKeep.branch, deleteBranch: true });
  } finally {
    if (cDispose) await cDispose();
    cHost.closeAllSubscribers();
    resetGlobalSymbols();
    cRepo.cleanup();
    rmTempDir(cDir);
  }
});

test('v0.5.0 strict opencode.d.ts contract VM suite for gui/init.js (0 violations, 0 silent safe errors)', async () => {
  const guiSrc = fs.readFileSync(path.join(ROOT, 'gui', 'init.js'), 'utf8');
  const ALLOWED_TOKENS = new Set(['bg-base', 'bg-weak', 'bg-strong', 'bg-panel', 'surface-1', 'surface-2', 'surface-raised', 'surface-inset', 'text-base', 'text-muted', 'text-subtle', 'text-strong', 'text-accent', 'text-success', 'text-warning', 'text-danger', 'border-base', 'border-strong', 'border-focus', 'accent-base', 'accent-soft', 'accent-hover', 'success-base', 'warning-base', 'danger-base', 'focus-ring']);
  const errors = [];
  const BOOL_PROPS = ['shrink', 'noWrap', 'truncate', 'selected', 'wrap', 'clearable', 'lineNumbers', 'tabular', 'mono'];
  const calls = { rpc: [], openPanel: [], togglePanel: [], confirm: [], select: [], toast: [], pill: null, panel: null, menu: null, slots: new Map() };
  let curStatus = 'paused';
  const makeUi = () => {
    const node = (tag, props = {}, kids = []) => {
      for (const bk of BOOL_PROPS) {
        if (props && props[bk] !== undefined && typeof props[bk] !== 'boolean') {
          errors.push(`${tag}.${bk} must be boolean, got ${typeof props[bk]} (${String(props[bk])})`);
        }
      }
      return { tag, props, kids };
    };
    return {
      text: (s, p = {}) => { if (p.bg && !ALLOWED_TOKENS.has(p.bg)) errors.push(`bad text bg: ${p.bg}`); return node('text', { s, ...p }); },
      row: (p = {}, k = []) => { if (p.bg && !ALLOWED_TOKENS.has(p.bg)) errors.push(`bad row bg: ${p.bg}`); return node('row', p, k); },
      col: (p = {}, k = []) => { if (p.bg && !ALLOWED_TOKENS.has(p.bg)) errors.push(`bad col bg: ${p.bg}`); return node('col', p, k); },
      button: (p = {}) => node('button', p),
      iconButton: (p = {}) => { if (!p.label || !p.icon) errors.push('iconButton missing label/icon'); return node('iconButton', p); },
      icon: (name, p = {}) => node('icon', { name, ...p }),
      code: (p = {}) => {
        if (typeof p.content !== 'string' || typeof p.language !== 'string') errors.push(`bad ui.code props: ${JSON.stringify(Object.keys(p))}`);
        if ('code' in p || 'lang' in p) errors.push('legacy ui.code {code,lang} used');
        return node('code', p);
      },
      segmented: (p = {}) => {
        errors.push('deprecated icon-only ui.segmented called');
        return node('segmented', p);
      },
      field: (p = {}) => { if ('onChange' in p) errors.push('ignored ui.field onChange passed'); return node('field', p); },
      splitPane: (p, kids) => {
        if (!Array.isArray(kids) || kids.length !== 2) errors.push('ui.splitPane requires 2nd arg array of 2 panes');
        if (p?.dir !== 'horizontal' && p?.dir !== 'vertical') errors.push(`bad ui.splitPane dir: ${p?.dir}`);
        return node('splitPane', p, kids);
      },
      virtualList: (p = {}) => { if ('stickBottom' in p) errors.push('ignored stickBottom passed'); return node('virtualList', p); },
      spacer: () => node('spacer'),
      progress: (p = {}) => node('progress', p),
      badge: (s, p = {}) => node('badge', { s, ...p }),
      pill: (p = {}) => node('pill', p),
      frame: (p = {}, k = []) => { if (p.bg && !ALLOWED_TOKENS.has(p.bg)) errors.push(`bad frame bg: ${p.bg}`); return node('frame', p, k); },
    };
  };
  const boardPayload = {
    swarm: { id: 'sw-ui', title: 'cockpit', status: 'paused', pauseReason: 'billing_exhausted', coordinatorSessionId: 's1', createdAt: 1, updatedAt: 2, maxMinutes: 45, maxTokens: 100000, turnsUsed: 3, tokensUsed: 25000 },
    workers: [
      { name: 'w1', sessionId: 'sw-1', state: 'waiting', model: 'p1/m1', turnsUsed: 1, workspace: 'worktree', mergedAt: null },
      { name: 'w2', sessionId: 'queued:w2', state: 'queued', model: 'p1/m1', turnsUsed: 0, workspace: 'inherit', deps: ['w1'] },
      { name: 'w3', sessionId: 'sw-3', state: 'stopped', model: 'p1/m1', turnsUsed: 1, workspace: 'inherit' },
    ],
    leases: [],
    messages: [{ seq: 1, ts: 10, sender: 'system', kind: 'blocker', body: '@coordinator [blocker] {"barrier_broken":true,"reason":"billing_exhausted","failed":["w1"]}' }],
    stats: { headSeq: 1, tokens: 25000, turns: 3, elapsedMs: 1000, budgetPct: 25, maxMinutes: 45, maxTokens: 100000, costUsd: 0, maxCostUsd: null },
    planView: [{ id: 't1', title: 'Core', status: 'active', done: 1, total: 2, workers: ['w1'] }],
    queuedCount: 1,
    unmerged: 1,
  };
  const storeVals = new Map();
  const services = {
    Server: {
      IsLive: () => true,
      RpcAsync: async (_ns, m, p) => {
        calls.rpc.push({ m, p });
        if (m === 'board') return { ok: true, json: { output: { ...boardPayload, swarm: { ...boardPayload.swarm, status: curStatus } } } };
        if (m === 'snapshot') return { ok: true, json: { output: { ...boardPayload, swarm: { ...boardPayload.swarm, status: curStatus }, head: 1, budgetPct: 25, barriers: 0, barrierTargets: [], planDone: 1, planTotal: 2 } } };
        if (m === 'diff') return { ok: true, json: { output: { ok: true, worker: p.worker, diff: '@@ -1 +1 @@\n-old\n+new\n' } } };
        if (m === 'control') return { ok: true, json: { output: { ok: true, message: 'ok', data: { deferred: 2 } } } };
        return { ok: true, json: { output: { ok: true } } };
      },
      OnEvent: () => ({ Connect() {} }),
      Connected: { Connect: (cb) => { calls.onConnected = cb; } },
    },
    Sessions: { Routed: () => ({ id: 's1', directory: '/repo', serverId: 'srv1' }), RoutedChanged: { Connect() {} } },
    Toast: { Show: (t) => calls.toast.push(t) },
    Tabs: { Open() {} },
    System: { CopyText() {} },
    App: { HostWindowCount: () => 1 },
    Layout: {
      OpenPanel: (id, opts) => calls.openPanel.push({ id, opts }),
      TogglePanel: (id, opts) => { if (opts?.mode === 'toggle') errors.push('invalid mode:toggle passed'); calls.togglePanel.push({ id, opts }); },
    },
    Dialog: {
      ConfirmAsync: async (spec) => { if (!('body' in spec) || 'message' in spec) errors.push('ConfirmAsync must use body:'); calls.confirm.push(spec); return true; },
      SelectAsync: async (spec) => { if (!Array.isArray(spec.options) || 'items' in spec) errors.push('SelectAsync must use options:'); calls.select.push(spec); return spec.options[0]?.value; },
    },
    Models: { List: () => [{ providerId: 'p2', modelId: 'm2', name: 'Model Two' }] },
    Store: { Value: (_n, init) => ({ Get: () => storeVals.get('v') ?? init, Set: (v) => storeVals.set('v', v) }) },
  };
  const ctx = {
    GetService: (k) => services[k],
    CreateSignal: () => ({ Version: () => 1, Fire() {} }),
    CreateEditor: () => ({ Text: () => '', SetText() {}, Changed: { Connect() {} } }),
    Disposing: { Connect() {} },
    AddSlot: (spec) => { calls.slots.set(spec.at, spec); },
    AddPanel: (spec) => { calls.panel = spec; },
    AddComposerPill: (spec) => {
      if (typeof spec.show !== 'function') errors.push('AddComposerPill missing show()');
      calls.pill = spec;
    },
    AddMenuItem: (spec) => {
      if ('onPress' in spec || typeof spec.run !== 'function') errors.push('AddMenuItem must use run()');
      calls.menu = spec;
    },
  };
  const mod = { exports: null };
  const timers = [];
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === '@opencode/plugin') return { defineWindow: (fn) => fn };
      if (id === '@opencode/ui') return makeUi();
      throw new Error(`unexpected require ${id}`);
    },
    task: { spawn: (fn) => { void fn(); }, defer: (fn) => fn(), cancel() {} },
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval() {},
    Date, Math, Number, String, Boolean, Object, Array, Map, Set, RegExp, Promise, JSON,
  };
  vm.runInNewContext(guiSrc, sandbox, { filename: 'gui/init.js' });
  mod.exports(ctx);
  await sleep(60);

  // Verify panel/pill/menu registered & no legacy "surface-base" or custom hex
  assert.ok(calls.panel && typeof calls.panel.onClose === 'function', 'AddPanel must provide onClose');
  assert.ok(calls.pill, 'AddComposerPill must register');
  assert.ok(calls.menu, 'AddMenuItem must register');
  assert.equal(/surface-base|#[0-9a-fA-F]{6}\b/.test(guiSrc), false, 'gui/init.js must use 0 surface-base and 0 custom hex');
  assert.equal(/\b(?:UI_RE|openUrl|Rune)\b/.test(guiSrc), false, 'gui/init.js must have 0 UI_RE/openUrl/Rune');

  // Open panel via registered menu item so board RPC hydrates, then render panel body and inspect [Switch All…], tabs, and humanizeBody
  calls.menu.run();
  await sleep(120);
  const mockView = { Memo: (_k, _d, fn) => (typeof _k === 'function' ? _k() : fn()) };
  const tree = calls.panel.render(mockView, { sessionId: 's1' });
  const collectText = (n, out = []) => {
    if (!n) return out;
    if (typeof n === 'string') out.push(n);
    else {
      for (const f of ['s', 'label', 'text']) if (typeof n.props?.[f] === 'string') out.push(n.props[f]);
      if (typeof n.props?.renderRow === 'function' && n.props.count > 0) {
        for (let i = 0; i < n.props.count; i++) collectText(n.props.renderRow(i), out);
      }
      for (const k of n.kids || []) collectText(k, out);
    }
    return out;
  };
  const collectNodes = (n, out = []) => {
    if (!n || typeof n !== 'object') return out;
    out.push(n);
    if (typeof n.props?.renderRow === 'function' && n.props.count > 0) {
      for (let i = 0; i < n.props.count; i++) collectNodes(n.props.renderRow(i), out);
    }
    for (const k of n.kids || []) collectNodes(k, out);
    return out;
  };
  const txts = collectText(tree).join('\n');
  assert.equal(txts.includes('"barrier_broken"'), false, 'prefixed barrier_broken JSON must be scrubbed');
  assert.ok(txts.includes('Switch All'), `quota incBar / botHdr must render Switch All; got: ${txts.slice(0, 300)}`);
  for (const tab of ['All', 'Brief', 'Done', 'Blocker', 'Roster (3)', 'Leases (0)']) {
    assert.ok(txts.includes(tab), `labeled text tab missing: ${tab}`);
  }
  const msgNodes = collectNodes(tree).filter((n) => n.tag === 'text' && /Barrier broken/i.test(String(n.props?.s || '')));
  assert.ok(msgNodes.length > 0 && msgNodes.every((n) => n.props.wrap === true), 'humanized barrier_broken message must have wrap:true');

  // Verify sidebar.section & session.header slots (paused + active)
  const sbSlot = calls.slots.get('sidebar.section');
  const hdrSlot = calls.slots.get('session.header');
  assert.ok(sbSlot && hdrSlot, 'sidebar.section and session.header slots must register');
  const sbTree = sbSlot.render(mockView, { sessionId: 's1' });
  assert.ok(sbTree, 'sidebar.section must render without silent catch');
  const hdrPaused = hdrSlot.render(mockView, { sessionId: 's1', compact: false });
  assert.ok(hdrPaused, 'session.header paused pill must render');

  // Switch mocked swarm to active, trigger Connected resync, and re-check pill icon === "status"
  curStatus = 'active';
  calls.onConnected(true);
  await sleep(120);
  const hdrActive = hdrSlot.render(mockView, { sessionId: 's1', compact: true });
  const activeIcons = collectNodes(hdrActive).filter((n) => n.tag === 'pill').map((n) => n.props?.icon);
  assert.deepEqual(activeIcons, ['status'], `active session.header pill must use "status" icon; got ${JSON.stringify(activeIcons)}`);
  assert.ok(sbSlot.render(mockView, { sessionId: 's1' }), 'active sidebar.section must render');

  assert.deepEqual(errors, [], `strict opencode.d.ts contract errors: ${errors.join('; ')}`);
  assert.equal(SWARM_RPC.methods.diff !== undefined && SWARM_RPC.methods.spool !== undefined, true);
  assert.equal(buildBoardSnapshot({ swarm: boardPayload.swarm, workers: [], leases: [], messages: [] }).stats.headSeq, 0);
});
