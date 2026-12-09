// Shared by the AgentManager modules: the context type, caller identity, access checks, lookups and ids.
import { randomUUID } from 'node:crypto';
import { ensureHost, findHost, nameKey } from '../host-sessions.js';
import type { StateStore } from '../state.js';
import { ToolError } from '../tool-error.js';
import { isPendingJob } from '../types.js';
import type {
  AccessMode,
  AgentJob,
  AgentSession,
  AgentTeam,
  AgentmuxState,
  ExecutionController,
} from '../types.js';

/** What the manager modules share instead of `this`. The AgentManager facade owns the host fields
 * (mcpConnection, hostSessionId, registering): these accessors read them, and registration writes
 * them, so every module sees the facade's current values. */
export interface ManagerContext {
  readonly store: StateStore;
  readonly execution: ExecutionController;
  readonly callerAgentId?: string;
  readonly mcpConnection: boolean;
  readonly connectionId: string;
  hostSessionId: string;
  registering: boolean;
  /** The MCP client of this connection, once known. */
  readonly client?: { name: string; version?: string };
  attachMcp(): void;
}

export function resolveActor(ctx:ManagerContext,state:AgentmuxState):string|undefined{
  if(ctx.callerAgentId)return ctx.callerAgentId;
  if(!ctx.mcpConnection)return undefined;
  if(ctx.registering)throw new Error('Session registration in progress; retry after it completes');
  return ensureHost(state,ctx.hostSessionId,ctx.connectionId,ctx.client).id;
}

/** Use or start the execution owner before a job is recorded: if the broker cannot be used, the
 * caller gets the error and nothing is stored. */
export async function prepareExecution(ctx: ManagerContext): Promise<void> {
  await ctx.execution.prepare?.();
}

export async function ensureExternalMailbox(ctx:ManagerContext):Promise<void>{
  if(!ctx.mcpConnection||ctx.callerAgentId)return;
  if(ctx.registering)throw new Error('Session registration in progress');
  const current=(await ctx.store.load()).hostSessions?.[ctx.hostSessionId];
  if(current&&current.connectionId===ctx.connectionId&&!current.disconnectedAt)return;
  await ctx.store.transaction(state=>{resolveActor(ctx, state);});
}

export function resolveCaller(ctx: ManagerContext, state: AgentmuxState): AgentSession | undefined {
  if (!ctx.callerAgentId) return undefined;
  return requireAgent(state, ctx.callerAgentId);
}

export function assertCallerCanAccessAgent(
  ctx: ManagerContext,
  state: AgentmuxState,
  target: AgentSession,
): void {
  const caller = resolveCaller(ctx, state);
  if (!caller || caller.id === target.id) return;

  if (!caller.teamId || caller.teamId !== target.teamId) {
    throw new ToolError('PERMISSION_DENIED', 'Managed agents can only access agents in their own team', 'Message "parent" with message_send to ask for this.');
  }
}

export function assertCallerCanAccessTeam(
  ctx: ManagerContext,
  state: AgentmuxState,
  teamId: string,
): void {
  const caller = resolveCaller(ctx, state);
  if (!caller) return;
  if (!caller.teamId || caller.teamId !== teamId) {
    throw new ToolError('PERMISSION_DENIED', 'Managed agents can only access their own team', 'Message "parent" with message_send to ask for this.');
  }
}

export function assertCallerCanControlAgent(
  ctx: ManagerContext,
  state: AgentmuxState,
  target: AgentSession,
): void {
  const caller = resolveCaller(ctx, state);
  if (!caller || caller.id === target.id) return;

  let current: AgentSession | undefined = target;
  const visited = new Set<string>();
  while (current?.parentAgentId && !visited.has(current.id)) {
    visited.add(current.id);
    if (current.parentAgentId === caller.id) return;
    current = state.agents[current.parentAgentId];
  }

  throw new ToolError('PERMISSION_DENIED', 'Managed agents can only stop themselves or their descendants', 'Message "parent" with message_send to ask for this.');
}

export function requireAgent(state: AgentmuxState, agentId: string): AgentSession {
  const agent = state.agents[agentId];
  if (!agent) throw new ToolError('NOT_FOUND', 'Unknown agent: ' + agentId, 'Call list for the ids and names of your workers.');
  return agent;
}

/** The workers a caller can see: all of them for a host, its team (or only itself) for a worker. */
export function visibleAgents(ctx: ManagerContext, state: AgentmuxState): AgentSession[] {
  const caller = resolveCaller(ctx, state);
  return Object.values(state.agents).filter((agent) => {
    if (!caller) return true;
    if (!caller.teamId) return agent.id === caller.id;
    return agent.teamId === caller.teamId;
  });
}

/** A worker by id, or by the name of a live one the caller can see (with allowStopped, a stopped one
 * when no live one has the name). Host session names are never read as worker names. */
export function resolveWorker(
  ctx: ManagerContext,
  state: AgentmuxState,
  idOrName: string,
  options: { allowStopped?: boolean } = {},
): AgentSession {
  if (Object.hasOwn(state.agents, idOrName)) return state.agents[idOrName];
  const named = visibleAgents(ctx, state).filter((a) => a.name && nameKey(a.name) === nameKey(idOrName));
  const live = named.filter((a) => a.status !== 'stopped');
  const matches = live.length || !options.allowStopped ? live : named;
  if (matches.length > 1) {
    throw new ToolError('AMBIGUOUS_NAME', 'Workers ' + matches.map((a) => a.id).join(', ') + ' are all named "' + idOrName + '"', 'Retry with the id of the one you mean.');
  }
  if (matches.length) return matches[0];
  const host = findHost(state, idOrName);
  throw new ToolError('NOT_FOUND', 'Unknown agent: ' + idOrName + (host ? ' (a host session, not a worker)' : ''),
    host ? 'Use message_send to message a host session.' : 'Call list for the ids and names of your workers.');
}

/** A team by id or name. */
export function resolveTeam(state: AgentmuxState, idOrName: string): AgentTeam {
  if (Object.hasOwn(state.teams, idOrName)) return state.teams[idOrName];
  const matches = Object.values(state.teams).filter((t) => t.name && nameKey(t.name) === nameKey(idOrName));
  if (matches.length > 1) {
    throw new ToolError('AMBIGUOUS_NAME', 'Teams ' + matches.map((t) => t.id).join(', ') + ' are all named "' + idOrName + '"', 'Retry with the team id.');
  }
  if (matches.length) return matches[0];
  throw new ToolError('NOT_FOUND', 'Unknown team: ' + idOrName, 'Use the team shown by list for a worker of that team, or leave team out.');
}

export function requireTeam(state: AgentmuxState, teamId: string): AgentTeam {
  const team = state.teams[teamId];
  if (!team) throw new ToolError('NOT_FOUND', 'Unknown team: ' + teamId, 'Use the team shown by list for a worker of that team, or leave team out.');
  return team;
}

export function newId(prefix: string): string {
  return prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 12);
}

export function assertAccessCeiling(parent: AccessMode, child: AccessMode): void {
  const rank: Record<AccessMode, number> = { 'read-only': 0, 'workspace-write': 1, full: 2 };
  if (rank[child] > rank[parent]) throw new Error('Delegated access exceeds caller permission: ' + parent + ' -> ' + child);
}

export function publicJob(job: AgentJob): AgentJob {
  const copy = structuredClone(job);
  delete copy.request;
  delete copy.recoveryPrompt;
  delete copy.refreshAuth;
  delete copy.waitingFor;
  delete copy.waitUntil;
  return copy;
}

export function agentHasPending(state: AgentmuxState, agentId: string): boolean {
  return Object.values(state.jobs).some((job) => job.agentId === agentId && isPendingJob(job));
}

export function assertPendingCapacity(state: AgentmuxState): void {
  const configured = Number(process.env.AGENTMUX_MAX_PENDING_JOBS ?? '32');
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 32;
  if (Object.values(state.jobs).filter(isPendingJob).length >= limit) {
    throw new Error('Pending job limit reached (' + limit + '); wait for existing work or cancel it before delegating more');
  }
}
