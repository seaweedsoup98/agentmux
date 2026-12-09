import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import lockfile from 'proper-lockfile';
import { replaceFile } from './agents.js';
import type { ProviderName } from './types.js';
import type { AcpMcpServer } from './transport.js';

/** Which MCP servers a managed worker loads: only AgentMux (default), or the user's own as well. */
export type WorkerMcp = 'agentmux' | 'user';

/** User preferences that are not agent registrations. They live apart from agents.json, whose mere
 * existence switches model resolution to registered agents only. */
export interface AgentmuxSettings {
  version: 1;
  workerMcp?: Partial<Record<ProviderName, WorkerMcp>>;
  workerSpawn?: boolean;
}

export function settingsPath(statePath: string): string {
  return join(dirname(statePath), 'settings.json');
}

export async function loadSettings(path: string): Promise<AgentmuxSettings> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error: any) {
    if (error?.code === 'ENOENT') return { version: 1 };
    throw error;
  }
  const parsed = JSON.parse(text.replace(/^﻿/, '')) as AgentmuxSettings;
  if (!parsed || parsed.version !== 1) throw new Error('Unsupported AgentMux settings: ' + path);
  return parsed;
}

export async function updateSettings<T>(path: string, mutate: (settings: AgentmuxSettings) => T): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(path, {
    lockfilePath: path + '.lock', realpath: false, stale: 10_000,
    retries: { retries: 50, minTimeout: 20, maxTimeout: 200 },
  });
  try {
    const settings = await loadSettings(path);
    const result = mutate(settings);
    await writeAtomic(path, JSON.stringify(settings, null, 2) + '\n');
    return result;
  } finally {
    await release();
  }
}

export async function workerMcpMode(statePath: string, provider: ProviderName): Promise<WorkerMcp> {
  return (await loadSettings(settingsPath(statePath))).workerMcp?.[provider] ?? 'agentmux';
}

export async function workerSpawnEnabled(statePath: string): Promise<boolean> {
  return (await loadSettings(settingsPath(statePath))).workerSpawn === true;
}

/** The AgentMux MCP server a worker launches: this very build, so workers never run another
 * AgentMux version than the broker that started them. */
export async function agentmuxServerSpec(): Promise<{ command: string; args: string[] } | undefined> {
  const js = fileURLToPath(new URL('./index.js', import.meta.url));
  if (await exists(js)) return { command: process.execPath, args: [js] };
  const ts = fileURLToPath(new URL('./index.ts', import.meta.url));
  if (!(await exists(ts))) return undefined;
  // A source checkout: load tsx by absolute URL, since the worker's cwd is the user's repository.
  try { return { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), ts] }; } catch { return undefined; }
}

const WORKER_ENV = [
  'AGENTMUX_AGENT_ID', 'AGENTMUX_TEAM_ID', 'AGENTMUX_PARENT_AGENT_ID', 'AGENTMUX_ROLE',
  'AGENTMUX_STATE_PATH', 'AGENTMUX_HOME', 'AGENTMUX_BROKER_IDLE_MS',
  'AGENTMUX_CODEX_PATH', 'AGENTMUX_CLAUDE_PATH', 'AGENTMUX_AGY_PATH',
];

/** AgentMux for an ACP worker session, with the worker's identity, since an ACP agent need not pass
 * its own environment to the MCP servers it starts. Empty when no server command is found. */
export async function acpWorkerMcpServers(env: NodeJS.ProcessEnv): Promise<AcpMcpServer[]> {
  const server = await agentmuxServerSpec().catch(() => undefined);
  if (!server) return [];
  // Identity and state only: the broker's own token and endpoint never leave the broker, and
  // protocol params (Codex thread config in particular) may be persisted with the session.
  const forwarded = WORKER_ENV
    .filter((name) => typeof env[name] === 'string' && env[name] !== '')
    .map((name) => ({ name, value: env[name] as string }));
  return [{ name: 'agentmux', command: server.command, args: server.args, env: forwarded }];
}

/** Codex `thread/start` config overrides for a worker. Workers run with approval policy "never",
 * under which an MCP tool that needs approval is refused, so the AgentMux server's tools are
 * pre-approved wherever that server is configured.
 *
 * With `isolate`, the worker is left only AgentMux: each MCP server of the user's effective config
 * (`config/read`) is turned off by name, as are plugins and ChatGPT apps, which bring their own
 * servers. A table-level override such as `mcp_servers = {}` is merged, not replaced, and a name
 * Codex does not already know becomes an invalid server entry, so only names from the user's
 * config are touched. `mcp_servers.agentmux` is pointed at this build with the worker's identity.
 * Returns undefined when there is nothing to override. */
export function codexWorkerConfig(userConfig: unknown, server: AcpMcpServer | undefined, isolate = true): Record<string, unknown> | undefined {
  const servers = (userConfig as { mcp_servers?: unknown } | undefined)?.mcp_servers;
  const entries = servers && typeof servers === 'object' ? servers as Record<string, unknown> : {};
  const own = entries.agentmux as { url?: unknown } | undefined;
  const approve = { 'mcp_servers.agentmux.default_tools_approval_mode': 'approve' };
  if (!isolate) return own && typeof own === 'object' ? approve : undefined;
  const out: Record<string, unknown> = { 'features.apps': false, 'features.plugins': false };
  for (const name of Object.keys(entries)) {
    // Codex itself only accepts these names; anything else cannot be addressed by a dotted key.
    if (name !== 'agentmux' && /^[A-Za-z0-9_-]+$/.test(name)) out['mcp_servers.' + name + '.enabled'] = false;
  }
  if (server && !(own && typeof own === 'object' && typeof own.url === 'string' && own.url)) {
    out['mcp_servers.agentmux.command'] = server.command;
    out['mcp_servers.agentmux.args'] = server.args;
    out['mcp_servers.agentmux.env'] = Object.fromEntries(server.env.map((entry) => [entry.name, entry.value]));
    out['mcp_servers.agentmux.enabled'] = true;
  }
  if ((own && typeof own === 'object') || out['mcp_servers.agentmux.command']) Object.assign(out, approve);
  return out;
}

export interface WorkerMcpConfig { path?: string; warning?: string }

/** The MCP config Claude Code workers use in place of the user's servers (`--strict-mcp-config`).
 * It is rewritten only when its content changes, so a running worker that holds it open is not
 * disturbed. A failure is reported as a warning and the run keeps the user's configuration. */
export async function claudeWorkerMcpConfig(statePath: string): Promise<WorkerMcpConfig> {
  try {
    if (await workerMcpMode(statePath, 'claude') === 'user') return {};
  } catch (error) {
    return { warning: 'Could not read AgentMux settings (' + message(error) + '); this Claude worker loads your own MCP servers.' };
  }
  try {
    const server = await agentmuxServerSpec();
    if (!server) return { warning: 'Could not locate the AgentMux MCP server for workers; this Claude worker loads your own MCP servers.' };
    const path = join(dirname(statePath), 'claude-worker-mcp.json');
    const content = JSON.stringify({ mcpServers: { agentmux: { type: 'stdio', ...server } } }, null, 2) + '\n';
    const current = await readFile(path, 'utf8').catch(() => undefined);
    if (current !== content) await writeAtomic(path, content);
    return { path };
  } catch (error) {
    return { warning: 'Could not write the Claude worker MCP config (' + message(error) + '); this Claude worker loads your own MCP servers.' };
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + process.pid + '.' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.tmp';
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await replaceFile(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
