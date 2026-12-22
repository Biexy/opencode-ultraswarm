import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redactSecrets } from '../src/security.ts';
import { makeTempDir, rmTempDir } from './helpers/mock-v2-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('v0.6.0 gui/init.js & src/tui.ts contract: roleLabel, Refresh->load()+board, 1/4w, warning icon, 0t, ses* & non-ses hover skip', { timeout: 30_000 }, async () => {
  const toml = fs.readFileSync(path.join(ROOT, 'gui', 'plugin.toml'), 'utf8');
  assert.match(toml, /^\s*version\s*=\s*"0\.6\.0"/m);
  execFileSync('node', ['--check', path.join(ROOT, 'gui', 'init.js')]);

  const guiSrc = fs.readFileSync(path.join(ROOT, 'gui', 'init.js'), 'utf8');
  assert.equal(guiSrc.includes('icon: "paused"'), false, 'gui/init.js must replace folder-fallback paused icon');
  assert.ok(guiSrc.includes('outline-hexagonal-warning'));
  assert.ok(guiSrc.includes('load(sid, aDir, aSrv, true)'));
  assert.ok(guiSrc.includes('loadBoard(sid, aDir, aSrv, true)'));
  assert.ok(guiSrc.includes('w.roleLabel'));
  assert.ok(guiSrc.includes('+ "w"'));
  assert.equal(/\+\s*\(st\s*===\s*"working"\s*\?\s*1\s*:\s*0\)/.test(guiSrc), false, 'gui/init.js must drop +1t working offset');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(guiSrc), false, 'gui/init.js must use 0 custom hex colors');

  // v0.6.0 UX sizing, scroll, key stability, diff wrap & Needs-Approval contract assertions
  assert.match(guiSrc, /width:\s*380/, 'AddPanel must request compact 380px width');
  assert.ok(guiSrc.includes('ResizeSide'), 'gui/init.js must guard Layout.ResizeSide on cold open');
  assert.ok(guiSrc.includes('SetPanelCompact'), 'gui/init.js must guard Layout.SetPanelCompact');
  assert.ok(guiSrc.includes('splitTouched') && guiSrc.includes('0.48'), 'splitSize must scale proportionally until dragged');
  assert.ok(guiSrc.includes('minH: 0') && guiSrc.includes('grow: 1'), 'splitPane/scroll containers must carry minH:0 & grow:1');
  assert.ok(guiSrc.includes('rowKey:') && guiSrc.includes('rowVersions'), 'virtualList must set rowKey & per-row rowVersions');
  assert.ok(guiSrc.includes('feedSig'), 'bVer must be gated on feed signature');
  assert.ok(guiSrc.includes('atBottom') && guiSrc.includes('onScroll'), 'virtualList must track atBottom via onScroll');
  assert.ok(guiSrc.includes('maxLines: 32') || /maxLines:\s*\w+\s*\?\s*120\s*:\s*32/.test(guiSrc), 'ui.code must default to maxLines:32');
  assert.ok(guiSrc.includes('wrap: true'), 'ui.code must default to wrap:true to eliminate dead horizontal scroll');
  assert.ok(guiSrc.includes('Needs approval'), 'gui/init.js must render Needs approval banner');
  assert.ok(guiSrc.includes('pendingPrompt'), 'gui/init.js must read w.pendingPrompt');
  assert.equal(/usw-(?:pr|df|code|dbox)-\$\{idx\}/.test(guiSrc), false, 'Roster/Diff keys must never use sort index');
  assert.equal(/usw-w-\$\{i\}/.test(guiSrc), false, 'Sidebar worker keys must never use array index');
  assert.ok(guiSrc.includes('slugKey('), 'gui/init.js must use sanitized slug keys');
  assert.ok(guiSrc.includes('.length > 28'), 'diff header roleLabel must gate on >28c to avoid duplicate Line 2');
  assert.ok(guiSrc.includes('lines.length > 3'), 'humanizeBody must detect multi-line >3 posts');
  assert.ok(guiSrc.includes('props.sessionId') && guiSrc.includes('onClose'), 'onClose must read props.sessionId');

  // Built dist/tui.js: non-ses/queued rows skip hover highlight, queued row shows roleLabel, wide W=44 shows roleLabel
  const tmp = makeTempDir('us-v060-tui-');
  const walk = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const c of n.children || []) walk(c, out); return out; };
  const txt = (n) => (typeof n === 'string' ? n : (n?.children || []).map(txt).join(''));
  try {
    fs.writeFileSync(path.join(tmp, 'solid.mjs'), 'export function createSignal(i){let v=i;const s=new Set();return[()=>{if(globalThis.__t)s.add(globalThis.__t);return v;},n=>{v=typeof n==="function"?n(v):n;for(const f of[...s])f();}];}', 'utf8');
    fs.writeFileSync(path.join(tmp, 'opentui.mjs'), 'export function createElement(t){return{tag:t,props:{},children:[]};}export function setProp(e,k,v){e.props[k]=v;}export function insert(e,c){if(typeof c==="function"){const r=()=>{const p=globalThis.__t;globalThis.__t=r;try{const o=c();e.children=o==null?[]:[o];}finally{globalThis.__t=p;}};r();}else if(c!=null&&c!==false&&c!==0)e.children.push(c);}', 'utf8');
    const distTui = fs.readFileSync(path.join(ROOT, 'dist', 'tui.js'), 'utf8');
    assert.ok(Buffer.byteLength(distTui, 'utf8') <= 12_288);
    const patched = distTui
      .replaceAll('"@opentui/solid"', JSON.stringify(pathToFileURL(path.join(tmp, 'opentui.mjs')).href))
      .replaceAll('"solid-js"', JSON.stringify(pathToFileURL(path.join(tmp, 'solid.mjs')).href));
    const entry = path.join(tmp, 'tui.mjs');
    fs.writeFileSync(entry, patched, 'utf8');
    const mod = await import(pathToFileURL(entry).href);
    let slotCfg = null;
    const snap = {
      head: 4, budgetPct: 12, barriers: 1, unmerged: 0, queuedCount: 1,
      swarm: { id: 'sw_v6', title: 'v6', status: 'active', coordinatorSessionId: 'ses_c', createdAt: Date.now() - 60_000, maxMinutes: 45, tokensUsed: 1000 },
      workers: [
        { name: 'aud', sessionId: 'ses_aud1', state: 'working', model: 'zai/deepseek-v4.1-flash', roleLabel: 'Security Auditor', turnsUsed: 0, workspace: 'inherit' },
        { name: 'q1', sessionId: 'queued:sw_v6:q1', state: 'queued', model: null, roleLabel: 'Test Verifier', turnsUsed: 0, workspace: 'inherit' },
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
      ui: { toast: { show() {} }, router: { navigate() {} }, slot: (c) => { slotCfg = c; return () => {}; } },
    });

    // Narrow W=37: active row keeps model, queued row shows roleLabel & skips hover/click
    const root37 = slotCfg.render({ sessionID: 'ses_c', width: 37 });
    await sleep(30);
    const rows37 = walk(root37).filter((n) => n.tag === 'box' && n.props?.flexDirection === 'row');
    const aud37 = rows37.find((r) => txt(r).includes('aud'));
    const q37 = rows37.find((r) => txt(r).includes('q1'));
    assert.ok(aud37 && q37);
    assert.ok(txt(aud37).includes('0t'), 'working 0-step row displays honest 0t');
    assert.equal(typeof aud37.props.onMouseOver, 'function', 'clickable ses_* row keeps hover');
    assert.equal(q37.props.onMouseUp, undefined, 'queued row must not be clickable');
    assert.equal(q37.props.onMouseOver, undefined, 'queued row must skip hover highlight');
    assert.ok(txt(q37).includes('Test Ver') || txt(q37).includes('Test Verifier'));

    // Wide W=44: roleLabel surfaces cleanly
    const root44 = slotCfg.render({ sessionID: 'ses_c', width: 44 });
    await sleep(30);
    const rows44 = walk(root44).filter((n) => n.tag === 'box' && n.props?.flexDirection === 'row');
    const aud44 = rows44.find((r) => txt(r).includes('aud'));
    assert.ok(txt(aud44).includes('Security') || txt(aud44).includes('ds-v4.1-flash'));

    // Permission-pending + live-fold (>10 active/queued): !1p header, perm pinned first, +N active/queued fold
    const permSnap = {
      head: 9, budgetPct: 15, barriers: 0, unmerged: 0, queuedCount: 5, permCount: 1, blockedOn: ['gate'],
      swarm: { id: 'sw_p', title: 'perm', status: 'active', coordinatorSessionId: 'ses_p', createdAt: Date.now() - 60_000, maxMinutes: 45, tokensUsed: 2000 },
      workers: [
        ...Array.from({ length: 12 }, (_, i) => ({
          name: `wk${i}`, sessionId: i < 7 ? `ses_wk${i}` : `queued:sw_p:wk${i}`,
          state: i < 7 ? 'working' : 'queued', queuedReason: i >= 7 ? 'dep:wk0' : undefined,
          model: 'p/m', turnsUsed: 1, workspace: 'inherit',
        })),
        {
          name: 'gate', sessionId: 'ses_gate', state: 'working', model: 'p/m', turnsUsed: 0, workspace: 'inherit',
          pendingPrompt: { kind: 'perm', action: 'bash', summary: 'npm test', since: Date.now() - 75_000 },
        },
      ],
    };
    let permSlot = null;
    const pDisp = await mod.default.setup({
      location: { directory: '/repo-p' },
      themeMode: 'dark',
      theme: { text: { base: '#eee', muted: '#999', feedback: { success: { base: '#0f0' }, info: { base: '#0af' }, warning: { base: '#fa0' }, error: { base: '#f44' } } }, background: { raised: { high: '#222' } } },
      renderer: { width: 132, getSelection: () => ({ getSelectedText: () => '' }) },
      storage: { store: () => [{ open: true, settled: false }, async () => {}] },
      data: { on: () => () => {} },
      client: { rpc: () => ({ ping: async () => ({ ok: true }), bye: async () => ({ ok: true }), snapshot: async () => permSnap, events: { on: () => () => {} } }) },
      ui: { toast: { show() {} }, router: { navigate() {} }, slot: (c) => { permSlot = c; return () => {}; } },
    });
    const pRoot = permSlot.render({ sessionID: 'ses_p', width: 37 });
    await sleep(30);
    const pTxt = txt(pRoot);
    assert.ok(pTxt.includes('!1p'), `TUI header must show !1p when permCount=1; got ${JSON.stringify(pTxt)}`);
    assert.ok(pTxt.includes('perm'), 'TUI must render perm rail on pendingPrompt worker');
    assert.ok(pTxt.includes('active/queued'), `TUI must live-fold >10 active/queued rows; got ${JSON.stringify(pTxt)}`);
    await pDisp();
    await disp();
  } finally {
    rmTempDir(tmp);
  }
});

test('v0.6.0 redactor: TS type annotations unredacted, real secrets/evasions single [REDACTED], 0 [REDACTED]] & 60KB <25ms', () => {
  const keepCases = [
    'token: string;',
    'secret: string | undefined;',
    'api_key: number;',
    'token: Record<string, unknown>;',
    'token: Promise<string>;',
    'token: string[];',
    'const key = "[REDACTED]";',
    'token: [REDACTED]',
    '[{token: [REDACTED]}]',
    '[[token: [REDACTED]]]',
  ];
  for (const s of keepCases) {
    assert.equal(redactSecrets(s), s, `TS annotation / redacted literal must stay intact: ${s}`);
  }

  const fakeGhp = ['ghp', '1234567890abcdefghijklmnop1234567890'].join('_');
  const fakeAkia = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
  const fakeBearer = ['Bearer', 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.abcdef.ghijkl'].join(' ');
  const fakePem = ['-----BEG' + 'IN PRIV' + 'ATE KEY-----', 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASC', '-----E' + 'ND PRIV' + 'ATE KEY-----'].join('\n');
  const fakeUrl = 'https://alice:supersecretpass@example.com/api';

  const mustRedact = [
    ['"token": "string"', 'quoted json key/val'],
    ['token: "string"', 'quoted val'],
    ['token = "string"', 'equals quoted'],
    ['token=string', 'equals unquoted'],
    ['token: string123', 'non-type suffix'],
    ['token: [REDACTED]sk_live_abc', 'prefixed redacted evasion'],
    ['token: [REDACTED_FAKE]', 'fake redacted token'],
    ['token: [REDACTED].my_super_secret_123', 'dot after redacted'],
    ['token: [REDACTED]]my_super_secret_123', 'double bracket after redacted'],
    ['token: [REDACTED]]]my_super_secret_123', 'triple bracket after redacted', 'my_super_secret_123'],
    ['token: Promise<string>my_super_secret_123', 'generic suffix bypass 1', 'my_super_secret_123'],
    ['token: Record<string, number>-my_secret_123', 'generic suffix bypass 2', 'my_secret_123'],
    ['token: Map<string, string>.my_secret_999', 'generic suffix bypass 3', 'my_secret_999'],
    ['token: Record<string, Array<number>>_mySecret123', 'nested generic suffix bypass', 'mySecret123'],
    ['password=true_my_actual_secret_123', 'true_ prefix bypass'],
    ['api_key=false_prod_secret_999', 'false_ prefix bypass'],
    ['token=null_secret_token_abc', 'null_ prefix bypass'],
    ['secret=none_shall_pass_123', 'none_ prefix bypass'],
    ['password=undefined_secret_456', 'undefined_ prefix bypass'],
    ['token: string-my-super-secret-value', 'string- suffix bypass'],
    ['api_key: number/super_secret_999', 'number/ suffix bypass'],
    ['secret: any.base64.supersecret', 'any. suffix bypass'],
    ['password: void+realSecret999', 'void+ suffix bypass'],
    ['token: object@secretvalue123', 'object@ suffix bypass'],
    ['token: Record<"sk_live_xxx", 1>', 'quoted secret inside generic', 'sk_live_xxx'],
    ['token: Record<string, mySuperSecretVal999>', 'lowercase secret inside generic', 'mySuperSecretVal999'],
    [fakeGhp, 'ghp token'],
    [fakeAkia, 'aws key'],
    [fakeJwt, 'jwt token'],
    [fakeBearer, 'bearer token'],
    [fakePem, 'pem key'],
    [fakeUrl, 'url credentials'],
  ];
  for (const [inp, label, mustStrip] of mustRedact) {
    const out = redactSecrets(inp);
    assert.equal(out.includes('[REDACTED]]'), false, `${label}: double bracket [REDACTED]] forbidden (got ${out})`);
    assert.ok(out.includes('[REDACTED]'), `${label}: expected [REDACTED] (got ${out})`);
    if (mustStrip) assert.equal(out.includes(mustStrip), false, `${label}: leaked ${mustStrip} (got ${out})`);
    assert.notEqual(out, inp, `${label}: secret/evasion must be redacted`);
  }

  // Adversarial 60KB TS diff completes fast (<25ms target; 100ms generous CI ceiling)
  const line = 'export function verifyJwt(token: string, api_key: number): Promise<string> { return Promise.resolve(token); }\n';
  const big = line.repeat(Math.ceil(61_440 / line.length));
  const t0 = performance.now();
  const outBig = redactSecrets(big);
  const dt = performance.now() - t0;
  assert.equal(outBig.includes('[REDACTED]]'), false);
  assert.ok(dt < 100, `60KB TS diff redaction took ${dt.toFixed(2)}ms (target <25ms)`);
});
