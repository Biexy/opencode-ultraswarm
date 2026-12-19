import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { setup } from '../src/index.ts';
import { openStore } from '../src/store.ts';
import { postMessage, readBoard } from '../src/board.ts';
import { defaultConfig } from '../src/config.ts';
import { getRegistry } from '../src/registry.ts';
import { COORDINATOR_ACTIVATION_HINT, COORDINATOR_CHARTER, WORKER_CHARTER } from '../src/charter.ts';
import { UI_ASSETS_BYTES } from '../src/ui-assets.ts';
import { TOOL_NAMES, WORKER_TOOL_NAMES } from '../src/types.ts';
import { createMockV2Host, makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

test('hygiene: v0.2.0 deps, config, source/bundle/line-length, charter/UI/wire/pack budgets, and 0 BOM/CRLF/CJK/PII/pretty-JSON', { timeout: 30_000 }, async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, 'dependencies must be empty');
  assert.equal(Object.keys(pkg.devDependencies ?? {}).length, 0, 'devDependencies must be empty');
  assert.ok(Object.keys(defaultConfig()).length <= 12, 'config keys must be <= 12');

  const buildScript = fs.readFileSync(path.join(ROOT, 'scripts', 'build.mjs'), 'utf8');
  assert.equal(buildScript.includes('--minify-identifiers'), false, '--minify-identifiers must stay OFF');

  assert.equal(fs.existsSync(path.join(ROOT, 'docs', 'PLAYBOOK.md')), true, 'docs/PLAYBOOK.md must exist');
  assert.ok(fs.readFileSync(path.join(ROOT, 'docs', 'PLAYBOOK.md'), 'utf8').trim().length > 0, 'docs/PLAYBOOK.md must be non-empty');
  assert.equal(fs.existsSync(path.join(ROOT, '.gitattributes')), true, '.gitattributes must exist');

  assert.ok(COORDINATOR_CHARTER.length > 0 && COORDINATOR_CHARTER.length <= 3_200, `COORDINATOR_CHARTER ${COORDINATOR_CHARTER.length}c > 3200c`);
  assert.ok(Math.ceil(COORDINATOR_CHARTER.length / 4) <= 800, 'COORDINATOR_CHARTER exceeds 800 tok');
  assert.ok(WORKER_CHARTER.length > 0 && WORKER_CHARTER.length <= 1_350, `WORKER_CHARTER ${WORKER_CHARTER.length}c > 1350c`);
  assert.ok(Math.ceil(WORKER_CHARTER.length / 4) <= 338, 'WORKER_CHARTER exceeds 338 tok');
  assert.ok(COORDINATOR_ACTIVATION_HINT.length > 0 && COORDINATOR_ACTIVATION_HINT.length <= 100, `COORDINATOR_ACTIVATION_HINT ${COORDINATOR_ACTIVATION_HINT.length}c > 100c`);
  assert.ok(UI_ASSETS_BYTES > 0 && UI_ASSETS_BYTES <= 20_480, `UI_ASSETS_BYTES ${UI_ASSETS_BYTES}B > 20480B`);

  const srcFiles = walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.ts'));
  assert.ok(srcFiles.length > 0);
  let prodLines = 0;
  let nonWsBytes = 0;
  let over240 = 0;
  let maxCodeLineLen = 0;
  for (const f of srcFiles) {
    const base = path.basename(f);
    const txt = fs.readFileSync(f, 'utf8');
    const lines = txt.length ? txt.replace(/\n$/, '').split('\n') : [];
    prodLines += lines.length;
    if (base === 'ui-assets.ts') continue;
    nonWsBytes += Buffer.byteLength(txt.replace(/\s+/g, ''), 'utf8');
    for (const ln of lines) {
      if (base === 'charter.ts' && /^\s*export\s+const\s+\w+_(?:CHARTER|HINT)\b/.test(ln)) continue;
      if (base === 'store.ts' && /^\s*"CREATE /.test(ln)) continue;
      if (ln.length > 240) over240 += 1;
      if (ln.length > maxCodeLineLen) maxCodeLineLen = ln.length;
    }
  }
  // v0.4.1: core src/*.ts (excluding lazy ui-assets.ts) nonWs <= 232,500 B; over240 <= 64
  assert.ok(nonWsBytes <= 232_500, `core non-ws src/*.ts ${nonWsBytes}B exceeds 232500B budget`);
  assert.ok(over240 <= 64, `code lines >240c count ${over240} exceeds 64 budget`);
  assert.ok(maxCodeLineLen <= 1_739, `maxCodeLineLen ${maxCodeLineLen}c exceeds 1739c budget`);

  const distFile = path.join(ROOT, 'dist', 'index.js');
  const uiFile = path.join(ROOT, 'dist', 'ui.js');
  const tuiFile = path.join(ROOT, 'dist', 'tui.js');
  if (fs.existsSync(distFile)) {
    const buf = fs.readFileSync(distFile);
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, 'BOM in dist/index.js');
    assert.ok(buf.length <= 168_000, `dist/index.js ${buf.length}B exceeds 168000B v0.4.1 budget`);
    assert.ok(buf.length <= 183_300, `dist/index.js ${buf.length}B exceeds 183300B hard ceiling`);
    assert.equal(fs.existsSync(uiFile), true, 'dist/ui.js must be built alongside dist/index.js');
    const ubuf = fs.readFileSync(uiFile);
    assert.equal(ubuf[0] === 0xef && ubuf[1] === 0xbb && ubuf[2] === 0xbf, false, 'BOM in dist/ui.js');
    assert.ok(ubuf.length > 0 && ubuf.length <= 24_576, `dist/ui.js ${ubuf.length}B exceeds 24576B budget`);
    assert.equal(fs.existsSync(tuiFile), true, 'dist/tui.js must be built alongside dist/index.js');
    const tbuf = fs.readFileSync(tuiFile);
    assert.equal(tbuf[0] === 0xef && tbuf[1] === 0xbb && tbuf[2] === 0xbf, false, 'BOM in dist/tui.js');
    assert.ok(tbuf.length > 0 && tbuf.length <= 12_288, `dist/tui.js ${tbuf.length}B exceeds 12288B budget`);

    // Synchronous 8-file publish inventory check (matches package.json "files" without 2.2s npm cold boot)
    const distEntries = fs.readdirSync(path.join(ROOT, 'dist')).map((n) => `dist/${n}`).sort();
    const guiEntries = fs.readdirSync(path.join(ROOT, 'gui')).map((n) => `gui/${n}`).sort();
    const expectedPack = ['LICENSE', 'README.md', ...distEntries, ...guiEntries, 'package.json'].sort();
    assert.deepEqual(expectedPack, [
      'LICENSE',
      'README.md',
      'dist/index.js',
      'dist/tui.js',
      'dist/ui.js',
      'gui/init.js',
      'gui/plugin.toml',
      'package.json',
    ], `expected 8 publishable files, got ${JSON.stringify(expectedPack)}`);
    assert.equal(expectedPack.some((p) => p.startsWith('docs/')), false, `pack must exclude docs/: ${JSON.stringify(expectedPack)}`);
  }
  assert.deepEqual(pkg.files, ['dist', 'gui', 'README.md'], 'package.json files must ship dist, gui, and README.md only');

  // Wire tokens: solo 0, coordinator <= 1050, worker <= 550
  resetGlobalSymbols();
  const wireData = makeTempDir('us-wire-data-');
  const wireRepo = makeTempDir('us-wire-repo-');
  const wireHost = createMockV2Host();
  let wireDispose;
  try {
    wireDispose = await setup(wireHost.makeContext({ directory: wireRepo, options: { data_dir: wireData } }));
    const tokOf = (name) => {
      const t = wireHost.tools.get(name);
      assert.ok(t, `missing tool ${name}`);
      return Math.ceil(JSON.stringify({ name: t.name, description: t.description, input: t.input }).length / 4);
    };
    const coordTok = TOOL_NAMES.reduce((sum, n) => sum + tokOf(n), 0);
    const workerTok = WORKER_TOOL_NAMES.reduce((sum, n) => sum + tokOf(n), 0);
    assert.ok(coordTok <= 1_050, `coord wire tokens ${coordTok} > 1050`);
    assert.ok(workerTok <= 550, `worker wire tokens ${workerTok} > 550`);
    wireHost.seedSession({ id: 'wire-solo', directory: wireRepo });
    const soloEv = { sessionID: 'wire-solo', system: [{ type: 'text', text: 'base' }], tools: { swarm: {}, board_post: {}, board_read: {}, swarm_wait: {} } };
    await wireHost.runContextHook(soloEv);
    assert.deepEqual(Object.keys(soloEv.tools), [], 'solo session must receive 0 swarm tools');
    assert.equal(soloEv.system.length, 1, 'solo session must receive 0 B added to system');
  } finally {
    if (wireDispose) await wireDispose();
    wireHost.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(wireRepo);
    rmTempDir(wireData);
  }

  const cjkRe = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
  const legacyRe = new RegExp(`fuj${'iang'}`, 'i');
  const piiRe = new RegExp(`verg${'las'}`, 'i');
  const prettyJsonRe = /JSON\.stringify\([^)]*,\s*null\s*,\s*\d+\s*\)/;
  const textChecked = [
    ...walk(path.join(ROOT, 'src')),
    ...walk(path.join(ROOT, 'gui')),
    ...walk(path.join(ROOT, 'tests')),
    ...walk(path.join(ROOT, 'scripts')),
    ...walk(path.join(ROOT, 'docs')),
    path.join(ROOT, 'README.md'),
    path.join(ROOT, 'LICENSE'),
    path.join(ROOT, '.gitattributes'),
  ].filter((f) => fs.existsSync(f));
  const checked = [
    ...textChecked,
    ...walk(path.join(ROOT, '.github')),
    path.join(ROOT, 'package.json'),
    path.join(ROOT, 'tsconfig.json'),
  ].filter((f) => fs.existsSync(f));

  for (const f of checked) {
    const buf = fs.readFileSync(f);
    const rel = path.relative(ROOT, f);
    assert.equal(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `BOM in ${rel}`);
    assert.equal(buf.includes(13), false, `CRLF in ${rel}`);
    const txt = buf.toString('utf8');
    assert.equal(cjkRe.test(txt), false, `CJK char in ${rel}`);
    assert.equal(legacyRe.test(txt), false, `legacy token in ${rel}`);
    assert.equal(piiRe.test(txt), false, `PII token in ${rel}`);
  }
  for (const f of textChecked) {
    const txt = fs.readFileSync(f, 'utf8');
    assert.equal(prettyJsonRe.test(txt), false, `pretty-print JSON.stringify in ${path.relative(ROOT, f)}`);
  }
});

test('perf budgets: setup() <=15ms (0 idle timers/ports), board_post <=5ms, board_read <=3ms @ 1000 posts', async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-perf-data-');
  const repoDir = makeTempDir('us-perf-repo-');
  const host = createMockV2Host();
  try {
    // Warm up once
    const w = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
    await w();

    const runs = 5;
    const t0 = performance.now();
    for (let i = 0; i < runs; i += 1) {
      const d = await setup(host.makeContext({ directory: repoDir, options: { data_dir: dataDir } }));
      assert.equal(getRegistry().hasWatchdog, false);
      assert.equal(getRegistry().uis.size, 0);
      await d();
    }
    const setupAvgMs = (performance.now() - t0) / runs;
    assert.ok(setupAvgMs <= 15, `setup() avg ${setupAvgMs.toFixed(2)}ms exceeds 15ms budget`);
  } finally {
    host.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir);
  }

  const store = openStore(path.join(dataDir, 'swarm.db'), { dataDir });
  try {
    const now = Date.now();
    store.run(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
       VALUES ('sw-perf', 'perf', '/r', 'c-perf', 'active', 0, ?, ?, 45, 2000000, NULL, 0, 0, 0, 0, 0)`,
      now, now,
    );
    // Seed 900 posts, then benchmark 100 posts -> 1000 total
    store.transaction(() => {
      for (let i = 1; i <= 900; i += 1) {
        postMessage(store, { swarmId: 'sw-perf', sender: 'w1', kind: 'post', mentions: i % 5 === 0 ? ['w2'] : [], text: `seed message #${i} payload` });
      }
    });
    const tp0 = performance.now();
    for (let i = 901; i <= 1000; i += 1) {
      postMessage(store, { swarmId: 'sw-perf', sender: 'w1', kind: 'post', mentions: ['w2'], text: `bench @w2 message #${i} payload` });
    }
    const postAvgMs = (performance.now() - tp0) / 100;
    assert.ok(postAvgMs <= 5, `board_post avg ${postAvgMs.toFixed(2)}ms exceeds 5ms budget`);

    // Benchmark 50 reads over 1000 posts
    const tr0 = performance.now();
    for (let i = 0; i < 50; i += 1) {
      const r = readBoard(store, { swarmId: 'sw-perf', since: 900, mentions: ['w2'], limit: 20 });
      assert.equal(r.head, 1000);
      assert.equal(r.messages.length, 20);
    }
    const readAvgMs = (performance.now() - tr0) / 50;
    assert.ok(readAvgMs <= 3, `board_read avg ${readAvgMs.toFixed(2)}ms exceeds 3ms budget`);
    // Mark swarm stopped so returning-user idle setup() regression can benchmark stopped-only swarm.db (#92 #1)
    store.run("UPDATE swarms SET status='stopped' WHERE id='sw-perf'");
  } finally {
    store.forceClose();
  }

  // Returning-user idle setup() with stopped-only swarm.db must stay <= 15ms and leave DB closed (#92 #1)
  const repoDir2 = makeTempDir('us-perf-ret-');
  const host2 = createMockV2Host();
  try {
    const retRuns = 5;
    const dbPath = path.join(dataDir, 'swarm.db');
    const samples = [];
    for (let i = 0; i < retRuns; i += 1) {
      resetGlobalSymbols();
      const ts0 = performance.now();
      const d = await setup(host2.makeContext({ directory: repoDir2, options: { data_dir: dataDir } }));
      samples.push(performance.now() - ts0);
      assert.equal(getRegistry().stores.size, 0, 'idle hydrate must close stopped-only DB');
      assert.equal(getRegistry().hasWatchdog, false);
      assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'idle hydrate must leave no -wal file');
      await d();
      assert.equal(getRegistry().stores.size, 0, 'dispose must leave stores empty');
      assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'dispose must leave no -wal file');
    }
    samples.sort((a, b) => a - b);
    const retMedMs = samples[Math.floor(samples.length / 2)];
    assert.ok(retMedMs <= 15, `returning idle setup() median ${retMedMs.toFixed(2)}ms exceeds 15ms budget (samples=${samples.map((x) => x.toFixed(1)).join(',')})`);
  } finally {
    host2.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(repoDir2);
    rmTempDir(dataDir);
  }
});
