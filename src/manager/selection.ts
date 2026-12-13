import { AcpSessionPool } from '../acp/pool.js';
import { wslAgyCommand, wslAgyIdentity } from '../agy-wsl.js';
import { accountEnvironment, accountScope } from '../accounts.js';
import { profileKey } from '../discovery.js';
// Model and thought-level selection against the registered agent catalog (spawn and recover handoff).
import { probeAgentCatalog } from '../agent-catalog.js';
import { loadRegistry, registryPath, transportFor, type AgentRegistry } from '../agents.js';
import { ensureCurrentCatalogs, refreshAgentCatalog } from '../agent-upkeep.js';
import { NeedsInputError, resolveSelection } from '../model-policy.js';
import type { AccountProfile, AgentSession, ProviderName } from '../types.js';
import type { ManagerContext } from './context.js';
import type { SpawnOptions } from './spawn.js';

/** A cached agent catalog older than this is refreshed once when a model name misses. */
const CATALOG_REFRESH_MS = 10 * 60_000;

async function refreshCatalog(path: string, kind: ProviderName): Promise<AgentRegistry | undefined> {
  if (!(await refreshAgentCatalog(path, kind, 30_000))) return undefined;
  return loadRegistry(path);
}

/** Live catalogs of agents used without a registry, per process; read again after this long. */
const LIVE_CATALOG_MS = 10 * 60_000;
const liveCatalogs = new Map<string, { at: number; probe: Promise<AgentRegistry['agents'][ProviderName]> }>();

/** Without agents.json every installed agent can be spawned. Codex and AGY run over their own
 * transport, which takes exact model ids, so their names resolve against the live catalog (no
 * prompt is sent), with the default set by `providerDefaults` or else the agent's current model.
 * Claude's CLI resolves names itself. Undefined when the catalog cannot be read: the name then
 * goes to the agent as given. */
async function liveRegistry(ctx: ManagerContext, kind: ProviderName, env = process.env, profile = profileKey(kind, env), account?: AccountProfile): Promise<AgentRegistry | undefined> {
  if (kind === 'claude') return undefined;
  const cacheKey = kind + ':' + profile;
  let cached = liveCatalogs.get(cacheKey);
  if (!cached || Date.now() - cached.at > LIVE_CATALOG_MS) {
    const probe = (async () => {
      if (!account?.wsl) return probeAgentCatalog(kind, { timeoutMs: 30_000, env });
      const identity = await wslAgyIdentity(account.wsl);
      if (identity.state !== 'ready') throw new Error('Sign in to this Antigravity profile before loading its catalog.');
      const invoke = await wslAgyCommand(account.wsl,['acp'],account.wsl.home);
      return AcpSessionPool.probe({...invoke,cwd:process.cwd(),sessionCwd:account.wsl.home,env},18000);
    })().then((result) => {
      const now = new Date().toISOString();
      return { id: kind, kind, enabled: true, defaults: {}, catalog: result.catalog, registeredAt: now, updatedAt: now };
    });
    cached = { at: Date.now(), probe };
    liveCatalogs.set(cacheKey, cached);
    if (liveCatalogs.size > 32) liveCatalogs.delete(liveCatalogs.keys().next().value!);
    probe.catch(() => { if (liveCatalogs.get(cacheKey) === cached) liveCatalogs.delete(cacheKey); });
  }
  const entry = await cached.probe.catch(() => undefined);
  if (!entry?.catalog) return undefined;
  const legacy = (await ctx.store.load()).providerDefaults?.[kind];
  const current = entry.catalog.current;
  const defaults = legacy ? { model: legacy } : { ...(current.model ? { model: current.model } : {}), ...(current.thoughtLevel ? { thoughtLevel: current.thoughtLevel } : {}) };
  return { version: 1, agents: { [kind]: { ...entry, defaults } } };
}

/** Models resolve against the agent's catalog (asking back when needed): the registered one, or
 * without agents.json the live one. Every agent runs over its one transport (agents.ts). */
export async function selectModel(ctx: ManagerContext, options: SpawnOptions, account?: AccountProfile): Promise<{ model?: string; effort?: string; transport: AgentSession['transport'] }> {
  const transport = transportFor(options.provider);
  const path = registryPath(ctx.store.path);
  if (account?.kind === 'isolated') {
    const registry = await loadRegistry(path);
    const entry = registry?.agents[options.provider];
    if (registry && !entry?.enabled) resolveSelection(registry, options.provider, options);
    const env = await accountEnvironment(ctx.store, account);
    const live = await liveRegistry(ctx, options.provider, env, accountScope(account, env),account);
    const observed = live?.agents[options.provider];
    if (observed && live && entry) live.agents[options.provider] = { ...observed, defaults: entry.defaults };
    if (live || (options.provider === 'claude' && registry)) {
      const selected = resolveSelection((live ?? registry)!, options.provider, options);
      return { model: selected.model, effort: selected.thoughtLevel, transport };
    }
    return { model: options.model ?? entry?.defaults.model, effort: options.effort ?? entry?.defaults.thoughtLevel, transport };
  }
  // A catalog written by an older AgentMux lacks per-model data: probe it once (no prompt) first.
  await ensureCurrentCatalogs(path, [options.provider]).catch(() => undefined);
  const registry = await loadRegistry(path);
  const pick = (from: AgentRegistry) => {
    const selected = resolveSelection(from, options.provider, options);
    return { model: selected.model, effort: selected.thoughtLevel, transport };
  };
  if (!registry) {
    const live = await liveRegistry(ctx, options.provider);
    return live ? pick(live) : { model: options.model, effort: options.effort, transport };
  }
  try {
    return pick(registry);
  } catch (error) {
    // A name missing from a cached catalog may be a model released since: refresh the catalog once
    // (at most every few minutes) before asking the user.
    const entry = registry.agents[options.provider];
    const stale = !entry?.catalog || Date.now() - Date.parse(entry.catalog.observedAt) > CATALOG_REFRESH_MS;
    if (!(error instanceof NeedsInputError) || !entry || !stale ||
      !error.items.some((item) => ['model_unknown', 'thought_level_unknown', 'catalog_unavailable'].includes(item.reason))) throw error;
    const fresh = await refreshCatalog(path, options.provider).catch(() => undefined);
    if (!fresh) throw error;
    return pick(fresh);
  }
}
