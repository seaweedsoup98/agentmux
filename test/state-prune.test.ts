import assert from 'node:assert/strict';
import test from 'node:test';
import { pruneState, RETENTION } from '../src/state-prune.js';
import type { AgentmuxState } from '../src/types.js';

const NOW = Date.parse('2026-12-07T00:00:00.000Z');
const ago = (days: number) => new Date(NOW - days * 24 * 60 * 60_000).toISOString();

function state(): AgentmuxState {
  return {
    version: 5, teams: {}, delegations: {}, nextEventSeq: 3,
    events: [{ id: 'evt_1', seq: 1, type: 'job.succeeded', createdAt: ago(10) }, { id: 'evt_2', seq: 2, type: 'job.succeeded', createdAt: ago(1) }],
    agents: { a_1: { id: 'a_1', provider: 'codex', status: 'idle', latestJobId: 'j_latest' } },
    jobs: {
      j_old: { id: 'j_old', agentId: 'a_1', status: 'succeeded', createdAt: ago(20), finishedAt: ago(20), response: 'x'.repeat(10_000) },
      j_recent: { id: 'j_recent', agentId: 'a_1', status: 'failed', createdAt: ago(1), finishedAt: ago(1) },
      j_latest: { id: 'j_latest', agentId: 'a_1', status: 'succeeded', createdAt: ago(40), finishedAt: ago(40) },
      j_running: { id: 'j_running', agentId: 'a_2', status: 'running', createdAt: ago(40) },
      j_unread: { id: 'j_unread', agentId: 'a_2', status: 'succeeded', createdAt: ago(20), finishedAt: ago(20) },
    },
    messages: {
      m_read_old: { id: 'm_read_old', toAgentId: 'h_1', body: 'x', createdAt: ago(10), readAt: ago(9) },
      m_unread: { id: 'm_unread', toAgentId: 'h_2', body: 'x', createdAt: ago(10), kind: 'job_result', jobId: 'j_unread' },
      m_unread_ancient: { id: 'm_unread_ancient', toAgentId: 'h_1', body: 'x', createdAt: ago(40) },
    },
    hostSessions: {
      h_1: { id: 'h_1', connectionId: 'c', ownerPid: 1, createdAt: ago(20), updatedAt: ago(20), disconnectedAt: ago(10) },
      h_2: { id: 'h_2', connectionId: 'c', ownerPid: 1, createdAt: ago(20), updatedAt: ago(20), disconnectedAt: ago(10) },
      h_named: { id: 'h_named', name: 'reviewer', connectionId: 'c', ownerPid: 1, createdAt: ago(90), updatedAt: ago(90), disconnectedAt: ago(80) },
      h_live: { id: 'h_live', connectionId: 'c', ownerPid: 1, createdAt: ago(2), updatedAt: ago(2) },
    },
  } as unknown as AgentmuxState;
}

test('old finished history is dropped; live work, latest jobs and unread results are kept', () => {
  const s = state();
  pruneState(s, NOW);
  assert.deepEqual(Object.keys(s.jobs).sort(), ['j_latest', 'j_recent', 'j_running', 'j_unread']);
  assert.deepEqual(Object.keys(s.messages).sort(), ['m_unread']);
  assert.deepEqual(s.events.map(e => e.id), ['evt_2']);
  assert.deepEqual(Object.keys(s.hostSessions!).sort(), ['h_2', 'h_live', 'h_named'], 'a host with unread mail or a name is kept');
});

test('references keep what recover, routing and fresh reads still need', () => {
  const s = state();
  // recover walks blockedByJobId and recoveryJobId from a job that stays.
  s.jobs.j_recent = { ...s.jobs.j_recent, blockedByJobId: 'j_dep' } as never;
  s.jobs.j_dep = { id: 'j_dep', agentId: 'a_1', status: 'failed', createdAt: ago(30), finishedAt: ago(30), recoveryJobId: 'j_dep2' } as never;
  s.jobs.j_dep2 = { id: 'j_dep2', agentId: 'a_1', status: 'failed', createdAt: ago(30), finishedAt: ago(30) } as never;
  // A worker still reports to an unnamed host that disconnected long ago.
  s.agents.a_2 = { id: 'a_2', provider: 'codex', status: 'idle', supervisorSessionId: 'h_1' } as never;
  // An old message read just now ages from when it was read.
  s.messages.m_read_now = { id: 'm_read_now', toAgentId: 'h_9', body: 'x', createdAt: ago(20), readAt: ago(0) } as never;
  pruneState(s, NOW);
  assert.ok(s.jobs.j_dep && s.jobs.j_dep2, 'the recovery chain of a kept job stays');
  assert.ok(s.hostSessions!.h_1, 'a host a worker reports to stays');
  assert.ok(s.messages.m_read_now);
});

test('at most the newest finished jobs are kept', () => {
  const s = state();
  for (let i = 0; i < RETENTION.maxFinishedJobs + 20; i++) {
    s.jobs['j_' + i] = { id: 'j_' + i, agentId: 'a_9', status: 'succeeded', createdAt: ago(0), finishedAt: new Date(NOW - i * 1000).toISOString() } as never;
  }
  pruneState(s, NOW);
  assert.ok(s.jobs.j_0 && !s.jobs['j_' + (RETENTION.maxFinishedJobs + 19)]);
  assert.ok(s.jobs.j_running && s.jobs.j_latest, 'kept jobs do not count against the limit');
});
