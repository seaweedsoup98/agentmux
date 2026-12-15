import { nativeDefaultUsageScope, selectAccount } from '../accounts.js';
import { discoverExecutable } from '../discovery.js';
import { claudeObservationScope } from './accounts.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existingBroker, stopBroker } from '../broker-client.js';
import {
  claudeStatuslineState,
  installClaudeStatusline,
  removeClaudeStatusline,
  statuslineText,
} from '../claude-statusline.js';
import {
  doctorGit,
  doctorHosts,
  doctorProviders,
  hostCheckState,
  isBrokenProvider,
  providerCheckState,
  type CheckState,
  type GitHealth,
  type HostHealth,
} from '../doctor.js';
import { installNativePlugins } from '../plugin-install.js';
import { rememberUsage, type RuntimeProviderHealth } from '../provider-health.js';
import { checkMark, checkReadiness, formatAge, formatReadiness, type AgentReadiness } from '../readiness.js';
import { JobRuntime } from '../runtime.js';
import { checkItems } from '../install/items.js';
import { agentmuxCommand, currentLaunch, npxSkipReason } from '../install/launch.js';
import { describeHost, formatItems, inspectionContext, itemCheckState } from '../install/report.js';
import { parseHostList, resolveRuntimeSpec, runSetup, type RuntimeSpec, type SetupAction, type SetupResult } from '../setup.js';
import { StateStore } from '../state.js';
import type { ProviderName } from '../types.js';
import { claudeUsageSetup, formatUsageWindowLabel, parseClaudeStatusline } from '../usage.js';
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

export interface DoctorCheck {
  id: string;
  category: 'provider' | 'host' | 'agent' | 'broker' | 'git' | 'install';
  target?: string;
  name: string;
  state: CheckState;
  detail: string;
  checkedAt?: string;
  step?: string;
}

/** Git matters only for worktree isolation: missing is optional, too old is a problem. */
function gitDoctorCheck(git: GitHealth): DoctorCheck {
  const state: CheckState = !git.installed ? 'na' : git.supported ? 'ok' : 'problem';
  const detail = !git.installed
    ? 'not installed (needed only for worktree isolation)'
    : git.supported
      ? (git.version ?? 'installed')
      : (git.version ? git.version + ': ' : '') + (git.error ?? 'worktree isolation needs git ' + git.requiredVersion + ' or later');
  return { id: 'git', category: 'git', name: 'git', state, detail };
}

export function formatExecutionEnvironment(env: string): string {
  if (env === 'current-shell') return 'broker off (starts when needed)';
  if (env === 'broker') return 'broker running';
  return env;
}

function buildDoctorChecks(
  providers: RuntimeProviderHealth[],
  hosts: HostHealth[],
  readiness: AgentReadiness[],
  executionEnvironment: string,
  brokerNote: string | undefined,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  for (const p of providers) {
    const state = providerCheckState(p);
    const broken = isBrokenProvider(p);
    const detail = broken
      ? p.error ?? 'installed but fails to start'
      : !p.installed || p.state === 'missing'
        ? 'not installed'
        : p.state === 'auth_required' || p.auth === 'required'
          ? 'login required'
          : p.blocks.length
            ? p.blocks.map((b) => 'blocked (' + (b.model ?? 'profile') + '): ' + b.failure.code + ' until ' + b.until).join('; ')
            : p.auth !== 'ready' || p.state !== 'ready'
              ? p.provider === 'antigravity'
                ? 'login not checked (AGY has no free login check; the first run reports it)'
                : 'auth unknown' + (p.error ? ': ' + p.error : '')
              : p.warnings?.length
                ? p.warnings.join('; ')
                : 'ready' + (p.version ? ' (' + p.version + ')' : '');
    const step = broken || !p.installed
      ? p.installHint
      : p.auth === 'required'
        ? p.loginHint
        : undefined;
    checks.push({
      id: 'provider:' + p.provider,
      category: 'provider',
      target: p.provider,
      name: 'cli',
      state,
      detail,
      ...(p.checkedAt ? { checkedAt: p.checkedAt } : {}),
      ...(step ? { step } : {}),
    });
  }
  for (const h of hosts) {
    const state = hostCheckState(h);
    const target = h.agentmuxServer;
    const detail = h.broken
      ? h.detail ?? 'installed but fails to start'
      : !h.installed
        ? 'not installed'
        : target?.status === 'other_version' || target?.status === 'missing_entry'
          ? 'launches ' +
            (target.status === 'missing_entry' ? 'a missing file ' : 'AgentMux ' + target.version + ' at ') +
            (target.entry ?? target.command) +
            '; run ' + agentmuxCommand('setup') + ' from this version, then fully quit and reopen the host'
          : h.mcpConfigured
            ? 'configured'
            : h.pluginConfigured
              ? 'plugin'
              : 'not configured';
    checks.push({
      id: 'host:' + h.host,
      category: 'host',
      target: h.host,
      name: 'mcp',
      state,
      detail,
    });
  }
  checks.push({
    id: 'broker',
    category: 'broker',
    name: 'broker',
    state: brokerNote ? 'unknown' : executionEnvironment === 'broker' ? 'ok' : 'na',
    detail: brokerNote ? 'broker check failed: ' + brokerNote : formatExecutionEnvironment(executionEnvironment),
  });
  for (const r of readiness) {
    for (const c of r.checks) {
      checks.push({
        id: 'agent:' + r.kind + ':' + c.name,
        category: 'agent',
        target: r.kind,
        name: c.name,
        state: c.state,
        detail: c.detail,
        ...(c.checkedAt ? { checkedAt: c.checkedAt } : {}),
        ...(c.step ? { step: c.step } : {}),
      });
    }
  }
  return checks;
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
  const readiness = await checkReadiness({ statePath: store.path, providers: localProviders, probeUsage: false });
  const checks = buildDoctorChecks(providers, hosts, readiness, executionEnvironment, brokerNote);
  const git = await doctorGit();
  const gitCheck = gitDoctorCheck(git);
  checks.push(gitCheck);
  const inspection = await inspectionContext();
  const items = (await checkItems(inspection)).map((item) => ({ ...item, check: itemCheckState(item.state) }));
  for (const item of items) {
    checks.push({
      id: 'install:' + item.id, category: 'install', ...(item.host ? { target: item.host } : {}), name: item.label, state: item.check,
      detail: item.detail, ...(item.check === 'problem' ? { step: agentmuxCommand('setup', inspection.launch) } : {}),
    });
  }
  const exitCode = checks.some((c) => c.state === 'problem') ? EXIT_FAILED : EXIT_OK;
  if (args.json) {
    io.stdout(
      JSON.stringify(
        { providers, hosts, executionEnvironment, localProviders, pathDifferences, brokerNote, git, readiness, items, checks },
        null,
        2,
      ) + '\n',
    );
    return exitCode;
  }
  printDoctor(io, providers, hosts);
  io.stdout('\nInstalled items\n' + formatItems(items, inspection.launch) + '\n');
  io.stdout('\nExecution environment: ' + formatExecutionEnvironment(executionEnvironment) + '\n');
  io.stdout(checkMark(gitCheck.state) + ' Git: ' + gitCheck.detail + '\n');
  if (brokerNote) io.stdout('? Broker diagnostic: ' + brokerNote + '\n');
  if (pathDifferences.length) {
    io.stdout(
      'CLI paths differ from current shell: ' +
        pathDifferences.join(', ') +
        '; after active work ends, close old hosts and run ' + agentmuxCommand('broker stop') + ' before reopening a fresh host.\n',
    );
  }
  for (const p of providers) {
    for (const b of p.blocks) {
      io.stdout('✗ ' + label(p.provider) + ' blocked (' + (b.model ?? 'profile') + '): ' + b.failure.code + ' until ' + b.until + '\n');
    }
    if (options.usage) {
      if (!p.installed || isBrokenProvider(p)) continue;
      for (const w of p.usage?.windows ?? []) {
        const observed = w.observedAt ?? p.usage?.observedAt;
        const age = formatAge(observed);
        const checked = age ? ' (checked ' + age + ')' : observed ? ' (checked ' + observed + ')' : '';
        const wMark = w.usedPercent === undefined ? '?' : '✓';
        io.stdout(
          wMark +
            ' ' +
            label(p.provider) +
            ' ' +
            formatUsageWindowLabel(w, p.provider) +
            ': ' +
            (w.usedPercent === undefined ? 'unknown' : w.usedPercent + '% used') +
            (w.resetsAt ? ' resets ' + w.resetsAt : '') +
            checked +
            '\n',
        );
      }
      if (p.usage?.report && !p.usage.windows.length) {
        io.stdout('? ' + label(p.provider) + ' quota: usage unparsed; native report follows\n' + p.usage.report + '\n');
      }
      if (p.usageNote) io.stdout('? ' + label(p.provider) + ': ' + p.usageNote + '\n');
      if (!p.usage) {
        if (p.provider === 'claude' && p.authMethod === 'api') {
          io.stdout('- Claude Code quota: not available (API-key billing has no plan windows to track)\n');
        } else if (p.provider === 'claude') {
          io.stdout('- Claude Code quota: optional — ' + (p.usageSetup ?? claudeUsageSetup()) + '\n');
        } else {
          io.stdout('? ' + label(p.provider) + ' quota: unknown' + (p.usageSetup ? ' (' + p.usageSetup + ')' : '') + '\n');
        }
      }
    }
  }
  io.stdout('\nAgents\n' + formatReadiness(readiness) + '\n');
  return exitCode;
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
  if (currentLaunch().kind === 'npx') {
    io.stderr(npxSkipReason('The Claude statusline') + '\n');
    return EXIT_FAILED;
  }
  const r = await installClaudeStatusline(await resolveRuntime(), undefined, args.dryRun);
  if (r.status === 'installed' || r.status === 'updated') {
    io.stdout(
      'Claude Code statusline ' + (r.status === 'updated' ? 'updated' : 'set') + ' in ' +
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
      '\nTo track Claude quota, also pipe its stdin JSON to "' + agentmuxCommand('usage capture-claude --quiet') + '" from that script.\n',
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
        : 'No Claude Code statusline is set. Run ' + agentmuxCommand('usage claude-statusline install') + '.\n',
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
  if (snapshot) {
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    const scope = await claudeObservationScope(store);
    if (scope !== null) {
      const executable = scope === undefined ? (await discoverExecutable('claude')).executable : undefined;
      const scoped = executable ? await nativeDefaultUsageScope(store,
        selectAccount(await store.load(),'claude','default'),executable,process.env).catch(() => undefined) : undefined;
      await store.updateUsage(u => {
        rememberUsage(u,snapshot,scope);
        if (scoped?.scope) rememberUsage(u,snapshot,scoped.scope);
      });
    }
  }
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
    refresh?: boolean;
  },
  io: CliIo,
): Promise<number> {
  if (args.refresh) {
    const chosen = [args.hosts?.length ? '--hosts' : '', args.claudeStatusline !== undefined ? '--claude-statusline' : '',
      args.tray !== undefined ? '--tray' : '', args.autostart !== undefined ? '--autostart' : '', args.agents !== undefined ? '--agents' : ''].filter(Boolean);
    if (chosen.length) throw new UsageError('--refresh updates only what is installed and takes no choices: drop ' + chosen.join(', '));
  }
  const hosts = parseHostsOption(args.hosts);
  const result = await runSetup({
    hosts,
    dryRun: args.dryRun,
    yes: args.yes,
    ...(args.refresh ? { refresh: true } : {}),
    ...(args.claudeChannel !== undefined ? { claudeChannel: args.claudeChannel } : {}),
    ...(args.claudeStatusline !== undefined ? { claudeStatusline: args.claudeStatusline } : {}),
    ...(args.tray !== undefined ? { tray: args.tray } : {}),
    ...(args.autostart !== undefined ? { trayAutostart: args.autostart } : {}),
    ...(args.agents !== undefined ? { registerAgents: args.agents } : {}),
  });

  io.stdout(formatSetup(result, args.dryRun));
  return result.ok ? EXIT_OK : EXIT_FAILED;
}

export function formatSetup(result: SetupResult, dryRun = false): string {
  const launch = result.launch;
  const out: string[] = [
    'agentmux setup' + (dryRun ? ' (dry run: nothing is changed)' : ''),
    '',
    'AgentMux ' + launch.version + (launch.kind === 'npx' ? ', run through npx (' + launch.packageRoot + ')' : ' at ' + launch.packageRoot),
    'Runtime: ' + formatCommand([result.runtime.command, ...result.runtime.args]),
    '',
  ];
  const hostMarks: Record<SetupAction['status'], string> = { configured: '✓', unchanged: '✓', planned: '→', skipped: '-', failed: '✗' };
  for (const action of result.actions) out.push(hostMarks[action.status] + ' ' + label(action.host) + ': ' + action.detail);
  if (result.selectedHosts.length === 0) {
    out.push('No installed host was selected. agentmux can remain installed without any provider or UI configured.');
  }
  if (result.extras.length) {
    out.push('', 'Agents and extras');
    for (const e of result.extras) {
      const mark = e.status === 'done' ? '✓' : e.status === 'planned' ? '→' : e.status === 'failed' ? '✗' : '-';
      out.push(mark + ' ' + e.item + ': ' + e.detail);
    }
  }
  out.push('', 'Readiness', formatReadiness(result.readiness));
  if (result.backups.length) {
    out.push('', 'Backed up before changing (the newest 2 of each file are kept):', ...result.backups.map((b) => '  ' + b));
  }
  if (result.legacyBackups.files.length && !result.legacyBackups.deleted) {
    out.push('', 'AgentMux 0.6 left these backups next to your config files. Delete them when you no longer need them' +
      ' (setup asks when run in a terminal):', ...result.legacyBackups.files.map((f) => '  ' + f));
  } else if (result.legacyBackups.deleted) {
    out.push('', 'Deleted ' + result.legacyBackups.files.length + ' AgentMux 0.6 backup file(s).');
  }
  if (result.changed) {
    const hosts = result.selectedHosts.map(label);
    out.push('', 'IMPORTANT: fully quit and reopen ' + (hosts.length ? hosts.join(', ') : 'your hosts') +
      ' so they load this AgentMux. A new chat or thread is not enough.');
  }
  if (result.hostsToRestart.length) {
    out.push('', 'Still running an older AgentMux (fully quit and reopen them):',
      ...result.hostsToRestart.map((h) => '  ' + describeHost(h) + ': AgentMux ' + (h.agentmuxVersion ?? 'before 0.7')));
  }
  out.push('', 'Run ' + agentmuxCommand('status', launch) + ' to see what is installed, and ' +
    agentmuxCommand('agents check', launch) + ' after provider login or configuration changes.');
  return out.join('\n') + '\n';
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
      '  ' + agentmuxCommand('plugins install'),
      '  ' + agentmuxCommand('plugins install --hosts codex,claude,antigravity'),
      '  ' + agentmuxCommand('plugins install --hosts codex,antigravity --replace-mcp'),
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
  providers: RuntimeProviderHealth[],
  hosts: HostHealth[],
): void {
  io.stdout('agentmux doctor\n\nProviders\n');
  for (const provider of providers) {
    const state = providerCheckState(provider);
    const broken = isBrokenProvider(provider);
    const mark = checkMark(state);
    const version = provider.version ? '  ' + provider.version : '';
    let statusText: string;
    if (broken) {
      statusText = provider.error ?? 'installed but fails to start';
    } else if (!provider.installed || provider.state === 'missing') {
      statusText = 'not installed';
    } else {
      const auth =
        provider.auth === 'unknown'
          ? provider.provider === 'antigravity'
            ? ' (login not checked)'
            : ' (auth unknown' + (provider.error ? ': ' + provider.error : '') + ')'
          : '';
      statusText = pad(provider.state, 16) + version + auth;
    }
    io.stdout(mark + ' ' + pad(label(provider.provider), 16) + statusText + '\n');
    if ((provider.state === 'missing' || broken) && provider.installHint) {
      io.stdout('  install: ' + provider.installHint + '\n');
    }
    if (!broken && provider.state === 'auth_required' && provider.loginHint) {
      io.stdout('  login: ' + provider.loginHint + '\n');
    }
    if (!broken && provider.error && provider.state !== 'missing' && provider.auth !== 'unknown') {
      io.stdout('  note: ' + provider.error + '\n');
    }
    for (const warning of provider.warnings ?? []) {
      io.stdout('  warning: ' + warning + '\n');
    }
  }

  io.stdout('\nMCP hosts\n');
  for (const host of hosts) {
    const state = hostCheckState(host);
    const mark = checkMark(state);
    const status = host.broken
      ? host.detail ?? 'installed but fails to start'
      : !host.installed
        ? 'not installed'
        : host.mcpConfigured
          ? 'configured'
          : host.pluginConfigured
            ? 'plugin'
            : 'not configured';
    io.stdout(mark + ' ' + pad(label(host.host), 16) + status + '\n');
    const target = host.agentmuxServer;
    if (target?.status === 'other_version' || target?.status === 'missing_entry') {
      io.stdout(
        '  warning: launches ' +
          (target.status === 'missing_entry' ? 'a missing file ' : 'AgentMux ' + target.version + ' at ') +
          (target.entry ?? target.command) +
          '; run ' + agentmuxCommand('setup') + ' from this version, then fully quit and reopen the host\n',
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
