import { agentmuxVersion } from './broker-protocol.js';
import { ToolError } from './tool-error.js';
import type { AgentmuxState,HostSession,ProviderName } from './types.js';

type Client={name:string;version?:string};
/** Which AgentMux and MCP client hold this mailbox now, so a host not restarted after an upgrade can be told. */
function stamp(host:HostSession,client?:Client):void{
  host.agentmuxVersion=agentmuxVersion();
  if(client){host.client=client.name;host.clientVersion=client.version;}
}

export function nameKey(name:string):string{return name.normalize('NFC').trim().toLowerCase();}
/** A worker or session name as stored, or undefined when it could be read as an id or as "parent". */
export function addressableName(raw:string):string|undefined{
  const name=raw.normalize('NFC').trim();
  return !name||name.length>80||/[\x00-\x1f\x7f]/.test(name)||/^(?:a|h|j|msg|d|t)_/i.test(name)||name.toLowerCase()==='parent'?undefined:name;
}
export const NAME_RULE='a descriptive name: not "parent", and not starting like an id (a_, h_, j_, msg_, d_, t_)';
export function findHostById(state:AgentmuxState,id:string):HostSession|undefined{
  const hosts=state.hostSessions??{};
  return Object.hasOwn(hosts,id)?hosts[id]:undefined;
}
/** A host session by name. Names are unique; state written before that prefers the live one, then the newest. */
export function findHostByName(state:AgentmuxState,name:string):HostSession|undefined{
  const matches=Object.values(state.hostSessions??{}).filter(h=>h.name&&nameKey(h.name)===nameKey(name));
  return matches.find(hostProcessPresent)??matches.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0];
}
export function findHost(state:AgentmuxState,address:string):HostSession|undefined{
  return findHostById(state,address)??findHostByName(state,address);
}
export function hostProcessPresent(host:HostSession):boolean{
  if(host.disconnectedAt||!Number.isSafeInteger(host.ownerPid)||host.ownerPid<=0)return false;
  try{process.kill(host.ownerPid,0);return true;}
  catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}
}
export function hasListener(host: HostSession): boolean {
  const listener = host.listener;
  if (!listener || listener.until <= Date.now() || !Number.isSafeInteger(listener.pid) || listener.pid <= 0) return false;
  try { process.kill(listener.pid, 0); return true; }
  catch { return false; }
}
export function publicHost(host:HostSession){
  const processPresent = hostProcessPresent(host);
  const receiver = !processPresent ? 'offline' : host.threadId ? 'codex' : hasListener(host) ? 'listening' : 'inbox';
  return {kind:'external' as const,id:host.id,name:host.name,provider:host.provider,
    processPresent,receiver,createdAt:host.createdAt,updatedAt:host.updatedAt};
}
export type PublicHostSession=ReturnType<typeof publicHost>;

const conflict=(message:string,next:string)=>new ToolError('SESSION_CONFLICT',message,next);

/** One mailbox per MCP connection. An old one is reclaimed by its ID, or by its name once its host has exited.
 * The PID check is advisory (local same-user coordination, not authentication).
 */
export function ensureHost(state:AgentmuxState,id:string,connectionId:string,client?:Client):HostSession{
  const hosts=state.hostSessions??={};
  const existing=hosts[id];
  if(existing){
    if(existing.connectionId!==connectionId||existing.disconnectedAt)throw conflict('This MCP connection no longer owns the external mailbox','Restart this host, then register its name again with session_register.');
    if(client&&existing.client!==client.name)stamp(existing,client);
    return existing;
  }
  const now=new Date().toISOString();
  const created:HostSession={id,connectionId,ownerPid:process.pid,createdAt:now,updatedAt:now};
  stamp(created,client);
  hosts[id]=created;
  return created;
}

export function registerHost(state:AgentmuxState,currentId:string,connectionId:string,options:{
  name:string;provider:ProviderName;sessionId?:string;client?:Client;threadId?:string;
}):HostSession{
  const name=addressableName(options.name);
  if(!name)throw new ToolError('INVALID_INPUT','Choose a unique session name, not an internal ID','Pass '+NAME_RULE+'.');
  const hosts=state.hostSessions??={};
  const current=hosts[currentId];
  if(options.sessionId&&!Object.hasOwn(hosts,options.sessionId))
    throw new ToolError('NOT_FOUND','Unknown external session ID','Leave session_id out to reattach the exited session of this name, or call list for session ids.');
  const existing=findHostByName(state,name);
  // The name of a session whose host exited reattaches its mailbox, as its session_id does.
  const requested=options.sessionId?hosts[options.sessionId]:existing&&existing.id!==currentId&&!hostProcessPresent(existing)?existing:undefined;
  if(existing&&existing.id!==(requested?.id??currentId))
    throw conflict('Session name already registered by '+existing.id+(hostProcessPresent(existing)?', whose host is still connected':''),
      'Choose another name, or pass only this name after that host exits.');
  if(requested&&requested.id!==currentId){
    if(current?.name)throw conflict('This connection already owns a different mailbox; open a separate native host','Keep using "'+current.name+'" here, or reattach from a newly opened host.');
    if(hostProcessPresent(requested))throw conflict('The previous external MCP connection may still be live; do not attach two sessions to one mailbox','Retry after that host exits.');
    if(requested.name&&nameKey(requested.name)!==nameKey(name))throw conflict('Reconnection name must match the registered session','Pass the name "'+requested.name+'".');
    if(requested.provider&&requested.provider!==options.provider)throw conflict('Reconnection provider must match the registered session','Reattach from a '+requested.provider+' host, or choose another name.');
    if(current){
      // What this connection did before registering moves with it to the reattached mailbox.
      for(const agent of Object.values(state.agents))if(agent.supervisorSessionId===current.id)agent.supervisorSessionId=requested.id;
      for(const job of Object.values(state.jobs))if(job.replyToId===current.id)job.replyToId=requested.id;
      for(const message of Object.values(state.messages)){
        if(message.fromAgentId===current.id)message.fromAgentId=requested.id;
        if(message.toAgentId===current.id)message.toAgentId=requested.id;
      }
      delete hosts[current.id];
    }
    requested.connectionId=connectionId;
    delete requested.threadId;
    delete requested.listener;
    requested.ownerPid=process.pid;
    requested.disconnectedAt=undefined;
    stamp(requested,options.client);
  }
  const host=requested??ensureHost(state,currentId,connectionId,options.client);
  if(host.connectionId!==connectionId||host.disconnectedAt)throw conflict('Mailbox is owned by another or disconnected MCP connection','Restart this host, then register its name again with session_register.');
  if(host.name&&nameKey(host.name)!==nameKey(name))throw conflict('This MCP connection already has a different name; use a separate native host','Keep using "'+host.name+'" here, or open another host for this name.');
  if(host.provider&&host.provider!==options.provider)throw conflict('This MCP connection already has a different provider','Pass provider "'+host.provider+'".');
  if (options.provider === 'codex' && options.threadId) {
    if (host.threadId && host.threadId !== options.threadId) {
      throw conflict('This mailbox is already bound to another Codex thread', 'Use a separate MCP connection.');
    }
    host.threadId = options.threadId;
  }
  host.name=name;host.provider=options.provider;host.updatedAt=new Date().toISOString();
  return host;
}
