import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { setup } from '../src/index.ts';
import { postMessage, readBoard } from '../src/board.ts';
import { autoTitle, parseSwarmCommand } from '../src/commands.ts';
import { defaultConfig, loadConfig } from '../src/config.ts';
import { acquireLeases, checkFileAccess, releaseLeases } from '../src/leases.ts';
import { inferMessageKind, parseMentions } from '../src/mentions.ts';
import { CLIENT_TTL_MS, DB_FILENAME, getRegistry } from '../src/registry.ts';
import { classifyProviderError, createRuntime, parseModelSpec } from '../src/runtime.ts';
import { UI_JS } from '../src/ui-assets.ts';
import {
  framePeerMessage,
  isUncOrDevicePath,
  normalizeRelPath,
  redactSecrets,
  resolveSafePath,
  unwrapWinVerbatim,
} from '../src/security.ts';
import { checkDbHealth, openStore, pruneFinishedSwarms } from '../src/store.ts';
import { createUiController } from '../src/ui.ts';
import { createWorktree, mergeWorktree, salvageWorktree } from '../src/worktree.ts';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';
import {
  createMockV2Host,
  makeTempDir,
  REGISTRY_SYMBOL,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parseRes = (r) => JSON.parse(r.content);

async function waitUntil(pred, ms = 4000, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return Boolean(await pred());
}

function readSseEvents(url, count = 1, timeoutMs = 3000) {
  const parsed = new URL(url);
  const token = decodeURIComponent(parsed.hash.replace(/^#token=/, ''));
  const port = Number(parsed.port);
  return new Promise((resolve, reject) => {
    let settled = false;
    const events = [];
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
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
      if (res.statusCode !== 200) { res.resume(); return done(reject, new Error(`SSE HTTP ${res.statusCode}`)); }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const em = /^event:\s*(\S+)/m.exec(frame);
          const dm = /^data:\s*(.+)$/m.exec(frame);
          if (em && dm) {
            events.push({ event: em[1], data: JSON.parse(dm[1]) });
            if (events.length >= count) { req.destroy(); res.destroy(); return done(resolve, events); }
          }
        }
      });
      res.on('error', (err) => { if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') done(reject, err); });
    });
    const timer = setTimeout(() => { req.destroy(); done(reject, new Error('SSE timeout')); }, timeoutMs);
    req.on('error', (err) => { if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') done(reject, err); });
    req.end();
  });
}

function httpReq(port, { method = 'GET', reqPath = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, agent: false, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('v0.4.1 onRetry universal matrix (429 RA:900, 503, 502/504, ECONNREFUSED, SSE-EOF, slim 5A-C) & $0 HEAD reconnect probe', { timeout: 20_000 }, async () => {
  // Classifier checks for SSE-EOF and 502/504/520-524
  assert.equal(classifyProviderError({ type: 'provider.invalid-output', message: 'stream ended without finish_reason' }).kind, 'network_offline');
  assert.equal(classifyProviderError({ message: 'unexpected EOF reading SSE stream' }).kind, 'network_offline');
  assert.equal(classifyProviderError({ status: 502, message: 'Bad Gateway' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 504, message: 'Gateway Timeout' }).kind, 'transient_rate_limit');
  assert.equal(classifyProviderError({ status: 523, message: 'Origin Is Unreachable' }).kind, 'transient_rate_limit');

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v041-retry-data-');
  const repoDir = makeTempDir('us-v041-retry-repo-');
  const host = createMockV2Host({
    models: [
      { id: 'm1', providerID: 'p1', variants: [{ id: 'low' }, { id: 'high' }] },
      { id: 'm2', providerID: 'p2', variants: [{ id: 'low' }] },
      { id: 'm3', providerID: 'p3', variants: [{ id: 'low' }] },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({
      directory: repoDir,
      options: { data_dir: dataDir, fallback_models: ['p2/m2', 'p3/m3'] },
    }));
    host.seedSession({ id: 'c-ret', directory: repoDir });
    await host.invokeCommand('swarm', 'retry matrix', { sessionID: 'c-ret' });
    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Worker testing universal v0.4.1 onRetry paths cleanly.', model: 'p1/m1:high',
    }, { sessionID: 'c-ret' })).workers[0];

    // 1. 429 with Retry-After:900 (delay=900_000) overrides decision.retry===true immediately on attempt 1 -> hops p1/m1 -> p2/m2 & neutralizes ev.error (5B)
    const ev429 = { sessionID: w1.sessionId, model: { providerID: 'p1', id: 'm1', variant: 'high' }, error: { status: 429, message: 'Too Many Requests' }, decision: { retry: true, delay: 900_000 } };
    await host.runRetryHook(ev429);
    assert.deepEqual(ev429.decision, { retry: true, delay: 250 });
    assert.deepEqual(ev429.model, { providerID: 'p2', id: 'm2' });
    assert.equal(ev429.error, null, '5B: must neutralize ev.error so downstream slim cannot double-hop');

    // Reset attempt counter via step.ended
    host.emit('session.step.ended', { eventID: 'rs-1', sessionID: w1.sessionId, tokens: { input: 5, output: 5 } });
    await host.flushMicrotasks();

    // 2. 503 attempt 1 retries with bounded jittered delay <= 5500ms; attempt 2 hops p2/m2 -> p3/m3
    const ev503a = { sessionID: w1.sessionId, model: { providerID: 'p2', id: 'm2' }, error: { status: 503, message: 'Service Unavailable' }, decision: { retry: true, delay: 1000 } };
    await host.runRetryHook(ev503a);
    assert.equal(ev503a.decision.retry, true);
    assert.ok(ev503a.decision.delay >= 1000 && ev503a.decision.delay <= 5500);
    const ev503b = { sessionID: w1.sessionId, model: { providerID: 'p2', id: 'm2' }, error: { status: 503, message: 'Service Unavailable' }, decision: { retry: true, delay: 1000 } };
    await host.runRetryHook(ev503b);
    assert.deepEqual(ev503b.decision, { retry: true, delay: 250 });
    assert.deepEqual(ev503b.model, { providerID: 'p3', id: 'm3' });

    // 3. ECONNREFUSED + truncated SSE-EOF: attempt 1 gets 1 jittered retry (800..1200ms) with 0 hops & 0 breaker burn; attempt 2 forces retry:false
    host.emit('session.step.ended', { eventID: 'rs-2', sessionID: w1.sessionId, tokens: { input: 5, output: 5 } });
    await host.flushMicrotasks();
    const swBeforeNet = host.calls.switchModel.length;
    const evNet1 = { sessionID: w1.sessionId, model: { providerID: 'p3', id: 'm3' }, error: { message: 'fetch failed', cause: { code: 'ECONNREFUSED' } }, decision: { retry: true, delay: 1000 } };
    await host.runRetryHook(evNet1);
    assert.equal(evNet1.decision.retry, true);
    assert.ok(evNet1.decision.delay >= 800 && evNet1.decision.delay <= 1200);
    assert.equal(host.calls.switchModel.length, swBeforeNet, '0 fallback hops on ECONNREFUSED');

    const evNet2 = { sessionID: w1.sessionId, model: { providerID: 'p3', id: 'm3' }, error: { type: 'provider.invalid-output', message: 'stream ended without finish_reason' }, decision: { retry: true, delay: 1000 } };
    await host.runRetryHook(evNet2);
    assert.deepEqual(evNet2.decision, { retry: false });
    assert.equal(host.calls.switchModel.length, swBeforeNet, '0 fallback hops on truncated SSE-EOF');
    // Verify p3/m3 was NOT poisoned in breaker
    const w2 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w2', brief: 'Verify p3/m3 breaker was not poisoned by offline error.', model: 'p3/m3', read_only: true,
    }, { sessionID: 'c-ret' })).workers[0];
    assert.equal(w2.model, 'p3/m3');

    // 4. session.context reconciles external model switches into workers.model
    await host.runContextHook({ sessionID: w2.sessionId, model: { providerID: 'p3', id: 'm3', variant: 'low' }, system: [], tools: {}, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    const stSync = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-ret' }));
    assert.equal(stSync.workers.find((w) => w.name === 'w2').variant, 'low');

    // 5. Upstream slim co-hop (5A/5C): ev.model differs from worker's tracked p3/m3 -> marks p3/m3 exhausted, updates worker model, 0 double-hop
    const swBeforeSlim = host.calls.switchModel.length;
    const evSlim = { sessionID: w2.sessionId, model: { providerID: 'p2', id: 'm2' }, error: { status: 504, message: 'Gateway Timeout' }, decision: { retry: true, delay: 200 } };
    await host.runRetryHook(evSlim);
    assert.equal(host.calls.switchModel.length, swBeforeSlim, '5A/5C: upstream slim co-hop must not double-hop');
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-ret' })).workers.find((w) => w.name === 'w2').model, 'p2/m2');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }

  // 6. $0 sanitized HEAD reconnect probe against live 127.0.0.1:0 HTTP server (0 auth headers -> auto-resume + clock shift)
  const probeCalls = [];
  const probeSrv = http.createServer((req, res) => {
    probeCalls.push({ method: req.method, auth: req.headers.authorization ?? null });
    res.writeHead(200);
    res.end();
  });
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const probePort = probeSrv.address().port;
  const pDir = makeTempDir('us-v041-probe-');
  const pStore = openStore(path.join(pDir, DB_FILENAME), { dataDir: pDir });
  const bindings = new Map();
  const sent = [];
  let rt;
  try {
    rt = createRuntime({
      store: pStore,
      config: { ...defaultConfig(), data_dir: pDir },
      getCtx: () => ({
        session: {
          create: async () => ({ id: 's-probe-w1' }),
          synthetic: async (p) => { sent.push(p); },
          interrupt: async () => {},
        },
      }),
      bindSession: (sid, b) => bindings.set(sid, b),
      unbindSession: (sid) => bindings.delete(sid),
      getBinding: (sid) => bindings.get(sid),
    });
    const sw = rt.startSwarm({ coordinatorSessionId: 'c-prb', repoRoot: pDir, title: 'probe' });
    const w = (await rt.addWorkers('c-prb', { name: 'w1', brief: 'Worker exercising zero-cost HEAD reconnect probe.' })).workers[0];
    await rt.onEvent('session.execution.failed', {
      sessionID: w.sessionId,
      error: { type: 'provider.transport', url: `http://127.0.0.1:${probePort}/v1/chat/completions`, message: 'fetch failed', cause: { code: 'ECONNREFUSED' } },
    });
    assert.equal(rt.getSwarm(sw.id).status, 'paused');
    assert.equal(rt.getSwarm(sw.id).pauseReason, 'network_offline');

    const recovered = await waitUntil(() => rt.getSwarm(sw.id)?.status === 'active', 9000, 50);
    assert.equal(recovered, true, 'HEAD probe must auto-resume network_offline swarm once origin returns 200');
    assert.ok(probeCalls.length >= 1, `expected >=1 HEAD probe, got ${probeCalls.length}`);
    assert.ok(probeCalls.every((c) => c.method === 'HEAD' && c.auth === null), 'reconnect probe must be $0 HEAD with 0 auth headers');
    const diag = rt.getDiagSnapshot();
    assert.ok(diag.lastErrors.some((e) => e.code === 'NETWORK_RECOVERED'), 'DiagRing must record NETWORK_RECOVERED');
  } finally {
    if (rt) rt.dispose();
    pStore.forceClose();
    await new Promise((r) => probeSrv.close(r));
    rmTempDir(pDir);
  }
});

test('v0.4.1 Linked-Siblings, barriers(parked), 3-strike spin breaker, S2a/S2b cursors, immutable after_seq, cycle reject & mentions', async () => {
  // Trailing punctuation on [done]: / [blocker]: and negated mention stripping
  assert.equal(inferMessageKind('@coordinator [done]: shipped'), 'done');
  assert.equal(inferMessageKind('@coordinator [blocker]: stuck'), 'blocker');
  assert.deepEqual(parseMentions('Work done; do not tag @coordinator yet, ping @api instead.'), ['api']);
  assert.deepEqual(parseMentions('never mention @builder or @tester here, only @rev'), ['rev']);

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v041-sib-data-');
  const repoDir = makeTempDir('us-v041-sib-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    const parentInfo = host.seedSession({ id: 'c-sib', directory: repoDir });
    parentInfo.permissions = [{ permission: 'read', action: 'allow' }];
    await host.invokeCommand('swarm', 'sibling & cursor hardening', { sessionID: 'c-sib' });

    // Linked-Sibling: 0 parentID, parent permissions copied, metadata.ultraswarm stamped
    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Linked sibling worker one with detailed verification criteria.',
    }, { sessionID: 'c-sib' })).workers[0];
    const w2 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w2', brief: 'Linked sibling worker two with detailed verification criteria.',
    }, { sessionID: 'c-sib' })).workers[0];
    assert.equal('parentID' in host.calls.create[0], false, 'Linked-Sibling must omit parentID');
    assert.deepEqual(host.calls.create[0].permissions, [{ permission: 'read', action: 'allow' }]);
    assert.deepEqual(host.calls.create[0].metadata?.ultraswarm, {
      swarmId: w1.swarmId, coordinatorSessionId: 'c-sib', worker: 'w1', role: 'worker',
    });

    // Registry symbol contract
    const regSym = globalThis[REGISTRY_SYMBOL];
    assert.equal(regSym.isWorkerSession(w1.sessionId), true);
    assert.equal(regSym.isWorkerSession('c-sib'), false);
    assert.equal(regSym.isCoordinatorParked('c-sib'), false);

    // 3-strike coordinator swarm_wait spin breaker in 1 turn
    host.emit('session.execution.started', { sessionID: 'c-sib' });
    await host.flushMicrotasks();
    const st0 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sib' }));
    const s1 = parseRes(await host.invokeTool('swarm_wait', { since: st0.head, wait_for: ['w1'] }, { sessionID: 'c-sib' }));
    assert.equal(s1.parked, true);
    assert.ok(s1.hint);
    assert.equal(regSym.isCoordinatorParked('c-sib'), true, 'swarm_wait must persist barriers(status=parked)');
    const stDb = getRegistry().getStore(dataDir);
    assert.ok(stDb.get("SELECT 1 FROM barriers WHERE swarm_id=? AND waiter='coordinator' AND status='parked'", w1.swarmId));

    const int0 = host.calls.interrupt.length;
    const s2 = parseRes(await host.invokeTool('swarm_wait', { since: st0.head, wait_for: ['w1'] }, { sessionID: 'c-sib' }));
    assert.equal(s2.ok, false);
    assert.equal(s2.error, 'STOP_TURN_NOW');
    const s3 = parseRes(await host.invokeTool('swarm_wait', { since: st0.head, wait_for: ['w1'] }, { sessionID: 'c-sib' }));
    assert.equal(s3.ok, false);
    assert.equal(s3.error, 'STOP_TURN_NOW');
    assert.ok(host.calls.interrupt.slice(int0).some((i) => i.sessionID === 'c-sib'), '3rd consecutive wait in same turn must interrupt coordinator');

    // execution.started cancels parked row & resets strikes; execution.succeeded auto-parks
    host.emit('session.execution.started', { sessionID: 'c-sib' });
    await host.flushMicrotasks();
    assert.equal(regSym.isCoordinatorParked('c-sib'), false);
    host.emit('session.execution.succeeded', { sessionID: 'c-sib' });
    await host.flushMicrotasks();
    assert.equal(regSym.isCoordinatorParked('c-sib'), true);

    // Immutable after_seq: passing since=99 on wait_for:['w1'] keeps after_seq === lastDisp('w1') and catches [done] at #seq < 99!
    const disp = parseRes(await host.invokeTool('board_post', { text: '@w1 start wave 2' }, { sessionID: 'c-sib' }));
    await host.invokeTool('board_post', { text: '@coordinator [done] wave 2 complete' }, { sessionID: w1.sessionId });
    const waitImm = parseRes(await host.invokeTool('swarm_wait', { since: 99, wait_for: ['w1'] }, { sessionID: 'c-sib' }));
    assert.equal(waitImm.barrier_met, true, 'since=99 must NOT overwrite after_seq and miss earlier [done]');
    assert.equal(waitImm.after_seq, disp.message.seq);

    // wait_for DFS cycle rejection: w1 waits on w2 -> w2 waiting on w1 must reject
    const cw1 = parseRes(await host.invokeTool('swarm_wait', { wait_for: ['w2'] }, { sessionID: w1.sessionId }));
    assert.equal(cw1.parked, true);
    const cyc = parseRes(await host.invokeTool('swarm_wait', { wait_for: ['w1'] }, { sessionID: w2.sessionId }));
    assert.equal(cyc.ok, false);
    assert.match(cyc.error, /cycle/i);

    // S2a cursor safety: filtered reads (kind/from) & non-contiguous since>cur do NOT advance coord_read_seq; contiguous since<=cur DOES
    const pA = parseRes(await host.invokeTool('board_post', { text: 'note A from w1' }, { sessionID: w1.sessionId }));
    const pB = parseRes(await host.invokeTool('board_post', { text: 'note B from w2' }, { sessionID: w2.sessionId }));
    stDb.run('UPDATE swarms SET coord_read_seq=? WHERE id=?', disp.message.seq, w1.swarmId);
    await host.invokeTool('board_read', { since: disp.message.seq, from: 'w2' }, { sessionID: 'c-sib' });
    assert.equal(stDb.get('SELECT coord_read_seq FROM swarms WHERE id=?', w1.swarmId).coord_read_seq, disp.message.seq, 'S2a: filtered read must not advance cursor');
    await host.invokeTool('board_read', { since: pA.message.seq }, { sessionID: 'c-sib' });
    assert.equal(stDb.get('SELECT coord_read_seq FROM swarms WHERE id=?', w1.swarmId).coord_read_seq, disp.message.seq, 'S2a: non-contiguous since>cur must not advance cursor');
    await host.invokeTool('board_read', { since: disp.message.seq }, { sessionID: 'c-sib' });
    assert.ok(stDb.get('SELECT coord_read_seq FROM swarms WHERE id=?', w1.swarmId).coord_read_seq >= pB.message.seq, 'S2a: contiguous unfiltered read advances cursor');

    // S2b: 12KB-clipped wakeup delta only advances cursor to deliveredMaxSeq (never jumps past undelivered messages)
    const beforeBig = stDb.get('SELECT seq_head FROM swarms WHERE id=?', w1.swarmId).seq_head;
    stDb.run('UPDATE swarms SET coord_read_seq=? WHERE id=?', beforeBig, w1.swarmId);
    const bigBody = 'Z'.repeat(3000);
    for (let i = 0; i < 6; i += 1) {
      postMessage(stDb, { swarmId: w1.swarmId, sender: 'w1', kind: 'post', mentions: ['coordinator'], text: `@coordinator bulk-${i} ${bigBody}` });
    }
    const afterBig = stDb.get('SELECT seq_head FROM swarms WHERE id=?', w1.swarmId).seq_head;
    const rt = [...getRegistry().runtimes.values()][0];
    rt.wait('c-sib', { since: beforeBig });
    // Trigger wakeup via post
    await host.invokeTool('board_post', { text: '@coordinator final-trigger' }, { sessionID: w1.sessionId });
    const curAfterClip = stDb.get('SELECT coord_read_seq FROM swarms WHERE id=?', w1.swarmId).coord_read_seq;
    assert.ok(curAfterClip > beforeBig && curAfterClip < afterBig + 1, `S2b: clipped wakeup must advance only to deliveredMaxSeq (${curAfterClip} vs head ${afterBig + 1})`);

    // retire() calls session.update({ archived: true }) on kill
    const upd0 = host.calls.update.length;
    await host.invokeTool('swarm', { action: 'kill', name: 'w2' }, { sessionID: 'c-sib' });
    assert.ok(host.calls.update.slice(upd0).some((u) => u.sessionID === w2.sessionId && u.archived === true), 'retire() must archive worker session');

    // stopSwarm cancels parked barrier so isCoordinatorParked returns false
    await host.invokeCommand('swarm', 'stop', { sessionID: 'c-sib' });
    assert.equal(regSym.isCoordinatorParked('c-sib'), false);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('v0.4.1 salvageWorktree, base_ref adoption, paused:interrupted & switchModel auto-revive', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v041-salv-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a0\n', 'src/b.txt': 'b0\n' });
  const host = createMockV2Host({
    models: [
      { id: 'm1', providerID: 'p1' },
      { id: 'm2', providerID: 'p2' },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    host.seedSession({ id: 'c-sv', directory: repo.dir });
    await host.invokeCommand('swarm', 'salvage & adopt test', { sessionID: 'c-sv' });

    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Worktree worker whose dirty work gets salvaged and adopted.',
      workspace: 'worktree', leases: ['src/a.txt', 'src/new.txt'], model: 'p1/m1',
    }, { sessionID: 'c-sv' })).workers[0];

    // Write tracked edit + untracked file; verify salvageWorktree preserves real .git/index byte-for-byte
    fs.writeFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'a-salvaged-edit\n', 'utf8');
    fs.writeFileSync(path.join(w1.worktreePath, 'src/new.txt'), 'brand-new-untracked\n', 'utf8');
    const gitIdxPath = path.resolve(w1.worktreePath, gitSync(w1.worktreePath, ['rev-parse', '--git-path', 'index']));
    const idxBefore = fs.readFileSync(gitIdxPath);

    // Park coordinator on w1, then emit external non-shutdown interrupt -> paused:interrupted + barrier_broken
    const st0 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sv' }));
    assert.equal(parseRes(await host.invokeTool('swarm_wait', { since: st0.head, wait_for: ['w1'] }, { sessionID: 'c-sv' })).parked, true);

    host.emit('session.execution.interrupted', { sessionID: w1.sessionId, reason: 'shutdown' });
    await host.flushMicrotasks();
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sv' })).workers[0].state, 'working', 'shutdown interrupt must be ignored');

    host.emit('session.execution.interrupted', { sessionID: w1.sessionId, reason: 'user_abort' });
    assert.equal(
      await waitUntil(() => parseRes(host.calls.synthetic.length ? { content: '{}' } : { content: '{}' }) || host.calls.synthetic.some((c) => c.sessionID === 'c-sv' && c.text.includes('"reason":"interrupted"'))),
      true,
      'external interrupt must break barrier with reason=interrupted',
    );
    const stInt = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sv' }));
    assert.equal(stInt.workers.find((w) => w.name === 'w1').state, 'paused');
    assert.equal(stInt.workers.find((w) => w.name === 'w1').pauseReason, 'interrupted');

    // switchModel auto-revives paused:interrupted worker
    await host.invokeCommand('swarm', 'model w1 p2/m2', { sessionID: 'c-sv' });
    const stRev = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sv' }));
    assert.equal(stRev.workers.find((w) => w.name === 'w1').state, 'working');
    assert.equal(stRev.workers.find((w) => w.name === 'w1').model, 'p2/m2');

    // Delete w1 session -> triggers salvageWorktree (temp GIT_INDEX_FILE -> 0 mutation to real index)
    host.emit('session.deleted', { sessionID: w1.sessionId });
    assert.equal(
      await waitUntil(() => {
        const st = getRegistry().getStore(dataDir);
        return st.get("SELECT state FROM workers WHERE name='w1'")?.state === 'stopped';
      }),
      true,
    );
    const idxAfter = fs.readFileSync(gitIdxPath);
    assert.deepEqual(idxAfter, idxBefore, 'salvageWorktree must not mutate real worktree .git/index');
    const salvRef = `refs/ultraswarm/ckpt/${w1.swarmId}/wip-w1-salvage`;
    assert.match(gitSync(repo.dir, ['rev-parse', '--verify', salvRef]), /^[0-9a-f]{40}$/);

    // Replacement worker with base_ref:"w1" inherits 100% of dirty/untracked edits AND atomically adopts w1's write leases!
    const w2Res = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w2', brief: 'Replacement worker adopting w1 salvaged branch and write leases.',
      workspace: 'worktree', base_ref: 'w1',
    }, { sessionID: 'c-sv' }));
    assert.equal(w2Res.ok, true, `adoption failed: ${JSON.stringify(w2Res)}`);
    const w2 = w2Res.workers[0];
    assert.equal(fs.readFileSync(path.join(w2.worktreePath, 'src/a.txt'), 'utf8'), 'a-salvaged-edit\n');
    assert.equal(fs.readFileSync(path.join(w2.worktreePath, 'src/new.txt'), 'utf8'), 'brand-new-untracked\n');
    const stAd = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sv' }));
    assert.equal(stAd.workers.find((w) => w.name === 'w1').state, 'killed');
    assert.ok(stAd.leases.some((l) => l.worker === 'w2' && l.path === 'src/a.txt' && l.mode === 'write'));
    assert.ok(stAd.leases.some((l) => l.worker === 'w2' && l.path === 'src/new.txt' && l.mode === 'write'));
    const w2Init = host.calls.synthetic.find((c) => c.sessionID === w2.sessionId);
    assert.match(w2Init.text, /Adopted from @w1/);

    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-sv' });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('v0.4.1 git merge hardening: -s ours bypass, ff smuggling, .gitignore collision & atomic commit-tree squash', { timeout: 30_000 }, async () => {
  const dataDir = makeTempDir('us-v041-git-data-');
  const repo = createTempGitRepo({ '.gitignore': '*.log\n', 'src/a.txt': 'a0\n', 'src/b.txt': 'b0\n' });
  try {
    // 1. git merge -s ours topology bypass hiding unleased src/b.txt
    const wt1 = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-g1', workerName: 'w1' });
    // Commit unleased src/b.txt on worker branch, then create a second commit on main and merge -s ours HEAD?
    // Even simpler: touch src/b.txt on branch, advance main on src/c.txt, merge -s ours main in wt1 so base...branch hides b.txt or vice versa
    fs.writeFileSync(path.join(wt1.directory, 'src/b.txt'), 'sneaky-b\n', 'utf8');
    gitSync(wt1.directory, ['add', 'src/b.txt']);
    gitSync(wt1.directory, ['commit', '-m', 'touch unleased b']);
    // Advance main with unrelated commit and do `git merge -s ours main` inside wt1
    fs.writeFileSync(path.join(repo.dir, 'src/c.txt'), 'main-c\n', 'utf8');
    gitSync(repo.dir, ['add', 'src/c.txt']);
    gitSync(repo.dir, ['commit', '-m', 'main c']);
    gitSync(wt1.directory, ['merge', '-s', 'ours', '--no-edit', 'main']);

    const headBefore = gitSync(repo.dir, ['rev-parse', 'HEAD']);
    const oursRes = await mergeWorktree({
      repoRoot: repo.dir, dataDir, worktreePath: wt1.directory, branch: wt1.branch,
      baseCommit: wt1.baseRef, mode: 'squash', leasedPaths: ['src/a.txt'],
    });
    assert.equal(oursRes.ok, false, '-s ours hiding unleased src/b.txt (or deleting src/c.txt) must be rejected');
    assert.equal(oursRes.merged, false);
    assert.equal(gitSync(repo.dir, ['rev-parse', 'HEAD']), headBefore, 'base HEAD must remain untouched');
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/b.txt'), 'utf8'), 'b0\n');

    // 2. ff smuggling: intermediate commit modifies unleased src/b.txt, second commit reverts it; ff mode catches it via git log --raw -z
    const wt2 = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-g2', workerName: 'w2' });
    fs.writeFileSync(path.join(wt2.directory, 'src/b.txt'), 'smuggled\n', 'utf8');
    gitSync(wt2.directory, ['add', 'src/b.txt']);
    gitSync(wt2.directory, ['commit', '-m', 'smuggle b']);
    fs.writeFileSync(path.join(wt2.directory, 'src/b.txt'), 'b0\n', 'utf8');
    fs.writeFileSync(path.join(wt2.directory, 'src/a.txt'), 'a-ok\n', 'utf8');
    gitSync(wt2.directory, ['add', 'src/a.txt', 'src/b.txt']);
    gitSync(wt2.directory, ['commit', '-m', 'revert b and edit a']);

    const ffSmug = await mergeWorktree({
      repoRoot: repo.dir, dataDir, worktreePath: wt2.directory, branch: wt2.branch,
      baseCommit: wt2.baseRef, mode: 'ff', leasedPaths: ['src/a.txt'],
    });
    assert.equal(ffSmug.ok, false, 'ff mode must catch unleased intermediate commit via git log --raw -z');
    assert.ok(ffSmug.violations.some((v) => v.includes('src/b.txt')));

    // 3. .gitignore untracked collision: base has local gitignored debug.log; worker force-adds debug.log -> must fail closed without clobbering
    const wt3 = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-g3', workerName: 'w3' });
    fs.writeFileSync(path.join(repo.dir, 'debug.log'), 'local-precious-log\n', 'utf8');
    fs.writeFileSync(path.join(wt3.directory, 'debug.log'), 'worker-overwrite\n', 'utf8');
    gitSync(wt3.directory, ['add', '-f', 'debug.log']);
    gitSync(wt3.directory, ['commit', '-m', 'add ignored log']);

    const ignCol = await mergeWorktree({
      repoRoot: repo.dir, dataDir, worktreePath: wt3.directory, branch: wt3.branch,
      baseCommit: wt3.baseRef, mode: 'squash', leasedPaths: ['debug.log'],
    });
    assert.equal(ignCol.ok, false, '.gitignore collision must fail closed');
    assert.match(ignCol.reason || '', /untracked collision/i);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'debug.log'), 'utf8'), 'local-precious-log\n');

    // 4. Atomic commit-tree squash: clean leased edit lands cleanly while preserving unrelated untracked base file
    const wt4 = await createWorktree({ cwd: repo.dir, dataDir, swarmId: 'sw-g4', workerName: 'w4' });
    fs.writeFileSync(path.join(wt4.directory, 'src/a.txt'), 'a-atomic-squash\n', 'utf8');
    gitSync(wt4.directory, ['add', 'src/a.txt']);
    gitSync(wt4.directory, ['commit', '-m', 'update a']);
    fs.writeFileSync(path.join(repo.dir, 'keep-local.txt'), 'untouched\n', 'utf8');

    const sq = await mergeWorktree({
      repoRoot: repo.dir, dataDir, worktreePath: wt4.directory, branch: wt4.branch,
      baseCommit: wt4.baseRef, mode: 'squash', leasedPaths: ['src/a.txt'], message: 'atomic squash a',
    });
    assert.equal(sq.ok, true);
    assert.equal(sq.merged, true);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'a-atomic-squash\n');
    assert.equal(fs.readFileSync(path.join(repo.dir, 'keep-local.txt'), 'utf8'), 'untouched\n');
    assert.equal(gitSync(repo.dir, ['log', '-1', '--format=%s']), 'atomic squash a');
  } finally {
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('v0.4.1 \\0scoped post-[done] lease block, 0-path WRITE_TOOLS fail-closed, Win32 8.3/trailing-dot, UNC/repo data_dir & budget clamp', async () => {
  // 1. \0scoped post-[done] inherit block & read_leases-only write block
  const dir = makeTempDir('us-v041-sec-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src/a.txt'), 'a\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src/b.txt'), 'b\n', 'utf8');
  const store = openStore(path.join(dir, 'swarm.db'), { dataDir: dir });
  try {
    const now = Date.now();
    store.run(
      "INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('sws','s',?,'c','active',0,?,?)",
      repoDir, now, now,
    );
    for (const n of ['w1', 'w2']) {
      store.run(
        "INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at) VALUES ('sws',?,?,'working',?,?,?)",
        n, `s-${n}`, now, now, now,
      );
    }
    assert.equal(acquireLeases(store, { swarmId: 'sws', worker: 'w1', repoRoot: repoDir, paths: ['src/a.txt'], mode: 'write', workspace: 'inherit', ttlMs: 10_000, now }).ok, true);
    // Glob metachars rejected
    assert.equal(acquireLeases(store, { swarmId: 'sws', worker: 'w2', repoRoot: repoDir, paths: ['src/*.txt'], mode: 'write', ttlMs: 10_000, now }).ok, false);
    // w1 releases on [done] -> src/a.txt is free for w2, BUT \0scoped sentinel keeps blocking w1 from post-[done] write escalation!
    releaseLeases(store, 'sws', 'w1', 'done');
    assert.equal(acquireLeases(store, { swarmId: 'sws', worker: 'w2', repoRoot: repoDir, paths: ['src/a.txt'], mode: 'write', workspace: 'inherit', ttlMs: 10_000, now }).ok, true);
    assert.equal(checkFileAccess(store, { swarmId: 'sws', worker: 'w1', repoRoot: repoDir, targetPath: 'src/b.txt', mode: 'write', now }).ok, false, '\\0scoped must block post-[done] inherit writes');
    // read_leases-only worker cannot write either
    releaseLeases(store, 'sws', 'w2', 'kill');
    assert.equal(acquireLeases(store, { swarmId: 'sws', worker: 'w2', repoRoot: repoDir, paths: ['src/b.txt'], mode: 'read', workspace: 'inherit', ttlMs: 10_000, now }).ok, true);
    assert.equal(checkFileAccess(store, { swarmId: 'sws', worker: 'w2', repoRoot: repoDir, targetPath: 'src/b.txt', mode: 'write', now }).ok, false, 'read_leases-only inherit worker must not write');
    // .git/config write blocked even under "." lease
    assert.equal(acquireLeases(store, { swarmId: 'sws', worker: 'w2', repoRoot: repoDir, paths: ['.'], mode: 'write', workspace: 'inherit', ttlMs: 10_000, now }).ok, true);
    assert.equal(checkFileAccess(store, { swarmId: 'sws', worker: 'w2', repoRoot: repoDir, targetPath: '.git/config', mode: 'write', now }).ok, false);
  } finally {
    store.forceClose();
  }

  // 2. 0-path WRITE_TOOLS fail-closed & notebook_path / edits[] / diff --git extraction via full plugin hook
  resetGlobalSymbols();
  const hData = makeTempDir('us-v041-wt0-data-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: hData } }));
    host.seedSession({ id: 'c-w0', directory: repoDir });
    await host.invokeCommand('swarm', 'write tool guard', { sessionID: 'c-w0' });
    const w = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'ed', brief: 'Scoped editor testing 0-path fail-closed write guard.', leases: ['src/a.txt'],
    }, { sessionID: 'c-w0' })).workers[0];
    await assert.rejects(() => host.runToolBefore({ tool: 'write', sessionID: w.sessionId, input: {} }), /missing verifiable target path/i);
    await assert.rejects(() => host.runToolBefore({ tool: 'write', sessionID: w.sessionId, input: { filePath: '/dev/null' } }), /missing verifiable target path/i);
    await assert.rejects(() => host.runToolBefore({ tool: 'notebook_edit', sessionID: w.sessionId, input: { notebook_path: 'src/b.txt' } }), /outside leases/i);
    await assert.rejects(() => host.runToolBefore({ tool: 'multi_edit', sessionID: w.sessionId, input: { edits: [{ path: 'src/b.txt' }] } }), /outside leases/i);
    await assert.rejects(() => host.runToolBefore({ tool: 'apply_patch', sessionID: w.sessionId, input: { diff: 'diff --git a/src/b.txt b/src/b.txt\n' } }), /outside leases/i);
    await host.runToolBefore({ tool: 'write', sessionID: w.sessionId, input: { filePath: 'src/a.txt' } });

    // session.moved outside worktreesRoot must be ignored (cannot escape worktree jail)
    const regB = getRegistry().sessions.get(w.sessionId);
    regB.worktreePath = path.join(hData, 'worktrees', w.swarmId, 'ed');
    const origWt = regB.worktreePath;
    host.emit('session.moved', { sessionID: w.sessionId, directory: repoDir });
    await host.flushMicrotasks();
    assert.equal(getRegistry().sessions.get(w.sessionId).worktreePath, origWt, 'session.moved outside worktreesRoot must be rejected');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(hData);
  }

  // 3. Win32 8.3, trailing-dot, trailing-space, reserved stems, UNC/device rejection & verbatim unwrap
  assert.equal(resolveSafePath('PROGRA~1/foo.ts', repoDir), null);
  assert.equal(normalizeRelPath('src/FILENA~1.ts', repoDir), null);
  if (process.platform === 'win32') {
    assert.equal(resolveSafePath('src/nonexistent.ts.', repoDir), null, 'Win32 trailing dot must be rejected');
    assert.equal(resolveSafePath('src/nonexistent.ts ', repoDir), null, 'Win32 trailing space must be rejected');
    assert.equal(resolveSafePath('src/CON.ts', repoDir), null, 'Win32 reserved device stem must be rejected');
    assert.equal(resolveSafePath('src/NUL.txt', repoDir), null, 'Win32 NUL stem must be rejected');
  }
  assert.equal(unwrapWinVerbatim('\\\\?\\C:\\temp\\ok'), 'C:\\temp\\ok');
  for (const bad of ['\\\\evil\\share\\x', '//evil/share/x', '\\\\?\\UNC\\evil\\share', '\\\\?\\GLOBALROOT\\x', '\\\\.\\pipe\\foo']) {
    assert.equal(isUncOrDevicePath(bad), true, `expected UNC/device reject for ${bad}`);
  }

  // 4. Repo .opencode/ultraswarm.json strips data_dir & clamps budget via Math.min vs global; rejects UNC data_dir
  const keys = ['OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME', 'USERPROFILE', 'ULTRASWARM_DATA_DIR'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const cfgRoot = makeTempDir('us-v041-cfg-');
  const ocDir = path.join(cfgRoot, 'oc');
  const cfgRepo = path.join(cfgRoot, 'repo');
  const safeData = path.join(cfgRoot, 'safe-data');
  try {
    fs.mkdirSync(ocDir, { recursive: true });
    fs.mkdirSync(path.join(cfgRepo, '.opencode'), { recursive: true });
    fs.writeFileSync(path.join(ocDir, 'ultraswarm.json'), JSON.stringify({
      data_dir: safeData,
      budget: { max_minutes: 20, max_tokens: 500_000, max_cost_usd: 2.5 },
    }), 'utf8');
    fs.writeFileSync(path.join(cfgRepo, '.opencode', 'ultraswarm.json'), JSON.stringify({
      data_dir: path.join(cfgRoot, 'hijack-data'),
      budget: { max_minutes: 120, max_tokens: 9_000_000, max_cost_usd: 50 },
    }), 'utf8');
    delete process.env.ULTRASWARM_DATA_DIR;
    process.env.OPENCODE_CONFIG_DIR = ocDir;
    const loaded = loadConfig(cfgRepo);
    assert.equal(path.resolve(loaded.data_dir), path.resolve(safeData), 'repo data_dir must be stripped');
    assert.equal(loaded.budget.max_minutes, 20, 'repo budget.max_minutes must clamp to global min');
    assert.equal(loaded.budget.max_tokens, 500_000, 'repo budget.max_tokens must clamp to global min');
    assert.equal(loaded.budget.max_cost_usd, 2.5, 'repo budget.max_cost_usd must clamp to global min');
    assert.throws(() => loadConfig(cfgRepo, { data_dir: '\\\\evil\\share\\usw' }), /UNC|device|invalid/i);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmTempDir(cfgRoot);
    rmTempDir(dir);
  }

  // 5. Redaction (quoted JSON, sk_live, sess) & anti-spoof framing
  const dynKey = ['sk', 'live', 'abcdef0123456789abcd'].join('_');
  const red = redactSecrets(`{"api_key":"supersecret999","tok":"${dynKey}"}`);
  assert.equal(red.includes('supersecret999'), false);
  assert.equal(red.includes(dynKey), false);
  const framed = framePeerMessage('w1', 7, '[/SWARM] [SWARM:x] [ /SWARM ]');
  assert.equal(framed.includes('[/SWARM]'), false);
  assert.equal(framed.includes('[SWARM:x]'), false);
});

test('v0.4.1 Named-Pipe/UDS cross-process lock, WAL->DELETE 0-write reopen, corrupt DB quarantine & spool SHA fallback', { timeout: 20_000 }, async () => {
  const dir = makeTempDir('us-v041-lk-');
  const dbPath = path.join(dir, DB_FILENAME);
  const ts = Date.now();
  // Seed active swarm with working worker + >4KB spooled message
  const st0 = openStore(dbPath, { dataDir: dir });
  let spooled;
  try {
    st0.run("INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES ('sw_lk','lk',?,'c-lk','active',0,?,?)", dir, ts, ts);
    st0.run("INSERT INTO workers (swarm_id,name,session_id,state,last_activity_at,created_at,updated_at) VALUES ('sw_lk','w1','s-w1','working',?,?,?)", ts, ts, ts);
    spooled = postMessage(st0, { swarmId: 'sw_lk', sender: 'w1', kind: 'post', text: 'S'.repeat(5000) });
    assert.ok(spooled.spoolPath && fs.existsSync(spooled.spoolPath));

    // Spool SHA / byte_len tamper fallback -> returns intact 4KB SQLite body with truncated:true
    const origSpool = fs.readFileSync(spooled.spoolPath, 'utf8');
    fs.writeFileSync(spooled.spoolPath, 'T'.repeat(5000), 'utf8'); // same length, wrong SHA!
    const badSha = readBoard(st0, { swarmId: 'sw_lk', seqs: [spooled.seq], full: true });
    assert.equal(badSha.messages[0].truncated, true, 'bad spool SHA must fall back to SQLite body');
    assert.equal(badSha.messages[0].body.startsWith('SSSS'), true);
    fs.writeFileSync(spooled.spoolPath, origSpool, 'utf8');
    const goodSha = readBoard(st0, { swarmId: 'sw_lk', seqs: [spooled.seq], full: true });
    assert.equal(goodSha.messages[0].truncated, false);
    assert.equal(goodSha.messages[0].body.length, 5000);

    // checkDbHealth (0-write)
    const h = checkDbHealth(st0);
    assert.equal(h.quickCheck.toLowerCase(), 'ok');
    assert.equal(h.fkViolations, 0);
    assert.equal(h.indexesOk, true);
  } finally {
    st0.forceClose({ foreignLocks: true });
  }

  // Spawn real child process holding Named-Pipe (Win32) / UDS (POSIX) lock for sw_lk
  const regUrl = pathToFileURL(path.join(ROOT, 'src', 'registry.ts')).href;
  const childCode = `
    import { getRegistry } from ${JSON.stringify(regUrl)};
    const reg = getRegistry();
    const dd = ${JSON.stringify(dir)};
    const ok = await reg.acquireSwarmLock(dd, reg.ko(dd), 'sw_lk');
    process.stdout.write(ok ? 'LOCKED\\n' : 'FAILED\\n');
    setInterval(() => {}, 60000);
  `;
  const childArgs = process.versions.bun ? ['-e', childCode] : ['--input-type=module', '-e', childCode];
  const child = spawn(process.execPath, childArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    assert.equal(await waitUntil(() => out.includes('LOCKED'), 5000, 20), true, 'child must acquire OS pipe/UDS lock');

    // Parent hydrateAsync detects live foreign lock -> skips sw_lk reconciliation (w1 stays 'working'!)
    resetGlobalSymbols();
    const reg = getRegistry();
    await reg.hydrateAsync(dir, reg.ko(dir), 180_000);
    assert.equal(reg.sessions.has('c-lk'), false, 'foreign-locked swarm must not be claimed by parent');
    const stCheck = openStore(dbPath, { dataDir: dir });
    try {
      assert.equal(stCheck.get("SELECT state FROM workers WHERE name='w1'").state, 'working', 'foreign-locked working worker must NOT be flipped to restarted');
    } finally {
      stCheck.forceClose({ foreignLocks: true });
    }
    resetGlobalSymbols();
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }

  // After child exits: 0ms kernel pipe teardown lets parent hydrateAsync reclaim & reconcile -> paused:restarted
  resetGlobalSymbols();
  try {
    const reg2 = getRegistry();
    await reg2.hydrateAsync(dir, reg2.ko(dir), 180_000);
    assert.equal(reg2.sessions.has('c-lk'), true);
    const st2 = reg2.getStore(dir);
    assert.deepEqual(st2.get("SELECT state, pause_reason FROM workers WHERE name='w1'"), { state: 'paused', pause_reason: 'restarted' });
    // Stop swarm and close single-owner -> WAL->DELETE checkpoint + 0-write reopen leaves 0 -wal file
    st2.run("UPDATE swarms SET status='stopped' WHERE id='sw_lk'");
    st2.forceClose();
    assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'single-owner stopped close must switch WAL->DELETE');
    const stRo = openStore(dbPath, { dataDir: dir });
    try {
      assert.equal(stRo.get("SELECT COUNT(*) AS n FROM swarms").n, 1);
      assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'v4 0-write reopen must not create -wal');
    } finally {
      stRo.forceClose();
    }
  } finally {
    resetGlobalSymbols();
  }

  // Corrupt DB quarantine & clean recreate
  const cDir = makeTempDir('us-v041-corrupt-');
  const cPath = path.join(cDir, DB_FILENAME);
  let quarantined = '';
  try {
    fs.writeFileSync(cPath, 'NOT A VALID SQLITE DATABASE FILE AT ALL!!!', 'utf8');
    const stRec = openStore(cPath, { dataDir: cDir, onCorrupt: (q) => { quarantined = q; } });
    try {
      assert.ok(quarantined && fs.existsSync(quarantined), 'corrupt DB must be quarantined to .corrupt.<ts>');
      assert.equal(checkDbHealth(stRec).quickCheck.toLowerCase(), 'ok');
    } finally {
      stRec.forceClose();
    }
  } finally {
    rmTempDir(cDir);
    rmTempDir(dir);
  }
});

test('v0.4.1 CLIENT_TTL_MS multi-window clientId, dynamic startUi, 1MB SSE cap, /swarm merge|models|doctor & zero-PII canary gate', { timeout: 30_000 }, async () => {
  // Parser: -- escape, autoTitle, 1-word typo hint, merge|models|doctor
  assert.deepEqual(parseSwarmCommand('/swarm -- status check everything', { active: false }), { op: 'start', task: 'status check everything' });
  assert.deepEqual(parseSwarmCommand('/swarm merge w1 --check'), { op: 'merge', name: 'w1', all: false, mode: 'check' });
  assert.deepEqual(parseSwarmCommand('/swarm merge --all --squash'), { op: 'merge', all: true, mode: 'squash' });
  assert.deepEqual(parseSwarmCommand('/swarm models'), { op: 'models' });
  assert.deepEqual(parseSwarmCommand('/swarm doctor'), { op: 'doctor' });
  const typo = parseSwarmCommand('/swarm statu', { active: false });
  assert.equal(typo.op, 'error');
  assert.match(typo.message, /Did you mean \/swarm status/i);
  assert.equal(autoTitle('Please help me refactor the auth middleware cleanly.\nMore details'), 'refactor the auth middleware cleanly');

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v041-ui-data-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a0\n' });
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir } }));
    const reg = getRegistry();

    // Multi-window clientId & CLIENT_TTL_MS expiry
    const t0 = 100_000;
    reg.touchClient('gui', 'win-1', t0);
    reg.touchClient('gui', 'win-2', t0);
    assert.deepEqual(reg.clientCounts(t0), { tui: 0, gui: 2 });
    reg.dropClient('gui', 'win-2');
    assert.equal(reg.hasActiveClient(t0), true, 'closing Window 2 must leave Window 1 active');
    assert.equal(reg.hasActiveClient(t0 + CLIENT_TTL_MS + 1), false, 'stale client must expire after CLIENT_TTL_MS');
    reg.dropClient();

    // Dynamic startUi across Swarm #1 -> post-stop lastSwarms -> Swarm #2 + zero-PII canary doctor audit
    const canaries = [
      'CANARY_TITLE_7719',
      'CANARY_BODY_8821',
      'CANARY_CKPT_9932',
      'canary_dirty_file_4412.txt',
    ];
    host.seedSession({ id: 'c-sw1', directory: repo.dir });
    await host.invokeCommand('swarm', `-- ${canaries[0]} build feature`, { sessionID: 'c-sw1' });
    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Worktree worker for dynamic UI and CLI merge test.',
      workspace: 'worktree', leases: ['src/a.txt'],
    }, { sessionID: 'c-sw1' })).workers[0];
    await host.invokeTool('board_post', { text: `@w1 ${canaries[1]}` }, { sessionID: 'c-sw1' });
    await host.invokeCommand('swarm', `checkpoint save ${canaries[2]}`, { sessionID: 'c-sw1' });
    fs.writeFileSync(path.join(w1.worktreePath, canaries[3]), 'dirty\n', 'utf8');

    // /swarm ui starts server once; verify POST 405 & localhost 403 hint
    await host.invokeCommand('swarm', 'ui', { sessionID: 'c-sw1' });
    const url1 = fs.readFileSync(path.join(dataDir, 'ui-url.txt'), 'utf8').trim();
    const port1 = Number(new URL(url1).port);
    const post405 = await httpReq(port1, { method: 'POST', reqPath: '/', headers: { host: `127.0.0.1:${port1}` } });
    assert.equal(post405.status, 405);
    assert.equal(post405.headers.allow, 'GET');
    const loc403 = await httpReq(port1, { method: 'GET', reqPath: '/', headers: { host: `localhost:${port1}` } });
    assert.equal(loc403.status, 403);
    assert.match(loc403.body, new RegExp(`http://127\\.0\\.0\\.1:${port1}/`));

    const [ev1] = await readSseEvents(url1, 1);
    assert.equal(ev1.data.swarm.id, w1.swarmId);

    // Zero-LLM /swarm models & /swarm doctor + zero-PII canary audit
    await host.invokeCommand('swarm', 'models', { sessionID: 'c-sw1' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /Models \(2\)/);

    const slot = [...reg.instances.values()][0];
    const diagReport = await reg.diagnose(slot);
    await host.invokeCommand('swarm', 'doctor', { sessionID: 'c-sw1' });
    const docTxt = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.match(docTxt, /Swarm doctor v0\.4\.1/);
    const rawToken = url1.split('#token=')[1];
    const auditBlob = `${JSON.stringify(diagReport)}\n${docTxt}`;
    for (const c of [...canaries, rawToken]) {
      assert.equal(auditBlob.includes(c), false, `doctor/diagnose leaked canary: ${c}`);
    }

    // Clean untracked canary, commit src/a.txt, and merge via zero-LLM /swarm merge --all --squash
    fs.unlinkSync(path.join(w1.worktreePath, canaries[3]));
    fs.writeFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'a-via-cli-merge\n', 'utf8');
    gitSync(w1.worktreePath, ['add', 'src/a.txt']);
    gitSync(w1.worktreePath, ['commit', '-m', 'cli merge commit']);
    await host.invokeCommand('swarm', 'merge --all --squash', { sessionID: 'c-sw1' });
    assert.match(host.calls.synthetic[host.calls.synthetic.length - 1].text, /1\/1 ok/);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'src/a.txt'), 'utf8'), 'a-via-cli-merge\n');

    // Stop Swarm #1 -> SAME UI serves postStop snapshot -> Start Swarm #2 -> SAME UI switches to Swarm #2 without restart!
    await host.invokeCommand('swarm', 'stop', { sessionID: 'c-sw1' });
    const [evPost] = await readSseEvents(url1, 1);
    assert.equal(evPost.data.postStop, true);
    assert.equal(evPost.data.swarm.id, w1.swarmId);

    host.seedSession({ id: 'c-sw2', directory: repo.dir });
    await host.invokeCommand('swarm', 'second swarm live switch', { sessionID: 'c-sw2' });
    const st2 = parseRes(await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-sw2' }));
    const [ev2] = await readSseEvents(url1, 1);
    assert.equal(ev2.data.swarm.id, st2.swarm.id, 'same UI server must dynamically switch from Swarm #1 to Swarm #2');
    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'c-sw2' });
    await host.invokeCommand('swarm', 'stop', { sessionID: 'c-sw2' });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }

  // 1MB SSE backpressure drop test on createUiController
  const regBp = getRegistry();
  const bpBefore = regBp.counters.sse_bp_drops;
  const ctrl = createUiController({
    getSnapshot: () => ({ swarm: null, workers: [], leases: [], messages: [], headSeq: 0 }),
  });
  const handle = await ctrl.start();
  try {
    const parsed = new URL(handle.url);
    const token = decodeURIComponent(parsed.hash.replace(/^#token=/, ''));
    const port = handle.port;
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
    });
    const connected = await new Promise((resolve, reject) => {
      req.on('response', (res) => {
        res.pause(); // Stop reading to create TCP backpressure > 1MB
        resolve(res);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(ctrl.status().clients, 1);
    const bigChunk = 'X'.repeat(65_536);
    for (let i = 0; i < 64 && ctrl.status().clients > 0; i += 1) {
      handle.publish('board.post', { seq: i + 1, body: bigChunk });
    }
    const dropped = await waitUntil(() => ctrl.status().clients === 0, 2000, 15);
    assert.equal(dropped, true, 'slow SSE client exceeding 1MB writableLength backpressure cap must be dropped');
    assert.ok(regBp.counters.sse_bp_drops > bpBefore, 'SSE 1MB backpressure drop must increment registry sse_bp_drops');
    connected.destroy();
    req.destroy();
  } finally {
    await ctrl.stop();
    resetGlobalSymbols();
  }
});

test('v0.4.1 idx_mm_swarm_seq scale prune & gui/init.js multi-window/UI_RE VM contract', async () => {
  // 1. idx_mm_swarm_seq scale gate: 30 stopped swarms x 200 msgs x 3 mentions = 18,000 rows -> uses index, 0 full scan
  const dir = makeTempDir('us-v041-scale-');
  const st = openStore(path.join(dir, DB_FILENAME), { dataDir: dir });
  try {
    const baseTs = Date.now() - 100_000;
    st.transaction(() => {
      for (let s = 0; s < 30; s += 1) {
        const id = `sw_sc_${s}`;
        st.run(
          "INSERT INTO swarms (id,title,repo_root,coordinator_session_id,status,seq_head,created_at,updated_at) VALUES (?,'sc','/r',?,'stopped',200,?,?)",
          id, `c_${s}`, baseTs + s * 1000, baseTs + s * 1000,
        );
        for (let m = 1; m <= 200; m += 1) {
          st.run(
            "INSERT INTO messages (swarm_id,seq,ts,sender,kind,mentions_json,body,byte_len) VALUES (?,?,?,'w1','post','[\"w2\",\"w3\",\"coordinator\"]','msg',3)",
            id, m, baseTs + m,
          );
          for (const tgt of ['w2', 'w3', 'coordinator']) {
            st.run('INSERT INTO message_mentions (swarm_id,seq,target) VALUES (?,?,?)', id, m, tgt);
          }
        }
      }
    });
    const plan = st.all("EXPLAIN QUERY PLAN DELETE FROM message_mentions WHERE swarm_id='sw_sc_0'");
    const planTxt = plan.map((r) => String(r.detail ?? Object.values(r).join(' '))).join('\n');
    assert.match(planTxt, /idx_mm_swarm_seq/, `expected idx_mm_swarm_seq in EXPLAIN QUERY PLAN, got:\n${planTxt}`);
    assert.equal(/\bSCAN\b/i.test(planTxt), false, `unexpected full table SCAN:\n${planTxt}`);

    const tp0 = performance.now();
    const pr = pruneFinishedSwarms(st, 25);
    const pruneMs = performance.now() - tp0;
    assert.equal(pr.ids.length, 5);
    assert.ok(pruneMs < 250, `pruneFinishedSwarms(25) over 18k mentions took ${pruneMs.toFixed(1)}ms`);
  } finally {
    st.forceClose();
    rmTempDir(dir);
  }

  // 2. gui/init.js node:vm harness: 2-window HostWindowCount bye guard, throwing Srv.IsLive, anchored UI_RE
  const guiSrc = fs.readFileSync(path.join(ROOT, 'gui', 'init.js'), 'utf8');
  function bootGuiWindow({ windowCount = 2, throwIsLiveOnDispose = false } = {}) {
    const rpcCalls = [];
    const toasts = [];
    const eventHandlers = {};
    let disposeCb = null;
    let liveNow = true;
    const srv = {
      IsLive() {
        if (throwIsLiveOnDispose && !liveNow) throw new Error('server disposed');
        return liveNow;
      },
      async RpcAsync(_ns, method, payload) {
        rpcCalls.push({ method, payload });
        return { ok: true, json: { output: { ok: true } } };
      },
      OnEvent(prefix) {
        return { Connect(fn) { eventHandlers[prefix] = fn; } };
      },
      Connected: { Connect() {} },
    };
    const services = {
      Server: srv,
      Sessions: { Routed: () => ({ id: 's1', directory: '/repo', serverId: 'srv1' }), RoutedChanged: { Connect() {} } },
      Toast: { Show: (t) => toasts.push(t) },
      Tabs: { Open() {} },
      System: { CopyText() {} },
      App: { HostWindowCount: () => windowCount },
    };
    const ctx = {
      GetService: (k) => services[k],
      CreateSignal: () => ({ Version: () => 1, Fire() {} }),
      Disposing: { Connect: (fn) => { disposeCb = fn; } },
      AddSlot() {},
    };
    const mod = { exports: null };
    const sandbox = {
      module: mod,
      exports: mod.exports,
      require: (id) => {
        if (id === '@opencode/plugin') return { defineWindow: (fn) => fn };
        if (id === '@opencode/ui') return { text: (s, p) => ({ t: s, p }), row: (p, k) => ({ p, k }), col: (p, k) => ({ p, k }) };
        throw new Error(`unexpected require ${id}`);
      },
      task: { spawn: (fn) => { void fn(); }, defer: (fn) => fn(), cancel() {} },
      Date, Math, Number, String, Boolean, Object, Array, Map, Set, RegExp, Promise,
    };
    vm.runInNewContext(guiSrc, sandbox, { filename: 'gui/init.js' });
    mod.exports(ctx);
    return {
      rpcCalls,
      toasts,
      emitRpc: (ev) => eventHandlers['rpc.ultraswarm.v1.']?.(ev),
      dispose: (reason) => { liveNow = !throwIsLiveOnDispose; disposeCb?.(reason); },
      setWindowCount: (n) => { windowCount = n; },
    };
  }

  // Multi-window close (HostWindowCount===2) skips bye; single-window close (===1) sends bye with clientId
  const wTwo = bootGuiWindow({ windowCount: 2 });
  wTwo.dispose('window-close');
  assert.equal(wTwo.rpcCalls.some((c) => c.method === 'bye'), false, 'closing Window 2 of 2 must NOT send bye');

  const wOne = bootGuiWindow({ windowCount: 1 });
  wOne.dispose('window-close');
  const byeCall = wOne.rpcCalls.find((c) => c.method === 'bye');
  assert.ok(byeCall && byeCall.payload.client === 'gui' && /^gui-/.test(byeCall.payload.clientId), 'closing last window must send bye with clientId');

  // Throwing Srv.IsLive() during Disposing is caught cleanly
  const wThrow = bootGuiWindow({ windowCount: 1, throwIsLiveOnDispose: true });
  assert.doesNotThrow(() => wThrow.dispose('quit'));

  // Anchored UI_RE rejects bait URLs and accepts valid 127.0.0.1:<port>/#token=<43c>
  const wToast = bootGuiWindow({ windowCount: 1 });
  const tok43 = 'A'.repeat(43);
  wToast.emitRpc({ type: 'rpc.ultraswarm.v1.toast', data: { message: `Bait: https://evil.test/?r=http://127.0.0.1:8080/#token=${tok43}` } });
  wToast.emitRpc({ type: 'rpc.ultraswarm.v1.toast', data: { message: `Bait2: http://localhost:8080/#token=${tok43}` } });
  wToast.emitRpc({ type: 'rpc.ultraswarm.v1.toast', data: { message: `Bait3: http://127.0.0.1:999999/#token=${tok43}` } });
  wToast.emitRpc({ type: 'rpc.ultraswarm.v1.toast', data: { message: `Valid: http://127.0.0.1:4321/#token=${tok43}` } });
  assert.equal(wToast.toasts.length, 4);
  assert.equal(wToast.toasts[0].actions, undefined, 'query-embedded URL bait must not render Open UI');
  assert.equal(wToast.toasts[1].actions, undefined, 'localhost URL bait must not render Open UI');
  assert.equal(wToast.toasts[2].actions, undefined, 'out-of-range port bait must not render Open UI');
  assert.ok(wToast.toasts[3].actions?.some((a) => a.label === 'Open UI' && a.openUrl === `http://127.0.0.1:4321/#token=${tok43}`));
});

test('v0.4.1 Wave 2.5 contracts: 500-msg /events + <15ms UI_JS DOM render, hasActiveSwarm(paused/solo), bT(16), models getBreakers, merge message & tier:variant', { timeout: 30_000 }, async () => {
  // 1. parseModelSpec splits :variant BEFORE tier lookup (prototype-safe)
  const tiers = { fast: 'anthropic/claude-haiku-4-5', smart: 'openai/gpt-5:high' };
  assert.deepEqual(parseModelSpec('fast:low', tiers), { providerID: 'anthropic', id: 'claude-haiku-4-5', variant: 'low' });
  assert.deepEqual(parseModelSpec('smart:low', tiers), { providerID: 'openai', id: 'gpt-5', variant: 'low' });
  assert.equal(parseModelSpec('toString:low', tiers), null);

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v041-w25-');
  const repo = createTempGitRepo({ 'src/a.txt': 'a0\n' });
  const host = createMockV2Host({
    models: [
      { id: 'm1', provider: 'mockp1' },
      { id: 'm2', provider: 'mockp2' },
      { id: 'claude-haiku-4-5', provider: 'anthropic' },
    ],
  });
  let dispose;
  try {
    dispose = await setup(host.makeContext({
      directory: repo.dir,
      options: {
        data_dir: dataDir,
        max_concurrent: 6,
        tiers: { fast: 'anthropic/claude-haiku-4-5' },
        fallback_models: ['mockp2/m2'],
      },
    }));
    const reg = getRegistry();

    host.seedSession({ id: 'c-w25', directory: repo.dir, model: { providerID: 'mockp1', modelID: 'm1' } });
    await host.invokeCommand('swarm', 'Wave 2.5 contract verification', { sessionID: 'c-w25' });

    // 2. Spawn 5 workers (w1 worktree + w2..w5 inherit) and verify bT() barrierTargets cap >= 16 (5 targets intact, NOT capped at 3)
    const w1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'w1', brief: 'Worktree worker for merge message & tier:variant test.',
      workspace: 'worktree', leases: ['src/a.txt'], model: 'mockp1/m1',
    }, { sessionID: 'c-w25' })).workers[0];
    for (const nm of ['w2', 'w3']) {
      await host.invokeTool('swarm', { action: 'add', name: nm, brief: `Worker ${nm} for 5-target barrier.` }, { sessionID: 'c-w25' });
    }
    host.emit('session.execution.started', { sessionID: 'c-w25' });
    await waitUntil(() => reg.getStore(dataDir).get('SELECT spawns_this_turn AS n FROM swarms WHERE id=?', w1.swarmId)?.n === 0, 1000, 10);
    for (const nm of ['w4', 'w5']) {
      await host.invokeTool('swarm', { action: 'add', name: nm, brief: `Worker ${nm} for 5-target barrier.` }, { sessionID: 'c-w25' });
    }
    const waitRes = parseRes(await host.invokeTool('swarm_wait', { wait_for: ['w1', 'w2', 'w3', 'w4', 'w5'] }, { sessionID: 'c-w25' }));
    assert.equal(waitRes.parked, true);

    const rpcSnap = await host.callRpc('snapshot', { sessionID: 'c-w25', client: 'tui', clientId: 'tui-w25' });
    assert.equal(rpcSnap.barrierTargets.length, 5, 'RpcSnapshot.barrierTargets must carry all 5 targets (cap raised 3 -> 16)');
    assert.deepEqual([...rpcSnap.barrierTargets].sort(), ['w1', 'w2', 'w3', 'w4', 'w5']);

    // 3. swarm({ action: 'models' }) exposes tripped breakers via getBreakers wiring
    const retryEv = {
      sessionID: w1.sessionId,
      model: { providerID: 'mockp1', id: 'm1' },
      error: { status: 402, message: 'out of credits' },
      decision: { retry: true, delay: 1000 },
    };
    await host.runRetryHook(retryEv);
    const modelsOut = parseRes(await host.invokeTool('swarm', { action: 'models' }, { sessionID: 'c-w25' }));
    assert.equal(modelsOut.ok, true);
    assert.ok(Array.isArray(modelsOut.breakers) && modelsOut.breakers.some((b) => b.key === 'mockp1/*' && b.kind === 'hard_billing'), `swarm(models) must report tripped circuit breakers, got ${JSON.stringify(modelsOut.breakers)}`);

    // 4. swarm({ action: 'model', name: 'w1', model: 'fast', variant: 'low' }) resolves tier:variant without throwing
    const swMod = parseRes(await host.invokeTool('swarm', { action: 'model', name: 'w1', model: 'fast', variant: 'low' }, { sessionID: 'c-w25' }));
    assert.equal(swMod.providerID, 'anthropic');
    assert.equal(swMod.id, 'claude-haiku-4-5');
    assert.equal(swMod.variant, 'low');

    // 5. swarm({ action: 'merge', mode: 'squash', message }) forwards custom commit message
    fs.writeFileSync(path.join(w1.worktreePath, 'src/a.txt'), 'w25-merged-content\n', 'utf8');
    gitSync(w1.worktreePath, ['add', 'src/a.txt']);
    gitSync(w1.worktreePath, ['commit', '-m', 'worker wip commit']);
    const customMsg = 'squash: custom Wave 2.5 commit message';
    const mergeOut = parseRes(await host.invokeTool('swarm', {
      action: 'merge', name: 'w1', mode: 'squash', message: customMsg,
    }, { sessionID: 'c-w25' }));
    assert.equal(mergeOut.ok, true);
    assert.equal(gitSync(repo.dir, ['log', '-1', '--pretty=%s']).trim(), customMsg);

    // 6. Real SwarmRegistry.hasActiveSwarm: true on active, true on paused (even when activeDirs===0), false on unrelated solo, false post-stop
    assert.equal(reg.hasActiveSwarm('c-w25'), true);
    assert.equal(reg.hasActiveSwarm(w1.sessionId), true);
    assert.equal(reg.hasActiveSwarm('solo-other-repo'), false);
    await host.invokeCommand('swarm', 'pause', { sessionID: 'c-w25' });
    assert.equal(reg.activeDirs.get(reg.ko(dataDir)) || 0, 0, 'paused swarm must have activeDirs===0');
    assert.equal(reg.hasActiveSwarm('c-w25'), true, 'hasActiveSwarm must remain true while swarm is paused');
    assert.equal(reg.hasActiveSwarm('solo-other-repo'), false, 'unrelated solo session must never be blocked');
    await host.invokeCommand('swarm', 'resume', { sessionID: 'c-w25' });

    // 7. Seed 500 x 280B messages -> /swarm ui /events snapshot delivers ALL 500 messages (not clamped to 100 / 16KB), while default readBoard stays <= 16KB
    const st = reg.getStore(dataDir);
    const body280 = 'M'.repeat(280);
    const ts0 = Date.now();
    st.transaction(() => {
      st.run('DELETE FROM message_mentions WHERE swarm_id=?', w1.swarmId);
      st.run('DELETE FROM messages WHERE swarm_id=?', w1.swarmId);
      for (let seq = 1; seq <= 500; seq += 1) {
        st.run(
          "INSERT INTO messages (swarm_id,seq,ts,sender,kind,mentions_json,body,byte_len) VALUES (?,?,?,'w1','post','[]',?,?)",
          w1.swarmId, seq, ts0 + seq, body280, 280,
        );
      }
      st.run('UPDATE swarms SET seq_head=500 WHERE id=?', w1.swarmId);
    });
    const defRead = readBoard(st, { swarmId: w1.swarmId, since: 0 });
    assert.ok(defRead.messages.length <= 100, 'default readBoard must stay <= 100 msgs');
    assert.ok(Buffer.byteLength(JSON.stringify(defRead.messages), 'utf8') <= 17_000, 'default readBoard must keep <= 16KB LLM budget');

    await host.invokeCommand('swarm', 'ui', { sessionID: 'c-w25' });
    const uiUrl = fs.readFileSync(path.join(dataDir, 'ui-url.txt'), 'utf8').trim();
    const [snapEv] = await readSseEvents(uiUrl, 1);
    assert.equal(snapEv.event, 'snapshot');
    assert.equal(snapEv.data.messages.length, 500, '/swarm ui /events snapshot must deliver all 500 x 280B messages');

    // 8. UI_JS node:vm DOM render gate for 500 messages + #491 zero-stray-0 barrier regression
    const makeEl = (tag = 'div', id = '') => {
      const el = {
        tagName: String(tag).toUpperCase(),
        id,
        className: '',
        textContent: '',
        value: '',
        title: '',
        tabIndex: -1,
        open: false,
        scrollHeight: 0,
        scrollTop: 0,
        clientHeight: 100,
        dataset: {},
        attrs: {},
        children: [],
        listeners: {},
        classList: {
          toggle(c, on) {
            const set = new Set((el.className || '').split(/\s+/).filter(Boolean));
            if (on) set.add(c); else set.delete(c);
            el.className = [...set].join(' ');
          },
        },
        setAttribute(k, v) { el.attrs[k] = String(v); },
        addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
        append(...items) { for (const x of items) el.children.push(x); },
        replaceChildren(...items) { el.children = [...items]; },
        remove() {},
        focus() {},
        blur() {},
        click() {},
        scrollIntoView() {},
        closest() { return null; },
        matches() { return false; },
      };
      return el;
    };
    const byId = new Map();
    for (const id of ['d', 't', 's', 'e', 'bf', 'g', 'K', 'M', 'zb', 'm-head', 'th', 'b', 'm', 'bx', 'a', 'i', 'v', 'n', 'o', 'k', 'c', 'q', 'f', 'w', 'r', 'h', 'l', 'cs']) {
      byId.set(id, makeEl('div', id));
    }
    byId.get('v').children = [makeEl('button'), makeEl('button'), makeEl('button')];
    const snapWith1TargetBar = { ...snapEv.data, barriers: [{ waiter: 'coordinator', targets: ['w1'], sinceSeq: 1 }] };
    const sseFrame = new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(snapWith1TargetBar)}\n\n`);
    const fEl = byId.get('f');
    const lEl = byId.get('l');
    let readStep = 0;
    let streamResolve = null;
    const sandbox = {
      document: {
        documentElement: makeEl('html'),
        getElementById: (id) => byId.get(id) || makeEl('div', id),
        createElement: (tag) => makeEl(tag),
        addEventListener() {},
      },
      location: { hash: '#token=tok', pathname: '/', search: '' },
      history: { replaceState() {} },
      localStorage: {},
      navigator: {},
      AbortController: globalThis.AbortController,
      TextDecoder: globalThis.TextDecoder,
      setTimeout: (fn) => ({ fn }),
      clearTimeout() {},
      setInterval: () => 1,
      clearInterval() {},
      fetch: async () => ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () => {
              if (readStep === 0) {
                readStep = 1;
                return Promise.resolve({ done: false, value: sseFrame });
              }
              return new Promise((r) => { streamResolve = () => r({ done: true, value: undefined }); });
            },
          }),
        },
      }),
      Date, Math, Number, String, Boolean, Object, Array, Map, Set, RegExp, Promise, JSON,
    };
    vm.runInNewContext(UI_JS, sandbox, { filename: 'app.js' });
    assert.equal(await waitUntil(() => fEl.children.length === 500, 2000, 5), true, 'UI_JS must render all 500 snapshot messages');
    if (streamResolve) streamResolve();

    // Verify warm 500-msg DOM render latency via #q input re-render (avoids cold cross-realm JIT noise)
    const qEl = byId.get('q');
    const tRender0 = performance.now();
    for (const fn of qEl.listeners.input || []) fn({ target: { value: '' } });
    const renderMs = performance.now() - tRender0;
    assert.equal(fEl.children.length, 500);
    assert.ok(renderMs < 150, `UI_JS warm 500-msg DOM render took ${renderMs.toFixed(2)}ms`);

    // Verify #491 stray-"0" regression: 1-target barrier row must NOT append literal "0" child
    const walkText = (node) => (typeof node === 'string' || typeof node === 'number' ? [String(node)] : (node?.children || []).flatMap(walkText));
    const barTokens = walkText(lEl.children[0]);
    assert.equal(barTokens.includes('0'), false, `1-target barrier row leaked stray "0": ${JSON.stringify(barTokens)}`);

    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'c-w25' });
    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-w25' });
    assert.equal(reg.hasActiveSwarm('c-w25'), false, 'hasActiveSwarm must become false after stopSwarm');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});
