import { appendEvent } from './events.js';
import { brokerOwnerAt } from './broker-client.js';
import { makeFailure,recoveryPrompt } from './compatibility.js';
import { StateStore } from './state.js';
import { isPendingJob,type AgentJob,type AgentmuxState,type ExecutionOwner } from './types.js';

/** End pending work whose owner is gone, from any AgentMux process that reads the state. An owner is
 * gone only when that is certain: no process has its pid, or (for a broker) the state's broker
 * endpoint is served by another broker instance or by none, since one broker serves a state. A started
 * turn becomes "unknown"; a queued broker turn is left for the next broker, which claims it.
 *
 * `self` is the owner running in this process (the broker itself, or local execution); its jobs are
 * never touched. Returns how many jobs were ended.
 *
 * This is the startup pass of a broker or a manager: it always writes the state once (which also
 * moves what an AgentMux 0.6 process left in it). Readers use reconcileStaleWork. */
export async function reconcileExecutionState(store:StateStore,self?:ExecutionOwner,callerAgentId?:string):Promise<number>{
  const snapshot = await store.load();
  if (callerAgentId && !snapshot.agents[callerAgentId]) {
    throw new Error('Unknown AGENTMUX_AGENT_ID: ' + callerAgentId);
  }
  const dead = await deadOwners(store.path, snapshot, self);
  const now = new Date().toISOString();
  return store.transaction((state) => repair(state, dead, self, now).ended);
}

/** The same repair for a reader (list, status, wait, result, agentmux wait): it writes only when
 * something changed, so reading stays cheap and never contends for the state lock. */
export async function reconcileStaleWork(store:StateStore,self?:ExecutionOwner):Promise<number>{
  const snapshot = await store.load();
  const dead = await deadOwners(store.path, snapshot, self);
  const now = new Date().toISOString();
  // Try the repair on the snapshot (a fresh parse, safe to change) first.
  if (!repair(snapshot, dead, self, now).changed) return 0;
  return store.transaction((state) => repair(state, dead, self, now).ended);
}

function ownerKey(job: AgentJob): string {
  return job.ownerInstanceId ?? 'pid:' + job.ownerPid;
}

/** Owners of pending jobs that are certainly gone. Anything uncertain counts as alive. */
async function deadOwners(statePath: string, state: AgentmuxState, self?: ExecutionOwner): Promise<Set<string>> {
  const dead = new Set<string>();
  const checked = new Set<string>();
  let serving: Promise<ExecutionOwner | 'none' | undefined> | undefined;
  for (const job of Object.values(state.jobs)) {
    if (!isPendingJob(job) || (self && job.ownerInstanceId === self.instanceId)) continue;
    const key = ownerKey(job);
    if (checked.has(key)) continue;
    checked.add(key);
    if (!job.ownerPid || !isProcessAlive(job.ownerPid)) { dead.add(key); continue; }
    if (job.ownerMode !== 'broker') continue;
    // The pid may have been reused (after a crash, a log-off or a reboot): ask the endpoint.
    serving ??= brokerOwnerAt(statePath).catch(() => undefined);
    const broker = await serving;
    if (broker === 'none' || (broker && broker.instanceId !== job.ownerInstanceId)) dead.add(key);
  }
  return dead;
}

function repair(state: AgentmuxState, dead: Set<string>, self: ExecutionOwner | undefined, now: string): { changed: boolean; ended: number } {
  let ended = 0;
  let changed = false;
  for (const job of Object.values(state.jobs)) {
    if (!isPendingJob(job) || (self && job.ownerInstanceId === self.instanceId) || !dead.has(ownerKey(job))) continue;
    // A queued turn never started: the next broker claims durable broker work. Only local
    // execution owns its queue alone.
    if (job.status === 'queued' && job.request && job.ownerMode === 'broker' && self?.mode !== 'local') continue;

    const preLaunch = job.checkpoint?.launchAttempted === false;
    const uncertain = job.status === 'running' && Boolean(job.request && job.startedAt) && !preLaunch;
    job.status = uncertain ? 'unknown' : preLaunch ? 'blocked' : 'failed';
    job.finishedAt = now;
    job.error = uncertain ? 'Previous execution outcome is unknown; inspect effects before starting a new session' : 'Owning agentmux process is no longer running';
    if (job.request) job.recoveryPrompt = recoveryPrompt(job.request.prompt);
    if (uncertain) job.failure = makeFailure('EXECUTION_UNKNOWN','recovery','runtime',job.error);
    else if (preLaunch) job.failure = makeFailure('PROVIDER_FAILED','preflight','runtime','Execution owner stopped before launch');
    job.request = undefined;
    job.waitingFor = undefined;
    job.waitUntil = undefined;
    ended++;
    appendEvent(state, {
      type: uncertain ? 'job.unknown' : preLaunch ? 'job.blocked' : 'job.failed', createdAt: now, agentId: job.agentId,
      teamId: state.agents[job.agentId]?.teamId, jobId: job.id,
    });

    const agent = state.agents[job.agentId];
    if (!agent || agent.activeJobId !== job.id) continue;
    agent.recoveryRequired = uncertain || agent.recoveryRequired;
    if (uncertain || preLaunch) agent.blockedByJobId = job.id;
    if (agent.status !== 'stopped') agent.status = uncertain || preLaunch || !agent.nativeSessionId ? 'error' : 'idle';
    agent.activeJobId = undefined;
    agent.updatedAt = now;
    agent.error = uncertain ? job.error : agent.nativeSessionId
      ? undefined
      : 'Initial run was interrupted before a native session ID was captured';
  }

  for (const agent of Object.values(state.agents)) {
    if (agent.status !== 'running') continue;
    const activeJob = agent.activeJobId
      ? state.jobs[agent.activeJobId]
      : undefined;
    if (activeJob && isPendingJob(activeJob)) continue;

    changed = true;
    agent.status = agent.nativeSessionId ? 'idle' : 'error';
    agent.activeJobId = undefined;
    agent.updatedAt = now;
    agent.error = agent.nativeSessionId
      ? undefined
      : 'Running state had no live job after recovery';
  }

  const dependencyTail = new Map<string,string>();
  for (const job of Object.values(state.jobs)) {
    if (job.status !== 'queued') continue;
    const agent = state.agents[job.agentId];
    if (!agent?.recoveryRequired && !agent?.blockedByJobId && agent?.status !== 'stopped') continue;
    job.status = 'failed';
    job.error = 'Queued turn blocked by stopped session or unknown previous execution';
    job.finishedAt = now;
    job.failure = makeFailure('DEPENDENCY_BLOCKED','preflight','runtime',job.error);
    job.blockedByJobId = dependencyTail.get(job.agentId) ?? agent?.blockedByJobId;
    dependencyTail.set(job.agentId,job.id);
    if (job.request) job.recoveryPrompt = recoveryPrompt(job.request.prompt);
    job.request = undefined;
    ended++;
    appendEvent(state, { type: 'job.failed', createdAt: now, agentId: job.agentId, teamId: agent?.teamId, jobId: job.id, detail: { error: job.error } });
    if (agent?.activeJobId === job.id) agent.activeJobId = undefined;
  }
  return { changed: changed || ended > 0, ended };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
