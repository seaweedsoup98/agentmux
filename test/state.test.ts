import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StateStore } from '../src/state.js';

test('state store migrates version 1 state to version 5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-state-v1-'));
  const path = join(root, 'state.json');
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      agents: {},
      jobs: {},
    }),
  );

  const store = new StateStore(path);
  const state = await store.load();

  assert.equal(state.version, 5);
  assert.deepEqual(state.teams, {});
  assert.deepEqual(state.messages, {});
  assert.deepEqual(state.delegations, {});
  assert.deepEqual(state.events, []);
  assert.equal(state.nextEventSeq, 1);

  await store.transaction(() => undefined);
  const persisted = JSON.parse(await readFile(path, 'utf8')) as {
    version: number;
    messages: object;
    delegations: object;
    events: unknown[];
    nextEventSeq: number;
  };
  assert.equal(persisted.version, 5);
  assert.deepEqual(persisted.messages, {});
  assert.deepEqual(persisted.delegations, {});
  assert.deepEqual(persisted.events, []);
  assert.equal(persisted.nextEventSeq, 1);
});

test('state store migrates version 2 state to version 5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-state-v2-'));
  const path = join(root, 'state.json');
  await writeFile(
    path,
    JSON.stringify({
      version: 2,
      agents: {},
      jobs: {},
      teams: {},
    }),
  );

  const state = await new StateStore(path).load();
  assert.equal(state.version, 5);
  assert.deepEqual(state.messages, {});
  assert.deepEqual(state.events, []);
  assert.equal(state.nextEventSeq, 1);
});

test('state store migrates version 3 state to version 5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-state-v3-'));
  const path = join(root, 'state.json');
  await writeFile(
    path,
    JSON.stringify({
      version: 3,
      agents: {},
      jobs: {},
      teams: {},
      messages: {},
    }),
  );

  const state = await new StateStore(path).load();
  assert.equal(state.version, 5);
  assert.deepEqual(state.events, []);
  assert.equal(state.nextEventSeq, 1);
});

test('state store migrates version 4 state to version 5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-state-v4-'));
  const path = join(root, 'state.json');
  await writeFile(
    path,
    JSON.stringify({
      version: 4,
      agents: {},
      jobs: {},
      teams: {},
      messages: {},
      events: [{ id: 'evt_00000001', seq: 1, type: 'team.created', createdAt: '2026-01-01T00:00:00.000Z' }],
      nextEventSeq: 2,
    }),
  );

  const state = await new StateStore(path).load();
  assert.equal(state.version, 5);
  assert.deepEqual(state.delegations, {});
  assert.equal(state.events.length, 1);
  assert.equal(state.nextEventSeq, 2);
});

test('transactions from independent stores do not lose updates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-lock-'));
  const path = join(root, 'state.json');
  const stores = [new StateStore(path), new StateStore(path)];

  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      stores[index % stores.length].transaction(async (state) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const now = new Date().toISOString();
        state.teams['t_' + index] = {
          id: 't_' + index,
          name: 'team-' + index,
          createdAt: now,
          updatedAt: now,
        };
      }),
    ),
  );

  const state = await stores[0].load();
  assert.equal(Object.keys(state.teams).length, 12);
});

test('state from a version that asked parents loads without its requests, and their queued parent turns are canceled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-state-approvals-'));
  const path = join(root, 'state.json');
  const at = '2026-12-07T00:00:00.000Z';
  await writeFile(path, JSON.stringify({
    version: 5, teams: {}, delegations: {}, events: [], nextEventSeq: 1,
    agents: {
      a_parent: { id: 'a_parent', provider: 'claude', status: 'idle', activeJobId: 'j_wake', approvedKinds: ['read'], createdAt: at, updatedAt: at },
      a_child: { id: 'a_child', provider: 'antigravity', status: 'running', activeJobId: 'j_child', parentAgentId: 'a_parent', createdAt: at, updatedAt: at },
    },
    jobs: {
      j_child: { id: 'j_child', agentId: 'a_child', status: 'running', createdAt: at, pendingPermissionId: 'p_1' },
      j_wake: { id: 'j_wake', agentId: 'a_parent', status: 'queued', createdAt: at, messageId: 'msg_perm_p_1', request: { prompt: 'answer it', firstRun: false } },
    },
    messages: {
      msg_perm_p_1: { id: 'msg_perm_p_1', fromAgentId: 'a_child', toAgentId: 'a_parent', body: 'may I?', createdAt: at, wakeRequested: true,
        wakeJobId: 'j_wake', kind: 'permission_request', permissionId: 'p_1' },
      msg_hi: { id: 'msg_hi', fromAgentId: 'a_child', toAgentId: 'a_parent', body: 'hi', createdAt: at, wakeRequested: false, permissionId: 'p_1' },
    },
    permissions: { p_1: { id: 'p_1', jobId: 'j_child', agentId: 'a_child', status: 'pending' } },
  }));
  const state = await new StateStore(path).load() as any;
  assert.equal(state.permissions, undefined);
  assert.deepEqual(Object.keys(state.messages), ['msg_hi']);
  assert.equal(state.messages.msg_hi.permissionId, undefined);
  assert.equal(state.jobs.j_wake.status, 'canceled');
  assert.equal(state.jobs.j_wake.request, undefined);
  assert.equal(state.agents.a_parent.activeJobId, undefined);
  assert.equal(state.agents.a_parent.approvedKinds, undefined);
  assert.equal(state.jobs.j_child.status, 'running', 'the worker itself is left alone');
  assert.equal(state.jobs.j_child.pendingPermissionId, undefined);
});
