import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EPHEMERAL_META_KEY,
  PLUGIN_ID,
  POLICY_SYMBOL,
  REGISTRY_SYMBOL,
  TOOL_NAMES,
  V2_EVENT_TYPES,
  WORKER_TOOL_NAMES,
} from '../src/types.ts';
import { defaultConfig, defaultDataDir, expandHome, loadConfig, normalizeConfig } from '../src/config.ts';
import {
  applyPolicyRedact,
  checkPolicyCanSpawn,
  getSwarmPolicies,
  isSessionHalted,
  notifyPolicySpawn,
  registerSwarmPolicy,
  unregisterSwarmPolicy,
} from '../src/policy.ts';
import { makeTempDir, resetGlobalSymbols, rmTempDir } from './helpers/mock-v2-host.mjs';

test('types constants satisfy Wave-0 / #76 invariants', () => {
  assert.equal(PLUGIN_ID, 'opencode-ultraswarm');
  assert.equal(REGISTRY_SYMBOL, Symbol.for('opencode.ultraswarm.registry'));
  assert.equal(POLICY_SYMBOL, Symbol.for('opencode.swarm.policy'));
  assert.equal(EPHEMERAL_META_KEY, 'ultraswarmEphemeral');
  assert.deepEqual([...TOOL_NAMES], ['swarm', 'board_post', 'board_read', 'swarm_wait']);
  assert.deepEqual([...WORKER_TOOL_NAMES], ['board_post', 'board_read', 'swarm_wait']);
  assert.ok(V2_EVENT_TYPES.includes('session.step.ended'));
  assert.ok(V2_EVENT_TYPES.includes('session.execution.failed'));
  assert.equal(V2_EVENT_TYPES.includes('session.error'), false, 'must omit unknown session.error event');
});

test('config defaults, 11-key cap, legacy ui_idle_ttl_ms ignore, clamps, unknown-key rejection, and layered loadConfig', () => {
  const prevEnv = process.env.ULTRASWARM_DATA_DIR;
  const repoDir = makeTempDir('us-cfg-repo-');
  const customData = makeTempDir('us-cfg-data-');
  try {
    delete process.env.ULTRASWARM_DATA_DIR;
    const def = defaultConfig();
    assert.equal(Object.keys(def).length, 11);
    assert.equal(def.max_concurrent, 8, 'v0.5.0 default max_concurrent must be 8');
    assert.equal(def.max_total, 64, 'v0.5.0 default max_total must be 64');
    assert.equal(def.default_workspace, 'inherit');
    assert.equal(expandHome('~'), os.homedir());
    assert.equal(expandHome('~/sub'), path.join(os.homedir(), 'sub'));

    process.env.ULTRASWARM_DATA_DIR = customData;
    assert.equal(defaultDataDir(), path.resolve(customData));

    // Rejects unknown keys, permits $schema & silently ignores deprecated ui_idle_ttl_ms
    assert.throws(() => normalizeConfig({ bogus_key: 1 }), /Unknown config key/);
    const withSchema = normalizeConfig({ $schema: 'https://example.test/schema.json', ui_idle_ttl_ms: 60_000, max_concurrent: 99, max_total: 0, fallback_models: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'] });
    assert.equal(withSchema.max_concurrent, 32);
    assert.equal(withSchema.max_total, 32, 'max_total must floor at clamped max_concurrent');
    assert.equal(normalizeConfig({ max_concurrent: 0, max_total: 0 }).max_total, 1);
    assert.deepEqual(withSchema.fallback_models, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);

    // Layered merge: repo .opencode/ultraswarm.json -> overrides (shallow budget merge)
    const ocDir = path.join(repoDir, '.opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(path.join(ocDir, 'ultraswarm.json'), JSON.stringify({
      max_concurrent: 2,
      budget: { max_minutes: 20, max_tokens: 500_000 },
      tiers: { fast: 'prov/fast' },
    }), 'utf8');
    const loaded = loadConfig(repoDir, { data_dir: customData, budget: { max_minutes: 30 } });
    assert.equal(loaded.max_concurrent, 2);
    assert.equal(loaded.budget.max_minutes, 30);
    assert.equal(loaded.budget.max_tokens, 500_000);
    assert.equal(loaded.tiers.fast, 'prov/fast');
    assert.equal(loaded.data_dir, path.resolve(customData));
  } finally {
    if (prevEnv === undefined) delete process.env.ULTRASWARM_DATA_DIR;
    else process.env.ULTRASWARM_DATA_DIR = prevEnv;
    rmTempDir(repoDir);
    rmTempDir(customData);
  }
});

test('policy registry: register/unregister, fail-closed isSessionHalted & canSpawn, sync redact, non-fatal onSpawn', async () => {
  resetGlobalSymbols();
  try {
    assert.equal(getSwarmPolicies().length, 0);
    assert.equal(await isSessionHalted('root-1'), false);
    assert.equal((await checkPolicyCanSpawn({ callerSessionId: 'c', rootSessionId: 'r', swarmId: 's', worker: 'w1', agent: 'a', workspace: 'inherit', activeCount: 0 })).allowed, true);

    const seenSpawns = [];
    const off1 = registerSwarmPolicy({
      id: 'p1',
      isHalted: (sid) => sid === 'halted-root',
      redact: (txt) => txt.replaceAll('SECRET_XYZ', '[P1]'),
      canSpawn: (req) => req.worker === 'blocked' ? { allowed: false, reason: 'policy deny' } : true,
      onSpawn: (info) => seenSpawns.push(info.worker),
    });
    assert.equal(await isSessionHalted('halted-root'), true);
    assert.equal(await isSessionHalted('ok-root'), false);
    assert.equal(applyPolicyRedact('hi SECRET_XYZ', 's1'), 'hi [P1]');
    const denied = await checkPolicyCanSpawn({ callerSessionId: 'c', rootSessionId: 'r', swarmId: 's', worker: 'blocked', agent: 'a', workspace: 'inherit', activeCount: 0 });
    assert.equal(denied.allowed, false);
    assert.match(denied.reason || '', /policy deny/);
    notifyPolicySpawn({ parentSessionId: 'p', childSessionId: 'c', swarmId: 's', worker: 'w1', agent: 'a' });
    assert.deepEqual(seenSpawns, ['w1']);

    // Throwing policy fails closed on isHalted & canSpawn, non-fatal on redact & onSpawn
    registerSwarmPolicy({
      id: 'p-bad',
      isHalted: () => { throw new Error('boom'); },
      canSpawn: () => { throw new Error('boom'); },
      redact: () => { throw new Error('boom'); },
      onSpawn: () => { throw new Error('boom'); },
    });
    assert.equal(await isSessionHalted('ok-root'), true);
    assert.equal((await checkPolicyCanSpawn({ callerSessionId: 'c', rootSessionId: 'r', swarmId: 's', worker: 'w2', agent: 'a', workspace: 'inherit', activeCount: 0 })).allowed, false);
    assert.equal(applyPolicyRedact('hi SECRET_XYZ'), 'hi [P1]');
    notifyPolicySpawn({ parentSessionId: 'p', childSessionId: 'c', swarmId: 's', worker: 'w2', agent: 'a' });

    unregisterSwarmPolicy('p-bad');
    off1();
    assert.equal(getSwarmPolicies().length, 0);
  } finally {
    resetGlobalSymbols();
  }
});
