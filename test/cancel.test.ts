import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseCatalog } from '../src/acp/catalog.js';
import { CATALOG_VERSION } from '../src/agent-upkeep.js';
import { registryPath, updateRegistry, type RegisteredAgent } from '../src/agents.js';
import { BrokerExecutionController } from '../src/broker-client.js';
import { BROKER_PROTOCOL, agentmuxVersion } from '../src/broker-protocol.js';
import { CANCEL_COMMAND } from '../src/cli/cancel.js';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { ToolError, type ToolErrorCode } from '../src/tool-error.js';
import { isPendingJob } from '../src/types.js';
import { writeFakeCommand, writeProtocolCommand } from './helpers.js';

const ACP_AGENT = fileURLToPath(new URL('./fixtures/acp-runtime-agent.mjs', import.meta.url));
const APP_SERVER = fileURLToPath(new URL('./fixtures/fake-codex-app-server.cjs', import.meta.url));

/** A Claude CLI: a prompt with SLOW writes part of an answer and never finishes; FAIL exits before a session. */
const CLAUDE = (log: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: --print --output-format --input-format --permission-mode --resume'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8').replace(/^\\[AgentMux: you are a worker\\.[^\\]]*\\]\\n\\n/, '');
const at = args.indexOf('--resume');
const id = at >= 0 ? args[at + 1] : 'claude-' + process.env.AGENTMUX_AGENT_ID;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt, id, pid: process.pid }) + '\\n');
if (prompt.includes('FAIL')) { console.error('boom'); process.exit(1); }
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));
if (prompt.includes('SLOW')) {
  console.log(JSON.stringify({ type: 'assistant', session_id: id, message: { content: [{ type: 'text', text: prompt.includes('LONG') ? 'L'.repeat(5000) + ' tail of the long answer' : 'half of the answer' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }));
  setTimeout(() => {}, 120000);
} else {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: 'done' }));
}
`;

/** Health probes of the Codex CLI; the turns run over the fake app-server. */
const CODEX_PROBES = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 1.0.0'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }
process.exit(0);
`;

interface Fixture { root: string; bin: string; cwd: string; log: string; store: StateStore; manager: AgentManager }

async function fixture(run: (x: Fixture) => Promise<void>, agents: Partial<Record<'antigravity' | 'codex', Partial<RegisteredAgent>>> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-cancel-'));
  const bin = join(root, 'bin'), cwd = join(root, 'repo'), log = join(root, 'calls.jsonl');
  await mkdir(bin); await mkdir(cwd); await writeFile(log, '');
  await writeFakeCommand(bin, 'claude', CLAUDE(log));
  const statePath = join(root, 'state.json');
  if (Object.keys(agents).length) {
    await updateRegistry(registryPath(statePath), (registry) => {
      const now = new Date().toISOString();
      for (const [kind, entry] of Object.entries(agents)) {
        registry.agents[kind as 'codex'] = { id: kind, kind, enabled: true, defaults: {}, catalogVersion: CATALOG_VERSION,
          registeredAt: now, updatedAt: now, ...entry } as RegisteredAgent;
      }
      registry.roleDefaults = { reviewer: { thoughtLevel: 'high' } };
    });
  }
  const old = { ...process.env };
  // Only the fakes, node, and the Windows system folder that holds taskkill: never a real provider CLI.
  process.env.PATH = [bin, dirname(process.execPath), ...(process.env.SystemRoot ? [join(process.env.SystemRoot, 'System32')] : [])].join(delimiter);
  for (const key of ['AGENTMUX_CODEX_PATH', 'AGENTMUX_CLAUDE_PATH', 'AGENTMUX_AGY_PATH', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete process.env[key];
  const store = new StateStore(statePath);
  const manager = await AgentManager.create(store);
  try { await run({ root, bin, cwd, log, store, manager }); }
  finally {
    for (const agent of await manager.list().catch(() => [])) await manager.kill(agent.id).catch(() => undefined);
    await manager.shutdown().catch(() => undefined);
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  }
}

async function until(predicate: () => Promise<boolean>, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Condition timed out');
    await delay(50);
  }
}

async function terminal(x: Fixture, jobId: string) {
  const waited = await x.manager.wait([jobId], 20_000);
  assert.equal(waited.timedOut, false);
  return waited.jobs[0];
}

async function calls(x: Fixture): Promise<{ args: string[]; prompt: string; id: string; pid: number }[]> {
  return (await readFile(x.log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** Rejects with a ToolError of this code; returns it for further checks. */
async function toolError(promise: Promise<unknown>, code: ToolErrorCode): Promise<ToolError> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof ToolError, 'expected a ToolError, got ' + String(error));
    assert.equal(error.code, code, error.message);
    return error;
  }
  throw new Error('expected ' + code);
}

const writing = (x: Fixture, jobId: string) => until(async () => Boolean((await x.manager.result(jobId)).checkpoint?.partialResponse));

test('CLI: cancel ends the turn, the worker stays, and the next send resumes its session with the unfinished answer', async () => {
  await fixture(async (x) => {
    const { agent, job } = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW task', access: 'read-only', name: 'writer' });
    await writing(x, job.id);
    const canceled = await x.manager.cancel('writer');
    assert.equal(canceled.ended, true);
    assert.equal(canceled.job.id, job.id);
    assert.equal(canceled.job.status, 'canceled');
    assert.equal(canceled.job.response, 'half of the answer');
    const worker = (await x.manager.status(agent.id)).agent;
    assert.equal(worker.status, 'idle');
    assert.equal(worker.nativeSessionId, 'claude-' + agent.id);
    await toolError(x.manager.cancel('writer'), 'NOT_RUNNING');
    await toolError(x.manager.cancel(job.id), 'NOT_RUNNING');

    const next = await x.manager.send('writer', 'continue please');
    const done = await terminal(x, next.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.nativeSessionId, worker.nativeSessionId);
    const resumed = (await calls(x)).at(-1)!;
    assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], worker.nativeSessionId);
    // The session kept the canceled request but not its answer: the next turn carries it.
    assert.match(resumed.prompt, /^\[AgentMux: your previous turn was canceled before it finished\./);
    assert.match(resumed.prompt, /half of the answer/);
    assert.ok(resumed.prompt.endsWith('\n\ncontinue please'));
    // Only the turn right after the canceled one.
    const third = await x.manager.send('writer', 'one more');
    assert.equal((await terminal(x, third.id)).status, 'succeeded');
    assert.equal((await calls(x)).at(-1)!.prompt, 'one more');
  });
});

test('CLI: the next turn gets the whole unfinished answer of a canceled turn, which the state keeps only the head of', async () => {
  await fixture(async (x) => {
    const { job } = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW LONG task', access: 'read-only', name: 'long' });
    await writing(x, job.id);
    const whole = 'L'.repeat(5000) + ' tail of the long answer';
    const canceled = await x.manager.cancel('long');
    assert.equal(canceled.job.response, whole, 'cancel returns the whole partial answer');
    const stored = (await x.store.load()).jobs[job.id];
    assert.equal(stored.checkpoint?.partialResponse, 'L'.repeat(400));
    assert.equal(stored.body?.chars['checkpoint.partialResponse'], whole.length);
    const next = await x.manager.send('long', 'continue please');
    assert.equal((await terminal(x, next.id)).status, 'succeeded');
    const resumed = (await calls(x)).at(-1)!;
    assert.match(resumed.prompt, /^\[AgentMux: your previous turn was canceled before it finished\./);
    assert.ok(resumed.prompt.includes('L tail of the long answer\n[End of the canceled turn.]'), 'the note carries the end of the answer');
  });
});

test('CLI: a canceled queued turn never starts and recovers with retry; a canceled running turn recovers once its effects are checked', async () => {
  await fixture(async (x) => {
    const { agent, job } = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW first', access: 'read-only' });
    await writing(x, job.id);
    const queued = await x.manager.send(agent.id, 'queued follow-up');
    const dropped = await x.manager.cancel(queued.id);
    assert.equal(dropped.ended, true);
    assert.equal(dropped.job.status, 'canceled');
    assert.equal(dropped.job.checkpoint?.launchAttempted, false);
    assert.equal((await x.manager.result(job.id)).status, 'running', 'canceling a queued turn leaves the running one');

    const first = await x.manager.cancel(agent.id);
    assert.equal(first.job.id, job.id);
    assert.equal(first.job.status, 'canceled');
    assert.equal((await calls(x)).length, 1, 'the queued turn never started');

    // Not the latest job any more: recover points at the one that is.
    const notLatest = await toolError(x.manager.recover({ jobId: job.id, mode: 'resume', prompt: 'x', effectsChecked: true }), 'NOT_RECOVERABLE');
    assert.match(notLatest.next, new RegExp(queued.id));
    // Never launched: a plain retry is safe and needs no effects check.
    const retried = await x.manager.recover({ jobId: queued.id, mode: 'retry' });
    assert.equal(retried.job.recoveryOf, queued.id);
    const retriedDone = await terminal(x, retried.job.id);
    assert.equal(retriedDone.status, 'succeeded', retriedDone.error);
    const retriedCall = (await calls(x)).at(-1)!;
    assert.match(retriedCall.prompt, /half of the answer[\s\S]*queued follow-up$/);
    assert.equal(retriedCall.args[retriedCall.args.indexOf('--resume') + 1], 'claude-' + agent.id);

    // A canceled turn that had started.
    const slow = await x.manager.send(agent.id, 'SLOW second');
    await writing(x, slow.id);
    await x.manager.cancel(slow.id);
    const unchecked = await toolError(x.manager.recover({ jobId: slow.id, mode: 'resume', prompt: 'finish' }), 'EFFECTS_NOT_CHECKED');
    assert.match(unchecked.message, /was canceled in execution; it had started, so a plain retry is not safe/);
    assert.match(unchecked.next, /effects_checked true and mode "resume" \(prompt: the remaining work\) or "handoff"/);
    const retry = await toolError(x.manager.recover({ jobId: slow.id, mode: 'retry', effectsChecked: true }), 'INVALID_INPUT');
    assert.match(retry.message, /pre-launch/);
    await toolError(x.manager.recover({ jobId: slow.id, mode: 'resume', effectsChecked: true }), 'INVALID_INPUT');
    await toolError(x.manager.recover({ jobId: slow.id, mode: 'resume', prompt: 'x', model: 'other', effectsChecked: true }), 'INVALID_INPUT');

    // Recovering twice: a pending recovery is returned as it is; once it ended, a new one is made.
    const one = await x.manager.recover({ jobId: slow.id, mode: 'resume', prompt: 'SLOW remaining', effectsChecked: true });
    assert.equal((await x.manager.recover({ jobId: slow.id, mode: 'resume', prompt: 'SLOW remaining', effectsChecked: true })).job.id, one.job.id);
    await writing(x, one.job.id);
    await x.manager.cancel(one.job.id);
    const two = await x.manager.recover({ jobId: slow.id, mode: 'resume', prompt: 'finish it', effectsChecked: true });
    assert.notEqual(two.job.id, one.job.id);
    assert.equal(two.job.recoveryOf, one.job.id);
    assert.equal((await terminal(x, two.job.id)).status, 'succeeded');
    const again = await toolError(x.manager.recover({ jobId: slow.id, mode: 'resume', prompt: 'x', effectsChecked: true }), 'NOT_RECOVERABLE');
    assert.match(again.message, new RegExp('already recovered by job ' + two.job.id + ', which succeeded'));
  });
});

test('kill waits for the processes to end and lists the workers stopped with it', async () => {
  await fixture(async (x) => {
    const parent = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW parent', access: 'read-only', name: 'lead' });
    const child = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW child', access: 'read-only', parentAgentId: parent.agent.id });
    const other = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'quick', access: 'read-only' });
    await writing(x, parent.job.id); await writing(x, child.job.id);
    const killed = await x.manager.kill('lead');
    assert.equal(killed.agent.id, parent.agent.id);
    assert.equal(killed.agent.status, 'stopped');
    assert.deepEqual(killed.children, [child.agent.id]);
    assert.deepEqual(killed.stillRunning, []);
    // Already ended when kill returned: no wait needed.
    const state = await x.store.load();
    assert.equal(state.jobs[parent.job.id].status, 'canceled');
    assert.equal(state.jobs[child.job.id].status, 'canceled');
    assert.notEqual(state.agents[other.agent.id].status, 'stopped');

    // A stopped worker is found by name, and says it is stopped.
    const stopped = await toolError(x.manager.recover({ jobId: 'lead', mode: 'resume', prompt: 'x', effectsChecked: true }), 'AGENT_STOPPED');
    assert.match(stopped.message, /^Agent is stopped/);
    await toolError(x.manager.send(parent.agent.id, 'more'), 'AGENT_STOPPED');
    const nothing = await toolError(x.manager.cancel('lead'), 'NOT_RUNNING');
    assert.match(nothing.message, /it is stopped/);
    // Killing it again stops nothing new.
    assert.deepEqual((await x.manager.kill('lead')).children, []);
  });
});

test('send points at the recover call that continues the worker', async () => {
  await fixture(async (x) => {
    // A first turn that failed after launch, before a native session: only a handoff continues it.
    const failed = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'FAIL now', access: 'read-only' });
    assert.notEqual((await terminal(x, failed.job.id)).status, 'succeeded');
    const launched = await toolError(x.manager.send(failed.agent.id, 'next'), 'RECOVERY_REQUIRED');
    assert.match(launched.message, /needs recovery before a new turn/);
    assert.match(launched.next, new RegExp('Inspect what job "' + failed.job.id + '" did, then recover it with effects_checked true and mode "handoff"'));
    assert.doesNotMatch(launched.next, /"resume"/);

    // A first turn that never launched (Codex is not installed here): a retry is safe.
    const blocked = await x.manager.spawn({ provider: 'codex', cwd: x.cwd, prompt: 'review', access: 'read-only' });
    assert.equal((await terminal(x, blocked.job.id)).checkpoint?.launchAttempted, false);
    const safe = await toolError(x.manager.send(blocked.agent.id, 'next'), 'RECOVERY_REQUIRED');
    assert.equal(safe.next, 'Recover job "' + blocked.job.id + '" with mode "retry".');

    // A worker cannot cancel or recover its own turn.
    const self = await AgentManager.create(x.store, failed.agent.id);
    try {
      await toolError(self.cancel(failed.agent.id), 'PERMISSION_DENIED');
      await toolError(self.recover({ jobId: failed.job.id, mode: 'retry' }), 'PERMISSION_DENIED');
    } finally { await self.shutdown(); }
  });
});

test('agentmux cancel stops a turn from the terminal, without a broker', async () => {
  await fixture(async (x) => {
    const { job } = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW task', access: 'read-only' });
    await writing(x, job.id);
    process.env.AGENTMUX_STATE_PATH = x.store.path;
    const run = async (id: string, json = false) => {
      const out: string[] = [], err: string[] = [];
      const code = await CANCEL_COMMAND.run!({ options: { json }, positionals: [id], table: undefined as never, version: async () => 'test',
        io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t), isStdinTTY: () => false } });
      return { code, out: out.join(''), err: err.join('') };
    };
    // The job runs in this process: the stored request reaches its owner, which ends it.
    const canceled = await run(job.id);
    assert.equal(canceled.code, 0, canceled.err);
    assert.match(canceled.out, new RegExp('^Job ' + job.id + ' of worker .* is canceled\\.'));
    const missing = await run('j_missing', true);
    assert.equal(missing.code, 1);
    assert.equal(JSON.parse(missing.out).code, 'NOT_FOUND');
  });
});

test('ACP: cancel sends session/cancel and the next send continues the same session in the same process; handoff keeps effort and role', async () => {
  const catalog = parseCatalog({ configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: 'm-alpha', options: [{ value: 'm-alpha', name: 'Alpha One' }, { value: 'm-beta', name: 'Beta Two' }] },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }] },
  ] });
  await fixture(async (x) => {
    await writeProtocolCommand(x.bin, 'agy', ACP_AGENT);
    x.manager.attachMcp();
    // An explicit effort beats the role's default (high); a handoff must keep it, and the role.
    const { agent, job } = await x.manager.spawn({ provider: 'antigravity', prompt: 'SLOW', cwd: x.cwd, access: 'read-only', role: 'reviewer', effort: 'low' });
    assert.equal(agent.effort, 'low');
    await until(async () => (await x.manager.result(job.id)).activity?.label === 'Read file');
    const started = Date.now();
    const canceled = await x.manager.cancel(agent.id);
    assert.ok(Date.now() - started < 4000, 'the agent honoured session/cancel, no grace-period kill');
    assert.equal(canceled.ended, true);
    assert.equal(canceled.job.status, 'canceled');
    assert.equal((await x.manager.status(agent.id)).agent.status, 'idle');

    const next = await x.manager.send(agent.id, 'again');
    const done = await terminal(x, next.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.nativeSessionId, canceled.job.nativeSessionId);
    // Turn 2 of the same session, in the same agent process; ACP keeps its own history, so no note.
    assert.match(done.response ?? '', /^echo m-alpha\/low\/default\/turn2\/pid\d+: again$/);

    const slow = await x.manager.send(agent.id, 'SLOW');
    await until(async () => (await x.manager.result(slow.id)).activity?.label === 'Read file');
    await x.manager.cancel(slow.id);
    const handoff = await x.manager.recover({ jobId: slow.id, mode: 'handoff', provider: 'antigravity', prompt: 'remaining', effectsChecked: true });
    assert.equal(handoff.agent.effort, 'low');
    assert.equal(handoff.agent.role, 'reviewer');
    // Its checkpoint quotes the original task, SLOW, so this fixture never finishes it: cancel it too.
    await until(async () => (await x.manager.result(handoff.job.id)).activity?.label === 'Read file');
    const handed = await x.manager.cancel(handoff.job.id);
    assert.equal(handed.job.status, 'canceled');
    assert.notEqual(handed.job.nativeSessionId, canceled.job.nativeSessionId);
    // The new session runs with the worker's own effort (low), not its role's default (high).
    const after = await terminal(x, (await x.manager.send(agent.id, 'after handoff')).id);
    assert.equal(after.nativeSessionId, handed.job.nativeSessionId);
    assert.match(after.response ?? '', /^echo m-alpha\/low\/default\/turn2\/pid\d+: after handoff$/);
  }, { antigravity: { defaults: { model: 'm-alpha' }, catalog } });
});

test('Codex app-server: cancel interrupts the turn and the next send continues the same thread', async () => {
  const catalog = parseCatalog({ configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: 'gpt-a', options: [{ value: 'gpt-a', name: 'GPT-A' }] },
  ] });
  await fixture(async (x) => {
    await writeProtocolCommand(x.bin, 'codex', APP_SERVER, [join(x.root, 'app-server.jsonl')]);
    const { agent, job } = await x.manager.spawn({ provider: 'codex', prompt: 'hang', cwd: x.cwd, access: 'read-only' });
    assert.equal(agent.transport, 'app-server');
    await until(async () => (await x.manager.result(job.id)).checkpoint?.partialResponse === 'working');
    const canceled = await x.manager.cancel(job.id);
    assert.equal(canceled.ended, true);
    assert.equal(canceled.job.status, 'canceled');
    assert.equal(canceled.job.response, 'working');
    const sent = (await readFile(join(x.root, 'app-server.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(sent.some((m) => m.method === 'turn/interrupt'));

    const next = await x.manager.send(agent.id, 'after');
    const done = await terminal(x, next.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.response, 'echo:after');
    assert.equal(done.nativeSessionId, canceled.job.nativeSessionId);
    const log = (await readFile(join(x.root, 'app-server.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(log.filter((m) => m.method === 'thread/start').length, 1);
    assert.deepEqual(log.filter((m) => m.method === 'turn/start').map((m) => m.params.threadId),
      [canceled.job.nativeSessionId, canceled.job.nativeSessionId]);
    assert.equal(new Set(log.filter((m) => m.method === 'turn/start' || m.method === 'turn/interrupt').map((m) => m.pid)).size, 1, 'catalog probing is separate; both turns and the cancel use the same worker process');
  }, { codex: { defaults: { model: 'gpt-a' }, catalog } });
});

/** A broker that answers waiting requests late, as one does while a process takes its time to end. */
async function slowBroker(answerAfterMs: number, closeAgents = true) {
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\agentmux-test-' + randomUUID() : join(tmpdir(), 'agentmux-test-' + randomUUID() + '.sock');
  const owner = { mode: 'broker' as const, pid: process.pid, instanceId: 'b_slow', persistent: true };
  const seen: Record<string, unknown>[] = [];
  const server = net.createServer((socket) => socket.on('data', (chunk) => {
    const request = JSON.parse(String(chunk).split('\n')[0]);
    seen.push(request);
    const answer = (body: Record<string, unknown>) => socket.end(JSON.stringify({ id: request.id, owner, protocol: BROKER_PROTOCOL, version: agentmuxVersion(), ...body }) + '\n');
    if (request.type === 'close-agents' && !closeAgents) return answer({ ok: false, error: 'Unsupported broker request' });
    setTimeout(() => answer({ ok: true, ended: true }), request.waitMs ? answerAfterMs : 0);
  }));
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  const controller = BrokerExecutionController.fromExisting(join(tmpdir(), 'agentmux-stub-state.json'), endpoint, 'token', owner);
  return { controller, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('cancel and kill wait for the broker longer than its usual 2 s request limit', async () => {
  const broker = await slowBroker(2600);
  try {
    const started = Date.now();
    await broker.controller.cancel('j_1', 10_000);
    await broker.controller.closeAgents(['a_1', 'a_2'], 10_000);
    assert.ok(Date.now() - started >= 5000, 'both answers came after the usual limit');
    assert.deepEqual(broker.seen.map((r) => [r.type, r.waitMs]), [['cancel', 10_000], ['close-agents', 10_000]]);
    assert.deepEqual(broker.seen[1].agentIds, ['a_1', 'a_2']);
  } finally { await broker.close(); }

  // A broker from before 0.7 does not know close-agents: its own scheduler closes stopped workers.
  const older = await slowBroker(0, false);
  try {
    await older.controller.closeAgents(['a_1'], 10_000);
    await older.controller.cancel('j_1');
    assert.equal(older.seen[1].waitMs, undefined, 'a cancel that does not wait sends no wait');
  } finally { await older.close(); }
});

test('the next queued turn starts after a cancel; pending work counts stay right', async () => {
  await fixture(async (x) => {
    const { agent, job } = await x.manager.spawn({ provider: 'claude', cwd: x.cwd, prompt: 'SLOW', access: 'read-only' });
    await writing(x, job.id);
    const queued = await x.manager.send(agent.id, 'after the cancel');
    await x.manager.cancel(agent.id);
    const done = await terminal(x, queued.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.match((await calls(x)).at(-1)!.prompt, /canceled before it finished[\s\S]*after the cancel$/);
    assert.equal(Object.values((await x.store.load()).jobs).some(isPendingJob), false);
  });
});
