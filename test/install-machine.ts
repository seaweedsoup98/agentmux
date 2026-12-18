/** A fake machine for the install item tests: a temp home, AGENTMUX_HOME and state, fake host CLIs
 * that log every call, a fake Windows shell (no registry, no Start menu, no tray process) and a fake
 * broker. Shared by install-items.test.ts and uninstall.test.ts. */
import { readFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { brokerEndpoint, brokerTokenPath, ensureBrokerToken } from '../src/broker-protocol.js';
import type { CliIo } from '../src/cli/index.js';
import { overrideLaunch, type Launch } from '../src/install/launch.js';
import type { WindowsShell } from '../src/install/windows.js';
import type { SetupOptions } from '../src/setup.js';
import { writeFakeCommand } from './helpers.js';
const NL = 'String.fromCharCode(10)';

/** A host CLI that logs every call and, like the real one, writes its config on `mcp add`. */
export function fakeHost(name: 'codex' | 'claude' | 'agy', log: string, options: { loggedIn?: boolean; broken?: boolean; pluginList?: string; pluginDelayMs?: number } = {}): string {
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

export function fakeWindows(startMenu: string, run: Record<string, string> = {}) {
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
    async startTray() { calls.push('start'); },
  };
  return { shell, calls, run };
}

export interface Machine {
  root: string; home: string; bin: string; amx: string; pkg: string; log: string; startMenu: string;
  env: Record<string, string | undefined>; launch: Launch; runtime: { command: string; args: string[]; source: 'local' };
}

export async function machine(prefix: string, launchKind: 'global' | 'npx' = 'global'): Promise<Machine> {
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
export async function on<T>(m: Machine, fn: () => Promise<T>): Promise<T> {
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

export function setupOptions(m: Machine, windows: WindowsShell, extra: Partial<SetupOptions> = {}): SetupOptions {
  return { yes: true, homeDir: m.home, runtime: m.runtime, registerAgents: false, claudeStatusline: true, platform: 'win32', windows, statePath: join(m.amx, 'state.json'), ...extra };
}

export const paths = (m: Machine) => ({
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

export async function snapshot(m: Machine): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [name, path] of Object.entries(paths(m))) out[name] = await readFile(path, 'utf8').catch(() => null);
  return out;
}

export async function hosts(m: Machine, options: Parameters<typeof fakeHost>[2] = {}) {
  for (const name of ['codex', 'claude', 'agy'] as const) await writeFakeCommand(m.bin, name, fakeHost(name, m.log, options));
}

export function captureIo() {
  let stdout = '', stderr = '';
  const io: CliIo = { stdout(t) { stdout += t; }, stderr(t) { stderr += t; }, isStdinTTY: () => false };
  return { io, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

/** A broker that answers hello and status, and stops only when idle. By default an AgentMux 0.6 one;
 * one of the current protocol also reports a running job in its status while busy. */
export async function fakeBroker(statePath: string, options: { busy: boolean; version?: string; protocol?: number; instanceId?: string }) {
  await ensureBrokerToken(brokerTokenPath(statePath));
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
      const owner = { pid: 4242, instanceId: options.instanceId ?? 'b_06', persistent: true, mode: 'broker' };
      if (request.type === 'stop-idle') {
        socket.end(JSON.stringify({ id: request.id, ok: true, owner, stopped: !options.busy }) + '\n');
        if (!options.busy) server.close();
        return;
      }
      socket.end(JSON.stringify({ id: request.id, ok: true, owner, protocol: options.protocol ?? 6, version: options.version ?? '0.6.0', activeJobs: options.busy ? 1 : 0 }) + '\n');
    });
  });
  if (process.platform !== 'win32') await rm(endpoint, { force: true });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  return { seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
