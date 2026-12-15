import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,mkdir,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,delimiter,dirname } from 'node:path';
import { parseCodexRateLimits,parseClaudeStatusline,parseAgyUsage,readCodexUsage,readAgyUsage,readCodexModels,parseCodexModels,normalizeUsage,usageStatus } from '../src/usage.js';
import { discoverExecutable } from '../src/discovery.js';
import { writeFakeCommand } from './helpers.js';

test('Codex official quota buckets preserve distinct windows and do not duplicate legacy bucket',()=>{
  const snapshot=parseCodexRateLimits({rateLimits:{limitId:'codex',primary:{usedPercent:99}},rateLimitsByLimitId:{
    codex:{limitId:'codex',primary:{usedPercent:25,windowDurationMins:300,resetsAt:1900000000},secondary:{usedPercent:42}},
    other:{limitId:'other',primary:{usedPercent:0},secondary:null},
  }});
  assert.equal(snapshot?.windows.length,3);
  assert.deepEqual(snapshot?.windows.map(w=>w.usedPercent),[25,42,0]);
  assert.equal(snapshot?.windows[0].durationMinutes,300);
  assert.equal(snapshot?.windows[0].resetsAt,new Date(1900000000*1000).toISOString());
  assert.equal(parseCodexRateLimits({rateLimits:{primary:{usedPercent:-1}}}),undefined);
});

test('Claude native statusline leaves absent windows and percentages unknown',()=>{
  const snapshot=parseClaudeStatusline({rate_limits:{five_hour:{used_percentage:0,resets_at:1900000000},seven_day:{resets_at:1900000001}}});
  assert.equal(snapshot?.windows[0].usedPercent,0);
  assert.equal(snapshot?.windows[1].usedPercent,undefined);
  assert.equal(parseClaudeStatusline({}),undefined);
});

test('Codex probe calls only initialization/account/limit RPCs and never model turns',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-usage-'));const bin=join(root,'bin');await mkdir(bin);
  const log=join(root,'calls.txt'),old=process.env.PATH;
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line',line=>{const e=JSON.parse(line);fs.appendFileSync("+JSON.stringify(log)+",e.method+'\\n');",
    "if(e.method==='initialize')console.log(JSON.stringify({id:e.id,result:{}}));",
    "else if(e.method==='account/read')console.log(JSON.stringify({id:e.id,result:{account:{type:'chatgpt',email:'private@example.invalid'}}}));",
    "else if(e.method==='account/rateLimits/read')console.log(JSON.stringify({id:e.id,result:{rateLimits:{limitId:'codex',primary:{usedPercent:57}}}}));",
    "});",
  ].join('\n'));
  process.env.PATH=bin+delimiter+dirname(process.execPath);
  try{
    const executable=(await discoverExecutable('codex')).executable!;
    const result=await readCodexUsage(executable,5000,root);
    assert.equal(result.snapshot?.windows[0].usedPercent,57);
    assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
    assert.equal(await readFile(log,'utf8'),'initialize\ninitialized\naccount/read\naccount/rateLimits/read\n');
  }finally{process.env.PATH=old;await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});

test('AGY /usage report parser extracts windows, drops epoch-0 resets, and skips malformed lines',()=>{
  const observedAt='2026-12-07T05:00:00.000Z';
  const report=[
    'Gemini Models\tWeekly Limit Remaining\t66%\t2026-12-13T12:53:38Z',
    'Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-07T10:04:48Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    'Malformed line without tabs or percentage',
    'Broken\tWeekly Limit Remaining\tnot-a-pct\t2026-12-13T12:53:38Z',
  ].join('\n');
  assert.deepEqual(parseAgyUsage(report,observedAt),[
    {pool:'gemini',window:'weekly',durationMinutes:10080,usedPercent:34,resetsAt:'2026-12-13T12:53:38.000Z',observedAt},
    {pool:'gemini',window:'five_hour',durationMinutes:300,usedPercent:1,resetsAt:'2026-12-07T10:04:48.000Z',observedAt},
    {pool:'claude-gpt',window:'weekly',durationMinutes:10080,usedPercent:0,observedAt},
  ]);
});

test('AGY quota probe does not invoke print when slash command handling is unverified',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-agy-usage-'));const bin=join(root,'bin');await mkdir(bin);
  const log=join(root,'calls.txt'),old=process.env.PATH;
  await writeFakeCommand(bin,'agy',[
    '#!/usr/bin/env node',
    "require('node:fs').appendFileSync("+JSON.stringify(log)+",JSON.stringify(process.argv.slice(2))+'\\n');",
    "if(process.argv.includes('--help'))console.log('Usage: agy -p prompt');",
  ].join('\n'));
  process.env.PATH=bin+delimiter+dirname(process.execPath);
  try{
    const executable=(await discoverExecutable('antigravity')).executable!;
    const result=await readAgyUsage(executable,3000,root);
    assert.equal(result.snapshot,undefined);
    assert.match(result.note??'',/skipped/);
    assert.equal(await readFile(log,'utf8'),'["usage","--json"]\n["--help"]\n');
  }finally{process.env.PATH=old;await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});


test('Codex model catalog preserves the native recommended default without guessing hidden models',()=>{
  assert.deepEqual(parseCodexModels({data:[{id:'internal',model:'native-id',displayName:'Native',isDefault:true},{id:'hidden',hidden:true}]}),[{id:'native-id',displayName:'Native',isDefault:true}]);
});
test('Codex catalog uses read-only model/list with bounded pagination and no model turn',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-model-rpc-')),bin=join(root,'bin');await mkdir(bin);
  const log=join(root,'calls.txt'),old=process.env.PATH;
  await writeFakeCommand(bin,'codex',[
    '#!/usr/bin/env node',
    "const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line',line=>{const e=JSON.parse(line);fs.appendFileSync("+JSON.stringify(log)+",e.method+'\\n');",
    "if(e.method==='initialize')console.log(JSON.stringify({id:e.id,result:{}}));",
    "else if(e.method==='model/list')console.log(JSON.stringify({id:e.id,result:e.params.cursor?{data:[{model:'second',displayName:'Second'}],nextCursor:null}:{data:[{model:'first',displayName:'First',isDefault:true}],nextCursor:'more'}}));",
    "});",
  ].join('\n'));
  process.env.PATH=bin+delimiter+dirname(process.execPath);
  try{
    const executable=(await discoverExecutable('codex')).executable!;
    const result=await readCodexModels(executable,5000,root);
    assert.deepEqual(result.models.map(m=>m.id),['first','second']);
    assert.equal(result.models[0].isDefault,true);
    assert.equal(await readFile(log,'utf8'),'initialize\ninitialized\nmodel/list\nmodel/list\n');
  }finally{process.env.PATH=old;await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});

test('the AGY report a 0.4.0 broker stored with no windows parses into four windows', () => {
  // Captured from a live AGY /usage report (2026-12-07); the 1970 reset means "no reset scheduled".
  const report='Gemini Models\tWeekly Limit Remaining\t59%\t2026-12-13T12:53:38Z\nGemini Models\tFive Hour Limit Remaining\t91%\t2026-12-07T15:04:48Z\n'+
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z';
  const observedAt='2026-12-07T12:02:27.829Z';
  const stored={provider:'antigravity' as const,source:'agy-report' as const,observedAt,windows:[],report};
  assert.equal(usageStatus(stored),'unparsed');
  const fixed=normalizeUsage(stored)!;
  assert.equal(usageStatus(fixed),'windows');
  assert.deepEqual(fixed.windows.map(w=>[w.pool,w.window,w.usedPercent,w.resetsAt??null]),[
    ['gemini','weekly',41,'2026-12-13T12:53:38.000Z'],
    ['gemini','five_hour',9,'2026-12-07T15:04:48.000Z'],
    ['claude-gpt','weekly',0,null],
    ['claude-gpt','five_hour',0,null],
  ]);
  const unreadable={...stored,report:'Quota: plenty'};
  assert.equal(normalizeUsage(unreadable),unreadable,'a report that still does not parse is kept as is');
  assert.equal(usageStatus(unreadable),'unparsed');
  assert.equal(usageStatus(undefined),'none');
});
