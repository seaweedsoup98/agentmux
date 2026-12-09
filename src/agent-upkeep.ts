/** Keeps registered agents usable across upgrades: catalogs written by an older AgentMux are
 * probed again (without a prompt), and a stored default the agent would reject is repaired. */
import { knowsModelLevels, levelsForModel } from './acp/catalog.js';
import { KIND_LABELS, probeAgentCatalog, type AgentCatalogProbe } from './agent-catalog.js';
import { loadRegistry, updateRegistry, type RegisteredAgent } from './agents.js';
import type { ProviderName } from './types.js';
import { agentmuxCommand } from './install/launch.js';

/** Bumped when a catalog needs data an older probe did not collect.
 * 2: per-model thought levels (modelThoughtLevels). */
export const CATALOG_VERSION = 2;

export function catalogCurrent(agent: Pick<RegisteredAgent, 'catalog' | 'catalogVersion'>): boolean {
  return Boolean(agent.catalog) && (agent.catalogVersion ?? 1) >= CATALOG_VERSION;
}

/** Drop a stored thought level that the default model does not offer. Returns what was changed. */
export function repairDefaults(agent: RegisteredAgent, now = new Date().toISOString()): string | undefined {
  const { model, thoughtLevel } = agent.defaults;
  if (!agent.catalog || !model || !thoughtLevel || !knowsModelLevels(agent.catalog, model)) return undefined;
  const own = levelsForModel(agent.catalog, model);
  if (own.some((l) => l.value === thoughtLevel)) return undefined;
  delete agent.defaults.thoughtLevel;
  const message = KIND_LABELS[agent.kind] + ': the default thought level ' + thoughtLevel + ' was cleared because ' + model +
    (own.length ? ' offers only ' + own.map((l) => l.value).join(', ') : ' has no thought level setting') + '. Set another in the tray or with ' + agentmuxCommand('agents set-default') + '.';
  agent.notice = { at: now, message };
  return message;
}

export interface CatalogRefresh { agent: RegisteredAgent; probe: AgentCatalogProbe; repaired?: string }

/** Probe an agent's catalog again and store it, repairing the defaults it no longer supports. */
export async function refreshAgentCatalog(path: string, kind: ProviderName, timeoutMs = 60_000): Promise<CatalogRefresh | undefined> {
  const entry = (await loadRegistry(path))?.agents[kind];
  if (!entry) return undefined;
  const probe = await probeAgentCatalog(kind, {
    transport: entry.transport, timeoutMs,
    ...(entry.command ? { command: entry.command } : {}), ...(entry.args ? { args: entry.args } : {}),
  });
  return updateRegistry(path, (registry) => {
    const live = registry.agents[kind];
    if (!live) return undefined;
    live.catalog = probe.catalog;
    live.catalogVersion = CATALOG_VERSION;
    if (probe.agentInfo) live.agentInfo = probe.agentInfo;
    const repaired = repairDefaults(live);
    live.updatedAt = new Date().toISOString();
    return { agent: live, probe, ...(repaired ? { repaired } : {}) };
  });
}

/** One upgrade probe per agent and process; concurrent callers wait for it. */
const probes = new Map<string, Promise<string | undefined>>();
/** After a failed upgrade probe, wait this long before another process tries again. */
const RETRY_MS = 60 * 60_000;

/** Probe once per process the catalogs an older AgentMux wrote, so per-model checks have data
 * without a manual refresh. Failures are left for the next process (or a manual refresh). */
export async function ensureCurrentCatalogs(path: string, kinds?: ProviderName[]): Promise<string[]> {
  const registry = await loadRegistry(path).catch(() => undefined);
  if (!registry) return [];
  const stale = Object.values(registry.agents).filter((a): a is RegisteredAgent =>
    Boolean(a) && (!kinds || kinds.includes(a!.kind)) && !catalogCurrent(a!) &&
    !(a!.catalogProbeFailedAt && Date.now() - Date.parse(a!.catalogProbeFailedAt) < RETRY_MS));
  const notices = await Promise.all(stale.map((agent) => {
    const key = path + '\0' + agent.kind;
    let running = probes.get(key);
    if (!running) {
      running = refreshAgentCatalog(path, agent.kind, 30_000).then((done) => done?.repaired, async () => {
        await updateRegistry(path, (reg) => { const live = reg.agents[agent.kind]; if (live) live.catalogProbeFailedAt = new Date().toISOString(); }).catch(() => undefined);
        return undefined;
      });
      probes.set(key, running);
      return running;
    }
    // Another call started this probe: wait for it, but report its notice only once.
    return running.then(() => undefined);
  }));
  return notices.filter((n): n is string => Boolean(n));
}
