import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fullJob } from '../src/job-body.js';
import { JobRuntime } from '../src/runtime.js';
import { StateStore } from '../src/state.js';
import { writeFakeCommand } from './helpers.js';

class FlakyLoadStore extends StateStore {
  failNextLoad = false;

  override async load() {
    if (this.failNextLoad) {
      this.failNextLoad = false;
      throw new Error('transient read failure');
    }
    return super.load();
  }
}

test('runtime ignores transient cancel-monitor read failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-runtime-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);

  await writeFakeCommand(bin, 'codex', `#!/usr/bin/env node
setTimeout(() => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-runtime' }));
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'ok' }
  }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
}, 600);
`);

  const previousPath = process.env.PATH;
  process.env.PATH = bin + delimiter + (previousPath ?? '');

  const store = new FlakyLoadStore(join(root, 'state.json'));
  let runtime: JobRuntime | undefined;
  try {
    const now = new Date().toISOString();
    const owner = {
      pid: process.pid,
      instanceId: 'm_runtime',
      persistent: false,
      mode: 'local' as const,
    };

    await store.transaction((state) => {
      state.agents.a_runtime = {
        id: 'a_runtime',
        provider: 'codex',
        cwd,
        access: 'read-only',
        status: 'running',
        activeJobId: 'j_runtime',
        latestJobId: 'j_runtime',
        createdAt: now,
        updatedAt: now,
      };
      state.jobs.j_runtime = {
        id: 'j_runtime',
        agentId: 'a_runtime',
        status: 'running',
        createdAt: now,
        ownerPid: owner.pid,
        ownerInstanceId: owner.instanceId,
        ownerMode: owner.mode,
      };
    });

    runtime = new JobRuntime(store, owner);
    store.failNextLoad = true;

    await runtime.execute({
      agentId: 'a_runtime',
      jobId: 'j_runtime',
      prompt: 'test',
      firstRun: true,
    });

    const state = await store.load();
    assert.equal(state.jobs.j_runtime?.status, 'succeeded');
    assert.equal(state.jobs.j_runtime?.response, 'ok');
    assert.equal(state.agents.a_runtime?.status, 'idle');
  } finally {
    await runtime?.shutdown();
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime streams > 20 MiB of Claude stream-json output and captures session, progress, usage, and result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-runtime-stream-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);

  await writeFakeCommand(bin, 'claude', `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
async function main() {
  const writeLine = (obj) => {
    const ok = process.stdout.write(JSON.stringify(obj) + '\\n');
    return ok ? Promise.resolve() : new Promise((resolve) => process.stdout.once('drain', resolve));
  };
  await writeLine({ type: 'system', subtype: 'init', session_id: 'claude-20mib' });
  await writeLine({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.ts' } }] },
  });
  const pad = 'x'.repeat(65536);
  for (let i = 0; i < 330; i += 1) {
    await writeLine({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: pad }] },
    });
  }
  await writeLine({
    type: 'assistant',
    message: {
      model: 'claude-big',
      usage: { input_tokens: 120, cache_read_input_tokens: 800, output_tokens: 80 },
      content: [{ type: 'text', text: 'done' }],
    },
  });
  await writeLine({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'claude-20mib',
    result: 'final streamed answer',
    modelUsage: { 'claude-big': { contextWindow: 200000 } },
    total_cost_usd: 0.42,
  });
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
`);

  const previousEnv = { ...process.env };
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  for (const key of ['AGENTMUX_CLAUDE_PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    delete process.env[key];
  }

  try {
    const store = new StateStore(join(root, 'state.json'));
    const now = new Date().toISOString();
    const owner = {
      pid: process.pid,
      instanceId: 'm_stream',
      persistent: false,
      mode: 'local' as const,
    };

    await store.transaction((state) => {
      state.agents.a_stream = {
        id: 'a_stream',
        provider: 'claude',
        cwd,
        access: 'read-only',
        status: 'running',
        activeJobId: 'j_stream',
        latestJobId: 'j_stream',
        createdAt: now,
        updatedAt: now,
      };
      state.jobs.j_stream = {
        id: 'j_stream',
        agentId: 'a_stream',
        status: 'running',
        createdAt: now,
        ownerPid: owner.pid,
        ownerInstanceId: owner.instanceId,
        ownerMode: owner.mode,
      };
    });

    const runtime = new JobRuntime(store, owner);
    await runtime.execute({
      agentId: 'a_stream',
      jobId: 'j_stream',
      prompt: 'read many files',
      firstRun: true,
    });

    const state = await store.load();
    const job = state.jobs.j_stream;
    assert.equal(job?.status, 'succeeded', job?.error);
    assert.equal(job?.response, 'final streamed answer');
    assert.equal(job?.nativeSessionId, 'claude-20mib');
    assert.equal(state.agents.a_stream?.nativeSessionId, 'claude-20mib');
    assert.equal(job?.contextUsage?.used, 1000);
    assert.equal(job?.contextUsage?.size, 200000);
    assert.deepEqual(job?.contextUsage?.cost, { amount: 0.42, currency: 'USD' });
    assert.ok((await store.events()).some((e) => e.jobId === 'j_stream' && e.type === 'provider.tool_started' && e.detail?.label === 'Read'));
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('runtime classifies failure from parser diagnostics and stderr tail after > 4 MiB streamed output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-runtime-stream-fail-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'repo');
  await mkdir(bin);
  await mkdir(cwd);

  await writeFakeCommand(bin, 'claude', `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
async function main() {
  const writeLine = (obj) => {
    const ok = process.stdout.write(JSON.stringify(obj) + '\\n');
    return ok ? Promise.resolve() : new Promise((resolve) => process.stdout.once('drain', resolve));
  };
  await writeLine({ type: 'system', subtype: 'init', session_id: 'claude-fail-stream' });
  const pad = 'y'.repeat(65536);
  for (let i = 0; i < 90; i += 1) {
    await writeLine({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: pad }] },
    });
  }
  const errBody = 'EARLY_STDERR_HEAD\\n' + 'z'.repeat(2048) + '\\nLATE_STDERR_TAIL\\n' + 'w'.repeat(63 * 1024);
  await new Promise((resolve) => process.stderr.write(errBody, resolve));
  await writeLine({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id: 'claude-fail-stream',
    result: 'You hit your usage limit',
  });
  process.exitCode = 1;
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
`);

  const previousEnv = { ...process.env };
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  for (const key of ['AGENTMUX_CLAUDE_PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    delete process.env[key];
  }

  try {
    const store = new StateStore(join(root, 'state.json'));
    const now = new Date().toISOString();
    const owner = {
      pid: process.pid,
      instanceId: 'm_stream_fail',
      persistent: false,
      mode: 'local' as const,
    };

    await store.transaction((state) => {
      state.agents.a_fail = {
        id: 'a_fail',
        provider: 'claude',
        cwd,
        access: 'read-only',
        status: 'running',
        activeJobId: 'j_fail',
        latestJobId: 'j_fail',
        createdAt: now,
        updatedAt: now,
      };
      state.jobs.j_fail = {
        id: 'j_fail',
        agentId: 'a_fail',
        status: 'running',
        createdAt: now,
        ownerPid: owner.pid,
        ownerInstanceId: owner.instanceId,
        ownerMode: owner.mode,
      };
    });

    const runtime = new JobRuntime(store, owner);
    await runtime.execute({
      agentId: 'a_fail',
      jobId: 'j_fail',
      prompt: 'trigger quota failure after streaming',
      firstRun: true,
    });

    const state = await store.load();
    const job = state.jobs.j_fail;
    assert.equal(job?.status, 'blocked');
    assert.equal(job?.failure?.code, 'QUOTA_EXHAUSTED');
    assert.equal(job?.failure?.source, 'structured');
    assert.equal(job?.nativeSessionId, 'claude-fail-stream');
    // The state keeps the head of the stderr tail; its file has all of it.
    assert.equal(job?.stderr?.length, 400);
    const stderr = (await fullJob(store, job!)).stderr;
    assert.equal(stderr?.includes('EARLY_STDERR_HEAD'), false);
    assert.equal(stderr?.includes('LATE_STDERR_TAIL'), true);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
