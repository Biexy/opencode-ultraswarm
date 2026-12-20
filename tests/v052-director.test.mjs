import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  COORDINATOR_ACTIVATION_HINT,
  COORDINATOR_CHARTER,
  WORKER_CHARTER,
  ensureCoordinatorCharter,
  ensureWorkerCharter,
  getCoordinatorCharter,
  getWorkerCharter,
  readPlaybookSection,
} from '../src/charter.ts';
import { defaultConfig } from '../src/config.ts';
import { BUILTIN_RECIPES, setup } from '../src/index.ts';
import { DB_FILENAME, PLUGIN_VERSION, getRegistry } from '../src/registry.ts';
import { createRuntime } from '../src/runtime.ts';
import { SCHEMA_VERSION, openStore } from '../src/store.ts';
import { createTempGitRepo, gitSync } from './helpers/git-fixture.mjs';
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
async function waitUntil(pred, ms = 4000, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(step);
  }
  return Boolean(await pred());
}

test('v0.5.2 S1-S3: roleLabel invariance, externalized PLAYBOOK charters & KV-neutral Turn-0 repo snapshot', async () => {
  // S2: externalized PLAYBOOK.md sections load cleanly; inline CC/WC fallback untouched; CAH verbatim
  const dirCh = getCoordinatorCharter();
  const wrkCh = getWorkerCharter();
  assert.ok(dirCh.length > COORDINATOR_CHARTER.length && dirCh.includes('roleLabel'));
  assert.ok(wrkCh.length > WORKER_CHARTER.length && wrkCh.includes('roleLabel'));
  assert.equal(dirCh, readPlaybookSection('director-charter'));
  assert.equal(wrkCh, readPlaybookSection('worker-charter'));
  assert.ok(readPlaybookSection('turn0').includes('roleLabel'));
  assert.equal(COORDINATOR_ACTIVATION_HINT, 'Swarm active. Follow the coordinator charter in system.');

  // 3x ensure* yields 1 byte-identical event.system entry
  const sys = [{ type: 'text', text: 'base' }];
  ensureCoordinatorCharter(sys);
  ensureCoordinatorCharter(sys);
  ensureCoordinatorCharter(sys);
  ensureWorkerCharter(sys);
  ensureWorkerCharter(sys);
  assert.equal(sys.length, 3);
  assert.equal(sys[1].text, dirCh);
  assert.equal(sys[2].text, wrkCh);

  // S1 + S2 (post-stop strip) + S3 (git & non-git Turn-0 snapshot below verbatim CAH)
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v052-s1-data-');
  const repo = createTempGitRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  fs.mkdirSync(path.join(repo.dir, 'node_modules', 'pkg'), { recursive: true });
  for (let i = 0; i < 14; i++) fs.writeFileSync(path.join(repo.dir, `f${String(i).padStart(2, '0')}.txt`), 'x\n', 'utf8');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'dirty\n', 'utf8');

  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 2 } }));
    host.seedSession({ id: 'c-s1', directory: repo.dir });

    // S3 headless start in dirty git repo with >12 entries + node_modules
    await host.invokeCommand('swarm', 'ship the director wave', { sessionID: 'c-s1' });
    const startMsg = host.calls.prompt[host.calls.prompt.length - 1].text;
    assert.ok(startMsg.startsWith(COORDINATOR_ACTIVATION_HINT), 'Turn-0 prompt must lead with verbatim CAH');
    assert.match(startMsg, /Repo: git=yes branch=.* dirty=yes default_ws=worktree top=\[/);
    assert.equal(startMsg.includes('.git'), false, 'top entries must omit .git');
    assert.equal(startMsg.includes('node_modules'), false, 'top entries must omit node_modules');
    assert.ok(startMsg.includes(readPlaybookSection('turn0')));
    assert.ok(startMsg.indexOf(readPlaybookSection('turn0')) < startMsg.indexOf('Task:'));

    // Repeat /swarm (cr===false) omits Repo:/turn0 header
    await host.invokeCommand('swarm', 'follow up task', { sessionID: 'c-s1' });
    const repeatMsg = host.calls.prompt[host.calls.prompt.length - 1].text;
    assert.equal(repeatMsg.includes('Repo: git='), false, 'repeat /swarm must omit Turn-0 Repo header');

    // event.system must have 0 Repo:/## turn0 strings and strip loaded charter post-stop
    const evSys = { sessionID: 'c-s1', system: [{ type: 'text', text: 'base' }], tools: { swarm: {} }, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] };
    await host.runContextHook(evSys);
    assert.equal(evSys.system.filter((s) => String(s.text ?? s) === dirCh).length, 1);
    assert.equal(evSys.system.some((s) => /Repo: git=|## turn0/.test(String(s.text ?? s))), false);

    // S1: roleLabel kept separate from metadata.ultraswarm.role, appears in fWI & /swarm status, survives queue->pump & respawn
    const a1 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'arch', roleLabel: 'Systems Architect', read_only: true,
      brief: 'Inspect layout and post a short architecture ownership map.',
    }, { sessionID: 'c-s1' }));
    assert.equal(a1.ok, true);
    assert.equal(host.calls.create[0].metadata.ultraswarm.role, 'worker', 'metadata.ultraswarm.role must stay "worker"');
    const archInit = host.calls.synthetic.find((c) => c.sessionID === a1.workers[0].sessionId).text;
    assert.ok(archInit.startsWith('Inspect layout'), 'fWI must keep brief first');
    assert.match(archInit, /role=Systems Architect/);

    const a2 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'aud', roleLabel: 'Security Auditor', read_only: true,
      brief: 'Audit changed files and report exact line evidence.',
    }, { sessionID: 'c-s1' }));
    const a3 = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'ver', roleLabel: 'Test Verifier', read_only: true, depends_on: ['arch'],
      brief: 'Verify arch notes once arch posts completion on board.',
    }, { sessionID: 'c-s1' }));
    assert.equal(a2.ok && a3.ok, true);
    assert.equal(a3.workers[0].state, 'queued');

    await host.invokeCommand('swarm', 'status', { sessionID: 'c-s1' });
    const statusTxt = host.calls.synthetic[host.calls.synthetic.length - 1].text;
    assert.ok(statusTxt.includes('arch (Systems Architect)'));
    assert.ok(statusTxt.includes('ver (Test Verifier)'));

    // Queue -> pump preserves roleLabel in fWI (finish arch turn to free 1 of max_concurrent=2 slots)
    await host.invokeTool('board_post', { kind: 'done', text: '@coordinator [done] arch map ready' }, { sessionID: a1.workers[0].sessionId });
    host.emit('session.execution.succeeded', { sessionID: a1.workers[0].sessionId });
    assert.equal(await waitUntil(() => host.calls.synthetic.some((c) => /role=Test Verifier/.test(c.text || '')), 3000, 25), true);

    // Respawn preserves roleLabel on paused worker
    await host.invokeCommand('swarm', 'pause aud', { sessionID: 'c-s1' });
    await host.invokeCommand('swarm', 'respawn aud', { sessionID: 'c-s1' });
    assert.ok(host.calls.synthetic.some((c) => c.sessionID !== a2.workers[0].sessionId && /role=Security Auditor/.test(c.text || '')));

    // Post-stop removes loaded charter from reused system array (distinct event object per host dispatch)
    await host.invokeCommand('swarm', 'stop --force', { sessionID: 'c-s1' });
    await host.runContextHook({ ...evSys });
    assert.equal(evSys.system.filter((s) => String(s.text ?? s) === dirCh).length, 0);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }

  // Non-git Turn-0 Repo: git=no ... default_ws=inherit
  resetGlobalSymbols();
  const ngData = makeTempDir('us-v052-ng-data-');
  const ngDir = makeTempDir('us-v052-ng-repo-');
  const ngHost = createMockV2Host();
  let ngDisp;
  try {
    ngDisp = await setup(ngHost.makeContext({ directory: ngDir, options: { data_dir: ngData } }));
    ngHost.seedSession({ id: 'c-ng', directory: ngDir });
    await ngHost.invokeCommand('swarm', 'non-git check', { sessionID: 'c-ng' });
    assert.match(ngHost.calls.prompt[ngHost.calls.prompt.length - 1].text, /Repo: git=no branch=- dirty=no default_ws=inherit/);
  } finally {
    if (ngDisp) await ngDisp();
    ngHost.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(ngDir);
    rmTempDir(ngData);
  }
});

test('v0.5.2 S4-S8: atomic workers[] DAG, auto workspace, read_only shard_leases, <30c stub floor & wait_for:"all"', { timeout: 30_000 }, async () => {
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v052-s4-data-');
  const repo = createTempGitRepo({ 'mod1.js': '1\n', 'mod2.js': '2\n', 'mod3.js': '3\n', 'mod4.js': '4\n', 'app.js': '0\n' });
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 8 } }));
    host.seedSession({ id: 'c-w', directory: repo.dir });
    await host.invokeCommand('swarm', 'wave director test', { sessionID: 'c-w' });

    // S7: <30c non-read_only non-tasks[] writer rejects (dry_run & live); 30c, read_only & tasks[] pass
    const shortDry = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'st1', brief: 'x'.repeat(29), dry_run: true }, { sessionID: 'c-w' }));
    assert.equal(shortDry.ok, false);
    assert.match(shortDry.reason || shortDry.error || '', /writer brief too short/i);
    const shortLive = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'st1', brief: 'x'.repeat(29) }, { sessionID: 'c-w' }));
    assert.equal(shortLive.ok, false);
    assert.equal(host.calls.create.length, 0);
    const ok30 = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'st30', brief: 'x'.repeat(30), dry_run: true }, { sessionID: 'c-w' }));
    assert.equal(ok30.ok, true);
    const okRo = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'stro', brief: 'short ro', read_only: true, dry_run: true }, { sessionID: 'c-w' }));
    assert.equal(okRo.ok, true);
    const okShard = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'stsh', brief: 'short', tasks: ['a', 'b'], dry_run: true }, { sessionID: 'c-w' }));
    assert.equal(okShard.ok, true);

    // S5: auto workspace default (omitted -> inherit for ro/lease-less writer, worktree for git write-leased writer)
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'add', name: 'aw-ro', read_only: true, brief: 'Read only scout check.', dry_run: true }, { sessionID: 'c-w' })).workspace, 'inherit');
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'add', name: 'aw-nl', brief: 'Lease-less writer brief exceeding thirty chars.', dry_run: true }, { sessionID: 'c-w' })).workspace, 'inherit');
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'add', name: 'aw-wt', leases: ['app.js'], brief: 'Git writer with explicit lease exceeding thirty chars.', dry_run: true }, { sessionID: 'c-w' })).workspace, 'worktree');
    assert.equal(parseRes(await host.invokeTool('swarm', { action: 'add', name: 'aw-ex', workspace: 'inherit', leases: ['app.js'], brief: 'Explicit workspace override exceeding thirty chars.', dry_run: true }, { sessionID: 'c-w' })).workspace, 'inherit');

    // S8: wait_for:"all" on empty roster rejects cleanly
    const waitEmpty = parseRes(await host.invokeTool('swarm_wait', { wait_for: 'all' }, { sessionID: 'c-w' }));
    assert.equal(waitEmpty.ok, false);
    assert.match(waitEmpty.error || '', /wait_for empty/i);

    // S4 negative validation: cycle, missing dep, dup name, mixed workers[]+name, parallel overlap
    const cyc = parseRes(await host.invokeTool('swarm', { action: 'add', workers: [
      { name: 'a', brief: 'Node A in cycle test with enough brief length.', depends_on: ['b'] },
      { name: 'b', brief: 'Node B in cycle test with enough brief length.', depends_on: ['a'] },
    ] }, { sessionID: 'c-w' }));
    assert.equal(cyc.ok, false);
    const miss = parseRes(await host.invokeTool('swarm', { action: 'add', workers: [
      { name: 'a', brief: 'Node depending on missing target with full brief.', depends_on: ['ghost'] },
    ] }, { sessionID: 'c-w' }));
    assert.equal(miss.ok, false);
    const dup = parseRes(await host.invokeTool('swarm', { action: 'add', workers: [
      { name: 'a', read_only: true, brief: 'Dup one.' },
      { name: 'a', read_only: true, brief: 'Dup two.' },
    ] }, { sessionID: 'c-w' }));
    assert.equal(dup.ok, false);
    const mix = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'x', workers: [
      { name: 'a', read_only: true, brief: 'Mixed.' },
    ] }, { sessionID: 'c-w' }));
    assert.equal(mix.ok, false);
    const ov = parseRes(await host.invokeTool('swarm', { action: 'add', workers: [
      { name: 'o1', leases: ['app.js'], brief: 'Parallel overlapping writer one brief text.' },
      { name: 'o2', leases: ['app.js'], brief: 'Parallel overlapping writer two brief text.' },
    ] }, { sessionID: 'c-w' }));
    assert.equal(ov.ok, false);

    // S4 positive: out-of-order atomic workers[] DAG topo-sorts scout -> impl -> synth (and serialized same-file waves pass)
    const wave = parseRes(await host.invokeTool('swarm', { action: 'add', workers: [
      { name: 'synth', roleLabel: 'Test Verifier', read_only: true, depends_on: ['impl'], read_leases: ['app.js'], brief: 'Verify impl edits to app.js.' },
      { name: 'impl', roleLabel: 'Core Builder', leases: ['app.js'], depends_on: ['scout'], brief: 'Update app.js cleanly after scout completes.' },
      { name: 'scout', roleLabel: 'Codebase Scout', read_only: true, read_leases: ['app.js'], brief: 'Inspect app.js layout.' },
    ] }, { sessionID: 'c-w' }));
    assert.equal(wave.ok, true);
    assert.deepEqual(wave.workers.map((w) => w.name), ['scout', 'impl', 'synth']);
    assert.equal(wave.workers[0].state, 'working');
    assert.equal(wave.workers[1].state, 'queued');
    assert.equal(wave.workers[2].state, 'queued');
    assert.ok(Array.isArray(wave.queued) && wave.queued.includes('impl') && wave.queued.includes('synth'));

    // S6: read_only shard_leases yields exactly 4 read lease rows (1 file/shard, never 16/20)
    const sh = parseRes(await host.invokeTool('swarm', {
      action: 'add', name: 'mod', read_only: true, brief: 'Audit assigned module.',
      tasks: ['mod1.js', 'mod2.js', 'mod3.js', 'mod4.js'],
      shard_leases: ['{task}'],
    }, { sessionID: 'c-w' }));
    assert.equal(sh.ok, true);
    const st = getRegistry().getStore(dataDir);
    const modLeases = st.all("SELECT holder, norm_path, mode FROM leases WHERE holder LIKE 'mod-%' AND norm_path NOT LIKE '%scoped'");
    assert.equal(modLeases.length, 4, `expected 4 per-shard read leases, got ${JSON.stringify(modLeases)}`);
    assert.ok(modLeases.every((l) => l.mode === 'read'));

    // S8: wait_for:"all" parks until every active/queued worker posts [done], then barrier_met
    const wAll = parseRes(await host.invokeTool('swarm_wait', { wait_for: 'all' }, { sessionID: 'c-w' }));
    assert.equal(wAll.parked, true);
    assert.equal(wAll.hint, 'Parked; end turn (0 tools).');
    assert.ok(Array.isArray(wAll.waiting_on) && wAll.waiting_on.includes('scout') && wAll.waiting_on.includes('synth'));
    for (const swk of sh.workers) {
      await host.invokeTool('board_post', { kind: 'done', text: `${swk.name} ok` }, { sessionID: swk.sessionId });
    }
    await host.invokeTool('board_post', { kind: 'done', text: 'scout ok' }, { sessionID: wave.workers[0].sessionId });
    assert.equal(await waitUntil(() => !!host.calls.create.find((c) => c.metadata?.ultraswarm?.worker === 'impl'), 3000, 25), true);
    const implSid = st.get("SELECT session_id FROM workers WHERE name='impl'").session_id;
    await host.invokeTool('board_post', { kind: 'done', text: 'impl ok' }, { sessionID: implSid });
    assert.equal(await waitUntil(() => !!host.calls.create.find((c) => c.metadata?.ultraswarm?.worker === 'synth'), 3000, 25), true);
    const synthSid = st.get("SELECT session_id FROM workers WHERE name='synth'").session_id;
    await host.invokeTool('board_post', { kind: 'done', text: 'synth ok' }, { sessionID: synthSid });
    assert.equal(await waitUntil(() => st.all("SELECT body FROM messages WHERE body LIKE '%barrier_met%'").length > 0, 3000, 25), true);

    // Rollback on mid-wave failure leaves 0 residue
    const badWave = parseRes(await host.invokeTool('swarm', {
      action: 'add', workers: [
        { name: 'rb1', read_only: true, brief: 'Valid first worker.' },
        { name: 'rb2', leases: ['../escape'], brief: 'Escaping lease fails pass-1 without leaving rb1.' },
      ],
    }, { sessionID: 'c-w' }));
    assert.equal(badWave.ok, false);
    assert.equal(st.get("SELECT COUNT(*) AS n FROM workers WHERE name IN ('rb1','rb2')").n, 0);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }
});

test('v0.5.2 S9-S10: merge(all:true) fail-closed topo-order & non-git -r feature inherit fallback', { timeout: 30_000 }, async () => {
  // S9: merge(all:true) fail-closed on conflict + clean topo merge + reject mixing all:true with name
  resetGlobalSymbols();
  const dataDir = makeTempDir('us-v052-s9-data-');
  const repo = createTempGitRepo({ 'a.txt': 'base-a\n', 'b.txt': 'base-b\n' });
  const host = createMockV2Host();
  let dispose;
  try {
    dispose = await setup(host.makeContext({ directory: repo.dir, options: { data_dir: dataDir, max_concurrent: 4 } }));
    host.seedSession({ id: 'c-m', directory: repo.dir });
    await host.invokeCommand('swarm', 'merge all check', { sessionID: 'c-m' });
    const head0 = gitSync(repo.dir, ['rev-parse', 'HEAD']).trim();

    const w1 = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w1', leases: ['a.txt'], brief: 'Edit a.txt cleanly inside worktree branch.' }, { sessionID: 'c-m' })).workers[0];
    const w2 = parseRes(await host.invokeTool('swarm', { action: 'add', name: 'w2', leases: ['b.txt'], brief: 'Edit b.txt cleanly inside worktree branch.' }, { sessionID: 'c-m' })).workers[0];
    fs.writeFileSync(path.join(w1.worktreePath, 'a.txt'), 'w1-a\n', 'utf8');
    gitSync(w1.worktreePath, ['add', 'a.txt']); gitSync(w1.worktreePath, ['commit', '-m', 'w1']);
    fs.writeFileSync(path.join(w2.worktreePath, 'b.txt'), 'w2-b\n', 'utf8');
    gitSync(w2.worktreePath, ['add', 'b.txt']); gitSync(w2.worktreePath, ['commit', '-m', 'w2']);

    // Introduce conflict on base b.txt -> merge(all:true) MUST abort cleanly leaving HEAD === head0 and w1 unmerged
    fs.writeFileSync(path.join(repo.dir, 'b.txt'), 'main-conflict-b\n', 'utf8');
    gitSync(repo.dir, ['add', 'b.txt']); gitSync(repo.dir, ['commit', '-m', 'conflict b']);
    const headConflict = gitSync(repo.dir, ['rev-parse', 'HEAD']).trim();
    const failMerge = parseRes(await host.invokeTool('swarm', { action: 'merge', all: true }, { sessionID: 'c-m' }));
    assert.equal(failMerge.ok, false);
    assert.equal(failMerge.merged, false);
    assert.equal(gitSync(repo.dir, ['rev-parse', 'HEAD']).trim(), headConflict, 'fail-closed merge(all:true) must not partially merge w1');

    // Mix all:true with name:'w1' rejects
    const mixErr = parseRes(await host.invokeTool('swarm', { action: 'merge', all: true, name: 'w1' }, { sessionID: 'c-m' }));
    assert.equal(mixErr.ok, false);

    // Reset conflict, merge clean w1+w2 via merge(all:true) -> both land w/ pre_merge checkpoints
    gitSync(repo.dir, ['reset', '--hard', head0]);
    const okMerge = parseRes(await host.invokeTool('swarm', { action: 'merge', all: true }, { sessionID: 'c-m' }));
    assert.equal(okMerge.ok, true);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), 'w1-a\n');
    assert.equal(fs.readFileSync(path.join(repo.dir, 'b.txt'), 'utf8'), 'w2-b\n');
    const st = getRegistry().getStore(dataDir);
    assert.ok(st.get("SELECT COUNT(*) AS n FROM checkpoints WHERE reason='pre_merge'").n >= 2);
  } finally {
    if (dispose) await dispose();
    host.closeAllSubscribers();
    resetGlobalSymbols();
    repo.cleanup();
    rmTempDir(dataDir);
  }

  // S10: non-git -r feature coerces worktree -> inherit without mutating BUILTIN_RECIPES
  resetGlobalSymbols();
  const ngData = makeTempDir('us-v052-s10-data-');
  const ngDir = makeTempDir('us-v052-s10-dir-');
  const origWs = BUILTIN_RECIPES.feature.workers.map((w) => w.workspace);
  const ngHost = createMockV2Host();
  let ngDisp;
  try {
    ngDisp = await setup(ngHost.makeContext({ directory: ngDir, options: { data_dir: ngData } }));
    ngHost.seedSession({ id: 'c-rf', directory: ngDir });
    await ngHost.invokeCommand('swarm', '-r feature build demo app', { sessionID: 'c-rf' });
    const st = getRegistry().getStore(ngData);
    const ws = st.all('SELECT workspace FROM workers');
    assert.ok(ws.length >= 2);
    assert.ok(ws.every((w) => w.workspace === 'inherit'), 'non-git -r feature must coerce recipe workers to inherit');
    assert.deepEqual(BUILTIN_RECIPES.feature.workers.map((w) => w.workspace), origWs, 'BUILTIN_RECIPES must remain unmutated');
  } finally {
    if (ngDisp) await ngDisp();
    ngHost.closeAllSubscribers();
    resetGlobalSymbols();
    rmTempDir(ngDir);
    rmTempDir(ngData);
  }
});

test('v0.5.2 S11-S16: PV===pkg.version, *_OK filtered, R4/R6+dl(si), |parked, gui/ frozen, SCHEMA=5 & narrow TUI polish', { timeout: 30_000 }, async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const distIdx = fs.readFileSync(path.join(ROOT, 'dist', 'index.js'));
  const distTui = fs.readFileSync(path.join(ROOT, 'dist', 'tui.js'));

  // S11 & S15: version match, bundle caps, gui/ byte-identical to b6a371f, SCHEMA_VERSION=5
  assert.equal(PLUGIN_VERSION, pkg.version);
  assert.equal(distIdx.toString('utf8').includes('__USW_VER__'), false, 'dist/index.js must fold __USW_VER__');
  assert.ok(distIdx.length <= 196_608);
  assert.ok(distTui.length <= 12_288);
  assert.equal(distIdx.toString('utf8').includes('node:http'), false);
  assert.equal(distIdx.toString('utf8').includes('./ui.js'), false);
  assert.equal(sha256File(path.join(ROOT, 'gui', 'init.js')), 'dd91a4c08cbbf61a59ed6b736579db12ba1487e398091339c2903c2c780ca8a5');
  assert.equal(sha256File(path.join(ROOT, 'gui', 'plugin.toml')), '81ff2bf763d046f87ea6b63237201b951c30832a9c5f50c43a31f17f2a62ac5f');
  assert.equal(SCHEMA_VERSION, 5);

  // S12: doctor().v === pkg.version, *_OK filtered from last_errors, cli=Xt/Yg matches clients
  resetGlobalSymbols();
  const dData = makeTempDir('us-v052-s12-data-');
  const dRepo = createTempGitRepo({ 'a.txt': 'a\n' });
  const dHost = createMockV2Host();
  let dDisp;
  try {
    dDisp = await setup(dHost.makeContext({ directory: dRepo.dir, options: { data_dir: dData } }));
    dHost.seedSession({ id: 'c-d', directory: dRepo.dir });
    await dHost.invokeCommand('swarm', 'doctor check', { sessionID: 'c-d' });
    const w = parseRes(await dHost.invokeTool('swarm', { action: 'add', name: 'dw', leases: ['a.txt'], brief: 'Dirty worktree worker to trigger salvage ref on force kill.' }, { sessionID: 'c-d' })).workers[0];
    fs.writeFileSync(path.join(w.worktreePath, 'a.txt'), 'dirty-salvage\n', 'utf8');
    await dHost.invokeCommand('swarm', 'kill dw --force', { sessionID: 'c-d' });

    const reg = getRegistry();
    const st = reg.getStore(dData);
    assert.equal(st.get('PRAGMA user_version').user_version, 5);
    assert.equal(st.all('PRAGMA table_info(workers)').some((c) => c.name === 'role_label'), false, 'v5 must not add role_label column');
    const slot = [...reg.instances.values()][0];
    const rep = await reg.diagnose(slot);
    assert.equal(rep.v, pkg.version);
    assert.equal((rep.last_errors || []).some((e) => String(e.code).endsWith('_OK')), false, 'last_errors must exclude *_OK');
    assert.ok(rep.host?.coexist?.clients);
  } finally {
    if (dDisp) await dDisp();
    dHost.closeAllSubscribers();
    resetGlobalSymbols();
    dRepo.cleanup();
    rmTempDir(dData);
  }

  // S13 (#629 R4/R6 + dl(si) in ps()) & S14 (|parked delta + ws0 hoist)
  const rDir = makeTempDir('us-v052-s13-');
  const rStore = openStore(path.join(rDir, DB_FILENAME), { dataDir: rDir });
  const bindings = new Map();
  const switches = [];
  let seq = 0;
  let clock = 1_700_000_000_000;
  const rt = createRuntime({
    store: rStore,
    config: { ...defaultConfig(), data_dir: rDir, fallback_models: ['fb/m-fb'] },
    now: () => clock,
    getCtx: () => ({
      session: {
        create: async () => ({ id: `sw-r-${++seq}` }),
        synthetic: async () => {},
        prompt: async () => {},
        interrupt: async () => {},
        switchModel: async (p) => { switches.push(p); },
      },
    }),
    bindSession: (s, b) => bindings.set(s, b),
    unbindSession: (s) => bindings.delete(s),
    getBinding: (s) => bindings.get(s),
  });
  try {
    const sw = rt.startSwarm({ coordinatorSessionId: 'c-r', repoRoot: rDir, title: 'r46' });
    const w1 = (await rt.addWorkers('c-r', { name: 'w1', model: 'p1/m1', brief: 'Worker exercising deferred switchModel R4/R6.' })).workers[0];

    // S14: |parked tag when gPk live & ws0 cleared, 0 SQL reads when ws0 > 0
    rt.wait('c-r', { waitFor: ['w1'] });
    let reads = 0;
    const oG = rStore.get.bind(rStore), oA = rStore.all.bind(rStore);
    rStore.get = (...a) => { reads++; return oG(...a); };
    rStore.all = (...a) => { reads++; return oA(...a); };
    assert.equal(rt.buildContextDelta('c-r'), '');
    assert.equal(reads, 0, 'ws0>0 parked coord delta must run 0 SQL reads');
    rStore.get = oG; rStore.all = oA;
    await rt.onEvent('session.execution.succeeded', { sessionID: 'c-r' });
    assert.ok(rt.buildContextDelta('c-r').includes('|parked'), 'post-turn parked coord delta must include |parked');

    // dl(si) in ps(): strike-3 arms si -> ps() clears si -> resume -> immediate I1 pauses as external
    rt.wait('c-r', { waitFor: ['w1'] });
    rt.wait('c-r', { waitFor: ['w1'] });
    rt.wait('c-r', { waitFor: ['w1'] });
    await rt.pause(sw.id, undefined, 'manual');
    await rt.resume(sw.id);
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    clock += 200;
    await rt.onEvent('session.execution.interrupted', { sessionID: 'c-r' });
    assert.equal(rt.getSwarm(sw.id).status, 'paused');
    assert.equal(rt.getSwarm(sw.id).pauseReason, 'interrupted');
    await rt.resume(sw.id);

    // R4: staged pM (defer without force!) drained on resume after manual pause
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    const d1 = await rt.switchModel(sw.id, 'w1', 'p4/m4');
    assert.equal(d1.deferred, 1, 'non-force switch on working worker must defer into pM');
    await rt.pause(sw.id, 'w1', 'manual');
    switches.length = 0;
    await rt.resume(sw.id, 'w1');
    assert.ok(switches.some((x) => x.model?.providerID === 'p4' && x.model?.id === 'm4'), 'R4: resume must drain staged pM');

    // R6: staged pM (defer without force!) wins over fallback_models on 402 in onRetry
    await rt.onEvent('session.execution.started', { sessionID: w1.sessionId });
    const d2 = await rt.switchModel(sw.id, 'w1', 'user/chosen');
    assert.equal(d2.deferred, 1);
    const ev402 = { sessionID: w1.sessionId, model: { providerID: 'p4', id: 'm4' }, error: { status: 402, message: 'payment required' }, decision: { retry: true, delay: 100 } };
    await rt.onRetry(w1.sessionId, ev402);
    assert.equal(ev402.model?.providerID, 'user', 'R6: staged pM must win over fallback_models');
    assert.equal(ev402.model?.id, 'chosen');
  } finally {
    rt.dispose();
    rStore.forceClose();
    rmTempDir(rDir);
  }

  // S16: narrow TUI polish determinism (onSizeChange({width:26}), W=26 strip trailing ' ·', keep ◐ i… over ◐ p…)
  const tTmp = makeTempDir('us-v052-tui-');
  const walk = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const c of n.children || []) walk(c, out); return out; };
  const txt = (n) => (typeof n === 'string' ? n : (n?.children || []).map(txt).join(''));
  try {
    fs.writeFileSync(path.join(tTmp, 'solid.mjs'), 'export function createSignal(i){let v=i;const s=new Set();return[()=>{if(globalThis.__t)s.add(globalThis.__t);return v;},n=>{v=typeof n==="function"?n(v):n;for(const f of[...s])f();}];}', 'utf8');
    fs.writeFileSync(path.join(tTmp, 'opentui.mjs'), 'export function createElement(t){return{tag:t,props:{},children:[]};}export function setProp(e,k,v){e.props[k]=v;}export function insert(e,c){if(typeof c==="function"){const r=()=>{const p=globalThis.__t;globalThis.__t=r;try{const o=c();e.children=o==null?[]:[o];}finally{globalThis.__t=p;}};r();}else if(c!=null&&c!==false&&c!==0)e.children.push(c);}', 'utf8');
    const solidUrl = pathToFileURL(path.join(tTmp, 'solid.mjs')).href;
    const patched = distTui.toString('utf8').replaceAll('"@opentui/solid"', JSON.stringify(pathToFileURL(path.join(tTmp, 'opentui.mjs')).href)).replaceAll('"solid-js"', JSON.stringify(solidUrl));
    const entry = path.join(tTmp, 'tui.mjs');
    fs.writeFileSync(entry, patched, 'utf8');
    const mod = await import(pathToFileURL(entry).href);
    let slotCfg = null;
    const snap = {
      head: 7, budgetPct: 27, barriers: 1, unmerged: 2, planDone: 1, planTotal: 4, queuedCount: 0,
      swarm: { id: 'sw-t', title: 't', status: 'paused', pauseReason: 'interrupted', coordinatorSessionId: 'c-t', createdAt: Date.now() - 12 * 60_000, maxMinutes: 45, tokensUsed: 10_000 },
      workers: [{ name: 'zd-1', sessionId: 's1', state: 'paused', pauseReason: 'interrupted', model: 'anthropic/ds-v4.1-flash', turns: 0, workspace: 'inherit' }],
    };
    const disp = await mod.default.setup({
      location: { directory: '/repo' },
      themeMode: 'dark',
      theme: { text: { base: '#eee', muted: '#999', feedback: { success: { base: '#0f0' }, info: { base: '#0af' }, warning: { base: '#fa0' }, error: { base: '#f44' } } }, background: { raised: { high: '#222' } } },
      renderer: { width: 132, getSelection: () => ({ getSelectedText: () => '' }) },
      storage: { store: () => [{ open: true, settled: false }, async () => {}] },
      data: { on: () => () => {} },
      client: { rpc: () => ({ ping: async () => ({ ok: true }), bye: async () => ({ ok: true }), snapshot: async () => snap, events: { on: () => () => {} } }) },
      ui: { toast: { show() {} }, router: { navigate() {} }, slot: (c) => { slotCfg = c; return () => {}; } },
    });
    const root = slotCfg.render({ sessionID: 'c-t' });
    await sleep(30);
    root.width = '100%';
    root.props.onSizeChange({ width: 26 });
    const rows = (root.children[0]?.children || []).filter((n) => n?.tag === 'box' && n.props?.flexDirection === 'row');
    const hdr = txt(rows[0]);
    const bud = txt(rows[1]);
    assert.ok(hdr.includes('◐ i…') || hdr.includes('◐ int'), `W=26 header must prefer ◐ i… over ◐ p…; got ${JSON.stringify(hdr)}`);
    assert.equal(/·…/.test(bud), false, `W=26 budget row must strip trailing " ·" before ellipsis; got ${JSON.stringify(bud)}`);
    assert.ok(bud.includes('· 2u') && bud.includes('· 1b'));
    await disp();
  } finally {
    rmTempDir(tTmp);
  }
});
