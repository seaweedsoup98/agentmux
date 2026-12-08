// Model and thought-level selection against the registered agent catalog (spawn and recover handoff).
import { loadRegistry, registryPath, type AgentRegistry } from '../agents.js';
import { ensureCurrentCatalogs, refreshAgentCatalog } from '../agent-upkeep.js';
import { NeedsInputError, resolveSelection } from '../model-policy.js';
import type { AgentSession, ProviderName } from '../types.js';
import type { ManagerContext } from './context.js';
import type { SpawnOptions } from './spawn.js';

/** A cached agent catalog older than this is refreshed once when a model name misses. */
const CATALOG_REFRESH_MS = 10 * 60_000;

async function refreshCatalog(path: string, kind: ProviderName): Promise<AgentRegistry | undefined> {
  if (!(await refreshAgentCatalog(path, kind, 30_000))) return undefined;
  return loadRegistry(path);
}

/** Registered agents resolve models against their catalog (asking back when needed); without a registry v0.2 behaviour applies. */
export async function selectModel(ctx: ManagerContext, options: SpawnOptions): Promise<{ model?: string; effort?: string; transport?: AgentSession['transport'] }> {
  const path = registryPath(ctx.store.path);
  // A catalog written by an older AgentMux lacks per-model data: probe it once (no prompt) first.
  await ensureCurrentCatalogs(path, [options.provider]).catch(() => undefined);
  const registry = await loadRegistry(path);
  if (!registry) return { model: options.model, effort: options.effort };
  const pick = (from: AgentRegistry) => {
    const selected = resolveSelection(from, options.provider, options);
    return { model: selected.model, effort: selected.thoughtLevel, transport: selected.transport };
  };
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
