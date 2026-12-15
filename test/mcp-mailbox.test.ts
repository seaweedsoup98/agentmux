import { exec, execSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn,type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp,mkdir,readFile,rm } from 'node:fs/promises';
import { join,delimiter,dirname,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore } from '../src/state.js';
import { stopIdleBroker } from '../src/broker-client.js';
import { writeFakeCommand, writeProtocolCommand } from './helpers.js';
import { AgentManager } from '../src/manager.js';
import { runWaitCommand } from '../src/wait-cli.js';
import type { AgentMessage,AgentJob } from '../src/types.js';

// These tests play independent hosts, also when a managed worker runs them.
delete process.env.AGENTMUX_AGENT_ID;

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
  async call<T>(name:string,args:Record<string,unknown>={},progressToken?:string,threadId?:string):Promise<T>{
    const result=await this.request('tools/call',{name,arguments:args,...(progressToken||threadId?{_meta:{progressToken,threadId}}:{})}) as ToolReply;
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
    const y=await b.call<{id:string;wait_command:string}>('session_register',{name:'reviewer',provider:'antigravity'});
    assert.notEqual(x.id,y.id);
    assert.match(y.wait_command,/ wait --host h_\w+ --state ".+" inbox$/);
    const listener=promisify(exec)(y.wait_command+' --timeout 15s',{timeout:25_000,windowsHide:true});
    const mailbox=new StateStore(path);
    for(let i=0;i<200 && !(await mailbox.load()).hostSessions?.[y.id].listener;i++) await delay(50);
    const active=await a.call<{delivery:string}>('message_send',{to_agent_id:'reviewer',message:'background delivery'});
    const notification=await listener;
    assert.equal(active.delivery,'listening');
    assert.match(notification.stdout,/background delivery/);
    assert.deepEqual(await b.call('inbox'),[]);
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

/** A named receiver and a sender on one temporary state file; no provider, account or broker is involved. */
async function hosts(t: test.TestContext, provider: 'claude'|'antigravity') {
  const root=await mkdtemp(join(tmpdir(),'agentmux-listen-')), path=join(root,'state.json'), store=new StateStore(path);
  const execution={owner:{mode:'local' as const,instanceId:'listen',pid:process.pid,persistent:false},async submit(){},async shutdown(){}};
  const managers:AgentManager[]=[];
  const connect=async(name:string,kind:'claude'|'antigravity'|'codex')=>{
    const manager=await AgentManager.create(store,'',execution);managers.push(manager);
    return {manager,host:await manager.registerSession({name,provider:kind})};
  };
  t.after(async()=>{
    await Promise.all(managers.map(m=>m.shutdown()));
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  const receiver=await connect('receiver',provider), sender=await connect('sender','codex'), id=receiver.host.id;
  const listen=(timeout='10s',pollMs=10)=>{
    const lines:string[]=[],errors:string[]=[];
    const exit=runWaitCommand(['--host',id,'--state',path,'--timeout',timeout,'inbox'],l=>lines.push(l),{pollMs,err:l=>errors.push(l)});
    return {exit,errors,output:()=>lines.join('\n')};
  };
  const listener=async()=>(await store.load()).hostSessions![id].listener;
  const armed=async(previous?:number)=>{
    for(let i=0;i<300;i++){const l=await listener();if(l&&l.until!==previous)return l;await delay(10);}
    throw new Error('listener did not start');
  };
  const send=(text:string)=>sender.manager.messageSend('receiver',text);
  const unread=async()=>Object.values((await store.load()).messages).filter(m=>!m.readAt).map(m=>m.body);
  return {receiver,connect,store,id,listen,listener,armed,send,unread};
}

for(const provider of ['claude','antigravity'] as const){
  test(provider+' listener: mail that arrives while none is armed is kept and each message is delivered once',async t=>{
    const h=await hosts(t,provider);
    const early=await h.send('before start');
    assert.match(early.wakeError??'',/No active receiver/);
    const first=h.listen();
    assert.equal(await first.exit,0);
    assert.match(first.output(),/before start/);
    assert.match(first.output(),new RegExp('restart this in the background: .* wait --host '+h.id+' --state ".+" inbox'));
    assert.equal(await h.listener(),undefined);
    await h.send('between listeners');
    const second=h.listen();
    assert.equal(await second.exit,0);
    assert.match(second.output(),/between listeners/);
    assert.doesNotMatch(second.output(),/before start/);
    assert.deepEqual(await h.unread(),[]);
  });

  test(provider+' listener: expiry consumes nothing, frees the slot and the rearmed one delivers',async t=>{
    const h=await hosts(t,provider);
    const expired=h.listen('50ms');
    assert.equal(await expired.exit,1);
    assert.match(expired.output(),/No message was consumed\. .*restart in the background with .* inbox/);
    assert.equal(await h.listener(),undefined);
    assert.equal((await h.send('after expiry')).message.destination,undefined);
    assert.deepEqual(await h.unread(),['after expiry']);
    const rearmed=h.listen();
    assert.equal(await rearmed.exit,0);
    assert.match(rearmed.output(),/after expiry/);
  });

  test(provider+' listener: a reconnected host receives, the listener of the old connection does not',async t=>{
    const h=await hosts(t,provider);
    // The old listener sleeps through the whole reconnect, so it wakes up to a mailbox that is not its own.
    const old=h.listen('20s',2000);
    const {until}=await h.armed();
    await h.receiver.manager.shutdown();
    const again=await h.connect('receiver',provider);
    assert.equal(again.host.id,h.id);
    assert.equal(again.host.receiver,'inbox','the old listener does not count for the new connection');
    const fresh=h.listen('10s');
    await h.armed(until);
    assert.equal((await h.send('after reconnect')).message.destination?.route,'background');
    assert.equal(await fresh.exit,0);
    assert.match(fresh.output(),/after reconnect/);
    const next=h.listen('9s');
    const current=await h.armed(until);
    assert.equal(await old.exit,1);
    assert.doesNotMatch(old.output(),/after reconnect/);
    assert.match(old.output(),/connection it served closed or was replaced.*session_register/);
    assert.deepEqual(await h.listener(),current,'the old listener leaves the new one armed');
    await h.send('still armed');
    assert.equal(await next.exit,0);
    assert.match(next.output(),/still armed/);
  });

  test(provider+' listener: simultaneous starts arm one, and a crashed one does not block the next',async t=>{
    const h=await hosts(t,provider);
    const dead=spawnSync(process.execPath,['-e','0'],{windowsHide:true}).pid;
    await h.store.transaction(s=>{s.hostSessions![h.id].listener={pid:dead,until:Date.now()+60_000};});
    assert.match((await h.send('after crash')).wakeError??'',/No active receiver/);
    const recovered=h.listen();
    assert.equal(await recovered.exit,0);
    assert.match(recovered.output(),/after crash/);
    const pair=[h.listen('10s'),h.listen('9s')];
    const refused=await Promise.race(pair.map(async p=>({p,code:await p.exit})));
    assert.equal(refused.code,2);
    assert.match(refused.p.errors.join(' '),/already active/);
    await h.send('only once');
    assert.deepEqual((await Promise.all(pair.map(p=>p.exit))).sort(),[0,2]);
    assert.equal(pair.map(p=>p.output()).join('\n').match(/only once/g)?.length,1);
    assert.deepEqual(await h.unread(),[]);
  });
}

test('MCP passes a live message through the broker to the original Codex turn', async () => {
  const root=await mkdtemp(join(tmpdir(),'agentmux-steer-broker-'));
  const bin=join(root,'bin'), cwd=join(root,'repo'), path=join(root,'state.json'), log=join(root,'rpc.log');
  await mkdir(bin); await mkdir(cwd);
  await writeProtocolCommand(bin,'codex',resolve('test/fixtures/fake-codex-app-server.cjs'),[log]);
  const a=new Peer(path,bin,true);
  let agent:string|undefined;
  try {
    await a.init();
    const start=await a.call<{agent:string;job:string;continuation:string}>('spawn',
      {provider:'codex',prompt:'hang',cwd,access:'read-only'},undefined,'codex-test-thread');
    assert.equal(start.continuation,'wait');
    agent=start.agent;
    const methods=async()=> (await readFile(log,'utf8').catch(()=> ''));
    for(let i=0;i<250 && !(await methods()).includes('turn/start');i++) await delay(40);
    assert.match(await methods(),/turn\/start/);
    const store=new StateStore(path);
    const worker=await AgentManager.create(store,start.agent);
    try {
      const question=await worker.messageSend('parent','which input?');
      const early=await a.call<{messages:{id:string;text:string}[]}>('wait',{job_ids:[start.job],timeout_ms:1000});
      assert.equal(early.messages.length,1);
      assert.equal(early.messages[0].id,question.message.id);
      assert.equal(early.messages[0].text,'which input?');
    } finally { await worker.shutdown(); }
    const sent=await a.call<{delivery:string}>('message_send',{to_agent_id:agent,message:'second-input',wake:true});
    assert.equal(sent.delivery,'steer');
    const result=await a.call<{jobs:{response:string}[];messages?:unknown[]}>('wait',{job_ids:[start.job],timeout_ms:5000});
    assert.match(result.jobs[0].response,/steered:.*second-input/s);
    assert.equal(result.messages,undefined);
    assert.deepEqual(await a.call('inbox'),[]);
    const state=await store.load();
    assert.deepEqual(state.jobs[start.job].delivery,{route:'wait'});
    assert.ok(state.messages['msg_done_'+start.job].readAt);
    assert.equal(state.messages['msg_done_'+start.job].delivery,undefined);
    assert.equal((await methods()).match(/turn\/start/g)?.length,1);
    assert.equal((await methods()).match(/turn\/steer/g)?.length,1);
  } finally {
    if(agent) await a.call('stop',{agent_id:agent}).catch(()=>undefined);
    await a.close();
    await stopIdleBroker(path).catch(()=>undefined);
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
});
