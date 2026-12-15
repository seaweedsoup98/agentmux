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

async function check(name, snapshot) {
  await writeFile(cli, `require('node:fs').appendFileSync('calls', process.argv[2]+'\\n');
console.log(JSON.stringify(${JSON.stringify(snapshot)}));`);
  await writeFile(join(dir,'calls'), '');
  await promisify(execFile)(join(dir, exe), ['--smoke', log], { cwd:dir, windowsHide:true, timeout:30000 });
  assert.equal(await readFile(join(dir,'calls'),'utf8'), 'tray-snapshot\n', 'selections must use the cache');
  const report = await readFile(log,'utf8');
  const menu = report.split(/\r?\n/).filter(line => /^(Open |Agents…|Refresh|Update AgentMux|\[x\]|Start with|Quit)/.test(line));
  assert.deepEqual(menu.map(s=>s.replace(/^\[x\] /,'')), ['Open AgentMux','Agents…','Refresh',
    ...(snapshot.update?.available ? ['Update AgentMux to 9.0.0…'] : []),'Start with Windows','Quit']);
  assert.ok(report.includes('alerts='+snapshot.alerts.length));
  for (const kind of kinds) {
    const registered = snapshot.agents.some(a=>a.kind===kind);
    const count = snapshot.agents.find(a=>a.kind===kind)?.defaults.orchestrator ? 3 : 2;
    assert.ok(report.includes('agent '+kind+(registered?' Save models='+count:' Register models=0')));
  }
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
} finally { await rm(dir,{recursive:true,force:true,maxRetries:3}); }
