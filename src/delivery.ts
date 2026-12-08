import { isPendingJob,type AgentmuxState } from './types.js';
import { redactDiagnostic } from './compatibility.js';
import { appendEvent } from './events.js';

/** Deliver a job's outcome once the job has reached a terminal state.
 * The runtime records one durable receipt with the terminal transition.
 * No extra model call and no wake/replay. The deterministic ID deduplicates. */
export function recordJobOutcome(state: AgentmuxState, jobId: string, createdAt: string): void {
  const job=state.jobs[jobId],recipient=job?.replyToId;
  // A message whose wake turn never reached the provider goes back to the inbox: the turn did not deliver it.
  const carried=job?.messageId?state.messages[job.messageId]:undefined;
  if(job&&carried&&!carried.wokenAt&&!carried.kind&&carried.wakeJobId===job.id&&carried.readAt)carried.readAt=undefined;
  if(job&&recipient&&recipient!==job.agentId&&!isPendingJob(job)&&(state.agents[recipient]||state.hostSessions?.[recipient])){
    const id='msg_done_'+job.id;
    if(!state.messages[id]){
      const worker=state.agents[job.agentId];
      const output=job.status==='succeeded'?job.response:job.error??job.failure?.message??job.checkpoint?.partialResponse;
      const preview=output?redactDiagnostic(output,2000):undefined;
      const warnings=job.warnings?.length?['Warnings: '+redactDiagnostic(job.warnings.join(' | '),1000)]:[];
      const body=[(job.provider??worker?.provider??'worker')+' job '+job.id+' '+job.status,
        ...(preview?[preview]:[]),...warnings,'Use wait(job_ids=["'+job.id+'"]) for the full result.'].join('\n');
      state.messages[id]={id,fromAgentId:job.agentId,toAgentId:recipient,teamId:worker?.teamId,
        body,createdAt,wakeRequested:false,kind:'job_result',jobId:job.id,jobStatus:job.status};
      appendEvent(state,{type:'message.sent',createdAt,teamId:worker?.teamId,
        agentId:recipient,actorAgentId:job.agentId,messageId:id,jobId:job.id,detail:{kind:'job_result',status:job.status}});
    }
  }
}
