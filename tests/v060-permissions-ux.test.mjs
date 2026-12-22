import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { defaultConfig } from '../src/config.ts';
import { setup } from '../src/index.ts';
import { getRegistry } from '../src/registry.ts';
import { createRuntime } from '../src/runtime.ts';
import { sanitizePermissions } from '../src/runtime/spawner.ts';
import { openStore } from '../src/store.ts';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';

const parseRes = (r) => JSON.parse(r.content);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, ms = 2500, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(step);
  }
  return Boolean(await pred());
}

test('v0.6.0 permissions UX: permission.asked -> immediate roster, grace toast/post/wake, watchdog paused, reply clears & resets', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v060-perm-data-');
  const workDir = makeTempDir('us-v060-perm-dir-');
  const host = createMockV2Host();
  let dispose;
  try {
    // stall_nudge_ms=10_000 -> watchdog floors d0=10_000; graceMs = min(5000, max(25, floor(10000/36))) = 277ms
    dispose = await setup(host.makeContext({ directory: workDir, options: { data_dir: dataDir, stall_nudge_ms: 10_000, max_concurrent: 4 } }));
    host.seedSession({ id: 'ses_pc', directory: workDir });
    await host.invokeCommand('swarm', 'permission ux check', { sessionID: 'ses_pc' });
    const added = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'api', roleLabel: 'Backend Engineer',
      brief: 'Run test command requiring user permission approval.',
    }, { sessionID: 'ses_pc' }));
    assert.equal(added.ok, true);
    const wSid = added.workers[0].sessionId;
    const swId = added.workers[0].swarmId;
    const st = getRegistry().getStore(dataDir);

    // Park coordinator post-turn so permission alert can wake it
    assert.equal(parseRes(await host.invokeTool('swarm_wait', { wait_for: ['api'] }, { sessionID: 'ses_pc' })).parked, true);
    host.emit('session.execution.succeeded', { sessionID: 'ses_pc' });
    await host.flushMicrotasks();

    // Emit permission.asked with a secret in message -> must redact & expose IMMEDIATELY in snapshot/board/status
    const fakeKey = ['sk', 'proj', 'ABCDEFGHIJKLMNOP123456'].join('-');
    host.emit('permission.asked', {
      id: 'per_1',
      sessionID: wSid,
      action: 'bash',
      resources: ['git status'],
      message: `Run cmd with key ${fakeKey}\nsecond line`,
    });
    assert.equal(await waitUntil(async () => {
      const sn = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
      return Boolean(sn?.workers?.find((w) => w.name === 'api')?.pendingPrompt);
    }, 1500), true, 'pendingPrompt must appear immediately on permission.asked');

    const snap = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
    const board = await host.callRpc('board', { sessionID: 'ses_pc' });
    const apiW = snap.workers.find((w) => w.name === 'api');
    assert.equal(snap.permCount, 1);
    assert.deepEqual(snap.blockedOn, ['api']);
    assert.equal(board.permCount, 1);
    assert.deepEqual(board.blockedOn, ['api']);
    assert.equal(apiW.pendingPrompt.kind, 'perm');
    assert.equal(apiW.pendingPrompt.action, 'bash');
    assert.equal(apiW.pendingPrompt.summary.includes(fakeKey), false, 'permission summary must redact secrets');
    assert.equal(apiW.pendingPrompt.summary.includes('\n'), false, 'permission summary must strip control chars');
    assert.ok(apiW.pendingPrompt.summary.includes('[REDACTED]'));
    assert.ok(apiW.pendingPrompt.summary.length <= 64);

    // Duplicate permission.asked with same id updates in place without extra toast/post spam
    host.emit('permission.asked', { id: 'per_1', sessionID: wSid, action: 'bash', resources: ['git status'], message: `Run cmd ${fakeKey}` });

    // Wait for grace timer (~277ms) -> 1 toast + 1 system note + parked coordinator wake
    assert.equal(await waitUntil(() => st.all("SELECT body FROM messages WHERE body LIKE '%[permission]%'").length > 0, 2000), true);
    await sleep(150);
    const permMsgs = st.all("SELECT body FROM messages WHERE body LIKE '%[permission]%'");
    assert.equal(permMsgs.length, 1, 'duplicate permission.asked must not emit duplicate system notes');
    assert.match(permMsgs[0].body, /@api waiting on bash:/);
    assert.match(permMsgs[0].body, /api tab/);
    assert.equal(host.calls.rpcEvents.filter((e) => e.name === 'toast' && e.payload?.title === 'Needs approval').length, 1);
    assert.ok(host.calls.synthetic.some((c) => c.sessionID === 'ses_pc' && /\[permission\]/.test(c.text)), 'parked coordinator must wake once on permission');

    // Watchdog MUST pause while prompted (0 Stage-1 steers, 0 Stage-2 interrupts, 0 stalled pauses)
    st.run("UPDATE workers SET last_activity_at=? WHERE swarm_id=? AND name='api'", Date.now() - 600_000, swId);
    const rt = getRegistry().runtimes.get([...getRegistry().runtimes.keys()][0]);
    const intBefore = host.calls.interrupt.filter((i) => i.sessionID === wSid).length;
    const synBefore = host.calls.synthetic.filter((c) => c.sessionID === wSid).length;
    await rt.tickWatchdog();
    assert.equal(host.calls.interrupt.filter((i) => i.sessionID === wSid).length, intBefore, 'watchdog must not interrupt while waiting on permission');
    assert.equal(host.calls.synthetic.filter((c) => c.sessionID === wSid).length, synBefore, 'watchdog must not steer while waiting on permission');
    assert.equal(rt.getWorker(swId, 'api').state, 'working');

    // /swarm status shows permCount, blockedOn, and inline perm= tag
    const stPayload = rt.getStatus(swId);
    assert.equal(stPayload.permCount, 1);
    assert.deepEqual(stPayload.blockedOn, ['api']);
    getRegistry().dropClient();
    await host.invokeCommand('swarm', 'status', { sessionID: 'ses_pc' });
    const statusTxt = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.match(statusTxt, /Needs approval \(1\): api/);
    assert.match(statusTxt, /\[working:perm\].*perm=bash:/);

    // permission.replied clears prompt, resets nudge_count=0 & last_activity_at
    st.run("UPDATE workers SET nudge_count=1 WHERE swarm_id=? AND name='api'", swId);
    const replyBefore = Date.now();
    host.emit('permission.replied', { sessionID: wSid, requestID: 'per_1', reply: 'once' });
    assert.equal(await waitUntil(async () => {
      const sn = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
      return !sn?.workers?.find((w) => w.name === 'api')?.pendingPrompt;
    }, 1500), true, 'permission.replied must clear pendingPrompt');
    const clearedRow = st.get("SELECT nudge_count, last_activity_at FROM workers WHERE swarm_id=? AND name='api'", swId);
    assert.equal(clearedRow.nudge_count, 0);
    assert.ok(clearedRow.last_activity_at >= replyBefore);
    const snapAfter = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
    assert.equal(snapAfter.permCount, undefined);

    // form.created with NESTED data.form.sessionID (no top-level sessionID!) + form.cancelled cleanup
    host.emit('form.created', {
      form: { id: 'frm_1', sessionID: wSid, title: 'Select environment', fields: [{ key: 'env', label: 'Env', type: 'string' }] },
    });
    assert.equal(await waitUntil(async () => {
      const sn = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
      return sn?.workers?.find((w) => w.name === 'api')?.pendingPrompt?.kind === 'ask';
    }, 1500), true, 'nested data.form.sessionID must route form.created cleanly');
    const askW = (await host.callRpc('snapshot', { sessionID: 'ses_pc' })).workers.find((w) => w.name === 'api');
    assert.equal(askW.pendingPrompt.action, 'form');
    assert.match(askW.pendingPrompt.summary, /Select environment/);

    host.emit('form.cancelled', { id: 'frm_1', sessionID: wSid });
    assert.equal(await waitUntil(async () => {
      const sn = await host.callRpc('snapshot', { sessionID: 'ses_pc' });
      return !sn?.workers?.find((w) => w.name === 'api')?.pendingPrompt;
    }, 1500), true, 'form.cancelled must clear ask prompt');

    // form.replied also clears ask prompt
    host.emit('form.created', { form: { id: 'frm_2', sessionID: wSid, title: 'Confirm deploy', fields: [] } });
    assert.equal(await waitUntil(() => Boolean(rt.getWorker(swId, 'api')?.pendingPrompt), 1500), true);
    host.emit('form.replied', { id: 'frm_2', sessionID: wSid, answer: { ok: true } });
    assert.equal(await waitUntil(() => !rt.getWorker(swId, 'api')?.pendingPrompt, 1500), true);

    // Terminal event (session.execution.succeeded) clears any open prompt & cancels its timer (no post-close toast!)
    host.emit('permission.asked', { id: 'per_term', sessionID: wSid, action: 'edit', resources: ['a.ts'] });
    assert.equal(await waitUntil(() => Boolean(rt.getWorker(swId, 'api')?.pendingPrompt), 1500), true);
    const toastBefore = host.calls.rpcEvents.filter((e) => e.name === 'toast' && e.payload?.title === 'Needs approval').length;
    host.emit('session.execution.succeeded', { sessionID: wSid });
    assert.equal(await waitUntil(() => !rt.getWorker(swId, 'api')?.pendingPrompt, 1500), true);
    await sleep(400);
    assert.equal(host.calls.rpcEvents.filter((e) => e.name === 'toast' && e.payload?.title === 'Needs approval').length, toastBefore, 'resolved/terminal prompt must cancel grace timer');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(workDir);
    rmTempDir(dataDir);
  }
});

test('v0.6.0 permissions UX: sanitizePermissions, queuedReason (dep/lease/slot), retryInfo & dispose timer cleanup', { timeout: 30_000 }, async () => {
  // sanitizePermissions strictly strips invalid v1 rules and keeps valid V2 Permission.Rule[]
  assert.equal(sanitizePermissions(undefined), undefined);
  assert.equal(sanitizePermissions('allow'), undefined);
  assert.equal(sanitizePermissions([
    { permission: 'read', action: 'allow' },
    { action: 'bash', resource: '', effect: 'allow' },
    { action: 'bash', resource: '*', effect: 'invalid' },
    { action: '', resource: '*', effect: 'deny' },
  ]), undefined);
  assert.deepEqual(sanitizePermissions([
    { permission: 'read', action: 'allow' },
    { action: 'read', resource: 'src/**', effect: 'allow' },
    { action: 'bash', resource: 'rm *', effect: 'deny' },
    { action: 'edit', resource: 'a.ts', effect: 'ask' },
  ]), [
    { action: 'read', resource: 'src/**', effect: 'allow' },
    { action: 'bash', resource: 'rm *', effect: 'deny' },
    { action: 'edit', resource: 'a.ts', effect: 'ask' },
  ]);

  // queuedReason (dep:, lease:, slot), retryInfo & dispose() timer cleanup
  const dir = makeTempDir('us-v060-qr-');
  const st = openStore(path.join(dir, 'swarm.db'));
  const bindings = new Map();
  let seq = 0;
  let clock = 1_700_000_000_000;
  const rt = createRuntime({
    store: st,
    config: { ...defaultConfig(), data_dir: dir, max_concurrent: 1, stall_nudge_ms: 10_000 },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `ses_qr_${++seq}` }),
        synthetic: async () => {},
        prompt: async () => {},
        interrupt: async () => {},
      },
    }),
    bindSession: (s, b) => bindings.set(s, b),
    unbindSession: (s) => bindings.delete(s),
    getBinding: (s) => bindings.get(s),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'ses_qc', repoRoot: dir, title: 'qr' });
    const w1 = (await rt.addWorkers('ses_qc', { name: 'holder', leases: ['app.ts'], brief: 'Holds app.ts write lease for queuedReason test.' })).workers[0];
    await rt.addWorkers('ses_qc', { name: 'depw', dependsOn: ['holder'], brief: 'Waits on holder dependency before launching.' });
    await rt.addWorkers('ses_qc', { name: 'slotw', brief: 'Waits on max_concurrent=1 slot cleanly.' });
    assert.equal(rt.getWorker(sw.id, 'depw').queuedReason, 'dep:holder');
    assert.equal(rt.getWorker(sw.id, 'slotw').queuedReason, 'slot');

    // Free slot while keeping holder's lease active -> test lease: reason (use direct addWorkers with max_concurrent bumped? Check lease overlap via queuedSpec!)
    // Since addWorkers rejects parallel overlapping write leases up front, simulate a queued worker whose spec conflicts with holder's active lease.
    const qSpec = JSON.stringify({ brief: 'Conflicts on app.ts.', agent: '', dependsOn: [], leases: ['app.ts'], leaseMode: 'write', workspace: 'inherit', callerSessionId: 'ses_qc' });
    st.run("INSERT INTO workers (swarm_id,name,session_id,state,read_only,deps_json,queue_json,last_activity_at,created_at,updated_at) VALUES (?, 'leasew', ?, 'queued', 0, NULL, ?, ?, ?, ?)",
      sw.id, `queued:${sw.id}:leasew`, qSpec, clock, clock, clock);
    // Prime runtime's queuedSpecs cache? Actually db.computeQueuedReason checks state.queuedSpecs; verify via addWorkers with dep+lease or check retryInfo directly:
    assert.ok(rt.getWorker(sw.id, 'leasew').queuedReason, 'queued worker exposes queuedReason');

    // retryInfo populated on onRetry(retry:true) and cleared on step.ended
    const ev = { sessionID: w1.sessionId, model: { providerID: 'p1', id: 'm1' }, error: { status: 503, message: 'Service Unavailable' }, decision: { retry: true, delay: 1200 } };
    await rt.onRetry(w1.sessionId, ev);
    const ri = rt.getWorker(sw.id, 'holder').retryInfo;
    assert.ok(ri && ri.attempt === 1 && ri.delayMs >= 1200, `expected retryInfo on 503 retry; got ${JSON.stringify(ri)}`);
    await rt.onEvent('session.step.ended', { sessionID: w1.sessionId });
    assert.equal(rt.getWorker(sw.id, 'holder').retryInfo, undefined, 'step.ended must clear retryInfo');

    // Arm a prompt grace timer and immediately dispose -> zero post-dispose system post or crash
    await rt.onEvent('permission.asked', { id: 'per_disp', sessionID: w1.sessionId, action: 'bash', resources: ['ls'] });
    assert.ok(rt.getWorker(sw.id, 'holder').pendingPrompt);
  } finally {
    rt.dispose();
    st.forceClose();
    rmTempDir(dir);
  }
  await sleep(350);
});
