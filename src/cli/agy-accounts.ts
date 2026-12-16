import { homedir } from 'node:os';
import {
  LEGACY_FILE_LOGIN, WINDOWS_LOGIN, agyEnvironment, agyLoginDir, agyLoginEnvironment, agyLoginIds, chooseAgyLogin,
  createAgySignInFolder, installAgyLogin, isAgyFolderLogin, removeAgyLogin, removeAgySignInFolder, removeAgySignInLeftovers, selectedAgyLogin,
} from '../agy-login.js';
// The salted account fingerprint is the same for every agent's login folder.
import { isPinnedClaudeAccount as isPinnedAccount, pinClaudeAccount as pinAccount } from '../claude-login.js';
import { runCommand } from '../command.js';
import { profileKey } from '../discovery.js';
import { forgetProfileUsage } from '../provider-health.js';
import { loginProfile } from '../saved-login.js';
import { StateStore, agentmuxHome } from '../state.js';
import type { UsageSnapshot } from '../types.js';
import { readAgyUsage, readSubscriptionIdentity } from '../usage.js';
import { loginUsageView } from './native-accounts.js';
import type { CliIo } from './types.js';

/** `accounts saved|enroll|switch|remove agy`. The Windows login is AGY's own (the AGY CLI and
 * Antigravity use it), which AgentMux never signs in, out or over. Other accounts are folders of
 * AgentMux's own, each signed in once with AGY's own browser sign-in and kept signed in by AGY there.
 * A switch only changes which login AgentMux's AGY workers use from their next turn; their
 * conversations are shared, so a conversation continues. */

export interface AgyAccountRow {
  id: string; email?: string; selected: boolean; status: string;
  usage?: ReturnType<typeof loginUsageView>;
}

export interface AgyAccountDeps {
  executable: string;
  store: StateStore;
  /** Where the login folders are. */
  home: string;
  /** The environment of AGY's own login, as AgentMux workers have it. */
  env: NodeJS.ProcessEnv;
  /** Throws when AgentMux has an AGY turn running. */
  assertIdle(): Promise<void>;
  /** AGY's own sign-in in a login's folder. Resolves with its exit code. */
  signIn(env: NodeJS.ProcessEnv): Promise<number>;
  signOut(env: NodeJS.ProcessEnv): Promise<void>;
  usage(env: NodeJS.ProcessEnv): Promise<UsageSnapshot | undefined>;
}

interface Login { state: 'ready' | 'required' | 'unknown'; identity?: string }

function assertOwnStorage(env: NodeJS.ProcessEnv) {
  if (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || env.SSH_TTY || env.SSH_CONNECTION || env.SSH_CLIENT) {
    throw new Error('Use a local Windows terminal without a storage override.');
  }
}

const loginEnv = (deps: AgyAccountDeps, id: string) => agyLoginEnvironment(id, deps.env, deps.home);

async function readLogin(deps: AgyAccountDeps, env: NodeJS.ProcessEnv): Promise<Login> {
  return readSubscriptionIdentity('antigravity', deps.executable, env).catch((): Login => ({ state: 'unknown' }));
}

/** The logins to list: AGY's own, the 0.8.0 file login while AGY keeps it or it is selected, and every folder. */
async function loginIds(deps: AgyAccountDeps, selected: string): Promise<string[]> {
  const legacy = selected === LEGACY_FILE_LOGIN || (await readLogin(deps, agyEnvironment(LEGACY_FILE_LOGIN, deps.env))).identity;
  return [WINDOWS_LOGIN, ...(legacy ? [LEGACY_FILE_LOGIN] : []), ...await agyLoginIds(deps.home)];
}

async function readRow(deps: AgyAccountDeps, id: string, selected: boolean, withUsage: boolean): Promise<AgyAccountRow> {
  let env: NodeJS.ProcessEnv;
  try { env = await loginEnv(deps, id); }
  catch (error) { return { id, selected, status: 'unreadable: ' + (error as Error).message }; }
  const login = await readLogin(deps, env);
  const row: AgyAccountRow = {
    id, selected, ...(login.identity ? { email: login.identity } : {}),
    status: login.state === 'ready' && login.identity ? 'ready' : login.state === 'required' ? 'sign-in required'
      : id === WINDOWS_LOGIN ? 'Windows login not confirmed' : 'unknown',
  };
  if (!withUsage || row.status !== 'ready') return row;
  const usage = loginUsageView('antigravity', await deps.usage(env).catch(() => undefined));
  return { ...row, ...(usage ? { usage } : {}) };
}

export async function agyRows(deps: AgyAccountDeps, withUsage = false): Promise<AgyAccountRow[]> {
  const selected = await selectedAgyLogin(deps.home) ?? WINDOWS_LOGIN;
  // Each login answers for itself, at the same time: each folder keeps its own token.
  return Promise.all((await loginIds(deps, selected)).map((id) => readRow(deps, id, id === selected, withUsage)));
}

export async function agyLoginEmail(deps: AgyAccountDeps, id = WINDOWS_LOGIN): Promise<string | undefined> {
  assertOwnStorage(deps.env);
  return (await readLogin(deps, await loginEnv(deps, id))).identity;
}

function printRows(io: CliIo, json: boolean, rows: AgyAccountRow[]) {
  io.stdout(json ? JSON.stringify(rows, null, 2) + '\n'
    : rows.map((r) => (r.selected ? '* ' : '  ') + r.id + '  ' + (r.email ?? '-') + (r.id === WINDOWS_LOGIN ? '  (AGY Windows login)' : '') +
      (r.status === 'ready' ? '' : '  [' + r.status + ']')).join('\n') + '\n');
}

function nextId(ids: string[]): string {
  for (let n = 1; ; n++) if (!ids.includes('agy-' + n)) return 'agy-' + n;
}

/** Add an account, or sign an existing one in again. The sign-in goes to a folder of its own, which
 * becomes the login only when it is the account wanted: a login that still works is never lost. */
export async function enrollAgy(deps: AgyAccountDeps, io: CliIo, requested?: string): Promise<string> {
  assertOwnStorage(deps.env);
  if (requested !== undefined && !isAgyFolderLogin(requested)) {
    throw new Error('Choose an account ID that starts with a lowercase letter and is not "windows" or "file". The Windows login is AGY\'s own.');
  }
  await removeAgySignInLeftovers(deps.home);
  const ids = await agyLoginIds(deps.home);
  const existing = requested && ids.includes(requested) ? requested : undefined;
  const id = existing ?? requested ?? nextId(ids);
  const others = await Promise.all([WINDOWS_LOGIN, LEGACY_FILE_LOGIN, ...ids.filter((i) => i !== id)].map(async (i): Promise<Login & { id: string }> => {
    try { return { id: i, ...await readLogin(deps, await loginEnv(deps, i)) }; }
    catch { return { id: i, state: 'unknown' }; }
  }));
  const original = others[0];
  if (!original.identity) throw new Error('A verified Windows agy login is required.');
  const previous = existing ? await loginEnv(deps, id).then((env) => readLogin(deps, env), (): Login => ({ state: 'unknown' })) : undefined;
  const folder = await createAgySignInFolder(deps.env, deps.home);
  let attempted = false, kept = false;
  try {
    io.stdout('AgentMux · Sign in with Google in your browser to ' + (existing ? 'sign in to AGY account ' + id + ' again' : 'add AGY account ' + id) + '.\n');
    const code = await deps.signIn(folder.env);
    attempted = true;
    const after = await readLogin(deps, folder.env);
    const unchanged = existing ? ' Account ' + id + ' was not changed.' : ' Nothing was added.';
    if (code !== 0 || after.state !== 'ready' || !after.identity) throw new Error('AGY did not confirm a sign-in.' + unchanged);
    const pinned = existing ? await isPinnedAccount(agyLoginDir(id, deps.home), after.identity) : undefined;
    if (pinned === false || (pinned === undefined && previous?.identity && after.identity !== previous.identity)) {
      throw new Error('The browser signed in to a different Google account than ' + id + '.' + unchanged);
    }
    const duplicate = others.find((o) => o.identity === after.identity);
    if (duplicate) {
      throw new Error('That Google account is already ' + (duplicate.id === WINDOWS_LOGIN ? 'your AGY Windows login' : 'AGY account ' + duplicate.id) + '.' + unchanged);
    }
    await pinAccount(folder.dir, after.identity);
    // The folder it replaces may be the one a turn runs in.
    if (existing) await deps.assertIdle();
    await installAgyLogin(id, folder.dir, deps.home);
    kept = true;
    // A removed account may have had this ID: its usage is not this one's.
    if (!existing) await deps.store.updateUsage((usage) => forgetProfileUsage(usage, 'antigravity', loginProfile(profileKey('antigravity', deps.env), id)));
  } finally {
    if (!kept) {
      if (attempted) await deps.signOut(folder.env).catch(() => undefined);
      await removeAgySignInFolder(folder.dir, deps.home).catch(() => undefined);
    }
  }
  if ((await readLogin(deps, agyEnvironment(WINDOWS_LOGIN, deps.env))).identity !== original.identity) {
    throw new Error('Saved AGY account ' + id + ', but the Windows login could not be confirmed unchanged. Check it before continuing.');
  }
  io.stdout('Saved AGY account ' + id + '. Windows login unchanged' + ((await selectedAgyLogin(deps.home) ?? WINDOWS_LOGIN) === id ? '.' : '; selection unchanged.') + '\n');
  return id;
}

/** Choose the login AgentMux's AGY workers use from their next turn. A running turn finishes with the
 * login it started with, so nothing has to stop. */
export async function switchAgy(deps: AgyAccountDeps, selector: string): Promise<{ changed: boolean; id: string }> {
  assertOwnStorage(deps.env);
  const before = await selectedAgyLogin(deps.home) ?? WINDOWS_LOGIN;
  if (!(await loginIds(deps, before)).includes(selector)) throw new Error('Select one account by ID from agentmux accounts saved agy.');
  if (before === selector) return { changed: false, id: selector };
  // Back to the Windows login is always possible: it is how workers ran before any of this.
  const login = selector === WINDOWS_LOGIN ? undefined : await readLogin(deps, await loginEnv(deps, selector));
  if (login && login.state !== 'ready') {
    throw new Error('AGY account ' + selector + ' is not signed in' + (login.state === 'unknown' ? ' or could not be checked' : '') + '. Selection unchanged: ' + before + '.');
  }
  await chooseAgyLogin(selector, deps.home);
  if ((await selectedAgyLogin(deps.home)) !== selector) throw new Error('Could not confirm the new selection. Check agentmux accounts saved agy.');
  return { changed: true, id: selector };
}

export async function removeAgy(deps: AgyAccountDeps, id: string, email?: string): Promise<void> {
  assertOwnStorage(deps.env);
  if (id === WINDOWS_LOGIN) throw new Error('AgentMux does not remove the AGY Windows login. Sign out in AGY itself.');
  const selected = await selectedAgyLogin(deps.home) ?? WINDOWS_LOGIN;
  if (!(await loginIds(deps, selected)).includes(id)) throw new Error('No AGY account ' + id + '. Refresh the account list.');
  if (selected === id) throw new Error('Select another account before removing ' + id + '.');
  const env = await loginEnv(deps, id);
  if (email) {
    const login = await readLogin(deps, env);
    if (login.identity && login.identity !== email.trim().toLowerCase()) throw new Error('Account ' + id + ' changed. Refresh the account list.');
  }
  await deps.assertIdle();
  const windows = (await readLogin(deps, agyEnvironment(WINDOWS_LOGIN, deps.env))).identity;
  // End the login's own sign-in where AGY can; a folder then goes with it.
  if (id === LEGACY_FILE_LOGIN) {
    await deps.signOut(env);
    if ((await readLogin(deps, env)).state !== 'required') throw new Error('Could not confirm sign-out of the AGY file login.');
  } else {
    await deps.signOut(env).catch(() => undefined);
    await removeAgyLogin(id, deps.home);
  }
  if (windows && (await readLogin(deps, agyEnvironment(WINDOWS_LOGIN, deps.env))).identity !== windows) {
    throw new Error('Removed AGY account ' + id + ', but the Windows login could not be confirmed unchanged. Check it before continuing.');
  }
}

/** No AgentMux AGY turn may be running while a login's folder goes. */
export async function assertNoAgyTurn(store: StateStore) {
  const state = await store.load();
  const busy = Object.values(state.jobs ?? {}).filter((job) => job.status === 'running' && job.provider === 'antigravity');
  if (busy.length) throw new Error(busy.length + ' AgentMux AGY turn(s) running. Wait for them to finish, or cancel them, before removing an account.');
}

export function agyAccountDeps(executable: string): AgyAccountDeps {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  return {
    executable, store, home: agentmuxHome(), env: process.env,
    assertIdle: () => assertNoAgyTurn(store),
    // Its output stays private: it can hold a one-time authorization link.
    signIn: async (env) => (await runCommand(executable, ['login'], { env, timeoutMs: 300_000, cwd: homedir(), maxOutput: 4096 })).exitCode ?? 1,
    signOut: async (env) => {
      const result = await runCommand(executable, ['logout'], { env, timeoutMs: 30_000, cwd: homedir() });
      if (result.exitCode !== 0) throw new Error('AGY did not confirm the sign-out.');
    },
    usage: async (env) => (await readAgyUsage(executable, 8000, homedir(), env)).snapshot,
  };
}

export async function runAgyAccounts(action: 'saved' | 'enroll' | 'switch' | 'remove', args: string[], json: boolean, io: CliIo, deps: AgyAccountDeps) {
  if (action === 'remove') {
    await removeAgy(deps, args[1], args[2]);
    io.stdout(json ? JSON.stringify({ removed: args[1] }) + '\n' : 'Removed AGY account ' + args[1] + '.\n');
    return 0;
  }
  if (action === 'switch') {
    const result = await switchAgy(deps, args[1]);
    io.stdout(json ? JSON.stringify(result) + '\n' : 'AGY workers use ' + result.id + (result.changed ? ' from their next turn.\n' : ' (already selected).\n'));
    return 0;
  }
  if (action === 'enroll') await enrollAgy(deps, io, args[1]);
  printRows(io, json, await agyRows(deps, json));
  return 0;
}
