/** Is a newer version of an agent's own CLI published? People who use AgentMux rarely run these
 * CLIs themselves, so nothing else tells them (Codex sat 22 releases behind and hid new models).
 * Codex and Claude Code are npm packages: `npm view <package> dist-tags` answers for every way
 * they are installed. Antigravity publishes no version to ask about: it is updated only on request.
 * The answers are kept in <AGENTMUX_HOME>/agent-update-check.json for 6 hours, and the tray
 * snapshot only reads them, starting a check in a process of its own when they are stale, like
 * AgentMux's own check (src/install/update.ts). */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstLine, runCommand } from './command.js';
import { discoverCommand } from './discovery.js';
import { parseJsonObject, readText, writeOwnedFile } from './install/files.js';
import { isNewer, UPDATE_CHECK_TTL_MS } from './install/update.js';
import { versionNumber } from './native-version.js';
import { agentmuxHome } from './state.js';
import { PROVIDERS, type ProviderName } from './types.js';

export const AGENT_UPDATE_CHECK_FILE = 'agent-update-check.json';
const NPM_VIEW_TIMEOUT_MS = 30_000;

/** The npm package each checkable agent CLI is published as. */
export const AGENT_PACKAGES: Partial<Record<ProviderName, string>> = { codex: '@openai/codex', claude: '@anthropic-ai/claude-code' };

/** Each CLI updates itself, whichever way it was installed: `codex update`, `claude update`, `agy update`. */
export const AGENT_UPDATE_ARGS: readonly string[] = ['update'];

interface PackageAnswer { tags?: Record<string, string>; error?: string }
export interface AgentUpdateCache { checkedAt: string; startedAt?: string; agents: Partial<Record<ProviderName, PackageAnswer>> }

export interface AgentUpdateStatus {
  provider: ProviderName;
  /** The installed version number, or null when the CLI is missing or does not say. */
  current: string | null;
  /** The newest published version on the channel this CLI follows, or null when unknown. */
  latest: string | null;
  /** A newer stable x.y.z is published. */
  available: boolean;
  /** False for an agent that publishes no version to compare with (Antigravity). */
  checkable: boolean;
  checkedAt: string | null;
  error?: string;
}

export function agentUpdateCheckPath(): string { return join(agentmuxHome(), AGENT_UPDATE_CHECK_FILE); }

export async function readAgentUpdateCache(): Promise<AgentUpdateCache | undefined> {
  try {
    const value = parseJsonObject(await readText(agentUpdateCheckPath()), AGENT_UPDATE_CHECK_FILE);
    return value && typeof value.checkedAt === 'string' && value.agents && typeof value.agents === 'object' ? value as AgentUpdateCache : undefined;
  } catch { return undefined; }
}

async function writeAgentUpdateCache(cache: AgentUpdateCache): Promise<boolean> {
  return writeOwnedFile(agentUpdateCheckPath(), JSON.stringify(cache, null, 2) + '\n').then(() => true, () => false);
}

function age(iso: string | undefined, now: number): number {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) && at <= now ? now - at : Infinity;
}

/** Ask npm for a package's dist-tags. Never throws: a failure is the answer's error. */
export async function fetchDistTags(packageName: string): Promise<PackageAnswer> {
  // npm from PATH only: a bare name would also be looked up in the current folder (a repository).
  const npm = await discoverCommand('npm');
  if (!npm) return { error: 'npm view ' + packageName + ' dist-tags failed: npm was not found on PATH' };
  // --prefer-online: npm's own cache can hold the tags from before a release.
  const result = await runCommand(npm, ['view', packageName, 'dist-tags', '--json', '--prefer-online'], { timeoutMs: NPM_VIEW_TIMEOUT_MS });
  if (result.exitCode === 0) {
    try {
      const parsed = JSON.parse(result.stdout) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const tags = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        if (Object.keys(tags).length) return { tags };
      }
    } catch { /* reported below */ }
  }
  const why = result.timedOut ? 'no answer in ' + NPM_VIEW_TIMEOUT_MS / 1000 + 's'
    : result.error ?? firstLine(result.stderr) ?? (result.exitCode === 0 ? 'unexpected answer ' + JSON.stringify(result.stdout.slice(0, 80)) : 'exit code ' + result.exitCode);
  return { error: 'npm view ' + packageName + ' dist-tags failed: ' + why };
}

/** The cached answers while they are under 6 hours old; otherwise (or with refresh) npm is asked. */
export async function checkAgentUpdates(options: { refresh?: boolean; fetch?: (packageName: string) => Promise<PackageAnswer> } = {}): Promise<AgentUpdateCache & { cached: boolean }> {
  const cached = options.refresh ? undefined : await readAgentUpdateCache();
  const complete = cached && Object.keys(AGENT_PACKAGES).every((kind) => cached.agents[kind as ProviderName]?.tags);
  if (cached && complete && age(cached.checkedAt, Date.now()) < UPDATE_CHECK_TTL_MS) return { ...cached, cached: true };
  const fetch = options.fetch ?? fetchDistTags;
  const entries = await Promise.all(Object.entries(AGENT_PACKAGES).map(async ([kind, name]) => [kind, await fetch(name!)] as const));
  const fresh: AgentUpdateCache = { checkedAt: new Date().toISOString(), agents: Object.fromEntries(entries) };
  await writeAgentUpdateCache(fresh);
  return { ...fresh, cached: false };
}

/** The dist-tag a Claude Code install follows: its autoUpdatesChannel setting ("latest" unless "stable"). */
export async function claudeChannel(env: NodeJS.ProcessEnv = process.env): Promise<'latest' | 'stable'> {
  const dir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  try {
    const settings = JSON.parse((await readText(join(dir, 'settings.json'))) ?? '{}') as { autoUpdatesChannel?: unknown };
    return settings.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
  } catch { return 'latest'; }
}

/** One agent's update status from its installed version line ("codex-cli 0.177.0") and the cache. */
export function agentUpdateStatus(kind: ProviderName, installed: string | null | undefined, cache: AgentUpdateCache | undefined,
  channel: string = 'latest'): AgentUpdateStatus {
  const current = versionNumber(installed) ?? null;
  const checkable = Boolean(AGENT_PACKAGES[kind]);
  const answer = cache?.agents[kind];
  const base = { provider: kind, current, checkable, checkedAt: checkable && cache?.checkedAt ? cache.checkedAt : null };
  if (!checkable || !answer) return { ...base, latest: null, available: false };
  if (answer.error || !answer.tags) return { ...base, latest: null, available: false, error: answer.error ?? 'no versions in the answer' };
  const latest = answer.tags[channel] ?? answer.tags.latest ?? null;
  return { ...base, latest, available: Boolean(current && latest && isNewer(latest, current)) };
}

/** Every agent's status, from the installed versions the caller already has (provider health). */
export async function agentUpdateStatuses(versions: Partial<Record<ProviderName, string | undefined>>,
  cache: AgentUpdateCache | undefined): Promise<AgentUpdateStatus[]> {
  const channel = await claudeChannel();
  return PROVIDERS.map((kind) => agentUpdateStatus(kind, versions[kind], cache, kind === 'claude' ? channel : 'latest'));
}

/** For the tray snapshot: the cached answers only. When the last check (or attempt) is 6 hours old,
 * a check starts in its own process and the snapshot does not wait for it. */
export async function snapshotAgentUpdates(versions: Partial<Record<ProviderName, string | undefined>>,
  startCheck: () => void = startBackgroundCheck): Promise<AgentUpdateStatus[]> {
  const cached = await readAgentUpdateCache();
  const now = Date.now();
  if (!cached || Math.min(age(cached.checkedAt, now), age(cached.startedAt, now)) >= UPDATE_CHECK_TTL_MS) {
    // Without the marker on disk every snapshot (every few seconds) would start another check.
    if (await writeAgentUpdateCache({ ...(cached ?? { checkedAt: '', agents: {} }), startedAt: new Date(now).toISOString() })) {
      try { startCheck(); } catch { /* the next stale snapshot tries again in 6 hours */ }
    }
  }
  return agentUpdateStatuses(versions, cached?.checkedAt ? cached : undefined);
}

/** `agentmux agents update --check --refresh` as a hidden process of its own, with no pipe back to
 * this one (the tray reads the snapshot's output to its end). Tests inject their own. */
function startBackgroundCheck(): void {
  if (process.env.NODE_TEST_CONTEXT) return;
  const entry = process.argv[1];
  if (!entry) return;
  const child = spawn(process.execPath, [...process.execArgv, entry, 'agents', 'update', '--check', '--refresh'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
}
