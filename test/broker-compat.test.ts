import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,mkdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,delimiter,dirname } from 'node:path';
import { BrokerExecutionController,stopIdleBroker,existingBroker } from '../src/broker-client.js';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { writeFakeCommand } from './helpers.js';

/** Stop the broker once a job it ran has ended. The job shows as ended in the state a moment before
 * the broker drops it from its own work, and a stop in between is rightly refused as pending work. */
async function stopOnceIdle(path:string){
  for(let i=0;;i++){
    try{return await stopIdleBroker(path);}
    catch(error){
      if(i>=100||!/pending work/.test(String(error)))throw error;
      await new Promise(r=>setTimeout(r,50));
    }
  }
}

async function untilStopped(path:string){
  for(let i=0;i<100;i++){
    const broker=await existingBroker(path).catch(()=>undefined);
    if(!broker)return;
    await new Promise(r=>setTimeout(r,50));
  }
  throw new Error('Idle broker did not exit');
}
test('health probes use broker environment; idle stop is refused for pending work',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-broker-env-'));
  const bin=join(root,'bin'),nextBin=join(root,'new-bin'),cwd=join(root,'repo');
  await mkdir(bin);await mkdir(nextBin);await mkdir(cwd);
  const statePath=join(root,'state.json'),oldPath=process.env.PATH;
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "const id='thread-'+process.env.AGENTMUX_AGENT_ID;",
    "setTimeout(()=>{console.log(JSON.stringify({type:'thread.started',thread_id:id}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'+(process.env.AGENTMUX_BROKER_TOKEN||process.env.AGENTMUX_BROKER_ENDPOINT?' broker credentials leaked':'')}}));console.log(JSON.stringify({type:'turn.completed'}));},1000);"
  ].join('\n'));
  await writeFakeCommand(nextBin,'claude',[
    '#!/usr/bin/env node',
    "if(process.argv.includes('--version')){console.log('claude 1');process.exit(0);}",
    "if(process.argv[2]==='auth'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai'}));process.exit(0);}"
  ].join('\n'));
  try{
    process.env.PATH=bin+delimiter+dirname(process.execPath);
    const store=new StateStore(statePath),execution=await BrokerExecutionController.create(statePath);
    const manager=await AgentManager.create(store,undefined,execution);
    const job=await manager.spawn({provider:'codex',cwd,prompt:'first',access:'read-only'});
    await assert.rejects(stopIdleBroker(statePath),/pending work/);
    const done=(await manager.wait([job.job.id],20000)).jobs[0];
    assert.equal(done.status,'succeeded');
    assert.equal(done.response,'ok','workers never inherit the broker token or endpoint');
    process.env.PATH=nextBin+delimiter+dirname(process.execPath);
    const brokerHealth=await manager.providers({refresh:true});
    assert.equal(brokerHealth.find(p=>p.provider==='codex')?.installed,true);
    assert.equal(brokerHealth.find(p=>p.provider==='claude')?.installed,false);
    assert.equal(await stopOnceIdle(statePath),'stopped');
    await untilStopped(statePath);
    const newExecution=await BrokerExecutionController.create(statePath);
    assert.notEqual(newExecution.owner.instanceId,execution.owner.instanceId);
    const refreshed=await newExecution.providers({refresh:true});
    assert.equal(refreshed.find(p=>p.provider==='codex')?.installed,false);
    assert.equal(refreshed.find(p=>p.provider==='claude')?.installed,true);
    assert.equal(await stopIdleBroker(statePath),'stopped');
    await untilStopped(statePath);
  }finally{
    process.env.PATH=oldPath;
    await stopIdleBroker(statePath).catch(()=>undefined);
    await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
});

test('broker startup reconciles uncertain running work before accepting new clients',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-broker-crash-')),statePath=join(root,'state.json');
  const store=new StateStore(statePath),now=new Date().toISOString();
  try{
    await store.transaction(s=>{
      s.agents.a={id:'a',provider:'codex',cwd:root,access:'read-only',nativeSessionId:'old-native',status:'running',activeJobId:'j',latestJobId:'q',createdAt:now,updatedAt:now};
      s.jobs.j={id:'j',agentId:'a',status:'running',createdAt:now,startedAt:now,ownerMode:'broker',ownerInstanceId:'old',ownerPid:process.pid,request:{prompt:'uncertain',firstRun:false},checkpoint:{updatedAt:now,launchAttempted:true,nativeSessionId:'old-native'}};
      s.jobs.q={id:'q',agentId:'a',status:'queued',createdAt:now,ownerMode:'broker',ownerInstanceId:'old',ownerPid:process.pid,request:{prompt:'do not replay',firstRun:false}};
    });
    await BrokerExecutionController.create(statePath);
    const state=await store.load();
    assert.equal(state.jobs.j.status,'unknown');assert.equal(state.jobs.q.status,'failed');
    assert.equal(state.agents.a.recoveryRequired,true);assert.equal(state.jobs.j.recoveryPrompt,'uncertain');
    assert.equal(await stopIdleBroker(statePath),'stopped');
    await untilStopped(statePath);
  }finally{await stopIdleBroker(statePath).catch(()=>undefined);await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});

test('Windows state path casing reuses the broker while a provider job is running', {
  skip: process.platform !== 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-broker-casing-'));
  const statePath = join(root, 'state.json');
  const alias = join(root, 'State.json');
  const oldPath = process.env.PATH;
  const store = new StateStore(statePath);
  try {
    await writeFakeCommand(root, 'codex', [
      '#!/usr/bin/env node',
      "console.log(JSON.stringify({type:'thread.started',thread_id:'native-casing'}));",
      "setTimeout(() => console.log(JSON.stringify({type:'turn.completed'})), 2500);",
    ].join('\n'));
    process.env.PATH = root + delimiter + dirname(process.execPath);
    const execution = await BrokerExecutionController.create(statePath);
    const manager = await AgentManager.create(store, undefined, execution);
    const { job } = await manager.spawn({ provider: 'codex', cwd: root, prompt: 'fixture', access: 'read-only' });
    const deadline = Date.now() + 5000;
    while (!(await store.load()).jobs[job.id].nativeSessionId) {
      assert.ok(Date.now() < deadline, 'Fixture did not start');
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    const other = await BrokerExecutionController.create(alias);
    assert.equal(other.owner.instanceId, execution.owner.instanceId);
    assert.equal((await existingBroker(alias))?.owner.instanceId, execution.owner.instanceId);
    await assert.rejects(stopIdleBroker(alias), /pending work/);
    assert.equal((await manager.wait([job.id], 10000)).jobs[0].status, 'succeeded');
    assert.equal(await stopOnceIdle(alias), 'stopped');
    await untilStopped(statePath);
  } finally {
    process.env.PATH = oldPath;
    await stopIdleBroker(statePath).catch(() => undefined);
    await stopIdleBroker(alias).catch(() => undefined);
    await untilStopped(statePath).catch(() => undefined);
    await untilStopped(alias).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
