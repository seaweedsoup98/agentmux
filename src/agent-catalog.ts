import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpSessionPool } from './acp/pool.js';
import { levelName, levelRank, type AgentCatalog, type CatalogChoice } from './acp/catalog.js';
import { readNativeVersion } from './native-version.js';
import { discoverExecutable } from './discovery.js';
import { selectedAgyEnvironment } from './agy-login.js';
import { readCodexModels } from './usage.js';
import { PROVIDERS, type ProviderName } from './types.js';

/** Live model / thought-level catalog for registration, read from the agent over its own transport
 * (agents.ts AGENT_TRANSPORT). Probes never send a prompt: AGY's ACP server uses initialize +
 * session/new (+ session/close), Codex uses App Server model/list, Claude uses a static alias list. */

export interface ProbeAgentOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface AgentCatalogProbe {
  catalog: AgentCatalog;
  agentInfo?: { name?: string; version?: string };
  /** Where the catalog came from. */
  source: 'acp' | 'codex-app-server' | 'static';
  executable?: string;
  authMethods?: string[];
  note?: string;
  /** The version number of the agent's own CLI when the catalog was read (src/native-version.ts). */
  nativeVersion?: string;
}

export const KIND_LABELS: Record<ProviderName, string> = { antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code' };

const KIND_ALIASES: Record<string, ProviderName> = {
  antigravity: 'antigravity', agy: 'antigravity', gemini: 'antigravity',
  codex: 'codex', openai: 'codex',
  claude: 'claude', 'claude-code': 'claude', claudecode: 'claude',
};

export function parseAgentKind(value: string | undefined): ProviderName {
  const kind = value ? KIND_ALIASES[value.trim().toLowerCase()] : undefined;
  if (!kind) throw new AgentCatalogError('unknown_kind', 'Unknown agent kind: ' + (value ?? '(missing)') + '. Use one of ' + PROVIDERS.join(', ') + '.');
  return kind;
}

export class AgentCatalogError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function levelChoices(values: Iterable<string>): CatalogChoice[] {
  const unique = [...new Set(values)];
  unique.sort((a, b) => levelRank(a) - levelRank(b) || a.localeCompare(b));
  return unique.map((value) => ({ value, name: levelName(value) }));
}

/** Claude Code CLI accepts aliases and full model IDs. Static: no paid probe is sent. */
export const CLAUDE_STATIC_MODELS: CatalogChoice[] = [
  { value: 'opus', name: 'Opus (latest)', description: 'Alias for the latest Opus model' },
  { value: 'sonnet', name: 'Sonnet (latest)', description: 'Alias for the latest Sonnet model' },
  { value: 'haiku', name: 'Haiku (latest)', description: 'Alias for the latest Haiku model' },
  { value: 'fable', name: 'Fable (latest)', description: 'Alias for the latest Fable model' },
  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { value: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
  { value: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
];
export const CLAUDE_THOUGHT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function claudeStaticCatalog(observedAt = new Date().toISOString()): AgentCatalog {
  return {
    models: CLAUDE_STATIC_MODELS.map((m) => ({ ...m })),
    thoughtLevels: levelChoices(CLAUDE_THOUGHT_LEVELS),
    modes: [], current: {}, configIds: {}, observedAt,
  };
}

async function requireExecutable(kind: ProviderName, env?: NodeJS.ProcessEnv): Promise<string> {
  const found = await discoverExecutable(kind, env);
  if (found.executable) return found.executable;
  throw new AgentCatalogError('not_installed', found.staleOverride
    ? found.staleOverride.envVar + ' does not point to an executable file (' + found.staleOverride.path + ') and ' + found.command + ' was not found on PATH'
    : found.invalidOverride
      ? found.override + ' does not point to an executable file'
      : KIND_LABELS[kind] + ' CLI (' + found.command + ') was not found on PATH');
}

async function withProbeDir<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'agentmux-probe-'));
  try { return await fn(cwd); } finally { await rm(cwd, { recursive: true, force: true }).catch(() => undefined); }
}

/** Read the agent's catalog without a prompt, with the version of its CLI, so a later version
 * change can tell that the stored catalog may be out of date. */
export async function probeAgentCatalog(kind: ProviderName, options: ProbeAgentOptions = {}): Promise<AgentCatalogProbe> {
  const [probe, nativeVersion] = await Promise.all([
    probeCatalog(kind, options),
    readNativeVersion(kind, options.env).catch(() => undefined),
  ]);
  return { ...probe, ...(nativeVersion ? { nativeVersion } : {}) };
}

async function probeCatalog(kind: ProviderName, options: ProbeAgentOptions): Promise<AgentCatalogProbe> {
  const timeoutMs = options.timeoutMs ?? 60_000;

  if (kind === 'antigravity') {
    const env = await selectedAgyEnvironment(options.env);
    const executable = await requireExecutable(kind, env);
    return withProbeDir(async (cwd) => {
      let probe;
      try {
        probe = await AcpSessionPool.probe({ command: executable, args: ['acp', '--sandbox'], cwd, env }, timeoutMs);
      } catch (error) {
        throw new AgentCatalogError('probe_failed', 'ACP probe of ' + executable + ' failed: ' + message(error));
      }
      if (!probe.catalog.models.length) throw new AgentCatalogError('catalog_empty', 'ACP agent ' + executable + ' exposed no model options');
      return { catalog: probe.catalog, agentInfo: probe.agentInfo, source: 'acp' as const, executable, authMethods: probe.authMethods };
    });
  }

  if (kind === 'codex') {
    const executable = await requireExecutable(kind, options.env);
    const result = await withProbeDir((cwd) => readCodexModels(executable, Math.min(timeoutMs, 30_000), cwd, options.env));
    if (!result.models.length) throw new AgentCatalogError('probe_failed', 'Codex model/list failed: ' + (result.note ?? 'no models'));
    const efforts = new Set<string>();
    for (const model of result.models) for (const effort of model.reasoningEfforts ?? []) efforts.add(effort);
    const def = result.models.find((m) => m.isDefault);
    const catalog: AgentCatalog = {
      models: result.models.map((m) => ({ value: m.id, name: m.displayName })),
      thoughtLevels: levelChoices(efforts),
      // [] records a model that advertises no efforts, so a level is not offered for it.
      modelThoughtLevels: Object.fromEntries(result.models.filter((m) => m.reasoningEfforts).map((m) => [m.id, [...m.reasoningEfforts!]])),
      modes: [],
      current: { ...(def ? { model: def.id } : {}), ...(def?.defaultReasoningEffort ? { thoughtLevel: def.defaultReasoningEffort } : {}) },
      configIds: {},
      observedAt: new Date().toISOString(),
    };
    return { catalog, source: 'codex-app-server', executable, ...(result.note ? { note: result.note } : {}) };
  }


  const executable = await requireExecutable(kind, options.env);
  return { catalog: claudeStaticCatalog(), source: 'static', executable,
    note: 'Claude Code CLI aliases and current model IDs; no account catalog is queried.' };
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
