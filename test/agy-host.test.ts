import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { writeFakeCommand } from './helpers.js';

test('agy-host rearms after each batch and stops on a changed conversation', {timeout:30000}, async t=>{
  const dir = await mkdtemp(join(tmpdir(),'amx-host-cli-'));
  const store = new StateStore(join(dir,'state.json'));
  await writeFakeCommand(dir,'agy',`#!/usr/bin/env node
    if(!process.argv.includes('--sandbox') || !process.argv.includes('agentmux-readonly')) process.exit(2);
    console.log(JSON.stringify({event:'init',conversation_id:'one'}));
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const text=JSON.parse(line).message.content;
      const response=text.startsWith('AgentMux')?JSON.parse(text.slice(text.indexOf('[')))[0].text:text;
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:response==='switch'?'two':'one',response}}));
    });`);
  const sender=await AgentManager.create(store,'');
  await sender.registerSession({name:'sender',provider:'codex'});
  const child=spawn(process.execPath,['--import','tsx',resolve('src/index.ts'),'agy-host','receiver'],{
    windowsHide:true,env:{...process.env,AGENTMUX_AGENT_ID:'',AGENTMUX_STATE_PATH:store.path,
      AGENTMUX_AGY_PATH:join(dir,process.platform==='win32'?'agy.cmd':'agy')}});
  const closed=once(child,'close');
  t.after(async()=>{
    child.stdin.end();
    await sender.shutdown();
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  let output='';
  child.stdout.on('data',data=>{output+=data;});
  child.stdin.write('hello\n');
  for (const text of ['hello','first','second']) {
    for(let i=0;i<200;i++){
      const hosts=Object.values((await store.load()).hostSessions??{});
      if(output.includes(text+'\n') && hosts.some(h=>h.name==='receiver' && h.listener)) break;
      await delay(30);
    }
    assert.ok(output.includes(text+'\n'));
    const note=await sender.messageSend('receiver',text==='hello'?'first':text==='first'?'second':'switch',true);
    assert.equal(note.message.destination?.route,'background');
  }
  assert.equal((await closed)[0],1);
  assert.equal(output,'hello\nfirst\nsecond\n');
});
