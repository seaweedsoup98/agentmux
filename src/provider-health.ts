import { checkProvider, loginHint, type ProviderHealth } from './doctor.js';
import { discoverExecutable, profileKey } from './discovery.js';
import { classifyFailure, makeFailure } from './compatibility.js';
import { CLAUDE_USAGE_SETUP, currentUsage, mergeUsageWindow, usageWindowEnded } from './usage.js';
import { transportFor, type AgentRegistry, type AgentTransportKind, type RegisteredAgent } from './agents.js';
import { PROVIDERS, type AgentmuxState, type ProviderBlock, type ProviderFailure, type ProviderName, type UsageSnapshot } from './types.js';

export interface ProviderHealthOptions { refresh?: boolean; details?: boolean; usage?: boolean }
export interface RuntimeProviderHealth extends ProviderHealth {
  profile: string;
  /** The saved login workers use instead of the agent's own (saved-login.ts): the usage is that login's. */
  login?: string;
  blocks: ProviderBlock[];
  usage?: UsageSnapshot;
  usageHint?: string;
  usageFreshness?: 'observed' | 'stale' | 'unknown';
  usageNote?: string;
  /** What the user can do to get quota data, when none is observed. */
  usageSetup?: string;
  /** How the agent's own usage query answered on this refresh (Claude): it works, this CLI version
   * has none, or the login has no plan limits. Absent when it was not asked or did not answer. */
  usageQuery?: 'supported' | 'unsupported' | 'unavailable';
  defaultModel?: string;
  registered?: boolean;
  enabled?: boolean;
  transport?: AgentTransportKind;
  defaultEffort?: string;
  models?: string[];
  effortLevels?: string[];
  modelEffortLevels?: Record<string, string[]>;
}
const HEALTH_TTL = 30_000;
const MISSING_TTL = 5_000;
const key = (provider: ProviderName, profile: string, model?: string) => JSON.stringify([provider,profile,model ?? null]);
export const usageKey = (provider: ProviderName, profile = profileKey(provider)) => key(provider, profile);

export const usageFreshness = (usage: UsageSnapshot | undefined) =>
  !usage ? 'unknown' as const : Date.now()-Date.parse(usage.observedAt)>10*60_000 ? 'stale' as const : 'observed' as const;

/** One instance per execution owner. No polling, no credentials or inference. */
export class ProviderRegistry {
  private readonly cache = new Map<string, { executable?: string; staleOverride?: string; profile: string; expires: number; details: boolean; health: ProviderHealth }>();
  private readonly pending = new Map<string, Promise<ProviderHealth>>();

  invalidate(provider: ProviderName, profile = profileKey(provider)) { this.cache.delete(key(provider, profile)); }

  knownAlternatives(state: AgentmuxState, excluded: ProviderName): ProviderName[] {
    return PROVIDERS.filter(p => {
      const cached = this.cache.get(key(p, profileKey(p)));
      return p !== excluded && cached?.health.auth === 'ready' && cached.health.authMethod === 'subscription' && cached.health.available === true &&
        cached.expires > Date.now() && !activeBlock(state,p,state.providerDefaults?.[p]);
    });
  }

  async inspect(provider: ProviderName, options: ProviderHealthOptions = {}, env = process.env, profile = profileKey(provider, env)): Promise<ProviderHealth> {
    const resolved = await discoverExecutable(provider, env);
    const cacheKey = key(provider, profile);
    const hit = this.cache.get(cacheKey);
    if (!options.refresh && hit && hit.executable === resolved.executable && hit.staleOverride === resolved.staleOverride?.path &&
        hit.profile === profile && hit.expires > Date.now() && (!options.details || hit.details)) return hit.health;
    const pending = this.pending.get(cacheKey);
    if (pending) {
      const value = await pending;
      if (!options.details || value.capabilities) return value;
    }
    const probe = checkProvider(provider, resolved.command, options.details === true, env);
    this.pending.set(cacheKey, probe);
    try {
      const health = await probe;
      this.cache.set(cacheKey, { executable: resolved.executable, staleOverride: resolved.staleOverride?.path, profile, details: options.details === true,
        expires: Date.now() + (health.installation === 'installed' ? HEALTH_TTL : MISSING_TTL), health });
      return health;
    } finally {
      if (this.pending.get(cacheKey) === probe) this.pending.delete(cacheKey);
    }
  }

  /** `native`: the turn runs over the agent's own server (Codex App Server, AGY ACP), so the
   * headless CLI flags below do not apply. */
  async preflight(provider: ProviderName, options: { refresh?: boolean; native?: boolean; env?: NodeJS.ProcessEnv; profile?: string } = {}): Promise<{ health: ProviderHealth; failure?: ProviderFailure }> {
    const health = await this.inspect(provider, { ...(options.refresh ? { refresh: true } : {}), details: true }, options.env, options.profile);
    if (health.installation === 'missing') return { health, failure: makeFailure('PROVIDER_NOT_INSTALLED','preflight','probe', health.error ?? 'CLI not found') };
    if (health.installation === 'broken') {
      const diagnosed = classifyFailure({ provider, exception: health.error, phase: 'preflight' });
      return { health, failure: diagnosed.retryable ? diagnosed : makeFailure('PROVIDER_NOT_EXECUTABLE','preflight','probe',health.error ?? 'CLI version probe failed') };
    }
    if (health.auth === 'required') return { health, failure: { ...makeFailure('AUTH_REQUIRED','preflight','probe','Native login is required'), action: loginHint(provider) } };
    // Help is evidence of advertised flags, not proof that they actually work.
    // Do not reject when help itself is unavailable. Do reject missing required
    // advertised flags instead of silently stripping the sandbox policy.
    const required = provider === 'antigravity' ? ['stdin_prompt','stream_json','sandbox','resume']
      : ['stream_json','sandbox','resume'];
    const absent = options.native ? [] : required.filter(flag => health.capabilities?.[flag] === 'not_advertised');
    if (absent.length) return { health, failure: makeFailure('VERSION_UNSUPPORTED','preflight','probe','Required CLI capabilities not advertised: ' + absent.join(', ')) };
    return { health };
  }

  /** `quota` is StateStore.usage(): the stored quota by profile. */
  async all(
    state: AgentmuxState,
    quota: Record<string, UsageSnapshot>,
    options: ProviderHealthOptions = {},
    agentRegistry?: AgentRegistry,
  ): Promise<RuntimeProviderHealth[]> {
    return Promise.all(PROVIDERS.map(async provider => {
      const health = await this.inspect(provider, options);
      const profile = profileKey(provider);
      const blocks = Object.values(state.providerBlocks ?? {}).filter(b => b.provider === provider && b.profile === profile && Date.parse(b.until) > Date.now());
      const usage = currentUsage(quota[usageKey(provider)]);
      const entry = agentRegistry?.agents[provider];
      const blocked = blocks.some(b => b.failure.scope === 'provider');
      return {
        ...health,
        profile,
        blocks,
        usage,
        usageFreshness: usageFreshness(usage),
        defaultModel: agentRegistry ? entry?.defaults.model : state.providerDefaults?.[provider],
        ...(agentRegistry ? registration(entry) : {}),
        ...(provider === 'claude' && !usage?.windows.length ? { usageSetup: CLAUDE_USAGE_SETUP } : {}),
        availability: blocked ? 'blocked' : health.availability ?? 'unknown',
        // With agents.json only a registered, enabled agent can be spawned; without it every installed CLI can.
        available: health.available && !blocked && (!agentRegistry || Boolean(entry?.enabled)),
        usageHint: provider === 'codex' ? 'Use providers(usage=true) for the native App Server rate limits.'
          : provider === 'claude' ? 'Observed stream events or optional official statusline feed; unavailable usage stays unknown.'
          : 'Use providers(usage=true) for the native /usage report when supported; no percentage is inferred from text.',
      };
    }));
  }
}

/** What agents.json holds for one kind: whether it can be spawned, its defaults, and the models and levels it offers. */
function registration(entry: RegisteredAgent | undefined): Partial<RuntimeProviderHealth> {
  if (!entry) return { registered: false, enabled: false };
  const perModel = entry.catalog?.modelThoughtLevels;
  return {
    registered: true,
    enabled: entry.enabled,
    transport: transportFor(entry.kind),
    defaultEffort: entry.defaults.thoughtLevel,
    models: entry.catalog?.models.map((m) => m.value),
    effortLevels: entry.catalog?.thoughtLevels.map((l) => l.value),
    modelEffortLevels: perModel && Object.keys(perModel).length ? perModel : undefined,
  };
}

export function activeBlock(state: AgentmuxState, provider: ProviderName, model?: string, now = Date.now(), profile = profileKey(provider)): ProviderBlock | undefined {
  for (const k of [key(provider,profile), key(provider,profile,model ?? '@default')]) {
    const block = state.providerBlocks?.[k];
    if (block && Date.parse(block.until) > now) return block;
  }
  return undefined;
}

export function rememberFailure(state: AgentmuxState, provider: ProviderName, model: string | undefined, failure: ProviderFailure, now = Date.now(), profile = profileKey(provider)): void {
  let delay: number;
  switch (failure.code) {
    case 'AUTH_REQUIRED': case 'AUTH_EXPIRED': delay = 60_000; break;
    case 'QUOTA_EXHAUSTED': delay = 5 * 60_000; break;
    case 'RATE_LIMITED': delay = 15_000; break;
    case 'PROVIDER_OVERLOADED': delay = 10_000; break;
    case 'BILLING_ERROR': delay = 60_000; break;
    default: return;
  }
  const hinted = failure.retryAt ? Date.parse(failure.retryAt) : NaN;
  const until = new Date(Number.isFinite(hinted) && hinted > now ? hinted : now + delay).toISOString();
  // When pool membership is unknown, block only this requested model/default.
  const scopeModel = failure.scope === 'model' ? model ?? '@default' : undefined;
  const k = key(provider,profile,scopeModel);
  const blocks = state.providerBlocks ??= {};
  for (const [id,b] of Object.entries(blocks)) if (Date.parse(b.until) <= now) delete blocks[id];
  blocks[k] = { provider, profile, model: scopeModel, observedAt: new Date(now).toISOString(), until, failure };
  // Keep a small bounded observation store.
  const ids = Object.keys(blocks).sort((a,b) => blocks[a].observedAt.localeCompare(blocks[b].observedAt));
  for (const id of ids.slice(0, Math.max(0, ids.length - 64))) delete blocks[id];
}

export function clearAuthBlock(state: AgentmuxState, provider: ProviderName, profile = profileKey(provider)): void {
  const k = key(provider, profile);
  const old = state.providerBlocks?.[k];
  if (old && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(old.failure.code)) delete state.providerBlocks![k];
}
export function blockAsPreflight(block: ProviderBlock): ProviderFailure {
  return { ...block.failure, phase: 'preflight', safeToRetry: true, retryAt: block.until,
    message: 'Provider temporarily blocked: ' + block.failure.code + '. ' + block.failure.message };
}
/** Merge a snapshot into the stored quota (StateStore.updateUsage).
 *
 * `profile` is a config directory, which can be signed in to another account later. `account` is
 * the scope of the login that was confirmed for this observation (nativeDefaultUsageScope). When it
 * is known, the account's own entry is merged and the profile shows that entry, so a switch never
 * carries one account's quota into another's. */
export function rememberUsage(store: Record<string, UsageSnapshot>, snapshot: UsageSnapshot, profile = profileKey(snapshot.provider), account?: string): void {
  const k = usageKey(snapshot.provider, profile);
  // An isolated profile is pinned to one login, so its own scope (id:key) already names the account.
  const scope = account ?? (profile.includes(':') ? profile : undefined);
  if (snapshot.provider !== 'claude') {
    store[k] = { ...snapshot, windows: snapshot.windows.map(w => ({ ...w, observedAt: w.observedAt ?? snapshot.observedAt })).slice(-16) };
    if (account) store[usageKey(snapshot.provider, account)] = store[k];
  } else if (scope) {
    const accountKey = usageKey('claude', scope);
    store[k] = store[accountKey] = mergeClaudeUsage(store[accountKey], snapshot, true);
  } else {
    // Once logins of this profile were identified, its entry may belong to any of them.
    const identified = Object.keys(store).some(id => id.startsWith(JSON.stringify(['claude', profile + ':native:']).slice(0, -2)));
    store[k] = mergeClaudeUsage(identified ? undefined : store[k], snapshot, false);
  }
  const ids = Object.keys(store).sort((a,b) => store[a].observedAt.localeCompare(store[b].observedAt));
  for (const id of ids.slice(0, Math.max(0,ids.length - 24))) delete store[id];
}

/** After a login change the profile's entry still shows the previous account, so it goes until the
 * new login is observed. Each account keeps its own entry. */
export function forgetProfileUsage(store: Record<string, UsageSnapshot>, provider: ProviderName, profile = profileKey(provider)): void {
  delete store[usageKey(provider, profile)];
}

/** Claude reports one window at a time, and its stream events often have no percentage. */
function mergeClaudeUsage(previous: UsageSnapshot | undefined, snapshot: UsageSnapshot, sameAccount: boolean, now = Date.now()): UsageSnapshot {
  const live = (s: UsageSnapshot) => s.windows.map(w => ({ ...w, observedAt: w.observedAt ?? s.observedAt })).filter(w => !usageWindowEnded(w, now));
  const windows = new Map((previous ? live(previous) : []).map(w => [w.pool + ':' + w.window, w]));
  // An idle session's statusline can still report a period that is over; it never replaces a live one.
  for (const w of live(snapshot)) {
    const id = w.pool + ':' + w.window, known = windows.get(id);
    windows.set(id, known && sameAccount ? mergeUsageWindow(known, w) : w);
  }
  const merged = [...windows.values()].slice(-16);
  // A kept percentage keeps its own time, so freshness is the age of what is shown.
  const observedAt = merged.map(w => w.observedAt).sort().at(-1) ?? snapshot.observedAt;
  return { ...snapshot, observedAt, windows: merged };
}
