import assert from 'node:assert/strict';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { parseCatalog } from '../src/acp/catalog.js';
import { CATALOG_VERSION } from '../src/agent-upkeep.js';
import { registryPath, updateRegistry, type RegisteredAgent } from '../src/agents.js';
import { codexAccountDeps, codexRows, enrollCodex, removeCodex, runCodexAccounts, switchCodex, type CodexAccountDeps } from '../src/cli/codex-accounts.js';
import {
  codexBaseDir, codexLoginDir, codexLoginEnvironment, codexLoginIds, codexLoginsDir, createCodexSignInFolder, leaveCodexLogin,
  oldCodexLoginIds, retireCodexLogins, selectedCodexLogin,
} from '../src/codex-login.js';
import { profileKey } from '../src/discovery.js';
import { AgentManager } from '../src/manager.js';
import { usageKey } from '../src/provider-health.js';
import { loginProfile } from '../src/saved-login.js';
import { StateStore } from '../src/state.js';
import { traySnapshot } from '../src/tray-cli.js';
import { writeFakeCommand } from './helpers.js';

/** Codex 0.177 as far as AgentMux's accounts use it, signed in per home (CODEX_HOME):
 * - with the keyring store the sign-in is a file only that home's own path opens, otherwise auth.json;
 * - `codex login` drops the home's sign-in before the browser opens;
 * - a thread is found by the path it was started under, recorded in the database's home. */
const FAKE_CODEX = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2), home = process.env.CODEX_HOME;
if (args[0] === '--version') { console.log('codex-cli 0.177.4'); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: codex --json --sandbox resume app-server'); process.exit(0); }
const config = fs.existsSync(path.join(home, 'config.toml')) ? fs.readFileSync(path.join(home, 'config.toml'), 'utf8') : '';
const keyring = /^cli_auth_credentials_store = "keyring"$/m.test(config);
const loginFile = keyring ? path.join(home, 'secrets', 'codex_auth.age') : path.join(home, 'auth.json');
const saved = fs.existsSync(loginFile) ? JSON.parse(fs.readFileSync(loginFile, 'utf8')) : undefined;
const broken = saved && saved.home !== home, email = broken ? undefined : saved?.email;
const log = (entry) => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ home, args, ...entry }) + '\n');
if (args[0] === 'login' && args[1] === 'status') { console.error(broken ? 'Error checking login status: missing keyring passphrase' : email ? 'Logged in using ChatGPT' : 'Not logged in'); process.exit(email ? 0 : 1); }
if (args[0] === 'login') {
  log({}); fs.rmSync(loginFile, { force: true });
  const chosen = fs.readFileSync(process.env.FAKE_CODEX_BROWSER, 'utf8').trim();
  console.error('If your browser did not open, navigate to this URL to authenticate:\n\nhttps://example.invalid/oauth');
  if (chosen === 'cancel') process.exit(1);
  fs.mkdirSync(path.dirname(loginFile), { recursive: true }); fs.writeFileSync(loginFile, JSON.stringify({ email: chosen, home }));
  console.error('Successfully logged in'); process.exit(0);
}
if (args[0] === 'logout') { log({}); fs.rmSync(loginFile, { force: true }); process.exit(0); }
if (!args.includes('app-server')) process.exit(2);
const db = path.join(process.env.CODEX_SQLITE_HOME || home, 'fake-threads.json');
const threads = () => fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, 'utf8')) : {};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let turns = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (id === undefined) return;
  const reply = (result) => send({ id, result }), fail = (message) => send({ id, error: { code: -32600, message } });
  const opened = (thread) => {
    reply({ thread: { id: thread, turns: [] }, model: 'gpt-a', modelProvider: 'openai', cwd: p.cwd });
    send({ method: 'mcpServer/startupStatus/updated', params: { threadId: thread, name: 'agentmux', status: 'ready', error: null } });
  };
  if (method === 'initialize') return reply({ userAgent: 'fake' });
  if (method === 'account/read') return reply({ account: email ? { type: 'chatgpt', email, planType: 'plus' } : null, requiresOpenaiAuth: true });
  if (method === 'account/rateLimits/read') {
    const usedPercent = { 'a@example.invalid': 10, 'b@example.invalid': 20, 'c@example.invalid': 30 }[email];
    if (usedPercent === undefined) return fail('no limits');
    return reply({ rateLimits: { limitId: 'codex', primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
  }
  if (method === 'model/list') return reply({ data: [{ id: 'gpt-a', model: 'gpt-a', displayName: 'GPT-A', supportedReasoningEfforts: [] }], nextCursor: null });
  if (method === 'config/read') return reply({ config: {} });
  if (method === 'thread/start') {
    const thread = 'thread-' + (Object.keys(threads()).length + 1), file = path.join(home, 'sessions', thread + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '');
    fs.writeFileSync(db, JSON.stringify({ ...threads(), [thread]: file }));
    return opened(thread);
  }
  if (method === 'thread/resume') return fs.existsSync(threads()[p.threadId] ?? '') ? opened(p.threadId) : fail('no rollout found for thread id ' + p.threadId);
  if (method === 'turn/start') {
    log({ turn: p.input[0].text });
    const turn = { id: 'turn-' + (++turns), items: [], status: 'inProgress', error: null }, threadId = p.threadId, file = threads()[threadId];
    reply({ turn });
    fs.appendFileSync(file, email + '\n');
    send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: { type: 'agentMessage', id: 'm1', text: fs.readFileSync(file, 'utf8').trim().split('\n').join(','), phase: 'final_answer' } } });
    return send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  }
  fail('unknown method ' + method);
});`;

interface Fixture {
  root: string; base: string; home: string; store: StateStore; deps: CodexAccountDeps;
  browser: (email: string) => Promise<void>;
  calls: () => Promise<Array<{ home: string; args: string[]; turn?: string }>>;
}

async function withCodex(run: (f: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-codex-logins-'));
  const previous = { ...process.env };
  try {
    const bin = join(root, 'bin'), base = join(root, 'user', '.codex'), home = join(root, 'agentmux');
    for (const folder of [bin, join(base, 'sessions'), join(base, 'skills'), home, join(root, 'repo')]) await mkdir(folder, { recursive: true });
    await writeFakeCommand(bin, 'codex', FAKE_CODEX);
    for (const name of ['AGENTMUX_CODEX_PATH', 'AGENTMUX_CODEX_OWN', 'CODEX_SQLITE_HOME', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY']) delete process.env[name];
    Object.assign(process.env, {
      PATH: [bin, dirname(process.execPath), ...(process.env.SystemRoot ? [join(process.env.SystemRoot, 'System32')] : [])].join(delimiter),
      CODEX_HOME: base, AGENTMUX_HOME: home, AGENTMUX_STATE_PATH: join(home, 'state.json'),
      FAKE_CODEX_LOG: join(root, 'codex.log'), FAKE_CODEX_BROWSER: join(root, 'browser'),
    });
    await writeFile(join(base, 'auth.json'), JSON.stringify({ email: 'a@example.invalid', home: base }));
    await writeFile(join(base, 'config.toml'), 'model = "gpt-a"\r\ncli_auth_credentials_store = "file"\r\n\r\n[features]\r\nx = true\r\n');
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    await run({
      root, base, home, store, deps: codexAccountDeps(join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex')),
      browser: (email) => writeFile(process.env.FAKE_CODEX_BROWSER!, email),
      calls: async () => (await readFile(process.env.FAKE_CODEX_LOG!, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    });
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const quiet = { stdout: () => undefined, stderr: () => undefined, isStdinTTY: () => false } as never;
const isLink = (path: string) => lstatSync(path).isSymbolicLink();
const threadLinks = ['archived_sessions', 'generated_images', 'sessions'];

test('a Codex login is a home of its own that shares the threads, sandbox and setup, and never the sign-in', () => withCodex(async ({ base, home, deps, browser, root }) => {
  await writeFile(join(base, 'sessions', 'old.jsonl'), 'kept');
  await writeFile(join(base, 'AGENTS.md'), 'rules');
  await browser('b@example.invalid');
  assert.equal(await enrollCodex(deps, quiet), 'chatgpt-1');
  const dir = await codexLoginDir('chatgpt-1', home);
  assert.match(basename(dir), /^chatgpt-1\.[0-9a-f]{8}$/);
  for (const name of [...threadLinks, 'thread-writer-locks', '.sandbox', '.sandbox-bin', '.sandbox-secrets', 'skills']) {
    assert.ok(isLink(join(dir, name)), name + ' is linked');
  }
  assert.equal(await readFile(join(dir, 'sessions', 'old.jsonl'), 'utf8'), 'kept');
  assert.equal(await readFile(join(dir, 'AGENTS.md'), 'utf8'), 'rules');
  // Signed in with Codex's encrypted store, whatever the user's own config says; the rest is theirs.
  const config = await readFile(join(dir, 'config.toml'), 'utf8');
  assert.match(config, /^cli_auth_credentials_store = "keyring"\r?\n/);
  assert.doesNotMatch(config, /"file"/);
  assert.match(config, /model = "gpt-a"[\s\S]*\[features\]\r?\nx = true/);
  assert.ok(existsSync(join(dir, 'secrets', 'codex_auth.age')) && !existsSync(join(dir, 'auth.json')));
  assert.match(await readFile(join(base, 'auth.json'), 'utf8'), /a@example\.invalid/, 'the Codex app login is untouched');
  assert.match(await readFile(join(base, 'config.toml'), 'utf8'), /"file"/);
  assert.ok(!existsSync(join(base, 'rules')), "the user's setup folders are linked, not made");

  // Settings are copied at every use; what the user sets up later is linked then.
  process.env.OPENAI_API_KEY = 'must-not-reach-the-login';
  await rm(join(base, 'config.toml'));
  await writeFile(join(base, 'AGENTS.md'), 'new rules');
  await mkdir(join(base, 'rules'));
  const env = await codexLoginEnvironment('chatgpt-1', process.env, home);
  assert.equal(env.CODEX_HOME, dir);
  assert.equal(env.CODEX_SQLITE_HOME, base, 'one database, reached by one path');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.match(await readFile(join(dir, 'config.toml'), 'utf8'), /^cli_auth_credentials_store = "keyring"\s*$/);
  assert.equal(await readFile(join(dir, 'AGENTS.md'), 'utf8'), 'new rules');
  assert.ok(isLink(join(dir, 'rules')));
  const own = join(root, 'db');
  assert.equal((await codexLoginEnvironment('chatgpt-1', { ...process.env, CODEX_SQLITE_HOME: own }, home)).CODEX_SQLITE_HOME, own);

  // Turns starting together mend a missing link once, and none of them fails.
  await rm(join(dir, 'skills'));
  assert.ok((await Promise.all(Array.from({ length: 8 }, () => codexLoginEnvironment('chatgpt-1', process.env, home)))).every((e) => e.CODEX_HOME === dir));
  assert.ok(isLink(join(dir, 'skills')));

  // AgentMux started by that worker goes back to the user's own home, and never works from the login's.
  assert.throws(() => codexBaseDir(env, home), /account folder/);
  const inner: NodeJS.ProcessEnv = { ...env };
  leaveCodexLogin(inner);
  assert.deepEqual([inner.CODEX_HOME, inner.CODEX_SQLITE_HOME, inner.AGENTMUX_CODEX_OWN], [base, undefined, undefined]);
  const unset: NodeJS.ProcessEnv = { CODEX_HOME: dir, AGENTMUX_CODEX_OWN: '{}' };
  leaveCodexLogin(unset);
  assert.deepEqual(Object.keys(unset), [], 'a home that was not set is not set again');

  // A conversation folder that is not the shared one is never used.
  await rm(join(dir, 'sessions'));
  await mkdir(join(dir, 'sessions'));
  await writeFile(join(dir, 'sessions', 'own.jsonl'), 'x');
  await assert.rejects(codexLoginEnvironment('chatgpt-1', process.env, home), /sessions/);
}));

test("Codex accounts sign in once each, a login that works is never lost, and the list reads every account's usage", () => withCodex(async ({ base, home, deps, store, browser, calls }) => {
  const out: string[] = [];
  const io = { ...quiet as object, stdout: (s: string) => out.push(s) } as never;
  const folders = async () => (await readdir(codexLoginsDir(home))).filter((n) => !n.endsWith('.lock')).sort();
  await browser('b@example.invalid');
  await enrollCodex(deps, io);
  await browser('c@example.invalid');
  assert.equal(await enrollCodex(deps, io, 'team'), 'team');
  assert.match(out.join(''), /https:\/\/example\.invalid\/oauth[\s\S]*Codex app login unchanged/);
  assert.ok((await calls()).every((c) => dirname(c.home) === codexLoginsDir(home)), "codex login never runs in the Codex app's home");

  // The same account twice, or no sign-in: nothing stays, and the sign-in ends.
  const two = await folders();
  await browser('a@example.invalid');
  await assert.rejects(enrollCodex(deps, quiet), /already your Codex app login\. Nothing was added/);
  await browser('b@example.invalid');
  await assert.rejects(enrollCodex(deps, quiet, 'again'), /already account chatgpt-1/);
  await browser('cancel');
  await assert.rejects(enrollCodex(deps, quiet), /did not confirm a ChatGPT sign-in\. Nothing was added/);
  await assert.rejects(enrollCodex(deps, quiet, 'default'), /Choose an account ID/);
  assert.deepEqual(await folders(), two);
  assert.equal((await calls()).filter((c) => c.args[0] === 'logout').length, 3);

  const rows = await codexRows(deps, true);
  assert.deepEqual(rows.map((r) => [r.id, r.email, r.selected, r.status, r.usage?.windows[0].usedPercent]), [
    ['default', 'a@example.invalid', true, 'ready', 10], ['chatgpt-1', 'b@example.invalid', false, 'ready', 20], ['team', 'c@example.invalid', false, 'ready', 30]]);
  assert.doesNotMatch(JSON.stringify(await store.usage()) + await readFile(store.path, 'utf8'), /example\.invalid/, 'no login is stored');

  // Signing in again with another account, or not at all, leaves the login as it was.
  const team = async () => (await codexRows(deps)).find((r) => r.id === 'team')!;
  const before = await codexLoginDir('team', home);
  await browser('d@example.invalid');
  await assert.rejects(enrollCodex(deps, quiet, 'team'), /different ChatGPT account than team\. Account team was not changed/);
  await browser('cancel');
  await assert.rejects(enrollCodex(deps, quiet, 'team'), /Account team was not changed/);
  assert.equal(await codexLoginDir('team', home), before);
  assert.equal((await team()).status, 'ready');
  // Signed out, its account is still known.
  await rm(join(before, 'secrets'), { recursive: true });
  assert.equal((await team()).status, 'sign-in required');
  await assert.rejects(switchCodex(deps, 'team'), /not signed in\. Selection unchanged: default/);
  await browser('d@example.invalid');
  await assert.rejects(enrollCodex(deps, quiet, 'team'), /different ChatGPT account/);
  await browser('c@example.invalid');
  await assert.rejects(enrollCodex({ ...deps, assertIdle: async () => { throw new Error('1 AgentMux Codex turn(s) running.'); } }, quiet, 'team'), /turn\(s\) running/);
  await enrollCodex(deps, quiet, 'team');
  const after = await codexLoginDir('team', home);
  assert.notEqual(after, before, 'a folder of its own: Codex opens a sign-in only under the path it was made at');
  assert.equal((await team()).email, 'c@example.invalid');
  assert.deepEqual((await readdir(before)).sort(), threadLinks, 'the old folder keeps only its links to the threads');

  assert.deepEqual(await switchCodex(deps, 'team'), { changed: true, id: 'team' });
  assert.deepEqual(await switchCodex(deps, 'team'), { changed: false, id: 'team' });
  assert.equal(await selectedCodexLogin(home), 'team');
  await assert.rejects(switchCodex(deps, 'nobody'), /Select one account by ID/);
  await assert.rejects(removeCodex(deps, 'team'), /Select another account/);
  await assert.rejects(removeCodex(deps, 'default'), /does not remove the Codex app login/);
  // Back to the Codex app login works even when it cannot be confirmed.
  await rename(join(base, 'auth.json'), join(base, 'moved'));
  assert.deepEqual(await switchCodex(deps, 'default'), { changed: true, id: 'default' });
  await rename(join(base, 'moved'), join(base, 'auth.json'));
  await assert.rejects(removeCodex(deps, 'team', 'b@example.invalid'), /changed/);
  await runCodexAccounts('remove', ['codex', 'team', 'c@example.invalid'], true, io, deps);
  assert.match(out.at(-1)!, /^\{"removed":"team"\}\n$/);
  assert.deepEqual(await codexLoginIds(home), ['chatgpt-1']);
  assert.match(await readFile(join(base, 'auth.json'), 'utf8'), /a@example\.invalid/);
}));

test('an account signed in with AgentMux 0.8.0 is listed until it signs in again or is removed', () => withCodex(async ({ home, deps, browser }) => {
  const dir = codexLoginsDir(home);
  await mkdir(dir);
  for (const name of ['main.json', 'other.json', 'host-id']) await writeFile(join(dir, name), 'made up');
  assert.deepEqual((await codexRows(deps, true)).map((r) => [r.id, r.status]), [['default', 'ready'], ['main', 'sign-in required'], ['other', 'sign-in required']]);
  await assert.rejects(switchCodex(deps, 'main'), /main is not signed in/);
  await browser('b@example.invalid');
  await enrollCodex(deps, quiet, 'main');
  assert.deepEqual([await codexLoginIds(home), await oldCodexLoginIds(home), existsSync(join(dir, 'main.json'))], [['main'], ['other'], false]);
  await removeCodex(deps, 'other');
  assert.deepEqual((await readdir(dir)).filter((n) => !n.endsWith('.lock')).map((n) => n.split('.')[0]), ['main'], 'and what they shared goes with the last');
}));

test('sign-ins cut short and replaced logins are cleaned up; the links to the threads stay', () => withCodex(async ({ base, home, deps, browser }) => {
  await browser('b@example.invalid');
  await enrollCodex(deps, quiet);
  // Stopped during a sign-in: it is not a login, and goes with the next one.
  const cut = await createCodexSignInFolder('chatgpt-2', process.env, home);
  await writeFile(join(cut.dir, '.agentmux-account'), '{}');
  assert.deepEqual(await codexLoginIds(home), ['chatgpt-1']);
  await browser('c@example.invalid');
  assert.equal(await enrollCodex(deps, quiet), 'chatgpt-2');
  assert.ok(!existsSync(cut.dir));

  await writeFile(join(base, 'sessions', 'thread.jsonl'), 'kept');
  const dirs = [await codexLoginDir('chatgpt-1', home), await codexLoginDir('chatgpt-2', home)];
  for (const name of ['old.json', 'host-id']) await writeFile(join(codexLoginsDir(home), name), 'made up');
  assert.equal(await retireCodexLogins(home), true);
  assert.deepEqual((await readdir(codexLoginsDir(home))).sort(), dirs.map((dir) => basename(dir)).sort(), 'no sign-in of any kind stays');
  for (const dir of dirs) {
    assert.deepEqual((await readdir(dir)).sort(), threadLinks);
    assert.equal(await readFile(join(dir, 'sessions', 'thread.jsonl'), 'utf8'), 'kept');
  }
  assert.deepEqual(await codexLoginIds(home), []);
  assert.ok(existsSync(join(base, 'skills')) && existsSync(join(base, 'thread-writer-locks')), "the user's own folders stay");
}));

const windowsOnly = { skip: process.platform !== 'win32' && 'Codex accounts are selected on Windows only' };

test('a Codex worker continues its thread under every login, also one whose account was removed', windowsOnly, () => withCodex(async ({ base, home, store, deps, browser, calls, root }) => {
  await browser('b@example.invalid');
  await enrollCodex(deps, quiet);
  await browser('c@example.invalid');
  await enrollCodex(deps, quiet);
  const dirs = { b: await codexLoginDir('chatgpt-1', home), c: await codexLoginDir('chatgpt-2', home) };
  const now = new Date().toISOString();
  await updateRegistry(registryPath(store.path), (registry) => {
    registry.agents.codex = { id: 'codex', kind: 'codex', enabled: true, defaults: { model: 'gpt-a' }, catalogVersion: CATALOG_VERSION, registeredAt: now, updatedAt: now,
      catalog: parseCatalog({ configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'gpt-a', options: [{ value: 'gpt-a', name: 'GPT-A' }] }] }) } as RegisteredAgent;
  });
  let manager = await AgentManager.create(store);
  try {
    const wait = async (id: string) => (await manager.wait([id], 30_000)).jobs[0];
    const { agent, job } = await manager.spawn({ provider: 'codex', prompt: 'one', cwd: join(root, 'repo'), access: 'read-only', workspace: 'shared' });
    const one = await wait(job.id);
    assert.equal(one.response, 'a@example.invalid', one.error);
    const next = async (id: string, prompt: string) => {
      await switchCodex(deps, id);
      const done = await wait((await manager.send(agent.id, prompt)).id);
      assert.equal(done.status, 'succeeded', done.error);
      assert.equal(done.nativeSessionId, one.nativeSessionId, 'the same thread');
      return done.response;
    };
    assert.equal(await next('chatgpt-1', 'two'), 'a@example.invalid,b@example.invalid');
    assert.equal(await next('chatgpt-2', 'three'), 'a@example.invalid,b@example.invalid,c@example.invalid');
    assert.match((await next('default', 'four'))!, /c@example\.invalid,a@example\.invalid$/);
    const turns = (await calls()).filter((c) => c.turn);
    assert.deepEqual(turns.map((c) => c.home), [base, dirs.b, dirs.c, base]);
    // Upkeep of the shared conversation files stays with the Codex app login's Codex.
    assert.deepEqual(turns.map((c) => c.args.includes('features.local_thread_store_compression=false')), [false, true, true, false]);
    // In a trusted user folder, Codex would otherwise take the sign-in store from ~/.codex/config.toml.
    for (const c of await calls()) assert.equal(c.args.includes('cli_auth_credentials_store=keyring'), c.home !== base, c.args.join(' '));

    // A thread started under an added login outlives that login.
    await switchCodex(deps, 'chatgpt-1');
    const added = await manager.spawn({ provider: 'codex', prompt: 'five', cwd: join(root, 'repo'), access: 'read-only', workspace: 'shared' });
    const five = await wait(added.job.id);
    assert.equal(five.response, 'b@example.invalid', five.error);
    await switchCodex(deps, 'chatgpt-2');
    await removeCodex(deps, 'chatgpt-1');
    const six = await wait((await manager.send(added.agent.id, 'six')).id);
    assert.equal(six.response, 'b@example.invalid,c@example.invalid', six.error);
    assert.equal(six.nativeSessionId, five.nativeSessionId);

    // A signed-out account blocks only its own turns, and nothing points to the Codex app's sign-in.
    // A new manager has not seen the login working, as after a restart of AgentMux.
    await manager.shutdown();
    await rm(join(dirs.c, 'secrets'), { recursive: true });
    manager = await AgentManager.create(store);
    const blocked = await wait((await manager.send(added.agent.id, 'seven')).id);
    assert.equal(blocked.failure?.code, 'AUTH_REQUIRED', blocked.error);
    assert.match(blocked.error ?? '', /Codex account chatgpt-2 is signed out/);
    assert.match(blocked.failure?.action ?? '', /accounts enroll codex chatgpt-2.*accounts switch codex default/);
    assert.doesNotMatch(blocked.failure?.action ?? '', /codex login/);
    assert.equal(await selectedCodexLogin(home), 'chatgpt-2', 'the selection is never changed automatically');
    await switchCodex(deps, 'default');
    const retried = await wait((await manager.recover({ jobId: blocked.id, mode: 'retry' })).job.id);
    assert.equal(retried.status, 'succeeded', retried.error);
    assert.match(retried.response!, /a@example\.invalid$/);
  } finally {
    for (const a of await manager.list().catch(() => [])) await manager.kill(a.id).catch(() => undefined);
    await manager.shutdown();
  }
}));

test('the tray shows the usage of the Codex login the workers use', windowsOnly, () => withCodex(async ({ store, deps, browser }) => {
  await browser('b@example.invalid');
  await enrollCodex(deps, quiet);
  const codex = async (usage: boolean) => {
    const p = (await traySnapshot({ usage, startUpdateCheck() {}, startAgentUpdateCheck() {} })).providers.find((x) => x.provider === 'codex')!;
    return { login: p.login.id, own: p.login.own, email: p.login.email, used: p.usage.windows[0]?.usedPercent ?? null };
  };
  assert.deepEqual(await codex(true), { login: 'default', own: true, email: 'a@example.invalid', used: 10 });
  await switchCodex(deps, 'chatgpt-1');
  assert.equal((await codex(false)).used, null, 'nothing is known of it yet');
  assert.deepEqual(await codex(true), { login: 'chatgpt-1', own: false, email: 'b@example.invalid', used: 20 });
  assert.equal((await store.usage())[usageKey('codex', loginProfile(profileKey('codex'), 'chatgpt-1'))]?.windows[0].usedPercent, 20);
  // Another account that gets the ID of a removed one starts without its usage; the list fills it in.
  await switchCodex(deps, 'default');
  await removeCodex(deps, 'chatgpt-1');
  await browser('c@example.invalid');
  assert.equal(await enrollCodex(deps, quiet), 'chatgpt-1');
  await switchCodex(deps, 'chatgpt-1');
  assert.equal((await codex(false)).used, null);
  await codexRows(deps, true);
  assert.equal((await codex(false)).used, 30);
}));
