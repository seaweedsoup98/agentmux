import { isPendingJob,type AgentEvent,type AgentmuxState } from './types.js';
import { redactDiagnostic } from './compatibility.js';

/** The journal is diagnostic (no MCP tool reads it) and is rewritten with every state change. */
const MAX_EVENTS = 5_000;

export function appendEvent(
  state: AgentmuxState,
  input: Omit<AgentEvent, 'id' | 'seq'>,
): AgentEvent {
  const seq = state.nextEventSeq++;
  const event: AgentEvent = {
    id: 'evt_' + seq.toString(36).padStart(8, '0'),
    seq,
    ...input,
  };
  state.events.push(event);
  if (state.events.length > MAX_EVENTS) {
    state.events.splice(0, state.events.length - MAX_EVENTS);
  }
  // The runtime records one durable receipt with the terminal transition.
  // No extra model call and no wake/replay. The deterministic ID deduplicates.
  if(input.jobId&&['job.succeeded','job.failed','job.blocked','job.canceled','job.unknown'].includes(input.type)){
    const job=state.jobs[input.jobId],recipient=job?.replyToId;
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
          body,createdAt:input.createdAt,wakeRequested:false,kind:'job_result',jobId:job.id,jobStatus:job.status};
        appendEvent(state,{type:'message.sent',createdAt:input.createdAt,teamId:worker?.teamId,
          agentId:recipient,actorAgentId:job.agentId,messageId:id,jobId:job.id,detail:{kind:'job_result',status:job.status}});
      }
    }
  }
  return event;
}
