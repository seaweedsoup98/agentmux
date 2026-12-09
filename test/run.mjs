import { existsSync } from 'node:fs';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';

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
// A test that forgets its own home must never reach the user's ~/.codex, ~/.claude, ~/.gemini,
// Start menu or app data either.
const home = await mkdtemp(join(tmpdir(), 'agentmux-test-user-'));
const userFolders = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') };
for (const name of Object.keys(env)) if (Object.hasOwn(userFolders, name.toUpperCase())) delete env[name];
Object.assign(env, userFolders);
// A test must never run a real provider CLI. One that finds codex, claude or agy on the user's PATH
// runs it for real, as a test without a catalog version once did with `codex app-server`. Folders
// holding one are left out; Node's own folder stays, because fixture shebangs need `node`.
const pathKey = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.ps1'] : [''];
const nodeFolder = dirname(process.execPath);
const kept = [];
for (const folder of (env[pathKey] ?? '').split(delimiter).filter(Boolean)) {
  const provider = ['codex', 'claude', 'agy'].find((name) => extensions.some((ext) => existsSync(join(folder, name + ext))));
  if (!provider) kept.push(folder);
  else if (resolve(folder) === resolve(nodeFolder)) {
    kept.push(folder);
    console.warn('warning: a real ' + provider + ' sits next to node in ' + folder + ' and stays reachable by tests');
  }
}
env[pathKey] = kept.join(delimiter);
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
