import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join,delimiter,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {AgentManager} from '../src/manager.js';
import {StateStore} from '../src/state.js';
import {describeJob,visibleJobs,watchJobs} from '../src/progress.js';
import {writeFakeCommand} from './helpers.js';

test('wait exposes actual activity and terminal output, with monotone live updates',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-progress-')),bin=join(root,'bin'),cwd=join(root,'repo');
  await mkdir(bin);await mkdir(cwd);
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'native-progress'}));",
    "console.log(JSON.stringify({type:'item.started',item:{id:'one',type:'command_execution'}}));",
    "setTimeout(()=>{console.log(JSON.stringify({type:'item.completed',item:{id:'one',type:'command_execution'}}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'partial'}}));},1500);",
    "setTimeout(()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));console.log(JSON.stringify({type:'turn.completed'}));},3300);"
  ].join('\n'));
  const old=process.env.PATH;process.env.PATH=bin+delimiter+dirname(process.execPath);
  const store=new StateStore(join(root,'state.json')),manager=await AgentManager.create(store,undefined);
  try{
    const {job,agent}=await manager.spawn({provider:'codex',cwd,prompt:'review',access:'read-only'});
    const reports:ReturnType<typeof describeJob>[][]=[];
    const result=await manager.wait([job.id],15000,{onProgress:p=>{reports.push(p);}});
    assert.equal(result.timedOut,false);
    assert.equal(result.jobs[0].status,'succeeded');
    assert.equal(result.progress[0].lastOutput,'done');
    assert.equal(result.progress[0].nativeSessionId,'native-progress');
    assert.ok(reports.some(p=>p[0].status==='running'));
    assert.ok(reports.some(p=>p[0].lastOutput==='partial'||p[0].phase==='command_execution'));
    assert.equal(reports.at(-1)?.[0].status,'succeeded');
    const lines:string[]=[];
    await watchJobs(()=>store.load(),{target:job.id,emit:line=>lines.push(line),intervalMs:10});
    assert.equal(lines.length,1);assert.match(lines[0],/succeeded.*native-progress.*done/);
    const other=await manager.spawn({provider:'codex',cwd,prompt:'other',access:'read-only'});
    await manager.wait([other.job.id],15000);
    const scoped=visibleJobs(await store.load(),agent.id);
    assert.equal(scoped.some(p=>p.agentId===other.agent.id),false);
  }finally{await manager.shutdown();process.env.PATH=old;await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});


test('watch retains a previously observed job through completion even when a later job becomes latest',async()=>{
  const now=new Date().toISOString();
  const state={version:5 as const,agents:{a:{id:'a',provider:'codex' as const,cwd:process.cwd(),access:'read-only' as const,status:'running' as const,latestJobId:'j_one',createdAt:now,updatedAt:now}},jobs:{j_one:{id:'j_one',agentId:'a',status:'running' as const,createdAt:now,startedAt:now}},teams:{},messages:{},delegations:{},events:[],nextEventSeq:1};
  const next=structuredClone(state) as import('../src/types.js').AgentmuxState;
  next.jobs.j_one.status='succeeded';next.jobs.j_one.finishedAt=now;next.jobs.j_one.response='first completed';
  next.jobs.j_two={id:'j_two',agentId:'a',status:'succeeded',createdAt:now,finishedAt:now,response:'second completed'};
  next.agents.a.latestJobId='j_two';next.agents.a.status='idle';
  const stop=new AbortController(),lines:string[]=[];
  let reads=0;
  await watchJobs(async()=>reads++===0?state:next,{intervalMs:1,signal:stop.signal,emit:line=>{lines.push(line);if(line.includes('second completed'))stop.abort();}});
  assert.ok(lines.some(l=>l.includes('j_one')&&l.includes('running')));
  assert.ok(lines.some(l=>l.includes('j_one')&&l.includes('succeeded')&&l.includes('first completed')));
  assert.ok(lines.some(l=>l.includes('j_two')&&l.includes('succeeded')));
});
