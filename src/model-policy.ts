import { resolveModelName, resolveThoughtLevel, type CatalogChoice } from './acp/catalog.js';
import type { AgentRegistry, RegisteredAgent } from './agents.js';
import { ToolError } from './tool-error.js';
import type { ProviderName } from './types.js';
import { agentmuxCommand } from './install/launch.js';

/** Model selection rule for registered agents:
 * - an informal name is resolved against the agent's own catalog;
 * - no name uses the default chosen when the agent was registered (tray or CLI);
 * - an unknown, ambiguous or unset name is asked back: nothing starts, no quota is used;
 * - a full Claude model id (claude-<family>-<version>...) goes through as given: the Claude list is static. */

export const CLAUDE_MODEL_ID = /^claude-[a-z]+-\d[\w.-]*$/;

export type NeedsInputReason = 'agent_not_registered' | 'model_unset' | 'model_unknown' | 'model_ambiguous' | 'thought_level_unknown' | 'catalog_unavailable';

export interface NeedsInput {
  status: 'needs_input';
  reason: NeedsInputReason;
  agent: ProviderName;
  requested?: string;
  candidates: { id: string; displayName: string }[];
  thoughtLevels: string[];
  message: string;
  index?: number;
}

export class NeedsInputError extends Error {
  constructor(readonly items: NeedsInput[]) {
    super(items.map((i) => i.message).join(' '));
  }
}

export interface Selection { model: string; thoughtLevel?: string; transport: RegisteredAgent['transport'] }

const show = (c: CatalogChoice) => ({ id: c.value, displayName: c.name });

export function resolveSelection(
  registry: AgentRegistry,
  kind: ProviderName,
  input: { model?: string; effort?: string; role?: string },
  platform: NodeJS.Platform = process.platform,
): Selection {
  // The tray exists only on Windows.
  const tray = platform === 'win32' ? ' or in the AgentMux tray' : '';
  const entry = registry.agents[kind];
  if (!entry) {
    // A question for the user, like a missing model: nothing was started.
    const registered = Object.values(registry.agents).filter((a) => a?.enabled).map((a) => a!.kind);
    throw new NeedsInputError([{ status: 'needs_input', reason: 'agent_not_registered', agent: kind, candidates: [], thoughtLevels: [],
      message: 'Agent ' + kind + ' is not registered. Register it with `' + agentmuxCommand('agents register ' + kind + ' --model <name>') + '`' + tray + '.' +
        (registered.length ? ' Registered: ' + registered.join(', ') + '.' : '') }]);
  }
  if (!entry.enabled) {
    throw new ToolError('AGENT_DISABLED', 'Agent ' + kind + ' is disabled. Enable it with `' + agentmuxCommand('agents enable ' + kind) + '`' + tray + '.',
      'Ask the user to run ' + agentmuxCommand('agents enable ' + kind) + ', or use another registered agent.');
  }
  const catalog = entry.catalog;
  const levels = catalog?.thoughtLevels.map((l) => l.value) ?? [];
  const ask = (reason: NeedsInputReason, message: string, candidates: CatalogChoice[], requested?: string): never => {
    throw new NeedsInputError([{ status: 'needs_input', reason, agent: kind, ...(requested ? { requested } : {}),
      candidates: candidates.slice(0, 12).map(show), thoughtLevels: levels, message }]);
  };
  if (!catalog || !catalog.models.length) {
    ask('catalog_unavailable', 'The model list of ' + kind + ' is unknown. Run `' + agentmuxCommand('agents refresh ' + kind) + '`' + tray + ', then retry.', []);
  }
  let model: string;
  let thought: string | undefined;
  if (input.model) {
    const resolved = resolveModelName(input.model, catalog!);
    if (resolved.status === 'ambiguous') {
      ask('model_ambiguous', '"' + input.model + '" matches several ' + kind + ' models. Ask the user which one to use, then retry with its id.', resolved.candidates, input.model);
    }
    if (resolved.status === 'unknown' && kind === 'claude' && CLAUDE_MODEL_ID.test(input.model.trim())) {
      model = input.model.trim();
    } else {
      if (resolved.status === 'unknown') {
        ask('model_unknown', '"' + input.model + '" is not in the ' + kind + ' model list. ' +
          (resolved.candidates.length ? 'Ask the user to pick one of the candidates' : 'Ask the user which model to use') + ', then retry.', resolved.candidates, input.model);
      }
      const hit = resolved as Extract<typeof resolved, { status: 'resolved' }>;
      model = hit.model.value;
      thought = hit.thoughtLevel?.value;
    }
  } else if (entry.defaults.model) {
    if (!catalog!.models.some((m) => m.value === entry.defaults.model) && !(kind === 'claude' && CLAUDE_MODEL_ID.test(entry.defaults.model))) {
      ask('model_unknown', 'The registered default model ' + entry.defaults.model + ' is no longer offered by ' + kind + '. Ask the user to pick a model ' +
        '(and update the default with `' + agentmuxCommand('agents set-default ' + kind + ' --model <name>') + '`' + tray + ').', catalog!.models, entry.defaults.model);
    }
    model = entry.defaults.model;
  } else {
    ask('model_unset', 'No model was named and ' + kind + ' has no default model. Ask the user which model to use ' +
      '(a default can be set with `' + agentmuxCommand('agents set-default ' + kind + ' --model <name>') + '`' + tray + ').', catalog!.models);
  }
  // Codex and the ACP probe (AGY) report the levels of each model; the catalog list is their union.
  const own = catalog!.modelThoughtLevels?.[model!];
  if (input.effort) {
    if (own && !own.length) {
      throw new NeedsInputError([{ status: 'needs_input', reason: 'thought_level_unknown', agent: kind, requested: input.effort,
        candidates: [], thoughtLevels: [],
        message: model! + ' has no thought-level setting, so "' + input.effort + '" cannot be applied. Ask the user whether to continue without it, then retry without effort.' }]);
    }
    if (levels.length) {
      // Match against the model's own levels first, so "extra" finds its xhigh even when the union also has max.
      const level = (own ? resolveThoughtLevel(input.effort, { thoughtLevels: own.map((value) => catalog!.thoughtLevels.find((l) => l.value === value) ?? { value, name: value }) }) : undefined)
        ?? resolveThoughtLevel(input.effort, catalog!);
      if (!level) {
        const offered = own ?? levels;
        throw new NeedsInputError([{ status: 'needs_input', reason: 'thought_level_unknown', agent: kind, requested: input.effort,
          candidates: [], thoughtLevels: offered,
          message: '"' + input.effort + '" is not a thought level of ' + (own ? model! : kind) + ' (' + offered.join(', ') + '). Ask the user, then retry.' }]);
      }
      thought = level.value;
    } else {
      throw new NeedsInputError([{ status: 'needs_input', reason: 'thought_level_unknown', agent: kind, requested: input.effort,
        candidates: [], thoughtLevels: [],
        message: kind + ' does not offer a thought-level setting, so "' + input.effort + '" cannot be applied. Ask the user whether to continue without it, then retry without effort.' }]);
    }
  }
  // A level the user named (effort, or in the model name) is asked back when the model does not support it.
  const named = thought;
  if (!thought && input.role) {
    const roleLevel = matchRole(registry, input.role);
    if (roleLevel) thought = levels.length ? resolveThoughtLevel(roleLevel, catalog!)?.value : roleLevel;
  }
  if (!thought && entry.defaults.thoughtLevel && (!levels.length || levels.includes(entry.defaults.thoughtLevel))) thought = entry.defaults.thoughtLevel;
  if (thought && own && !own.includes(thought)) {
    if (thought === named) {
      throw new NeedsInputError([{ status: 'needs_input', reason: 'thought_level_unknown', agent: kind, requested: input.effort ?? thought,
        candidates: [], thoughtLevels: own,
        message: own.length
          ? model! + ' does not support thought level "' + thought + '" (' + own.join(', ') + '). Ask the user, then retry.'
          : model! + ' has no thought-level setting, so "' + thought + '" cannot be applied. Ask the user whether to continue without it, then retry without effort.' }]);
    }
    // A level from a role or a default is left to the model's own default.
    thought = undefined;
  }
  return { model: model!, ...(thought ? { thoughtLevel: thought } : {}), transport: entry.transport };
}

function matchRole(registry: AgentRegistry, role: string): string | undefined {
  const defaults = registry.roleDefaults ?? {};
  const key = role.trim().toLowerCase();
  if (!key) return undefined;
  // The configured name exactly (case and outer spaces aside): "preview builder" does not pick "review".
  if (defaults[key]?.thoughtLevel) return defaults[key].thoughtLevel;
  for (const [name, value] of Object.entries(defaults)) {
    if (value.thoughtLevel && name.trim().toLowerCase() === key) return value.thoughtLevel;
  }
  return undefined;
}
