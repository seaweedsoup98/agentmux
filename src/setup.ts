/** `agentmux setup`: apply the install items the user chose (src/install/items.ts), register the
 * worker agents, and say what changed. Running it again changes only what is out of date. */
import { homedir } from 'node:os';
import { stdin as input, stdout as output } from 'node:process';
import { brokerInfo, stopIdleBroker } from './broker-client.js';
import { agentmuxVersion, compareVersions } from './broker-protocol.js';
import { doctorProviders, isBrokenProvider, type ProviderHealth } from './doctor.js';
import { legacyBackups, removeOwned } from './install/files.js';
import { HOST_LABELS, sharedConfigPaths } from './install/host-config.js';
import {
  agyWorkerItem, backupsItem, createInstallContext, hostItems, mcpItems, statuslineItem, trayItem,
  type InstallContext, type InstallItem, type ItemChange, type ItemCheck,
} from './install/items.js';
import { agentmuxCommand, currentLaunch, resolveRuntimeSpec, type Launch, type RuntimeSpec } from './install/launch.js';
import { hostsToRestart, type HostProcess } from './install/report.js';
import type { WindowsShell } from './install/windows.js';
import { StateStore } from './state.js';
import { PROVIDERS, type ProviderName } from './types.js';
import { makePrompter, setupAgents, setupClaudeStatusline, setupReadiness, setupTray, type ExtraAction, type Prompter } from './setup-agents.js';
import type { AgentReadiness } from './readiness.js';

export { resolveRuntimeSpec, type RuntimeSpec } from './install/launch.js';

export interface SetupOptions {
  hosts?: ProviderName[];
  dryRun?: boolean;
  yes?: boolean;
  runtime?: RuntimeSpec;
  homeDir?: string;
  /** Accepted for AgentMux 0.6 scripts and ignored: channel push is gone. */
  claudeChannel?: boolean;
  /** Set the Claude Code statusline to feed AgentMux's Claude quota (only when none is set). Asked when undefined. */
  claudeStatusline?: boolean;
  /** Install the Windows tray. Asked when undefined; --yes installs it. */
  tray?: boolean;
  /** Start the tray with Windows. Asked when undefined (default yes). */
  trayAutostart?: boolean;
  /** Register the installed agents (default true). */
  registerAgents?: boolean;
  /** Update only what is installed: hosts with an AgentMux entry or plugin, and items that are
   * outdated or broken. Nothing missing is installed, no agent is registered, and nothing is asked. */
  refresh?: boolean;
  /** For tests: the registry, shortcut and tray process, the platform, the state file and the prompts. */
  windows?: WindowsShell;
  platform?: NodeJS.Platform;
  statePath?: string;
  prompter?: Prompter;
}

export interface SetupAction {
  host: ProviderName;
  status: 'planned' | 'configured' | 'unchanged' | 'skipped' | 'failed';
  method: 'cli' | 'config' | 'plugin';
  detail: string;
}

export interface SetupResult {
  runtime: RuntimeSpec;
  launch: Launch;
  selectedHosts: ProviderName[];
  actions: SetupAction[];
  /** Agent registration, AGY workers, quota feed, tray, broker and backups. */
  extras: ExtraAction[];
  /** Per agent: registered, defaults valid, login, usage. */
  readiness: AgentReadiness[];
  /** AgentMux 0.6 backups next to config files: listed, and deleted only when the user said so. */
  legacyBackups: { files: string[]; deleted: boolean };
  /** Backups made of shared config files during this run. */
  backups: string[];
  /** Something on the machine changed: hosts must be restarted to load it. */
  changed: boolean;
  /** Hosts whose AgentMux process runs an older version. */
  hostsToRestart: HostProcess[];
  ok: boolean;
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const providers = await doctorProviders();
  const installed = providers.filter((item) => item.installed && !isBrokenProvider(item)).map((item) => item.provider);
  const refresh = Boolean(options.refresh);
  const prompter = options.prompter ?? makePrompter(!refresh && !options.yes && Boolean(input.isTTY && output.isTTY));
  try {
    const launch = currentLaunch();
    const runtime = options.runtime ?? await resolveRuntimeSpec(launch);
    const homeDir = options.homeDir ?? homedir();
    const dryRun = Boolean(options.dryRun);
    const statePath = options.statePath ?? new StateStore(process.env.AGENTMUX_STATE_PATH).path;
    const ctx = createInstallContext({
      homeDir, runtime, launch, dryRun,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.windows ? { windows: options.windows } : {}),
      // A CLI that fails to start is not asked anything (its plugin state included).
      executables: Object.fromEntries(providers.map((p) => [p.provider, p.installed && !isBrokenProvider(p) ? p.executable : undefined])),
    });
    const changes: ItemChange[] = [];
    const record = async (item: InstallItem): Promise<ItemChange> => {
      const change = await item.apply(ctx).catch((error): ItemChange => ({ status: 'failed', detail: message(error) }));
      changes.push(change);
      return change;
    };
    const check = (item: InstallItem) => item.check(ctx).catch((error): ItemCheck => ({ state: 'unknown', detail: message(error) }));
    // --refresh applies an item only when it is outdated or broken; one checked just before, so an
    // item another one rewrote (Codex env_vars after its MCP entry) is seen as it is now.
    const stale = async (item: InstallItem) => ['outdated', 'broken'].includes((await check(item)).state);
    const apply = refresh
      ? async (item: InstallItem): Promise<ItemChange> => (await stale(item)) ? record(item) : { status: 'unchanged', detail: 'up to date or not installed' }
      : record;
    const selectedHosts = options.hosts ?? (refresh
      ? await hostsWithAgentmux(installed, check)
      : await selectHosts(installed, Boolean(options.yes), prompter));

    const actions: SetupAction[] = [];
    for (const host of selectedHosts) actions.push(await configureHost(host, providers.find((p) => p.provider === host), ctx, apply));
    // A CLI that is installed but fails to start is shown, and left unconfigured.
    for (const broken of providers.filter((p) => isBrokenProvider(p) && !selectedHosts.includes(p.provider))) {
      actions.push({ host: broken.provider, status: 'skipped', method: broken.provider === 'antigravity' ? 'config' : 'cli', detail: brokenDetail(broken) });
    }

    const extras: ExtraAction[] = [];
    if (options.claudeChannel !== undefined) {
      extras.push({ item: 'Claude channel', status: 'skipped', detail: 'channel push was removed, so --claude-channel is ignored. Claude Code gets results by running ' + agentmuxCommand('wait', launch) + ' in the background.' });
    }
    // AGY workers start the AgentMux server AGY's own config names and use the read-only profile,
    // whether or not AGY was chosen as a host (B5).
    if (installed.includes('antigravity') && !selectedHosts.includes('antigravity') && (refresh || options.registerAgents !== false)) {
      const workers = await apply(agyWorkerItem);
      if (!refresh || workers.status !== 'unchanged') extras.push(extra('Antigravity workers', workers));
    }
    if (!refresh && options.registerAgents !== false) {
      extras.push(...(await setupAgents(installed, prompter, dryRun, providers)).map((a) => ({ ...a, item: 'Agent ' + a.item })));
    }
    let readiness = await setupReadiness(!dryRun, options.homeDir);
    const statusline = refresh
      ? await refreshExtra('Claude quota', statuslineItem, apply)
      : await setupClaudeStatusline(prompter, ctx, options.claudeStatusline, readiness.find((r) => r.kind === 'claude'), record);
    if (statusline) extras.push(statusline);
    let tray: ExtraAction | undefined;
    if (!refresh) tray = await setupTray(prompter, ctx, { want: options.tray, autostart: options.trayAutostart, yes: Boolean(options.yes) }, (change) => changes.push(change));
    else if (ctx.platform === 'win32' && await stale(trayItem)) {
      // No autostart is given, so the tray keeps its value; a new executable stops the old tray first.
      tray = extra('Tray', await record({ ...trayItem, apply: (c) => trayItem.apply(c, { start: true }) }));
    }
    if (tray) extras.push(tray);
    if (statusline?.status === 'done') readiness = await setupReadiness(!dryRun, options.homeDir);

    const broker = await retireOlderBroker(statePath, dryRun);
    if (broker) extras.push(broker);

    const pruned = await record(backupsItem);
    if (pruned.status === 'changed') extras.push(extra('Backups', pruned));
    const legacy = await legacyBackups(sharedConfigPaths(homeDir));
    let deleted = false;
    if (legacy.length && !dryRun && prompter.interactive) {
      output.write('\nAgentMux 0.6 left ' + legacy.length + ' backup file' + (legacy.length === 1 ? '' : 's') + ' next to your config files:\n' + legacy.map((f) => '  ' + f).join('\n') + '\n');
      if (/^y(?:es)?$/i.test(await prompter.ask('Delete them? (setup now keeps 2 backups per file in ~/.agentmux/backups) [y/N] ', 'n'))) {
        for (const file of legacy) await removeOwned(file);
        deleted = true;
      }
    }

    return {
      runtime, launch, selectedHosts, actions, extras, readiness,
      legacyBackups: { files: legacy, deleted },
      backups: changes.flatMap((c) => c.backups ?? []),
      changed: changes.some((c) => c.status === 'changed'),
      hostsToRestart: await hostsToRestart(statePath),
      ok: actions.every((action) => action.status !== 'failed') && extras.every((e) => e.status !== 'failed'),
    };
  } finally {
    prompter.close();
  }
}

/** For --refresh: the installed hosts that have an AgentMux entry or the native plugin. */
async function hostsWithAgentmux(installed: ProviderName[], check: (item: InstallItem) => Promise<ItemCheck>): Promise<ProviderName[]> {
  const found: ProviderName[] = [];
  for (const host of installed) if ((await check(mcpItems[host])).state !== 'missing') found.push(host);
  return found;
}

async function refreshExtra(label: string, item: InstallItem, apply: (item: InstallItem) => Promise<ItemChange>): Promise<ExtraAction | undefined> {
  const change = await apply(item);
  return change.status === 'unchanged' ? undefined : extra(label, change);
}

/** The items of one host: its MCP entry (or native plugin), skill, Codex env_vars, AGY worker profile. */
async function configureHost(host: ProviderName, health: ProviderHealth | undefined, ctx: InstallContext,
  record: (item: InstallItem) => Promise<ItemChange>): Promise<SetupAction> {
  const method = host === 'antigravity' ? 'config' : 'cli';
  if (isBrokenProvider(health)) return { host, status: 'failed', method, detail: brokenDetail(health!) };
  if (!health?.installed) {
    return {
      host, status: 'failed', method,
      detail: HOST_LABELS[host] + ' is not installed. agentmux itself is installed; configure this host after installing it.' + (health?.installHint ? ' Install: ' + health.installHint : ''),
    };
  }
  const plugin = (await ctx.plugin(host)).state === 'enabled';
  const results: ItemChange[] = [];
  for (const item of hostItems(host)) results.push(await record(item));
  const failed = results.filter((r) => r.status === 'failed');
  const status: SetupAction['status'] = failed.length ? 'failed'
    : results.some((r) => r.status === 'planned') ? 'planned'
      : results.some((r) => r.status === 'changed') ? 'configured' : 'unchanged';
  const shown = failed.length ? failed : results.filter((r) => r.status !== 'unchanged');
  return { host, status, method: plugin ? 'plugin' : method, detail: shown.map((r) => r.detail).join(' | ') || 'up to date' };
}

/** An idle broker of an older AgentMux is stopped so the next job starts this version's; a busy one keeps running. */
async function retireOlderBroker(statePath: string, dryRun: boolean): Promise<ExtraAction | undefined> {
  const info = await brokerInfo(statePath).catch(() => undefined);
  if (info?.running !== true || compareVersions(info.version, agentmuxVersion()) >= 0) return undefined;
  const who = 'the AgentMux ' + (info.version ?? 'unknown') + ' broker' + (info.owner?.pid ? ' (pid ' + info.owner.pid + ')' : '');
  if (dryRun) return { item: 'Broker', status: 'planned', detail: 'stop ' + who + ' if it is idle' };
  try {
    const stopped = await stopIdleBroker(statePath);
    return { item: 'Broker', status: 'done', detail: stopped === 'stopped' ? 'stopped ' + who + '; the next job starts this version' : 'no broker was running' };
  } catch (error) {
    return { item: 'Broker', status: 'kept', detail: who + ' is busy and was left running: ' + message(error).split('\n')[0] };
  }
}

function brokenDetail(health: ProviderHealth): string {
  return 'broken: ' + (health.error ?? 'installed but fails to start') + '; not configured' + (health.installHint ? '. Reinstall: ' + health.installHint : '');
}

function extra(item: string, change: ItemChange): ExtraAction {
  const status: ExtraAction['status'] = change.status === 'changed' ? 'done' : change.status === 'unchanged' ? 'kept' : change.status;
  return { item, status, detail: change.detail };
}

export function parseHostList(raw: string): ProviderName[] {
  const values = raw
    .split(/[\s,;]+/)
    .map((value) => normalizeHost(value.trim()))
    .filter(Boolean);
  const invalid = values.filter(
    (value) => !(PROVIDERS as readonly string[]).includes(value),
  );
  if (invalid.length > 0) {
    throw new Error('Unknown hosts: ' + invalid.join(', '));
  }
  return [...new Set(values)] as ProviderName[];
}

async function selectHosts(installed: ProviderName[], yes: boolean, prompter: Prompter): Promise<ProviderName[]> {
  if (yes) return installed;
  if (!prompter.interactive) {
    throw new Error('No hosts selected in a non-interactive terminal. Use --hosts codex,antigravity or --yes.');
  }
  const selected: ProviderName[] = [];
  for (const host of installed) {
    const answer = await prompter.ask('Configure agentmux for ' + HOST_LABELS[host] + '? [Y/n] ', 'y');
    if (!/^n(?:o)?$/i.test(answer.trim())) selected.push(host);
  }
  return selected;
}

function normalizeHost(value: string): string {
  if (/^(agy|antigravity)$/i.test(value)) return 'antigravity';
  if (/^claude(?:-code)?$/i.test(value)) return 'claude';
  if (/^codex$/i.test(value)) return 'codex';
  return value.toLowerCase();
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
