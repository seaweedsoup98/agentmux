import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existingBroker, stopBroker } from '../broker-client.js';
import {
  claudeStatuslineState,
  installClaudeStatusline,
  removeClaudeStatusline,
  statuslineText,
} from '../claude-statusline.js';
import { doctorHosts, doctorProviders } from '../doctor.js';
import { installNativePlugins } from '../plugin-install.js';
import { rememberUsage } from '../provider-health.js';
import { checkReadiness, formatReadiness } from '../readiness.js';
import { JobRuntime } from '../runtime.js';
import { parseHostList, resolveRuntimeSpec, runSetup, type RuntimeSpec } from '../setup.js';
import { StateStore } from '../state.js';
import type { ProviderName } from '../types.js';
import { parseClaudeStatusline } from '../usage.js';
import { EXIT_FAILED, EXIT_OK } from './exit-codes.js';
import { formatCommand } from './shell-quote.js';
import { UsageError, type CliIo } from './types.js';

export function parseHostsOption(rawValues: readonly string[] | undefined): ProviderName[] | undefined {
  if (rawValues === undefined) return undefined;
  let parsed: ProviderName[];
  try {
    parsed = parseHostList(rawValues.join(','));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (parsed.length === 0) {
    throw new UsageError('--hosts requires at least one host');
  }
  return parsed;
}

export async function runDoctorHandler(args: { json: boolean; usage: boolean }, io: CliIo): Promise<number> {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const localProviders = await doctorProviders();
  const hosts = await doctorHosts(localProviders);
  let providers: Awaited<ReturnType<JobRuntime['providers']>>;
  let executionEnvironment = 'current-shell';
  let brokerNote: string | undefined;
  const options = { refresh: true, details: true, usage: args.usage };
  const local = () =>
    new JobRuntime(store, { mode: 'local', persistent: false, pid: process.pid, instanceId: 'doctor' }).providers(
      options,
    );
  try {
    const broker = await existingBroker(store.path);
    if (broker) {
      providers = await broker.providers(options);
      executionEnvironment = 'broker';
    } else {
      providers = await local();
    }
  } catch (error) {
    brokerNote = error instanceof Error ? error.message : String(error);
    providers = await local();
  }
  const pathDifferences = providers
    .filter((p) => localProviders.find((x) => x.provider === p.provider)?.executable !== p.executable)
    .map((p) => p.provider);
  if (args.json) {
    io.stdout(
      JSON.stringify(
        { providers, hosts, executionEnvironment, localProviders, pathDifferences, brokerNote },
        null,
        2,
      ) + '\n',
    );
    return EXIT_OK;
  }
  printDoctor(io, providers, hosts);
  io.stdout('\nExecution environment: ' + executionEnvironment + '\n');
  if (brokerNote) io.stdout('Broker diagnostic: ' + brokerNote + '\n');
  if (pathDifferences.length) {
    io.stdout(
      'CLI paths differ from current shell: ' +
        pathDifferences.join(', ') +
        '; after active work ends, close old hosts and run agentmux broker stop before reopening a fresh host.\n',
    );
  }
  for (const p of providers) {
    for (const b of p.blocks) {
      io.stdout(p.provider + ' blocked (' + (b.model ?? 'profile') + '): ' + b.failure.code + ' until ' + b.until + '\n');
    }
    if (options.usage) {
      for (const w of p.usage?.windows ?? []) {
        io.stdout(
          p.provider +
            ' ' +
            w.pool +
            '/' +
            w.window +
            ': ' +
            (w.usedPercent === undefined ? 'unknown' : w.usedPercent + '% used') +
            (w.resetsAt ? ' resets ' + w.resetsAt : '') +
            '; observed ' +
            (w.observedAt ?? p.usage?.observedAt) +
            '\n',
        );
      }
      if (p.usage?.report && !p.usage.windows.length) {
        io.stdout(p.provider + ' quota: usage unparsed; native report follows\n' + p.usage.report + '\n');
      }
      if (p.usageNote) io.stdout(p.provider + ': ' + p.usageNote + '\n');
      if (!p.usage) io.stdout(p.provider + ' quota: unknown' + (p.usageSetup ? ' (' + p.usageSetup + ')' : '') + '\n');
    }
  }
  io.stdout('\nAgents\n' + formatReadiness(await checkReadiness({ providers: localProviders, probeUsage: false })) + '\n');
  return EXIT_OK;
}

export async function runBrokerStopHandler(io: CliIo): Promise<number> {
  const r = await stopBroker(new StateStore(process.env.AGENTMUX_STATE_PATH).path);
  io.stdout(!r.stopped ? 'No running broker found.\n' : (r.exited ? 'Stopped' : 'Stopping') + ' the broker (pid ' + (r.pid ?? 'unknown') +
    ', AgentMux ' + (r.version ?? 'unknown') + ')' +
    (r.closedWorkers ? ' and its ' + r.closedWorkers + ' idle worker process' + (r.closedWorkers === 1 ? '' : 'es') : '') +
    '. The next job starts a new one.\n');
  return EXIT_OK;
}

export async function runUsageStatuslineInstallHandler(
  args: { dryRun: boolean },
  io: CliIo,
  resolveRuntime: () => Promise<RuntimeSpec> = resolveRuntimeSpec,
): Promise<number> {
  const r = await installClaudeStatusline(await resolveRuntime(), undefined, args.dryRun);
  if (r.status === 'installed') {
    io.stdout(
      'Claude Code statusline set in ' +
        r.file +
        ': ' +
        r.command +
        (r.backup ? '\nBackup: ' + r.backup : '') +
        "\nIt shows model, context and plan usage, and keeps AgentMux's Claude quota current.\n",
    );
    return EXIT_OK;
  }
  if (r.status === 'already') {
    io.stdout('The Claude Code statusline already feeds AgentMux (' + r.file + ').\n');
    return EXIT_OK;
  }
  io.stderr(
    'Your Claude Code statusline runs its own command, so it was left unchanged:\n  ' +
      r.command +
      '\nTo track Claude quota, also pipe its stdin JSON to "agentmux usage capture-claude --quiet" from that script.\n',
  );
  return EXIT_FAILED;
}

export async function runUsageStatuslineRemoveHandler(io: CliIo): Promise<number> {
  const r = await removeClaudeStatusline();
  io.stdout(
    r.removed
      ? 'Removed the AgentMux statusline from ' + r.file + '.\n'
      : 'No AgentMux-only statusline in ' + r.file + '; nothing changed.\n',
  );
  return EXIT_OK;
}

export async function runUsageStatuslineStatusHandler(io: CliIo): Promise<number> {
  const s = await claudeStatuslineState();
  io.stdout(
    s.capturing
      ? 'The Claude Code statusline feeds AgentMux: ' + s.command + '\n'
      : s.command
        ? 'The Claude Code statusline runs its own command and does not feed AgentMux: ' + s.command + '\n'
        : 'No Claude Code statusline is set. Run agentmux usage claude-statusline install.\n',
  );
  return EXIT_OK;
}

export async function runUsageCaptureClaudeHandler(args: { quiet: boolean }, io: CliIo): Promise<number> {
  if (io.isStdinTTY()) throw new Error('Claude statusline JSON must be piped on stdin');
  const stdin = io.stdin ?? process.stdin;
  if ('setEncoding' in stdin && typeof stdin.setEncoding === 'function') {
    stdin.setEncoding('utf8');
  }
  let input = '';
  for await (const chunk of stdin) {
    input += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (input.length > 256 * 1024) throw new Error('Statusline input exceeded limit');
  }
  const parsed = JSON.parse(input);
  const snapshot = parseClaudeStatusline(parsed);
  if (snapshot) await new StateStore(process.env.AGENTMUX_STATE_PATH).updateUsage((u) => rememberUsage(u, snapshot));
  // As a statusline command it must print the line Claude Code shows; --quiet when piped from another script.
  if (!args.quiet) io.stdout(statuslineText(parsed) + '\n');
  return EXIT_OK;
}

export async function runSetupHandler(
  args: {
    hosts?: string[];
    dryRun: boolean;
    yes: boolean;
    claudeChannel?: boolean;
    claudeStatusline?: boolean;
    tray?: boolean;
    autostart?: boolean;
    agents?: boolean;
  },
  io: CliIo,
): Promise<number> {
  const hosts = parseHostsOption(args.hosts);
  const result = await runSetup({
    hosts,
    dryRun: args.dryRun,
    yes: args.yes,
    ...(args.claudeChannel !== undefined ? { claudeChannel: args.claudeChannel } : {}),
    ...(args.claudeStatusline !== undefined ? { claudeStatusline: args.claudeStatusline } : {}),
    ...(args.tray !== undefined ? { tray: args.tray } : {}),
    ...(args.autostart !== undefined ? { trayAutostart: args.autostart } : {}),
    ...(args.agents !== undefined ? { registerAgents: args.agents } : {}),
  });

  io.stdout(
    'agentmux setup\n\nRuntime: ' + formatCommand([result.runtime.command, ...result.runtime.args]) + '\n\n',
  );
  for (const action of result.actions) {
    const mark =
      action.status === 'configured'
        ? '✓'
        : action.status === 'planned'
          ? '→'
          : action.status === 'skipped'
            ? '-'
            : '✗';
    io.stdout(mark + ' ' + label(action.host) + ': ' + action.detail + '\n');
  }

  if (result.selectedHosts.length === 0) {
    io.stdout(
      '\nNo installed host was selected. agentmux can remain installed without any provider or UI configured.\n',
    );
  }

  if (result.extras.length) {
    io.stdout('\nAgents and extras\n');
    for (const e of result.extras) {
      const mark = e.status === 'done' ? '✓' : e.status === 'planned' ? '→' : e.status === 'failed' ? '✗' : '-';
      io.stdout(mark + ' ' + e.item + ': ' + e.detail + '\n');
    }
  }
  io.stdout('\nReadiness\n' + formatReadiness(result.readiness) + '\n');
  io.stdout('\nRun "agentmux agents check" after provider login or configuration changes.\n');
  return result.ok ? EXIT_OK : EXIT_FAILED;
}

export async function runPluginsInstallHandler(
  args: { hosts?: string[]; dryRun: boolean; replaceMcp: boolean },
  io: CliIo,
): Promise<number> {
  const hosts = parseHostsOption(args.hosts);
  const result = await installNativePlugins({
    hosts,
    dryRun: args.dryRun,
    replaceMcp: args.replaceMcp,
  });

  io.stdout('agentmux native plugins\n\n');
  for (const action of result.actions) {
    const mark =
      action.status === 'installed'
        ? '✓'
        : action.status === 'planned'
          ? '→'
          : action.status === 'skipped'
            ? '-'
            : '✗';
    io.stdout(mark + ' ' + label(action.host) + ': ' + (action.detail ?? action.status) + '\n');
    if (action.status === 'planned') {
      for (const command of action.commands) {
        io.stdout('    ' + command + '\n');
      }
    }
  }

  if (result.selectedHosts.length === 0) {
    io.stdout('No installed plugin host was detected. Use --hosts to request a specific host.\n');
  }

  io.stdout(
    '\nIMPORTANT: fully exit and relaunch each host after plugin installation. Starting only a new chat/thread may not reload plugin MCP tools.\n',
  );
  return result.ok ? EXIT_OK : EXIT_FAILED;
}

export async function runPluginsStatusHandler(io: CliIo): Promise<number> {
  const providers = await doctorProviders();
  const hosts = await doctorHosts(providers);
  io.stdout('agentmux native plugin status\n\n');
  for (const host of hosts) {
    const status = !host.installed
      ? 'host missing'
      : host.pluginConfigured
        ? 'plugin installed'
        : host.mcpConfigured
          ? 'direct MCP only'
          : 'not installed';
    io.stdout(pad(label(host.host), 16) + status + '\n');
  }
  return EXIT_OK;
}

export async function runPluginsShowHandler(io: CliIo): Promise<number> {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const codexPath = join(root, 'plugins', 'codex');
  const claudePath = join(root, 'plugins', 'claude');
  const antigravityPath = join(root, 'plugins', 'antigravity');

  io.stdout(
    [
      'Native plugin bundles',
      '',
      'Recommended:',
      '  agentmux plugins install',
      '  agentmux plugins install --hosts codex,claude,antigravity',
      '  agentmux plugins install --hosts codex,antigravity --replace-mcp',
      '',
      'Codex / OpenAI: ' + codexPath,
      '  codex plugin marketplace add seaweedsoup98/agentmux --ref main',
      '  codex plugin add agentmux@agentmux',
      '',
      'Claude Code: ' + claudePath,
      '  claude plugin marketplace add seaweedsoup98/agentmux@main --scope user',
      '  claude plugin install agentmux@agentmux --scope user',
      '  claude plugin enable agentmux@agentmux --scope user',
      '',
      'Antigravity: ' + antigravityPath,
      '  ' + formatCommand(['agy', 'plugin', 'install', antigravityPath]),
      '',
      'Plugin MCP bundles use their exact package version. For local candidates, use setup instead of marketplace installation.',
      '',
    ].join('\n'),
  );
  return EXIT_OK;
}

function printDoctor(
  io: CliIo,
  providers: Awaited<ReturnType<typeof doctorProviders>>,
  hosts: Awaited<ReturnType<typeof doctorHosts>>,
): void {
  io.stdout('agentmux doctor\n\nProviders\n');
  for (const provider of providers) {
    const version = provider.version ? '  ' + provider.version : '';
    const auth = provider.auth === 'unknown' ? ' (auth unknown)' : '';
    io.stdout(pad(label(provider.provider), 16) + pad(provider.state, 16) + version + auth + '\n');
    if (provider.state === 'missing' && provider.installHint) {
      io.stdout('  install: ' + provider.installHint + '\n');
    }
    if (provider.state === 'auth_required' && provider.loginHint) {
      io.stdout('  login: ' + provider.loginHint + '\n');
    }
    if (provider.error && provider.state !== 'missing') {
      io.stdout('  note: ' + provider.error + '\n');
    }
    for (const warning of provider.warnings ?? []) {
      io.stdout('  warning: ' + warning + '\n');
    }
  }

  io.stdout('\nMCP hosts\n');
  for (const host of hosts) {
    const status = !host.installed
      ? 'not installed'
      : host.mcpConfigured
        ? 'configured'
        : host.pluginConfigured
          ? 'plugin'
          : 'not configured';
    io.stdout(pad(label(host.host), 16) + status + '\n');
    const target = host.agentmuxServer;
    if (target?.status === 'other_version' || target?.status === 'missing_entry') {
      io.stdout(
        '  warning: launches ' +
          (target.status === 'missing_entry' ? 'a missing file ' : 'AgentMux ' + target.version + ' at ') +
          (target.entry ?? target.command) +
          '; run agentmux setup from this version and restart the host\n',
      );
    }
  }
}

function label(provider: ProviderName): string {
  if (provider === 'claude') return 'Claude Code';
  if (provider === 'antigravity') return 'Antigravity';
  return 'Codex';
}

function pad(value: string, width: number): string {
  return value.length >= width ? value + ' ' : value.padEnd(width);
}
