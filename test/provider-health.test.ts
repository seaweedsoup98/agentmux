import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { discoverExecutable } from '../src/discovery.js';
import { ProviderRegistry, rememberFailure, activeBlock, blockAsPreflight } from '../src/provider-health.js';
import { makeFailure } from '../src/compatibility.js';
import type { AgentmuxState } from '../src/types.js';
import { writeFakeCommand } from './helpers.js';

test('actual CLI discovery, explicit false auth, and unknown authentication are distinct', async () => {
  const root = await mkdtemp(join(tmpdir(),'agentmux-health-'));
  const bin = join(root,'bin'); await mkdir(bin);
  const old = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  try {
    const reg = new ProviderRegistry();
    assert.equal((await reg.preflight('codex')).failure?.code,'PROVIDER_NOT_INSTALLED');
    await writeFakeCommand(bin,'claude', [
      '#!/usr/bin/env node',
      "if (process.argv.includes('--version')) {console.log('claude 1.0');process.exit(0);}",
      "if (process.argv.includes('--help')) {console.log('Usage: --print --output-format --permission-mode --resume');process.exit(0);}",
      "if (process.argv[2]==='auth') {console.log(JSON.stringify({loggedIn:false}));process.exit(0);}",
      'process.exit(3);'
    ].join('\n'));
    await writeFakeCommand(bin,'agy',[
      '#!/usr/bin/env node',
      "if (process.argv.includes('--version')) {console.log('agy 1.0');process.exit(0);}",
      "if (process.argv.includes('--help')) {console.log('Usage of agy.exe:\\n  --print --input-format --output-format --sandbox --conversation');process.exit(0);}",
      'process.exit(3);'
    ].join('\n'));
    assert.ok((await discoverExecutable('claude')).executable);
    assert.equal((await reg.preflight('claude')).failure?.code,'AUTH_REQUIRED');
    const a = await reg.preflight('antigravity');
    assert.equal(a.health.auth,'unknown'); assert.equal(a.failure,undefined);
    assert.equal(a.health.compatibility, 'advertised');
    assert.equal(a.health.capabilities?.stdin_prompt, 'advertised');
  } finally { process.env.PATH = old; await rm(root,{recursive:true,force:true}); }
});

test('cooldown is scoped to a model, generic 429 never invents subscription exhaustion', () => {
  const state: AgentmuxState = {version:5, agents:{},jobs:{},teams:{},messages:{},delegations:{},events:[],nextEventSeq:1};
  const now = Date.now();
  rememberFailure(state,'antigravity','flash',makeFailure('QUOTA_EXHAUSTED','execution','structured','Quota exhausted'),now);
  const blocked = activeBlock(state,'antigravity','flash',now);
  assert.ok(blocked);
  assert.equal(activeBlock(state,'antigravity','pro',now),undefined);
  assert.equal(activeBlock(state,'antigravity','flash',now+301000),undefined);
  assert.equal(blockAsPreflight(blocked).safeToRetry,true);
});
