import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { DEFAULT_ACCOUNT, nativeLoginScope, selectAccount } from '../src/accounts.js';
import { loginUsageView } from '../src/cli/native-accounts.js';
import { observeProviderLine } from '../src/compatibility.js';
import { legacyProfileKey, profileKey } from '../src/discovery.js';
import { AgentManager } from '../src/manager.js';
import { usageKey } from '../src/provider-health.js';
import { StateStore } from '../src/state.js';
import { traySnapshot } from '../src/tray-cli.js';
import { windowLabel } from '../src/usage-labels.js';
import { formatUsageWindowName, parseClaudeUsage, readClaudeUsage } from '../src/usage.js';
import { writeFakeCommand } from './helpers.js';

const HOUR = 3_600_000;
const inHours = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
const percents = (windows: Array<{ window: string; usedPercent?: number }> = []) =>
  Object.fromEntries(windows.map((w) => [w.window, w.usedPercent]));

test('a Claude rate limit event gives every window in unifiedWindows its percentage', () => {
  const reset = Math.floor(Date.now() / 1000) + 3600, week = reset + 86_400;
  const event = (info: Record<string, unknown>) => observeProviderLine('claude', JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info })).usage;
  // As Claude Code 2.1.347 sends it: the top level has no utilization below a warning threshold.
  const usage = event({ status: 'allowed', resetsAt: reset, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
    unifiedWindows: { five_hour: { utilization: 0.234, resetsAt: reset, status: 'allowed' }, seven_day: { utilization: 1.3, resetsAt: week, status: 'rejected' } } });
  assert.equal(usage?.source, 'claude-stream');
  assert.deepEqual(usage?.windows, [
    { pool: 'claude', window: 'five_hour', status: 'allowed', usedPercent: 23.4, resetsAt: new Date(reset * 1000).toISOString() },
    { pool: 'claude', window: 'seven_day', status: 'rejected', usedPercent: 100, resetsAt: new Date(week * 1000).toISOString() },
  ], 'a fraction becomes a percentage, and usage past the cap reads as 100');

  // An older Claude Code: the limiting window alone, from the top level.
  assert.deepEqual(percents(event({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.8 })?.windows), { seven_day: 80 });
  assert.deepEqual(event({ status: 'allowed', rateLimitType: 'five_hour' })?.windows, [{ pool: 'claude', window: 'five_hour', status: 'allowed' }]);
  // A limiting window the list does not name is kept too; names that are not window ids are not.
  assert.deepEqual(percents(event({ rateLimitType: 'overage', utilization: 0.1, unifiedWindows: { five_hour: { utilization: 0.5 }, 'Bad Name': { utilization: 0.2 } } })?.windows),
    { five_hour: 50, overage: 10 });
});

test('Claude Code\'s get_usage rows become the 5-hour, weekly and per-model weekly windows', () => {
  const snapshot = parseClaudeUsage({ subscription_type: 'max', rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 23 }, // the same data in another shape, not read
    limits: [
      { kind: 'session', group: 'session', percent: 23, percent_precise: 23.456, severity: 'normal', resets_at: '2026-12-15T13:00:00.491831+00:00', scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 61, severity: 'normal', resets_at: '2026-12-22T03:00:00.4+00:00', scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 12, resets_at: '2026-12-22T03:00:00+00:00', scope: { id: 'Opus 5', label: 'Opus' } },
      { kind: 'weekly_scoped', group: 'weekly', percent: 4, scope: null },
      { kind: 'spend', percent: 50, resets_at: '2026-12-31T00:00:00Z' },
      { kind: 'session', percent: 99 },
    ] } }, '2026-12-15T09:00:00.000Z');
  assert.equal(snapshot?.source, 'claude-usage');
  assert.deepEqual(snapshot?.windows, [
    { pool: 'claude', window: 'five_hour', usedPercent: 23.46, resetsAt: '2026-12-15T13:00:00.491Z', observedAt: '2026-12-15T09:00:00.000Z' },
    { pool: 'claude', window: 'seven_day', usedPercent: 61, resetsAt: '2026-12-22T03:00:00.400Z', observedAt: '2026-12-15T09:00:00.000Z' },
    { pool: 'claude', window: 'seven_day_opus_5', usedPercent: 12, resetsAt: '2026-12-22T03:00:00.000Z', observedAt: '2026-12-15T09:00:00.000Z' },
  ]);
  assert.equal(windowLabel('seven_day_opus_5'), 'Week · Opus 5');
  assert.equal(formatUsageWindowName({ window: 'seven_day_opus_5' }), 'weekly opus 5');
  assert.equal(parseClaudeUsage({ rate_limits_available: false, rate_limits: null }), undefined);
  assert.equal(parseClaudeUsage({ rate_limits: { limits: [] } }), undefined);
});

test('the usage endpoint\'s object per window is read too, as Claude Code passes it on', () => {
  // As Claude Code 2.1.347 answered for a Pro login (values changed), the other entries shortened.
  const snapshot = parseClaudeUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 23, resets_at: '2026-12-15T12:59:59.537468+00:00', utilization_precise: 23.4, limit_dollars: null },
    seven_day: { utilization: 61, resets_at: '2026-12-22T02:59:59.537487+00:00', utilization_precise: null },
    seven_day_oauth_apps: null, seven_day_opus: null, seven_day_sonnet: { utilization: 5, resets_at: null },
    extra_usage: { is_enabled: false, utilization: null }, meter: { show_from: 70, warning: 75, critical: 90 },
    spend: { percent: 40, severity: 'normal' }, cinder_cove: { utilization: 90 },
  } }, '2026-12-15T09:00:00.000Z');
  assert.deepEqual(snapshot?.windows.map((w) => [w.window, w.usedPercent, w.resetsAt]), [
    ['five_hour', 23.4, '2026-12-15T12:59:59.537Z'],
    ['seven_day', 61, '2026-12-22T02:59:59.537Z'],
    ['seven_day_sonnet', 5, undefined],
  ]);
  assert.equal(windowLabel('seven_day_sonnet'), 'Week · Sonnet');
  assert.equal(parseClaudeUsage({ rate_limits: { five_hour: null, extra_usage: { utilization: 3 } } }), undefined);
  // Rows and the endpoint's own object together: a row wins, and a window it left out comes from the object.
  const both = parseClaudeUsage({ rate_limits: { limits: [{ kind: 'session', percent: 40 }],
    five_hour: { utilization: 99 }, seven_day: { utilization: 12 } } });
  assert.deepEqual(percents(both?.windows), { five_hour: 40, seven_day: 12 });
  assert.deepEqual(percents(parseClaudeUsage({ rate_limits: { limits: [], seven_day: { utilization: 0.5 } } })?.windows), { seven_day: 0.5 });
});

test('the official Claude endpoint names the same login as none, so the desktop app\'s processes share its quota', () => {
  const env = { HOME: '/home/u', USERPROFILE: '/home/u' };
  const none = profileKey('claude', env);
  for (const url of ['https://api.anthropic.com', 'https://api.anthropic.com/', 'HTTPS://API.ANTHROPIC.COM ']) {
    assert.equal(profileKey('claude', { ...env, ANTHROPIC_BASE_URL: url }), none, url);
  }
  assert.notEqual(profileKey('claude', { ...env, ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' }), none, 'another endpoint is another profile');
  assert.notEqual(profileKey('claude', { ...env, ANTHROPIC_BASE_URL: 'https://api.anthropic.com.example.invalid' }), none);
});

/** A Claude Code that answers get_usage as FAKE_CLAUDE_USAGE says, and logs its arguments and input. */
const FAKE_CLAUDE = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs'), args = process.argv.slice(2), log = process.env.FAKE_CLAUDE_LOG;",
  "if (args[0] === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }",
  "if (args.includes('--help')) { console.log('Usage: --print --output-format --input-format --permission-mode --resume'); process.exit(0); }",
  "const loginFile = process.env.FAKE_CLAUDE_LOGIN, email = (loginFile && fs.existsSync(loginFile) && fs.readFileSync(loginFile, 'utf8').trim()) || 'me@example.invalid';",
  "if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: process.env.FAKE_CLAUDE_AUTH || 'claude.ai', email, orgId: 'org-1', subscriptionType: 'max' })); process.exit(0); }",
  "if (args[0] === 'mcp' || args[0] === 'plugin') process.exit(0);",
  "if (log) fs.appendFileSync(log, JSON.stringify({ args }) + '\\n');",
  "const mode = process.env.FAKE_CLAUDE_USAGE || 'ok';",
  "if (mode === 'exit') { console.error(\"error: unknown option '--no-session-persistence'\"); process.exit(1); }",
  "if (mode === 'crash') process.exit(3);",
  "let buffer = '';",
  "process.stdin.on('data', (data) => { buffer += data; let i; while ((i = buffer.indexOf('\\n')) >= 0) {",
  "  const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (log) fs.appendFileSync(log, line + '\\n');",
  "  const m = JSON.parse(line); if (m.type !== 'control_request') continue;",
  "  const id = m.request_id, at = (h) => new Date(Date.now() + h * 3600000).toISOString();",
  "  const response = mode === 'unsupported' ? { subtype: 'error', request_id: id, error: 'Unsupported control request subtype: get_usage', error_code: 'unsupported_request' }",
  "    : mode === 'unavailable' ? { subtype: 'success', request_id: id, response: { rate_limits_available: false, rate_limits: null } }",
  "    : { subtype: 'success', request_id: id, response: { subscription_type: 'max', rate_limits_available: true, rate_limits: { limits: [",
  "        { kind: 'session', percent: 23, resets_at: at(2), scope: null }, { kind: 'weekly_all', percent: 61, resets_at: at(72), scope: null } ] } } };",
  "  if (mode === 'switch') fs.writeFileSync(loginFile, 'other@example.invalid');",
  "  console.log(JSON.stringify({ type: 'control_response', response }));",
  '} });',
  "process.stdin.on('end', () => process.exit(0));",
].join('\n');

async function withFakeClaude(run: (ctx: { root: string; bin: string; log: string; executable: string }) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-claude-query-'));
  const bin = join(root, 'bin'), log = join(root, 'claude.log');
  const previous = { ...process.env };
  try {
    await mkdir(bin);
    await mkdir(join(root, 'home', '.claude'), { recursive: true });
    await writeFakeCommand(bin, 'claude', FAKE_CLAUDE);
    process.env.PATH = bin + delimiter + dirname(process.execPath);
    process.env.HOME = process.env.USERPROFILE = join(root, 'home');
    process.env.CLAUDE_CONFIG_DIR = join(root, 'home', '.claude');
    process.env.AGENTMUX_STATE_PATH = join(root, 'state.json');
    process.env.FAKE_CLAUDE_LOG = log;
    // Set as the Claude desktop app sets it, so the probe and the reader must agree on the profile.
    process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
    process.env.FAKE_CLAUDE_LOGIN = join(root, 'login');
    for (const name of ['AGENTMUX_CLAUDE_PATH', 'ANTHROPIC_API_KEY', 'FAKE_CLAUDE_USAGE', 'FAKE_CLAUDE_AUTH']) delete process.env[name];
    await run({ root, bin, log, executable: join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude') });
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('readClaudeUsage asks Claude Code for its usage without a turn, an MCP server, a hook or a saved session', () =>
  withFakeClaude(async ({ log, executable }) => {
    const probe = await readClaudeUsage(executable, 10_000);
    assert.deepEqual(percents(probe.snapshot?.windows), { five_hour: 23, seven_day: 61 });
    assert.equal(probe.query, undefined);
    const lines = (await readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines[0].args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--strict-mcp-config', '--no-session-persistence', '--settings', '{"disableAllHooks":true}'], 'the settings JSON arrives whole');
    assert.deepEqual(lines.slice(1).map((m) => [m.type, m.request?.subtype]), [['control_request', 'get_usage']], 'no user message, so no model turn');

    process.env.FAKE_CLAUDE_USAGE = 'unsupported';
    assert.deepEqual(await readClaudeUsage(executable, 10_000), { note: 'This Claude Code version cannot report plan usage; update Claude Code', query: 'unsupported' });
    process.env.FAKE_CLAUDE_USAGE = 'exit';
    assert.equal((await readClaudeUsage(executable, 10_000)).query, 'unsupported', 'a version that rejects the flags exits without answering');
    process.env.FAKE_CLAUDE_USAGE = 'crash';
    assert.deepEqual(await readClaudeUsage(executable, 10_000), { note: 'Claude Code exited before returning usage' }, 'any other exit says nothing about the version');
    process.env.FAKE_CLAUDE_USAGE = 'unavailable';
    assert.equal((await readClaudeUsage(executable, 10_000)).query, 'unavailable');
  }));

test('a tray usage refresh reads Claude\'s quota, keeps it under the login, and offers the status line only to an older Claude Code', () =>
  withFakeClaude(async () => {
    const quiet = { startUpdateCheck: () => {}, startAgentUpdateCheck: () => {} };
    const claudeOf = async (usage: boolean) => (await traySnapshot({ usage, ...quiet })).providers.find((p) => p.provider === 'claude')!;

    let claude = await claudeOf(true);
    assert.deepEqual(claude.usage.windows.map((w) => [w.window, w.usedPercent]), [['five_hour', 23], ['seven_day', 61]]);
    assert.equal(claude.usage.source, 'claude-usage');
    assert.equal(claude.usage.setup?.status, 'missing');
    assert.equal(claude.usage.setup?.action, null, 'nothing to set up while Claude Code reports usage');
    assert.equal(claude.usage.note, null);

    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    const stored = await store.usage();
    const profile = profileKey('claude');
    assert.equal(profile, profileKey('claude', { ...process.env, ANTHROPIC_BASE_URL: undefined }));
    const account = Object.keys(stored).find((k) => k.startsWith(JSON.stringify(['claude', profile + ':native:']).slice(0, -2)));
    assert.ok(account, 'kept under the confirmed login as well');
    assert.deepEqual(percents(stored[account!].windows), { five_hour: 23, seven_day: 61 });
    assert.ok(stored[usageKey('claude')]);
    assert.doesNotMatch(JSON.stringify(stored), /example\.invalid|org-1/, 'no login is stored');

    // The accounts list finds it from a saved slot's email and organization alone, without switching.
    const state = await store.load();
    const slot = nativeLoginScope(state.accountUsageSalt!, selectAccount(state, 'claude', DEFAULT_ACCOUNT), process.env, 'me@example.invalid', 'ORG-1');
    assert.equal(usageKey('claude', slot), account);
    assert.deepEqual(loginUsageView('claude', stored[account!])!.windows.map((w) => [w.label, w.usedPercent]), [['5h', 23], ['Week', 61]]);
    // A period that ended since it was seen is reported as reset, not with its old percentage.
    const ended = { ...stored[account!], windows: stored[account!].windows.map((w) => ({ ...w, resetsAt: new Date(Date.now() - 1000).toISOString() })) };
    assert.deepEqual(loginUsageView('claude', ended)!.windows.map((w) => [w.usedPercent, w.status]), [[null, 'reset'], [null, 'reset']]);
    // A weekly percentage kept from an earlier read makes the list as old as it, though the 5-hour one is new.
    const old = new Date(Date.now() - 3 * HOUR).toISOString();
    const mixed = { ...stored[account!], windows: stored[account!].windows.map((w) => w.window === 'seven_day' ? { ...w, observedAt: old } : w) };
    assert.equal(loginUsageView('claude', mixed)!.observedAt, old);

    // Between refreshes the tray reads what is stored: still nothing to set up.
    claude = await claudeOf(false);
    assert.equal(claude.usage.windows[0].usedPercent, 23);
    assert.equal(claude.usage.setup?.action, null);

    // A query that failed this time keeps what it read before, and offers nothing. (Within a minute of a
    // full read nothing is asked, so the read is made older.)
    const earlier = new Date(Date.now() - 2 * 60_000).toISOString();
    await store.updateUsage((u) => { for (const s of Object.values(u)) { s.observedAt = earlier; for (const w of s.windows) w.observedAt = earlier; } });
    process.env.FAKE_CLAUDE_USAGE = 'crash';
    claude = await claudeOf(true);
    assert.equal(claude.usage.windows[0].usedPercent, 23);
    assert.equal(claude.usage.setup?.action, null);
    assert.match(claude.usage.note ?? '', /exited before returning usage/);
    assert.doesNotMatch(claude.usage.note ?? '', /update Claude Code/);

    // An older Claude Code without the query: the status line is offered again.
    await store.updateUsage((u) => { for (const k of Object.keys(u)) delete u[k]; });
    process.env.FAKE_CLAUDE_USAGE = 'unsupported';
    claude = await claudeOf(true);
    assert.deepEqual(claude.usage.windows, []);
    assert.deepEqual(claude.usage.setup?.action?.args, ['usage', 'claude-statusline', 'install']);
    assert.match(claude.usage.note ?? '', /update Claude Code/);

    // A login without plan limits has nothing a status line could add.
    process.env.FAKE_CLAUDE_USAGE = 'unavailable';
    claude = await claudeOf(true);
    assert.equal(claude.usage.setup?.action, null);
    assert.match(claude.usage.note ?? '', /no plan limits/);

    // An API key login is not asked at all, and is offered nothing.
    process.env.FAKE_CLAUDE_AUTH = 'api_key';
    const before = (await readFile(process.env.FAKE_CLAUDE_LOG!, 'utf8')).length;
    claude = await claudeOf(true);
    assert.equal((await readFile(process.env.FAKE_CLAUDE_LOG!, 'utf8')).length, before, 'no usage query ran');
    assert.equal(claude.usage.setup?.action, null);
  }));

test('a login switched to while Claude\'s usage is read is not given what was read', () =>
  withFakeClaude(async () => {
    process.env.FAKE_CLAUDE_USAGE = 'switch';
    const claude = (await traySnapshot({ usage: true, startUpdateCheck: () => {}, startAgentUpdateCheck: () => {} })).providers.find((p) => p.provider === 'claude')!;
    assert.deepEqual(claude.usage.windows, []);
    assert.match(claude.usage.note ?? '', /login changed/);
    assert.deepEqual(await new StateStore(process.env.AGENTMUX_STATE_PATH).usage(), {}, 'kept under neither login');
  }));

test('a Claude worker started where the desktop app set the official endpoint still resumes', () =>
  withFakeClaude(async ({ bin, root }) => {
    await writeFakeCommand(bin, 'claude', [
      '#!/usr/bin/env node',
      "const fs = require('node:fs'), args = process.argv.slice(2);",
      "if (args[0] === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }",
      "if (args.includes('--help')) { console.log('Usage: --print --output-format --input-format --permission-mode --resume'); process.exit(0); }",
      "if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'me@example.invalid' })); process.exit(0); }",
      "fs.readFileSync(0, 'utf8');",
      "const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : undefined, session_id = resume || 's-1';",
      "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id }));",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id, result: resume ? 'resumed' : 'new' }));",
    ].join('\n'));
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    const manager = await AgentManager.create(store, undefined);
    try {
      const cwd = join(root, 'home');
      const { agent, job } = await manager.spawn({ provider: 'claude', cwd, prompt: 'first', access: 'read-only', workspace: 'shared' });
      const first = (await manager.wait([job.id], 20_000)).jobs[0];
      assert.equal(first.status, 'succeeded', first.error);
      const keyAs = async (key: string) => store.transaction((state) => { state.agents[agent.id].executionProfile = key; });
      const send = async () => (await manager.wait([(await manager.send(agent.id, 'again')).id], 20_000)).jobs[0];

      // As AgentMux 0.8.0 keyed it under the desktop app.
      const legacy = legacyProfileKey('claude');
      assert.ok(legacy, 'the official endpoint is set here');
      await keyAs(legacy!);
      const resumed = await send();
      assert.equal(resumed.status, 'succeeded', resumed.error);
      assert.equal(resumed.response, 'resumed');
      assert.equal((await store.load()).agents[agent.id].executionProfile, profileKey('claude'), 'kept under the current key from now on');

      await keyAs('another-profile');
      assert.equal((await send()).failure?.code, 'SESSION_NOT_FOUND', 'another profile is still refused');
    } finally {
      await manager.shutdown();
    }
  }));
