import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COORDINATOR_CHARTER } from '../src/charter.ts';
import { defaultConfig } from '../src/config.ts';
import { setup } from '../src/index.ts';
import { DB_FILENAME } from '../src/registry.ts';
import { createRuntime } from '../src/runtime.ts';
import { openStore } from '../src/store.ts';
import { createMockV2Host, makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeHarness(prefix) {
  const dir = makeTempDir(prefix);
  const store = openStore(path.join(dir, DB_FILENAME), { dataDir: dir });
  const bindings = new Map();
  const interrupts = [];
  const synthetics = [];
  const prompts = [];
  let seq = 0;
  let clock = 1_700_000_000_000;
  const rt = createRuntime({
    store,
    config: { ...defaultConfig(), data_dir: dir },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `w-ses-${++seq}` }),
        synthetic: async (p) => { synthetics.push(p); },
        prompt: async (p) => { prompts.push(p); },
        interrupt: async (p) => { interrupts.push(p.sessionID); },
      },
    }),
    bindSession: (sid, b) => bindings.set(sid, b),
    unbindSession: (sid) => bindings.delete(sid),
    getBinding: (sid) => bindings.get(sid),
  });
  return {
    dir,
    store,
    rt,
    interrupts,
    synthetics,
    prompts,
    advance: (ms) => { clock += ms; },
    cleanup: () => {
      rt.dispose();
      store.forceClose();
      rmTempDir(dir);
    },
  };
}

function charDisplayWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6))) w += 2;
    else w += 1;
  }
  return w;
}

test('v0.5.1 self-interrupt spin-breaker keeps swarm active, drains wakeup, guards paused, and preserves external Ctrl+C', async () => {
  const h = makeHarness('us-v051-si-');
  try {
    const sw = h.rt.startSwarm({ coordinatorSessionId: 'c-1', repoRoot: h.dir, title: 'spin' });
    const { workers: [w1, w2] } = await h.rt.addWorkers('c-1', { name: 'zd', brief: 'Hold active while coordinator spins.', tasks: ['a', 'b'] });
    assert.ok(w1 && w2);

    // Case 1: strike-3 self-interrupt does NOT pause swarm or interrupt live workers, and resets ws0
    h.rt.wait('c-1', { waitFor: ['zd-1', 'zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-1', 'zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-1', 'zd-2'] });
    assert.deepEqual(h.interrupts, ['c-1']);
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'active');
    const st1 = h.rt.getStatus(sw.id);
    assert.equal(st1.workers.find((w) => w.name === 'zd-1').state, 'working');
    assert.equal(st1.workers.find((w) => w.name === 'zd-2').state, 'working');
    assert.deepEqual(h.interrupts, ['c-1'], 'workers must not be interrupted by coordinator spin-breaker');
    const broken1 = h.store.all("SELECT body FROM messages WHERE swarm_id=? AND body LIKE '%barrier_broken%'", sw.id);
    assert.equal(broken1.length, 0, 'self-interrupt must not emit barrier_broken');
    const nextWait = h.rt.wait('c-1', { waitFor: ['zd-1', 'zd-2'] });
    assert.equal(nextWait.ok, undefined, 'ws0 must reset after self-interrupt so next wait starts at k=1');
    assert.equal(nextWait.parked, true);

    // Clear ws0 via execution.started, then Case 2: pending c.d wakeup between strike-3 and I1 is drained
    await h.rt.onEvent('session.execution.started', { sessionID: 'c-1' });
    h.rt.wait('c-1', { waitFor: ['zd-1'] });
    h.rt.wait('c-1', { waitFor: ['zd-1'] });
    h.rt.wait('c-1', { waitFor: ['zd-1'] });
    const synthBefore = h.synthetics.length;
    await h.rt.post(w1.sessionId, { kind: 'done', text: '@coordinator [done] finished' });
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'active');
    assert.ok(h.synthetics.length > synthBefore, 'self-interrupt must drain queued coordinator wakeup');

    // Case 3 (#607 #1): pausing swarm before I1 suppresses wakeup delivery while consuming si
    await h.rt.onEvent('session.execution.started', { sessionID: 'c-1' });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    await h.rt.pause(sw.id, undefined, 'manual');
    const synthPaused = h.synthetics.length;
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'paused');
    assert.equal(h.synthetics.length, synthPaused, 'paused swarm must not wake coordinator on self-interrupt');
    await h.rt.resume(sw.id);
    await h.rt.onEvent('session.execution.started', { sessionID: w2.sessionId });

    // Case 4A: stale si (>=15_001ms) falls through to normal external Ctrl+C pause + barrier_broken
    await h.rt.onEvent('session.execution.started', { sessionID: 'c-1' });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.advance(15_001);
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'paused');
    assert.equal(h.rt.getSwarm(sw.id).pauseReason, 'interrupted');
    const brokenStale = h.store.all("SELECT body FROM messages WHERE swarm_id=? AND body LIKE '%barrier_broken%'", sw.id);
    assert.ok(brokenStale.some((r) => /interrupted/.test(r.body)), 'stale self-interrupt must fire barrier_broken: interrupted');

    // Case 4B: execution.started clears si so an immediate interrupt (<1s) pauses as external
    await h.rt.resume(sw.id);
    await h.rt.onEvent('session.execution.started', { sessionID: w2.sessionId });
    await h.rt.onEvent('session.execution.started', { sessionID: 'c-1' });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    h.rt.wait('c-1', { waitFor: ['zd-2'] });
    await h.rt.onEvent('session.execution.started', { sessionID: 'c-1' });
    h.advance(200);
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'paused');
    assert.equal(h.rt.getSwarm(sw.id).pauseReason, 'interrupted');

    // Case 4C & 4D: pure external interrupt pauses; reason:'shutdown' is ignored
    await h.rt.resume(sw.id);
    await h.rt.onEvent('session.execution.started', { sessionID: w2.sessionId });
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1', reason: 'shutdown' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'active');
    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-1' });
    assert.equal(h.rt.getSwarm(sw.id).status, 'paused');
    assert.equal(h.rt.getSwarm(sw.id).pauseReason, 'interrupted');
  } finally {
    h.cleanup();
  }
});

test('v0.5.1 wait() hint contract and mid-turn parked delta silencing', async () => {
  const h = makeHarness('us-v051-hint-');
  try {
    const sw = h.rt.startSwarm({ coordinatorSessionId: 'c-2', repoRoot: h.dir, title: 'hints' });
    const { workers: [w1] } = await h.rt.addWorkers('c-2', { name: 'w1', brief: 'Worker exercising wait hints and delta silencing.' });
    // Ensure board head > 0 so Pass since=N would have fired under v0.5.0
    await h.rt.post('c-2', { kind: 'brief', text: 'seed' });

    // wait_for omitting since: k=1, k=2, k=3 hints
    const r1 = h.rt.wait('c-2', { waitFor: ['w1'] });
    assert.equal(r1.parked, true);
    assert.equal(r1.hint, 'Parked; end turn (0 tools).');
    assert.equal(/Pass since=/i.test(r1.hint || ''), false);
    // Coordinator parked delta silenced while ws0 >= 1; Post-compaction preserved until next execution.started
    h.rt.noteCompaction('c-2');
    assert.equal(h.rt.buildContextDelta('c-2'), '', 'parked coordinator must emit empty context delta');

    const r2 = h.rt.wait('c-2', { waitFor: ['w1'] });
    assert.equal(r2.ok, false);
    assert.equal(r2.parked, true);
    assert.equal(r2.error, 'STOP_TURN_NOW');
    assert.equal(r2.hint, 'Parked; end turn (0 tools).');

    const r3 = h.rt.wait('c-2', { waitFor: ['w1'] });
    assert.equal(r3.ok, false);
    assert.equal(r3.parked, true);
    assert.equal(r3.error, 'STOP_TURN_NOW');
    assert.equal(r3.hint, 'Interrupted spin.');

    await h.rt.onEvent('session.execution.interrupted', { sessionID: 'c-2' });
    await h.rt.onEvent('session.execution.started', { sessionID: 'c-2' });
    const resumedDelta = h.rt.buildContextDelta('c-2');
    assert.ok(resumedDelta.length > 0, 'delta must resume after execution.started clears ws0');
    assert.match(resumedDelta, /Post-compaction:/, 'queued Post-compaction line must be preserved across parked silence');

    // Worker parked mid-turn: hint === PH, delta silenced while in-flight, restored once fresh wakeup sets working
    await h.rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    const headNow = h.rt.getStatus(sw.id).swarm.seqHead;
    const wr = h.rt.wait(w1.sessionId, { since: headNow });
    assert.equal(wr.parked, true);
    assert.equal(wr.hint, 'Parked; end turn (0 tools).');
    assert.equal(/Pass since=/i.test(wr.hint || ''), false);
    assert.equal(h.rt.buildContextDelta(w1.sessionId), '', 'waiting in-flight worker must emit empty context delta');
    await h.rt.onEvent('session.execution.succeeded', { sessionID: w1.sessionId });
    await h.rt.post('c-2', { kind: 'brief', text: '@w1 wake back up' });
    assert.ok(h.rt.buildContextDelta(w1.sessionId).length > 0, 'working worker after fresh wakeup must receive delta');

    // wait_for immediate barrier_met (omitting since, head > 0) emits hint === undefined
    await h.rt.post(w1.sessionId, { kind: 'done', text: '@coordinator [done] all set' });
    const met = h.rt.wait('c-2', { waitFor: ['w1'] });
    assert.equal(met.barrier_met, true);
    assert.equal(met.hint, undefined);

    // Open wait omitting since with unread messages still emits Pass since=<nextSince>.
    h.store.run('UPDATE swarms SET coord_read_seq = 0 WHERE id = ?', sw.id);
    const open = h.rt.wait('c-2', {});
    assert.equal(open.parked, false);
    assert.equal(open.hint, `Pass since=${open.nextSince}.`);
  } finally {
    h.cleanup();
  }
});

test('v0.5.1 narrow TUI sidebar (26..37 cols), pinned right rails, resize, budget, AA light colors & version match', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const toml = fs.readFileSync(path.join(ROOT, 'gui', 'plugin.toml'), 'utf8');
  const verMatch = toml.match(/^\s*version\s*=\s*"([^"]+)"/m);
  assert.ok(verMatch, 'gui/plugin.toml must declare version');
  assert.equal(verMatch[1], '0.5.1', 'gui/plugin.toml stays frozen at 0.5.1 in v0.5.3 to preserve Desktop plugin_trust');
  assert.equal(pkg.version, '0.5.3');

  const tuiCode = fs.readFileSync(path.join(ROOT, 'dist', 'tui.js'), 'utf8');
  assert.ok(Buffer.byteLength(tuiCode, 'utf8') <= 12_288);

  const tmp = makeTempDir('us-v051-tui-');
  const walkNodes = (n, out = []) => {
    if (!n || typeof n !== 'object') return out;
    out.push(n);
    for (const c of n.children || []) walkNodes(c, out);
    return out;
  };
  const nodeText = (n) => (typeof n === 'string' ? n : (n?.children || []).map(nodeText).join(''));
  try {
    fs.writeFileSync(path.join(tmp, 'solid.mjs'), `
      export function createSignal(init) {
        let v = init; const subs = new Set();
        return [() => { if (globalThis.__usTrack) subs.add(globalThis.__usTrack); return v; }, (nv) => { v = typeof nv === 'function' ? nv(v) : nv; for (const f of [...subs]) f(); }];
      }
    `, 'utf8');
    fs.writeFileSync(path.join(tmp, 'opentui.mjs'), `
      export function createElement(tag) { return { tag, props: {}, children: [] }; }
      export function setProp(el, k, v) { el.props[k] = v; }
      export function insert(el, child) {
        if (typeof child === 'function') {
          const run = () => { const prev = globalThis.__usTrack; globalThis.__usTrack = run; try { const out = child(); el.children = out == null ? [] : [out]; } finally { globalThis.__usTrack = prev; } };
          run();
        } else if (child != null && child !== false && child !== 0) el.children.push(child);
      }
    `, 'utf8');
    const solidUrl = pathToFileURL(path.join(tmp, 'solid.mjs')).href;
    const patched = tuiCode
      .replaceAll('"@opentui/solid"', JSON.stringify(pathToFileURL(path.join(tmp, 'opentui.mjs')).href))
      .replaceAll('"solid-js"', JSON.stringify(solidUrl));
    const entry = path.join(tmp, 'tui.mjs');
    fs.writeFileSync(entry, patched, 'utf8');
    const mod = await import(pathToFileURL(entry).href);

    const makeSnap = (status = 'paused', postStop = false) => ({
      head: status === 'stopped' ? 42 : 7,
      budgetPct: 62,
      barriers: 1,
      unmerged: 2,
      planDone: 1,
      planTotal: 4,
      queuedCount: 0,
      postStop,
      swarm: {
        id: 'sw-tui',
        title: 'audit',
        status,
        pauseReason: status === 'paused' ? 'interrupted' : null,
        coordinatorSessionId: 'c-tui',
        createdAt: Date.now() - 28 * 60_000,
        maxMinutes: 45,
        tokensUsed: 148_000,
      },
      workers: [
        { name: 'zd-1', sessionId: 's-1', state: 'paused', pauseReason: 'interrupted', model: 'anthropic/ds-v4.1-flash', turns: 0, workspace: 'inherit' },
        { name: 'zd-2', sessionId: 's-2', state: 'paused', pauseReason: 'billing_exhausted', model: 'anthropic/ds-v4.1-flash', turns: 0, workspace: 'inherit' },
        { name: 'long-worker-name', sessionId: 's-3', state: 'working', model: 'anthropic/claude-sonnet-4', turns: 99, workspace: 'worktree', mergedAt: 1 },
      ],
    });

    const disposers = [];
    async function renderCase({ snap, propsWidth, sidebarWidth, rendererWidth, themeMode = 'dark' }) {
      let slotCfg = null;
      const ctx = {
        location: { directory: '/repo' },
        themeMode,
        theme: {
          text: { base: '#eee', muted: '#999', feedback: { success: { base: '#0f0' }, info: { base: '#0af' }, warning: { base: '#fa0' }, error: { base: '#f44' } } },
          background: { raised: { high: '#222' } },
        },
        renderer: {
          ...(rendererWidth != null ? { width: rendererWidth } : {}),
          getSelection: () => ({ getSelectedText: () => '' }),
        },
        storage: {
          store: () => [{ open: true, settled: false }, async () => {}],
        },
        data: { on: () => () => {} },
        client: {
          rpc: () => ({
            ping: async () => ({ ok: true }),
            bye: async () => ({ ok: true }),
            snapshot: async () => snap,
            events: { on: () => () => {} },
          }),
        },
        ui: {
          ...(sidebarWidth != null ? { sidebarWidth } : {}),
          toast: { show() {} },
          router: { navigate() {} },
          slot: (cfg) => { slotCfg = cfg; return () => { slotCfg = null; }; },
        },
      };
      const disp = await mod.default.setup(ctx);
      if (typeof disp === 'function') disposers.push(disp);
      const root = slotCfg.render({ sessionID: 'c-tui', ...(propsWidth != null ? { width: propsWidth } : {}) });
      await new Promise((r) => setTimeout(r, 30));
      return { root, ctx, slotCfg };
    }

    try {
      // Active/paused widths 26, 28, 30, 32, 37 via props.width
      for (const W of [26, 28, 30, 32, 37]) {
        const { root } = await renderCase({ snap: makeSnap('paused'), propsWidth: W, themeMode: W === 26 ? 'light' : 'dark' });
        const texts = walkNodes(root).filter((n) => n.tag === 'text');
        const fullHeader = texts.find((t) => nodeText(t) === '#7 · 1/3');
        assert.ok(fullHeader, `W=${W} must keep header right rail '#7 · 1/3' untruncated`);
        assert.equal(fullHeader.props.flexShrink, 0, `W=${W} header right rail must have flexShrink:0`);
        const wRail = texts.find((t) => nodeText(t) === 'int');
        assert.ok(wRail, `W=${W} worker rail 'int' must remain intact`);
        assert.equal(wRail.props.flexShrink, 0);
        const turnsTxt = texts.find((t) => nodeText(t).trim() === '0t');
        assert.ok(turnsTxt && turnsTxt.props.flexShrink === 0);

        const topRows = (root.children[0]?.children || []).filter((n) => n?.tag === 'box' && n.props?.flexDirection === 'row');
        assert.ok(topRows.length >= 4, `W=${W} expected >=4 top rows`);
        for (const r of topRows) {
          const txt = nodeText(r);
          assert.ok(charDisplayWidth(txt) <= W, `W=${W} row overflow (${charDisplayWidth(txt)}>${W}): ${JSON.stringify(txt)}`);
        }
        if (W === 26) {
          const budgetTxt = nodeText(topRows[1]);
          assert.ok(budgetTxt.includes('· 2u') && budgetTxt.includes('· 1b'), `W=26 budget must preserve · 2u · 1b; got ${JSON.stringify(budgetTxt)}`);
          const fgColors = texts.map((t) => t.props?.fg);
          assert.ok(fgColors.includes('#1D5FD6') && fgColors.includes('#945800'), 'light theme must preserve WCAG AA #1D5FD6/#945800');
        }
      }

      // sidebarWidth, renderer.width (28, 100, 132), default 37, and post-stop W=26
      for (const cfg of [
        { sidebarWidth: 28, expectW: 28 },
        { rendererWidth: 28, expectW: 28 },
        { rendererWidth: 100, expectW: 28 },
        { rendererWidth: 132, expectW: 37 },
        { expectW: 37 },
      ]) {
        const { root } = await renderCase({ snap: makeSnap('paused'), sidebarWidth: cfg.sidebarWidth, rendererWidth: cfg.rendererWidth });
        const topRows = (root.children[0]?.children || []).filter((n) => n?.tag === 'box' && n.props?.flexDirection === 'row');
        for (const r of topRows) assert.ok(charDisplayWidth(nodeText(r)) <= cfg.expectW, `cfg ${JSON.stringify(cfg)} overflow: ${nodeText(r)}`);
      }

      const postStop = await renderCase({ snap: makeSnap('stopped', true), propsWidth: 26 });
      assert.ok(walkNodes(postStop.root).some((n) => n.tag === 'text' && nodeText(n) === '#42 · 1wt✓'), 'post-stop W=26 must keep #42 · 1wt✓ intact');

      // Reactive onSizeChange resize 37 -> 26
      const rz = await renderCase({ snap: makeSnap('paused'), rendererWidth: 132 });
      rz.root.width = 26;
      rz.root.props.onSizeChange();
      const rzRows = (rz.root.children[0]?.children || []).filter((n) => n?.tag === 'box' && n.props?.flexDirection === 'row');
      for (const r of rzRows) assert.ok(charDisplayWidth(nodeText(r)) <= 26, `resize 37->26 overflow: ${nodeText(r)}`);
    } finally {
      for (const d of disposers) await d();
    }
  } finally {
    rmTempDir(tmp);
  }
});

test('v0.5.1 coordinator direct-write guard blocks write/edit/apply_patch until /swarm stop and charter mandates inherit', async () => {
  assert.match(COORDINATOR_CHARTER, /NEVER write\/edit/i);
  assert.match(COORDINATOR_CHARTER, /workspace:"inherit"/);

  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v051-cg-data-');
  const repoDir = makeTempDir('us-v051-cg-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'c-cg', directory: repoDir });

    // Non-swarm solo session can write freely
    await host.runToolBefore({ sessionID: 'c-cg', tool: 'write', args: { filePath: path.join(repoDir, 'solo.html') } });

    // Start non-git swarm
    await host.invokeCommand('swarm', 'build a calculator website', { sessionID: 'c-cg' });

    // Active coordinator blocked on write/edit/apply_patch (distinct event objects per call)
    for (const tool of ['write', 'edit', 'apply_patch']) {
      await assert.rejects(
        () => host.runToolBefore({ sessionID: 'c-cg', tool, args: { filePath: path.join(repoDir, 'index.html') } }),
        /coordinator cannot edit directly/i,
        `active coordinator ${tool} must be rejected`,
      );
    }

    // Orchestration/read tools still allowed on active coordinator
    await host.runToolBefore({ sessionID: 'c-cg', tool: 'read', args: { filePath: path.join(repoDir, 'index.html') } });

    // Non-git inherit worker lease check remains intact (distinct before/after objects)
    const added = JSON.parse((await host.invokeTool('swarm', { action: 'add', name: 'web', brief: 'Build calculator inside index.html cleanly.', workspace: 'inherit', leases: ['index.html'] }, { sessionID: 'c-cg' })).content);
    assert.equal(added.ok, true);
    const wSid = added.workers[0].sessionId;
    await host.runToolBefore({ sessionID: wSid, tool: 'write', args: { filePath: path.join(repoDir, 'index.html') } });
    await host.runToolAfter({ sessionID: wSid, tool: 'write', args: { filePath: path.join(repoDir, 'index.html') } });
    await assert.rejects(
      () => host.runToolBefore({ sessionID: wSid, tool: 'write', args: { filePath: path.join(repoDir, 'other.css') } }),
      /outside leases/i,
    );

    // After /swarm stop, former coordinator session can write again
    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-cg' });
    await host.runToolBefore({ sessionID: 'c-cg', tool: 'write', args: { filePath: path.join(repoDir, 'index.html') } });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});
