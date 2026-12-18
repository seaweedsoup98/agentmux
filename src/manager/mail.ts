// Messages, inbox, wait, and the read-only views: status, result, list, events.
import { appendEvent } from '../events.js';
import { QueueDelivery, queueThread } from '../codex-delivery.js';
import { canWakeWithNote, deliveryInFlight, readableMessage, readableMessages } from '../delivery.js';
import { fullJob } from '../job-body.js';
import { findHostById, findHostByName, hasListener, hostProcessPresent, nameKey } from '../host-sessions.js';
import { describeJob, type JobProgress } from '../progress.js';
import { ToolError } from '../tool-error.js';
import { isPendingJob } from '../types.js';
import type {
  AgentEvent,
  AgentEventType,
  AgentJob,
  AgentMessage,
  AgentSession,
  AgentmuxState,
  DeliveryRoute,
  HostSession,
} from '../types.js';
import {
  assertAccessCeiling,
  assertCallerCanAccessAgent,
  ensureExternalMailbox,
  newId,
  prepareExecution,
  publicJob,
  requireAgent,
  resolveActor,
  resolveCaller,
  visibleAgents,
  type ManagerContext,
} from './context.js';
import { notifyJob, queueTurn } from './turns.js';

export interface InboxOptions {
  agentId?: string;
  unreadOnly?: boolean;
  markRead?: boolean;
  waitMs?:number;
  signal?:AbortSignal;
}

export interface EventsOptions {
  afterSeq?: number;
  teamId?: string;
  agentId?: string;
  types?: AgentEventType[];
  limit?: number;
}

export interface WaitOptions {
  onProgress?:(jobs:JobProgress[])=>void|Promise<void>;
  signal?:AbortSignal;
  /** Mark the caller's receipts of the jobs that have ended as read. Default: true. A caller whose reply
   * will not be seen (a canceled call) turns it off. */
  markRead?:boolean;
}

function storeMessage(
  ctx: ManagerContext,
  state: AgentmuxState,
  target: AgentSession,
  body: string,
  wake: boolean,
  now: string,
  immediate: boolean,
  tryLive: boolean,
): { message: AgentMessage; wakeJob?: AgentJob; wakeError?: string } {
  const caller = resolveCaller(ctx, state);
  if (wake && caller && caller.id !== target.id) assertAccessCeiling(caller.access, target.access);
  const message: AgentMessage = {
    id: newId('msg'), teamId: target.teamId ?? caller?.teamId,
    fromAgentId: resolveActor(ctx, state), toAgentId: target.id, body, createdAt: now,
    wakeRequested: wake,
  };
  state.messages[message.id] = message;
  appendEvent(state, {
    type: 'message.sent', createdAt: now, teamId: message.teamId,
    agentId: target.id, actorAgentId: message.fromAgentId, messageId: message.id,
    detail: { wakeRequested: wake },
  });
  if (!wake && !tryLive) return { message: structuredClone(message) };
  const job = target.activeJobId ? state.jobs[target.activeJobId] : undefined;
  if (immediate && ctx.execution.steer && job?.status === 'running' && !job.cancelRequestedAt && !target.blockedByJobId) {
    if (job.waitingFor?.length && (job.waitUntil ?? 0) > Date.now()) return { message: structuredClone(message) };
    message.steerJobId = job.id;
    message.delivery = { claimedBy: message.id, claimedAt: now };
    return { message: structuredClone(message) };
  }
  return wake ? enqueueWake(ctx, state, target, message, now) : { message: structuredClone(message) };
}

function enqueueWake(ctx: ManagerContext, state: AgentmuxState, target: AgentSession, message: AgentMessage, now: string) {
  try {
    const prompt = '[agentmux message ' + message.id + ' from ' +
      (message.fromAgentId ?? 'external supervisor') + ']\n' + message.body;
    const job = queueTurn(ctx, state, target, prompt, now, message.id);
    // The turn carries the message, so it is not waiting in the inbox as well.
    message.wakeJobId = job.id;
    message.readAt = now;
    return { message: structuredClone(message), wakeJob: job };
  } catch (error) {
    const wakeError = error instanceof Error ? error.message : String(error);
    appendEvent(state, {
      type: 'message.wake_failed', createdAt: now, teamId: message.teamId,
      agentId: target.id, actorAgentId: message.fromAgentId, messageId: message.id,
      detail: { error: wakeError.slice(0, 2048) },
    });
    return { message: structuredClone(message), wakeError };
  }
}

/** A live worker the caller can see, or a named host session, by name. Worker and host names are
 * separate, so a name that is both is refused rather than guessed (a worker sees only its own host). */
function recipientByName(
  ctx: ManagerContext,
  state: AgentmuxState,
  caller: AgentSession | undefined,
  name: string,
): { host?: HostSession; target?: AgentSession } {
  const key = nameKey(name);
  const workers = visibleAgents(ctx, state).filter((a) => a.status !== 'stopped' && a.name && nameKey(a.name) === key);
  const host = findHostByName(state, name);
  const hostVisible = host && (!caller || caller.supervisorSessionId === host.id);
  if (workers.length > 1 || (workers.length === 1 && hostVisible)) {
    const ids = [...workers.map((w) => 'worker ' + w.id), ...(hostVisible ? ['host session ' + host.id] : [])];
    throw new ToolError('AMBIGUOUS_NAME', '"' + name + '" names ' + ids.join(' and ') + '.', 'Retry with the id of the one you mean.');
  }
  if (workers.length) return { target: workers[0] };
  if (host) return { host };
  throw new ToolError('NOT_FOUND', 'Unknown agent: ' + name, 'Call list for the ids and names of your workers and named host sessions.');
}

export async function messageSend(
  ctx: ManagerContext,
  toAgentId: string,
  body: string,
  wake?: boolean,
  immediate = true,
): Promise<{ message: AgentMessage; wakeJob?: AgentJob; wakeError?: string }> {
  if (wake) {
    const state = await ctx.store.load();
    if (!findHostById(state, toAgentId) && !findHostByName(state, toAgentId)) await prepareExecution(ctx);
  }
  const result: {message:AgentMessage;wakeJob?:AgentJob;wakeError?:string} = await ctx.store.transaction((state) => {
    const caller = resolveCaller(ctx, state);
    let host: HostSession | undefined;
    let target: AgentSession | undefined;
    // "parent" is a worker's parent agent, or the host that started it.
    if (toAgentId === 'parent') {
      if (!caller) throw new Error('"parent" is only defined for managed workers');
      const parentId = caller.parentAgentId ?? caller.supervisorSessionId;
      if (!parentId) throw new Error('This worker has no parent to message');
      host = findHostById(state, parentId);
      if (!host) target = requireAgent(state, parentId);
    } else {
      host = findHostById(state, toAgentId);
      if (!host && Object.hasOwn(state.agents, toAgentId)) target = state.agents[toAgentId];
      else if (!host) ({ host, target } = recipientByName(ctx, state, caller, toAgentId));
    }

    if(host){
      if(caller&&caller.supervisorSessionId!==host.id)throw new ToolError('PERMISSION_DENIED','Managed workers may message only their own external supervisor mailbox','Message "parent" or a teammate instead.');
      // Mail to a named host that is gone would wait unread: say so now instead.
      if(host.name&&!hostProcessPresent(host))throw new ToolError('HOST_DEAD','Host session "'+host.name+'" ('+host.id+') is not connected; nothing was stored.',
        'Ask the user to reopen that host and register "'+host.name+'" again with session_register, then retry.');
      const sender=resolveActor(ctx,state);
      if(!sender)throw new Error('Send to an external session through an attached MCP connection');
      const requestWake = wake ?? (!caller && !!host.name);
      const message:AgentMessage={id:newId('msg'),teamId:caller?.teamId,fromAgentId:sender,toAgentId:host.id,
        body,createdAt:new Date().toISOString(),wakeRequested:requestWake};
      if (caller) {
        const jobId = caller.activeJobId ?? caller.latestJobId;
        if (jobId) message.jobId = jobId;
        else message.destination = { route: caller.delivery?.route === 'background' ? 'background' : 'wait' };
      } else if (requestWake && host.threadId && sender !== host.id) {
        message.destination = { route: 'queue', threadId: host.threadId };
      } else if (requestWake && hasListener(host)) {
        message.destination = { route: 'background' };
      }
      state.messages[message.id]=message;
      appendEvent(state,{type:'message.sent',createdAt:message.createdAt,teamId:message.teamId,
        agentId:host.id,actorAgentId:sender,messageId:message.id,detail:{wakeRequested:requestWake}});
      const copy = structuredClone(message);
      // The sender can report the route even while the owner is still delivering.
      // The stored job binding remains authoritative.
      const thread = queueThread(state, message);
      if (thread) copy.destination = {route:'queue', threadId:thread};
      return {message:copy,
        ...(requestWake && !message.destination && !thread
          ? {wakeError:'Stored in inbox. No active receiver was confirmed. MCP alone cannot start a turn in this UI.'} : {})};
    }
    if (caller && caller.id === target!.id) {
      throw new ToolError('SELF_SEND', 'A worker cannot message itself; nothing was stored.', 'Continue in your current turn, or message "parent" or a teammate.');
    }
    assertCallerCanAccessAgent(ctx, state, target!);
    // A child may update its running parent within its access ceiling, but a
    // report must never schedule a second parent turn without an explicit wake.
    const supervisor = !caller && ctx.mcpConnection && target!.supervisorSessionId === ctx.hostSessionId;
    const report = toAgentId === 'parent' && caller?.parentAgentId === target!.id && caller?.access === target!.access;
    const tryLive = wake === undefined && immediate && (supervisor || report);
    return storeMessage(ctx, state, target!, body, wake ?? false, new Date().toISOString(), immediate, tryLive);
  });
  if (result.message.destination?.route === 'queue' && ctx.callerAgentId) {
    await ctx.execution.signalDelivery?.().catch(() => undefined);
  } else if (result.message.destination?.route === 'queue') {
    // Two independent hosts may have no broker or worker job running.
    const id = result.message.id;
    await new QueueDelivery(ctx.store, id).deliver(id);
    const stored = (await ctx.store.load()).messages[id];
    if (stored) result.message = stored;
    if (stored?.delivery?.lastError) result.wakeError = 'Delivery has not been confirmed. Check the receiver before resending.';
  }
  if (result.message.steerJobId) {
    const id = result.message.id;
    const via = await ctx.execution.steer!(id).catch(() => 'unknown' as const);
    Object.assign(result, await ctx.store.transaction(state => {
      const message = state.messages[id];
      if (!message || message.readAt || message.delivery?.claimedBy !== id) return { wakeError: 'Delivery state changed. Check the inbox.' };
      const now = new Date().toISOString();
      if (via === 'unavailable') {
        delete message.delivery;
        if (!message.wakeRequested) {
          delete message.steerJobId;
          return { message: structuredClone(message) };
        }
        const target = requireAgent(state, message.toAgentId);
        if (target.activeJobId && target.activeJobId !== message.steerJobId) {
          return { message: structuredClone(message), wakeError: 'Active job changed. Left in inbox.' };
        }
        delete message.steerJobId;
        return enqueueWake(ctx, state, target, message, now);
      }
      if (via === 'unknown') {
        message.delivery = { via, gaveUpAt: now };
        return { message: structuredClone(message), wakeError: 'Delivery unconfirmed. No automatic retry. Inspect the target before resending.' };
      }
      message.delivery = { via, deliveredAt: now };
      message.readAt = now;
      appendEvent(state, { type: 'message.read', createdAt: now, agentId: message.toAgentId, messageId: id, detail: { via } });
      return { message: structuredClone(message) };
    }));
  }
  if (result.wakeJob) {
    // The message is stored either way; a wake turn that was not started is reported, not thrown.
    const notStarted = await notifyJob(ctx, result.wakeJob).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    if (notStarted) {
      result.wakeError = notStarted;
      result.wakeJob = (await ctx.store.load()).jobs[result.wakeJob.id] ?? result.wakeJob;
    }
    result.wakeJob = publicJob(result.wakeJob);
  }
  return result;
}

export async function inbox(ctx: ManagerContext, options: InboxOptions = {}): Promise<AgentMessage[]> {
  const unreadOnly=options.unreadOnly??true;
  const deadline=Date.now()+Math.max(0,Math.min(60000,options.waitMs??0));
  await ensureExternalMailbox(ctx);
  while(true){
    if(options.signal?.aborted)throw new Error('Inbox wait canceled; stored messages remain available');
    const state=await ctx.store.load(),target=resolveInboxTarget(ctx,state,options.agentId);
    const messages=selectInbox(state,target,unreadOnly);
    if(messages.length){
      if(!options.markRead||!messages.some((m)=>!m.readAt))return readableMessages(ctx.store,state,messages);
      const read=await ctx.store.transaction(fresh=>{
        const id=resolveInboxTarget(ctx,fresh,options.agentId);
        const selected=selectInbox(fresh,id,unreadOnly);
        const now=new Date().toISOString();
        for(const message of selected){
          if(!message.readAt){
            message.readAt=now;
            appendEvent(fresh,{type:'message.read',createdAt:now,teamId:message.teamId,agentId:message.toAgentId,
              actorAgentId:resolveActor(ctx,fresh),messageId:message.id});
          }
        }
        return {state:fresh,selected};
      });
      return readableMessages(ctx.store,read.state,read.selected);
    }
    const remaining=deadline-Date.now();
    if(remaining<=0)return [];
    await new Promise(resolve=>setTimeout(resolve,Math.min(500,remaining)));
  }
}

export async function acknowledgeMessages(ctx: ManagerContext, messageIds: string[]): Promise<AgentMessage[]> {
  const read = await ctx.store.transaction((state) => {
    const caller = resolveCaller(ctx, state);
    const now = new Date().toISOString();
    const messages = messageIds.map((messageId) => {
      const message = state.messages[messageId];
      if (!message) throw new Error('Unknown message: ' + messageId);
      if (state.hostSessions?.[message.toAgentId] && (caller || message.toAgentId!==ctx.hostSessionId || state.hostSessions[message.toAgentId].connectionId!==ctx.connectionId || state.hostSessions[message.toAgentId].disconnectedAt)) {
        throw new Error('Only the addressed external MCP connection may acknowledge this message');
      }
      if (caller && message.toAgentId !== caller.id) {
        throw new Error('Managed agents can only acknowledge their own inbox');
      }
      if (deliveryInFlight(message)) throw new Error('Message delivery is in progress');
      if (!message.readAt) {
        message.readAt = now;
        appendEvent(state, {
          type: 'message.read',
          createdAt: now,
          teamId: message.teamId,
          agentId: message.toAgentId,
          actorAgentId: resolveActor(ctx, state),
          messageId: message.id,
        });
      }
      return message;
    });
    return { state, messages };
  });
  return readableMessages(ctx.store, read.state, read.messages);
}

/** The event log (events.jsonl). Diagnostic: no MCP tool and no delivery path reads it. */
export async function events(ctx: ManagerContext, options: EventsOptions = {}): Promise<AgentEvent[]> {
  const state = await ctx.store.load();
  return selectEvents(ctx, state, await ctx.store.events(), options);
}

export async function status(
  ctx: ManagerContext,
  agentId: string,
): Promise<{ agent: AgentSession; latestJob?: AgentJob; blockedJob?: AgentJob }> {
  const state = await ctx.store.load();
  const agent = requireAgent(state, agentId);
  assertCallerCanAccessAgent(ctx, state, agent);
  return {
    agent: structuredClone(agent),
    latestJob: agent.latestJobId
      ? (state.jobs[agent.latestJobId] ? publicJob(state.jobs[agent.latestJobId]) : undefined)
      : undefined,
    ...(agent.blockedByJobId && state.jobs[agent.blockedByJobId] ? {blockedJob:publicJob(state.jobs[agent.blockedByJobId])} : {}),
  };
}

export async function result(ctx: ManagerContext, jobId: string): Promise<AgentJob> {
  const state = await ctx.store.load();
  const job = state.jobs[jobId];
  if (!job) throw new ToolError('NOT_FOUND', 'Unknown job: ' + jobId, 'Use a job id that spawn, send or recover returned.');
  const agent = requireAgent(state, job.agentId);
  assertCallerCanAccessAgent(ctx, state, agent);
  return publicJob(await fullJob(ctx.store, job));
}

/** The longest one wait blocks: the wait tool's block on a Codex host, which allows a tool call 300 s. */
export const MAX_WAIT_MS = 120_000;

export async function wait(
  ctx: ManagerContext,
  jobIds: string[],
  timeoutMs = 30_000,
  options: WaitOptions = {},
): Promise<{ jobs: AgentJob[]; timedOut: boolean; progress:JobProgress[]; messages?: AgentMessage[] }> {
  const ids = [...new Set(jobIds)];
  const timeout = Math.max(0, Math.min(timeoutMs, MAX_WAIT_MS));
  const deadline = Date.now() + timeout;
  const getJobs = (state: AgentmuxState) => ids.map((id) => {
    const job = state.jobs[id];
    if (!job) throw new ToolError('NOT_FOUND', 'Unknown job: ' + id, 'Use a job id that spawn, send or recover returned.');
    assertCallerCanAccessAgent(ctx, state, requireAgent(state, job.agentId));
    return job;
  });

  // Record blocking dependencies only while a managed turn is waiting.
  // Expiry avoids a stale wait edge if an MCP transport disappears.
  let waiterId: string | undefined;
  if (ctx.callerAgentId && timeout > 0) {
    waiterId = await ctx.store.transaction((state) => {
      const caller = resolveCaller(ctx, state);
      const jobs = getJobs(state).filter(isPendingJob);
      if (!caller || jobs.length === 0) return undefined;
      let ancestor: AgentSession | undefined = caller;
      while (ancestor) {
        const ancestorId = ancestor.id;
        if (jobs.some((job) => job.agentId === ancestorId)) {
          throw new Error('Cannot wait on an active or queued job of self or an ancestor');
        }
        ancestor = ancestor.parentAgentId ? requireAgent(state, ancestor.parentAgentId) : undefined;
      }
      const current = caller.activeJobId ? state.jobs[caller.activeJobId] : undefined;
      if (!current || current.status !== 'running') return undefined;
      if ((current.waitUntil ?? 0) > Date.now()) throw new Error('Agent already has a blocking wait');
      const reaches = (job: AgentJob, seen: Set<string>): boolean => {
        if (job.id === current.id) return true;
        if (!isPendingJob(job) || seen.has(job.id)) return false;
        seen.add(job.id);
        const deps = (job.waitUntil ?? 0) > Date.now() ? [...(job.waitingFor ?? [])] : [];
        if (job.status === 'queued') {
          const active = state.agents[job.agentId]?.activeJobId;
          const earlier = Object.values(state.jobs).filter((other) => other.agentId === job.agentId && isPendingJob(other));
          const pos = earlier.findIndex((other) => other.id === job.id);
          if (active && active !== job.id) deps.push(active);
          if (pos > 0) deps.push(earlier[pos - 1].id);
        }
        return deps.some((id) => Boolean(state.jobs[id] && reaches(state.jobs[id], seen)));
      };
      if (jobs.some((job) => reaches(job, new Set()))) throw new Error('Circular blocking wait rejected; send asynchronously instead');
      current.waitingFor = jobs.map((job) => job.id);
      current.waitUntil = deadline;
      return current.id;
    });
  }
  try {
    let lastReport=0,lastKey='';
    while (true) {
      if(options.signal?.aborted)throw new Error('Wait canceled; delegated jobs continue until explicitly canceled');
      const state=await ctx.store.load();
      const stored=getJobs(state);
      const jobs=stored.map(publicJob);
      const progress=stored.map(job=>describeJob(job,requireAgent(state,job.agentId)));
      const terminal=jobs.every(job=>!isPendingJob(job));
      const key=JSON.stringify(progress.map(p=>[p.status,p.phase,p.activity,p.nativeSessionId,p.lastOutput,p.code]));
      const now=Date.now();
      if(options.onProgress&&(terminal||now-lastReport>=10000||key!==lastKey&&now-lastReport>=1000)){
        await Promise.resolve().then(()=>options.onProgress!(progress)).catch(()=>undefined);
        lastReport=now;lastKey=key;
      }
      // What the caller is told here it does not need again from inbox, also when others still run.
      const ended=()=>jobs.filter(job=>!isPendingJob(job)).map(job=>job.id);
      // A worker's message to the caller ends the wait too: it may be a question the worker is blocked on.
      const notes=options.markRead!==false&&unreadNotes(ctx,state).length?await takeNotes(ctx):[];
      // The jobs that ended with their whole text (job-body.ts).
      const whole=()=>Promise.all(stored.map(async job=>publicJob(await fullJob(ctx.store,job))));
      if(terminal||notes.length){
        if(options.markRead!==false)await markReceiptsRead(ctx,terminal?ids:ended());
        return {jobs:await whole(),timedOut:false,progress,...(notes.length?{messages:notes}:{})};
      }
      const remaining=deadline-Date.now();
      if(remaining<=0){if(options.markRead!==false)await markReceiptsRead(ctx,ended());return {jobs:await whole(),timedOut:true,progress};}
      await new Promise(resolve=>setTimeout(resolve,Math.min(250,remaining)));
    }
  } finally {
    if (waiterId) await ctx.store.transaction((state) => {
      const current = state.jobs[waiterId!];
      if (current?.waitUntil === deadline) {
        current.waitUntil = undefined;
        current.waitingFor = undefined;
      }
    });
  }
}

/** What the caller has not read yet that a worker (or another sender) wrote to it: not job receipts. The caller
 * is the host session, or the worker for a managed caller: the same mailbox inbox reads. */
function unreadNotes(ctx:ManagerContext,state:AgentmuxState):AgentMessage[]{
  let target:string;
  try{target=resolveInboxTarget(ctx,state);}catch{return [];}
  return selectInbox(state,target,true).filter(m=>canWakeWithNote(state,m));
}

/** Mark those messages read and return them, in the shape inbox does. They are the delivery: the caller gets them
 * in the reply it is about to return. */
async function takeNotes(ctx:ManagerContext):Promise<AgentMessage[]>{
  return ctx.store.transaction(state=>{
    const notes=unreadNotes(ctx,state),now=new Date().toISOString();
    for(const message of notes){
      message.readAt=now;
      appendEvent(state,{type:'message.read',createdAt:now,teamId:message.teamId,agentId:message.toAgentId,
        actorAgentId:ctx.callerAgentId??ctx.hostSessionId,messageId:message.id});
    }
    return notes.map(m=>readableMessage(state,m));
  }).catch(()=>[]);
}

/** A caller that received a job's result through wait does not need the same result again from inbox.
 * Only receipts addressed to the caller are marked. */
async function markReceiptsRead(ctx:ManagerContext,jobIds:string[]):Promise<void>{
  const me=ctx.callerAgentId??(ctx.mcpConnection?ctx.hostSessionId:undefined);
  if(!me||!jobIds.length)return;
  await ctx.store.transaction(state=>{
    const now=new Date().toISOString();
    for(const id of jobIds){
      const receipt=state.messages['msg_done_'+id];
      if(receipt&&receipt.toAgentId===me&&!receipt.readAt&&!deliveryInFlight(receipt))receipt.readAt=now;
    }
  });
}

export async function runtimeStatus(ctx: ManagerContext) {
  return ctx.execution.status();
}

/** Bind delivery to each job. Keep the worker route only for messages without a job. */
export async function recordDelivery(ctx: ManagerContext, jobIds: string[], delivery: DeliveryRoute): Promise<void> {
  // Older callers can still supply a thread. Never bind new worker replies to a user input queue.
  const route: DeliveryRoute = { route: delivery.route === 'background' ? 'background' : 'wait' };
  await ctx.store.transaction((state) => {
    for (const id of new Set(jobIds)) {
      const job = Object.hasOwn(state.jobs, id) ? state.jobs[id] : undefined;
      if (!job) continue;
      const agent = state.agents[job.agentId];
      if (agent) {
        try { assertCallerCanAccessAgent(ctx, state, agent); } catch { continue; }
      }
      job.delivery = { ...route };
      // Only a host's dispatch says how its worker's messages reach it; a worker that woke a peer says nothing about the host.
      if (agent && agent.latestJobId === job.id && job.replyToId && state.hostSessions?.[job.replyToId]) agent.delivery = { ...route };
    }
  });
}

/** The progress of jobs the caller can see, read-only: no receipt is marked and nothing waits. */
export async function jobProgress(ctx: ManagerContext, jobIds: string[]): Promise<JobProgress[]> {
  const state = await ctx.store.load();
  return jobIds.flatMap((id) => {
    const job = state.jobs[id];
    const agent = job ? state.agents[job.agentId] : undefined;
    if (!job || !agent) return [];
    try { assertCallerCanAccessAgent(ctx, state, agent); } catch { return []; }
    return [describeJob(job, agent)];
  });
}

export async function list(ctx: ManagerContext): Promise<AgentSession[]> {
  const state = await ctx.store.load();
  return visibleAgents(ctx, state)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((agent) => structuredClone(agent));
}

function resolveInboxTarget(ctx:ManagerContext,state:AgentmuxState,requestedAgentId?:string):string{
  const caller=resolveCaller(ctx,state);
  if(caller){
    if(requestedAgentId&&requestedAgentId!==caller.id)throw new Error('Managed agents can only read their own inbox');
    return caller.id;
  }
  const address=requestedAgentId??(ctx.mcpConnection?ctx.hostSessionId:undefined);
  if(!address)throw new Error('External supervisors must specify agent_id for inbox');
  const host=findHostById(state,address)??(Object.hasOwn(state.agents,address)?undefined:findHostByName(state,address));
  if(host){
    if(host.id!==ctx.hostSessionId||host.connectionId!==ctx.connectionId||host.disconnectedAt)
      throw new Error('Only the addressed external MCP connection may read its inbox');
    return host.id;
  }
  return requireAgent(state,address).id;
}

/** Read messages are shown again only this many, newest last. */
const INBOX_WITH_READ_LIMIT = 50;

function selectInbox(
  state: AgentmuxState,
  agentId: string,
  unreadOnly: boolean,
): AgentMessage[] {
  const selected = Object.values(state.messages)
    .filter(
      (message) =>
        message.toAgentId === agentId && (!unreadOnly || !message.readAt) && !deliveryInFlight(message),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return unreadOnly ? selected : selected.slice(-INBOX_WITH_READ_LIMIT);
}

function selectEvents(
  ctx: ManagerContext,
  state: AgentmuxState,
  log: AgentEvent[],
  options: EventsOptions,
): AgentEvent[] {
  const caller = resolveCaller(ctx, state);
  const afterSeq = Math.max(0, options.afterSeq ?? 0);
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));

  if (caller && options.teamId && options.teamId !== caller.teamId) {
    throw new Error('Managed agents can only read events from their own team');
  }
  if (caller && options.agentId) {
    const target = requireAgent(state, options.agentId);
    assertCallerCanAccessAgent(ctx, state, target);
  }

  const types = options.types ? new Set(options.types) : undefined;
  return log
    .filter((event) => event.seq > afterSeq)
    .filter((event) => !options.teamId || event.teamId === options.teamId)
    .filter((event) => !options.agentId || event.agentId === options.agentId)
    .filter((event) => !types || types.has(event.type))
    .filter((event) => {
      if (!caller) return true;
      if (event.agentId === caller.id || event.actorAgentId === caller.id) return true;
      return Boolean(caller.teamId && event.teamId === caller.teamId);
    })
    .slice(0, limit);
}
