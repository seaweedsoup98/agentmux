import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { isPendingJob, type ExecutionController } from '../src/types.js';
import { writeFakeCommand } from './helpers.js';

async function fixture(run: (manager: AgentManager, store: StateStore, cwd: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-queue-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);
  await writeFakeCommand(bin, 'codex', [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const prompt = fs.readFileSync(0, 'utf8');",
    "const key = prompt.includes('slow') ? 'slow' : prompt.includes('second') ? 'second' : prompt.includes('third') ? 'third' : 'first';",
    "const agent = process.env.AGENTMUX_AGENT_ID;",
    "fs.appendFileSync('trace.txt', 'start:' + key + '\\n');",
    "setTimeout(() => {",
    "  fs.appendFileSync('trace.txt', 'end:' + key + '\\n');",
    "  console.log(JSON.stringify({type:'thread.started',thread_id:'thread-'+agent}));",
    "  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:key}}));",
    "  console.log(JSON.stringify({type:'turn.completed',usage:{}}));",
    "}, key === 'slow' ? 10000 : 150);",
  ].join('\n'));
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + (previous ?? '');
  const store = new StateStore(join(root, 'state.json'));
  const manager = await AgentManager.create(store, undefined);
  try {
    await run(manager, store, cwd);
  } finally {
    for (const agent of await manager.list()) await manager.kill(agent.id).catch(() => undefined);
    await manager.shutdown();
    process.env.PATH = previous;
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function until(predicate: () => Promise<boolean>, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Condition timed out');
}

test('busy sessions serialize durable wake and follow-up turns in FIFO order', async () => {
  await fixture(async (manager, store, cwd) => {
    const { agent, job } = await manager.spawn({ provider: 'codex', prompt: 'first', cwd, access: 'read-only' });
    const wake = await manager.messageSend(agent.id, 'second', true);
    assert.ok(wake.wakeJob);
    assert.equal(wake.wakeJob.status, 'queued');
    const third = await manager.send(agent.id, 'third');
    const result = await manager.wait([job.id, wake.wakeJob.id, third.id], 15000);
    assert.equal(result.timedOut, false);
    assert.deepEqual(result.jobs.map(j => j.response), ['first', 'second', 'third']);
    assert.ok(result.jobs.every(j => j.status === 'succeeded'));
    assert.equal(new Set(result.jobs.map(j => j.nativeSessionId)).size, 1);
    assert.equal(await readFile(join(cwd, 'trace.txt'), 'utf8'), 'start:first\nend:first\nstart:second\nend:second\nstart:third\nend:third\n');
    const persisted = await store.load();
    assert.ok(persisted.messages[wake.message.id].readAt);
    assert.ok(persisted.messages[wake.message.id].wokenAt);
    assert.ok(result.jobs.every(j => persisted.jobs[j.id].request === undefined));
  });
});

test('a queued permission turn is skipped when the request was settled before it could run', async () => {
  await fixture(async (manager, store, cwd) => {
    const { agent, job } = await manager.spawn({ provider: 'codex', prompt: 'first', cwd, access: 'read-only' });
    await until(async () => Boolean((await store.load()).jobs[job.id]?.startedAt));
    await store.transaction(state => {
      const running = state.jobs[job.id];
      state.permissions = { ...state.permissions, perm_x: { id: 'perm_x', agentId: 'a_child', jobId: 'j_child', recipientId: agent.id, status: 'approved',
        toolCall: {}, options: [], createdAt: running.createdAt, expiresAt: running.createdAt } as never };
      state.messages.msg_perm_perm_x = { id: 'msg_perm_perm_x', fromAgentId: 'a_child', toAgentId: agent.id, body: 'ask', createdAt: running.createdAt,
        wakeRequested: true, wakeJobId: 'j_permwake', kind: 'permission_request', permissionId: 'perm_x', readAt: running.createdAt } as never;
      state.jobs.j_permwake = { id: 'j_permwake', agentId: agent.id, status: 'queued', createdAt: running.createdAt, messageId: 'msg_perm_perm_x',
        request: { prompt: 'second', firstRun: false }, ownerMode: running.ownerMode, ownerPid: running.ownerPid, ownerInstanceId: running.ownerInstanceId } as never;
    });
    await until(async () => (await store.load()).jobs.j_permwake.status === 'canceled');
    const persisted = await store.load();
    assert.equal(persisted.jobs.j_permwake.startedAt, undefined);
    assert.ok(persisted.messages.msg_perm_perm_x.readAt, 'a settled request stays read');
    assert.doesNotMatch(await readFile(join(cwd, 'trace.txt'), 'utf8'), /second/);
    assert.equal(persisted.agents[agent.id].activeJobId, undefined);
  });
});

test('kill cancels queued turns and confirms the active turn has exited', async () => {
  await fixture(async (manager, store, cwd) => {
    const { agent, job } = await manager.spawn({ provider: 'codex', prompt: 'slow', cwd, access: 'read-only' });
    await until(async () => Boolean((await store.load()).jobs[job.id]?.startedAt));
    const queued = await manager.send(agent.id, 'third');
    await manager.kill(agent.id);
    const result = await manager.wait([job.id, queued.id], 15000);
    assert.equal(result.timedOut, false);
    assert.deepEqual(result.jobs.map(j => j.status), ['canceled', 'canceled']);
    assert.equal((await store.load()).agents[agent.id].activeJobId, undefined);
  });
});

test('kill stops the workers a worker started, and theirs', async () => {
  await fixture(async (manager, store, cwd) => {
    const parent = await manager.spawn({ provider: 'codex', prompt: 'first', cwd, access: 'read-only' });
    await manager.wait([parent.job.id], 10000);
    const child = await manager.spawn({ provider: 'codex', prompt: 'slow child', cwd, access: 'read-only', parentAgentId: parent.agent.id });
    const grandchild = await manager.spawn({ provider: 'codex', prompt: 'slow grandchild', cwd, access: 'read-only', parentAgentId: child.agent.id });
    const other = await manager.spawn({ provider: 'codex', prompt: 'first other', cwd, access: 'read-only' });
    // An already stopped middle worker is walked through: its own worker still stops.
    await store.transaction(state => { state.agents[child.agent.id].status = 'stopped'; });
    await manager.kill(parent.agent.id);
    const result = await manager.wait([child.job.id, grandchild.job.id], 15000);
    assert.equal(result.timedOut, false);
    assert.deepEqual(result.jobs.map(j => j.status), ['canceled', 'canceled']);
    const state = await store.load();
    assert.equal(state.agents[child.agent.id].status, 'stopped');
    assert.equal(state.agents[grandchild.agent.id].status, 'stopped');
    assert.notEqual(state.agents[other.agent.id].status, 'stopped', 'an unrelated worker keeps running');
    await assert.rejects(() => manager.spawn({ provider: 'codex', prompt: 'late', cwd, access: 'read-only', parentAgentId: parent.agent.id }), /is stopped/);
  });
});

test('managed peer waits reject a circular dependency', async () => {
  await fixture(async (manager, store, cwd) => {
    const team = await manager.createTeam({});
    const a = await manager.spawn({ provider: 'codex', prompt: 'slow a', cwd, teamId: team.id, access: 'read-only' });
    const b = await manager.spawn({ provider: 'codex', prompt: 'slow b', cwd, teamId: team.id, access: 'read-only' });
    await until(async () => {
      const s = await store.load();
      return s.jobs[a.job.id]?.status === 'running' && s.jobs[b.job.id]?.status === 'running';
    });
    const ma = await AgentManager.create(store, a.agent.id);
    const mb = await AgentManager.create(store, b.agent.id);
    const waiting = ma.wait([b.job.id], 12000);
    try {
      await until(async () => (await store.load()).jobs[a.job.id]?.waitingFor?.includes(b.job.id) === true);
      await assert.rejects(() => mb.wait([a.job.id], 5000), /circular|cycle/i);
    } finally {
      await manager.kill(a.agent.id);
      await manager.kill(b.agent.id);
      await waiting;
      await ma.shutdown();
      await mb.shutdown();
    }
  });
});

test('broker recovery blocks automatic replay of an uncertain execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-reconcile-'));
  const store = new StateStore(join(root, 'state.json'));
  const now = new Date().toISOString();
  const execution: ExecutionController = {
    owner: { pid: process.pid, instanceId: 'new', mode: 'broker', persistent: true },
    async submit() {},
    async cancel() {},
    async shutdown() {},
    async status() { return { owner: this.owner, mode: 'broker', activeJobs: 0 }; },
  };
  try {
    await store.transaction(state => {
      state.agents.a = { id: 'a', provider: 'codex', cwd: root, access: 'read-only', nativeSessionId: 'native', status: 'running', activeJobId: 'j1', latestJobId: 'j2', createdAt: now, updatedAt: now };
      state.jobs.j1 = { id: 'j1', agentId: 'a', status: 'running', startedAt: now, createdAt: now, ownerMode: 'broker', ownerPid: process.pid, ownerInstanceId: 'old', request: { prompt: 'possibly executed', firstRun: false } };
      state.jobs.j2 = { id: 'j2', agentId: 'a', status: 'queued', createdAt: now, ownerMode: 'broker', ownerPid: process.pid, ownerInstanceId: 'old', request: { prompt: 'must not execute', firstRun: false } };
    });
    const manager = await AgentManager.create(store, undefined, execution);
    const state = await store.load();
    assert.equal(state.jobs.j1.status, 'unknown');
    assert.equal(state.jobs.j2.status, 'failed');
    assert.equal(state.agents.a.recoveryRequired, true);
    assert.equal(Object.values(state.jobs).some(isPendingJob), false);
    await assert.rejects(() => manager.send('a', 'retry'), /outcome unknown|unknown previous execution|recovery/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
