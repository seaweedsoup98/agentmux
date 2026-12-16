import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { accountEnvironment, accountProfiles, accountScope, addAccount, selectAccount, setDefaultAccount } from '../src/accounts.js';
import { AgentManager } from '../src/manager.js';
import { fileURLToPath } from 'node:url';
import { StateStore } from '../src/state.js';
import { currentUsage, parseAgyUsageJson } from '../src/usage.js';
import { runAccountUsage } from '../src/cli/accounts.js';
import { usageKey } from '../src/provider-health.js';
import { writeFakeCommand, writeProtocolCommand } from './helpers.js';

test('account registry: default keeps native home, isolated homes cannot adopt other credentials', async () => {
  // Windows runners can expose TEMP through a short path. Use its canonical spelling before creating profiles.
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-profile-test-'));
  const store = new StateStore(join(root, 'state.json'));
  try {
    assert.equal((await store.load()).accountProfiles, undefined);
    const native = selectAccount(await store.load(), 'codex');
    const base = { CODEX_HOME: 'existing-codex-home', openai_api_key: 'fake-sentinel' };
    assert.equal(await accountEnvironment(store, native, base), base);
    const extra = await addAccount(store, 'codex', 'work');
    const env = await accountEnvironment(store, extra, base);
    assert.notEqual(env.CODEX_HOME, base.CODEX_HOME);
    assert.equal(env.openai_api_key, undefined);
    assert.equal(base.openai_api_key,'fake-sentinel');
    assert.match(await readFile(join(env.CODEX_HOME!, 'config.toml'), 'utf8'), /cli_auth_credentials_store = "file"/);
    await setDefaultAccount(store, 'codex', 'work');
    assert.equal(selectAccount(await store.load(), 'codex').id, 'work');
    assert.equal(selectAccount(await store.load(), 'codex', 'default').id, 'default');
    assert.equal(accountProfiles(await store.load(), 'codex').filter(p=>p.isDefault).length,1);
    await assert.rejects(addAccount(store,'codex','../other'),/lowercase/);
    await assert.rejects(addAccount(store,'codex','con'),/lowercase/);
    await assert.rejects(addAccount(store,'antigravity','new'),/isolation/);
    await mkdir(join(root,'accounts','codex','exists'));
    await assert.rejects(addAccount(store,'codex','exists'),{code:'EEXIST'});
    assert.throws(()=>selectAccount({} as never,'codex','constructor'), /not configured/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native Claude boundary keeps parallel accounts, resumes original profile, isolates quota and blocks identity drift', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-native-account-test-'));
  const store = new StateStore(join(root, 'state.json'));
  const bin = join(root,'bin'), cwd = join(root,'repo');
  const env = {...process.env};
  let manager: AgentManager | undefined;
  try {
    await mkdir(bin); await mkdir(cwd);
    await writeFakeCommand(bin,'claude',[
      '#!/usr/bin/env node',
      "const fs = require('node:fs'), path = require('node:path');",
      "const args = process.argv.slice(2), dir = process.env.CLAUDE_CONFIG_DIR;",
      "if (args[0]==='--version') { console.log('2.1.346 (Claude Code)'); process.exit(0); }",
      "if (args.includes('--help')) { console.log('Usage: --print --output-format --permission-mode --resume'); process.exit(0); }",
      "if (process.env.ANTHROPIC_API_KEY) { console.error('unexpected API override'); process.exit(2); }",
      "const identity=fs.readFileSync(path.join(dir,'fake-identity'),'utf8');",
      "if (args[0]==='auth' && args[1]==='status') { console.log(JSON.stringify({loggedIn:identity!=='out',authMethod:'claude.ai',email:identity})); process.exit(0); }",
      "fs.readFileSync(0,'utf8');",
      "const account=path.basename(dir), i=args.indexOf('--resume'), id=i<0?'thread-'+account:args[i+1];",
      "if (id!=='thread-'+account || identity==='out') process.exit(3);",
      "console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}));",
      "console.log(JSON.stringify({type:'rate_limit_event',rate_limit_info:{rateLimitType:'five_hour',utilization:account==='a'?0.2:0.6, resetsAt:2000000000,status:'allowed'}}));",
      "console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,result:account}));",
    ].join('\n'));
    process.env.PATH=bin+delimiter+dirname(process.execPath);
    delete process.env.AGENTMUX_CLAUDE_PATH;
    process.env.ANTHROPIC_API_KEY='fake-override-must-not-inherit';
    const a = await addAccount(store,'claude','a'), b = await addAccount(store,'claude','b');
    const va = await accountEnvironment(store,a), vb = await accountEnvironment(store,b);
    await writeFile(join(va.CLAUDE_CONFIG_DIR!,'fake-identity'),'first@example.invalid');
    await writeFile(join(vb.CLAUDE_CONFIG_DIR!,'fake-identity'),'second@example.invalid');
    manager = await AgentManager.create(store,undefined);
    const run = manager;
    const send = (account?:string) => run.spawn({provider:'claude',account,cwd,prompt:'test',access:'read-only',workspace:'shared'});
    const wait = async (id:string) => (await run.wait([id],20_000)).jobs[0];
    const [first, second] = await Promise.all([send('a'),send('b')]);
    const [ra,rb] = await Promise.all([wait(first.job.id), wait(second.job.id)]);
    assert.equal(ra.status,'succeeded',ra.error);
    assert.equal(rb.status,'succeeded',rb.error);
    assert.deepEqual([ra.response,rb.response],['a','b']);
    assert.equal(ra.nativeSessionId,'thread-a');
    const usage = await store.usage();
    assert.equal(usage[usageKey('claude',accountScope(a,va))]?.windows[0]?.usedPercent,20);
    assert.equal(usage[usageKey('claude',accountScope(b,vb))]?.windows[0]?.usedPercent,60);
    await setDefaultAccount(store,'claude','b');
    const r = await wait((await run.send(first.agent.id,'after default changed')).id);
    assert.equal(r.nativeSessionId,ra.nativeSessionId);
    assert.equal(r.response,'a');
    assert.equal((await wait((await send()).job.id)).response,'b');
    await writeFile(join(va.CLAUDE_CONFIG_DIR!,'fake-identity'),'new@example.invalid');
    const blocked = await wait((await run.send(first.agent.id,'must not call this account')).id);
    assert.equal(blocked.status,'blocked');
    assert.match(blocked.error ?? '', /different account/);
    await assert.rejects(run.recover({jobId:blocked.id,mode:'handoff',provider:'claude'}),/Handoff cannot change/);
    assert.equal((await wait((await send('b')).job.id)).status,'succeeded');
    const disk = await readFile(store.path,'utf8');
    assert.doesNotMatch(disk,/example\.invalid|fake-override/);
  } finally {
    await manager?.shutdown();
    for(const k of Object.keys(process.env)) if(!(k in env)) delete process.env[k];
    Object.assign(process.env,env);
    await rm(root,{recursive:true,force:true});
  }
});

test('manual Claude login change preserves --resume and leaves a weekly limit with its owner',async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()),'agentmux-switch-test-'));
  const login = join(root,'login');
  const oldPath = process.env.PATH;
  const store = new StateStore(join(root,'state.json'));
  let manager: AgentManager | undefined;
  try {
    await writeFakeCommand(root,'claude',[
      '#!/usr/bin/env node',
      "const fs=require('node:fs'), args=process.argv.slice(2);",
      "if(process.env.CLAUDE_CONFIG_DIR) process.exit(2);",
      "const user=fs.readFileSync("+JSON.stringify(login)+",'utf8');",
      "if(args.includes('--version')) console.log('2.1.346 (Claude Code)');",
      "else if(args.includes('--help')) console.log('Usage: --print --output-format --permission-mode --resume');",
      "else if(args[0]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:user+'@example.invalid',orgId:'org'}));",
      "else {",
      " const prompt=fs.readFileSync(0,'utf8');",
      " const session_id=args.includes('--resume')?args[args.indexOf('--resume')+1]:'thread-'+user;",
      " const is_error=prompt==='limited';",
      " console.log(JSON.stringify({type:'result',session_id,is_error,result:is_error?'You hit your weekly limit':user}));",
      "}",
    ].join('\n'));
    process.env.PATH=root+delimiter+dirname(process.execPath);
    await writeFile(login,'a');
    const run = manager = await AgentManager.create(store);
    const wait = async (id:string) => (await run.wait([id],20000)).jobs[0];
    const start = await run.spawn({provider:'claude',cwd:root,access:'read-only',workspace:'shared',prompt:'first'});
    assert.equal((await wait(start.job.id)).nativeSessionId,'thread-a');
    await writeFile(login,'b');
    const limited=await wait((await run.send(start.agent.id,'limited')).id);
    assert.equal(limited.failure?.code,'QUOTA_EXHAUSTED');
    await writeFile(login,'c');
    const next=await wait((await run.recover({jobId:limited.id,mode:'resume',effectsChecked:true,prompt:'continue'})).job.id);
    assert.equal(next.status,'succeeded',next.error);
    assert.equal(next.response,'c');
    assert.equal(next.nativeSessionId,'thread-a');
    await writeFile(login,'b');
    const again=await wait((await run.send(start.agent.id,'no replay')).id);
    assert.equal(again.failure?.code,'QUOTA_EXHAUSTED');
    assert.equal(again.failure?.phase,'preflight');
  } finally {
    await manager?.shutdown();
    process.env.PATH=oldPath;
    await rm(root,{recursive:true,force:true});
  }
});

test('AGY JSON keeps independent pools and windows; a limit that is not used yet is whole, an expired one is not current', () => {
  const at = '2026-01-01T00:00:00Z';
  const quota = parseAgyUsageJson({command:{name:'usage',data:{groups:[
    {name:'Gemini Models',buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:.8,reset_time:'2026-01-01T05:00:00Z'}]},
    {name:'Claude and GPT models',buckets:[{id:'3p-weekly',window:'weekly',remaining_fraction:1},{id:'3p-5h',window:'5h',reset_time:null}]},
  ]}}},at)!;
  assert.deepEqual(quota.windows.map(w=>[w.pool,w.usedPercent,w.status]),
    [['gemini',20,undefined],['claude-gpt',0,undefined],['claude-gpt',undefined,'unknown']]);
  assert.deepEqual(currentUsage(quota,Date.parse('2026-01-01T06:00:00Z'))?.windows.map(w=>[w.usedPercent,w.status]),
    [[undefined,'reset'],[0,undefined],[undefined,'unknown']]);
});

test('Codex catalog, inference and usage stay on each account through the public interfaces', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()),'agentmux-codex-accounts-'));
  const store = new StateStore(join(root,'state.json'));
  const bin=join(root,'bin'), cwd=join(root,'repo');
  const previous = {...process.env};
  let manager: AgentManager | undefined;
  try {
    await mkdir(bin); await mkdir(cwd);
    await writeProtocolCommand(bin,'codex',fileURLToPath(new URL('./fixtures/account-codex-peer.cjs',import.meta.url)));
    process.env.PATH=bin+delimiter+dirname(process.execPath);
    process.env.AGENTMUX_STATE_PATH=store.path;
    process.env.OPENAI_API_KEY='must-not-inherit';
    delete process.env.AGENTMUX_CODEX_PATH;
    await addAccount(store,'codex','first');
    await addAccount(store,'codex','second');
    manager=await AgentManager.create(store,undefined);
    const run=manager;
    const start=(account:string)=>run.spawn({provider:'codex',account,cwd,access:'read-only',prompt:'test'});
    const workers=await Promise.all([start('first'),start('second')]);
    const jobs=await Promise.all(workers.map(async a=>(await run.wait([a.job.id],20_000)).jobs[0]));
    for (const [i,k] of ['first','second'].entries()) {
      assert.equal(jobs[i].status,'succeeded',jobs[i].error);
      assert.equal(jobs[i].response,k);
      assert.equal(jobs[i].nativeSessionId,k+'-thread');
      assert.equal((await run.status(workers[i].agent.id)).agent.model,k+'-model');
    }
    let json='';
    await runAccountUsage({isStdinTTY:()=>false,stdout:s=>{json+=s;},stderr:()=>{}},
      {json:true,refresh:true,profiles:accountProfiles(await store.load(),'codex').filter(a=>a.kind==='isolated')});
    const rows=JSON.parse(json);
    assert.deepEqual(rows.map((r:any)=>[r.id,r.usage.windows[0].usedPercent]),[['first',10],['second',50]]);
    assert.doesNotMatch(json,/example\.invalid|must-not-inherit|identityFingerprint/);
  } finally {
    await manager?.shutdown();
    for(const k of Object.keys(process.env)) if(!(k in previous)) delete process.env[k];
    Object.assign(process.env,previous);
    await rm(root,{recursive:true,force:true});
  }
});

test('native default account change does not expose the old quota, and refresh errors keep a labeled snapshot', async () => {
  const root=await mkdtemp(join(await realpath(tmpdir()),'agentmux-default-quota-'));
  const store=new StateStore(join(root,'state.json'));
  const bin=join(root,'bin'), account=join(root,'identity.txt'), health=join(root,'health.txt');
  const previous={...process.env};
  try {
    await mkdir(bin); await writeFile(account,'one@example.invalid'); await writeFile(health,'ok');
    const path=JSON.stringify(account), status=JSON.stringify(health);
    await writeFakeCommand(bin,'agy',[
      '#!/usr/bin/env node',
      "const fs=require('node:fs'), a=process.argv.slice(2);",
      "if(a[0]==='--version'){console.log('agy 1.5.28'); process.exit(0);}",
      "if(a[0]==='login' && a[1]==='--status'){console.log('Signed in as '+fs.readFileSync("+path+",'utf8')+' (Google OAuth).');process.exit(0);}",
      "if(a[0]!=='usage'||fs.readFileSync("+status+",'utf8')==='fail') process.exit(1);",
      "console.log(JSON.stringify({command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets:[{window:'weekly',remaining_fraction:0.6,reset_time:'2099-01-01T00:00:00Z'}]}]}}}));",
    ].join('\n'));
    process.env.PATH=bin+delimiter+dirname(process.execPath);
    process.env.AGENTMUX_STATE_PATH=store.path;
    delete process.env.AGENTMUX_AGY_PATH;
    const output=async(refresh:boolean)=>{
      let json='';
      await runAccountUsage({isStdinTTY:()=>false,stdout:s=>{json+=s;},stderr:()=>{}},
        {json:true,refresh,profiles:accountProfiles(await store.load(),'antigravity')});
      assert.doesNotMatch(json,/example\.invalid/);
      return JSON.parse(json)[0];
    };
    assert.equal((await output(true)).usage.windows[0].usedPercent,40);
    await writeFile(health,'fail');
    assert.equal((await output(true)).freshness,'stale');
    assert.equal((await output(false)).freshness,'stale');
    assert.equal((await output(false)).usage.windows[0].usedPercent,40);
    await writeFile(account,'two@example.invalid');
    assert.equal((await output(false)).freshness,'unknown');
    assert.equal((await output(false)).usage,undefined);
  } finally {
    for(const k of Object.keys(process.env)) if(!(k in previous)) delete process.env[k];
    Object.assign(process.env,previous);
    await rm(root,{recursive:true,force:true});
  }
});
