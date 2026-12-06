/** Model, thought-level and mode catalog discovered from an ACP agent's session
 * configuration, plus the informal-name matcher shared by every agent. */

export interface CatalogChoice { value: string; name: string; description?: string }

export interface AgentCatalog {
  models: CatalogChoice[];
  thoughtLevels: CatalogChoice[];
  modes: CatalogChoice[];
  current: { model?: string; thoughtLevel?: string; mode?: string };
  /** Config option IDs used with session/set_config_option. */
  configIds: { model?: string; thoughtLevel?: string; mode?: string };
  /** The agent exposes models only through the legacy session model state (session/set_model). */
  legacyModelState?: boolean;
  /** The agent exposes modes only through session modes (session/set_mode). */
  legacyModeState?: boolean;
  observedAt: string;
}

function choices(options: unknown): CatalogChoice[] {
  if (!Array.isArray(options)) return [];
  const out: CatalogChoice[] = [];
  for (const raw of options) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (Array.isArray(item.options)) { out.push(...choices(item.options)); continue; }
    if (typeof item.value !== 'string') continue;
    out.push({
      value: item.value,
      name: typeof item.name === 'string' ? item.name : item.value,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    });
  }
  return out;
}

/** Parse session/new, session/load, session/resume or set_config_option results. */
export function parseCatalog(result: unknown, observedAt = new Date().toISOString()): AgentCatalog {
  const value = (result && typeof result === 'object' ? result : {}) as Record<string, any>;
  const catalog: AgentCatalog = { models: [], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt };
  const options = Array.isArray(value.configOptions) ? value.configOptions : [];
  for (const option of options) {
    if (!option || typeof option !== 'object' || option.type !== 'select' || typeof option.id !== 'string') continue;
    const category = typeof option.category === 'string' ? option.category : option.id;
    const slot = category === 'model' ? 'model' : category === 'thought_level' ? 'thoughtLevel' : category === 'mode' ? 'mode' : undefined;
    if (!slot || catalog.configIds[slot]) continue;
    const list = choices(option.options);
    if (slot === 'model') catalog.models = list;
    else if (slot === 'thoughtLevel') catalog.thoughtLevels = list;
    else catalog.modes = list;
    catalog.configIds[slot] = option.id;
    if (typeof option.currentValue === 'string') catalog.current[slot] = option.currentValue;
  }
  if (!catalog.configIds.model && value.models && Array.isArray(value.models.availableModels)) {
    catalog.models = value.models.availableModels
      .filter((m: any) => m && typeof m.modelId === 'string')
      .map((m: any) => ({ value: m.modelId, name: typeof m.name === 'string' ? m.name : m.modelId }));
    if (typeof value.models.currentModelId === 'string') catalog.current.model = value.models.currentModelId;
    catalog.legacyModelState = catalog.models.length > 0;
  }
  if (!catalog.configIds.mode && value.modes && Array.isArray(value.modes.availableModes)) {
    catalog.modes = value.modes.availableModes
      .filter((m: any) => m && typeof m.id === 'string')
      .map((m: any) => ({ value: m.id, name: typeof m.name === 'string' ? m.name : m.id, ...(typeof m.description === 'string' ? { description: m.description } : {}) }));
    if (typeof value.modes.currentModeId === 'string') catalog.current.mode = value.modes.currentModeId;
    catalog.legacyModeState = catalog.modes.length > 0;
  }
  return catalog;
}

/** Merge a later config update into a cached catalog without losing slots it does not mention. */
export function mergeCatalog(base: AgentCatalog | undefined, update: AgentCatalog): AgentCatalog {
  if (!base) return update;
  return {
    models: update.models.length ? update.models : base.models,
    thoughtLevels: update.thoughtLevels.length ? update.thoughtLevels : base.thoughtLevels,
    modes: update.modes.length ? update.modes : base.modes,
    current: { ...base.current, ...update.current },
    configIds: { ...base.configIds, ...update.configIds },
    legacyModelState: update.models.length ? update.legacyModelState : base.legacyModelState,
    legacyModeState: update.modes.length ? update.legacyModeState : base.legacyModeState,
    observedAt: update.observedAt,
  };
}

// ---------------------------------------------------------------------------
// Informal names

const FILLER = new Set(['agy', 'antigravity', 'codex', 'claude', 'gemini', 'gpt', 'openai', 'google', 'anthropic', 'model', 'models', 'the', 'use', 'with']);
const LEVEL_ALIASES: Record<string, string[]> = {
  minimal: ['minimal', 'min', 'none'],
  low: ['low', 'lo'],
  medium: ['medium', 'med', 'mid', 'normal', 'default'],
  high: ['high', 'hi'],
  xhigh: ['xhigh', 'extra', 'extrahigh', 'veryhigh', 'max', 'maximum', 'ultra'],
};

/** Tokens: lowercase alphanumeric runs; numbers joined by . - _ become one version token ("5-5" == "5.5"). */
export function tokens(text: string): string[] {
  const normalized = text.normalize('NFKD').toLowerCase()
    .replace(/(\d)\s*[._-]\s*(?=\d)/g, '$1.')
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2');
  return normalized.match(/\d+(?:\.\d+)*|[a-z]+/g) ?? [];
}

function compact(text: string): string { return tokens(text).join(''); }

function choiceTokens(choice: CatalogChoice): Set<string> {
  return new Set([...tokens(choice.value), ...tokens(choice.name)]);
}

function matchLevel(token: string, levels: CatalogChoice[]): CatalogChoice | undefined {
  const direct = levels.filter((l) => compact(l.value) === token || compact(l.name) === token);
  if (direct.length === 1) return direct[0];
  for (const [canonical, aliases] of Object.entries(LEVEL_ALIASES)) {
    if (!aliases.includes(token)) continue;
    const hit = levels.filter((l) => {
      const key = compact(l.value);
      const name = compact(l.name);
      return key === canonical || name === canonical || aliases.includes(key) || aliases.includes(name);
    });
    if (hit.length === 1) return hit[0];
  }
  return undefined;
}

export type NameResolution =
  | { status: 'resolved'; model: CatalogChoice; thoughtLevel?: CatalogChoice }
  | { status: 'ambiguous'; candidates: CatalogChoice[] }
  | { status: 'unknown'; candidates: CatalogChoice[] };

function subsetMatches(query: string[], models: CatalogChoice[]): CatalogChoice[] {
  if (!query.length) return [];
  return models.filter((m) => { const set = choiceTokens(m); return query.every((t) => set.has(t)); });
}

/** Resolve an informal model name ("opus 5.5", "codex 5.5 high", "agy 3.8 flash") against a catalog. */
export function resolveModelName(input: string, catalog: Pick<AgentCatalog, 'models' | 'thoughtLevels'>): NameResolution {
  const models = catalog.models;
  if (!models.length) return { status: 'unknown', candidates: [] };
  const exactKey = compact(input);
  const exact = models.filter((m) => compact(m.value) === exactKey || compact(m.name) === exactKey);
  if (exact.length === 1) return { status: 'resolved', model: exact[0] };

  let query = tokens(input);
  // Split off a reasoning level only when the agent exposes it separately.
  let thoughtLevel: CatalogChoice | undefined;
  if (catalog.thoughtLevels.length) {
    const rest: string[] = [];
    for (const token of query) {
      const level = !thoughtLevel ? matchLevel(token, catalog.thoughtLevels) : undefined;
      if (level && !models.some((m) => choiceTokens(m).has(token))) thoughtLevel = level;
      else rest.push(token);
    }
    query = rest;
  }
  let matches = subsetMatches(query, models);
  if (!matches.length) {
    // Vendor or agent words are optional, but only when they are not part of a model name.
    const significant = query.filter((t) => !FILLER.has(t));
    if (significant.length && significant.length !== query.length) matches = subsetMatches(significant, models);
    if (matches.length) query = significant;
  }
  if (matches.length > 1) {
    const tight = matches.filter((m) => {
      const set = choiceTokens(m);
      return [...set].every((t) => query.includes(t) || FILLER.has(t));
    });
    if (tight.length === 1) matches = tight;
  }
  if (matches.length === 1) return { status: 'resolved', model: matches[0], ...(thoughtLevel ? { thoughtLevel } : {}) };
  if (matches.length > 1) return { status: 'ambiguous', candidates: matches };
  return { status: 'unknown', candidates: nearest(query, models) };
}

/** Resolve an informal reasoning level ("high", "extra", "max") against the catalog. */
export function resolveThoughtLevel(input: string, catalog: Pick<AgentCatalog, 'thoughtLevels'>): CatalogChoice | undefined {
  if (!catalog.thoughtLevels.length) return undefined;
  const key = compact(input);
  return matchLevel(key, catalog.thoughtLevels);
}

function nearest(query: string[], models: CatalogChoice[]): CatalogChoice[] {
  const ranked = models.map((m) => {
    const set = choiceTokens(m);
    return { m, score: query.filter((t) => set.has(t)).length };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.m.value.localeCompare(b.m.value));
  return (ranked.length ? ranked.map((x) => x.m) : models).slice(0, 8);
}

/** Pick the agent mode that best matches an AgentMux access mode. */
export function modeForAccess(access: 'read-only' | 'workspace-write' | 'full', modes: CatalogChoice[]): CatalogChoice | undefined {
  const patterns = access === 'read-only'
    ? [/^plan$/, /read.?only/, /plan/, /ask/]
    : access === 'full'
      ? [/bypass/, /full.?access/, /^full$/, /yolo/, /danger/, /^auto$/, /accept.?edits/]
      : [/accept.?edits/, /^auto$/, /workspace/, /agent/, /^default$/];
  for (const pattern of patterns) {
    const hit = modes.find((m) => pattern.test(m.value.toLowerCase()) || pattern.test(m.name.toLowerCase()));
    if (hit) return hit;
  }
  return undefined;
}
