import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { brief, buildServer } from '../src/server.js';
import type { AgentJob } from '../src/types.js';
import type { AgentManager } from '../src/manager.js';

const done: AgentJob = {
  id: 'j_1', agentId: 'a_1', status: 'succeeded', createdAt: '2026-12-07T00:00:00.000Z', provider: 'codex',
  response: 'looks good', nativeSessionId: 'thread-1', ownerPid: 1, ownerInstanceId: 'b_x', ownerMode: 'broker',
} as AgentJob;

test('a finished job is reported as its outcome without runtime plumbing', () => {
  assert.deepEqual(brief(done), { job: 'j_1', agent: 'a_1', provider: 'codex', status: 'succeeded', response: 'looks good', session: 'thread-1' });
  const running = brief({ ...done, status: 'running', response: undefined }, { phase: 'thinking', elapsedMs: 12_400 } as never);
  assert.deepEqual(running, { job: 'j_1', agent: 'a_1', provider: 'codex', status: 'running', activity: 'thinking', elapsed_s: 12 });
});

async function connect(manager: Partial<AgentManager>, clientName = 'test') {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const messages: Array<{ id?: number; result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } }> = [];
  lines.on('line', line => messages.push(JSON.parse(line)));
  const server = serveStdio(() => buildServer({ attachMcp() {}, ...manager } as unknown as AgentManager), { transport: new StdioServerTransport(stdin, stdout) });
  let next = 0;
  async function request(method: string, params: Record<string, unknown>) {
    const id = ++next;
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    let message = messages.find(m => m.id === id);
    while (!message) { await once(lines, 'line'); message = messages.find(m => m.id === id); }
    return message.result!;
  }
  await request('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: clientName, version: '1' }, capabilities: {} });
  stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  return { request, close: async () => { await server.close(); lines.close(); } };
}

test('the tool list stays small', async () => {
  const client = await connect({});
  try {
    const { tools } = await client.request('tools/list', {});
    assert.deepEqual(tools!.map(t => t.name).sort(), ['inbox', 'kill', 'list', 'message_send', 'providers',
      'recover', 'send', 'session_register', 'spawn', 'spawn_many', 'wait', 'workspace']);
    assert.ok(JSON.stringify(tools).length < 8000, 'tool schemas cost ' + JSON.stringify(tools).length + ' characters');
  } finally { await client.close(); }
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
    // Codex sends its thread id with every call: the result is queued into that thread.
    const codex = await client.request('tools/call', { name: 'spawn', arguments: { provider: 'codex', prompt: 'review' }, _meta: { threadId: '01a24fd9-8fdd-78b0-8cf1-6eb639e5313f' } });
    const queued = JSON.parse(codex.content![0].text);
    assert.equal(queued.continuation, 'queue');
    assert.equal(queued.wait_command, undefined);
    assert.equal(waits.length, 0, 'no host blocks in spawn');
  } finally {
    await client.close();
    if (codexPath === undefined) delete process.env.AGENTMUX_CODEX_PATH; else process.env.AGENTMUX_CODEX_PATH = codexPath;
  }
});

test('a host that cannot be woken still gets the result in the spawn call', async () => {
  const waits: number[] = [];
  const client = await connect({
    async spawn() { return { agent: { id: 'a_1', provider: 'codex', model: 'gpt-x' }, job: { ...done, status: 'queued', response: undefined } } as never; },
    async wait(_ids: string[], timeoutMs: number) { waits.push(timeoutMs); return { jobs: [done], progress: [], timedOut: false }; },
  }, 'codex-mcp-client');
  try {
    const result = await client.request('tools/call', { name: 'spawn', arguments: { provider: 'codex', prompt: 'review' } });
    assert.deepEqual(JSON.parse(result.content![0].text), { job: 'j_1', agent: 'a_1', provider: 'codex', status: 'succeeded', response: 'looks good', session: 'thread-1', model: 'gpt-x' });
    assert.equal(waits.length, 1);
    assert.ok(waits[0] <= 45_000 && waits[0] > 44_000, 'the inline wait counts the time spawn took: ' + waits[0]);
  } finally { await client.close(); }
});
