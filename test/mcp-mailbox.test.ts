import { execSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn,type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp,mkdir,rm } from 'node:fs/promises';
import { join,delimiter,dirname,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore } from '../src/state.js';
import { stopIdleBroker } from '../src/broker-client.js';
import { writeFakeCommand } from './helpers.js';
import type { AgentMessage,AgentJob } from '../src/types.js';

type Rpc={id?:number;method?:string;params?:Record<string,unknown>;result?:unknown;error?:{message?:string}};
type ToolReply={content?:{text?:string}[];isError?:boolean};
class Peer {
  private seq=0;
  private pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();
  private child:ChildProcessWithoutNullStreams;
  private stderr='';
  readonly notifications:Rpc[]=[];
  constructor(path:string,bin:string,broker=false){
    const env={...process.env,AGENTMUX_STATE_PATH:path,AGENTMUX_EXECUTION:broker?'broker':'local',AGENTMUX_BROKER_IDLE_MS:'1000',
      PATH:bin+delimiter+dirname(process.execPath)};
    delete (env as NodeJS.ProcessEnv).AGENTMUX_AGENT_ID;
    this.child=spawn(process.execPath,['--import','tsx',resolve('src/index.ts')],{
      env,windowsHide:true,stdio:['pipe','pipe','pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data',s=>{this.stderr=(this.stderr+s).slice(-8000);});
    this.child.stdin.on('error',()=>undefined);
    const r=createInterface({input:this.child.stdout});
    r.on('line',line=>{
      const msg=JSON.parse(line) as Rpc;
      if(msg.id===undefined){this.notifications.push(msg);return;}
      const p=this.pending.get(msg.id);if(!p)return;
      this.pending.delete(msg.id);
      if(msg.error)p.reject(new Error(msg.error.message??'RPC failure'));else p.resolve(msg.result);
    });
    this.child.once('exit',()=>{r.close();for(const p of this.pending.values())p.reject(new Error('MCP exited: '+this.stderr));this.pending.clear();});
  }
  async init(){
    const r=await this.request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'claude-code',version:'1'}});
    assert.ok(r);
    this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  }
  private request(method:string,params:Record<string,unknown>):Promise<unknown>{
    const id=++this.seq;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('MCP timeout: '+method+' '+this.stderr));},25000);
      this.pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});
      this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    });
  }
  async call<T>(name:string,args:Record<string,unknown>={},progressToken?:string):Promise<T>{
    const result=await this.request('tools/call',{name,arguments:args,...(progressToken?{_meta:{progressToken}}:{})}) as ToolReply;
    if(result.isError)throw new Error(result.content?.[0]?.text??'Tool failed');
    return JSON.parse(result.content?.[0]?.text??'null') as T;
  }
  async close(){
    if(this.child.exitCode!==null||this.child.signalCode!==null)return;
    const closed=new Promise<void>(resolve=>this.child.once('exit',()=>resolve()));
    this.child.stdin.end();
    let timer:ReturnType<typeof setTimeout>|undefined;
    await Promise.race([closed,new Promise<void>(resolve=>{timer=setTimeout(()=>{this.child.kill();resolve();},1500);})]);
    if(timer)clearTimeout(timer);
    if(this.child.exitCode===null&&this.child.signalCode===null)await closed;
  }
}

test('two actual MCP stdio clients exchange named mail and receive terminal results from the broker',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-mcp-mail-')),bin=join(root,'bin'),cwd=join(root,'repo');
  await mkdir(bin);await mkdir(cwd);
  const path=join(root,'state.json');
  const peers:Peer[]=[];
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "const id='native-'+process.env.AGENTMUX_AGENT_ID;",
    "console.log(JSON.stringify({type:'thread.started',thread_id:id}));",
    "setTimeout(()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'confirmed'}}));console.log(JSON.stringify({type:'turn.completed'}));},1200);",
  ].join('\n'));
  try{
    const a=new Peer(path,bin,true);peers.push(a);await a.init();
    const b=new Peer(path,bin,true);peers.push(b);await b.init();
    const x=await a.call<{id:string}>('session_register',{name:'optimizer',provider:'codex'});
    const y=await b.call<{id:string}>('session_register',{name:'reviewer',provider:'antigravity'});
    assert.notEqual(x.id,y.id);
    const wait=b.call<AgentMessage[]>('inbox',{wait_ms:10000});
    const sent=await a.call<{id:string}>('message_send',{to_agent_id:'reviewer',message:'review my model'});
    const received=(await wait)[0] as unknown as {id:string;from:string;text:string};
    assert.equal(received.id,sent.id);
    assert.equal(received.from,x.id);
    assert.deepEqual(await b.call('inbox'),[],'inbox marks what it returns as read');
    const reply=await b.call<{id:string}>('message_send',{to_agent_id:'optimizer',message:'reply'});
    const read=await a.call<{id:string}[]>('inbox');
    assert.equal(read[0].id,reply.id);
    // spawn returns at once; the host runs the wait command in the background and is woken with the result,
    // which is then not repeated in the inbox.
    const launched=await a.call<{job:string;status:string;continuation:string;wait_command:string}>('spawn',{provider:'codex',prompt:'test',cwd,access:'read-only'});
    assert.equal(launched.continuation,'background');
    assert.match(launched.wait_command,/ wait --host h_\w+ --state ".+" j_/);
    const woken=execSync(launched.wait_command,{encoding:'utf8',timeout:60_000});
    assert.match(woken,/finished/);assert.equal(JSON.parse(woken.trim().split(/\r?\n/)[1]).response,'confirmed');
    const done=await a.call<{jobs:{job:string;status:string}[]}>('wait',{job_ids:[launched.job],timeout_ms:0});
    assert.equal(done.jobs[0].status,'succeeded');
    assert.deepEqual(await a.call('inbox'),[]);
    assert.deepEqual(await b.call('inbox'),[]);
    const state=await new StateStore(path).load();
    assert.equal(Object.keys(state.jobs).length,1);
    const pending=await b.call<{id:string}>('message_send',{to_agent_id:'optimizer',message:'before exit'});
    await a.close();
    assert.ok((await new StateStore(path).load()).hostSessions?.[x.id].disconnectedAt);
    await assert.rejects(b.call('message_send',{to_agent_id:x.id,message:'offline'}),/HOST_DEAD/);
    const again=new Peer(path,bin,true);peers.push(again);await again.init();
    assert.equal((await again.call<{id:string}>('session_register',{name:'optimizer',provider:'codex',session_id:x.id})).id,x.id);
    assert.equal((await again.call<{id:string}[]>('inbox'))[0].id,pending.id);
  }finally{
    await Promise.all(peers.map(p=>p.close()));
    await stopIdleBroker(path).catch(()=>undefined);
    await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
});
