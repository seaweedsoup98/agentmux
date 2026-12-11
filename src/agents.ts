import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import type { AgentCatalog } from './acp/catalog.js';
import { PROVIDERS, type AccessMode, type ProviderName } from './types.js';

/** User-managed agent registry (~/.agentmux/agents.json), edited by the tray or
 * `agentmux agents`. When the file does not exist AgentMux keeps v0.2 behaviour:
 * every installed provider is usable through its headless CLI. */

export type AgentTransportKind = 'acp' | 'app-server' | 'cli';

/** Default transport per kind: first-party protocols where they exist, the v0.2 CLI otherwise. */
export const DEFAULT_TRANSPORT: Record<ProviderName, AgentTransportKind> = { antigravity: 'acp', codex: 'app-server', claude: 'cli' };

export interface RegisteredAgent {
  id: ProviderName;
  kind: ProviderName;
  enabled: boolean;
  transport: AgentTransportKind;
  /** ACP launch override; defaults per kind are used when absent. */
  command?: string;
  args?: string[];
  defaults: { model?: string; thoughtLevel?: string };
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

export const ACP_PACKAGES: Record<ProviderName, { command: string; install?: string; label: string }> = {
  antigravity: { command: 'agy', label: 'Antigravity (agy acp)' },
  codex: { command: 'codex-acp', install: 'npm install -g @agentclientprotocol/codex-acp', label: 'Codex (codex-acp)' },
  claude: { command: 'claude-agent-acp', install: 'npm install -g @agentclientprotocol/claude-agent-acp', label: 'Claude Code (claude-agent-acp)' },
};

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

/** ACP launch arguments for a kind and access ceiling (before the per-session mode is applied). */
export function acpLaunchArgs(agent: Pick<RegisteredAgent, 'kind' | 'args'>, access: AccessMode): string[] {
  const base = agent.args ?? (agent.kind === 'antigravity' ? ['acp'] : []);
  if (agent.kind !== 'antigravity') return [...base];
  if (access === 'read-only') return [...base, '--sandbox', '--agent', 'agentmux-readonly'];
  if (access === 'full') return [...base, '--dangerously-skip-permissions'];
  return [...base, '--sandbox'];
}

/** The ACP mode a worker runs in for each access level, by exact name (docs/design/worker-policy.md).
 * AGY read-only stays in `default`: its `plan` mode writes a plan file and waits for approval. */
const ACP_MODES: Record<ProviderName, Record<AccessMode, string>> = {
  antigravity: { 'read-only': 'default', 'workspace-write': 'accept-edits', full: 'accept-edits' },
  claude: { 'read-only': 'plan', 'workspace-write': 'acceptEdits', full: 'bypassPermissions' },
  codex: { 'read-only': 'read-only', 'workspace-write': 'workspace-write', full: 'agent-full-access' },
};

export function acpModeFor(kind: ProviderName, access: AccessMode): string {
  return ACP_MODES[kind][access];
}

export function acpCommand(agent: Pick<RegisteredAgent, 'kind' | 'command'>): string {
  return agent.command ?? ACP_PACKAGES[agent.kind].command;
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
