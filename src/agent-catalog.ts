import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpSessionPool } from './acp/pool.js';
import { levelName, levelRank, type AgentCatalog, type CatalogChoice } from './acp/catalog.js';
import { readNativeVersion } from './native-version.js';
import { ACP_PACKAGES, DEFAULT_TRANSPORT, type AgentTransportKind } from './agents.js';
import { discoverExecutable } from './discovery.js';
import { inspectProviderModels } from './models.js';
import { readCodexModels } from './usage.js';
import { PROVIDERS, type ProviderName } from './types.js';

/** Live model / thought-level catalog for registration, read from the agent itself.
 * Probes never send a prompt: ACP uses initialize + session/new (+ session/close),
 * Codex uses app-server model/list, Claude (v0.2 CLI transport) uses a static alias list. */

export interface ProbeAgentOptions {
  transport?: AgentTransportKind;
  /** Launch override for ACP transports (defaults per kind). */
  command?: string;
  args?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface AgentCatalogProbe {
  catalog: AgentCatalog;
  agentInfo?: { name?: string; version?: string };
  transport: AgentTransportKind;
  /** Where the catalog came from. */
  source: 'acp' | 'codex-app-server' | 'agy-models' | 'static';
  executable?: string;
  authMethods?: string[];
  note?: string;
  /** The version number of the agent's own CLI when the catalog was read (src/native-version.ts). */
  nativeVersion?: string;
}

export const TRANSPORTS: Record<ProviderName, AgentTransportKind[]> = {
  antigravity: ['acp', 'cli'],
  codex: ['app-server', 'cli', 'acp'],
  claude: ['cli', 'acp'],
};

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

export function parseTransport(kind: ProviderName, value: string | undefined): AgentTransportKind {
  if (!value) return DEFAULT_TRANSPORT[kind];
  if (!(TRANSPORTS[kind] as string[]).includes(value)) {
    throw new AgentCatalogError('unsupported_transport', 'Transport ' + value + ' is not supported for ' + kind + '. Use one of ' + TRANSPORTS[kind].join(', ') + '.');
  }
  return value as AgentTransportKind;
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
  const transport = parseTransport(kind, options.transport);
  const timeoutMs = options.timeoutMs ?? 60_000;

  if (transport === 'acp') {
    let command = options.command;
    let executable: string | undefined;
    if (!command) {
      if (kind === 'antigravity') command = executable = await requireExecutable(kind, options.env);
      else command = ACP_PACKAGES[kind].command;
    }
    const args = options.args ?? (kind === 'antigravity' ? ['acp', '--sandbox'] : []);
    return withProbeDir(async (cwd) => {
      let probe;
      try {
        probe = await AcpSessionPool.probe({ command, args, cwd, ...(options.env ? { env: options.env } : {}) }, timeoutMs);
      } catch (error) {
        const hint = ACP_PACKAGES[kind].install ? ' (install: ' + ACP_PACKAGES[kind].install + ')' : '';
        throw new AgentCatalogError('probe_failed', 'ACP probe of ' + command + ' failed: ' + message(error) + hint);
      }
      if (!probe.catalog.models.length) throw new AgentCatalogError('catalog_empty', 'ACP agent ' + command + ' exposed no model options');
      return { catalog: probe.catalog, agentInfo: probe.agentInfo, transport, source: 'acp' as const, executable, authMethods: probe.authMethods };
    });
  }

  if (kind === 'codex') {
    const executable = await requireExecutable(kind, options.env);
    const result = await withProbeDir((cwd) => readCodexModels(executable, Math.min(timeoutMs, 30_000), cwd));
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
    return { catalog, transport, source: 'codex-app-server', executable, ...(result.note ? { note: result.note } : {}) };
  }

  if (kind === 'antigravity') {
    const executable = await requireExecutable(kind, options.env);
    let models;
    try { models = (await inspectProviderModels('antigravity', undefined, executable)).models; } catch (error) {
      throw new AgentCatalogError('probe_failed', message(error));
    }
    const catalog: AgentCatalog = {
      models: models.map((m) => ({ value: m.id, name: m.displayName })),
      thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: new Date().toISOString(),
    };
    return { catalog, transport, source: 'agy-models', executable };
  }

  const executable = await requireExecutable(kind, options.env);
  return { catalog: claudeStaticCatalog(), transport, source: 'static', executable,
    note: 'Claude Code CLI aliases and current model IDs; no account catalog is queried.' };
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
