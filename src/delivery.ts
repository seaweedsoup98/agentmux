import { isPendingJob,type AgentmuxState } from './types.js';
import { redactDiagnostic } from './compatibility.js';
import { appendEvent } from './events.js';

/** How much of a job's output a receipt carries. */
export const RECEIPT_OUTPUT_CHARS=2000;

/** The note that says text was cut, and how to get all of it. */
export function truncationNote(shown:number,total:number,jobId:string):string{
  return '[first '+shown+' of '+total+' characters; the full text: wait(job_ids=["'+jobId+'"], timeout_ms=0)]';
}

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
      // The receipt carries the first 2000 characters; the note is there only when the output was cut.
      const whole=output?redactDiagnostic(output,Infinity):undefined;
      const preview=whole?whole.slice(0,RECEIPT_OUTPUT_CHARS):undefined;
      const cut=whole&&whole.length>RECEIPT_OUTPUT_CHARS?[truncationNote(RECEIPT_OUTPUT_CHARS,output!.length,job.id)]:[];
      const warnings=job.warnings?.length?['Warnings: '+redactDiagnostic(job.warnings.join(' | '),1000)]:[];
      const body=[(job.provider??worker?.provider??'worker')+' job '+job.id+' '+job.status,
        ...(preview?[preview]:[]),...cut,...warnings].join('\n');
      state.messages[id]={id,fromAgentId:job.agentId,toAgentId:recipient,teamId:worker?.teamId,
        body,createdAt,wakeRequested:false,kind:'job_result',jobId:job.id,jobStatus:job.status};
      appendEvent(state,{type:'message.sent',createdAt,teamId:worker?.teamId,
        agentId:recipient,actorAgentId:job.agentId,messageId:id,jobId:job.id,detail:{kind:'job_result',status:job.status}});
    }
  }
}
