/** `agentmux uninstall`: remove every install item (items.ts), the native plugins a host has a
 * command for, the idle broker and the AgentMux worktrees with no work left; with --purge also
 * AGENTMUX_HOME. It is planned first, so the user sees what goes and what stays before anything
 * changes. What is not AgentMux's (the user's statusline, other MCP servers, other env_vars, Run
 * values and shortcuts) is never touched: each item's `remove` takes out only its own part. */
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { BrokerBusyError, pendingWork, stopBroker } from '../broker-client.js';
import { formatCommand } from '../cli/shell-quote.js';
import { codexLoginsDir, retireCodexLogins } from '../codex-login.js';
import { appendEvent } from '../events.js';
import { agentHasPending } from '../manager/context.js';
import { agentmuxHome, StateStore } from '../state.js';
import { PROVIDERS, type AgentSession, type AgentmuxState, type ProviderName } from '../types.js';
import { cleanupWorktree, inspectWorktree } from '../workspace.js';
import { HOST_LABELS, type PluginState } from './host-config.js';
import { backupsItem, checkItems, createInstallContext, INSTALL_ITEMS, type InstallContext, type ItemChange } from './items.js';
import { currentLaunch, globalUninstallCommand, PACKAGE_NAME, type Launch } from './launch.js';
import { pluginRemovalCommand, pluginRemovalHint, uninstallPlugin } from './plugins.js';
import { brokerReport, describeBroker, expectedRuntime } from './report.js';
import type { ItemState } from './types.js';
import type { WindowsShell } from './windows.js';

export interface UninstallOptions {
  purge?: boolean;
  /** With purge: delete AGENTMUX_HOME even when worktrees with work were kept. */
  force?: boolean;
  /** For tests: the user's home, the state file, how AgentMux was launched, the registry and Start menu. */
  homeDir?: string;
  statePath?: string;
  launch?: Launch;
  platform?: NodeJS.Platform;
  windows?: WindowsShell;
}

export interface PlannedItem { id: string; label: string; host?: ProviderName; present: boolean; state: ItemState; detail: string; path?: string }
/** A native plugin that is there: removed with the host's command, or only a hint is printed. */
export interface PlannedPlugin { host: ProviderName; state: PluginState; action: 'remove' | 'hint'; command: string; detail?: string }
export interface WorktreeEntry { agentId: string; worker: string; path: string; gitRoot: string; left: string[] }

export interface UninstallPlan {
  version: string;
  install: { kind: Launch['kind']; path: string };
  items: PlannedItem[];
  plugins: PlannedPlugin[];
  broker: { state: 'not-running' | 'running' | 'busy' | 'unknown'; detail: string; jobs: string[] };
  /** Worktrees that workers made in the user's repositories: removed when no work is left in them. */
  worktrees: { remove: WorktreeEntry[]; keep: WorktreeEntry[] };
  purge?: { path: string; refused?: string };
  /** The npm step, after this command (a global install only). */
  npm?: string;
}

export type RemovalStatus = 'removed' | 'absent' | 'kept' | 'failed';
export interface RemovedItem { id: string; label: string; host?: ProviderName; status: RemovalStatus; detail: string }
export interface PluginRemoval { host: ProviderName; status: 'removed' | 'kept' | 'failed'; command: string; detail: string }

export interface UninstallResult {
  items: RemovedItem[];
  plugins: PluginRemoval[];
  broker: { status: 'stopped' | 'not-running' | 'kept' | 'failed'; detail: string; jobs: string[] };
  worktrees: { removed: WorktreeEntry[]; kept: WorktreeEntry[]; failed: (WorktreeEntry & { error: string })[] };
  purge?: { path: string; status: 'removed' | 'absent' | 'refused' | 'failed'; detail: string };
  /** Hosts that ran the removed entries: they keep running AgentMux until fully quit. */
  hostsToRestart: ProviderName[];
  npm?: string;
  ok: boolean;
}

export interface Uninstall { plan: UninstallPlan; run(): Promise<UninstallResult> }

/** The order that works: the tray first (it runs AgentMux), each item before the entry it edits
 * (Codex env_vars before the Codex entry), and the backups last, since removing an entry backs its
 * file up first. */
export const REMOVAL_ORDER = [...INSTALL_ITEMS.filter((item) => item !== backupsItem)].reverse().concat(backupsItem);

/** Read everything needed for the plan; nothing is changed until `run`. */
export async function prepareUninstall(options: UninstallOptions = {}): Promise<Uninstall> {
  const launch = options.launch ?? currentLaunch();
  const homeDir = options.homeDir ?? homedir();
  const statePath = options.statePath ?? new StateStore(process.env.AGENTMUX_STATE_PATH).path;
  const ctx = createInstallContext({
    homeDir, launch, runtime: await expectedRuntime(launch),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.windows ? { windows: options.windows } : {}),
  });
  // An enabled plugin makes an item read as installed; here only what AgentMux wrote counts.
  const ownOnly: InstallContext = { ...ctx, plugin: async () => ({ state: 'absent' }) };
  const [checked, plugins, broker, worktrees] = await Promise.all([
    checkItems(ownOnly), planPlugins(ctx), planBroker(statePath), planWorktrees(statePath),
  ]);
  const home = agentmuxHome();
  const plan: UninstallPlan = {
    version: launch.version,
    install: { kind: launch.kind, path: launch.packageRoot },
    items: checked.map((item) => ({
      id: item.id, label: item.label, ...(item.host ? { host: item.host } : {}),
      present: item.state !== 'missing', state: item.state, detail: item.detail, ...(item.path ? { path: item.path } : {}),
    })),
    plugins, broker, worktrees,
    ...(options.purge ? { purge: { path: home, ...purgeRefusal(home, homeDir, broker.state === 'busy', worktrees.keep.length, options.force) } } : {}),
    ...(launch.kind === 'global' ? { npm: globalUninstallCommand(launch) } : {}),
  };
  return { plan, run: () => runUninstall(plan, ctx, statePath, homeDir, options) };
}

async function runUninstall(plan: UninstallPlan, ctx: InstallContext, statePath: string, homeDir: string, options: UninstallOptions): Promise<UninstallResult> {
  // The broker first: its idle worker processes close with it, so their worktrees can go.
  const stopped = await stopIdle(statePath);
  const { exited: _exited, ...broker } = stopped;

  const plugins: PluginRemoval[] = [];
  for (const planned of plan.plugins) {
    if (planned.action === 'hint') {
      plugins.push({ host: planned.host, status: 'kept', command: planned.command, detail: pluginHint(planned) });
      continue;
    }
    try {
      const executable = await ctx.executable(planned.host);
      if (!executable) throw new Error(HOST_LABELS[planned.host] + ' CLI not found');
      plugins.push({ host: planned.host, status: 'removed', command: planned.command, detail: 'removed with ' + await uninstallPlugin(planned.host, executable) });
    } catch (error) {
      plugins.push({ host: planned.host, status: 'failed', command: planned.command, detail: message(error) + '; remove it with: ' + planned.command });
    }
  }
  ctx.forgetPlugins();

  const removed = new Map<string, RemovedItem>();
  for (const item of REMOVAL_ORDER) {
    const change = await item.remove(ctx).catch((error): ItemChange => ({ status: 'failed', detail: message(error) }));
    removed.set(item.id, { id: item.id, label: item.label, ...(item.host ? { host: item.host } : {}), status: removalStatus(change), detail: change.detail });
  }
  const items = INSTALL_ITEMS.map((item) => removed.get(item.id)!);

  const worktrees = await removeWorktrees(statePath);
  const purge = plan.purge ? await purgeHome(plan.purge.path, homeDir, stopped, worktrees, options.force) : undefined;

  const hosts = new Set<ProviderName>();
  for (const item of items) if (item.status === 'removed' && item.host) hosts.add(item.host);
  for (const plugin of plugins) if (plugin.status === 'removed') hosts.add(plugin.host);
  const ok = items.every((i) => i.status !== 'failed') && plugins.every((p) => p.status !== 'failed') && broker.status !== 'failed' &&
    !worktrees.failed.length && (!purge || purge.status === 'removed' || purge.status === 'absent');
  return {
    items, plugins, broker, worktrees, ...(purge ? { purge } : {}),
    hostsToRestart: PROVIDERS.filter((host) => hosts.has(host)),
    ...(plan.npm ? { npm: plan.npm } : {}),
    ok,
  };
}

function removalStatus(change: ItemChange): RemovalStatus {
  return change.status === 'changed' ? 'removed' : change.status === 'failed' ? 'failed' : change.status === 'skipped' ? 'kept' : 'absent';
}

// ---------------------------------------------------------------------------
// Native plugins.

async function planPlugins(ctx: InstallContext): Promise<PlannedPlugin[]> {
  const planned: PlannedPlugin[] = [];
  for (const host of PROVIDERS) {
    const plugin = await ctx.plugin(host);
    if (plugin.state === 'absent') continue;
    // Only an enabled plugin is removed, and only with a command the host has for it.
    const runnable = plugin.state === 'enabled' && pluginRemovalCommand(host) !== undefined && Boolean(await ctx.executable(host));
    planned.push({ host, state: plugin.state, action: runnable ? 'remove' : 'hint', command: pluginRemovalHint(host), ...(plugin.detail ? { detail: plugin.detail } : {}) });
  }
  return planned;
}

function pluginHint(plugin: PlannedPlugin): string {
  if (plugin.state === 'disabled') return 'installed but disabled; to remove it: ' + plugin.command;
  if (plugin.state === 'unknown') return 'could not tell whether it is installed (' + (plugin.detail ?? 'unknown') + '); if it is: ' + plugin.command;
  if (pluginRemovalCommand(plugin.host)) return HOST_LABELS[plugin.host] + ' CLI not found; to remove it: ' + plugin.command;
  return 'AgentMux has no command for it; ' + plugin.command;
}

// ---------------------------------------------------------------------------
// The broker.

async function planBroker(statePath: string): Promise<UninstallPlan['broker']> {
  const report = await brokerReport(statePath).catch((error) => ({ info: { running: 'unknown' as const, error: message(error) } }));
  const info = report.info;
  if (info.running === false) return { state: 'not-running', detail: 'not running', jobs: [] };
  if (info.running === 'unknown') return { state: 'unknown', detail: 'could not be checked: ' + info.error, jobs: [] };
  // A broker before 0.7 does not report its jobs: it is found busy when asked to stop.
  if (!info.activeJobs) return { state: 'running', detail: describeBroker(report), jobs: [] };
  return { state: 'busy', detail: describeBroker(report), jobs: await pendingWork(statePath, info.owner?.instanceId).catch(() => []) };
}

/** Stop the broker if it is idle (any version). A busy one keeps running and its jobs are listed. */
async function stopIdle(statePath: string): Promise<UninstallResult['broker'] & { exited?: boolean }> {
  try {
    const r = await stopBroker(statePath);
    if (!r.stopped) return { status: 'not-running', detail: 'not running', jobs: [] };
    const who = 'the broker (AgentMux ' + (r.version ?? 'unknown') + ', pid ' + (r.pid ?? 'unknown') + ')';
    return { status: 'stopped', detail: r.exited ? 'stopped ' + who : 'asked ' + who + ' to stop; it was still exiting', jobs: [], exited: r.exited };
  } catch (error) {
    if (!(error instanceof BrokerBusyError)) return { status: 'failed', detail: message(error).split('\n')[0]!, jobs: [] };
    const jobs = await pendingWork(statePath).catch(() => []);
    return { status: 'kept', detail: 'left running: it has work in progress, and exits by itself when that ends', jobs };
  }
}

// ---------------------------------------------------------------------------
// Worktrees.

/** The recorded worktrees that still exist, split by whether work is left in them. A missing or
 * unreadable state has none. */
async function planWorktrees(statePath: string): Promise<UninstallPlan['worktrees']> {
  const state = await new StateStore(statePath).load().catch(() => undefined);
  const remove: WorktreeEntry[] = [];
  const keep: WorktreeEntry[] = [];
  for (const agent of Object.values(state?.agents ?? {})) {
    if (agent.workspace !== 'worktree' || !agent.worktreePath || !agent.gitRoot || agent.worktreeCleanedAt || !existsSync(agent.worktreePath)) continue;
    const entry: WorktreeEntry = { agentId: agent.id, worker: agent.name ?? agent.id, path: agent.worktreePath, gitRoot: agent.gitRoot, left: await workLeft(state!, agent) };
    (entry.left.length ? keep : remove).push(entry);
  }
  return { remove, keep };
}

/** What removing the worktree would lose: a job in flight or to recover, uncommitted changes, or
 * commits past its base that were never applied. One that cannot be checked is kept. */
async function workLeft(state: AgentmuxState, agent: AgentSession): Promise<string[]> {
  const left: string[] = [];
  if (agentHasPending(state, agent.id)) left.push('a job still queued or running');
  if (agent.recoveryRequired) left.push('a turn to recover');
  try {
    const status = await inspectWorktree(agent.worktreePath!, agent.gitRoot!, agent.worktreeBaseCommit ?? '');
    const changes = status.porcelain ? status.porcelain.split(/\r?\n/).length : 0;
    if (changes) left.push(changes + ' uncommitted change' + (changes === 1 ? '' : 's'));
    if (!agent.worktreeAppliedAt) {
      if (!agent.worktreeBaseCommit) left.push('no recorded base commit to compare its commits with');
      else if (status.currentHead !== agent.worktreeBaseCommit) left.push('commits that were never applied');
    }
  } catch (error) {
    left.push('could not be checked: ' + message(error).split('\n')[0]);
  }
  return left;
}

/** Checked again now (a job may have started since the plan), then removed with git as the
 * workspace cleanup does, and marked cleaned in the state. */
async function removeWorktrees(statePath: string): Promise<UninstallResult['worktrees']> {
  const { remove, keep } = await planWorktrees(statePath);
  const removed: WorktreeEntry[] = [];
  const failed: (WorktreeEntry & { error: string })[] = [];
  for (const entry of remove) {
    try {
      await cleanupWorktree(entry.path, entry.gitRoot, false);
      removed.push(entry);
    } catch (error) {
      failed.push({ ...entry, error: message(error).split('\n')[0]! });
    }
  }
  if (removed.length) {
    await new StateStore(statePath).transaction((fresh) => {
      const at = new Date().toISOString();
      for (const entry of removed) {
        const agent = fresh.agents[entry.agentId];
        if (!agent || agent.worktreeCleanedAt) continue;
        agent.worktreeCleanedAt = at;
        agent.updatedAt = at;
        appendEvent(fresh, { type: 'workspace.cleaned', createdAt: at, teamId: agent.teamId, agentId: agent.id, detail: { forced: false, removed: true, uninstall: true } });
      }
    }).catch(() => undefined);
  }
  return { removed, kept: keep, failed };
}

// ---------------------------------------------------------------------------
// --purge: AGENTMUX_HOME (state, logs, backups, tray files, worktrees).

function purgeRefusal(home: string, homeDir: string, brokerBusy: boolean, kept: number, force?: boolean): { refused?: string } {
  const target = resolve(home);
  const inside = relative(target, resolve(homeDir));
  if (parse(target).root === target || inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
    return { refused: 'AGENTMUX_HOME is ' + target + ', which holds your home folder; delete what you want there yourself' };
  }
  if (brokerBusy) return { refused: 'the broker is running jobs' };
  if (existsSync(join(target, 'accounts'))) {
    return { refused: 'isolated native accounts may contain login state and transcripts. Keep or back up the accounts directory before purging; normal uninstall leaves it alone' };
  }
  if (kept && !force) return { refused: kept + ' worktree' + (kept === 1 ? '' : 's') + ' with work left would go with it; apply or discard ' + (kept === 1 ? 'it' : 'them') + ', or add --force' };
  return {};
}

async function purgeHome(home: string, homeDir: string, broker: Awaited<ReturnType<typeof stopIdle>>, worktrees: UninstallResult['worktrees'], force?: boolean): Promise<NonNullable<UninstallResult['purge']>> {
  const stillRunning = broker.status === 'kept' || broker.status === 'failed' || (broker.status === 'stopped' && !broker.exited);
  const refused = stillRunning
    ? { refused: broker.status === 'stopped' ? 'the broker was still exiting; run this again in a moment' : broker.status === 'kept' ? 'the broker is still running' : 'the broker could not be stopped' }
    : purgeRefusal(home, homeDir, false, worktrees.kept.length, force);
  if (refused.refused) return { path: home, status: 'refused', detail: 'not deleted: ' + refused.refused };
  if (!existsSync(home)) return { path: home, status: 'absent', detail: 'nothing to delete at ' + home };
  // Codex finds a thread started under an added login by that login's folder: its links stay.
  let links = false;
  try {
    links = await retireCodexLogins(home);
    const paths = links ? (await readdir(home)).filter((name) => name !== basename(codexLoginsDir(home))).map((name) => join(home, name)) : [home];
    for (const path of paths) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    return { path: home, status: 'failed', detail: message(error) };
  }
  // Worktrees deleted with it (kept with --force, or ones git would not remove) leave a record in
  // their repository; git drops the records of missing worktrees.
  for (const entry of [...worktrees.kept, ...worktrees.failed]) {
    if (!existsSync(entry.path)) await cleanupWorktree(entry.path, entry.gitRoot).catch(() => undefined);
  }
  return { path: home, status: 'removed', detail: 'deleted ' + home +
    (links ? ', except the folder links in ' + codexLoginsDir(home) + ' by which Codex finds threads started under an added login' : '') };
}

// ---------------------------------------------------------------------------
// Output.

export type PlanMode = 'dry-run' | 'ask' | 'needs-yes';

export function formatUninstallPlan(plan: UninstallPlan, mode: PlanMode): string {
  const out = [
    'agentmux uninstall' + (mode === 'dry-run' ? ' (dry run: nothing is changed)' : ''),
    '',
    'AgentMux ' + plan.version + ' (' + (plan.install.kind === 'npx' ? 'run through npx' : 'installed') + ' at ' + plan.install.path + ')',
  ];
  // The backups folder is kept with AGENTMUX_HOME (see backupsItem.remove); only 0.6's files go.
  const backups = plan.items.find((i) => i.id === backupsItem.id && i.present);
  const present = plan.items.filter((i) => i.present && i !== backups);
  const absent = plan.items.filter((i) => !i.present);
  if (present.length) {
    const width = Math.max(...present.map((i) => i.label.length)) + 2;
    out.push('', 'Remove');
    for (const item of present) {
      const note = item.state === 'broken' || item.state === 'unknown' ? ' (' + item.state + ': ' + item.detail + ')' : '';
      out.push('  ' + item.label.padEnd(width) + (item.path ?? item.detail) + note);
    }
  }
  if (backups && !plan.purge) {
    out.push('', 'Keep', '  ' + backups.label + ': ' + backups.path + ', copies of your configs from before AgentMux changed them (--purge deletes it)' +
      (/agentmux-backup/.test(backups.detail) ? '; the old AgentMux 0.6 backup files next to your configs are removed' : ''));
  }
  if (absent.length) out.push('', 'Nothing to remove: ' + absent.map((i) => i.label).join(', '));
  if (plan.plugins.length) {
    out.push('', 'Native AgentMux plugins');
    for (const p of plan.plugins) out.push('  ' + HOST_LABELS[p.host] + ': ' + (p.action === 'remove' ? 'remove with ' + p.command : pluginHint(p)));
  }
  const broker = plan.broker;
  out.push('', 'Broker: ' + (broker.state === 'not-running' ? 'not running'
    : broker.state === 'unknown' ? broker.detail + '; it is stopped only if idle'
      : broker.state === 'busy' ? 'kept running, it has work (' + broker.detail + ')' + (plan.purge ? '; --purge is refused while it runs' : '')
        : 'stop it if idle (' + broker.detail + ')'));
  for (const job of broker.jobs) out.push(job);
  const { remove, keep } = plan.worktrees;
  if (remove.length || keep.length) {
    out.push('', 'Worktrees that workers made in your repositories');
    for (const w of remove) out.push('  remove ' + w.path + ' (worker ' + w.worker + '): no work left');
    for (const w of keep) out.push('  keep   ' + w.path + ' (worker ' + w.worker + '): ' + w.left.join('; '));
    if (keep.length) out.push('  To keep that work, apply it first with the workspace tool (action "apply") in your host.');
  }
  if (plan.purge) {
    out.push('', 'Purge: ' + (plan.purge.refused ? 'refused, ' + plan.purge.refused : 'delete ' + plan.purge.path + ' (state, logs, backups, tray files)'));
  }
  out.push('', 'Your own statusline, other MCP servers and the rest of your settings stay.');
  if (plan.npm) out.push('After this command, remove the package: ' + plan.npm);
  if (mode === 'needs-yes') out.push('', 'Nothing was changed. Run this again with --yes (or in a terminal, to be asked) to uninstall.');
  return out.join('\n') + '\n';
}

const MARK: Record<RemovalStatus, string> = { removed: '✓', absent: '-', kept: '-', failed: '✗' };

export function formatUninstallResult(result: UninstallResult): string {
  const out: string[] = [];
  const absent = result.items.filter((i) => i.status === 'absent');
  for (const item of result.items) {
    if (item.status === 'absent') continue;
    out.push(MARK[item.status] + ' ' + item.label + ': ' + (item.status === 'failed' ? 'failed: ' : '') + item.detail);
  }
  if (absent.length) out.push('- Nothing to remove: ' + absent.map((i) => i.label).join(', '));
  if (result.plugins.length) {
    out.push('', 'Native AgentMux plugins');
    for (const p of result.plugins) out.push(MARK[p.status] + ' ' + HOST_LABELS[p.host] + ': ' + (p.status === 'failed' ? 'failed: ' : '') + p.detail);
  }
  const broker = result.broker;
  out.push('', (broker.status === 'stopped' ? '✓' : broker.status === 'failed' ? '✗' : '-') + ' Broker: ' + (broker.status === 'failed' ? 'failed: ' : '') + broker.detail);
  for (const job of broker.jobs) out.push(job);
  const { removed, kept, failed } = result.worktrees;
  if (removed.length || kept.length || failed.length) {
    out.push('', 'Worktrees');
    for (const w of removed) out.push('✓ removed ' + w.path + ' (worker ' + w.worker + ')');
    for (const w of failed) out.push('✗ ' + w.path + ' (worker ' + w.worker + '): failed: ' + w.error);
    for (const w of kept) {
      out.push('- kept ' + w.path + ' (worker ' + w.worker + '): ' + w.left.join('; '));
      out.push('    its work stays in that folder; to discard it: ' + formatCommand(['git', '-C', w.gitRoot, 'worktree', 'remove', '--force', w.path]));
    }
  }
  if (result.purge) out.push('', (result.purge.status === 'removed' ? '✓' : result.purge.status === 'absent' ? '-' : '✗') + ' Purge: ' + result.purge.detail);
  if (result.hostsToRestart.length) {
    out.push('', 'Fully quit and reopen ' + andList(result.hostsToRestart.map((h) => HOST_LABELS[h])) + ' so they stop running AgentMux.');
  }
  if (!result.ok || result.npm) out.push('');
  if (!result.ok) {
    out.push('Not everything was removed: run this again once it can be' +
      (result.npm ? ' (once the package is gone: ' + formatCommand(['npx', '-y', PACKAGE_NAME + '@latest', 'uninstall']) + ').' : '.'));
  }
  if (result.npm) out.push('Last step, remove the package: ' + result.npm);
  return 'agentmux uninstall\n\n' + out.join('\n') + '\n';
}

function andList(words: string[]): string {
  return words.length < 2 ? words.join('') : words.slice(0, -1).join(', ') + ' and ' + words[words.length - 1];
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
