import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { BrokerUnavailableError } from '../src/broker-client.js';
import { CATALOG_VERSION } from '../src/agent-upkeep.js';
import { registryPath, updateRegistry } from '../src/agents.js';
import { AgentManager } from '../src/manager.js';
import { NeedsInputError, resolveSelection } from '../src/model-policy.js';
import { buildServer, needsInputInstruction, toolErrorPayload } from '../src/server.js';
import { StateStore } from '../src/state.js';
import { settingsPath, updateSettings } from '../src/worker-mcp.js';
import type { ExecutionController } from '../src/types.js';
import { writeFakeCommand } from './helpers.js';

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    required?: string[];
    properties?: Record<string, {
      type?: string;
      description?: string;
      default?: unknown;
      items?: { properties?: Record<string, { description?: string }>; required?: string[] };
    }>;
  };
}

interface ToolCallResult {
  content?: Array<{ type?: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function asManager(manager: AgentManager | Partial<AgentManager>): AgentManager {
  return typeof (manager as AgentManager).listSessions === 'function'
    ? (manager as AgentManager)
    : ({ attachMcp() {}, ...manager } as unknown as AgentManager);
}

async function connect(manager: AgentManager | Partial<AgentManager>, clientName = 'codex-mcp-client') {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const messages: Array<{ id?: number; result?: unknown }> = [];
  lines.on('line', (line) => messages.push(JSON.parse(line)));
  const server = serveStdio(() => buildServer(asManager(manager)), {
    transport: new StdioServerTransport(stdin, stdout),
  });
  let next = 0;
  async function request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = ++next;
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    let message = messages.find((m) => m.id === id);
    while (!message) {
      await once(lines, 'line');
      message = messages.find((m) => m.id === id);
    }
    return message.result as T;
  }
  await request('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: clientName, version: '1' }, capabilities: {} });
  stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  return {
    request,
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await request<ToolCallResult>('tools/call', { name, arguments: args });
      const parsed = JSON.parse(result.content?.[0]?.text ?? 'null');
      return { isError: result.isError === true, data: parsed, structuredContent: result.structuredContent, raw: result };
    },
    async listTools() {
      const res = await request<{ tools: ListedTool[] }>('tools/list', {});
      return res.tools;
    },
    async close() {
      await server.close();
      lines.close();
    },
  };
}

function fakeCodexScript(extra = ''): string {
  return [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const prompt = fs.readFileSync(0, 'utf8');",
    "const id = 'thread-' + (process.env.AGENTMUX_AGENT_ID || 'none');",
    extra,
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok:' + prompt.slice(0, 40) } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));",
  ].join('\n');
}

async function waitTerminal(manager: AgentManager, jobId: string, timeoutMs = 10_000) {
  const result = await manager.wait([jobId], timeoutMs);
  assert.equal(result.timedOut, false);
  return result.jobs[0];
}

test('1. every tool argument has a description stating defaults, spawn/spawn_many name target agents, and turn_timeout_ms/timeout_ms work', async () => {
  const seenTimeouts: Array<number | undefined> = [];
  const client = await connect({
    async spawn(opts: { timeoutMs?: number }) {
      seenTimeouts.push(opts.timeoutMs);
      return {
        agent: { id: 'a_1', provider: 'codex', model: 'gpt-x', status: 'queued' },
        job: { id: 'j_1', agentId: 'a_1', status: 'queued', provider: 'codex', createdAt: new Date().toISOString() },
      } as never;
    },
    async spawnMany(items: Array<{ timeoutMs?: number }>) {
      for (const item of items) seenTimeouts.push(item.timeoutMs);
      return items.map((_item, index) => ({
        ok: true as const,
        agent: { id: 'a_' + (index + 1), provider: 'codex', model: 'gpt-x', status: 'queued' } as never,
        job: { id: 'j_' + (index + 1), agentId: 'a_' + (index + 1), status: 'queued', provider: 'codex', createdAt: new Date().toISOString() } as never,
      }));
    },
    async wait(ids: string[]) {
      return {
        jobs: ids.map((id) => ({ id, agentId: 'a_1', provider: 'codex', status: 'succeeded', response: 'done', createdAt: new Date().toISOString() })),
        progress: [],
        timedOut: false,
      } as never;
    },
  });
  try {
    const tools = await client.listTools();
    for (const toolName of ['spawn', 'spawn_many']) {
      const tool = tools.find((t) => t.name === toolName)!;
      assert.match(tool.description ?? '', /Codex/i);
      assert.match(tool.description ?? '', /Claude Code/i);
      assert.match(tool.description ?? '', /AGY|Antigravity/i);
    }

    for (const tool of tools) {
      const props = tool.inputSchema?.properties ?? {};
      const req = new Set(tool.inputSchema?.required ?? []);
      for (const [argName, prop] of Object.entries(props)) {
        assert.ok(prop.description && prop.description.trim().length > 0, tool.name + '.' + argName + ' must have a description');
        if (!req.has(argName)) {
          assert.match(prop.description, /default:/i, tool.name + '.' + argName + ' optional/defaulted arg must state its default');
        }
      }
    }

    // spawn_many items take spawn's arguments, which spawn documents: the list names only what an item
    // requires (the tool list stays small), and the server still checks every argument (below).
    const spawnArgs = tools.find((t) => t.name === 'spawn')!.inputSchema!.properties!;
    const items = tools.find((t) => t.name === 'spawn_many')!.inputSchema!.properties!.agents;
    assert.match(items.description ?? '', /arguments of spawn/);
    // A host must name the worker's folder, so its schemas say so (the server refuses a spawn without one).
    assert.deepEqual(items.items, { type: 'object', required: ['provider', 'cwd', 'prompt'] });
    assert.ok(tools.find((t) => t.name === 'spawn')!.inputSchema!.required!.includes('cwd'));
    assert.match(spawnArgs.cwd?.description ?? '', /absolute project folder/i);
    assert.match(spawnArgs.timeout_ms?.description ?? '', /old name of turn_timeout_ms/i);

    assert.equal((await client.call('spawn', { provider: 'codex', prompt: 'a', turn_timeout_ms: 15_000 })).isError, false);
    assert.equal((await client.call('spawn', { provider: 'codex', prompt: 'b', timeout_ms: 8_000 })).isError, false);
    assert.equal((await client.call('spawn_many', { agents: [{ provider: 'codex', prompt: 'c', turn_timeout_ms: 21_000 }] })).isError, false);
    assert.deepEqual(seenTimeouts, [15_000, 8_000, 21_000]);

    const conflictSpawn = await client.call('spawn', { provider: 'codex', prompt: 'x', turn_timeout_ms: 5_000, timeout_ms: 5_000 });
    assert.equal(conflictSpawn.isError, true);
    assert.equal(conflictSpawn.structuredContent?.code, 'INVALID_INPUT');

    const conflictMany = await client.call('spawn_many', {
      agents: [{ provider: 'codex', prompt: 'x', turn_timeout_ms: 5_000, timeout_ms: 5_000 }],
    });
    assert.equal(conflictMany.isError, true);
    assert.equal(conflictMany.structuredContent?.code, 'INVALID_INPUT');
    const unknownAgent = await client.call('spawn_many', { agents: [{ provider: 'gemini', prompt: 'x' }] });
    assert.equal(unknownAgent.isError, true, 'an item is checked in full though the list does not spell it out');
    assert.equal(unknownAgent.structuredContent?.code, 'INVALID_INPUT');
  } finally {
    await client.close();
  }
});

test('2. agy is normalized to antigravity in one input place for every tool', async () => {
  const seen: Record<string, string | undefined> = {};
  const client = await connect({
    async spawn(opts: { provider: string }) {
      seen.spawn = opts.provider;
      return {
        agent: { id: 'a_1', provider: opts.provider, status: 'queued' },
        job: { id: 'j_1', agentId: 'a_1', provider: opts.provider, status: 'queued', createdAt: new Date().toISOString() },
      } as never;
    },
    async spawnMany(items: Array<{ provider: string }>) {
      seen.spawnMany = items[0].provider;
      return [{
        ok: true as const,
        agent: { id: 'a_2', provider: items[0].provider, status: 'queued' } as never,
        job: { id: 'j_2', agentId: 'a_2', provider: items[0].provider, status: 'queued', createdAt: new Date().toISOString() } as never,
      }];
    },
    async recover(opts: { provider?: string }) {
      seen.recover = opts.provider;
      return {
        agent: { id: 'a_1', provider: opts.provider ?? 'antigravity', status: 'queued' } as never,
        job: { id: 'j_3', agentId: 'a_1', provider: opts.provider ?? 'antigravity', status: 'queued', createdAt: new Date().toISOString() } as never,
      };
    },
    async registerSession(opts: { name: string; provider: string }) {
      seen.sessionRegister = opts.provider;
      return { id: 'h_1', name: opts.name, provider: opts.provider, kind: 'external', processPresent: true, createdAt: '', updatedAt: '' } as never;
    },
    async wait(ids: string[]) {
      return {
        jobs: ids.map((id) => ({ id, agentId: 'a_1', provider: 'antigravity', status: 'succeeded', response: 'ok', createdAt: new Date().toISOString() })),
        progress: [],
        timedOut: false,
      } as never;
    },
  });
  try {
    assert.equal((await client.call('spawn', { provider: 'agy', prompt: 'hi' })).isError, false);
    assert.equal((await client.call('spawn_many', { agents: [{ provider: 'agy', prompt: 'hi' }] })).isError, false);
    assert.equal((await client.call('recover', { job_id: 'j_1', mode: 'handoff', provider: 'agy', prompt: 'continue', effects_checked: true })).isError, false);
    assert.equal((await client.call('session_register', { name: 'agy-host', provider: 'agy' })).isError, false);
    assert.deepEqual(seen, {
      spawn: 'antigravity',
      spawnMany: 'antigravity',
      recover: 'antigravity',
      sessionRegister: 'antigravity',
    });
  } finally {
    await client.close();
  }
});

test('3 & 6. tool errors use { error, code, next }, unregistered agents return needs_input, and wording adapts to candidates/platform', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-contract-err-'));
  // No agent CLI is reachable: nothing here may start a real one.
  const bin = join(root, 'bin');
  await mkdir(bin);
  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const statePath = join(root, 'state.json');
  const now = new Date().toISOString();
  await updateRegistry(registryPath(statePath), (reg) => {
    reg.agents.codex = {
      id: 'codex', kind: 'codex', enabled: true,
      defaults: { model: 'gpt-big' },
      catalog: { models: [{ value: 'gpt-big', name: 'GPT Big' }], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: now },
      catalogVersion: CATALOG_VERSION, registeredAt: now, updatedAt: now,
    };
    reg.agents.claude = {
      id: 'claude', kind: 'claude', enabled: false,
      defaults: { model: 'claude-sonnet-4-5' },
      catalog: { models: [{ value: 'claude-sonnet-4-5', name: 'Sonnet' }], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: now },
      catalogVersion: CATALOG_VERSION, registeredAt: now, updatedAt: now,
    };
  });

  // 1) Schema error, BrokerUnavailableError, unregistered & disabled agent
  const brokerFailingManager = await AgentManager.create(new StateStore(statePath), undefined, {
    owner: { pid: process.pid, instanceId: 'b_fail', persistent: true, mode: 'broker' },
    async prepare() { throw new BrokerUnavailableError('AgentMux could not use its broker, so nothing was started: test down. Broker log: ~/.agentmux/logs/broker.log'); },
    async submit() {},
    async cancel() {},
    async status() { return { mode: 'broker', activeJobs: 0 }; },
    async shutdown() {},
  });
  const c1 = await connect(brokerFailingManager);
  try {
    const schemaErr = await c1.call('spawn', { provider: 'codex' });
    assert.equal(schemaErr.isError, true);
    assert.equal(schemaErr.structuredContent?.code, 'INVALID_INPUT');
    assert.deepEqual(schemaErr.data, schemaErr.structuredContent);
    assert.ok(typeof schemaErr.structuredContent?.next === 'string' && schemaErr.structuredContent.next.length > 0);

    const unregistered = await c1.call('spawn', { provider: 'antigravity', prompt: 'hi', cwd: root });
    assert.equal(unregistered.isError, false);
    assert.equal(unregistered.data.status, 'needs_input');
    assert.equal(unregistered.data.items[0].reason, 'agent_not_registered');
    assert.match(unregistered.data.items[0].message, /agentmux agents register antigravity --model <name>/);
    assert.doesNotMatch(unregistered.data.instruction, /choose from the candidates/i);

    const disabled = await c1.call('spawn', { provider: 'claude', prompt: 'hi', cwd: root });
    assert.equal(disabled.isError, true);
    assert.equal(disabled.structuredContent?.code, 'AGENT_DISABLED');
    assert.match(String(disabled.structuredContent?.next), /agents enable claude/);

    const brokerErr = await c1.call('spawn', { provider: 'codex', prompt: 'hi', cwd: root });
    assert.equal(brokerErr.isError, true);
    assert.equal(brokerErr.structuredContent?.code, 'BROKER_UNAVAILABLE');
    assert.match(String(brokerErr.structuredContent?.next), /logs[\\/]broker\.log/);
  } finally {
    await c1.close();
    await brokerFailingManager.shutdown();
  }

  // 2) JOB_NOT_STARTED on submit failure + retry recovery
  let refuse = true;
  const dispatchController: ExecutionController = {
    owner: { pid: process.pid, instanceId: 'b_disp', persistent: true, mode: 'broker' },
    async prepare() { return this.owner!; },
    async submit() { if (refuse) throw new Error('pipe closed'); },
    async cancel() {},
    async status() { return { mode: 'broker', owner: this.owner, activeJobs: 0 }; },
    async shutdown() {},
  };
  const dispatchManager = await AgentManager.create(new StateStore(statePath), undefined, dispatchController);
  // A host woken by a background command: the retried job, which this controller never runs, is not waited on.
  const c2 = await connect(dispatchManager, 'claude-code');
  try {
    const notStarted = await c2.call('spawn', { provider: 'codex', prompt: 'run it', cwd: root });
    assert.equal(notStarted.isError, true);
    assert.equal(notStarted.structuredContent?.code, 'JOB_NOT_STARTED');
    assert.match(String(notStarted.structuredContent?.next), /recover.*retry/i);
    assert.deepEqual(notStarted.data, notStarted.structuredContent);

    const jobId = /Job (j_\w+)/.exec(String(notStarted.structuredContent?.error))![1];
    refuse = false;
    const retried = await c2.call('recover', { job_id: jobId, mode: 'retry' });
    assert.equal(retried.isError, false);
  } finally {
    await c2.close();
    await dispatchManager.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }

  // 3) Wording follows what the items hold and the platform.
  const notRegistered = (platform: NodeJS.Platform) => needsInputInstruction([{
    status: 'needs_input', reason: 'agent_not_registered', agent: 'antigravity', candidates: [], thoughtLevels: [], message: 'not registered',
  }], platform);
  assert.match(notRegistered('linux'), /agentmux agents register antigravity --model <name>/);
  assert.doesNotMatch(notRegistered('linux'), /tray|candidates/i);
  assert.match(notRegistered('win32'), /tray/i);

  const linuxInstr = needsInputInstruction([{
    status: 'needs_input', reason: 'catalog_unavailable', agent: 'codex', candidates: [], thoughtLevels: [],
    message: 'no models',
  }], 'linux');
  assert.match(linuxInstr, /agentmux agents refresh codex/);
  assert.doesNotMatch(linuxInstr, /tray/i);
  assert.doesNotMatch(linuxInstr, /candidates/i);

  const emptyCandidatesInstr = needsInputInstruction([{
    status: 'needs_input', reason: 'model_unknown', agent: 'codex', requested: 'foo', candidates: [], thoughtLevels: [],
    message: 'unknown',
  }], 'win32');
  assert.doesNotMatch(emptyCandidatesInstr, /candidates/i);

  // An error thrown without a code keeps its message and still has a code and a next step.
  const plain = toolErrorPayload(new Error('State file is locked'));
  assert.deepEqual(Object.keys(plain).sort(), ['code', 'error', 'next']);
  assert.equal(plain.code, 'FAILED');
  assert.equal(plain.error, 'State file is locked');
  assert.ok(plain.next.length > 0);
});

test('4. providers tool reflects agent registry defaults, models, effort levels and disabled/unregistered status', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-contract-providers-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFakeCommand(bin, 'codex', fakeCodexScript());
  await writeFakeCommand(bin, 'claude', [
    '#!/usr/bin/env node',
    "if (process.argv.includes('--version')) { console.log('claude 1.0'); process.exit(0); }",
    "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }",
  ].join('\n'));
  await writeFakeCommand(bin, 'agy', '#!/usr/bin/env node\nif(process.argv.includes("--version")){console.log("agy 1.0");process.exit(0);}process.exit(0);\n');

  const statePath = join(root, 'state.json');
  const store = new StateStore(statePath);
  await store.transaction((s) => {
    s.providerDefaults = { codex: 'stale-codex-default', antigravity: 'stale-agy-default' };
  });
  const now = new Date().toISOString();
  await updateRegistry(registryPath(statePath), (reg) => {
    reg.agents.codex = {
      id: 'codex', kind: 'codex', enabled: true,
      defaults: { model: 'gpt-big', thoughtLevel: 'high' },
      catalog: {
        models: [{ value: 'gpt-big', name: 'GPT Big' }, { value: 'gpt-mini', name: 'GPT Mini' }],
        thoughtLevels: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
        modelThoughtLevels: { 'gpt-big': ['low', 'high'], 'gpt-mini': ['low'] },
        modes: [], current: {}, configIds: {}, observedAt: now,
      },
      catalogVersion: CATALOG_VERSION, nativeVersion: '1.0.0', registeredAt: now, updatedAt: now,
    };
    reg.agents.claude = {
      id: 'claude', kind: 'claude', enabled: false,
      defaults: { model: 'claude-sonnet-4-5' },
      catalog: {
        models: [{ value: 'claude-sonnet-4-5', name: 'Sonnet 4.5' }],
        thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: now,
      },
      catalogVersion: CATALOG_VERSION, registeredAt: now, updatedAt: now,
    };
  });

  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  const manager = await AgentManager.create(store, undefined);
  const client = await connect(manager);
  try {
    const res = await client.call('providers', { refresh: true });
    assert.equal(res.isError, false);
    const list = res.data as Array<Record<string, unknown>>;
    const codex = list.find((p) => p.provider === 'codex')!;
    const claude = list.find((p) => p.provider === 'claude')!;
    const agy = list.find((p) => p.provider === 'antigravity')!;

    assert.equal(codex.registered, true);
    assert.equal(codex.enabled, true);
    assert.equal(codex.available, true);
    assert.equal(codex.transport, 'app-server');
    assert.equal(codex.default_model, 'gpt-big');
    assert.equal(codex.default_effort, 'high');
    assert.deepEqual(codex.models, ['gpt-big', 'gpt-mini']);
    assert.deepEqual(codex.effort_levels, ['low', 'high']);
    assert.deepEqual(codex.model_effort_levels, { 'gpt-big': ['low', 'high'], 'gpt-mini': ['low'] });

    assert.equal(claude.registered, true);
    assert.equal(claude.enabled, false);
    assert.equal(claude.available, false);
    assert.equal(claude.default_model, 'claude-sonnet-4-5');

    assert.equal(agy.registered, false);
    assert.equal(agy.enabled, false);
    assert.equal(agy.available, false);
    assert.equal(agy.default_model, undefined);
    assert.equal(agy.models, undefined);
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    await client.close();
    await manager.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('5 & 7. exact role defaults, unique live worker names with suggestions, name addressing, and host/worker namespace separation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-contract-names-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  await writeFakeCommand(bin, 'codex', fakeCodexScript());

  const statePath = join(root, 'state.json');
  const now = new Date().toISOString();
  await updateRegistry(registryPath(statePath), (reg) => {
    reg.agents.codex = {
      id: 'codex', kind: 'codex', enabled: true,
      defaults: { model: 'gpt-big', thoughtLevel: 'high' },
      catalog: {
        models: [{ value: 'gpt-big', name: 'GPT Big' }],
        thoughtLevels: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
        modelThoughtLevels: { 'gpt-big': ['low', 'high'] },
        modes: [], current: {}, configIds: {}, observedAt: now,
      },
      catalogVersion: CATALOG_VERSION, registeredAt: now, updatedAt: now,
    };
    reg.roleDefaults = { review: { thoughtLevel: 'low' } };
  });

  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  const store = new StateStore(statePath);
  const hostMgr = await AgentManager.create(store, undefined);
  const client = await connect(hostMgr);
  const otherMgr = await AgentManager.create(store, undefined);
  const otherClient = await connect(otherMgr);
  try {
    // Role default only applies on exact match.
    const w1 = await client.call('spawn', { provider: 'codex', prompt: 'build', cwd, name: 'reviewer', role: 'preview builder', access: 'read-only' });
    assert.equal(w1.isError, false);
    assert.equal(w1.data.effort, 'high');
    await waitTerminal(hostMgr, w1.data.job);

    const wExact = await client.call('spawn', { provider: 'codex', prompt: 'review', cwd, name: 'exact', role: 'Review', access: 'read-only' });
    assert.equal(wExact.isError, false);
    assert.equal(wExact.data.effort, 'low');
    await waitTerminal(hostMgr, wExact.data.job);

    // Duplicate live name errors and suggests reviewer-2, then reviewer-3.
    const dup1 = await client.call('spawn', { provider: 'codex', prompt: 'dup', cwd, name: 'Reviewer', access: 'read-only' });
    assert.equal(dup1.isError, true);
    assert.equal(dup1.structuredContent?.code, 'DUPLICATE_NAME');
    assert.match(String(dup1.structuredContent?.error), /Reviewer-2/);

    const w2 = await client.call('spawn', { provider: 'codex', prompt: 'second', cwd, name: 'reviewer-2', access: 'read-only' });
    assert.equal(w2.isError, false);
    await waitTerminal(hostMgr, w2.data.job);

    const dup2 = await client.call('spawn', { provider: 'codex', prompt: 'dup2', cwd, name: 'reviewer-2', access: 'read-only' });
    assert.equal(dup2.isError, true);
    assert.equal(dup2.structuredContent?.code, 'DUPLICATE_NAME');
    assert.match(String(dup2.structuredContent?.error), /reviewer-3/);

    // send and message_send accept a worker name as well as an id.
    const sent = await client.call('send', { agent_id: 'reviewer', prompt: 'follow-up by name' });
    assert.equal(sent.isError, false);
    await waitTerminal(hostMgr, sent.data.job);

    const msg = await client.call('message_send', { to_agent_id: 'reviewer', message: 'hello by name' });
    assert.equal(msg.isError, false);

    // Host session names and worker names are never confused.
    await otherClient.call('session_register', { name: 'host-only', provider: 'claude' });
    const sendHost = await client.call('send', { agent_id: 'host-only', prompt: 'nope' });
    assert.equal(sendHost.isError, true);
    assert.equal(sendHost.structuredContent?.code, 'NOT_FOUND');

    const killHost = await client.call('kill', { agent_id: 'host-only' });
    assert.equal(killHost.isError, true);
    assert.equal(killHost.structuredContent?.code, 'NOT_FOUND');

    // Overlapping worker name and host name: send hits worker, message_send rejects ambiguity with both ids.
    const thirdMgr = await AgentManager.create(store, undefined);
    const thirdClient = await connect(thirdMgr);
    try {
      const revHost = await thirdClient.call('session_register', { name: 'reviewer', provider: 'claude' });
      assert.equal(revHost.isError, false);

      const ambigMsg = await client.call('message_send', { to_agent_id: 'reviewer', message: 'which one' });
      assert.equal(ambigMsg.isError, true);
      assert.equal(ambigMsg.structuredContent?.code, 'AMBIGUOUS_NAME');
      assert.match(String(ambigMsg.structuredContent?.error), new RegExp(w1.data.agent));
      assert.match(String(ambigMsg.structuredContent?.error), new RegExp(revHost.data.id));

      const disambig = await client.call('message_send', { to_agent_id: w1.data.agent, message: 'direct id' });
      assert.equal(disambig.isError, false);

      const sendWorkerNotHost = await client.call('send', { agent_id: 'reviewer', prompt: 'hits worker' });
      assert.equal(sendWorkerNotHost.isError, false);
      await waitTerminal(hostMgr, sendWorkerNotHost.data.job);
    } finally {
      await thirdClient.close();
      await thirdMgr.shutdown();
    }

    // recover accepts worker name as well as job id.
    const wFail = await client.call('spawn', { provider: 'codex', prompt: 'to recover', cwd, name: 'recoverable', access: 'read-only' });
    assert.equal(wFail.isError, false);
    await waitTerminal(hostMgr, wFail.data.job);
    await store.transaction((s) => {
      const j = s.jobs[wFail.data.job];
      j.status = 'failed';
      j.failure = { code: 'PROVIDER_FAILED', phase: 'preflight', source: 'runtime', message: 'pre-launch fail', action: 'retry', retryable: true, safeToRetry: true, scope: 'job' };
      j.checkpoint = { launchAttempted: false, updatedAt: now };
      j.recoveryPrompt = 'recovered prompt';
      s.agents[wFail.data.agent].blockedByJobId = j.id;
      s.agents[wFail.data.agent].status = 'error';
    });
    const rec = await client.call('recover', { job_id: 'recoverable', mode: 'retry' });
    assert.equal(rec.isError, false);
    await waitTerminal(hostMgr, rec.data.job);

    // kill accepts worker name, and once stopped the name can be reused.
    const killed = await client.call('kill', { agent_id: 'reviewer' });
    assert.equal(killed.isError, false);
    assert.equal(killed.data.status, 'stopped');

    const reused = await client.call('spawn', { provider: 'codex', prompt: 'new owner', cwd, name: 'reviewer', access: 'read-only' });
    assert.equal(reused.isError, false);
    await waitTerminal(hostMgr, reused.data.job);
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    await otherClient.close();
    await otherMgr.shutdown();
    await client.close();
    await hostMgr.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('8. spawn joins an existing team by name or id, and send to self returns SELF_SEND without queuing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-contract-team-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  await writeFakeCommand(bin, 'codex', fakeCodexScript());

  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  const store = new StateStore(join(root, 'state.json'));
  const hostMgr = await AgentManager.create(store, undefined);
  const hostClient = await connect(hostMgr);
  try {
    const team = await hostMgr.createTeam({ name: 'alpha' });
    const w1 = await hostClient.call('spawn', { provider: 'codex', prompt: 'one', cwd, name: 'alpha-one', team: 'alpha', access: 'read-only' });
    assert.equal(w1.isError, false);
    assert.equal(w1.data.team, team.id);
    const w2 = await hostClient.call('spawn', { provider: 'codex', prompt: 'two', cwd, name: 'alpha-two', team: team.id, access: 'read-only' });
    assert.equal(w2.isError, false);
    assert.equal(w2.data.team, team.id);
    await waitTerminal(hostMgr, w1.data.job);
    await waitTerminal(hostMgr, w2.data.job);

    await updateSettings(settingsPath(store.path), (s) => { s.workerSpawn = true; });
    const w1Mgr = await AgentManager.create(store, w1.data.agent);
    const w1Client = await connect(w1Mgr);
    try {
      const toPeer = await w1Client.call('message_send', { to_agent_id: 'alpha-two', message: 'team hello' });
      assert.equal(toPeer.isError, false);

      const jobCountBefore = Object.keys((await store.load()).jobs).length;
      const selfById = await w1Client.call('send', { agent_id: w1.data.agent, prompt: 'loop' });
      assert.equal(selfById.isError, true);
      assert.equal(selfById.structuredContent?.code, 'SELF_SEND');

      const selfByName = await w1Client.call('send', { agent_id: 'alpha-one', prompt: 'loop by name' });
      assert.equal(selfByName.isError, true);
      assert.equal(selfByName.structuredContent?.code, 'SELF_SEND');

      const messagesBefore = Object.keys((await store.load()).messages).length;
      const selfMail = await w1Client.call('message_send', { to_agent_id: 'alpha-one', message: 'note to self', wake: true });
      assert.equal(selfMail.structuredContent?.code, 'SELF_SEND');
      assert.equal(Object.keys((await store.load()).messages).length, messagesBefore, 'self-mail must not be stored');

      assert.equal(Object.keys((await store.load()).jobs).length, jobCountBefore, 'self-send must not queue any job');
    } finally {
      await w1Client.close();
      await w1Mgr.shutdown();
    }
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    await hostClient.close();
    await hostMgr.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('9. inbox include_read, list host alive status, dead host message_send error, and dead named session reattachment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-contract-sessions-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  await writeFakeCommand(bin, 'codex', fakeCodexScript());

  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  const store = new StateStore(join(root, 'state.json'));
  const mgrA = await AgentManager.create(store, undefined);
  const mgrB = await AgentManager.create(store, undefined);
  const clientA = await connect(mgrA);
  const clientB = await connect(mgrB);
  let clientA2: Awaited<ReturnType<typeof connect>> | undefined;
  let mgrA2: AgentManager | undefined;
  let clientMig: Awaited<ReturnType<typeof connect>> | undefined;
  let mgrMig: AgentManager | undefined;
  try {
    const hostA = await clientA.call('session_register', { name: 'coord-a', provider: 'codex' });
    const hostB = await clientB.call('session_register', { name: 'coord-b', provider: 'claude' });
    assert.equal(hostA.isError, false);
    assert.equal(hostB.isError, false);

    // Live collision is still rejected.
    const clash = await clientB.call('session_register', { name: 'coord-a', provider: 'codex' });
    assert.equal(clash.isError, true);
    assert.equal(clash.structuredContent?.code, 'SESSION_CONFLICT');

    // list reports alive: true for live named hosts.
    const listedLive = await clientA.call('list');
    assert.equal(listedLive.isError, false);
    const entryB = (listedLive.data as Array<Record<string, unknown>>).find((e) => e.id === hostB.data.id)!;
    assert.equal(entryB.kind, 'host');
    assert.equal(entryB.alive, true);

    // inbox marks read, and include_read=true shows read messages again.
    const m1 = await clientA.call('message_send', { to_agent_id: 'coord-b', message: 'read me' });
    assert.equal(m1.isError, false);
    const firstRead = await clientB.call('inbox');
    assert.equal(firstRead.data.length, 1);
    assert.equal(firstRead.data[0].text, 'read me');

    const emptyUnread = await clientB.call('inbox');
    assert.deepEqual(emptyUnread.data, []);

    const reread = await clientB.call('inbox', { include_read: true });
    assert.equal(reread.isError, false);
    assert.equal(reread.data.length, 1);
    assert.equal(reread.data[0].id, m1.data.id);
    assert.ok(reread.data[0].read_at);

    // Send a message while hostA is alive, then shut down hostA.
    const whileAlive = await clientB.call('message_send', { to_agent_id: 'coord-a', message: 'queued before exit' });
    assert.equal(whileAlive.isError, false);
    await clientA.close();
    await mgrA.shutdown();

    // list now reports alive: false for dead hostA.
    const listedDead = await clientB.call('list');
    const entryADead = (listedDead.data as Array<Record<string, unknown>>).find((e) => e.id === hostA.data.id)!;
    assert.equal(entryADead.alive, false);

    // message_send to dead named host (by name and by id) is an error and stores nothing.
    const msgCountBefore = Object.keys((await store.load()).messages).length;
    const deadByName = await clientB.call('message_send', { to_agent_id: 'coord-a', message: 'into the void' });
    assert.equal(deadByName.isError, true);
    assert.equal(deadByName.structuredContent?.code, 'HOST_DEAD');

    const deadById = await clientB.call('message_send', { to_agent_id: hostA.data.id, message: 'into the void by id' });
    assert.equal(deadById.isError, true);
    assert.equal(deadById.structuredContent?.code, 'HOST_DEAD');
    assert.equal(Object.keys((await store.load()).messages).length, msgCountBefore);

    // Reattach by same name without session_id.
    mgrA2 = await AgentManager.create(store, undefined);
    clientA2 = await connect(mgrA2);
    const reattached = await clientA2.call('session_register', { name: 'coord-a', provider: 'codex' });
    assert.equal(reattached.isError, false);
    assert.equal(reattached.data.id, hostA.data.id);
    const afterReattachInbox = await clientA2.call('inbox');
    assert.equal(afterReattachInbox.data[0].id, whileAlive.data.id);

    // Reattach from an unnamed connection that already spawned a worker migrates its references.
    await clientA2.close();
    await mgrA2.shutdown();
    mgrMig = await AgentManager.create(store, undefined);
    clientMig = await connect(mgrMig);
    const spawnedBeforeReg = await clientMig.call('spawn', { provider: 'codex', prompt: 'pre-reg', cwd, access: 'read-only' });
    assert.equal(spawnedBeforeReg.isError, false);
    await waitTerminal(mgrMig, spawnedBeforeReg.data.job);
    const migrated = await clientMig.call('session_register', { name: 'coord-a', provider: 'codex' });
    assert.equal(migrated.isError, false);
    assert.equal(migrated.data.id, hostA.data.id);
    assert.equal((await store.load()).agents[spawnedBeforeReg.data.agent].supervisorSessionId, hostA.data.id);
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    await clientMig?.close();
    await mgrMig?.shutdown();
    await clientA2?.close();
    await mgrA2?.shutdown();
    await clientB.close();
    await mgrB.shutdown();
    await clientA.close().catch(() => undefined);
    await mgrA.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('spawn and list show each worker\'s cwd, a host must pass one, and a spawn_many that starts nothing is an error without a team', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentmux-contract-cwd-')));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  await writeFakeCommand(bin, 'codex', fakeCodexScript());
  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const store = new StateStore(join(root, 'state.json'));
  const manager = await AgentManager.create(store, undefined);
  const client = await connect(manager);
  try {
    const missing = await client.call('spawn', { provider: 'codex', prompt: 'review' });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent?.code, 'INVALID_INPUT');
    assert.match(String(missing.structuredContent?.next), /absolute path of the project folder/);
    const relative = await client.call('spawn', { provider: 'codex', prompt: 'review', cwd: 'repo' });
    assert.equal(relative.isError, true);
    assert.equal(relative.structuredContent?.code, 'INVALID_INPUT');
    assert.equal(Object.keys((await store.load()).agents).length, 0);

    const spawned = await client.call('spawn', { provider: 'codex', prompt: 'review', cwd, access: 'read-only' });
    assert.equal(spawned.isError, false);
    assert.equal(spawned.data.cwd, cwd);
    await waitTerminal(manager, spawned.data.job);
    const listed = await client.call('list');
    assert.equal(listed.data.find((w: { id: string }) => w.id === spawned.data.agent).cwd, cwd);

    const many = await client.call('spawn_many', { agents: [
      { provider: 'codex', prompt: 'a', cwd, access: 'read-only' },
      { provider: 'codex', prompt: 'b', cwd, access: 'read-only' },
    ] });
    assert.equal(many.isError, false);
    assert.deepEqual(many.data.jobs.map((j: { cwd: string }) => j.cwd), [cwd, cwd]);
    for (const job of many.data.jobs) await waitTerminal(manager, job.job);

    // Nothing could start: an error with the usual shape and every item's error, and no empty team.
    const teamsBefore = Object.keys((await store.load()).teams);
    const none = await client.call('spawn_many', { agents: [
      { provider: 'codex', prompt: 'a', cwd: join(root, 'missing-a'), access: 'read-only' },
      { provider: 'codex', prompt: 'b', cwd: join(root, 'missing-b'), access: 'read-only' },
    ] });
    assert.equal(none.isError, true);
    assert.deepEqual(none.data, none.structuredContent);
    assert.deepEqual(Object.keys(none.data).sort(), ['code', 'error', 'errors', 'next']);
    assert.match(none.data.error, /No worker was started/);
    assert.equal(none.data.errors.length, 2);
    assert.deepEqual(none.data.errors.map((e: { index: number }) => e.index), [0, 1]);
    for (const e of none.data.errors) assert.deepEqual(Object.keys(e).sort(), ['code', 'error', 'index', 'next']);
    assert.deepEqual(Object.keys((await store.load()).teams), teamsBefore);

    // A batch a host sent without cwd is refused whole, with the code and next step of that refusal.
    const missingCwd = await client.call('spawn_many', { agents: [{ provider: 'codex', prompt: 'a' }, { provider: 'codex', prompt: 'b' }] });
    assert.equal(missingCwd.isError, true);
    assert.equal(missingCwd.structuredContent?.code, 'INVALID_INPUT');
    assert.deepEqual(Object.keys((await store.load()).teams), teamsBefore);
  } finally {
    await client.close();
    await manager.shutdown();
  }
});
