import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runUsageCaptureClaudeHandler } from '../src/cli/handlers.js';
import { switchLogin, withLoginOps, type SavedLogin } from '../src/cli/native-accounts.js';
import { observeProviderLine } from '../src/compatibility.js';
import { discoverExecutable } from '../src/discovery.js';
import { AgentManager } from '../src/manager.js';
import { nativeDefaultUsageScope, selectAccount } from '../src/accounts.js';
import { forgetProfileUsage, ProviderRegistry, rememberUsage, usageKey } from '../src/provider-health.js';
import { StateStore } from '../src/state.js';
import type { UsageSnapshot, UsageWindow } from '../src/types.js';
import { currentUsage, parseClaudeStatusline } from '../src/usage.js';
import { writeFakeCommand } from './helpers.js';

const MIN = 60_000, HOUR = 60 * MIN;
const PROFILE = 'p', A = 'p:native:a', B = 'p:native:b';
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const secs = (ms: number) => Math.floor((Date.now() + ms) / 1000);
const RESET = secs(2 * HOUR), WEEK = secs(72 * HOUR);

function statusline(limits: Record<string, [number, number?]>, observedAt = ago(0)): UsageSnapshot {
  return parseClaudeStatusline({ rate_limits: Object.fromEntries(Object.entries(limits)
    .map(([name, [used, reset]]) => [name, { used_percentage: used, resets_at: reset }])) }, observedAt)!;
}
/** A worker's stream event, read by the same parser the runtime uses. */
function stream(info: Record<string, unknown>, observedAt = ago(0)): UsageSnapshot {
  const usage = observeProviderLine('claude', JSON.stringify({ type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', ...info } })).usage!;
  return { ...usage, observedAt };
}
const windowOf = (store: Record<string, UsageSnapshot>, scope: string, name = 'five_hour'): UsageWindow | undefined =>
  store[usageKey('claude', scope)]?.windows.find((w) => w.window === name);

test('a stream event without a percentage keeps the same account\'s percentage, with the time it was observed', () => {
  const store = {}, seen = ago(20 * MIN);
  rememberUsage(store, statusline({ five_hour: [40, RESET], seven_day: [70, WEEK] }, seen), PROFILE, A);
  rememberUsage(store, stream({ resetsAt: RESET }), PROFILE, A);
  rememberUsage(store, stream({}), PROFILE, A);
  for (const scope of [PROFILE, A]) {
    const w = windowOf(store, scope)!;
    assert.deepEqual([w.usedPercent, w.status, w.observedAt], [40, 'allowed', seen]);
    assert.equal(windowOf(store, scope, 'seven_day')?.usedPercent, 70);
    assert.equal((store as Record<string, UsageSnapshot>)[usageKey('claude', scope)].observedAt, seen, 'an old percentage is not made fresh');
  }
  rememberUsage(store, stream({ resetsAt: RESET, utilization: 0.5 }), PROFILE, A);
  assert.equal(windowOf(store, PROFILE)?.usedPercent, 50, 'a real percentage replaces it');
});

test('an isolated profile is one account, so its percentage is kept too', () => {
  const store = {};
  rememberUsage(store, statusline({ five_hour: [40, RESET] }, ago(MIN)), 'work:key');
  rememberUsage(store, stream({ resetsAt: RESET }), 'work:key');
  assert.equal(windowOf(store, 'work:key')?.usedPercent, 40);
});

test('a percentage does not move to the next period or outlive its own', () => {
  const next = {};
  rememberUsage(next, statusline({ five_hour: [90, secs(HOUR)] }, ago(MIN)), PROFILE, A);
  rememberUsage(next, stream({ resetsAt: secs(6 * HOUR) }), PROFILE, A);
  assert.equal(windowOf(next, A)?.usedPercent, undefined);

  const ended = { [usageKey('claude', A)]: statusline({ five_hour: [90, secs(-MIN)] }, ago(HOUR)) };
  rememberUsage(ended, stream({}), PROFILE, A);
  assert.equal(windowOf(ended, A)?.usedPercent, undefined, 'the stored period is over');

  const noReset = { [usageKey('claude', A)]: statusline({ five_hour: [90], seven_day: [30] }, ago(6 * HOUR)) };
  rememberUsage(noReset, stream({ rateLimitType: 'seven_day_opus', resetsAt: WEEK }), PROFILE, A);
  assert.equal(windowOf(noReset, A), undefined, 'older than its whole period');
  assert.equal(windowOf(noReset, A, 'seven_day')?.usedPercent, 30);
});

test('an unknown period or a used-up limit does not keep an earlier percentage', () => {
  const unknown = {};
  rememberUsage(unknown, statusline({ five_hour: [40] }, ago(MIN)), PROFILE, A);
  rememberUsage(unknown, stream({ resetsAt: RESET }), PROFILE, A);
  assert.equal(windowOf(unknown, A)?.usedPercent, undefined);

  const rejected = {};
  rememberUsage(rejected, statusline({ five_hour: [85, RESET] }, ago(MIN)), PROFILE, A);
  rememberUsage(rejected, stream({ resetsAt: RESET, status: 'rejected' }), PROFILE, A);
  assert.deepEqual([windowOf(rejected, A)?.usedPercent, windowOf(rejected, A)?.status], [undefined, 'rejected']);
});

test('late and idle statusline observations do not replace newer quota', () => {
  const store = {};
  rememberUsage(store, stream({ resetsAt: RESET, utilization: 0.6 }, ago(MIN)), PROFILE, A);
  rememberUsage(store, statusline({ five_hour: [20, RESET] }, ago(5 * MIN)), PROFILE, A);
  assert.equal(windowOf(store, A)?.usedPercent, 60, 'observed earlier, written later');
  rememberUsage(store, statusline({ five_hour: [95, secs(-HOUR)] }), PROFILE, A);
  assert.equal(windowOf(store, A)?.usedPercent, 60, 'an idle session still shows the last period');

  const late = {};
  rememberUsage(late, stream({ resetsAt: RESET }, ago(MIN)), PROFILE, A);
  rememberUsage(late, statusline({ five_hour: [20, RESET] }, ago(2 * MIN)), PROFILE, A);
  assert.equal(windowOf(late, A)?.usedPercent, 20, 'it still fills in a missing percentage');
});

test('after an account switch the profile shows only the current account, and the old one keeps its own', () => {
  const store = {};
  rememberUsage(store, statusline({ five_hour: [40, RESET], seven_day: [70, WEEK] }, ago(MIN)), PROFILE, A);
  rememberUsage(store, stream({ resetsAt: RESET }), PROFILE, B); // both accounts reset at the same time
  for (const scope of [PROFILE, B]) {
    assert.equal(windowOf(store, scope)?.usedPercent, undefined);
    assert.equal(windowOf(store, scope, 'seven_day'), undefined);
  }
  rememberUsage(store, stream({ resetsAt: RESET }), PROFILE, A);
  assert.equal(windowOf(store, PROFILE)?.usedPercent, 40);
  assert.equal(windowOf(store, PROFILE, 'seven_day')?.usedPercent, 70);
});

test('an observation whose login is unknown takes nothing from an identified account', () => {
  const store = {};
  rememberUsage(store, statusline({ five_hour: [40, RESET], seven_day: [70, WEEK] }, ago(MIN)), PROFILE, A);
  rememberUsage(store, stream({ resetsAt: RESET }), PROFILE);
  assert.equal(windowOf(store, PROFILE)?.usedPercent, undefined);
  assert.equal(windowOf(store, PROFILE, 'seven_day'), undefined);
  assert.equal(windowOf(store, A)?.usedPercent, 40);

  const never = {};
  rememberUsage(never, statusline({ five_hour: [40, RESET] }, ago(MIN)), PROFILE);
  rememberUsage(never, stream({ resetsAt: RESET }), PROFILE);
  assert.equal(windowOf(never, PROFILE)?.usedPercent, undefined, 'two unknown logins are not known to be the same');
});

test('forgetting the profile entry keeps every account\'s own, and an unknown login does not bring it back', () => {
  const store: Record<string, UsageSnapshot> = {};
  rememberUsage(store, statusline({ five_hour: [40, RESET], seven_day: [70, WEEK] }, ago(MIN)), PROFILE, A);
  rememberUsage(store, statusline({ five_hour: [10, RESET] }, ago(MIN)), 'work:key');
  rememberUsage(store, statusline({ five_hour: [15, RESET] }, ago(MIN)), 'other');
  forgetProfileUsage(store, 'claude', PROFILE);
  assert.deepEqual(Object.keys(store).sort(), [A, 'other', 'work:key'].map((s) => usageKey('claude', s)).sort());
  rememberUsage(store, stream({ resetsAt: RESET }), PROFILE);
  assert.deepEqual(store[usageKey('claude', PROFILE)].windows.map((w) => [w.window, w.usedPercent]), [['five_hour', undefined]]);
  assert.equal(windowOf(store, A)?.usedPercent, 40, 'an unknown login does not write to an account');
  rememberUsage(store, stream({ resetsAt: RESET }), PROFILE, A);
  assert.equal(windowOf(store, PROFILE)?.usedPercent, 40, 'back on the old account, its own entry shows again');
});

/** Environment for a fake `claude` whose login is "email|organization" in `identity`. Nothing real is reachable. */
async function fakeLogin(run: (f: { store: StateStore; login: (email: string, org?: string) => Promise<void>; executable: string }) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-claude-switch-'));
  const bin = join(root, 'bin'), previous = { ...process.env };
  try {
    await mkdir(bin);
    const identity = join(root, 'identity');
    await writeFakeCommand(bin, 'claude', [
      '#!/usr/bin/env node',
      "const args = process.argv.slice(2);",
      "if (args[0] === '--version') { console.log('2.1.346 (Claude Code)'); process.exit(0); }",
      "if (args[0] !== 'auth') process.exit(3);",
      "const [email, orgId] = require('node:fs').readFileSync(" + JSON.stringify(identity) + ", 'utf8').split('|');",
      "console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email, ...(orgId ? { orgId } : {}) }));",
    ].join('\n'));
    for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|AGENTMUX)_/i.test(name)) delete process.env[name];
    Object.assign(process.env, { PATH: bin + delimiter + dirname(process.execPath), HOME: root, USERPROFILE: root, AGENTMUX_STATE_PATH: join(root, 'state.json') });
    await run({ store: new StateStore(process.env.AGENTMUX_STATE_PATH), login: (email, org = '') => writeFile(identity, email + '|' + org),
      executable: (await discoverExecutable('claude')).executable! });
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

test('one Claude email in two organizations is two quota scopes', () => fakeLogin(async ({ store, login, executable }) => {
  const scope = async (email: string, org?: string) => {
    await login(email, org);
    return (await nativeDefaultUsageScope(store, selectAccount(await store.load(), 'claude', 'default'), executable, process.env)).scope!;
  };
  const x = await scope('same@example.invalid', 'org-x'), y = await scope('same@example.invalid', 'org-y');
  assert.equal(new Set([x, y, await scope('same@example.invalid')]).size, 3, 'no reported organization is not one of them');
  assert.equal(await scope('SAME@example.invalid', 'ORG-X'), x);
  await store.updateUsage((u) => {
    rememberUsage(u, statusline({ five_hour: [40, RESET] }, ago(MIN)), undefined, x);
    rememberUsage(u, stream({ resetsAt: RESET }), undefined, y);
  });
  const usage = await store.usage();
  assert.deepEqual([usage[usageKey('claude')], usage[usageKey('claude', y)], usage[usageKey('claude', x)]].map((s) => s.windows[0].usedPercent), [undefined, undefined, 40]);
  assert.doesNotMatch(JSON.stringify(usage) + JSON.stringify(await store.load()), /example\.invalid|org-[xy]/i);
}));

test('a Claude switch hides the previous account at once and keeps its cache', { skip: process.platform !== 'win32' && 'switching needs Windows' },
  () => fakeLogin(async ({ store, login }) => {
    const rows: SavedLogin[] = ['org-x', 'org-y'].map((org, i) => ({ id: String(i + 1), email: 'same@example.invalid', identity: JSON.stringify(['same@example.invalid', org]) }));
    const shown = async () => (await new ProviderRegistry().all(await store.load(), await store.usage())).find((p) => p.provider === 'claude')!.usage;
    const fill = () => store.updateUsage((u) => rememberUsage(u, statusline({ five_hour: [40, RESET] }), undefined, A));
    await login(rows[0].email, 'org-x');
    await fill();
    assert.equal((await shown())?.windows[0].usedPercent, 40);
    // The real login reader and cleanup; only the slot list, process scan and cswap are replaced.
    await withLoginOps('claude', async (real) => {
      const ops = { ...real, list: async () => rows, assertIdle: async () => {},
        switchTo: async (id: string) => { await login(rows[0].email, id === '1' ? 'org-x' : 'org-y'); return true; } };
      assert.deepEqual(await switchLogin('1', ops), { changed: false, id: '1' });
      assert.equal((await shown())?.windows[0].usedPercent, 40, 'no change clears nothing');
      await assert.rejects(switchLogin('2', { ...ops, switchTo: async () => false }), /Verified the original login/);
      assert.equal((await shown())?.windows[0].usedPercent, 40, 'a switch that did nothing clears nothing');

      assert.deepEqual(await switchLogin('2', ops), { changed: true, id: '2' });
      assert.equal(await shown(), undefined);
      assert.equal(windowOf(await store.usage(), A)?.usedPercent, 40);

      // A failed cleanup is reported, and a wrong login is still rolled back.
      const broken = { ...ops, loginChanged: async () => { throw new Error('locked'); } };
      await assert.rejects(switchLogin('1', broken), /Login switched, but/);
      let calls = 0;
      await assert.rejects(switchLogin('2', { ...broken, switchTo: async (id: string) => { await ops.switchTo(id); return ++calls > 1; } }), /Verified the original login/);
      assert.equal(await real.identity(), rows[0].identity);
    });
  }));

test('provider health does not show the percentage of a period that is over', async () => {
  const quota = { [usageKey('claude')]: statusline({ five_hour: [90, secs(-MIN)], seven_day: [30, WEEK] }, ago(5 * MIN)) };
  const state = { version: 5, agents: {}, jobs: {}, teams: {}, messages: {}, delegations: {}, events: [], nextEventSeq: 1 } as never;
  const claude = (await new ProviderRegistry().all(state, quota)).find((p) => p.provider === 'claude')!;
  assert.deepEqual(claude.usage!.windows.map((w) => [w.window, w.usedPercent, w.status]), [['five_hour', undefined, 'reset'], ['seven_day', 30, undefined]]);
});

test('the statusline command and worker events share one account\'s quota across a login change', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmux-claude-retention-'));
  const bin = join(root, 'bin'), cwd = join(root, 'repo'), config = join(root, 'claude');
  const previous = { ...process.env };
  let manager: AgentManager | undefined;
  try {
    for (const folder of [bin, cwd, config]) await mkdir(folder);
    await writeFakeCommand(bin, 'claude', [
      '#!/usr/bin/env node',
      "const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);",
      "if (args[0] === '--version') { console.log('2.1.346 (Claude Code)'); process.exit(0); }",
      "if (args.includes('--help')) { console.log('Usage: --print --output-format --permission-mode --resume'); process.exit(0); }",
      "const email = fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'fake-identity'), 'utf8');",
      "if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email })); process.exit(0); }",
      "fs.readFileSync(0, 'utf8');",
      "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));",
      "console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: " + RESET + ' } }));',
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: 'ok' }));",
    ].join('\n'));
    process.env.PATH = bin + delimiter + dirname(process.execPath);
    process.env.CLAUDE_CONFIG_DIR = config;
    process.env.AGENTMUX_STATE_PATH = join(root, 'state.json');
    for (const name of ['AGENTMUX_CLAUDE_PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) delete process.env[name];
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    const login = (email: string) => writeFile(join(config, 'fake-identity'), email);
    const percent = async () => {
      const usage = currentUsage((await store.usage())[usageKey('claude')]);
      return Object.fromEntries((usage?.windows ?? []).map((w) => [w.window, w.usedPercent]));
    };
    manager = await AgentManager.create(store, undefined);
    const run = manager;
    const work = async () => {
      const { job } = await run.spawn({ provider: 'claude', cwd, prompt: 'test', access: 'read-only', workspace: 'shared' });
      const done = (await run.wait([job.id], 20_000)).jobs[0];
      assert.equal(done.status, 'succeeded', done.error);
    };

    await login('first@example.invalid');
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 40, resets_at: RESET }, seven_day: { used_percentage: 70, resets_at: WEEK } } });
    await runUsageCaptureClaudeHandler({ quiet: true }, { isStdinTTY: () => false, stdin: Readable.from([input]), stdout: () => undefined } as never);
    await work();
    assert.deepEqual(await percent(), { five_hour: 40, seven_day: 70 });

    await login('second@example.invalid');
    await work();
    assert.deepEqual(await percent(), { five_hour: undefined });

    await login('first@example.invalid');
    await work();
    assert.deepEqual(await percent(), { five_hour: 40, seven_day: 70 });
    assert.doesNotMatch(JSON.stringify(await store.usage()), /example\.invalid/, 'no login is stored');
  } finally {
    await manager?.shutdown();
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
});
