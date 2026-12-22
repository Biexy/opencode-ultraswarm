import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readPlaybookSection, resetPlaybookCache } from '../src/charter.ts';
import { defaultConfig } from '../src/config.ts';
import { setup } from '../src/index.ts';
import { getRegistry } from '../src/registry.ts';
import { createRuntime } from '../src/runtime.ts';
import { packDelta } from '../src/runtime/context.ts';
import { openStore } from '../src/store.ts';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';

const parseRes = (r) => JSON.parse(r.content);

test('v0.6.0 edge: isParkedTurn PH nudge on swarm(status) & board_read(status:true), CLI getStatus untouched', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v060-ph-data-');
  const workDir = makeTempDir('us-v060-ph-dir-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: workDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'ses_ph_c', directory: workDir });
    await host.invokeCommand('swarm', 'parked hint test', { sessionID: 'ses_ph_c' });
    const added = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w1', brief: 'Worker for parked status nudge verification.' }, { sessionID: 'ses_ph_c' }));
    assert.equal(added.ok, true);
    const wSid = added.workers[0].sessionId;

    // Park coordinator and worker
    assert.equal(parseRes(await host.invokeTool('swarm_wait', { wait_for: ['w1'] }, { sessionID: 'ses_ph_c' })).parked, true);
    const stCoord = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'ses_ph_c' }));
    const brCoord = parseRes(await host.invokeTool('board_read', { status: true }, { sessionID: 'ses_ph_c' }));
    assert.equal(stCoord.parked, true);
    assert.equal(stCoord.hint, 'Parked; end turn (0 tools).');
    assert.equal(brCoord.parked, true);
    assert.equal(brCoord.hint, 'Parked; end turn (0 tools).');

    // Worker parked check
    assert.equal(parseRes(await host.invokeTool('swarm_wait', { since: 1 }, { sessionID: wSid })).parked, true);
    const brW = parseRes(await host.invokeTool('board_read', { status: true }, { sessionID: wSid }));
    assert.equal(brW.parked, true);
    assert.equal(brW.hint, 'Parked; end turn (0 tools).');

    // Human CLI getStatus exposes durable parked boolean (#861) without LLM parked hint
    const rt = getRegistry().runtimes.get([...getRegistry().runtimes.keys()][0]);
    const cliStatus = rt.getStatus(getRegistry().getStore(dataDir).get('SELECT id FROM swarms LIMIT 1').id);
    assert.equal(cliStatus.parked, true);
    assert.equal(cliStatus.hint, undefined);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(workDir);
    rmTempDir(dataDir);
  }
});

test('v0.6.0 edge: streamReset Set, Stage-2 INTERRUPT_TIMEOUT fallback, 5s scoped zombie guard & workers[] Pass-2 rollback', { timeout: 30_000 }, async () => {
  const dir = makeTempDir('us-v060-edges-');
  const st = openStore(path.join(dir, 'swarm.db'));
  const bindings = new Map();
  const syn = [];
  const ints = [];
  let failNextSyn = false;
  let w1Throws = 0;
  let w1Sid = '';
  let seq = 0;
  let clock = 1_700_000_000_000;
  const rt = createRuntime({
    store: st,
    config: { ...defaultConfig(), data_dir: dir, stall_nudge_ms: 10_000 },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `ses_ed_${++seq}` }),
        synthetic: async (p) => { if (failNextSyn && p.sessionID === w1Sid) { failNextSyn = false; w1Throws++; throw new Error('transient'); } syn.push(p); },
        prompt: async (p) => { syn.push(p); },
        interrupt: async (p) => { ints.push(p); },
      },
    }),
    bindSession: (s, b) => bindings.set(s, b),
    unbindSession: (s) => bindings.delete(s),
    getBinding: (s) => bindings.get(s),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'ses_ec', repoRoot: dir, title: 'edges' });
    const w1 = (await rt.addWorkers('ses_ec', { name: 'w1', brief: 'Edge test worker brief with full details.' })).workers[0];
    w1Sid = w1.sessionId;
    const w2 = (await rt.addWorkers('ses_ec', { name: 'w2', readOnly: true, brief: 'Peer verifier.' })).workers[0];
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });

    // Unrelated peer @mention when nudgeCount >= 2 (idle waiting worker) must NOT carry "stream reset" banner
    await rt.onEvent('session.execution.succeeded', { sessionID: w1.sessionId });
    st.run("UPDATE workers SET state='waiting', nudge_count=2, last_read_seq=0, wait_since=0 WHERE name='w1'");
    syn.length = 0;
    await rt.post(w2.sessionId, { text: '@w1 quick ping', kind: 'post' });
    assert.equal(syn.length, 1);
    assert.equal(/stream reset/i.test(syn[0].text), false, 'unrelated @mention at nudgeCount>=2 must not show stream reset banner');

    // Stage-2 dropped I1 -> tickWatchdog clears bs in <= min(d0, 45s), logs INTERRUPT_TIMEOUT, wakes same tick, retains streamReset on send error
    st.run("UPDATE workers SET state='working', nudge_count=1, last_activity_at=? WHERE name='w1'", clock - 15_000);
    ints.length = 0; syn.length = 0;
    await rt.tickWatchdog(); // Stage 2 arms stage2ResetAt & calls interrupt (host drops I1)
    assert.equal(ints.length, 1);
    failNextSyn = true;
    clock += 11_000;
    await rt.tickWatchdog(); // INTERRUPT_TIMEOUT clears bs, first w1 sn() throws -> streamReset retained & delivered on retry
    if (syn.filter((p) => p.sessionID === w1.sessionId).length === 0) await rt.tickWatchdog();
    assert.equal(w1Throws, 1, 'first Stage-2 wake must throw once');
    const w1Syn = syn.filter((p) => p.sessionID === w1.sessionId);
    assert.equal(w1Syn.length, 1);
    assert.match(w1Syn[0].text, /stream reset/i);

    // Late pre-started I1 after INTERRUPT_TIMEOUT is absorbed via stage2Gen (0 barrier_broken)
    await rt.onEvent('session.execution.interrupted', { sessionID: w1.sessionId });
    assert.equal(st.all("SELECT body FROM messages WHERE body LIKE '%barrier_broken%'").length, 0);
    assert.equal(rt.getWorker(sw.id, 'w1').state, 'working');

    // 5s zombie guard: external human execution.started +500ms after I1 resumes; paused:manual always re-interrupts
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    await rt.onEvent('session.execution.interrupted', { sessionID: w1.sessionId });
    assert.equal(rt.getWorker(sw.id, 'w1').pauseReason, 'interrupted');
    ints.length = 0;
    clock += 500;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    assert.equal(ints.length, 0, 'human execution.started +500ms after I1 must resume to working');
    assert.equal(rt.getWorker(sw.id, 'w1').state, 'working');

    // Internal drain +100ms after I1 re-interrupts
    await rt.onEvent('session.execution.interrupted', { sessionID: w1.sessionId });
    ints.length = 0;
    clock += 100;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId, metadata: { ultraswarmInternal: true } });
    assert.equal(ints.length, 1, 'internal drain +100ms after I1 must re-interrupt');
    assert.equal(rt.getWorker(sw.id, 'w1').pauseReason, 'interrupted');

    // paused:manual always re-interrupts unconditionally (resume/start first since w1 is currently paused:interrupted)
    await rt.resume(sw.id, 'w1');
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    await rt.pause(sw.id, 'w1', 'manual');
    ints.length = 0;
    clock += 60_000;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    assert.equal(ints.length, 1, 'paused:manual must re-interrupt unconditionally');
    assert.equal(rt.getWorker(sw.id, 'w1').pauseReason, 'manual');
  } finally {
    rt.dispose();
    st.forceClose();
    rmTempDir(dir);
  }

  // workers[] Pass-2 rollback DELETEs row, restores spawns_this_turn, 0 salvage/killed posts, same-slug retry succeeds
  resetGlobalSymbols();
  const rData = makeTempDir('us-v060-rb-data-');
  const rDir = makeTempDir('us-v060-rb-dir-');
  let nCreate = 0;
  const host = createMockV2Host({
    onCreate: (args) => {
      nCreate += 1;
      if (nCreate === 2) throw new Error('simulated second-worker launch failure');
      return undefined;
    },
  });
  let disp;
  try {
    disp = await setup(host.makeContext({ directory: rDir, options: { data_dir: rData } }));
    host.seedSession({ id: 'ses_rb', directory: rDir });
    await host.invokeCommand('swarm', 'rollback retry test', { sessionID: 'ses_rb' });
    const failWave = parseRes(await host.invokeTool('swarm', {
      action: 'add',
      workers: [
        { name: 'alpha', brief: 'First worker succeeds then rolls back cleanly.' },
        { name: 'beta', brief: 'Second worker fails Pass-2 create call.' },
      ],
    }, { sessionID: 'ses_rb' }));
    assert.equal(failWave.ok, false);
    assert.deepEqual(failWave.rolledBack, ['alpha']);
    const rSt = getRegistry().getStore(rData);
    assert.equal(rSt.get("SELECT COUNT(*) AS n FROM workers WHERE name IN ('alpha','beta')").n, 0, 'rollback must DELETE worker rows');
    assert.equal(rSt.get('SELECT spawns_this_turn AS s FROM swarms LIMIT 1').s, 0, 'rollback must restore spawns_this_turn');
    assert.equal(rSt.all("SELECT body FROM messages WHERE body LIKE '%killed%'").length, 0, 'rollback must post 0 killed messages');

    // Immediate same-slug retry succeeds on try 1
    const okWave = parseRes(await host.invokeTool('swarm', {
      action: 'add',
      workers: [
        { name: 'alpha', brief: 'First worker succeeds on immediate retry.' },
        { name: 'beta', brief: 'Second worker succeeds on immediate retry.' },
      ],
    }, { sessionID: 'ses_rb' }));
    assert.equal(okWave.ok, true);
    assert.deepEqual(okWave.workers.map((w) => w.name), ['alpha', 'beta']);
  } finally {
    if (disp) await disp();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(rDir);
    rmTempDir(rData);
  }
});

test('v0.6.0 edge: negative PLAYBOOK cache, priority packDelta(600) & dual-order onRetry coexistence', { timeout: 30_000 }, async () => {
  // Negative cache: missing PLAYBOOK hits fs.readFileSync exactly once across 5 calls
  resetPlaybookCache();
  const origRead = fs.readFileSync;
  let playbookReads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p).includes('PLAYBOOK.md')) {
      playbookReads += 1;
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    return origRead.call(this, p, ...rest);
  };
  try {
    for (let i = 0; i < 5; i++) assert.equal(readPlaybookSection('director-charter'), '');
    assert.equal(playbookReads, 1, 'missing PLAYBOOK.md must be negative-cached after 1 read');
  } finally {
    fs.readFileSync = origRead;
    resetPlaybookCache();
  }

  // Priority packDelta(..., 600) keeps Header/Post-compaction/Recovered/Barriers ahead of 12-worker Roster
  const entries = [
    { key: 'hdr', text: '[SWARM #9 | active | 12% | parked]' },
    { key: 'post_compact', text: 'Post-compaction: re-read plan state before issuing tools.' },
    { key: 'recovered', text: 'Recovered: w1 resumed cleanly after host restart.' },
    { key: 'barriers', text: 'Barriers: waiting on w1, w2.' },
    { key: 'roster', text: `Roster: ${Array.from({ length: 12 }, (_, i) => `worker-${i}:working:model-long-name-here-v2:wt`).join(', ')}` },
  ];
  const packed = packDelta(entries, 600);
  assert.ok(packed.text.length <= 600);
  assert.ok(packed.includedKeys.has('hdr'));
  assert.ok(packed.includedKeys.has('post_compact'));
  assert.ok(packed.includedKeys.has('recovered'));
  assert.ok(packed.includedKeys.has('barriers'));
  assert.match(packed.text, /Post-compaction:/);
  assert.match(packed.text, /Recovered:/);
  assert.match(packed.text, /Barriers:/);

  // Dual-order onRetry coexistence (deny-wins, RETRY_CONFLICT, e.attempt===undefined, rc.delete, HTTP 200 ECONNRESET isolation)
  for (const order of ['slim-first', 'ultraswarm-first']) {
    const dir = makeTempDir(`us-v060-rt-${order}-`);
    const st = openStore(path.join(dir, 'swarm.db'));
    const bindings = new Map();
    let seq = 0;
    const rt = createRuntime({
      store: st,
      config: { ...defaultConfig(), data_dir: dir, fallback_models: ['fb/alt-model'] },
      getCtx: () => ({ session: { create: async () => ({ id: `ses_r_${++seq}` }), synthetic: async () => {}, prompt: async () => {}, interrupt: async () => {} } }),
      bindSession: (s, b) => bindings.set(s, b),
      unbindSession: (s) => bindings.delete(s),
      getBinding: (s) => bindings.get(s),
    });
    try {
      const sw = rt.startSwarm({ coordinatorSessionId: 'ses_rc', repoRoot: dir, title: order });
      const w1 = (await rt.addWorkers('ses_rc', { name: 'w1', model: 'p1/m1', brief: 'Retry worker one brief for coexistence.' })).workers[0];
      const w2 = (await rt.addWorkers('ses_rc', { name: 'w2', model: 'p1/m1', brief: 'Retry worker two healthy sibling brief.' })).workers[0];

      // 1) deny-wins: prior dc.retry === false must never flip to true
      const evDeny = { sessionID: w1.sessionId, model: { providerID: 'p1', id: 'm1' }, error: { status: 503, message: 'ECONNRESET' }, decision: { retry: false } };
      await rt.onRetry(w1.sessionId, evDeny);
      assert.equal(evDeny.decision.retry, false, `${order}: deny-wins must preserve retry:false`);

      // 2) RETRY_CONFLICT: prior dc.retry === true, delay: 8000 on network_offline left untouched
      const evBackoff = { sessionID: w1.sessionId, model: { providerID: 'p1', id: 'm1' }, error: { status: 200, message: 'Connection lost while reading the response: ECONNRESET' }, decision: { retry: true, delay: 8000 } };
      await rt.onRetry(w1.sessionId, evBackoff);
      assert.equal(evBackoff.decision.retry, true);
      assert.equal(evBackoff.decision.delay, 8000, `${order}: >5s prior backoff must stay untouched`);

      // 3) e.attempt === undefined handled safely, step.ended resets attempt counter
      const evUndef = { sessionID: w1.sessionId, model: { providerID: 'p1', id: 'm1' }, error: { status: 200, message: 'Connection lost while reading the response: ECONNRESET' }, decision: { retry: true, delay: 1500 } };
      await rt.onRetry(w1.sessionId, evUndef);
      assert.equal(evUndef.decision.retry, true, `${order}: first HTTP 200 ECONNRESET preserves retry`);
      await rt.onEvent('session.step.ended', { sessionID: w1.sessionId });
      const evReset = { sessionID: w1.sessionId, model: { providerID: 'p1', id: 'm1' }, error: { status: 200, message: 'Connection lost while reading the response: ECONNRESET' }, decision: { retry: true, delay: 1500 } };
      await rt.onRetry(w1.sessionId, evReset);
      assert.equal(evReset.decision.retry, true, `${order}: step.ended must reset rc attempt count`);

      // 4) HTTP 200 ECONNRESET on w1 pauses ONLY w1 (w2 stays working/healthy)
      await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
      await rt.onEvent('session.execution.started', { sessionID: w2.sessionId });
      await rt.onEvent('session.execution.failed', { sessionID: w1.sessionId, error: { status: 200, message: 'Connection lost while reading the response: ECONNRESET' } });
      assert.equal(rt.getWorker(sw.id, 'w1').state, 'paused');
      assert.equal(rt.getWorker(sw.id, 'w2').state, 'working', `${order}: HTTP 200 ECONNRESET must isolate failing worker`);
      assert.equal(rt.getSwarm(sw.id).status, 'active', `${order}: healthy sibling keeps swarm active`);
    } finally {
      rt.dispose();
      st.forceClose();
      rmTempDir(dir);
    }
  }
});
