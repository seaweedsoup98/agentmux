/** The install item table: setup converges (a second run changes nothing), upgrades an AgentMux 0.6
 * layout, never asks a host's `mcp list`/`mcp get` from status or doctor (J8), prints commands for
 * how it was launched, keeps 2 backups, and removes every item while leaving other entries alone.
 * Every run uses a temp home, fake host CLIs and a fake Windows shell (no registry, no Start menu). */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { brokerEndpoint, brokerTokenPath, ensureBrokerToken } from '../src/broker-protocol.js';
import { runCli } from '../src/cli.js';
import { formatSetup } from '../src/cli/handlers.js';
import { EXIT_OK, type CliIo } from '../src/cli/index.js';
import { formatCommand } from '../src/cli/shell-quote.js';
import { CODEX_FORWARDED_ENV, LEGACY_CHANNEL_ENV } from '../src/install/env.js';
import { BACKUPS_KEPT, backupFolder, legacyBackups, pruneBackups, writeSharedConfig } from '../src/install/files.js';
import { pluginState } from '../src/install/host-config.js';
import { INSTALL_ITEMS, checkItems, createInstallContext, mcpItems, statuslineItem } from '../src/install/items.js';
import { agentmuxCommand, launchFrom, overrideLaunch, type Launch } from '../src/install/launch.js';
import type { WindowsShell } from '../src/install/windows.js';
import { runSetup, type SetupOptions } from '../src/setup.js';
import { writeFakeCommand } from './helpers.js';

const NL = 'String.fromCharCode(10)';

/** A host CLI that logs every call and, like the real one, writes its config on `mcp add`. */
function fakeHost(name: 'codex' | 'claude' | 'agy', log: string, options: { loggedIn?: boolean; broken?: boolean; pluginList?: string; pluginDelayMs?: number } = {}): string {
  return [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const args = process.argv.slice(2);',
    'const NL = ' + NL + ';',
    'fs.appendFileSync(' + JSON.stringify(log) + ', ' + JSON.stringify(name) + " + ' ' + JSON.stringify(args) + NL);",
    'const home = process.env.USERPROFILE || process.env.HOME;',
    options.broken ? "console.error('Error: config load failure'); process.exit(1);" : '',
    name === 'codex' ? [
      "if (args[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0); }",
      "if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }",
      "if (args[0] === 'mcp' && args[1] === 'add') {",
      "  const sep = args.indexOf('--');",
      "  const file = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');",
      '  fs.mkdirSync(path.dirname(file), { recursive: true });',
      "  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';",
      "  fs.writeFileSync(file, before + (before && !before.endsWith(NL) ? NL : '') + '[mcp_servers.' + args[2] + ']' + NL + 'command = ' + JSON.stringify(args[sep + 1]) + NL + 'args = ' + JSON.stringify(args.slice(sep + 2)) + NL);",
      '  process.exit(0);',
      '}',
    ].join('\n') : '',
    name === 'claude' ? [
      "if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }",
      "if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: " + (options.loggedIn !== false) + ", authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }",
      "if (args[0] === 'mcp' && args[1] === 'add') {",
      "  const sep = args.indexOf('--');",
      "  const file = path.join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json');",
      "  const value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};",
      "  value.mcpServers = Object.assign({}, value.mcpServers, { [args[sep - 1]]: { type: 'stdio', command: args[sep + 1], args: args.slice(sep + 2), env: {} } });",
      '  fs.writeFileSync(file, JSON.stringify(value, null, 2));',
      '  process.exit(0);',
      '}',
    ].join('\n') : '',
    name === 'agy' ? [
      "if (args[0] === '--version') { console.log('agy 1.5.20'); process.exit(0); }",
      "if (args[0] === 'plugin' && args[1] === 'list') {",
      '  setTimeout(() => { console.log(' + JSON.stringify(options.pluginList ?? '') + '); process.exit(0); }, ' + (options.pluginDelayMs ?? 0) + ');',
      '  return;',
      '}',
    ].join('\n') : '',
    'process.exit(0);',
  ].join('\n');
}

function fakeWindows(startMenu: string, run: Record<string, string> = {}) {
  const calls: string[] = [];
  const shell: WindowsShell = {
    startMenuDir: () => startMenu,
    async readRunValues(names) { calls.push('read'); return Object.fromEntries(names.filter((n) => n in run).map((n) => [n, run[n]!])); },
    async setRunValue(name, value) { calls.push('set ' + name); run[name] = value; },
    async deleteRunValues(names) {
      calls.push('delete ' + names.join(','));
      const gone = names.filter((n) => n in run);
      for (const n of gone) delete run[n];
      return gone;
    },
    async createShortcut(path) { calls.push('shortcut ' + basename(path)); await writeFile(path, 'shortcut'); },
    async stopTray() { calls.push('stop'); },
    startTray() { calls.push('start'); },
  };
  return { shell, calls, run };
}

interface Machine {
  root: string; home: string; bin: string; amx: string; pkg: string; log: string; startMenu: string;
  env: Record<string, string | undefined>; launch: Launch; runtime: { command: string; args: string[]; source: 'local' };
}

async function machine(prefix: string, launchKind: 'global' | 'npx' = 'global'): Promise<Machine> {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-items-' + prefix + '-'));
  const home = join(root, 'home'), bin = join(root, 'bin'), amx = join(root, 'amx');
  const pkg = launchKind === 'npx' ? join(root, '_npx', 'a1', 'node_modules', '@jiho.ko', 'agentmux') : join(root, 'agentmux');
  const startMenu = join(root, 'Start Menu');
  for (const dir of [home, bin, amx, startMenu, join(pkg, 'tray', 'win-x64'), join(pkg, 'dist')]) await mkdir(dir, { recursive: true });
  await writeFile(join(pkg, 'tray', 'win-x64', 'agentmux-tray.exe'), 'tray 0.7');
  await writeFile(join(pkg, 'dist', 'index.js'), '');
  return {
    root, home, bin, amx, pkg, startMenu, log: join(root, 'cli.log'),
    env: {
      PATH: bin + delimiter + dirname(process.execPath), HOME: home, USERPROFILE: home, APPDATA: join(root, 'AppData'),
      AGENTMUX_HOME: amx, AGENTMUX_STATE_PATH: join(amx, 'state.json'), CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined,
      AGENTMUX_CODEX_PATH: undefined, AGENTMUX_CLAUDE_PATH: undefined, AGENTMUX_AGY_PATH: undefined,
    },
    launch: { kind: launchKind, packageName: '@jiho.ko/agentmux', version: '0.7.0-test', packageRoot: pkg },
    runtime: { command: process.execPath, args: [join(pkg, 'dist', 'index.js')], source: 'local' },
  };
}

/** Run with the machine's environment and launch; both are restored afterwards. */
async function on<T>(m: Machine, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(m.env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  overrideLaunch(m.launch);
  try { return await fn(); } finally {
    overrideLaunch(undefined);
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

function setupOptions(m: Machine, windows: WindowsShell, extra: Partial<SetupOptions> = {}): SetupOptions {
  return { yes: true, homeDir: m.home, runtime: m.runtime, registerAgents: false, claudeStatusline: true, platform: 'win32', windows, statePath: join(m.amx, 'state.json'), ...extra };
}

const paths = (m: Machine) => ({
  codex: join(m.home, '.codex', 'config.toml'),
  claude: join(m.home, '.claude.json'),
  settings: join(m.home, '.claude', 'settings.json'),
  agy: join(m.home, '.gemini', 'config', 'mcp_config.json'),
  profile: join(m.home, '.gemini', 'config', 'agents', 'agentmux-readonly.md'),
  codexSkill: join(m.home, '.agents', 'skills', 'agentmux-orchestrate', 'SKILL.md'),
  claudeSkill: join(m.home, '.claude', 'skills', 'agentmux-orchestrate', 'SKILL.md'),
  agySkill: join(m.home, '.gemini', 'config', 'skills', 'agentmux-orchestrate', 'SKILL.md'),
  trayExe: join(m.amx, 'tray', 'agentmux-tray.exe'),
  trayConfig: join(m.amx, 'tray', 'agentmux-tray.json'),
  shortcut: join(m.startMenu, 'AgentMux.lnk'),
});

async function snapshot(m: Machine): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [name, path] of Object.entries(paths(m))) out[name] = await readFile(path, 'utf8').catch(() => null);
  return out;
}

async function hosts(m: Machine, options: Parameters<typeof fakeHost>[2] = {}) {
  for (const name of ['codex', 'claude', 'agy'] as const) await writeFakeCommand(m.bin, name, fakeHost(name, m.log, options));
}

function captureIo() {
  let stdout = '', stderr = '';
  const io: CliIo = { stdout(t) { stdout += t; }, stderr(t) { stderr += t; }, isStdinTTY: () => false };
  return { io, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

test('setup installs every item, and a second run changes nothing', async () => {
  const m = await machine('twice');
  await hosts(m);
  const win = fakeWindows(m.startMenu);
  try {
    await on(m, async () => {
      const first = await runSetup(setupOptions(m, win.shell));
      assert.equal(first.ok, true, JSON.stringify([first.actions, first.extras]));
      assert.deepEqual(first.actions.map((a) => [a.host, a.status]), [['codex', 'configured'], ['claude', 'configured'], ['antigravity', 'configured']]);
      assert.equal(first.changed, true);
      assert.match(formatSetup(first), /fully quit and reopen Codex, Claude Code, Antigravity/);
      // --yes installs the tray on Windows, starting with Windows, under the 0.7 names.
      assert.deepEqual(win.run, { AgentMux: '"' + paths(m).trayExe + '"' });
      assert.ok(existsSync(paths(m).shortcut));
      assert.ok(win.calls.includes('start'));
      const ctx = createInstallContext({ homeDir: m.home, runtime: m.runtime, launch: m.launch, platform: 'win32', windows: win.shell });
      const items = await checkItems(ctx);
      assert.deepEqual(items.filter((i) => i.state !== 'installed').map((i) => i.id + ': ' + i.detail), []);
      assert.deepEqual(items.map((i) => i.id), INSTALL_ITEMS.map((i) => i.id));
      const codex = await readFile(paths(m).codex, 'utf8');
      for (const name of CODEX_FORWARDED_ENV) assert.ok(codex.includes('"' + name + '"'), name);

      const before = await snapshot(m);
      const logBefore = await readFile(m.log, 'utf8');
      win.calls.length = 0;
      const second = await runSetup(setupOptions(m, win.shell));
      assert.equal(second.ok, true);
      assert.equal(second.changed, false, JSON.stringify([second.actions, second.extras]));
      assert.deepEqual(second.actions.map((a) => [a.status, a.detail]), [['unchanged', 'up to date'], ['unchanged', 'up to date'], ['unchanged', 'up to date']]);
      assert.deepEqual(second.backups, []);
      assert.deepEqual(await snapshot(m), before);
      const calls = (await readFile(m.log, 'utf8')).slice(logBefore.length);
      assert.doesNotMatch(calls, /\["mcp"|\["plugin","(?:install|add|marketplace|enable|uninstall)"/);
      assert.deepEqual(win.calls.filter((c) => c !== 'read'), [], 'the registry, Start menu and tray process are left alone');
      assert.doesNotMatch(formatSetup(second), /fully quit/);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('setup upgrades an AgentMux 0.6 layout: launch paths, channel switch, tray names and old backups', async () => {
  const m = await machine('upgrade');
  await hosts(m);
  const p = paths(m);
  const old = join(m.root, 'old-0.6', 'dist', 'index.js');
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, '');
  await writeFile(join(m.root, 'old-0.6', 'package.json'), JSON.stringify({ name: '@jiho.ko/agentmux', version: '0.6.0' }));
  await mkdir(dirname(p.codex), { recursive: true });
  await writeFile(p.codex, 'model = "custom"\n[mcp_servers.agentmux]\ncommand = "node"\nargs = [' + JSON.stringify(old) + ']\n' +
    'env_vars = ["AGENTMUX_AGENT_ID", "' + LEGACY_CHANNEL_ENV + '"]\n[mcp_servers.agentmux.tools.spawn]\napproval_mode = "approve"\n\n[mcp_servers.other]\ncommand = "other"\n');
  await writeFile(p.codex + '.agentmux-backup-2026-01-01T00-00-00-000Z', 'old backup');
  await writeFile(p.claude, JSON.stringify({ projects: { x: 1 }, mcpServers: { other: { command: 'other' }, agentmux: { type: 'stdio', command: 'node', args: [old], env: { [LEGACY_CHANNEL_ENV]: '1', KEEP: 'x' } } } }));
  await writeFile(p.claude + '.agentmux-backup-1', 'old backup');
  await mkdir(dirname(p.agy), { recursive: true });
  await writeFile(p.agy, JSON.stringify({ mcpServers: { agentmux: { command: 'node', args: [old], env: { [LEGACY_CHANNEL_ENV]: '1' } } } }));
  await mkdir(dirname(p.codexSkill), { recursive: true });
  await writeFile(p.codexSkill, 'the 0.6 skill');
  await mkdir(dirname(p.trayExe), { recursive: true });
  await writeFile(p.trayExe, 'tray 0.6');
  await writeFile(p.trayConfig, JSON.stringify({ version: 1, command: 'node', args: [old], packageVersion: '0.6.0' }));
  await writeFile(join(m.startMenu, 'AgentMux Tray.lnk'), 'old shortcut');
  const win = fakeWindows(m.startMenu, { AgentMuxTray: '"' + p.trayExe + '"', OtherApp: 'other.exe' });
  try {
    await on(m, async () => {
      const ctx = createInstallContext({ homeDir: m.home, runtime: m.runtime, launch: m.launch, platform: 'win32', windows: win.shell });
      const before = Object.fromEntries((await checkItems(ctx)).map((i) => [i.id, i.state]));
      for (const id of ['mcp:codex', 'mcp:claude', 'mcp:antigravity', 'skill:codex', 'codex-env', 'tray']) assert.equal(before[id], 'outdated', id);

      const result = await runSetup(setupOptions(m, win.shell, { claudeStatusline: false }));
      assert.equal(result.ok, true, JSON.stringify([result.actions, result.extras]));

      const codex = await readFile(p.codex, 'utf8');
      assert.ok(codex.includes(JSON.stringify(m.runtime.args[0])));
      assert.ok(!codex.includes(LEGACY_CHANNEL_ENV));
      for (const name of CODEX_FORWARDED_ENV) assert.ok(codex.includes('"' + name + '"'), name);
      assert.match(codex, /approval_mode = "approve"/);
      assert.match(codex, /\[mcp_servers\.other\]\ncommand = "other"/);
      assert.match(codex, /model = "custom"/);
      const claude = JSON.parse(await readFile(p.claude, 'utf8'));
      assert.deepEqual(claude.mcpServers.agentmux, { type: 'stdio', command: m.runtime.command, args: m.runtime.args, env: { KEEP: 'x' } });
      assert.deepEqual(claude.mcpServers.other, { command: 'other' });
      assert.deepEqual(claude.projects, { x: 1 });
      assert.deepEqual(JSON.parse(await readFile(p.agy, 'utf8')).mcpServers.agentmux, { command: m.runtime.command, args: m.runtime.args });
      assert.notEqual(await readFile(p.codexSkill, 'utf8'), 'the 0.6 skill');

      // The tray: new executable, 0.7 names, autostart carried over, the user's other Run value untouched.
      assert.equal(await readFile(p.trayExe, 'utf8'), 'tray 0.7');
      assert.equal(JSON.parse(await readFile(p.trayConfig, 'utf8')).packageVersion, '0.7.0-test');
      assert.deepEqual(win.run, { AgentMux: '"' + p.trayExe + '"', OtherApp: 'other.exe' });
      assert.deepEqual((await readdir(m.startMenu)).sort(), ['AgentMux.lnk']);
      assert.ok(win.calls.indexOf('stop') >= 0 && win.calls.indexOf('stop') < win.calls.indexOf('start'), 'the old tray is stopped before the new one starts');

      // 0.6 backups are listed, not deleted, in a run that cannot ask.
      assert.deepEqual(result.legacyBackups, { files: [p.codex + '.agentmux-backup-2026-01-01T00-00-00-000Z', p.claude + '.agentmux-backup-1'], deleted: false });
      assert.ok(existsSync(p.claude + '.agentmux-backup-1'));
      const printed = formatSetup(result);
      assert.match(printed, /AgentMux 0\.6 left these backups/);
      assert.match(printed, /fully quit and reopen/);
      // Backups of the shared files changed now, under ~/.agentmux/backups.
      assert.equal(result.backups.length >= 3, true, JSON.stringify(result.backups));
      for (const backup of result.backups) assert.ok(backup.startsWith(join(m.amx, 'backups')), backup);

      const after = await checkItems(ctx);
      assert.deepEqual(after.filter((i) => i.state !== 'installed' && i.id !== 'statusline').map((i) => i.id + ': ' + i.detail), []);
      assert.equal((await runSetup(setupOptions(m, win.shell, { claudeStatusline: false }))).changed, false);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('status and doctor read host configs and never run a host mcp list or mcp get (J8)', async () => {
  const m = await machine('j8');
  await hosts(m);
  const p = paths(m);
  await mkdir(dirname(p.codex), { recursive: true });
  await writeFile(p.codex, '[mcp_servers.agentmux]\ncommand = ' + JSON.stringify(m.runtime.command) + '\nargs = [' + JSON.stringify(m.runtime.args[0]) + ']\n');
  await writeFile(p.claude, JSON.stringify({ mcpServers: { agentmux: { type: 'stdio', command: 'node', args: [join(m.root, 'gone', 'dist', 'index.js')] } } }));
  try {
    await on(m, async () => {
      overrideLaunch(undefined);
      const status = captureIo();
      await runCli(['status'], status.io);
      assert.match(status.stdout, /^agentmux status/);
      assert.match(status.stdout, /Broker: not running/);
      assert.match(status.stdout, /Installed items/);
      assert.match(status.stdout, /Claude Code MCP entry\s+broken: launches a missing file/);
      const json = captureIo();
      await runCli(['status', '--json'], json.io);
      const report = JSON.parse(json.stdout);
      assert.equal(report.items.find((i: any) => i.id === 'mcp:claude').state, 'broken');
      assert.equal(report.items.find((i: any) => i.id === 'mcp:antigravity').state, 'missing');
      assert.equal(report.broker.info.running, false);
      const doctor = captureIo();
      await runCli(['doctor'], doctor.io);
      assert.match(doctor.stdout, /Installed items/);
      const doctorJson = captureIo();
      await runCli(['doctor', '--json'], doctorJson.io);
      assert.ok(JSON.parse(doctorJson.stdout).checks.some((c: any) => c.id === 'install:mcp:claude' && c.state === 'problem'));
    });
    const calls = (await readFile(m.log, 'utf8')).trim().split(/\r?\n/);
    assert.ok(calls.length > 0);
    assert.deepEqual(calls.filter((line) => /"mcp"/.test(line)), [], 'no host mcp command ran');
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('printed commands follow how AgentMux was launched; npx skips the tray and statusline with the reason', async () => {
  const global = launchFrom(join('C:', 'Users', 'u', 'AppData', 'Roaming', 'npm', 'node_modules', '@jiho.ko', 'agentmux'), { name: '@jiho.ko/agentmux', version: '0.7.0' });
  const npx = launchFrom(join('C:', 'Users', 'u', 'AppData', 'Local', 'npm-cache', '_npx', 'f00', 'node_modules', '@jiho.ko', 'agentmux'), { name: '@jiho.ko/agentmux', version: '0.7.0' });
  assert.equal(global.kind, 'global');
  assert.equal(npx.kind, 'npx');
  assert.equal(agentmuxCommand('setup', global), 'agentmux setup');
  assert.equal(agentmuxCommand('setup', npx), formatCommand(['npx', '-y', '@jiho.ko/agentmux@0.7.0']) + ' setup');
  assert.match(agentmuxCommand('agents check', npx), /^npx -y "?@jiho\.ko\/agentmux@0\.7\.0"? agents check$/);

  const m = await machine('npx', 'npx');
  await writeFakeCommand(m.bin, 'claude', fakeHost('claude', m.log));
  const win = fakeWindows(m.startMenu);
  try {
    await on(m, async () => {
      const result = await runSetup(setupOptions(m, win.shell, { tray: true }));
      assert.equal(result.ok, true, JSON.stringify([result.actions, result.extras]));
      const quota = result.extras.find((e) => e.item === 'Claude quota');
      const tray = result.extras.find((e) => e.item === 'Tray');
      assert.equal(quota?.status, 'skipped');
      assert.match(quota!.detail, /installed only from a global install: npm install -g "?@jiho\.ko\/agentmux@0\.7\.0-test"?/);
      assert.equal(tray?.status, 'skipped');
      assert.match(tray!.detail, /installed only from a global install/);
      assert.deepEqual(win.calls, []);
      assert.equal(existsSync(paths(m).settings), false);
      const printed = formatSetup(result);
      assert.ok(printed.includes(agentmuxCommand('status', m.launch)), printed);
      assert.ok(printed.includes(agentmuxCommand('agents check', m.launch)), printed);
      assert.match(printed, /run through npx/);
      const status = captureIo();
      await runCli(['status'], status.io);
      assert.match(status.stdout, /run through npx/);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('shared config backups keep the newest 2 per file; 0.6 backups are found next to the configs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-backups-'));
  const backups = join(root, 'backups');
  const file = join(root, 'home', '.claude.json');
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'v0');
    const made: string[] = [];
    for (let i = 1; i <= 4; i++) made.push((await writeSharedConfig(file, 'v' + i, await readFile(file, 'utf8'), backups))!);
    const folder = backupFolder(file, backups);
    const kept = (await readdir(folder)).sort();
    assert.equal(kept.length, BACKUPS_KEPT);
    assert.deepEqual(await Promise.all(kept.map((name) => readFile(join(folder, name), 'utf8'))), ['v2', 'v3']);
    assert.deepEqual(made.slice(-2).map((path) => basename(path)), kept);
    assert.equal(await readFile(file, 'utf8'), 'v4');
    assert.equal(await writeSharedConfig(file, 'v4', 'v4', backups), undefined, 'no change, no backup');
    await assert.rejects(writeSharedConfig(file, 'v5', 'what setup read', backups), /changed during setup/);
    assert.equal(await readFile(file, 'utf8'), 'v4');

    // A folder over the limit (an older run, or one interrupted) is pruned to the newest two.
    for (const name of ['0000-a', '0000-b', '0000-c']) await writeFile(join(folder, name), 'older');
    assert.equal((await pruneBackups(backups)).length, 3);
    assert.deepEqual((await readdir(folder)).sort(), kept);

    await writeFile(file + '.agentmux-backup-2026', 'old');
    await writeFile(join(dirname(file), 'unrelated.agentmux-backup-1'), 'not ours to list');
    assert.deepEqual(await legacyBackups([file, join(root, 'missing', 'config.toml')]), [file + '.agentmux-backup-2026']);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('every item can be removed, leaving other servers, settings and Run values alone', async () => {
  const m = await machine('remove');
  await hosts(m);
  const p = paths(m);
  await mkdir(dirname(p.codex), { recursive: true });
  await writeFile(p.codex, 'model = "custom"\n[mcp_servers.agentmux]\ncommand = "old"\nargs = []\nenv_vars = ["PATH"]\n\n[mcp_servers.other]\ncommand = "other"\n');
  await writeFile(p.claude, JSON.stringify({ projects: { x: 1 }, mcpServers: { other: { command: 'other' } } }));
  await mkdir(dirname(p.agy), { recursive: true });
  await writeFile(p.agy, JSON.stringify({ keep: true, mcpServers: { other: { command: 'other' } } }));
  await mkdir(dirname(p.settings), { recursive: true });
  await writeFile(p.settings, JSON.stringify({ theme: 'dark' }));
  await writeFile(join(m.startMenu, 'Other.lnk'), 'other');
  const win = fakeWindows(m.startMenu, { OtherApp: 'other.exe' });
  try {
    await on(m, async () => {
      assert.equal((await runSetup(setupOptions(m, win.shell))).ok, true);
      const ctx = createInstallContext({ homeDir: m.home, runtime: m.runtime, launch: m.launch, platform: 'win32', windows: win.shell });
      assert.ok((await checkItems(ctx)).every((i) => i.state === 'installed'));

      // The reverse of setup, with the backups last: removing an entry backs its file up first.
      const order = [...INSTALL_ITEMS.filter((i) => i.id !== 'backups')].reverse().concat(INSTALL_ITEMS.filter((i) => i.id === 'backups'));
      const results = [];
      for (const item of order) results.push([item.id, await item.remove(ctx)] as const);
      // The AGY worker item takes out the AGY entry it shares with the AGY host item.
      assert.deepEqual(results.filter(([, r]) => r.status !== 'changed').map(([id, r]) => id + ': ' + r.status), ['mcp:antigravity: unchanged']);
      // Removing twice finds nothing left.
      for (const item of INSTALL_ITEMS) assert.notEqual((await item.remove(ctx)).status, 'changed', item.id);
      assert.deepEqual((await checkItems(ctx)).filter((i) => i.state !== 'missing').map((i) => i.id + ': ' + i.detail), []);

      assert.equal(await readFile(p.codex, 'utf8'), 'model = "custom"\n[mcp_servers.other]\ncommand = "other"\n');
      assert.deepEqual(JSON.parse(await readFile(p.claude, 'utf8')), { projects: { x: 1 }, mcpServers: { other: { command: 'other' } } });
      assert.deepEqual(JSON.parse(await readFile(p.agy, 'utf8')), { keep: true, mcpServers: { other: { command: 'other' } } });
      assert.deepEqual(JSON.parse(await readFile(p.settings, 'utf8')), { theme: 'dark' });
      for (const owned of [p.profile, p.codexSkill, p.claudeSkill, p.agySkill, dirname(p.trayExe), join(m.amx, 'backups')]) assert.equal(existsSync(owned), false, owned);
      assert.deepEqual(win.run, { OtherApp: 'other.exe' });
      assert.deepEqual(await readdir(m.startMenu), ['Other.lnk']);
      assert.ok(win.calls.includes('stop'), 'the running tray is stopped before its folder goes');
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('removing the statusline or Codex env_vars leaves what the user set', async () => {
  const m = await machine('own');
  const p = paths(m);
  try {
    await on(m, async () => {
      const ctx = createInstallContext({ homeDir: m.home, runtime: m.runtime, launch: m.launch, platform: 'linux', executables: {} });
      await mkdir(dirname(p.settings), { recursive: true });
      await writeFile(p.settings, JSON.stringify({ statusLine: { type: 'command', command: 'my-statusline.sh' } }));
      assert.equal((await statuslineItem.apply(ctx)).status, 'skipped');
      assert.equal((await statuslineItem.remove(ctx)).status, 'unchanged');
      assert.deepEqual(JSON.parse(await readFile(p.settings, 'utf8')), { statusLine: { type: 'command', command: 'my-statusline.sh' } });

      await mkdir(dirname(p.codex), { recursive: true });
      await writeFile(p.codex, '[mcp_servers.agentmux]\ncommand = "node"\nargs = []\nenv_vars = ["PATH", "MY_VAR"]\n');
      const env = INSTALL_ITEMS.find((i) => i.id === 'codex-env')!;
      assert.equal((await env.apply(ctx)).status, 'changed');
      assert.equal((await env.check(ctx)).state, 'installed');
      assert.equal((await env.remove(ctx)).status, 'changed');
      assert.match(await readFile(p.codex, 'utf8'), /env_vars = \["PATH","MY_VAR"\]/);
      assert.equal((await mcpItems.codex.remove(ctx)).status, 'changed');
      assert.equal(await readFile(p.codex, 'utf8'), '');
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('only an enabled native plugin counts; a plugin check that times out is unknown', async () => {
  const m = await machine('plugins');
  const p = paths(m);
  try {
    await on(m, async () => {
      assert.equal((await pluginState('codex', m.home)).state, 'absent');
      await mkdir(dirname(p.codex), { recursive: true });
      await writeFile(p.codex, '[plugins."agentmux@agentmux"]\nenabled = false\n');
      assert.equal((await pluginState('codex', m.home)).state, 'disabled');
      await writeFile(p.codex, '[plugins."agentmux@agentmux"]\nenabled = true\n\n[plugins."other@x"]\nenabled = false\n');
      assert.equal((await pluginState('codex', m.home)).state, 'enabled');

      await mkdir(dirname(p.settings), { recursive: true });
      await writeFile(p.settings, JSON.stringify({ enabledPlugins: { 'agentmux@agentmux': false, 'other@x': true } }));
      assert.equal((await pluginState('claude', m.home)).state, 'disabled');
      const ctx = createInstallContext({ homeDir: m.home, runtime: m.runtime, launch: m.launch, platform: 'linux', executables: {} });
      assert.equal((await mcpItems.claude.check(ctx)).state, 'missing', 'a disabled plugin does not register AgentMux');

      const agy = (name: string) => join(m.bin, process.platform === 'win32' ? name + '.cmd' : name);
      await writeFakeCommand(m.bin, 'agy', fakeHost('agy', m.log, { pluginList: 'agentmux 0.7.0 (disabled)' }));
      assert.equal((await pluginState('antigravity', m.home, agy('agy'))).state, 'disabled');
      await writeFakeCommand(m.bin, 'agy', fakeHost('agy', m.log, { pluginList: 'agentmux 0.7.0 enabled' }));
      assert.equal((await pluginState('antigravity', m.home, agy('agy'))).state, 'enabled');
      await writeFakeCommand(m.bin, 'agy', fakeHost('agy', m.log, { pluginList: 'agentmux 0.7.0 enabled', pluginDelayMs: 5_000 }));
      const slow = await pluginState('antigravity', m.home, agy('agy'), 300);
      assert.equal(slow.state, 'unknown');
      assert.match(slow.detail ?? '', /timed out/);
      assert.equal((await pluginState('antigravity', m.home, undefined)).state, 'absent', 'no agy, no plugin');
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('setup reports a broken CLI without configuring it, and an agent that is not logged in as login needed', async () => {
  const m = await machine('broken');
  await writeFakeCommand(m.bin, 'codex', fakeHost('codex', m.log, { broken: true }));
  await writeFakeCommand(m.bin, 'claude', fakeHost('claude', m.log, { loggedIn: false }));
  const win = fakeWindows(m.startMenu);
  try {
    await on(m, async () => {
      const result = await runSetup(setupOptions(m, win.shell, { registerAgents: true, claudeStatusline: false, tray: false }));
      assert.equal(result.ok, true, JSON.stringify([result.actions, result.extras]));
      const codex = result.actions.find((a) => a.host === 'codex');
      assert.equal(codex?.status, 'skipped');
      assert.match(codex!.detail, /^broken: .*config load failure.*; not configured/);
      assert.equal(existsSync(paths(m).codex), false);
      assert.equal(result.actions.find((a) => a.host === 'claude')?.status, 'configured');
      const agent = result.extras.find((e) => e.item === 'Agent Claude Code');
      assert.equal(agent?.status, 'skipped');
      assert.match(agent!.detail, /^login needed: run claude auth login, then agentmux agents register claude$/);
      assert.match(formatSetup(result), /^- Codex: broken: /m);

      const explicit = await runSetup(setupOptions(m, win.shell, { hosts: ['codex'], claudeStatusline: false, tray: false }));
      assert.equal(explicit.ok, false);
      assert.equal(explicit.actions[0]?.status, 'failed');
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** An AgentMux 0.6 broker: answers hello with its version and stops only when idle. */
async function olderBroker(statePath: string, busy: boolean) {
  const token = await ensureBrokerToken(brokerTokenPath(statePath));
  const canonical = process.platform === 'win32' ? join(await realpath(dirname(statePath)), 'state.json') : statePath;
  const endpoint = brokerEndpoint(canonical);
  const seen: string[] = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      seen.push(request.type);
      const owner = { pid: 4242, instanceId: 'b_06', persistent: true, mode: 'broker' };
      if (request.type === 'stop-idle') {
        socket.end(JSON.stringify({ id: request.id, ok: true, owner, stopped: !busy }) + '\n');
        if (!busy) server.close();
        return;
      }
      socket.end(JSON.stringify({ id: request.id, ok: true, owner, protocol: 6, version: '0.6.0' }) + '\n');
    });
  });
  if (process.platform !== 'win32') await rm(endpoint, { force: true });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  return { seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('setup stops an idle older broker and leaves a busy one running', async () => {
  for (const busy of [false, true]) {
    const m = await machine(busy ? 'busy' : 'idle');
    const statePath = join(m.amx, 'state.json');
    const broker = await olderBroker(statePath, busy);
    try {
      await on(m, async () => {
        const result = await runSetup({ hosts: [], homeDir: m.home, runtime: m.runtime, registerAgents: false, claudeStatusline: false, tray: false, platform: 'linux', statePath });
        assert.equal(result.ok, true);
        const extra = result.extras.find((e) => e.item === 'Broker');
        if (busy) {
          assert.equal(extra?.status, 'kept');
          assert.match(extra!.detail, /AgentMux 0\.6\.0 broker \(pid 4242\) is busy and was left running/);
        } else {
          assert.equal(extra?.status, 'done');
          assert.match(extra!.detail, /^stopped the AgentMux 0\.6\.0 broker \(pid 4242\)/);
        }
        assert.ok(broker.seen.includes('stop-idle'));
      });
    } finally {
      await broker.close().catch(() => undefined);
      await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

test('status exits 0 on a machine with nothing installed', async () => {
  const m = await machine('empty');
  try {
    await on(m, async () => {
      overrideLaunch(undefined);
      const io = captureIo();
      assert.equal(await runCli(['status'], io.io), EXIT_OK, io.stdout);
      assert.match(io.stdout, /Codex MCP entry\s+not installed/);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
