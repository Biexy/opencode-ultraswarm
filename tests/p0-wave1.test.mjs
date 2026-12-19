import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from '../src/index.ts';
import { createSwarmCommand, parseSwarmCommand } from '../src/commands.ts';
import { classifyProviderError, createRuntime } from '../src/runtime.ts';
import { openStore } from '../src/store.ts';
import { defaultConfig } from '../src/config.ts';
import { getRegistry, DB_FILENAME } from '../src/registry.ts';
import { COORDINATOR_CHARTER, isSwarmTaggedPart, upsertEphemeralDelta, stripSwarmTaggedParts } from '../src/charter.ts';
import { UI_ASSETS_BYTES, UI_CSS, UI_HTML, UI_JS } from '../src/ui-assets.ts';
import { EPHEMERAL_META_KEY } from '../src/types.ts';
import { createMockV2Host, makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parseRes = (r) => JSON.parse(r.content);

test('P0-1: UI_ASSETS_BYTES matches exact sum and dist/index.js externalizes UI into dist/ui.js', () => {
  const expected = Buffer.byteLength(UI_HTML, 'utf8') + Buffer.byteLength(UI_CSS, 'utf8') + Buffer.byteLength(UI_JS, 'utf8');
  assert.equal(UI_ASSETS_BYTES, expected);
  const distPath = path.join(ROOT, 'dist', 'index.js');
  const uiPath = path.join(ROOT, 'dist', 'ui.js');
  if (fs.existsSync(distPath)) {
    const dist = fs.readFileSync(distPath, 'utf8');
    assert.equal(dist.split('<!doctype html>').length - 1, 0, 'dist/index.js must not inline UI HTML');
    assert.equal(dist.includes('UI_ASSETS_BYTES'), false);
    assert.equal(dist.includes('./ui.js'), true, 'dist/index.js must lazy-import ./ui.js');
    assert.equal(fs.existsSync(uiPath), true, 'dist/ui.js must exist');
    const uiDist = fs.readFileSync(uiPath, 'utf8');
    assert.equal(uiDist.split('<!doctype html>').length - 1, 1, 'dist/ui.js must contain UI HTML exactly once');
    assert.equal(uiDist.includes('UI_ASSETS_BYTES'), false);
  }
});

test('P0-2: /swarm strict parser, kill <name|all> [--force], stop [--force], notify hook, 1-line description, prompt/synthetic start', async () => {
  // No fallthrough on status/stop extra args
  assert.equal(parseSwarmCommand('status').op, 'status');
  assert.equal(parseSwarmCommand('status extra').op, 'error');
  assert.equal(parseSwarmCommand('status --verbose').op, 'error');
  assert.deepEqual(parseSwarmCommand('stop'), { op: 'stop', force: false });
  assert.deepEqual(parseSwarmCommand('stop --force'), { op: 'stop', force: true });
  assert.equal(parseSwarmCommand('stop --bad').op, 'error');
  assert.equal(parseSwarmCommand('stop now').op, 'error');

  // kill <name|all> [--force] and bare kill mentions both usages
  const bareKill = parseSwarmCommand('kill');
  assert.equal(bareKill.op, 'error');
  assert.match(bareKill.message, /\/swarm kill <name\|all> \[--force\]/);
  assert.match(bareKill.message, /\/swarm stop/);
  assert.deepEqual(parseSwarmCommand('kill all'), { op: 'kill', name: 'all', force: false });
  assert.deepEqual(parseSwarmCommand('kill --force all'), { op: 'kill', name: 'all', force: true });
  assert.equal(parseSwarmCommand('kill --force').op, 'error');
  assert.equal(parseSwarmCommand('kill --bad').op, 'error');
  assert.equal(parseSwarmCommand('kill a b').op, 'error');

  // Reject unknown -flags on pause/resume/model/steer/ui
  for (const bad of ['pause --bad', 'pause -x', 'pause a b', 'resume --bad', 'resume --extend --bad', 'model --bad', 'model w1 --bad', 'steer --bad hi', 'steer @-x hi', 'ui --bad', 'ui restart']) {
    assert.equal(parseSwarmCommand(bad).op, 'error', `expected error for: ${bad}`);
  }
  // Allow flag-like text in steer message body
  assert.deepEqual(parseSwarmCommand('steer @w1 --check lint'), { op: 'steer', name: 'w1', text: '--check lint' });
  assert.deepEqual(parseSwarmCommand('resume --extend w1'), { op: 'resume', name: 'w1', extend: true });
  assert.deepEqual(parseSwarmCommand('model w1 p/m'), { op: 'model', name: 'w1', model: 'p/m' });

  // notify hook returns true -> skips synthetic; returns false/absent -> synthetic with 1-line description <= 120c
  const notes = [];
  let acceptNotify = true;
  const host = createMockV2Host({ omitPrompt: true });
  const cmd = createSwarmCommand({
    ctx: host.makeContext(),
    notify: (text, variant, sid) => { notes.push({ text, variant, sid }); return acceptNotify; },
    startSwarm: async (sid, { task }) => ({ id: 'sw_1', title: task, repoRoot: '.', coordinatorSessionId: sid, status: 'active', createdAt: 1, updatedAt: 1, maxMinutes: 10, maxTokens: 1000, maxCostUsd: null, tokensUsed: 0, turnsUsed: 0, costUsd: 0, budgetWarned: false, spawnsThisTurn: 0 }),
    getStatus: () => null,
    stopSwarm: () => ({ stopped: false }),
    killWorker: () => false,
    pause: (_sid, nm) => nm === 'missing' ? { ok: false, reason: 'not_found' } : { ok: false, reason: 'noop' },
    resume: (_sid, { name }) => name === 'missing' ? { ok: false, reason: 'not_found' } : { ok: false, reason: 'noop' },
    steer: () => false,
    switchModel: () => {},
    startUi: () => ({ url: 'http://127.0.0.1:1/#token=x', port: 1 }),
    stopUi: () => false,
  });

  await cmd.execute({ sessionID: 's1', prompt: { text: 'help' } });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].variant, 'info');
  assert.equal(host.calls.synthetic.length, 0, 'notify=true must skip synthetic');

  await cmd.execute({ sessionID: 's1', prompt: { text: 'pause missing' } });
  assert.match(notes[notes.length - 1].text, /not found/i);
  assert.equal(notes[notes.length - 1].variant, 'warning');
  await cmd.execute({ sessionID: 's1', prompt: { text: 'resume missing' } });
  assert.match(notes[notes.length - 1].text, /not found/i);
  await cmd.execute({ sessionID: 's1', prompt: { text: 'pause' } });
  assert.match(notes[notes.length - 1].text, /already paused/i);
  await cmd.execute({ sessionID: 's1', prompt: { text: 'resume' } });
  assert.match(notes[notes.length - 1].text, /already active/i);

  acceptNotify = false;
  await cmd.execute({ sessionID: 's1', prompt: { text: 'help' } });
  assert.equal(host.calls.synthetic.length, 1);
  assert.equal(host.calls.synthetic[0].resume, false);
  assert.equal(host.calls.synthetic[0].description.includes('\n'), false);
  assert.ok(host.calls.synthetic[0].description.length <= 120);
  assert.notEqual(host.calls.synthetic[0].description, 'swarm-cmd');

  // omitPrompt falls back to synthetic with resume:true, delivery:'steer'
  await cmd.execute({ sessionID: 's1', prompt: { text: 'build x' } });
  const startCall = host.calls.synthetic[host.calls.synthetic.length - 1];
  assert.equal(startCall.resume, true);
  assert.equal(startCall.delivery, 'steer');
});

test('P0-3: cDir mid-turn wakeup race, step.ended activity refresh, idle 0-worker auto-stop (hydrate + watchdog)', async () => {
  const dir = makeTempDir('us-p0-lc-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, DB_FILENAME);
  const store = openStore(dbPath, { dataDir: dir });
  let clock = 1_000_000;
  const bindings = new Map();
  const sent = [];
  const interrupted = [];
  const cfg = { ...defaultConfig(), data_dir: dir, stall_nudge_ms: 15_000 };
  const rt = createRuntime({
    store,
    config: cfg,
    now: () => clock,
    getCtx: () => ({
      session: {
        synthetic: async (p) => { sent.push(p); },
        interrupt: async (p) => { interrupted.push(p); },
      },
    }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'c1', repoRoot: repoDir, title: 'race' });
    // Fresh 0-worker swarm is NOT auto-stopped within 120s grace window
    clock += 60_000;
    await rt.tickWatchdog();
    assert.equal(rt.getSwarm(sw.id).status, 'active');

    // Seed worker w1
    store.run(
      `INSERT INTO workers (swarm_id, name, session_id, agent, workspace, state, read_only, wait_since, mentions_only, dirty, last_read_seq, last_activity_at, nudge_count, turns_used, fallback_index, created_at, updated_at)
       VALUES (?, 'w1', 'sw1', 'dev', 'inherit', 'working', 0, 0, 1, 0, 0, ?, 0, 0, 0, ?, ?)`,
      sw.id, clock, clock, clock,
    );
    bindings.set('sw1', { swarmId: sw.id, role: 'worker', name: 'w1', repoRoot: repoDir, worktreePath: null });

    // Coordinator starts turn -> cw cleared, inF=true. Worker posts @coordinator [done] mid-turn -> queued, wakes on execution.succeeded!
    await rt.onEvent('session.execution.started', { sessionID: 'c1' });
    const postRes = await rt.post('sw1', { text: '@coordinator [done] finished mid-turn' });
    assert.deepEqual(postRes.queued, ['coordinator']);
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, 0);
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, 1);
    assert.match(sent[sent.length - 1].text, /finished mid-turn/);

    // Complete c1 turn; while idle & auto-parked (mentionsOnly=true), unmentioned plain post does NOT wake, while @coordinator DOES wake
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });
    const beforeIdle = sent.filter((p) => p.sessionID === 'c1').length;
    await rt.post('sw1', { text: 'unmentioned stray post' });
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, beforeIdle);
    await rt.post('sw1', { text: '@coordinator explicit ping' });
    assert.equal(sent.filter((p) => p.sessionID === 'c1').length, beforeIdle + 1);
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c1' });

    // step.ended refreshes worker last_activity_at -> avoids false stall nudge
    clock += 10_000;
    await rt.onEvent('session.step.ended', { sessionID: 'sw1', tokens: { input: 10, output: 5 } });
    clock += 10_000;
    await rt.tickWatchdog();
    assert.equal(sent.filter((p) => p.sessionID === 'sw1' && p.text.includes('WATCHDOG')).length, 0);

    // Swarm-wide pause interrupts coordinator AND working worker
    interrupted.length = 0;
    const pr = await rt.pause(sw.id);
    assert.equal(pr.ok, true);
    assert.ok(interrupted.some((i) => i.sessionID === 'c1' && i.resume === false));
    assert.ok(interrupted.some((i) => i.sessionID === 'sw1' && i.resume === false));
    assert.deepEqual(await rt.pause(sw.id, 'nope'), { ok: false, reason: 'not_found' });
    assert.deepEqual(await rt.pause(sw.id, 'w1'), { ok: false, reason: 'noop' });
    assert.deepEqual(await rt.resume(sw.id, 'nope'), { ok: false, reason: 'not_found' });

    // Watchdog auto-stops stale 0-worker/0-barrier active swarm after 120s grace
    const sw2 = rt.startSwarm({ coordinatorSessionId: 'c2', repoRoot: repoDir, title: 'empty' });
    clock += 130_000;
    await rt.tickWatchdog();
    assert.equal(rt.getSwarm(sw2.id).status, 'stopped');

    // Seed old 0-worker active swarm for startup hydrate reconciliation
    const oldTs = Date.now() - 300_000;
    store.run(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
       VALUES ('sw_stale', 'stale', ?, 'c_stale', 'active', 0, ?, ?, 45, 2000000, NULL, 0, 0, 0, 0, 0)`,
      repoDir, oldTs, oldTs,
    );
    const freshTs = Date.now() - 5_000;
    store.run(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
       VALUES ('sw_fresh', 'fresh', ?, 'c_fresh', 'active', 0, ?, ?, 45, 2000000, NULL, 0, 0, 0, 0, 0)`,
      repoDir, freshTs, freshTs,
    );
  } finally {
    rt.dispose();
    store.forceClose();
  }

  resetGlobalSymbols();
  try {
    const reg = getRegistry();
    reg.hydrate(dir, undefined, 120_000);
    assert.equal(reg.sessions.has('c_stale'), false, 'stale 0-worker swarm must be auto-stopped on hydrate');
    assert.equal(reg.sessions.has('c_fresh'), true, 'fresh 0-worker swarm within grace must survive hydrate');
    const st2 = reg.getStore(dir);
    assert.equal(st2.get("SELECT status FROM swarms WHERE id='sw_stale'").status, 'stopped');
    assert.equal(st2.get("SELECT status FROM swarms WHERE id='sw_fresh'").status, 'active');
  } finally {
    resetGlobalSymbols();
    rmTempDir(dir);
  }
});

test('P0-4: multi-shard rollback, kill all [--force], stop --force, inherit sessions preserved', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p0-rb-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n' });
  let failOn = 2;
  const host = createMockV2Host({
    onCreate: (_input, count) => { if (count === failOn) throw new Error('boom on shard 2'); },
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    host.seedSession({ id: 'coord-rb', directory: repo.dir });
    await host.invokeCommand('swarm', 'rollback test', { sessionID: 'coord-rb' });

    const rFail = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'sh', brief: 'Do shard work cleanly with full verification.', tasks: ['t1', 't2', 't3'],
    }, { sessionID: 'coord-rb' }));
    assert.equal(rFail.ok, false);
    assert.match(rFail.reason, /boom on shard 2/);
    assert.equal(host.calls.remove.length, 1, 'shard 1 session must be removed on rollback');
    const stAfter = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-rb' }));
    assert.equal(stAfter.workers.length, 0, 'no leaked worker rows after rollback');
    assert.equal(stAfter.swarm.spawnsThisTurn, 0, 'spawns_this_turn must be restored');

    // Retry succeeds with same names; test kill all with unmerged worktree vs --force
    failOn = -1;
    const inh = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'inh1', brief: 'Inherit worker with a sufficiently long brief.' }, { sessionID: 'coord-rb' })).workers[0];
    const wt = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wt1', brief: 'Worktree worker with a sufficiently long brief.', workspace: 'worktree', leases: ['src/a.txt'] }, { sessionID: 'coord-rb' })).workers[0];
    fs.writeFileSync(path.join(wt.worktreePath, 'src/a.txt'), 'unmerged\n', 'utf8');
    gitSync(wt.worktreePath, ['add', 'src/a.txt']);
    gitSync(wt.worktreePath, ['commit', '-m', 'wt1 unmerged']);

    const remBefore = host.calls.remove.length;
    await host.invokeCommand('swarm', 'kill all', { sessionID: 'coord-rb' });
    const kMsg = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.match(kMsg, /inh1/);
    assert.match(kMsg, /Blocked.*wt1/);
    assert.equal(host.calls.remove.length, remBefore, 'inherit worker kill must NOT call session.remove');
    assert.equal(fs.existsSync(wt.worktreePath), true);

    // /swarm stop --force drops unmerged worktree
    const wtPath = wt.worktreePath;
    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'coord-rb' });
    assert.equal(fs.existsSync(wtPath), false, 'stop --force must remove unmerged worktree');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('P0-5: caller {agent,model,variant} inheritance, max clamp, 1-shot [SWARM STOPPED], \\n\\n separator', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p0-inh-data-');
  const repoDir = makeTempDir('us-p0-inh-repo-');
  const host = createMockV2Host({
    models: [
      { id: 'm1', providerID: 'p1', variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
      { id: 'm2', providerID: 'p1', variants: [{ id: 'low' }] },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    host.seedSession({ id: 'coord-i', directory: repoDir });
    host.seedSession({ id: 'solo-i', directory: repoDir });

    await host.runContextHook({ sessionID: 'coord-i', agent: 'planner', model: { providerID: 'p1', id: 'm1', variant: 'max' }, system: [], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    await host.invokeCommand('swarm', 'inherit test', { sessionID: 'coord-i' });

    // Writer inherits planner + p1/m1, clamps max -> omitted
    const wWr = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wr', brief: 'Writer brief exceeding forty characters easily.' }, { sessionID: 'coord-i' })).workers[0];
    assert.equal(wWr.agent, 'planner');
    assert.equal(wWr.model, 'p1/m1');
    assert.equal(wWr.variant, null);
    assert.equal(host.calls.create[0].model.variant, undefined);

    // readOnly inherits planner + p1/m1, clamps max -> high
    const wRo = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'ro', brief: 'Read-only verifier brief exceeding forty chars.', read_only: true }, { sessionID: 'coord-i' })).workers[0];
    assert.equal(wRo.variant, 'high');
    assert.equal(host.calls.create[1].model.variant, 'high');

    // Explicit model with :max preserves max
    const wEx = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'ex', brief: 'Explicit model brief exceeding forty characters.', model: 'p1/m1:max' }, { sessionID: 'coord-i' })).workers[0];
    assert.equal(wEx.variant, 'max');

    // Explicit different model without :variant does NOT inherit sticky max
    const wDif = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'df', brief: 'Different model brief exceeding forty characters.', model: 'p1/m2' }, { sessionID: 'coord-i' })).workers[0];
    assert.equal(wDif.variant, null);

    // Stop -> 1-shot [SWARM STOPPED] on first context hook, absent on second, 0 on untouched solo
    await host.invokeCommand('swarm', 'stop', { sessionID: 'coord-i' });
    const post1 = { sessionID: 'coord-i', system: [], tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'next' }] }] };
    await host.runContextHook(post1);
    const notePart = post1.messages[0].content.find(isSwarmTaggedPart);
    assert.ok(notePart && notePart.text.includes('[SWARM STOPPED:') && notePart.text.startsWith('\n\n'));
    assert.deepEqual(Object.keys(post1.tools), []);

    const post2 = { sessionID: 'coord-i', system: [], tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'after' }] }] };
    await host.runContextHook(post2);
    assert.equal(post2.messages[0].content.length, 1, 'stop note must be 1-shot');

    const solo = { sessionID: 'solo-i', system: [], tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'yo' }] }] };
    await host.runContextHook(solo);
    assert.equal(solo.messages[0].content.length, 1, 'untouched solo session gets 0 injection');
    assert.deepEqual(Object.keys(solo.tools), []);

    // upsertEphemeralDelta does NOT push role:user after role:tool; empty user message gets no leading \n\n and coalesces cleanly
    const toolMsgs = [{ role: 'tool', content: [{ type: 'text', text: 'ok' }] }];
    upsertEphemeralDelta(toolMsgs, 'A');
    assert.equal(toolMsgs.length, 1, 'must not push role:user after role:tool');
    const msgs = [{ role: 'user', content: [] }];
    upsertEphemeralDelta(msgs, 'A');
    assert.equal(msgs[0].content.length, 1);
    assert.equal(msgs[0].content[0].text.startsWith('\n\n'), false);
    assert.equal(msgs[0].content[0].metadata?.[EPHEMERAL_META_KEY], true);
    upsertEphemeralDelta(msgs, 'B');
    assert.equal(msgs[0].content.length, 1);
    assert.ok(msgs[0].content[0].text.includes('B') && !msgs[0].content[0].text.includes('A'));
    stripSwarmTaggedParts(msgs);
    assert.equal(msgs.length, 0);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(dataDir);
    rmTempDir(repoDir);
  }
});

test('P0-6: classifyProviderError, multi-hop retry hook (omos coexist), breaker, pause + barrier break, coord failure, charter rule', { timeout: 30_000 }, async () => {
  assert.match(COORDINATOR_CHARTER, /billing_exhausted/);
  assert.ok(COORDINATOR_CHARTER.length <= 3200);

  // Classifier matrix
  for (const t of ['provider.go-access', 'provider.quota', 'provider.budget-limit', 'provider.go-limit', 'provider.free-limit', 'provider.chatgpt-limit', 'provider.chatgpt-workspace-limit']) {
    const r = classifyProviderError({ type: t, status: 403, message: 'limit' });
    assert.equal(r.kind, 'hard_billing', t);
    assert.equal(r.scope, 'provider', t);
  }
  const mbl = classifyProviderError({ type: 'provider.model-budget-limit', status: 429, message: 'limit' });
  assert.equal(mbl.kind, 'hard_billing');
  assert.equal(mbl.scope, 'model');
  assert.equal(classifyProviderError({ status: 402, message: 'pay' }).kind, 'hard_billing');
  assert.equal(classifyProviderError({ type: 'provider.auth', status: 403, message: 'subscription for workspace has ended' }).kind, 'hard_billing');
  assert.equal(classifyProviderError({ type: 'provider.auth', status: 401, message: 'API key revoked' }).kind, 'hard_billing');
  assert.equal(classifyProviderError({ status: 429, response: { body: '{"code":"1113"}' } }).kind, 'hard_billing');
  assert.equal(classifyProviderError({ status: 429, message: 'insufficient_balance; retry after 30s' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 429, message: 'free usage exceeded, per minute limit' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 429, message: '100 rpm exceeded' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ type: 'provider.rate-limit', status: 429, message: 'slow down' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ type: 'provider.invalid-request', status: 400, message: 'bad' }).kind, 'other');
  assert.equal(classifyProviderError({ status: 403, message: 'forbidden resource' }).kind, 'other');

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p0-bill-data-');
  const repo = createTempGitRepo({ 'src/x.txt': 'x\n' });
  const host = createMockV2Host({
    models: [
      { id: 'flash', providerID: 'go', variants: [{ id: 'low' }, { id: 'max' }] },
      { id: 'same-ok', providerID: 'go', variants: [{ id: 'low' }] },
      { id: 'a1', providerID: 'pa', variants: [{ id: 'low' }, { id: 'high' }] },
      { id: 'b1', providerID: 'pb', variants: [{ id: 'low' }] },
      { id: 'c1', providerID: 'pc', variants: [{ id: 'high' }] },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({
      directory: repo.dir,
      options: { data_dir: dataDir, fallback_models: ['go/same-ok', 'pa/a1', 'pb/b1'] },
    }));
    host.seedSession({ id: 'coord-b', directory: repo.dir });
    await host.runContextHook({ sessionID: 'coord-b', agent: 'dev', model: { providerID: 'pc', id: 'c1' }, system: [], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] });
    await host.invokeCommand('swarm', 'billing failover test', { sessionID: 'coord-b' });

    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Worktree task with explicit go/flash:max model.', workspace: 'worktree', leases: ['src/x.txt'], model: 'go/flash:max',
    }, { sessionID: 'coord-b' })).workers[0];

    // Universal onRetry (v0.4.1): overrides decision.retry===true on provider.go-access (provider-scoped), skips go/same-ok -> hops to pa/a1, clears variant & neutralizes ev.error for downstream slim
    const rEv1 = { sessionID: w1.sessionId, model: { providerID: 'go', id: 'flash', variant: 'max' }, error: { type: 'provider.go-access', status: 403, message: 'The OpenCode Go subscription has ended' }, decision: { retry: true, delay: 100 } };
    await host.runRetryHook(rEv1);
    assert.deepEqual(rEv1.decision, { retry: true, delay: 250 });
    assert.equal(rEv1.error, null, 'must neutralize ev.error so downstream slim cannot double-hop');
    assert.deepEqual(rEv1.model, { providerID: 'pa', id: 'a1' });
    const hop1 = host.calls.switchModel[host.calls.switchModel.length - 1];
    assert.deepEqual(hop1.model, { providerID: 'pa', id: 'a1' });

    // addWorkers skips exhausted go/flash to healthy pa/a1
    const w2 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w2', brief: 'Second worker targeting exhausted go provider.', model: 'go/flash', read_only: true,
    }, { sessionID: 'coord-b' })).workers[0];
    assert.equal(w2.model, 'pa/a1');

    // Manual pause breaks wait_for barrier in v0.4.1 (prevents deadlock on manually paused worker)
    await host.invokeCommand('swarm', 'pause w2', { sessionID: 'coord-b' });
    const stB = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-b' }));
    const wtBreakMan = parseRes(await host.invokeTool('swarm_wait', { since: stB.head, wait_for: ['w1', 'w2'] }, { sessionID: 'coord-b' }));
    assert.equal(wtBreakMan.parked, false, 'manual pause must break wait_for');
    assert.equal(wtBreakMan.barrier_broken, true);
    assert.equal(wtBreakMan.reason, 'manual');
    const wtPark = parseRes(await host.invokeTool('swarm_wait', { since: stB.head, wait_for: ['w1'] }, { sessionID: 'coord-b' }));
    assert.equal(wtPark.parked, true);

    // Upstream slim co-hop (5A/5C): when ev.model was already mutated away from w1's pa/a1 to pb/b1, mark pa/* exhausted & sync model with 0 double-hop
    const swPreSlim = host.calls.switchModel.length;
    const slimEv = { sessionID: w1.sessionId, model: { providerID: 'pb', id: 'b1' }, error: { type: 'provider.quota', status: 402, message: 'out of credits' }, decision: { retry: true, delay: 100 } };
    await host.runRetryHook(slimEv);
    assert.equal(host.calls.switchModel.length, swPreSlim, 'upstream slim co-hop must not double-hop');
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-b' })).workers.find((w) => w.name === 'w1').model, 'pb/b1');

    // Hop 3: pb/b1 -> 402 -> exhausted; retry stays false; execution.failed pauses w1 (worktree & write lease kept) + breaks barrier with reason/provider/model
    const rEv3 = { sessionID: w1.sessionId, model: { providerID: 'pb', id: 'b1' }, error: { type: 'provider.quota', status: 402, message: 'out of credits' }, decision: { retry: false } };
    await host.runRetryHook(rEv3);
    assert.equal(rEv3.decision.retry, false);

    host.emit('session.execution.failed', { sessionID: w1.sessionId, model: { providerID: 'pb', id: 'b1' }, error: { type: 'provider.quota', status: 402, message: 'out of credits' } });
    // v0.4.1 runs async salvageWorktree() git status inside execution.failed; wait for barrier_broken wake to land
    const failDeadline = Date.now() + 5000;
    while (
      !host.calls.synthetic.some((c) => c.sessionID === 'coord-b' && c.text.includes('"barrier_broken":true') && c.text.includes('"reason":"billing_exhausted"'))
      && Date.now() < failDeadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const stEx = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-b' }));
    const w1s = stEx.workers.find((w) => w.name === 'w1');
    assert.equal(w1s.state, 'paused');
    assert.equal(w1s.pauseReason, 'billing_exhausted');
    assert.equal(fs.existsSync(w1.worktreePath), true, 'worktree must stay intact on billing exhaustion');
    assert.ok(stEx.leases.some((l) => l.worker === 'w1' && l.mode === 'write'), 'write lease must stay intact on billing exhaustion');
    const cWakes = host.calls.synthetic.filter((c) => c.sessionID === 'coord-b');
    assert.ok(cWakes.some((c) => c.text.includes('"barrier_broken":true') && c.text.includes('"reason":"billing_exhausted"') && c.text.includes('"provider":"pb"')));

    // Fail-fast on addWorkers before session.create when model & all fallbacks exhausted
    const cr0 = host.calls.create.length;
    const ff = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w3', brief: 'Should fail fast before creating session here.', model: 'go/flash', read_only: true }, { sessionID: 'coord-b' }));
    assert.equal(ff.ok, false);
    assert.match(ff.reason, /exhausted/i);
    assert.equal(host.calls.create.length, cr0);

    // switchModel clears breaker & pauseReason and auto-revives paused billing_exhausted worker
    await host.invokeCommand('swarm', 'model w1 go/flash', { sessionID: 'coord-b' });
    const stSw = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-b' }));
    assert.equal(stSw.workers.find((w) => w.name === 'w1').pauseReason, undefined);
    assert.equal(stSw.workers.find((w) => w.name === 'w1').state, 'working', 'switchModel auto-revives billing_exhausted worker');

    // Coordinator execution.failed (non-billing) pauses swarm & interrupts working w1
    const int0 = host.calls.interrupt.length;
    host.emit('session.execution.failed', { sessionID: 'coord-b', error: { type: 'provider.internal', status: 500, message: 'coord crash' } });
    await host.flushMicrotasks();
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-b' })).swarm.status, 'paused');
    assert.ok(host.calls.interrupt.slice(int0).some((i) => i.sessionID === w1.sessionId));

    // resume --extend clears breaker & restarts swarm
    await host.invokeCommand('swarm', 'resume --extend', { sessionID: 'coord-b' });
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-b' })).swarm.status, 'active');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('P0-7: same-provider retry clamps invalid variant against model.list variants and worktree git disables terminal prompts', async () => {
  const wtSrc = fs.readFileSync(path.join(ROOT, 'src', 'worktree.ts'), 'utf8');
  assert.match(wtSrc, /GIT_TERMINAL_PROMPT:\s*"0"/);
  assert.match(wtSrc, /GCM_INTERACTIVE:\s*"never"/);
  assert.match(wtSrc, /stdio:\s*\["ignore",\s*"pipe",\s*"pipe"\]/);

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p0-vc-data-');
  const repoDir = makeTempDir('us-p0-vc-repo-');
  const host = createMockV2Host({
    models: [
      { id: 'm1', providerID: 'p1', variants: [{ id: 'low' }, { id: 'max' }] },
      { id: 'm2', providerID: 'p1', variants: [{ id: 'low' }, { id: 'medium' }] },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir, fallback_models: ['p1/m2'] } }));
    host.seedSession({ id: 'coord-v', directory: repoDir });
    await host.invokeCommand('swarm', 'variant clamp test', { sessionID: 'coord-v' });
    const w = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w1', brief: 'Test same-provider variant clamp on hop.', model: 'p1/m1:max' }, { sessionID: 'coord-v' })).workers[0];
    const ev = { sessionID: w.sessionId, model: { providerID: 'p1', id: 'm1', variant: 'max' }, error: { type: 'provider.model-budget-limit', status: 429, message: 'model limit' }, decision: { retry: false } };
    await host.runRetryHook(ev);
    assert.deepEqual(ev.decision, { retry: true, delay: 250 });
    assert.deepEqual(host.calls.switchModel[host.calls.switchModel.length - 1].model, { providerID: 'p1', id: 'm2', variant: 'medium' });

    // Exhaust p1/m2 with 0 runnable models left -> auto-pauses swarm
    host.emit('session.execution.failed', { sessionID: w.sessionId, model: { providerID: 'p1', id: 'm2' }, error: { type: 'provider.quota', status: 402, message: 'empty' } });
    await host.flushMicrotasks();
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-v' })).swarm.status, 'paused');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(dataDir);
    rmTempDir(repoDir);
  }
});

test('P0-8: kill all --force, ctx.agent fallback, session.deleted clears stop note, coord billing failover + breaker TTL expiry', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p0-x-data-');
  const repo = createTempGitRepo({ 'src/k.txt': 'k\n' });
  const host = createMockV2Host({
    models: [
      { id: 'c0', providerID: 'p0', variants: [{ id: 'high' }] },
      { id: 'c1', providerID: 'p1' },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, fallback_models: ['p1/c1'] } }));
    host.seedSession({ id: 'coord-x', directory: repo.dir });
    await host.invokeCommand('swarm', 'extra checks', { sessionID: 'coord-x' });

    // ctx.agent fallback when no context hook has fired yet
    const w = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wk', brief: 'Worktree worker for kill all --force check.', workspace: 'worktree', leases: ['src/k.txt'] }, { sessionID: 'coord-x', agent: 'tool-agent' })).workers[0];
    assert.equal(w.agent, 'tool-agent');
    fs.writeFileSync(path.join(w.worktreePath, 'src/k.txt'), 'dirty\n', 'utf8');
    const wtPath = w.worktreePath;

    // kill all --force removes dirty/unmerged worktree and reports killed
    await host.invokeCommand('swarm', 'kill all --force', { sessionID: 'coord-x' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Killed 1 worker\(s\): wk/);
    assert.equal(fs.existsSync(wtPath), false);

    // Coordinator billing failover hops p0/c0 -> p1/c1 and wakes coord-x; next failure exhausts and pauses swarm without waking
    await host.runContextHook({ sessionID: 'coord-x', model: { providerID: 'p0', id: 'c0' }, system: [], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    const cSw0 = host.calls.switchModel.filter((c) => c.sessionID === 'coord-x').length;
    host.emit('session.execution.failed', { sessionID: 'coord-x', model: { providerID: 'p0', id: 'c0' }, error: { type: 'provider.go-access', status: 403, message: 'ended' } });
    await host.flushMicrotasks();
    const cSw = host.calls.switchModel.filter((c) => c.sessionID === 'coord-x');
    assert.equal(cSw.length, cSw0 + 1);
    assert.deepEqual(cSw[cSw.length - 1].model, { providerID: 'p1', id: 'c1' });

    const cSyn0 = host.calls.synthetic.filter((c) => c.sessionID === 'coord-x').length;
    host.emit('session.execution.failed', { sessionID: 'coord-x', model: { providerID: 'p1', id: 'c1' }, error: { type: 'provider.quota', status: 402, message: 'empty' } });
    await host.flushMicrotasks();
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-x' })).swarm.status, 'paused');
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-x').length, cSyn0, 'exhausted coordinator must not be re-woken');

    // session.deleted clears stoppedCoords so a deleted/reused sid gets no stale stop note
    await host.invokeCommand('swarm', 'stop', { sessionID: 'coord-x' });
    host.emit('session.deleted', { sessionID: 'coord-x' });
    await host.flushMicrotasks();
    const afterDel = { sessionID: 'coord-x', system: [], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'new' }] }] };
    await host.runContextHook(afterDel);
    assert.equal(afterDel.messages[0].content.length, 1);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }

  // Breaker TTL expiry (15m hard_billing) via createRuntime fake clock
  const dir = makeTempDir('us-p0-ttl-');
  const store = openStore(path.join(dir, DB_FILENAME), { dataDir: dir });
  let clock = 5_000_000, created = 0;
  const bindings = new Map();
  const rt = createRuntime({
    store,
    config: { ...defaultConfig(), data_dir: dir, fallback_models: [] },
    now: () => clock,
    getCtx: () => ({ session: { create: async () => ({ id: `s_${++created}` }), synthetic: async () => {}, interrupt: async () => {} } }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  try {
    rt.startSwarm({ coordinatorSessionId: 'ct', repoRoot: dir, title: 'ttl' });
    const a1 = await rt.addWorkers('ct', { name: 'w1', brief: 'First worker brief exceeding forty characters here.', model: 'go/m1' });
    assert.equal(a1.ok, true);
    await rt.onEvent('session.execution.failed', { sessionID: a1.workers[0].sessionId, model: { providerID: 'go', id: 'm1' }, error: { type: 'provider.go-access', status: 403, message: 'ended' } });
    await rt.resume(a1.workers[0].swarmId);
    const blocked = await rt.addWorkers('ct', { name: 'w2', brief: 'Blocked during 15m TTL window on go provider.', model: 'go/m2' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /exhausted/i);
    clock += 15 * 60_000 + 1;
    const allowed = await rt.addWorkers('ct', { name: 'w2', brief: 'Allowed after 15m TTL window expires on go.', model: 'go/m2' });
    assert.equal(allowed.ok, true);
  } finally {
    rt.dispose();
    store.forceClose();
    rmTempDir(dir);
  }
});
