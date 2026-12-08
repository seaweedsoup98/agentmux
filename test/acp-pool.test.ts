import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { AcpConnection, type AcpLaunch } from '../src/acp/connection.js';
import { AcpSessionPool, normalizeUpdate } from '../src/acp/pool.js';
import type { AcpTurnRequest, NormalizedUpdate, PermissionRequest } from '../src/transport.js';

// The fake agent is started as `node <script>` so the tests do not rely on shebangs (Windows).
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const TEST_TIMEOUT = { timeout: 60_000 };

interface Harness {
  dir: string;
  log: string;
  state: string;
  pool: AcpSessionPool;
  launch(env?: Record<string, string>): AcpLaunch;
  turn(overrides?: Partial<AcpTurnRequest>): AcpTurnRequest;
  calls(method?: string): Promise<any[]>;
}

let jobSeq = 0;

async function harness(t: TestContext, poolOptions: ConstructorParameters<typeof AcpSessionPool>[0] = { cancelGraceMs: 400 }, env: Record<string, string> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'agentmux-acp-'));
  const log = join(dir, 'calls.jsonl');
  const state = join(dir, 'state');
  const pool = new AcpSessionPool(poolOptions);
  t.after(async () => {
    await pool.closeAll();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  });
  const launch = (extra: Record<string, string> = {}): AcpLaunch => ({
    command: process.execPath,
    args: [FIXTURE],
    cwd: dir,
    env: { ...process.env, FAKE_ACP_LOG: log, FAKE_ACP_STATE: state, ...env, ...extra },
  });
  return {
    dir, log, state, pool, launch,
    turn: (overrides = {}) => ({
      agentId: 'agent-1', jobId: 'job-' + ++jobSeq, launch: launch(), launchKey: 'key-1',
      prompt: 'hello', access: 'workspace-write', mode: 'accept-edits', timeoutMs: 20_000, ...overrides,
    }),
    calls: async (method?: string) => {
      let text = '';
      try { text = await readFile(log, 'utf8'); } catch { /* nothing logged yet */ }
      const all = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      return method ? all.filter((m) => m.method === method) : all;
    },
  };
}

function pidOf(response: string | undefined): number {
  const match = /pid=(\d+)/.exec(response ?? '');
  assert.ok(match, 'response has no pid: ' + response);
  return Number(match[1]);
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function collect(): { updates: NormalizedUpdate[]; onUpdate: (u: NormalizedUpdate) => void } {
  const updates: NormalizedUpdate[] = [];
  return { updates, onUpdate: (u) => updates.push(u) };
}

// ---------------------------------------------------------------------------
// Sessions and streaming

test('new session streams the response and normalized plan, tool and usage updates', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const { updates, onUpdate } = collect();
  const sessions: { id: string; models: number }[] = [];
  const result = await h.pool.runTurn(h.turn({
    prompt: 'hello there', onUpdate,
    onSession: (id, catalog) => { sessions.push({ id, models: catalog.models.length }); },
  }));

  assert.equal(result.error, undefined, result.error);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.canceled, false);
  assert.equal(result.timedOut, false);
  assert.match(result.nativeSessionId ?? '', /^sess-/);
  assert.match(result.response ?? '', /^Hello from fake agent\. turn=1 pid=\d+ echo=hello there$/);
  assert.deepEqual(sessions, [{ id: result.nativeSessionId!, models: 8 }]);
  assert.equal(result.catalog?.models.length, 8);
  assert.deepEqual(result.configWarnings, []);

  assert.deepEqual(updates.find((u) => u.kind === 'plan'), { kind: 'plan', entries: [
    { content: 'Read the prompt', status: 'completed' }, { content: 'Reply', status: 'in_progress' },
  ] });
  assert.deepEqual(updates.filter((u) => u.kind === 'tool'), [
    { kind: 'tool', id: 'tool-1', title: 'Read README.md', toolKind: 'read', status: 'pending' },
    { kind: 'tool', id: 'tool-1', status: 'in_progress' },
    { kind: 'tool', id: 'tool-1', status: 'completed' },
  ]);
  assert.deepEqual(updates.find((u) => u.kind === 'usage'), { kind: 'usage', used: 1200, size: 200000, cost: { amount: 0.01, currency: 'USD' } });
  assert.equal(updates.filter((u) => u.kind === 'message').map((u) => (u as { text: string }).text).join(''), result.response);

  const [init] = await h.calls('initialize');
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  const [created] = await h.calls('session/new');
  assert.deepEqual(created.params, { cwd: h.dir, mcpServers: [] });
  const [prompt] = await h.calls('session/prompt');
  assert.deepEqual(prompt.params, { sessionId: result.nativeSessionId, prompt: [{ type: 'text', text: 'hello there' }] });
});

test('reuses one agent process and session across turns', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const first = await h.pool.runTurn(h.turn({ prompt: 'one' }));
  assert.equal(h.pool.activeCount(), 0);
  const second = await h.pool.runTurn(h.turn({ prompt: 'two', nativeSessionId: first.nativeSessionId }));
  assert.equal(second.error, undefined, second.error);
  assert.equal(pidOf(second.response), pidOf(first.response));
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  assert.match(second.response ?? '', /turn=2 .*echo=two$/);
  const third = await h.pool.runTurn(h.turn({ prompt: 'three', nativeSessionId: first.nativeSessionId }));
  assert.equal(pidOf(third.response), pidOf(first.response));
  assert.match(third.response ?? '', /turn=3 /);
  // No requested session (a first run or handoff) always starts a new one in the same process.
  const fresh = await h.pool.runTurn(h.turn({ prompt: 'four' }));
  assert.equal(pidOf(fresh.response), pidOf(first.response));
  assert.notEqual(fresh.nativeSessionId, first.nativeSessionId);
  assert.equal((await h.calls('initialize')).length, 1);
  assert.equal((await h.calls('session/new')).length, 2);
  assert.equal((await h.calls('session/load')).length, 0);
  // The access mode is selected once per session and not re-sent while unchanged.
  assert.equal((await h.calls('session/set_config_option')).length, 2);
});

test('ignores stdout noise, other sessions and keeps thoughts out of the response', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_STARTUP: 'noise' });
  const { updates, onUpdate } = collect();
  const result = await h.pool.runTurn(h.turn({ prompt: 'NOISE OTHER_SESSION THINK', onUpdate }));
  assert.equal(result.error, undefined, result.error);
  assert.doesNotMatch(result.response ?? '', /LEAKED|thinking about it/);
  assert.ok(updates.some((u) => u.kind === 'thought'));
});

test('a changed launch key restarts the agent process', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const first = await h.pool.runTurn(h.turn());
  const second = await h.pool.runTurn(h.turn({ launchKey: 'key-2' }));
  assert.equal(second.error, undefined, second.error);
  assert.notEqual(pidOf(second.response), pidOf(first.response));
  await waitFor(() => !isAlive(pidOf(first.response)), 10_000, 'old process to exit');
});

test('idle agent processes are closed and the next turn starts a new one', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, { idleMs: 100, cancelGraceMs: 400 });
  const first = await h.pool.runTurn(h.turn());
  await waitFor(() => !isAlive(pidOf(first.response)), 10_000, 'idle process to exit');
  const second = await h.pool.runTurn(h.turn({ nativeSessionId: first.nativeSessionId }));
  assert.equal(second.error, undefined, second.error);
  assert.notEqual(pidOf(second.response), pidOf(first.response));
  assert.equal((await h.calls('session/load')).length, 1);
});

// ---------------------------------------------------------------------------
// Resume and load

test('resumes with session/resume when the agent advertises it', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CAPS: JSON.stringify({ loadSession: true, sessionCapabilities: { resume: {} } }) });
  const first = await h.pool.runTurn(h.turn({ prompt: 'first' }));
  await h.pool.closeAgent('agent-1');
  const { updates, onUpdate } = collect();
  const second = await h.pool.runTurn(h.turn({ prompt: 'second', nativeSessionId: first.nativeSessionId, onUpdate }));
  assert.equal(second.error, undefined, second.error);
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  assert.notEqual(pidOf(second.response), pidOf(first.response));
  assert.match(second.response ?? '', /turn=2 .*echo=second$/);
  const [resume] = await h.calls('session/resume');
  assert.deepEqual(resume.params, { sessionId: first.nativeSessionId, cwd: h.dir, mcpServers: [] });
  assert.equal((await h.calls('session/load')).length, 0);
  assert.equal((await h.calls('session/new')).length, 1);
  assert.equal(second.catalog?.models.length, 8);
  assert.ok(updates.some((u) => u.kind === 'usage'));
});

test('loads with session/load and keeps replayed history out of the response and updates', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const first = await h.pool.runTurn(h.turn({ prompt: 'first prompt' }));
  await h.pool.closeAgent('agent-1');
  const { updates, onUpdate } = collect();
  const second = await h.pool.runTurn(h.turn({ prompt: 'second prompt', nativeSessionId: first.nativeSessionId, onUpdate }));
  assert.equal(second.error, undefined, second.error);
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  assert.match(second.response ?? '', /^Hello from fake agent\. turn=2 pid=\d+ echo=second prompt$/);
  assert.doesNotMatch(second.response ?? '', /first prompt/);
  assert.ok(!updates.some((u) => u.kind === 'tool' && u.id === 'replayed-tool'), 'replayed tool call leaked');
  assert.ok(!updates.some((u) => u.kind === 'usage' && u.used === 1), 'replayed usage leaked');
  assert.equal(updates.filter((u) => u.kind === 'message').map((u) => (u as { text: string }).text).join(''), second.response);
  assert.equal((await h.calls('session/load')).length, 1);
  assert.equal((await h.calls('session/resume')).length, 0);
});

test('resume failures are session errors, not crashes', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const unknown = await h.pool.runTurn(h.turn({ nativeSessionId: 'sess-does-not-exist' }));
  assert.equal(unknown.errorKind, 'session');
  assert.match(unknown.error ?? '', /Could not resume native session sess-does-not-exist: session\/load: Unknown session/);
  assert.equal((await h.calls('session/prompt')).length, 0);

  const noResume = await harness(t, undefined, { FAKE_ACP_CAPS: '{}' });
  const result = await noResume.pool.runTurn(noResume.turn({ nativeSessionId: 'sess-x' }));
  assert.equal(result.errorKind, 'session');
  assert.match(result.error ?? '', /cannot resume or load/);
});

test('a crash while resuming is an exit, not a lost session', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const first = await h.pool.runTurn(h.turn());
  await h.pool.closeAgent('agent-1');
  const crashed = await h.pool.runTurn(h.turn({ nativeSessionId: first.nativeSessionId, launch: h.launch({ FAKE_ACP_CRASH_ON: 'session/load' }), launchKey: 'crashy' }));
  assert.equal(crashed.errorKind, 'exited');
  assert.match(crashed.error ?? '', /fatal: crashed in session\/load/);
  // The native session is intact and resumes once the agent works again.
  const resumed = await h.pool.runTurn(h.turn({ nativeSessionId: first.nativeSessionId }));
  assert.equal(resumed.error, undefined, resumed.error);
  assert.match(resumed.response ?? '', /turn=2 /);
});

test('a crash while applying the model is an exit, not a model error', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CRASH_ON: 'session/set_config_option' });
  const result = await h.pool.runTurn(h.turn({ access: 'read-only', model: 'gemini-4-carbon' }));
  assert.equal(result.errorKind, 'exited');
  assert.match(result.error ?? '', /ACP agent exited/);
});

test('concurrent turns for one agent share initialization and never run twice', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CAPS: JSON.stringify({ sessionCapabilities: { resume: {} } }) });
  const seed = await h.pool.runTurn(h.turn({ prompt: 'seed' }));
  await h.pool.closeAgent('agent-1');
  // Both turns start before the new process has answered initialize.
  const [a, b] = await Promise.all([
    h.pool.runTurn(h.turn({ prompt: 'a', nativeSessionId: seed.nativeSessionId })),
    h.pool.runTurn(h.turn({ prompt: 'b', nativeSessionId: seed.nativeSessionId })),
  ]);
  const ok = [a, b].filter((r) => !r.error);
  const busy = [a, b].filter((r) => r.error);
  assert.equal(ok.length, 1, JSON.stringify([a.error, b.error]));
  assert.equal(busy[0].errorKind, 'protocol');
  assert.match(busy[0].error ?? '', /already has an active turn/);
  assert.equal((await h.calls('initialize')).length, 2);
});

test('rejects a second turn while one is active instead of restarting the agent', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  let started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  const slow = h.turn({ prompt: 'SLOW', onUpdate: (u) => { if (u.kind === 'message') started(); } });
  const first = h.pool.runTurn(slow);
  await running;
  assert.equal(h.pool.activeCount(), 1);
  const second = await h.pool.runTurn(h.turn({ launchKey: 'different' }));
  assert.match(second.error ?? '', /already has an active turn/);
  assert.equal(h.pool.cancel(slow.jobId), true);
  const done = await first;
  assert.equal(done.canceled, true);
  assert.equal(done.stopReason, 'cancelled');
});

// ---------------------------------------------------------------------------
// Configuration

test('applies the requested mode, model and thought level through set_config_option', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const result = await h.pool.runTurn(h.turn({ prompt: 'STATUS', access: 'read-only', mode: 'plan', model: 'claude-opus-5-5', thoughtLevel: 'xhigh' }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.response, 'model=claude-opus-5-5 thought=xhigh mode=plan');
  assert.deepEqual(result.catalog?.current, { model: 'claude-opus-5-5', thoughtLevel: 'xhigh', mode: 'plan' });
  assert.deepEqual(result.configWarnings, []);
  const sets = (await h.calls('session/set_config_option')).map((c) => [c.params.configId, c.params.value]);
  assert.deepEqual(sets, [['mode', 'plan'], ['model', 'claude-opus-5-5'], ['thought_level', 'xhigh']]);

  // A later turn only sends what changed.
  const full = await h.pool.runTurn(h.turn({ prompt: 'STATUS', access: 'full', mode: 'auto', model: 'claude-opus-5-5', thoughtLevel: 'low', nativeSessionId: result.nativeSessionId }));
  assert.equal(full.response, 'model=claude-opus-5-5 thought=low mode=auto');
  const later = (await h.calls('session/set_config_option')).slice(3).map((c) => [c.params.configId, c.params.value]);
  assert.deepEqual(later, [['mode', 'auto'], ['thought_level', 'low']]);
});

test('a mode the agent does not offer stops the turn before its prompt', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const result = await h.pool.runTurn(h.turn({ prompt: 'never sent', access: 'read-only', mode: 'read-only' }));
  assert.equal(result.errorKind, 'agent');
  assert.match(result.error ?? '', /^Agent does not offer the read-only mode that AgentMux uses for read-only access \(modes: default, accept-edits, auto, plan\)/);
  assert.equal((await h.calls('session/prompt')).length, 0);
});

test('codex-acp: fixed modes per access and a warning for the missing thought level option', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CATALOG: 'codex' });
  const result = await h.pool.runTurn(h.turn({ prompt: 'STATUS', mode: 'workspace-write', model: 'gpt-6-luna', thoughtLevel: 'high' }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.response, 'model=gpt-6-luna thought=undefined mode=workspace-write');
  assert.deepEqual(result.configWarnings, ['Agent exposes no thought level option; high was not applied']);
  const full = await h.pool.runTurn(h.turn({ prompt: 'STATUS', access: 'full', mode: 'agent-full-access', nativeSessionId: result.nativeSessionId }));
  assert.equal(full.response, 'model=gpt-6-luna thought=undefined mode=agent-full-access');
  // collaboration_mode is never touched.
  assert.ok((await h.calls('session/set_config_option')).every((c) => c.params.configId !== 'collaboration_mode'));
});

test('legacy agents are configured with session/set_mode and session/set_model', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CATALOG: 'legacy' });
  const { updates, onUpdate } = collect();
  const result = await h.pool.runTurn(h.turn({ prompt: 'STATUS', access: 'read-only', mode: 'read-only', model: 'gpt-6-luna[high]', onUpdate }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.response, 'model=gpt-6-luna[high] thought=undefined mode=read-only');
  assert.deepEqual((await h.calls('session/set_mode')).map((c) => c.params), [{ sessionId: result.nativeSessionId, modeId: 'read-only' }]);
  assert.deepEqual((await h.calls('session/set_model')).map((c) => c.params), [{ sessionId: result.nativeSessionId, modelId: 'gpt-6-luna[high]' }]);
  assert.equal((await h.calls('session/set_config_option')).length, 0);
  assert.ok(updates.some((u) => u.kind === 'mode' && u.mode === 'read-only'));
});

test('a refused mode or model stops the turn; a refused thought level is a warning', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_FAIL_CONFIG: 'mode,thought_level' });
  const refused = await h.pool.runTurn(h.turn({ prompt: 'never sent' }));
  assert.equal(refused.errorKind, 'agent');
  assert.match(refused.error ?? '', /^Could not select agent mode accept-edits for workspace-write access: .*Refusing to change mode/);
  assert.equal((await h.calls('session/prompt')).length, 0);

  // The mode the session is already in needs no change.
  const result = await h.pool.runTurn(h.turn({ prompt: 'STATUS', access: 'read-only', mode: 'default', model: 'gemini-4-carbon', thoughtLevel: 'low' }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.response, 'model=gemini-4-carbon thought=high mode=default');
  assert.equal(result.configWarnings.length, 1);
  assert.match(result.configWarnings[0], /^Could not select thought level low: .*Refusing to change thought_level \(available: low, medium, high, xhigh\)$/);

  const bad = await h.pool.runTurn(h.turn({ prompt: 'never sent', access: 'read-only', mode: 'default', model: 'gemini-9-imaginary' }));
  assert.equal(bad.errorKind, 'model');
  assert.match(bad.error ?? '', /^Could not select model gemini-9-imaginary: .*Invalid value .*\(available: gemini-4-neon, /);
  assert.equal((await h.calls('session/prompt')).length, 1);
});

test('a model without thought levels drops the level instead of sending one the agent rejects', TEST_TIMEOUT, async (t) => {
  // AGY leaves the thought_level option out while Orchestrator (Neon) is selected.
  const h = await harness(t, undefined, { FAKE_ACP_LEVELLESS: 'gemini-pro-orchestrator-neon' });
  const result = await h.pool.runTurn(h.turn({ prompt: 'STATUS', model: 'gemini-pro-orchestrator-neon', thoughtLevel: 'xhigh' }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.response, 'model=gemini-pro-orchestrator-neon thought=high mode=accept-edits');
  assert.deepEqual(result.configWarnings, ['gemini-pro-orchestrator-neon has no thought level setting; xhigh was not applied']);
  const levelCalls = (await h.calls('session/set_config_option')).filter((c) => c.params.configId === 'thought_level');
  assert.equal(levelCalls.length, 0, 'the rejected level is not sent');

  // Back on a model with levels, the option returns and the level is applied.
  const next = await h.pool.runTurn(h.turn({ prompt: 'STATUS', model: 'gemini-4-neon', thoughtLevel: 'xhigh', nativeSessionId: result.nativeSessionId }));
  assert.equal(next.response, 'model=gemini-4-neon thought=xhigh mode=accept-edits');
  assert.deepEqual(next.configWarnings, []);
});

test('legacy set_mode and set_model failures stop the turn', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CATALOG: 'legacy', FAKE_ACP_FAIL_CONFIG: 'set_mode,set_model' });
  const mode = await h.pool.runTurn(h.turn({ access: 'read-only', mode: 'read-only', model: 'gpt-6-luna[high]' }));
  assert.equal(mode.errorKind, 'agent');
  assert.match(mode.error ?? '', /Could not select agent mode read-only for read-only access: session\/set_mode: Refusing/);
  const model = await h.pool.runTurn(h.turn({ access: 'read-only', mode: undefined, model: 'gpt-6-luna[high]' }));
  assert.equal(model.errorKind, 'model');
  assert.match(model.error ?? '', /Could not select model gpt-6-luna\[high\]: session\/set_model: Refusing to change model/);
});

test('an agent without model selection rejects an explicit model', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CATALOG: 'bare' });
  const plain = await h.pool.runTurn(h.turn({ mode: undefined }));
  assert.equal(plain.error, undefined, plain.error);
  assert.deepEqual(plain.configWarnings, []);
  const result = await h.pool.runTurn(h.turn({ mode: undefined, model: 'anything', thoughtLevel: 'high' }));
  assert.equal(result.errorKind, 'model');
  assert.match(result.error ?? '', /agent exposes no model selection/);
});

test('config_option_update and current_mode_update refresh the catalog', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const { updates, onUpdate } = collect();
  const result = await h.pool.runTurn(h.turn({ prompt: 'CONFIG_UPDATE', onUpdate }));
  assert.equal(result.error, undefined, result.error);
  const config = updates.find((u) => u.kind === 'config');
  assert.ok(config && config.kind === 'config');
  assert.equal(config.catalog.current.thoughtLevel, 'low');
  assert.ok(updates.some((u) => u.kind === 'mode' && u.mode === 'plan'));
  assert.equal(result.catalog?.current.thoughtLevel, 'low');
  assert.equal(result.catalog?.current.mode, 'plan');
  assert.equal(result.catalog?.models.length, 8);
});

// ---------------------------------------------------------------------------
// Permissions

const permissionTurn = (h: Harness, onPermission?: AcpTurnRequest['onPermission']) => h.turn({ prompt: 'ASK_PERMISSION', onPermission });

test('permission requests are routed to onPermission', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const seen: PermissionRequest[] = [];
  const result = await h.pool.runTurn(permissionTurn(h, (request) => { seen.push(request); return { outcome: 'selected', optionId: 'allow-once' }; }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.response, 'permission: selected allow-once');
  assert.deepEqual(seen, [{
    toolCall: { toolCallId: 'perm-tool', title: 'Write notes.txt', kind: 'edit', locations: [{ path: 'notes.txt' }], rawInput: { path: 'notes.txt' } },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  }]);
  const answer = (await h.calls()).find((m) => m.id === 'agent-1' && m.method === undefined);
  assert.deepEqual(answer.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
});

test('invalid, failing or missing permission decisions answer cancelled', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const invalid = await h.pool.runTurn(permissionTurn(h, () => ({ outcome: 'selected', optionId: 'bogus' })));
  assert.equal(invalid.response, 'permission: cancelled');
  const thrown = await h.pool.runTurn(permissionTurn(h, () => { throw new Error('rule failed'); }));
  assert.equal(thrown.response, 'permission: cancelled');
  const missing = await h.pool.runTurn(permissionTurn(h));
  assert.equal(missing.response, 'permission: cancelled');
  const rejected = await h.pool.runTurn(permissionTurn(h, () => ({ outcome: 'selected', optionId: 'reject-once' })));
  assert.equal(rejected.response, 'permission: selected reject-once');
  for (const result of [invalid, thrown, missing, rejected]) assert.equal(result.stopReason, 'end_turn');
});

// ---------------------------------------------------------------------------
// Cancel, timeout, crash

test('cancel sends session/cancel and the agent stops with cancelled', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  assert.equal(h.pool.cancel('job-unknown'), false);
  const request = h.turn({ prompt: 'SLOW', onUpdate: (u) => { if (u.kind === 'message') h.pool.cancel(request.jobId); } });
  const result = await h.pool.runTurn(request);
  assert.equal(result.canceled, true);
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(result.error, undefined);
  assert.equal(result.response, 'working...');
  assert.deepEqual((await h.calls('session/cancel')).map((c) => c.params), [{ sessionId: result.nativeSessionId }]);
  const next = await h.pool.runTurn(h.turn());
  assert.equal(next.error, undefined, next.error);
  assert.equal((await h.calls('initialize')).length, 1, 'the process is reused after a clean cancel');
  assert.equal(h.pool.cancel(request.jobId), false);
});

test('cancel during startup never sends a prompt', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const request = h.turn();
  const pending = h.pool.runTurn(request);
  assert.equal(h.pool.cancel(request.jobId), true);
  const result = await pending;
  assert.equal(result.canceled, true);
  assert.match(result.error ?? '', /Canceled before the prompt was sent/);
  assert.equal(result.errorKind, undefined);
  assert.equal((await h.calls('session/prompt')).length, 0);
});

test('timeout cancels the turn', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const result = await h.pool.runTurn(h.turn({ prompt: 'SLOW', timeoutMs: 300 }));
  assert.equal(result.timedOut, true);
  assert.equal(result.error, 'ACP turn timed out');
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(result.response, 'working...');
  assert.equal((await h.calls('session/cancel')).length, 1);
});

test('a non-positive timeout means no timeout', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const result = await h.pool.runTurn(h.turn({ timeoutMs: 0 }));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.timedOut, false);
});

test('an agent that ignores cancel is killed after the grace period', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, { cancelGraceMs: 300 });
  const hung = await h.pool.runTurn(h.turn({ prompt: 'HANG', timeoutMs: 200 }));
  assert.equal(hung.timedOut, true);
  assert.equal(hung.errorKind, 'exited');
  assert.match(hung.error ?? '', /^ACP turn timed out; the agent ignored session\/cancel and was terminated$/);
  assert.equal(hung.response, 'working...');

  const next = await h.pool.runTurn(h.turn());
  assert.equal(next.error, undefined, next.error);
  assert.equal((await h.calls('initialize')).length, 2, 'a new process was started');

  const ignoring = await harness(t, { cancelGraceMs: 300 }, { FAKE_ACP_IGNORE_CANCEL: '1' });
  const request = ignoring.turn({ prompt: 'SLOW', onUpdate: (u) => { if (u.kind === 'message') ignoring.pool.cancel(request.jobId); } });
  const started = Date.now();
  const canceled = await ignoring.pool.runTurn(request);
  assert.ok(Date.now() - started < 10_000, 'the kill happened after the grace period, not the agent fallback');
  assert.equal(canceled.canceled, true);
  assert.equal(canceled.errorKind, 'exited');
  assert.match(canceled.error ?? '', /^ACP turn canceled; the agent ignored session\/cancel and was terminated$/);
});

test('an agent crash mid-turn is reported as exited and the next turn restarts it', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const first = await h.pool.runTurn(h.turn());
  const crashed = await h.pool.runTurn(h.turn({ prompt: 'CRASH', nativeSessionId: first.nativeSessionId }));
  assert.equal(crashed.errorKind, 'exited');
  assert.match(crashed.error ?? '', /ACP agent exited \(code 3\): fatal: simulated crash/);
  assert.match(crashed.stderr, /simulated crash/);
  assert.equal(crashed.response, 'about to crash');
  assert.equal(crashed.nativeSessionId, first.nativeSessionId);
  assert.equal(h.pool.activeCount(), 0);
  await waitFor(() => !isAlive(pidOf(first.response)), 10_000, 'crashed process to exit');

  const next = await h.pool.runTurn(h.turn({ nativeSessionId: first.nativeSessionId }));
  assert.equal(next.error, undefined, next.error);
  assert.notEqual(pidOf(next.response), pidOf(first.response));
  assert.equal(next.nativeSessionId, first.nativeSessionId);
  assert.match(next.response ?? '', /turn=2 /, 'the crashed turn left no history; the session continues');
});

test('stop reasons other than end_turn are typed failures', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const refused = await h.pool.runTurn(h.turn({ prompt: 'REFUSE' }));
  assert.equal(refused.errorKind, 'agent');
  assert.equal(refused.error, 'Agent stopped: refusal');
  assert.equal(refused.response, 'I will not do that.');
  const truncated = await h.pool.runTurn(h.turn({ prompt: 'MAX_TOKENS' }));
  assert.equal(truncated.error, 'Agent stopped: max_tokens');
  const none = await h.pool.runTurn(h.turn({ prompt: 'NO_STOP' }));
  assert.equal(none.errorKind, 'protocol');
  assert.equal(none.error, 'ACP prompt returned no stop reason');
  const failed = await h.pool.runTurn(h.turn({ prompt: 'PROMPT_ERROR' }));
  assert.equal(failed.errorKind, 'protocol');
  assert.match(failed.error ?? '', /session\/prompt: Prompt failed on purpose/);
  const next = await h.pool.runTurn(h.turn());
  assert.equal(next.error, undefined, next.error);
  assert.equal((await h.calls('initialize')).length, 1, 'agent-side errors do not restart the process');
});

// ---------------------------------------------------------------------------
// Startup failures and probe

test('protocol version mismatch is a protocol error and the process is closed', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_PROTOCOL: '2' });
  const result = await h.pool.runTurn(h.turn());
  assert.equal(result.errorKind, 'protocol');
  assert.match(result.error ?? '', /Unsupported ACP protocol version 2 \(agentmux supports 1\)/);
  assert.equal((await h.calls('session/new')).length, 0);
  assert.equal(h.pool.activeCount(), 0);
});

test('an agent that dies during startup is reported as exited with its stderr', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_STARTUP: 'crash' });
  const result = await h.pool.runTurn(h.turn());
  assert.equal(result.errorKind, 'exited');
  assert.match(result.error ?? '', /fatal: cannot start/);

  const missing = await h.pool.runTurn(h.turn({ agentId: 'missing', launch: { command: join(h.dir, 'no-such-agent'), args: [], cwd: h.dir } }));
  assert.equal(missing.errorKind, 'exited');
  assert.ok(missing.error);
});

test('probe reads the catalog without prompting and closes the probe session', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CAPS: JSON.stringify({ loadSession: true, sessionCapabilities: { close: {} } }) });
  const probe = await AcpSessionPool.probe(h.launch(), 20_000);
  assert.deepEqual(probe.agentInfo, { name: 'fake-acp-agent', version: '9.9.9' });
  assert.deepEqual(probe.authMethods, ['fake-login']);
  assert.equal(probe.catalog.models.length, 8);
  assert.deepEqual(probe.catalog.current, { model: 'gemini-4-neon', thoughtLevel: 'high', mode: 'default' });
  const [created] = await h.calls('session/new');
  assert.ok(created);
  assert.equal((await h.calls('session/close')).length, 1);
  assert.equal((await h.calls('session/prompt')).length, 0);

  const codex = await AcpSessionPool.probe(h.launch({ FAKE_ACP_CATALOG: 'codex', FAKE_ACP_CAPS: '{}' }), 20_000);
  assert.deepEqual(codex.catalog.models.map((m) => m.value), ['gpt-6.2-astra', 'gpt-6-luna', 'gpt-5.6-luna']);
  assert.equal((await h.calls('session/close')).length, 1, 'session/close is only sent when advertised');
});

test('probe learns the thought levels of every model and restores the current model', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_LEVELLESS: 'gemini-pro-orchestrator-neon,claude-opus-5-5' });
  const probe = await AcpSessionPool.probe(h.launch(), 20_000);
  const levels = probe.catalog.modelThoughtLevels!;
  assert.deepEqual(levels['gemini-pro-orchestrator-neon'], [], 'a model whose config has no thought_level option has no levels');
  assert.deepEqual(levels['claude-opus-5-5'], []);
  assert.deepEqual(levels['gemini-4-neon'], ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(levels['gemini-4-carbon'], ['low', 'medium', 'high', 'xhigh']);
  assert.equal(Object.keys(levels).length, 8);
  assert.deepEqual(probe.catalog.thoughtLevels.map((l) => l.value), ['low', 'medium', 'high', 'xhigh'], 'the union is kept');
  assert.equal(probe.catalog.configIds.thoughtLevel, 'thought_level');
  const switches = (await h.calls('session/set_config_option')).map((c: any) => c.params.value);
  assert.equal(switches.at(-1), 'gemini-4-neon', 'the probe session is switched back to its original model');
  assert.equal((await h.calls('session/prompt')).length, 0, 'no prompt is sent');
});

test('probe keeps the union when model switches fail', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_FAIL_CONFIG: 'model' });
  const probe = await AcpSessionPool.probe(h.launch(), 20_000);
  assert.deepEqual(probe.catalog.modelThoughtLevels, { 'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'] }, 'only the current model is known');
  assert.equal(probe.catalog.thoughtLevels.length, 4);
});

test('probe stops switching models at the first hung switch and still returns the catalog', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_HANG_CONFIG: 'model' });
  const started = Date.now();
  const probe = await AcpSessionPool.probe(h.launch(), 60_000);
  assert.ok(Date.now() - started < 15_000, 'one timed-out switch ends the pass instead of waiting on every model');
  assert.equal(probe.catalog.models.length, 8);
  assert.deepEqual(probe.catalog.modelThoughtLevels, { 'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'] });
});

test('probe reports protocol mismatches and startup crashes', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  await assert.rejects(AcpSessionPool.probe(h.launch({ FAKE_ACP_PROTOCOL: '2' }), 20_000), /Unsupported ACP protocol version 2/);
  await assert.rejects(AcpSessionPool.probe(h.launch({ FAKE_ACP_STARTUP: 'crash' }), 20_000), /fatal: cannot start/);
});

// ---------------------------------------------------------------------------
// Connection and normalization details

test('AcpConnection answers unknown agent requests and rejects pending requests on exit', TEST_TIMEOUT, async (t) => {
  const h = await harness(t);
  const conn = new AcpConnection(h.launch());
  t.after(() => conn.close());
  const init = await conn.request('initialize', { protocolVersion: 1 }, 10_000);
  assert.equal(init.protocolVersion, 1);
  await assert.rejects(conn.request('no/such/method', {}, 10_000), (error: any) => error.code === -32601 && /no\/such\/method: Method not found/.test(error.message));
  const created = await conn.request('session/new', { cwd: h.dir, mcpServers: [] }, 10_000);
  // No permission handler is registered: the agent receives a method-not-supported error.
  const pending = conn.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'CRASH' }] });
  await assert.rejects(pending, /ACP agent exited/);
  assert.equal(conn.alive, false);
  await assert.rejects(conn.request('initialize', {}), /ACP agent exited/);
});

test('normalizeUpdate maps ACP session updates', () => {
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'x' } }), undefined);
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'tool_call', toolCallId: 't' }), { kind: 'tool', id: 't', status: 'pending' });
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't' }), { kind: 'tool', id: 't' });
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'tool_call', title: 'no id' }), undefined);
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'plan_removed' }), { kind: 'plan', entries: [] });
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'plan', entries: [{ content: 'x' }, { status: 'done' }] }), { kind: 'plan', entries: [{ content: 'x', status: 'pending' }] });
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'usage_update', used: 5, size: 10, cost: { amount: 'free' } }), { kind: 'usage', used: 5, size: 10 });
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'usage_update', used: '5', size: 10 }), undefined);
  assert.deepEqual(normalizeUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] }), undefined);
});

test('MCP servers given for a turn are passed to new and resumed sessions', TEST_TIMEOUT, async (t) => {
  const h = await harness(t, undefined, { FAKE_ACP_CAPS: JSON.stringify({ loadSession: true, sessionCapabilities: { resume: {} } }) });
  const mcpServers = [{ name: 'agentmux', command: process.execPath, args: ['/agentmux/dist/index.js'], env: [{ name: 'AGENTMUX_AGENT_ID', value: 'a_1' }] }];
  const first = await h.pool.runTurn(h.turn({ prompt: 'one', mcpServers }));
  const [created] = await h.calls('session/new');
  assert.deepEqual(created.params.mcpServers, mcpServers);
  await h.pool.closeAgent('agent-1');
  await h.pool.runTurn(h.turn({ prompt: 'two', mcpServers, nativeSessionId: first.nativeSessionId }));
  const [resumed] = await h.calls('session/resume');
  assert.deepEqual(resumed.params.mcpServers, mcpServers);
});
