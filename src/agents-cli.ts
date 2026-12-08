import { CATALOG_VERSION, catalogCurrent, refreshAgentCatalog } from './agent-upkeep.js';
import { checkReadiness, formatReadiness } from './readiness.js';
import { knowsModelLevels, levelsForModel, resolveModelName, resolveThoughtLevel, type AgentCatalog, type CatalogChoice } from './acp/catalog.js';
import {
  AgentCatalogError, KIND_LABELS, TRANSPORTS, parseAgentKind, parseTransport, probeAgentCatalog, type AgentCatalogProbe,
} from './agent-catalog.js';
import { DEFAULT_TRANSPORT, loadRegistry, registryPath, updateRegistry, type AgentRegistry, type RegisteredAgent } from './agents.js';
import { StateStore } from './state.js';
import { loadSettings, settingsPath, updateSettings } from './worker-mcp.js';
import { PROVIDERS, type ProviderName } from './types.js';

/** `agentmux agents ...`: the registry API used by the tray. `--json` output is a stable contract:
 * success  -> { ok: true, ... }                                            exit 0
 * failure  -> { ok: false, error: { code, message } }                      exit 1
 * needs input (model unset/unknown/ambiguous, thought level unknown)
 *          -> { ok: false, status: 'needs_input', reason, agent, input?, candidates, thoughtLevels, error } exit 3 */

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_NEEDS_INPUT = 3;

export class CliError extends Error {
  constructor(readonly code: string, message: string, readonly exitCode = EXIT_FAILED, readonly extra: Record<string, unknown> = {}) { super(message); }
}

export interface CliOutput { json: boolean; write(text: string): void }

export function flagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new CliError('invalid_arguments', flag + ' requires a value');
  return value;
}

function positionals(argv: string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (valueFlags.includes(argv[i])) { i++; continue; }
    if (argv[i].startsWith('--')) continue;
    out.push(argv[i]);
  }
  return out;
}

export function currentRegistryPath(): string {
  return registryPath(new StateStore(process.env.AGENTMUX_STATE_PATH).path);
}

function choiceView(choice: CatalogChoice) {
  return { value: choice.value, name: choice.name, ...(choice.description ? { description: choice.description } : {}) };
}

export function catalogView(catalog: AgentCatalog | undefined) {
  if (!catalog) return null;
  return {
    models: catalog.models.map(choiceView),
    thoughtLevels: catalog.thoughtLevels.map(choiceView),
    ...(catalog.modelThoughtLevels ? { modelThoughtLevels: catalog.modelThoughtLevels } : {}),
    modes: catalog.modes.map(choiceView),
    current: { ...catalog.current },
    observedAt: catalog.observedAt,
  };
}

export function agentView(agent: RegisteredAgent) {
  const model = agent.catalog?.models.find((m) => m.value === agent.defaults.model);
  const level = agent.catalog?.thoughtLevels.find((l) => l.value === agent.defaults.thoughtLevel);
  return {
    id: agent.id,
    kind: agent.kind,
    label: KIND_LABELS[agent.kind],
    enabled: agent.enabled,
    transport: agent.transport,
    ...(agent.command ? { command: agent.command } : {}),
    ...(agent.args ? { args: agent.args } : {}),
    defaults: {
      model: agent.defaults.model ?? null,
      modelName: model?.name ?? agent.defaults.model ?? null,
      thoughtLevel: agent.defaults.thoughtLevel ?? null,
      thoughtLevelName: level?.name ?? agent.defaults.thoughtLevel ?? null,
    },
    agentInfo: agent.agentInfo ?? null,
    notice: agent.notice ?? null,
    catalog: catalogView(agent.catalog),
    registeredAt: agent.registeredAt,
    updatedAt: agent.updatedAt,
  };
}

export function kindsView(registry: AgentRegistry | undefined) {
  return PROVIDERS.map((kind) => ({
    kind,
    label: KIND_LABELS[kind],
    registered: Boolean(registry?.agents[kind]),
    enabled: registry?.agents[kind]?.enabled ?? false,
    defaultTransport: DEFAULT_TRANSPORT[kind],
    transports: [...TRANSPORTS[kind]],
  }));
}

export function registeredAgents(registry: AgentRegistry | undefined): RegisteredAgent[] {
  if (!registry) return [];
  return PROVIDERS.map((kind) => registry.agents[kind]).filter((a): a is RegisteredAgent => Boolean(a));
}

type Selection = { model?: CatalogChoice; thoughtLevel?: CatalogChoice };

function needsInput(kind: ProviderName, reason: string, message: string, catalog: AgentCatalog | undefined, input?: string, candidates?: CatalogChoice[], levels?: CatalogChoice[]): CliError {
  return new CliError(reason, message, EXIT_NEEDS_INPUT, {
    status: 'needs_input', reason, agent: kind, ...(input !== undefined ? { input } : {}),
    candidates: (candidates ?? catalog?.models ?? []).map(choiceView),
    thoughtLevels: (levels ?? catalog?.thoughtLevels ?? []).map(choiceView),
    ...(catalog?.current ? { current: catalog.current } : {}),
  });
}

/** Resolve informal names against a catalog. Never guesses: unknown or ambiguous input is returned as needs_input.
 * A level is checked against the levels of the model it will run with (the named model, else
 * baseModel), so a combination the agent would reject cannot be stored. */
export function resolveSelection(kind: ProviderName, catalog: AgentCatalog, modelInput: string | undefined, thoughtInput: string | undefined, baseModel?: string): Selection {
  const selection: Selection = {};
  if (modelInput !== undefined) {
    const resolved = resolveModelName(modelInput, catalog);
    if (resolved.status === 'ambiguous') throw needsInput(kind, 'model_ambiguous', 'Model "' + modelInput + '" matches several ' + KIND_LABELS[kind] + ' models', catalog, modelInput, resolved.candidates);
    if (resolved.status === 'unknown') throw needsInput(kind, 'model_unknown', 'Model "' + modelInput + '" is not in the ' + KIND_LABELS[kind] + ' catalog', catalog, modelInput, resolved.candidates.length ? resolved.candidates : catalog.models);
    selection.model = resolved.model;
    if (resolved.thoughtLevel) selection.thoughtLevel = resolved.thoughtLevel;
  }
  const target = selection.model?.value ?? baseModel;
  if (thoughtInput !== undefined && knowsModelLevels(catalog, target)) {
    // Match against the model's own levels, so "extra" finds its xhigh even when the union also has max.
    const own = levelsForModel(catalog, target);
    const level = resolveThoughtLevel(thoughtInput, { thoughtLevels: own });
    if (!level) {
      throw needsInput(kind, 'thought_unknown', own.length
        ? 'Thought level "' + thoughtInput + '" is not offered by ' + target + ' (' + own.map((l) => l.value).join(', ') + ')'
        : target + ' has no thought level setting; set the model without --thought, or pass --clear-thought', catalog, thoughtInput, own, own);
    }
    selection.thoughtLevel = level;
  } else if (thoughtInput !== undefined) {
    const level = resolveThoughtLevel(thoughtInput, catalog);
    if (!level) {
      throw needsInput(kind, 'thought_unknown', catalog.thoughtLevels.length
        ? 'Thought level "' + thoughtInput + '" is not offered by ' + KIND_LABELS[kind]
        : KIND_LABELS[kind] + ' exposes no thought level option', catalog, thoughtInput, catalog.thoughtLevels);
    }
    selection.thoughtLevel = level;
  }
  const model = selection.model?.value ?? baseModel;
  if (selection.thoughtLevel && knowsModelLevels(catalog, model)) {
    const own = levelsForModel(catalog, model);
    if (!own.some((l) => l.value === selection.thoughtLevel!.value)) {
      throw needsInput(kind, 'thought_unknown', own.length
        ? 'Thought level "' + selection.thoughtLevel.value + '" is not offered by ' + model + ' (' + own.map((l) => l.value).join(', ') + ')'
        : model + ' has no thought level setting; set the model without --thought, or pass --clear-thought',
        catalog, thoughtInput ?? modelInput, own, own);
    }
  }
  return selection;
}

/** A stored level that the model does not offer, which a model change must drop. */
function staleLevel(catalog: AgentCatalog | undefined, model: string | undefined, level: string | undefined): boolean {
  return Boolean(catalog && level && knowsModelLevels(catalog, model) && !levelsForModel(catalog, model).some((l) => l.value === level));
}

async function probe(kind: ProviderName, transport: RegisteredAgent['transport'], agent?: RegisteredAgent): Promise<AgentCatalogProbe> {
  try {
    return await probeAgentCatalog(kind, {
      transport,
      ...(agent?.transport === transport && agent.command ? { command: agent.command } : {}),
      ...(agent?.transport === transport && agent.args ? { args: agent.args } : {}),
    });
  } catch (error) {
    if (error instanceof AgentCatalogError) throw new CliError(error.code, error.message);
    throw error;
  }
}

/** Write a registration from a probe and an already validated model/level pair. */
export async function storeRegistration(path: string, kind: ProviderName, transport: RegisteredAgent['transport'],
  result: AgentCatalogProbe, model: string, thoughtLevel?: string): Promise<RegisteredAgent> {
  const now = new Date().toISOString();
  return updateRegistry(path, (registry) => {
    const previous = registry.agents[kind];
    const next: RegisteredAgent = {
      id: kind, kind, enabled: true, transport,
      ...(previous?.transport === transport && previous.command ? { command: previous.command } : {}),
      ...(previous?.transport === transport && previous.args ? { args: previous.args } : {}),
      defaults: { model, ...(thoughtLevel ? { thoughtLevel } : {}) },
      catalog: result.catalog,
      catalogVersion: CATALOG_VERSION,
      ...(result.agentInfo ? { agentInfo: result.agentInfo } : {}),
      registeredAt: previous?.registeredAt ?? now,
      updatedAt: now,
    };
    registry.agents[kind] = next;
    return next;
  });
}

function requireAgent(registry: AgentRegistry, kind: ProviderName): RegisteredAgent {
  const agent = registry.agents[kind];
  if (!agent) throw new CliError('not_registered', KIND_LABELS[kind] + ' is not registered. Use agentmux agents register ' + kind + ' --model <name>.');
  return agent;
}

function emit(out: CliOutput, value: Record<string, unknown>, human: string): number {
  out.write(out.json ? JSON.stringify(value, null, 2) + '\n' : human + '\n');
  return EXIT_OK;
}

function describe(agent: RegisteredAgent): string {
  const view = agentView(agent);
  return KIND_LABELS[agent.kind].padEnd(13) + (agent.enabled ? 'enabled ' : 'disabled') + '  ' + agent.transport.padEnd(10) +
    ' model=' + (view.defaults.model ?? '-') + ' thought=' + (view.defaults.thoughtLevel ?? '-');
}

const VALUE_FLAGS = ['--transport', '--model', '--thought'];
const ROLE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const ROLE_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export async function runAgentsCommand(argv: string[], out: CliOutput): Promise<number> {
  const sub = argv[0] ?? 'list';
  const args = positionals(argv.slice(1), VALUE_FLAGS);
  const path = currentRegistryPath();

  if (sub === 'list') {
    const registry = await loadRegistry(path);
    const agents = registeredAgents(registry);
    const settings = await loadSettings(settingsPath(path));
    return emit(out, {
      ok: true, registryPath: path, registryExists: Boolean(registry),
      agents: agents.map(agentView), roleDefaults: registry?.roleDefaults ?? {}, kinds: kindsView(registry),
      workerMcp: { claude: settings.workerMcp?.claude ?? 'agentmux', codex: settings.workerMcp?.codex ?? 'agentmux' },
    }, agents.length ? agents.map(describe).join('\n') : 'No agents registered. Use agentmux agents register <kind> --model <name>.');
  }

  if (sub === 'probe') {
    const kind = parseKind(args[0]);
    const transport = parseKindTransport(kind, flagValue(argv, '--transport'));
    const existing = (await loadRegistry(path))?.agents[kind];
    const result = await probe(kind, transport, existing);
    return emit(out, {
      ok: true, kind, label: KIND_LABELS[kind], transport, source: result.source,
      agentInfo: result.agentInfo ?? null, catalog: catalogView(result.catalog), ...(result.note ? { note: result.note } : {}),
    }, result.catalog.models.map((m) => m.value + (m.name !== m.value ? '  (' + m.name + ')' : '')).join('\n') +
      (result.catalog.thoughtLevels.length ? '\nthought levels: ' + result.catalog.thoughtLevels.map((l) => l.value).join(', ') : ''));
  }

  if (sub === 'register') {
    const kind = parseKind(args[0]);
    const transport = parseKindTransport(kind, flagValue(argv, '--transport'));
    const modelInput = flagValue(argv, '--model');
    const thoughtInput = flagValue(argv, '--thought');
    const existing = (await loadRegistry(path))?.agents[kind];
    const result = await probe(kind, transport, existing);
    if (modelInput === undefined) {
      throw needsInput(kind, 'model_unset', 'A default model is required to register ' + KIND_LABELS[kind] + '. Pass --model <name>.', result.catalog);
    }
    const selection = resolveSelection(kind, result.catalog, modelInput, thoughtInput);
    // The probe session's level belongs to its own model: use it only when that model was chosen.
    const fallbackLevel = selection.model!.value === result.catalog.current.model
      ? levelsForModel(result.catalog, selection.model!.value).find((l) => l.value === result.catalog.current.thoughtLevel)
      : undefined;
    const thoughtLevel = selection.thoughtLevel ?? fallbackLevel;
    const agent = await storeRegistration(path, kind, transport, result, selection.model!.value, thoughtLevel?.value);
    // End with what is still missing for this agent (login, usage), not just "registered".
    const readiness = (await checkReadiness({ kinds: [kind], probeUsage: !argv.includes('--no-usage') }).catch(() => []))[0];
    return emit(out, {
      ok: true, action: 'registered', agent: agentView(agent), source: result.source,
      resolved: { input: modelInput, model: choiceView(selection.model!), thoughtLevel: thoughtLevel ? choiceView(thoughtLevel) : null },
      ...(readiness ? { readiness } : {}),
    }, 'Registered ' + describe(agent) + (readiness ? '\n' + formatReadiness([readiness]) : ''));
  }

  if (sub === 'set-default') {
    const kind = parseKind(args[0]);
    const modelInput = flagValue(argv, '--model') ?? args[1];
    const thoughtInput = flagValue(argv, '--thought');
    const clearThought = argv.includes('--clear-thought');
    if (modelInput === undefined && thoughtInput === undefined && !clearThought) {
      throw new CliError('invalid_arguments', 'Use agentmux agents set-default <kind> --model <name> [--thought <level>]');
    }
    const registry = await loadRegistry(path);
    const current = requireAgent(registry ?? { version: 1, agents: {} }, kind);
    let catalog = current.catalog;
    let refreshed: AgentCatalogProbe | undefined;
    let selection: Selection;
    try {
      // A catalog an older AgentMux wrote has no per-model levels: refresh it before validating.
      if (!catalog || !catalogCurrent(current)) throw new CliError('catalog_missing', 'No current cached catalog');
      selection = resolveSelection(kind, catalog, modelInput, thoughtInput, current.defaults.model);
    } catch (error) {
      // A miss against the cached catalog triggers one live refresh before asking back.
      if (!(error instanceof CliError) || !['catalog_missing', 'model_unknown', 'thought_unknown'].includes(error.code)) throw error;
      refreshed = await probe(kind, current.transport, current);
      catalog = refreshed.catalog;
      selection = resolveSelection(kind, catalog, modelInput, thoughtInput, current.defaults.model);
    }
    let thoughtCleared = false;
    const agent = await updateRegistry(path, (reg) => {
      const live = requireAgent(reg, kind);
      if (refreshed) {
        live.catalog = refreshed.catalog;
        live.catalogVersion = CATALOG_VERSION;
        if (refreshed.agentInfo) live.agentInfo = refreshed.agentInfo;
      }
      const defaults = { ...live.defaults };
      if (selection.model) defaults.model = selection.model.value;
      if (selection.thoughtLevel && staleLevel(live.catalog, defaults.model, selection.thoughtLevel.value)) {
        // The default model changed while this command ran: do not store a pair the agent rejects.
        const own = levelsForModel(live.catalog!, defaults.model);
        throw needsInput(kind, 'thought_unknown', 'Thought level "' + selection.thoughtLevel.value + '" is not offered by ' + defaults.model, live.catalog, thoughtInput, own, own);
      }
      if (selection.thoughtLevel) defaults.thoughtLevel = selection.thoughtLevel.value;
      else if (clearThought) delete defaults.thoughtLevel;
      else if (staleLevel(live.catalog, defaults.model, defaults.thoughtLevel)) {
        // The new model does not offer the old level (or none at all): drop it rather than store a pair the agent rejects.
        delete defaults.thoughtLevel;
        thoughtCleared = true;
      }
      live.defaults = defaults;
      delete live.notice;
      live.updatedAt = new Date().toISOString();
      return live;
    });
    return emit(out, { ok: true, action: 'defaults-updated', agent: agentView(agent), catalogRefreshed: Boolean(refreshed), ...(thoughtCleared ? { thoughtLevelCleared: true } : {}) },
      'Updated ' + describe(agent) + (thoughtCleared ? '\nThe previous thought level is not offered by ' + agent.defaults.model + ', so it was cleared.' : ''));
  }

  if (sub === 'check') {
    const kinds = args.length ? args.map(parseKind) : undefined;
    const readiness = await checkReadiness({ ...(kinds ? { kinds } : {}), probeUsage: !argv.includes('--no-usage') });
    const installed = readiness.filter((r) => r.installed);
    const ready = kinds ? readiness.every((r) => r.ready) : installed.length > 0 && installed.every((r) => r.ready);
    return emit(out, { ok: true, action: 'checked', ready, readiness }, formatReadiness(readiness));
  }

  if (sub === 'enable' || sub === 'disable' || sub === 'remove') {
    const kind = parseKind(args[0]);
    if (!(await loadRegistry(path))?.agents[kind]) requireAgent({ version: 1, agents: {} }, kind);
    const agent = await updateRegistry(path, (registry) => {
      const live = requireAgent(registry, kind);
      if (sub === 'remove') { delete registry.agents[kind]; return live; }
      if (sub === 'enable' && !live.defaults.model) {
        throw needsInput(kind, 'model_unset', KIND_LABELS[kind] + ' has no default model; set one before enabling it', live.catalog);
      }
      live.enabled = sub === 'enable';
      live.updatedAt = new Date().toISOString();
      return live;
    });
    if (sub === 'remove') return emit(out, { ok: true, action: 'removed', kind }, 'Removed ' + KIND_LABELS[kind]);
    return emit(out, { ok: true, action: sub === 'enable' ? 'enabled' : 'disabled', agent: agentView(agent) }, (sub === 'enable' ? 'Enabled ' : 'Disabled ') + KIND_LABELS[kind]);
  }

  if (sub === 'refresh') {
    const kind = parseKind(args[0]);
    const registry = await loadRegistry(path);
    const current = requireAgent(registry ?? { version: 1, agents: {} }, kind);
    let done;
    try { done = await refreshAgentCatalog(path, kind); } catch (error) {
      if (error instanceof AgentCatalogError) throw new CliError(error.code, error.message);
      throw error;
    }
    if (!done) requireAgent({ version: 1, agents: {} }, kind);
    const { agent, probe: result, repaired } = done!;
    const defaultsValid = {
      model: !agent.defaults.model || result.catalog.models.some((m) => m.value === agent.defaults.model),
      thoughtLevel: !agent.defaults.thoughtLevel || levelsForModel(result.catalog, agent.defaults.model).some((l) => l.value === agent.defaults.thoughtLevel),
    };
    return emit(out, { ok: true, action: 'refreshed', agent: agentView(agent), source: result.source, defaultsValid, ...(repaired ? { repaired } : {}) },
      'Refreshed ' + describe(agent) + (repaired ? '\n' + repaired : '') + (defaultsValid.model && defaultsValid.thoughtLevel ? '' : '\nWarning: the registered default ' + (defaultsValid.model ? 'thought level is not offered by ' + agent.defaults.model : 'model is no longer in the catalog') + '; run agentmux agents set-default.'));
  }

  if (sub === 'worker-mcp') {
    const kind = parseKind(args[0]);
    const mode = args[1]?.trim().toLowerCase();
    if ((kind !== 'claude' && kind !== 'codex') || (mode !== 'agentmux' && mode !== 'user')) {
      throw new CliError('invalid_arguments', 'Use agentmux agents worker-mcp claude|codex agentmux|user');
    }
    // A preference, not a registration: it must not create agents.json, which would switch
    // every provider to registered-only model resolution.
    const workerMcp = await updateSettings(settingsPath(path), (settings) => {
      const map = settings.workerMcp ??= {};
      if (mode === 'user') map[kind] = 'user';
      else delete map[kind];
      if (!Object.keys(map).length) delete settings.workerMcp;
      return { [kind]: mode };
    });
    return emit(out, { ok: true, action: 'worker-mcp-set', workerMcp },
      (kind === 'claude' ? 'Claude' : 'Codex') + (mode === 'user' ? ' workers load your own MCP servers as well as AgentMux' : ' workers load only the AgentMux MCP server'));
  }

  if (sub === 'role-default') {
    const role = args[0];
    if (!role || !ROLE.test(role)) throw new CliError('invalid_arguments', 'Use agentmux agents role-default <role> --thought <level> | --clear');
    const clear = argv.includes('--clear');
    const raw = flagValue(argv, '--thought');
    if (!clear && raw === undefined) throw new CliError('invalid_arguments', 'role-default requires --thought <level> or --clear');
    const level = raw?.trim().toLowerCase();
    if (level !== undefined && !ROLE_LEVELS.includes(level)) {
      throw new CliError('thought_unknown', 'Unknown thought level "' + raw + '". Use one of ' + ROLE_LEVELS.join(', '), EXIT_NEEDS_INPUT,
        { status: 'needs_input', reason: 'thought_unknown', input: raw, candidates: ROLE_LEVELS.map((value) => ({ value, name: value })) });
    }
    const roleDefaults = await updateRegistry(path, (registry) => {
      const map = registry.roleDefaults ??= {};
      if (clear) delete map[role];
      else map[role] = { thoughtLevel: level };
      return { ...map };
    });
    return emit(out, { ok: true, action: clear ? 'role-default-cleared' : 'role-default-set', role, roleDefaults },
      clear ? 'Cleared role default for ' + role : 'Role ' + role + ' uses thought level ' + level);
  }

  throw new CliError('invalid_arguments', 'Unknown agents subcommand: ' + sub + '. Use list, probe, register, set-default, enable, disable, remove, refresh, worker-mcp or role-default.');
}

function parseKind(value: string | undefined): ProviderName {
  try { return parseAgentKind(value); } catch (error) {
    throw new CliError('unknown_kind', error instanceof Error ? error.message : String(error));
  }
}

function parseKindTransport(kind: ProviderName, value: string | undefined) {
  try { return parseTransport(kind, value); } catch (error) {
    throw new CliError('unsupported_transport', error instanceof Error ? error.message : String(error));
  }
}

/** Write an error in the stable JSON shape (or as text) and return the exit code. */
export function reportCliError(error: unknown, out: CliOutput, errorWriter: (text: string) => void): number {
  const cli = error instanceof CliError ? error : undefined;
  const code = cli?.code ?? 'failed';
  const message = error instanceof Error ? error.message : String(error);
  if (out.json) {
    out.write(JSON.stringify({ ok: false, ...(cli?.extra ?? {}), error: { code, message } }, null, 2) + '\n');
  } else {
    let text = message;
    const candidates = cli?.extra.candidates as { value: string; name: string }[] | undefined;
    if (candidates?.length) text += '\nCandidates:\n' + candidates.map((c) => '  ' + c.value + (c.name !== c.value ? '  (' + c.name + ')' : '')).join('\n');
    errorWriter(text + '\n');
  }
  return cli?.exitCode ?? EXIT_FAILED;
}
