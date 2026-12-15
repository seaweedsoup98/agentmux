import assert from 'node:assert/strict';
import test from 'node:test';
import {assertProcessListIdle, removeLogin, resolveLogin, switchLogin as switchNativeAgy} from '../src/cli/native-accounts.js';
import {claudeSlots} from '../src/cli/claude-accounts.js';
import {assertClaudeCliIdle} from '../src/cli/claude-processes.js';
import {agyEnvironment, chooseAgyLogin, selectedAgyLogin} from '../src/agy-login.js';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const a={id:'windows',email:'a@example.invalid',identity:'a@example.invalid'}, b={id:'file',email:'b@example.invalid',identity:'b@example.invalid'};
test('Antigravity changes only native login storage and keeps the same workspace and config',async()=>{
  const previous=process.env.AGENTMUX_HOME;
  const root=await mkdtemp(join(tmpdir(),'agentmux-login-'));
  process.env.AGENTMUX_HOME=root;
  try {
    assert.equal(await selectedAgyLogin(),undefined);
    await chooseAgyLogin('file');
    assert.equal(await readFile(join(root,'agy-login'),'utf8'),'file');
    assert.equal(await selectedAgyLogin(),'file');
    const base={USERPROFILE:'unchanged',AGY_CLI_DISABLE_AUTO_UPDATE:'true'};
    const file=agyEnvironment('file',base);
    assert.deepEqual(file,{...base,AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'true'});
    assert.deepEqual(agyEnvironment('windows',file),base);
    await chooseAgyLogin('windows');
    assert.equal(await selectedAgyLogin(),'windows');
  } finally {
    if (previous===undefined) delete process.env.AGENTMUX_HOME; else process.env.AGENTMUX_HOME=previous;
    await rm(root,{recursive:true,force:true});
  }
});
test('Claude selects explicit slots A -> B -> C -> A by live email and organization',async()=>{
  const rows=claudeSlots(JSON.stringify({sequence:[1,2,3],activeAccountNumber:3,accounts:{
    1:{email:a.email,organizationUuid:'X'},2:{email:b.email,organizationUuid:'Y'},
    3:{email:b.email,organizationUuid:'Z',token:'ignored'},
  }}));
  assert.equal(rows.length,3);
  assert.ok(!JSON.stringify(rows).includes('ignored'));
  assert.throws(()=>resolveLogin(rows,b.email),/distinct/);
  assert.throws(()=>claudeSlots('{"accounts":{},"sequence":["--force"]}'),/Invalid/);
  let active=rows[0];
  const ops={list:async()=>rows,identity:async()=>active.identity,assertIdle:async()=>{},
    switchTo:async(id:string)=>{active=resolveLogin(rows,id);return true;}};
  for (const id of ['2','3','1']) assert.deepEqual(await switchNativeAgy(id,ops),{changed:true,id});
  assert.equal(active,rows[0]);
});
test('Windows process guard blocks live native clients and unparseable output',()=>{
  assert.throws(()=>assertProcessListIdle('antigravity','"AGY.exe","123"'),/running/);
  assert.throws(()=>assertProcessListIdle('codex','"codex.exe","123"'),/running/);
  assert.throws(()=>assertProcessListIdle('antigravity',''),/idle/);
  assertProcessListIdle('antigravity','"Claude.exe","123"');
});
test('distinguishes Windows Desktop sessions from standalone Claude Code and stale registrations',async()=>{
  const app={name:'Claude.exe',path:'C:\\Program Files\\WindowsApps\\Claude_19.9903.1.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe',pid:100,parent:2,start:'123'};
  const child={name:'claude.exe',path:'C:\\Local\\Claude-Data\\claude_pzs8sxrjxfjjc\\claude-code\\2.1.345\\a93061786b48\\claude.exe',pid:101,parent:100,start:'500'};
  const entry={pid:101,entrypoint:'claude-desktop',procStart:'507'};
  const meta=async()=>JSON.stringify(entry);
  await assertClaudeCliIdle([app,child],meta);
  for (const row of [{...child,path:null},{...child,path:'C:\\cli\\claude.exe'},{...child,parent:99},
    {...child,start:'490'},{...child,name:'node.exe',path:'C:\\node.exe'}]) {
    await assert.rejects(assertClaudeCliIdle([app,row],meta),/running/);
  }
  await assert.rejects(assertClaudeCliIdle([app,child],async()=>JSON.stringify({...entry,entrypoint:'cli'})),/running/);
  await assert.rejects(assertClaudeCliIdle([app,child],async()=>''),/running/);
});
test('ambiguous identities cannot be selected even by id',()=>{
  assert.throws(()=>resolveLogin([a,{...a,id:'alias'}],a.id),/distinct/);
});
test('native Antigravity switches A -> B -> A and checks actual sign-in both times',async()=>{
  let current=a.email;
  const calls:string[]=[];
  const ops={list:async()=>[a,b],identity:async()=>current,assertIdle:async()=>{},
    switchTo:async(id:string)=>{calls.push(id); current=id===a.id?a.email:b.email;return true;}};
  assert.deepEqual(await switchNativeAgy(a.id,ops),{changed:false,id:a.id});
  assert.deepEqual(await switchNativeAgy(b.id,ops),{changed:true,id:b.id});
  assert.deepEqual(await switchNativeAgy(a.id,ops),{changed:true,id:a.id});
  assert.deepEqual(calls,[b.id,a.id]);assert.equal(current,a.email);
});
function removalOps(current:string|undefined=a.identity){
  let rows=[a,b];
  const removed:string[]=[];
  return {removed,list:async()=>rows,identity:async()=>current,assertIdle:async()=>{},
    remove:async(id:string)=>{removed.push(id);rows=rows.filter(r=>r.id!==id);}};
}
test('removes only the confirmed saved login and keeps the current one',async()=>{
  const ops=removalOps();
  await removeLogin(b.id,b.email,ops);
  assert.deepEqual(ops.removed,[b.id]);assert.deepEqual(await ops.list(),[a]);
});
test('removal refuses the current login, an unverified current login, a stale email and a live process',async()=>{
  const ops=removalOps();
  await assert.rejects(removeLogin(a.id,a.email,ops),/Select another verified login/);
  for(const email of ['old@example.invalid','']) await assert.rejects(removeLogin(b.id,email,ops),/Login changed/);
  await assert.rejects(removeLogin(b.email,b.email,ops),/Login changed/);
  await assert.rejects(removeLogin(b.id,b.email,{...ops,assertIdle:async()=>{throw Error('agy is active');}}),/agy is active/);
  for(const identity of [undefined,'unsaved@example.invalid'])
    await assert.rejects(removeLogin(b.id,b.email,{...ops,identity:async()=>identity}),/Select another verified login/);
  assert.deepEqual(ops.removed,[]);
});
test('removal reports a login that is still saved afterwards',async()=>{
  await assert.rejects(removeLogin(b.id,b.email,{...removalOps(),remove:async()=>{}}),/Could not verify removal/);
});
test('native switch refuses unknown original login or a live process before writing',async()=>{
  let count=0;
  const ops={list:async()=>[a,b],identity:async()=>a.email,assertIdle:async()=>{throw Error('agy is active');},
    switchTo:async()=>{count++;return true;}};
  await assert.rejects(switchNativeAgy(b.id,{...ops,identity:async()=> 'unsaved@example.invalid'}),/Save the current/);
  await assert.rejects(switchNativeAgy(b.id,ops),/agy is active/);
  assert.equal(count,0);
});
test('a partial or incorrect native switch restores original verified account',async()=>{
  let current=a.email;
  const calls:string[]=[];
  const ops={list:async()=>[a,b],identity:async()=>current,assertIdle:async()=>{},
    switchTo:async(id:string)=>{calls.push(id); current=id===a.id?a.email:'unexpected@example.invalid';return id===a.id;}};
  await assert.rejects(switchNativeAgy(b.id,ops),/Verified the original/);
  assert.deepEqual(calls,[b.id,a.id]); assert.equal(current,a.email);
});
