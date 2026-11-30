import { redactDiagnostic } from './compatibility.js';
import { isPendingJob, type AgentJob, type AgentSession, type AgentmuxState } from './types.js';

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

export function visibleJobs(state:AgentmuxState,callerId?:string,target?:string):JobProgress[]{
  const caller=callerId?state.agents[callerId]:undefined;
  if(callerId&&!caller)throw new Error('Unknown managed agent');
  const agents=Object.values(state.agents).filter(a=>!caller||a.id===caller.id||Boolean(caller.teamId&&caller.teamId===a.teamId));
  const jobs=Object.values(state.jobs).filter(j=>agents.some(a=>a.id===j.agentId));
  if(target){
    if(!agents.some(a=>a.id===target)&&!jobs.some(j=>j.id===target))throw new Error('Unknown or inaccessible agent/job: '+target);
    return jobs.filter(j=>j.id===target||j.agentId===target).map(j=>describeJob(j,state.agents[j.agentId]));
  }
  return jobs.filter(j=>isPendingJob(j)||state.agents[j.agentId]?.latestJobId===j.id||state.agents[j.agentId]?.blockedByJobId===j.id)
    .map(j=>describeJob(j,state.agents[j.agentId]));
}

export function progressLine(p:JobProgress):string{
  return [p.provider,p.name??p.agentId,p.jobId,p.status,
    p.phase!==p.status?p.phase:undefined,
    p.activity?.state,p.code,p.error,
    Math.round(p.elapsedMs/1000)+'s',
    p.nativeSessionId?'session '+p.nativeSessionId:undefined,
    p.lastOutput?'output: '+p.lastOutput:undefined,
  ].filter(Boolean).join(' | ');
}

/** Existing state only; no model calls or broker start. */
export async function watchJobs(load:()=>Promise<AgentmuxState>,options:{
  callerId?:string;target?:string;intervalMs?:number;signal?:AbortSignal;
  emit:(line:string)=>void;now?:()=>number;
}):Promise<void>{
  const seen=new Map<string,string>();
  const emittedAt=new Map<string,number>();
  const now=options.now??Date.now;
  while(!options.signal?.aborted){
    const state=await load(),jobs=visibleJobs(state,options.callerId,options.target);
    for(const p of jobs){
      const key=JSON.stringify([p.status,p.phase,p.activity,p.nativeSessionId,p.lastOutput,p.code,p.error]);
      if(seen.get(p.jobId)!==key||((p.status==='running'||p.status==='queued')&&now()-(emittedAt.get(p.jobId)??0)>=10000)){
        seen.set(p.jobId,key);emittedAt.set(p.jobId,now());
        options.emit(progressLine(p));
      }
    }
    // A specific job has a terminal state; monitoring a worker or all
    // sessions also covers future follow-ups until the user exits.
    if(options.target?.startsWith('j_')&&jobs.length===1&&jobs.every(j=>!isPendingJob(j)))return;
    if(options.signal?.aborted)return;
    await new Promise<void>(resolve=>setTimeout(resolve,options.intervalMs??1000));
  }
}
