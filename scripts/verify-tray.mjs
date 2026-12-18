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
  usage: { windows: [{ label: 'Week', usedPercent: 100 }, { label: '5h', usedPercent: 0 }], ...(provider === 'antigravity' ? { defaultPools: ['gemini'] } : {}) },
}));
// AGY counts Gemini apart from Claude and GPT: a pool its defaults do not use is shown in gray.
const pool = (id, label, window, usedPercent) => ({ pool: id, poolLabel: label, label: window, usedPercent });
const agyPools = [pool('gemini', 'Gemini', '5h', 15), pool('gemini', 'Gemini', 'Week', 13), pool('claude-gpt', 'Claude/GPT', 'Week', 100)];

// Every state a login can be in. None of them exists.
const day = 24 * 3600e3, at = ms => new Date(Date.now() + ms).toISOString();
// A reset on another day is shown to the minute, in local time: "Dec 24 16:26".
const weekReset = new Date(Math.ceil((Date.now() + 3 * day) / 60e3) * 60e3);
const two = n => String(n).padStart(2, '0');
const weekResetText = weekReset.toLocaleString('en-US', { month: 'short' }) + ' ' + weekReset.getDate() + ' ' + two(weekReset.getHours()) + ':' + two(weekReset.getMinutes());
const logins = {
  codex: [
    { id: 'default', email: 'app@example.invalid', selected: false, status: 'ready' },
    { id: 'chatgpt-1', email: 'one@example.invalid', selected: true, status: 'ready', usage: { observedAt: at(0), windows: [{ label: '5h', usedPercent: 84 }, { label: 'Week', usedPercent: 97, resetsAt: weekReset.toISOString() }] } },
    { id: 'chatgpt-2', email: 'two@example.invalid', selected: false, status: 'ready', usage: { observedAt: at(-30 * day), windows: [{ label: 'Week', usedPercent: 40 }, { label: '5h', status: 'reset' }] } },
  ],
  claude: [
    { id: 'default', email: 'code@example.invalid', selected: false, status: 'ready', loginExpiresAt: at(2.5 * day) },
    { id: 'claude-1', email: 'one@example.invalid', selected: true, status: 'ready', loginExpiresAt: at(80 * day) },
    { id: 'claude-2', email: 'two@example.invalid', selected: false, status: 'ready', loginExpiresAt: at(2.5 * day) },
    { id: 'claude-3', selected: false, status: 'sign-in required' },
  ],
  antigravity: [{ id: 'windows', email: 'win@example.invalid', selected: true, usage: { observedAt: at(0), windows: [pool('gemini', 'Gemini', '5h', 30), pool('claude-gpt', 'Claude/GPT', 'Week', 50)] } },
    { id: 'agy-1', email: 'alt@example.invalid', selected: false, usage: { observedAt: at(0), windows: agyPools } }],
};
const offered = [
  // Every login of an agent shows the same limits. One that a login did not report is shown as missing.
  'codex default name=app@example.invalid note= usage=Usage unknown columns= offers=Use',
  'codex chatgpt-1 [current] name=one@example.invalid note= usage=5h 16% left · Week 3% left (resets ' + weekResetText + ') columns=5h,Week offers=',
  'codex chatgpt-2 name=two@example.invalid note=seen 30d 0h ago usage=5h reset · Week 60% left · seen 30d 0h ago columns=5h,Week offers=Use,Remove',
  // AgentMux signs only its own logins in again, and never removes the agent's own one or the one in use.
  'claude default name=code@example.invalid note=Sign-in expires in 3 days usage=Usage unknown columns= offers=Use',
  'claude claude-1 [current] name=one@example.invalid note= usage=Usage unknown columns= offers=',
  'claude claude-2 name=two@example.invalid note=Sign-in expires in 3 days usage=Usage unknown columns= offers=Use,Sign in again,Remove',
  'claude claude-3 name=claude-3 note=Signed out usage=Usage unknown columns= offers=Sign in,Remove',
  'antigravity windows [current] name=win@example.invalid note= usage=Gemini 5h 70% left · Claude/GPT Week 50% left columns=Gemini 5h,Gemini Week,Claude/GPT Week gray=Claude/GPT Week offers=',
  'antigravity agy-1 name=alt@example.invalid note= usage=Gemini 5h 85% left · Gemini Week 87% left · Claude/GPT Week 0% left columns=Gemini 5h,Gemini Week,Claude/GPT Week gray=Claude/GPT Week offers=Use,Remove',
].map(line => 'login ' + line);

// Every start reads what is known already before this.
const first = 'tray-snapshot --json --usage';
const install = 'usage claude-statusline install';

/** `after` is the snapshot once another command ran; `exit` is install's exit code; `answers` is what other calls
 * print; `together` says that the calls after the first two run at the same time. The fake CLI touches only this folder. */
async function check(name, snapshot, { calls = [first], expect = [], after = snapshot, exit = 0, answers = {}, together = false } = {}) {
  const ownLogins = 'smokeLogins' in snapshot;
  [snapshot, after] = [snapshot, after].map(s => ({ smokeLogins: logins, ...s }));
  await writeFile(cli, `const fs = require('node:fs'), call = process.argv.slice(2).join(' ');
const ran = /^(?!tray-snapshot)./m.test(fs.readFileSync('calls','utf8'));
fs.appendFileSync('calls', call+'\\n');
const answer = ${JSON.stringify(answers)}[call];
if (call === ${JSON.stringify(install)}) process.exitCode = ${exit};
else if (answer) { console.log(JSON.stringify(answer)); process.exitCode = answer.ok === false ? 1 : 0; }
else console.log(JSON.stringify(ran ? ${JSON.stringify(after)} : ${JSON.stringify(snapshot)}));`);
  await writeFile(join(dir,'calls'), '');
  await rm(log, {force:true});
  await promisify(execFile)(join(dir, exe), ['--smoke', log], { cwd:dir, windowsHide:true, timeout:30000 });
  const order = list => together ? [...list.slice(0, 2), ...list.slice(2).sort()] : list;
  assert.deepEqual(order((await readFile(join(dir,'calls'),'utf8')).trim().split('\n')), order(['tray-snapshot --json', ...calls]), 'selections must use the cache');
  const report = await readFile(log,'utf8');
  const lines = report.split(/\r?\n/);
  for (const line of expect) assert.ok(lines.includes(line), name+': expected "'+line+'" in\n'+report);
  const menu = lines.filter(line => /^(Open |Agents…|Refresh|Update AgentMux|\[x\]|Start with|Quit)/.test(line));
  assert.deepEqual(menu.map(s=>s.replace(/^\[x\] /,'')), ['Open AgentMux','Agents…','Refresh',
    ...(snapshot.update?.available ? ['Update AgentMux to 9.0.0…'] : []),'Start with Windows','Quit']);
  assert.ok(report.includes('alerts='+snapshot.alerts.filter(a=>!a.dismissed).length));
  for (const kind of kinds) {
    const registered = snapshot.agents.some(a=>a.kind===kind);
    const count = snapshot.agents.find(a=>a.kind===kind)?.defaults.orchestrator ? 3 : 2;
    assert.ok(report.includes('agent '+kind+(registered?' Save models='+count:' Register models=0')), report);
  }
  // Each saved login shows what is left of its plan windows and only what can be done with it.
  // Claude/GPT is gray only while AGY's defaults are known to use Gemini alone.
  const pools = snapshot.providers.find(p => p.provider === 'antigravity')?.usage?.defaultPools;
  const gray = pools?.length === 1 && pools[0] === 'gemini';
  if (!ownLogins) assert.deepEqual(lines.filter(line => /^login \S+ \S+ (\[current\] )?name=/.test(line)), offered.map(l => gray ? l : l.replace(' gray=Claude/GPT Week', '')));
  for (const view of ['dashboard','agents','jobs']) {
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
  const agy = defaultPools => providers.map(p => p.provider === 'antigravity' ? {...p, usage:{windows:agyPools, defaultPools}} : p);
  await check('AGY sums up only the pools its defaults use', {ok:true,agents,providers:agy(['gemini']),alerts:[]},
    {expect:['tile AGY 85% left','tile Codex 0% left']});
  await check('AGY defaults that use Claude count its pool', {ok:true,agents,providers:agy(['gemini','claude-gpt']),alerts:[]},
    {expect:['tile AGY 0% left']});
  await check('AGY defaults AgentMux cannot place count every pool', {ok:true,agents,providers:agy(null),alerts:[]},
    {expect:['tile AGY 0% left']});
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
    jobs:Array.from({length:8},(_,i)=>({id:'j'+i,provider:'codex',name:'Test '+i,status:'running',startedAt:at(-60e3),text:'Task'})),
    providers:[{...providers[0],loginRequired:true},providers[1]], update:{available:true,latest:'9.0.0'},
    alerts:[
      {id:'login:codex',agent:'codex',title:'Codex needs sign-in',level:'action',action:{label:'Sign in',kind:'command'}},
      {id:'failures:j1',title:'1 unread failed job',level:'error',action:{label:'View',kind:'jobs',args:['j1']}},
    ],
  });
  // Dismiss all hands the failures and the updates shown to `tray dismiss`; a sign-in stays. A dismissed update is not
  // listed, and the menu and the agent's page still offer it.
  await check('Dismiss all dismisses failures and updates, not a sign-in', {
    ok:true, agents, providers:[{...providers[0],loginRequired:true},providers[1]], update:{available:true,latest:'9.0.0'}, smokeDismiss:true,
    alerts:[
      {id:'login:codex',agent:'codex',title:'Codex needs sign-in',level:'action',action:{label:'Sign in',kind:'command'}},
      {id:'agent-update:codex:9.9.9',agent:'codex',title:'Codex 9.9.9 is available',level:'update',action:{label:'Update',kind:'agentmux',args:['agents','update','codex']}},
      {id:'agentmux-update:9.0.0',agent:null,title:'AgentMux 9.0.0 is available',level:'update',dismissed:true,action:{label:'Update',kind:'agentmux',args:['update']}},
      {id:'failures:j4',title:'1 unread failed job',level:'error',action:{label:'View',kind:'jobs',args:['j4']}},
    ],
  }, {calls:[first,'tray dismiss failures:j4 agent-update:codex:9.9.9'], expect:[
    'dashboard updateAll=shown dismissAll=shown dismissible=failures:j4,agent-update:codex:9.9.9',
    'dashboard after Dismiss all alerts=login:codex updateAll=hidden dismissAll=hidden',
    'agent codex Save models=2 offers=Update',
  ]});
  await check('no Dismiss all without a failure or an update', {ok:true,agents,providers,alerts:[
    {id:'login:codex',agent:'codex',title:'Codex needs sign-in',level:'action',action:{label:'Sign in',kind:'command'}},
  ]}, {expect:['dashboard updateAll=hidden dismissAll=hidden dismissible=']});
  // Update all runs the agents' updates in one call without a window, one agent after another, and says how each went.
  // AgentMux updates itself last: that asks first, which a smoke run never confirms.
  const agentUpdate = 'agents update codex claude --json', selfCheck = 'update --check --json';
  const update = (kind, version) => ({id:'agent-update:'+kind+':'+version,agent:kind,title:kind+' '+version+' is available',level:'update',
    action:{label:'Update',kind:'agentmux',args:['agents','update',kind]}});
  await check('Update all updates the agents one after another, then offers AgentMux', {
    ok:true, agents, providers, update:{available:true,latest:'9.0.0'}, smokeUpdateAll:true,
    alerts:[update('codex','9.9.9'),update('claude','2.0.0'),
      {id:'agentmux-update:9.0.0',agent:null,title:'AgentMux 9.0.0 is available',level:'update',action:{label:'Update',kind:'agentmux',args:['update']}}],
  }, {calls:[first,agentUpdate,'tray-snapshot --json',selfCheck], answers:{
    [agentUpdate]:{ok:false,agents:[
      {ok:true,kind:'codex',updated:true,message:'Updated Codex from 9.9.8 to 9.9.9.'},
      {ok:false,kind:'claude',updated:false,message:'Claude Code was not updated: npm exited with code 1.'}]},
    [selfCheck]:{current:'0.9.0',latest:'9.0.0',available:true,canUpdate:true}},
    // Codex is up to date although the snapshot reads the versions again only within 30 seconds.
    expect:['dashboard updateAll=shown dismissAll=shown dismissible=agent-update:codex:9.9.9,agent-update:claude:2.0.0,agentmux-update:9.0.0',
      'dashboard after Update all alerts=agent-update:claude:2.0.0,agentmux-update:9.0.0 updateAll=shown dismissAll=shown',
      'update result=Not updated: Updated Codex from 9.9.8 to 9.9.9. | Claude Code was not updated: npm exited with code 1.',
      'agent codex Save models=2','agent claude Save models=2 offers=Update']});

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

  // Read ahead once the tray has started: each agent in use once, also when a page asks meanwhile.
  const saved = kind => `accounts saved ${kind} --json`;
  await check('logins are read ahead', {...claude('missing',{},{smokeRead:true,smokeLogins:{}}),agents:agents.map(a => ({...a,enabled:a.kind!=='codex'}))},
    {calls:[first,saved('claude'),saved('antigravity')],together:true,answers:Object.fromEntries(kinds.map(k => [saved(k),logins[k]])),
      expect:['logins read claude=4 antigravity=2']});
  // The next start shows those names before anything is read, with a circle for their usage.
  await check('the names of the logins are kept', claude('missing'), {expect:[
    'kept claude default name=code@example.invalid note= usage=reading columns= offers=Use',
    'kept claude claude-1 [current] name=one@example.invalid note= usage=reading columns= offers=',
    'kept claude claude-3 name=claude-3 note= usage=reading columns= offers=Use,Remove',
    'kept antigravity agy-1 name=alt@example.invalid note= usage=reading columns= offers=Use,Remove']});
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dir,'logins.json'),'utf8')).claude[0]).sort(), ['email','id','selected'], 'only names are kept');

  const use = 'accounts switch antigravity agy-1 --json', models = 'agents refresh antigravity --json';
  await check('another login: its models and usage are read again', claude('missing',{},{smokeSwitch:'agy-1'}),
    {calls:[first,use,models,first],answers:{[use]:{changed:true,id:'agy-1'}},expect:['login antigravity now agy-1 error=none']});
  // A signed-out AGY login stays listed and signs in again under its ID. The file login of 0.8.0 only goes.
  const signedOut = {antigravity:[logins.antigravity[0],{id:'agy-1',selected:false,status:'sign-in required'},
    {id:'file',email:'old@example.invalid',selected:false}]};
  const enroll = 'accounts enroll antigravity agy-1';
  await check('a signed-out AGY login stays listed to sign in again', claude('missing',{},{smokeLogins:signedOut,smokeSignIn:'agy-1'}),
    {calls:[first,enroll],answers:{[enroll]:[]},expect:['login antigravity agy-1 name=agy-1 note=Signed out usage=Usage unknown columns= offers=Sign in,Remove',
      'login antigravity file name=old@example.invalid note= usage=Usage unknown columns= offers=Use,Remove','login antigravity signed in agy-1 error=none']});
  await check('a login that cannot be used changes nothing', claude('missing',{},{smokeSwitch:'agy-1'}),
    {calls:[first,use],answers:{[use]:{ok:false,error:{message:'AGY account agy-1 is not signed in. Selection unchanged: windows.'}}},
      expect:['login antigravity now windows error=AGY account agy-1 is not signed in. Selection unchanged: windows.']});

  const job = (id, status, extra = {}) => ({id,agentId:'a',name:'worker-'+id,provider:'codex',model:'Alpha',effort:'High',cwd:'C:\\\\code',status,
    createdAt:at(-3600e3),startedAt:at(-3500e3),finishedAt:status==='running'?null:at(-3400e3),text:'Text of '+id,truncated:false,...extra});
  const jobs = [job('j1','running',{activity:'Editing files'}),job('j2','queued',{startedAt:null}),job('j3','succeeded',{text:'Start',truncated:true}),
    job('j4','blocked'),job('j5','failed'),job('j6','canceled')];
  const whole = 'tray job j3 --json', cancel = 'cancel j1 --json';
  await check('jobs', {ok:true,agents,providers,alerts:[],summary:{running:1,queued:1},jobs},
    {expect:['jobs Failed 2 rows=2 detail=j4 Copy','jobs Active 2 rows=2 detail=j1 Cancel job','jobs All 6 rows=6 detail=j1 Cancel job']});
  await check('no jobs', {ok:true,agents,providers,alerts:[],jobs:[]}, {expect:['jobs Failed 0 rows=0 detail=none empty=No failed jobs.',
    'jobs Active 0 rows=0 detail=none empty=Nothing is running.',
    'jobs All 0 rows=0 detail=none empty=No jobs yet. A job appears here when an agent gets work through AgentMux.']});
  await check('a long result is read whole', {ok:true,agents,providers,alerts:[],jobs:jobs.slice(2)},
    {calls:[first,whole],answers:{[whole]:{ok:true,job:{id:'j3',status:'succeeded',text:'x'.repeat(5000)}}},expect:['job j3 text=5000']});
  // A failed job is unread until the Jobs tab shows it or the user marks all read; the failure alert counts the rest.
  const unread = {ok:true,agents,providers,summary:{running:1},
    jobs:[job('j6','failed',{unread:true}),job('j5','running'),job('j4','blocked',{unread:true}),job('j3','failed')],
    alerts:[{id:'failures:j6',title:'2 unread failed jobs',level:'error',action:{label:'View',kind:'jobs',args:['j6']}}]};
  await check('a failed job shown is read, the others when they are shown', unread,
    {calls:[first,'tray read j6','tray read j4'],expect:['jobs unread=j4 readAll=shown','jobs after showing each unread= readAll=hidden']});
  await check('Mark all read reads every failed job', {...unread,smokeReadAll:true},
    {calls:[first,'tray read j6','tray dismiss failures:j6'],expect:['jobs unread=j4 readAll=shown',
      'jobs after Mark all read unread= readAll=hidden','jobs after showing each unread= readAll=hidden']});
  const task = 'tray job j1 --json';
  await check('a job that ends while its task is read: the result is not shown as the task',
    {ok:true,agents,providers,alerts:[],jobs:[job('j1','running',{text:'Task',truncated:true})]},
    {calls:[first,task,'tray-snapshot --json'],answers:{[task]:{ok:true,job:{id:'j1',status:'succeeded',text:'Result'}}},
      after:{ok:true,agents,providers,alerts:[],jobs:[job('j1','succeeded',{text:'Result'})]},expect:['job j1 text=6']});
  await check('cancel a job', {ok:true,agents,providers,alerts:[],jobs,smokeCancel:'j1'},
    {calls:[first,cancel,'tray-snapshot --json'],answers:{[cancel]:{ok:true,status:'canceled'}}});
  await check('a job that cannot be canceled says why', {ok:true,agents,providers,alerts:[],jobs,smokeCancel:'j1'},
    {calls:[first,cancel,'tray-snapshot --json'],answers:{[cancel]:{ok:false,error:'No such job.',next:'Refresh.'}},
      expect:['job j1 after cancel Cancel job text=Text of j1  Could not cancel: No such job. Refresh.']});
} finally { await rm(dir,{recursive:true,force:true,maxRetries:3}); }
