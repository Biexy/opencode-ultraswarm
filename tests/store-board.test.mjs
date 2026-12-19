import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openStore, pruneFinishedSwarms } from '../src/store.ts';
import {
  INLINE_BODY_BYTES,
  MAX_READ_BYTES,
  hasUnreadMessages,
  postMessage,
  readBoard,
} from '../src/board.ts';
import { registerSwarmPolicy } from '../src/policy.ts';
import { makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';

function seedSwarm(store, id, { coord = `coord-${id}`, status = 'active', updatedAt = Date.now() } = {}) {
  store.run(
    `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, 45, 2000000, NULL, 0, 0, 0, 0, 0)`,
    id, `Swarm ${id}`, '/repo', coord, status, updatedAt, updatedAt,
  );
}

test('store.ts normalizes node:sqlite/bun:sqlite bool, undefined, null miss, plain-prototype rows, lastInsertRowid, nested tx, and refcount close', () => {
  const dir = makeTempDir('us-store-');
  const dbPath = path.join(dir, 'sub', 'swarm.db');
  const store = openStore(dbPath, { dataDir: dir });
  try {
    assert.ok(['node:sqlite', 'bun:sqlite', 'node', 'bun'].some((d) => String(store.driver).includes(d)));
    assert.equal(store.refCount, 1);

    // Miss returns null (not undefined)
    assert.equal(store.get('SELECT * FROM swarms WHERE id = ?', 'nope'), null);

    // Boolean & undefined bind normalization + Number(lastInsertRowid)
    const now = Date.now();
    const res = store.run(
      `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, 45, 2000000, ?, 0, 0, 0, ?, 0)`,
      'sw1', 'Test', '/repo', 'c1', 'active', now, now, undefined, true,
    );
    assert.equal(typeof res.lastInsertRowid, 'number');
    assert.equal(res.changes, 1);

    const row = store.get('SELECT id, max_cost_usd, budget_warned FROM swarms WHERE id = ?', 'sw1');
    assert.equal(Object.getPrototypeOf(row), Object.prototype, 'row must be plain-prototype object');
    assert.equal(row.max_cost_usd, null);
    assert.equal(row.budget_warned, 1);

    // Partial unique index rejects 2 active swarms on same coordinator, allows after stopped
    assert.throws(() => seedSwarm(store, 'sw-dup', { coord: 'c1', status: 'active' }));
    seedSwarm(store, 'sw-stopped', { coord: 'c1', status: 'stopped' });

    // Nested tx() SAVEPOINT rollback keeps outer work
    store.tx(() => {
      seedSwarm(store, 'sw-outer', { coord: 'c-outer' });
      assert.throws(() => store.tx(() => {
        seedSwarm(store, 'sw-inner', { coord: 'c-inner' });
        throw new Error('rollback inner');
      }), /rollback inner/);
    });
    assert.ok(store.get('SELECT id FROM swarms WHERE id = ?', 'sw-outer'));
    assert.equal(store.get('SELECT id FROM swarms WHERE id = ?', 'sw-inner'), null);

    // Refcount retains until last release()
    store.retain();
    assert.equal(store.release(), false);
    assert.equal(store.closed, false);
    assert.equal(store.release(), true);
    assert.equal(store.closed, true);
  } finally {
    if (!store.closed) store.forceClose();
    // Immediate rmSync must succeed without Windows NTFS EBUSY after WAL checkpoint+close
    rmTempDir(dir);
  }
});

test('board.ts redacts before write/spool, auto-spools >4KB, rejects >64KB, caps readBoard <=16KB, filters & checks unread', () => {
  resetGlobalSymbols();
  const dir = makeTempDir('us-board-');
  const store = openStore(path.join(dir, 'swarm.db'), { dataDir: dir });
  const offPolicy = registerSwarmPolicy({ id: 'test-red', redact: (t) => t.replaceAll('CUSTOM_TOK_999', '[POL]') });
  try {
    seedSwarm(store, 'sw1', { coord: 'c1' });

    // Reject >64KB body
    assert.throws(() => postMessage(store, { swarmId: 'sw1', sender: 'w1', text: 'A'.repeat(70_000) }));

    // Redaction of built-in + policy secrets before persistence
    const fakeGh = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456';
    const fakeSk = 'sk-proj-' + 'secretValue1234567890ABCDEF';
    const m1 = postMessage(store, {
      swarmId: 'sw1',
      sender: 'coordinator',
      text: `@w1 use Bearer ${fakeGh} and CUSTOM_TOK_999`,
      kind: 'brief',
      mentions: ['w1'],
    });
    assert.equal(m1.seq, 1);
    assert.ok(!m1.body.includes(fakeGh));
    assert.ok(!m1.body.includes('CUSTOM_TOK_999'));

    // Auto-spool >4KB with sha256[0:8] and 0600 file; secret also redacted on disk
    const bigText = `Bearer ${fakeSk} ` + 'X'.repeat(INLINE_BODY_BYTES + 2000) + ' END_MARK';
    const m2 = postMessage(store, { swarmId: 'sw1', sender: 'w1', text: bigText, kind: 'done', mentions: ['coordinator'] });
    assert.equal(m2.seq, 2);
    assert.ok(m2.spoolPath || m2.spool_path);
    assert.match(String(m2.sha256 || ''), /^[a-f0-9]{8}$/);
    const spoolFile = m2.spoolPath || m2.spool_path;
    const spoolDisk = fs.readFileSync(spoolFile, 'utf8');
    assert.ok(!spoolDisk.includes('secretValue1234567890ABCDEF'));
    assert.ok(spoolDisk.includes('END_MARK'));

    // Filters: since, seqs, kind, from, mentions, full, summary
    const rSince = readBoard(store, { swarmId: 'sw1', since: 1 });
    assert.equal(rSince.messages.length, 1);
    assert.equal(rSince.messages[0].seq, 2);

    const rFull = readBoard(store, { swarmId: 'sw1', seqs: [2], full: true });
    assert.ok(rFull.messages[0].body.includes('END_MARK'));

    const rKind = readBoard(store, { swarmId: 'sw1', kind: 'brief' });
    assert.equal(rKind.messages.length, 1);

    const rMent = readBoard(store, { swarmId: 'sw1', mentions: ['w1'] });
    assert.equal(rMent.messages.length, 1);

    // hasUnreadMessages + excludeSender
    assert.equal(hasUnreadMessages(store, 'sw1', 0, ['w1']), true);
    assert.equal(hasUnreadMessages(store, 'sw1', 1, ['w1']), false);
    assert.equal(hasUnreadMessages(store, 'sw1', 1, ['coordinator'], 'w1'), false);
    assert.equal(hasUnreadMessages(store, 'sw1', 1, ['coordinator'], 'coordinator'), true);

    // Envelope <= 16KB even with many large posts
    for (let i = 0; i < 12; i += 1) {
      postMessage(store, { swarmId: 'sw1', sender: 'w2', text: `row-${i} ` + 'Z'.repeat(3500) });
    }
    const capped = readBoard(store, { swarmId: 'sw1', since: 0, limit: 100 });
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_READ_BYTES, 'readBoard envelope exceeded 16KB');

    // When since & seqs are omitted and rows exceed 16KB, pack the NEWEST messages (including head)
    const newest = readBoard(store, { swarmId: 'sw1', limit: 100 });
    assert.equal(newest.head, 14);
    assert.ok(Buffer.byteLength(JSON.stringify(newest), 'utf8') <= MAX_READ_BYTES, 'newest-pack exceeded 16KB');
    assert.ok(newest.messages.length >= 1);
    assert.equal(newest.messages[newest.messages.length - 1].seq, 14, 'omitted since/seqs must pack newest post (head)');
    for (let i = 1; i < newest.messages.length; i += 1) {
      assert.ok(newest.messages[i].seq > newest.messages[i - 1].seq, 'newest-pack must remain ordered oldest-first');
    }
  } finally {
    offPolicy();
    resetGlobalSymbols();
    store.forceClose();
    rmTempDir(dir);
  }
});

test('pruneFinishedSwarms keeps newest 25 stopped swarms and unlinks old spool dirs', () => {
  const dir = makeTempDir('us-prune-');
  const store = openStore(path.join(dir, 'swarm.db'), { dataDir: dir });
  try {
    seedSwarm(store, 'sw-active', { coord: 'c-act', status: 'active', updatedAt: 1 });
    for (let i = 0; i < 30; i += 1) {
      const id = `sw-fin-${String(i).padStart(2, '0')}`;
      seedSwarm(store, id, { coord: `c-${i}`, status: 'stopped', updatedAt: 100 + i });
      const spDir = path.join(dir, 'posts', id);
      fs.mkdirSync(spDir, { recursive: true });
      fs.writeFileSync(path.join(spDir, '1.md'), 'old', 'utf8');
    }
    const pruned = pruneFinishedSwarms(store, 25);
    assert.equal(pruned.ids.length, 5);
    assert.ok(store.get('SELECT id FROM swarms WHERE id = ?', 'sw-active'), 'active swarm must never be pruned');
    assert.equal(fs.existsSync(path.join(dir, 'posts', 'sw-fin-00')), false);
    assert.equal(fs.existsSync(path.join(dir, 'posts', 'sw-fin-29')), true);
  } finally {
    store.forceClose();
    rmTempDir(dir);
  }
});

const V1_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', repo_root TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', seq_head INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, max_minutes INTEGER NOT NULL DEFAULT 45, max_tokens INTEGER NOT NULL DEFAULT 2000000, max_cost_usd REAL, tokens_used INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, budget_warned INTEGER NOT NULL DEFAULT 0, spawns_this_turn INTEGER NOT NULL DEFAULT 0);",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_swarms_active_coord ON swarms(coordinator_session_id) WHERE status IN ('active','paused');",
  "CREATE INDEX IF NOT EXISTS idx_swarms_status ON swarms(status, updated_at);",
  "CREATE INDEX IF NOT EXISTS idx_swarms_repo ON swarms(repo_root);",
  "CREATE TABLE IF NOT EXISTS workers (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, name TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL DEFAULT '', model TEXT, variant TEXT, workspace TEXT NOT NULL DEFAULT 'inherit', worktree_path TEXT, branch TEXT, base_ref TEXT, state TEXT NOT NULL DEFAULT 'working', read_only INTEGER NOT NULL DEFAULT 0, wait_since INTEGER NOT NULL DEFAULT 0, mentions_only INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL, nudge_count INTEGER NOT NULL DEFAULT 0, turns_used INTEGER NOT NULL DEFAULT 0, fallback_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, name));",
  "CREATE INDEX IF NOT EXISTS idx_workers_state ON workers(swarm_id, state);",
  "CREATE TABLE IF NOT EXISTS messages (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, body TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', spool_path TEXT, sha256 TEXT, byte_len INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (swarm_id, seq));",
  "CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages(swarm_id, kind, seq);",
  "CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(swarm_id, sender, seq);",
  "CREATE TABLE IF NOT EXISTS message_mentions (swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (swarm_id, target, seq), FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE);",
  "CREATE TABLE IF NOT EXISTS leases (swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, norm_path TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT 'inherit', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (swarm_id, norm_path, holder));",
  "CREATE INDEX IF NOT EXISTS idx_leases_holder ON leases(swarm_id, holder);",
  "CREATE INDEX IF NOT EXISTS idx_leases_exp ON leases(swarm_id, expires_at);",
  "CREATE TABLE IF NOT EXISTS barriers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE, waiter TEXT NOT NULL, wait_for_json TEXT NOT NULL, notify TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, fired_at INTEGER);",
  "CREATE INDEX IF NOT EXISTS idx_barriers_open ON barriers(swarm_id, status);",
  'PRAGMA user_version = 1;',
].join('\n');

function openRawSqlite(filename) {
  const req = createRequire(import.meta.url);
  if (process.versions.bun) {
    const { Database } = req('bun:sqlite');
    return new Database(filename);
  }
  const { DatabaseSync } = req('node:sqlite');
  return new DatabaseSync(filename);
}

test('store.ts SCHEMA_VERSION=5: v0 fresh, v1->v5 migration preserves active/paused rows & .bak.v1, v5 0-write fast reopen, v6/-1 throw', () => {
  const dir = makeTempDir('us-mig-');
  const colNames = (store, table) => store.all(`PRAGMA table_info(${table})`).map((r) => r.name);
  try {
    // 1. v0 fresh DB creates v5 schema directly
    const freshPath = path.join(dir, 'fresh.db');
    const fresh = openStore(freshPath, { dataDir: dir });
    try {
      assert.equal(fresh.get('PRAGMA user_version').user_version, 5);
      assert.ok(colNames(fresh, 'swarms').includes('coord_read_seq'));
      assert.ok(colNames(fresh, 'swarms').includes('plan_json'));
      for (const c of ['merged_at', 'merged_commit', 'merged_branch_sha', 'deps_json']) {
        assert.ok(colNames(fresh, 'workers').includes(c), `fresh workers missing ${c}`);
      }
      assert.ok(colNames(fresh, 'barriers').includes('after_seq'));
      for (const c of ['id', 'swarm_id', 'label', 'reason', 'head_sha', 'ref_name', 'state_json', 'created_at']) {
        assert.ok(colNames(fresh, 'checkpoints').includes(c), `fresh checkpoints missing ${c}`);
      }
    } finally {
      fresh.forceClose();
    }

    // 2. v1 -> v2 migration preserves active & paused swarms, workers, barriers within 15ms (after warm)
    const v1Path = path.join(dir, 'v1.db');
    const raw = openRawSqlite(v1Path);
    const execRun = (db, sql, ...params) => {
      const stmt = db.prepare(sql);
      try {
        stmt.run(...params);
      } finally {
        stmt.finalize?.();
      }
    };
    try {
      raw.exec(V1_SCHEMA_SQL);
      const now = Date.now();
      execRun(
        raw,
        `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
         VALUES (?, ?, '/r', ?, ?, 3, ?, ?, 45, 2000000, NULL, 100, 2, 0, 0, 0)`,
        'sw-act', 'Active', 'c-act', 'active', now, now,
      );
      execRun(
        raw,
        `INSERT INTO swarms (id, title, repo_root, coordinator_session_id, status, seq_head, created_at, updated_at, max_minutes, max_tokens, max_cost_usd, tokens_used, turns_used, cost_usd, budget_warned, spawns_this_turn)
         VALUES (?, ?, '/r', ?, ?, 1, ?, ?, 45, 2000000, NULL, 50, 1, 0, 1, 0)`,
        'sw-pau', 'Paused', 'c-pau', 'paused', now, now,
      );
      execRun(
        raw,
        `INSERT INTO workers (swarm_id, name, session_id, agent, workspace, state, read_only, wait_since, mentions_only, dirty, last_read_seq, last_activity_at, nudge_count, turns_used, fallback_index, created_at, updated_at)
         VALUES ('sw-act', 'w1', 'ses-w1', 'big-boy', 'worktree', 'working', 0, 0, 1, 0, 2, ?, 0, 1, 0, ?, ?)`,
        now, now, now,
      );
      execRun(
        raw,
        `INSERT INTO barriers (id, swarm_id, waiter, wait_for_json, notify, status, created_at, fired_at)
         VALUES ('b1', 'sw-act', 'coordinator', '["w1"]', 'coordinator', 'open', ?, NULL)`,
        now,
      );
    } finally {
      raw.close();
    }

    const MIG_BUDGET_MS = process.env.CI || process.platform === 'win32' ? 500 : 150;
    const tMig = performance.now();
    const migrated = openStore(v1Path, { dataDir: dir });
    const migMs = performance.now() - tMig;
    try {
      assert.equal(migrated.get('PRAGMA user_version').user_version, 5);
      assert.ok(fs.existsSync(`${v1Path}.bak.v1`), 'v1->v5 migration must write .bak.v1 backup');
      assert.ok(migMs <= MIG_BUDGET_MS, `v1->v5 migration took ${migMs.toFixed(2)}ms (budget ${MIG_BUDGET_MS}ms)`);
      const act = migrated.get('SELECT id, status, seq_head, coord_read_seq FROM swarms WHERE id = ?', 'sw-act');
      const pau = migrated.get('SELECT id, status, budget_warned, coord_read_seq FROM swarms WHERE id = ?', 'sw-pau');
      assert.deepEqual(act, { id: 'sw-act', status: 'active', seq_head: 3, coord_read_seq: 0 });
      assert.deepEqual(pau, { id: 'sw-pau', status: 'paused', budget_warned: 1, coord_read_seq: 0 });
      const w = migrated.get('SELECT name, merged_at, merged_commit, merged_branch_sha FROM workers WHERE swarm_id = ?', 'sw-act');
      assert.deepEqual(w, { name: 'w1', merged_at: null, merged_commit: null, merged_branch_sha: null });
      const b = migrated.get('SELECT id, after_seq FROM barriers WHERE id = ?', 'b1');
      assert.deepEqual(b, { id: 'b1', after_seq: 0 });
      // Transition swarms to stopped so forceClose checkpoints back to DELETE mode for the 0-write reopen test
      migrated.run("UPDATE swarms SET status = 'stopped'");
    } finally {
      migrated.forceClose();
    }

    // 3. v2 0-write fast reopen: no -wal created on read-only open+select+close
    const statBefore = fs.statSync(v1Path);
    const shmBefore = fs.existsSync(`${v1Path}-shm`);
    const isDarwinBun = process.platform === 'darwin' && Boolean(process.versions.bun);
    if (!isDarwinBun) assert.equal(shmBefore, false, 'stopped v5 close must leave no SHM on standard SQLite');
    const v2 = openStore(v1Path, { dataDir: dir });
    try {
      assert.equal(v2.get('SELECT COUNT(*) AS n FROM swarms').n, 2);
      assert.equal(v2.get('PRAGMA journal_mode').journal_mode, 'delete', 'stopped swarm DB must reopen in DELETE mode');
      assert.equal(fs.existsSync(`${v1Path}-wal`), false, 'v2 read-only reopen must not trigger WAL creation');
    } finally {
      v2.forceClose();
    }
    assert.equal(fs.existsSync(`${v1Path}-wal`), false, 'v2 read-only reopen must leave no WAL after close');
    if (!isDarwinBun || !shmBefore) assert.equal(fs.existsSync(`${v1Path}-shm`), false, 'v2 read-only reopen must leave no SHM after close');
    const statAfter = fs.statSync(v1Path);
    assert.equal(statAfter.size, statBefore.size, 'v2 0-write reopen must not modify swarm.db size');
    assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, 'v2 0-write reopen must not modify swarm.db mtime');

    // Warm v1->v2 migration timing (5-run median/avg)
    const warmSamples = [];
    for (let i = 0; i < 5; i += 1) {
      const wp = path.join(dir, `v1-warm-${i}.db`);
      const rw = openRawSqlite(wp);
      try {
        rw.exec(V1_SCHEMA_SQL);
      } finally {
        rw.close();
      }
      const ts = performance.now();
      const ws = openStore(wp, { dataDir: dir });
      warmSamples.push(performance.now() - ts);
      ws.forceClose();
    }
    const warmAvg = warmSamples.reduce((a, b) => a + b, 0) / warmSamples.length;
    const WARM_MIG_BUDGET_MS = process.env.CI || process.platform === 'win32' ? 250 : 100;
    assert.ok(warmAvg <= WARM_MIG_BUDGET_MS, `warm v1->v5 migration avg ${warmAvg.toFixed(2)}ms too slow (budget ${WARM_MIG_BUDGET_MS}ms)`);

    // 4. Idempotent partial v1->v2 (some v2 columns already present, user_version still 1)
    const partialPath = path.join(dir, 'partial.db');
    const rawP = openRawSqlite(partialPath);
    try {
      rawP.exec(V1_SCHEMA_SQL);
      rawP.exec('ALTER TABLE workers ADD COLUMN merged_at INTEGER;');
      rawP.exec('ALTER TABLE barriers ADD COLUMN after_seq INTEGER NOT NULL DEFAULT 0;');
      rawP.exec('PRAGMA user_version = 1;');
    } finally {
      rawP.close();
    }
    const partial = openStore(partialPath, { dataDir: dir });
    try {
      assert.equal(partial.get('PRAGMA user_version').user_version, 5);
      for (const c of ['merged_at', 'merged_commit', 'merged_branch_sha', 'deps_json']) {
        assert.ok(colNames(partial, 'workers').includes(c));
      }
      assert.ok(colNames(partial, 'swarms').includes('coord_read_seq'));
      assert.ok(colNames(partial, 'swarms').includes('plan_json'));
      assert.ok(colNames(partial, 'barriers').includes('after_seq'));
      assert.ok(colNames(partial, 'checkpoints').includes('state_json'));
    } finally {
      partial.forceClose();
    }

    // 5. v6 and v-1 (out of range) throw fail-closed
    for (const badVer of [6, -1]) {
      const badPath = path.join(dir, `bad-${badVer}.db`);
      const rawB = openRawSqlite(badPath);
      try {
        rawB.exec(`PRAGMA user_version = ${badVer};`);
      } finally {
        rawB.close();
      }
      assert.throws(() => openStore(badPath, { dataDir: dir }), /schema|version/i, `user_version=${badVer} must throw`);
    }
  } finally {
    rmTempDir(dir);
  }
});
