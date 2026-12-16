import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import {
  BrokerExecutionController, BrokerUnavailableError, brokerEnvironment, existingBroker, stopBroker, stopIdleBroker,
} from '../src/broker-client.js';
import { BROKER_PROTOCOL, agentmuxVersion, brokerEndpoint, brokerTokenPath, compareVersions, ensureBrokerToken } from '../src/broker-protocol.js';
import { withoutHostSession } from '../src/broker-env.js';
import { BROKER_LOG_LIMIT, brokerLogPath, writeLog } from '../src/broker-log.js';
import { AgentManager } from '../src/manager.js';
import { runWaitCommand } from '../src/wait-cli.js';
import { StateStore } from '../src/state.js';
import { isPendingJob, type AgentJob, type ExecutionController } from '../src/types.js';
import { writeFakeCommand } from './helpers.js';

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Another AgentMux's broker on this state's endpoint: it answers hello and stop-idle like a real one. */
async function stubBroker(statePath: string, options: { protocol?: number; version?: string; busy?: boolean; entry?: string; instanceId?: string } = {}) {
  const token = await ensureBrokerToken(brokerTokenPath(statePath));
  const canonical = process.platform === 'win32' ? join(await realpath(dirname(statePath)), 'state.json') : statePath;
  const endpoint = brokerEndpoint(canonical);
  const owner = { pid: 4242, instanceId: options.instanceId ?? 'b_stub', persistent: true, mode: 'broker' };
  const seen: string[] = [];
  let open = true;
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      seen.push(request.type);
      if (request.token !== token) { socket.end(JSON.stringify({ id: request.id, ok: false, error: 'bad token' }) + '\n'); return; }
      if (request.type === 'stop-idle') {
        socket.end(JSON.stringify({ id: request.id, ok: true, owner, stopped: !options.busy }) + '\n');
        if (!options.busy) { open = false; server.close(); }
        return;
      }
      socket.end(JSON.stringify({
        id: request.id, ok: true, owner, protocol: options.protocol ?? BROKER_PROTOCOL, activeJobs: 0,
        ...(options.version ? { version: options.version } : {}), ...(options.entry ? { entry: options.entry } : {}),
      }) + '\n');
    });
  });
  if (process.platform !== 'win32') await rm(endpoint, { force: true });
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(endpoint, done); });
  return {
    seen,
    running: () => open,
    close: () => open ? new Promise<void>((done) => { open = false; server.close(() => done()); }) : Promise.resolve(),
  };
}

async function tempState(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return { root, statePath: join(root, 'state.json') };
}

async function untilStopped(statePath: string) {
  for (let i = 0; i < 100; i++) {
    if (!(await existingBroker(statePath).catch(() => undefined))) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('The test broker did not exit');
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise((done) => child.once('exit', done));
  return child.pid!;
}

test('versions compare numerically; a missing version is older', () => {
  assert.equal(compareVersions('0.7.0', '0.6.1'), 1);
  assert.equal(compareVersions('0.6.10', '0.6.9'), 1);
  assert.equal(compareVersions('0.7.0-beta.1', '0.7.0'), -1);
  assert.equal(compareVersions(agentmuxVersion(), agentmuxVersion()), 0);
  assert.equal(compareVersions(undefined, '0.6.0'), -1);
  assert.equal(BROKER_PROTOCOL, 7, 'AgentMux 0.6 stops an idle broker of any other protocol, even a newer one');
});

test('an older idle broker (AgentMux 0.6.0, same protocol) is stopped and replaced by this version', async () => {
  const { root, statePath } = await tempState('agentmux-older-idle-');
  const old = await stubBroker(statePath, { version: '0.6.0' });
  try {
    const execution = await BrokerExecutionController.create(statePath);
    assert.ok(old.seen.includes('stop-idle'));
    assert.equal(old.running(), false);
    const owner = execution.owner!;
    assert.notEqual(owner.pid, 4242);
    assert.equal((await existingBroker(statePath))?.owner?.instanceId, owner.instanceId);
    const log = await readFile(brokerLogPath(), 'utf8');
    assert.match(log, /stopped the idle older broker AgentMux 0\.6\.0, pid 4242/);
    assert.match(log, new RegExp('broker pid ' + owner.pid + ': starting AgentMux ' + escape(agentmuxVersion())));
  } finally {
    await stopIdleBroker(statePath).catch(() => undefined);
    await untilStopped(statePath).catch(() => undefined);
    await old.close();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('an older busy broker keeps running; the error lists its jobs and nothing is started', async () => {
  const { root, statePath } = await tempState('agentmux-older-busy-');
  const store = new StateStore(statePath);
  const now = new Date().toISOString();
  await store.transaction((s) => {
    s.hostSessions = { h_lead: { id: 'h_lead', name: 'lead', connectionId: 'c', ownerPid: process.pid, client: 'claude-code', createdAt: now, updatedAt: now } };
    s.agents.a_old = { id: 'a_old', name: 'reviewer', provider: 'codex', cwd: root, access: 'read-only', status: 'running', activeJobId: 'j_old', latestJobId: 'j_old', supervisorSessionId: 'h_lead', createdAt: now, updatedAt: now };
    s.jobs.j_old = { id: 'j_old', agentId: 'a_old', status: 'running', createdAt: now, startedAt: now, replyToId: 'h_lead', ownerMode: 'broker', ownerInstanceId: 'b_stub', ownerPid: process.pid, request: { prompt: 'review', firstRun: true } };
  });
  const old = await stubBroker(statePath, { version: '0.6.0', busy: true });
  try {
    await assert.rejects(BrokerExecutionController.create(statePath), (error: Error) => {
      assert.ok(error instanceof BrokerUnavailableError);
      assert.match(error.message, /An older AgentMux broker \(AgentMux 0\.6\.0, pid 4242\) is finishing 1 job/);
      assert.match(error.message, /j_old {2}running {2}codex worker a_old "reviewer" {2}for host "lead" \(h_lead\), claude-code/);
      assert.match(error.message, /stop it with agentmux cancel <job id>/);
      assert.ok(error.message.includes('Broker log: ' + brokerLogPath()));
      return true;
    });
    assert.ok(old.seen.includes('stop-idle'), 'asked to stop only if idle');
    assert.equal(old.running(), true);
    assert.equal((await existingBroker(statePath))?.owner?.pid, 4242, 'no second broker was started');
    assert.equal((await store.load()).jobs.j_old.status, 'running');
  } finally {
    await old.close();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('a newer broker is never stopped: used when it speaks this protocol, reported when it does not', async () => {
  const { root, statePath } = await tempState('agentmux-newer-');
  try {
    const same = await stubBroker(statePath, { version: '99.0.0' });
    try {
      const execution = await BrokerExecutionController.create(statePath);
      assert.equal(execution.owner?.pid, 4242);
      await execution.submit({ agentId: 'a_1', jobId: 'j_1', prompt: 'x', firstRun: true });
      assert.ok(!same.seen.includes('stop-idle'));
      assert.ok(same.seen.includes('run'));
    } finally { await same.close(); }

    const other = await stubBroker(statePath, { version: '99.0.0', protocol: 8 });
    try {
      await assert.rejects(BrokerExecutionController.create(statePath), (error: Error) => {
        assert.ok(error instanceof BrokerUnavailableError);
        assert.match(error.message, /AgentMux 99\.0\.0, pid 4242, newer than this AgentMux .*protocol 8.*left running/);
        return true;
      });
      assert.ok(!other.seen.includes('stop-idle'));
      assert.equal(other.running(), true);
    } finally { await other.close(); }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('a broker of this version is used even when it runs from another install path', async () => {
  const { root, statePath } = await tempState('agentmux-same-');
  const same = await stubBroker(statePath, { version: agentmuxVersion(), entry: join(root, 'other-install', 'dist', 'broker.js') });
  try {
    const execution = await BrokerExecutionController.create(statePath);
    assert.equal(execution.owner?.pid, 4242);
    assert.deepEqual(same.seen, ['hello']);
  } finally {
    await same.close();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('a broker that cannot be used fails spawn before anything is recorded; local execution is never a fallback', async () => {
  const { root, statePath } = await tempState('agentmux-unusable-');
  const store = new StateStore(statePath);
  const manager = await AgentManager.create(store, undefined, BrokerExecutionController.lazy(statePath));
  const other = await stubBroker(statePath, { version: '99.0.0', protocol: 8 });
  try {
    await assert.rejects(manager.spawn({ provider: 'codex', cwd: root, prompt: 'x', access: 'read-only' }), BrokerUnavailableError);
    const many = manager.spawnMany([
      { provider: 'codex', cwd: root, prompt: 'a', access: 'read-only' },
      { provider: 'codex', cwd: root, prompt: 'b', access: 'read-only' },
    ]);
    await assert.rejects(many, /Broker log: /);
    const state = await store.load();
    assert.deepEqual(Object.keys(state.agents), []);
    assert.deepEqual(Object.keys(state.jobs), []);
    assert.deepEqual(Object.keys(state.teams), []);
  } finally {
    await other.close();
  }

  // A broker process that dies at start: the error carries its exit and the end of its log. The log is
  // this test's own, so that no other test's broker writes the last lines.
  const previous = process.env.NODE_OPTIONS, previousHome = process.env.AGENTMUX_HOME;
  process.env.NODE_OPTIONS = '--require=' + join(root, 'missing-preload.cjs');
  process.env.AGENTMUX_HOME = root;
  try {
    await assert.rejects(manager.spawn({ provider: 'codex', cwd: root, prompt: 'x', access: 'read-only' }), (error: Error) => {
      assert.ok(error instanceof BrokerUnavailableError);
      assert.match(error.message, /could not use its broker, so nothing was started: the broker process ended \(exit code 1\) before it answered; its log ends with: .*missing-preload/);
      return true;
    });
    assert.deepEqual(Object.keys((await store.load()).jobs), []);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous;
    if (previousHome === undefined) delete process.env.AGENTMUX_HOME; else process.env.AGENTMUX_HOME = previousHome;
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('any reader ends work whose owner is gone, and leaves live owners and claimable queued turns alone', async () => {
  const { root, statePath } = await tempState('agentmux-liveness-');
  const store = new StateStore(statePath);
  const now = new Date().toISOString();
  const gone = await deadPid();
  const live = await stubBroker(statePath, { version: agentmuxVersion(), instanceId: 'b_live' });
  const job = (id: string, agentId: string, status: AgentJob['status'], owner: Partial<AgentJob>): AgentJob =>
    ({ id, agentId, status, createdAt: now, ...(status === 'running' ? { startedAt: now } : {}), request: { prompt: 'work ' + id, firstRun: false }, ...owner });
  await store.transaction((s) => {
    for (const [agentId, jobId, status] of [['a_dead', 'j_dead', 'running'], ['a_reused', 'j_reused', 'running'], ['a_live', 'j_live', 'running'],
      ['a_local', 'j_local', 'running'], ['a_queued', 'j_queued', 'queued']] as const) {
      s.agents[agentId] = { id: agentId, provider: 'codex', cwd: root, access: 'read-only', nativeSessionId: 'n_' + agentId, status: status === 'running' ? 'running' : 'idle',
        ...(status === 'running' ? { activeJobId: jobId } : {}), latestJobId: jobId, createdAt: now, updatedAt: now };
    }
    s.jobs.j_dead = job('j_dead', 'a_dead', 'running', { ownerMode: 'broker', ownerInstanceId: 'b_gone', ownerPid: gone });
    // A live pid that is not the broker any more (reused after a crash or a reboot): the endpoint says who serves.
    s.jobs.j_reused = job('j_reused', 'a_reused', 'running', { ownerMode: 'broker', ownerInstanceId: 'b_before_reboot', ownerPid: process.pid });
    s.jobs.j_live = job('j_live', 'a_live', 'running', { ownerMode: 'broker', ownerInstanceId: 'b_live', ownerPid: process.pid });
    s.jobs.j_local = job('j_local', 'a_local', 'running', { ownerMode: 'local', ownerInstanceId: 'l_other_host', ownerPid: process.pid });
    s.jobs.j_queued = job('j_queued', 'a_queued', 'queued', { ownerMode: 'broker', ownerInstanceId: 'b_gone', ownerPid: gone });
  });
  try {
    const manager = await AgentManager.create(store, undefined, BrokerExecutionController.lazy(statePath));
    await manager.list();
    const state = await store.load();
    assert.equal(state.jobs.j_dead.status, 'unknown');
    assert.equal(state.jobs.j_dead.failure?.code, 'EXECUTION_UNKNOWN');
    assert.equal(state.agents.a_dead.recoveryRequired, true);
    assert.equal(state.jobs.j_reused.status, 'unknown');
    assert.equal(state.jobs.j_live.status, 'running', 'a job of the broker that serves the state is not touched');
    assert.equal(state.jobs.j_local.status, 'running', 'a live local owner is not touched');
    assert.equal(state.jobs.j_queued.status, 'queued', 'the next broker claims a queued turn');
    assert.ok(live.seen.every((type) => type === 'hello'), 'readers only ask who serves; nothing is started or stopped');
    const written = (await stat(statePath)).mtimeMs;
    await manager.list();
    await manager.status('a_live');
    assert.equal((await stat(statePath)).mtimeMs, written, 'a read with nothing to repair writes nothing');
  } finally {
    await live.close();
  }

  // agentmux wait is such a reader too: a waited job whose broker died ends instead of running forever.
  await store.transaction((s) => {
    s.agents.a_wait = { id: 'a_wait', provider: 'codex', cwd: root, access: 'read-only', status: 'running', activeJobId: 'j_wait', latestJobId: 'j_wait', createdAt: now, updatedAt: now };
    s.jobs.j_wait = job('j_wait', 'a_wait', 'running', { ownerMode: 'broker', ownerInstanceId: 'b_live', ownerPid: process.pid });
  });
  try {
    const lines: string[] = [];
    assert.equal(await runWaitCommand(['j_wait'], (line) => lines.push(line), { store, timeoutMs: 10_000, pollMs: 50 }), 0);
    assert.match(lines.join('\n'), /the job finished[\s\S]*"status":"unknown"/);
    assert.equal(await existingBroker(statePath), undefined, 'no broker was started');
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('a job that was recorded but could not be handed to the broker fails as not started and can be retried', async () => {
  const { root, statePath } = await tempState('agentmux-not-started-');
  const store = new StateStore(statePath);
  let refuse = true;
  const submitted: string[] = [];
  const execution: ExecutionController = {
    owner: { pid: process.pid, instanceId: 'b_fake', persistent: true, mode: 'broker', startedAt: new Date().toISOString() },
    async prepare() { return this.owner!; },
    async submit(request) { if (refuse) throw new Error('the broker closed the connection'); submitted.push(request.jobId); },
    async cancel() {},
    async status() { return { mode: 'broker', owner: this.owner, activeJobs: 0 }; },
    async shutdown() {},
  };
  try {
    const manager = await AgentManager.create(store, undefined, execution);
    let jobId = '';
    await assert.rejects(manager.spawn({ provider: 'codex', cwd: root, prompt: 'review it', access: 'read-only' }), (error: Error) => {
      jobId = /Job (j_\w+) was recorded but not started/.exec(error.message)?.[1] ?? '';
      assert.match(error.message, /the broker closed the connection\. It is marked failed and is safe to retry/);
      return true;
    });
    const state = await store.load();
    const job = state.jobs[jobId];
    assert.equal(job.status, 'failed');
    assert.equal(job.failure?.phase, 'preflight');
    assert.equal(job.failure?.safeToRetry, true);
    assert.equal(job.checkpoint?.launchAttempted, false);
    assert.equal(job.recoveryPrompt, 'review it');
    assert.equal(job.ownerStartedAt, execution.owner!.startedAt);
    assert.equal(state.agents[job.agentId].activeJobId, undefined);
    assert.ok(!isPendingJob(job));

    refuse = false;
    const retried = await manager.recover({ jobId, mode: 'retry' });
    assert.equal(retried.job.recoveryOf, jobId);
    assert.deepEqual(submitted, [retried.job.id]);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('the broker inherits the user environment without host-session variables', () => {
  const env = {
    PATH: '/usr/bin', HOME: '/home/u', OPENAI_API_KEY: 'sk-1', ANTHROPIC_API_KEY: 'a-1', GEMINI_API_KEY: 'g-1', GOOGLE_CLOUD_PROJECT: 'p',
    HTTPS_PROXY: 'http://proxy:8080', HTTP_PROXY: 'http://proxy:8080', NO_PROXY: 'localhost', ALL_PROXY: 'socks5://p',
    NODE_EXTRA_CA_CERTS: '/ca.pem', SSL_CERT_FILE: '/cert.pem', REQUESTS_CA_BUNDLE: '/bundle.pem', CODEX_HOME: '/codex', CLAUDE_CONFIG_DIR: '/claude',
    AGENTMUX_HOME: '/agentmux', AGENTMUX_BROKER_IDLE_MS: '1000',
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SSE_PORT: '1234', CLAUDE_PROJECT_DIR: '/repo',
    CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1', CODEX_SESSION_ID: 's', ANTIGRAVITY_CONVERSATION_ID: 'c', ANTIGRAVITY_CSRF_TOKEN: 't',
    AGENTMUX_AGENT_ID: 'a_1', AGENTMUX_TEAM_ID: 't_1', AGENTMUX_ROLE: 'worker', AGENTMUX_BROKER_TOKEN: 'old', AGENTMUX_BROKER_ENDPOINT: 'old',
  };
  const kept = withoutHostSession(env, 'linux');
  for (const name of ['PATH', 'HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
    'ALL_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'AGENTMUX_HOME', 'AGENTMUX_BROKER_IDLE_MS']) {
    assert.equal(kept[name], env[name as keyof typeof env], name + ' passes through');
  }
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_PROJECT_DIR', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED',
    'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_CSRF_TOKEN', 'AGENTMUX_AGENT_ID', 'AGENTMUX_TEAM_ID', 'AGENTMUX_ROLE',
    'AGENTMUX_BROKER_TOKEN', 'AGENTMUX_BROKER_ENDPOINT']) {
    assert.equal(name in kept, false, name + ' belongs to the host session');
  }
  assert.deepEqual(withoutHostSession({ ClaudeCode: '1', Path: 'x' }, 'win32'), { Path: 'x' }, 'Windows names are case-insensitive');
  assert.deepEqual(withoutHostSession({ claudecode: '1' }, 'linux'), { claudecode: '1' });
  const broker = brokerEnvironment(env, { statePath: '/s/state.json', endpoint: 'pipe', token: 'new' });
  assert.equal(broker.AGENTMUX_BROKER_TOKEN, 'new');
  assert.equal(broker.AGENTMUX_STATE_PATH, '/s/state.json');
  assert.equal(broker.OPENAI_API_KEY, 'sk-1');
  assert.equal(broker.CLAUDECODE, undefined);
});

test('the broker log rotates past its limit and keeps one older file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-log-'));
  try {
    assert.equal(BROKER_LOG_LIMIT, 4 * 1024 * 1024);
    const path = brokerLogPath(home);
    assert.equal(path, join(home, 'logs', 'broker.log'));
    writeLog(path, 'first', 64);
    writeLog(path, 'x'.repeat(100), 64);
    writeLog(path, 'third', 64);
    assert.match(await readFile(path + '.1', 'utf8'), /first[\s\S]*x{100}/);
    assert.doesNotMatch(await readFile(path, 'utf8'), /first/);
    assert.match(await readFile(path, 'utf8'), /third/);
    writeLog(path, 'y'.repeat(100), 64);
    writeLog(path, 'fifth', 64);
    const older = await readFile(path + '.1', 'utf8');
    assert.match(older, /third/);
    assert.doesNotMatch(older, /first/, 'only one older file is kept');
    assert.match(await readFile(path, 'utf8'), /^\S+ fifth\n$/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

class Mcp {
  private seq = 0;
  private readonly pending = new Map<number, (value: { result?: unknown; error?: { message?: string } }) => void>();
  private readonly child: ChildProcessWithoutNullStreams;
  private stderr = '';
  constructor(statePath: string, bin: string) {
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTMUX_STATE_PATH: statePath, PATH: bin + delimiter + dirname(process.execPath) };
    delete env.AGENTMUX_EXECUTION;
    this.child = spawn(process.execPath, ['--import', 'tsx', resolve('src/index.ts')], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (s: string) => { this.stderr = (this.stderr + s).slice(-8000); });
    this.child.stdin.on('error', () => undefined);
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (message.id !== undefined) this.pending.get(message.id)?.(message);
    });
  }
  get pid() { return this.child.pid; }
  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error('MCP timeout: ' + method + ' ' + this.stderr)), 25_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message)); else done(message.result);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init() {
    await this.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '9.9.9' } });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }
  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const reply = await this.request('tools/call', { name, arguments: args }) as { content?: { text?: string }[]; isError?: boolean };
    if (reply.isError) throw new Error(reply.content?.[0]?.text ?? 'tool failed');
    return JSON.parse(reply.content?.[0]?.text ?? 'null') as T;
  }
  async close() {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((done) => this.child.once('exit', done));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }
}

test('the broker starts with the first job, not with the MCP server, and the host record names its client', async () => {
  const { root, statePath } = await tempState('agentmux-lazy-');
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  await writeFakeCommand(bin, 'codex', [
    '#!/usr/bin/env node',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'native-'+process.env.AGENTMUX_AGENT_ID}));",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));console.log(JSON.stringify({type:'turn.completed'}));",
  ].join('\n'));
  // Creating a manager as the MCP server does starts nothing.
  await AgentManager.create(new StateStore(statePath), undefined, BrokerExecutionController.lazy(statePath));
  assert.equal(existsSync(brokerTokenPath(statePath)), false);

  const mcp = new Mcp(statePath, bin);
  try {
    await mcp.init();
    assert.deepEqual(await mcp.call('list'), []);
    assert.equal(existsSync(brokerTokenPath(statePath)), false, 'starting the MCP server and reading state start no broker');
    assert.equal(await existingBroker(statePath), undefined);

    const launched = await mcp.call<{ job: string }>('spawn', { provider: 'codex', prompt: 'review', cwd, access: 'read-only' });
    const broker = await existingBroker(statePath);
    assert.ok(broker?.owner, 'the first job started a broker');
    assert.notEqual(broker.owner.pid, mcp.pid);
    assert.equal(broker.owner.startedBy, mcp.pid, 'the broker knows which host process started it');
    assert.equal(typeof (await broker.status()).openWorkers, 'number');
    const store = new StateStore(statePath);
    let state = await store.load();
    for (let i = 0; i < 200 && (isPendingJob(state.jobs[launched.job]) || !Object.values(state.hostSessions ?? {})[0]?.client); i++) {
      await new Promise((r) => setTimeout(r, 50));
      state = await store.load();
    }
    const job = state.jobs[launched.job];
    assert.equal(job.status, 'succeeded');
    assert.equal(job.ownerInstanceId, broker.owner.instanceId);
    assert.equal(job.ownerStartedAt, broker.owner.startedAt);
    const host = Object.values(state.hostSessions ?? {})[0];
    assert.equal(host?.agentmuxVersion, agentmuxVersion());
    assert.equal(host?.client, 'claude-code');
    assert.equal(host?.clientVersion, '9.9.9');
  } finally {
    await mcp.close();
    const stopped = await stopBroker(statePath).catch(() => undefined);
    if (stopped?.stopped) assert.equal(stopped.exited, true);
    await untilStopped(statePath).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('broker stop names the stopped broker, and when it is busy lists each job, worker and host', async () => {
  const { root, statePath } = await tempState('agentmux-stop-');
  const store = new StateStore(statePath);
  const now = new Date().toISOString();
  try {
    assert.deepEqual(await stopBroker(statePath), { stopped: false });
    await store.transaction((s) => {
      s.hostSessions = { h_lead: { id: 'h_lead', name: 'lead', connectionId: 'c', ownerPid: process.pid, createdAt: now, updatedAt: now } };
      s.agents.a_1 = { id: 'a_1', provider: 'claude', cwd: root, access: 'read-only', status: 'running', activeJobId: 'j_1', latestJobId: 'j_1', supervisorSessionId: 'h_lead', createdAt: now, updatedAt: now };
      s.jobs.j_1 = { id: 'j_1', agentId: 'a_1', status: 'running', createdAt: now, startedAt: now, replyToId: 'h_lead', ownerMode: 'broker', ownerInstanceId: 'b_stub', ownerPid: process.pid, request: { prompt: 'x', firstRun: true } };
    });
    const busy = await stubBroker(statePath, { version: agentmuxVersion(), busy: true });
    try {
      await assert.rejects(stopBroker(statePath), (error: Error) => {
        assert.match(error.message, /\(AgentMux .*, pid 4242\) was not stopped: it has pending work \(1 job\):\n {2}j_1 {2}running {2}claude worker a_1 {2}for host "lead" \(h_lead\)\n/);
        assert.match(error.message, /Let it finish, or stop it with agentmux cancel <job id>; then run agentmux broker stop again\./);
        return true;
      });
      assert.equal(busy.running(), true);
    } finally { await busy.close(); }

    const idle = await stubBroker(statePath, { version: '0.6.0' });
    const stopped = await stopBroker(statePath);
    assert.deepEqual(stopped, { stopped: true, pid: 4242, version: '0.6.0', closedWorkers: undefined, exited: true });
    assert.equal(idle.running(), false);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
