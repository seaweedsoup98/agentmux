import type { AgentEvent,AgentmuxState } from './types.js';
import { recordJobOutcome } from './delivery.js';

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
  // Job-result receipts belong to delivery (delivery.ts), not to the event log. The terminal job
  // event still triggers them here; a later change moves event storage out of state.json, and the
  // terminal transitions then call recordJobOutcome directly.
  if(input.jobId&&['job.succeeded','job.failed','job.blocked','job.canceled','job.unknown'].includes(input.type)){
    recordJobOutcome(state,input.jobId,input.createdAt);
  }
  return event;
}
