import { win32 } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { translateWslPermission, validateWslProfile } from '../src/agy-wsl.js';
import type { PermissionRequest } from '../src/transport.js';

test('Antigravity WSL profile validation rejects unsafe distro and home paths', () => {
  const home = '/home/jiho/.local/share/agentmux/agy-profiles/agy.Nd1OgbGq';
  assert.deepEqual(validateWslProfile({distro:'Ubuntu',home}),['--distribution','Ubuntu']);
  for (const value of ['/mnt/c/Users/agy.Nd1OgbGq', '/root/agy.Nd1OgbGq','/home/../tmp/agy.Nd1OgbGq',
    '/home/jiho/.local/share/agentmux/agy-profiles/agy.Nd1OgbGq/../agy.Nd1OgbGq']) {
    assert.throws(()=>validateWslProfile({distro:'Ubuntu',home:value}),/Invalid/);
  }
  assert.throws(()=>validateWslProfile({distro:'--user root',home}));
});

test('Antigravity WSL authority maps only its actual workspace back to Windows', () => {
  const linux = '/mnt/c/Work/My repo', win = win32.normalize('C:/Work/My repo');
  const req = {toolCall:{locations:[
    {path:linux+'/src/index.ts'}, {path:'docs/a.md'}, {path:linux+'-other/file'},
    {path:'../outside'}, {path:win32.join(win,'inject')}, {path:linux+'/safe:stream'}, {path:''},
  ]}} as PermissionRequest;
  assert.deepEqual(translateWslPermission(req,linux,win).toolCall.locations?.map(x=>x.path),
    [win32.join(win,'src','index.ts'),win32.join(win,'docs','a.md'),'','','','','']);
});
