import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { DEFAULT_ACCOUNT, nativeDefaultUsageScope, selectAccount } from '../src/accounts.js';
import { claudeAccountDeps, claudeRows, enrollClaude, removeClaude, switchClaude } from '../src/cli/claude-accounts.js';
import { claudeBaseDir, claudeLoginDir, claudeLoginEnvironment, createClaudeLogin, removeClaudeLogin, selectedClaudeLogin } from '../src/claude-login.js';
import { profileKey } from '../src/discovery.js';
import { AgentManager } from '../src/manager.js';
import { usageKey } from '../src/provider-health.js';
import { loginProfile } from '../src/saved-login.js';
import { StateStore } from '../src/state.js';
import { traySnapshot } from '../src/tray-cli.js';
import { writeFakeCommand } from './helpers.js';

const RESET = Math.floor(Date.now() / 1000) + 3600;

// Claude Code as far as AgentMux uses it, signed in per config folder (CLAUDE_CONFIG_DIR).
const FAKE_CLAUDE = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2), dir = process.env.CLAUDE_CONFIG_DIR;",
  "if (args[0] === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }",
  "if (args.includes('--help')) { console.log('Usage: --print --output-format --permission-mode --resume' + (process.env.FAKE_CLAUDE_OLD ? '' : ' --allow-account-switch')); process.exit(0); }",
  "const loginFile = path.join(dir, 'fake-login'), email = fs.existsSync(loginFile) ? fs.readFileSync(loginFile, 'utf8').trim() : undefined;",
  "fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ dir, args }) + '\\n');",
  "if (args[0] === 'auth' && args[1] === 'status') {",
  "  console.log(JSON.stringify(email ? { loggedIn: true, authMethod: 'claude.ai', email, orgId: 'org-1', subscriptionType: 'max', loginExpiresAt: '2099-01-01T00:00:00Z',",
  "    ...(process.env.FAKE_CLAUDE_KEY ? { apiKeySource: 'apiKeyHelper' } : {}) } : { loggedIn: false }));",
  '  process.exit(email ? 0 : 1);',
  '}',
  "if (args[0] === 'auth' && args[1] === 'login') {",
  "  const chosen = fs.readFileSync(process.env.FAKE_CLAUDE_BROWSER, 'utf8').trim();",
  "  console.log('If the browser didn\\'t open, visit: https://example.invalid/oauth');",
  "  if (chosen === 'cancel') process.exit(1);",
  // As Claude Code does: its input closing ends the sign-in before the browser returns it.
  "  process.stdin.on('end', () => { console.log('Paste code here if prompted > '); process.exit(1); }); process.stdin.resume();",
  "  setTimeout(() => { fs.writeFileSync(loginFile, chosen); console.log('Login successful.'); process.exit(0); }, 300);",
  '  return;',
  '}',
  "if (args[0] === 'auth' && args[1] === 'logout') { fs.rmSync(loginFile, { force: true }); process.exit(0); }",
  "const percent = { 'a@example.invalid': 10, 'b@example.invalid': 20, 'c@example.invalid': 30 }[email] ?? 99;",
  "if (args.includes('--input-format')) {", // Claude Code's usage query
  "  let buffer = ''; process.stdin.on('data', (d) => { buffer += d; let i; while ((i = buffer.indexOf('\\n')) >= 0) {",
  "    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); if (m.type !== 'control_request') continue;",
  "    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { rate_limits_available: true,",
  "      rate_limits: { limits: [{ kind: 'session', percent, resets_at: new Date(Date.now() + 3600000).toISOString(), scope: null }] } } } }));",
  "  } }); process.stdin.on('end', () => process.exit(0));",
  '} else {', // a worker turn: its conversation is a file under projects/, as in Claude Code
  "  fs.readFileSync(0, 'utf8');",
  "  if (!email) { console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }",
  "  const i = args.indexOf('--resume'), id = i < 0 ? 'session-1' : args[i + 1], file = path.join(dir, 'projects', 'repo', id + '.jsonl');",
  "  if (i >= 0 && !fs.existsSync(file)) { console.error('No conversation found with session ID: ' + id); process.exit(1); }",
  // Since 2.1.341: a session another account started is not continued unless told to. Older ones do not know the option.
  "  const allowed = args.includes('--allow-account-switch');",
  "  if (process.env.FAKE_CLAUDE_OLD) { if (allowed) { console.error('error: unknown option --allow-account-switch'); process.exit(1); } }",
  "  else if (i >= 0 && !allowed && fs.readFileSync(file, 'utf8').split('\\n')[0] !== email) { console.error('This session was started with another account.'); process.exit(1); }",
  "  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, email + '\\n');",
  "  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));",
  "  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: percent / 100, resetsAt: " + RESET + ' } }));',
  "  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: fs.readFileSync(file, 'utf8').trim().split('\\n').join(',') }));",
  '}',
].join('\n');

async function withLogins(run: (f: {
  root: string; base: string; home: string; store: StateStore; browser: (email: string) => Promise<void>;
  calls: () => Promise<Array<{ dir: string; args: string[] }>>; executable: string;
}) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-claude-logins-'));
  const previous = { ...process.env };
  try {
    const bin = join(root, 'bin'), base = join(root, 'user', '.claude'), home = join(root, 'agentmux');
    for (const folder of [bin, base, home, join(root, 'repo')]) await mkdir(folder, { recursive: true });
    await writeFakeCommand(bin, 'claude', FAKE_CLAUDE);
    for (const name of ['AGENTMUX_CLAUDE_PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']) delete process.env[name];
    Object.assign(process.env, {
      PATH: bin + delimiter + dirname(process.execPath), CLAUDE_CONFIG_DIR: base, AGENTMUX_HOME: home,
      AGENTMUX_STATE_PATH: join(home, 'state.json'), FAKE_CLAUDE_LOG: join(root, 'claude.log'), FAKE_CLAUDE_BROWSER: join(root, 'browser'),
    });
    await writeFile(join(base, 'fake-login'), 'a@example.invalid');
    await writeFile(join(base, 'settings.json'), '{"model":"opus"}');
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    const executable = process.platform === 'win32' ? join(bin, 'claude.cmd') : join(bin, 'claude');
    await run({
      root, base, home, store, executable,
      browser: (email) => writeFile(process.env.FAKE_CLAUDE_BROWSER!, email),
      calls: async () => (await readFile(process.env.FAKE_CLAUDE_LOG!, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    });
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

const quiet = { stdout: () => undefined, stderr: () => undefined, isStdinTTY: () => false } as never;

test('a Claude login folder shares the conversations and setup of the Claude Code login, and removing it keeps them', () => withLogins(async ({ base, home }) => {
  await mkdir(join(base, 'projects', 'repo'), { recursive: true });
  await writeFile(join(base, 'projects', 'repo', 'old.jsonl'), 'kept');
  const dir = await createClaudeLogin('work', process.env, home);
  assert.equal(dir, claudeLoginDir('work', home));
  assert.ok((await lstat(join(dir, 'projects'))).isSymbolicLink(), 'a folder link, not a copy');
  assert.equal(await readFile(join(dir, 'projects', 'repo', 'old.jsonl'), 'utf8'), 'kept');
  await writeFile(join(dir, 'projects', 'repo', 'new.jsonl'), 'written in the login');
  assert.equal(await readFile(join(base, 'projects', 'repo', 'new.jsonl'), 'utf8'), 'written in the login');
  assert.equal(await readFile(join(dir, 'settings.json'), 'utf8'), '{"model":"opus"}');

  process.env.ANTHROPIC_API_KEY = 'must-not-reach-the-login';
  process.env.CLAUDE_CODE_USER_EMAIL = 'desktop@example.invalid'; // as the Claude desktop app sets it
  await writeFile(join(base, 'settings.json'), '{"model":"sonnet"}');
  await rm(join(base, 'skills'), { recursive: true });
  const env = await claudeLoginEnvironment('work', process.env, home);
  assert.equal(env.CLAUDE_CONFIG_DIR, dir);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_USER_EMAIL, undefined);
  assert.equal(await readFile(join(dir, 'settings.json'), 'utf8'), '{"model":"sonnet"}', 'settings are copied at every use');
  assert.ok((await lstat(join(base, 'skills'))).isDirectory(), 'a shared folder that went is made again');

  await rm(join(base, 'settings.json'));
  await claudeLoginEnvironment('work', process.env, home);
  await assert.rejects(lstat(join(dir, 'settings.json')), 'no settings there, none here');

  // Turns starting together mend a missing link once, and none of them fails.
  await rm(join(dir, 'rules'));
  const envs = await Promise.all(Array.from({ length: 8 }, () => claudeLoginEnvironment('work', process.env, home)));
  assert.ok(envs.every((e) => e.CLAUDE_CONFIG_DIR === dir));
  assert.ok((await lstat(join(dir, 'rules'))).isSymbolicLink());
  // Run inside a turn under this login, the shared folders still lead to the Claude Code login.
  assert.equal(await claudeBaseDir({ CLAUDE_CONFIG_DIR: dir }, home), base);
  const nested = await claudeLoginEnvironment('work', { ...process.env, CLAUDE_CONFIG_DIR: dir }, home);
  assert.equal(nested.CLAUDE_CONFIG_DIR, dir);
  assert.equal(await readFile(join(dir, 'projects', 'repo', 'old.jsonl'), 'utf8'), 'kept');

  await removeClaudeLogin('work', home);
  await assert.rejects(lstat(dir));
  assert.deepEqual((await readdir(join(base, 'projects', 'repo'))).sort(), ['new.jsonl', 'old.jsonl']);
}));

test('a login folder whose conversations are not the shared ones is not used', () => withLogins(async ({ home }) => {
  const dir = await createClaudeLogin('work', process.env, home);
  await rm(join(dir, 'projects'));
  await mkdir(join(dir, 'projects', 'repo'), { recursive: true });
  await writeFile(join(dir, 'projects', 'repo', 'own.jsonl'), 'x');
  await assert.rejects(claudeLoginEnvironment('work', process.env, home), /sessions would not continue/);
  assert.throws(() => claudeLoginDir('default', home), /Invalid/);
  assert.throws(() => claudeLoginDir('../x', home), /Invalid/);
}));

test('Claude accounts sign in once each, and the list reads every account\'s current usage at once', () => withLogins(async ({ base, home, store, browser, calls, executable }) => {
  const deps = { ...claudeAccountDeps(executable), store, home, env: process.env };
  const out: string[] = [];
  const io = { ...quiet as object, stdout: (s: string) => out.push(s) } as never;
  await browser('b@example.invalid');
  assert.equal(await enrollClaude(deps, io), 'claude-1');
  await browser('c@example.invalid');
  assert.equal(await enrollClaude(deps, io, 'team', 'c@example.invalid'), 'team');
  const signIns = (await calls()).filter((c) => c.args[0] === 'auth' && c.args[1] === 'login');
  // Each in a folder of its own, which then becomes the login.
  assert.deepEqual(signIns.map((c) => c.args.slice(2)), [['--claudeai'], ['--claudeai', '--email', 'c@example.invalid']]);
  assert.ok(signIns.every((c) => dirname(c.dir) === join(home, 'claude-logins') && /^\.signin-/.test(c.dir.slice(dirname(c.dir).length + 1))));
  assert.equal(await readFile(join(claudeLoginDir('team', home), 'fake-login'), 'utf8'), 'c@example.invalid');
  assert.match(out.join(''), /Claude Code login unchanged/);
  assert.equal(await readFile(join(base, 'fake-login'), 'utf8'), 'a@example.invalid');

  // The same account twice is refused, and its folder does not stay.
  await browser('a@example.invalid');
  await assert.rejects(enrollClaude(deps, quiet), /already your Claude Code login/);
  await browser('cancel');
  await assert.rejects(enrollClaude(deps, quiet), /Nothing was added/);
  assert.deepEqual((await readdir(join(home, 'claude-logins'))).sort(), ['claude-1', 'team']);

  const rows = await claudeRows(deps, true);
  assert.deepEqual(rows.map((r) => [r.id, r.email, r.selected, r.status, r.usage?.windows[0].usedPercent]), [
    ['default', 'a@example.invalid', true, 'ready', 10], ['claude-1', 'b@example.invalid', false, 'ready', 20], ['team', 'c@example.invalid', false, 'ready', 30]]);
  assert.equal(rows[1].loginExpiresAt, '2099-01-01T00:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(await store.usage()), /example\.invalid/, 'no login is stored');

  // Signed out: shown, with what was last read, and not selectable.
  await rm(join(claudeLoginDir('team', home), 'fake-login'));
  const out2 = (await claudeRows(deps, true))[2];
  assert.deepEqual([out2.status, out2.usage], ['sign-in required', undefined]);
  await assert.rejects(switchClaude(deps, 'team'), /not signed in.*Selection unchanged: default/);
  // Signed in again with another account, even while signed out: that sign-in is not kept.
  await browser('b@example.invalid');
  await assert.rejects(enrollClaude(deps, quiet, 'team'), /different Claude account than team\. Account team was not changed/);
  await browser('c@example.invalid');
  assert.equal(await enrollClaude(deps, quiet, 'team'), 'team');
  await browser('b@example.invalid');
  await assert.rejects(enrollClaude(deps, quiet, 'team'), /different Claude account/);
  assert.deepEqual((({ email, status }) => ({ email, status }))((await claudeRows(deps))[2]), { email: 'c@example.invalid', status: 'ready' },
    'a login that still works stays as it was');
  const signedOut = (await calls()).filter((c) => c.args[1] === 'logout').map((c) => c.dir);
  assert.ok(signedOut.length >= 3 && signedOut.every((d) => /[\\/]\.signin-/.test(d)), 'only sign-ins that were not kept are signed out');

  assert.deepEqual(await switchClaude(deps, 'claude-1'), { changed: true, id: 'claude-1' });
  assert.equal(await selectedClaudeLogin(home), 'claude-1');
  // Back to the Claude Code login works even when it cannot be confirmed.
  await rm(join(base, 'fake-login'));
  assert.deepEqual(await switchClaude(deps, 'default'), { changed: true, id: 'default' });
  await writeFile(join(base, 'fake-login'), 'a@example.invalid');
  await switchClaude(deps, 'claude-1');
  await assert.rejects(removeClaude(deps, 'claude-1'), /Select another account/);
  await assert.rejects(removeClaude(deps, 'default'), /does not remove the Claude Code login/);
  await removeClaude(deps, 'team');
  assert.deepEqual(await readdir(join(home, 'claude-logins')), ['claude-1']);
  assert.ok((await lstat(join(base, 'projects'))).isDirectory(), 'the shared conversations stay');
}));

test('the tray shows the usage of the login the workers use, not the Claude Code login\'s', () => withLogins(async ({ base, home, store, browser, executable }) => {
  const deps = { ...claudeAccountDeps(executable), store, home, env: process.env };
  const claude = async (usage: boolean) => {
    const p = (await traySnapshot({ usage, startUpdateCheck() {}, startAgentUpdateCheck() {} })).providers.find((x) => x.provider === 'claude')!;
    return { login: p.login.id, own: p.login.own, email: p.login.email, used: p.usage.windows[0]?.usedPercent ?? null, required: p.loginRequired };
  };
  // The email starts Claude Code, so it is read with usage only (and only where accounts can be managed).
  const email = (address: string) => process.platform === 'win32' ? address : null;
  await browser('b@example.invalid');
  await enrollClaude(deps, quiet);
  assert.deepEqual(await claude(true), { login: 'default', own: true, email: email('a@example.invalid'), used: 10, required: false });
  await switchClaude(deps, 'claude-1');
  assert.deepEqual(await claude(false), { login: 'claude-1', own: false, email: null, used: null, required: false }, 'nothing is known of it yet');
  assert.deepEqual(await claude(true), { login: 'claude-1', own: false, email: email('b@example.invalid'), used: 20, required: false });
  assert.equal((await claude(false)).used, 20, 'kept for the next snapshot');
  // Workers on claude-1 do not need the Claude Code login; going back to it, they do.
  await rm(join(base, 'fake-login'));
  assert.equal((await claude(true)).required, false);
  const available = async () => (await traySnapshot({ startUpdateCheck() {}, startAgentUpdateCheck() {} })).providers.find((x) => x.provider === 'claude')!.available;
  assert.equal(await available(), true);
  await switchClaude(deps, 'default');
  const own = await claude(false);
  assert.deepEqual([own.login, own.used, own.required], ['default', 10, true]);
  assert.equal(await available(), false);
  await writeFile(join(base, 'fake-login'), 'a@example.invalid');

  // Another account that gets the ID of a removed one starts without its usage.
  await removeClaude(deps, 'claude-1');
  await browser('c@example.invalid');
  assert.equal(await enrollClaude(deps, quiet), 'claude-1');
  await switchClaude(deps, 'claude-1');
  assert.equal((await claude(false)).used, null);
  // What the list reads is what the next snapshot shows.
  await claudeRows(deps, true);
  assert.equal((await claude(false)).used, 30);
}));

test('a Claude worker continues its session under the account switched to, and that account keeps its own limits', () => withLogins(async ({ base, home, store, browser, calls, executable, root }) => {
  const deps = { ...claudeAccountDeps(executable), store, home, env: process.env };
  await browser('b@example.invalid');
  await enrollClaude(deps, quiet);
  const manager = await AgentManager.create(store, undefined);
  try {
    const wait = async (id: string) => (await manager.wait([id], 20_000)).jobs[0];
    const first = await manager.spawn({ provider: 'claude', cwd: join(root, 'repo'), prompt: 'one', access: 'read-only', workspace: 'shared' });
    const one = await wait(first.job.id);
    assert.equal(one.status, 'succeeded', one.error);
    assert.equal(one.response, 'a@example.invalid');

    await switchClaude(deps, 'claude-1');
    const two = await wait((await manager.send(first.agent.id, 'two')).id);
    assert.equal(two.status, 'succeeded', two.error);
    assert.equal(two.nativeSessionId, one.nativeSessionId);
    assert.equal(two.response, 'a@example.invalid,b@example.invalid', 'the same conversation, continued by the other account');
    const turns = (await calls()).filter((c) => c.args.includes('-p') && !c.args.includes('--input-format'));
    assert.deepEqual(turns.map((c) => c.dir), [base, claudeLoginDir('claude-1', home)]);

    // The login's limit is its own: the Claude Code login's entry keeps its own percentage.
    const profile = selectAccount(await store.load(), 'claude', DEFAULT_ACCOUNT);
    const scope = async (env: NodeJS.ProcessEnv) => (await nativeDefaultUsageScope(store, profile, executable, process.env, env)).scope!;
    const usage = await store.usage();
    assert.equal(usage[usageKey('claude', await scope(process.env))]?.windows[0].usedPercent, 10);
    assert.equal(usage[usageKey('claude', await scope(await claudeLoginEnvironment('claude-1', process.env, home)))]?.windows[0].usedPercent, 20);
    assert.equal(usage[usageKey('claude')]?.windows[0].usedPercent, 10);
    assert.equal(usage[usageKey('claude', loginProfile(profileKey('claude'), 'claude-1'))]?.windows[0].usedPercent, 20, 'what the tray shows for it');

    // A signed-out account blocks only its own turns, with what to do.
    await rm(join(claudeLoginDir('claude-1', home), 'fake-login'));
    const three = await wait((await manager.send(first.agent.id, 'three')).id);
    assert.equal(three.status, 'blocked');
    assert.match(three.error ?? '', /claude-1 is signed out/);
    assert.match(three.failure?.action ?? '', /accounts enroll claude claude-1.*accounts switch claude default/, 'never the Claude Code login\'s own sign-in');
    await switchClaude(deps, 'default');
    const four = await wait((await manager.recover({ jobId: three.id, mode: 'retry' })).job.id);
    assert.equal(four.status, 'succeeded', four.error);
    assert.equal(four.nativeSessionId, one.nativeSessionId);
  } finally {
    await manager.shutdown();
  }
}));

test('a Claude worker goes on after every account change, and only an account chosen in AgentMux may continue another one\'s session', () => withLogins(async ({ home, store, browser, calls, executable, root }) => {
  const deps = { ...claudeAccountDeps(executable), store, home, env: process.env };
  await browser('b@example.invalid');
  await enrollClaude(deps, quiet);
  const turns = async () => (await calls()).filter((c) => c.args.includes('-p') && !c.args.includes('--input-format'))
    .map((c) => c.args.includes('--allow-account-switch'));
  const manager = await AgentManager.create(store, undefined);
  try {
    const wait = async (id: string) => (await manager.wait([id], 20_000)).jobs[0];
    const first = await manager.spawn({ provider: 'claude', cwd: join(root, 'repo'), prompt: 'one', access: 'read-only', workspace: 'shared' });
    assert.equal((await wait(first.job.id)).status, 'succeeded');
    const send = async (prompt: string) => {
      const job = await wait((await manager.send(first.agent.id, prompt)).id);
      assert.equal(job.status, 'succeeded', job.error);
      return job;
    };
    await send('two');
    assert.deepEqual(await turns(), [false, false], 'no account was ever chosen');
    await switchClaude(deps, 'claude-1');
    await send('three');
    await switchClaude(deps, 'default');
    const back = await send('four');
    assert.deepEqual(await turns(), [false, false, true, true]);
    assert.equal(back.response, ['a', 'a', 'b', 'a'].map((x) => x + '@example.invalid').join(','), 'one conversation throughout');

    // With an API key in the settings, a turn may be billed to it: Claude Code's own check stays on.
    process.env.FAKE_CLAUDE_KEY = '1';
    await switchClaude(deps, 'claude-1');
    assert.equal((await wait((await manager.send(first.agent.id, 'five')).id)).status, 'failed');
    assert.deepEqual((await turns()).slice(4), [false]);
  } finally {
    await manager.shutdown();
  }
}));

test('a Claude Code without the account-switch option is not given it', () => withLogins(async ({ home, store, browser, executable, root }) => {
  process.env.FAKE_CLAUDE_OLD = '1';
  const deps = { ...claudeAccountDeps(executable), store, home, env: process.env };
  await browser('b@example.invalid');
  await enrollClaude(deps, quiet);
  const manager = await AgentManager.create(store, undefined);
  try {
    const wait = async (id: string) => (await manager.wait([id], 20_000)).jobs[0];
    const first = await manager.spawn({ provider: 'claude', cwd: join(root, 'repo'), prompt: 'one', access: 'read-only', workspace: 'shared' });
    assert.equal((await wait(first.job.id)).status, 'succeeded');
    await switchClaude(deps, 'claude-1');
    const two = await wait((await manager.send(first.agent.id, 'two')).id);
    assert.equal(two.status, 'succeeded', two.error);
    assert.equal(two.response, 'a@example.invalid,b@example.invalid');
  } finally {
    await manager.shutdown();
  }
}));
