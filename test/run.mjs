import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const directory = new URL('.', import.meta.url);
const files = (await readdir(directory))
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => join('test', name));

if (files.length === 0) {
  throw new Error('No test files found');
}

// Test fixtures configure their own provider executables and state.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('AGENTMUX_')),
);
// A test that forgets its own state path must never reach the user's ~/.agentmux.
env.AGENTMUX_HOME = await mkdtemp(join(tmpdir(), 'agentmux-test-home-'));
// Host config locations come from each test's home directory, never from the user's environment.
for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete env[name];
const child = spawn(
  process.execPath,
  ['--import', 'tsx', '--test', ...files],
  { stdio: 'inherit', env },
);

child.once('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});

child.once('exit', (code, signal) => {
  if (signal) {
    console.error('Test runner terminated by ' + signal);
    process.exitCode = 1;
    return;
  }
  process.exitCode = code ?? 1;
});
