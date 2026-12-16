/** Names a person reads for quota windows and pools, instead of the ids the agents report
 * ("primary", "seven_day", "claude-gpt"). The tray shows these; the ids stay in the data. */
import type { OrchestratorConfig } from './orchestrator.js';
import type { ProviderName } from './types.js';

const WINDOW_NAMES: Record<string, string> = {
  five_hour: '5h', seven_day: 'Week', weekly: 'Week', daily: 'Day', monthly: 'Month', spend_limit: 'Spend',
};

/** "5h", "Week", "Day", "Month", or the length itself ("3h", "2d") when it has no common name. */
export function windowLabel(window: string, durationMinutes?: number | null): string {
  if (durationMinutes) {
    const m = Math.round(durationMinutes);
    if (m === 300) return '5h';
    if (m === 1440) return 'Day';
    if (m === 10080) return 'Week';
    if (m >= 28 * 1440) return 'Month';
  }
  const named = WINDOW_NAMES[window];
  if (named) return named;
  // Claude's weekly limit of one model (seven_day_opus).
  const scoped = /^seven_day_([a-z0-9_]+)$/.exec(window);
  if (scoped) return 'Week · ' + scoped[1].replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  if (durationMinutes) {
    const m = Math.round(durationMinutes);
    if (m >= 1440 && m % 1440 === 0) return m / 1440 + 'd';
    if (m >= 60 && m % 60 === 0) return m / 60 + 'h';
    return m + 'm';
  }
  return window;
}

const POOL_NAMES: Record<string, string> = { gemini: 'Gemini', 'claude-gpt': 'Claude/GPT' };

/** The pools that new jobs with the agent's defaults draw on, or null when that is not known: an agent with
 * one pool, no default, or a model AgentMux cannot place. Antigravity counts Gemini models apart from
 * Claude and GPT ones; an Orchestrator draws on the pools of its planner and executor. */
export function defaultPools(provider: ProviderName, defaults: { model?: string; orchestrator?: OrchestratorConfig } | undefined): string[] | null {
  if (provider !== 'antigravity' || !defaults?.model) return null;
  const roles = defaults.orchestrator ? [defaults.orchestrator.planner, defaults.orchestrator.executor].filter(Boolean) : [];
  const models = /orchestrator/i.test(defaults.model) && roles.length ? roles : [defaults.model];
  const pools = models.map((m) => /gemini/i.test(m) ? 'gemini' : /claude|gpt/i.test(m) ? 'claude-gpt' : null);
  return pools.every((p) => p !== null) ? [...new Set(pools as string[])] : null;
}

/** The pool's name when an agent has more than one (Antigravity: Gemini, Claude/GPT); null for the
 * agent's own single pool. */
export function poolLabel(provider: ProviderName, pool: string | null | undefined): string | null {
  if (!pool || pool === provider) return null;
  return POOL_NAMES[pool] ?? pool.charAt(0).toUpperCase() + pool.slice(1);
}
