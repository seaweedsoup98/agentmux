import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join,delimiter,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {AgentManager} from '../src/manager.js';
import {StateStore} from '../src/state.js';
import {describeJob} from '../src/progress.js';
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
    assert.equal((await manager.status(agent.id)).latestJob?.status,'succeeded');
  }finally{await manager.shutdown();process.env.PATH=old;await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});


test('stdio waits return short snapshots and preserve native progress tokens', async () => {
  const { PassThrough } = await import('node:stream');
  const { createInterface } = await import('node:readline');
  const { once } = await import('node:events');
  const { serveStdio, StdioServerTransport } = await import('@modelcontextprotocol/server/stdio');
  const { buildServer } = await import('../src/server.js');

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const messages: Array<{ id?: number; method?: string; params?: Record<string, unknown>; result?: { isError?: boolean } }> = [];
  lines.on('line', line => messages.push(JSON.parse(line)));
  const waits: number[] = [];
  const manager = {
    attachMcp() {},
    async wait(_ids: string[], timeoutMs: number, options: { onProgress?: (jobs: []) => Promise<void> }) {
      waits.push(timeoutMs);
      await options.onProgress?.([]);
      return { jobs: [], progress: [], timedOut: true };
    },
    async spawn(input: { provider: string }) {
      assert.equal(input.provider, 'antigravity');
      return { agent: { id: 'a_live', provider: input.provider }, job: { id: 'j_spawned', agentId: 'a_live', status: 'queued' } };
    },
  } as unknown as AgentManager;
  const server = serveStdio(() => buildServer(manager), { transport: new StdioServerTransport(stdin, stdout) });
  function send(method: string, params: Record<string, unknown>, id?: number) {
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }
  async function response(id: number) {
    let message = messages.find(message => message.id === id);
    while (!message) {
      await once(lines, 'line');
      message = messages.find(message => message.id === id);
    }
    assert.ok(message.result);
    assert.notEqual(message.result.isError, true);
  }
  try {
    send('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code', version: '1' }, capabilities: {} }, 1);
    await response(1);
    send('notifications/initialized', {});
    send('tools/call', { name: 'wait', arguments: { job_ids: ['j_live'] } }, 2);
    await response(2);
    send('tools/call', { name: 'wait', arguments: { job_ids: ['j_live'] }, _meta: { progressToken: 0 } }, 3);
    await response(3);
    send('tools/call', { name: 'wait', arguments: { job_ids: ['j_live'], timeout_ms: 0 } }, 4);
    await response(4);
    send('tools/call', { name: 'spawn', arguments: { provider: 'agy', prompt: 'review' } }, 5);
    await response(5);
    assert.deepEqual(waits, [45_000, 45_000, 0], 'spawn does not block a host that can be woken');
    const progress = messages.filter(message => message.method === 'notifications/progress');
    assert.equal(progress.length, 1, 'only the call with a progress token gets progress notifications');
    assert.equal(progress[0].params?.progressToken, 0);
  } finally {
    await server.close();
    lines.close();
  }
});
