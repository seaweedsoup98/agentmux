/** Agent CLI update checks and `agentmux agents update`, the tray's alerts, quota labels, effort names,
 * and the version a catalog was read from. npm and the agent CLIs are fakes; nothing real is reached. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { levelName, levelRank } from '../src/acp/catalog.js';
import {
  AGENT_UPDATE_CHECK_FILE, agentUpdateStatus, checkAgentUpdates, claudeChannel, snapshotAgentUpdates, type AgentUpdateCache,
} from '../src/agent-updates.js';
import { catalogFromOtherVersion, storeCatalog } from '../src/agent-upkeep.js';
import type { RegisteredAgent } from '../src/agents.js';
import { runAgentsUpdateHandler } from '../src/cli/agents-update.js';
import { EXIT_FAILED, EXIT_OK } from '../src/cli/index.js';
import { versionNumber } from '../src/native-version.js';
import { buildAlerts, isUnread, type AlertInput, type TrayAlert } from '../src/tray-alerts.js';
import { defaultPools, poolLabel, windowLabel } from '../src/usage-labels.js';
import { writeFakeCommand } from './helpers.js';
import { captureIo } from './install-machine.js';

const cache = (tags: Partial<Record<'codex' | 'claude', Record<string, string>>>, checkedAt = new Date().toISOString()): AgentUpdateCache =>
  ({ checkedAt, agents: Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, { tags: v }])) });

async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { return await run(); } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test('version numbers are read from each CLI\'s version line', () => {
  assert.equal(versionNumber('codex-cli 0.177.0'), '0.177.0');
  assert.equal(versionNumber('2.1.341 (Claude Code)'), '2.1.341');
  assert.equal(versionNumber('1.5.28'), '1.5.28');
  assert.equal(versionNumber('agy 2.0.0-beta.1'), '2.0.0-beta.1');
  assert.equal(versionNumber('no version here'), undefined);
  assert.equal(versionNumber(undefined), undefined);
});

test('an agent update status compares the installed version with its channel\'s tag', () => {
  const tags = cache({ codex: { latest: '0.177.0' }, claude: { latest: '2.1.345', stable: '2.1.332' } });
  const behind = agentUpdateStatus('codex', 'codex-cli 0.155.1', tags);
  assert.deepEqual([behind.current, behind.latest, behind.available, behind.checkable], ['0.155.1', '0.177.0', true, true]);
  assert.equal(agentUpdateStatus('codex', 'codex-cli 0.177.0', tags).available, false);
  // Claude Code on the stable channel is not offered the latest tag.
  const stable = agentUpdateStatus('claude', '2.1.341 (Claude Code)', tags, 'stable');
  assert.deepEqual([stable.latest, stable.available], ['2.1.332', false]);
  assert.equal(agentUpdateStatus('claude', '2.1.341 (Claude Code)', tags).available, true);
  // Antigravity publishes no version to compare with.
  const agy = agentUpdateStatus('antigravity', '1.5.28', tags);
  assert.deepEqual([agy.current, agy.checkable, agy.available, agy.checkedAt], ['1.5.28', false, false, null]);
  // Not installed, never checked, and a failed check never claim an update.
  assert.equal(agentUpdateStatus('codex', undefined, tags).available, false);
  assert.equal(agentUpdateStatus('codex', 'codex-cli 0.155.1', undefined).available, false);
  const failed = agentUpdateStatus('codex', 'codex-cli 0.155.1', { checkedAt: 'x', agents: { codex: { error: 'npm view failed' } } });
  assert.deepEqual([failed.available, failed.error], [false, 'npm view failed']);
  // A prerelease tag is not an update.
  assert.equal(agentUpdateStatus('codex', 'codex-cli 0.177.0', cache({ codex: { latest: '0.178.0-alpha.1' } })).available, false);
});

test('npm is asked once per 6 hours for both packages, and again with refresh', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-agent-updates-'));
  await withEnv({ AGENTMUX_HOME: home }, async () => {
    const asked: string[] = [];
    const fetch = async (name: string) => { asked.push(name); return { tags: { latest: name.includes('codex') ? '0.178.0' : '2.1.400' } }; };
    const first = await checkAgentUpdates({ fetch });
    assert.equal(first.cached, false);
    assert.deepEqual(asked.sort(), ['@anthropic-ai/claude-code', '@openai/codex']);
    assert.equal(first.agents.codex?.tags?.latest, '0.178.0');
    const stored = JSON.parse(await readFile(join(home, AGENT_UPDATE_CHECK_FILE), 'utf8'));
    assert.equal(stored.agents.claude.tags.latest, '2.1.400');
    assert.equal((await checkAgentUpdates({ fetch })).cached, true);
    assert.equal(asked.length, 2);
    await checkAgentUpdates({ fetch, refresh: true });
    assert.equal(asked.length, 4);
  });
});

test('the snapshot only reads the answers and starts one background check when they are stale', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-agent-updates-'));
  await withEnv({ AGENTMUX_HOME: home }, async () => {
    let started = 0;
    const statuses = await snapshotAgentUpdates({ codex: 'codex-cli 0.155.1' }, () => { started++; });
    assert.equal(started, 1);
    assert.equal(statuses.find((s) => s.provider === 'codex')?.available, false);
    await snapshotAgentUpdates({ codex: 'codex-cli 0.155.1' }, () => { started++; });
    assert.equal(started, 1, 'the startedAt marker holds off another check');
    const old = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
    await writeFile(join(home, AGENT_UPDATE_CHECK_FILE), JSON.stringify({ ...cache({ codex: { latest: '0.177.0' } }, old) }));
    const later = await snapshotAgentUpdates({ codex: 'codex-cli 0.155.1' }, () => { started++; });
    assert.equal(started, 2);
    assert.equal(later.find((s) => s.provider === 'codex')?.available, true, 'a stale answer is still shown');
  });
});

test('Claude Code\'s channel comes from its autoUpdatesChannel setting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentmux-claude-config-'));
  assert.equal(await claudeChannel({ CLAUDE_CONFIG_DIR: dir }), 'latest');
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ autoUpdatesChannel: 'stable' }));
  assert.equal(await claudeChannel({ CLAUDE_CONFIG_DIR: dir }), 'stable');
  await writeFile(join(dir, 'settings.json'), '{not json');
  assert.equal(await claudeChannel({ CLAUDE_CONFIG_DIR: dir }), 'latest');
});

const provider = (kind: 'codex' | 'claude' | 'antigravity', over: Partial<AlertInput['providers'][number]> = {}) =>
  ({ provider: kind, installed: true, loginRequired: false, installHint: null, executable: null, warnings: [], ...over });
const noUpdate = { current: '0.7.1', latest: '0.7.1', available: false, checkedAt: null };
const input = (over: Partial<AlertInput>): AlertInput => ({
  inUse: ['codex', 'claude', 'antigravity'], providers: [provider('codex'), provider('claude'), provider('antigravity')],
  agentUpdates: [], agentmuxUpdate: noUpdate, failures: [], hostProblems: [], problems: [], ...over,
});

test('nothing to do makes no alert', () => {
  assert.deepEqual(buildAlerts(input({})), []);
});

test('sign-in, a missing CLI and a setting to fix are actions with what to do', () => {
  const codexExe = join(tmpdir(), 'bin', 'codex.exe');
  const alerts = buildAlerts(input({
    providers: [
      provider('codex', { loginRequired: true, executable: codexExe }),
      provider('claude', { installed: false, installHint: 'npm install -g @anthropic-ai/claude-code' }),
      provider('antigravity', { loginRequired: true, warnings: ['AGENTMUX_AGY_PATH points to a missing file (C:\\old\\agy.exe); using C:\\bin\\agy.exe from PATH. Remove or update the variable.'] }),
    ],
  }));
  const byId = Object.fromEntries(alerts.map((a) => [a.id, a]));
  assert.equal(byId['login:codex']!.level, 'action');
  assert.equal(byId['login:codex']!.title, 'Codex needs sign-in');
  assert.deepEqual(byId['login:codex']!.action, { label: 'Sign in', kind: 'command', args: [codexExe, 'login'] });
  // Without a discovered absolute executable nothing is run: the tray would look a bare name up where it runs.
  assert.deepEqual(byId['login:antigravity']!.action, { label: 'Open Agents', kind: 'agents' });
  assert.equal(byId['not-installed:claude']!.title, 'Claude Code is not installed');
  assert.match(byId['not-installed:claude']!.detail!, /npm install -g @anthropic-ai\/claude-code/);
  assert.equal(byId['not-installed:claude']!.action?.kind, 'agents');
  const warning = alerts.find((a) => a.id.startsWith('warning:antigravity:'))!;
  assert.equal(warning.level, 'action');
  assert.ok(warning.title.length <= 'Antigravity: '.length + 80);
  assert.match(warning.detail!, /Remove or update the variable/);
});

test('a CLI that fails to start is not called missing', () => {
  const alerts = buildAlerts(input({
    providers: [provider('codex', { installed: false, installation: 'broken', error: 'installed but fails to start: timed out while running codex --version' })],
  }));
  assert.deepEqual(alerts.map((a) => [a.id, a.title]), [['broken:codex', 'Codex fails to start']]);
  assert.match(alerts[0]!.detail!, /timed out while running codex --version/);
});

test('agents not in use make no alert, and updates are their own level', () => {
  const alerts = buildAlerts(input({
    inUse: ['codex'],
    providers: [provider('codex'), provider('claude', { loginRequired: true }), provider('antigravity', { installed: false })],
    agentUpdates: [
      { provider: 'codex', current: '0.155.1', latest: '0.177.0', available: true, checkable: true, checkedAt: 'x' },
      { provider: 'claude', current: '2.1.300', latest: '2.1.341', available: true, checkable: true, checkedAt: 'x' },
    ],
    agentmuxUpdate: { current: '0.7.1', latest: '0.7.2', available: true, checkedAt: 'x' },
  }));
  assert.deepEqual(alerts.map((a) => [a.id, a.level]), [['agent-update:codex:0.177.0', 'update'], ['agentmux-update:0.7.2', 'update']]);
  assert.deepEqual(alerts[0]!.action, { label: 'Update', kind: 'agentmux', args: ['agents', 'update', 'codex'] });
  assert.deepEqual(alerts[1]!.action, { label: 'Update', kind: 'agentmux', args: ['update'] });
  assert.equal(alerts[0]!.title, 'Codex 0.177.0 is available');
});

const failure = (id: string, finishedAt = '2026-12-18T08:00:00.000Z') =>
  ({ id, agentName: null, provider: 'codex', status: 'failed', finishedAt, error: 'Quota exhausted', failureCode: 'QUOTA_EXHAUSTED', action: 'Wait for reset' });

test('failed jobs are one error named by the newest, and AgentMux\'s own problems come first', () => {
  const alerts = buildAlerts(input({
    failures: [failure('j9'), failure('j3')],
    problems: [{ id: 'broker', title: 'The AgentMux broker did not answer', detail: 'timeout' }],
    hostProblems: [{ host: 'claude', text: 'Claude Code launches AgentMux 0.6.0 (x). Run agentmux setup from this version, then fully quit and reopen it.' }],
  }));
  assert.deepEqual(alerts.map((a) => [a.id, a.level]), [['broker', 'error'], ['host:claude', 'action'], ['failures:j9', 'error']]);
  assert.equal(alerts[2]!.title, '2 unread failed jobs');
  assert.match(alerts[2]!.detail!, /Codex \(j9\) failed: Quota exhausted\n {2}What to do: Wait for reset/);
  // View opens the newest unread job in the Jobs tab.
  assert.deepEqual(alerts[2]!.action, { label: 'View', kind: 'jobs', args: ['j9'] });
  assert.deepEqual(alerts[1]!.action, { label: 'Run setup', kind: 'agentmux', args: ['setup'] });
});

test('read failures are not counted again: the alert counts the unread ones and is new only for a new failure', () => {
  const at = (minute: number) => '2026-12-18T08:' + String(minute).padStart(2, '0') + ':00.000Z';
  const three = [failure('j3', at(12)), failure('j2', at(11)), failure('j1', at(10))];
  const failed = (failures: AlertInput['failures'], seen?: AlertInput['seen']) =>
    buildAlerts(input({ failures, ...(seen ? { seen } : {}) })).filter((a) => a.id.startsWith('failures:'));
  const shown = (alert: TrayAlert | undefined) => alert && [alert.id, alert.title, alert.detail!.match(/\(j\d\)/g)!.join(' '), alert.action!.args![0]];

  assert.deepEqual(shown(failed(three)[0]), ['failures:j3', '3 unread failed jobs', '(j3) (j2) (j1)', 'j3']);
  // Opening one reads it alone. The id stays, so the tray does not announce the alert again.
  assert.deepEqual(shown(failed(three, { readJobs: ['j3'] })[0]), ['failures:j3', '2 unread failed jobs', '(j2) (j1)', 'j2']);
  // Dismissed up to the newest shown (×, Dismiss all, Mark all read): nothing is left.
  assert.deepEqual(failed(three, { failuresThrough: at(12) }), []);
  assert.deepEqual(failed(three, { readJobs: ['j1', 'j2', 'j3'] }), []);
  // Before, a fourth failure made a new alert that counted all four again. Now only the unread one is in it.
  const four = [failure('j4', at(16)), ...three];
  assert.deepEqual(shown(failed(four, { failuresThrough: at(12) })[0]), ['failures:j4', '1 unread failed job', '(j4)', 'j4']);
  assert.deepEqual(shown(failed(four, { failuresThrough: at(11), readJobs: ['j4'] })[0]), ['failures:j4', '1 unread failed job', '(j3)', 'j3']);
  // A time that cannot be read marks nothing read.
  assert.equal(failed(four, { failuresThrough: 'yesterday' })[0]!.title, '4 unread failed jobs');
  assert.equal(isUnread(four[0]!, { failuresThrough: at(16) }), false);
});

test('a dismissed update stays offered but is marked; a newer version is not', () => {
  const alerts = buildAlerts(input({
    agentUpdates: [{ provider: 'codex', current: '0.155.1', latest: '0.177.0', available: true, checkable: true, checkedAt: 'x' }],
    agentmuxUpdate: { current: '0.7.1', latest: '0.7.2', available: true, checkedAt: 'x' },
    providers: [provider('codex'), provider('claude', { loginRequired: true }), provider('antigravity')],
    seen: { updates: ['agent-update:codex:0.176.0', 'agentmux-update:0.7.2', 'login:claude'] },
  }));
  assert.deepEqual(alerts.map((a) => [a.id, a.dismissed ?? false]),
    [['login:claude', false], ['agent-update:codex:0.177.0', false], ['agentmux-update:0.7.2', true]]);
});

test('quota windows and pools get names a person reads', () => {
  assert.equal(windowLabel('primary', 300), '5h');
  assert.equal(windowLabel('secondary', 10080), 'Week');
  assert.equal(windowLabel('seven_day'), 'Week');
  assert.equal(windowLabel('five_hour'), '5h');
  assert.equal(windowLabel('weekly', 10080), 'Week');
  assert.equal(windowLabel('monthly', 43200), 'Month');
  assert.equal(windowLabel('custom', 180), '3h');
  assert.equal(windowLabel('custom', 2880), '2d');
  assert.equal(windowLabel('spend_limit'), 'Spend');
  assert.equal(windowLabel('odd'), 'odd');
  assert.equal(poolLabel('codex', 'codex'), null);
  assert.equal(poolLabel('claude', 'claude'), null);
  assert.equal(poolLabel('antigravity', 'gemini'), 'Gemini');
  assert.equal(poolLabel('antigravity', 'claude-gpt'), 'Claude/GPT');
  assert.equal(poolLabel('antigravity', 'flash'), 'Flash');
  assert.equal(poolLabel('codex', null), null);
});

test('an agent\'s usage is summed up by the pools its defaults for new jobs use', () => {
  const orchestrator = (planner: string, executor: string) => ({ model: 'gemini-pro-orchestrator-neon', orchestrator: { planner, executor } });
  assert.deepEqual(defaultPools('antigravity', orchestrator('Gemini 4 Neon (High)', 'Gemini 4 Hydrogen (High)')), ['gemini']);
  assert.deepEqual(defaultPools('antigravity', orchestrator('Gemini 4 Neon (High)', 'Claude Sonnet 5.5')), ['gemini', 'claude-gpt']);
  assert.deepEqual(defaultPools('antigravity', { model: 'gemini-pro-orchestrator' }), ['gemini']);
  assert.deepEqual(defaultPools('antigravity', { model: 'claude-opus-5-5' }), ['claude-gpt']);
  assert.deepEqual(defaultPools('antigravity', { model: 'gpt-oss-120b' }), ['claude-gpt']);
  // Not known: every pool counts, as before.
  assert.equal(defaultPools('antigravity', { model: 'something-new' }), null);
  assert.equal(defaultPools('antigravity', {}), null);
  assert.equal(defaultPools('antigravity', undefined), null);
  assert.equal(defaultPools('codex', { model: 'gpt-5.5' }), null);
});

test('every effort has a display name and a place in the order', () => {
  assert.equal(levelName('ultra'), 'Ultra');
  assert.equal(levelName('xhigh'), 'Extra high');
  assert.equal(levelName('turbo'), 'Turbo');
  assert.ok(levelRank('max') < levelRank('ultra'));
  assert.ok(levelRank('ultra') < levelRank('turbo'));
});

test('a catalog read from another CLI version, or from an unrecorded one, is read again', () => {
  assert.equal(catalogFromOtherVersion({ nativeVersion: '0.177.0' }, 'codex-cli 0.177.0'), false);
  assert.equal(catalogFromOtherVersion({ nativeVersion: '0.155.1' }, 'codex-cli 0.177.0'), true);
  assert.equal(catalogFromOtherVersion({}, 'codex-cli 0.177.0'), true);
  assert.equal(catalogFromOtherVersion({ nativeVersion: '0.155.1' }, undefined), false, 'an unknown installed version changes nothing');
  const agent = { id: 'codex', kind: 'codex', enabled: true, transport: 'app-server', defaults: {}, catalogProbeFailedAt: 'x', registeredAt: 'x', updatedAt: 'x' } as RegisteredAgent;
  const catalog = { models: [{ value: 'm', name: 'M' }], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: 'x' };
  storeCatalog(agent, { catalog, transport: 'app-server', source: 'codex-app-server' }, 'codex-cli 0.177.0');
  assert.equal(agent.nativeVersion, '0.177.0', 'the known version stands in when the probe could not read one');
  assert.equal(agent.catalogProbeFailedAt, undefined);
  storeCatalog(agent, { catalog, transport: 'app-server', source: 'codex-app-server', nativeVersion: '0.178.0' }, 'codex-cli 0.177.0');
  assert.equal(agent.nativeVersion, '0.178.0');
});

/** A fake codex whose version is a file that `codex update` rewrites. */
async function fakeCodex(): Promise<{ root: string; path: string; env: Record<string, string> }> {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-agents-update-'));
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  const versionFile = join(root, 'version.txt');
  await writeFile(versionFile, '0.155.1');
  await writeFakeCommand(bin, 'codex', [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const file = ' + JSON.stringify(versionFile) + ';',
    "if (process.argv.includes('--version')) { console.log('codex-cli ' + fs.readFileSync(file, 'utf8').trim()); process.exit(0); }",
    "if (process.argv[2] === 'update') { fs.writeFileSync(file, '0.177.0'); console.log('Updated Codex to 0.177.0'); process.exit(0); }",
    'process.exit(9);',
  ].join('\n'));
  const path = join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  return { root, path, env: { AGENTMUX_CODEX_PATH: path, AGENTMUX_STATE_PATH: join(root, 'amx', 'state.json'), AGENTMUX_AGENT_ID: undefined as unknown as string } };
}

test('agents update runs the CLI\'s own update and reports the new version', async () => {
  const fake = await fakeCodex();
  await withEnv(fake.env, async () => {
    const out = captureIo();
    const code = await runAgentsUpdateHandler({ kinds: ['codex'], check: false, refresh: false, json: true }, out.io);
    assert.equal(code, EXIT_OK, out.stderr);
    const result = JSON.parse(out.stdout);
    assert.deepEqual([result.updated, result.from, result.to, result.kind], [true, '0.155.1', '0.177.0', 'codex']);
    assert.match(out.stderr, /Updated Codex to 0\.177\.0/, 'the CLI\'s own output goes to stderr under --json');
    // Run again: nothing changes, and that is not a failure.
    const again = captureIo();
    assert.equal(await runAgentsUpdateHandler({ kinds: ['codex'], check: false, refresh: false, json: false }, again.io, { run: async () => 0 }), EXIT_OK);
    assert.match(again.stdout, /Codex is still 0\.177\.0/);
  });
});

test('agents update takes several agents and updates them one after another', async () => {
  const fake = await fakeCodex();
  await withEnv({ ...fake.env, AGENTMUX_CLAUDE_PATH: fake.path }, async () => {
    const versions: Record<string, string> = { codex: '0.155.1', claude: '2.1.300' };
    const ran: string[] = [];
    let running = 0;
    const run = async (command: string) => {
      const kind = ran.length ? 'claude' : 'codex';
      ran.push(kind);
      assert.equal(running++, 0, 'one update at a time');
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      if (kind === 'claude') return 3;
      versions.codex = '0.177.0';
      return 0;
    };
    const out = captureIo();
    const code = await runAgentsUpdateHandler({ kinds: ['codex', 'claude', 'codex'], check: false, refresh: false, json: true }, out.io,
      { run, version: async (kind) => versions[kind] });
    assert.equal(code, EXIT_FAILED);
    assert.deepEqual(ran, ['codex', 'claude']);
    const result = JSON.parse(out.stdout);
    assert.equal(result.ok, false);
    assert.deepEqual(result.agents.map((a: any) => [a.kind, a.ok, a.updated, a.from, a.to]),
      [['codex', true, true, '0.155.1', '0.177.0'], ['claude', false, false, '2.1.300', '2.1.300']]);
    // What went wrong is in the JSON too, for the tray to show.
    assert.match(result.agents[0].message, /^Updated Codex 0\.155\.1 to 0\.177\.0\./);
    assert.match(result.agents[1].message, /update failed \(exit code 3\)/);
  });
});

test('agents update refuses while the agent has a running job, and from a worker', async () => {
  const fake = await fakeCodex();
  await withEnv(fake.env, async () => {
    const now = new Date().toISOString();
    await mkdir(join(fake.root, 'amx'), { recursive: true });
    await writeFile(fake.env.AGENTMUX_STATE_PATH, JSON.stringify({
      version: 5, teams: {}, messages: {}, delegations: {}, events: [], nextEventSeq: 1,
      agents: { a1: { id: 'a1', provider: 'codex', cwd: fake.root, access: 'read-only', status: 'running', activeJobId: 'j1', latestJobId: 'j1', createdAt: now, updatedAt: now } },
      jobs: { j1: { id: 'j1', agentId: 'a1', status: 'running', createdAt: now, startedAt: now } },
    }));
    let ran = false;
    const out = captureIo();
    const code = await runAgentsUpdateHandler({ kinds: ['codex'], check: false, refresh: false, json: false }, out.io, { run: async () => { ran = true; return 0; } });
    assert.equal(code, EXIT_FAILED);
    assert.equal(ran, false);
    assert.match(out.stderr, /Codex has 1 running or queued job\. Update it after it finishes/);
    // Another agent is not held up by it.
    const other = captureIo();
    await withEnv({ AGENTMUX_CLAUDE_PATH: fake.path }, async () => {
      assert.equal(await runAgentsUpdateHandler({ kinds: ['claude'], check: false, refresh: false, json: false }, other.io, { run: async () => 0, version: async () => '2.1.341' }), EXIT_OK);
    });
  });
  await withEnv({ AGENTMUX_AGENT_ID: 'a1' }, async () => {
    const out = captureIo();
    assert.equal(await runAgentsUpdateHandler({ kinds: ['codex'], check: false, refresh: false, json: false }, out.io, { run: async () => 0 }), EXIT_FAILED);
    assert.match(out.stderr, /A worker cannot update agent CLIs/);
  });
});

test('agents update --check lists every agent with what to do', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-agent-updates-'));
  await withEnv({ AGENTMUX_HOME: home }, async () => {
    const out = captureIo();
    const versions: Record<string, string> = { codex: '0.155.1', claude: '2.1.341', antigravity: '1.5.28' };
    const code = await runAgentsUpdateHandler({ check: true, refresh: false, json: false }, out.io, {
      fetch: async (name) => ({ tags: { latest: name.includes('codex') ? '0.177.0' : '2.1.341' } }),
      version: async (kind) => versions[kind],
    });
    assert.equal(code, EXIT_OK, out.stderr);
    assert.match(out.stdout, /Codex 0\.155\.1: 0\.177\.0 is available\. Run agentmux agents update codex\./);
    assert.match(out.stdout, /Claude Code 2\.1\.341: up to date \(latest 2\.1\.341\)\./);
    assert.match(out.stdout, /Antigravity 1\.5\.28: publishes no version to compare with/);
    const failed = captureIo();
    assert.equal(await runAgentsUpdateHandler({ kinds: ['codex'], check: true, refresh: true, json: true }, failed.io, {
      fetch: async () => ({ error: 'npm view @openai/codex dist-tags failed: offline' }), version: async () => '0.155.1',
    }), EXIT_FAILED);
    const json = JSON.parse(failed.stdout);
    assert.equal(json.agents.length, 1);
    assert.match(json.agents[0].error, /offline/);
  });
  await assert.rejects(runAgentsUpdateHandler({ check: false, refresh: false, json: false }, captureIo().io), /Name the agent to update/);
  await assert.rejects(runAgentsUpdateHandler({ kinds: ['codex'], check: false, refresh: true, json: false }, captureIo().io), /--refresh applies only with --check/);
});

test('a registered agent whose CLI changed version has its catalog read again, once per version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-catalog-version-'));
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  const versionFile = join(root, 'version.txt');
  await writeFile(versionFile, '2.1.341');
  await writeFakeCommand(bin, 'claude', [
    '#!/usr/bin/env node',
    "if (process.argv.includes('--version')) { console.log(require('node:fs').readFileSync(" + JSON.stringify(versionFile) + ", 'utf8').trim() + ' (Claude Code)'); process.exit(0); }",
    'process.exit(9);',
  ].join('\n'));
  const path = join(root, 'agents.json');
  const old = { models: [{ value: 'old-model', name: 'Old' }], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: '2026-01-01T00:00:00.000Z' };
  await writeFile(path, JSON.stringify({ version: 1, agents: { claude: {
    id: 'claude', kind: 'claude', enabled: true, transport: 'cli', defaults: { model: 'opus' }, catalog: old, catalogVersion: 2,
    nativeVersion: '2.1.300', registeredAt: old.observedAt, updatedAt: old.observedAt,
  } } }));
  const { ensureCurrentCatalogs } = await import('../src/agent-upkeep.js');
  const read = async () => JSON.parse(await readFile(path, 'utf8')).agents.claude;
  await withEnv({ AGENTMUX_CLAUDE_PATH: join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude') }, async () => {
    // The same version as recorded: nothing is probed.
    await ensureCurrentCatalogs(path, undefined, { claude: '2.1.300 (Claude Code)' });
    assert.equal((await read()).catalog.observedAt, old.observedAt);
    // Another installed version: read again, and its version recorded.
    await ensureCurrentCatalogs(path, undefined, { claude: '2.1.341 (Claude Code)' });
    const after = await read();
    assert.equal(after.nativeVersion, '2.1.341');
    assert.ok(after.catalog.models.some((m: { value: string }) => m.value === 'opus'));
    const firstRead = after.catalog.observedAt;
    await ensureCurrentCatalogs(path, undefined, { claude: '2.1.341 (Claude Code)' });
    assert.equal((await read()).catalog.observedAt, firstRead, 'one read per version');
    // A later update in the same (long-lived) process is noticed too.
    await writeFile(versionFile, '2.1.345');
    await new Promise((r) => setTimeout(r, 5));
    await ensureCurrentCatalogs(path, undefined, { claude: '2.1.345 (Claude Code)' });
    assert.equal((await read()).nativeVersion, '2.1.345');
  });
});
