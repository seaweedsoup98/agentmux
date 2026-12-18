import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseCatalog } from '../src/acp/catalog.js';
import { registryPath, updateRegistry } from '../src/agents.js';
import { AgentManager } from '../src/manager.js';
import { NeedsInputError } from '../src/model-policy.js';
import { StateStore } from '../src/state.js';
import { WORKER_BRIEF } from '../src/runtime.js';
import { writeProtocolCommand } from './helpers.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/acp-runtime-agent.mjs', import.meta.url));
const CATALOG = parseCatalog({ configOptions: [
  { id: 'model', category: 'model', type: 'select', currentValue: 'm-alpha', options: [{ value: 'm-alpha', name: 'Alpha One' }, { value: 'm-beta', name: 'Beta Two' }] },
  { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }] },
] });

async function setup(defaults: { model?: string; thoughtLevel?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-acp-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  // Health probes of the native CLI; the turn itself runs over the ACP fixture.
  await writeProtocolCommand(bin, 'agy', FIXTURE);
  const statePath = join(root, 'state.json');
  await updateRegistry(registryPath(statePath), (registry) => {
    const now = new Date().toISOString();
    registry.agents.antigravity = {
      id: 'antigravity', kind: 'antigravity', enabled: true,
      defaults, catalog: CATALOG, registeredAt: now, updatedAt: now,
    };
    registry.roleDefaults = { reviewer: { thoughtLevel: 'high' } };
  });
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + (previous ?? '');
  const manager = await AgentManager.create(new StateStore(statePath));
  manager.attachMcp();
  return { manager, cwd, statePath, restore: async () => { await manager.shutdown(); process.env.PATH = previous; } };
}

async function finish(manager: AgentManager, jobId: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await manager.wait([jobId], 2000);
    if (!result.timedOut) return result;
    if (Date.now() > deadline) throw new Error('job did not finish: ' + jobId);
  }
}

test('ACP worker: informal model name, thought level, access mode, streamed progress and resume in the same process', async () => {
  const { manager, cwd, restore } = await setup();
  try {
    const { agent, job } = await manager.spawn({ provider: 'antigravity', prompt: 'hello', cwd, access: 'workspace-write', model: 'beta two', effort: 'hi' });
    assert.equal(agent.model, 'm-beta');
    assert.equal(agent.effort, 'high');
    assert.equal(agent.transport, 'acp');
    const first = await finish(manager, job.id);
    const done = first.jobs[0];
    assert.equal(done.status, 'succeeded', done.error);
    // A first turn starts with the worker brief; the resumed session has read it and gets the task alone.
    assert.match(done.response ?? '', /^echo m-beta\/high\/accept-edits\/turn1\/pid\d+: /);
    assert.ok(done.response!.endsWith(': ' + WORKER_BRIEF + 'hello'), done.response);
    assert.ok(done.nativeSessionId);
    const pid = /pid(\d+)/.exec(done.response!)![1];
    const stored = await manager.result(job.id);
    assert.equal(stored.contextUsage?.used, 1200);
    assert.equal(stored.plan?.[0]?.content, 'answer');

    const next = await manager.send(agent.id, 'again');
    const second = (await finish(manager, next.id)).jobs[0];
    assert.equal(second.status, 'succeeded', second.error);
    assert.match(second.response ?? '', new RegExp('turn2/pid' + pid + ': again$'));
    assert.ok(!second.response!.includes('[AgentMux:'), second.response);
    assert.equal(second.nativeSessionId, done.nativeSessionId);
  } finally { await restore(); }
});

test('ACP worker: unknown, ambiguous or unset model asks back without starting anything', async () => {
  const { manager, cwd, restore } = await setup();
  try {
    await assert.rejects(manager.spawn({ provider: 'antigravity', prompt: 'x', cwd, model: 'gamma' }), (error: unknown) => {
      assert.ok(error instanceof NeedsInputError);
      assert.equal(error.items[0].reason, 'model_unknown');
      return true;
    });
    await assert.rejects(manager.spawn({ provider: 'antigravity', prompt: 'x', cwd }), (error: unknown) => {
      assert.ok(error instanceof NeedsInputError);
      assert.equal(error.items[0].reason, 'model_unset');
      assert.deepEqual(error.items[0].candidates.map((c) => c.id), ['m-alpha', 'm-beta']);
      return true;
    });
    await assert.rejects(manager.spawn({ provider: 'antigravity', prompt: 'x', cwd, model: 'alpha', effort: 'turbo' }), (error: unknown) => {
      assert.ok(error instanceof NeedsInputError);
      assert.equal(error.items[0].reason, 'thought_level_unknown');
      return true;
    });
    await assert.rejects(manager.spawnMany([
      { provider: 'antigravity', prompt: 'a', cwd, model: 'alpha' },
      { provider: 'antigravity', prompt: 'b', cwd, model: 'nope' },
    ]), (error: unknown) => error instanceof NeedsInputError && error.items[0].index === 1);
    assert.equal((await manager.list()).length, 0);
  } finally { await restore(); }
});

test('ACP worker: registered default model and role thought level apply when no model is named', async () => {
  const { manager, cwd, restore } = await setup({ model: 'm-alpha', thoughtLevel: 'low' });
  try {
    const { agent, job } = await manager.spawn({ provider: 'antigravity', prompt: 'review', cwd, access: 'read-only', role: 'reviewer' });
    assert.equal(agent.model, 'm-alpha');
    assert.equal(agent.effort, 'high');
    const done = (await finish(manager, job.id)).jobs[0];
    assert.equal(done.status, 'succeeded', done.error);
    // Read-only AGY stays in default mode; its plan mode writes a plan file and waits for approval.
    assert.match(done.response ?? '', /^echo m-alpha\/high\/default\//);
  } finally { await restore(); }
});

test('ACP worker: permission requests are answered from the access level without asking anyone', async () => {
  const { manager, cwd, statePath, restore } = await setup({ model: 'm-alpha' });
  try {
    const { agent, job } = await manager.spawn({ provider: 'antigravity', prompt: 'PERMISSION please', cwd, access: 'workspace-write' });
    const done = (await finish(manager, job.id)).jobs[0];
    assert.equal(done.status, 'succeeded', done.error);
    // An edit inside the workspace, allowed once (never "always", which would stop the agent asking).
    assert.equal(done.response, 'decision=ok');
    assert.equal(done.warnings, undefined);

    const escape = await manager.send(agent.id, 'PERMISSION BYPASS please');
    const escaped = (await finish(manager, escape.id)).jobs[0];
    assert.equal(escaped.response, 'decision=no');
    assert.match(escaped.warnings?.[0] ?? '', /^AgentMux denied what workspace-write access does not cover: Edit README\.md \(asks to leave the sandbox\)\. AGY ends its turn/);

    const ro = await manager.spawn({ provider: 'antigravity', prompt: 'PERMISSION please', cwd, access: 'read-only' });
    const rejected = (await finish(manager, ro.job.id)).jobs[0];
    assert.equal(rejected.response, 'decision=no');
    assert.match(rejected.warnings?.[0] ?? '', /Edit README\.md \(read-only access does not cover edit\)/);

    const store = new StateStore(statePath);
    const state = await store.load();
    const decisions = (await store.events()).filter((e) => e.type === 'permission.resolved').map((e) => [e.jobId, e.detail?.allowed]);
    assert.deepEqual(decisions, [[job.id, true], [escape.id, false], [ro.job.id, false]]);
    assert.equal(Object.values(state.messages).filter((m) => (m as { kind?: string }).kind === 'permission_request').length, 0);
  } finally { await restore(); }
});

test('ACP worker: kill cancels a running turn', async () => {
  const { manager, cwd, restore } = await setup({ model: 'm-alpha' });
  try {
    const { agent, job } = await manager.spawn({ provider: 'antigravity', prompt: 'SLOW', cwd, access: 'read-only' });
    for (let i = 0; i < 50; i++) {
      const live = await manager.result(job.id);
      if (live.nativeSessionId) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // A tool_call_update that carries only the id keeps the title of its tool_call.
    let activity;
    for (let i = 0; i < 40 && activity?.label !== 'Read file'; i++) {
      activity = (await manager.result(job.id)).activity;
      if (activity?.label !== 'Read file') await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual([activity?.label, activity?.state], ['Read file', 'completed']);
    await manager.kill(agent.id);
    const done = (await finish(manager, job.id)).jobs[0];
    assert.equal(done.status, 'canceled');
  } finally { await restore(); }
});

test('ACP worker: a turn that ends with the AGY quota notice is blocked until the reset, not succeeded', async () => {
  const { manager, cwd, restore } = await setup({ model: 'm-alpha' });
  try {
    const prompt = 'started the edit\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 46m44s.';
    const before = Date.now();
    const { job } = await manager.spawn({ provider: 'antigravity', prompt, cwd, access: 'read-only' });
    const done = (await finish(manager, job.id)).jobs[0];
    assert.equal(done.status, 'blocked');
    const stored = await manager.result(job.id);
    assert.equal(stored.failure?.code, 'QUOTA_EXHAUSTED');
    const retryAt = Date.parse(stored.failure?.retryAt ?? '');
    assert.ok(retryAt >= before + 46 * 60_000 && retryAt <= Date.now() + 47 * 60_000, stored.failure?.retryAt);
    assert.match(stored.response ?? '', /started the edit/);

    // The next turn is refused before it starts, with the same reset time.
    const next = await manager.spawn({ provider: 'antigravity', prompt: 'hello', cwd, access: 'read-only' });
    const refused = (await finish(manager, next.job.id)).jobs[0];
    assert.notEqual(refused.status, 'succeeded');
    assert.equal((await manager.result(next.job.id)).failure?.code, 'QUOTA_EXHAUSTED');
  } finally { await restore(); }
});

test('ACP worker: empty or whitespace answer after a permission refusal fails with PERMISSION_REQUIRED and keeps warnings', async () => {
  const { manager, cwd, restore } = await setup({ model: 'm-alpha' });
  try {
    for (const prompt of ['PERMISSION EMPTY', 'PERMISSION WHITESPACE']) {
      const { job } = await manager.spawn({ provider: 'antigravity', prompt, cwd, access: 'read-only' });
      const done = (await finish(manager, job.id)).jobs[0];
      assert.equal(done.status, 'blocked');
      const stored = await manager.result(job.id);
      assert.equal(stored.failure?.code, 'PERMISSION_REQUIRED');
      assert.equal(stored.failure?.phase, 'execution');
      assert.equal(stored.failure?.source, 'runtime');
      assert.match(stored.error ?? '', /Edit README\.md/);
      assert.match(stored.warnings?.[0] ?? '', /Edit README\.md/);
      assert.equal(stored.response, undefined);
    }

    // A permission refusal does not block subsequent turns on the same model.
    const next = await manager.spawn({ provider: 'antigravity', prompt: 'hello', cwd, access: 'read-only' });
    const ok = (await finish(manager, next.job.id)).jobs[0];
    assert.equal(ok.status, 'succeeded', ok.error);
  } finally { await restore(); }
});
