/** Is each agent ready to use? Registration, a default model and level that go together, login,
 * and whether its quota is tracked (or the one step that would track it). No model is called. */
import { knowsModelLevels, levelsForModel } from './acp/catalog.js';
import { KIND_LABELS } from './agent-catalog.js';
import { catalogCurrent } from './agent-upkeep.js';
import { loadRegistry, registryPath, type AgentRegistry } from './agents.js';
import { claudeStatuslineState } from './claude-statusline.js';
import { checkProvider, loginHint, type ProviderHealth } from './doctor.js';
import { CLAUDE_MODEL_ID } from './model-policy.js';
import { listProviders } from './providers.js';
import { rememberUsage, usageKey } from './provider-health.js';
import { StateStore } from './state.js';
import { normalizeUsage, readAgyUsage, readCodexUsage, usageStatus, type UsageProbe } from './usage.js';
import { PROVIDERS, type ProviderName, type UsageSnapshot } from './types.js';

export type Check = { ok: boolean; detail: string; step?: string };
export type UsageState = 'tracked' | 'needs_setup' | 'unsupported' | 'unknown';

export interface AgentReadiness {
  kind: ProviderName;
  label: string;
  installed: boolean;
  registered: boolean;
  enabled: boolean;
  defaults: Check & { model?: string; thoughtLevel?: string };
  login: Check & { state: ProviderHealth['auth'] | 'not_installed' };
  usage: { state: UsageState; detail: string; step?: string; observedAt?: string };
  catalog: Check & { source?: string };
  /** Everything needed to spawn it now. Usage is reported but does not block. */
  ready: boolean;
}

export interface ReadinessOptions {
  statePath?: string;
  homeDir?: string;
  kinds?: ProviderName[];
  /** Ask Codex and AGY for their quota (read-only RPC / CLI-handled /usage). */
  probeUsage?: boolean;
  /** For tests. */
  providers?: ProviderHealth[];
}

export async function checkReadiness(options: ReadinessOptions = {}): Promise<AgentReadiness[]> {
  const store = new StateStore(options.statePath ?? process.env.AGENTMUX_STATE_PATH);
  const registry = await loadRegistry(registryPath(store.path)).catch(() => undefined);
  const kinds = options.kinds ?? [...PROVIDERS];
  const providers = options.providers ?? await Promise.all(listProviders().filter((p) => kinds.includes(p.name)).map((p) => checkProvider(p.name, p.command)));
  const state = await store.load().catch(() => undefined);
  return Promise.all(kinds.map(async (kind) => {
    const health = providers.find((p) => p.provider === kind);
    const stored = normalizeUsage(state?.providerUsage?.[usageKey(kind)]);
    const usage = await usageCheck(kind, health, stored, options);
    if (usage.snapshot) await store.transaction((s) => rememberUsage(s, usage.snapshot!)).catch(() => undefined);
    return assemble(kind, registry, health, usage.result);
  }));
}

function assemble(kind: ProviderName, registry: AgentRegistry | undefined, health: ProviderHealth | undefined,
  usage: AgentReadiness['usage']): AgentReadiness {
  const label = KIND_LABELS[kind];
  const agent = registry?.agents[kind];
  const installed = Boolean(health?.installed);
  const broken = installed && (health!.state === 'unhealthy' || health!.installation === 'broken');
  const login: AgentReadiness['login'] = !installed
    ? { ok: false, state: 'not_installed', detail: 'not installed', ...(health?.installHint ? { step: health.installHint } : {}) }
    : broken
      ? { ok: false, state: health!.auth, detail: 'the CLI does not run' + (health!.error ? ': ' + health!.error : ''), ...(health!.installHint ? { step: health!.installHint } : {}) }
    : health!.auth === 'required'
      ? { ok: false, state: 'required', detail: 'login required', step: health!.loginHint ?? loginHint(kind) }
      : health!.auth === 'ready'
        ? { ok: true, state: 'ready', detail: 'signed in' + (health!.authMethod === 'api' ? ' (API key)' : health!.authMethod === 'subscription' ? ' (subscription)' : '') }
        : { ok: true, state: health!.auth, detail: kind === 'antigravity' ? 'not checked (AGY has no free login check; the first run reports it)' : 'could not be checked' };
  if (!agent) {
    return {
      kind, label, installed, registered: false, enabled: false, login, usage,
      defaults: { ok: false, detail: 'not registered', step: 'agentmux agents register ' + kind + ' --model <name>' },
      catalog: { ok: false, detail: 'no catalog' },
      ready: false,
    };
  }
  const { model, thoughtLevel } = agent.defaults;
  const catalog = agent.catalog;
  let defaults: AgentReadiness['defaults'];
  if (!model) defaults = { ok: false, detail: 'no default model', step: 'agentmux agents set-default ' + kind + ' --model <name>' };
  else if (catalog && catalog.models.length && !catalog.models.some((m) => m.value === model) && !(kind === 'claude' && CLAUDE_MODEL_ID.test(model))) {
    defaults = { ok: false, model, detail: model + ' is no longer offered', step: 'agentmux agents set-default ' + kind + ' --model <name>' };
  } else if (thoughtLevel && catalog && knowsModelLevels(catalog, model) && !levelsForModel(catalog, model).some((l) => l.value === thoughtLevel)) {
    defaults = { ok: false, model, thoughtLevel, detail: model + ' does not offer thought level ' + thoughtLevel, step: 'agentmux agents set-default ' + kind + ' --clear-thought' };
  } else {
    defaults = { ok: true, model, ...(thoughtLevel ? { thoughtLevel } : {}), detail: model + (thoughtLevel ? ' / ' + thoughtLevel : ' / model default level') };
  }
  const source = catalog ? (kind === 'claude' ? 'static' : agent.transport) : undefined;
  const catalogCheck: AgentReadiness['catalog'] = !catalog?.models.length
    ? { ok: false, detail: 'no catalog', step: 'agentmux agents refresh ' + kind }
    : kind === 'claude'
      ? { ok: true, source, detail: 'built-in list (may lag new releases; full model ids such as claude-opus-5-5 are accepted)' }
      : catalogCurrent(agent)
        ? { ok: true, source, detail: catalog.models.length + ' models, checked ' + catalog.observedAt.slice(0, 10) }
        : { ok: true, source, detail: 'written by an older AgentMux; probed again on the next spawn', step: 'agentmux agents refresh ' + kind };
  return {
    kind, label, installed, registered: true, enabled: agent.enabled, defaults, login, usage, catalog: catalogCheck,
    ready: installed && !broken && agent.enabled && defaults.ok && catalogCheck.ok && login.state !== 'required',
  };
}

async function usageCheck(kind: ProviderName, health: ProviderHealth | undefined, stored: UsageSnapshot | undefined,
  options: ReadinessOptions): Promise<{ result: AgentReadiness['usage']; snapshot?: UsageSnapshot }> {
  const tracked = (s: UsageSnapshot) => ({ state: 'tracked' as const, observedAt: s.observedAt,
    detail: s.windows.length + ' window' + (s.windows.length === 1 ? '' : 's') + ' (' + s.windows.map((w) => w.pool + ' ' + w.window).join(', ') + ')' });
  if (!health?.installed) return { result: { state: 'unknown', detail: 'not installed' } };
  if (kind === 'claude') {
    if (health.authMethod === 'api') return { result: { state: 'unsupported', detail: 'API-key billing has no plan windows to track' } };
    if (stored && usageStatus(stored) === 'windows') return { result: tracked(stored) };
    const statusline = await claudeStatuslineState(options.homeDir).catch(() => undefined);
    if (statusline?.capturing) return { result: { state: 'tracked', detail: 'statusline feed set up; quota appears after the next Claude Code reply' } };
    return { result: { state: 'needs_setup', detail: 'Claude has no quota API; quota is seen only in a Claude worker run or the statusline feed',
      step: statusline?.command
        ? 'Your statusline already runs a command: also pipe its stdin JSON to `agentmux usage capture-claude --quiet` from that script'
        : 'agentmux usage claude-statusline install' } };
  }
  if (!options.probeUsage || !health.executable || health.auth === 'required') {
    if (stored && usageStatus(stored) === 'windows') return { result: tracked(stored) };
    return { result: { state: 'unknown', detail: health.auth === 'required' ? 'sign in first' : 'not probed yet', step: 'agentmux doctor --usage' } };
  }
  let probe: UsageProbe;
  try { probe = kind === 'codex' ? await readCodexUsage(health.executable, 8_000) : await readAgyUsage(health.executable, 8_000); }
  catch { return { result: { state: 'unknown', detail: 'quota probe failed' } }; }
  const snapshot = probe.snapshot ? normalizeUsage(probe.snapshot) : undefined;
  if (snapshot && usageStatus(snapshot) === 'windows') return { result: tracked(snapshot), snapshot };
  if (snapshot) return { result: { state: 'unknown', detail: 'usage unparsed: the native report has no windows AgentMux can read' }, snapshot };
  const note = probe.note ?? '';
  if (/did not confirm ChatGPT/i.test(note)) return { result: { state: 'unsupported', detail: 'API-key login has no plan rate limits' } };
  if (/slash-command handling could not be verified/i.test(note)) {
    return { result: { state: 'unsupported', detail: 'this AGY CLI cannot run /usage without a model turn', step: 'update the AGY CLI' } };
  }
  return { result: { state: 'unknown', detail: note || 'no quota returned' } };
}

const MARK = (ok: boolean) => (ok ? '✓' : '✗');

/** Human summary, one block per agent, like doctor. */
export function formatReadiness(items: AgentReadiness[]): string {
  const lines: string[] = [];
  for (const r of items) {
    lines.push((r.ready ? '✓ ' : r.installed ? '! ' : '- ') + r.label + (r.ready ? ' ready' : r.installed ? ' needs attention' : ' not installed'));
    if (!r.installed) { if (r.login.step) lines.push('    install: ' + r.login.step); continue; }
    lines.push('    ' + MARK(r.registered && r.enabled) + ' registered' + (r.registered ? (r.enabled ? '' : ' (disabled)') : ': ' + r.defaults.step));
    if (r.registered) lines.push('    ' + MARK(r.defaults.ok) + ' default: ' + r.defaults.detail + (r.defaults.ok || !r.defaults.step ? '' : ' -> ' + r.defaults.step));
    lines.push('    ' + MARK(r.login.ok) + ' login: ' + r.login.detail + (r.login.ok || !r.login.step ? '' : ' -> ' + r.login.step));
    const u = r.usage;
    lines.push('    ' + (u.state === 'tracked' ? '✓' : u.state === 'needs_setup' ? '!' : '-') + ' usage: ' +
      (u.state === 'tracked' ? 'tracked, ' : u.state === 'needs_setup' ? 'needs setup, ' : u.state === 'unsupported' ? 'not available, ' : 'unknown, ') +
      u.detail + (u.step ? ' -> ' + u.step : ''));
    if (r.registered) lines.push('    ' + MARK(r.catalog.ok) + ' catalog: ' + r.catalog.detail + (r.catalog.step && r.catalog.ok ? '' : r.catalog.step ? ' -> ' + r.catalog.step : ''));
  }
  return lines.join('\n');
}
