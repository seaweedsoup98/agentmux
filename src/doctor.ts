import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { formatCommand } from './cli/shell-quote.js';
import { firstLine, runCommand } from './command.js';
import { listProviders } from './providers.js';
import { discoverExecutable } from './discovery.js';
import { jsonObject, redactDiagnostic } from './compatibility.js';
import type { ProviderName } from './types.js';
import { hostAgentmuxTarget, type HostAgentmuxTarget } from './host-targets.js';
import { isSupportedGitVersion, MIN_GIT_VERSION, parseGitVersion } from './workspace.js';

export type AuthState = 'ready' | 'required' | 'unknown' | 'not_applicable';
export type ProviderState = 'ready' | 'installed' | 'auth_required' | 'missing' | 'unhealthy';
export type CheckState = 'ok' | 'unknown' | 'problem' | 'na';

export function isBrokenProvider(p: Pick<ProviderHealth, 'installation' | 'state'> | undefined): boolean {
  return Boolean(p && (p.installation === 'broken' || p.state === 'unhealthy'));
}

export function providerCheckState(
  p: Pick<ProviderHealth, 'installed' | 'installation' | 'state' | 'auth' | 'warnings'> & {
    blocks?: { failure: { code: string } }[];
  },
): CheckState {
  if (isBrokenProvider(p)) return 'problem';
  if (!p.installed || p.state === 'missing') return 'na';
  if (p.state === 'auth_required' || p.auth === 'required') return 'problem';
  if (p.blocks?.some((b) => b.failure.code === 'AUTH_REQUIRED' || b.failure.code === 'AUTH_EXPIRED')) {
    return 'problem';
  }
  if (p.auth !== 'ready' || p.state !== 'ready') return 'unknown';
  if (p.warnings?.length || p.blocks?.length) return 'unknown';
  return 'ok';
}

export function hostCheckState(
  host: Pick<HostHealth, 'installed' | 'broken' | 'mcpConfigured' | 'pluginConfigured' | 'agentmuxServer'>,
): CheckState {
  if (host.broken) return 'problem';
  if (!host.installed) return 'na';
  const target = host.agentmuxServer;
  if (target?.status === 'missing_entry' || target?.status === 'other_version') return 'problem';
  if (host.mcpConfigured || host.pluginConfigured) return 'ok';
  return 'na';
}

export interface ProviderHealth {
  provider: ProviderName;
  command: string;
  available: boolean;
  installed: boolean;
  state: ProviderState;
  auth: AuthState;
  version?: string;
  error?: string;
  warnings?: string[];
  loginHint?: string;
  installHint?: string;
  executable?: string;
  installation?: 'installed' | 'missing' | 'broken';
  authMethod?: 'subscription' | 'api' | 'unknown';
  checkedAt?: string;
  capabilities?: Record<string, 'advertised' | 'not_advertised' | 'unknown'>;
  compatibility?: 'advertised' | 'degraded' | 'untested';
  availability?: 'unknown' | 'blocked' | 'observed_available';
}

export interface HostHealth {
  host: ProviderName;
  command: string;
  installed: boolean;
  broken?: boolean;
  state?: CheckState;
  version?: string;
  mcpConfigured?: boolean;
  pluginConfigured?: boolean;
  detail?: string;
  /** The AgentMux server this host's MCP registration launches, and whether it is this version. */
  agentmuxServer?: HostAgentmuxTarget;
}

const VERSION_TIMEOUT_MS = 5_000;

export async function doctorProviders(): Promise<ProviderHealth[]> {
  return Promise.all(
    listProviders().map(({ name, command }) => checkProvider(name, command)),
  );
}

export async function doctorHosts(
  providers?: ProviderHealth[],
  homeDir = homedir(),
): Promise<HostHealth[]> {
  const resolvedProviders = providers ?? await doctorProviders();
  return Promise.all(
    resolvedProviders.map(async (provider) => {
      if (isBrokenProvider(provider)) {
        return {
          host: provider.provider,
          command: provider.command,
          installed: false,
          broken: true,
          state: 'problem' as const,
          ...(provider.error ? { detail: provider.error } : {}),
        };
      }
      if (!provider.installed) {
        return {
          host: provider.provider,
          command: provider.command,
          installed: false,
          state: 'na' as const,
        };
      }

      const [configured, agentmuxServer] = await Promise.all([
        detectHostConfig(provider.provider, homeDir, provider.executable ?? provider.command),
        hostAgentmuxTarget(provider.provider, homeDir),
      ]);
      const result: HostHealth = {
        host: provider.provider,
        command: provider.command,
        installed: true,
        version: provider.version,
        ...configured,
        ...(agentmuxServer.status === 'not_registered' ? {} : { agentmuxServer }),
      };
      return {
        ...result,
        state: hostCheckState(result),
      };
    }),
  );
}

/** One line for a failed start: a crash prints a stack trace, and the reason sits in its error line. */
function failureLine(text: string | undefined): string {
  const lines = (text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.find((entry) => /^(\w*Error|error)\b[:\s]/.test(entry)) ?? lines[0] ?? '';
  return line.length > 200 ? line.slice(0, 199) + '…' : line;
}

export async function checkProvider(
  provider: ProviderName,
  command: string,
  details = false,
): Promise<ProviderHealth> {
  const checkedAt = new Date().toISOString();
  const resolved = await discoverExecutable(provider);
  if (!resolved.executable) return {
    provider, command, available: false, installed: false,
    installation: resolved.invalidOverride ? 'broken' : 'missing',
    state: resolved.invalidOverride ? 'unhealthy' : 'missing',
    auth: 'not_applicable', authMethod: 'unknown', checkedAt,
    compatibility: 'untested', availability: 'unknown',
    error: resolved.staleOverride
      ? redactDiagnostic('Invalid absolute executable override: ' + resolved.staleOverride.envVar + ' (' + resolved.staleOverride.path + '); ' + command + ' was not found on PATH', 500)
      : resolved.invalidOverride
        ? 'Invalid absolute executable override: ' + resolved.override
        : 'Executable not found on PATH',
    loginHint: loginHint(provider), installHint: installHint(provider),
  };
  const executable = resolved.executable;
  const warnings = resolved.staleOverride
    ? [redactDiagnostic(resolved.staleOverride.envVar + ' points to a missing file (' + resolved.staleOverride.path + '); using ' + executable + ' from PATH. Remove or update the variable.', 500)]
    : undefined;
  const version = await runCommand(executable, ['--version'], {
    timeoutMs: VERSION_TIMEOUT_MS,
    maxOutput: 64 * 1024,
  });

  if (version.error) {
    return {
      provider,
      command,
      available: false,
      installed: false,
      installation: 'broken', executable, checkedAt,
      state: 'unhealthy',
      auth: 'not_applicable',
      error: 'installed but fails to start: ' + redactDiagnostic(version.error),
      ...(warnings ? { warnings } : {}),
      loginHint: loginHint(provider),
      installHint: installHint(provider),
    };
  }

  if (version.timedOut || version.exitCode !== 0) {
    const reason = version.timedOut
      ? 'timed out while running ' + command + ' --version'
      : redactDiagnostic(
          failureLine(version.stderr) ||
            failureLine(version.stdout) ||
            (version.exitCode === null ? 'process terminated abnormally' : 'exited with code ' + version.exitCode),
        );
    return {
      provider,
      command,
      available: false,
      installed: false,
      installation: 'broken', executable, checkedAt,
      state: 'unhealthy',
      auth: 'unknown',
      error: 'installed but fails to start: ' + reason,
      ...(warnings ? { warnings } : {}),
      loginHint: loginHint(provider),
      installHint: installHint(provider),
    };
  }

  const versionText = firstLine(version.stdout || version.stderr);
  const [auth, capabilities] = await Promise.all([
    checkAuth(provider, executable),
    details ? advertisedCapabilities(provider, executable) : Promise.resolve(undefined),
  ]);
  const state: ProviderState =
    auth.state === 'ready'
      ? 'ready'
      : auth.state === 'required'
        ? 'auth_required'
        : 'installed';

  return {
    provider,
    command,
    available: auth.state !== 'required',
    installed: true,
    installation: 'installed',
    executable, checkedAt,
    authMethod: auth.method ?? 'unknown',
    capabilities,
    compatibility: capabilities && Object.values(capabilities).some(v => v === 'not_advertised') ? 'degraded' :
      capabilities && Object.values(capabilities).some(v => v === 'advertised') ? 'advertised' : 'untested',
    availability: 'unknown',
    state,
    auth: auth.state,
    version: versionText ? redactDiagnostic(versionText, 160) : undefined,
    error: auth.error,
    ...(warnings ? { warnings } : {}),
    loginHint: loginHint(provider),
  };
}

async function checkAuth(
  provider: ProviderName,
  command: string,
): Promise<{ state: AuthState; error?: string; method?: ProviderHealth['authMethod'] }> {
  if (provider === 'antigravity') {
    // Antigravity has no documented zero-cost shell auth-status command.
    // Headless execution is the authoritative probe; doctor must not consume quota
    // or trigger browser authentication.
    return { state: 'unknown' };
  }

  const args =
    provider === 'codex'
      ? ['login', 'status']
      : ['auth', 'status'];

  const result = await runCommand(command, args, {
    timeoutMs: VERSION_TIMEOUT_MS,
    maxOutput: 64 * 1024,
  });
  const output = (result.stdout + '\n' + result.stderr).trim();

  const data = jsonObject(result.stdout);
  // Explicit JSON false wins over a successful exit status.
  if (data?.loggedIn === false || data?.authenticated === false) return { state: 'required' };
  if (
    /not logged in|not authenticated|authentication required|login required|loggedIn["':\s]+false/i.test(
      output,
    )
  ) {
    return { state: 'required' };
  }
  if (result.exitCode === 0 && !result.timedOut) {
    const method = String(data?.authMethod ?? data?.auth_method ?? '').toLowerCase();
    const subscription = /chatgpt|claude\.ai|subscription/.test(method) || /Logged in using ChatGPT/i.test(output) || (method==='oauth' && /^(pro|max|ultra|team|enterprise)$/i.test(String(data?.subscriptionType??data?.subscription_type??'')));
    const api = /api.?key|bedrock|vertex|foundry/.test(method) || /Logged in using an API key/i.test(output);
    return { state: 'ready', method: api ? 'api' : subscription ? 'subscription' : 'unknown' };
  }

  if (result.timedOut) {
    return {
      state: 'unknown',
      error: 'Authentication status check timed out',
    };
  }

  return {
    state: 'unknown',
    error:
      redactDiagnostic(result.error ??
      firstLine(output) ??
      'Could not determine authentication status'),
  };
}

function installHint(provider: ProviderName): string {
  if (provider === 'codex') return formatCommand(['npm', 'install', '-g', '@openai/codex']);
  if (provider === 'claude') return formatCommand(['npm', 'install', '-g', '@anthropic-ai/claude-code']);
  if (process.platform === 'win32') {
    return 'PowerShell: irm https://antigravity.google/cli/install.ps1 | iex';
  }
  return 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
}

export function loginHint(provider: ProviderName): string {
  if (provider === 'codex') return 'codex login';
  if (provider === 'claude') return 'claude auth login';
  return 'Run agy interactively and complete the native sign-in';
}

async function detectHostConfig(
  host: ProviderName,
  homeDir: string,
  executable: string,
): Promise<Pick<HostHealth, 'mcpConfigured' | 'pluginConfigured' | 'detail'>> {
  if (host === 'codex') {
    const mcp = await runCommand(executable, ['mcp', 'list'], {
      timeoutMs: VERSION_TIMEOUT_MS,
    });
    return {
      mcpConfigured: /\bagentmux\b/i.test(mcp.stdout + '\n' + mcp.stderr),
      pluginConfigured: await codexPluginEnabled(homeDir),
    };
  }

  if (host === 'claude') {
    const [mcp, plugin] = await Promise.all([
      runCommand(executable, ['mcp', 'list'], { timeoutMs: VERSION_TIMEOUT_MS }),
      runCommand(executable, ['plugin', 'list'], { timeoutMs: VERSION_TIMEOUT_MS }),
    ]);
    return {
      mcpConfigured: /\bagentmux\b/i.test(mcp.stdout + '\n' + mcp.stderr),
      pluginConfigured: /\bagentmux\b/i.test(plugin.stdout + '\n' + plugin.stderr),
    };
  }

  const configPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
  let mcpConfigured = false;
  try {
    const parsed = JSON.parse(await readFile(configPath, 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    mcpConfigured = Boolean(parsed.mcpServers?.agentmux);
  } catch {
    // Missing/invalid config is reported as simply not configured here.
  }

  const plugin = await runCommand(executable, ['plugin', 'list'], {
    timeoutMs: VERSION_TIMEOUT_MS,
  });
  return {
    mcpConfigured,
    pluginConfigured: /\bagentmux\b/i.test(plugin.stdout + '\n' + plugin.stderr),
    detail: configPath,
  };
}


async function codexPluginEnabled(homeDir: string): Promise<boolean> {
  const codexHome = process.env.CODEX_HOME ?? join(homeDir, '.codex');
  try {
    const config = await readFile(join(codexHome, 'config.toml'), 'utf8');
    const section =
      /\[plugins\."agentmux(?:@[^"]+)?"\]([\s\S]*?)(?=\n\[|$)/i.exec(config)?.[1];
    return Boolean(section && /(?:^|\n)\s*enabled\s*=\s*true\b/i.test(section));
  } catch {
    return false;
  }
}


async function advertisedCapabilities(provider: ProviderName, executable: string): Promise<NonNullable<ProviderHealth['capabilities']>> {
  const args = provider === 'codex' ? ['exec','--help'] : ['--help'];
  const result = await runCommand(executable, args, { timeoutMs: 4000, maxOutput: 64 * 1024 });
  const output = result.stdout + '\n' + result.stderr;
  const recognized = result.exitCode === 0 && !result.timedOut && /^[ \t]*(?:usage(?: of [^\r\n]+)?|options|flags):/im.test(output);
  const flags = provider === 'codex' ? { headless: '--json', stream_json: '--json', sandbox: '--sandbox', resume: 'resume' }
    : provider === 'claude' ? { headless: '--print', stream_json: '--output-format', sandbox: '--permission-mode', resume: '--resume' }
    : { headless: '--print', stdin_prompt: '--input-format', stream_json: '--output-format', sandbox: '--sandbox', resume: '--conversation' };
  return Object.fromEntries(Object.entries(flags).map(([name, token]) => [
    name, !recognized ? 'unknown' : output.includes(token) ? 'advertised' : 'not_advertised',
  ]));
}

export interface GitHealth {
  installed: boolean;
  supported: boolean;
  version?: string;
  requiredVersion: string;
  error?: string;
}

export async function doctorGit(): Promise<GitHealth> {
  const requiredVersion = `${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}`;
  const result = await runCommand('git', ['--version'], {
    timeoutMs: VERSION_TIMEOUT_MS,
    maxOutput: 16 * 1024,
  });
  if (result.error) {
    return {
      installed: false,
      supported: false,
      requiredVersion,
      error: redactDiagnostic(result.error),
    };
  }
  if (result.timedOut || result.exitCode !== 0) {
    return {
      installed: true,
      supported: false,
      requiredVersion,
      error: result.timedOut
        ? 'Timed out while running git --version'
        : redactDiagnostic(result.stderr || result.stdout || 'Exited with code ' + result.exitCode),
    };
  }

  const line = firstLine(result.stdout || result.stderr) ?? '';
  const parsed = parseGitVersion(line);
  if (!parsed) {
    return {
      installed: true,
      supported: false,
      version: line ? redactDiagnostic(line, 160) : undefined,
      requiredVersion,
      error: `Could not parse git version (requires ${requiredVersion} or later for worktrees)`,
    };
  }

  const supported = isSupportedGitVersion(parsed);
  return {
    installed: true,
    supported,
    version: parsed.display,
    requiredVersion,
    ...(supported
      ? {}
      : {
          error: `Git ${requiredVersion} or later is required for isolated worktrees (found ${parsed.display})`,
        }),
  };
}
