import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import type { AgentCatalog } from './acp/catalog.js';
import type { OrchestratorConfig } from './orchestrator.js';
import { PROVIDERS, type AccessMode, type ProviderName } from './types.js';

/** User-managed agent registry (~/.agentmux/agents.json), edited by the tray or
 * `agentmux agents`. When the file does not exist, each installed provider is
 * usable through its fixed transport without registering it first. */

export type AgentTransportKind = 'acp' | 'app-server' | 'cli';

/** Default transports. AGY 1.5.31 only honors explicit Orchestrator roles in print mode. Codex: its
 * App Server (persistent, thread/resume, turn/interrupt, model/list). AGY: its built-in ACP server
 * (persistent, session/resume and session/load, per-model efforts). Claude Code: its headless CLI
 * (--resume each turn, quota events, strict MCP config); its ACP adapter needs another install.
 * A conversation started on another transport resumes on these (verified for AGY CLI -> ACP and
 * codex exec -> App Server). */
export const AGENT_TRANSPORT: Record<ProviderName, AgentTransportKind> = { antigravity: 'acp', codex: 'app-server', claude: 'cli' };

export function transportFor(kind: ProviderName, roles?: OrchestratorConfig): AgentTransportKind {
  return kind === 'antigravity' && roles ? 'cli' : AGENT_TRANSPORT[kind];
}

export interface RegisteredAgent {
  id: ProviderName;
  kind: ProviderName;
  enabled: boolean;
  defaults: { model?: string; thoughtLevel?: string; orchestrator?: OrchestratorConfig };
  catalog?: AgentCatalog;
  agentInfo?: { name?: string; version?: string };
  /** Catalog format the stored catalog was probed with (agent-upkeep CATALOG_VERSION); absent = 1. */
  catalogVersion?: number;
  /** The agent CLI's version number when the catalog was read; another installed version re-reads it. */
  nativeVersion?: string;
  /** When an upgrade probe last failed, so other processes do not retry it at once. */
  catalogProbeFailedAt?: string;
  /** A change AgentMux made to this agent's defaults on its own, shown until the user sets them. */
  notice?: { at: string; message: string };
  registeredAt: string;
  updatedAt: string;
}

export interface RoleDefault { thoughtLevel?: string }

export interface AgentRegistry {
  version: 1;
  agents: Partial<Record<ProviderName, RegisteredAgent>>;
  roleDefaults?: Record<string, RoleDefault>;
}


export function registryPath(statePath: string): string {
  return join(dirname(statePath), 'agents.json');
}

export async function loadRegistry(path: string): Promise<AgentRegistry | undefined> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(text.replace(/^﻿/, '')) as AgentRegistry;
  if (!parsed || parsed.version !== 1 || typeof parsed.agents !== 'object') throw new Error('Unsupported agent registry: ' + path);
  for (const key of Object.keys(parsed.agents)) {
    if (!(PROVIDERS as readonly string[]).includes(key)) delete (parsed.agents as Record<string, unknown>)[key];
  }
  for (const agent of Object.values(parsed.agents)) if (agent) dropLegacyTransport(agent);
  return parsed;
}

export async function updateRegistry<T>(path: string, mutate: (registry: AgentRegistry) => T | Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(path, {
    lockfilePath: path + '.lock', realpath: false, stale: 10_000,
    retries: { retries: 50, minTimeout: 20, maxTimeout: 200 },
  });
  try {
    const registry = (await loadRegistry(path)) ?? { version: 1 as const, agents: {} };
    const result = await mutate(registry);
    const temporary = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
    await writeFile(temporary, JSON.stringify(registry, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      await replaceFile(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return result;
  } finally {
    await release();
  }
}

/** rename() that retries the transient Windows sharing errors of a file another process has open. */
export async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await rename(from, to); return; } catch (error: any) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= 20) throw error;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

/** Registrations from AgentMux 0.7 and earlier name a transport and may carry a launch override
 * for it. Both are dropped (the next write leaves them out); a catalog read over another transport
 * than the agent's own is marked old, so it is read again. */
function dropLegacyTransport(agent: RegisteredAgent): void {
  const legacy = agent as RegisteredAgent & { transport?: string; command?: unknown; args?: unknown };
  if (legacy.transport !== undefined && legacy.transport !== AGENT_TRANSPORT[agent.kind]) delete agent.catalogVersion;
  delete legacy.transport;
  delete legacy.command;
  delete legacy.args;
}

/** AGY's ACP arguments for an access ceiling (before the per-session mode is applied). */
export function agyAcpArgs(access: AccessMode): string[] {
  const args = ['acp', access === 'full' ? '--dangerously-skip-permissions' : '--sandbox'];
  if (access === 'read-only') args.push('--agent', 'agentmux-readonly');
  return args;
}

/** The ACP mode an AGY worker runs in for each access level, by exact name (docs/design/worker-policy.md).
 * Read-only stays in `default`: AGY's `plan` mode writes a plan file and waits for approval. */
const AGY_MODES: Record<AccessMode, string> = { 'read-only': 'default', 'workspace-write': 'accept-edits', full: 'accept-edits' };

export function agyModeFor(access: AccessMode): string {
  return AGY_MODES[access];
}

export function publicRegistryAgent(agent: RegisteredAgent) {
  const { catalog, ...rest } = agent;
  return {
    ...rest,
    models: catalog?.models.map((m) => m.value) ?? [],
    thoughtLevels: catalog?.thoughtLevels.map((l) => l.value) ?? [],
    catalogObservedAt: catalog?.observedAt,
  };
}
