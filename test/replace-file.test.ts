import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { replaceFile } from '../src/replace-file.js';
import { StateStore } from '../src/state.js';

/** Windows refuses to replace a file while anyone has it open, a reader too. AgentMux's hosts, broker
 * and background waits all read state.json on timers. */

async function inFolder(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'agentmux-replace-'));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

/** Reads the file like a waiting host: `loops` at a time, each again 25 ms after it finished. */
const READER = `const { readFile } = require('node:fs/promises');
const loop = async () => { for (;;) { JSON.parse(await readFile(process.argv[1], 'utf8')); await new Promise((r) => setTimeout(r, 25)); } };
for (let i = 0; i < 3; i++) loop();
setTimeout(() => console.log('reading'), 100);`;

test('the state is written while other processes keep reading it', () => inFolder(async (dir) => {
  const store = new StateStore(join(dir, 'state.json'));
  // As large as the state of someone who uses AgentMux every day.
  const filler = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => ['k' + i, 'x'.repeat(170)]));
  await store.transaction((state) => { state.providerDefaults = filler as never; });
  const readers = Array.from({ length: 4 }, () => spawn(process.execPath, ['-e', READER, store.path], { stdio: ['ignore', 'pipe', 'inherit'] }));
  try {
    await Promise.all(readers.map((reader) => once(reader.stdout!, 'data')));
    for (let i = 1; i <= 30; i++) await store.transaction((state) => { state.nextEventSeq = i; });
    assert.equal((await store.load()).nextEventSeq, 30);
    assert.deepEqual(readers.map((reader) => reader.exitCode), [null, null, null, null], 'no reader ever saw a missing or partly written file');
  } finally {
    await Promise.all(readers.map((reader) => { const gone = once(reader, 'exit'); reader.kill(); return gone; }));
  }
}));

test('a file another program holds for a while is replaced once it is let go', () => inFolder(async (dir) => {
  const store = new StateStore(join(dir, 'state.json'));
  await store.transaction((state) => { state.nextEventSeq = 1; });
  const held = await open(store.path, 'r');
  const timer = setTimeout(() => void held.close(), 2000);
  try { await store.transaction((state) => { state.nextEventSeq = 2; }); }
  finally { clearTimeout(timer); await held.close().catch(() => undefined); }
  assert.equal((await store.load()).nextEventSeq, 2);
}));

test('a file that is never let go gives a clear error, and keeps what it had', { skip: process.platform !== 'win32' && 'only Windows refuses it' }, () => inFolder(async (dir) => {
  const file = join(dir, 'state.json'), next = join(dir, 'next');
  await writeFile(file, 'old');
  await writeFile(next, 'new');
  const held = await open(file, 'r');
  try {
    await assert.rejects(replaceFile(next, file, 200), (error: NodeJS.ErrnoException) =>
      error.code === 'EPERM' && /did not let AgentMux replace .*state\.json for 0\.2 s: another program keeps it open/.test(error.message));
  } finally { await held.close(); }
  assert.equal(await readFile(file, 'utf8'), 'old');
  // Nothing to do with sharing: no retry.
  await assert.rejects(replaceFile(join(dir, 'missing'), file), { code: 'ENOENT' });
  assert.deepEqual((await readdir(dir)).sort(), ['next', 'state.json']);
}));
