import assert from 'node:assert/strict';
import test from 'node:test';
import { appendEvent } from '../src/events.js';
import { brief } from '../src/server.js';
import { receiptBody } from '../src/delivery.js';
import type { AgentmuxState } from '../src/types.js';

const at = '2026-12-07T00:00:00.000Z';

function baseState(): AgentmuxState {
  return { version: 1, agents: {}, jobs: {}, messages: {}, events: [], nextEventSeq: 1 } as unknown as AgentmuxState;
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

test('a finished job reports what AgentMux refused, in wait replies and in its receipt', () => {
  const state = baseState();
  const warning = 'AgentMux denied what read-only access does not cover: Edit README.md (read-only access does not cover edit).';
  state.agents.a_w = { id: 'a_w', provider: 'antigravity', status: 'idle', access: 'read-only', createdAt: at, updatedAt: at } as never;
  state.jobs.j_w = { id: 'j_w', agentId: 'a_w', status: 'succeeded', createdAt: at, finishedAt: at, replyToId: 'h_1', response: 'done', warnings: [warning] } as never;
  state.hostSessions = { h_1: { id: 'h_1' } } as never;
  appendEvent(state, { type: 'job.succeeded', createdAt: at, agentId: 'a_w', jobId: 'j_w' });
  assert.match(state.messages.msg_done_j_w.body, /\nWarnings: AgentMux denied what read-only access does not cover: Edit README\.md/);
  assert.match(receiptBody(state, state.messages.msg_done_j_w), /^antigravity job j_w succeeded\ndone\nWarnings: AgentMux denied/, 'a reader sees the output between the head line and the warnings');
  assert.doesNotMatch(state.messages.msg_done_j_w.body, /done/, 'the state keeps the head line and the warnings only');
  assert.deepEqual(brief(state.jobs.j_w).warnings, [warning]);
  assert.equal(brief({ ...state.jobs.j_w, warnings: [] }).warnings, undefined);
});
