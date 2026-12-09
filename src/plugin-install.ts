/** `agentmux plugins install`: install or refresh the native AgentMux plugin of each host, and with
 * --replace-mcp take out the direct `agentmux` entry it would duplicate. The direct entry is found
 * and removed in the host's config file (src/install/mcp.ts), never through `mcp list`. */
import { homedir } from 'node:os';
import { doctorProviders, isBrokenProvider } from './doctor.js';
import { HOST_LABELS } from './install/host-config.js';
import { createInstallContext, hostItems, mcpItems, type InstallContext, type ItemChange } from './install/items.js';
import { resolveRuntimeSpec, type RuntimeSpec } from './install/launch.js';
import { hasDirectEntry } from './install/mcp.js';
import { expectedRuntime } from './install/report.js';
import { installPlugin } from './install/plugins.js';
import type { ProviderName } from './types.js';

export interface PluginInstallOptions {
  hosts?: ProviderName[];
  dryRun?: boolean;
  replaceMcp?: boolean;
  homeDir?: string;
  runtime?: RuntimeSpec;
}

export interface PluginInstallAction {
  host: ProviderName;
  status: 'planned' | 'installed' | 'skipped' | 'failed';
  commands: string[];
  detail?: string;
  directMcpRemoved?: boolean;
  method?: 'plugin' | 'direct';
}

export interface PluginInstallResult {
  selectedHosts: ProviderName[];
  actions: PluginInstallAction[];
  ok: boolean;
}

export async function installNativePlugins(options: PluginInstallOptions = {}): Promise<PluginInstallResult> {
  const providers = await doctorProviders();
  const selectedHosts = options.hosts ?? providers.filter((item) => item.installed && !isBrokenProvider(item)).map((item) => item.provider);
  const homeDir = options.homeDir ?? homedir();
  const dryRun = Boolean(options.dryRun);
  // The runtime matters only for the direct fallback, which resolves it for real (a missing build fails there).
  const ctx = createInstallContext({
    homeDir, dryRun, runtime: options.runtime ?? await expectedRuntime(),
    executables: Object.fromEntries(providers.map((p) => [p.provider, p.installed && !isBrokenProvider(p) ? p.executable : undefined])),
  });
  const actions: PluginInstallAction[] = [];

  for (const host of selectedHosts) {
    const provider = providers.find((item) => item.provider === host);
    if (!provider?.installed || isBrokenProvider(provider)) {
      actions.push({
        host, status: 'failed', commands: [],
        detail: !provider?.installed
          ? HOST_LABELS[host] + ' is not installed.' + (provider?.installHint ? ' Install: ' + provider.installHint : '')
          : HOST_LABELS[host] + ' fails to start: ' + (provider.error ?? 'unknown error'),
      });
      continue;
    }
    const before = (await ctx.plugin(host)).state;
    const direct = await hasDirectEntry(host, homeDir);
    let commands: string[];
    try {
      commands = await installPlugin(host, { executable: provider.executable ?? provider.command, installed: before === 'enabled' || before === 'disabled', dryRun });
    } catch (error) {
      actions.push(await directFallback(host, ctx, error, options.runtime === undefined));
      continue;
    } finally {
      ctx.forgetPlugins();
    }

    let directMcpRemoved = false;
    if (options.replaceMcp && direct) {
      const removal = await mcpItems[host].remove(ctx);
      if (removal.status === 'failed') {
        actions.push({ host, status: 'failed', commands, detail: 'Plugin installed, but the direct MCP entry was not removed: ' + removal.detail });
        continue;
      }
      commands.push(removal.detail);
      directMcpRemoved = removal.status === 'changed' || removal.status === 'planned';
    }
    if (dryRun) {
      actions.push({
        host, status: 'planned', commands, method: 'plugin', directMcpRemoved,
        detail: before === 'absent' ? 'Native plugin would be installed. Direct MCP fallback is possible if a failed installation leaves no plugin.'
          : 'Native plugin would be refreshed.',
      });
      continue;
    }
    const duplicate = direct && !directMcpRemoved ? ' Direct MCP is also configured; rerun with --replace-mcp to remove the duplicate registration.' : '';
    actions.push({
      host, status: 'installed', commands, method: 'plugin', directMcpRemoved,
      detail: (before === 'absent' ? 'Native agentmux plugin installed.' : 'Native agentmux plugin refreshed.') +
        (directMcpRemoved ? ' Direct MCP registration removed.' : '') + duplicate,
    });
  }

  return { selectedHosts, actions, ok: actions.every((action) => action.status !== 'failed') };
}

/** A failed install may still have left a plugin behind: fall back to the direct entry only when the
 * host's config confirms there is none. Never remove or disable a plugin on ambiguous evidence. */
async function directFallback(host: ProviderName, ctx: InstallContext, error: unknown, resolveRuntime: boolean): Promise<PluginInstallAction> {
  const original = error instanceof Error ? error.message : String(error);
  if (ctx.dryRun) return { host, status: 'failed', commands: [], detail: original };
  if (resolveRuntime) {
    try { ctx.runtime = await resolveRuntimeSpec(ctx.launch); } catch (e) {
      return { host, status: 'failed', commands: [], detail: original + ' | ' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  ctx.forgetPlugins();
  const after = await ctx.plugin(host);
  if (after.state !== 'absent') {
    return { host, status: 'failed', commands: [], detail: original + ' | the AgentMux plugin could not be confirmed absent (' + after.state + '); disable or remove only the old AgentMux plugin, then run setup' };
  }
  const changes: ItemChange[] = [];
  for (const item of hostItems(host)) changes.push(await item.apply(ctx).catch((e): ItemChange => ({ status: 'failed', detail: e instanceof Error ? e.message : String(e) })));
  const failed = changes.filter((c) => c.status === 'failed');
  if (failed.length) return { host, status: 'failed', commands: [], detail: original + ' | ' + failed.map((c) => c.detail).join('; ') };
  return {
    host, status: 'installed', method: 'direct', commands: [], directMcpRemoved: false,
    detail: 'Native plugin failed; direct MCP and personal assets configured. ' + changes.map((c) => c.detail).join(' | ') + ' | ' + original,
  };
}
