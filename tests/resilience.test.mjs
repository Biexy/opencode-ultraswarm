import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setup } from '../src/index.ts';
import { createSwarmCommand, formatSwarmStatus, parseSwarmCommand } from '../src/commands.ts';
import { acquireLeases, listLeases } from '../src/leases.ts';
import { DB_FILENAME, getRegistry } from '../src/registry.ts';
import { classifyProviderError, createRuntime } from '../src/runtime.ts';
import { SCHEMA_VERSION, openStore } from '../src/store.ts';
import { defaultConfig } from '../src/config.ts';
import { postMessage } from '../src/board.ts';
import { createMockV2Host, extractToolOutputText, makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';
import { createTempGitRepo } from './helpers/git-fixture.mjs';

const parseRes = (r) => JSON.parse(extractToolOutputText(r));
const MIN = 60_000;

function openRawSqlite(filename) {
  const req = createRequire(import.meta.url);
  if (process.versions.bun) return new (req('bun:sqlite').Database)(filename);
  return new (req('node:sqlite').DatabaseSync)(filename);
}

const V1_SQL = [
  "CREATE TABLE swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', repo_root TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', seq_head INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, max_minutes INTEGER NOT NULL DEFAULT 45, max_tokens INTEGER NOT NULL DEFAULT 2000000, max_cost_usd REAL, tokens_used INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, budget_warned INTEGER NOT NULL DEFAULT 0, spawns_this_turn INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE workers (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, name TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL DEFAULT '', model TEXT, variant TEXT, workspace TEXT NOT NULL DEFAULT 'inherit', worktree_path TEXT, branch TEXT, base_ref TEXT, state TEXT NOT NULL DEFAULT 'working', read_only INTEGER NOT NULL DEFAULT 0, wait_since INTEGER NOT NULL DEFAULT 0, mentions_only INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL, nudge_count INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, fallback_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, name));",
  "CREATE TABLE messages (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, body TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', spool_path TEXT, sha256 TEXT, byte_len INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (swarm_id, seq));",
  "CREATE TABLE message_mentions (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (swarm_id, target, seq), FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE);",
  "CREATE TABLE leases (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, norm_path TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT 'inherit', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, norm_path, holder));",
  "CREATE TABLE barriers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, waiter TEXT NOT NULL, wait_for_json TEXT NOT NULL, notify TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, fired_at INTEGER);",
].join('\n');

const V2_ADD = [
  'ALTER TABLE workers ADD COLUMN merged_at INTEGER;',
  'ALTER TABLE workers ADD COLUMN merged_commit TEXT;',
  'ALTER TABLE workers ADD COLUMN merged_branch_sha TEXT;',
  'ALTER TABLE barriers ADD COLUMN after_seq INTEGER NOT NULL DEFAULT 0;',
  'ALTER TABLE swarms ADD COLUMN coord_read_seq INTEGER NOT NULL DEFAULT 0;',
].join('\n');

const V3_ADD = [
  'CREATE TABLE checkpoints (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, label TEXT, reason TEXT NOT NULL, head_sha TEXT, ref_name TEXT, state_json TEXT NOT NULL, created_at INTEGER NOT NULL);',
  'CREATE INDEX idx_checkpoints_swarm ON checkpoints(swarm_id, created_at);',
].join('\n');

test('R1: classifyProviderError network_offline vs billing/RL/other & onRetry never hops or marks exhausted', async () => {
  for (const err of [
    { type: 'provider.transport', message: 'stream dropped' },
    { type: 'provider.timeout', message: 'deadline hit' },
    { message: 'fetch failed', cause: { code: 'ENOTFOUND' } },
    { message: 'fetch failed', cause: { code: 'ECONNRESET' } },
    { message: 'fetch failed', cause: { code: 'ETIMEDOUT' } },
    { data: { code: 'EAI_AGAIN' }, message: 'lookup error' },
    { message: 'fetch failed', cause: { cause: { code: 'FailedToOpenSocket' } } },
    new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }),
    { status: 0, message: 'request timed out' },
    { status: 408, message: 'Request timeout' },
    { type: 'AI.Error', message: 'dial tcp https://billing.example.com/v1: no such host' },
    { name: 'AI.Error.Transport', message: 'quota host lookup failed: no such host' },
    { message: 'fetch failed' },
  ]) {
    assert.equal(classifyProviderError(err).kind, 'network_offline', `expected network_offline for ${JSON.stringify(err)}`);
  }

  // Must stay out of network_offline (502/503/504/520-524 are transient_rate_limit in v0.4.1)
  assert.equal(classifyProviderError({ type: 'provider.internal', status: 500, message: 'coord crash' }).kind, 'other');
  assert.equal(classifyProviderError({ status: 502, message: 'Bad Gateway' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 503, message: 'Service Unavailable' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 504, message: 'Gateway Timeout' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 522, message: 'Origin Timed Out' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 402, message: 'fetch failed payment required' }).kind, 'hard_billing');
  assert.equal(classifyProviderError({ type: 'provider.quota', status: 403, message: 'ENOTFOUND' }).kind, 'hard_billing');
  assert.equal(classifyProviderError({ status: 400, message: 'fetch failed bad request' }).kind, 'other');

  // onRetry never hops fallback_models or poisons breaker on network_offline
  const dir = makeTempDir('us-r1-retry-');
  const store = openStore(path.join(dir, DB_FILENAME), { dataDir: dir });
  const bindings = new Map();
  let hops = 0, seq = 0;
  const rt = createRuntime({
    store,
    config: { ...defaultConfig(), data_dir: dir, fallback_models: ['fb/m2'] },
    getCtx: () => ({
      session: {
        create: async () => ({ id: `s_${++seq}` }),
        synthetic: async () => {},
        interrupt: async () => {},
        switchModel: async () => { hops += 1; },
      },
    }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  try {
    rt.startSwarm({ coordinatorSessionId: 'c1', repoRoot: dir, title: 'net' });
    const a1 = await rt.addWorkers('c1', { name: 'w1', brief: 'Long enough worker brief for R1 retry check.', model: 'p1/m1' });
    assert.equal(a1.ok, true);
    hops = 0;
    const ev = { sessionID: a1.workers[0].sessionId, model: { providerID: 'p1', id: 'm1' }, error: { message: 'fetch failed', cause: { code: 'ENOTFOUND' } }, decision: { retry: false } };
    await rt.onRetry(a1.workers[0].sessionId, ev);
    assert.equal(ev.decision.retry, false);
    assert.equal(hops, 0);
    // Same model is NOT exhausted in breaker
    const a2 = await rt.addWorkers('c1', { name: 'w2', brief: 'Second worker confirming p1/m1 not exhausted.', model: 'p1/m1' });
    assert.equal(a2.ok, true);
    assert.equal(a2.workers[0].model, 'p1/m1');
  } finally {
    rt.dispose();
    store.forceClose();
    rmTempDir(dir);
  }
});

test('R1: worker & coord network_offline execution.failed preserves state, keeps barrier, avoids wake storm, auto-pauses; BE/RL still break barrier', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-r1-ef-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n' });
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, fallback_models: ['fb/m2'] } }));
    host.seedSession({ id: 'c-net', directory: repo.dir });
    await host.invokeCommand('swarm', 'net resilience test', { sessionID: 'c-net' });
    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Worktree worker testing offline resilience behavior.', workspace: 'worktree', leases: ['src/a.txt'], model: 'p1/m1',
    }, { sessionID: 'c-net' })).workers[0];
    const w2 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w2', brief: 'Inherit worker keeping swarm active while w1 drops.', workspace: 'inherit', leases: ['src/b.txt'], model: 'p1/m1',
    }, { sessionID: 'c-net' })).workers[0];

    const st0 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-net' }));
    const wt = parseRes(await host.invokeTool('swarm_wait', { since: st0.head, wait_for: ['w1', 'w2'] }, { sessionID: 'c-net' }));
    assert.equal(wt.parked, true);

    const cSyn0 = host.calls.synthetic.filter((c) => c.sessionID === 'c-net').length;
    const sw0 = host.calls.switchModel.length;
    const w1Read0 = st0.workers.find((w) => w.name === 'w1').lastReadSeq;

    // w1 drops offline while w2 is still working -> paused:network_offline, NO hop, NO barrier break, NO coord wake, swarm stays active
    host.emit('session.execution.failed', { sessionID: w1.sessionId, error: { message: 'fetch failed', cause: { code: 'ECONNRESET' } } });
    await host.flushMicrotasks();
    const st1 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-net' }));
    const w1a = st1.workers.find((w) => w.name === 'w1');
    assert.equal(st1.swarm.status, 'active');
    assert.equal(w1a.state, 'paused');
    assert.equal(w1a.pauseReason, 'network_offline');
    assert.equal(w1a.model, 'p1/m1');
    assert.equal(w1a.lastReadSeq, w1Read0);
    assert.equal(w1a.waitSince, w1Read0);
    assert.equal(fs.existsSync(w1.worktreePath), true);
    assert.ok(st1.leases.some((l) => l.worker === 'w1' && l.mode === 'write'));
    assert.equal(st1.barriers.length, 1, 'network_offline must keep wait_for open');
    assert.equal(host.calls.switchModel.length, sw0);
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'c-net').length, cSyn0, 'no coord wake storm on network_offline');

    // w2 also drops offline -> wk===0 & !inF(c) -> swarm auto-pauses with network_offline, still no coord wake
    host.emit('session.execution.failed', { sessionID: w2.sessionId, error: { type: 'provider.transport', message: 'offline' } });
    await host.flushMicrotasks();
    const st2 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-net' }));
    assert.equal(st2.swarm.status, 'paused');
    assert.equal(st2.swarm.pauseReason, 'network_offline');
    assert.ok(st2.swarm.pausedAt > 0);
    assert.equal(st2.barriers.length, 1);
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'c-net').length, cSyn0);
    assert.ok(st2.leases.some((l) => l.worker === 'w2' && l.workspace === 'inherit'));

    // RPC snapshot exposes swarm.pauseReason & formatSwarmStatus shows [paused:network_offline]
    const rpcSnap = await host.callRpc('snapshot', { sessionID: 'c-net' });
    assert.equal(rpcSnap.swarm.pauseReason, 'network_offline');
    assert.ok(formatSwarmStatus(st2).includes('[paused:network_offline]'));

    // Coord network_offline directly pauses swarm with network_offline & posts [blocker] without wake
    await host.invokeCommand('swarm', 'resume', { sessionID: 'c-net' });
    host.emit('session.execution.succeeded', { sessionID: 'c-net' });
    await host.flushMicrotasks();
    const cSyn1 = host.calls.synthetic.filter((c) => c.sessionID === 'c-net').length;
    host.emit('session.execution.failed', { sessionID: 'c-net', error: { type: 'provider.timeout', message: 'socket closed' } });
    await host.flushMicrotasks();
    const st3 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-net' }));
    assert.equal(st3.swarm.status, 'paused');
    assert.equal(st3.swarm.pauseReason, 'network_offline');
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'c-net').length, cSyn1);

    // Resume and verify RL (with no fallback) still breaks barrier
    await host.invokeCommand('swarm', 'resume', { sessionID: 'c-net' });
    host.emit('session.execution.succeeded', { sessionID: 'c-net' });
    await host.flushMicrotasks();
    const reg = getRegistry();
    const stDb = reg.getStore(dataDir);
    // Direct pause w1 with rate_limited + eval via post/wait: verify BE/RL break barrier even without pRsn
    stDb.run("UPDATE workers SET state='paused', pause_reason='rate_limited' WHERE swarm_id=? AND name='w1'", st3.swarm.id);
    const imm = parseRes(await host.invokeTool('swarm_wait', { since: 0, wait_for: ['w1'] }, { sessionID: 'c-net' }));
    assert.equal(imm.barrier_broken, true);
    assert.equal(imm.reason, 'rate_limited');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('R2+R3: SCHEMA_VERSION=6 v1/v2/v3/v4->v6 migration, .bak backup, 0-write v6 reopen, v7 throws, hydrate reconcile, skip deleted, 1-shot Recovered delta <=3 SQL reads, barrier cw restore', async () => {
  assert.equal(SCHEMA_VERSION, 6);
  const dir = makeTempDir('us-r2-mig-');
  const cols = (s, t) => s.all(`PRAGMA table_info(${t})`).map((r) => r.name);
  const ts0 = Date.now();
  try {
    for (const [ver, sql] of [
      [1, `${V1_SQL}\nPRAGMA user_version = 1;`],
      [2, `${V1_SQL}\n${V2_ADD}\nPRAGMA user_version = 2;`],
      [3, `${V1_SQL}\n${V2_ADD}\n${V3_ADD}\nPRAGMA user_version = 3;`],
    ]) {
      const p = path.join(dir, `v${ver}.db`);
      const raw = openRawSqlite(p);
      try {
        raw.exec(sql);
        raw.exec(`INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('s1','t','/r','c1','active',1,${ts0},${ts0});`);
        raw.exec(`INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at) VALUES ('s1','w1','sw1','waiting',${ts0},${ts0},${ts0});`);
      } finally {
        raw.close();
      }
      const st = openStore(p, { dataDir: dir });
      try {
        assert.equal(st.get('PRAGMA user_version').user_version, 6, `v${ver} must migrate to 6`);
        assert.ok(fs.existsSync(`${p}.bak.v${ver}`), `v${ver}->v6 must create .bak.v${ver} backup`);
        assert.ok(cols(st, 'workers').includes('pause_reason'));
        assert.ok(cols(st, 'workers').includes('deps_json'));
        assert.ok(cols(st, 'swarms').includes('pause_reason'));
        assert.ok(cols(st, 'swarms').includes('paused_at'));
        assert.ok(cols(st, 'swarms').includes('plan_json'));
        assert.equal(st.get("SELECT id FROM swarms WHERE id='s1'").id, 's1');
        st.run("UPDATE swarms SET status='stopped'");
      } finally {
        st.forceClose();
      }
      // v6 0-write reopen
      const st2 = openStore(p, { dataDir: dir });
      try {
        assert.equal(st2.get('SELECT COUNT(*) AS n FROM swarms').n, 1);
        assert.equal(fs.existsSync(`${p}-wal`), false, `v${ver} reopened v6 must not create -wal`);
      } finally {
        st2.forceClose();
      }
    }
    const v7 = path.join(dir, 'v7.db');
    const r7 = openRawSqlite(v7);
    try { r7.exec('PRAGMA user_version = 7;'); } finally { r7.close(); }
    assert.throws(() => openStore(v7, { dataDir: dir }), /schema|version/i);
  } finally {
    rmTempDir(dir);
  }

  // Hydrate reconciliation, deleted skip, 1-shot Recovered delta, <=3 SQL reads, ev.system untouched, barrier cw restore
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-r3-hyd-data-');
  const repoDir = makeTempDir('us-r3-hyd-repo-');
  const now = Date.now();
  const stInit = openStore(path.join(dataDir, DB_FILENAME), { dataDir });
  try {
    stInit.run(
      `INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,coord_read_seq,created_at,updated_at) VALUES ('sw1','r3',?,'c1','active',3,1,?,?)`,
      repoDir, now - 5000, now - 5000,
    );
    stInit.run(
      `INSERT INTO workers (swarm_id,name,session_id,state,last_read_seq,wait_since,dirty,last_activity_at,created_at,updated_at) VALUES ('sw1','w-work','s-work','working',3,0,1,?,?,?)`,
      now, now, now,
    );
    stInit.run(
      `INSERT INTO workers (swarm_id,name,session_id,state,pause_reason,last_read_seq,last_activity_at,created_at,updated_at) VALUES ('sw1','w-del','s-del','stopped','deleted',1,?,?,?)`,
      now, now, now,
    );
    stInit.run(
      `INSERT INTO workers (swarm_id,name,session_id,state,pause_reason,last_read_seq,last_activity_at,created_at,updated_at) VALUES ('sw1','w-bill','s-bill','paused','billing_exhausted',1,?,?,?)`,
      now, now, now,
    );
    stInit.run(
      `INSERT INTO workers (swarm_id,name,session_id,state,last_read_seq,last_activity_at,created_at,updated_at) VALUES ('sw1','w-wait','s-wait','waiting',1,?,?,?)`,
      now, now, now,
    );
    stInit.run(
      `INSERT INTO barriers (id,swarm_id,waiter,wait_for_json,notify,status,after_seq,created_at) VALUES ('b1','sw1','coordinator','["w-wait"]','coordinator','open',1,?)`,
      now,
    );
  } finally {
    stInit.forceClose();
  }

  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    // R6 sentinel '*' emitted once because hydrated active swarm exists
    const stars = host.calls.rpcEvents.filter((e) => e.name === 'changed' && e.payload.sessionID === '*');
    assert.equal(stars.length, 1);
    assert.equal(stars[0].payload.snapshot, null);

    const reg = getRegistry();
    assert.equal(reg.sessions.has('c1'), true);
    assert.equal(reg.sessions.has('s-work'), true);
    assert.equal(reg.sessions.has('s-del'), false, 'deleted worker must not be rebound on hydrate');
    assert.equal(reg.recovered.has('sw1'), true);

    const st = reg.getStore(dataDir);
    const ww = st.get("SELECT state, pause_reason, dirty, wait_since FROM workers WHERE name='w-work'");
    assert.deepEqual(ww, { state: 'paused', pause_reason: 'restarted', dirty: 0, wait_since: 3 });

    // Count SQL reads during buildContextDelta (must be <= 3) and ensure ev.system untouched & pauseReason undefined when null
    const snap0 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c1' }));
    assert.equal('pauseReason' in snap0.workers.find((w) => w.name === 'w-wait'), false);
    assert.equal('pauseReason' in snap0.swarm, false);
    assert.equal(snap0.workers.find((w) => w.name === 'w-bill').pauseReason, 'billing_exhausted');

    let reads = 0;
    const origGet = st.get.bind(st), origAll = st.all.bind(st);
    st.get = (...a) => { reads += 1; return origGet(...a); };
    st.all = (...a) => { reads += 1; return origAll(...a); };
    const sysBefore = [{ type: 'text', text: 'base' }];
    const ev1 = { sessionID: 'c1', system: [...sysBefore], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
    await host.runContextHook(ev1);
    st.get = origGet; st.all = origAll;
    assert.ok(reads <= 3, `buildContextDelta used ${reads} SQL reads (> 3)`);
    assert.equal(ev1.system.some((b) => String(b.text ?? b).includes('Recovered:')), false);
    const delta1 = ev1.messages[0].content.map((p) => p.text ?? '').join('\n');
    assert.ok(delta1.includes('Recovered:'), `expected Recovered: in ${delta1}`);
    assert.ok(delta1.includes('P:rst') && delta1.includes('P:bill'), `expected compact P tags in ${delta1}`);
    assert.ok(delta1.length <= 610);

    // 1-shot: second context hook omits Recovered:
    const ev2 = { sessionID: 'c1', system: [], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi2' }] }] };
    await host.runContextHook(ev2);
    const delta2 = ev2.messages[0].content.map((p) => p.text ?? '').join('\n');
    assert.equal(delta2.includes('Recovered:'), false);

    // Post-restart execution.started clears pause_reason & sets state='working'
    host.emit('session.execution.started', { sessionID: 's-work' });
    await host.flushMicrotasks();
    const ww2 = st.get("SELECT state, pause_reason FROM workers WHERE name='w-work'");
    assert.deepEqual(ww2, { state: 'working', pause_reason: null });

    // Post-restart barrier cw restoration: w-wait posting [blocker] wakes coordinator despite empty cw
    const cSyn0 = host.calls.synthetic.filter((c) => c.sessionID === 'c1').length;
    await host.invokeTool('board_post', { text: '@coordinator [blocker] need input after restart' }, { sessionID: 's-wait' });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'c1').length, cSyn0 + 1);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('R4: 90m sleep watchdog jump, 90m pause->resume, 90m hydrate gap preserve budget/leases/0-worker swarm; direct tickWatchdog() fake clock still stops; NO/restarted skip deadlock', async () => {
  const dir = makeTempDir('us-r4-');
  const store = openStore(path.join(dir, DB_FILENAME), { dataDir: dir });
  let clock = 10_000_000, seq = 0;
  const bindings = new Map(), sent = [];
  const rt = createRuntime({
    store,
    config: { ...defaultConfig(), data_dir: dir, stall_nudge_ms: 60_000, lease_ttl_ms: 10 * MIN },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `s_${++seq}` }),
        synthetic: async (p) => { sent.push(p); },
        interrupt: async () => {},
      },
    }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'c1', repoRoot: dir, title: 'sleep' });
    const a1 = await rt.addWorkers('c1', { name: 'w1', brief: 'Inherit worker sleeping for ninety minutes test.', workspace: 'inherit', leases: ['src/a.ts'] });
    const swEmpty = rt.startSwarm({ coordinatorSessionId: 'c-empty', repoRoot: dir, title: 'empty' });
    const pct0 = rt.budgetPct(rt.getSwarm(sw.id));
    // 1. 90m watchdog jump
    clock += 90 * MIN;
    await rt.tickWatchdog(90 * MIN);
    assert.ok(Math.abs(rt.budgetPct(rt.getSwarm(sw.id)) - pct0) < 0.01);
    assert.equal(listLeases(store, sw.id, { now: clock }).length, 1);
    assert.equal(sent.filter((p) => p.text.includes('WATCHDOG') || p.text.includes('deadlock') || p.text.includes('stalled')).length, 0);
    assert.equal(rt.getSwarm(swEmpty.id).status, 'active', '0-worker swarm survives sleep jump');

    // 2. Direct tickWatchdog() (jumpMs=0) with fake clock still auto-stops 0-worker swarm
    clock += 130_000;
    await rt.tickWatchdog();
    assert.equal(rt.getSwarm(swEmpty.id).status, 'stopped');
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });

    // 3. 90m pause -> resume preserves budgetPct and paused inherit lease
    const pctPrePause = rt.budgetPct(rt.getSwarm(sw.id));
    await rt.pause(sw.id);
    assert.equal(rt.getSwarm(sw.id).pauseReason, 'manual');
    clock += 90 * MIN;
    assert.equal(acquireLeases(store, { swarmId: sw.id, worker: 'w2', repoRoot: dir, paths: ['src/a.ts'], mode: 'write', ttlMs: 10_000, now: clock }).ok, false, 'paused inherit lease must stay protected');
    await rt.resume(sw.id);
    assert.ok(Math.abs(rt.budgetPct(rt.getSwarm(sw.id)) - pctPrePause) < 0.01);
    assert.equal(rt.getSwarm(sw.id).pauseReason, undefined);
    assert.equal(rt.getSwarm(sw.id).pausedAt, undefined);

    // 4. Paused restarted skips deadlock; paused network_offline skips deadlock & auto-pauses swarm when !inF(c)
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });
    store.run("UPDATE workers SET state='paused', pause_reason='restarted' WHERE swarm_id=? AND name='w1'", sw.id);
    rt.wait('c1', { since: rt.headSeq(sw.id) });
    const sentBefore = sent.length;
    await rt.tickWatchdog();
    clock += 120_000;
    await rt.tickWatchdog();
    assert.equal(sent.slice(sentBefore).filter((p) => p.text.includes('deadlock')).length, 0);
    assert.equal(rt.getSwarm(sw.id).status, 'active');

    store.run("UPDATE workers SET state='paused', pause_reason='network_offline' WHERE swarm_id=? AND name='w1'", sw.id);
    await rt.tickWatchdog();
    assert.equal(rt.getSwarm(sw.id).status, 'paused');
    assert.equal(rt.getSwarm(sw.id).pauseReason, 'network_offline');
    assert.ok(a1.ok);
  } finally {
    rt.dispose();
    store.forceClose();
    rmTempDir(dir);
  }

  // 5. 90m hydrate gap shifts active non-empty swarm & guards seq_head > 0 from stale empty stop
  resetGlobalSymbols();
  const hDir = makeTempDir('us-r4-hyd-');
  const tNow = Date.now(), old = tNow - 90 * MIN;
  const stH = openStore(path.join(hDir, DB_FILENAME), { dataDir: hDir });
  try {
    stH.run(`INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('sw-h','h',?,'ch','active',2,?,?)`, hDir, old, old);
    stH.run(`INSERT INTO leases (swarm_id,norm_path,mode,holder,workspace,expires_at,created_at) VALUES ('sw-h','a.ts','write','w1','inherit',?,?)`, old + 10 * MIN, old);
    stH.run(`INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at) VALUES ('sw-h','w1','sh1','waiting',?,?,?)`, old, old, old);
    stH.run(`INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('sw-seq','s',?,'cs','active',1,?,?)`, hDir, old, old);
  } finally {
    stH.forceClose();
  }
  try {
    const reg = getRegistry();
    reg.hydrate(hDir, undefined, 180_000);
    const st2 = reg.getStore(hDir);
    const row = st2.get("SELECT status, created_at, updated_at FROM swarms WHERE id='sw-h'");
    assert.equal(row.status, 'active');
    assert.ok(tNow - row.created_at < 5_000, '90m hydrate gap must shift created_at');
    const lease = st2.get("SELECT expires_at FROM leases WHERE swarm_id='sw-h'");
    assert.ok(lease.expires_at > tNow + 9 * MIN, '90m hydrate gap must shift lease expiry');
    assert.equal(st2.get("SELECT status FROM swarms WHERE id='sw-seq'").status, 'active', 'seq_head>0 0-worker swarm must survive stale empty stop');
  } finally {
    resetGlobalSymbols();
    rmTempDir(hDir);
  }
});

test('R5: wake() failed send preserves cursors; resume() no turn-1 replay, wakes NO/missed-done coord, skips exhausted BE, skips coord on budget; @worker revives NO|restarted|stopped only', async () => {
  const dir = makeTempDir('us-r5-');
  const store = openStore(path.join(dir, DB_FILENAME), { dataDir: dir });
  let clock = 50_000_000, seq = 0, failSend = false;
  const bindings = new Map(), sent = [];
  const rt = createRuntime({
    store,
    config: { ...defaultConfig(), data_dir: dir, max_concurrent: 8, fallback_models: [] },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `s_${++seq}` }),
        synthetic: async (p) => { if (failSend) throw new Error('offline send'); sent.push(p); },
        interrupt: async () => {},
      },
    }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'c1', repoRoot: dir, title: 'r5' });
    // Prior @all post #1 before w1 spawns
    await rt.post('c1', { text: '@all TURN1_HISTORICAL_MSG' });
    const w1 = (await rt.addWorkers('c1', { name: 'w1', brief: 'Worker one for cursor safety and replay checks.', model: 'p1/m1' })).workers[0];
    const wBe = (await rt.addWorkers('c1', { name: 'wbe', brief: 'Worker two that hits hard billing exhaustion.', model: 'pb/m1' })).workers[0];
    const wMan = (await rt.addWorkers('c1', { name: 'wman', brief: 'Worker three paused manually by operator.', model: 'p1/m1' })).workers[0];
    const wRst = (await rt.addWorkers('c1', { name: 'wrst', brief: 'Worker four paused as restarted after crash.', model: 'p1/m1' })).workers[0];
    const wStp = (await rt.addWorkers('c1', { name: 'wstp', brief: 'Worker five stopped after transient error.', model: 'p1/m1' })).workers[0];
    const wDel = (await rt.addWorkers('c1', { name: 'wdel', brief: 'Worker six deleted so never auto-revived.', model: 'p1/m1' })).workers[0];

    // Turn-1 pause & resume must NOT replay TURN1_HISTORICAL_MSG or brief
    await rt.pause(sw.id, 'w1');
    sent.length = 0;
    await rt.resume(sw.id, 'w1');
    const w1Wake = sent.filter((p) => p.sessionID === w1.sessionId).map((p) => p.text).join('\n');
    assert.equal(w1Wake.includes('TURN1_HISTORICAL_MSG'), false, 'resume must not replay turn-1 history');

    // Failed wake() send preserves last_read_seq & coord_read_seq
    await rt.onEvent('session.execution.succeeded', { sessionID: w1.sessionId });
    const wRead0 = rt.getWorker(sw.id, 'w1').lastReadSeq;
    failSend = true;
    await rt.post('c1', { text: '@w1 UNREAD_WHILE_OFFLINE' });
    assert.equal(rt.getWorker(sw.id, 'w1').lastReadSeq, wRead0, 'failed worker send must preserve last_read_seq');
    const cRead0 = rt.getSwarm(sw.id).coordReadSeq;
    rt.wait('c1', { since: cRead0 });
    await rt.scheduleWake(sw.id, 'coordinator', 'ping', { fc: true });
    assert.equal(rt.getSwarm(sw.id).coordReadSeq, cRead0, 'failed coord send must preserve coord_read_seq');
    failSend = false;

    // @worker auto-revive matrix
    await rt.onEvent('session.execution.succeeded', { sessionID: wRst.sessionId });
    await rt.onEvent('session.execution.succeeded', { sessionID: wMan.sessionId });
    await rt.pause(sw.id, 'wman', 'manual');
    store.run("UPDATE workers SET state='paused', pause_reason='restarted' WHERE swarm_id=? AND name='wrst'", sw.id);
    await rt.onEvent('session.execution.failed', { sessionID: wBe.sessionId, model: { providerID: 'pb', id: 'm1' }, error: { status: 402, message: 'out of credits' } });
    await rt.onEvent('session.execution.failed', { sessionID: wStp.sessionId, error: { status: 500, message: 'boom' } });
    await rt.onEvent('session.deleted', { sessionID: wDel.sessionId });
    await rt.onEvent('session.execution.failed', { sessionID: w1.sessionId, error: { cause: { code: 'ENOTFOUND' }, message: 'fetch failed' } });
    if (rt.getSwarm(sw.id).status === 'paused') await rt.resume(sw.id);
    // Reset states cleanly for @all check
    store.run("UPDATE workers SET state='paused', pause_reason='network_offline' WHERE swarm_id=? AND name='w1'", sw.id);
    store.run("UPDATE workers SET state='paused', pause_reason='restarted' WHERE swarm_id=? AND name='wrst'", sw.id);
    store.run("UPDATE workers SET state='paused', pause_reason='manual' WHERE swarm_id=? AND name='wman'", sw.id);
    store.run("UPDATE workers SET state='paused', pause_reason='billing_exhausted' WHERE swarm_id=? AND name='wbe'", sw.id);
    store.run("UPDATE workers SET state='stopped', pause_reason=NULL WHERE swarm_id=? AND name='wstp'", sw.id);

    await rt.post('c1', { text: '@all broadcast' });
    assert.equal(rt.getWorker(sw.id, 'w1').state, 'paused', '@all must not revive NO');
    assert.equal(rt.getWorker(sw.id, 'wrst').state, 'paused', '@all must not revive restarted');

    await rt.post('c1', { text: '@w1 @wrst @wstp @wman @wbe @wdel wake up' });
    assert.equal(rt.getWorker(sw.id, 'w1').state, 'working', '@w1 revives NO');
    assert.equal(rt.getWorker(sw.id, 'wrst').state, 'working', '@wrst revives restarted');
    assert.equal(rt.getWorker(sw.id, 'wstp').state, 'working', '@wstp revives non-deleted stopped');
    assert.equal(rt.getWorker(sw.id, 'wman').state, 'paused', '@wman must not revive manual');
    assert.equal(rt.getWorker(sw.id, 'wbe').state, 'paused', '@wbe must not revive BE');
    assert.equal(rt.getWorker(sw.id, 'wdel').state, 'stopped', '@wdel must not revive deleted');

    // Bare swarm resume skips still-exhausted BE, does not wake coord on budget pause
    // Drain c1's parked dirty flag from the earlier failed wake so c1 is genuinely idle & unparked
    await rt.onEvent('session.execution.started', { sessionID: 'c1' });
    store.run('UPDATE swarms SET coord_read_seq=seq_head WHERE id=?', sw.id);
    await rt.onEvent('session.execution.interrupted', { sessionID: 'c1' });
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });
    await rt.pause(sw.id, undefined, 'budget');
    await rt.onEvent('session.execution.interrupted', { sessionID: 'c1' });
    store.run('UPDATE swarms SET coord_read_seq=seq_head WHERE id=?', sw.id);
    const cSyn0 = sent.filter((p) => p.sessionID === 'c1').length;
    await rt.resume(sw.id);
    assert.equal(rt.getWorker(sw.id, 'wbe').state, 'paused', 'bare resume must skip still-exhausted BE');
    assert.equal(rt.getWorker(sw.id, 'wdel').state, 'stopped', 'bare resume must skip deleted worker');
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, cSyn0, 'budget resume with no unread done/blocker must not wake coord');

    // Resume wakes coord when paused due to NO
    await rt.pause(sw.id, undefined, 'network_offline');
    store.run('UPDATE swarms SET coord_read_seq=seq_head WHERE id=?', sw.id);
    const cSyn1 = sent.filter((p) => p.sessionID === 'c1').length;
    await rt.resume(sw.id);
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, cSyn1 + 1, 'NO resume must wake coord');
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });

    // Resume wakes coord when manual pause has unread [done], and does not wake when clean manual pause
    await rt.pause(sw.id, undefined, 'manual');
    store.run('UPDATE swarms SET coord_read_seq=seq_head WHERE id=?', sw.id);
    const cSynClean = sent.filter((p) => p.sessionID === 'c1').length;
    await rt.resume(sw.id);
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, cSynClean, 'clean manual resume must not wake coord');

    await rt.pause(sw.id, undefined, 'manual');
    store.run('UPDATE swarms SET coord_read_seq=seq_head WHERE id=?', sw.id);
    postMessage(store, { swarmId: sw.id, sender: 'w1', kind: 'done', mentions: ['coordinator'], text: '@coordinator [done] finished offline' });
    const cSyn2 = sent.filter((p) => p.sessionID === 'c1').length;
    await rt.resume(sw.id);
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, cSyn2 + 1, 'resume with unread done must wake coord');
  } finally {
    rt.dispose();
    store.forceClose();
    rmTempDir(dir);
  }
});

test('R6 server: dead runPump iterator restarts on watchdog tick & emits cold-start * sentinel on fresh RPC', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-r6-data-');
  const repoDir = makeTempDir('us-r6-repo-');
  const host = createMockV2Host();
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  let captured = null;
  globalThis.setInterval = (fn) => { captured = fn; return { unref() {} }; };
  globalThis.clearInterval = () => { captured = null; };
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    const chInit = host.calls.rpcEvents.filter((e) => e.name === 'changed');
    assert.equal(chInit.length, 1, 'fresh RPC registration must emit 1 cold-start * sentinel');
    assert.deepEqual(chInit[0].payload, { sessionID: '*', snapshot: null });
    host.seedSession({ id: 'c-pump', directory: repoDir });
    await host.invokeCommand('swarm', 'pump heal', { sessionID: 'c-pump' });
    assert.equal(host.calls.subscribe.length, 1);
    assert.ok(typeof captured === 'function', 'watchdog callback registered');

    // Kill active event pump iterator
    host.closeAllSubscribers();
    await host.flushMicrotasks();
    assert.equal(getRegistry().pumpOwnerId, null);

    // Watchdog tick self-heals event pump
    await captured();
    await host.flushMicrotasks();
    assert.equal(host.calls.subscribe.length, 2, 'watchdog must restart dead event pump');
    assert.notEqual(getRegistry().pumpOwnerId, null);

    // /swarm ckpt alias, autocomplete description & R5 worker resume noop wording
    assert.deepEqual(parseSwarmCommand('/swarm ckpt'), { op: 'ckpt_list' });
    assert.deepEqual(parseSwarmCommand('/swarm ckpt list'), { op: 'ckpt_list' });
    assert.deepEqual(parseSwarmCommand('/swarm ckpt save snap'), { op: 'ckpt_save', label: 'snap' });
    assert.deepEqual(parseSwarmCommand('/swarm ckpt restore ck_1 --force'), { op: 'ckpt_restore', id: 'ck_1', force: true });
    assert.deepEqual(parseSwarmCommand('/swarm ckpt test'), { op: 'start', task: 'ckpt test' });
    assert.equal(parseSwarmCommand('/swarm ckpt list extra').op, 'error');
    assert.match(host.commands.get('swarm').description, /checkpoint/);
    const replies = [];
    const cmd = createSwarmCommand({
      ctx: {}, stopUi: () => false, notify: (t) => { replies.push(t); return true; },
      startSwarm: () => ({}), getStatus: () => null, stopSwarm: () => ({ stopped: false }),
      killWorker: () => false, pause: () => false, resume: () => ({ ok: false, reason: 'noop' }),
      steer: () => false, switchModel: () => ({}), startUi: () => ({ url: '', port: 0 }),
    });
    await cmd.execute({ sessionID: 's1', prompt: { text: '/swarm resume w1' } });
    assert.equal(replies.pop(), 'Worker w1 is not paused or stopped.');
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});
