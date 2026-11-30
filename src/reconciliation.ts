import { appendEvent } from './events.js';
import { makeFailure,recoveryPrompt } from './compatibility.js';
import { StateStore } from './state.js';
import { isPendingJob,type ExecutionOwner } from './types.js';

export async function reconcileExecutionState(store:StateStore,owner:ExecutionOwner,callerAgentId?:string):Promise<void>{
    const now = new Date().toISOString();

    await store.transaction((state) => {
      for (const job of Object.values(state.jobs)) {
        if (!isPendingJob(job)) continue;

        const sameOwner =
          job.ownerInstanceId === owner.instanceId;
        if (sameOwner) continue;
        // The broker can safely claim durable jobs that have never started.
        if (job.status === 'queued' && job.request && job.ownerMode === 'broker' && owner.mode === 'broker') continue;

        const staleBrokerOwner =
          job.ownerMode === 'broker' && owner.mode === 'broker';
        if (
          !staleBrokerOwner &&
          job.ownerPid &&
          isProcessAlive(job.ownerPid)
        ) {
          continue;
        }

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
        if (uncertain || preLaunch) appendEvent(state, {
          type: uncertain ? 'job.unknown' : 'job.blocked', createdAt: now, agentId: job.agentId,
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
        appendEvent(state, { type: 'job.failed', createdAt: now, agentId: job.agentId, teamId: agent?.teamId, jobId: job.id, detail: { error: job.error } });
        if (agent?.activeJobId === job.id) agent.activeJobId = undefined;
      }

      if (callerAgentId && !state.agents[callerAgentId]) {
        throw new Error('Unknown AGENTMUX_AGENT_ID: ' + callerAgentId);
      }
    });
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

