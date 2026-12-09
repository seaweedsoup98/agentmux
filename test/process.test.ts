import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_STREAM_LINE_CHARS, MAX_STREAM_STDERR_CHARS, ProcessRunner } from '../src/process.js';
import { runCommand } from '../src/command.js';
import { writeFakeCommand } from './helpers.js';

/** Inside some sandboxes (AGY's on Windows) taskkill fails with "The user name or password is
 * incorrect", so nothing can end a process tree there. */
function taskkillEndsProcesses(): boolean {
  const probe = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
  const result = spawnSync('taskkill', ['/pid', String(probe.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
  probe.kill();
  return result.status === 0;
}

test('streaming decoding preserves split UTF-8 in stdout and stderr', async () => {
  const runner = new ProcessRunner();
  const lines: string[] = [];
  const script = "const b=Buffer.from('하한 검토\\n'); process.stdout.write(b.subarray(0,1)); process.stderr.write(b.subarray(0,2)); setTimeout(()=>{process.stdout.write(b.subarray(1));process.stderr.write(b.subarray(2));},100);";
  const result = await runner.run('unicode', {
    command: process.execPath, args: ['-e', script], cwd: process.cwd(),
  }, (line) => { lines.push(line); }, 5000);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '하한 검토\n');
  assert.equal(result.stderr, '하한 검토\n');
  assert.deepEqual(lines, ['하한 검토']);
  assert.equal(runner.activeCount(), 0);
});

test('execution deadline terminates a running process and reports timeout', async () => {
  const runner = new ProcessRunner();
  const result = await runner.run('timeout', {
    command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(),
  }, undefined, 250);
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
  assert.equal(runner.activeCount(), 0);
});

test('Windows cancellation terminates the command shim and its descendants', {
  skip: process.platform !== 'win32' || (!taskkillEndsProcesses() && 'taskkill cannot end processes here'),
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-process-tree-'));
  const runner = new ProcessRunner();
  const pidsPath = join(root, 'pids.json');
  const pids: number[] = [];
  try {
    await writeFakeCommand(root, 'worker', [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
      "child.once('spawn', () => writeFileSync('pids.json', JSON.stringify([process.pid, child.pid])));",
      "setInterval(() => {}, 1000);",
    ].join('\n'));
    const completed = runner.run('tree', { command: join(root, 'worker.cmd'), args: [], cwd: root }, undefined, 8000);
    const deadline = Date.now() + 5000;
    while (!pids.length && Date.now() < deadline) {
      const value = await readFile(pidsPath, 'utf8').catch(() => '');
      if (value.endsWith(']')) pids.push(...JSON.parse(value) as number[]);
      if (!pids.length) await delay(25);
    }
    assert.equal(pids.length, 2, 'Fixture did not start both processes');
    for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0));
    assert.equal(runner.cancel('tree'), true);
    const result = await completed;
    assert.equal(result.timedOut, false);
    assert.notEqual(result.exitCode, 0);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    runner.cancelAll();
    for (const pid of pids) {
      try { process.kill(pid); } catch { /* Already terminated. */ }
    }
    // Windows can retain the fixture directory briefly after process exit.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('stdin transports long multiline prompts with Unicode and shell metacharacters', async () => {
  const runner = new ProcessRunner();
  const prompt = '하한 검토\n' + 'a'.repeat(20000) + '\n% & " |';
  const result = await runner.run('stdin', {
    command: process.execPath,
    args: ['-e', "process.stdin.pipe(process.stdout)"],
    cwd: process.cwd(),
    stdin: prompt,
  }, undefined, 5000);
  assert.equal(result.exitCode, 0);
  assert.equal(result.failure, undefined);
  assert.equal(result.stdout, prompt);
});

test('Windows AGY probes and workers disable only their own updater', {
  skip: process.platform !== 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-agy-updater-'));
  try {
    await writeFakeCommand(root, 'custom-agy', "console.log(process.env.AGY_CLI_DISABLE_AUTO_UPDATE)");
    const command = join(root, 'custom-agy.cmd');
    const env = { ...process.env, AGENTMUX_AGY_PATH: command, agy_cli_disable_auto_update: 'false' };
    const probe = await runCommand(command, ['models'], { cwd: root, env });
    const worker = await new ProcessRunner().run('agy', {
      command, args: ['--input-format', 'stream-json'], cwd: root, env,
    });
    assert.equal(probe.stdout.trim(), 'true');
    assert.equal(worker.stdout.trim(), 'true');
    assert.equal(env.agy_cli_disable_auto_update, 'false');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('streaming mode delivers > 4 MiB of lines without accumulating stdout', async () => {
  const runner = new ProcessRunner();
  const lines: string[] = [];
  const script = [
    "const chunk = JSON.stringify({ payload: 'x'.repeat(65500) }) + '\\n';",
    "async function run() {",
    "  for (let i = 0; i < 100; i += 1) {",
    "    if (!process.stdout.write(chunk)) await new Promise((r) => process.stdout.once('drain', r));",
    "  }",
    "  const utf8 = Buffer.from('하한 검토\\n');",
    "  process.stdout.write(utf8.subarray(0, 1));",
    "  await new Promise((r) => setTimeout(r, 20));",
    "  process.stdout.write(utf8.subarray(1));",
    "}",
    "run();",
  ].join('\n');
  const result = await runner.run('stream-6mib', {
    command: process.execPath, args: ['-e', script], cwd: process.cwd(),
  }, (line) => { lines.push(line); }, { stream: true, timeoutMs: 15_000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.failure, undefined);
  assert.equal(result.stdout, '');
  assert.equal(result.droppedLines, 0);
  assert.equal(lines.length, 101);
  assert.equal(lines.at(-1), '하한 검토');
  assert.equal(runner.activeCount(), 0);
});

test('streaming mode keeps only the last 64 KiB of stderr', async () => {
  const runner = new ProcessRunner();
  const script = [
    "const head = 'HEAD_MARKER\\n';",
    "const mid = 'e'.repeat(100 * 1024);",
    "const tail = '\\nTAIL_MARKER\\n';",
    "process.stderr.write(head + mid + tail);",
  ].join('\n');
  const result = await runner.run('stderr-tail', {
    command: process.execPath, args: ['-e', script], cwd: process.cwd(),
  }, undefined, { stream: true, timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr.length, MAX_STREAM_STDERR_CHARS);
  assert.equal(result.stderr.includes('HEAD_MARKER'), false);
  assert.equal(result.stderr.endsWith('\nTAIL_MARKER\n'), true);
});

test('streaming mode drops overlong lines > 16 MiB and counts them without failing', async () => {
  const runner = new ProcessRunner();
  const lines: string[] = [];
  const over = MAX_STREAM_LINE_CHARS + 32;
  const script = [
    "async function run() {",
    "  const write = (s) => process.stdout.write(s) ? Promise.resolve() : new Promise((r) => process.stdout.once('drain', r));",
    "  await write('{\"before\":1}\\n');",
    `  await write('a'.repeat(${over}) + '\\n');`,
    "  await write('{\"after\":2}\\n');",
    "}",
    "run();",
  ].join('\n');
  const result = await runner.run('overlong-16mib', {
    command: process.execPath, args: ['-e', script], cwd: process.cwd(),
  }, (line) => { lines.push(line); }, { stream: true, timeoutMs: 20_000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.failure, undefined);
  assert.equal(result.stdout, '');
  assert.equal(result.droppedLines, 1);
  assert.deepEqual(lines, ['{"before":1}', '{"after":2}']);
});

test('streaming mode enforces exact line limit across CRLF, chunks, and EOF', async () => {
  const runner = new ProcessRunner();
  const lines: string[] = [];
  const script = [
    "process.stdout.write('1234567890123456\\r');",
    "setTimeout(() => {",
    "  process.stdout.write('\\n12345678901234567\\nok\\n12345678901234567');",
    "}, 20);",
  ].join('\n');
  const result = await runner.run('overlong-boundary', {
    command: process.execPath, args: ['-e', script], cwd: process.cwd(),
  }, (line) => { lines.push(line); }, { stream: true, maxLineChars: 16, timeoutMs: 5000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.failure, undefined);
  assert.equal(result.droppedLines, 2);
  assert.deepEqual(lines, ['1234567890123456', 'ok']);
});

test('buffered mode still enforces output cap for non-turn commands', async () => {
  const runner = new ProcessRunner();
  const result = await runner.run('buffered-cap', {
    command: process.execPath,
    args: ['-e', "process.stdout.write('x'.repeat(8192)); setInterval(() => {}, 1000);"],
    cwd: process.cwd(),
  }, undefined, { maxOutputChars: 1024, timeoutMs: 5000 });
  assert.match(result.failure ?? '', /exceeded/);
  assert.equal(runner.activeCount(), 0);
});

test('a run ends soon after the process exits even when a process it started keeps the output open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-process-held-'));
  const runner = new ProcessRunner();
  let holder: number | undefined;
  try {
    // The holder inherits stdout and stderr and outlives the command by a minute. It is detached:
    // on Windows, Node otherwise ends its children when it exits.
    await writeFakeCommand(root, 'leaver', [
      '#!/usr/bin/env node',
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: true });",
      "writeFileSync('holder.pid', String(holder.pid));",
      'holder.unref();',
      "console.log('done');",
    ].join('\n'));
    const command = join(root, process.platform === 'win32' ? 'leaver.cmd' : 'leaver');
    const started = Date.now();
    const result = await runner.run('held', { command, args: [], cwd: root }, undefined, 30_000);
    holder = Number(await readFile(join(root, 'holder.pid'), 'utf8'));
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /done/);
    assert.match(result.stderr, /stopped reading output 2 s after the process exited/);
    assert.ok(Date.now() - started < 15_000, 'the run waited for the process holding the output');
  } finally {
    if (holder) {
      try { process.kill(holder); } catch { /* Already gone. */ }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
