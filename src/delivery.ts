import { isPendingJob,type AgentJob,type AgentMessage,type AgentmuxState } from './types.js';
import { redactDiagnostic } from './compatibility.js';
import { appendEvent } from './events.js';
import { fullJob } from './job-body.js';

/** A sender has exclusive ownership until its CLI/RPC finishes or the lease expires. */
export const CLAIM_STALE_MS = 60_000;
export function deliveryInFlight(m: AgentMessage, now = Date.now()): boolean {
  const d = m.delivery;
  return !!(d?.claimedBy && d.claimedAt && now - Date.parse(d.claimedAt) < CLAIM_STALE_MS);
}

/** Explicit inbox access remains available after reconnect. Never wake a different thread
 * with a note addressed to the previous one, or replay an unconfirmed delivery. */
export function canWakeWithNote(state: AgentmuxState, m: AgentMessage): boolean {
  if (!m.fromAgentId || m.kind || m.delivery?.via === 'unknown') return false;
  const host = state.hostSessions?.[m.toAgentId];
  if (!host || !state.hostSessions?.[m.fromAgentId]) return true;
  return !!m.wakeRequested && (m.destination?.route !== 'queue' || m.destination.threadId === host.threadId);
}

/** How much of a job's output a receipt carries when it is read. */
export const RECEIPT_OUTPUT_CHARS=2000;

/** The note that says text was cut, and how to get all of it. */
export function truncationNote(shown:number,total:number,jobId:string):string{
  return '[first '+shown+' of '+total+' characters; the full text: wait(job_ids=["'+jobId+'"], timeout_ms=0)]';
}

/** Deliver a job's outcome once the job has reached a terminal state.
 * The runtime records one durable receipt with the terminal transition.
 * No extra model call and no wake/replay. The deterministic ID deduplicates.
 * The receipt stores only its head line (and the warnings): the output stays in the job and is
 * filled in when the receipt is read (receiptBody), so state.json does not hold it twice. */
export function recordJobOutcome(state: AgentmuxState, jobId: string, createdAt: string): void {
  const job=state.jobs[jobId],recipient=job?.replyToId;
  // A message whose wake turn never reached the provider goes back to the inbox: the turn did not deliver it.
  const carried=job?.messageId?state.messages[job.messageId]:undefined;
  if(job&&carried&&!carried.wokenAt&&!carried.kind&&carried.wakeJobId===job.id&&carried.readAt)carried.readAt=undefined;
  if(job&&recipient&&recipient!==job.agentId&&!isPendingJob(job)&&(state.agents[recipient]||state.hostSessions?.[recipient])){
    const id='msg_done_'+job.id;
    if(!state.messages[id]){
      const worker=state.agents[job.agentId];
      const warnings=job.warnings?.length?['Warnings: '+redactDiagnostic(job.warnings.join(' | '),1000)]:[];
      const body=[(job.provider??worker?.provider??'worker')+' job '+job.id+' '+job.status,...warnings].join('\n');
      state.messages[id]={id,fromAgentId:job.agentId,toAgentId:recipient,teamId:worker?.teamId,
        body,createdAt,wakeRequested:false,kind:'job_result',jobId:job.id,jobStatus:job.status};
      appendEvent(state,{type:'message.sent',createdAt,teamId:worker?.teamId,
        agentId:recipient,actorAgentId:job.agentId,messageId:id,jobId:job.id,detail:{kind:'job_result',status:job.status}});
    }
  }
}

/** The text of a message as a reader sees it. A job receipt is stored as its head line (plus warnings);
 * here the job's output is put between them: the first RECEIPT_OUTPUT_CHARS characters, and the note
 * only when the output was cut. Any other message, and a receipt an earlier version stored with its
 * output already in it, or whose job is gone, is returned as stored. The output is that of `job`, by
 * default the job in the state; readableMessages passes the job with its whole text (job-body.ts). */
export function receiptBody(state:AgentmuxState,message:AgentMessage,job?:AgentJob):string{
  if(message.kind!=='job_result'||!message.jobId)return message.body;
  job??=state.jobs[message.jobId];
  if(!job)return message.body;
  const head=message.body.split('\n',1)[0],rest=message.body.slice(head.length);
  // What follows the head line in the new format is only the warnings line.
  if(rest&&!rest.startsWith('\nWarnings: '))return message.body;
  const output=job.status==='succeeded'?job.response:job.error??job.failure?.message??job.checkpoint?.partialResponse;
  const whole=output?redactDiagnostic(output,Infinity):undefined;
  if(!whole)return message.body;
  const cut=whole.length>RECEIPT_OUTPUT_CHARS?['\n'+truncationNote(RECEIPT_OUTPUT_CHARS,output!.length,job.id)]:[];
  return head+'\n'+whole.slice(0,RECEIPT_OUTPUT_CHARS)+cut.join('')+rest;
}

/** A copy of the message with its text as a reader sees it (see receiptBody). For a job receipt, use
 * readableMessages: the state keeps only the head of a finished job's long output. */
export function readableMessage(state:AgentmuxState,message:AgentMessage,job?:AgentJob):AgentMessage{
  const copy=structuredClone(message);
  copy.body=receiptBody(state,message,job);
  return copy;
}

/** Copies of the messages with their text as a reader sees it, a receipt with its job's whole output. */
export async function readableMessages(store:{readonly path:string},state:AgentmuxState,messages:AgentMessage[]):Promise<AgentMessage[]>{
  return Promise.all(messages.map(async(message)=>{
    const job=message.kind==='job_result'&&message.jobId?state.jobs[message.jobId]:undefined;
    return readableMessage(state,message,job&&await fullJob(store,job));
  }));
}
