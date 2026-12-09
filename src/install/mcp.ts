/** The `agentmux` MCP entry in each host's config. Checked by reading the file; changed in place when
 * it exists (keeping the user's env, approvals and other fields), added with the host's own
 * `mcp add` when it does not. A host whose native AgentMux plugin is enabled gets the plugin
 * refreshed instead of a second, duplicate entry. */
import { formatCommand } from '../cli/shell-quote.js';
import { runCommand } from '../command.js';
import { classifyLaunch } from '../host-targets.js';
import type { ProviderName } from '../types.js';
import { removeCodexSection, replaceCodexLaunch } from './codex-config.js';
import { LEGACY_CHANNEL_ENV } from './env.js';
import { parseJsonObject, writeSharedConfig } from './files.js';
import { HOST_LABELS, readMcpEntry, type McpEntry } from './host-config.js';
import { agentmuxCommand } from './launch.js';
import { installPlugin, pluginRemovalHint } from './plugins.js';
import type { InstallContext, InstallItem, ItemChange, ItemCheck } from './types.js';

function sameLaunch(entry: McpEntry, runtime: { command: string; args: string[] }): boolean {
  return entry.command === runtime.command && entry.args.length === runtime.args.length && entry.args.every((a, i) => a === runtime.args[i]);
}

function hasLegacyChannel(entry: McpEntry): boolean {
  return Boolean(entry.env && Object.hasOwn(entry.env, LEGACY_CHANNEL_ENV));
}

export async function checkMcpEntry(host: ProviderName, ctx: InstallContext): Promise<ItemCheck> {
  const read = await readMcpEntry(host, ctx.homeDir);
  const path = read.path;
  if (read.error) return { state: 'broken', detail: 'cannot read ' + path + ': ' + read.error, path };
  const plugin = await ctx.plugin(host);
  const entry = read.entry;
  if (!entry) {
    if (plugin.state === 'enabled') return { state: 'installed', detail: 'through the native AgentMux plugin', path };
    if (plugin.state === 'unknown') return { state: 'unknown', detail: 'could not tell whether the AgentMux plugin is enabled: ' + (plugin.detail ?? 'unknown'), path };
    return { state: 'missing', detail: plugin.state === 'disabled' ? 'the AgentMux plugin is disabled and there is no direct entry' : 'not registered', path };
  }
  const duplicate = plugin.state === 'enabled' ? ' (the native plugin is enabled too, so the tools appear twice: ' + agentmuxCommand('plugins install --replace-mcp', ctx.launch) + ')' : '';
  if (entry.command && sameLaunch(entry, ctx.runtime)) {
    if (hasLegacyChannel(entry)) return { state: 'outdated', detail: 'sets ' + LEGACY_CHANNEL_ENV + ' from AgentMux 0.6; channel push is gone', path };
    return { state: 'installed', detail: 'launches this AgentMux' + duplicate, path };
  }
  if (!entry.command) return { state: 'outdated', detail: 'not a local launch command', path };
  const target = await classifyLaunch(entry.command, entry.args);
  const launched = target.entry ?? formatCommand([entry.command, ...entry.args]);
  if (target.status === 'missing_entry') return { state: 'broken', detail: 'launches a missing file ' + launched, path };
  return {
    state: 'outdated',
    detail: 'launches ' + (target.version ? 'AgentMux ' + target.version + ' (' + launched + ')' : launched) + ', not this AgentMux' + duplicate,
    path,
  };
}

async function applyMcpEntry(host: ProviderName, ctx: InstallContext): Promise<ItemChange> {
  const plugin = await ctx.plugin(host);
  const executable = host === 'antigravity' && !(plugin.state === 'enabled') ? undefined : await ctx.executable(host);
  if (plugin.state === 'enabled') {
    if (!executable) return { status: 'failed', detail: HOST_LABELS[host] + ' CLI not found to refresh its AgentMux plugin' };
    const commands = await installPlugin(host, { executable, installed: true, dryRun: ctx.dryRun });
    ctx.forgetPlugins();
    return ctx.dryRun ? { status: 'planned', detail: 'refresh the native plugin: ' + commands.join(' && ') } : { status: 'changed', detail: 'refreshed the native AgentMux plugin' };
  }
  if (plugin.state === 'unknown') return { status: 'failed', detail: 'not configured: could not tell whether the AgentMux plugin is enabled (' + (plugin.detail ?? 'unknown') + '); rerun setup' };
  const check = await checkMcpEntry(host, ctx);
  if (check.state === 'installed') return { status: 'unchanged', detail: check.detail };
  const runtime = ctx.runtime;
  const read = await readMcpEntry(host, ctx.homeDir);
  if (read.error) return { status: 'failed', detail: 'Cannot safely update ' + read.path + ': ' + read.error };

  if (host === 'antigravity') {
    if (ctx.dryRun) return { status: 'planned', detail: read.path + ' -> mcpServers.agentmux = ' + JSON.stringify({ command: runtime.command, args: runtime.args }) };
    const backup = await editJsonEntry(read.path, read.text, (entry) => {
      // Keep native tool restrictions and environment configuration, but replace remote transport
      // fields when installing this local server.
      const { url: _url, httpUrl: _httpUrl, serverUrl: _serverUrl, headers: _headers, type: _type, ...kept } = entry ?? {};
      return { ...kept, ...cleanEnv(kept), command: runtime.command, args: runtime.args };
    });
    return { status: 'changed', detail: read.path, ...(backup ? { backups: [backup] } : {}) };
  }

  if (read.entry) {
    if (ctx.dryRun) return { status: 'planned', detail: 'point the entry in ' + read.path + ' at ' + formatCommand([runtime.command, ...runtime.args]) };
    if (host === 'codex') {
      const after = replaceCodexLaunch(read.text ?? '', runtime.command, runtime.args);
      if (after === undefined) return { status: 'failed', detail: 'The Codex AgentMux entry in ' + read.path + ' has complex TOML or transport settings; update only its command and args by hand' };
      const backup = await writeSharedConfig(read.path, after, read.text);
      return { status: 'changed', detail: read.path, ...(backup ? { backups: [backup] } : {}) };
    }
    const backup = await editJsonEntry(read.path, read.text, (entry) => ({ ...entry, type: entry?.type ?? 'stdio', ...cleanEnv(entry ?? {}), command: runtime.command, args: runtime.args }));
    return { status: 'changed', detail: read.path, ...(backup ? { backups: [backup] } : {}) };
  }

  const add = host === 'codex'
    ? ['mcp', 'add', 'agentmux', '--', runtime.command, ...runtime.args]
    : ['mcp', 'add', '--scope', 'user', 'agentmux', '--', runtime.command, ...runtime.args];
  const rendered = formatCommand([host, ...add]);
  if (ctx.dryRun) return { status: 'planned', detail: rendered };
  if (!executable) return { status: 'failed', detail: HOST_LABELS[host] + ' CLI not found to run ' + rendered };
  const result = await runCommand(executable, add, { timeoutMs: 15_000 });
  if (result.exitCode !== 0) {
    return { status: 'failed', detail: host + ' mcp add failed: ' + (result.error || result.stderr.trim() || result.stdout.trim() || 'exit code ' + result.exitCode) };
  }
  return { status: 'changed', detail: rendered };
}

/** The entry's `env` without the 0.6 channel variable (and without `env` when that empties it). */
function cleanEnv(entry: Record<string, any>): { env?: Record<string, unknown> } {
  if (!entry.env || typeof entry.env !== 'object') return {};
  const { [LEGACY_CHANNEL_ENV]: _channel, ...env } = entry.env as Record<string, unknown>;
  return Object.keys(env).length ? { env } : { env: undefined };
}

/** Replace (or, given undefined, delete) `mcpServers.agentmux` of a JSON config. */
async function editJsonEntry(path: string, before: string | undefined, edit: ((entry: Record<string, any> | undefined) => Record<string, any>) | undefined): Promise<string | undefined> {
  const value = parseJsonObject(before, path) ?? {};
  if (value.mcpServers !== undefined && (!value.mcpServers || typeof value.mcpServers !== 'object' || Array.isArray(value.mcpServers))) {
    throw new Error('Existing mcpServers value in ' + path + ' is not a JSON object');
  }
  const servers = { ...(value.mcpServers ?? {}) } as Record<string, any>;
  if (edit) {
    const next = edit(servers.agentmux && typeof servers.agentmux === 'object' ? servers.agentmux : undefined);
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
    servers.agentmux = next;
  } else delete servers.agentmux;
  value.mcpServers = servers;
  const ending = before === undefined || before.endsWith('\n') || !before.trim() ? '\n' : '';
  return writeSharedConfig(path, JSON.stringify(value, null, 2) + ending, before);
}

async function removeMcpEntry(host: ProviderName, ctx: InstallContext): Promise<ItemChange> {
  const read = await readMcpEntry(host, ctx.homeDir);
  if (read.error) return { status: 'failed', detail: 'Cannot safely update ' + read.path + ': ' + read.error };
  const plugin = await ctx.plugin(host);
  const note = plugin.state === 'enabled' ? '; the native AgentMux plugin stays installed (' + pluginRemovalHint(host) + ')' : '';
  if (!read.entry) return { status: 'unchanged', detail: 'no AgentMux entry in ' + read.path + note };
  if (ctx.dryRun) return { status: 'planned', detail: 'remove the AgentMux entry from ' + read.path };
  const backup = host === 'codex'
    ? await writeSharedConfig(read.path, removeCodexSection(read.text ?? ''), read.text)
    : await editJsonEntry(read.path, read.text, undefined);
  return { status: 'changed', detail: 'removed the AgentMux entry from ' + read.path + note, ...(backup ? { backups: [backup] } : {}) };
}

export function mcpItem(host: ProviderName): InstallItem {
  return {
    id: 'mcp:' + host,
    label: HOST_LABELS[host] + ' MCP entry',
    host,
    check: (ctx) => checkMcpEntry(host, ctx),
    apply: (ctx) => applyMcpEntry(host, ctx),
    remove: (ctx) => removeMcpEntry(host, ctx),
  };
}

/** For `plugins install --replace-mcp`: the direct entry, when one exists. */
export async function hasDirectEntry(host: ProviderName, homeDir: string): Promise<boolean> {
  return Boolean((await readMcpEntry(host, homeDir)).entry);
}

