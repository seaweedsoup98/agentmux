import { hostProcessPresent } from './host-sessions.js';
import { isPendingJob, type AgentSession, type AgentmuxState, type HostSession } from './types.js';

/** Retention for the shared state file. Every transaction rewrites the whole file and the
 * background wait and Codex delivery read it every second or two, so finished history must
 * not accumulate forever. Live work, anything still referenced and anything unread are kept.
 * The event log is not here: it lives in events.jsonl and is bounded by rotation. */
const DAY = 24 * 60 * 60_000;
export const RETENTION = {
  /** Finished jobs are kept this long after they end, */
  jobMs: 7 * DAY,
  /** and the newest this many are kept even when older: whichever keeps more. */
  newestJobs: 200,
  /** Messages read more than this long ago are dropped; unread ones after `unreadMessageMs`. */
  readMessageMs: 7 * DAY,
  unreadMessageMs: 30 * DAY,
  /** A worker with nothing pending, nothing to recover and no worktree left goes this long after
   * its last change; a stopped one sooner. */
  workerMs: 7 * DAY,
  stoppedWorkerMs: 1 * DAY,
  /** A team nothing refers to goes this long after its last change (spawn_many makes the team first). */
  unusedTeamMs: 1 * DAY,
  /** Unreferenced host sessions that disconnected (or whose process is gone) this long ago are dropped. */
  deadHostMs: 7 * DAY,
  deadNamedHostMs: 30 * DAY,
};

const age = (now: number, at?: string) => (at ? now - Date.parse(at) : 0);

/** Returns the ids of the jobs it removed, whose body files (job-body.ts) go with them. */
export function pruneState(
  state: AgentmuxState,
  now = Date.now(),
  hostAlive: (host: HostSession) => boolean = hostProcessPresent,
): string[] {
  const jobs = Object.keys(state.jobs);
  // Workers first: their jobs and inbox go with them.
  pruneWorkers(state, now);
  pruneJobs(state, now);

  for (const message of Object.values(state.messages)) {
    const wake = message.wakeJobId ? state.jobs[message.wakeJobId] : undefined;
    if (wake && isPendingJob(wake)) continue;
    // A message ages from when it was read, so reading an old one does not delete it at once.
    const limit = message.readAt ? RETENTION.readMessageMs : RETENTION.unreadMessageMs;
    if (age(now, message.readAt ?? message.createdAt) > limit) delete state.messages[message.id];
  }

  pruneTeams(state, now);
  pruneHosts(state, now, hostAlive);
  return jobs.filter((id) => !Object.hasOwn(state.jobs, id));
}

function hasWorktree(agent: AgentSession): boolean {
  return agent.workspace === 'worktree' && Boolean(agent.worktreePath) && !agent.worktreeCleanedAt;
}

/** Readers look up a job's worker (wait, result) and a worker's parent, so a worker goes only
 * together with all of its jobs, and never while a worker it started stays. */
function pruneWorkers(state: AgentmuxState, now: number): void {
  const needed = new Set<string>();
  for (const job of Object.values(state.jobs)) if (isPendingJob(job)) needed.add(job.agentId);
  // Unread mail to a worker, from it or about one of its jobs may still be read, answered or waited on.
  for (const m of Object.values(state.messages)) {
    if (m.readAt) continue;
    needed.add(m.toAgentId);
    if (m.fromAgentId) needed.add(m.fromAgentId);
    const job = m.jobId ? state.jobs[m.jobId] : undefined;
    if (job) needed.add(job.agentId);
  }
  const drop = new Set<string>();
  for (const agent of Object.values(state.agents)) {
    if (needed.has(agent.id) || agent.activeJobId || agent.status === 'running' || agent.recoveryRequired || hasWorktree(agent)) continue;
    const limit = agent.status === 'stopped' ? RETENTION.stoppedWorkerMs : RETENTION.workerMs;
    if (age(now, agent.updatedAt) > limit) drop.add(agent.id);
  }
  for (let changed = drop.size > 0; changed;) {
    changed = false;
    for (const agent of Object.values(state.agents)) {
      if (agent.parentAgentId && !drop.has(agent.id) && drop.delete(agent.parentAgentId)) changed = true;
    }
  }
  for (const id of drop) delete state.agents[id];
  if (drop.size) for (const job of Object.values(state.jobs)) if (drop.has(job.agentId)) delete state.jobs[job.id];
}

function pruneJobs(state: AgentmuxState, now: number): void {
  const keep = new Set<string>();
  for (const agent of Object.values(state.agents)) {
    for (const id of [agent.activeJobId, agent.latestJobId, agent.blockedByJobId]) if (id) keep.add(id);
  }
  for (const job of Object.values(state.jobs)) if (isPendingJob(job)) keep.add(job.id);
  for (const m of Object.values(state.messages)) if (!m.readAt && m.jobId) keep.add(m.jobId);
  for (const d of Object.values(state.delegations ?? {})) if (d.wakeJobId) keep.add(d.wakeJobId);

  const finished = Object.values(state.jobs)
    .filter((job) => !keep.has(job.id))
    .sort((a, b) => Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt));
  const drop = new Set(finished.filter((job, index) =>
    index >= RETENTION.newestJobs && age(now, job.finishedAt ?? job.createdAt) > RETENTION.jobMs).map((job) => job.id));
  // recover walks blockedByJobId and recoveryJobId: a job that stays keeps the jobs it points to.
  const stack = Object.keys(state.jobs).filter((id) => !drop.has(id));
  while (stack.length) {
    const job = state.jobs[stack.pop()!];
    for (const ref of [job?.blockedByJobId, job?.recoveryJobId]) {
      if (ref && drop.delete(ref)) stack.push(ref);
    }
  }
  for (const id of drop) delete state.jobs[id];
}

function pruneTeams(state: AgentmuxState, now: number): void {
  const used = new Set<string>();
  for (const record of [...Object.values(state.agents), ...Object.values(state.messages), ...Object.values(state.delegations ?? {})]) {
    if (record.teamId) used.add(record.teamId);
  }
  for (const team of Object.values(state.teams)) {
    if (!used.has(team.id) && age(now, team.updatedAt ?? team.createdAt) > RETENTION.unusedTeamMs) delete state.teams[team.id];
  }
}

function pruneHosts(state: AgentmuxState, now: number, alive: (host: HostSession) => boolean): void {
  // A host is still needed while workers report to it, jobs reply to it, requests or mail wait for it.
  const referenced = new Set<string>();
  for (const agent of Object.values(state.agents)) if (agent.supervisorSessionId && agent.status !== 'stopped') referenced.add(agent.supervisorSessionId);
  for (const job of Object.values(state.jobs)) if (job.replyToId && isPendingJob(job)) referenced.add(job.replyToId);
  for (const m of Object.values(state.messages)) if (!m.readAt) referenced.add(m.toAgentId);
  for (const host of Object.values(state.hostSessions ?? {})) {
    if (referenced.has(host.id)) continue;
    const limit = host.name ? RETENTION.deadNamedHostMs : RETENTION.deadHostMs;
    if (age(now, host.disconnectedAt ?? host.updatedAt) <= limit) continue;
    // A connected host may be open for weeks: only a dead one goes. One that exited without
    // disconnecting ages from its last update.
    if (!host.disconnectedAt && alive(host)) continue;
    delete state.hostSessions![host.id];
  }
}
