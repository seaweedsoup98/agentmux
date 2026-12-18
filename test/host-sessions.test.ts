import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,delimiter,dirname} from 'node:path';
import {AgentManager} from '../src/manager.js';
import {StateStore} from '../src/state.js';
import {appendEvent} from '../src/events.js';
import {receiptBody} from '../src/delivery.js';
import {writeFakeCommand} from './helpers.js';
import type {AgentmuxState} from '../src/types.js';

test('independent named hosts exchange attributed messages and explicit receipts; no implicit wake',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-host-mail-'));
  const store=new StateStore(join(root,'state.json'));
  const a=await AgentManager.create(store,undefined),b=await AgentManager.create(store,undefined);
  const c=await AgentManager.create(store,undefined);
  try{
    a.attachMcp();b.attachMcp();c.attachMcp();
    const x=await a.registerSession({name:'수리모델',provider:'codex'});
    const y=await b.registerSession({name:'review',provider:'antigravity'});
    assert.notEqual(x.id,y.id);
    assert.equal((await b.registerSession({name:'REVIEW',provider:'antigravity'})).id,y.id);
    await assert.rejects(c.registerSession({name:'review',provider:'claude'}),/already registered/);
    await assert.rejects(c.registerSession({name:'review',provider:'antigravity',sessionId:y.id}),/still be live/);
    const entries=await a.listSessions();
    assert.ok(entries.some(e=>e.id===y.id&&e.kind==='external'));
    const waiting=b.inbox({waitMs:4000});
    const delivery=await a.messageSend('review','check formulation',true);
    assert.equal(delivery.message.fromAgentId,x.id);
    assert.equal(delivery.message.toAgentId,y.id);
    assert.equal(delivery.wakeJob,undefined);
    assert.match(delivery.wakeError??'',/cannot start a turn/);
    assert.equal((await waiting)[0]?.id,delivery.message.id);
    assert.equal((await b.inbox())[0]?.readAt,undefined);
    await assert.rejects(a.inbox({agentId:y.id}),/addressed external/);
    await assert.rejects(a.acknowledgeMessages([delivery.message.id]),/addressed external/);
    await b.acknowledgeMessages([delivery.message.id]);
    assert.deepEqual(await b.inbox(),[]);
    const reply=await b.messageSend('수리모델','found counterexample');
    assert.equal(reply.message.fromAgentId,y.id);
    assert.equal((await a.inbox({markRead:true}))[0]?.body,'found counterexample');
    assert.equal(Object.keys((await store.load()).jobs).length,0);
    const pending=await a.messageSend('review','pending before exit');
    await b.shutdown();
    await assert.rejects(a.messageSend(y.id,'offline message'),/not connected/);
    await assert.rejects(a.messageSend('review','offline message'),/not connected/);
    const reattached=await c.registerSession({name:'review',provider:'antigravity',sessionId:y.id});
    assert.equal(reattached.id,y.id);
    assert.equal((await c.inbox())[0]?.id,pending.message.id);
    await assert.rejects(b.inbox(),/no longer owns/);
  }finally{
    await a.shutdown();await b.shutdown();await c.shutdown();
    await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
});

test('managed worker completion receipts follow the requesting host and are generated once for actual terminal states',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-job-receipt-')),bin=join(root,'bin'),cwd=join(root,'repo');
  await mkdir(bin);await mkdir(cwd);
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "const id='native-'+process.env.AGENTMUX_AGENT_ID;",
    "const p=require('node:fs').readFileSync(0,'utf8').replace(/^\\[AgentMux: you are a worker\\.[^\\]]*\\]\\n\\n/,'');",
    "console.log(JSON.stringify({type:'thread.started',thread_id:id}));",
    "if(p==='fail'){console.log(JSON.stringify({type:'turn.failed',error:{message:'You hit your usage limit'}}));process.exitCode=1;}",
    "else{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'verified result'}}));console.log(JSON.stringify({type:'turn.completed'}));}"
  ].join('\n'));
  const old=process.env.PATH;process.env.PATH=bin+delimiter+dirname(process.execPath);
  const store=new StateStore(join(root,'state.json')),a=await AgentManager.create(store,undefined),b=await AgentManager.create(store,undefined);
  let child:AgentManager|undefined;
  try{
    a.attachMcp();b.attachMcp();
    const who=await a.whoami();
    assert.equal(who.managed,false);
    const host=who.managed?undefined:who.session;
    assert.ok(host);
    const other=await b.registerSession({name:'other',provider:'claude'});
    const first=await a.spawn({provider:'codex',cwd,prompt:'review',access:'read-only'});
    assert.equal(first.agent.supervisorSessionId,host.id);
    assert.equal(first.job.replyToId,host.id);
    const result=await a.wait([first.job.id],15000);
    assert.equal(result.jobs[0].status,'succeeded');
    // wait already returned the result, so its receipt is stored but not left unread.
    const receipt=(await store.load()).messages['msg_done_'+first.job.id];
    assert.equal(receipt.kind,'job_result');assert.equal(receipt.jobStatus,'succeeded');
    assert.equal(receipt.body,'codex job '+first.job.id+' succeeded','the state holds the head line only');
    assert.equal(receipt.fromAgentId,first.agent.id);assert.ok(receipt.readAt);
    // A reader gets the output filled in.
    assert.match((await a.inbox({unreadOnly:false})).find(m=>m.id===receipt.id)!.body,/^codex job j_\w+ succeeded\nverified result$/);
    assert.deepEqual(await a.inbox(),[]);
    assert.deepEqual(await b.inbox(),[]);
    await store.transaction(s=>appendEvent(s,{type:'job.succeeded',createdAt:new Date().toISOString(),agentId:first.agent.id,jobId:first.job.id}));
    assert.equal(Object.keys((await store.load()).messages).filter(id=>id==='msg_done_'+first.job.id).length,1);
    child=await AgentManager.create(store,first.agent.id);child.attachMcp();
    await assert.rejects(child.registerSession({name:'fake-host',provider:'codex'}),/Managed workers/);
    await assert.rejects(child.messageSend(other.id,'cross-host'),/own external supervisor/);
    const sent=await child.messageSend(host.id,'additional note');
    assert.equal(sent.message.fromAgentId,first.agent.id);
    await a.acknowledgeMessages([sent.message.id]);
    const follow=await a.send(first.agent.id,'fail');
    assert.equal((await a.wait([follow.id],15000)).jobs[0].status,'blocked');
    const blocked=(await store.load()).messages['msg_done_'+follow.id];
    assert.equal(blocked.jobStatus,'blocked');assert.equal(blocked.body,'codex job '+follow.id+' blocked');
    assert.match((await a.inbox({unreadOnly:false})).find(m=>m.id===blocked.id)!.body,/usage limit/);
    assert.deepEqual(await a.inbox(),[]);
    assert.equal((await b.inbox()).length,0);
  }finally{
    await child?.shutdown();await a.shutdown();await b.shutdown();process.env.PATH=old;
    await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
});

test('terminal receipt covers queued cancellation, failed and unknown execution without a model turn',()=>{
  const now=new Date().toISOString();
  const state:AgentmuxState={version:5,agents:{a:{id:'a',provider:'codex',cwd:'.',access:'read-only',status:'idle',createdAt:now,updatedAt:now}},jobs:{},teams:{},messages:{},delegations:{},events:[],nextEventSeq:1,hostSessions:{h:{id:'h',ownerPid:process.pid,connectionId:'conn',createdAt:now,updatedAt:now}}};
  for(const status of ['failed','canceled','unknown'] as const){
    const id='j_'+status;
    state.jobs[id]={id,agentId:'a',status,replyToId:'h',createdAt:now,finishedAt:now};
    appendEvent(state,{type:'job.'+status,createdAt:now,agentId:'a',jobId:id});
    assert.equal(state.messages['msg_done_'+id].jobStatus,status);
  }
  assert.equal(Object.keys(state.messages).length,3);
});

test('a receipt says it was cut only when it was',()=>{
  const now=new Date().toISOString();
  const state:AgentmuxState={version:5,agents:{a:{id:'a',provider:'codex',cwd:'.',access:'read-only',status:'idle',createdAt:now,updatedAt:now}},jobs:{},teams:{},messages:{},delegations:{},events:[],nextEventSeq:1,hostSessions:{h:{id:'h',ownerPid:process.pid,connectionId:'conn',createdAt:now,updatedAt:now}}};
  state.jobs.j_short={id:'j_short',agentId:'a',status:'succeeded',response:'short answer',replyToId:'h',createdAt:now,finishedAt:now};
  state.jobs.j_long={id:'j_long',agentId:'a',status:'succeeded',response:'z'.repeat(2500),replyToId:'h',createdAt:now,finishedAt:now};
  for(const id of ['j_short','j_long'])appendEvent(state,{type:'job.succeeded',createdAt:now,agentId:'a',jobId:id});
  assert.equal(state.messages.msg_done_j_short.body,'codex job j_short succeeded');
  assert.equal(state.messages.msg_done_j_long.body,'codex job j_long succeeded','the state holds no output');
  assert.equal(receiptBody(state,state.messages.msg_done_j_short),'codex job j_short succeeded\nshort answer');
  assert.ok(receiptBody(state,state.messages.msg_done_j_long).endsWith('z'.repeat(2000)+'\n[first 2000 of 2500 characters; the full text: wait(job_ids=["j_long"], timeout_ms=0)]'));
  // A receipt an earlier version stored with its output keeps it, and a job that is gone leaves the head line.
  const old={...state.messages.msg_done_j_short,body:'codex job j_short succeeded\nstored answer'};
  assert.equal(receiptBody(state,old),old.body);
  delete state.jobs.j_short;
  assert.equal(receiptBody(state,state.messages.msg_done_j_short),'codex job j_short succeeded');
});

test('external host default model is stored without launching any provider',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-mcp-default-')),store=new StateStore(join(root,'state.json'));
  const a=await AgentManager.create(store,undefined);
  try{
    a.attachMcp();
    await a.setModelDefault('claude','sonnet');
    assert.equal((await store.load()).providerDefaults?.claude,'sonnet');
    await a.setModelDefault('claude',null);
    assert.equal((await store.load()).providerDefaults?.claude,undefined);
    await assert.rejects(a.setModelDefault('claude','--dangerously-skip-permissions'),/native model/);
  }finally{await a.shutdown();await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});

test('a wait that times out marks the results it returns and leaves the running job\'s for later',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-partial-wait-')),bin=join(root,'bin'),cwd=join(root,'repo');
  await mkdir(bin);await mkdir(cwd);
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "const p=require('node:fs').readFileSync(0,'utf8').replace(/^\\[AgentMux: you are a worker\\.[^\\]]*\\]\\n\\n/,'');",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'native-'+process.env.AGENTMUX_AGENT_ID}));",
    "const end=()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'answer to '+p}}));console.log(JSON.stringify({type:'turn.completed'}));};",
    "if(p==='slow')setTimeout(end,3000);else end();"
  ].join('\n'));
  const old=process.env.PATH;process.env.PATH=bin+delimiter+dirname(process.execPath);
  const store=new StateStore(join(root,'state.json')),a=await AgentManager.create(store,undefined);
  const ended=async(id:string)=>{for(let i=0;i<300;i++){const j=(await store.load()).jobs[id];if(j&&j.status!=='queued'&&j.status!=='running')return;await new Promise(r=>setTimeout(r,50));}throw new Error(id+' did not end');};
  try{
    a.attachMcp();
    const fast=await a.spawn({provider:'codex',cwd,prompt:'fast',access:'read-only'});
    const slow=await a.spawn({provider:'codex',cwd,prompt:'slow',access:'read-only'});
    await ended(fast.job.id);
    const result=await a.wait([fast.job.id,slow.job.id],100);
    assert.equal(result.timedOut,true);
    assert.equal(result.jobs[0].response,'answer to fast');
    assert.ok((await store.load()).messages['msg_done_'+fast.job.id].readAt,'the result wait returned is not delivered again');
    await ended(slow.job.id);
    const unread=await a.inbox();
    assert.deepEqual(unread.map(m=>m.jobId),[slow.job.id],'the job that was still running is delivered later');
  }finally{
    process.env.PATH=old;
    await a.shutdown();await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
});
