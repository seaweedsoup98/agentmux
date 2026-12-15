// Explicit real-provider smoke test, one new disposable read-only AgentMux worker per provider.
// node --import tsx scripts/verify-immediate-delivery.mjs codex|claude|antigravity
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentManager } from '../src/manager.ts';
import { initializeE2EWorkspace } from '../src/e2e-workspace.ts';
import { StateStore } from '../src/state.ts';

const provider = process.argv[2];
if (!['codex','claude','antigravity'].includes(provider) || process.env.AGENTMUX_AGENT_ID) throw Error('Choose a local provider.');
const root = await mkdtemp(join(tmpdir(),'amx-steer-'));
const store = new StateStore(join(root,'state.json'));
const manager = await AgentManager.create(store);
const cwd = join(root,'workspace');
const report = { provider };
const trace = [];
channel('agentmux.turn').subscribe(event => trace.push(event));
try {
  await mkdir(cwd);
  await initializeE2EWorkspace(cwd);
  const marker = randomBytes(7).toString('hex');
  const {agent,job} = await manager.spawn({
    cwd, provider, access:'read-only', workspace:'shared', fallbackPolicy:'strict', timeoutMs:90000,
    ...(provider==='codex'?{model:'gpt-6-luna',effort:'high'}:{}),
    prompt:'This is a live message delivery test. Use no tools, files or commands. A collaborator will send a random marker. If you receive it during the answer, reply with just the marker and stop. Otherwise compute 78213 times 95813 by hand and reply with just the number.',
  });
  let first;
  const deadline = Date.now()+90000;
  while(Date.now()<deadline){
    first=(await store.load()).jobs[job.id];
    if(first.nativeSessionId || !['queued','running'].includes(first.status)) break;
    await delay(50);
  }
  if(first?.nativeSessionId && first.status==='running'){
    await delay(provider === 'antigravity' ? 150 : 400);
    if ((await store.load()).jobs[job.id].status==='running') {
      const sent=await manager.messageSend(agent.id, 'The marker is '+marker+'. Use no tools. Output only the marker.', true);
      report.delivery=sent.message.delivery?.via ?? (sent.wakeJob?'queued':'inbox');
      report.activeJobBound=sent.message.steerJobId===job.id;
      if(sent.wakeJob) await manager.wait([sent.wakeJob.id],60000);
    }
  }
  let final;
  do { final=await manager.wait([job.id],60000); }while(final.timedOut);
  const result=final.jobs[0];
  const state=await store.load();
  report.jobId=job.id;
  report.sessionId=result.nativeSessionId;
  report.trace=trace;
  const start=trace.find(e=>e.method==='turn/start');
  const steer=trace.find(e=>e.method==='turn/steer');
  const sameTransport=trace.every(e=>e.sessionId===result.nativeSessionId);
  // ACP request numbers and Claude result UUIDs are not native turn IDs.
  report.singleTurnConfirmed=sameTransport && (provider==='codex'
    ? trace.length===2 && !!start?.turnId && start.turnId===steer?.expected && steer.turnId===start.turnId
    : provider==='claude'
      ? trace.length===1 && !!trace[0].resultId && trace[0].turns===1
      : trace.length===2 && !!trace[0].turnId && trace[0].turnId===trace[1].turnId);
  report.status=result.status;
  report.failure=result.failure?.code;
  report.singleJob=Object.keys(state.jobs).length===1;
  report.sameSession=!!first?.nativeSessionId && first.nativeSessionId===result.nativeSessionId;
  report.markerMatched=result.response?.trim()===marker;
  report.containsMarker=result.response?.includes(marker)??false;
  report.markerAtEnd=result.response?.trim().endsWith(marker)??false;
  report.initialAnswerAlsoPresent=result.response?.includes(String(78213*95813))??false;
  report.responseChars=result.response?.length;
  report.toolsUsed=!!result.checkpoint?.toolActivity || (await store.events()).some(e=>
    e.jobId===job.id && (e.type==='provider.tool_started' || e.type==='provider.tool_completed'));
  report.markerCount=(result.response??'').split(marker).length-1;
  report.pass=report.singleTurnConfirmed && report.singleJob && report.activeJobBound && report.sameSession && report.status==='succeeded' &&
    ['steer','stream'].includes(report.delivery) && report.markerMatched && !report.toolsUsed;
  if (!report.pass) process.exitCode=1;
} catch(e) {report.error=e.name;process.exitCode=1;}
finally{
  console.log(JSON.stringify(report));
  await manager.shutdown();
  await rm(root,{recursive:true,force:true,maxRetries:3});
}
