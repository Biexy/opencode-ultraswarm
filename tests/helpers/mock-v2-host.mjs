// Deterministic in-memory mock OpenCode v2 (>=2.5.0) plugin host for testing opencode-ultraswarm.
// Mirrors V2Context (session, tool, command, event AsyncIterable, model, location) and supports
// calling plugin.setup(ctx) multiple times across distinct directories sharing one event bus & session table.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REGISTRY_SYMBOL = Symbol.for('opencode.ultraswarm.registry');
export const POLICY_SYMBOL = Symbol.for('opencode.swarm.policy');

function makeAsyncQueue() {
  const buffer = [];
  const waiters = [];
  let closed = false;
  return {
    push(item) {
      if (closed) return;
      if (waiters.length > 0) {
        waiters.shift().resolve({ value: item, done: false });
      } else {
        buffer.push(item);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      while (waiters.length > 0) {
        waiters.shift().resolve({ value: undefined, done: true });
      }
    },
    get closed() {
      return closed;
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buffer.length > 0) return Promise.resolve({ value: buffer.shift(), done: false });
            if (closed) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => waiters.push({ resolve }));
          },
          return() {
            closed = true;
            buffer.length = 0;
            while (waiters.length > 0) waiters.shift().resolve({ value: undefined, done: true });
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    },
  };
}

/** Reset global Symbol.for registry and policy slots between isolated tests. */
export function resetGlobalSymbols() {
  try {
    const reg = globalThis[REGISTRY_SYMBOL];
    if (reg && typeof reg.closeAll === 'function') reg.closeAll();
  } catch { /* ignore */ }
  delete globalThis[REGISTRY_SYMBOL];
  delete globalThis[POLICY_SYMBOL];
}

export function makeTempDir(prefix = 'ultraswarm-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}

/** Parse tool return value (supports raw string or V2ToolResult `{ output, content }`). */
export function extractToolOutputText(res) {
  if (typeof res === 'string') return res;
  if (!res || typeof res !== 'object') return String(res ?? '');
  if (typeof res.output === 'string') return res.output;
  if (typeof res.content === 'string') return res.content;
  if (Array.isArray(res.content)) {
    return res.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
  }
  return JSON.stringify(res.output ?? res);
}

export function createMockV2Host({
  appVersion = '2.5.0',
  models = [
    { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', name: 'DeepSeek V4.1 Flash' },
    { id: 'deepseek-v4.1-pro', providerID: 'opencode-go', name: 'DeepSeek V4.1 Pro' },
  ],
  failCreate = false,
  onCreate = null,
  ignoreLocationOnCreate = false,
  omitSynthetic = false,
  omitPrompt = false,
  omitMove = false,
  omitModelDomain = false,
  omitRpc = false,
  failRpcEmit = null,
  modelListDelayMs = 0,
} = {}) {
  let seq = 0;
  const sessions = new Map();
  const messagesBySession = new Map();
  const tools = new Map();
  const commands = new Map();
  const sessionHooks = { context: [], prompt: [], compaction: [], retry: [], generate: [], 'model.request': [] };
  const toolHooks = { 'execute.before': [], 'execute.after': [] };
  const subscribers = new Set();

  const calls = {
    create: [],
    update: [],
    remove: [],
    move: [],
    prompt: [],
    synthetic: [],
    interrupt: [],
    switchModel: [],
    switchAgent: [],
    subscribe: [],
    agentTransform: 0,
    permissionUpdateCalls: 0,
    toolTransformCalls: 0,
    commandTransformCalls: 0,
    rpcRegisters: 0,
    rpcDisposes: 0,
    rpcEvents: [],
  };
  let rpcEntry = null;

  function seedSession({ id, parentID = null, title = '', agent = 'big-boy', directory = process.cwd(), model = null } = {}) {
    const sid = id || `ses_${++seq}_${crypto.randomBytes(2).toString('hex')}`;
    const info = { id: sid, parentID, title, agent, directory, model, permissions: [] };
    sessions.set(sid, info);
    if (!messagesBySession.has(sid)) messagesBySession.set(sid, []);
    return info;
  }

  function emit(type, data = {}, id = undefined) {
    const envelope = { ...(id !== undefined ? { id } : {}), type, data, properties: data, ts: Date.now() };
    for (const sub of subscribers) {
      if (sub.queue.closed) continue;
      if (sub.types && sub.types.length > 0 && type !== 'server.connected' && !sub.types.includes(type)) continue;
      sub.queue.push(envelope);
    }
    return envelope;
  }

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  }

  function makeContext({
    directory = process.cwd(),
    options = {},
    reduced = false,
    omitSession = false,
    omitTool = false,
    projectId = 'proj-test',
  } = {}) {
    const canonical = path.resolve(directory);
    if (reduced) {
      return { app: { name: 'opencode-tui', version: appVersion }, options };
    }

    const sessionDomain = omitSession ? undefined : {
      async hook(name, cb) {
        if (!sessionHooks[name]) sessionHooks[name] = [];
        sessionHooks[name].push(cb);
        return {
          async dispose() {
            const idx = sessionHooks[name].indexOf(cb);
            if (idx >= 0) sessionHooks[name].splice(idx, 1);
          },
        };
      },
      async create(input = {}) {
        calls.create.push(structuredClone(input));
        if (typeof onCreate === 'function') await onCreate(input, calls.create.length);
        if (failCreate) throw new Error('mock session.create failure');
        const dir = (!ignoreLocationOnCreate && (input.location?.directory || input.directory)) || canonical;
        const info = seedSession({
          id: input.id,
          parentID: input.parentID ?? null,
          title: input.title || '',
          agent: input.agent || 'big-boy',
          directory: dir,
          model: input.model || null,
        });
        info.location = { directory: dir };
        emit('session.created', { sessionID: info.id, parentID: info.parentID, info });
        return { ...info, sessionID: info.id, location: { directory: dir }, data: info };
      },
      async get({ sessionID }) {
        return sessions.get(sessionID) || null;
      },
      async list(filter = {}) {
        let rows = [...sessions.values()];
        if (filter.parentID !== undefined) rows = rows.filter((s) => s.parentID === filter.parentID);
        if (filter.directory) rows = rows.filter((s) => path.resolve(s.directory) === path.resolve(filter.directory));
        if (filter.limit) rows = rows.slice(0, filter.limit);
        return { data: rows };
      },
      async update(input = {}) {
        calls.update.push(structuredClone(input));
        if ('permissions' in input) calls.permissionUpdateCalls += 1;
        const info = sessions.get(input.sessionID);
        if (info) {
          if (input.title !== undefined) info.title = input.title;
          if (input.permissions !== undefined) info.permissions = input.permissions;
        }
        return info || null;
      },
      async remove({ sessionID }) {
        calls.remove.push(sessionID);
        const existed = sessions.get(sessionID);
        sessions.delete(sessionID);
        messagesBySession.delete(sessionID);
        if (existed) emit('session.deleted', { info: existed, sessionID });
        return { ok: true };
      },
      ...(omitMove ? {} : {
        async move(input = {}) {
          calls.move.push(structuredClone(input));
          const info = sessions.get(input.sessionID);
          if (info && input.directory) {
            info.directory = input.directory;
            info.location = { directory: input.directory };
          }
          return info || null;
        },
      }),
      async messages({ sessionID, limit = 50, order = 'asc' }) {
        const list = [...(messagesBySession.get(sessionID) || [])];
        if (order === 'desc') list.reverse();
        return { data: list.slice(0, limit) };
      },
      async context({ sessionID }) {
        return [...(messagesBySession.get(sessionID) || [])];
      },
      ...(omitPrompt ? {} : {
        async prompt(input = {}) {
          calls.prompt.push(structuredClone(input));
          const list = messagesBySession.get(input.sessionID) || [];
          list.push({ id: input.id || `m_${++seq}`, role: 'user', content: [{ type: 'text', text: input.text }], metadata: input.metadata });
          messagesBySession.set(input.sessionID, list);
          return { ok: true };
        },
      }),
      ...(omitSynthetic ? {} : {
        async synthetic(input = {}) {
          calls.synthetic.push(structuredClone(input));
          return { ok: true };
        },
      }),
      async interrupt(input = {}) {
        calls.interrupt.push(structuredClone(input));
        return { ok: true };
      },
      async wait() {},
      async switchModel(input = {}) {
        calls.switchModel.push(structuredClone(input));
        const info = sessions.get(input.sessionID);
        if (info) info.model = input.model;
        return { ok: true };
      },
      async switchAgent(input = {}) {
        calls.switchAgent.push(structuredClone(input));
        const info = sessions.get(input.sessionID);
        if (info && input.agent) info.agent = input.agent;
        return { ok: true };
      },
    };

    const toolDomain = omitTool ? undefined : {
      async transform(cb) {
        calls.toolTransformCalls += 1;
        const added = [];
        const draft = {
          add(def) {
            tools.set(def.name, def);
            added.push(def.name);
          },
          update(id, fn) {
            const cur = tools.get(id);
            if (cur) fn(cur);
          },
          get(id) {
            return tools.get(id);
          },
          list() {
            return [...tools.values()].map((t) => ({ ...t, id: t.name }));
          },
          remove(id) {
            tools.delete(id);
          },
        };
        await cb(draft);
        return {
          async dispose() {
            // Keep tools registered if another setup still owns them
          },
        };
      },
      async hook(name, cb) {
        if (!toolHooks[name]) toolHooks[name] = [];
        toolHooks[name].push(cb);
        return {
          async dispose() {
            const idx = toolHooks[name].indexOf(cb);
            if (idx >= 0) toolHooks[name].splice(idx, 1);
          },
        };
      },
    };

    const commandDomain = {
      async transform(cb) {
        calls.commandTransformCalls += 1;
        const draft = {
          add(def) {
            commands.set(def.name, def);
          },
        };
        await cb(draft);
        return { async dispose() {} };
      },
      async list() {
        return [...commands.values()];
      },
    };

    const eventDomain = {
      subscribe(subOpts = {}) {
        const types = Array.isArray(subOpts?.types) ? [...subOpts.types] : null;
        calls.subscribe.push({ directory: canonical, types });
        const queue = makeAsyncQueue();
        const entry = { types, queue };
        subscribers.add(entry);
        return queue.iterable;
      },
    };

    const agentDomain = {
      async transform() {
        calls.agentTransform += 1;
        return { async dispose() {} };
      },
      async reload() {},
      async list() { return []; },
    };

    return {
      app: { name: 'opencode', version: appVersion },
      options,
      location: {
        directory: canonical,
        project: { id: projectId, directory: canonical, canonical },
      },
      session: sessionDomain,
      tool: toolDomain,
      command: commandDomain,
      event: eventDomain,
      agent: agentDomain,
      ...(omitRpc ? {} : {
        rpc: {
          async register(def, handlers) {
            calls.rpcRegisters += 1;
            const entry = { def, handlers, disposed: false };
            rpcEntry = entry;
            return {
              async dispose() {
                if (!entry.disposed) { entry.disposed = true; calls.rpcDisposes += 1; if (rpcEntry === entry) rpcEntry = null; }
              },
              events: {
                async emit(name, payload) {
                  const evDef = def?.events?.[name];
                  if (!evDef || typeof evDef !== 'object' || !evDef.schema || typeof evDef.schema !== 'object' || !('~standard' in evDef.schema)) {
                    throw new TypeError(`RPC event ${name} missing { schema: { '~standard': ... } }`);
                  }
                  if (typeof failRpcEmit === 'function' && failRpcEmit(name, payload)) throw new Error(`mock rpc emit failure: ${name}`);
                  calls.rpcEvents.push({ name, payload: structuredClone(payload) });
                },
              },
            };
          },
        },
      }),
      ...(omitModelDomain ? {} : {
        model: {
          async list() {
            if (modelListDelayMs > 0) await new Promise((r) => setTimeout(r, modelListDelayMs));
            return { data: models };
          },
        },
      }),
    };
  }

  async function runContextHook(event) {
    for (const cb of [...sessionHooks.context]) {
      await cb(event);
    }
    return event;
  }

  async function runCompactionHook(event) {
    for (const cb of [...sessionHooks.compaction]) {
      await cb(event);
    }
    return event;
  }

  async function runPromptHook(event) {
    for (const cb of [...sessionHooks.prompt]) {
      await cb(event);
    }
    return event;
  }

  async function runRetryHook(event) {
    for (const cb of [...(sessionHooks.retry || [])]) {
      await cb(event);
    }
    return event;
  }

  async function runToolBefore(event) {
    for (const cb of [...toolHooks['execute.before']]) {
      await cb(event);
    }
    return event;
  }

  async function runToolAfter(event) {
    for (const cb of [...toolHooks['execute.after']]) {
      await cb(event);
    }
    return event;
  }

  async function invokeTool(name, input, { sessionID, agent = 'big-boy', messageID = 'm_1', id = `call_${++seq}` } = {}) {
    const def = tools.get(name);
    if (!def) throw new Error(`Unknown tool: ${name}`);
    const ac = new AbortController();
    const beforeEvent = { tool: name, sessionID, agent, messageID, id, input };
    await runToolBefore(beforeEvent);
    try {
      const result = await def.execute(beforeEvent.input, {
        sessionID,
        agent,
        messageID,
        id,
        signal: ac.signal,
        progress: async () => {},
      });
      await runToolAfter({ tool: name, sessionID, agent, messageID, id, input: beforeEvent.input, status: 'completed', result });
      return result;
    } catch (err) {
      await runToolAfter({ tool: name, sessionID, agent, messageID, id, input: beforeEvent.input, status: 'error', error: err });
      throw err;
    }
  }

  async function invokeCommand(name, text, { sessionID, delivery } = {}) {
    const def = commands.get(name);
    if (!def) throw new Error(`Unknown command: ${name}`);
    await def.execute({ sessionID, prompt: { text }, delivery });
  }

  function closeAllSubscribers() {
    for (const sub of subscribers) sub.queue.close();
    subscribers.clear();
  }

  function activeSubscriberCount() {
    let n = 0;
    for (const sub of subscribers) if (!sub.queue.closed) n += 1;
    return n;
  }

  return {
    sessions,
    messagesBySession,
    tools,
    commands,
    sessionHooks,
    toolHooks,
    calls,
    seedSession,
    emit,
    flushMicrotasks,
    makeContext,
    runContextHook,
    runCompactionHook,
    runPromptHook,
    runRetryHook,
    runToolBefore,
    runToolAfter,
    invokeTool,
    invokeCommand,
    closeAllSubscribers,
    activeSubscriberCount,
    async callRpc(method, input = {}, ctxArg = {}) {
      if (!rpcEntry?.handlers?.[method]) throw new Error(`No RPC handler: ${method}`);
      return rpcEntry.handlers[method](input, ctxArg);
    },
    getRpcDef() { return rpcEntry?.def ?? null; },
  };
}
