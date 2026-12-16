import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import {
  AGY_LOGIN_ENV, agyEnvironment, agyLoginDir, agyLoginEnvironment, agyLoginOf, chooseAgyLogin, leaveAgyLogin, selectedAgyLogin,
} from '../src/agy-login.js';
import { agyAccountDeps, agyRows, enrollAgy, removeAgy, switchAgy, type AgyAccountDeps } from '../src/cli/agy-accounts.js';
import { writeFakeCommand } from './helpers.js';

// AGY as far as AgentMux's accounts use it: its Windows login in Credential Manager (a file here), and
// with file storage forced, a login of the user folder it runs in (USERPROFILE).
const FAKE_AGY = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);",
  "const login = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === 'true' ? path.join(process.env.USERPROFILE, '.gemini', 'antigravity-cli', 'fake-token') : process.env.FAKE_AGY_KEYRING;",
  "const email = fs.existsSync(login) ? fs.readFileSync(login, 'utf8').trim() : undefined;",
  "fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ home: process.env.USERPROFILE, args }) + '\\n');",
  "if (args[0] === 'login' && args[1] === '--status') { console.log(email ? 'Signed in as ' + email + ' (Google OAuth).' : 'Not signed in.'); process.exit(email ? 0 : 1); }",
  "if (args[0] === 'login') {",
  "  const chosen = fs.readFileSync(process.env.FAKE_AGY_BROWSER, 'utf8').trim();",
  "  if (chosen === 'cancel') process.exit(1);",
  "  fs.mkdirSync(path.dirname(login), { recursive: true }); fs.writeFileSync(login, chosen); process.exit(0);",
  '}',
  "if (args[0] === 'logout') { fs.rmSync(login, { force: true }); process.exit(0); }",
  'process.exit(2);',
].join('\n');

async function withAgy(run: (f: { user: string; home: string; deps: AgyAccountDeps; browser: (email: string) => Promise<void> }) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-agy-logins-'));
  const previous = { ...process.env };
  try {
    const bin = join(root, 'bin'), user = join(root, 'user'), home = join(root, 'agentmux');
    for (const folder of [bin, home, join(user, '.gemini', 'config'), join(user, '.gemini', 'antigravity-cli', 'conversations')]) await mkdir(folder, { recursive: true });
    await writeFakeCommand(bin, 'agy', FAKE_AGY);
    for (const name of ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', AGY_LOGIN_ENV, 'SSH_TTY', 'SSH_CONNECTION', 'SSH_CLIENT', 'AGENTMUX_AGY_PATH']) delete process.env[name];
    Object.assign(process.env, {
      PATH: bin + delimiter + dirname(process.execPath), USERPROFILE: user, HOME: user, AGENTMUX_HOME: home,
      AGENTMUX_STATE_PATH: join(home, 'state.json'), FAKE_AGY_KEYRING: join(root, 'keyring'),
      FAKE_AGY_LOG: join(root, 'agy.log'), FAKE_AGY_BROWSER: join(root, 'browser'),
    });
    await writeFile(join(root, 'keyring'), 'a@example.invalid');
    await writeFile(join(user, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{}}');
    await writeFile(join(user, '.gemini', 'settings.json'), '{"theme":"dark"}');
    await writeFile(join(user, '.gemini', 'antigravity-cli', 'settings.json'), '{"model":"pro"}');
    await writeFile(join(user, '.gemini', 'antigravity-cli', 'conversations', 'c1.pb'), 'hello');
    const executable = join(bin, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    await run({ user, home, deps: agyAccountDeps(executable), browser: (email) => writeFile(process.env.FAKE_AGY_BROWSER!, email) });
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

const quiet = { stdout: () => undefined, stderr: () => undefined, isStdinTTY: () => false } as never;
const ids = async (deps: AgyAccountDeps) => (await agyRows(deps)).map((r) => r.id + '=' + (r.email ?? '-') + (r.selected ? '*' : '') + (r.status === 'ready' ? '' : ' (' + r.status + ')'));

test('an AGY login is a user folder of its own that shares the conversations and setup, and removing it keeps them', () => withAgy(async ({ user, home, deps, browser }) => {
  await browser('b@example.invalid');
  assert.equal(await enrollAgy(deps, quiet), 'agy-1');
  const dir = agyLoginDir('agy-1', home);
  assert.equal(await readFile(join(dir, '.gemini', 'antigravity-cli', 'fake-token'), 'utf8'), 'b@example.invalid', 'signed in in its own folder');
  assert.equal(await readFile(process.env.FAKE_AGY_KEYRING!, 'utf8'), 'a@example.invalid', 'the Windows login is untouched');
  for (const parts of [['config'], ['antigravity-cli', 'conversations']]) assert.ok((await lstat(join(dir, '.gemini', ...parts))).isSymbolicLink(), parts.join('/'));
  assert.equal(await readFile(join(dir, '.gemini', 'antigravity-cli', 'conversations', 'c1.pb'), 'utf8'), 'hello', 'the user\'s conversation is there');
  await writeFile(join(dir, '.gemini', 'antigravity-cli', 'conversations', 'c2.pb'), 'from agy-1');
  assert.equal(await readFile(join(user, '.gemini', 'antigravity-cli', 'conversations', 'c2.pb'), 'utf8'), 'from agy-1', 'and its conversations are the user\'s');

  // Settings are copied at every use, so the user's own stay the ones to edit.
  await writeFile(join(user, '.gemini', 'antigravity-cli', 'settings.json'), '{"model":"flash"}');
  const env = await agyLoginEnvironment('agy-1');
  assert.equal(await readFile(join(dir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'), '{"model":"flash"}');
  assert.equal(env.USERPROFILE, dir);
  assert.equal(env.HOME, user);
  assert.equal(env.AGENTMUX_HOME, home);
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(agyLoginOf(env), 'agy-1');
  assert.equal(agyLoginOf(agyEnvironment('windows')), 'windows');
  assert.equal(agyLoginOf(agyEnvironment('file')), 'file');
  assert.equal(agyEnvironment('windows', env).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);

  // AgentMux started by that worker (its MCP server) leaves the login for what it starts.
  const inner = { ...env };
  leaveAgyLogin(inner, home);
  assert.equal(inner.USERPROFILE, user);
  assert.equal(inner.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  assert.equal(inner[AGY_LOGIN_ENV], undefined);

  await switchAgy(deps, 'agy-1');
  await assert.rejects(removeAgy(deps, 'agy-1'), /Select another account/);
  await assert.rejects(removeAgy(deps, 'windows'), /does not remove the AGY Windows login/);
  await switchAgy(deps, 'windows');
  await assert.rejects(removeAgy({ ...deps, assertIdle: async () => { throw new Error('1 AgentMux AGY turn(s) running.'); } }, 'agy-1'), /turn\(s\) running/);
  await assert.rejects(removeAgy(deps, 'agy-1', 'c@example.invalid'), /changed/);
  // Opening the browser from this user folder makes Windows put a link of its own in it.
  const cache = join(dir, 'AppData', 'Local', 'Microsoft', 'Windows', 'INetCache');
  await mkdir(join(cache, 'IE'), { recursive: true });
  await symlink(join(cache, 'IE'), join(cache, 'Content.IE5'), 'junction');
  await removeAgy(deps, 'agy-1', 'b@example.invalid');
  await assert.rejects(lstat(dir), /ENOENT/);
  assert.deepEqual((await readdir(join(user, '.gemini', 'antigravity-cli', 'conversations'))).sort(), ['c1.pb', 'c2.pb'], 'the conversations stay');
  assert.equal(await readFile(join(user, '.gemini', 'config', 'mcp_config.json'), 'utf8'), '{"mcpServers":{}}', 'and the setup');
  assert.equal(await readFile(process.env.FAKE_AGY_KEYRING!, 'utf8'), 'a@example.invalid');
}));

test('an AGY sign-in becomes a login only when it is a new account, or the same one again', () => withAgy(async ({ home, deps, browser }) => {
  const leftovers = async () => (await readdir(join(home, 'agy-logins')).catch(() => [] as string[])).filter((n) => n.startsWith('.'));
  await browser('a@example.invalid');
  await assert.rejects(enrollAgy(deps, quiet), /already your AGY Windows login/);
  await browser('cancel');
  await assert.rejects(enrollAgy(deps, quiet), /did not confirm a sign-in\. Nothing was added/);
  await assert.rejects(enrollAgy(deps, quiet, 'windows'), /Choose an account ID/);
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*']);
  assert.deepEqual(await leftovers(), []);

  await browser('b@example.invalid');
  await enrollAgy(deps, quiet);
  await browser('c@example.invalid');
  assert.equal(await enrollAgy(deps, quiet), 'agy-2');
  await assert.rejects(enrollAgy(deps, quiet, 'agy-1'), /different Google account than agy-1/);
  await browser('b@example.invalid');
  await assert.rejects(enrollAgy(deps, quiet, 'agy-2'), /different Google account than agy-2/);
  // Signed out (as AGY does to a file login): it stays listed and signs in again under its ID.
  await rm(join(agyLoginDir('agy-1', home), '.gemini', 'antigravity-cli', 'fake-token'));
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*', 'agy-1=- (sign-in required)', 'agy-2=c@example.invalid']);
  await assert.rejects(switchAgy(deps, 'agy-1'), /not signed in\. Selection unchanged: windows/);
  assert.equal(await enrollAgy(deps, quiet, 'agy-1'), 'agy-1');
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*', 'agy-1=b@example.invalid', 'agy-2=c@example.invalid']);
  assert.deepEqual(await leftovers(), []);
}));

test('the file login of AgentMux 0.8.0 is listed while AGY keeps it, and goes with a sign-out', () => withAgy(async ({ user, deps }) => {
  const token = join(user, '.gemini', 'antigravity-cli', 'fake-token');
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*']);
  await writeFile(token, 'd@example.invalid');
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*', 'file=d@example.invalid']);
  await switchAgy(deps, 'file');
  assert.equal(await selectedAgyLogin(), 'file');
  await rm(token);
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid', 'file=-* (sign-in required)'], 'selected, so still listed');
  await chooseAgyLogin('windows');
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*']);
  await writeFile(token, 'd@example.invalid');
  await removeAgy(deps, 'file', 'd@example.invalid');
  await assert.rejects(lstat(token), /ENOENT/);
  assert.deepEqual(await ids(deps), ['windows=a@example.invalid*']);
}));
