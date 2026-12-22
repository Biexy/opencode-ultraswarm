import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sliceUtf8 as charterSliceUtf8 } from '../src/charter.ts';
import { defaultConfig } from '../src/config.ts';
import { setup } from '../src/index.ts';
import { PLUGIN_VERSION, getRegistry } from '../src/registry.ts';
import { createRuntime } from '../src/runtime.ts';
import { SCHEMA_VERSION, openStore } from '../src/store.ts';
import {
  createMockV2Host,
  makeTempDir,
  resetGlobalSymbols,
  rmTempDir,
} from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parseRes = (r) => JSON.parse(r.content);
const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('v0.5.3 watchdog: Stage 1 resume:false steer, Stage 2 silent socket reset, Stage 3 stalled, progress-only reset & slow thinking safe', { timeout: 30_000 }, async () => {
  const dir = makeTempDir('us-v053-wd-');
  const st = openStore(path.join(dir, 'swarm.db'));
  const bindings = new Map();
  const syn = [];
  const ints = [];
  let seq = 0;
  let clock = 1_700_000_000_000;
  const rt = createRuntime({
    store: st,
    config: { ...defaultConfig(), data_dir: dir, stall_nudge_ms: 180_000 },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `ses_wd_${++seq}` }),
        synthetic: async (p) => { syn.push(p); },
        prompt: async (p) => { syn.push(p); },
        interrupt: async (p) => { ints.push(p); },
      },
    }),
    bindSession: (s, b) => bindings.set(s, b),
    unbindSession: (s) => bindings.delete(s),
    getBinding: (s) => bindings.get(s),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'ses_coord', repoRoot: dir, title: 'wd' });
    const w1 = (await rt.addWorkers('ses_coord', { name: 'impl', brief: 'Implement fancy hello script in Python cleanly.' })).workers[0];
    rt.wait('ses_coord', { waitFor: ['impl'] });
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });

    // Slow legitimate thinking with step.ended heartbeats must NOT trigger nudge or stall
    clock += 120_000;
    await rt.onEvent('session.step.ended', { sessionID: w1.sessionId, tokens: { input: 50, output: 10 } });
    clock += 120_000;
    syn.length = 0; ints.length = 0;
    await rt.tickWatchdog();
    assert.equal(syn.length, 0, 'active step.ended heartbeat must prevent nudge');
    assert.equal(ints.length, 0, 'active step.ended heartbeat must prevent interrupt');
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 0);

    // Stage 1 (nc === 0, +180s): soft steer nudge MUST pass resume:false
    clock += 60_000;
    await rt.tickWatchdog();
    assert.equal(syn.length, 1);
    assert.equal(syn[0].delivery, 'steer');
    assert.equal(syn[0].resume, false, 'Stage 1 steer nudge must set resume:false');
    assert.equal(ints.length, 0);
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 1);

    // Retried execution.started must NOT reset nudge_count to 0
    clock += 5_000;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 1, 'execution.started must not clear nudge_count');

    // Stage 2 (nc === 1, +90s after execution.started's last_activity_at): silent active socket reset
    clock += 85_000;
    await rt.tickWatchdog();
    assert.equal(ints.length, 0, 'Stage 2 must wait full 90s from last_activity_at');
    clock += 5_000;
    await rt.tickWatchdog();
    assert.equal(ints.length, 1, 'Stage 2 must call interrupt to break wedged HTTP stream');
    assert.equal(rt.getWorker(sw.id, 'impl').state, 'waiting');
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 2);
    assert.equal(rt.getWorker(sw.id, 'impl').dirty, true);

    // Host delivers interrupted event for Stage 2 -> si swallows it (0 paused:interrupted, 0 barrier_broken, wakes dirty worker)
    // Turn-1 Stage-2 must wake with "stream reset" note and MUST NOT re-send original brief text!
    syn.length = 0;
    await rt.onEvent('session.execution.interrupted', { sessionID: w1.sessionId });
    assert.equal(st.all("SELECT id FROM barriers WHERE status='broken'").length, 0, 'Stage 2 si reset must not break barriers');
    assert.equal(st.all("SELECT body FROM messages WHERE body LIKE '%barrier_broken%'").length, 0);
    assert.equal(syn.length, 1, 'Stage 2 si reset must re-wake dirty worker');
    assert.match(syn[0].text, /stream reset/i, 'Stage 2 si wake must carry stream reset note');
    assert.equal(syn[0].text.includes('Implement fancy hello script'), false, 'Stage 2 si wake must not duplicate original brief');
    assert.equal(rt.getWorker(sw.id, 'impl').dirty, false, 'Stage 2 si wake must clear dirty flag');
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 2, 'execution.started after Stage 2 wake must preserve nudge_count=2');

    // Real tool progress via noteActivity() resets nudge_count=0 so Stage 3 does NOT fire on healthy worker
    rt.noteActivity(w1.sessionId);
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 0, 'noteActivity must reset nudge_count to 0');
    clock += 90_000;
    ints.length = 0;
    await rt.tickWatchdog();
    assert.equal(ints.length, 0, 'healthy worker after noteActivity must not stall at +90s');

    // Turn-2+ (last_read_seq >= head, so ur(...) === []): advance Stage 1 -> Stage 2 -> verify NO deadlock & wakes with "stream reset"
    st.run("UPDATE workers SET last_read_seq=(SELECT seq_head FROM swarms WHERE id=?), turns_used=1 WHERE swarm_id=? AND name='impl'", sw.id, sw.id);
    clock += 90_000;
    await rt.tickWatchdog(); // nc 0 -> 1
    clock += 90_000;
    await rt.tickWatchdog(); // nc 1 -> 2 (si reset, WM bumped)
    syn.length = 0;
    await rt.onEvent('session.execution.interrupted', { sessionID: w1.sessionId });
    assert.equal(syn.length, 1, 'Turn-2+ Stage 2 si reset must wake even when ur(...) === [] (no deadlock)');
    assert.match(syn[0].text, /stream reset/i, 'Turn-2+ Stage 2 wake must include stream reset note');
    assert.equal(syn[0].text.includes('Implement fancy hello script'), false, 'Turn-2+ Stage 2 must not duplicate brief');
    assert.equal(rt.getWorker(sw.id, 'impl').dirty, false);
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 2);
    // Stage 3 (nc === 2, +90s): fail-closed interrupt + paused:stalled + barrier_broken
    clock += 90_000;
    ints.length = 0;
    await rt.tickWatchdog(); // nc 2 -> paused:stalled
    assert.equal(ints.length, 1, 'Stage 3 must interrupt hung worker');
    const stalled = rt.getWorker(sw.id, 'impl');
    assert.equal(stalled.state, 'paused');
    assert.equal(stalled.pauseReason, 'stalled');
    assert.ok(st.all("SELECT body FROM messages WHERE body LIKE '%stalled%'").length > 0);
    assert.ok(st.all("SELECT body FROM messages WHERE body LIKE '%barrier_broken%'").length > 0);

    // 5s zombie guard (v0.6.0 scoped to internal drains): delayed internal execution.started at +136ms after stalled re-interrupts & stays paused:stalled
    ints.length = 0;
    clock += 136;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId, metadata: { ultraswarmInternal: true } });
    assert.equal(ints.length, 1, 'delayed execution.started within 5s of stalled must re-interrupt');
    assert.equal(rt.getWorker(sw.id, 'impl').state, 'paused');
    assert.equal(rt.getWorker(sw.id, 'impl').pauseReason, 'stalled');

    // After >5s, user-initiated execution.started revives cleanly (and rv() via resume resets nudge_count=0)
    await rt.resume(sw.id, 'impl');
    assert.equal(rt.getWorker(sw.id, 'impl').nudgeCount, 0, 'resume/rv must reset nudge_count to 0');

    // Also verify 5s zombie guard on paused:interrupted (internal drain +136ms blocked, +6000ms allowed)
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    await rt.onEvent('session.execution.interrupted', { sessionID: w1.sessionId });
    assert.equal(rt.getWorker(sw.id, 'impl').pauseReason, 'interrupted');
    ints.length = 0;
    clock += 136;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId, metadata: { ultraswarmInternal: true } });
    assert.equal(ints.length, 1, 'delayed execution.started within 5s of interrupted must re-interrupt');
    assert.equal(rt.getWorker(sw.id, 'impl').state, 'paused');
    assert.equal(rt.getWorker(sw.id, 'impl').pauseReason, 'interrupted');
    ints.length = 0;
    clock += 6_000;
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    assert.equal(ints.length, 0, 'execution.started past 5s window must allow manual revival');
    assert.equal(rt.getWorker(sw.id, 'impl').state, 'working');
  } finally {
    rt.dispose();
    st.forceClose();
    rmTempDir(dir);
  }
});

test('v0.5.3 RPC & TUI: queued: sentinel stripped in RPC, non-clickable in TUI, honest 0t & execute.after noteActivity', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v053-rpc-data-');
  const workDir = makeTempDir('us-v053-rpc-dir-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: workDir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    host.seedSession({ id: 'ses_coord1', directory: workDir });
    await host.invokeCommand('swarm', 'test queued rpc strip', { sessionID: 'ses_coord1' });
    const added = parseRes(await host.invokeTool('swarm', {
      action: 'add',
      workers: [
        { name: 'impl', roleLabel: 'Builder', brief: 'Build module cleanly and run unit check.' },
        { name: 'ver', roleLabel: 'Verifier', read_only: true, depends_on: ['impl'], brief: 'Verify impl output.' },
      ],
    }, { sessionID: 'ses_coord1' }));
    assert.equal(added.ok, true);
    const implSid = added.workers.find((w) => w.name === 'impl').sessionId;
    const verRow = getRegistry().getStore(dataDir).get("SELECT session_id FROM workers WHERE name='ver'");
    assert.ok(verRow.session_id.startsWith('queued:'), 'internal SQLite sentinel must stay queued:');

    // Both RPC snapshot AND RPC board must strip queued: sentinel to "" while keeping real ses_* ID
    const snap = await host.callRpc('snapshot', { sessionID: 'ses_coord1' });
    assert.ok(snap && Array.isArray(snap.workers));
    assert.equal(snap.workers.find((w) => w.name === 'impl').sessionId, implSid);
    assert.equal(snap.workers.find((w) => w.name === 'ver').sessionId, '', 'RPC snapshot must strip queued: sentinel');
    const board = await host.callRpc('board', { sessionID: 'ses_coord1' });
    assert.ok(board && Array.isArray(board.workers));
    assert.equal(board.workers.find((w) => w.name === 'impl').sessionId, implSid);
    assert.equal(board.workers.find((w) => w.name === 'ver').sessionId, '', 'RPC board must strip queued: sentinel');

    // execute.after hook resets nudge_count=0 via rt.noteActivity only when worker is working
    const st = getRegistry().getStore(dataDir);
    st.run("UPDATE workers SET state='working', nudge_count=2 WHERE name='impl'");
    await host.runToolAfter({ sessionID: implSid, tool: 'read', input: { filePath: 'a.txt' }, output: 'ok' });
    assert.equal(st.get("SELECT nudge_count FROM workers WHERE name='impl'").nudge_count, 0, 'execute.after must reset nudge_count via noteActivity');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(workDir);
    rmTempDir(dataDir);
  }

  // Built dist/tui.js: honest 0t on working 0-step worker, non-clickable queued: & non-ses IDs, clickable ses_*
  const tTmp = makeTempDir('us-v053-tui-');
  const walk = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const c of n.children || []) walk(c, out); return out; };
  const txt = (n) => (typeof n === 'string' ? n : (n?.children || []).map(txt).join(''));
  const navs = [];
  try {
    fs.writeFileSync(path.join(tTmp, 'solid.mjs'), 'export function createSignal(i){let v=i;const s=new Set();return[()=>{if(globalThis.__t)s.add(globalThis.__t);return v;},n=>{v=typeof n==="function"?n(v):n;for(const f of[...s])f();}];}', 'utf8');
    fs.writeFileSync(path.join(tTmp, 'opentui.mjs'), 'export function createElement(t){return{tag:t,props:{},children:[]};}export function setProp(e,k,v){e.props[k]=v;}export function insert(e,c){if(typeof c==="function"){const r=()=>{const p=globalThis.__t;globalThis.__t=r;try{const o=c();e.children=o==null?[]:[o];}finally{globalThis.__t=p;}};r();}else if(c!=null&&c!==false&&c!==0)e.children.push(c);}', 'utf8');
    const distTui = fs.readFileSync(path.join(ROOT, 'dist', 'tui.js'), 'utf8');
    const patched = distTui
      .replaceAll('"@opentui/solid"', JSON.stringify(pathToFileURL(path.join(tTmp, 'opentui.mjs')).href))
      .replaceAll('"solid-js"', JSON.stringify(pathToFileURL(path.join(tTmp, 'solid.mjs')).href));
    const entry = path.join(tTmp, 'tui.mjs');
    fs.writeFileSync(entry, patched, 'utf8');
    const mod = await import(pathToFileURL(entry).href);
    let slotCfg = null;
    const snap = {
      head: 3, budgetPct: 10, barriers: 1, unmerged: 0, queuedCount: 1,
      swarm: { id: 'sw_q', title: 'q', status: 'active', coordinatorSessionId: 'ses_c', createdAt: Date.now() - 60_000, maxMinutes: 45, tokensUsed: 1000 },
      workers: [
        { name: 'live', sessionId: 'ses_real1', state: 'working', model: 'p/m', turnsUsed: 0, workspace: 'inherit' },
        { name: 'qver', sessionId: 'queued:sw_q:qver', state: 'queued', model: 'p/m', turnsUsed: 0, workspace: 'inherit' },
        { name: 'legacy', sessionId: 's-non-ses', state: 'waiting', model: 'p/m', turnsUsed: 0, workspace: 'inherit' },
      ],
    };
    const disp = await mod.default.setup({
      location: { directory: '/repo' },
      themeMode: 'dark',
      theme: { text: { base: '#eee', muted: '#999', feedback: { success: { base: '#0f0' }, info: { base: '#0af' }, warning: { base: '#fa0' }, error: { base: '#f44' } } }, background: { raised: { high: '#222' } } },
      renderer: { width: 132, getSelection: () => ({ getSelectedText: () => '' }) },
      storage: { store: () => [{ open: true, settled: false }, async () => {}] },
      data: { on: () => () => {} },
      client: { rpc: () => ({ ping: async () => ({ ok: true }), bye: async () => ({ ok: true }), snapshot: async () => snap, events: { on: () => () => {} } }) },
      ui: { toast: { show() {} }, router: { navigate: (p) => navs.push(p) }, slot: (c) => { slotCfg = c; return () => {}; } },
    });
    const root = slotCfg.render({ sessionID: 'ses_c' });
    await sleep(30);
    const rows = walk(root).filter((n) => n.tag === 'box' && n.props?.flexDirection === 'row');
    const liveRow = rows.find((r) => txt(r).includes('live'));
    const qRow = rows.find((r) => txt(r).includes('qver'));
    const legacyRow = rows.find((r) => txt(r).includes('legacy'));
    assert.ok(liveRow && qRow && legacyRow);
    assert.ok(txt(liveRow).includes('0t'), `working 0-step worker must display honest 0t; got ${JSON.stringify(txt(liveRow))}`);
    assert.equal(txt(liveRow).includes('1t'), false);
    assert.equal(typeof liveRow.props.onMouseUp, 'function', 'real ses_* worker row must remain clickable');
    assert.equal(qRow.props.onMouseUp, undefined, 'queued: worker row must NOT have onMouseUp');
    assert.equal(legacyRow.props.onMouseUp, undefined, 'non-ses worker row must NOT have onMouseUp');
    liveRow.props.onMouseUp({ button: 0 });
    assert.deepEqual(navs, [{ type: 'session', sessionID: 'ses_real1' }]);
    await disp();
  } finally {
    rmTempDir(tTmp);
  }
});

test('v0.5.3 P2 hardening (#727) & packaging: exS 1..64 bounds, Object.hasOwn vI/normA, gui/ frozen, SCHEMA=5 & headroom', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v053-p2-data-');
  const workDir = makeTempDir('us-v053-p2-dir-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: workDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'ses_p2', directory: workDir });
    await host.invokeCommand('swarm', 'security hardening check', { sessionID: 'ses_p2' });

    // #727 P2 #1: exS bounds rejected fast (<50ms, 0 giant Array.from allocation)
    const badSpawns = [
      { name: 'd1', brief: 'Valid long writer brief for bounds check.', n: 250000 },
      { name: 'd2', brief: 'Valid long writer brief for bounds check.', n: '250000' },
      { name: 'd3', brief: 'Valid long writer brief for bounds check.', n: 0 },
      { name: 'd4', brief: 'Valid long writer brief for bounds check.', n: 1.5 },
      { name: 'd5', brief: 'Valid long writer brief for bounds check.', n: null },
      { name: 'd6', brief: 'Valid long writer brief for bounds check.', tasks: Array.from({ length: 65 }, (_, i) => `t${i}`) },
    ];
    for (const item of badSpawns) {
      const t0 = performance.now();
      const res = parseRes(await host.invokeTool('swarm', { action: 'add', workers: [item] }, { sessionID: 'ses_p2' }));
      const dt = performance.now() - t0;
      assert.equal(res.ok, false, `expected reject for ${item.name}`);
      assert.ok(dt < 50, `expected <50ms reject for ${item.name}, got ${dt.toFixed(1)}ms`);
    }

    // #727 P2 #2: Object.hasOwn in vI & normA rejects own __proto__/constructor/toString/prototype cleanly
    const brProto = JSON.parse('{"__proto__":{},"constructor":"x","toString":"y"}');
    const brRes = parseRes(await host.invokeTool('board_read', brProto, { sessionID: 'ses_p2' }));
    assert.equal(brRes.ok, false);
    assert.match(brRes.error || '', /unknown input\.(__proto__|constructor|toString)/);
    const swProto = JSON.parse('{"action":"add","__proto__":{},"constructor":"x","prototype":"y"}');
    const swRes = parseRes(await host.invokeTool('swarm', swProto, { sessionID: 'ses_p2' }));
    assert.equal(swRes.ok, false);
    assert.match(swRes.error || '', /bad key: (__proto__|constructor|prototype)/);
    assert.equal(({}).polluted, undefined);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(workDir);
    rmTempDir(dataDir);
  }

  // Packaging, headroom, gui/ frozen, SCHEMA_VERSION=5, PV===pkg.version, charter.sliceUtf8 re-export
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const distIdx = fs.readFileSync(path.join(ROOT, 'dist', 'index.js'));
  const distTui = fs.readFileSync(path.join(ROOT, 'dist', 'tui.js'));
  assert.equal(pkg.version, '0.6.0');
  assert.equal(PLUGIN_VERSION, '0.6.0');
  assert.equal(SCHEMA_VERSION, 6);
  assert.equal(distIdx.toString('utf8').includes('__USW_VER__'), false);
  assert.equal(distIdx.toString('utf8').includes('node:http'), false);
  assert.equal(distIdx.toString('utf8').includes('./ui.js'), false);
  assert.ok(distIdx.length <= 262_144, `dist/index.js ${distIdx.length} > 262144`);
  assert.ok(distTui.length <= 12_288, `dist/tui.js ${distTui.length} > 12288`);
  assert.equal(sha256File(path.join(ROOT, 'gui', 'init.js')), 'd6b3830503ad40870720e73e37dacfeecd042e7e4198c91b060521fd5a5b518d');
  assert.equal(sha256File(path.join(ROOT, 'gui', 'plugin.toml')), 'd5bc5dc55bca67f6a47df440214310d4529347837a9d0f86d95654ab1b947bde');
  assert.deepEqual(charterSliceUtf8('a\u00e9\u00e9b', 4, ''), { text: 'a\u00e9', truncated: true });
  assert.deepEqual(charterSliceUtf8('a\u00e9b', 10), { text: 'a\u00e9b', truncated: false });
});
