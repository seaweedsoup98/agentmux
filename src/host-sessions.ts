import { agentmuxVersion } from './broker-protocol.js';
import type { AgentmuxState,HostSession,ProviderName } from './types.js';

type Client={name:string;version?:string};
/** Which AgentMux and MCP client hold this mailbox now, so a host not restarted after an upgrade can be told. */
function stamp(host:HostSession,client?:Client):void{
  host.agentmuxVersion=agentmuxVersion();
  if(client){host.client=client.name;host.clientVersion=client.version;}
}

function nameKey(name:string):string{return name.normalize('NFC').trim().toLowerCase();}
export function findHost(state:AgentmuxState,address:string):HostSession|undefined{
  const hosts=state.hostSessions??{};
  return (Object.hasOwn(hosts,address)?hosts[address]:undefined)??Object.values(hosts).find(h=>h.name&&nameKey(h.name)===nameKey(address));
}
export function hostProcessPresent(host:HostSession):boolean{
  if(host.disconnectedAt||!Number.isSafeInteger(host.ownerPid)||host.ownerPid<=0)return false;
  try{process.kill(host.ownerPid,0);return true;}
  catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}
}
export function publicHost(host:HostSession){
  return {kind:'external' as const,id:host.id,name:host.name,provider:host.provider,
    processPresent:hostProcessPresent(host),createdAt:host.createdAt,updatedAt:host.updatedAt};
}
export type PublicHostSession=ReturnType<typeof publicHost>;

/** One mailbox per MCP connection; explicit ID required to reclaim an old one.
 * The PID check is advisory (local same-user coordination, not authentication).
 */
export function ensureHost(state:AgentmuxState,id:string,connectionId:string,client?:Client):HostSession{
  const hosts=state.hostSessions??={};
  const existing=hosts[id];
  if(existing){
    if(existing.connectionId!==connectionId||existing.disconnectedAt)throw new Error('This MCP connection no longer owns the external mailbox');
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
  name:string;provider:ProviderName;sessionId?:string;client?:Client;
}):HostSession{
  const name=options.name.normalize('NFC').trim();
  if(!name||name.length>80||/[\x00-\x1f\x7f]/.test(name)||/^(?:a|h|j|msg|d|t)_/i.test(name)||name.toLowerCase()==='parent')
    throw new Error('Choose a unique session name, not an internal ID');
  const existing=findHost(state,name);
  if(existing&&existing.id!==(options.sessionId??currentId))throw new Error('Session name already registered; use its explicit session_id to reconnect after the previous host exits');
  const hosts=state.hostSessions??={};
  const current=hosts[currentId];
  const requested=options.sessionId&&Object.hasOwn(hosts,options.sessionId)?hosts[options.sessionId]:undefined;
  if(options.sessionId&&!requested)throw new Error('Unknown external session ID');
  if(requested&&requested.id!==currentId){
    if(current&&(current.name||Object.values(state.agents).some(a=>a.supervisorSessionId===current.id)||Object.values(state.jobs).some(j=>j.replyToId===current.id)||
      Object.values(state.messages).some(m=>m.fromAgentId===current.id||m.toAgentId===current.id)))
      throw new Error('This connection already owns a different mailbox; open a separate native host');
    if(hostProcessPresent(requested))throw new Error('The previous external MCP connection may still be live; do not attach two sessions to one mailbox');
    if(requested.name&&nameKey(requested.name)!==nameKey(name))throw new Error('Reconnection name must match the registered session');
    if(requested.provider&&requested.provider!==options.provider)throw new Error('Reconnection provider must match the registered session');
    if(current)delete hosts[current.id];
    requested.connectionId=connectionId;
    requested.ownerPid=process.pid;
    requested.disconnectedAt=undefined;
    stamp(requested,options.client);
  }
  const host=requested??ensureHost(state,currentId,connectionId,options.client);
  if(host.connectionId!==connectionId||host.disconnectedAt)throw new Error('Mailbox is owned by another or disconnected MCP connection');
  if(host.name&&nameKey(host.name)!==nameKey(name))throw new Error('This MCP connection already has a different name; use a separate native host');
  if(host.provider&&host.provider!==options.provider)throw new Error('This MCP connection already has a different provider');
  host.name=name;host.provider=options.provider;host.updatedAt=new Date().toISOString();
  return host;
}
