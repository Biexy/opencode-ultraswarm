import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from '../src/index.ts';
import { loadConfig } from '../src/config.ts';
import { createSwarmCommand } from '../src/commands.ts';
import { buildUiSnapshot } from '../src/ui.ts';
import { UI_ASSETS, UI_ASSETS_BYTES, UI_CSS, UI_HTML, UI_JS } from '../src/ui-assets.ts';
import { createMockV2Host, makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TUI_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function hasGlyph(code, ch) {
  const esc = `\\u${ch.codePointAt(0).toString(16).padStart(4, '0')}`;
  return code.includes(ch) || code.toLowerCase().includes(esc);
}

function readFirstSseSnapshot(url) {
  const parsed = new URL(url);
  const token = decodeURIComponent(parsed.hash.replace(/^#token=/, ''));
  const port = Number(parsed.port);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/events',
      agent: false,
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin', authorization: `Bearer ${token}` },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return done(reject, new Error(`SSE HTTP ${res.statusCode}`)); }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const m = buf.match(/event:\s*snapshot\r?\ndata:\s*([^\r\n]+)\r?\n/);
        if (m) { req.destroy(); res.destroy(); done(resolve, JSON.parse(m[1])); }
      });
      res.on('error', (err) => { if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') done(reject, err); });
    });
    const timer = setTimeout(() => { req.destroy(); done(reject, new Error('SSE snapshot timeout')); }, 2000);
    req.on('error', (err) => { if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') done(reject, err); });
    req.end();
  });
}

test('v0.4.0 TUI: colon-free storage-safe id, 1-cell glyphs, zero timers/node:/onClick, and <= 12,288 B bundle', () => {
  const srcPath = path.join(ROOT, 'src', 'tui.ts');
  const src = fs.readFileSync(srcPath, 'utf8');
  const idMatch = src.match(/\bid\s*:\s*["']([^"']+)["']/);
  assert.ok(idMatch, 'src/tui.ts must export a plugin id');
  assert.equal(idMatch[1], 'opencode-ultraswarm.tui');
  assert.match(idMatch[1], TUI_ID_RE);
  assert.equal(idMatch[1].includes(':'), false);
  assert.equal(src.includes('opencode-ultraswarm:tui'), false);

  for (const [label, code] of [
    ['src/tui.ts', src],
    ...(fs.existsSync(path.join(ROOT, 'dist', 'tui.js'))
      ? [['dist/tui.js', fs.readFileSync(path.join(ROOT, 'dist', 'tui.js'), 'utf8')]]
      : []),
  ]) {
    assert.equal(code.includes('opencode-ultraswarm.tui'), true, `${label} missing opencode-ultraswarm.tui`);
    assert.equal(code.includes('opencode-ultraswarm:tui'), false, `${label} must not contain legacy colon id`);
    assert.equal(/\b(?:setTimeout|onClick)\b|node:/.test(code), false, `${label} contains forbidden setTimeout/node:/onClick`);
    if (/\bsetInterval\b/.test(code)) {
      assert.equal(/\bclearInterval\b/.test(code), true, `${label} using setInterval must clearInterval on dispose`);
      assert.equal(/\.unref\b/.test(code), true, `${label} using setInterval must unref keepalive timer`);
    }
    for (const g of ['\u25be', '\u25b8', '\u25cf', '\u25d0', '\u25cb', '\u00d7']) {
      assert.equal(hasGlyph(code, g), true, `${label} missing required 1-cell glyph U+${g.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
    }
    assert.equal(hasGlyph(code, '\u23f8'), false, `${label} must not contain wide pause emoji U+23F8`);
  }

  const distPath = path.join(ROOT, 'dist', 'tui.js');
  if (fs.existsSync(distPath)) {
    const distBuf = fs.readFileSync(distPath);
    assert.ok(distBuf.length > 0 && distBuf.length <= 12_288, `dist/tui.js ${distBuf.length}B exceeds 12288B`);
    const dist = distBuf.toString('utf8');
    assert.equal(/\bfrom["']/.test(dist), false, 'dist/tui.js must preserve whitespace after from');
  }

  // gui/init.js CJS syntax & opencode-desktop.dll <= 1.15 host API contract check
  const guiPath = path.join(ROOT, 'gui', 'init.js');
  const guiSrc = fs.readFileSync(guiPath, 'utf8');
  assert.doesNotThrow(() => new Function('ctx', 'require', 'module', 'exports', guiSrc), 'gui/init.js must be valid JS');
  assert.equal(/\b(?:AddPanel|AddWindow|OpenBrowser)\b/.test(guiSrc), false, 'gui/init.js must stay within opencode-desktop.dll <= 1.15 APIs');
  assert.equal(/\bHostWindowCount\b/.test(guiSrc), true, 'gui/init.js must guard multi-window bye with HostWindowCount');
  assert.equal(/\bclientId\b/.test(guiSrc), true, 'gui/init.js must send unique per-window clientId');
});

test('v0.4.0 UI_ASSETS: inline SVG favicon, strict CSP/no external URLs, @__PURE__ IIFE, and byte cap', () => {
  const assetSrc = fs.readFileSync(path.join(ROOT, 'src', 'ui-assets.ts'), 'utf8');
  assert.match(assetSrc, /\/\*\s*@__PURE__\s*\*\/\s*\(\s*\(\s*\)\s*=>/, 'src/ui-assets.ts must keep /* @__PURE__ */ IIFE');

  const faviconTag = UI_HTML.match(/<link\b[^>]*>/gi) || [];
  assert.ok(
    faviconTag.some((t) => /\brel=["'][^"']*\bicon\b[^"']*["']/i.test(t) && /\bhref=["']data:image\/svg\+xml[,;]/i.test(t)),
    'UI_HTML must include an inline data:image/svg+xml favicon <link>',
  );

  const measured = Object.values(UI_ASSETS).reduce((n, a) => n + Buffer.byteLength(a.body, 'utf8'), 0);
  assert.equal(UI_ASSETS_BYTES, measured);
  assert.ok(UI_ASSETS_BYTES > 0 && UI_ASSETS_BYTES <= 20_480, `UI_ASSETS_BYTES ${UI_ASSETS_BYTES}B exceeds 20480B`);
  assert.equal(UI_ASSETS['/'].body, UI_HTML);
  assert.equal(UI_ASSETS['/app.css'].body, UI_CSS);
  assert.equal(UI_ASSETS['/app.js'].body, UI_JS);

  for (const [route, entry] of Object.entries(UI_ASSETS)) {
    const body = entry.body;
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(body), false, `${route} contains forbidden HTML sink`);
    assert.equal(/\sstyle\s*=/i.test(body), false, `${route} contains forbidden inline style=`);
    assert.equal(/https?:\/\//i.test(body), false, `${route} contains forbidden http(s):// URL`);
  }
  assert.equal(/\bon[a-z]+\s*=/i.test(`${UI_HTML}\n${UI_JS}`), false, 'UI_HTML/UI_JS must have zero on*= property handlers');
});

test('v0.4.0 buildUiSnapshot preserves existing fields and supports barriers, unmerged, diffStats', () => {
  const baseSwarm = {
    id: 'sw-v04',
    title: 'cockpit',
    repoRoot: '/repo',
    coordinatorSessionId: 'c1',
    status: 'active',
    createdAt: 0,
    updatedAt: 5000,
    maxMinutes: 30,
    maxTokens: 100_000,
    maxCostUsd: null,
    tokensUsed: 25_000,
    turnsUsed: 4,
    costUsd: 0,
    budgetWarned: false,
    spawnsThisTurn: 0,
  };
  const workers = [
    { name: 'api', sessionId: 'sw-1', state: 'waiting', workspace: 'worktree', mergedAt: null, turnsUsed: 2 },
  ];
  const barriers = [{ waiter: 'coordinator', targets: ['api'], sinceSeq: 3 }];
  const diffStats = { api: { files: 1, ins: 12, del: 4, stat: ' src/a.ts | 16 ++++++++++++----\n' } };

  const snap = buildUiSnapshot({
    swarm: baseSwarm,
    workers,
    leases: [],
    messages: [],
    headSeq: 3,
    barriers,
    unmerged: 1,
    diffStats,
    now: 60_000,
  });
  assert.equal(snap.swarm.id, 'sw-v04');
  assert.equal(snap.workers.length, 1);
  assert.deepEqual(snap.leases, []);
  assert.deepEqual(snap.messages, []);
  assert.equal(snap.stats.headSeq, 3);
  assert.equal(snap.stats.tokens, 25_000);
  assert.equal(snap.stats.turns, 4);
  assert.equal(snap.stats.elapsedMs, 60_000);
  assert.equal(snap.stats.budgetPct, 25);
  assert.deepEqual(snap.barriers, barriers);
  assert.equal(snap.unmerged, 1);
  assert.deepEqual(snap.diffStats, diffStats);

  const legacy = buildUiSnapshot({ swarm: baseSwarm, workers: [], leases: [], messages: [], now: 1000 });
  assert.equal(legacy.swarm.id, 'sw-v04');
  assert.equal(legacy.stats.headSeq, 0);
});

test('v0.4.0 loadConfig honors OPENCODE_CONFIG_DIR > XDG_CONFIG_HOME > ~/.config/opencode before repo override', () => {
  const keys = ['OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME', 'USERPROFILE', 'ULTRASWARM_DATA_DIR'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const root = makeTempDir('us-v04-cfg-');
  const homeDir = path.join(root, 'home');
  const homeCfg = path.join(homeDir, '.config', 'opencode');
  const xdgDir = path.join(root, 'xdg');
  const xdgCfg = path.join(xdgDir, 'opencode');
  const ocDir = path.join(root, 'oc');
  const repoDir = path.join(root, 'repo');
  const writeCfg = (dir, obj) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ultraswarm.json'), JSON.stringify(obj), 'utf8');
  };
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    writeCfg(homeCfg, { max_concurrent: 4, fallback_models: ['home/m1'] });
    writeCfg(xdgCfg, { max_concurrent: 5, fallback_models: ['xdg/m1'] });
    writeCfg(ocDir, { max_concurrent: 6, fallback_models: ['oc/m1'] });

    delete process.env.ULTRASWARM_DATA_DIR;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;

    // 1. Only home set
    delete process.env.OPENCODE_CONFIG_DIR;
    delete process.env.XDG_CONFIG_HOME;
    const cHome = loadConfig(repoDir);
    assert.equal(cHome.max_concurrent, 4);
    assert.deepEqual(cHome.fallback_models, ['home/m1']);

    // 2. XDG_CONFIG_HOME wins over ~/.config/opencode
    process.env.XDG_CONFIG_HOME = xdgDir;
    const cXdg = loadConfig(repoDir);
    assert.equal(cXdg.max_concurrent, 5);
    assert.deepEqual(cXdg.fallback_models, ['xdg/m1']);

    // 3. OPENCODE_CONFIG_DIR wins over XDG_CONFIG_HOME
    process.env.OPENCODE_CONFIG_DIR = ocDir;
    const cOc = loadConfig(repoDir);
    assert.equal(cOc.max_concurrent, 6);
    assert.deepEqual(cOc.fallback_models, ['oc/m1']);

    // 4. Repo-local .opencode/ultraswarm.json still overrides user config
    writeCfg(path.join(repoDir, '.opencode'), { max_concurrent: 2 });
    const cRepo = loadConfig(repoDir);
    assert.equal(cRepo.max_concurrent, 2);
    assert.deepEqual(cRepo.fallback_models, ['oc/m1']);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmTempDir(root);
  }
});

test('v0.4.0 /swarm ui redacts #token= in headless synthetic fallback and cleans token file on stop', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v04-ui-data-');
  const repoDir = makeTempDir('us-v04-ui-repo-');
  const host = createMockV2Host();
  const urlFile = path.join(dataDir, 'ui-url.txt');
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'c-ui', directory: repoDir });
    await host.invokeCommand('swarm', 'check ui redaction', { sessionID: 'c-ui' });

    await host.invokeCommand('swarm', 'ui', { sessionID: 'c-ui' });
    assert.equal(fs.existsSync(urlFile), true, 'ui-url.txt must be created when no TUI/GUI listener is active');
    const storedUrl = fs.readFileSync(urlFile, 'utf8').trim();
    assert.match(storedUrl, /^http:\/\/127\.0\.0\.1:\d+\/#token=\S+$/);
    const rawToken = storedUrl.split('#token=')[1];
    assert.ok(rawToken.length >= 32, 'stored token must be >= 32 chars');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(urlFile).mode & 0o777, 0o600, 'ui-url.txt must be mode 0o600 on POSIX');
    }

    const syn = host.calls.synthetic[host.calls.synthetic.length - 1];
    assert.ok(syn, 'expected synthetic fallback message when headless');
    assert.equal(syn.text.includes(rawToken), false, 'synthetic text must never contain raw UI token');
    assert.equal(syn.text.includes('#token='), false, 'synthetic /swarm ui text must not contain raw #token=');
    assert.equal((syn.description || '').includes(rawToken), false, 'synthetic description must never contain raw UI token');
    assert.match(syn.text, /http:\/\/127\.0\.0\.1:\d+\//);
    assert.equal(syn.text.includes('ui-url.txt'), true, 'synthetic fallback must point operator to ui-url.txt');
    for (const p of host.calls.prompt) {
      assert.equal(String(p.text || '').includes(rawToken), false, 'prompt must never contain raw UI token');
    }

    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'c-ui' });
    assert.equal(fs.existsSync(urlFile), false, 'ui-url.txt must be deleted on /swarm ui stop');

    await host.invokeCommand('swarm', 'ui', { sessionID: 'c-ui' });
    assert.equal(fs.existsSync(urlFile), true);
    await host.invokeCommand('swarm', 'stop', { sessionID: 'c-ui' });
    assert.equal(fs.existsSync(urlFile), true, 'ui-url.txt stays alive across /swarm stop for post-stop retention');
    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'c-ui' });
    assert.equal(fs.existsSync(urlFile), false, 'ui-url.txt must be deleted on /swarm ui stop');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }

  // Belt-and-suspenders: synthetic sanitizer must never pass raw #token= through on any passive reply
  const h2 = createMockV2Host();
  const cmd = createSwarmCommand({
    ctx: h2.makeContext(),
    notify: () => false,
    startSwarm: async () => { throw new Error('unused'); },
    getStatus: () => null,
    stopSwarm: () => ({ stopped: false }),
    killWorker: () => false,
    pause: () => ({ ok: false, reason: 'noop' }),
    resume: () => ({ ok: false, reason: 'noop' }),
    steer: () => false,
    switchModel: () => { throw new Error('leaked http://127.0.0.1:9/#token=supersecret999'); },
    startUi: () => ({ url: 'http://127.0.0.1:9/#token=supersecret888', port: 9 }),
    stopUi: () => false,
  });
  await cmd.execute({ sessionID: 's1', prompt: { text: 'model w1 bad/id' } });
  const last = h2.calls.synthetic[h2.calls.synthetic.length - 1];
  assert.ok(last);
  assert.equal(last.text.includes('supersecret999'), false, 'raw #token= must be redacted before session.synthetic');
});

test('v0.4.0 RPC ping/bye client tracking (tui/gui) prevents sticky silent drop', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v04-rpc-data-');
  const repoDir = makeTempDir('us-v04-rpc-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'c-rpc', directory: repoDir });

    const countToasts = () => host.calls.rpcEvents.filter((e) => e.name === 'toast').length;
    const countSyn = () => host.calls.synthetic.length;

    // Cold headless -> synthetic
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-rpc' });
    assert.equal(countSyn(), 1);
    assert.equal(countToasts(), 0);

    // tui ping -> toast
    assert.deepEqual(await host.callRpc('ping', { client: 'tui' }), { ok: true });
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-rpc' });
    assert.equal(countSyn(), 1);
    assert.equal(countToasts(), 1);

    // tui bye -> falls back to synthetic (no sticky silent drop)
    assert.deepEqual(await host.callRpc('bye', { client: 'tui' }), { ok: true });
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-rpc' });
    assert.equal(countSyn(), 2);
    assert.equal(countToasts(), 1);

    // Both tui and gui active; dropping tui keeps gui alive
    assert.deepEqual(await host.callRpc('ping', { client: 'gui' }), { ok: true });
    assert.deepEqual(await host.callRpc('ping', { client: 'tui' }), { ok: true });
    assert.deepEqual(await host.callRpc('bye', { client: 'tui' }), { ok: true });
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-rpc' });
    assert.equal(countSyn(), 2);
    assert.equal(countToasts(), 2);

    // Dropping gui returns to synthetic fallback
    assert.deepEqual(await host.callRpc('bye', { client: 'gui' }), { ok: true });
    await host.invokeCommand('swarm', 'help', { sessionID: 'c-rpc' });
    assert.equal(countSyn(), 3);
    assert.equal(countToasts(), 2);

    // Backwards-compatible empty-input ping/bye
    assert.deepEqual(await host.callRpc('ping'), { ok: true });
    assert.deepEqual(await host.callRpc('bye'), { ok: true });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('v0.4.0 swarm stop tool skips coordinator interrupt while /swarm stop still interrupts coordinator', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v04-stop-data-');
  const repoDir = makeTempDir('us-v04-stop-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));

    host.seedSession({ id: 'c-tool', directory: repoDir });
    await host.invokeCommand('swarm', 'check stop tool interrupt', { sessionID: 'c-tool' });
    const w1 = JSON.parse((await host.invokeTool('swarm', {
      action: 'add', name: 'w1', read_only: true,
      brief: 'Read-only worker checking tool stop interrupt behavior cleanly.',
    }, { sessionID: 'c-tool' })).content).workers[0];
    host.calls.interrupt.length = 0;
    await host.invokeTool('swarm', { action: 'stop' }, { sessionID: 'c-tool' });
    assert.equal(host.calls.interrupt.some((i) => i.sessionID === 'c-tool'), false, 'swarm stop tool must not self-interrupt coordinator');
    assert.equal(host.calls.interrupt.some((i) => i.sessionID === w1.sessionId), true, 'swarm stop tool must still interrupt active worker');

    host.seedSession({ id: 'c-cmd', directory: repoDir });
    await host.invokeCommand('swarm', 'check stop cmd interrupt', { sessionID: 'c-cmd' });
    const w2 = JSON.parse((await host.invokeTool('swarm', {
      action: 'add', name: 'w2', read_only: true,
      brief: 'Read-only worker checking slash stop interrupt behavior cleanly.',
    }, { sessionID: 'c-cmd' })).content).workers[0];
    host.calls.interrupt.length = 0;
    await host.invokeCommand('swarm', 'stop', { sessionID: 'c-cmd' });
    assert.equal(host.calls.interrupt.some((i) => i.sessionID === 'c-cmd'), true, '/swarm stop must still interrupt coordinator');
    assert.equal(host.calls.interrupt.some((i) => i.sessionID === w2.sessionId), true, '/swarm stop must still interrupt active worker');
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('v0.4.0 RPC barrierTargets and UiSnapshot barriers exclude targets already marked [done]', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v04-bar-data-');
  const repoDir = makeTempDir('us-v04-bar-repo-');
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    host.seedSession({ id: 'c-bar', directory: repoDir });
    await host.invokeCommand('swarm', 'check barrier filtering', { sessionID: 'c-bar' });
    const addRo = async (name) => JSON.parse((await host.invokeTool('swarm', {
      action: 'add', name, read_only: true,
      brief: `Read-only worker ${name} verifying pending barrier target filtering.`,
    }, { sessionID: 'c-bar' })).content).workers[0];
    const w1 = await addRo('w1');
    await addRo('w2');

    const st0 = JSON.parse((await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-bar' })).content);
    const parked = JSON.parse((await host.invokeTool('swarm_wait', { since: st0.head, wait_for: ['w1', 'w2'] }, { sessionID: 'c-bar' })).content);
    assert.equal(parked.parked, true);

    await host.invokeCommand('swarm', 'ui', { sessionID: 'c-bar' });
    const uiUrl = fs.readFileSync(path.join(dataDir, 'ui-url.txt'), 'utf8').trim();
    const rpc1 = await host.callRpc('snapshot', { sessionID: 'c-bar' });
    const ui1 = await readFirstSseSnapshot(uiUrl);
    assert.deepEqual(rpc1.barrierTargets, ['w1', 'w2']);
    assert.deepEqual(ui1.barriers.map((b) => b.targets), [['w1', 'w2']]);

    await host.invokeTool('board_post', { text: 'w1 finished cleanly', kind: 'done' }, { sessionID: w1.sessionId });
    const rpc2 = await host.callRpc('snapshot', { sessionID: 'c-bar' });
    const ui2 = await readFirstSseSnapshot(uiUrl);
    assert.deepEqual(rpc2.barrierTargets, ['w2']);
    assert.deepEqual(ui2.barriers.map((b) => b.targets), [['w2']]);
    const st1 = JSON.parse((await host.invokeTool('swarm', { action: 'status' }, { sessionID: 'c-bar' })).content);
    assert.deepEqual(st1.barriers[0].waitFor, ['w1', 'w2']);
    await host.invokeCommand('swarm', 'ui stop', { sessionID: 'c-bar' });
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
    rmTempDir(dataDir);
  }
});

test('v0.4.0 public-repo hygiene: zero BOM, CRLF, local user paths, or secret patterns', () => {
  const s = (...codes) => String.fromCharCode(...codes);
  const forbidden = [
    ['user-token', new RegExp(s(118, 101, 114, 103, 108, 97, 115), 'i')],
    ['legacy-token', new RegExp(s(102, 117, 106, 105, 97, 110, 103), 'i')],
    ['win-users-path', new RegExp(s(67, 58, 91, 92, 92, 47, 93, 85, 115, 101, 114, 115, 91, 92, 92, 47, 93), 'i')],
    ['cjk', /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/],
  ];
  const secretPatterns = [
    ['gh-pat', new RegExp(s(103, 104, 112, 95))],
    ['openai-key', new RegExp(s(115, 107, 45, 112, 114, 111, 106, 45))],
    ['private-key', new RegExp(`${s(66, 69, 71, 73, 78)}.*${s(80, 82, 73, 86, 65, 84, 69, 32, 75, 69, 89)}`)],
  ];
  const secretFixtureFiles = new Set(['src/security.ts', 'tests/security.test.mjs', 'tests/store-board.test.mjs']);
  const files = [
    ...walk(path.join(ROOT, 'src')),
    ...walk(path.join(ROOT, 'gui')),
    ...walk(path.join(ROOT, 'tests')),
    ...walk(path.join(ROOT, 'docs')),
    ...walk(path.join(ROOT, 'scripts')),
    path.join(ROOT, 'README.md'),
    path.join(ROOT, 'package.json'),
  ].filter((f) => fs.existsSync(f));

  assert.ok(files.length > 0);
  for (const f of files) {
    const rel = path.relative(ROOT, f).replaceAll('\\', '/');
    const buf = fs.readFileSync(f);
    assert.equal(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `BOM in ${rel}`);
    assert.equal(buf.includes(0x0d), false, `CRLF in ${rel}`);
    const txt = buf.toString('utf8');
    for (const [name, re] of forbidden) {
      assert.equal(re.test(txt), false, `forbidden ${name} in ${rel}`);
    }
    if (!secretFixtureFiles.has(rel)) {
      for (const [name, re] of secretPatterns) {
        assert.equal(re.test(txt), false, `forbidden ${name} in ${rel}`);
      }
    }
  }
});
