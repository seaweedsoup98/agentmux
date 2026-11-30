import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessRunner } from '../src/process.js';
import { runCommand } from '../src/command.js';
import { writeFakeCommand } from './helpers.js';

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
  skip: process.platform !== 'win32',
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
