import assert from 'node:assert/strict';
import test from 'node:test';
import { appendEvent } from '../src/events.js';
import { createPermission } from '../src/permissions.js';
import type { AgentmuxState } from '../src/types.js';

const at = '2026-12-07T00:00:00.000Z';

function baseState(): AgentmuxState {
  return { version: 1, agents: {}, jobs: {}, messages: {}, permissions: {}, events: [], nextEventSeq: 1 } as unknown as AgentmuxState;
}

test('a message whose wake turn never reached the provider goes back to the inbox', () => {
  const state = baseState();
  state.jobs.j_wake = { id: 'j_wake', agentId: 'a_b', status: 'canceled', createdAt: at, messageId: 'msg_1' } as never;
  state.messages.msg_1 = { id: 'msg_1', fromAgentId: 'a_a', toAgentId: 'a_b', body: 'hi', createdAt: at, wakeRequested: true, wakeJobId: 'j_wake', readAt: at } as never;
  appendEvent(state, { type: 'job.canceled', createdAt: at, agentId: 'a_b', jobId: 'j_wake' });
  assert.equal(state.messages.msg_1.readAt, undefined);

  // A turn that failed in preflight (started, never launched) did not deliver it.
  state.jobs.j_pre = { id: 'j_pre', agentId: 'a_b', status: 'failed', createdAt: at, startedAt: at, messageId: 'msg_3' } as never;
  state.messages.msg_3 = { id: 'msg_3', fromAgentId: 'a_a', toAgentId: 'a_b', body: 'hi', createdAt: at, wakeRequested: true, wakeJobId: 'j_pre', readAt: at } as never;
  appendEvent(state, { type: 'job.failed', createdAt: at, agentId: 'a_b', jobId: 'j_pre' });
  assert.equal(state.messages.msg_3.readAt, undefined);

  // A turn that reached the provider did deliver it.
  state.jobs.j_run = { id: 'j_run', agentId: 'a_b', status: 'failed', createdAt: at, startedAt: at, messageId: 'msg_2' } as never;
  state.messages.msg_2 = { id: 'msg_2', fromAgentId: 'a_a', toAgentId: 'a_b', body: 'hi', createdAt: at, wakeRequested: true, wakeJobId: 'j_run', readAt: at, wokenAt: at } as never;
  appendEvent(state, { type: 'job.failed', createdAt: at, agentId: 'a_b', jobId: 'j_run' });
  assert.equal(state.messages.msg_2.readAt, at);
});

function withWorker(parentStatus: 'idle' | 'running') {
  const state = baseState();
  state.agents.a_parent = { id: 'a_parent', provider: 'claude', status: parentStatus, access: 'workspace-write', nativeSessionId: 's_p',
    ...(parentStatus === 'running' ? { activeJobId: 'j_parent' } : {}), createdAt: at, updatedAt: at } as never;
  state.agents.a_child = { id: 'a_child', provider: 'codex', status: 'running', access: 'workspace-write', parentAgentId: 'a_parent', activeJobId: 'j_child', createdAt: at, updatedAt: at } as never;
  if (parentStatus === 'running') state.jobs.j_parent = { id: 'j_parent', agentId: 'a_parent', status: 'running', createdAt: at, startedAt: at } as never;
  state.jobs.j_child = { id: 'j_child', agentId: 'a_child', status: 'running', createdAt: at, startedAt: at } as never;
  const permission = createPermission(state, {
    agentId: 'a_child', jobId: 'j_child', ownerMode: 'local', ownerPid: 1, ownerInstanceId: 'i',
    request: { toolCall: { title: 'npm test', kind: 'execute' }, options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } as never,
  });
  return { state, permission: permission! };
}

test('an idle managed parent is woken at once for a child permission request', () => {
  const { state, permission } = withWorker('idle');
  const wake = state.messages['msg_perm_' + permission.id].wakeJobId!;
  assert.equal(state.jobs[wake].status, 'queued');
  assert.equal(state.agents.a_parent.activeJobId, wake);
});

test('a busy managed parent gets the permission turn after its current one', () => {
  const { state, permission } = withWorker('running');
  const wake = state.messages['msg_perm_' + permission.id].wakeJobId!;
  assert.equal(state.jobs[wake].status, 'queued');
  assert.equal(state.agents.a_parent.activeJobId, 'j_parent', 'the running turn keeps its reservation');
});
