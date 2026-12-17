import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CodexAppServerPool, sandboxForAccess,
} from '../src/codex/app-server.js';
import { codexWorkerConfig } from '../src/worker-mcp.js';
import type { AcpTurnRequest, NormalizedUpdate } from '../src/transport.js';

/** Fake `codex app-server` (fixtures/fake-codex-app-server.cjs): every client message is appended to the
 * log file (argv[2]) with the server pid, and the prompt text selects the scenario. */
const FAKE_APP_SERVER = fileURLToPath(new URL('./fixtures/fake-codex-app-server.cjs', import.meta.url));

interface Fixture { root: string; script: string; log: string }

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-codex-app-server-'));
  const script = join(root, 'fake-app-server.cjs');
  await copyFile(FAKE_APP_SERVER, script);
  return { root, script, log: join(root, 'log.jsonl') };
}

async function cleanup(fx: Fixture, pool?: CodexAppServerPool): Promise<void> {
  await pool?.closeAll();
  for (let attempt = 0; attempt < 10; attempt++) {
    try { await rm(fx.root, { recursive: true, force: true }); return; } catch { await delay(100); }
  }
}

async function readLog(fx: Fixture): Promise<any[]> {
  try {
    return (await readFile(fx.log, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

function turn(fx: Fixture, overrides: Partial<AcpTurnRequest> & { prompt: string }): AcpTurnRequest {
  const launch = { command: process.execPath, args: [fx.script, fx.log], cwd: fx.root };
  return {
    agentId: 'codex-1', jobId: 'job-' + Math.random().toString(36).slice(2), launch,
    launchKey: 'k:' + (overrides.access ?? 'workspace-write'), access: 'workspace-write', timeoutMs: 10_000, ...overrides,
  };
}

test('access modes map to the app-server sandbox', () => {
  assert.equal(sandboxForAccess('read-only'), 'read-only');
  assert.equal(sandboxForAccess('workspace-write'), 'workspace-write');
  assert.equal(sandboxForAccess('full'), 'danger-full-access');
});

test('probe initializes and reads the paginated model catalog without a thread or turn', async () => {
  const fx = await fixture();
  try {
    const result = await CodexAppServerPool.probe({ command: process.execPath, args: [fx.script, fx.log], cwd: fx.root });
    assert.deepEqual(result.catalog.models.map((m) => m.value), ['gpt-a', 'gpt-b']);
    assert.deepEqual(result.catalog.thoughtLevels.map((l) => l.value), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(result.catalog.current, { model: 'gpt-a', thoughtLevel: 'medium' });
    assert.deepEqual(result.agentInfo, { name: 'codex-app-server', version: '9.8.7' });
    assert.deepEqual(result.authMethods, []);
    const methods = (await readLog(fx)).map((m) => m.method);
    assert.deepEqual(methods, ['initialize', 'initialized', 'model/list', 'model/list']);
    const init = (await readLog(fx))[0];
    assert.equal(init.params.clientInfo.name, 'agentmux');
    assert.equal(init.params.capabilities.experimentalApi, false);
  } finally { await cleanup(fx); }
});

test('new thread streams messages, tools, plan and usage and applies model and effort', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const updates: NormalizedUpdate[] = [];
    const sessions: string[] = [];
    const result = await pool.runTurn(turn(fx, {
      prompt: 'hello', model: 'gpt-b', thoughtLevel: 'xhigh',
      onUpdate: (u) => updates.push(u), onSession: (id) => { sessions.push(id); },
    }));
    assert.equal(result.error, undefined);
    assert.equal(result.stopReason, 'end_turn');
    assert.match(result.nativeSessionId!, /^thr-\d+-1$/);
    assert.deepEqual(sessions, [result.nativeSessionId]);
    assert.match(result.response!, /^Final answer pid=\d+$/);
    assert.equal(result.canceled, false);
    const streamed = updates.filter((u) => u.kind === 'message').map((u) => (u as { text: string }).text).join('');
    assert.equal(streamed, 'Checking files.\n\n' + result.response);
    assert.ok(updates.some((u) => u.kind === 'thought'));
    const tools = updates.filter((u) => u.kind === 'tool');
    assert.deepEqual(tools, [
      { kind: 'tool', id: 'c1', title: 'ls', toolKind: 'execute', status: 'in_progress' },
      { kind: 'tool', id: 'c1', title: 'ls', toolKind: 'execute', status: 'completed' },
      { kind: 'tool', id: 'f1', title: 'Edit a.txt', toolKind: 'edit', status: 'in_progress' },
      { kind: 'tool', id: 'f1', title: 'Edit a.txt', toolKind: 'edit', status: 'failed' },
    ]);
    assert.deepEqual(updates.find((u) => u.kind === 'plan'), {
      kind: 'plan', entries: [{ content: 'Look', status: 'completed' }, { content: 'Answer', status: 'in_progress' }],
    });
    assert.deepEqual(updates.find((u) => u.kind === 'usage'), { kind: 'usage', used: 500, size: 200000 });
    assert.equal(result.catalog?.current.model, 'gpt-b');
    assert.equal(result.catalog?.current.thoughtLevel, 'xhigh');

    const log = await readLog(fx);
    const start = log.find((m) => m.method === 'thread/start');
    assert.equal(start.params.sandbox, 'workspace-write');
    assert.equal(start.params.approvalPolicy, 'never');
    assert.equal(start.params.approvalsReviewer, 'user');
    assert.equal(start.params.model, 'gpt-b');
    assert.equal(start.params.cwd, fx.root);
    const turnStart = log.find((m) => m.method === 'turn/start');
    assert.equal(turnStart.params.threadId, result.nativeSessionId);
    assert.equal(turnStart.params.model, 'gpt-b');
    assert.equal(turnStart.params.effort, 'xhigh');
    assert.deepEqual(turnStart.params.input, [{ type: 'text', text: 'hello', text_elements: [] }]);
    assert.equal(pool.activeCount(), 0);
  } finally { await cleanup(fx, pool); }
});

test('process and thread are reused across turns; a fresh process resumes the thread', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const first = await pool.runTurn(turn(fx, { prompt: 'one' }));
    assert.equal(first.response, 'echo:one');
    const second = await pool.runTurn(turn(fx, { prompt: 'two', nativeSessionId: first.nativeSessionId }));
    assert.equal(second.response, 'echo:two');
    assert.equal(second.nativeSessionId, first.nativeSessionId);
    let log = await readLog(fx);
    assert.equal(new Set(log.map((m) => m.pid)).size, 1, 'one app-server process');
    assert.equal(log.filter((m) => m.method === 'initialize').length, 1);
    assert.equal(log.filter((m) => m.method === 'thread/start').length, 1);
    assert.equal(log.filter((m) => m.method === 'thread/resume').length, 0);

    // A different launch key (access change) restarts the process and resumes the thread there.
    const third = await pool.runTurn(turn(fx, { prompt: 'three', nativeSessionId: first.nativeSessionId, access: 'read-only', thoughtLevel: 'max' }));
    assert.equal(third.response, 'echo:three');
    assert.equal(third.nativeSessionId, first.nativeSessionId);
    assert.ok(third.configWarnings.some((w) => /does not support reasoning effort max/.test(w)));
    log = await readLog(fx);
    assert.equal(new Set(log.map((m) => m.pid)).size, 2);
    const resume = log.find((m) => m.method === 'thread/resume');
    assert.equal(resume.params.threadId, first.nativeSessionId);
    assert.equal(resume.params.sandbox, 'read-only');
    assert.equal(resume.params.approvalPolicy, 'never');
    assert.equal(resume.params.excludeTurns, true);
    assert.equal(log.filter((m) => m.method === 'turn/start').at(-1).params.effort, undefined);

    const full = await pool.runTurn(turn(fx, { agentId: 'codex-2', prompt: 'four', access: 'full', launchKey: 'k:full' }));
    assert.equal(full.response, 'echo:four');
    const fullStart = (await readLog(fx)).filter((m) => m.method === 'thread/start').at(-1);
    assert.equal(fullStart.params.sandbox, 'danger-full-access');
    assert.equal(fullStart.params.approvalPolicy, 'never');

    const missing = await pool.runTurn(turn(fx, { agentId: 'codex-3', prompt: 'x', nativeSessionId: 'missing' }));
    assert.equal(missing.errorKind, 'session');
    assert.match(missing.error!, /Could not resume Codex thread missing/);
  } finally { await cleanup(fx, pool); }
});

test('approval requests are declined at once: the sandbox is the limit and no one is asked', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    // approvalPolicy "never" means Codex should not ask; a request that still arrives is declined.
    const result = await pool.runTurn(turn(fx, { prompt: 'approve' }));
    assert.equal(result.error, undefined);
    assert.deepEqual(JSON.parse(result.response!), {
      cmd: { decision: 'decline' }, file: { decision: 'decline' }, perm: { permissions: {}, scope: 'turn' }, input: { answers: {} },
    });
  } finally { await cleanup(fx, pool); }
});

test('cancel interrupts a running turn', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const request = turn(fx, { prompt: 'approve-hang' });
    const running = pool.runTurn(request);
    const answered = async () => (await readLog(fx).catch(() => [])).some((m) => m.method === 'approval-answer');
    for (let i = 0; i < 100 && !(await answered()); i++) await delay(20);
    assert.equal(pool.activeCount(), 1);
    assert.equal(pool.cancel('unknown-job'), false);
    assert.equal(pool.cancel(request.jobId), true);
    const result = await running;
    assert.equal(result.canceled, true);
    assert.equal(result.stopReason, 'cancelled');
    assert.equal(result.error, undefined);
    const log = await readLog(fx);
    assert.deepEqual(log.find((m) => m.method === 'approval-answer').params, { decision: 'decline' });
    const interrupt = log.find((m) => m.method === 'turn/interrupt');
    assert.equal(interrupt.params.threadId, result.nativeSessionId);
    assert.equal(interrupt.params.turnId, 'turn-1');
    assert.equal(pool.activeCount(), 0);

    // The process survives an interrupt and serves the next turn.
    const next = await pool.runTurn(turn(fx, { prompt: 'after', nativeSessionId: result.nativeSessionId }));
    assert.equal(next.response, 'echo:after');
    assert.equal(new Set((await readLog(fx)).map((m) => m.pid)).size, 1);
  } finally { await cleanup(fx, pool); }
});

test('cancel while the app-server is starting reaches the turn: no prompt is sent', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const request = turn(fx, { prompt: 'never' });
    const running = pool.runTurn(request);
    assert.equal(pool.cancel(request.jobId), true, 'a starting job can be canceled');
    const result = await running;
    assert.equal(result.canceled, true);
    assert.match(result.error ?? '', /before the prompt was sent/);
    assert.equal((await readLog(fx)).some((m) => m.method === 'turn/start'), false);
  } finally { await cleanup(fx, pool); }
});

test('timeout interrupts the turn and reports timedOut', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    // The deadline starts before the thread opens, which a busy CI runner can make outlast it.
    // Resuming an open thread sends nothing before turn/start, so the deadline fires during the turn.
    const opened = await pool.runTurn(turn(fx, { prompt: 'one' }));
    assert.equal(opened.error, undefined, opened.error);
    const result = await pool.runTurn(turn(fx, { prompt: 'hang', timeoutMs: 300, nativeSessionId: opened.nativeSessionId }));
    assert.equal(result.timedOut, true);
    assert.equal(result.canceled, true);
    assert.match(result.error!, /timed out/);
    assert.equal(result.response, 'working');
    assert.ok((await readLog(fx)).some((m) => m.method === 'turn/interrupt'));
  } finally { await cleanup(fx, pool); }
});

test('a turn that ignores interrupt is killed after the grace period', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const request = turn(fx, { prompt: 'stubborn' });
    const running = pool.runTurn(request);
    // The turn counts as active while its thread is still starting; a cancel then ends it before
    // the prompt is sent, never reaching the grace period. Cancel once the server has the turn.
    for (let i = 0; i < 250 && !(await readLog(fx)).some((m) => m.method === 'turn/start'); i++) await delay(20);
    await delay(200);
    const started = Date.now();
    assert.equal(pool.cancel(request.jobId), true);
    const result = await running;
    assert.ok(Date.now() - started >= 4000, 'waited for the grace period');
    assert.equal(result.canceled, true);
    assert.equal(result.errorKind, 'exited');
  } finally { await cleanup(fx, pool); }
});

test('process crash fails the turn as exited and the next turn starts a fresh process', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const crashed = await pool.runTurn(turn(fx, { prompt: 'crash' }));
    assert.equal(crashed.errorKind, 'exited');
    assert.match(crashed.error!, /Codex app-server exited \(code 3\)/);
    assert.equal(crashed.response, 'partial');
    assert.ok(crashed.nativeSessionId);
    const next = await pool.runTurn(turn(fx, { prompt: 'again', nativeSessionId: crashed.nativeSessionId }));
    assert.equal(next.error, undefined);
    assert.equal(next.response, 'echo:again');
    const log = await readLog(fx);
    assert.equal(new Set(log.map((m) => m.pid)).size, 2);
    assert.ok(log.some((m) => m.method === 'thread/resume' && m.params.threadId === crashed.nativeSessionId));
  } finally { await cleanup(fx, pool); }
});

test('failed turns, unknown models, unstreamed messages and launch failures are reported', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const failed = await pool.runTurn(turn(fx, { prompt: 'fail' }));
    assert.equal(failed.errorKind, 'agent');
    assert.equal(failed.stopReason, 'failed');
    assert.equal(failed.error, 'Codex turn failed (usageLimitExceeded): quota gone');

    const unknown = await pool.runTurn(turn(fx, { prompt: 'x', model: 'gpt-zzz', nativeSessionId: failed.nativeSessionId }));
    assert.equal(unknown.errorKind, 'model');
    assert.match(unknown.error!, /Unknown Codex model gpt-zzz/);
    const hidden = await pool.runTurn(turn(fx, { prompt: 'hidden ok', model: 'gpt-hidden', nativeSessionId: failed.nativeSessionId }));
    assert.equal(hidden.response, 'echo:hidden ok');
    assert.ok(!(await readLog(fx)).some((m) => m.method === 'turn/start' && m.params.model === 'gpt-zzz'));

    const updates: NormalizedUpdate[] = [];
    const whole = await pool.runTurn(turn(fx, { prompt: 'unstreamed', nativeSessionId: failed.nativeSessionId, onUpdate: (u) => updates.push(u) }));
    assert.equal(whole.response, 'whole message');
    assert.deepEqual(updates.filter((u) => u.kind === 'message'), [{ kind: 'message', text: 'whole message' }]);

    const missing = await pool.runTurn({ ...turn(fx, { prompt: 'x' }), agentId: 'nope', launch: { command: join(fx.root, 'does-not-exist'), args: [], cwd: fx.root } });
    assert.equal(missing.errorKind, 'exited');
    assert.match(missing.error!, /Codex app-server/);
  } finally { await cleanup(fx, pool); }
});

test('an isolated Codex worker turns off the user servers, plugins and apps and runs this AgentMux', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  const server = { name: 'agentmux', command: 'node', args: ['/new/dist/index.js'], env: [{ name: 'AGENTMUX_AGENT_ID', value: 'a_1' }] };
  try {
    const result = await pool.runTurn(turn(fx, { prompt: 'one', isolateMcp: true, mcpServers: [server] }));
    assert.equal(result.error, undefined);
    assert.deepEqual(result.configWarnings, []);
    const log = await readLog(fx);
    assert.equal(log.find((m) => m.method === 'config/read').params.cwd, fx.root);
    // Codex fixes the model's tools when a turn starts: the prompt waits for the AgentMux server.
    assert.ok(log.findIndex((m) => m.method === 'mcp-ready') < log.findIndex((m) => m.method === 'turn/start'), 'turn/start after the server is ready');
    assert.deepEqual(log.find((m) => m.method === 'thread/start').params.config, {
      'features.apps': false, 'features.plugins': false, 'mcp_servers.notion.enabled': false,
      'mcp_servers.agentmux.command': 'node', 'mcp_servers.agentmux.args': ['/new/dist/index.js'],
      'mcp_servers.agentmux.env': { AGENTMUX_AGENT_ID: 'a_1' }, 'mcp_servers.agentmux.enabled': true,
      'mcp_servers.agentmux.default_tools_approval_mode': 'approve',
    });
    // Resuming on a fresh process applies the same overrides.
    const resumed = await pool.runTurn(turn(fx, { prompt: 'two', nativeSessionId: result.nativeSessionId, access: 'read-only', isolateMcp: true, mcpServers: [server] }));
    assert.equal(resumed.error, undefined);
    assert.equal((await readLog(fx)).find((m) => m.method === 'thread/resume').params.config['features.plugins'], false);
    // Without isolation the user's configuration is left alone, except that the user's own
    // AgentMux entry runs its tools without asking (nobody is there to approve them).
    await pool.closeAll();
    await pool.runTurn(turn(fx, { prompt: 'three', agentId: 'codex-2' }));
    assert.deepEqual((await readLog(fx)).filter((m) => m.method === 'thread/start').at(-1).params.config,
      { 'mcp_servers.agentmux.default_tools_approval_mode': 'approve' });
  } finally { await cleanup(fx, pool); }
});

test('a Codex that rejects the worker overrides or cannot read its config runs with the user config and a warning', async () => {
  for (const mode of ['reject', 'fail']) {
    const fx = await fixture();
    const pool = new CodexAppServerPool();
    try {
      const launch = { command: process.execPath, args: [fx.script, fx.log], cwd: fx.root, env: { ...process.env, FAKE_CODEX_CONFIG: mode } };
      const result = await pool.runTurn(turn(fx, { prompt: 'one', launch, isolateMcp: true }));
      assert.equal(result.error, undefined, mode);
      assert.equal(result.response, 'echo:one');
      assert.match(result.configWarnings.join(' '), /this Codex worker uses your own MCP configuration and may be refused AgentMux tools/);
      const starts = (await readLog(fx)).filter((m) => m.method === 'thread/start');
      assert.equal(starts.at(-1).params.config, undefined, mode);
    } finally { await cleanup(fx, pool); }
  }
});

test('a session error on resume is not blamed on the worker overrides and is not retried', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    const result = await pool.runTurn(turn(fx, { prompt: 'one', nativeSessionId: 'missing', isolateMcp: true }));
    assert.match(result.error ?? '', /Could not resume Codex thread missing/);
    assert.ok(!result.configWarnings.some((w) => /rejected the worker MCP overrides/.test(w)));
    assert.equal((await readLog(fx)).filter((m) => m.method === 'thread/resume').length, 1);
  } finally { await cleanup(fx, pool); }
});

test('codexWorkerConfig leaves a URL-based agentmux entry and unaddressable names alone', () => {
  const server = { name: 'agentmux', command: 'node', args: ['x'], env: [] };
  assert.deepEqual(codexWorkerConfig({ mcp_servers: { agentmux: { url: 'http://h' }, 'a.b': {}, ok_1: {} } }, server),
    { 'features.apps': false, 'features.plugins': false, 'mcp_servers.ok_1.enabled': false, 'mcp_servers.agentmux.default_tools_approval_mode': 'approve' });
  assert.deepEqual(codexWorkerConfig(undefined, undefined), { 'features.apps': false, 'features.plugins': false });
  // Not isolated: only the approval mode of an AgentMux entry the user already has; never a half-made entry.
  assert.deepEqual(codexWorkerConfig({ mcp_servers: { agentmux: { command: 'x' } } }, server, false), { 'mcp_servers.agentmux.default_tools_approval_mode': 'approve' });
  assert.equal(codexWorkerConfig({ mcp_servers: {} }, server, false), undefined);
});

test('a failed AgentMux server leaves a warning, and cancel ends the wait for one that never reports', async () => {
  for (const mode of ['failed', 'silent']) {
    const fx = await fixture();
    const pool = new CodexAppServerPool();
    const server = { name: 'agentmux', command: 'node', args: ['/new/dist/index.js'], env: [] };
    try {
      const launch = { command: process.execPath, args: [fx.script, fx.log], cwd: fx.root, env: { ...process.env, FAKE_CODEX_MCP: mode } };
      const request = turn(fx, { prompt: 'one', launch, isolateMcp: true, mcpServers: [server] });
      const running = pool.runTurn(request);
      // Canceling ends a wait for a server that never reports, without sending the prompt.
      if (mode === 'silent') { await delay(500); assert.equal(pool.cancel(request.jobId), true); }
      const result = await running;
      if (mode === 'failed') {
        assert.equal(result.response, 'echo:one');
        assert.match(result.configWarnings.join(' '), /did not start in this Codex worker \(handshaking with MCP server failed\); it runs without AgentMux tools/);
      } else {
        assert.equal(result.canceled, true);
        assert.match(result.error ?? '', /before the prompt was sent/);
        assert.equal((await readLog(fx)).some((m) => m.method === 'turn/start'), false);
      }
    } finally { await cleanup(fx, pool); }
  }
});

test('resume sends the prompt only to the exact thread it asked for', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  try {
    for (const [id, pattern] of [['wrong-id', /resumed thread thr-other instead of wrong-id; no prompt was sent/], ['no-id', /returned no thread ID for no-id; no prompt was sent/]] as const) {
      const result = await pool.runTurn(turn(fx, { prompt: 'x', nativeSessionId: id, agentId: 'agent-' + id }));
      assert.equal(result.errorKind, 'session');
      assert.match(result.error!, pattern);
    }
    assert.equal((await readLog(fx)).some((m) => m.method === 'turn/start' || m.method === 'thread/start'), false, 'no prompt and no new thread');
  } finally { await cleanup(fx, pool); }
});

test('a signed-in Codex account runs only a model and effort its own catalog lists; nothing is substituted', async () => {
  const fx = await fixture();
  const pool = new CodexAppServerPool();
  const account = (models: { slug: string; efforts?: string[] }[]) => ({ codexModelProvider: 'openai_chatgpt_plan', codexAccountModels: { account: 'plan-b', models } });
  try {
    const ok = await pool.runTurn(turn(fx, { prompt: 'one', model: 'gpt-a', thoughtLevel: 'medium', ...account([{ slug: 'gpt-a', efforts: ['medium'] }]) }));
    assert.equal(ok.response, 'echo:one', ok.error);
    const start = (await readLog(fx)).find((m) => m.method === 'thread/start');
    assert.equal(start.params.modelProvider, 'openai_chatgpt_plan');

    const noModel = await pool.runTurn(turn(fx, { prompt: 'two', agentId: 'other', nativeSessionId: ok.nativeSessionId, model: 'gpt-a', ...account([{ slug: 'gpt-b' }]) }));
    assert.equal(noModel.errorKind, 'model');
    assert.match(noModel.error!, /does not offer model gpt-a \(offers: gpt-b\)\. The model was not changed/);

    const noEffort = await pool.runTurn(turn(fx, { prompt: 'three', agentId: 'third', nativeSessionId: ok.nativeSessionId, model: 'gpt-a', thoughtLevel: 'high', ...account([{ slug: 'gpt-a', efforts: ['low', 'medium'] }]) }));
    assert.equal(noEffort.errorKind, 'model');
    assert.match(noEffort.error!, /does not offer reasoning effort high for gpt-a/);
    const turns = (await readLog(fx)).filter((m) => m.method === 'turn/start');
    assert.equal(turns.length, 1, 'only the first turn sent a prompt');
  } finally { await cleanup(fx, pool); }
});

test('a thread whose model provider is missing or wrong in either direction gets no prompt, even when retried on the same pool', async () => {
  const fx = await fixture();
  const plan = 'openai_chatgpt_plan';
  // `-c model_provider=` is the provider the process opens threads with when none is requested;
  // `fake_reply_provider` makes the fake report a provider regardless of the request.
  const launched = (cli: string[], overrides: Partial<AcpTurnRequest> & { prompt: string; agentId: string }): AcpTurnRequest => {
    const request = turn(fx, overrides);
    return { ...request, launch: { ...request.launch, args: [...request.launch.args, ...cli] }, launchKey: 'k:' + cli.join(' ') };
  };
  const pools: CodexAppServerPool[] = [];
  const cases: { name: string; cli: string[]; provider?: string; pattern: RegExp }[] = [
    { name: 'managed-on-default', cli: ['-c', 'fake_reply_provider="openai"'], provider: plan, pattern: /with model provider openai instead of openai_chatgpt_plan.*No prompt was sent/ },
    { name: 'managed-missing', cli: ['-c', 'fake_reply_provider=""'], provider: plan, pattern: /did not report the model provider.*No prompt was sent/ },
    { name: 'default-missing', cli: ['-c', 'fake_reply_provider=""'], pattern: /did not report the model provider.*No prompt was sent/ },
    // The Codex app login silently opening a thread on AgentMux's plan provider.
    { name: 'default-on-plan', cli: ['-c', 'model_provider="' + plan + '"'], pattern: /with model provider openai_chatgpt_plan instead of the Codex app login's provider.*No prompt was sent/ },
  ];
  try {
    for (const c of cases) {
      const pool = new CodexAppServerPool();
      pools.push(pool);
      const base = { agentId: 'agent-' + c.name, ...(c.provider ? { codexModelProvider: c.provider } : {}) };
      const first = await pool.runTurn(launched(c.cli, { prompt: 'start', ...base }));
      assert.equal(first.errorKind, 'session', c.name + ': ' + first.error);
      assert.match(first.error!, c.pattern, c.name);
      assert.equal(first.nativeSessionId, undefined, c.name + ': a rejected thread is never reported as the session');
      // Retry the thread the fake opened, twice, on the same pool and process: it is checked every time.
      const pid = (await readLog(fx)).filter((m) => m.method === 'thread/start').at(-1).pid;
      for (let i = 0; i < 2; i++) {
        const retry = await pool.runTurn(launched(c.cli, { prompt: 'retry', nativeSessionId: 'thr-' + pid + '-1', ...base }));
        assert.equal(retry.errorKind, 'session', c.name + ' retry: ' + retry.error);
        assert.match(retry.error!, c.pattern, c.name + ' retry');
      }
    }
    const log = await readLog(fx);
    assert.equal(log.filter((m) => m.method === 'turn/start').length, 0, 'no prompt was ever sent');
    assert.equal(log.filter((m) => m.method === 'thread/resume').length, cases.length * 2, 'every retry re-opened and re-checked the thread');

    // A provider the user configured for the Codex app login keeps working across turns, and a
    // plan thread reported with the plan provider runs.
    const own = new CodexAppServerPool();
    pools.push(own);
    const proxy = ['-c', 'model_provider="my_proxy"', '-c', 'model_providers.my_proxy.name="x"'];
    const custom = await own.runTurn(launched(proxy, { prompt: 'custom', agentId: 'agent-custom' }));
    assert.equal(custom.response, 'echo:custom', custom.error);
    const again = await own.runTurn(launched(proxy, { prompt: 'again', agentId: 'agent-custom', nativeSessionId: custom.nativeSessionId }));
    assert.equal(again.response, 'echo:again', again.error);
    const planned = await own.runTurn(launched([], { prompt: 'plan', agentId: 'agent-plan', codexModelProvider: plan }));
    assert.equal(planned.response, 'echo:plan', planned.error);
  } finally {
    for (const pool of pools) await pool.closeAll();
    await cleanup(fx);
  }
});
