import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setup } from '../src/index.ts';
import { createRuntime } from '../src/runtime.ts';
import { openStore } from '../src/store.ts';
import { defaultConfig } from '../src/config.ts';
import { getRegistry } from '../src/registry.ts';
import { COORDINATOR_ACTIVATION_HINT, COORDINATOR_CHARTER, isSwarmTaggedPart } from '../src/charter.ts';
import { EPHEMERAL_META_KEY } from '../src/types.ts';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';

function parseRes(res, label) {
  assert.equal(typeof res?.content, 'string', `${label}: missing content`);
  return JSON.parse(res.content);
}

function readFirstSseSnapshot(url) {
  const parsed = new URL(url);
  const token = decodeURIComponent(parsed.hash.replace(/^#token=/, ''));
  const port = Number(parsed.port);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/events',
      agent: false,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        authorization: `Bearer ${token}`,
      },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error('SSE snapshot timeout'));
      }, 3000);
      res.on('data', (chunk) => {
        buf += chunk;
        const m = /event: snapshot\ndata: (.+)\n/.exec(buf);
        if (m) {
          clearTimeout(timer);
          req.destroy();
          resolve(JSON.parse(m[1]));
        }
      });
      res.on('error', () => {});
    });
    req.on('error', (err) => {
      if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') reject(err);
    });
    req.end();
  });
}

test('v0.2.0: coordinator charter lifecycle (active/paused/solo/stop/compaction), bigboy-leash both-order hooks, and started/already active', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v02-c-data-');
  const repoDir = makeTempDir('us-v02-c-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'coord-a', directory: repoDir });
    host.seedSession({ id: 'solo-a', directory: repoDir });

    // Solo session gets 0 B added to system and 0 mutation
    const soloSys = [{ type: 'text', text: 'base' }];
    await host.runContextHook({ sessionID: 'solo-a', system: soloSys, tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    assert.equal(soloSys.length, 1);

    // First /swarm emits "(started)" + trimmed hint via session.prompt (steer); second emits "(already active)"
    await host.invokeCommand('swarm', 'build thing', { sessionID: 'coord-a' });
    const m1 = host.calls.prompt[host.calls.prompt.length - 1];
    assert.ok(m1.text.includes(COORDINATOR_ACTIVATION_HINT));
    assert.ok(m1.text.includes('(started)'));
    assert.equal(m1.delivery, 'steer');
    await host.invokeCommand('swarm', 'build thing again', { sessionID: 'coord-a' });
    const m2 = host.calls.prompt[host.calls.prompt.length - 1];
    assert.ok(m2.text.includes('(already active)'));

    // Active coordinator gets idempotent COORDINATOR_CHARTER on reused ev.system
    const sharedSys = [{ type: 'text', text: 'base' }];
    await host.runContextHook({ sessionID: 'coord-a', system: sharedSys, tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] });
    await host.runContextHook({ sessionID: 'coord-a', system: sharedSys, tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'go2' }] }] });
    assert.equal(sharedSys.filter((s) => s.text === COORDINATOR_CHARTER).length, 1);

    // Paused coordinator retains COORDINATOR_CHARTER
    await host.invokeCommand('swarm', 'pause', { sessionID: 'coord-a' });
    await host.runContextHook({ sessionID: 'coord-a', system: sharedSys, tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'paused' }] }] });
    assert.equal(sharedSys.filter((s) => s.text === COORDINATOR_CHARTER).length, 1);
    await host.invokeCommand('swarm', 'resume', { sessionID: 'coord-a' });

    // Compaction preserves COORDINATOR_CHARTER, triggers one-shot Post-compaction pointer, and obeys both-order bigboy-leash rules
    const bbLast = { role: 'user', content: [{ type: 'text', text: 'bb-note' }], metadata: { bigboyEphemeral: true } };
    const ctxEv = { sessionID: 'coord-a', system: sharedSys, tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'u1' }] }, bbLast] };
    await host.runContextHook(ctxEv);
    assert.equal(bbLast.content.length, 1, 'context hook must never append into bigboyEphemeral message');
    assert.equal(ctxEv.messages.some((m) => m !== bbLast && m.content.some(isSwarmTaggedPart)), true);

    const origMsg = { role: 'user', content: [{ type: 'text', text: 'plain' }], metadata: { tag: 'x' } };
    const cloneEv = { sessionID: 'coord-a', system: sharedSys, tools: {}, messages: [origMsg] };
    await host.runContextHook(cloneEv);
    assert.notStrictEqual(cloneEv.messages[0], origMsg, 'context hook must shallow-clone last user message');
    assert.equal(origMsg.content.length, 1);

    // Reverse order: ultraswarm-tagged message carrying a surviving non-swarm part -> retain message, delete only ultraswarmEphemeral key
    const mixedMsg = {
      role: 'user',
      content: [
        { type: 'text', text: 'delta', metadata: { [EPHEMERAL_META_KEY]: true } },
        { type: 'text', text: 'bb-keep', metadata: { bigboyEphemeral: true } },
      ],
      metadata: { [EPHEMERAL_META_KEY]: true, other: 1 },
    };
    const emptyAfterStrip = {
      role: 'user',
      content: [{ type: 'text', text: 'delta-only', metadata: { [EPHEMERAL_META_KEY]: true } }],
      metadata: { [EPHEMERAL_META_KEY]: true },
    };
    const compEv = { sessionID: 'coord-a', system: sharedSys, messages: [mixedMsg, emptyAfterStrip] };
    await host.runCompactionHook(compEv);
    assert.equal(sharedSys.filter((s) => s.text === COORDINATOR_CHARTER).length, 1, 'charter must survive compaction');
    assert.equal(compEv.messages.length, 1, 'only emptied ultraswarmEphemeral shell may be spliced');
    assert.strictEqual(compEv.messages[0], mixedMsg);
    assert.equal(mixedMsg.content.length, 1);
    assert.equal(mixedMsg.content[0].text, 'bb-keep');
    assert.equal(EPHEMERAL_META_KEY in mixedMsg.metadata, false);
    assert.equal(mixedMsg.metadata.other, 1);

    // Next context delta carries one-shot Post-compaction pointer, following turn omits it
    const postComp1 = { sessionID: 'coord-a', system: sharedSys, tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'after1' }] }] };
    await host.runContextHook(postComp1);
    const d1 = postComp1.messages[0].content.find(isSwarmTaggedPart).text;
    assert.match(d1, /Post-compaction:/);
    assert.ok(d1.length <= 600);
    const postComp2 = { sessionID: 'coord-a', system: sharedSys, tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'after2' }] }] };
    await host.runContextHook(postComp2);
    const d2 = postComp2.messages[0].content.find(isSwarmTaggedPart).text;
    assert.equal(d2.includes('Post-compaction:'), false);

    // Stopping swarm removes COORDINATOR_CHARTER on reused ev.system
    await host.invokeCommand('swarm', 'stop', { sessionID: 'coord-a' });
    await host.runContextHook({ sessionID: 'coord-a', system: sharedSys, tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'done' }] }] });
    assert.equal(sharedSys.filter((s) => s.text === COORDINATOR_CHARTER).length, 0, 'unbound session must strip COORDINATOR_CHARTER');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('v0.2.0: fail-closed kill (--force / force), idempotent merge, post-merge requireOwnLease block, stopSwarm deletes merged-only', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v02-k-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a\n', 'src/b.txt': 'b\n', 'src/c.txt': 'c\n', 'src/d.txt': 'd\n' });
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 5 } }));
    host.seedSession({ id: 'coord-k', directory: repo.dir });
    await host.invokeCommand('swarm', 'worktree guard test', { sessionID: 'coord-k' });

    const longBrief = 'Edit your leased file, commit cleanly with zero untracked files, and report [done].';
    const wA = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wa', brief: longBrief, workspace: 'worktree', leases: ['src/a.txt'] }, { sessionID: 'coord-k' }), 'add wa').workers[0];
    const wB = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wb', brief: longBrief, workspace: 'worktree', leases: ['src/b.txt'] }, { sessionID: 'coord-k' }), 'add wb').workers[0];
    const wC = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wc', brief: longBrief, workspace: 'worktree', leases: ['src/c.txt'] }, { sessionID: 'coord-k' }), 'add wc').workers[0];
    const wD = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'wd', brief: longBrief, workspace: 'worktree', leases: ['src/d.txt'] }, { sessionID: 'coord-k' }), 'add wd').workers[0];

    // wA: dirty worktree blocks kill & /swarm kill; committing unmerged still blocks kill; force: true succeeds
    fs.writeFileSync(path.join(wA.worktreePath, 'src/a.txt'), 'a-dirty\n', 'utf8');
    const killDirty = parseRes(await host.invokeTool('swarm', { action: 'kill', name: 'wa' }, { sessionID: 'coord-k' }), 'killDirty');
    assert.equal(killDirty.ok, false);
    assert.ok((killDirty.dirtyFiles || []).length >= 1);
    assert.ok((killDirty.hint || '').length > 0 && killDirty.hint.length <= 100);
    assert.equal(fs.existsSync(wA.worktreePath), true);

    await host.invokeCommand('swarm', 'kill wa', { sessionID: 'coord-k' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Kill blocked:/);

    gitSync(wA.worktreePath, ['add', 'src/a.txt']);
    gitSync(wA.worktreePath, ['commit', '-m', 'wa unmerged']);
    const killUnm = parseRes(await host.invokeTool('swarm', { action: 'kill', name: 'wa' }, { sessionID: 'coord-k' }), 'killUnm');
    assert.equal(killUnm.ok, false);
    assert.match(killUnm.error, /unmerged/i);

    await host.invokeCommand('swarm', 'kill wa --force', { sessionID: 'coord-k' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Killed worker wa/);
    assert.equal(fs.existsSync(wA.worktreePath), false);

    // wD: tool kill force:true on unmerged commit
    fs.writeFileSync(path.join(wD.worktreePath, 'src/d.txt'), 'd-unmerged\n', 'utf8');
    gitSync(wD.worktreePath, ['add', 'src/d.txt']);
    gitSync(wD.worktreePath, ['commit', '-m', 'wd unmerged']);
    const killDForce = parseRes(await host.invokeTool('swarm', { action: 'kill', name: 'wd', force: true }, { sessionID: 'coord-k' }), 'killDForce');
    assert.equal(killDForce.ok, true);
    assert.equal(killDForce.killed, 'wd');
    assert.equal(fs.existsSync(wD.worktreePath), false);

    // wB: commit -> squash merge -> idempotent re-merge -> post-merge write blocked by requireOwnLease -> post-merge commit rejected
    fs.writeFileSync(path.join(wB.worktreePath, 'src/b.txt'), 'b-merged\n', 'utf8');
    gitSync(wB.worktreePath, ['add', 'src/b.txt']);
    gitSync(wB.worktreePath, ['commit', '-m', 'wb change']);
    const m1 = parseRes(await host.invokeTool('swarm', { action: 'merge', name: 'wb', mode: 'squash' }, { sessionID: 'coord-k' }), 'm1');
    assert.equal(m1.ok, true);
    assert.equal(m1.merged, true);
    const m2 = parseRes(await host.invokeTool('swarm', { action: 'merge', name: 'wb', mode: 'squash' }, { sessionID: 'coord-k' }), 'm2');
    assert.equal(m2.ok, true);
    assert.equal(m2.merged, false);
    assert.match(m2.reason || '', /already merged/i);

    // Post-merge worktree worker loses write lease -> requireOwnLease blocks write even to previously leased path
    await assert.rejects(() => host.runToolBefore({ tool: 'write', sessionID: wB.sessionId, input: { filePath: 'src/b.txt' } }), /lease/i);

    // wC: committed but NOT merged -> must be kept on /swarm stop; wB (verified-merged clean) must be deleted (incl. branch)
    fs.writeFileSync(path.join(wC.worktreePath, 'src/c.txt'), 'c-unmerged\n', 'utf8');
    gitSync(wC.worktreePath, ['add', 'src/c.txt']);
    gitSync(wC.worktreePath, ['commit', '-m', 'wc unmerged']);

    const wBPath = wB.worktreePath;
    const wBBranch = wB.branch;
    const wCPath = wC.worktreePath;
    await host.invokeCommand('swarm', 'stop', { sessionID: 'coord-k' });
    const stopTxt = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.equal(fs.existsSync(wBPath), false, 'verified-merged clean worktree must be deleted on stopSwarm');
    assert.equal(gitSync(repo.dir, ['branch', '--list', wBBranch]), '', 'verified-merged branch must be deleted on stopSwarm');
    assert.equal(fs.existsSync(wCPath), true, 'unmerged worktree must be kept on stopSwarm');
    assert.ok(stopTxt.includes('wc') && !stopTxt.includes(wBBranch), `stop output should list only wc, got: ${stopTxt}`);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('v0.2.0: barriers after_seq, unknown-target reject, cancel-prior, auto-park, coordDirty, allowPaused budget wake, hints, poll, cache.read, deadlock, UI headSeq, registry', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v02-r-data-');
  const repoDir = makeTempDir('us-v02-r-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir, budget: { max_minutes: 10, max_tokens: 10_000 } } }));
    host.seedSession({ id: 'coord-r', directory: repoDir });
    await host.invokeCommand('swarm', 'runtime v02', { sessionID: 'coord-r' });

    // Sharded add (tasks[]) skips short-brief hint; non-sharded <40c emits <=100c hint
    const dryShardShort = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'sh', brief: 'short', tasks: ['a', 'b'], dry_run: true }, { sessionID: 'coord-r' }), 'dryShardShort');
    assert.equal(dryShardShort.ok, true);
    assert.equal(dryShardShort.hint, undefined, 'sharded tasks[] must skip short-brief hint');

    // Brief < 40c hint (non-sharded) vs omitted when >= 40c
    const addShort = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w1', brief: 'short brief' }, { sessionID: 'coord-r' }), 'addShort');
    assert.equal(addShort.ok, true);
    assert.ok(addShort.hint && addShort.hint.length <= 100, 'short brief should emit <=100c hint');
    const w1 = addShort.workers[0];

    const addLong = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w2', brief: 'Detailed task brief exceeding forty characters with clear done criteria.' }, { sessionID: 'coord-r' }), 'addLong');
    assert.equal(addLong.ok, true);
    assert.equal(addLong.hint, undefined);
    const w2 = addLong.workers[0];

    // Unknown mention, worker @all stripped, and silent post hints (all <= 100c)
    const pUnk = parseRes(await host.invokeTool('board_post', { text: '@ghost hello' }, { sessionID: 'coord-r' }), 'pUnk');
    assert.deepEqual(pUnk.unknown_mentions, ['ghost']);
    assert.ok(pUnk.hint && pUnk.hint.length <= 100);
    const pAll = parseRes(await host.invokeTool('board_post', { text: '@all hi' }, { sessionID: w1.sessionId }), 'pAll');
    assert.equal(pAll.stripped_all, true);
    assert.ok(pAll.hint && pAll.hint.length <= 100);
    const pSilent = parseRes(await host.invokeTool('board_post', { text: '[done] no tag' }, { sessionID: w1.sessionId }), 'pSilent');
    assert.ok(pSilent.hint && pSilent.hint.length <= 100);

    // board_read 3x empty poll emits <= 100c hint on 3rd read
    const head0 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'st0').head;
    const r1 = parseRes(await host.invokeTool('board_read', { since: head0 }, { sessionID: 'coord-r' }), 'r1');
    const r2 = parseRes(await host.invokeTool('board_read', { since: head0 }, { sessionID: 'coord-r' }), 'r2');
    const r3 = parseRes(await host.invokeTool('board_read', { since: head0 }, { sessionID: 'coord-r' }), 'r3');
    assert.equal(r1.hint, undefined);
    assert.equal(r2.hint, undefined);
    assert.ok(r3.hint && r3.hint.length <= 100 && r3.hint.includes('swarm_wait'), `expected poll hint, got ${r3.hint}`);

    // Unknown wait_for target rejected
    const badWait = parseRes(await host.invokeTool('swarm_wait', { wait_for: ['nonexistent'] }, { sessionID: 'coord-r' }), 'badWait');
    assert.equal(badWait.ok, false);
    assert.equal(badWait.parked, false);

    // Omitted since at head > 0 emits hint; minDispatch ignores stale [done] posted BEFORE new dispatch!
    const dispatchPost = parseRes(await host.invokeTool('board_post', { text: '@w1 start wave 2 now' }, { sessionID: 'coord-r' }), 'disp');
    const wOmit = parseRes(await host.invokeTool('swarm_wait', { wait_for: ['w1'] }, { sessionID: 'coord-r' }), 'wOmit');
    assert.equal(wOmit.parked, true, 'stale [done] before wave-2 dispatch must not satisfy omitted-since wait_for');
    assert.equal(wOmit.after_seq, dispatchPost.message.seq);
    assert.ok(wOmit.hint && wOmit.hint.length <= 100);

    // New wait_for cancels prior open barrier for same waiter
    const stMid = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stMid');
    const priorBarId = stMid.barriers[0].id;
    const wNew = parseRes(await host.invokeTool('swarm_wait', { since: stMid.head, wait_for: ['w2'] }, { sessionID: 'coord-r' }), 'wNew');
    assert.equal(wNew.parked, true);
    const stAfterCancel = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stAC');
    assert.equal(stAfterCancel.barriers.length, 1);
    assert.notEqual(stAfterCancel.barriers[0].id, priorBarId);
    assert.deepEqual(stAfterCancel.barriers[0].waitFor, ['w2']);

    // coordDirty preserved across execution.started -> wakes once on execution.succeeded
    host.emit('session.execution.started', { sessionID: 'coord-r' });
    await host.flushMicrotasks();
    const stDirty = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stDirty');
    await host.invokeTool('swarm_wait', { since: stDirty.head, wait_for: ['w2'] }, { sessionID: 'coord-r' });
    const cWakes0 = host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length;
    await host.invokeTool('board_post', { text: '@coordinator [done] w2 finished' }, { sessionID: w2.sessionId });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length, cWakes0, 'must not wake busy coord mid-turn');
    // Re-emitting execution.started while cw.dirty === true must copy dirty into cDir and flush on execution.succeeded
    host.emit('session.execution.started', { sessionID: 'coord-r' });
    await host.flushMicrotasks();
    host.emit('session.execution.succeeded', { sessionID: 'coord-r' });
    await host.flushMicrotasks();
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length, cWakes0 + 1, 'coordDirty must flush on execution.succeeded');

    // Turn-end auto-park (v0.4.1): execution.succeeded auto-parks coord while live workers exist (mentionsOnly=true); unmentioned post does NOT wake, @coordinator DOES wake
    host.emit('session.execution.succeeded', { sessionID: 'coord-r' });
    await host.flushMicrotasks();
    assert.equal(getRegistry().isCoordinatorParked('coord-r'), true, 'turn-end auto-park must persist parked state while live workers exist');
    const cWakesNoBar = host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length;
    await host.invokeTool('board_post', { text: 'unmentioned note without tag' }, { sessionID: w1.sessionId });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length, cWakesNoBar, 'unmentioned post must not wake mentionsOnly parked coord');
    await host.invokeTool('board_post', { text: '@coordinator ping while auto-parked' }, { sessionID: w1.sessionId });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length, cWakesNoBar + 1, '@coordinator must wake auto-parked coord');
    host.emit('session.execution.succeeded', { sessionID: 'coord-r' });
    await host.flushMicrotasks();

    // With open barrier: execution.started clears cw, then execution.succeeded auto-parks coord
    const stBar2 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stBar2');
    await host.invokeTool('swarm_wait', { since: stBar2.head, wait_for: ['w1'] }, { sessionID: 'coord-r' });
    host.emit('session.execution.started', { sessionID: 'coord-r' });
    await host.flushMicrotasks();
    host.emit('session.execution.succeeded', { sessionID: 'coord-r' });
    await host.flushMicrotasks();
    const cWakesAuto = host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length;
    await host.invokeTool('board_post', { text: '@coordinator [blocker] need input' }, { sessionID: w1.sessionId });
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length, cWakesAuto + 1, 'hasOpenBarrier auto-park must wake coord');
    // Finish coord turn & park cleanly for allowPaused budget wake test
    host.emit('session.execution.succeeded', { sessionID: 'coord-r' });
    await host.flushMicrotasks();

    // cache.read-safe token burn: split ignores cache.read; total subtracts cache.read
    host.emit('session.step.ended', { eventID: 'cr1', sessionID: w1.sessionId, tokens: { input: 200, output: 100, reasoning: 50, cache: { read: 5000 } } });
    host.emit('session.step.ended', { eventID: 'cr2', sessionID: w1.sessionId, tokens: { total: 900, cache: { read: 400 } } });
    await host.flushMicrotasks();
    const stTok = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stTok');
    assert.equal(stTok.swarm.tokensUsed, 850, `expected 350+500=850, got ${stTok.swarm.tokensUsed}`);

    // 100% budget auto-pauses and wakes parked coordinator via allowPaused (max_tokens=10_000)
    await host.invokeTool('swarm_wait', { since: stTok.head }, { sessionID: 'coord-r' });
    const cWakesBud = host.calls.synthetic.filter((c) => c.sessionID === 'coord-r').length;
    host.emit('session.step.ended', { eventID: 'cr3', sessionID: w1.sessionId, tokens: { total: 9_500 } });
    await host.flushMicrotasks();
    const stPaused = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stPaused');
    assert.equal(stPaused.swarm.status, 'paused');
    const budWakes = host.calls.synthetic.filter((c) => c.sessionID === 'coord-r');
    assert.equal(budWakes.length, cWakesBud + 1, '100% budget must wake parked coordinator via allowPaused');
    assert.match(budWakes[budWakes.length - 1].text, /budget/i);
    await host.invokeCommand('swarm', 'resume --extend', { sessionID: 'coord-r' });

    // #98 UI headSeq stays true when 100 posts exceed 16 KB
    const stUi0 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'coord-r' }), 'stUi0');
    const startHead = stUi0.head;
    const payload = 'P'.repeat(600);
    for (let i = 0; i < 100; i += 1) {
      await host.invokeTool('board_post', { text: `m${i} ${payload}` }, { sessionID: 'coord-r' });
    }
    await host.invokeCommand('swarm', 'ui', { sessionID: 'coord-r' });
    const uiTxt = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.equal(uiTxt.includes('#token='), false, 'headless synthetic must omit raw #token=');
    assert.match(uiTxt, /http:\/\/127\.0\.0\.1:\d+\//);
    const uiUrl = fs.readFileSync(path.join(dataDir, 'ui-url.txt'), 'utf8').trim();
    assert.match(uiUrl, /^http:\/\/127\.0\.0\.1:\d+\/#token=\S+$/);
    const snap = await readFirstSseSnapshot(uiUrl);
    assert.equal(snap.stats.headSeq, startHead + 100, 'UI snapshot headSeq must reflect true head when >16KB');
    assert.equal(snap.messages.length, 100 + startHead, 'UI 256KB snapshot ceiling must deliver all 100x600B messages');
    assert.equal(snap.messages[snap.messages.length - 1].seq, startHead + 100, 'UI messages must include newest post');
    const llmRead = parseRes(await host.invokeTool('board_read', { since: 0, limit: 100 }, { sessionID: 'coord-r' }), 'llmRead');
    assert.ok(llmRead.messages.length < 100, 'LLM board_read must still enforce <=16KB cap');
    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'coord-r' });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('v0.2.0: no-barrier deadlock detector, buildContextDelta <= 3 SQL reads, coordReadSeq fallback, and registry realpathSync dedup + rt.dispose()', async () => {
  const dir = makeTempDir('us-v02-d-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = openStore(path.join(dir, 'swarm.db'), { dataDir: dir });
  let clock = 1_000_000;
  const bindings = new Map();
  const sent = [];
  const cfg = { ...defaultConfig(), data_dir: dir, stall_nudge_ms: 10_000 };
  let sqlReads = 0;
  const countedStore = new Proxy(store, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if ((prop === 'get' || prop === 'all') && typeof v === 'function') {
        return (...args) => { sqlReads += 1; return v.apply(target, args); };
      }
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const rt = createRuntime({
    store: countedStore,
    config: cfg,
    now: () => clock,
    getCtx: () => ({
      session: {
        synthetic: async (p) => { sent.push(p); },
      },
    }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'c1', repoRoot: repoDir, title: 'dl' });
    // Seed a waiting worker with NO dispatch post to exercise coordReadSeq fallback on omitted-since wait_for
    store.run(
      `INSERT INTO workers (swarm_id, name, session_id, agent, workspace, state, read_only, wait_since, mentions_only, dirty, last_read_seq, last_activity_at, nudge_count, turns_used, fallback_index, created_at, updated_at)
       VALUES (?, 'w1', 's-w1', '', 'inherit', 'waiting', 0, 0, 1, 0, 0, ?, 0, 0, 0, ?, ?)`,
      sw.id, clock, clock, clock,
    );
    bindings.set('s-w1', { swarmId: sw.id, role: 'worker', name: 'w1', repoRoot: repoDir, worktreePath: null });
    store.run('UPDATE swarms SET seq_head = 5, coord_read_seq = 4 WHERE id = ?', sw.id);
    const wFallback = rt.wait('c1', { waitFor: ['w1'] });
    assert.equal(wFallback.parked, true);
    assert.equal(wFallback.after_seq, 4, 'omitted since with no dispatch must fall back to coordReadSeq');

    // Cancel barrier and park coordinator without barrier for no-barrier deadlock test
    store.run("UPDATE barriers SET status = 'cancelled' WHERE swarm_id = ?", sw.id);
    const wNoBar = rt.wait('c1', { since: 5 });
    assert.equal(wNoBar.parked, true);

    // First tick records idle start; second tick after nudgeMs fires deadlock blocker
    await rt.tickWatchdog();
    assert.equal(sent.length, 0);
    clock += 10_000;
    await rt.tickWatchdog();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /deadlock/i);

    // buildContextDelta <= 3 SQL reads and <= 600c for coord, <= 160c for worker
    sqlReads = 0;
    const cd = rt.buildContextDelta('c1');
    assert.ok(sqlReads <= 3, `coord buildContextDelta used ${sqlReads} SQL reads (> 3)`);
    assert.ok(cd.length > 0 && cd.length <= 600);
    const wd = rt.buildContextDelta('s-w1');
    assert.ok(wd.length > 0 && wd.length <= 160);
  } finally {
    rt.dispose();
    store.forceClose();
  }

  // Registry canonical realpathSync.native cache dedup + rt.dispose() on release
  resetGlobalSymbols();
  let disposedCount = 0;
  try {
    const reg = getRegistry();
    const host = createMockV2Host();
    const c = { ...defaultConfig(), data_dir: dir };
    const slot = reg.register(repoDir, host.makeContext({ directory: repoDir }), c);
    const cacheSizeAfterRegister = reg.cc.size;
    assert.equal(cacheSizeAfterRegister, 2, `expected 2 cached realpath entries (repoDir + dataDir), got ${cacheSizeAfterRegister}`);
    assert.equal(reg.cn(repoDir), (fs.realpathSync.native ?? fs.realpathSync)(repoDir));
    reg.getContextForDir(repoDir);
    reg.getContextForDir(repoDir);
    assert.equal(reg.cc.size, 2, 'repeated getContextForDir calls must hit cached canonical paths');
    reg.runtimes.set(slot.dataDirKey, { dispose: () => { disposedCount += 1; } });
    await reg.release(slot);
    assert.equal(disposedCount, 1, 'registry.release must invoke rt.dispose()');
  } finally {
    resetGlobalSymbols();
    rmTempDir(dir);
  }
});
