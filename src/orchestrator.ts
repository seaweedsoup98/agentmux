import type { AgentCatalog } from './acp/catalog.js';

/** The models an AGY orchestrator model plans and executes with, as display name plus effort:
 * { planner: "Gemini 4 Carbon (Low)", executor: "Gemini 4 Neon (Medium)" }. */
export interface OrchestratorConfig { planner: string; executor: string }

export const ORCHESTRATOR_EFFORTS: Record<string, string> = { Low: 'low', Medium: 'medium', High: 'high', XHigh: 'xhigh' };

/** Matched by model ID family, so later versions keep working. Each planner has its own orchestrator model. */
const PLANNERS: [RegExp, string][] = [
  [/^gemini-\d[\d.-]*-neon$/, 'gemini-pro-orchestrator-neon'],
  [/^gemini-\d[\d.-]*-carbon$/, 'gemini-pro-orchestrator'],
  [/^claude-opus-\d[\d.-]*$/, 'gemini-pro-orchestrator-argon'],
];
const EXECUTOR = /^(gemini-\d[\d.-]*-(hydrogen|neon)|claude-sonnet-\d[\d.-]*)$/;

type Catalog = Pick<AgentCatalog, 'models' | 'modelThoughtLevels'>;

export function parseOrchestrator(json: string): OrchestratorConfig {
  let value: any;
  try { value = JSON.parse(json); } catch { /* reported below */ }
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join() !== 'executor,planner' ||
    typeof value.planner !== 'string' || typeof value.executor !== 'string') {
    throw new Error('--orchestrator must be JSON such as {"planner":"Gemini 4 Carbon (Low)","executor":"Gemini 4 Neon (Medium)"}');
  }
  return { planner: value.planner, executor: value.executor };
}

/** The model ID of an exact "<display name> (<effort>)" choice that the catalog offers. */
function modelOf(role: string, choice: string, catalog: Catalog): string {
  const [, name, effort] = /^(.+) \((Low|Medium|High|XHigh)\)$/.exec(choice) ?? [];
  if (!name) throw new Error('Orchestrator ' + role + ' "' + choice + '" must be a model display name and an effort: Low, Medium, High or XHigh');
  const model = catalog.models.find((m) => m.name === name);
  if (!model) throw new Error('Orchestrator ' + role + ' model "' + name + '" is not in the Antigravity catalog');
  if (!catalog.modelThoughtLevels?.[model.value]?.includes(ORCHESTRATOR_EFFORTS[effort])) {
    throw new Error('Orchestrator ' + role + ' model "' + name + '" does not offer effort ' + effort);
  }
  return model.value;
}

/** Throws unless the catalog offers both choices and the planner belongs to this orchestrator model. */
export function validateOrchestrator(config: OrchestratorConfig, model: string | undefined, catalog: Catalog): void {
  const planner = modelOf('planner', config.planner, catalog);
  const executor = modelOf('executor', config.executor, catalog);
  const required = PLANNERS.find(([family]) => family.test(planner))?.[1];
  if (!required) throw new Error('"' + config.planner + '" cannot be an orchestrator planner');
  if (required !== model) throw new Error('Planner "' + config.planner + '" needs the default model ' + required + ', not ' + (model ?? 'none'));
  if (!EXECUTOR.test(executor)) throw new Error('"' + config.executor + '" cannot be an orchestrator executor');
}
