// Real AgentMux MCP endpoint, disposable Codex client and state. --live uses four provider calls.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, copyFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { StateStore } from '../dist/state.js';
import { initializeE2EWorkspace } from '../dist/e2e-workspace.js';

if (process.env.AGENTMUX_AGENT_ID) throw Error('Run locally');
const root = await mkdtemp(join(tmpdir(),'amx-wait-'));
const live = process.argv.includes('--live');
const cwd = join(root,'workspace');
const store = new StateStore(join(root,'state.json'));
await mkdir(cwd);
await initializeE2EWorkspace(cwd);
if (live) await copyFile(join(homedir(),'.agentmux','agents.json'),join(root,'agents.json'));
const entry = resolve(process.env.AGENTMUX_TEST_ENTRY ?? 'dist/index.js');
const child = spawn(process.execPath,[entry],{cwd,windowsHide:true,stdio:['pipe','pipe','ignore'],
  env:{...process.env,AGENTMUX_STATE_PATH:store.path,AGENTMUX_EXECUTION:'local',AGENTMUX_CODEX_QUEUE:'1'}});
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
const closed = new Promise(resolve=>child.on('close',resolve));
const threadId = randomUUID();
let seq=0;
const write = body=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n');
async function request(method,params) {
  const id=++seq;
  write({id,method,params});
  while(true) {
    const line=await lines.next();
    if(line.done) throw Error('Disconnected');
    const reply=JSON.parse(line.value);
    if(reply.id!==id)continue;
    if(reply.error)throw Error('MCP request failed');
    return reply.result;
  }
}
async function call(name,args) {
  const result=await request('tools/call',{name,arguments:args,_meta:{threadId}});
  const body=JSON.parse(result.content[0].text);
  if(result.isError)throw Error(body.code??'Tool error');
  return body;
}
const report={pass:false};
try {
  const init=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'codex-mcp-client',version:'1'}});
  write({method:'notifications/initialized'});
  const list=await request('tools/list',{});
  report.connected=['spawn_many','wait'].every(name=>list.tools.some(t=>t.name===name));
  report.waitOnly=init.instructions?.includes('use only wait(job_ids)')===true;
  if(!report.connected || !report.waitOnly)throw Error('Wrong MCP version');
  if(live) {
    const agents=['claude','claude','antigravity','antigravity'].map((provider,i)=>({
      provider,name:'verify-'+i,cwd,workspace:'shared',access:'read-only',turn_timeout_ms:150000,
      prompt:'Use no tools or files. Reply with just this string: '+randomBytes(7).toString('hex')
    }));
    const batch=await call('spawn_many',{agents});
    report.continuation=batch.continuation;
    report.errors=batch.errors?.map(e=>e.code);
    const pending=new Set(batch.jobs.map(j=>j.job));
    const finished=[];
    while(pending.size) {
      const result=await call('wait',{job_ids:[...pending],timeout_ms:45000});
      for(const j of result.jobs) if(!['queued','running'].includes(j.status)&&pending.delete(j.job)) finished.push(j);
    }
    const state=await store.load();
    report.jobs=finished.map(j=>{
      const expected=agents.find(a=>a.name===state.agents[j.agent].name);
      const receipt=state.messages['msg_done_'+j.job];
      return {job:j.job,provider:j.provider,status:j.status,session:j.session,code:j.code,
        matched:!!expected && expected.provider===j.provider && expected.prompt.endsWith(': '+j.response?.trim()),
        read:!!receipt?.readAt,route:state.jobs[j.job].delivery?.route};
    });
    report.deliveries=Object.values(state.messages).filter(m=>m.delivery || m.destination?.route==='queue').length;
    report.unread=Object.values(state.messages).filter(m=>!m.readAt).length;
    report.pass=report.continuation==='wait' && report.jobs.length===4 && new Set(finished.map(j=>j.session)).size===4 &&
      report.jobs.every(j=>j.status==='succeeded' && j.matched && j.read && j.session && j.route==='wait') &&
      !report.deliveries && !report.unread;
  } else report.pass=true;
} catch(e) {report.failure=/^[A-Z_]+$/.test(e.message)?e.message:e.name;}
finally {
  child.stdin.end();
  report.exit=await closed;
  if(!report.pass || report.exit!==0)process.exitCode=1;
  await rm(root,{recursive:true,force:true,maxRetries:5}).catch(e=>report.cleanup=e.code);
  console.log(JSON.stringify(report));
}
