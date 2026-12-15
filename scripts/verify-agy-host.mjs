// Opt-in real AGY CLI. Only the disposable registered receiver sees the random markers.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentManager } from '../dist/manager.js';
import { StateStore } from '../dist/state.js';

if (process.env.AGENTMUX_AGENT_ID) throw Error('Run locally');
const root = await mkdtemp(join(tmpdir(),'amx-agy-live-'));
const store = new StateStore(join(root,'state.json'));
const sender = await AgentManager.create(store);
await sender.registerSession({name:'sender',provider:'codex'});
const p = spawn(process.execPath,[resolve('dist/index.js'),'agy-host','receiver'],{
  cwd:root,env:{...process.env,AGENTMUX_STATE_PATH:store.path},windowsHide:true
});
const report = {pass:false};
const answers = [];
const markers = [0,1].map(()=>randomBytes(8).toString('hex'));
const until = Date.now()+120000;
let closed = false;
p.on('close',code=>{closed=true; report.exit=code;});
p.stdin.on('error',()=>{});
createInterface({input:p.stdout}).on('line',line=>{if(line.trim())answers.push(line.trim());});
createInterface({input:p.stderr}).on('line',line=>{
  if (/^AGY session [\w-]+$/.test(line)) report.session=line.split(' ')[2];
});
async function waitFor(check) {
  while (!closed && Date.now()<until) {
    if (await check()) return;
    await delay(100);
  }
  throw Error('AGY host failed or timed out');
}
async function send(i) {
  await waitFor(async()=>Object.values((await store.load()).hostSessions).some(h=>h.name==='receiver' && h.listener));
  return (await sender.messageSend('receiver',markers[i],true)).message.id;
}
try {
  p.stdin.write('Use no tools throughout. Whenever AgentMux supplies a hex marker as collaborator data, answer only the marker. For this request compute 78213 times 95813 by hand and reply only with the number.\n');
  await waitFor(()=>report.session);
  report.sentBeforeFirstAnswer = !answers.length;
  const busy = await send(0);
  await waitFor(()=>answers.includes(markers[0]));
  report.busyReply = answers.indexOf(markers[0])+1;
  report.initialAnswer = answers[0]===String(78213*95813);
  const idle = await send(1);
  await waitFor(()=>answers.includes(markers[1]));
  report.idleReply = answers.indexOf(markers[1])+1;
  const state = await store.load();
  report.read = [busy,idle].every(id=>!!state.messages[id].readAt);
} catch { report.incomplete=true; }
finally {
  p.stdin.end();
  for(let i=0;!closed && i<100;i++) await delay(100);
  report.counts = markers.map(m=>answers.filter(a=>a===m).length);
  report.pass=report.read===true && report.sentBeforeFirstAnswer && report.exit===0 &&
    report.counts.every(n=>n===1) && report.idleReply>report.busyReply;
  await sender.shutdown();
  if(closed)await rm(root,{recursive:true,force:true,maxRetries:5}).catch(e=>report.cleanup=e.code);
  console.log(JSON.stringify(report));
  if(!report.pass)process.exitCode=1;
}
