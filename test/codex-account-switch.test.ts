import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCatalog } from '../src/acp/catalog.js';
import { CATALOG_VERSION } from '../src/agent-upkeep.js';
import { registryPath, updateRegistry, type RegisteredAgent } from '../src/agents.js';
import { assertNoCodexTurn, enrollCodex, switchCodex, type CodexAccountDeps } from '../src/cli/codex-accounts.js';
import { CodexLoginStore, selectedCodexLogin } from '../src/codex-login.js';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { writeProtocolCommand } from './helpers.js';
import { startMockSiwc, type MockSiwc } from './siwc-mock.js';

/** Codex account switching end to end with mocks for the external services only: the AgentMux
 * runtime, Codex app-server pool, credential store (real Windows DPAPI), OAuth client and CLI
 * switch logic are the product code. The fake app-server keeps a thread's model provider like
 * Codex 0.177 and logs a digest of the token each process received. */

const APP_SERVER = fileURLToPath(new URL('./fixtures/fake-codex-app-server.cjs', import.meta.url));
const digest = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 12);

interface X { root: string; cwd: string; log: string; threads: string; store: StateStore; manager: AgentManager; mock: MockSiwc; deps: CodexAccountDeps }

async function fixture(run: (x: X) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-codex-switch-'));
  const bin = join(root, 'bin'), cwd = join(root, 'repo'), log = join(root, 'app-server.jsonl'), threads = join(root, 'threads.json');
  await mkdir(bin); await mkdir(cwd); await writeFile(log, '');
  await writeProtocolCommand(bin, 'codex', APP_SERVER, [log], true);
  const statePath = join(root, 'state.json');
  const catalog = parseCatalog({ configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: 'gpt-a', options: [{ value: 'gpt-a', name: 'GPT-A' }, { value: 'gpt-b', name: 'GPT-B' }] },
  ] });
  await updateRegistry(registryPath(statePath), (registry) => {
    const now = new Date().toISOString();
    registry.agents.codex = { id: 'codex', kind: 'codex', enabled: true, defaults: { model: 'gpt-a' }, catalog, catalogVersion: CATALOG_VERSION,
      registeredAt: now, updatedAt: now } as RegisteredAgent;
  });
  const mock = await startMockSiwc();
  mock.models = [{ slug: 'gpt-a', efforts: ['low', 'medium', 'high'] }];
  const old = { ...process.env };
  process.env.PATH = [bin, dirname(process.execPath), ...(process.env.SystemRoot ? [join(process.env.SystemRoot, 'System32')] : [])].join(delimiter);
  for (const key of ['AGENTMUX_CODEX_PATH', 'AGENTMUX_CLAUDE_PATH', 'AGENTMUX_AGY_PATH', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete process.env[key];
  process.env.AGENTMUX_HOME = join(root, 'home');
  process.env.AGENTMUX_CODEX_OAUTH_TEST_ISSUER = mock.issuer;
  process.env.FAKE_CODEX_THREADS = threads;
  // A competing credential in the parent must never reach a plan-token process.
  process.env.CODEX_ACCESS_TOKEN = 'parent-token';
  const store = new StateStore(statePath);
  const manager = await AgentManager.create(store);
  const deps: CodexAccountDeps = {
    store: new CodexLoginStore(), selectionDir: root, defaultIdentity: async () => 'desktop@example.invalid',
    assertIdle: () => assertNoCodexTurn(store), openBrowser: (url) => mock.browser(url),
  };
  try { await run({ root, cwd, log, threads, store, manager, mock, deps }); }
  finally {
    for (const agent of await manager.list().catch(() => [])) await manager.kill(agent.id).catch(() => undefined);
    await manager.shutdown().catch(() => undefined);
    await mock.close();
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  }
}

async function messages(x: X): Promise<any[]> {
  return (await readFile(x.log, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const quiet = { stdout: () => {}, stderr: () => {}, isStdinTTY: () => false } as any;

async function terminal(x: X, jobId: string) {
  const waited = await x.manager.wait([jobId], 30_000);
  assert.equal(waited.timedOut, false);
  return waited.jobs[0];
}

test('one Codex thread moves A -> B -> A between signed-in accounts; logins, tokens and failures stay apart',
  { skip: process.platform !== 'win32' && 'account selection and DPAPI are Windows only' }, async () => {
  await fixture(async (x) => {
    x.mock.approveAs = { sub: 'user-a', email: 'a@example.invalid', workspace: 'plus' };
    await enrollCodex(x.deps, quiet, 'plan-a');
    x.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'pro' };
    await enrollCodex(x.deps, quiet, 'plan-b');
    const tokenOf = async (id: string) => digest((await x.deps.store.read(id)).access_token!);

    await switchCodex(x.deps, 'plan-a');
    const { agent, job } = await x.manager.spawn({ provider: 'codex', prompt: 'first', cwd: x.cwd, access: 'read-only' });
    const first = await terminal(x, job.id);
    assert.equal(first.status, 'succeeded', first.error);
    const thread = first.nativeSessionId!;
    assert.ok(thread);

    await switchCodex(x.deps, 'plan-b');
    const second = await terminal(x, (await x.manager.send(agent.id, 'second')).id);
    assert.equal(second.status, 'succeeded', second.error);
    assert.equal(second.nativeSessionId, thread);

    await switchCodex(x.deps, 'plan-a');
    const third = await terminal(x, (await x.manager.send(agent.id, 'third')).id);
    assert.equal(third.status, 'succeeded', third.error);
    assert.equal(third.nativeSessionId, thread);
    assert.equal(third.response, 'echo:third');

    const log = await messages(x);
    const starts = log.filter((m) => m.method === 'startup');
    assert.deepEqual(starts.map((s) => s.provider), ['openai_chatgpt_plan', 'openai_chatgpt_plan', 'openai_chatgpt_plan']);
    assert.ok(starts.every((s) => s.ephemeral && s.competing.length === 0), 'no Codex app login, no competing credential');
    assert.equal(starts[0].token, await tokenOf('plan-a'));
    assert.equal(starts[1].token, await tokenOf('plan-b'));
    assert.equal(starts[2].token, await tokenOf('plan-a'));
    assert.equal(log.filter((m) => m.method === 'thread/start').length, 1, 'never a new thread');
    const resumes = log.filter((m) => m.method === 'thread/resume');
    assert.deepEqual(resumes.map((m) => [m.params.threadId, m.params.modelProvider]), [[thread, 'openai_chatgpt_plan'], [thread, 'openai_chatgpt_plan']]);
    assert.deepEqual(log.filter((m) => m.method === 'turn/start').map((m) => m.params.threadId), [thread, thread, thread]);
    assert.ok(log.every((m) => !JSON.stringify(m).includes('at-')), 'tokens never travel in the protocol');
    const state = await readFile(join(dirname(x.store.path), 'state.json'), 'utf8');
    assert.doesNotMatch(state, /at-[0-9a-f]{24}|rt-[0-9a-f]{24}/, 'tokens never reach AgentMux state');

    // The Codex app login cannot continue a signed-in account's thread: no prompt is sent.
    await switchCodex(x.deps, 'default');
    const before = (await messages(x)).length;
    const crossed = await terminal(x, (await x.manager.send(agent.id, 'cross')).id);
    assert.ok(['failed', 'blocked'].includes(crossed.status), crossed.status);
    assert.equal(crossed.failure?.code, 'SESSION_NOT_FOUND');
    assert.match(crossed.error ?? '', /started under an AgentMux-signed-in account.*No prompt was sent/);
    const after = (await messages(x)).slice(before);
    assert.equal(after.filter((m) => m.method === 'turn/start').length, 0);
    assert.equal(after.filter((m) => m.method === 'thread/start').length, 0);

    // And a thread of the Codex app login never runs under a signed-in account.
    const desktop = await x.manager.spawn({ provider: 'codex', prompt: 'desktop', cwd: x.cwd, access: 'read-only' });
    const own = await terminal(x, desktop.job.id);
    assert.equal(own.status, 'succeeded', own.error);
    const appStart = (await messages(x)).filter((m) => m.method === 'startup').at(-1);
    assert.deepEqual([appStart.provider, appStart.token, appStart.ephemeral], ['openai', null, false], 'the Codex app login runs exactly as before');
    await switchCodex(x.deps, 'plan-b');
    const mark = (await messages(x)).length;
    const refused = await terminal(x, (await x.manager.send(desktop.agent.id, 'cross')).id);
    assert.ok(['failed', 'blocked'].includes(refused.status), refused.status);
    assert.match(refused.error ?? '', /started under the Codex app login.*No prompt was sent/);
    assert.equal((await messages(x)).slice(mark).filter((m) => m.method === 'turn/start').length, 0);
  });
});

test('a failed renewal stops the turn under that account only: no other account is tried',
  { skip: process.platform !== 'win32' && 'account selection and DPAPI are Windows only' }, async () => {
  await fixture(async (x) => {
    x.mock.approveAs = { sub: 'user-a', email: 'a@example.invalid', workspace: 'plus' };
    x.mock.accessTtl = 60; // every turn needs a renewal first
    await enrollCodex(x.deps, quiet, 'plan-a');
    x.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'pro' };
    await enrollCodex(x.deps, quiet, 'plan-b');
    await switchCodex(x.deps, 'plan-a');
    const { agent, job } = await x.manager.spawn({ provider: 'codex', prompt: 'first', cwd: x.cwd, access: 'read-only' });
    const first = await terminal(x, job.id);
    assert.equal(first.status, 'succeeded', first.error);
    // A renewed token restarts the app-server and resumes the same thread.
    const renewed = await terminal(x, (await x.manager.send(agent.id, 'renewed')).id);
    assert.equal(renewed.status, 'succeeded', renewed.error);
    assert.equal(renewed.nativeSessionId, first.nativeSessionId);
    const starts = (await messages(x)).filter((m) => m.method === 'startup');
    assert.equal(starts.length, 2);
    assert.notEqual(starts[0].token, starts[1].token);

    x.mock.refreshFailure = 'refresh_token_expired';
    const count = (await messages(x)).length;
    const failed = await terminal(x, (await x.manager.send(agent.id, 'after expiry')).id);
    assert.ok(['failed', 'blocked'].includes(failed.status), failed.status);
    assert.equal(failed.failure?.code, 'AUTH_REQUIRED');
    assert.match(failed.failure?.action ?? '', /agentmux accounts enroll codex plan-a/);
    assert.doesNotMatch(failed.failure?.action ?? '', /codex login/);
    assert.equal((await messages(x)).length, count, 'no app-server started and no other account tried');
    assert.equal(await selectedCodexLogin(dirname(x.store.path)), 'plan-a', 'the selection is never changed automatically');

    // The block belongs to plan-a: another account works at once.
    x.mock.refreshFailure = undefined;
    await switchCodex(x.deps, 'plan-b');
    // It never started, so the documented recovery is a plain retry, now under plan-b.
    const retried = await x.manager.recover({ jobId: failed.id, mode: 'retry' });
    const other = await terminal(x, retried.job.id);
    assert.equal(other.status, 'succeeded', other.error);
    assert.equal(other.nativeSessionId, first.nativeSessionId);
    assert.equal(other.response, 'echo:after expiry');
  });
});
