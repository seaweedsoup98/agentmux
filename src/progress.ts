import { redactDiagnostic } from './compatibility.js';
import { isPendingJob, type AgentJob, type AgentSession } from './types.js';

function preview(text:string|undefined):string|undefined{
  return text?redactDiagnostic(text,400).replace(/[\r\n\t]+/g,' ').replace(/[\x00-\x1f\x7f]/g,'').trim():undefined;
}

export function describeJob(job:AgentJob,agent:AgentSession,now=Date.now()){
  const active=isPendingJob(job);
  const phase=job.status==='running'?(job.cancelRequestedAt?'cancel requested':
    job.checkpoint?.launchAttempted===false?'checking provider':
    job.activity?.label??'waiting for provider output'):job.status;
  const elapsedMs=Math.max(0,(job.finishedAt?Date.parse(job.finishedAt):now)-Date.parse(job.startedAt??job.createdAt));
  return {
    jobId:job.id,agentId:agent.id,provider:job.provider??agent.provider,model:agent.model,name:agent.name,
    cwd:agent.cwd,access:agent.access,status:job.status,phase,
    activity:job.activity,elapsedMs,
    nativeSessionId:job.nativeSessionId??(agent.latestJobId===job.id?agent.nativeSessionId:undefined),
    lastOutput:preview(active?job.checkpoint?.partialResponse:job.response??job.checkpoint?.partialResponse),
    ...(job.failure?{code:job.failure.code,action:job.failure.action}:{}),
    error:preview(job.error),
  };
}
export type JobProgress=ReturnType<typeof describeJob>;

export function progressLine(p:JobProgress):string{
  return [p.provider,p.name??p.agentId,p.jobId,p.status,
    p.phase!==p.status?p.phase:undefined,
    p.activity?.state,p.code,p.error,
    p.model?'model '+p.model:undefined,
    Math.round(p.elapsedMs/1000)+'s',
    p.nativeSessionId?'session '+p.nativeSessionId:undefined,
    p.lastOutput?'output: '+p.lastOutput:undefined,
  ].filter(Boolean).join(' | ');
}

