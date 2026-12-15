/** Is a newer AgentMux published? `npm view` asks the registry the user's npm config names. The
 * answer is kept in <AGENTMUX_HOME>/update-check.json for 6 hours: `agentmux update --check` reuses
 * it, and the tray snapshot only reads it, starting a check in its own process when it is stale. */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { formatCommand } from '../cli/shell-quote.js';
import { compareVersions } from '../broker-protocol.js';
import { firstLine, runCommand } from '../command.js';
import { discoverCommand } from '../discovery.js';
import { agentmuxHome } from '../state.js';
import { parseJsonObject, readText, writeOwnedFile } from './files.js';
import { installKind, type InstallKind, type Launch } from './launch.js';

export const UPDATE_CHECK_FILE = 'update-check.json';
export const UPDATE_CHECK_TTL_MS = 6 * 60 * 60_000;
const NPM_VIEW_TIMEOUT_MS = 30_000;
const STABLE = /^\d+\.\d+\.\d+$/;

/** What update-check.json holds: the last answer, and when a background check last started. */
export interface CachedCheck { checkedAt: string; latest?: string; error?: string; startedAt?: string }

/** The `update` field of the tray snapshot, and the core of `update --check`. */
export interface UpdateStatus {
  current: string;
  latest: string | null;
  /** A newer stable x.y.z is published. */
  available: boolean;
  checkedAt: string | null;
  error?: string;
}

export function updateCheckPath(): string { return join(agentmuxHome(), UPDATE_CHECK_FILE); }

export async function readCachedCheck(): Promise<CachedCheck | undefined> {
  try {
    const value = parseJsonObject(await readText(updateCheckPath()), UPDATE_CHECK_FILE);
    return value && typeof value.checkedAt === 'string' ? value as CachedCheck : undefined;
  } catch { return undefined; }
}

/** Whether it was written. */
async function writeCachedCheck(check: CachedCheck): Promise<boolean> {
  return writeOwnedFile(updateCheckPath(), JSON.stringify(check, null, 2) + '\n').then(() => true, () => false);
}

function age(iso: string | undefined, now: number): number {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) && at <= now ? now - at : Infinity;
}

/** Only a newer stable x.y.z counts; a prerelease or an older version never does. */
export function isNewer(latest: string | undefined, current: string): boolean {
  return Boolean(latest && STABLE.test(latest) && compareVersions(latest, current) > 0);
}

export function updateStatus(cached: CachedCheck | undefined, current: string): UpdateStatus {
  if (!cached) return { current, latest: null, available: false, checkedAt: null };
  if (cached.error || !cached.latest) return { current, latest: null, available: false, checkedAt: cached.checkedAt, error: cached.error ?? 'no version in the answer' };
  return { current, latest: cached.latest, available: isNewer(cached.latest, current), checkedAt: cached.checkedAt };
}

/** Ask npm for the version tagged latest. Never throws: a failure is the answer's error. */
export async function fetchLatest(packageName: string): Promise<CachedCheck> {
  // npm from PATH only: a bare name would also be looked up in the current folder (a repository).
  const npm = await discoverCommand('npm');
  const checkedAt = new Date().toISOString();
  if (!npm) return { checkedAt, error: 'npm view ' + packageName + ' dist-tags.latest failed: npm was not found on PATH' };
  const result = await runCommand(npm, ['view', packageName, 'dist-tags.latest'], { timeoutMs: NPM_VIEW_TIMEOUT_MS });
  const version = result.stdout.trim().split(/\r?\n/).pop()?.trim().replace(/^['"]|['"]$/g, '');
  if (result.exitCode === 0 && version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return { checkedAt, latest: version };
  const why = result.timedOut ? 'no answer in ' + NPM_VIEW_TIMEOUT_MS / 1000 + 's'
    : result.error ?? firstLine(result.stderr) ?? (result.exitCode === 0 ? 'unexpected answer ' + JSON.stringify(result.stdout.slice(0, 80)) : 'exit code ' + result.exitCode);
  return { checkedAt, error: 'npm view ' + packageName + ' dist-tags.latest failed: ' + why };
}

/** The cached answer while it is under 6 hours old and not an error; otherwise (or with refresh) npm is asked. */
export async function checkForUpdate(launch: Launch, options: { refresh?: boolean } = {}): Promise<UpdateStatus & { cached: boolean }> {
  const cached = options.refresh ? undefined : await readCachedCheck();
  if (cached && !cached.error && cached.latest && age(cached.checkedAt, Date.now()) < UPDATE_CHECK_TTL_MS) {
    return { ...updateStatus(cached, launch.version), cached: true };
  }
  const fresh = await fetchLatest(launch.packageName);
  await writeCachedCheck(fresh);
  return { ...updateStatus(fresh, launch.version), cached: false };
}

/** For the tray snapshot: the cached answer only. When the last check (or attempt) is 6 hours old,
 * a check starts in its own process and the snapshot does not wait for it. */
export async function snapshotUpdate(launch: Launch, startCheck: () => void = startBackgroundCheck): Promise<UpdateStatus> {
  const cached = await readCachedCheck();
  const now = Date.now();
  if (!cached || Math.min(age(cached.checkedAt, now), age(cached.startedAt, now)) >= UPDATE_CHECK_TTL_MS) {
    // Without the marker on disk every snapshot (every few seconds) would start another check.
    if (await writeCachedCheck({ ...(cached ?? { checkedAt: '' }), startedAt: new Date(now).toISOString() })) {
      try { startCheck(); } catch { /* the next stale snapshot tries again in 6 hours */ }
    }
  }
  return updateStatus(cached?.checkedAt ? cached : undefined, launch.version);
}

/** `agentmux update --check --refresh` as a hidden process of its own, with no pipe back to this one
 * (the tray reads the snapshot's output to its end). Tests inject their own. */
function startBackgroundCheck(): void {
  if (process.env.NODE_TEST_CONTEXT) return;
  const entry = process.argv[1];
  if (!entry) return;
  const child = spawn(process.execPath, [...process.execArgv, entry, 'update', '--check', '--refresh'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
}

/** Why `agentmux update` does not run from this copy, or undefined for a global install. */
export function updateRefusal(launch: Launch): string | undefined {
  const kind: InstallKind = installKind(launch);
  if (kind === 'npx') {
    return 'AgentMux runs through npx, which runs whatever version you name, so there is nothing to update. ' +
      'Run ' + formatCommand(['npx', '-y', launch.packageName + '@latest', 'setup']) + ' to point your hosts at the latest version, or install it globally: ' +
      formatCommand(['npm', 'install', '-g', launch.packageName + '@latest']) + ', then agentmux setup.';
  }
  if (kind === 'source') {
    return 'AgentMux runs from a source checkout (' + launch.packageRoot + '), which updates with git: git pull, npm install, npm run build, then run its setup again.';
  }
  return undefined;
}
