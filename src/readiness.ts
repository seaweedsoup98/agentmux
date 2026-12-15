/** Is each agent ready to use? Registration, a default model and level that go together, login,
 * and whether its quota is tracked (or the one step that would track it). No model is called. */
import { knowsModelLevels, levelsForModel } from './acp/catalog.js';
import { DEFAULT_ACCOUNT, nativeDefaultUsageScope, selectAccount } from './accounts.js';
import { KIND_LABELS } from './agent-catalog.js';
import { catalogCurrent } from './agent-upkeep.js';
import { loadRegistry, registryPath, transportFor, type AgentRegistry } from './agents.js';
import { claudeStatuslineState } from './claude-statusline.js';
import { checkProvider, isBrokenProvider, loginHint, type CheckState, type ProviderHealth } from './doctor.js';
import { CLAUDE_MODEL_ID } from './model-policy.js';
import { listProviders } from './providers.js';
import { rememberUsage, usageKey } from './provider-health.js';
import { StateStore } from './state.js';
import { claudeUsageSetup, formatUsageWindowLabel, normalizeUsage, readAgyUsage, readClaudeUsage, readCodexUsage, usageStatus, type UsageProbe } from './usage.js';
import { PROVIDERS, type ProviderName, type UsageSnapshot } from './types.js';
import { agentmuxCommand } from './install/launch.js';

export type { CheckState };

export const CHECK_MARKS: Record<CheckState, string> = {
  ok: '✓',
  unknown: '?',
  problem: '✗',
  na: '-',
};

export function checkMark(state: CheckState): string {
  return CHECK_MARKS[state];
}

export function formatAge(iso: string | undefined, nowMs = Date.now()): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 45) return 'just now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return mins + ' min ago';
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  const days = Math.round(hours / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}

export type Check = { ok: boolean; state: CheckState; detail: string; step?: string };
export type UsageState = 'tracked' | 'needs_setup' | 'unsupported' | 'unknown';

export interface ReadinessCheck {
  name: 'registration' | 'defaults' | 'login' | 'usage' | 'catalog';
  state: CheckState;
  detail: string;
  step?: string;
  checkedAt?: string;
}

export interface AgentReadiness {
  kind: ProviderName;
  label: string;
  installed: boolean;
  broken?: boolean;
  registered: boolean;
  enabled: boolean;
  state: CheckState;
  defaults: Check & { model?: string; thoughtLevel?: string };
  /** `state` keeps the legacy AuthState | 'not_installed' value; `checkState` is the four-state result. */
  login: { ok: boolean; state: ProviderHealth['auth'] | 'not_installed'; checkState: CheckState; detail: string; step?: string; checkedAt?: string };
  /** `state` keeps the legacy UsageState value; `checkState` is the four-state result. */
  usage: { state: UsageState; checkState: CheckState; detail: string; step?: string; observedAt?: string };
  catalog: Check & { source?: string; observedAt?: string };
  checks: ReadinessCheck[];
  /** Everything needed to spawn it now. Usage is reported but does not block. */
  ready: boolean;
}

export interface ReadinessOptions {
  statePath?: string;
  homeDir?: string;
  kinds?: ProviderName[];
  /** Ask the agents for their quota (Codex: read-only RPC, Claude: its usage query, AGY: CLI-handled /usage). */
  probeUsage?: boolean;
  /** For tests. */
  providers?: ProviderHealth[];
  /** Override current timestamp (ms) for deterministic age formatting in tests. */
  now?: number;
}

export async function checkReadiness(options: ReadinessOptions = {}): Promise<AgentReadiness[]> {
  const store = new StateStore(options.statePath ?? process.env.AGENTMUX_STATE_PATH);
  const registry = await loadRegistry(registryPath(store.path)).catch(() => undefined);
  const kinds = options.kinds ?? [...PROVIDERS];
  const providers = options.providers ?? await Promise.all(listProviders().filter((p) => kinds.includes(p.name)).map((p) => checkProvider(p.name, p.command)));
  const quota = await store.usage();
  const nowMs = options.now ?? Date.now();
  return Promise.all(kinds.map(async (kind) => {
    const health = providers.find((p) => p.provider === kind);
    const stored = normalizeUsage(quota[usageKey(kind)]);
    const usage = await usageCheck(kind, health, stored, options);
    if (usage.snapshot) {
      // A Claude limit belongs to the login it was read for.
      const account = kind === 'claude' && health?.executable
        ? (await nativeDefaultUsageScope(store, selectAccount(await store.load(), 'claude', DEFAULT_ACCOUNT), health.executable, process.env).catch(() => undefined))?.scope : undefined;
      await store.updateUsage((u) => rememberUsage(u, usage.snapshot!, undefined, account)).catch(() => undefined);
    }
    return assemble(kind, registry, health, usage.result, nowMs);
  }));
}

function assemble(
  kind: ProviderName,
  registry: AgentRegistry | undefined,
  health: ProviderHealth | undefined,
  usage: AgentReadiness['usage'],
  nowMs: number,
): AgentReadiness {
  const label = KIND_LABELS[kind];
  const agent = registry?.agents[kind];
  const broken = isBrokenProvider(health);
  const installed = Boolean(health?.installed) && !broken;
  const brokenDetail = health?.error && /^installed but fails to start/i.test(health.error)
    ? health.error
    : 'the CLI does not run' + (health?.error ? ': ' + health.error : '');
  const missingLoginState: CheckState = agent && agent.enabled ? 'problem' : 'na';
  const login: AgentReadiness['login'] = broken
    ? {
        ok: false,
        state: health!.auth,
        checkState: 'problem',
        detail: brokenDetail,
        ...(health!.installHint ? { step: health!.installHint } : {}),
        ...(health!.checkedAt ? { checkedAt: health!.checkedAt } : {}),
      }
    : !installed
      ? {
          ok: false,
          state: 'not_installed',
          checkState: missingLoginState,
          detail: 'not installed',
          ...(health?.installHint ? { step: health.installHint } : {}),
          ...(health?.checkedAt ? { checkedAt: health.checkedAt } : {}),
        }
      : health!.auth === 'required'
        ? {
            ok: false,
            state: 'required',
            checkState: 'problem',
            detail: 'login required',
            step: health!.loginHint ?? loginHint(kind),
            ...(health!.checkedAt ? { checkedAt: health!.checkedAt } : {}),
          }
        : health!.auth === 'ready'
          ? {
              ok: true,
              state: 'ready',
              checkState: 'ok',
              detail: 'signed in' + (health!.authMethod === 'api' ? ' (API key)' : health!.authMethod === 'subscription' ? ' (subscription)' : ''),
              ...(health!.checkedAt ? { checkedAt: health!.checkedAt } : {}),
            }
          : {
              ok: false,
              state: health!.auth,
              checkState: 'unknown',
              detail: kind === 'antigravity'
                ? 'not checked (AGY has no free login check; the first run reports it)'
                : health!.error
                  ? 'could not be checked: ' + health!.error
                  : 'could not be checked',
              ...(health!.checkedAt ? { checkedAt: health!.checkedAt } : {}),
            };

  if (!agent) {
    const defaults: AgentReadiness['defaults'] = {
      ok: false,
      state: 'na',
      detail: 'not registered',
      step: agentmuxCommand('agents register ' + kind + ' --model <name>'),
    };
    const catalog: AgentReadiness['catalog'] = { ok: false, state: 'na', detail: 'no catalog' };
    const checks: ReadinessCheck[] = [
      { name: 'registration', state: 'na', detail: 'not registered', step: defaults.step },
      { name: 'defaults', state: defaults.state, detail: defaults.detail, step: defaults.step },
      {
        name: 'login',
        state: login.checkState,
        detail: login.detail,
        ...(login.step ? { step: login.step } : {}),
        ...(login.checkedAt ? { checkedAt: login.checkedAt } : {}),
      },
      {
        name: 'usage',
        state: usage.checkState,
        detail: usage.detail,
        ...(usage.step ? { step: usage.step } : {}),
        ...(usage.observedAt ? { checkedAt: usage.observedAt } : {}),
      },
      { name: 'catalog', state: catalog.state, detail: catalog.detail },
    ];
    const state: CheckState = broken || login.checkState === 'problem' ? 'problem' : 'na';
    return {
      kind,
      label,
      installed,
      ...(broken ? { broken: true } : {}),
      registered: false,
      enabled: false,
      state,
      defaults,
      login,
      usage,
      catalog,
      checks,
      ready: false,
    };
  }

  const { model, thoughtLevel } = agent.defaults;
  const catalog = agent.catalog;
  let defaults: AgentReadiness['defaults'];
  if (!model) {
    defaults = { ok: false, state: 'problem', detail: 'no default model', step: agentmuxCommand('agents set-default ' + kind + ' --model <name>') };
  } else if (catalog && catalog.models.length && !catalog.models.some((m) => m.value === model) && !(kind === 'claude' && CLAUDE_MODEL_ID.test(model))) {
    defaults = { ok: false, state: 'problem', model, detail: model + ' is no longer offered', step: agentmuxCommand('agents set-default ' + kind + ' --model <name>') };
  } else if (thoughtLevel && catalog && knowsModelLevels(catalog, model) && !levelsForModel(catalog, model).some((l) => l.value === thoughtLevel)) {
    defaults = { ok: false, state: 'problem', model, thoughtLevel, detail: model + ' does not offer thought level ' + thoughtLevel, step: agentmuxCommand('agents set-default ' + kind + ' --clear-thought') };
  } else {
    defaults = { ok: true, state: 'ok', model, ...(thoughtLevel ? { thoughtLevel } : {}), detail: model + (thoughtLevel ? ' / ' + thoughtLevel : ' / model default level') };
  }

  const source = catalog ? (kind === 'claude' ? 'static' : transportFor(kind)) : undefined;
  const catalogAge = catalog?.observedAt ? formatAge(catalog.observedAt, nowMs) : undefined;
  const catalogCheck: AgentReadiness['catalog'] = !catalog?.models.length
    ? { ok: false, state: 'problem', detail: 'no catalog', step: agentmuxCommand('agents refresh ' + kind) }
    : kind === 'claude'
      ? {
          ok: true,
          state: 'ok',
          source,
          ...(catalog.observedAt ? { observedAt: catalog.observedAt } : {}),
          detail: 'built-in list (may lag new releases; full model ids such as claude-opus-5-5 are accepted)',
        }
      : catalogCurrent(agent)
        ? {
            ok: true,
            state: 'ok',
            source,
            ...(catalog.observedAt ? { observedAt: catalog.observedAt } : {}),
            detail: catalog.models.length + ' models (' + (catalogAge ? 'checked ' + catalogAge : catalog.observedAt ? 'checked ' + catalog.observedAt.slice(0, 10) : 'checked') + ')',
          }
        : {
            ok: true,
            state: 'unknown',
            source,
            ...(catalog.observedAt ? { observedAt: catalog.observedAt } : {}),
            detail: 'written by an older AgentMux; probed again on the next spawn',
            step: agentmuxCommand('agents refresh ' + kind),
          };

  const ready = installed && !broken && agent.enabled && defaults.ok && catalogCheck.ok && login.state !== 'required';

  let checks: ReadinessCheck[];
  let state: CheckState;
  if (broken) {
    state = 'problem';
    checks = [
      { name: 'registration', state: agent.enabled ? 'ok' : 'na', detail: agent.enabled ? 'registered' : 'registered (disabled)' },
      { name: 'defaults', state: defaults.state, detail: defaults.detail, ...(defaults.step ? { step: defaults.step } : {}) },
      { name: 'login', state: 'problem', detail: login.detail, ...(login.step ? { step: login.step } : {}), ...(login.checkedAt ? { checkedAt: login.checkedAt } : {}) },
      { name: 'usage', state: usage.checkState, detail: usage.detail, ...(usage.step ? { step: usage.step } : {}), ...(usage.observedAt ? { checkedAt: usage.observedAt } : {}) },
      { name: 'catalog', state: catalogCheck.state, detail: catalogCheck.detail, ...(catalogCheck.step ? { step: catalogCheck.step } : {}), ...(catalogCheck.observedAt ? { checkedAt: catalogCheck.observedAt } : {}) },
    ];
  } else if (!agent.enabled) {
    state = 'na';
    checks = [
      { name: 'registration', state: 'na', detail: 'disabled' },
      { name: 'defaults', state: 'na', detail: defaults.detail },
      { name: 'login', state: 'na', detail: login.detail, ...(login.checkedAt ? { checkedAt: login.checkedAt } : {}) },
      { name: 'usage', state: 'na', detail: usage.detail, ...(usage.observedAt ? { checkedAt: usage.observedAt } : {}) },
      { name: 'catalog', state: 'na', detail: catalogCheck.detail, ...(catalogCheck.observedAt ? { checkedAt: catalogCheck.observedAt } : {}) },
    ];
  } else if (!installed) {
    state = 'problem';
    checks = [
      { name: 'registration', state: 'ok', detail: 'registered' },
      { name: 'defaults', state: 'na', detail: defaults.detail },
      { name: 'login', state: 'problem', detail: login.detail, ...(login.step ? { step: login.step } : {}), ...(login.checkedAt ? { checkedAt: login.checkedAt } : {}) },
      { name: 'usage', state: 'na', detail: usage.detail },
      { name: 'catalog', state: 'na', detail: catalogCheck.detail },
    ];
  } else {
    checks = [
      { name: 'registration', state: 'ok', detail: 'registered' },
      { name: 'defaults', state: defaults.state, detail: defaults.detail, ...(defaults.step ? { step: defaults.step } : {}) },
      { name: 'login', state: login.checkState, detail: login.detail, ...(login.step ? { step: login.step } : {}), ...(login.checkedAt ? { checkedAt: login.checkedAt } : {}) },
      { name: 'usage', state: usage.checkState, detail: usage.detail, ...(usage.step ? { step: usage.step } : {}), ...(usage.observedAt ? { checkedAt: usage.observedAt } : {}) },
      { name: 'catalog', state: catalogCheck.state, detail: catalogCheck.detail, ...(catalogCheck.step ? { step: catalogCheck.step } : {}), ...(catalogCheck.observedAt ? { checkedAt: catalogCheck.observedAt } : {}) },
    ];
    if ([defaults.state, login.checkState, catalogCheck.state].includes('problem')) state = 'problem';
    else if ([defaults.state, login.checkState, catalogCheck.state, usage.checkState].includes('unknown')) state = 'unknown';
    else state = 'ok';
  }

  return {
    kind,
    label,
    installed,
    ...(broken ? { broken: true } : {}),
    registered: true,
    enabled: agent.enabled,
    state,
    defaults,
    login,
    usage,
    catalog: catalogCheck,
    checks,
    ready,
  };
}

async function usageCheck(
  kind: ProviderName,
  health: ProviderHealth | undefined,
  stored: UsageSnapshot | undefined,
  options: ReadinessOptions,
): Promise<{ result: AgentReadiness['usage']; snapshot?: UsageSnapshot }> {
  const tracked = (s: UsageSnapshot): AgentReadiness['usage'] => ({
    state: 'tracked',
    checkState: 'ok',
    observedAt: s.observedAt,
    detail:
      s.windows.length +
      ' window' +
      (s.windows.length === 1 ? '' : 's') +
      ' (' +
      s.windows.map((w) => formatUsageWindowLabel(w, kind)).join(', ') +
      ')',
  });
  if (isBrokenProvider(health)) return { result: { state: 'unknown', checkState: 'na', detail: 'CLI does not run' } };
  if (!health?.installed) return { result: { state: 'unknown', checkState: 'na', detail: 'not installed' } };
  if (kind === 'claude') {
    if (health.authMethod === 'api') {
      return { result: { state: 'unsupported', checkState: 'na', detail: 'API-key billing has no plan windows to track' } };
    }
    // As for Codex and AGY, a probe asks again; what is stored answers when it cannot.
    if (options.probeUsage && health.executable && health.auth !== 'required') {
      const probe = await readClaudeUsage(health.executable, 8_000).catch((): UsageProbe => ({}));
      if (probe.snapshot) return { result: tracked(probe.snapshot), snapshot: probe.snapshot };
      if (probe.query === 'unavailable') return { result: { state: 'unsupported', checkState: 'na', detail: probe.note ?? 'no plan windows to track' } };
      // A query that failed this time says nothing about the statusline.
      if (probe.query !== 'unsupported') {
        if (stored && usageStatus(stored) === 'windows') return { result: tracked(stored) };
        return { result: { state: 'unknown', checkState: 'unknown', detail: probe.note ?? 'quota probe failed', step: agentmuxCommand('doctor --usage') } };
      }
    }
    if (stored && usageStatus(stored) === 'windows') return { result: tracked(stored) };
    // Without Claude Code's own query, the statusline is what can feed AgentMux.
    const statusline = await claudeStatuslineState(options.homeDir).catch(() => undefined);
    if (statusline?.capturing) {
      return {
        result: {
          state: 'tracked',
          checkState: 'ok',
          detail: 'statusline feed set up; quota appears after the next Claude Code reply',
        },
      };
    }
    return {
      result: {
        state: 'needs_setup',
        checkState: 'na',
        detail: claudeUsageSetup({ hasCustomStatusline: Boolean(statusline?.command) }),
        step: statusline?.command
          ? 'pipe stdin JSON to `' + agentmuxCommand('usage capture-claude --quiet') + '` from your statusline script'
          : agentmuxCommand('usage claude-statusline install'),
      },
    };
  }
  if (!options.probeUsage || !health.executable || health.auth === 'required') {
    if (stored && usageStatus(stored) === 'windows') return { result: tracked(stored) };
    if (health.auth === 'required') return { result: { state: 'unknown', checkState: 'na', detail: 'sign in first' } };
    return {
      result: {
        state: 'unknown',
        checkState: 'unknown',
        detail: 'not probed yet',
        step: agentmuxCommand('doctor --usage'),
      },
    };
  }
  let probe: UsageProbe;
  try {
    probe = kind === 'codex' ? await readCodexUsage(health.executable, 8_000) : await readAgyUsage(health.executable, 8_000);
  } catch (error) {
    const reason = error instanceof Error && error.message ? ': ' + error.message : '';
    return { result: { state: 'unknown', checkState: 'unknown', detail: 'quota probe failed' + reason } };
  }
  const snapshot = probe.snapshot ? normalizeUsage(probe.snapshot) : undefined;
  if (snapshot && usageStatus(snapshot) === 'windows') return { result: tracked(snapshot), snapshot };
  if (snapshot) {
    return {
      result: {
        state: 'unknown',
        checkState: 'unknown',
        detail: 'usage unparsed: the native report has no windows AgentMux can read',
      },
      snapshot,
    };
  }
  const note = probe.note ?? '';
  if (/did not confirm ChatGPT/i.test(note)) {
    return { result: { state: 'unsupported', checkState: 'na', detail: 'API-key login has no plan rate limits' } };
  }
  if (/slash-command handling could not be verified/i.test(note)) {
    return {
      result: {
        state: 'unsupported',
        checkState: 'na',
        detail: 'this AGY CLI cannot run /usage without a model turn',
        step: 'update the AGY CLI',
      },
    };
  }
  return { result: { state: 'unknown', checkState: 'unknown', detail: note || 'no quota returned' } };
}

function formatUsageLine(u: AgentReadiness['usage'], nowMs: number): string {
  const age = u.observedAt ? formatAge(u.observedAt, nowMs) : undefined;
  const status = u.state === 'tracked'
    ? 'tracked' + (age ? ' (checked ' + age + ')' : '')
    : u.state === 'needs_setup'
      ? 'optional'
      : u.state === 'unsupported'
        ? 'not available'
        : u.checkState === 'na'
          ? 'not checked'
          : 'unknown';
  const step = u.step && !u.detail.includes(u.step) ? ' -> ' + u.step : '';
  return '    ' + checkMark(u.checkState) + ' usage: ' + status + ', ' + u.detail + step;
}

/** Human summary, one block per agent, like doctor. */
export function formatReadiness(items: AgentReadiness[], nowMs = Date.now()): string {
  const lines: string[] = [];
  for (const r of items) {
    if (r.broken) {
      lines.push('✗ ' + r.label + ' ' + r.login.detail);
      if (r.login.step) lines.push('    install: ' + r.login.step);
      continue;
    }
    if (!r.installed) {
      const suffix = r.registered && r.enabled
        ? ' not installed (registered)'
        : r.registered
          ? ' not installed (disabled)'
          : ' not installed';
      lines.push(checkMark(r.state) + ' ' + r.label + suffix);
      if (r.login.step) lines.push('    install: ' + r.login.step);
      continue;
    }
    if (r.registered && !r.enabled) {
      lines.push('- ' + r.label + ' disabled');
      lines.push('    - registered (disabled)');
      continue;
    }
    if (!r.registered) {
      lines.push(checkMark(r.state) + ' ' + r.label + (r.state === 'problem' ? ' needs attention' : ' not registered'));
      lines.push('    - registered: not registered -> ' + r.defaults.step);
      lines.push(
        '    ' +
          checkMark(r.login.checkState) +
          ' login: ' +
          r.login.detail +
          (r.login.checkState !== 'ok' && r.login.step ? ' -> ' + r.login.step : ''),
      );
      lines.push(formatUsageLine(r.usage, nowMs));
      continue;
    }
    lines.push(checkMark(r.state) + ' ' + r.label + (r.ready ? ' ready' : ' needs attention'));
    lines.push('    ✓ registered');
    lines.push(
      '    ' +
        checkMark(r.defaults.state) +
        ' default: ' +
        r.defaults.detail +
        (r.defaults.state !== 'ok' && r.defaults.step ? ' -> ' + r.defaults.step : ''),
    );
    lines.push(
      '    ' +
        checkMark(r.login.checkState) +
        ' login: ' +
        r.login.detail +
        (r.login.checkState !== 'ok' && r.login.step ? ' -> ' + r.login.step : ''),
    );
    lines.push(formatUsageLine(r.usage, nowMs));
    const catStep = r.catalog.step && r.catalog.state !== 'ok' ? ' -> ' + r.catalog.step : '';
    lines.push('    ' + checkMark(r.catalog.state) + ' catalog: ' + r.catalog.detail + catStep);
  }
  return lines.join('\n');
}
