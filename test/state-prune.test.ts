import assert from 'node:assert/strict';
import test from 'node:test';
import { pruneState, RETENTION } from '../src/state-prune.js';
import type { AgentJob, AgentSession, AgentmuxState } from '../src/types.js';

const NOW = Date.parse('2026-12-07T00:00:00.000Z');
const HOUR = 60 * 60_000;
const ago = (days: number) => new Date(NOW - days * 24 * HOUR).toISOString();
const prune = (s: AgentmuxState, alive = () => false) => pruneState(s, NOW, alive);

function empty(): AgentmuxState {
  return { version: 5, agents: {}, jobs: {}, teams: {}, messages: {}, delegations: {}, events: [], nextEventSeq: 1, hostSessions: {} };
}
function worker(id: string, extra: Partial<AgentSession> = {}): AgentSession {
  return { id, provider: 'codex', cwd: '.', access: 'read-only', status: 'idle', createdAt: ago(60), updatedAt: ago(60), ...extra };
}
function job(id: string, agentId: string, days: number, extra: Partial<AgentJob> = {}): AgentJob {
  return { id, agentId, status: 'succeeded', createdAt: ago(days), finishedAt: ago(days), ...extra };
}

/** What readers look up without a guard: a job's worker (wait, result), a worker's parents
 * (spawn and wait walk them), the jobs a worker points to, and the job of an unread receipt. */
function assertNoDanglingReferences(s: AgentmuxState) {
  for (const j of Object.values(s.jobs)) assert.ok(s.agents[j.agentId], 'job ' + j.id + ' has its worker');
  for (const a of Object.values(s.agents)) {
    if (a.parentAgentId) assert.ok(s.agents[a.parentAgentId], 'worker ' + a.id + ' has its parent');
    for (const id of [a.activeJobId, a.latestJobId, a.blockedByJobId]) if (id) assert.ok(s.jobs[id], 'worker ' + a.id + ' job ' + id);
  }
  for (const m of Object.values(s.messages)) if (!m.readAt && m.jobId) assert.ok(s.jobs[m.jobId], 'unread ' + m.id + ' job');
}

test('finished jobs: 7 days or the newest 200, whichever keeps more', () => {
  // Few recent jobs: the newest 200 are kept even when older than 7 days.
  const few = empty();
  few.agents.a = worker('a', { updatedAt: ago(0) });
  for (let i = 0; i < 50; i++) few.jobs['r' + i] = job('r' + i, 'a', 1 + i / 100);
  for (let i = 0; i < 250; i++) few.jobs['o' + i] = job('o' + i, 'a', 10 + i / 100);
  prune(few);
  assert.equal(Object.keys(few.jobs).length, RETENTION.newestJobs);
  assert.ok(few.jobs.o149 && !few.jobs.o150, 'the oldest beyond the newest 200 go');

  // Many recent jobs: all of the last 7 days are kept, older ones go.
  const many = empty();
  many.agents.a = worker('a', { updatedAt: ago(0) });
  for (let i = 0; i < 300; i++) many.jobs['r' + i] = job('r' + i, 'a', 6 * i / 300);
  for (let i = 0; i < 10; i++) many.jobs['o' + i] = job('o' + i, 'a', 8 + i);
  prune(many);
  assert.equal(Object.keys(many.jobs).length, 300);
  assert.ok(!many.jobs.o0);
});

test('jobs that are live, pointed to or unread are kept and do not count', () => {
  const s = empty();
  s.hostSessions!.h = { id: 'h', connectionId: 'c', ownerPid: 1, createdAt: ago(0), updatedAt: ago(0) };
  s.agents.a = worker('a', { updatedAt: ago(0), latestJobId: 'latest', blockedByJobId: 'blocked' });
  s.jobs.latest = job('latest', 'a', 40);
  s.jobs.blocked = job('blocked', 'a', 40, { status: 'failed', blockedByJobId: 'dep' });
  // recover walks blockedByJobId and recoveryJobId from a job that stays.
  s.jobs.dep = job('dep', 'a', 41, { status: 'failed', recoveryJobId: 'dep2' });
  s.jobs.dep2 = job('dep2', 'a', 41, { status: 'failed' });
  s.jobs.running = job('running', 'a', 40, { status: 'running', finishedAt: undefined });
  s.jobs.unread = job('unread', 'a', 20);
  s.messages.m = { id: 'm', toAgentId: 'h', fromAgentId: 'a', body: 'x', createdAt: ago(20), kind: 'job_result', jobId: 'unread' };
  for (let i = 0; i < RETENTION.newestJobs + 20; i++) s.jobs['n' + i] = job('n' + i, 'a', 8 + i / 1000);
  prune(s);
  for (const id of ['latest', 'blocked', 'dep', 'dep2', 'running', 'unread']) assert.ok(s.jobs[id], id);
  assert.ok(s.jobs.n0 && s.jobs['n' + (RETENTION.newestJobs - 1)] && !s.jobs['n' + RETENTION.newestJobs]);
});

test('workers go 7 days after their last change, stopped ones after 1 day, with their jobs', () => {
  const s = empty();
  s.agents.old = worker('old', { updatedAt: ago(8), latestJobId: 'old_j' });
  s.jobs.old_j = job('old_j', 'old', 8);
  s.agents.recent = worker('recent', { updatedAt: ago(6) });
  s.agents.stopped = worker('stopped', { status: 'stopped', updatedAt: ago(2) });
  s.agents.just_stopped = worker('just_stopped', { status: 'stopped', updatedAt: new Date(NOW - 12 * HOUR).toISOString() });
  s.agents.failed = worker('failed', { status: 'error', updatedAt: ago(8), blockedByJobId: 'failed_j' });
  s.jobs.failed_j = job('failed_j', 'failed', 8, { status: 'failed' });
  prune(s);
  assert.deepEqual(Object.keys(s.agents).sort(), ['just_stopped', 'recent']);
  assert.deepEqual(Object.keys(s.jobs), [], 'a removed worker takes its jobs');
  assertNoDanglingReferences(s);
});

test('a worker with pending work, an unknown outcome or a worktree left is kept', () => {
  const s = empty();
  s.agents.queued = worker('queued', { activeJobId: 'q', status: 'running' });
  s.jobs.q = job('q', 'queued', 60, { status: 'queued', finishedAt: undefined });
  s.agents.unknown = worker('unknown', { status: 'error', recoveryRequired: true, blockedByJobId: 'u' });
  s.jobs.u = job('u', 'unknown', 60, { status: 'unknown' });
  s.agents.worktree = worker('worktree', { status: 'stopped', workspace: 'worktree', worktreePath: '/tmp/wt', gitRoot: '/repo', worktreeBaseCommit: 'abc' });
  s.agents.applied = worker('applied', { status: 'stopped', workspace: 'worktree', worktreePath: '/tmp/wt2', worktreeAppliedAt: ago(50) });
  s.agents.cleaned = worker('cleaned', { status: 'stopped', workspace: 'worktree', worktreePath: '/tmp/wt3', worktreeCleanedAt: ago(50) });
  prune(s);
  assert.deepEqual(Object.keys(s.agents).sort(), ['applied', 'queued', 'unknown', 'worktree'],
    'an applied worktree is still on disk until it is cleaned up');
  assert.ok(s.jobs.q && s.jobs.u);
  assertNoDanglingReferences(s);
});

test('a worker stays while mail about it is unread or a worker it started stays', () => {
  const s = empty();
  s.hostSessions!.h = { id: 'h', connectionId: 'c', ownerPid: 1, createdAt: ago(0), updatedAt: ago(0) };
  // The host has not read the result of this worker's last job yet.
  s.agents.reporting = worker('reporting', { latestJobId: 'rj' });
  s.jobs.rj = job('rj', 'reporting', 60);
  s.messages.receipt = { id: 'receipt', fromAgentId: 'reporting', toAgentId: 'h', body: 'x', createdAt: ago(10), kind: 'job_result', jobId: 'rj' };
  // Someone left this worker a message for its next turn.
  s.agents.addressed = worker('addressed');
  s.messages.note = { id: 'note', fromAgentId: 'h', toAgentId: 'addressed', body: 'x', createdAt: ago(1) };
  // grandparent -> parent -> child; the child is still running, so its parents stay.
  s.agents.grandparent = worker('grandparent');
  s.agents.parent = worker('parent', { parentAgentId: 'grandparent' });
  s.agents.child = worker('child', { parentAgentId: 'parent', status: 'running', activeJobId: 'cj' });
  s.jobs.cj = job('cj', 'child', 0, { status: 'running', finishedAt: undefined });
  // A whole old tree goes together.
  s.agents.old_parent = worker('old_parent');
  s.agents.old_child = worker('old_child', { parentAgentId: 'old_parent', status: 'stopped' });
  prune(s);
  assert.deepEqual(Object.keys(s.agents).sort(), ['addressed', 'child', 'grandparent', 'parent', 'reporting']);
  assertNoDanglingReferences(s);

  s.messages.receipt.readAt = ago(0);
  s.messages.note.readAt = ago(0);
  prune(s);
  assert.ok(!s.agents.reporting && !s.jobs.rj && !s.agents.addressed, 'once read, the worker ages out');
  assert.ok(s.messages.receipt && s.messages.note, 'read messages keep their own retention');
  assertNoDanglingReferences(s);
});

test('a team goes when nothing refers to it', () => {
  const s = empty();
  const team = (id: string, days: number) => ({ id, createdAt: ago(days), updatedAt: ago(days) });
  s.teams = { used: team('used', 30), empty: team('empty', 2), fresh: team('fresh', 0), mailed: team('mailed', 30), emptied: team('emptied', 30) };
  s.agents.member = worker('member', { teamId: 'used', updatedAt: ago(0) });
  s.agents.gone = worker('gone', { teamId: 'emptied', updatedAt: ago(30) });
  s.messages.m = { id: 'm', teamId: 'mailed', toAgentId: 'h', body: 'x', createdAt: ago(1) };
  prune(s);
  // spawn_many makes its team before the workers, so a new empty team is kept for a day.
  assert.deepEqual(Object.keys(s.teams).sort(), ['fresh', 'mailed', 'used']);
});

test('dead hosts: unnamed after 7 days, named after 30, unless still referenced', () => {
  const s = empty();
  const host = (id: string, extra: object) => ({ id, connectionId: 'c', ownerPid: 1, createdAt: ago(90), updatedAt: ago(90), ...extra });
  s.hostSessions = {
    unnamed_old: host('unnamed_old', { disconnectedAt: ago(8) }),
    unnamed_recent: host('unnamed_recent', { disconnectedAt: ago(6) }),
    named_recent: host('named_recent', { name: 'reviewer', disconnectedAt: ago(20) }),
    named_old: host('named_old', { name: 'builder', disconnectedAt: ago(31) }),
    mailed: host('mailed', { disconnectedAt: ago(40) }),
    supervising: host('supervising', { disconnectedAt: ago(40) }),
    live: host('live', { ownerPid: process.pid }),
    crashed: host('crashed', { ownerPid: 2 }),
    crashed_recent: host('crashed_recent', { ownerPid: 3, updatedAt: ago(1) }),
  };
  s.messages.m = { id: 'm', toAgentId: 'mailed', body: 'x', createdAt: ago(1) };
  s.agents.w = worker('w', { supervisorSessionId: 'supervising', updatedAt: ago(0) });
  pruneState(s, NOW, (h) => h.ownerPid === process.pid);
  assert.deepEqual(Object.keys(s.hostSessions!).sort(),
    ['crashed_recent', 'live', 'mailed', 'named_recent', 'supervising', 'unnamed_recent'],
    'a connected host whose process is gone is dead too, aged from its last update');
});

test('messages keep their rules: read ones 7 days after reading, unread ones 30 days', () => {
  const s = empty();
  s.messages = {
    read_old: { id: 'read_old', toAgentId: 'h', body: 'x', createdAt: ago(10), readAt: ago(8) },
    read_now: { id: 'read_now', toAgentId: 'h', body: 'x', createdAt: ago(20), readAt: ago(0) },
    unread: { id: 'unread', toAgentId: 'h', body: 'x', createdAt: ago(20) },
    unread_ancient: { id: 'unread_ancient', toAgentId: 'h', body: 'x', createdAt: ago(40) },
  };
  prune(s);
  assert.deepEqual(Object.keys(s.messages).sort(), ['read_now', 'unread']);
});
