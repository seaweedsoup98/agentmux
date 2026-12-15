import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { QueueDelivery, queueThread } from '../src/codex-delivery.js';
import { QueueAckLost } from '../src/host-push.js';
import { steerLoadedThread } from '../src/codex/host-steer.js';
import { AcpSessionPool } from '../src/acp/pool.js';
import { CodexAppServerPool } from '../src/codex/app-server.js';
import { ProcessRunner } from '../src/process.js';
import { runWaitCommand } from '../src/wait-cli.js';
import type { SteerResult } from '../src/types.js';

function startedSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'amx-messages-'));
  const store = new StateStore(join(root, 'state.json'));
  const owner = { mode: 'local' as const, instanceId: 'fixture', pid: process.pid, persistent: false };
  const dispatched: string[] = [];
  let signals = 0;
  const execution = {
    owner, async submit(req: {jobId: string}) { dispatched.push(req.jobId); }, async shutdown() {},
    async signalDelivery() { signals++; },
    async steer(_id: string): Promise<SteerResult> { return 'steer'; },
  };
  const a = await AgentManager.create(store, '', execution);
  const b = await AgentManager.create(store, '', execution);
  const h = await a.registerSession({ name: 'original', provider: 'codex' });
  const other = await b.registerSession({ name: 'second', provider: 'claude' });
  const now = new Date().toISOString();
  await store.transaction(s => {
    const delivery = { route: 'queue' as const, threadId: 'original-thread' };
    s.agents.a_one = { id:'a_one', cwd:root, provider:'claude', access:'read-only', status:'running',
      nativeSessionId:'existing', supervisorSessionId:h.id, activeJobId:'j_first', latestJobId:'j_first',
      delivery, createdAt:now, updatedAt:now };
    s.jobs.j_first = { id:'j_first', agentId:'a_one', status:'running', createdAt:now, replyToId:h.id,
      ownerPid:owner.pid, ownerInstanceId:owner.instanceId, delivery };
  });
  const worker = await AgentManager.create(store, 'a_one', execution);
  t.after(async () => {
    await a.shutdown(); await b.shutdown(); await worker.shutdown();
    await rm(root, { recursive:true, force:true, maxRetries:3 });
  });
  return { a, b, h, other, store, root, worker, execution, dispatched, signalCount: () => signals };
}

test('a question stays bound to its active job when a second host dispatches a follow-up', async t => {
  const { worker, b, h, store, signalCount } = await fixture(t);
  const first = await worker.messageSend('parent', 'one');
  const next = await b.send('a_one', 'two');
  await b.recordDelivery([next.id], {route:'queue', threadId:'wrong-thread'});
  const second = await worker.messageSend('parent', 'three');
  assert.equal(signalCount(), 2);
  const state = await store.load();
  for (const {message} of [first, second]) {
    assert.equal(message.toAgentId, h.id);
    assert.equal(queueThread(state, state.messages[message.id]), 'original-thread');
  }
  state.jobs.j_first.replyToId = 'another-host';
  assert.equal(queueThread(state, first.message), undefined);
});

test('an in-flight delivery is exclusive across queue, inbox, wait and another queue owner', async t => {
  const { a, worker, store } = await fixture(t);
  const sent = await worker.messageSend('parent', 'urgent');
  let deliveries = 0;
  const queue = new QueueDelivery(store, 'one', { codex:async ()=>'fake.exe', runQueue: async () => {
    deliveries++;
    assert.deepEqual(await a.inbox({markRead:true}), []);
    await assert.rejects(a.acknowledgeMessages([sent.message.id]), /in progress/);
    assert.equal((await a.wait(['j_first'], 0)).messages, undefined);
    await new QueueDelivery(store, 'two', {codex:async ()=>'fake.exe', runQueue:async()=>{ deliveries++; }}).deliver();
  } });
  await queue.deliver();
  assert.equal(deliveries, 1);
  assert.equal((await store.load()).messages[sent.message.id].delivery?.via, 'queue');
});

test('a queued question and result are recoverable this turn without re-sending', async t => {
  const { a, worker, store, h } = await fixture(t);
  const question = await worker.messageSend('parent', 'which file?');
  await store.transaction(s => {
    Object.assign(s.jobs.j_first, { status:'succeeded', response:'answer' });
    s.messages.msg_done_j_first = { id:'msg_done_j_first', fromAgentId:'a_one', toAgentId:h.id,
      kind:'job_result', jobId:'j_first', body:'done', createdAt:new Date().toISOString() };
  });
  let calls = 0;
  const q = new QueueDelivery(store, 'owner', { codex:async ()=>'fake.exe', runQueue:async()=>{ calls++; } });
  await q.deliver();
  assert.deepEqual(await a.inbox(), []);
  assert.equal((await a.wait(['j_first'],0)).jobs[0].response, 'answer');
  const note = (await a.inbox({unreadOnly:false})).find(m=>m.id===question.message.id);
  assert.equal(note?.body, 'which file?');
  assert.equal(note?.delivery?.via, 'queue');
  await q.deliver();
  assert.equal(calls, 1);
});

test('a managed child reports to a busy parent once, respecting wait and access boundaries', async t => {
  const { worker, store, execution, dispatched } = await fixture(t);
  await store.transaction(s => {
    s.agents.a_one.teamId='team';
    s.agents.a_child={...s.agents.a_one, id:'a_child', parentAgentId:'a_one', activeJobId:undefined, latestJobId:undefined};
  });
  const child=await AgentManager.create(store,'a_child',execution);
  t.after(()=>child.shutdown());
  assert.equal((await child.messageSend('parent','live')).message.delivery?.via, 'steer');
  await store.transaction(s => {
    s.jobs.j_first.waitingFor = ['j_child'];
    s.jobs.j_first.waitUntil = Date.now()+10000;
  });
  assert.equal((await child.messageSend('parent','waiting')).message.delivery, undefined);
  await store.transaction(s => { delete s.jobs.j_first.waitingFor; s.agents.a_one.access='full'; });
  assert.equal((await child.messageSend('parent','higher access')).message.delivery, undefined);
  await store.transaction(s => { s.agents.a_one.access='read-only'; });
  execution.steer = async () => 'unavailable';
  await child.messageSend('parent','offline');
  assert.deepEqual((await worker.inbox()).map(m=>m.body), ['waiting','higher access','offline']);
  assert.equal(dispatched.length,0);
});

test('a live supervisor can update its worker without creating a second turn', async t => {
  const {a,b,execution,dispatched}=await fixture(t);
  assert.equal((await a.messageSend('a_one','correction')).message.delivery?.via,'steer');
  assert.equal((await b.messageSend('a_one','other host')).message.delivery,undefined);
  assert.equal((await a.messageSend('a_one','silent',false)).message.delivery,undefined);
  execution.steer=async()=> 'unavailable';
  assert.equal((await a.messageSend('a_one','later')).message.readAt,undefined);
  assert.equal(dispatched.length,0);
});

test('a queue timeout cannot trigger another queue or automatic wait delivery', async t => {
  const {a,worker,store}=await fixture(t);
  await worker.messageSend('parent','once');
  let calls=0;
  const delivery=new QueueDelivery(store,'sender',{codex:async()=>'fake.exe',runQueue:async()=>{
    calls++;
    throw new QueueAckLost();
  }});
  await delivery.deliver();
  await delivery.deliver();
  assert.equal(calls,1);
  assert.equal((await a.wait(['j_first'],0)).messages,undefined);
  assert.equal((await a.inbox())[0].delivery?.via,'unknown');
});

test('a lost host steer acknowledgement is not sent again by queue', async t => {
  const { worker, store, a } = await fixture(t);
  const sent = await worker.messageSend('parent', 'once');
  let attempts = 0, queued = 0;
  const q = new QueueDelivery(store, 'one', { codex: async ()=>'fake.exe',
    steerHost:async () => { attempts++; throw Error('disconnected'); }, runQueue:async()=>{ queued++; } });
  await q.deliver(); await q.deliver();
  assert.deepEqual([attempts,queued], [1,0]);
  assert.equal((await a.inbox())[0]?.id, sent.message.id);
});

test('busy wake targets the active job, queued fallback only on definite rejection', async t => {
  const { a, execution, store, dispatched } = await fixture(t);
  execution.steer = async id => {
    assert.equal((await store.load()).messages[id].steerJobId, 'j_first');
    return 'steer';
  };
  const live = await a.messageSend('a_one','one',true);
  assert.equal(live.message.delivery?.via, 'steer');
  assert.equal(live.wakeJob, undefined);
  execution.steer = async () => { throw Error('lost reply'); };
  const lost = await a.messageSend('a_one','two',true);
  assert.equal(lost.message.delivery?.via, 'unknown');
  assert.equal(dispatched.length, 0);
  execution.steer = async () => 'unavailable';
  const next = await a.messageSend('a_one','three',true);
  assert.equal(next.wakeJob?.status, 'queued');
  assert.equal(dispatched.length, 1);
  assert.equal((await store.load()).agents.a_one.activeJobId, 'j_first');
  assert.ok((await a.messageSend('a_one','four',true,false)).wakeJob);
});

for (const provider of ['claude','antigravity'] as const) {
  test(provider+' receives independent host messages through wait inbox without a worker job',async t=>{
    const {a,other,store,execution}=await fixture(t);
    const manager=await AgentManager.create(store,'',execution);
    const target=provider==='claude'?other:await manager.registerSession({name:'agy',provider});
    t.after(()=>manager.shutdown());
    const output:string[]=[];
    const finished=runWaitCommand(['--host',target.id,'inbox'], s=>output.push(s),{store,pollMs:10,timeoutMs:5000});
    for(let i=0;i<100 && !(await store.load()).hostSessions?.[target.id].listener;i++)await delay(15);
    const receiver = async () => (await a.listSessions()).find(s => s.kind==='external' && s.id===target.id);
    assert.equal((await receiver() as {receiver:string}).receiver, 'listening');
    const silent=await a.messageSend(target.id,'silent',false);
    const r=await a.messageSend(target.id,'please review');
    assert.equal(r.message.destination?.route,'background');
    assert.equal(await finished,0);
    assert.match(output.join(' '),/please review/);
    const s=await store.load();
    assert.ok(s.messages[r.message.id].readAt);
    assert.equal(s.messages[silent.message.id].readAt, undefined);
    assert.equal((await receiver() as {receiver:string}).receiver, 'inbox');
    assert.equal(s.hostSessions?.[target.id].listener,undefined);
    assert.equal(Object.keys(s.jobs).length,1);
  });
}

test('a registered Codex mailbox refuses to bind another thread or route old mail there', async t=>{
  const {a,h,store}=await fixture(t);
  const registration={name:'original',provider:'codex' as const,threadId:'thread-original'};
  await a.registerSession(registration);
  await assert.rejects(a.registerSession({...registration,threadId:'thread-another'}),/another Codex thread/);
  const state=await store.load();
  assert.equal(state.hostSessions![h.id].threadId,'thread-original');
  const note={id:'msg_x',toAgentId:h.id,fromAgentId:Object.keys(state.hostSessions!).find(id=>id!==h.id),
    body:'old message',createdAt:new Date().toISOString(),destination:{route:'queue' as const,threadId:'thread-original'}};
  assert.equal(queueThread(state,note),'thread-original');
  state.hostSessions![h.id].threadId='thread-another';
  assert.equal(queueThread(state,note),undefined);
  await store.transaction(s=>{
    s.hostSessions![h.id].threadId='thread-another';
    s.messages[note.id]={...note,wakeRequested:true};
  });
  assert.equal((await a.wait(['j_first'],0)).messages,undefined);
  assert.equal((await a.inbox())[0]?.id,note.id);
});

test('Codex host steering checks daemon ownership and turn id, and never resumes a different thread',async()=>{
  for(const mode of ['busy','idle','unloaded','mismatch','disconnected']) {
    const methods:string[]=[];
    const result=await steerLoadedThread('wanted','input',async(method,params:any)=>{
      methods.push(method);
      if(method==='initialize')return {result:{}};
      if(method==='thread/loaded/list')return {result:{data:[mode==='unloaded'?'other':'wanted']}};
      if(method==='thread/turns/list')return {result:{data:[{id:'t1',status:mode==='idle'?'completed':'inProgress'}]}};
      if(method==='turn/steer'){
        if(mode==='disconnected')throw Error('lost ack');
        assert.equal(params.threadId,'wanted');assert.equal(params.expectedTurnId,'t1');
        return {result:{turnId:mode==='mismatch'?'wrong':'t1'}};
      }
      throw Error('unexpected');
    },()=>{});
    assert.equal(result, mode==='busy'?'steer':mode==='mismatch'||mode==='disconnected'?'unknown':'unavailable');
    assert.equal(methods.includes('turn/steer'),!['idle','unloaded'].includes(mode));
    assert.ok(!methods.includes('thread/resume') && !methods.includes('turn/start'));
  }
});

for(const kind of ['codex','agy']){
  test(kind+' accepts a second input on the same live transport and refuses a stale job', async t=>{
    const { root }=await fixture(t);
    const pool=kind==='codex'?new CodexAppServerPool():new AcpSessionPool();
    const args=kind==='codex'?[resolve('test/fixtures/fake-codex-app-server.cjs'),join(root,'log')]:
      [resolve('test/fixtures/fake-acp-agent.mjs'),'--agent-name=Antigravity ACP Server'];
    const start=startedSignal();
    const done=pool.runTurn({agentId:'worker',jobId:'job',launch:{command:process.execPath,args,cwd:root},
      launchKey:'one',prompt:kind==='codex'?'hang':'SLOW',access:'read-only',timeoutMs:5000,
      onUpdate:u=>{if(u.kind==='message')start.resolve();}});
    try{
      await Promise.race([start.promise, done.then(r=>{throw Error(r.error??'turn ended early');})]);
      assert.equal(await pool.steer('old','ignored'),'unavailable');
      assert.equal(await pool.steer('job','STEER'),kind==='codex'?'steer':'stream');
      const result=await done;
      assert.equal(result.stopReason,'end_turn');
      assert.match(result.response??'',/steered/);
      assert.equal(await pool.steer('job','late'),'unavailable');
    }finally{await pool.closeAll();}
  });
}

test('Claude keeps stdin open for NDJSON input only until a terminal result',async t=>{
  const {root}=await fixture(t);
  const fake=join(root,'cli.cjs');
  await writeFile(fake,`
    let n=0;
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line);
      if(msg.type!=='user'||msg.message.role!=='user')process.exit(2);
      console.log(JSON.stringify(++n===1?{type:'system',subtype:'init'}:{type:'result',result:msg.message.content}));
    });`);
  const runner=new ProcessRunner();
  const start=startedSignal();
  const done=runner.run('job',{command:process.execPath,args:[fake],cwd:root,stdin:'initial'},line=>{
    if(JSON.parse(line).type==='system')start.resolve();
  },{timeoutMs:4000,claudeStreamInput:true});
  await Promise.race([start.promise,done.then(()=>{throw Error('no init');})]);
  assert.equal(await runner.steer('job','next'),'stream');
  const result=await done;
  assert.equal(result.exitCode,0);
  assert.match(result.stdout,/next/);
  assert.equal(await runner.steer('job','late'),'unavailable');
});
