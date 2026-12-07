import { isPendingJob, type AgentmuxState } from './types.js';

/** Retention for the shared state file. Every transaction rewrites the whole file and the
 * background wait and Codex delivery read it every second or two, so finished history must
 * not accumulate forever. Live work, anything still referenced and anything unread are kept. */
const DAY = 24 * 60 * 60_000;
export const RETENTION = {
  /** Finished jobs (with their full responses) older than this are dropped. */
  jobMs: 7 * DAY,
  /** At most this many finished, unreferenced jobs are kept, newest first. */
  maxFinishedJobs: 500,
  /** Messages read more than this long ago are dropped; unread ones after `unreadMs`. */
  readMessageMs: 7 * DAY,
  unreadMessageMs: 30 * DAY,
  /** Unnamed, unreferenced host sessions disconnected this long ago are dropped. */
  disconnectedHostMs: 7 * DAY,
  /** Journal entries (diagnostic only) older than this are dropped. */
  eventMs: 7 * DAY,
};

const age = (now: number, at?: string) => (at ? now - Date.parse(at) : 0);

export function pruneState(state: AgentmuxState, now = Date.now()): void {
  pruneJobs(state, now);

  for (const message of Object.values(state.messages)) {
    const wake = message.wakeJobId ? state.jobs[message.wakeJobId] : undefined;
    if (wake && isPendingJob(wake)) continue;
    // A message ages from when it was read, so reading an old one does not delete it at once.
    const limit = message.readAt ? RETENTION.readMessageMs : RETENTION.unreadMessageMs;
    if (age(now, message.readAt ?? message.createdAt) > limit) delete state.messages[message.id];
  }

  // The journal is capped by count in appendEvent; old entries go by age too.
  const firstKept = state.events.findIndex((event) => age(now, event.createdAt) <= RETENTION.eventMs);
  if (firstKept !== 0) state.events.splice(0, firstKept < 0 ? state.events.length : firstKept);

  pruneHosts(state, now);
}

function pruneJobs(state: AgentmuxState, now: number): void {
  const keep = new Set<string>();
  for (const agent of Object.values(state.agents)) {
    for (const id of [agent.activeJobId, agent.latestJobId, agent.blockedByJobId]) if (id) keep.add(id);
  }
  for (const job of Object.values(state.jobs)) if (isPendingJob(job)) keep.add(job.id);
  for (const p of Object.values(state.permissions ?? {})) if (p.status === 'pending') keep.add(p.jobId);
  for (const m of Object.values(state.messages)) if (!m.readAt && m.jobId) keep.add(m.jobId);
  for (const d of Object.values(state.delegations ?? {})) if (d.wakeJobId) keep.add(d.wakeJobId);

  const finished = Object.values(state.jobs)
    .filter((job) => !keep.has(job.id))
    .sort((a, b) => Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt));
  const drop = new Set(finished.filter((job, index) =>
    index >= RETENTION.maxFinishedJobs || age(now, job.finishedAt ?? job.createdAt) > RETENTION.jobMs).map((job) => job.id));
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

function pruneHosts(state: AgentmuxState, now: number): void {
  // A host is still needed while workers report to it, jobs reply to it, requests or mail wait for it.
  const referenced = new Set<string>();
  for (const agent of Object.values(state.agents)) if (agent.supervisorSessionId && agent.status !== 'stopped') referenced.add(agent.supervisorSessionId);
  for (const job of Object.values(state.jobs)) if (job.replyToId && isPendingJob(job)) referenced.add(job.replyToId);
  for (const p of Object.values(state.permissions ?? {})) if (p.status === 'pending') referenced.add(p.recipientId);
  for (const m of Object.values(state.messages)) if (!m.readAt) referenced.add(m.toAgentId);
  for (const host of Object.values(state.hostSessions ?? {})) {
    // Only a disconnected host goes: a connected one may be open for weeks.
    if (host.name || referenced.has(host.id) || !host.disconnectedAt) continue;
    if (age(now, host.disconnectedAt) > RETENTION.disconnectedHostMs) delete state.hostSessions![host.id];
  }
}
