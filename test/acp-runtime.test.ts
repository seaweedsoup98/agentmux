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
import { writeFakeCommand } from './helpers.js';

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
  await writeFakeCommand(bin, 'agy', '#!/usr/bin/env node\n// conversation_id\nprocess.exit(0);\n');
  const statePath = join(root, 'state.json');
  await updateRegistry(registryPath(statePath), (registry) => {
    const now = new Date().toISOString();
    registry.agents.antigravity = {
      id: 'antigravity', kind: 'antigravity', enabled: true, transport: 'acp',
      command: process.execPath, args: [FIXTURE], defaults, catalog: CATALOG, registeredAt: now, updatedAt: now,
    };
    registry.roleDefaults = { reviewer: { thoughtLevel: 'high' } };
  });
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + (previous ?? '');
  const manager = await AgentManager.create(new StateStore(statePath));
  manager.attachMcp();
  return { manager, cwd, restore: async () => { await manager.shutdown(); process.env.PATH = previous; } };
}

async function finish(manager: AgentManager, jobId: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await manager.wait([jobId], 2000);
    if (!result.timedOut && !result.permissions) return result;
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
    assert.match(done.response ?? '', /^echo m-beta\/high\/accept-edits\/turn1\/pid\d+: hello$/);
    assert.ok(done.nativeSessionId);
    const pid = /pid(\d+)/.exec(done.response!)![1];
    const stored = await manager.result(job.id);
    assert.equal(stored.contextUsage?.used, 1200);
    assert.equal(stored.plan?.[0]?.content, 'answer');

    const next = await manager.send(agent.id, 'again');
    const second = (await finish(manager, next.id)).jobs[0];
    assert.equal(second.status, 'succeeded', second.error);
    assert.match(second.response ?? '', new RegExp('turn2/pid' + pid + ': again$'));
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
    assert.match(done.response ?? '', /^echo m-alpha\/high\/plan\//);
  } finally { await restore(); }
});

test('ACP worker: permission requests go to the parent, and the access ceiling rejects writes for read-only workers', async () => {
  const { manager, cwd, restore } = await setup({ model: 'm-alpha' });
  try {
    const { job } = await manager.spawn({ provider: 'antigravity', prompt: 'PERMISSION please', cwd, access: 'workspace-write' });
    let asked;
    for (let i = 0; i < 40 && !asked; i++) asked = (await manager.wait([job.id], 1000)).permissions;
    assert.ok(asked?.length, 'wait should surface the pending permission');
    assert.equal(asked![0].toolCall.kind, 'edit');
    assert.deepEqual(asked![0].toolCall.paths, ['README.md']);
    assert.ok(!asked![0].options.some((o) => o.optionId === 'always'), 'allow_always would let a workspace-write worker skip later checks');
    assert.ok(asked![0].options.some((o) => o.optionId === 'ok'));
    assert.equal((await manager.permissionList()).length, 1);
    await manager.permissionRespond(asked![0].id, 'ok');
    const done = (await finish(manager, job.id)).jobs[0];
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.response, 'decision=ok');
    assert.equal((await manager.permissionList()).length, 0);

    const ro = await manager.spawn({ provider: 'antigravity', prompt: 'PERMISSION please', cwd, access: 'read-only' });
    const rejected = (await finish(manager, ro.job.id)).jobs[0];
    assert.equal(rejected.response, 'decision=no');
  } finally { await restore(); }
});

test("ACP worker: a remembered approval answers the same worker's later requests of that kind", async () => {
  const { manager, cwd, restore } = await setup({ model: 'm-alpha' });
  try {
    const { agent, job } = await manager.spawn({ provider: 'antigravity', prompt: 'PERMISSION please', cwd, access: 'workspace-write' });
    let asked;
    for (let i = 0; i < 40 && !asked; i++) asked = (await manager.wait([job.id], 1000)).permissions;
    await manager.permissionRespond(asked![0].id, 'ok', true);
    assert.equal((await finish(manager, job.id)).jobs[0].response, 'decision=ok');
    const again = await manager.send(agent.id, 'PERMISSION please');
    const second = await manager.wait([again.id], 15000);
    assert.equal(second.permissions, undefined, 'the parent is not asked again');
    assert.match(second.jobs[0].response ?? '', /^decision=(ok|always)$/);
    const escalation = await manager.send(agent.id, 'PERMISSION BYPASS please');
    let escalated;
    for (let i = 0; i < 40 && !escalated; i++) escalated = (await manager.wait([escalation.id], 1000)).permissions;
    assert.ok(escalated?.length, 'a sandbox escalation is asked again');
    await manager.permissionRespond(escalated![0].id, 'no');
    assert.equal((await finish(manager, escalation.id)).jobs[0].response, 'decision=no');

    const other = await manager.spawn({ provider: 'antigravity', prompt: 'PERMISSION please', cwd, access: 'workspace-write' });
    let otherAsked;
    for (let i = 0; i < 40 && !otherAsked; i++) otherAsked = (await manager.wait([other.job.id], 1000)).permissions;
    assert.ok(otherAsked?.length, 'another worker still asks');
    await manager.permissionRespond(otherAsked![0].id, 'no');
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
