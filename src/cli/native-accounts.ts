import { join } from 'node:path';
import { homedir } from 'node:os';
import lockfile from 'proper-lockfile';
import { parseAgentKind } from '../agent-catalog.js';
import { agyEnvironment, forgetAgyFileLogin, type AgyLogin } from '../agy-login.js';
import { runCommand } from '../command.js';
import { discoverExecutable, profileKey } from '../discovery.js';
import { forgetProfileUsage } from '../provider-health.js';
import { loginProfile } from '../saved-login.js';
import { StateStore } from '../state.js';
import { currentUsage, readAgyUsage } from '../usage.js';
import { poolLabel, windowLabel } from '../usage-labels.js';
import { agyAccounts, agyLoginEmail } from './agy-accounts.js';
import { claudeAccountDeps, claudeLoginEmail, runClaudeAccounts } from './claude-accounts.js';
import { codexAccountDeps, codexLoginEmail, runCodexAccounts } from './codex-accounts.js';
import type { ProviderName, UsageSnapshot } from '../types.js';
import type { CliIo } from './types.js';

export interface SavedLogin { id: string; identity: string; email: string; organization?: string }
export interface LoginOps {
  list(): Promise<SavedLogin[]>;
  /** The plan usage last known for a saved login, read without switching to it. */
  usage?(login: SavedLogin): Promise<UsageSnapshot | undefined>;
  identity(): Promise<string | undefined>;
  assertIdle(): Promise<void>;
  switchTo(id: string): Promise<boolean>;
  remove(id: string): Promise<void>;
  enroll(io: CliIo, address?: string): Promise<void>;
  /** The live login is no longer the one before the switch. */
  loginChanged?(): Promise<void>;
  /** A login seen before that the agent signed out or dropped by itself, after list(). */
  lost?(): Promise<{ id: string; email?: string; since: string; selected: boolean } | undefined>;
}

export function resolveLogin(rows: SavedLogin[], selector: string) {
  const matches = rows.filter(row => row.id === selector || row.email === selector.toLowerCase());
  if (matches.length !== 1 || rows.filter(row => row.identity === matches[0].identity).length !== 1) {
    throw new Error('Select one distinct login by ID from accounts saved.');
  }
  return matches[0];
}

// The caller holds the per-user lock across selection, verification and rollback.
export async function switchLogin(selector: string, ops: Omit<LoginOps, 'enroll' | 'remove'>) {
  const rows = await ops.list();
  const target = resolveLogin(rows, selector);
  const before = await ops.identity();
  const original = rows.filter(row => row.identity === before);
  if (!before || original.length !== 1) throw new Error('Save the current login with accounts enroll before switching.');
  if (before === target.identity) return { changed: false, id: target.id };
  if (await ops.identity() !== before) throw new Error('Login changed during selection. Nothing switched.');
  await ops.assertIdle();
  const ok = await ops.switchTo(target.id).catch(() => false);
  const after = await ops.identity().catch(() => undefined);
  // Also when the new login is wrong or unreadable: what was shown for the old one no longer holds.
  // A failure here must not skip the rollback below.
  const uncleared = after !== before && await ops.loginChanged?.().then(() => false, () => true);
  if (ok && after === target.identity) {
    if (uncleared) throw new Error('Login switched, but the previous login\'s usage could not be cleared. It may show until the next Claude run.');
    return { changed: true, id: target.id };
  }
  if (after !== before) {
    // Never write over a newly started client or a reassigned slot.
    const saved = await ops.list();
    if (saved.some(row => row.id === original[0].id && row.identity === before)) {
      await ops.assertIdle();
      await ops.switchTo(original[0].id).catch(() => false);
    }
  }
  if (await ops.identity().catch(() => undefined) === before) {
    throw new Error('Switch failed. Verified the original login.');
  }
  throw new Error('Switch failed and the original login could not be verified. Inspect the provider before continuing.');
}

export async function removeLogin(id: string, email: string, ops: Omit<LoginOps, 'enroll' | 'switchTo'>) {
  const before = await ops.identity();
  const rows = await ops.list();
  const target = resolveLogin(rows, id);
  if (target.id !== id || !email || target.email !== email) throw new Error('Login changed. Refresh the account list.');
  if (!before || before === target.identity || !rows.some(r => r.identity === before) || await ops.identity() !== before)
    throw new Error('Select another verified login before removing this one.');
  await ops.assertIdle();
  await ops.remove(id);
  if ((await ops.list()).some(r => r.identity === target.identity) || await ops.identity() !== before)
    throw new Error('Could not verify removal. Check the saved logins.');
}

const busy = {
  antigravity: /^(agy|antigravity|antigravity-ide|language_server|language_server_windows_x64)\.exe$/i,
  codex: /^(codex|codex-app-server)\.exe$/i,
};

export function assertProcessListIdle(provider: Exclude<ProviderName,'claude'>, csv: string) {
  const rows = csv.split(/\r?\n/);
  if (!rows.every(line => /^"[^"]+"\s*,/.test(line))) throw new Error('Cannot verify idle state. No switch attempted.');
  if (rows.some(line => busy[provider].test(line.split('"')[1]))) {
    throw new Error(provider + ' is running. Wait until all clients have exited before switching.');
  }
}

async function verifyIdle(provider: Exclude<ProviderName, 'claude'>) {
  const limit = 2 * 1024 * 1024;
  if (!process.env.SystemRoot) throw new Error('Cannot locate Windows process tools.');
  const r = await runCommand(join(process.env.SystemRoot, 'System32', 'tasklist.exe'), ['/FO','CSV','/NH'],
    {timeoutMs: 10000, maxOutput: limit});
  if (r.exitCode !== 0 || r.timedOut || r.stdout.length >= limit - 2) throw new Error('Cannot inspect Windows processes.');
  assertProcessListIdle(provider, r.stdout);
}

async function withSelectionLock<T>(provider: ProviderName, run: (executable: string) => Promise<T>): Promise<T> {
  if (process.platform !== 'win32') throw new Error('Manual account selection currently requires Windows.');
  if (process.env.AGENTMUX_AGENT_ID) throw new Error('Manage saved logins locally outside a worker.');
  const {executable} = await discoverExecutable(provider);
  if (!executable) throw new Error('Provider CLI not found.');
  // The list, a switch or a cancelled sign-in lets go within seconds: a process that was stopped
  // leaves its lock, which is stale after 10.
  const release = await lockfile.lock(join(homedir(), '.agentmux-login-' + provider), {
    realpath:false, stale:10_000, retries:{retries:12, factor:1, minTimeout:1000, maxTimeout:1000},
  }).catch(() => { throw new Error('Could not lock account selection. Check for another enrollment or switch.'); });
  try { return await run(executable); }
  finally { await release(); }
}

/** A saved login's plan windows for the accounts list: what is left of each, as last seen. */
export function loginUsageView(provider: ProviderName, snapshot: UsageSnapshot | undefined) {
  const usage = currentUsage(snapshot);
  if (!usage) return undefined;
  // Windows are kept as they arrive: the list is as old as its oldest percentage.
  const seen = usage.windows.filter(w => w.usedPercent !== undefined).map(w => w.observedAt ?? usage.observedAt).sort()[0];
  return {
    observedAt: seen ?? usage.observedAt,
    windows: usage.windows.map(w => ({
      pool: w.pool, label: windowLabel(w.window, w.durationMinutes), poolLabel: poolLabel(provider, w.pool),
      usedPercent: w.usedPercent ?? null, resetsAt: w.resetsAt ?? null, status: w.status ?? null,
    })),
  };
}

export async function withLoginOps<T>(provider: 'antigravity', run: (ops: LoginOps) => Promise<T>): Promise<T> {
  return withSelectionLock(provider, async executable => {
    // Each agy login answers for itself, the one not selected included.
    return run({...agyAccounts(executable, () => verifyIdle(provider)),
      usage: async login => (await readAgyUsage(executable, 8000, homedir(), agyEnvironment(login.id as AgyLogin))).snapshot});
  });
}

/** The email of a saved login, or of the agent's own one. It starts the agent's CLI (or reads the saved
 * Codex account), and is only shown, never stored. */
export async function loginEmail(provider: ProviderName, executable: string, id?: string): Promise<string | undefined> {
  if (provider === 'antigravity') return agyLoginEmail(executable, id as AgyLogin | undefined);
  if (provider === 'claude') return claudeLoginEmail(claudeAccountDeps(executable), id);
  return codexLoginEmail(codexAccountDeps(executable), id);
}

export async function runNativeAccounts(action: 'saved' | 'enroll' | 'switch' | 'remove', args: string[], json: boolean, io: CliIo, address?: string) {
  const provider = parseAgentKind(args[0]);
  if (address && provider !== 'claude') throw new Error('--email is only supported for Claude Code.');
  // Codex and Claude keep the app's own login as is and add AgentMux's own signed-in accounts beside it.
  if (provider === 'codex') return withSelectionLock(provider, executable => runCodexAccounts(action, args, json, io, codexAccountDeps(executable)));
  if (provider === 'claude') return withSelectionLock(provider, executable => runClaudeAccounts(action, args, json, io, claudeAccountDeps(executable), address));
  if (action === 'enroll' && args[1] !== undefined) throw new Error('An account ID is only accepted for Codex and Claude.');
  return withLoginOps(provider, async ops => {
    if (action === 'remove') {
      // One that AGY signed out already only leaves the list.
      const lost = args[1] === 'file' && !(await ops.list()).some(r => r.id === 'file') ? await ops.lost?.() : undefined;
      if (lost?.selected) throw new Error('Select another login before removing this one.');
      if (!lost) await removeLogin(args[1], args[2], ops);
      if (provider === 'antigravity') await forgetAgyFileLogin();
      io.stdout(json ? JSON.stringify({removed:args[1]}) + '\n' : 'Removed saved login.\n');
      return 0;
    }
    if (action === 'switch') {
      const result = await switchLogin(args[1], ops);
      io.stdout(json ? JSON.stringify(result) + '\n' : 'Verified login ' + result.id + (result.changed ? ' (switched).\n' : ' (already selected).\n'));
      return 0;
    }
    if (action === 'enroll') {
      await ops.enroll(io, address);
      // The file login may have been another account's before: its usage is not this one's.
      await new StateStore(process.env.AGENTMUX_STATE_PATH).updateUsage(usage => forgetProfileUsage(usage, provider, loginProfile(profileKey(provider), 'file')));
    }
    const rows = await ops.list();
    const current = await ops.identity();
    const usage = json && ops.usage ? await Promise.all(rows.map(row => ops.usage!(row).catch(() => undefined))) : [];
    const list: Array<{id: string; email?: string; selected: boolean; status?: string; signedOutSince?: string}> = rows.map(({id, email, identity}, i) => {
      const left = loginUsageView(provider, usage[i]);
      return {id, email, selected: identity === current, ...(left ? {usage: left} : {})};
    });
    const lost = await ops.lost?.();
    if (lost) list.push({id: lost.id, email: lost.email, selected: lost.selected, status: 'sign-in required', signedOutSince: lost.since});
    io.stdout(json ? JSON.stringify(list, null, 2) + '\n' : list.length ?
      list.map(r => (r.selected ? '* ' : '  ') + r.id + '  ' + (r.email ?? '-') + (r.signedOutSince ? '  [signed out, noticed ' + r.signedOutSince + ']' : '')).join('\n') + '\n' :
      'No saved sign-ins. Run agentmux accounts enroll ' + args[0] + '.\n');
    return 0;
  });
}
