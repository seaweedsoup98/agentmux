import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { INSTRUCTIONS, WORKER_INSTRUCTIONS, brief, buildServer } from '../src/server.js';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { settingsPath, updateSettings } from '../src/worker-mcp.js';
import type { AgentJob } from '../src/types.js';

const done: AgentJob = {
  id: 'j_1', agentId: 'a_1', status: 'succeeded', createdAt: '2026-12-07T00:00:00.000Z', provider: 'codex',
  response: 'looks good', nativeSessionId: 'thread-1', ownerPid: 1, ownerInstanceId: 'b_x', ownerMode: 'broker',
} as AgentJob;

test('a finished job is reported as its outcome without runtime plumbing', () => {
  assert.deepEqual(brief(done), { job: 'j_1', agent: 'a_1', provider: 'codex', status: 'succeeded', response: 'looks good', session: 'thread-1' });
  const running = brief({ ...done, status: 'running', response: undefined }, { phase: 'thinking', elapsedMs: 12_400 } as never);
  assert.deepEqual(running, { job: 'j_1', agent: 'a_1', provider: 'codex', status: 'running', activity: 'thinking', elapsed_s: 12 });
});

async function connect(manager: Partial<AgentManager>, clientName = 'test', revision: '2025-11-25' | '2026-07-28' = '2025-11-25', clientVersion?: string) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const messages: Array<{ id?: number; result?: { tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>; content?: Array<{ text: string }>; isError?: boolean } }> = [];
  lines.on('line', line => messages.push(JSON.parse(line)));
  const resolved = typeof (manager as AgentManager).attachMcp === 'function'
    ? (manager as AgentManager)
    : ({ attachMcp() {}, async recordDelivery() {}, ...manager } as unknown as AgentManager);
  const server = serveStdio(() => buildServer(resolved), { transport: new StdioServerTransport(stdin, stdout) });
  let next = 0;
  async function request(method: string, params: Record<string, unknown>) {
    const id = ++next;
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    let message = messages.find(m => m.id === id);
    while (!message) { await once(lines, 'line'); message = messages.find(m => m.id === id); }
    return message.result!;
  }
  const close = async () => { await server.close(); lines.close(); };
  if (revision === '2026-07-28') {
    // What Claude Code 2.1.337 sends (recorded on the wire): no initialize; every request names
    // the client in its _meta envelope, starting with server/discover.
    const envelope = {
      'io.modelcontextprotocol/protocolVersion': revision,
      'io.modelcontextprotocol/clientInfo': { name: clientName, title: 'Claude Code', version: clientVersion ?? '2.1.337' },
      'io.modelcontextprotocol/clientCapabilities': { roots: { listChanged: true }, elicitation: { form: {}, url: {} } },
    };
    const modern = (method: string, params: Record<string, unknown>) =>
      request(method, { ...params, _meta: { ...envelope, ...(params._meta as object | undefined) } });
    await modern('server/discover', {});
    return { request: modern, close, instructions: undefined as string | undefined };
  }
  const init = await request('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: clientName, version: clientVersion ?? '1' }, capabilities: {} }) as { instructions?: string };
  stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  return { request, close, instructions: init.instructions };
}

test('the tool list stays small and annotates read-only host tools', async () => {
  const client = await connect({});
  try {
    const { tools } = await client.request('tools/list', {});
    assert.deepEqual(tools!.map(t => t.name).sort(), ['cancel', 'inbox', 'kill', 'list', 'message_send', 'providers',
      'recover', 'send', 'session_register', 'spawn', 'spawn_many', 'wait', 'workspace']);
    const readOnlyTools = tools!.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name).sort();
    assert.deepEqual(readOnlyTools, ['inbox', 'list', 'providers', 'wait']);
    assert.ok(JSON.stringify(tools).length < 8000, 'tool schemas cost ' + JSON.stringify(tools).length + ' characters');
    assert.ok(!JSON.stringify(tools).includes('"$schema"'), 'no tool repeats the $schema line');
    // Codex cuts a plugin server's instructions at 1,000 bytes: everything a host is told must fit.
    assert.ok(client.instructions, 'the server gives a host instructions');
    assert.ok(Buffer.byteLength(client.instructions!) < 1000, 'host instructions cost ' + Buffer.byteLength(client.instructions!) + ' bytes');
  } finally { await client.close(); }
});

test('worker server exposes only message_send and inbox by default, and spawn tools when workerSpawn is on', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-worker-tools-'));
  const statePath = join(root, 'state.json');
  const store = new StateStore(statePath);
  const now = new Date().toISOString();
  await store.transaction((s) => {
    s.agents.a_w1 = {
      id: 'a_w1',
      provider: 'claude',
      cwd: root,
      access: 'read-only',
      status: 'running',
      createdAt: now,
      updatedAt: now,
    };
  });

  const workerDefault = await AgentManager.create(store, 'a_w1');
  const defaultClient = await connect(workerDefault);
  let workerEnabled: AgentManager | undefined;
  let enabledClient: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    const defaultList = await defaultClient.request('tools/list', {});
    assert.deepEqual(defaultList.tools!.map(t => t.name).sort(), ['inbox', 'message_send']);
    // A worker's final answer is its result: it is not told to mail it to the parent as well.
    assert.equal(defaultClient.instructions, WORKER_INSTRUCTIONS);
    assert.match(WORKER_INSTRUCTIONS, /reaches the agent that started you by itself/);
    assert.doesNotMatch(WORKER_INSTRUCTIONS, /report back/);
    assert.deepEqual(
      defaultList.tools!.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name).sort(),
      ['inbox', 'message_send'],
    );

    await updateSettings(settingsPath(statePath), (s) => { s.workerSpawn = true; });
    workerEnabled = await AgentManager.create(store, 'a_w1');
    enabledClient = await connect(workerEnabled);
    const enabledList = await enabledClient.request('tools/list', {});
    assert.deepEqual(enabledList.tools!.map(t => t.name).sort(), ['cancel', 'inbox', 'kill', 'list', 'message_send', 'providers',
      'recover', 'send', 'spawn', 'spawn_many', 'wait', 'workspace']);
    assert.deepEqual(
      enabledList.tools!.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name).sort(),
      ['inbox', 'list', 'message_send', 'providers', 'wait'],
    );
    assert.ok(JSON.stringify(enabledList.tools).length < 8000, 'worker tool schemas cost ' + JSON.stringify(enabledList.tools).length + ' characters');
    // A worker that may spawn is still a worker, and its children default to its own folder.
    assert.equal(enabledClient.instructions, WORKER_INSTRUCTIONS + ' ' + INSTRUCTIONS);
    const workerSpawn = (enabledList.tools as unknown as Array<{ name: string; inputSchema: { required?: string[] } }>).find(t => t.name === 'spawn')!;
    assert.ok(!workerSpawn.inputSchema.required?.includes('cwd'));
  } finally {
    await enabledClient?.close();
    await workerEnabled?.shutdown();
    await defaultClient.close();
    await workerDefault.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('spawn returns at once with the way the result will reach the host', async () => {
  const waits: number[] = [];
  // Queueing needs a codex executable; the test must not depend on one being installed.
  const codexPath = process.env.AGENTMUX_CODEX_PATH;
  process.env.AGENTMUX_CODEX_PATH = process.execPath;
  const client = await connect({
    async spawn() { return { agent: { id: 'a_1', provider: 'codex', model: 'gpt-x' }, job: { ...done, status: 'queued', response: undefined } } as never; },
    async wait(_ids: string[], timeoutMs: number) { waits.push(timeoutMs); return { jobs: [done], progress: [], timedOut: false }; },
    async inbox() { return []; },
  }, 'claude-code');
  try {
    // A host that runs background commands (Claude Code, AGY) is woken by the wait command.
    const result = await client.request('tools/call', { name: 'spawn', arguments: { provider: 'codex', prompt: 'review' } });
    assert.notEqual(result.isError, true);
    const body = JSON.parse(result.content![0].text);
    assert.equal(body.status, 'queued');
    assert.equal(body.continuation, 'background');
    assert.match(body.wait_command, /^(node|npx tsx) ".+index\.(js|ts)" wait (--state "[^"]+" )?j_1$/); // --state when the state file is not the default one
    // A Codex thread id never enables worker pushes.
    const codex = await client.request('tools/call', { name: 'spawn', arguments: { provider: 'codex', prompt: 'review' }, _meta: { threadId: '01a24fd9-8fdd-78b0-8cf1-6eb639e5313f' } });
    const dispatched = JSON.parse(codex.content![0].text);
    assert.equal(dispatched.continuation, 'wait');
    assert.equal(dispatched.hint, undefined);
    assert.equal(dispatched.wait_command, undefined);
    assert.equal(waits.length, 0, 'no host blocks in spawn');
  } finally {
    await client.close();
    if (codexPath === undefined) delete process.env.AGENTMUX_CODEX_PATH; else process.env.AGENTMUX_CODEX_PATH = codexPath;
  }
});

test('a client on protocol revision 2026-07-28 is recognized from each request', async () => {
  const waits: number[] = [];
  const channel = process.env.AGENTMUX_CLAUDE_CHANNEL;
  // Opted into channel push in 0.6.0: Claude Code does not register a channel server on this
  // revision, so a push would be dropped; the background wait command must win.
  process.env.AGENTMUX_CLAUDE_CHANNEL = '1';
  const client = await connect({
    async spawn() { return { agent: { id: 'a_1', provider: 'codex', model: 'gpt-x' }, job: { ...done, status: 'queued', response: undefined } } as never; },
    async wait(_ids: string[], timeoutMs: number) { waits.push(timeoutMs); return { jobs: [done], progress: [], timedOut: false }; },
    async inbox() { return []; },
  }, 'claude-code', '2026-07-28');
  try {
    const result = await client.request('tools/call', { name: 'spawn', arguments: { provider: 'codex', prompt: 'review' } });
    assert.notEqual(result.isError, true);
    const body = JSON.parse(result.content![0].text);
    assert.equal(body.continuation, 'background');
    assert.match(body.wait_command, / wait (--state "[^"]+" )?j_1$/);
    assert.equal(waits.length, 0, 'the host is not held for 45 seconds');
  } finally {
    await client.close();
    if (channel === undefined) delete process.env.AGENTMUX_CLAUDE_CHANNEL; else process.env.AGENTMUX_CLAUDE_CHANNEL = channel;
  }
});

test('a host that cannot be woken gets the job at once and calls wait itself', async () => {
  const waits: number[] = [];
  const client = await connect({
    async spawn() { return { agent: { id: 'a_1', provider: 'codex', model: 'gpt-x' }, job: { ...done, status: 'queued', response: undefined } } as never; },
    async wait(_ids: string[], timeoutMs: number) { waits.push(timeoutMs); return { jobs: [done], progress: [], timedOut: false }; },
  }, 'codex-mcp-client');
  try {
    const result = await client.request('tools/call', { name: 'spawn', arguments: { provider: 'codex', prompt: 'review' } });
    assert.deepEqual(JSON.parse(result.content![0].text), { job: 'j_1', agent: 'a_1', provider: 'codex', status: 'queued', model: 'gpt-x', continuation: 'wait' });
    assert.equal(waits.length, 0, 'spawn does not hold the host');
  } finally { await client.close(); }
});

test('a woken worker\'s job comes back with a continuation, and no channel is offered', async () => {
  const client = await connect({
    async messageSend() {
      return { message: { id: 'msg_1' }, wakeJob: { ...done, status: 'queued', response: undefined, replyToId: 'h_1' } } as never;
    },
    async inbox() { return []; },
  }, 'claude-code', '2026-07-28');
  try {
    const sent = JSON.parse((await client.request('tools/call', { name: 'message_send', arguments: { to_agent_id: 'reviewer', message: 'also check b.ts', wake: true } })).content![0].text);
    assert.equal(sent.wake_job, 'j_1');
    assert.equal(sent.continuation, 'background');
    assert.match(sent.wait_command, / wait --host h_1 (--state "[^"]+" )?j_1$/);
    const discovered = await client.request('server/discover', {}) as { capabilities?: { experimental?: Record<string, unknown> } };
    assert.equal(discovered.capabilities?.experimental?.['claude/channel'], undefined);
  } finally { await client.close(); }
});

test('the wait tool returns a worker\'s message next to the jobs, in the shape inbox items have', async () => {
  const running = { ...done, status: 'running', response: undefined } as AgentJob;
  const sent = { id: 'msg_1', fromAgentId: 'a_1', toAgentId: 'h_1', body: 'Which branch?', createdAt: '2026-12-07T00:00:01.000Z', readAt: '2026-12-07T00:00:02.000Z', wakeRequested: false };
  let withMessage = true;
  const client = await connect({
    async wait() { return { jobs: [running], progress: [], timedOut: false, ...(withMessage ? { messages: [sent] } : {}) } as never; },
    async inbox() { return [sent] as never; },
  });
  try {
    const early = JSON.parse((await client.request('tools/call', { name: 'wait', arguments: { job_ids: ['j_1'] } })).content![0].text);
    assert.equal(early.jobs[0].status, 'running');
    assert.deepEqual(early.messages, [{ id: 'msg_1', from: 'a_1', text: 'Which branch?', at: '2026-12-07T00:00:01.000Z', read_at: '2026-12-07T00:00:02.000Z' }]);
    const inbox = JSON.parse((await client.request('tools/call', { name: 'inbox', arguments: {} })).content![0].text);
    assert.deepEqual(early.messages, inbox, 'the same shape as the inbox tool');
    withMessage = false;
    const plain = JSON.parse((await client.request('tools/call', { name: 'wait', arguments: { job_ids: ['j_1'] } })).content![0].text);
    assert.equal('messages' in plain, false, 'no messages, no key');
  } finally { await client.close(); }
});

test('wait blocks 120 s on Codex 0.141+, whose tool calls run 300 s, and 45 s (at most 60 s) elsewhere', async () => {
  const blocks = async (clientName: string, version: string, revision: '2025-11-25' | '2026-07-28', args: Record<string, unknown> = {}) => {
    const waits: number[] = [];
    const client = await connect({
      async wait(_ids: string[], timeoutMs: number) { waits.push(timeoutMs); return { jobs: [done], progress: [], timedOut: false }; },
    }, clientName, revision, version);
    try {
      const result = await client.request('tools/call', { name: 'wait', arguments: { job_ids: ['j_1'], ...args } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
    } finally { await client.close(); }
    return waits[0];
  };
  assert.equal(await blocks('codex-mcp-client', '0.177.4', '2025-11-25'), 120_000);
  assert.equal(await blocks('codex-mcp-client', '0.179.0-alpha.5.1', '2026-07-28'), 120_000, 'the desktop app\'s build, named in the request envelope');
  assert.equal(await blocks('codex-mcp-client', '0.177.4', '2025-11-25', { timeout_ms: 90_000 }), 90_000);
  assert.equal(await blocks('codex-mcp-client', '0.140.0', '2025-11-25'), 45_000, 'Codex before 0.141 cuts a tool call at 120 s');
  assert.equal(await blocks('codex-mcp-client', '0.140.0', '2025-11-25', { timeout_ms: 90_000 }), 60_000);
  assert.equal(await blocks('claude-code', '2.1.337', '2026-07-28', { timeout_ms: 120_000 }), 60_000);
  assert.equal(await blocks('test', '1', '2025-11-25', { timeout_ms: 0 }), 0, '0 still reads the state now');
});

test('workspace tool forwards diff files and apply conflict mode, and list hides cleaned worktrees', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const client = await connect({
    async workspaceDiff(agentId: string, options?: { files?: string[] }) {
      calls.push({ method: 'diff', args: [agentId, options] });
      return { changed: true, files: [], totalAdded: 0, totalRemoved: 0, patchBytes: 0, patch: '' } as never;
    },
    async workspaceApply(agentId: string, options?: { conflicts?: 'abort' | 'markers' }) {
      calls.push({ method: 'apply', args: [agentId, options] });
      return { applied: true, conflicts: [], patchBytes: 0, baseCommit: 'abc' } as never;
    },
    async listSessions() {
      return [
        { id: 'a_active', provider: 'codex', status: 'idle', kind: 'managed', worktreePath: '/wt/active' },
        { id: 'a_cleaned', provider: 'codex', status: 'stopped', kind: 'managed', worktreePath: '/wt/cleaned', worktreeCleanedAt: '2026-12-08T00:00:00.000Z' },
      ] as never;
    },
  });
  try {
    await client.request('tools/call', { name: 'workspace', arguments: { action: 'diff', agent_id: 'a_1', files: ['src/a.ts'] } });
    await client.request('tools/call', { name: 'workspace', arguments: { action: 'apply', agent_id: 'a_1', conflicts: 'markers' } });
    const listed = await client.request('tools/call', { name: 'list', arguments: {} });
    assert.deepEqual(calls, [
      { method: 'diff', args: ['a_1', { files: ['src/a.ts'] }] },
      { method: 'apply', args: ['a_1', { conflicts: 'markers' }] },
    ]);
    assert.deepEqual(JSON.parse(listed.content![0].text), [
      { id: 'a_active', provider: 'codex', status: 'idle', worktree: '/wt/active' },
      { id: 'a_cleaned', provider: 'codex', status: 'stopped' },
    ]);
  } finally { await client.close(); }
});
