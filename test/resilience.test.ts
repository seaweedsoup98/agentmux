import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,mkdir,rm,readFile,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join,delimiter,dirname } from 'node:path';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { writeFakeCommand, writeProtocolCommand } from './helpers.js';
import { settingsPath, updateSettings } from '../src/worker-mcp.js';

async function fixture(run:(x:{root:string;bin:string;cwd:string;store:StateStore;manager:AgentManager;log:string;auth:string})=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),'agentmux-resilience-'));
  const bin=join(root,'bin'),cwd=join(root,'repo'),log=join(root,'calls.jsonl'),auth=join(root,'auth.txt');
  await mkdir(bin);await mkdir(cwd);await writeFile(auth,'ready');await writeFile(log,'');
  const old={...process.env};
  process.env.PATH=bin+delimiter+dirname(process.execPath);
  for(const key of ['AGENTMUX_CODEX_PATH','AGENTMUX_CLAUDE_PATH','AGENTMUX_AGY_PATH','OPENAI_API_KEY','OPENAI_BASE_URL','AZURE_OPENAI_API_KEY','CODEX_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'])delete process.env[key];
  const store=new StateStore(join(root,'state.json'));
  const manager=await AgentManager.create(store,undefined);
  try{await run({root,bin,cwd,store,manager,log,auth});}
  finally{
    await manager.shutdown().catch(()=>undefined);
    for(const key of Object.keys(process.env))if(!(key in old))delete process.env[key];
    Object.assign(process.env,old);
    await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
}

type Fixture=Parameters<Parameters<typeof fixture>[0]>[0];
async function install(x:Fixture,provider:'codex'|'claude'|'antigravity'){
  if(provider==='antigravity'){
    const peer=fileURLToPath(new URL('./fixtures/resilience-agy-peer.cjs', import.meta.url));
    await writeProtocolCommand(x.bin,'agy',peer,[x.log]);
    return;
  }
  const command=provider;
  const src=[
    '#!/usr/bin/env node',
    "const fs=require('node:fs');const args=process.argv.slice(2);",
    "const provider="+JSON.stringify(provider)+";const auth=fs.readFileSync("+JSON.stringify(x.auth)+",'utf8');",
    "if(args.includes('--version')){console.log(provider+' 1.0.0');process.exit(0);}",
    "if(args.includes('--help')){console.log('Usage: --json --print --input-format --output-format --permission-mode --sandbox --resume --conversation resume');process.exit(0);}",
    "if(args[0]==='login'&&args[1]==='status'){console.log(auth==='ready'?'Logged in using ChatGPT':'Not logged in');process.exit(auth==='ready'?0:1);}",
    "if(args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:auth==='ready',authMethod:'claude.ai'}));process.exit(0);}",
    "if(args[0]==='models'){console.log('gemini-3.8-flash Gemini 3.8 Flash');process.exit(0);}",
    "const prompt=fs.readFileSync(0,'utf8').replace(/^\\[AgentMux: you are a worker\\.[^\\]]*\\]\\n\\n/,'');const id=provider+'-'+process.env.AGENTMUX_AGENT_ID;",
    "fs.appendFileSync("+JSON.stringify(x.log)+",JSON.stringify({provider,args,prompt,id})+'\\n');",
    "if(provider==='codex'){",
    " console.log(JSON.stringify({type:'thread.started',thread_id:id}));",
    " if(prompt==='quota-case'){",
    "  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'partial work'}}));",
    "  console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',id:'one'}}));",
    "  setTimeout(()=>{console.log(JSON.stringify({type:'turn.failed',error:{message:'You hit your usage limit'}}));process.exitCode=1;},450);",
    " }else{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));console.log(JSON.stringify({type:'turn.completed'}));}",
    "}else if(provider==='claude'){",
    " const usage=prompt.startsWith('usage')?{usage:{input_tokens:4,iterations:[{input_tokens:2,cache_read_input_tokens:1000,cache_creation_input_tokens:500,output_tokens:8}]},modelUsage:{'claude-x':{contextWindow:200000}},total_cost_usd:0.25}:{};",
    " console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:'ok',...usage}));",
    "}",
    "else{console.log(JSON.stringify({event:'init',conversation_id:id}));console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'ok'}}));}",
  ].join('\n');
  await writeFakeCommand(x.bin,command,src);
}
async function terminal(x:Fixture,id:string){
  const waited=await x.manager.wait([id],20000);
  assert.equal(waited.timedOut,false);
  return waited.jobs[0];
}
async function calls(x:Fixture):Promise<{provider:string;args:string[];prompt:string;id:string}[]>{
  const s=(await readFile(x.log,'utf8')).trim();return s?s.split('\n').map(line=>JSON.parse(line)):[];
}

test('missing CLI is blocked before launch, then recovered once after installation',async()=>{
  await fixture(async x=>{
    const first=await x.manager.spawn({provider:'codex',cwd:x.cwd,prompt:'review',access:'read-only'});
    const blocked=await terminal(x,first.job.id);
    assert.equal(blocked.status,'blocked');
    assert.equal(blocked.failure?.code,'PROVIDER_NOT_INSTALLED');
    assert.equal(blocked.failure?.safeToRetry,true);
    assert.equal(blocked.checkpoint?.launchAttempted,false);
    assert.equal((await calls(x)).length,0);
    await install(x,'codex');
    const recovery=await x.manager.recover({jobId:blocked.id,mode:'retry'});
    const duplicate=await x.manager.recover({jobId:blocked.id,mode:'retry'});
    assert.equal(duplicate.job.id,recovery.job.id);
    assert.equal(recovery.agent.id,first.agent.id);
    const done=await terminal(x,recovery.job.id);
    assert.equal(done.status,'succeeded');
    assert.equal(done.recoveryOf,blocked.id);
    assert.equal((await x.manager.result(blocked.id)).status,'blocked');
    assert.equal((await calls(x)).length,1);
  });
});

test('login required blocks native inference and explicit retry checks fresh auth',async()=>{
  await fixture(async x=>{
    await install(x,'claude');await writeFile(x.auth,'required');
    const first=await x.manager.spawn({provider:'claude',cwd:x.cwd,prompt:'review',access:'read-only'});
    const blocked=await terminal(x,first.job.id);
    assert.equal(blocked.failure?.code,'AUTH_REQUIRED');
    assert.match(blocked.failure?.action??'',/claude auth login/);
    assert.equal((await calls(x)).length,0);
    await writeFile(x.auth,'ready');
    const recovered=await x.manager.recover({jobId:blocked.id,mode:'retry',refreshAuth:true});
    assert.equal((await terminal(x,recovered.job.id)).status,'succeeded');
    assert.equal((await calls(x)).length,1);
  });
});

test('quota interruption preserves native ID and partial effects, blocks queued turns and supports explicit handoff',async()=>{
  await fixture(async x=>{
    await install(x,'codex');await install(x,'claude');
    const first=await x.manager.spawn({provider:'codex',cwd:x.cwd,prompt:'quota-case',access:'read-only'});
    const second=await x.manager.send(first.agent.id,'second task');
    const third=await x.manager.send(first.agent.id,'third task');
    const interrupted=await terminal(x,first.job.id);
    assert.equal(interrupted.status,'blocked');
    assert.equal(interrupted.failure?.code,'QUOTA_EXHAUSTED');
    assert.equal(interrupted.checkpoint?.toolActivity,true);
    assert.equal(interrupted.checkpoint?.partialResponse,'partial work');
    assert.ok(interrupted.nativeSessionId);
    assert.equal((await terminal(x,second.id)).failure?.code,'DEPENDENCY_BLOCKED');
    assert.equal((await terminal(x,third.id)).blockedByJobId,second.id);
    assert.equal((await calls(x)).length,1);
    await assert.rejects(x.manager.recover({jobId:interrupted.id,mode:'retry',effectsChecked:true}),/pre-launch/);
    await assert.rejects(x.manager.recover({jobId:interrupted.id,mode:'handoff',provider:'claude',prompt:'remaining work'}),/effects_checked/);
    await assert.rejects(x.manager.recover({jobId:third.id,mode:'retry'}),/earlier|dependency/i);
    const repeat=await x.manager.spawn({provider:'codex',cwd:x.cwd,prompt:'do not launch',access:'read-only'});
    const cooled=await terminal(x,repeat.job.id);
    assert.equal(cooled.failure?.code,'QUOTA_EXHAUSTED');
    assert.equal(cooled.checkpoint?.launchAttempted,false);
    assert.equal((await calls(x)).length,1);

    const recovery=await x.manager.recover({jobId:interrupted.id,mode:'handoff',provider:'claude',prompt:'remaining work',effectsChecked:true});
    assert.equal(recovery.agent.id,first.agent.id);
    assert.equal(recovery.agent.cwd,first.agent.cwd);
    assert.equal(recovery.agent.access,first.agent.access);
    assert.equal(recovery.agent.nativeSessionId,undefined);
    const done=await terminal(x,recovery.job.id);
    assert.equal(done.status,'succeeded');
    assert.equal(done.provider,'claude');
    assert.notEqual(done.nativeSessionId,interrupted.nativeSessionId);
    const history=await calls(x);
    assert.equal(history.length,2);
    assert.match(history[1].prompt,/partial work/);
    assert.match(history[1].prompt,/remaining work/);
    assert.equal(history[1].args.includes(interrupted.nativeSessionId!),false);
    await assert.rejects(x.manager.recover({jobId:third.id,mode:'retry'}),/dependency/);
    const next=await x.manager.recover({jobId:second.id,mode:'retry'});
    assert.equal((await terminal(x,next.job.id)).status,'succeeded');
    const last=await x.manager.recover({jobId:third.id,mode:'retry'});
    assert.equal((await terminal(x,last.job.id)).status,'succeeded');
    assert.deepEqual((await calls(x)).slice(2).map(c=>c.prompt),['second task','third task']);
  });
});

test('automatic fallback only uses explicit prelaunch subscription candidates and never a known API override',async()=>{
  await fixture(async x=>{
    await install(x,'codex');
    const strict=await x.manager.spawn({provider:'antigravity',cwd:x.cwd,prompt:'strict',access:'read-only',fallbackPolicy:'strict'});
    assert.equal((await terminal(x,strict.job.id)).failure?.code,'PROVIDER_NOT_INSTALLED');
    const auto=await x.manager.spawn({provider:'antigravity',cwd:x.cwd,prompt:'auto',access:'read-only',fallbackPolicy:'auto',fallbackProviders:['codex']});
    const done=await terminal(x,auto.job.id);
    assert.equal(done.status,'succeeded');assert.equal(done.provider,'codex');
    assert.deepEqual(done.preflightAttempts?.map(p=>p.provider),['antigravity','codex']);
    assert.equal((await x.manager.status(auto.agent.id)).agent.requestedProvider,'antigravity');
    assert.equal((await calls(x)).length,1);
    process.env.OPENAI_API_KEY='fake-test-override';
    const denied=await x.manager.spawn({provider:'antigravity',cwd:x.cwd,prompt:'no billing change',access:'read-only',fallbackPolicy:'auto',fallbackProviders:['codex']});
    assert.equal((await terminal(x,denied.job.id)).status,'blocked');
    assert.equal((await calls(x)).length,1);
  });
});

test('AGY unknown auth does not count as unavailable or force a model probe',async()=>{
  await fixture(async x=>{
    await install(x,'antigravity');
    const health=(await x.manager.providers({refresh:true})).find(p=>p.provider==='antigravity');
    assert.equal(health?.auth,'unknown');assert.equal((await calls(x)).length,0);
    const first=await x.manager.spawn({provider:'antigravity',cwd:x.cwd,prompt:'review',access:'read-only'});
    assert.equal((await terminal(x,first.job.id)).status,'succeeded');
    assert.equal((await calls(x)).length,1);
  });
});


test('shared defaults apply to all providers only for new sessions; explicit model and resumed model win',async()=>{
  await fixture(async x=>{
    await install(x,'codex');await install(x,'claude');await install(x,'antigravity');
    await x.store.transaction(s=>{s.providerDefaults={codex:'codex-default',claude:'sonnet',antigravity:'gemini-3.8-flash'};});
    const first=await x.manager.spawn({provider:'codex',cwd:x.cwd,prompt:'default',access:'read-only'});
    assert.equal((await terminal(x,first.job.id)).status,'succeeded');
    await x.store.transaction(s=>{s.providerDefaults!.codex='new-default';});
    const next=await x.manager.send(first.agent.id,'continue');
    assert.equal((await terminal(x,next.id)).status,'succeeded');
    const explicit=await x.manager.spawn({provider:'codex',cwd:x.cwd,prompt:'explicit',model:'custom-model',access:'read-only'});
    assert.equal((await terminal(x,explicit.job.id)).status,'succeeded');
    const claude=await x.manager.spawn({provider:'claude',cwd:x.cwd,prompt:'default',access:'read-only'});
    assert.equal((await terminal(x,claude.job.id)).status,'succeeded');
    const agy=await x.manager.spawn({provider:'antigravity',cwd:x.cwd,prompt:'default',access:'read-only'});
    assert.equal((await terminal(x,agy.job.id)).status,'succeeded');
    assert.deepEqual((await calls(x)).map(c=>c.args[c.args.indexOf('--model')+1]),['codex-default','codex-default','custom-model','sonnet','gemini-3.8-flash']);
    assert.equal((await x.manager.status(first.agent.id)).agent.model,'codex-default');
  });
});

test('Claude CLI jobs record context fill and the cumulative session cost',async()=>{
  await fixture(async x=>{
    await install(x,'claude');
    const first=await x.manager.spawn({provider:'claude',cwd:x.cwd,prompt:'usage one',access:'read-only'});
    const one=await terminal(x,first.job.id);
    assert.equal(one.status,'succeeded',one.error);
    assert.equal(one.contextUsage?.used,1510);
    assert.equal(one.contextUsage?.size,200000);
    assert.deepEqual(one.contextUsage?.cost,{amount:0.25,currency:'USD'});
    const next=await x.manager.send(first.agent.id,'usage two');
    const two=await terminal(x,next.id);
    assert.equal(two.status,'succeeded',two.error);
    assert.equal(two.nativeSessionId,one.nativeSessionId);
    assert.deepEqual(two.contextUsage?.cost,{amount:0.5,currency:'USD'});
    const plain=await x.manager.send(first.agent.id,'no usage');
    assert.equal((await terminal(x,plain.id)).contextUsage,undefined);
  });
});

test('Claude workers load only the AgentMux MCP server unless the user keeps their own',async()=>{
  await fixture(async x=>{
    await install(x,'claude');
    const first=await x.manager.spawn({provider:'claude',cwd:x.cwd,prompt:'one',access:'read-only'});
    assert.equal((await terminal(x,first.job.id)).status,'succeeded');
    const args=(await calls(x)).at(-1)!.args;
    assert.ok(args.includes('--strict-mcp-config'));
    const configPath=args[args.indexOf('--mcp-config')+1];
    const config=JSON.parse(await readFile(configPath,'utf8'));
    assert.deepEqual(Object.keys(config.mcpServers),['agentmux']);
    // Workers run this very build, never another agentmux found on PATH.
    assert.equal(config.mcpServers.agentmux.command,process.execPath);
    assert.match(config.mcpServers.agentmux.args.at(-1),/[\\/](src[\\/]index\.ts|dist[\\/]index\.js)$/);

    // The preference lives in settings.json; it must not create agents.json.
    await updateSettings(settingsPath(x.store.path),settings=>{settings.workerMcp={claude:'user'};});
    const next=await x.manager.send(first.agent.id,'two');
    assert.equal((await terminal(x,next.id)).status,'succeeded');
    assert.ok(!(await calls(x)).at(-1)!.args.includes('--strict-mcp-config'));
    await assert.rejects(readFile(join(dirname(x.store.path),'agents.json'),'utf8'));

    // Unreadable settings: the run keeps the user's servers and says so on the job.
    await writeFile(settingsPath(x.store.path),'{not json');
    const third=await x.manager.send(first.agent.id,'three');
    const done=await terminal(x,third.id);
    assert.equal(done.status,'succeeded');
    assert.ok(!(await calls(x)).at(-1)!.args.includes('--strict-mcp-config'));
    assert.match(done.warnings?.join(' ')??'',/loads your own MCP servers/);
  });
});
