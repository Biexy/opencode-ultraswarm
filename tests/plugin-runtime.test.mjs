import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import plugin, { setup } from '../src/index.ts';
import { getRegistry, DB_FILENAME } from '../src/registry.ts';
import { probeModels } from '../src/tools.ts';
import { defaultConfig } from '../src/config.ts';
import { WORKER_CHARTER } from '../src/charter.ts';
import { EPHEMERAL_META_KEY, TOOL_NAMES } from '../src/types.ts';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';
import { createTempGitRepo } from './helpers/git-fixture.mjs';

function parseCompactToolResult(res, label) {
  assert.equal(typeof res, 'object', `${label}: tool must return V2ToolResult object`);
  assert.equal(typeof res.content, 'string', `${label}: tool result.content must be string`);
  assert.equal(res.content.includes('\n  '), false, `${label}: tool output must be compact JSON (no pretty-print)`);
  return JSON.parse(res.content);
}

test('plugin exports, reduced/TUI no-op, tool schemas/wire budgets, zero agent.transform/permissions/session.error', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p1-data-');
  const repoDir = makeTempDir('us-p1-repo-');
  const host = createMockV2Host();
  const disposers = [];
  try {
    assert.equal(plugin.id, 'opencode-ultraswarm');
    assert.equal(plugin.setup, setup);

    // Reduced / TUI / missing domain hosts are silent no-ops
    const dReduced = await setup(host.makeContext({ reduced: true, options: { data_dir: dataDir } }));
    const dNoSess = await setup(host.makeContext({ omitSession: true, options: { data_dir: dataDir } }));
    const dNoTool = await setup(host.makeContext({ omitTool: true, options: { data_dir: dataDir } }));
    await dReduced(); await dNoSess(); await dNoTool();
    assert.equal(host.tools.size, 0);
    assert.equal(host.calls.subscribe.length, 0);

    // 3x setup() across distinct dirs -> 1 active event-pump owner, 0 DB, 0 watchdog, owner promotion on dispose
    const dir2 = path.join(repoDir, 'wt2');
    const dir3 = path.join(repoDir, 'wt3');
    fs.mkdirSync(dir2, { recursive: true });
    fs.mkdirSync(dir3, { recursive: true });

    disposers.push(await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } })));
    disposers.push(await setup(host.makeContext({ directory: dir2, options: { data_dir: dataDir } })));
    disposers.push(await setup(host.makeContext({ directory: dir3, options: { data_dir: dataDir } })));

    const reg = getRegistry();
    assert.equal(host.calls.agentTransform, 0);
    assert.equal(host.calls.permissionUpdateCalls, 0);
    assert.equal(host.activeSubscriberCount(), 1, 'must keep exactly 1 active event-pump owner across multi-setup');
    assert.equal(reg.hasWatchdog, false, '0 watchdog timers when idle');
    assert.equal(fs.existsSync(path.join(dataDir, DB_FILENAME)), false, '0 SQLite file created while idle');

    // Subscriptions omit session.error and include session.step.ended
    const subTypes = host.calls.subscribe[0].types;
    assert.ok(subTypes.includes('session.step.ended'));
    assert.equal(subTypes.includes('session.error'), false);

    // Disposing owner (slot 1) promotes next live instance to keep 1 active subscriber
    const firstOwner = reg.pumpOwnerId;
    await disposers.shift()();
    assert.notEqual(reg.pumpOwnerId, firstOwner);
    assert.equal(host.activeSubscriberCount(), 1);

    // 4 tools with codemode: false, plain JSON Schema, within wire-token budgets
    assert.equal(host.tools.size, 4);
    const tokOf = (name) => {
      const t = host.tools.get(name);
      assert.ok(t, `missing tool ${name}`);
      assert.equal(t.options?.codemode, false, `${name} must disable codemode`);
      assert.equal(t.input?.type, 'object', `${name} must use plain JSON Schema`);
      assert.equal(t.input?.additionalProperties, false, `${name} must forbid unknown properties`);
      return Math.ceil(JSON.stringify({ name: t.name, description: t.description, input: t.input }).length / 4);
    };
    const coordTok = TOOL_NAMES.reduce((s, n) => s + tokOf(n), 0);
    const workerTok = ['board_post', 'board_read', 'swarm_wait'].reduce((s, n) => s + tokOf(n), 0);
    assert.ok(coordTok <= 1050, `coord wire tokens ${coordTok} > 1050`);
    assert.ok(workerTok <= 550, `worker wire tokens ${workerTok} > 550`);

    // Solo session: all 4 tools stripped, 0 bytes added to system
    host.seedSession({ id: 'solo-1', directory: dir2 });
    const ev = { sessionID: 'solo-1', system: [{ type: 'text', text: 'base' }], tools: { swarm: {}, board_post: {}, board_read: {}, swarm_wait: {}, bash: {} } };
    await host.runContextHook(ev);
    assert.deepEqual(Object.keys(ev.tools), ['bash']);
    assert.equal(ev.system.length, 1);

    // /swarm help emits synthetic({ resume: false }) -> 0 LLM turns
    await host.invokeCommand('swarm', 'help', { sessionID: 'solo-1' });
    assert.equal(host.calls.synthetic.length, 1);
    assert.equal(host.calls.synthetic[0].resume, false);
  } finally {
    for (const d of disposers) await d();
    host.closeAllSubscribers();
    assert.equal(host.activeSubscriberCount(), 0);
    resetGlobalSymbols();
    rmTempDir(dataDir);
    rmTempDir(repoDir);
  }
});

test('plugin lifecycle: /swarm start, dry_run, sharding prefix, max_concurrent=3, sender spoof, execBusy dirtyWake, barriers, leases, compaction, hydration, stop', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p2-data-');
  const repoDir = makeTempDir('us-p2-repo-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src/a.txt'), 'a\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src/b.txt'), 'b\n', 'utf8');

  const host = createMockV2Host();
  const disposers = [];
  try {
    const pluginOpts = {
      data_dir: dataDir,
      tiers: { fast: 'opencode-go/deepseek-v4.1-flash', missing: 'opencode-go/nope' },
      fallback_models: ['opencode-go/deepseek-v4.1-pro'],
      budget: { max_minutes: 10, max_tokens: 100_000 },
    };
    disposers.push(await setup(host.makeContext({ directory: repoDir, options: pluginOpts })));
    // Second setup on same dataDir with same plugin options to verify hook dedup across multi-setup
    disposers.push(await setup(host.makeContext({ directory: repoDir, options: pluginOpts })));

    const reg = getRegistry();
    host.seedSession({ id: 'coord-1', directory: repoDir });

    // swarm models probes ctx.model.list() and flags invalid tier
    const mRes = parseCompactToolResult(await host.invokeTool('swarm', { action: 'models' }, { sessionID: 'coord-1' }), 'models');
    assert.equal(mRes.ok, true);
    assert.equal(mRes.available_count, 2);
    assert.deepEqual(mRes.invalid, ['opencode-go/nope']);

    // probeModels degrades on absent model domain and on hung promise timeout
    const noDom = await probeModels(createMockV2Host({ omitModelDomain: true }).makeContext(), defaultConfig());
    assert.equal(noDom.available_count, null);
    const hung = await probeModels(createMockV2Host({ modelListDelayMs: 200 }).makeContext(), defaultConfig(), null, 20);
    assert.equal(hung.available_count, null);

    // /swarm <task> activates swarm + watchdog and emits session.prompt({ resume: true, delivery: 'steer' })
    await host.invokeCommand('swarm', 'build parser', { sessionID: 'coord-1' });
    const startPrompt = host.calls.prompt[host.calls.prompt.length - 1];
    assert.equal(startPrompt.resume, true);
    assert.equal(startPrompt.delivery, 'steer');
    assert.equal(reg.hasWatchdog, true);

    // dry_run validates without spawning; rejects shared write leases across shards
    const dryOk = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'w', brief: 'Shared brief', tasks: ['s1', 's2'], dry_run: true }, { sessionID: 'coord-1' }), 'dryOk');
    assert.equal(dryOk.ok, true);
    assert.equal(dryOk.dryRun, true);
    assert.deepEqual(dryOk.names, ['w-1', 'w-2']);
    assert.equal(host.calls.create.length, 0);

    const dryConflict = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'w', brief: 'Shared brief', tasks: ['s1', 's2'], leases: ['src/a.txt'], dry_run: true }, { sessionID: 'coord-1' }), 'dryConflict');
    assert.equal(dryConflict.ok, false);
    assert.ok(dryConflict.conflicts.length >= 1);

    // n > 1 without tasks rejected unless homogeneous: true
    const noHomog = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'h', brief: 'do', n: 2 }, { sessionID: 'coord-1' }), 'noHomog');
    assert.equal(noHomog.ok, false);

    // Spawn 2 shards via tasks[] -> shared brief first, Linked-Sibling (0 parentID, metadata.ultraswarm stamped)
    const sharedBrief = 'Verify contract invariants.';
    const addShards = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'w', brief: sharedBrief, tasks: ['part-1', 'part-2'] }, { sessionID: 'coord-1' }), 'addShards');
    assert.equal(addShards.ok, true);
    assert.equal(addShards.workers.length, 2);
    const [w1, w2] = addShards.workers;
    assert.equal('parentID' in host.calls.create[0], false, 'Linked-Sibling workers must omit parentID');
    assert.equal('parentID' in host.calls.create[1], false, 'Linked-Sibling workers must omit parentID');
    assert.deepEqual(host.calls.create[0].metadata?.ultraswarm, { swarmId: w1.swarmId, coordinatorSessionId: 'coord-1', worker: 'w-1', role: 'worker' });
    assert.deepEqual(host.calls.create[1].metadata?.ultraswarm, { swarmId: w2.swarmId, coordinatorSessionId: 'coord-1', worker: 'w-2', role: 'worker' });
    assert.equal(path.resolve(host.calls.create[0].location?.directory || ''), path.resolve(repoDir), 'session.create must pass v2 location.directory (#91 #1)');
    const init1 = host.calls.synthetic.find((c) => c.sessionID === w1.sessionId);
    const init2 = host.calls.synthetic.find((c) => c.sessionID === w2.sessionId);
    assert.ok(init1.text.startsWith(sharedBrief) && init1.text.includes('part-1'));
    assert.ok(init2.text.startsWith(sharedBrief) && init2.text.includes('part-2'));
    assert.notEqual(init1.metadata?.[EPHEMERAL_META_KEY], true, 'durable turn-1 brief must not carry ultraswarmEphemeral (#91 #2)');
    assert.equal(init1.metadata?.ultraswarmInternal, true);

    // Spawn 3rd worker with lease on src/a.txt + read_leases on src/b.txt; 4th worker hits default max_concurrent=3
    const badReadDry = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'bad', brief: 'x', read_leases: ['../secret'], dry_run: true }, { sessionID: 'coord-1' }), 'badReadDry');
    assert.equal(badReadDry.ok, false, 'escaping read_leases must fail dry_run (#91 #3)');
    const badReadLive = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'bad', brief: 'x', read_leases: ['../secret'] }, { sessionID: 'coord-1' }), 'badReadLive');
    assert.equal(badReadLive.ok, false, 'escaping read_leases must fail live add without spawning (#91 #3)');
    assert.equal(host.calls.create.length, 2);

    const add3 = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'ed', brief: 'edit a', leases: ['src/a.txt'], read_leases: ['src/b.txt'] }, { sessionID: 'coord-1' }), 'add3');
    assert.equal(add3.ok, true);
    const ed = add3.workers[0];
    const add4 = parseCompactToolResult(await host.invokeTool('swarm', { action: 'add', name: 'extra', brief: 'too many' }, { sessionID: 'coord-1' }), 'add4');
    assert.equal(add4.ok, false);
    assert.match(add4.reason || add4.error || '', /max_concurrent/);

    // Worker cannot invoke coordinator-only `swarm` tool or spoof `sender` or start nested `/swarm`
    const wSwarm = await host.invokeTool('swarm', { action: 'status' }, { sessionID: w1.sessionId });
    assert.equal(wSwarm.metadata?.error, true);
    const spoof = await host.invokeTool('board_post', { text: 'hi', sender: 'coordinator' }, { sessionID: w1.sessionId });
    assert.equal(spoof.metadata?.error, true);
    const nestedBefore = host.calls.synthetic.length;
    await host.invokeCommand('swarm', 'nested task', { sessionID: w1.sessionId });
    assert.equal(host.calls.synthetic[nestedBefore].resume, false);
    assert.match(host.calls.synthetic[nestedBefore].text, /nested/i);

    // Worker context hook hides `swarm`, appends idempotent WORKER_CHARTER across multi-setup, and upserts ephemeral delta (#87)
    const wCtxEv = {
      sessionID: w1.sessionId,
      system: [{ type: 'text', text: 'base' }],
      tools: { swarm: {}, board_post: {}, board_read: {}, swarm_wait: {} },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'old-turn' }], reasoning_content: 'keep-r' },
        { role: 'user', content: [{ type: 'text', text: 'cur' }, { type: 'text', text: 'bb', metadata: { bigboyEphemeral: true } }, { type: 'text', text: 'stale', metadata: { [EPHEMERAL_META_KEY]: true } }] },
      ],
    };
    await host.runContextHook(wCtxEv);
    await host.runContextHook(wCtxEv);
    assert.equal('swarm' in wCtxEv.tools, false);
    assert.deepEqual(Object.keys(wCtxEv.tools).sort(), ['board_post', 'board_read', 'swarm_wait']);
    assert.equal(wCtxEv.system.filter((s) => s.text === WORKER_CHARTER).length, 1);
    assert.equal(wCtxEv.messages[1].content.filter((p) => p.metadata?.[EPHEMERAL_META_KEY] === true).length, 1, 'must replace prior ultraswarmEphemeral part');
    assert.ok(wCtxEv.messages[1].content.some((p) => p.metadata?.bigboyEphemeral === true), 'must preserve bigboyEphemeral');
    assert.equal(wCtxEv.messages[0].content.length, 1, 'must leave earlier messages untouched');
    assert.equal(wCtxEv.messages[0].reasoning_content, 'keep-r');

    // session.moved on inherit worker must keep worktreePath: null (#87)
    host.emit('session.moved', { sessionID: w1.sessionId, directory: path.join(repoDir, 'other') });
    await host.flushMicrotasks();
    assert.equal(reg.sessions.get(w1.sessionId)?.worktreePath, null);

    // Lease enforcement on execute.before (including apply_patch header and hyphenated tool names #91 #4)
    await host.runToolBefore({ tool: 'write', sessionID: ed.sessionId, input: { filePath: 'src/a.txt' } });
    await assert.rejects(() => host.runToolBefore({ tool: 'write', sessionID: ed.sessionId, input: { filePath: 'src/b.txt' } }));
    await assert.rejects(() => host.runToolBefore({ tool: 'apply_patch', sessionID: ed.sessionId, input: { patchText: '*** Update File: src/b.txt\n' } }));
    await assert.rejects(() => host.runToolBefore({ tool: 'apply-patch', sessionID: ed.sessionId, input: { patchText: '*** Update File: src/b.txt\n' } }));
    await assert.rejects(() => host.runToolBefore({ tool: 'multi-edit', sessionID: ed.sessionId, input: { filePath: 'src/b.txt' } }));

    // Mid-turn execBusy dirtyWake coalescing on w1
    host.emit('session.execution.started', { sessionID: w1.sessionId });
    await host.flushMicrotasks();
    const headNow = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-1' }), 'status').head;
    const wait1 = parseCompactToolResult(await host.invokeTool('swarm_wait', { since: headNow }, { sessionID: w1.sessionId }), 'wait1');
    assert.equal(wait1.parked, true);

    const w1WakeBefore = host.calls.synthetic.filter((c) => c.sessionID === w1.sessionId).length;
    await host.invokeTool('board_post', { text: '@w-1 first-msg' }, { sessionID: 'coord-1' });
    await host.invokeTool('board_post', { text: '@w-1 second-msg' }, { sessionID: 'coord-1' });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === w1.sessionId).length, w1WakeBefore, 'must NOT wake worker mid-turn while execBusy');

    host.emit('session.execution.succeeded', { sessionID: w1.sessionId });
    await host.flushMicrotasks();
    const w1WakesAfter = host.calls.synthetic.filter((c) => c.sessionID === w1.sessionId);
    assert.equal(w1WakesAfter.length, w1WakeBefore + 1, 'must coalesce into 1 wakeup on terminal execution event');
    assert.ok(w1WakesAfter[w1WakesAfter.length - 1].text.includes('first-msg'));
    assert.ok(w1WakesAfter[w1WakesAfter.length - 1].text.includes('second-msg'));

    // Coordinator wait_for barrier: no premature wake on first done; wakes once on second done
    const stBeforeBar = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-1' }), 'stBar');
    const cWait = parseCompactToolResult(await host.invokeTool('swarm_wait', { since: stBeforeBar.head, wait_for: ['w-1', 'w-2'] }, { sessionID: 'coord-1' }), 'cWait');
    assert.equal(cWait.parked, true);
    const cWakeBefore = host.calls.synthetic.filter((c) => c.sessionID === 'coord-1').length;

    await host.invokeTool('board_post', { text: '@coordinator [done] w1 complete' }, { sessionID: w1.sessionId });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-1').length, cWakeBefore, 'must not prematurely wake coordinator before barrier finishes');

    await host.invokeTool('board_post', { text: '@coordinator [done] w2 complete' }, { sessionID: w2.sessionId });
    const cWakes = host.calls.synthetic.filter((c) => c.sessionID === 'coord-1');
    assert.equal(cWakes.length, cWakeBefore + 1);
    assert.ok(cWakes[cWakes.length - 1].text.includes('"barrier_met":true'));

    // Immediate barrier_met when targets already posted [done]
    const immMet = parseCompactToolResult(await host.invokeTool('swarm_wait', { since: stBeforeBar.head, wait_for: ['w-1', 'w-2'] }, { sessionID: 'coord-1' }), 'immMet');
    assert.equal(immMet.parked, false);
    assert.equal(immMet.barrier_met, true);

    // Context hook never pushes synthetic user message after trailing assistant; compaction strips ultraswarmEphemeral shells
    const asstTailEv = { sessionID: w1.sessionId, system: [], tools: {}, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'asst-reply' }] }] };
    await host.runContextHook(asstTailEv);
    assert.equal(asstTailEv.messages.length, 1, 'context hook must not push role:user after trailing assistant');
    const asstCompEv = {
      sessionID: w1.sessionId,
      system: asstTailEv.system,
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'asst-reply' }] },
        { role: 'user', content: [{ type: 'text', text: '<!--usw:delta-->\n[SWARM]', metadata: { [EPHEMERAL_META_KEY]: true } }], metadata: { [EPHEMERAL_META_KEY]: true } },
      ],
    };
    await host.runCompactionHook(asstCompEv);
    assert.equal(asstCompEv.messages.length, 1, 'compaction must splice empty ultraswarmEphemeral user shell');

    const origSystem = [{ type: 'text', text: 'sys' }];
    const origResult = { summary: 'keep' };
    const compEv = {
      sessionID: w1.sessionId,
      system: origSystem,
      result: origResult,
      messages: [
        { role: 'user', content: [{ type: 'text', text: init1.text }], metadata: init1.metadata },
        { role: 'user', content: [{ type: 'text', text: 'drop', metadata: { [EPHEMERAL_META_KEY]: true } }, { type: 'text', text: 'keep-bb', metadata: { bigboyEphemeral: true } }, { type: 'text', text: 'keep-plain' }] },
        { role: 'user', content: [{ type: 'text', text: 'drop-msg', metadata: { [EPHEMERAL_META_KEY]: true } }], metadata: { [EPHEMERAL_META_KEY]: true } },
        { role: 'user', content: [{ type: 'text', text: 'keep-bb-msg' }], metadata: { bigboyEphemeral: true } },
      ],
    };
    await host.runCompactionHook(compEv);
    assert.equal(compEv.messages.length, 3);
    assert.ok(compEv.messages[0].content[0].text.startsWith(sharedBrief), 'durable turn-1 brief must survive compaction');
    assert.equal(compEv.messages[1].content.length, 2);
    assert.ok(compEv.messages[1].content.some((p) => p.text === 'keep-bb'));
    assert.strictEqual(compEv.system, origSystem);
    assert.strictEqual(compEv.result, origResult);

    // Duplicate eventID on session.step.ended counted only once
    host.emit('session.step.ended', { eventID: 'dup-1', sessionID: w1.sessionId, tokens: { input: 3000, output: 2000 } });
    host.emit('session.step.ended', { eventID: 'dup-1', sessionID: w1.sessionId, tokens: { input: 3000, output: 2000 } });
    await host.flushMicrotasks();
    const stTok = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-1' }), 'stTok');
    assert.equal(stTok.swarm.tokensUsed, 5000);

    // Coordinator interrupt: reason='shutdown' does NOT cascade; normal interrupt DOES cascade
    const intBefore = host.calls.interrupt.length;
    host.emit('session.execution.interrupted', { sessionID: 'coord-1', reason: 'shutdown' });
    await host.flushMicrotasks();
    assert.equal(host.calls.interrupt.length, intBefore);

    host.emit('session.execution.interrupted', { sessionID: 'coord-1', reason: 'user' });
    await host.flushMicrotasks();
    assert.ok(host.calls.interrupt.some((c) => c.sessionID === ed.sessionId && c.resume === false));
    // v0.4.1: non-shutdown coordinator interrupt pauses active swarm with pauseReason='interrupted'; resume before testing active hydration
    const stInt = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-1' }), 'stInt');
    assert.equal(stInt.swarm.status, 'paused');
    assert.equal(stInt.swarm.pauseReason, 'interrupted');
    await host.invokeCommand('swarm', 'resume', { sessionID: 'coord-1' });

    // Lazy SQLite hydration across full reload
    for (const d of disposers.splice(0)) await d();
    resetGlobalSymbols();
    disposers.push(await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } })));
    assert.equal(getRegistry().hasWatchdog, true, 'hydrated active swarm restarts watchdog');
    const stReload = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-1' }), 'stReload');
    assert.equal(stReload.ok, true);
    assert.equal(stReload.workers.length, 3);

    // /swarm stop interrupts coordinator & workers and preserves inherit child sessions (no session.remove)
    const intStop0 = host.calls.interrupt.length;
    await host.invokeCommand('swarm', 'stop', { sessionID: 'coord-1' });
    const intStopIds = host.calls.interrupt.slice(intStop0).map((c) => c.sessionID);
    assert.ok(intStopIds.includes('coord-1'));
    assert.ok(intStopIds.includes(w1.sessionId));
    assert.ok(intStopIds.includes(w2.sessionId));
    assert.ok(intStopIds.includes(ed.sessionId));
    assert.equal(host.calls.remove.includes(w1.sessionId), false);
    assert.equal(host.calls.remove.includes(w2.sessionId), false);
    assert.equal(host.calls.remove.includes(ed.sessionId), false);
    assert.equal(getRegistry().hasWatchdog, false);
  } finally {
    for (const d of disposers) await d();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(dataDir);
    rmTempDir(repoDir);
  }
});

test('plugin runtime: worktree session.move fallback, read_only, budget 80%/100% auto-pause + resume --extend, 1-hop quota fallback, barrier_broken on delete, orphan sweep & omitMove fail-closed', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-p3-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n' });
  const host = createMockV2Host({ ignoreLocationOnCreate: true });
  let dispose;
  try {
    dispose = await setup(host.makeContext({
      directory: repo.dir,
      options: {
        data_dir: dataDir,
        fallback_models: ['opencode-go/deepseek-v4.1-pro'],
        budget: { max_minutes: 10, max_tokens: 10_000 },
      },
    }));
    host.seedSession({ id: 'coord-2', directory: repo.dir });
    await host.invokeCommand('swarm', 'worktree test', { sessionID: 'coord-2' });

    // Worktree writer without leases[] is rejected on both dry_run and live (#91 #3)
    const wtNoLeaseDry = parseCompactToolResult(await host.invokeTool('swarm', {
      action: 'add', name: 'wt0', brief: 'no lease', workspace: 'worktree', dry_run: true,
    }, { sessionID: 'coord-2' }), 'wtNoLeaseDry');
    assert.equal(wtNoLeaseDry.ok, false);
    const wtNoLeaseLive = parseCompactToolResult(await host.invokeTool('swarm', {
      action: 'add', name: 'wt0', brief: 'no lease', workspace: 'worktree',
    }, { sessionID: 'coord-2' }), 'wtNoLeaseLive');
    assert.equal(wtNoLeaseLive.ok, false);
    assert.equal(host.calls.create.length, 0);

    // Worktree spawn with ignoreLocationOnCreate triggers session.move fallback, passes location+model, & mentions node_modules
    const addWt = parseCompactToolResult(await host.invokeTool('swarm', {
      action: 'add', name: 'wt1', brief: 'work in tree', workspace: 'worktree', leases: ['src/a.txt'],
      model: 'opencode-go/deepseek-v4.1-flash',
    }, { sessionID: 'coord-2' }), 'addWt');
    assert.equal(addWt.ok, true);
    const wt1 = addWt.workers[0];
    assert.equal(path.resolve(host.calls.create[0].location?.directory || ''), path.resolve(wt1.worktreePath));
    assert.equal(host.calls.create[0].model?.id, 'deepseek-v4.1-flash');
    assert.ok(host.calls.move.some((m) => m.sessionID === wt1.sessionId && path.resolve(m.directory) === path.resolve(wt1.worktreePath)));
    const wtInit = host.calls.synthetic.find((c) => c.sessionID === wt1.sessionId);
    assert.ok(wtInit.text.includes('node_modules'));

    // Write-conflicting read_leases rejected on dry_run and live (#91 #3)
    const conflictRead = parseCompactToolResult(await host.invokeTool('swarm', {
      action: 'add', name: 'rc1', brief: 'read a', read_leases: ['src/a.txt'], dry_run: true,
    }, { sessionID: 'coord-2' }), 'conflictRead');
    assert.equal(conflictRead.ok, false);

    // read_only worker cannot write even leased path
    const addRo = parseCompactToolResult(await host.invokeTool('swarm', {
      action: 'add', name: 'ro1', brief: 'inspect only', read_only: true, leases: ['src/b.txt'],
    }, { sessionID: 'coord-2' }), 'addRo');
    assert.equal(addRo.ok, true);
    const ro1 = addRo.workers[0];
    await assert.rejects(() => host.runToolBefore({ tool: 'write', sessionID: ro1.sessionId, input: { filePath: 'src/b.txt' } }), /read-only/i);

    // 80% warn then 100% auto-pause (does NOT delete unmerged worktree)
    host.emit('session.step.ended', { eventID: 'b1', sessionID: wt1.sessionId, tokens: { total: 8_000 } });
    await host.flushMicrotasks();
    const st80 = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-2' }), 'st80');
    assert.equal(st80.swarm.status, 'active');
    assert.equal(st80.swarm.budgetWarned, true);

    host.emit('session.step.ended', { eventID: 'b2', sessionID: wt1.sessionId, tokens: { total: 2_500 } });
    await host.flushMicrotasks();
    const st100 = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-2' }), 'st100');
    assert.equal(st100.swarm.status, 'paused');
    assert.equal(fs.existsSync(wt1.worktreePath), true, 'auto-pause must never delete unmerged worktree');
    // blk() force-woke coord-2 on budget pause; complete its turn before subsequent barrier wake test
    host.emit('session.execution.succeeded', { sessionID: 'coord-2' });
    await host.flushMicrotasks();

    // /swarm resume --extend restores active & extends maxTokens
    await host.invokeCommand('swarm', 'resume --extend', { sessionID: 'coord-2' });
    const stResumed = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-2' }), 'stResumed');
    assert.equal(stResumed.swarm.status, 'active');
    assert.equal(stResumed.swarm.maxTokens, 20_000);

    // 1-hop fallback_models on terminal 429; 2nd 429 stops worker & breaks barrier
    const swBefore = host.calls.switchModel.filter((c) => c.sessionID === wt1.sessionId).length;
    host.emit('session.execution.failed', { sessionID: wt1.sessionId, error: { message: 'HTTP 429 rate limit exceeded' } });
    await host.flushMicrotasks();
    const swAfter = host.calls.switchModel.filter((c) => c.sessionID === wt1.sessionId);
    assert.equal(swAfter.length, swBefore + 1);
    assert.equal(swAfter[swAfter.length - 1].model.id, 'deepseek-v4.1-pro');

    // Coordinator waits on wt1 + ro1; ro1 deleted without [done] -> barrier_broken
    const stBar = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-2' }), 'stBar');
    const waitRes = parseCompactToolResult(await host.invokeTool('swarm_wait', { since: stBar.head, wait_for: ['wt1', 'ro1'] }, { sessionID: 'coord-2' }), 'waitRes');
    assert.equal(waitRes.parked, true);
    const cWake0 = host.calls.synthetic.filter((c) => c.sessionID === 'coord-2').length;

    host.emit('session.deleted', { sessionID: ro1.sessionId });
    await host.flushMicrotasks();
    const cWakes = host.calls.synthetic.filter((c) => c.sessionID === 'coord-2');
    assert.equal(cWakes.length, cWake0 + 1);
    assert.ok(cWakes[cWakes.length - 1].text.includes('"barrier_broken":true'));
    assert.ok(cWakes[cWakes.length - 1].text.includes('ro1'));

    // Second 429 quota exhausted on wt1 does NOT hop again; pauses worker (billing_exhausted) & preserves worktree
    const swBefore2 = host.calls.switchModel.filter((c) => c.sessionID === wt1.sessionId).length;
    host.emit('session.execution.failed', { sessionID: wt1.sessionId, error: { message: '429 quota exhausted' } });
    await host.flushMicrotasks();
    assert.equal(host.calls.switchModel.filter((c) => c.sessionID === wt1.sessionId).length, swBefore2);
    const stEnd = parseCompactToolResult(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-2' }), 'stEnd');
    assert.equal(stEnd.workers.find((w) => w.name === 'wt1').state, 'paused');
    assert.equal(stEnd.workers.find((w) => w.name === 'wt1').pauseReason, 'billing_exhausted');

    // Coordinator /swarm ui start & stop (headless writes tokenized URL to ui-url.txt)
    await host.invokeCommand('swarm', 'ui', { sessionID: 'coord-2' });
    const uiMsg = host.calls.synthetic[host.calls.synthetic.length - 1];
    assert.equal(uiMsg.resume, false);
    assert.match(uiMsg.text, /http:\/\/127\.0\.0\.1:\d+\//);
    assert.equal(uiMsg.text.includes('#token='), false, 'headless synthetic must not contain raw #token=');
    assert.match(uiMsg.text, /ui-url\.txt/);
    const uiUrlFile = path.join(dataDir, 'ui-url.txt');
    assert.match(fs.readFileSync(uiUrlFile, 'utf8').trim(), /^http:\/\/127\.0\.0\.1:\d+\/#token=\S+$/);
    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'coord-2' });
    assert.equal(fs.existsSync(uiUrlFile), false, 'ui-url.txt must be removed on /swarm ui stop');

    // /swarm stop preserves unmerged worktree and lists it
    await host.invokeCommand('swarm', 'stop', { sessionID: 'coord-2' });
    const stopMsg = host.calls.synthetic[host.calls.synthetic.length - 1];
    assert.match(stopMsg.text, /Unmerged worktrees/i);
    assert.equal(fs.existsSync(wt1.worktreePath), true);

    // Startup hydrate sweeps orphan worktree for stopped swarm (#91 #4)
    await dispose(); dispose = undefined;
    resetGlobalSymbols();
    const hostNoMove = createMockV2Host({ ignoreLocationOnCreate: true, omitMove: true });
    dispose = await setup(hostNoMove.makeContext({ directory: repo.dir, options: { data_dir: dataDir } }));
    const deadline = Date.now() + 8000;
    while (fs.existsSync(wt1.worktreePath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(fs.existsSync(wt1.worktreePath), false, 'hydrate must sweep orphan worktree of stopped swarm');

    // ignoreLocationOnCreate + omitMove fails closed and rolls back child session + worktree (#91 #1)
    hostNoMove.seedSession({ id: 'coord-3', directory: repo.dir });
    await hostNoMove.invokeCommand('swarm', 'fail closed wt', { sessionID: 'coord-3' });
    const blockedWt = parseCompactToolResult(await hostNoMove.invokeTool('swarm', {
      action: 'add', name: 'wtbad', brief: 'must rollback', workspace: 'worktree', leases: ['src/a.txt'],
    }, { sessionID: 'coord-3' }), 'blockedWt');
    assert.equal(blockedWt.ok, false);
    assert.match(blockedWt.reason || blockedWt.error || '', /session\.move/);
    assert.equal(hostNoMove.calls.remove.length, 1, 'must roll back created child session');
    const wtRoot = path.join(dataDir, 'worktrees');
    assert.equal(fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot).length : 0, 0, 'must roll back created worktree dir');
    hostNoMove.closeAllSubscribers();
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});
