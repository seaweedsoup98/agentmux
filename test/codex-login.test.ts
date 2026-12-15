import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorizeInBrowser, oauthEndpoints, OAuthError } from '../src/codex-oauth.js';
import { CodexLoginError, CodexLoginStore, chooseCodexLogin, codexLoginDir, prepareCodexLogin, selectedCodexLogin } from '../src/codex-login.js';
import { codexAccountDeps, codexRows, enrollCodex, runCodexAccounts, switchCodex, type CodexAccountDeps } from '../src/cli/codex-accounts.js';
import { profileKey } from '../src/discovery.js';
import { usageKey } from '../src/provider-health.js';
import { StateStore } from '../src/state.js';
import { loginUsageView } from '../src/cli/native-accounts.js';
import { dpapiProtector } from '../src/dpapi.js';
import { startMockSiwc, testProtector, type MockSiwc } from './siwc-mock.js';

const io = () => { const out: string[] = []; return { out, io: { stdout: (s: string) => { out.push(s); }, stderr: () => {}, isStdinTTY: () => false } as any }; };

async function setup(protector: any = testProtector()) {
  const mock = await startMockSiwc();
  const dir = await mkdtemp(join(tmpdir(), 'agentmux-codex-logins-'));
  const endpoints = oauthEndpoints({ AGENTMUX_CODEX_OAUTH_TEST_ISSUER: mock.issuer });
  let defaultLogin: string | undefined = 'desktop@example.invalid';
  let idle = true;
  const store = new CodexLoginStore({ dir, protector, endpoints });
  const deps: CodexAccountDeps = {
    store, selectionDir: dir,
    defaultIdentity: async () => defaultLogin,
    assertIdle: async () => { if (!idle) throw new Error('1 AgentMux Codex turn(s) running.'); },
    openBrowser: (url) => mock.browser(url),
  };
  return {
    mock, dir, store, deps, endpoints,
    setDefault(v: string | undefined) { defaultLogin = v; },
    setIdle(v: boolean) { idle = v; },
    async cleanup() { await mock.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

test('the saved list shows what is left of the Codex app login; a signed-in account has no usage to show', async () => {
  const t = await setup();
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    await enrollCodex(t.deps, io().io, undefined);
    const at = new Date().toISOString(), resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    t.deps.appUsage = async () => loginUsageView('codex', { provider: 'codex', source: 'codex-app-server', observedAt: at,
      windows: [{ window: 'primary', durationMinutes: 300, usedPercent: 84, resetsAt }, { window: 'secondary', durationMinutes: 10080, usedPercent: 97, resetsAt }] });
    const { out, io: cli } = io();
    await runCodexAccounts('saved', ['codex'], true, cli, t.deps);
    const rows = JSON.parse(out.join(''));
    assert.deepEqual(rows.map((r: any) => [r.id, r.usage?.windows.map((w: any) => [w.label, w.usedPercent])]),
      [['default', [['5h', 84], ['Week', 97]]], ['chatgpt-1', undefined]]);
    const text = io();
    await runCodexAccounts('saved', ['codex'], false, text.io, t.deps);
    assert.doesNotMatch(text.out.join(''), /84|usage/i, 'the text list is unchanged');
  } finally { await t.cleanup(); }
});

test('the Codex app login\'s usage is only what was read with that login, not under another CODEX_HOME', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-codex-app-usage-'));
  const previous = { ...process.env };
  try {
    process.env.AGENTMUX_STATE_PATH = join(root, 'state.json');
    for (const name of ['CODEX_HOME', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY']) delete process.env[name];
    const app = profileKey('codex');
    process.env.CODEX_HOME = join(root, 'other-home');
    const other = profileKey('codex');
    assert.notEqual(app, other);
    const snapshot = (usedPercent: number) => ({ provider: 'codex' as const, source: 'codex-app-server', observedAt: new Date().toISOString(),
      windows: [{ window: 'primary', durationMinutes: 300, usedPercent }] });
    await new StateStore(process.env.AGENTMUX_STATE_PATH).updateUsage((u) => { u[usageKey('codex', other)] = snapshot(70); });
    const deps = codexAccountDeps('codex');
    assert.equal(await deps.appUsage!(), undefined, 'read under another home');
    await new StateStore(process.env.AGENTMUX_STATE_PATH).updateUsage((u) => { u[usageKey('codex', app)] = snapshot(20); });
    assert.deepEqual((await deps.appUsage!())!.windows.map((w) => [w.label, w.usedPercent]), [['5h', 20]]);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('enroll registers a new client with PKCE, validates the ID token and stores only an encrypted record', async () => {
  const t = await setup();
  try {
    const { out, io: cli } = io();
    t.mock.approveAs = { sub: 'user-b', email: 'B@example.invalid', workspace: 'plus' };
    const id = await enrollCodex(t.deps, cli, undefined);
    assert.equal(id, 'chatgpt-1');
    const authorize = t.mock.log.find((l) => l.path === '/api/accounts/authorize')!;
    assert.equal(authorize.params.client_id, 'dynamic_agent_client');
    assert.equal(authorize.params.agent_name_hint, 'AgentMux');
    assert.match(authorize.params.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/);
    assert.equal(authorize.params.scope, 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
    assert.match(authorize.params.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    const exchange = t.mock.log.find((l) => l.path === '/api/accounts/oauth/token')!;
    assert.equal(exchange.params.client_id, 'oaiapp_1');
    assert.equal(exchange.params.redirect_uri, authorize.params.redirect_uri);
    // Nothing secret in what the user sees, and only ciphertext on disk.
    const printed = out.join('');
    assert.doesNotMatch(printed, /at-|rt-|code-|id_token|nonce|state=/);
    const files = await readdir(t.dir);
    for (const name of files) {
      const text = await readFile(join(t.dir, name), 'utf8').catch(() => '');
      assert.doesNotMatch(text, /at-[0-9a-f]{24}|rt-[0-9a-f]{24}|user-b|example\.invalid|oaiapp_/, name);
    }
    const saved = await t.store.read(id);
    assert.equal(saved.subject, 'user-b');
    assert.equal(saved.email, 'b@example.invalid');
    assert.equal(saved.client_id, 'oaiapp_1');
    assert.ok(saved.scopes.includes('chatgpt.tokens.use.direct'));
    assert.equal(await selectedCodexLogin(t.dir), undefined, 'enrolling never selects');
    const rows = await codexRows(t.deps);
    assert.deepEqual(rows.map((r) => [r.id, r.selected, r.status]), [['default', true, 'ready'], ['chatgpt-1', false, 'ready']]);
  } finally { await t.cleanup(); }
});

test('enroll refuses a sign-in without ChatGPT plan permission or an ineligible plan, and revokes it', async () => {
  const t = await setup();
  try {
    t.mock.withholdPlanScope = true;
    await assert.rejects(enrollCodex(t.deps, io().io, 'free'), /plan usage was not granted/);
    assert.equal(t.mock.revoked.length, 1);
    t.mock.withholdPlanScope = false;
    t.mock.modelsStatus = 403;
    await assert.rejects(enrollCodex(t.deps, io().io, 'free'), /Plus or Pro is required/);
    assert.equal(t.mock.revoked.length, 2);
    assert.deepEqual(await t.store.ids(), []);
    t.mock.decline = true;
    await assert.rejects(enrollCodex(t.deps, io().io, 'free'), /declined.*Nothing was saved/);
  } finally { await t.cleanup(); }
});

test('signing in again reuses the issued client and rejects a different ChatGPT account', async () => {
  const t = await setup();
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    await enrollCodex(t.deps, io().io, 'work');
    const before = await t.store.read('work');
    t.mock.log.length = 0;
    await enrollCodex(t.deps, io().io, 'work');
    const again = t.mock.log.find((l) => l.path === '/api/accounts/authorize')!;
    assert.equal(again.params.client_id, before.client_id);
    assert.equal(again.params.agent_name_hint, undefined);
    assert.equal(again.params.ext_agent_host_id, before.ext_agent_host_id);
    assert.ok(again.params.id_token_hint && again.params.login_hint === 'b@example.invalid');
    assert.equal(t.mock.registrations, 1, 'no second client');
    // A different person in the browser never replaces the saved account.
    t.mock.approveAs = { sub: 'user-c', email: 'c@example.invalid', workspace: 'plus' };
    const kept = await t.store.read('work');
    await assert.rejects(enrollCodex(t.deps, io().io, 'work'), /different ChatGPT account.*Nothing was replaced/);
    assert.deepEqual(await t.store.read('work'), kept);
  } finally { await t.cleanup(); }
});

test('refresh rotates the token once across concurrent callers and survives a restart', async () => {
  const t = await setup();
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    t.mock.accessTtl = 60; // expires inside the validity window, so a turn refreshes first
    await enrollCodex(t.deps, io().io, 'work');
    const first = await t.store.read('work');
    t.mock.accessTtl = 3600;
    const results = await Promise.all([1, 2, 3, 4].map(() => t.store.freshAccess('work', 30 * 60_000)));
    assert.equal(t.mock.refreshes, 1, 'serialized: one refresh for four callers');
    assert.equal(new Set(results.map((r) => r.accessToken)).size, 1);
    const after = await t.store.read('work');
    assert.notEqual(after.refresh_token, first.refresh_token, 'rotated refresh token saved');
    // A new store object (a restarted AgentMux) restores the same credential without signing in.
    const restarted = new CodexLoginStore({ dir: t.dir, protector: (t.store as any).protector, endpoints: t.endpoints });
    const restored = await restarted.freshAccess('work', 30 * 60_000);
    assert.equal(restored.accessToken, results[0].accessToken);
    assert.equal(t.mock.refreshes, 1);
  } finally { await t.cleanup(); }
});

test('refresh failures: temporary keeps the record, terminal requires sign-in, identity change is never used', async () => {
  const t = await setup();
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    t.mock.accessTtl = 60;
    await enrollCodex(t.deps, io().io, 'work');
    const saved = await t.store.read('work');
    t.mock.refreshFailure = 'unavailable';
    await assert.rejects(t.store.freshAccess('work', 30 * 60_000), (e: any) => e instanceof CodexLoginError && e.kind === 'temporary');
    assert.deepEqual(await t.store.read('work'), saved, 'kept on a temporary failure');
    t.mock.refreshFailure = undefined;
    t.mock.refreshAsSubject = 'someone-else';
    await assert.rejects(t.store.freshAccess('work', 30 * 60_000), (e: any) => e.kind === 'identity');
    const flagged = await t.store.read('work');
    assert.equal(flagged.reauth, true);
    assert.equal(flagged.access_token, undefined);
    assert.equal(flagged.refresh_token, undefined);
    assert.equal(flagged.client_id, saved.client_id, 'registration and hints kept for the next sign-in');
    await assert.rejects(t.store.freshAccess('work', 30 * 60_000), (e: any) => e.kind === 'reauth');
    t.mock.refreshAsSubject = undefined;
    // Signing in again restores it.
    t.mock.accessTtl = 3600;
    await enrollCodex(t.deps, io().io, 'work');
    assert.ok((await t.store.freshAccess('work', 30 * 60_000)).accessToken);
    // A reused (already rotated) refresh token is terminal too.
    const current = await t.store.read('work');
    await t.store.write('work', { ...current, expires_at: Date.now() + 1000, refresh_token: saved.refresh_token });
    await assert.rejects(t.store.freshAccess('work', 30 * 60_000), (e: any) => e.kind === 'reauth' && /refresh_token_reused|invalid_grant/.test(e.message));
  } finally { await t.cleanup(); }
});

test('a failed write leaves the previous record intact', async () => {
  const protector = testProtector();
  const t = await setup(protector);
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    await enrollCodex(t.deps, io().io, 'work');
    const saved = await readFile(join(t.dir, 'work.json'), 'utf8');
    protector.protect = async () => { throw new Error('DPAPI failed'); };
    await assert.rejects(t.store.write('work', { ...(await t.store.read('work')), email: 'x@example.invalid' }), (e: any) => e.kind === 'storage');
    assert.equal(await readFile(join(t.dir, 'work.json'), 'utf8'), saved);
    // Enrolling while storage fails saves nothing and revokes the new session.
    t.mock.approveAs = { sub: 'user-c', email: 'c@example.invalid', workspace: 'plus' };
    const revoked = t.mock.revoked.length;
    await assert.rejects(enrollCodex(t.deps, io().io, 'other'), /DPAPI failed/);
    assert.equal(t.mock.revoked.length, revoked + 1);
    assert.deepEqual(await t.store.ids(), ['work']);
  } finally { await t.cleanup(); }
});

test('switch verifies the target first, refuses while a Codex turn runs, and keeps the selection on failure', async () => {
  const t = await setup();
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    await enrollCodex(t.deps, io().io, 'work');
    t.setIdle(false);
    await assert.rejects(switchCodex(t.deps, 'work'), /running/);
    assert.equal(await selectedCodexLogin(t.dir), undefined);
    t.setIdle(true);
    assert.deepEqual(await switchCodex(t.deps, 'work'), { changed: true, id: 'work' });
    assert.equal(await selectedCodexLogin(t.dir), 'work');
    assert.deepEqual(await switchCodex(t.deps, 'b@example.invalid'), { changed: false, id: 'work' });
    assert.deepEqual(await switchCodex(t.deps, 'default'), { changed: true, id: 'default' });
    // A target whose renewal fails is never selected.
    const current = await t.store.read('work');
    await t.store.write('work', { ...current, expires_at: Date.now() + 1000 });
    t.mock.refreshFailure = 'refresh_token_expired';
    await assert.rejects(switchCodex(t.deps, 'work'), /sign in again/i);
    assert.equal(await selectedCodexLogin(t.dir), 'default');
    t.mock.refreshFailure = undefined;
    await assert.rejects(switchCodex(t.deps, 'nobody'), /Select one distinct account/);
    // The Codex app login must be confirmed before switching back to it.
    await chooseCodexLogin('work', t.dir);
    t.setDefault(undefined);
    await assert.rejects(switchCodex(t.deps, 'default'), /Codex app login could not be confirmed/);
    assert.equal(await selectedCodexLogin(t.dir), 'work');
  } finally { await t.cleanup(); }
});

test('remove deletes only a confirmed, unselected saved account', async () => {
  const t = await setup();
  try {
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    await enrollCodex(t.deps, io().io, 'work');
    const { out, io: cli } = io();
    const remove = (id: string, email: string) => runCodexAccounts('remove', ['codex', id, email], true, cli, t.deps);
    await assert.rejects(remove('default', 'desktop@example.invalid'), /Cannot remove the Codex app login/);
    for (const email of ['old@example.invalid', '']) await assert.rejects(remove('work', email), /Login changed/);
    await chooseCodexLogin('work', t.dir);
    await assert.rejects(remove('work', 'b@example.invalid'), /selected account/);
    await chooseCodexLogin('default', t.dir);
    t.setIdle(false);
    await assert.rejects(remove('work', 'b@example.invalid'), /running/);
    t.setIdle(true);
    assert.deepEqual(await t.store.ids(), ['work'], 'every refusal keeps the record');
    assert.deepEqual(out, []);
    assert.equal(await remove('work', 'b@example.invalid'), 0);
    assert.deepEqual(JSON.parse(out.join('')), { removed: 'work' });
    assert.deepEqual(await t.store.ids(), []);
    assert.equal(await selectedCodexLogin(t.dir), 'default');
  } finally { await t.cleanup(); }
});

test('the OAuth callback ignores a foreign state and rejects a mismatched client on sign-in again', async () => {
  const mock = await startMockSiwc();
  try {
    const endpoints = oauthEndpoints({ AGENTMUX_CODEX_OAUTH_TEST_ISSUER: mock.issuer });
    const pending = authorizeInBrowser({
      endpoints, hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000', timeoutMs: 5000,
      open: async (url) => {
        const port = new URL(url).port;
        const forged = await fetch('http://127.0.0.1:' + port + '/auth/callback?state=forged&code=x');
        assert.equal(forged.status, 400);
        await mock.browser(url);
      },
    });
    const ok = await pending;
    assert.equal(ok.clientId, 'oaiapp_1');
    await assert.rejects(authorizeInBrowser({
      endpoints, hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000', clientId: 'oaiapp_unknown', timeoutMs: 3000,
      open: (url) => mock.browser(url),
    }), (e: any) => e instanceof OAuthError);
    assert.throws(() => oauthEndpoints({ AGENTMUX_CODEX_OAUTH_TEST_ISSUER: 'https://evil.example' }), /loopback/);
  } finally { await mock.close(); }
});

test('a test issuer and the real sign-in service never share, read, refresh or report each other\'s credentials', async () => {
  const t = await setup();
  try {
    // Separate storage: the real directory, and one per test issuer.
    const real = oauthEndpoints({});
    const testDir = codexLoginDir(t.endpoints);
    assert.notEqual(testDir, codexLoginDir(real));
    assert.ok(!testDir.startsWith(codexLoginDir(real) + sep), 'not inside the real directory');
    assert.notEqual(codexLoginDir(oauthEndpoints({ AGENTMUX_CODEX_OAUTH_TEST_ISSUER: 'http://127.0.0.1:1' })), testDir);
    const previous = process.env.AGENTMUX_CODEX_OAUTH_TEST_ISSUER;
    process.env.AGENTMUX_CODEX_OAUTH_TEST_ISSUER = t.mock.issuer;
    try { assert.equal(new CodexLoginStore({ protector: testProtector() }).dir, testDir, 'the default store follows the test issuer'); }
    finally { if (previous === undefined) delete process.env.AGENTMUX_CODEX_OAUTH_TEST_ISSUER; else process.env.AGENTMUX_CODEX_OAUTH_TEST_ISSUER = previous; }

    // Even in one directory, a credential is used only with the issuer it was issued by.
    t.mock.approveAs = { sub: 'user-b', email: 'b@example.invalid', workspace: 'plus' };
    await enrollCodex(t.deps, io().io, 'work');
    const testCredential = await t.store.read('work');
    let realCalls = 0;
    const realStore = new CodexLoginStore({ dir: t.dir, protector: (t.store as any).protector, endpoints: real,
      fetch: (async () => { realCalls++; throw new Error('no network in tests'); }) as any });
    // A synthetic stand-in for a real credential: expired, so any use would try to refresh it.
    const realCredential = { ...testCredential, issuer: real.issuer, subject: 'real-subject', email: 'real@example.invalid',
      access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_at: Date.now() - 1000 };
    await realStore.write('real', realCredential, { create: true });
    const isIdentity = (e: any) => e instanceof CodexLoginError && e.kind === 'identity';

    // The test issuer never reads, refreshes, lists models with or reports the real one.
    const refreshes = t.mock.refreshes;
    const calls = () => t.mock.log.filter((l) => l.path === '/v1/models' || l.path === '/api/accounts/oauth/token').length;
    const before = calls();
    await assert.rejects(t.store.read('real'), isIdentity);
    await assert.rejects(t.store.freshAccess('real', 30 * 60_000), isIdentity);
    await assert.rejects(prepareCodexLogin('real', 30 * 60_000, t.store), isIdentity);
    await assert.rejects(switchCodex(t.deps, 'real'), isIdentity);
    assert.equal(t.mock.refreshes, refreshes);
    assert.equal(calls(), before, 'the real refresh token never reached the test issuer');
    const row = (await codexRows(t.deps)).find((r) => r.id === 'real')!;
    assert.notEqual(row.status, 'ready');
    assert.equal(row.email, undefined, 'nothing of the real credential is reported');
    await assert.rejects(t.store.write('copied', realCredential, { create: true }), isIdentity);
    assert.equal(await realStore.read('real').then((c) => c.refresh_token), 'synthetic-refresh', 'left as it was');

    // And the real service never uses a test credential.
    await assert.rejects(realStore.read('work'), isIdentity);
    await assert.rejects(realStore.freshAccess('work', 30 * 60_000), isIdentity);
    const all = await realStore.readAll();
    assert.ok(all.find((r) => r.id === 'work')!.error && !all.find((r) => r.id === 'work')!.credential);
    assert.ok(all.find((r) => r.id === 'real')!.credential);
    await assert.rejects(realStore.write('copied', testCredential, { create: true }), isIdentity);
    assert.equal(realCalls, 0, 'no request to the real sign-in service');
    assert.deepEqual(await t.store.read('work'), testCredential);
  } finally { await t.cleanup(); }
});

const RESTORE_CHILD = fileURLToPath(new URL('./fixtures/codex-login-restore.ts', import.meta.url));

test('Windows DPAPI: encrypted at rest and restored by a new process', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentmux-dpapi-'));
  try {
    const protector = dpapiProtector('agentmux/codex-plan-credential/v1');
    const store = new CodexLoginStore({ dir, protector });
    const credential = {
      issuer: 'https://auth.openai.com', subject: 'test-subject', client_id: 'oaiapp_test', ext_agent_host_id: await store.hostId(),
      id_token: 'h.p.s', access_token: 'test-access-' + Date.now(), refresh_token: 'test-refresh', token_type: 'Bearer',
      expires_at: Date.now() + 3_600_000, scopes: ['chatgpt.tokens.use.direct'], saved_at: new Date().toISOString(),
    };
    await store.write('restore', credential, { create: true });
    const raw = await readFile(join(dir, 'restore.json'), 'utf8');
    assert.doesNotMatch(raw, /test-access|test-refresh|test-subject|oaiapp_test/);
    // Wrong entropy (another purpose) cannot read it.
    await assert.rejects(new CodexLoginStore({ dir, protector: dpapiProtector('other') }).read('restore'));
    const child = spawn(process.execPath, ['--import', 'tsx', RESTORE_CHILD, dir, 'restore'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    const code = await new Promise((r) => child.once('close', r));
    assert.equal(code, 0);
    const digest = (v: string) => createHash('sha256').update(v).digest('hex');
    assert.deepEqual(JSON.parse(stdout), { subject: digest(credential.subject), access: digest(credential.access_token) });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
