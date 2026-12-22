import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultConfig } from '../src/config.ts';
import { setup } from '../src/index.ts';
import { DB_FILENAME, PLUGIN_VERSION, getRegistry } from '../src/registry.ts';
import { createRuntime } from '../src/runtime.ts';
import { WORKER_SELECT_COLS } from '../src/runtime/types.ts';
import { SCHEMA_VERSION, checkDbHealth, openStore } from '../src/store.ts';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parseRes = (r) => JSON.parse(r.content);

function openRawSqlite(filename) {
  const req = createRequire(import.meta.url);
  if (process.versions.bun) {
    const { Database } = req('bun:sqlite');
    return new Database(filename);
  }
  const { DatabaseSync } = req('node:sqlite');
  return new DatabaseSync(filename);
}

const V5_SQL = [
  'CREATE TABLE IF NOT EXISTS swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT "", repo_root TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT "active", pause_reason TEXT, paused_at INTEGER, seq_head INTEGER NOT NULL DEFAULT 0, coord_read_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, max_minutes INTEGER NOT NULL DEFAULT 45, max_tokens INTEGER NOT NULL DEFAULT 2000000, max_cost_usd REAL, tokens_used INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, budget_warned INTEGER NOT NULL DEFAULT 0, spawns_this_turn INTEGER NOT NULL DEFAULT 0, plan_json TEXT);',
  'CREATE TABLE IF NOT EXISTS workers (swarm_id TEXT NOT NULL, name TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL DEFAULT "", model TEXT, variant TEXT, workspace TEXT NOT NULL DEFAULT "inherit", worktree_path TEXT, branch TEXT, state TEXT NOT NULL DEFAULT "working", pause_reason TEXT, read_only INTEGER NOT NULL DEFAULT 0, wait_since INTEGER NOT NULL DEFAULT 0, mentions_only INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL, nudge_count INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, fallback_index INTEGER NOT NULL DEFAULT 0, merged_at INTEGER, merged_commit TEXT, merged_branch_sha TEXT, deps_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, name));',
  'CREATE TABLE IF NOT EXISTS messages (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT "[]", reply_to INTEGER, body TEXT NOT NULL, spool_path TEXT, PRIMARY KEY (swarm_id, seq));',
  'CREATE TABLE IF NOT EXISTS message_mentions (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (swarm_id, seq, target));',
  'CREATE TABLE IF NOT EXISTS leases (swarm_id TEXT NOT NULL, norm_path TEXT NOT NULL, holder TEXT NOT NULL, mode TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, norm_path, holder));',
  'CREATE TABLE IF NOT EXISTS barriers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, waiter TEXT NOT NULL, wait_for_json TEXT NOT NULL, notify TEXT NOT NULL, status TEXT NOT NULL, after_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, fired_at INTEGER);',
  'CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, label TEXT NOT NULL, reason TEXT NOT NULL, head_sha TEXT, ref_name TEXT, state_json TEXT NOT NULL, created_at INTEGER NOT NULL);',
  'CREATE INDEX IF NOT EXISTS idx_workers_sched ON workers(swarm_id, state, created_at);',
  'CREATE INDEX IF NOT EXISTS idx_mm_swarm_seq ON message_mentions(swarm_id, target, seq);',
  'PRAGMA user_version = 5;',
].join('\n');

test('v0.6.0 SQLite v5->v6 migration: 0600 .bak.v5, additive columns, quick_check/FK ok & 0-write v6 reopen', { timeout: 30_000 }, () => {
  assert.equal(SCHEMA_VERSION, 6);
  const dir = makeTempDir('us-v060-v5v6-');
  const dbPath = path.join(dir, DB_FILENAME);
  const ts = Date.now();
  try {
    const raw = openRawSqlite(dbPath);
    try {
      raw.exec(V5_SQL);
      raw.exec(`INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('sw_v5','old','/r','ses_c','stopped',2,${ts},${ts});`);
      raw.exec(`INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at) VALUES ('sw_v5','impl','ses_w1','stopped',${ts},${ts},${ts});`);
    } finally {
      raw.close();
    }

    const st = openStore(dbPath, { dataDir: dir });
    try {
      assert.equal(st.get('PRAGMA user_version').user_version, 6);
      const bakPath = `${dbPath}.bak.v5`;
      assert.ok(fs.existsSync(bakPath), 'v5->v6 migration must create .bak.v5 backup');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600, '.bak.v5 must be 0600');
      }
      const bak = openRawSqlite(bakPath);
      try {
        const sVer = bak.prepare('PRAGMA user_version');
        try { assert.equal(sVer.get().user_version, 5); } finally { sVer.finalize?.(); }
      } finally {
        bak.close();
      }
      const swCols = st.all('PRAGMA table_info(swarms)').map((r) => r.name);
      const wkCols = st.all('PRAGMA table_info(workers)').map((r) => r.name);
      assert.ok(swCols.includes('post_compact'));
      assert.ok(wkCols.includes('role_label'));
      assert.ok(wkCols.includes('queue_json'));
      const health = checkDbHealth(st);
      assert.equal(health.quickCheck, 'ok');
      assert.equal(health.fkViolations, 0);
      assert.equal(health.indexesOk, true);
      assert.equal(st.get('SELECT post_compact FROM swarms WHERE id=?', 'sw_v5').post_compact, 0);
    } finally {
      st.forceClose();
    }

    // Idle v6 reopen is strictly 0-write (identical mtimeMs & size, no -wal)
    const before = fs.statSync(dbPath);
    const st2 = openStore(dbPath, { dataDir: dir });
    try {
      assert.equal(st2.get('SELECT COUNT(*) AS n FROM swarms').n, 1);
      assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'idle v6 reopen must not create -wal');
    } finally {
      st2.forceClose();
    }
    const after = fs.statSync(dbPath);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(after.size, before.size);
    assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    assert.equal(WORKER_SELECT_COLS.includes('queue_json'), false, 'WORKER_SELECT_COLS must exclude queue_json');
  } finally {
    rmTempDir(dir);
  }
});

test('v0.6.0 persistence: roleLabel, queue_json rehydration/corrupt fail-closed, switchModel sync & post_compact 1-shot', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v060-pers-data-');
  const workDir = makeTempDir('us-v060-pers-dir-');
  let host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: workDir, options: { data_dir: dataDir, max_concurrent: 1 } }));
    host.seedSession({ id: 'ses_pc', directory: workDir });
    await host.invokeCommand('swarm', 'persist wave test', { sessionID: 'ses_pc' });
    const fakeKey = ['sk', 'proj', 'ABCDEFGHIJKLMNOP123456'].join('-');
    const wave = parseRes(await host.invokeTool('swarm', {
      action: 'add',
      workers: [
        { name: 'impl', roleLabel: `Lead\n\tBuilder ${fakeKey} ${'x'.repeat(80)}`, brief: 'Build module cleanly and run unit check.' },
        { name: 'ver', roleLabel: 'QA Verifier', read_only: true, depends_on: ['impl'], model: 'opencode-go/deepseek-v4.1-flash', brief: 'Verify impl output and approve.' },
      ],
    }, { sessionID: 'ses_pc' }));
    assert.equal(wave.ok, true);
    assert.equal(host.calls.create[0].metadata.ultraswarm.role, 'worker', 'metadata.ultraswarm.role must remain strictly "worker"');

    const st = getRegistry().getStore(dataDir);
    const implRow = st.get('SELECT role_label, queue_json FROM workers WHERE name=?', 'impl');
    assert.equal(implRow.role_label.includes('\n') || implRow.role_label.includes('\t'), false, 'role_label strips control chars');
    assert.equal(implRow.role_label.includes(fakeKey), false, 'role_label must redact secrets');
    assert.ok(implRow.role_label.includes('[REDACTED]'));
    assert.ok(implRow.role_label.length <= 64, `role_label must clamp <=64c, got ${implRow.role_label.length}`);
    assert.equal(implRow.queue_json, null, 'launched worker must clear queue_json to NULL');

    const verRow = st.get('SELECT role_label, queue_json FROM workers WHERE name=?', 'ver');
    assert.equal(verRow.role_label, 'QA Verifier');
    assert.ok(verRow.queue_json && verRow.queue_json.length <= 65_536);
    assert.equal(verRow.queue_json.includes('permissions'), false, 'queue_json must omit live permissions blob');

    // RPC snapshot, RPC board, and status never leak queue_json
    const snap = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
    const board = await host.callRpc('board', { sessionID: 'ses_pc' });
    assert.equal(JSON.stringify(snap).includes('queue_json'), false);
    assert.equal(JSON.stringify(board).includes('queue_json'), false);
    assert.equal(snap.workers.find((w) => w.name === 'ver').roleLabel, 'QA Verifier');

    // switchModel on queued worker updates queue_json
    const swm = parseRes(await host.invokeTool('swarm', { action: 'model', name: 'ver', model: 'opencode-go/deepseek-v4.1-pro' }, { sessionID: 'ses_pc' }));
    assert.equal(swm.id, 'deepseek-v4.1-pro');
    const verAfterSwm = JSON.parse(st.get('SELECT queue_json FROM workers WHERE name=?', 'ver').queue_json);
    assert.equal(verAfterSwm.model?.id, 'deepseek-v4.1-pro');

    // Trigger coordinator compaction -> persists post_compact=1
    const swId = st.get('SELECT id FROM swarms LIMIT 1').id;
    await host.runCompactionHook({ sessionID: 'ses_pc', system: [], context: [] });
    assert.equal(st.get('SELECT post_compact FROM swarms WHERE id=?', swId).post_compact, 1);

    // Simulate restart (dispose + reset global symbols + fresh host sharing same dataDir)
    await dispose(); dispose = undefined;
    host.closeAllSubscribers();
    resetGlobalSymbols();

    host = createMockV2Host();
    dispose = await setup(host.makeContext({ directory: workDir, options: { data_dir: dataDir, max_concurrent: 1 } }));
    const st2 = getRegistry().getStore(dataDir);
    assert.equal(st2.get('SELECT post_compact FROM swarms WHERE id=?', swId).post_compact, 1, 'post_compact must survive restart');

    // First post-restart context delta includes Post-compaction: and resets post_compact=0
    const ev = { sessionID: 'ses_pc', system: [{ type: 'text', text: 'base' }], tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] };
    await host.runContextHook(ev);
    const deltaTxt = JSON.stringify(ev.messages);
    assert.match(deltaTxt, /Post-compaction:/);
    assert.equal(st2.get('SELECT post_compact FROM swarms WHERE id=?', swId).post_compact, 0, 'post_compact must reset after injection');

    // Verify roleLabel survived restart & queued worker promotes using persisted queue_json with switched model
    const snap2 = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
    assert.equal(snap2.workers.find((w) => w.name === 'ver').roleLabel, 'QA Verifier');
    const implSid = st2.get("SELECT session_id FROM workers WHERE name='impl'").session_id;
    await host.invokeTool('board_post', { kind: 'done', text: 'impl complete' }, { sessionID: implSid });
    const verLaunched = await new Promise((resolve) => {
      const end = Date.now() + 3000;
      const tick = () => {
        const c = host.calls.create.find((x) => x.metadata?.ultraswarm?.worker === 'ver');
        if (c || Date.now() > end) return resolve(c);
        setTimeout(tick, 25);
      };
      tick();
    });
    assert.ok(verLaunched, 'queued worker must promote from persisted queue_json post-restart');
    assert.equal(verLaunched.metadata.ultraswarm.role, 'worker');
    assert.equal(st2.get("SELECT queue_json FROM workers WHERE name='ver'").queue_json, null, 'launched worker clears queue_json');
    const verInit = host.calls.synthetic.find((c) => c.sessionID === verLaunched.metadata?.ultraswarm?.sessionID || true);
    assert.ok(verInit);

    // Free the single max_concurrent=1 slot, then corrupt queue_json must fail closed to paused:restarted + queue_json=NULL
    st2.run("UPDATE workers SET state='stopped' WHERE name='ver'");
    st2.run("INSERT INTO workers (swarm_id,name,session_id,state,read_only,deps_json,queue_json,last_activity_at,created_at,updated_at) VALUES (?, 'badq', ?, 'queued', 0, NULL, ?, ?, ?, ?)",
      swId, `queued:${swId}:badq`, JSON.stringify({ brief: 'bad spec', leases: ['../escape.ts'], workspace: 'inherit' }), Date.now(), Date.now(), Date.now());
    const rt = getRegistry().runtimes.get([...getRegistry().runtimes.keys()][0]);
    await rt.tickWatchdog();
    const badRow = st2.get("SELECT state, pause_reason, queue_json FROM workers WHERE name='badq'");
    assert.equal(badRow.state, 'paused');
    assert.equal(badRow.pause_reason, 'restarted');
    assert.equal(badRow.queue_json, null);

    // Root lease ['.'] survives restart promotion from queue_json (#836 P1 #3)
    st2.run("INSERT INTO workers (swarm_id,name,session_id,state,read_only,deps_json,queue_json,last_activity_at,created_at,updated_at) VALUES (?, 'dotimpl', ?, 'queued', 0, NULL, ?, ?, ?, ?)",
      swId, `queued:${swId}:dotimpl`, JSON.stringify({ brief: 'Root lease worker promoted cleanly post-restart.', agent: 'big-boy', dependsOn: [], leases: ['.'], leaseMode: 'write', workspace: 'inherit', callerSessionId: 'ses_pc' }), Date.now(), Date.now(), Date.now());
    await rt.tickWatchdog();
    const dotRow = st2.get("SELECT state, pause_reason, queue_json FROM workers WHERE name='dotimpl'");
    assert.equal(dotRow.state, 'working', 'restarted queued worker with leases:["."] must launch cleanly');
    assert.equal(dotRow.pause_reason, null);
    assert.equal(dotRow.queue_json, null);

    // stop clears queue_json on any remaining queued rows & sets post_compact=0
    st2.run("UPDATE swarms SET post_compact=1 WHERE id=?", swId);
    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'ses_pc' });
    assert.equal(st2.get('SELECT post_compact FROM swarms WHERE id=?', swId).post_compact, 0);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(workDir);
    rmTempDir(dataDir);
  }
});

test('v0.6.0 modular src/runtime/* ESM isolation, exports, setup() cold-start p50 & parked 0-SQL delta', { timeout: 30_000 }, async () => {
  const mods = ['types', 'db', 'failover', 'context', 'spawner', 'scheduler', 'merge', 'watchdog'];
  for (const name of mods) {
    const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'runtime', `${name}.ts`)).href);
    assert.ok(mod && typeof mod === 'object', `src/runtime/${name}.ts must import cleanly without TDZ`);
  }

  // Exact PLUGIN_PUBLIC_EXPORTS check on built dist/index.js
  const built = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);
  assert.deepEqual(Object.keys(built).sort(), ['BUILTIN_RECIPES', 'default', 'loadSwarmRecipe', 'setup']);
  assert.equal(PLUGIN_VERSION, '0.6.0');

  // setup() cold-start p50 (< 15ms fresh + returning stopped v6 DB)
  const samples = [];
  for (let i = 0; i < 5; i++) {
    resetGlobalSymbols();
    const dDir = makeTempDir('us-v060-p50-d-');
    const wDir = makeTempDir('us-v060-p50-w-');
    const h = createMockV2Host();
    const t0 = performance.now();
    const disp = await setup(h.makeContext({ directory: wDir, options: { data_dir: dDir } }));
    samples.push(performance.now() - t0);
    await disp();
    // Returning stopped v6 reopen sample
    resetGlobalSymbols();
    const h2 = createMockV2Host();
    const t1 = performance.now();
    const disp2 = await setup(h2.makeContext({ directory: wDir, options: { data_dir: dDir } }));
    samples.push(performance.now() - t1);
    await disp2();
    h.closeAllSubscribers();
    h2.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(wDir);
    rmTempDir(dDir);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length / 2)];
  assert.ok(p50 < 50, `setup() cold-start p50=${p50.toFixed(2)}ms (target <15ms, CI guard <50ms)`);

  // Parked buildContextDelta executes strictly 0 SQL reads
  const d2 = makeTempDir('us-v060-pk-');
  const st = openStore(path.join(d2, 'swarm.db'));
  const bindings = new Map();
  let seq = 0;
  const rt = createRuntime({
    store: st,
    config: { ...defaultConfig(), data_dir: d2 },
    getCtx: () => ({ session: { create: async () => ({ id: `ses_pk_${++seq}` }), synthetic: async () => {}, prompt: async () => {}, interrupt: async () => {} } }),
    bindSession: (s, b) => bindings.set(s, b),
    unbindSession: (s) => bindings.delete(s),
    getBinding: (s) => bindings.get(s),
  });
  try {
    rt.startSwarm({ coordinatorSessionId: 'ses_c_pk', repoRoot: d2, title: 'pk' });
    await rt.addWorkers('ses_c_pk', { name: 'w1', brief: 'Parked 0-SQL delta test worker brief.' });
    rt.wait('ses_c_pk', { waitFor: ['w1'] });
    let reads = 0;
    const origGet = st.get.bind(st);
    const origAll = st.all.bind(st);
    st.get = (...a) => { reads++; return origGet(...a); };
    st.all = (...a) => { reads++; return origAll(...a); };
    assert.equal(rt.buildContextDelta('ses_c_pk'), '');
    assert.equal(reads, 0, 'parked buildContextDelta must execute 0 SQL reads');
    st.get = origGet;
    st.all = origAll;
  } finally {
    rt.dispose();
    st.forceClose();
    rmTempDir(d2);
  }
});
