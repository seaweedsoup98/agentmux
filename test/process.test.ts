import assert from 'node:assert/strict';
import test from 'node:test';
import { ProcessRunner } from '../src/process.js';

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
