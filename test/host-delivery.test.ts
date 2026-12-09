import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentmuxOnPathIsThisInstall, HostPush, isCodexExec, nodeCommand, waitCommand, windowsPowerShell } from '../src/host-push.js';
import { runWaitCommand } from '../src/wait-cli.js';
import type { AgentManager } from '../src/manager.js';
import type { AgentMessage, AgentmuxState } from '../src/types.js';

const THREAD = '01a24fd9-8fdd-78b0-8cf1-6eb639e5313f';
/** An interactive Codex parent: tests never read real process command lines. */
const TUI = async () => ['"C:\\codex\\codex.exe" -m gpt-5'];

function fakeServer(client = 'codex-mcp-client') {
  return { server: { getClientCapabilities: () => ({}), getClientVersion: () => ({ name: client, version: '1' }), notification: async () => {} } } as never;
}

function receipt(jobId: string, createdAt = new Date(Date.now() + 1000).toISOString()): AgentMessage {
  return { id: 'msg_done_' + jobId, fromAgentId: 'a_1', toAgentId: 'h_1', body: 'codex job ' + jobId + ' succeeded\nall good',
    createdAt, wakeRequested: false, kind: 'job_result', jobId, jobStatus: 'succeeded' } as AgentMessage;
}

test('a Codex host gets each finished job queued into the thread that dispatched it, once', async () => {
  const unread = [receipt('j_1'), receipt('j_2'), receipt('j_other')];
  const acked: string[] = [];
  const manager = {
    async inbox() { return unread.filter(m => !acked.includes(m.id)); },
    async acknowledgeMessages(ids: string[]) { acked.push(...ids); return []; },
  } as unknown as AgentManager;
  const queued: Array<{ thread: string; message: string }> = [];
  const env = { PATH: process.env.PATH, AGENTMUX_CODEX_PATH: process.execPath } as NodeJS.ProcessEnv;
  const delivery = new HostPush(fakeServer(), manager, env, async (_codex, thread, message) => { queued.push({ thread, message }); }, TUI);
  try {
    assert.equal(await delivery.dispatched(['j_1', 'j_2'], { threadId: THREAD }), 'queue');
    await delivery.poll();
    assert.equal(queued.length, 1, 'receipts that finish together go out as one message');
    assert.equal(queued[0].thread, THREAD);
    assert.match(queued[0].message, /job j_1 succeeded[\s\S]*job j_2 succeeded/);
    assert.doesNotMatch(queued[0].message, /j_other/, 'jobs this thread did not dispatch are not queued into it');
    assert.deepEqual(acked.sort(), ['msg_done_j_1', 'msg_done_j_2']);
    await delivery.poll();
    assert.equal(queued.length, 1, 'a delivered receipt is not queued again');
  } finally { delivery.stop(); }
});

test('a failed codex queue leaves the receipt unread and retries a bounded number of times', async () => {
  const manager = {
    async inbox() { return [receipt('j_1')]; },
    async acknowledgeMessages() { throw new Error('must not acknowledge'); },
  } as unknown as AgentManager;
  let attempts = 0;
  const env = { PATH: process.env.PATH, AGENTMUX_CODEX_PATH: process.execPath } as NodeJS.ProcessEnv;
  const delivery = new HostPush(fakeServer(), manager, env, async () => { attempts++; throw new Error('no such command'); }, TUI);
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as never;
  try {
    await delivery.dispatched(['j_1'], { threadId: THREAD });
    for (let i = 0; i < 5; i++) await delivery.poll();
    assert.equal(attempts, 3);
  } finally { delivery.stop(); process.stderr.write = stderr; }
});

test('long receipts are split across queued messages, never cut off', async () => {
  const long = (id: string) => ({ ...receipt(id), body: 'codex job ' + id + ' succeeded\n' + 'x'.repeat(5_000) });
  const unread = [long('j_1'), long('j_2'), long('j_3')];
  const acked: string[] = [];
  const manager = {
    async inbox() { return unread.filter(m => !acked.includes(m.id)); },
    async acknowledgeMessages(ids: string[]) { acked.push(...ids); return []; },
  } as unknown as AgentManager;
  const queued: string[] = [];
  const env = { PATH: process.env.PATH, AGENTMUX_CODEX_PATH: process.execPath } as NodeJS.ProcessEnv;
  const delivery = new HostPush(fakeServer(), manager, env, async (_codex, _thread, message) => { queued.push(message); }, TUI);
  try {
    await delivery.dispatched(['j_1', 'j_2', 'j_3'], { threadId: THREAD });
    await delivery.poll();
    assert.ok(queued.length >= 2, 'the batch is split: ' + queued.length);
    assert.ok(queued.every(m => m.length <= 12_000));
    for (const id of ['j_1', 'j_2', 'j_3']) assert.ok(queued.some(m => m.includes('job ' + id + ' succeeded')), id + ' was delivered');
    assert.deepEqual(acked.sort(), ['msg_done_j_1', 'msg_done_j_2', 'msg_done_j_3']);
  } finally { delivery.stop(); }
});

test('a Codex host without a codex executable falls back to waiting', async () => {
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as never;
  try {
    const delivery = new HostPush(fakeServer(), {} as AgentManager, { PATH: '' });
    assert.equal(await delivery.dispatched(['j_1'], { threadId: THREAD }), 'wait');
  } finally { process.stderr.write = stderr; }
});

test('the wait command names a non-default state file and only well-formed job ids', () => {
  assert.doesNotMatch(waitCommand(['j_1'], {}), /--state/);
  assert.match(waitCommand(['j_1'], { AGENTMUX_HOME: 'D:/amx' }), /wait --state "D:\/amx\/state\.json" j_1$/);
  assert.match(waitCommand(['j_1', 'j_2; rm -rf /'], { AGENTMUX_STATE_PATH: 'D:/s.json' }), /wait --state "D:\/s\.json" j_1$/);
});

test('managed workers, Codex builds without a thread id and unknown clients block in wait; Claude Code and AGY run the wait command', () => {
  const manager = {} as AgentManager;
  assert.equal(new HostPush(fakeServer(), manager, { AGENTMUX_AGENT_ID: 'a_1' }).continuation({ threadId: THREAD }), 'wait');
  assert.equal(new HostPush(fakeServer(), manager, {}).continuation({}), 'wait');
  assert.equal(new HostPush(fakeServer(), manager, { AGENTMUX_CODEX_QUEUE: '0' }).continuation({ threadId: THREAD }), 'wait');
  assert.equal(new HostPush(fakeServer('claude-code'), manager, {}).continuation({}), 'background');
  assert.equal(new HostPush(fakeServer('antigravity-client'), manager, {}).continuation(undefined), 'background');
  assert.equal(new HostPush(fakeServer('some-editor'), manager, {}).continuation({}), 'wait', 'a client not known to wake on a background command waits');
  // Channel push is gone: the old opt-in variable changes nothing.
  assert.equal(new HostPush(fakeServer('claude-code'), manager, { AGENTMUX_CLAUDE_CHANNEL: '1' }).continuation({}), 'background');
});

test('a queued receipt is one JSON string: code survives, and only a cut one carries a note', async () => {
  const code = { ...receipt('j_1'), body: 'codex job j_1 succeeded\nfunction f(): Promise<T> { return x; }' };
  const long = { ...receipt('j_2'), body: 'codex job j_2 succeeded\n' + 'y'.repeat(7_000) };
  const unread = [code, long];
  const acked: string[] = [];
  const manager = {
    async inbox() { return unread.filter(m => !acked.includes(m.id)); },
    async acknowledgeMessages(ids: string[]) { acked.push(...ids); return []; },
  } as unknown as AgentManager;
  const queued: string[] = [];
  const env = { PATH: process.env.PATH, AGENTMUX_CODEX_PATH: process.execPath } as NodeJS.ProcessEnv;
  const delivery = new HostPush(fakeServer(), manager, env, async (_codex, _thread, message) => { queued.push(message); }, TUI);
  try {
    await delivery.dispatched(['j_1', 'j_2'], { threadId: THREAD });
    await delivery.poll();
    const all = queued.join('\n\n');
    assert.ok(all.includes(JSON.stringify(code.body)), 'the receipt is quoted as JSON, with < and > kept');
    assert.match(all, /"codex job j_2 succeeded\\ny+" \[first \d+ of 7024 characters; the full text: wait\(job_ids=\["j_2"\], timeout_ms=0\)\]/);
    assert.equal((all.match(/\[first /g) ?? []).length, 1, 'a receipt that fits has no note');
  } finally { delivery.stop(); }
});

test('codex exec waits: a non-interactive run ends before a queued message could start a turn', async () => {
  const env = { PATH: process.env.PATH, AGENTMUX_CODEX_PATH: process.execPath } as NodeJS.ProcessEnv;
  const exec = async () => ['C:\\WINDOWS\\system32\\cmd.exe /d /s /c agentmux mcp', '"C:\\codex\\codex.exe" exec --json "fix the bug"', 'pwsh.exe'];
  const delivery = new HostPush(fakeServer(), {} as AgentManager, env, async () => {}, exec);
  try { assert.equal(await delivery.dispatched(['j_1'], { threadId: THREAD }), 'wait'); } finally { delivery.stop(); }
  const unreadable = new HostPush(fakeServer(), {} as AgentManager, env, async () => {}, async () => { throw new Error('denied'); });
  try { assert.equal(await unreadable.dispatched(['j_1'], { threadId: THREAD }), 'queue', 'an unreadable parent keeps the queue'); } finally { unreadable.stop(); }
});

test('the ancestor lookup finds Windows PowerShell without PATH', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  // A host may start the server with a PATH that leaves PowerShell out; codex exec was then taken for a queue host.
  assert.ok(existsSync(windowsPowerShell()), windowsPowerShell());
  assert.ok(windowsPowerShell({ SystemRoot: 'D:/Win' }).startsWith(join('D:/Win', 'System32')));
});

test('isCodexExec reads the subcommand, not words in a prompt', () => {
  assert.equal(isCodexExec('"C:\\Program Files\\codex\\codex.exe" exec "fix it"'), true);
  assert.equal(isCodexExec('codex -m gpt-5 -c x=1 e "fix it"'), true);
  assert.equal(isCodexExec('node /usr/lib/node_modules/@openai/codex/bin/codex.js exec hi'), true);
  assert.equal(isCodexExec('/opt/codex/codex-x86_64-unknown-linux-musl --sandbox read-only exec hi'), true);
  assert.equal(isCodexExec('codex "fix the exec bug"'), false);
  assert.equal(isCodexExec('codex -m exec'), false, 'an option value is not the subcommand');
  assert.equal(isCodexExec('codex resume --last'), false);
  assert.equal(isCodexExec('codex'), false);
  assert.equal(isCodexExec('node agentmux exec'), false);
});

function memoryStore(state: Partial<AgentmuxState>) {
  const full = { jobs: {}, agents: {}, messages: {}, ...state } as AgentmuxState;
  return { state: full, store: { async load() { return structuredClone(full); }, async transaction<T>(fn: (s: AgentmuxState) => T) { return fn(full); } } as never };
}

const job = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, agentId: 'a_1', status, createdAt: '2026-12-07T00:00:00.000Z', provider: 'codex', ...extra });

test('agentmux wait blocks until the jobs finish, prints their results and marks the receipts delivered', async () => {
  const { state, store } = memoryStore({
    jobs: { j_1: job('j_1', 'running') } as never,
    agents: { a_1: { id: 'a_1', provider: 'codex', status: 'running' } } as never,
    messages: {} as never,
  });
  const lines: string[] = [];
  const waiting = runWaitCommand(['j_1', '--host', 'h_1'], line => lines.push(line), { store, pollMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(lines.length, 0, 'nothing is printed while the job runs');
  state.jobs.j_1 = job('j_1', 'succeeded', { response: 'the answer is 42' }) as never;
  state.messages.msg_done_j_1 = receipt('j_1');
  assert.equal(await waiting, 0);
  assert.match(lines[0], /finished/);
  assert.equal(JSON.parse(lines[1]).response, 'the answer is 42');
  assert.ok(state.messages.msg_done_j_1.readAt, 'the inbox does not deliver the same result again');
});

test('agentmux wait marks only receipts addressed to the --host it is given', async () => {
  const { state, store } = memoryStore({
    jobs: { j_1: job('j_1', 'succeeded', { response: 'done' }) } as never,
    agents: { a_1: { id: 'a_1', provider: 'codex', status: 'idle' } } as never,
    messages: { msg_done_j_1: receipt('j_1') } as never,
  });
  const lines: string[] = [];
  // A person (or another session) looking at someone else's job: shown, not taken.
  assert.equal(await runWaitCommand(['j_1'], line => lines.push(line), { store }), 0);
  assert.equal(JSON.parse(lines[1]).response, 'done');
  assert.equal(state.messages.msg_done_j_1.readAt, undefined, 'without --host nothing is marked read');
  assert.equal(await runWaitCommand(['j_1', '--host', 'h_other'], line => lines.push(line), { store }), 0);
  assert.equal(state.messages.msg_done_j_1.readAt, undefined, 'another host does not take this host\'s receipt');
  assert.equal(await runWaitCommand(['j_1', '--host', 'h_1'], line => lines.push(line), { store }), 0);
  assert.ok(state.messages.msg_done_j_1.readAt);
});

test('agentmux wait that times out says what still runs, prints the command to run again and exits 1', async () => {
  const { state, store } = memoryStore({
    jobs: { j_1: job('j_1', 'succeeded', { response: 'first' }), j_2: job('j_2', 'running') } as never,
    agents: { a_1: { id: 'a_1', provider: 'codex', status: 'running' } } as never,
    messages: { msg_done_j_1: receipt('j_1') } as never,
  });
  const lines: string[] = [];
  const code = await runWaitCommand(['j_1', 'j_2', '--host', 'h_1', '--state', 'D:/s.json', '--timeout', '30ms'], line => lines.push(line), { store, pollMs: 10 });
  assert.equal(code, 1);
  assert.match(lines[0], /timed out; still running: j_2\. Nothing was canceled\.[\s\S]* wait --host h_1 --state "D:\/s\.json" j_2$/);
  assert.ok(state.messages.msg_done_j_1.readAt, 'the result it printed is delivered');
});

test('agentmux wait --any returns as each job ends with the command that waits for the rest', async () => {
  const { state, store } = memoryStore({
    jobs: { j_1: job('j_1', 'succeeded', { response: 'first' }), j_2: job('j_2', 'running') } as never,
    agents: { a_1: { id: 'a_1', provider: 'codex', status: 'running' } } as never,
    messages: { msg_done_j_1: receipt('j_1') } as never,
  });
  const lines: string[] = [];
  assert.equal(await runWaitCommand(['--any', 'j_1', 'j_2', '--host', 'h_1', '--state', 'D:/s.json'], line => lines.push(line), { store, pollMs: 10 }), 0);
  assert.match(lines[0], /1 of 2 jobs finished[\s\S]*Still running: j_2[\s\S]* wait --any --host h_1 --state "D:\/s\.json" j_2$/);
  assert.equal(JSON.parse(lines[1]).response, 'first');
  assert.equal(lines.length, 2, 'a running job is not printed as a result');
  assert.ok(state.messages.msg_done_j_1.readAt);
});

test('the wait command starts with agentmux only when the first agentmux on PATH is this install', () => {
  const root = 'C:\\npm\\node_modules\\@jiho.ko\\agentmux';
  const files = new Set(['C:\\other\\agentmux.cmd', 'C:\\npm\\agentmux.cmd']);
  const probe = (path: string, platform: NodeJS.Platform = 'win32') =>
    agentmuxOnPathIsThisInstall({ path, platform, root, exists: (f) => files.has(f), realpath: (f) => f });
  assert.equal(probe('C:\\npm;C:\\other'), true, 'this install\'s shim comes first');
  assert.equal(probe('C:\\other;C:\\npm'), false, 'another agentmux comes first: it may be another version');
  assert.equal(probe('C:\\nothing'), false);
  // Elsewhere npm links bin/agentmux to the package's dist/index.js.
  const links: Record<string, string> = { '/usr/local/bin/agentmux': '/usr/local/lib/node_modules/@jiho.ko/agentmux/dist/index.js' };
  assert.equal(agentmuxOnPathIsThisInstall({ path: '/usr/bin:/usr/local/bin', platform: 'linux', root: '/usr/local/lib/node_modules/@jiho.ko/agentmux',
    exists: (f) => f in links, realpath: (f) => links[f] ?? f }), true);
  assert.equal(waitCommand(['j_1'], {}, { host: 'h_1' }, () => true), 'agentmux wait --host h_1 j_1');
  assert.match(waitCommand(['j_1'], {}, { host: 'h_1; rm' }, () => false), / wait j_1$/, 'only a well-formed host id is passed');
});

test('the wait command runs the node that runs AgentMux when the host shell has none on PATH', () => {
  assert.match(waitCommand(['j_1', 'j_2'], {}, { any: true }), / wait --any j_1 j_2$/);
  assert.equal(nodeCommand({ PATH: dirname(process.execPath) }), 'node');
  // Without node on PATH: the running node, unquoted so PowerShell runs it as a command (8.3 form on Windows).
  const fallback = nodeCommand({ PATH: '' });
  assert.notEqual(fallback, 'node');
  if (!fallback.startsWith('"')) assert.doesNotMatch(fallback, /\s/);
});

test('agentmux wait rejects unknown jobs and needs at least one', async () => {
  const { store } = memoryStore({});
  const lines: string[] = [];
  assert.equal(await runWaitCommand([], line => lines.push(line), { store }), 2);
  assert.equal(await runWaitCommand(['j_nope', '--timeout-s', '5'], line => lines.push(line), { store }), 1);
  assert.match(lines.at(-1)!, /unknown job j_nope\./);
});
