// External host sessions: registration, listing, whoami and disconnect.
import { publicHost, registerHost, type PublicHostSession } from '../host-sessions.js';
import type { AgentSession, AgentTeam, ProviderName } from '../types.js';
import {
  ensureExternalMailbox,
  requireAgent,
  requireTeam,
  resolveCaller,
  type ManagerContext,
} from './context.js';
import { list } from './mail.js';

export async function registerSession(ctx:ManagerContext,options:{name:string;provider:ProviderName;sessionId?:string;threadId?:string}):Promise<PublicHostSession>{
  if(ctx.callerAgentId)throw new Error('Managed workers already have an identity and cannot register as an independent host');
  ctx.attachMcp();
  if(ctx.registering)throw new Error('A session registration is already in progress');
  ctx.registering=true;
  try{
    const host=await ctx.store.transaction(state=>publicHost(registerHost(state,ctx.hostSessionId,ctx.connectionId,{...options,client:ctx.client})));
    ctx.hostSessionId=host.id;
    return host;
  }finally{ctx.registering=false;}
}

export async function listSessions(ctx:ManagerContext){
  const workers=await list(ctx),state=await ctx.store.load(),caller=resolveCaller(ctx,state);
  const hosts=Object.values(state.hostSessions??{}).filter(h=>caller?h.id===caller.supervisorSessionId:
    Boolean(h.name)||h.id===ctx.hostSessionId);
  return [...workers.map(a=>({...a,kind:'managed' as const})),...hosts.map(publicHost)];
}

export async function whoami(ctx: ManagerContext): Promise<
  | { managed: false; session?:PublicHostSession }
  | { managed: true; agent: AgentSession; team?: AgentTeam }
> {
  if (!ctx.callerAgentId) {
    if(!ctx.mcpConnection)return {managed:false};
    await ensureExternalMailbox(ctx);
    const host=(await ctx.store.load()).hostSessions?.[ctx.hostSessionId];
    return {managed:false,session:host?publicHost(host):undefined};
  }

  const state = await ctx.store.load();
  const agent = requireAgent(state, ctx.callerAgentId);
  return {
    managed: true,
    agent: structuredClone(agent),
    team: agent.teamId
      ? structuredClone(requireTeam(state, agent.teamId))
      : undefined,
  };
}

/** The host part of AgentManager.shutdown: mark this connection's external mailbox disconnected. */
export async function disconnectHost(ctx: ManagerContext): Promise<void> {
  if(ctx.mcpConnection&&!ctx.callerAgentId){
    await ctx.store.transaction(state=>{
      const host=state.hostSessions?.[ctx.hostSessionId];
      if(host&&host.connectionId===ctx.connectionId){host.disconnectedAt=new Date().toISOString();host.updatedAt=host.disconnectedAt;}
    });
  }
}
