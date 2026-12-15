// Windows only. Run after npm run build:tray. No provider calls or installation.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const dir = await mkdtemp(join(tmpdir(), 'amx-tray-test-'));
const exe = 'agentmux-tray.exe';
const cli = join(dir, 'snapshot.cjs');
const log = join(dir, 'smoke.txt');
const kinds = ['codex', 'claude', 'antigravity'];
const catalog = {
  models: [{ value: 'alpha' }, { value: 'beta' }],
  thoughtLevels: [{ value: 'high' }], modelThoughtLevels: { alpha: ['high'], beta: [] },
};
const agents = kinds.map(kind => ({ kind, enabled: true, catalog, defaults: { model: 'alpha', thoughtLevel: 'high' } }));
const providers = kinds.map(provider => ({
  provider, installed: true, available: true,
  usage: { windows: [{ label: 'Week', usedPercent: 100 }, { label: '5h', usedPercent: 0 }] },
}));

const first = 'tray-snapshot --json --usage';
const install = 'usage claude-statusline install';

/** `after` is the snapshot once install ran; `exit` is install's exit code. The fake CLI touches only this folder. */
async function check(name, snapshot, { calls = [first], expect = [], after = snapshot, exit = 0 } = {}) {
  await writeFile(cli, `const fs = require('node:fs'), call = process.argv.slice(2).join(' ');
const ran = fs.readFileSync('calls','utf8').includes(${JSON.stringify(install)});
fs.appendFileSync('calls', call+'\\n');
if (call === ${JSON.stringify(install)}) process.exitCode = ${exit};
else console.log(JSON.stringify(ran ? ${JSON.stringify(after)} : ${JSON.stringify(snapshot)}));`);
  await writeFile(join(dir,'calls'), '');
  await rm(log, {force:true});
  await promisify(execFile)(join(dir, exe), ['--smoke', log], { cwd:dir, windowsHide:true, timeout:30000 });
  assert.deepEqual((await readFile(join(dir,'calls'),'utf8')).trim().split('\n'), calls, 'selections must use the cache');
  const report = await readFile(log,'utf8');
  const usage = report.split(/\r?\n/).filter(line => /^(claude usage|connect result)/.test(line));
  for (const line of expect) assert.ok(usage.includes(line), name+': expected "'+line+'" in\n'+usage.join('\n'));
  const menu = report.split(/\r?\n/).filter(line => /^(Open |Agents…|Refresh|Update AgentMux|\[x\]|Start with|Quit)/.test(line));
  assert.deepEqual(menu.map(s=>s.replace(/^\[x\] /,'')), ['Open AgentMux','Agents…','Refresh',
    ...(snapshot.update?.available ? ['Update AgentMux to 9.0.0…'] : []),'Start with Windows','Quit']);
  assert.ok(report.includes('alerts='+snapshot.alerts.length));
  for (const kind of kinds) {
    const registered = snapshot.agents.some(a=>a.kind===kind);
    const count = snapshot.agents.find(a=>a.kind===kind)?.defaults.orchestrator ? 3 : 2;
    assert.ok(report.includes('agent '+kind+(registered?' Save models='+count:' Register models=0')));
  }
  // Each saved login shows what is left of its plan windows; an old reading says when it was seen.
  assert.ok(report.includes('account default usage=Usage unknown'), report);
  assert.ok(report.includes('account chatgpt-1 usage=5h 16% left · Week 3% left\n') || report.includes('account chatgpt-1 usage=5h 16% left · Week 3% left\r\n'), report);
  assert.match(report, /account chatgpt-2 usage=5h reset · Week 60% left · seen \S/);
  assert.ok(report.includes('account claude tags=Claude Code login (default) | AgentMux login claude-1 | AgentMux login claude-2'), report);
  for (const view of ['dashboard','agents','accounts']) {
    assert.ok(report.includes('window '+view+' ok'));
    assert.ok((await stat(log+'.'+view+'.png')).size>1000);
  }
  console.log('OK',name);
}

try {
  for (const file of [exe,exe+'.config']) await copyFile(join('tray','win-x64',file),join(dir,file));
  await writeFile(join(dir,'agentmux-tray.json'),JSON.stringify({command:process.execPath,args:[cli],cwd:dir}));
  await check('idle with informational notes', {ok:true,agents,providers,notes:['Old effort cleared'],alerts:[]});
  await check('first run', {ok:true,agents:[],providers:[],alerts:[]});
  const roles = {planner:'Gemini 4 Carbon (Low)',executor:'Gemini 4 Neon (XHigh)'};
  await check('independent AGY roles', {ok:true,providers,alerts:[],agents:[{
    kind:'antigravity',enabled:true,defaults:{model:'gemini-pro-orchestrator',orchestrator:roles},
    catalog:{models:[{value:'gemini-4-carbon',name:'Gemini 4 Carbon'},{value:'gemini-4-neon',name:'Gemini 4 Neon'},
      {value:'gemini-pro-orchestrator-neon'},{value:'gemini-pro-orchestrator'}],
      modelThoughtLevels:{'gemini-4-carbon':['low','high'],'gemini-4-neon':['high','xhigh']},
      thoughtLevels:[{value:'low'},{value:'high'},{value:'xhigh',name:'Extra'}]}
  }]});
  await check('busy, disabled, sign-in, failure and update', {
    ok:true, agents:[agents[0],{...agents[1],enabled:false}], summary:{running:8},
    sessions:Array.from({length:8},(_,i)=>({provider:'codex',name:'Test '+i,active:true})),
    providers:[{...providers[0],loginRequired:true},providers[1]], update:{available:true,latest:'9.0.0'},
    alerts:[
      {id:'login:codex',agent:'codex',title:'Codex needs sign-in',level:'action',action:{label:'Sign in',kind:'command'}},
      {id:'failures:j1',title:'1 job failed',level:'error',action:{label:'Details',kind:'details'}},
    ],
  });

  const resetsAt = new Date(Date.now()+3*3600e3).toISOString();
  // The snapshot offers the install (setup.action) only for a missing status line and a Claude Code
  // whose own usage query is not known to work; `offer` false is the query working.
  const offered = {label:'Set up usage',kind:'agentmux',args:['usage','claude-statusline','install']};
  const claude = (setup, usage = {}, extra = {}, offer = setup === 'missing') => ({ok:true,agents,alerts:[],...extra,providers:[providers[0],{
    ...providers[1],usage:{windows:[{label:'5h',usedPercent:null,resetsAt}],...usage,...(setup?{setup:{status:setup,action:offer?offered:null}}:{})}},providers[2]]});
  const line = (rows, action, text) => 'claude usage rows='+rows+' action='+action+' text='+text;
  const missing = line(1,'Connect','Usage % is not connected');
  const waiting = line(1,'none',"Connected · waiting for Claude Code's next reply");
  const conflict = line(1,'Details','No usage %: you have your own status line');
  await check('Claude reset time only, not connected', claude('missing'), {expect:[missing]});
  await check('Claude without any window', claude('missing',{windows:[]}), {expect:[line(0,'Connect','Usage % is not connected')]});
  await check('Claude connected, waiting', claude('installed'), {expect:[waiting]});
  await check('Claude own status line', claude('conflict',{note:'Yours is kept.'}), {expect:[conflict,
    'claude usage detail=Yours is kept.  To show percentages here, also pipe its stdin JSON to "agentmux usage capture-claude --quiet" from that script.']});
  await check('Claude setup unknown', claude('unknown'), {expect:[line(1,'none','Usage % unavailable')]});
  await check('Claude setup from an older AgentMux', claude(null,{setup:'Run install',note:'Why'}), {expect:[line(1,'Details','Usage % unavailable')]});
  await check('Claude percentages need no hint', claude('missing',{windows:[{label:'5h',usedPercent:40,resetsAt}]}), {expect:[line(1,'none','none')]});
  await check('Claude Code reads its own usage: no status line offered', claude('missing',{note:'Claude Code usage query timed out'},{},false),
    {expect:[line(1,'Details','Usage % unavailable')]});
  await check('stale percentages without an offer', claude('missing',{freshness:'stale',windows:[{label:'5h',usedPercent:40,resetsAt}]},{},false),
    {expect:[line(1,'none','none')]});

  await check('connect cancelled runs nothing', claude('missing',{},{smokeConnect:'cancel'}), {expect:[missing,'connect result=cancelled']});
  await check('connect confirmed, then rechecked', claude('missing',{},{smokeConnect:'confirm'}),
    {calls:[first,install,first],after:claude('installed'),expect:[missing,'connect result=Claude usage is connected',waiting]});
  await check('connect finds a status line set meanwhile', claude('missing',{},{smokeConnect:'confirm'}),
    {calls:[first,install,first],after:claude('conflict'),exit:1,expect:['connect result=Your own status line was left unchanged',conflict]});
  await check('connect fails', claude('missing',{},{smokeConnect:'confirm'}),
    {calls:[first,install,first],exit:1,expect:['connect result=Could not connect Claude usage',missing]});
  await check('account switch rechecks usage', claude('missing',{},{smokeAccountChanged:true}),
    {calls:[first,'agents refresh antigravity --json','tray-snapshot --json',first]});
} finally { await rm(dir,{recursive:true,force:true,maxRetries:3}); }
