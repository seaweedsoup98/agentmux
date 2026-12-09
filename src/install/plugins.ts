/** The native AgentMux plugins: install, or refresh one that is already installed (C8). */
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCommand } from '../cli/shell-quote.js';
import { runCommand, type CommandResult } from '../command.js';
import type { ProviderName } from '../types.js';

const MARKETPLACE_REPO = 'seaweedsoup98/agentmux';
const MARKETPLACE_NAME = 'agentmux';
export const PLUGIN_ID = 'agentmux@agentmux';
const COMMAND_TIMEOUT_MS = 60_000;

/** The host's own command that removes the plugin, where AgentMux knows one (not for Codex). */
export function pluginRemovalCommand(host: ProviderName): string[] | undefined {
  if (host === 'claude') return ['claude', 'plugin', 'uninstall', PLUGIN_ID, '--scope', 'user'];
  if (host === 'antigravity') return ['agy', 'plugin', 'uninstall', 'agentmux'];
  return undefined;
}

/** How to take the plugin out, for messages. */
export function pluginRemovalHint(host: ProviderName): string {
  const command = pluginRemovalCommand(host);
  return command ? formatCommand(command) : 'remove [plugins."' + PLUGIN_ID + '"] from Codex config.toml';
}

/** Remove the plugin with the host's own command (`agentmux uninstall`). Returns the command run. */
export async function uninstallPlugin(host: ProviderName, executable: string): Promise<string> {
  const parts = pluginRemovalCommand(host);
  if (!parts) throw new Error('AgentMux has no command to remove the ' + host + ' plugin: ' + pluginRemovalHint(host));
  assertSuccess(await runCommand(executable, parts.slice(1), { timeoutMs: COMMAND_TIMEOUT_MS }), parts.slice(0, 3).join(' '));
  return formatCommand(parts);
}

/** The commands that install the plugin, or refresh it when it is there (the same commands: an
 * existing marketplace is upgraded and an existing plugin updated). Runs them unless dryRun. */
export async function installPlugin(host: ProviderName, options: { executable: string; installed: boolean; dryRun: boolean }): Promise<string[]> {
  const run = async (parts: string[], label: string, tolerateExisting = false): Promise<CommandResult> => {
    const result = await runCommand(options.executable, parts.slice(1), { timeoutMs: COMMAND_TIMEOUT_MS });
    if (result.exitCode !== 0 && !(tolerateExisting && isAlreadyConfigured(result))) assertSuccess(result, label);
    return result;
  };
  const commands: string[] = [];

  if (host === 'codex') {
    const marketplaceAdd = ['codex', 'plugin', 'marketplace', 'add', MARKETPLACE_REPO, '--ref', 'main'];
    const marketplaceUpgrade = ['codex', 'plugin', 'marketplace', 'upgrade', MARKETPLACE_NAME];
    const pluginAdd = ['codex', 'plugin', 'add', PLUGIN_ID];
    commands.push(formatCommand(marketplaceAdd), formatCommand(marketplaceUpgrade), formatCommand(pluginAdd));
    if (options.dryRun) return commands;
    const added = await run(marketplaceAdd, 'codex plugin marketplace add', true);
    if (added.exitCode !== 0) await run(marketplaceUpgrade, 'codex plugin marketplace upgrade');
    await run(pluginAdd, 'codex plugin add', true);
    return commands;
  }

  if (host === 'claude') {
    const marketplaceAdd = ['claude', 'plugin', 'marketplace', 'add', MARKETPLACE_REPO + '@main', '--scope', 'user'];
    const marketplaceUpdate = ['claude', 'plugin', 'marketplace', 'update', MARKETPLACE_NAME];
    const pluginInstall = ['claude', 'plugin', 'install', PLUGIN_ID, '--scope', 'user'];
    const pluginUpdate = ['claude', 'plugin', 'update', PLUGIN_ID, '--scope', 'user'];
    const pluginEnable = ['claude', 'plugin', 'enable', PLUGIN_ID, '--scope', 'user'];
    commands.push(formatCommand(marketplaceAdd), formatCommand(marketplaceUpdate), formatCommand(pluginInstall), formatCommand(pluginEnable));
    if (options.dryRun) return commands;
    const added = await run(marketplaceAdd, 'claude plugin marketplace add', true);
    if (added.exitCode !== 0) await run(marketplaceUpdate, 'claude plugin marketplace update');
    const plugin = await run(pluginInstall, 'claude plugin install', true);
    if (plugin.exitCode !== 0) await run(pluginUpdate, 'claude plugin update');
    await run(pluginEnable, 'claude plugin enable');
    return commands;
  }

  const bundlePath = fileURLToPath(new URL('../../plugins/antigravity/', import.meta.url));
  const pluginUninstall = pluginRemovalCommand('antigravity')!;
  const pluginEnable = ['agy', 'plugin', 'enable', 'agentmux'];
  if (options.dryRun) {
    if (options.installed) commands.push(formatCommand(pluginUninstall));
    commands.push(formatCommand(['agy', 'plugin', 'install', '<temporary-local-agentmux-plugin-path>']), formatCommand(pluginEnable));
    return commands;
  }
  const stagingRoot = await mkdtemp(join(tmpdir(), 'agentmux-antigravity-plugin-'));
  const stagedBundle = join(stagingRoot, 'agentmux');
  try {
    // Stage the new bundle completely before touching an existing install. This also avoids AGY
    // treating npm scope paths containing "@" as marketplace references.
    await cp(bundlePath, stagedBundle, { recursive: true });
    if (options.installed) {
      commands.push(formatCommand(pluginUninstall));
      await run(pluginUninstall, 'agy plugin uninstall');
    }
    const stagedInstall = ['agy', 'plugin', 'install', stagedBundle];
    commands.push(formatCommand(stagedInstall));
    await run(stagedInstall, 'agy plugin install');
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  commands.push(formatCommand(pluginEnable));
  await run(pluginEnable, 'agy plugin enable');
  return commands;
}

function isAlreadyConfigured(result: CommandResult): boolean {
  return /already (?:exists|configured|installed|added)|duplicate/i.test([result.error, result.stderr, result.stdout].filter(Boolean).join('\n'));
}

function assertSuccess(result: CommandResult, label: string): void {
  if (result.exitCode === 0) return;
  throw new Error(label + ' failed: ' + (result.error || result.stderr || result.stdout || 'exit code ' + result.exitCode));
}
