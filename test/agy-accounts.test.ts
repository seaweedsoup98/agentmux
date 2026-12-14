import assert from 'node:assert/strict';
import test from 'node:test';
import {savedAgyAccounts,switchNativeAgy} from '../src/cli/agy-accounts.js';

const a={id:'account-a',email:'a@example.invalid'}, b={id:'account-b',email:'b@example.invalid'};
test('reads agy-switch schema 1 without exposing unrelated fields',()=>{
  assert.deepEqual(savedAgyAccounts({schema_version:1,accounts:[{...a,token:'ignored'},{...b},{id:'--bad',email:a.email}]}),[a,b]);
  assert.throws(()=>savedAgyAccounts({schema_version:2,accounts:[a]}),/Unrecognized/);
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
