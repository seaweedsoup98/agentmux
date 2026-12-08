import type { AgentEvent,AgentmuxState } from './types.js';
import { recordJobOutcome } from './delivery.js';

/** Record an event as part of the caller's state transaction. The event is only staged in
 * state.events: StateStore.transaction appends it to events.jsonl after the state is written, and
 * drops it if the transaction throws. The log is diagnostic; no MCP tool reads it. */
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
  // Job-result receipts belong to delivery (delivery.ts), not to the event log. Every terminal job
  // transition records its event here, in the transaction that ends the job, so this one call
  // creates the receipt for all of them; storing events elsewhere does not change that.
  if(input.jobId&&['job.succeeded','job.failed','job.blocked','job.canceled','job.unknown'].includes(input.type)){
    recordJobOutcome(state,input.jobId,input.createdAt);
  }
  return event;
}
