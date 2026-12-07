/** Model, thought-level and mode catalog discovered from an ACP agent's session
 * configuration, plus the informal-name matcher shared by every agent. */

export interface CatalogChoice { value: string; name: string; description?: string }

export interface AgentCatalog {
  models: CatalogChoice[];
  thoughtLevels: CatalogChoice[];
  /** Thought levels each model supports ([] for a model without any), when known: Codex reports
   * them per model and the ACP probe switches through the models to learn them (AGY). */
  modelThoughtLevels?: Record<string, string[]>;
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
    if (!slot) continue;
    // The first option of a category wins, unless a later one is literally named after the slot
    // (codex-acp also exposes a collaboration_mode select next to its approval "mode").
    const taken = catalog.configIds[slot];
    if (taken && (taken === category || option.id !== category)) continue;
    if (taken) delete catalog.current[slot];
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
  // Thought levels belong to the model: an update that reports the model option without a
  // thought-level option means the selected model has none (AGY's Orchestrator models).
  const levelless = Boolean(update.configIds.model) && !update.configIds.thoughtLevel;
  const current = { ...base.current, ...update.current };
  const configIds = { ...base.configIds, ...update.configIds };
  if (levelless) { delete current.thoughtLevel; delete configIds.thoughtLevel; }
  return {
    models: update.models.length ? update.models : base.models,
    thoughtLevels: levelless ? [] : update.thoughtLevels.length ? update.thoughtLevels : base.thoughtLevels,
    modes: update.modes.length ? update.modes : base.modes,
    current,
    configIds,
    legacyModelState: update.models.length ? update.legacyModelState : base.legacyModelState,
    legacyModeState: update.modes.length ? update.legacyModeState : base.legacyModeState,
    observedAt: update.observedAt,
  };
}

// ---------------------------------------------------------------------------
// Informal names
//
// Rules shared by every agent: case, spacing and punctuation are ignored; vendor or
// agent words are optional; version numbers must match exactly; reasoning words are
// split off only when the agent exposes a separate thought-level option. A name that
// is unknown or ambiguous is never guessed: the caller asks the user again.

/** Words ignored when comparing candidates (narrowing and suggestions). */
const FILLER = new Set(['agy', 'antigravity', 'codex', 'claude', 'gemini', 'gpt', 'openai', 'google', 'anthropic', 'model', 'models', 'the', 'use', 'with']);
/** Words that never name a model. */
const GENERIC = new Set(['model', 'models', 'the', 'use', 'with']);
/** Agent or vendor words that may lead a name ("codex 6 luna", "agy gemini 4 neon"). They are dropped
 * only there, and only when no model in the catalog uses them (then they select a model family). */
const BRAND = new Set(['agy', 'antigravity', 'codex', 'claude', 'openai', 'google', 'anthropic']);
const LEVEL_ALIASES: Record<string, string[]> = {
  minimal: ['minimal', 'min'],
  low: ['low', 'lo'],
  medium: ['medium', 'med', 'mid'],
  high: ['high', 'hi'],
  // "max" and "ultra" are not aliases: they are also model tier names. A level literally named "max" still matches.
  xhigh: ['xhigh', 'extra', 'extrahigh', 'veryhigh', 'ultrahigh'],
};
/** Words that turn a following "high" into "xhigh" ("extra high", "x-high", "very high"). */
const XHIGH_PREFIXES = new Set(['x', 'extra', 'very', 'ultra']);

/** Tokens: lowercase alphanumeric runs; numbers joined by . - _ become one version token ("5-5" == "5.5"). */
export function tokens(text: string): string[] {
  const normalized = text.normalize('NFKD').toLowerCase()
    .replace(/[._-](\d{6,})(?!\d)/g, ' $1') // A date stamp is not a version component.
    .replace(/(\d)\s*[._-]\s*(?=\d)/g, '$1.')
    .replace(/([a-z])(\d)/g, '$1 $2');
  // A digit run followed by letters stays one token ("4o", "1m", "70b"), so "gpt 4" never matches "gpt-4o".
  return normalized.match(/\d+(?:\.\d+)*[a-z]*|[a-z]+/g) ?? [];
}

/** Comparable form of a whole name; token boundaries are kept so "4 1m" never equals "41m". */
function compact(text: string): string { return tokens(text).join(' '); }
/** Level names are single words once spacing is removed ("Extra High" -> "extrahigh"). */
function compactLevel(text: string): string { return tokens(text).join(''); }

function isVersion(token: string): boolean { return /^\d/.test(token); }

function choiceTokens(choice: CatalogChoice): Set<string> {
  return new Set([...tokens(choice.value), ...tokens(choice.name)]);
}

function joinLevelWords(query: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < query.length; i++) {
    if (XHIGH_PREFIXES.has(query[i]) && query[i + 1] === 'high') { out.push('xhigh'); i++; }
    else out.push(query[i]);
  }
  return out;
}

/** "max effort" usually means the highest level; accepted only as a separate word, never inside a model slug ("codex-max"). */
const LOOSE_XHIGH = ['max', 'maximum'];

function matchLevel(token: string, levels: CatalogChoice[], loose = true): CatalogChoice | undefined {
  if (!token) return undefined;
  const direct = levels.filter((l) => compactLevel(l.value) === token || compactLevel(l.name) === token);
  if (direct.length) return direct.length === 1 ? direct[0] : undefined;
  const table = loose ? { ...LEVEL_ALIASES, xhigh: [...LEVEL_ALIASES.xhigh, ...LOOSE_XHIGH] } : LEVEL_ALIASES;
  for (const [canonical, aliases] of Object.entries(table)) {
    if (!aliases.includes(token)) continue;
    // A level literally named after the canonical value wins over other aliases ("extra" -> xhigh, not max).
    const named = levels.filter((l) => compactLevel(l.value) === canonical || compactLevel(l.name) === canonical);
    if (named.length) return named.length === 1 ? named[0] : undefined;
    const hit = levels.filter((l) => aliases.includes(compactLevel(l.value)) || aliases.includes(compactLevel(l.name)));
    return hit.length === 1 ? hit[0] : undefined;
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

/** Narrow several matches without guessing: prefer the entry the query names completely, then
 * the single entry with no unmentioned words, unless another match carries a different version. */
function narrow(query: string[], matches: CatalogChoice[]): CatalogChoice[] {
  const named = matches.filter((m) => [...choiceTokens(m)].every((t) => query.includes(t) || FILLER.has(t)));
  if (named.length === 1) return named;
  const plain = matches.filter((m) => [...choiceTokens(m)].every((t) => query.includes(t) || FILLER.has(t) || isVersion(t)));
  if (plain.length !== 1) return matches;
  const versions = [...choiceTokens(plain[0])].filter(isVersion);
  const otherVersion = matches.some((m) => m !== plain[0] && [...choiceTokens(m)].some((t) => isVersion(t) && !versions.includes(t)));
  return otherVersion ? matches : plain;
}

/** Resolve an informal model name ("opus 5.5", "codex 6 luna", "agy gemini 4 carbon high") against a catalog. */
export function resolveModelName(input: string, catalog: Pick<AgentCatalog, 'models' | 'thoughtLevels'>): NameResolution {
  const models = catalog.models;
  if (!models.length) return { status: 'unknown', candidates: [] };
  const exactKey = compact(input);
  if (exactKey) {
    const exact = models.filter((m) => compact(m.value) === exactKey || compact(m.name) === exactKey);
    if (exact.length === 1) return { status: 'resolved', model: exact[0] };
  }

  let query = joinLevelWords(tokens(input));
  // Split off a reasoning level only when the agent exposes it separately and no model name uses the word.
  let thoughtLevel: CatalogChoice | undefined;
  if (catalog.thoughtLevels.length) {
    const rest: string[] = [];
    const words = new Set(input.toLowerCase().split(/\s+/));
    for (const token of query) {
      const level = models.some((m) => choiceTokens(m).has(token)) ? undefined : matchLevel(token, catalog.thoughtLevels, words.has(token));
      if (level && (!thoughtLevel || thoughtLevel.value === level.value)) thoughtLevel = level;
      else rest.push(token); // A second, conflicting level makes the name unknown.
    }
    query = rest;
  }

  let matches = subsetMatches(query, models);
  if (!matches.length) {
    // Generic words, and leading agent or vendor words that no model uses, are optional.
    const used = (t: string) => models.some((m) => choiceTokens(m).has(t));
    let lead = 0;
    while (lead < query.length && (GENERIC.has(query[lead]) || (BRAND.has(query[lead]) && !used(query[lead])))) lead++;
    const significant = query.filter((t, i) => i >= lead && !GENERIC.has(t));
    if (significant.length && significant.length !== query.length) {
      const retry = subsetMatches(significant, models);
      if (retry.length) { matches = retry; query = significant; }
    }
  }
  if (matches.length > 1) matches = narrow(query, matches);
  if (matches.length === 1) return { status: 'resolved', model: matches[0], ...(thoughtLevel ? { thoughtLevel } : {}) };
  if (matches.length > 1) return { status: 'ambiguous', candidates: matches };
  return { status: 'unknown', candidates: nearest(query, models) };
}

/** Resolve an informal reasoning level ("high", "extra", "max", "x-high") against the catalog. */
/** The thought levels a model offers: its own list when the catalog knows it, else the union. */
export function levelsForModel(catalog: Pick<AgentCatalog, 'thoughtLevels' | 'modelThoughtLevels'>, model: string | undefined): CatalogChoice[] {
  const own = model ? catalog.modelThoughtLevels?.[model] : undefined;
  if (!own) return catalog.thoughtLevels;
  return own.map((value) => catalog.thoughtLevels.find((l) => l.value === value) ?? { value, name: value });
}

/** True when the catalog knows the levels of this model, so a level outside them is rejected. */
export function knowsModelLevels(catalog: Pick<AgentCatalog, 'modelThoughtLevels'>, model: string | undefined): boolean {
  return Boolean(model && catalog.modelThoughtLevels?.[model]);
}

export function resolveThoughtLevel(input: string, catalog: Pick<AgentCatalog, 'thoughtLevels'>): CatalogChoice | undefined {
  if (!catalog.thoughtLevels.length) return undefined;
  return matchLevel(compactLevel(input), catalog.thoughtLevels);
}

function nearest(query: string[], models: CatalogChoice[]): CatalogChoice[] {
  const significant = query.filter((t) => !FILLER.has(t));
  const words = significant.length ? significant : query;
  const ranked = models.map((m) => {
    const set = choiceTokens(m);
    return { m, score: words.filter((t) => set.has(t)).length };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  return (ranked.length ? ranked.map((x) => x.m) : models).slice(0, 8);
}

/** Modes that grant more than workspace-write; never chosen for a restricted access ceiling. */
const FULL_ACCESS_MODE = [/bypass/, /full.?access/, /^full$/, /yolo/, /danger/, /skip.?permission/, /dont.?ask/];

/** Pick the agent mode that best matches an AgentMux access mode. */
export function modeForAccess(access: 'read-only' | 'workspace-write' | 'full', modes: CatalogChoice[]): CatalogChoice | undefined {
  const matches = (pattern: RegExp, mode: CatalogChoice) => pattern.test(mode.value.toLowerCase()) || pattern.test(mode.name.toLowerCase());
  const eligible = access === 'full' ? modes : modes.filter((m) => !FULL_ACCESS_MODE.some((p) => matches(p, m)));
  const patterns = access === 'read-only'
    ? [/^plan$/, /read.?only/, /plan/, /^ask$/]
    : access === 'full'
      ? [...FULL_ACCESS_MODE, /^auto$/, /accept.?edits/]
      : [/accept.?edits/, /workspace/, /^agent$/, /^default$/];
  for (const pattern of patterns) {
    const hit = eligible.find((m) => matches(pattern, m));
    if (hit) return hit;
  }
  return undefined;
}
