/** Where each host keeps the AgentMux entry, read from the files themselves. Nothing here runs
 * `claude mcp list` or `mcp get`: those start every MCP server the user configured. */
import { join } from 'node:path';
import { runCommand } from '../command.js';
import { claudeSettingsFile } from '../claude-statusline.js';
import type { ProviderName } from '../types.js';
import { codexEnvVars, tomlServer } from './codex-config.js';
import { parseJsonObject, readText } from './files.js';

export const HOST_LABELS: Record<ProviderName, string> = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' };

/** Claude Code's user-scope config (`claude mcp add --scope user` writes `mcpServers` there). */
export function claudeUserConfigPath(homeDir: string): string {
  return join(process.env.CLAUDE_CONFIG_DIR || homeDir, '.claude.json');
}
export function claudeConfigDir(homeDir: string): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude');
}
export function codexConfigPath(homeDir: string): string {
  return join(process.env.CODEX_HOME || join(homeDir, '.codex'), 'config.toml');
}
export function agyConfigDir(homeDir: string): string { return join(homeDir, '.gemini', 'config'); }
export function agyMcpConfigPath(homeDir: string): string { return join(agyConfigDir(homeDir), 'mcp_config.json'); }

export function mcpConfigPath(host: ProviderName, homeDir: string): string {
  return host === 'codex' ? codexConfigPath(homeDir) : host === 'claude' ? claudeUserConfigPath(homeDir) : agyMcpConfigPath(homeDir);
}

/** Config files shared with hosts that AgentMux edits (and backs up). */
export function sharedConfigPaths(homeDir: string): string[] {
  return [codexConfigPath(homeDir), claudeUserConfigPath(homeDir), claudeSettingsFile(homeDir), agyMcpConfigPath(homeDir)];
}

export interface McpEntry {
  command?: string;
  args: string[];
  /** JSON hosts: the entry's `env`. */
  env?: Record<string, unknown>;
  /** Codex: `env_vars`, when it is a simple list. */
  envVars?: string[];
}

export interface EntryRead { path: string; text?: string; entry?: McpEntry; error?: string }

/** The `agentmux` MCP entry of a host's config file. */
export async function readMcpEntry(host: ProviderName, homeDir: string): Promise<EntryRead> {
  const path = mcpConfigPath(host, homeDir);
  let text: string | undefined;
  try { text = await readText(path); } catch (error) { return { path, error: message(error) }; }
  if (text === undefined) return { path };
  try {
    if (host === 'codex') {
      const server = tomlServer(text);
      if (!server) return { path, text };
      const envVars = codexEnvVars(text);
      return { path, text, entry: { ...(server.command ? { command: server.command } : {}), args: server.args ?? [], ...(envVars ? { envVars } : {}) } };
    }
    const value = parseJsonObject(text, path);
    const entry = value?.mcpServers?.agentmux;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { path, text };
    return {
      path, text,
      entry: {
        ...(typeof entry.command === 'string' ? { command: entry.command } : {}),
        args: Array.isArray(entry.args) ? entry.args.filter((a: unknown): a is string => typeof a === 'string') : [],
        ...(entry.env && typeof entry.env === 'object' ? { env: entry.env as Record<string, unknown> } : {}),
      },
    };
  } catch (error) { return { path, text, error: message(error) }; }
}

export type PluginState = 'enabled' | 'disabled' | 'absent' | 'unknown';
const PLUGIN_TIMEOUT_MS = 5_000;

/** Whether the native AgentMux plugin is installed and enabled. Codex and Claude Code are read from
 * their config files; Antigravity has no such file, so `agy plugin list` is asked (it starts no MCP
 * server). Only an enabled plugin counts; a check that fails or times out is unknown. */
export async function pluginState(host: ProviderName, homeDir: string, executable?: string, timeoutMs = PLUGIN_TIMEOUT_MS): Promise<{ state: PluginState; detail?: string }> {
  if (host === 'codex') {
    let text: string | undefined;
    try { text = await readText(codexConfigPath(homeDir)); } catch (error) { return { state: 'unknown', detail: message(error) }; }
    const section = text === undefined ? undefined : /^\s*\[plugins\.(?:"agentmux(?:@[^"]+)?"|agentmux)\]\s*(?:#.*)?\r?\n([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text)?.[1];
    if (section === undefined) return { state: 'absent' };
    return { state: /^\s*enabled\s*=\s*true\b/m.test(section) ? 'enabled' : 'disabled' };
  }
  if (host === 'claude') {
    const path = claudeSettingsFile(homeDir);
    let plugins: Record<string, unknown> | undefined;
    try { plugins = parseJsonObject(await readText(path), path)?.enabledPlugins; } catch (error) { return { state: 'unknown', detail: message(error) }; }
    const keys = Object.keys(plugins && typeof plugins === 'object' ? plugins : {}).filter((k) => /^agentmux@/i.test(k));
    if (!keys.length) return { state: 'absent' };
    return { state: keys.some((k) => plugins![k] === true) ? 'enabled' : 'disabled' };
  }
  if (!executable) return { state: 'absent', detail: 'agy is not installed' };
  const listed = await runCommand(executable, ['plugin', 'list'], { timeoutMs });
  if (listed.timedOut) return { state: 'unknown', detail: 'agy plugin list timed out' };
  if (listed.error) return { state: 'unknown', detail: 'agy plugin list failed: ' + listed.error };
  // An agy without plugin support has no plugin.
  if (listed.exitCode !== 0) return { state: 'absent', detail: 'agy plugin list exited ' + listed.exitCode };
  const line = (listed.stdout + '\n' + listed.stderr).split(/\r?\n/).find((l) => /\bagentmux\b/i.test(l));
  if (!line) return { state: 'absent' };
  return { state: /\bdisabled\b/i.test(line) ? 'disabled' : 'enabled' };
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
