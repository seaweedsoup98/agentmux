/** Everything AgentMux puts on the machine, in one table. Each item is checked where it lives (no
 * install record), applied by setup and removed by uninstall. Nothing else installs these. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeSettingsFile, installClaudeStatusline, removeClaudeStatusline, statuslineSetting } from '../claude-statusline.js';
import { discoverExecutable } from '../discovery.js';
import { PROVIDERS, type ProviderName } from '../types.js';
import { addCodexForwarding, codexEnvVars, hasCodexSection, removeCodexForwarding } from './codex-config.js';
import { CODEX_FORWARDED_ENV, LEGACY_CHANNEL_ENV } from './env.js';
import {
  backupRoot, backupSummary, legacyBackups, pruneBackups, readText, removeOwned, writeOwnedFile, writeSharedConfig, BACKUPS_KEPT,
} from './files.js';
import { HOST_LABELS, agyConfigDir, claudeConfigDir, codexConfigPath, pluginState, sharedConfigPaths, type PluginState } from './host-config.js';
import { currentLaunch, npxSkipReason, type Launch, type RuntimeSpec } from './launch.js';
import { checkMcpEntry, mcpItem } from './mcp.js';
import { trayItem } from './tray.js';
import type { InstallContext, InstallItem, ItemChange, ItemCheck, ItemState } from './types.js';
import { systemWindowsShell, type WindowsShell } from './windows.js';

export type { InstallContext, InstallItem, ItemChange, ItemCheck, ItemState } from './types.js';

// ---------------------------------------------------------------------------
// Skills: the orchestration skill in each host's personal skills folder.

function skillRoot(host: ProviderName, homeDir: string): string {
  return host === 'antigravity' ? agyConfigDir(homeDir) : host === 'claude' ? claudeConfigDir(homeDir) : join(homeDir, '.agents');
}
export function skillFolder(host: ProviderName, homeDir: string): string { return join(skillRoot(host, homeDir), 'skills', 'agentmux-orchestrate'); }

async function bundledSkill(host: ProviderName): Promise<string> {
  const source = await readFile(new URL('../../plugins/' + host + '/skills/orchestrate/SKILL.md', import.meta.url), 'utf8');
  return source.replace(/^name:\s*orchestrate\s*$/m, 'name: agentmux-orchestrate');
}

async function ownedFileCheck(path: string, wanted: string, what: string): Promise<ItemCheck> {
  let text: string | undefined;
  try { text = await readText(path); } catch (error) { return { state: 'broken', detail: 'cannot read ' + path + ': ' + message(error), path }; }
  if (text === undefined) return { state: 'missing', detail: 'not installed', path };
  return text === wanted ? { state: 'installed', detail: 'current', path } : { state: 'outdated', detail: 'an older ' + what, path };
}

function skillItem(host: ProviderName): InstallItem {
  const file = (ctx: InstallContext) => join(skillFolder(host, ctx.homeDir), 'SKILL.md');
  const check = async (ctx: InstallContext): Promise<ItemCheck> => {
    if ((await ctx.plugin(host)).state === 'enabled') return { state: 'installed', detail: 'from the native AgentMux plugin' };
    return ownedFileCheck(file(ctx), await bundledSkill(host), 'skill');
  };
  return {
    id: 'skill:' + host,
    label: HOST_LABELS[host] + ' skill',
    host,
    check,
    async apply(ctx) {
      if ((await ctx.plugin(host)).state === 'enabled') return { status: 'unchanged', detail: 'the native AgentMux plugin provides it' };
      if (ctx.dryRun) return { status: (await check(ctx)).state === 'installed' ? 'unchanged' : 'planned', detail: file(ctx) };
      return (await writeOwnedFile(file(ctx), await bundledSkill(host))) ? { status: 'changed', detail: file(ctx) } : { status: 'unchanged', detail: file(ctx) };
    },
    async remove(ctx) {
      const folder = skillFolder(host, ctx.homeDir);
      if (ctx.dryRun) return { status: 'planned', detail: 'remove ' + folder };
      return (await removeOwned(folder)) ? { status: 'changed', detail: 'removed ' + folder } : { status: 'unchanged', detail: 'no skill in ' + folder };
    },
  };
}

// ---------------------------------------------------------------------------
// AGY workers: the read-only profile and the AgentMux MCP entry they start (B5).

export function agyProfilePath(homeDir: string): string { return join(agyConfigDir(homeDir), 'agents', 'agentmux-readonly.md'); }
async function bundledProfile(): Promise<string> { return readFile(new URL('../../plugins/antigravity/agents/agentmux-readonly.md', import.meta.url), 'utf8'); }

const agyMcp = mcpItem('antigravity');
const STATE_ORDER: ItemState[] = ['broken', 'unknown', 'outdated', 'missing', 'installed'];
const worst = (...states: ItemState[]): ItemState => STATE_ORDER.find((s) => states.includes(s)) ?? 'installed';

export const agyWorkerItem: InstallItem = {
  id: 'agy-worker',
  label: 'Antigravity worker profile',
  host: 'antigravity',
  async check(ctx) {
    if ((await ctx.plugin('antigravity')).state === 'enabled') return { state: 'installed', detail: 'from the native AgentMux plugin' };
    const profile = await ownedFileCheck(agyProfilePath(ctx.homeDir), await bundledProfile(), 'read-only profile');
    const entry = await checkMcpEntry('antigravity', ctx);
    const state = worst(profile.state, entry.state);
    return { state, detail: 'read-only profile: ' + profile.detail + '; AgentMux MCP entry: ' + entry.detail, path: agyProfilePath(ctx.homeDir) };
  },
  async apply(ctx) {
    if ((await ctx.plugin('antigravity')).state === 'enabled') return { status: 'unchanged', detail: 'the native AgentMux plugin provides it' };
    const path = agyProfilePath(ctx.homeDir);
    const entry = await agyMcp.apply(ctx);
    if (ctx.dryRun) return { status: 'planned', detail: path + ' | ' + entry.detail };
    const wrote = await writeOwnedFile(path, await bundledProfile());
    const changed = wrote || entry.status === 'changed';
    if (entry.status === 'failed') return { ...entry, detail: 'MCP entry: ' + entry.detail };
    return { status: changed ? 'changed' : 'unchanged', detail: path + (entry.status === 'changed' ? ' and the AgentMux MCP entry' : ''), ...(entry.backups ? { backups: entry.backups } : {}) };
  },
  async remove(ctx) {
    const path = agyProfilePath(ctx.homeDir);
    if (ctx.dryRun) return { status: 'planned', detail: 'remove ' + path + ' and the AgentMux MCP entry' };
    const removed = await removeOwned(path);
    const entry = await agyMcp.remove(ctx);
    if (entry.status === 'failed') return entry;
    return { status: removed || entry.status === 'changed' ? 'changed' : 'unchanged', detail: (removed ? 'removed ' + path : 'no profile') + '; ' + entry.detail, ...(entry.backups ? { backups: entry.backups } : {}) };
  },
};

// ---------------------------------------------------------------------------
// Codex env_vars: Codex gives its MCP servers only the variables it names.

export const codexEnvItem: InstallItem = {
  id: 'codex-env',
  label: 'Codex env_vars',
  host: 'codex',
  async check(ctx) {
    const path = codexConfigPath(ctx.homeDir);
    let text: string | undefined;
    try { text = await readText(path); } catch (error) { return { state: 'broken', detail: message(error), path }; }
    if (text === undefined || !hasCodexSection(text)) {
      const plugin = await ctx.plugin('codex');
      return { state: 'missing', detail: plugin.state === 'enabled' ? 'not used: Codex starts AgentMux through its plugin' : 'no direct Codex entry', path };
    }
    const values = codexEnvVars(text);
    if (!values) return { state: 'unknown', detail: 'env_vars is not a one-line list; make sure it names ' + CODEX_FORWARDED_ENV.join(', '), path };
    const missing = CODEX_FORWARDED_ENV.filter((k) => !values.includes(k));
    const legacy = values.includes(LEGACY_CHANNEL_ENV);
    if (!missing.length && !legacy) return { state: 'installed', detail: 'forwards ' + CODEX_FORWARDED_ENV.length + ' AgentMux variables', path };
    return { state: 'outdated', detail: [missing.length ? 'does not forward ' + missing.join(', ') : '', legacy ? 'forwards ' + LEGACY_CHANNEL_ENV + ' from AgentMux 0.6' : ''].filter(Boolean).join('; '), path };
  },
  async apply(ctx) {
    const path = codexConfigPath(ctx.homeDir);
    const text = await readText(path);
    if (text === undefined || !hasCodexSection(text)) {
      if ((await ctx.plugin('codex')).state === 'enabled') return { status: 'unchanged', detail: 'not used: Codex starts AgentMux through its plugin' };
      return ctx.dryRun ? { status: 'planned', detail: 'env_vars in ' + path + ' once the entry is added' } : { status: 'skipped', detail: 'no direct Codex entry' };
    }
    const after = addCodexForwarding(text);
    if (after === undefined) return { status: 'skipped', detail: 'left alone: complex TOML in ' + path + '; make sure env_vars names ' + CODEX_FORWARDED_ENV.join(', ') };
    if (after === text) return { status: 'unchanged', detail: path };
    if (ctx.dryRun) return { status: 'planned', detail: 'env_vars in ' + path };
    const backup = await writeSharedConfig(path, after, text);
    return { status: 'changed', detail: 'env_vars in ' + path, ...(backup ? { backups: [backup] } : {}) };
  },
  async remove(ctx) {
    const path = codexConfigPath(ctx.homeDir);
    const text = await readText(path);
    if (text === undefined || !hasCodexSection(text)) return { status: 'unchanged', detail: 'no direct Codex entry' };
    const after = removeCodexForwarding(text);
    if (after === undefined) return { status: 'skipped', detail: 'left alone: complex TOML in ' + path };
    if (after === text) return { status: 'unchanged', detail: path };
    if (ctx.dryRun) return { status: 'planned', detail: 'AgentMux variables out of env_vars in ' + path };
    const backup = await writeSharedConfig(path, after, text);
    return { status: 'changed', detail: 'removed AgentMux variables from env_vars in ' + path, ...(backup ? { backups: [backup] } : {}) };
  },
};

// ---------------------------------------------------------------------------
// Claude statusline: the quota feed, only when AgentMux set it (a user's own is never touched).

export const statuslineItem: InstallItem = {
  id: 'statusline',
  label: 'Claude statusline',
  host: 'claude',
  async check(ctx) {
    let setting;
    // An unreadable settings.json says nothing about whether AgentMux set the statusline: unknown, not
    // broken, so `setup --refresh` (which updates outdated and broken items) leaves it alone.
    try { setting = await statuslineSetting(ctx.runtime, ctx.homeDir); } catch (error) { return { state: 'unknown', detail: 'cannot read ' + claudeSettingsFile(ctx.homeDir) + ': ' + message(error), path: claudeSettingsFile(ctx.homeDir) }; }
    const path = setting.file;
    if (setting.kind === 'own') return { state: 'installed', detail: 'feeds Claude quota to this AgentMux', path };
    if (setting.kind === 'own-outdated') return { state: 'outdated', detail: 'runs ' + setting.command + ', not this AgentMux', path };
    if (setting.kind === 'user') return setting.capturing
      ? { state: 'installed', detail: 'your own statusline feeds AgentMux', path }
      : { state: 'missing', detail: 'your own statusline is set; AgentMux leaves it alone', path };
    return { state: 'missing', detail: 'not set', path };
  },
  async apply(ctx) {
    if (ctx.launch.kind === 'npx') return { status: 'skipped', detail: npxSkipReason('The Claude statusline', ctx.launch) };
    const r = await installClaudeStatusline(ctx.runtime, ctx.homeDir, ctx.dryRun);
    if (r.status === 'exists') return { status: 'skipped', detail: 'your Claude Code statusline runs its own command (' + r.command + '); left unchanged' };
    if (r.status === 'already') return { status: 'unchanged', detail: r.file };
    if (ctx.dryRun) return { status: 'planned', detail: 'statusline in ' + r.file + ': ' + r.command };
    return { status: 'changed', detail: 'statusline ' + (r.status === 'updated' ? 'updated' : 'set') + ' in ' + r.file + ': ' + r.command, ...(r.backup ? { backups: [r.backup] } : {}) };
  },
  async remove(ctx) {
    if (ctx.dryRun) return { status: 'planned', detail: 'remove the AgentMux statusline, if AgentMux set it' };
    const r = await removeClaudeStatusline(ctx.homeDir);
    return r.removed ? { status: 'changed', detail: 'removed the AgentMux statusline from ' + r.file }
      : { status: 'unchanged', detail: r.command ? 'your own statusline stays: ' + r.command : 'no statusline set' };
  },
};

// ---------------------------------------------------------------------------
// Backups of shared config files.

export const backupsItem: InstallItem = {
  id: 'backups',
  label: 'Config backups',
  async check(ctx) {
    const root = backupRoot();
    const summary = await backupSummary(root);
    const legacy = await legacyBackups(sharedConfigPaths(ctx.homeDir));
    // Backups are never a problem: setup prunes extra ones and offers to delete AgentMux 0.6's.
    const notes = [
      summary.files ? summary.files + ' backup' + (summary.files === 1 ? '' : 's') + ' of ' + summary.folders + ' file' + (summary.folders === 1 ? '' : 's') + ' (newest ' + BACKUPS_KEPT + ' each)' : 'none yet',
      summary.overLimit ? 'more than ' + BACKUPS_KEPT + ' for ' + summary.overLimit + ' file(s) until the next setup' : '',
      legacy.length ? legacy.length + ' old *.agentmux-backup-* file' + (legacy.length === 1 ? '' : 's') + ' next to your configs (setup lists them and asks before deleting)' : '',
    ].filter(Boolean);
    return { state: summary.files || legacy.length ? 'installed' : 'missing', detail: notes.join('; '), path: root };
  },
  async apply(ctx) {
    if (ctx.dryRun) return { status: 'planned', detail: 'keep the newest ' + BACKUPS_KEPT + ' backups of each file' };
    const removed = await pruneBackups();
    return removed.length ? { status: 'changed', detail: 'removed ' + removed.length + ' older backup(s)' } : { status: 'unchanged', detail: backupRoot() };
  },
  // The 0.6 files next to the user's configs go. ~/.agentmux/backups stays with the rest of
  // AGENTMUX_HOME (uninstall --purge deletes it): it holds the copies of the configs that removing
  // the other items has just changed.
  async remove(ctx) {
    const root = backupRoot();
    const legacy = await legacyBackups(sharedConfigPaths(ctx.homeDir));
    const kept = (await backupSummary(root)).files ? 'kept ' + root + ', copies of your configs from before they were changed (--purge deletes it)' : '';
    if (ctx.dryRun) return { status: 'planned', detail: [legacy.length ? 'remove ' + legacy.length + ' old backup file(s)' : '', kept].filter(Boolean).join('; ') || 'no backups' };
    for (const file of legacy) await removeOwned(file);
    if (legacy.length) return { status: 'changed', detail: ['removed ' + legacy.length + ' old backup file(s)', kept].filter(Boolean).join('; ') };
    return kept ? { status: 'skipped', detail: kept } : { status: 'unchanged', detail: 'no backups' };
  },
};

// ---------------------------------------------------------------------------
// The table.

export const mcpItems: Record<ProviderName, InstallItem> = { codex: mcpItem('codex'), claude: mcpItem('claude'), antigravity: agyMcp };
export const skillItems: Record<ProviderName, InstallItem> = { codex: skillItem('codex'), claude: skillItem('claude'), antigravity: skillItem('antigravity') };

export const INSTALL_ITEMS: readonly InstallItem[] = [
  ...PROVIDERS.map((host) => mcpItems[host]),
  ...PROVIDERS.map((host) => skillItems[host]),
  agyWorkerItem,
  codexEnvItem,
  statuslineItem,
  trayItem,
  backupsItem,
];

export { trayItem };

/** What setup applies for one host: its MCP entry (or native plugin), skill, Codex env_vars, AGY worker profile. */
export function hostItems(host: ProviderName): InstallItem[] {
  return [mcpItems[host], skillItems[host], ...(host === 'codex' ? [codexEnvItem] : []), ...(host === 'antigravity' ? [agyWorkerItem] : [])];
}

export interface ContextOptions {
  homeDir: string;
  runtime: RuntimeSpec;
  launch?: Launch;
  platform?: NodeJS.Platform;
  windows?: WindowsShell;
  dryRun?: boolean;
  /** Native CLIs already found (setup has them from its provider check). */
  executables?: Partial<Record<ProviderName, string>>;
}

export function createInstallContext(options: ContextOptions): InstallContext {
  const executables = new Map<ProviderName, Promise<string | undefined>>();
  for (const [host, path] of Object.entries(options.executables ?? {}) as [ProviderName, string | undefined][]) executables.set(host, Promise.resolve(path));
  let plugins = new Map<ProviderName, Promise<{ state: PluginState; detail?: string }>>();
  const ctx: InstallContext = {
    homeDir: options.homeDir,
    launch: options.launch ?? currentLaunch(),
    runtime: options.runtime,
    platform: options.platform ?? process.platform,
    windows: options.windows ?? systemWindowsShell,
    dryRun: Boolean(options.dryRun),
    executable(host) {
      if (!executables.has(host)) executables.set(host, discoverExecutable(host).then((r) => r.executable, () => undefined));
      return executables.get(host)!;
    },
    plugin(host) {
      if (!plugins.has(host)) plugins.set(host, (async () => pluginState(host, options.homeDir, host === 'antigravity' ? await ctx.executable(host) : undefined))());
      return plugins.get(host)!;
    },
    forgetPlugins() { plugins = new Map(); },
  };
  return ctx;
}

export interface CheckedItem extends ItemCheck { id: string; label: string; host?: ProviderName }

/** Every item's check, in table order. A check that throws is reported as unknown. */
export async function checkItems(ctx: InstallContext, items: readonly InstallItem[] = INSTALL_ITEMS): Promise<CheckedItem[]> {
  return Promise.all(items.map(async (item) => {
    const check = await item.check(ctx).catch((error): ItemCheck => ({ state: 'unknown', detail: 'check failed: ' + message(error) }));
    return { id: item.id, label: item.label, ...(item.host ? { host: item.host } : {}), ...check };
  }));
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
