import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MAX_UI_BODY_BYTES, MAX_UI_CLIENTS, UI_SECURITY_HEADERS } from '../src/security.ts';
import { UI_ASSETS, UI_ASSETS_BYTES, UI_CSS, UI_HTML, UI_JS } from '../src/ui-assets.ts';
import { buildUiSnapshot, createUiController, DEFAULT_UI_IDLE_TTL_MS } from '../src/ui.ts';

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `127.0.0.1:${port}`, connection: 'close', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { settled = true; resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }); });
      res.on('error', (err) => {
        if (!settled && (err?.code === 'ECONNRESET' || err?.code === 'EPIPE') && res.statusCode) {
          settled = true;
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        }
      });
    });
    req.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
    if (body !== null) req.write(body);
    req.end();
  });
}

function openSse(port, token, extraHeaders = {}) {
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
        ...extraHeaders,
      },
    }, (res) => {
      let buf = '';
      const waiters = [];
      const notify = () => {
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].pred(buf)) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(buf);
          }
        }
      };
      res.setEncoding('utf8');
      res.on('data', (chunk) => { buf += chunk; notify(); });
      res.on('error', () => {});
      const waitFor = (pred, timeoutMs = 2000) => {
        if (pred(buf)) return Promise.resolve(buf);
        return new Promise((resW, rejW) => {
          const timer = setTimeout(() => rejW(new Error(`SSE waitFor timeout; buffer=${JSON.stringify(buf.slice(-300))}`)), timeoutMs);
          waiters.push({ pred, resolve: resW, timer });
        });
      };
      const close = () => {
        try { req.destroy(); } catch { /* ignore */ }
        try { res.destroy(); } catch { /* ignore */ }
      };
      resolve({ status: res.statusCode, headers: res.headers, req, res, waitFor, close, getBuffer: () => buf });
    });
    req.on('error', (err) => {
      // Ignore expected ECONNRESET after client destroy or server shutdown
      if (err && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) return;
      reject(err);
    });
    req.end();
  });
}

function waitUntil(fn, timeoutMs = 2000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitUntil timeout'));
      setTimeout(tick, 15);
    };
    tick();
  });
}

test('ui-assets satisfy <=20KB budget, valid JS, and strict zero-inline CSP invariants', () => {
  assert.ok(UI_ASSETS_BYTES > 0 && UI_ASSETS_BYTES <= 20_480, `UI_ASSETS_BYTES=${UI_ASSETS_BYTES} exceeds 20KB`);
  const measured = Buffer.byteLength(UI_HTML, 'utf8') + Buffer.byteLength(UI_CSS, 'utf8') + Buffer.byteLength(UI_JS, 'utf8');
  assert.ok(measured <= 20_480);
  assert.ok(UI_ASSETS['/'] && UI_ASSETS['/app.css'] && UI_ASSETS['/app.js']);

  // Parse JS without executing
  assert.doesNotThrow(() => new Function(UI_JS));

  // No inline script body, no <style>, no style= attribute, no inline on*= handler
  assert.equal(/<script\b[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(UI_HTML), false, 'inline <script> forbidden');
  assert.equal(/<style\b/i.test(UI_HTML), false, 'inline <style> forbidden');
  assert.equal(/\sstyle\s*=/i.test(UI_HTML), false, 'inline style= attribute forbidden');
  assert.equal(/\son[a-z]+\s*=/i.test(UI_HTML), false, 'inline event handler forbidden');
  assert.equal(/\.style\s*\./.test(UI_JS), false, 'el.style.* mutation forbidden');
  assert.equal(/\binnerHTML\b/.test(UI_JS), false, 'innerHTML forbidden');
  assert.equal(/\bouterHTML\b/.test(UI_JS), false, 'outerHTML forbidden');
});

test('buildUiSnapshot computes stats, budgetPct max, and caps messages at 500', () => {
  const messages = Array.from({ length: 520 }, (_, i) => ({
    swarmId: 'sw1', seq: i + 1, ts: 1000 + i, sender: 'w1', kind: 'post', mentions: [], replyTo: null, body: `m${i + 1}`, spoolPath: null, sha256: null,
  }));
  const snap = buildUiSnapshot({
    swarm: {
      id: 'sw1', title: 'demo', repoRoot: '/r', coordinatorSessionId: 'c1', status: 'active',
      createdAt: 0, updatedAt: 1000, maxMinutes: 10, maxTokens: 1000, maxCostUsd: 10,
      tokensUsed: 500, turnsUsed: 7, costUsd: 8, budgetWarned: true, spawnsThisTurn: 0,
    },
    workers: [],
    leases: [],
    messages,
    now: 60_000, // 10% time, 50% tokens, 80% cost -> budgetPct = 80
  });
  assert.equal(snap.messages.length, 500);
  assert.equal(snap.messages[0].seq, 21);
  assert.equal(snap.stats.headSeq, 520);
  assert.equal(snap.stats.tokens, 500);
  assert.equal(snap.stats.turns, 7);
  assert.equal(snap.stats.elapsedMs, 60_000);
  assert.equal(snap.stats.budgetPct, 80);

  // #98: explicit headSeq preserves true head when packed messages are truncated below head (e.g. >16KB window)
  const snapTrunc = buildUiSnapshot({
    swarm: {
      id: 'sw1', title: 'demo', repoRoot: '/r', coordinatorSessionId: 'c1', status: 'active',
      createdAt: 0, updatedAt: 1000, maxMinutes: 10, maxTokens: 1000, maxCostUsd: null,
      tokensUsed: 0, turnsUsed: 0, costUsd: 0, budgetWarned: false, spawnsThisTurn: 0,
    },
    workers: [],
    leases: [],
    messages: messages.slice(0, 12),
    headSeq: 100,
    now: 1000,
  });
  assert.equal(snapTrunc.stats.headSeq, 100);
  assert.equal('headSeq' in snapTrunc, false, 'headSeq belongs only under stats, not top-level snapshot');

  // #98 UI assets include .t-merged, merged badge/mergedCommit, and #m-head live update
  assert.match(UI_CSS, /\.t-merged\b/);
  assert.match(UI_HTML, /id="m-head"|m-head/);
  assert.match(UI_JS, /m-head/);
  assert.match(UI_JS, /mergedCommit/);
});

test('ui server: lazy bind, auth/Host/Origin/Sec-Fetch-Site/413/405/400/404, SSE stream & coalesced snapshot, 8-client cap, clean shutdown, idle TTL', async () => {
  assert.equal(DEFAULT_UI_IDLE_TTL_MS, 900_000);
  let snapSeq = 0;
  const ctrl = createUiController({
    getSnapshot: () => ({
      swarm: {
        id: 'sw-ui', title: 'secret-free-ui', repoRoot: '/r', coordinatorSessionId: 'c1', status: 'active',
        createdAt: 1000, updatedAt: 1000, maxMinutes: 45, maxTokens: 100_000, maxCostUsd: null,
        tokensUsed: snapSeq * 10, turnsUsed: snapSeq, costUsd: 0, budgetWarned: false, spawnsThisTurn: 0,
      },
      workers: [],
      leases: [],
      messages: [],
      now: 2000,
    }),
    idleTtlMs: 10_000,
  });

  // Lazy before start
  assert.deepEqual(ctrl.status(), { running: false, url: null, port: null, clients: 0 });
  assert.equal(ctrl.getHandle(), null);

  const openClients = [];
  try {
    // Single-flight concurrent start
    const [h1, h2] = await Promise.all([ctrl.start(), ctrl.start()]);
    assert.equal(h1, h2);
    assert.ok(h1.port >= 1 && h1.port <= 65_535);
    assert.match(h1.url, new RegExp(`^http://127\\.0\\.0\\.1:${h1.port}/#token=.+`));
    const token = decodeURIComponent(h1.url.split('#token=')[1]);
    assert.ok(token.length >= 32);

    // Unauthenticated static assets allowed with exact Host; security headers present; no token leak
    for (const p of ['/', '/app.css', '/app.js']) {
      const r = await rawRequest(h1.port, { path: p });
      assert.equal(r.status, 200, `${p} status`);
      assert.equal(r.body.includes(token), false, `${p} must not contain auth token`);
      for (const [k, v] of Object.entries(UI_SECURITY_HEADERS)) {
        assert.equal(r.headers[k.toLowerCase()], v, `${p} missing header ${k}`);
      }
    }

    // Host / Origin / query-token / method / 404 / 413 checks
    assert.equal((await rawRequest(h1.port, { path: '/', headers: { host: `localhost:${h1.port}` } })).status, 403);
    assert.equal((await rawRequest(h1.port, { path: '/', headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await rawRequest(h1.port, { path: '/', headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await rawRequest(h1.port, { path: '/?token=abc' })).status, 400);
    const postRes = await rawRequest(h1.port, { method: 'POST', path: '/events' });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.allow, 'GET');
    assert.equal((await rawRequest(h1.port, { path: '/missing' })).status, 404);
    const bigRes = await rawRequest(h1.port, { path: '/', headers: { 'content-length': String(MAX_UI_BODY_BYTES + 1) } });
    assert.equal(bigRes.status, 413);

    // /events auth & Sec-Fetch-Site gates
    assert.equal((await rawRequest(h1.port, { path: '/events' })).status, 401);
    assert.equal((await rawRequest(h1.port, { path: '/events', headers: { authorization: 'Bearer wrong-token' } })).status, 401);
    assert.equal((await rawRequest(h1.port, { path: '/events', headers: { authorization: `Bearer ${token}`, 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await rawRequest(h1.port, { path: '/events', headers: { authorization: `Bearer ${token}`, origin: 'http://evil.example' } })).status, 403);

    // Valid SSE stream receives initial snapshot, published messages, sanitized event name, and coalesced snapshot
    const c1 = await openSse(h1.port, token);
    openClients.push(c1);
    assert.equal(c1.status, 200);
    assert.match(String(c1.headers['content-type']), /^text\/event-stream/i);
    await c1.waitFor((b) => b.includes('event: snapshot'));
    assert.equal(ctrl.status().clients, 1);

    ctrl.publish('message', { seq: 42, body: 'hello-sse' });
    ctrl.publish('bad\nevent:name', { ok: true });
    await c1.waitFor((b) => b.includes('id: 42\nevent: message') && b.includes('hello-sse') && b.includes('event: bad_event_name'));

    snapSeq = 3;
    ctrl.publish('roster.updated', { swarmId: 'sw-ui' });
    await c1.waitFor((b) => b.includes('"tokens":30'));

    // Disconnect decrements client count back to 0
    c1.close();
    await waitUntil(() => ctrl.status().clients === 0);

    // Fill up to MAX_UI_CLIENTS (8), verify 9th gets 503, then close() destroys open streams promptly
    const h3 = h1;
    const tok3 = token;
    for (let i = 0; i < MAX_UI_CLIENTS; i += 1) {
      const cli = await openSse(h3.port, tok3);
      assert.equal(cli.status, 200);
      await cli.waitFor((b) => b.includes('event: snapshot'));
      openClients.push(cli);
    }
    assert.equal(ctrl.status().clients, MAX_UI_CLIENTS);

    const ninth = await rawRequest(h3.port, {
      path: '/events',
      headers: { authorization: `Bearer ${tok3}`, 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(ninth.status, 503);

    const t0 = Date.now();
    await h3.close();
    await h3.close(); // idempotent
    assert.ok(Date.now() - t0 < 1000, 'close() must destroy open SSE streams without hanging');
    assert.equal(ctrl.status().running, false);
    assert.equal(ctrl.status().clients, 0);

    // Dedicated idle-TTL controller: pauses while connected, fires once empty
    let shortStops = 0;
    const shortCtrl = createUiController({
      getSnapshot: () => ({ swarm: null, workers: [], leases: [], messages: [] }),
      idleTtlMs: 180,
      onIdleStop: () => { shortStops += 1; },
    });
    const hs = await shortCtrl.start();
    try {
      const toks = decodeURIComponent(hs.url.split('#token=')[1]);
      const cs = await openSse(hs.port, toks);
      openClients.push(cs);
      await cs.waitFor((b) => b.includes('event: snapshot'));
      await new Promise((r) => setTimeout(r, 240));
      assert.equal(shortCtrl.status().running, true);
      assert.equal(shortStops, 0);
      cs.close();
      await waitUntil(() => !shortCtrl.status().running && shortStops === 1, 2000);
    } finally {
      await shortCtrl.stop();
    }
  } finally {
    for (const c of openClients) c.close();
    await ctrl.stop();
  }
});
