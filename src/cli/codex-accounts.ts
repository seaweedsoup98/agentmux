import spawn from 'cross-spawn';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_ACCOUNT, nativeLoginScope, selectAccount } from '../accounts.js';
import {
  CODEX_LOGIN_ID, DEFAULT_LOGIN, chooseCodexLogin, codexLoginArgs, codexLoginDir, codexLoginEnvironment, codexLoginIds, createCodexSignInFolder,
  installCodexLogin, oldCodexLoginIds, removeCodexLeftovers, removeCodexLogin, removeCodexSignInFolder, selectedCodexLogin,
} from '../codex-login.js';
import { profileKey } from '../discovery.js';
import { isPinnedAccount, pinAccount } from '../login-folder.js';
import { terminateTree } from '../process.js';
import { forgetProfileUsage, rememberUsage, usageKey } from '../provider-health.js';
import { loginProfile } from '../saved-login.js';
import { StateStore, agentmuxHome } from '../state.js';
import type { UsageSnapshot } from '../types.js';
import { readCodexLoginUsage, readSubscriptionIdentity } from '../usage.js';
import { loginUsageView } from './native-accounts.js';
import type { CliIo } from './types.js';

/** `accounts saved|enroll|switch|remove codex`. The default account is the Codex app's own login
 * (~/.codex), which AgentMux never signs in, out or over. Other accounts are Codex homes of
 * AgentMux's own, each signed in once with Codex's own browser sign-in and kept signed in by Codex
 * there. A switch only changes which login AgentMux's Codex workers use from their next turn; their
 * threads are shared, so a thread continues. */

export interface CodexAccountRow { id: string; email?: string; selected: boolean; status: string; usage?: ReturnType<typeof loginUsageView> }

export interface CodexAccountDeps {
  executable: string;
  store: StateStore;
  /** Where the login folders are (per Windows user). */
  home: string;
  /** The environment of the Codex app login, as AgentMux workers have it. */
  env: NodeJS.ProcessEnv;
  /** Throws when AgentMux has a Codex turn running. */
  assertIdle(): Promise<void>;
  /** Codex's own sign-in, in the login's folder. Resolves with its exit code. */
  signIn(env: NodeJS.ProcessEnv, io: CliIo): Promise<number>;
  signOut(env: NodeJS.ProcessEnv): Promise<void>;
}

const SIGN_IN_MS = 6 * 60_000 + 30_000;
/** The browser signs in with whichever ChatGPT account it is already signed in to. */
const BROWSER_HINT = ' If your browser is signed in to ChatGPT with that account, sign out of ChatGPT there (or switch accounts) first, then try again.';

const selectionDir = (deps: CodexAccountDeps) => dirname(deps.store.path);
const selectedId = async (deps: CodexAccountDeps) => await selectedCodexLogin(selectionDir(deps)) ?? DEFAULT_LOGIN;

async function loginEnv(deps: CodexAccountDeps, id: string) {
  return id === DEFAULT_LOGIN ? deps.env : codexLoginEnvironment(id, deps.env, deps.home);
}

interface Login { state: 'ready' | 'required' | 'unknown'; identity?: string }

/** One login, as Codex reports it there. */
async function readLogin(deps: CodexAccountDeps, env: NodeJS.ProcessEnv): Promise<Login> {
  return readSubscriptionIdentity('codex', deps.executable, env).catch((): Login => ({ state: 'unknown' }));
}

const usageProfile = (deps: CodexAccountDeps, id: string) => loginProfile(profileKey('codex', deps.env), id);

/** A row with the login's current plan usage, read from Codex in that login's folder. What was read is
 * kept per account, so a row whose read fails shows what was last seen. */
async function readRow(deps: CodexAccountDeps, id: string, selected: boolean, withUsage: boolean): Promise<CodexAccountRow> {
  let env: NodeJS.ProcessEnv;
  try { env = await loginEnv(deps, id); }
  catch (error) { return { id, selected, status: 'unreadable: ' + (error as Error).message }; }
  const login: Login & { snapshot?: UsageSnapshot } = withUsage ? await readCodexLoginUsage(deps.executable, env) : await readLogin(deps, env);
  const row: CodexAccountRow = {
    id, selected, ...(login.identity ? { email: login.identity } : {}),
    status: login.state === 'ready' ? 'ready' : login.state === 'required' ? 'sign-in required'
      : id === DEFAULT_LOGIN ? 'Codex app login not confirmed' : 'unknown',
  };
  if (!withUsage || !login.identity) return row;
  const state = await deps.store.load();
  const salt = state.accountUsageSalt ?? await deps.store.transaction((s) => s.accountUsageSalt ??= randomUUID());
  const scope = nativeLoginScope(salt, selectAccount(state, 'codex', DEFAULT_ACCOUNT), deps.env, login.identity);
  const { snapshot } = login;
  if (snapshot) {
    // Kept for the login as a usage refresh keeps it; the Codex app login's is the profile's.
    await deps.store.updateUsage((usage) => rememberUsage(usage, snapshot, id === DEFAULT_LOGIN ? undefined : usageProfile(deps, id), scope));
  }
  const usage = loginUsageView('codex', (await deps.store.usage())[usageKey('codex', scope)]);
  return { ...row, ...(usage ? { usage } : {}) };
}

export async function codexRows(deps: CodexAccountDeps, withUsage = false): Promise<CodexAccountRow[]> {
  const selected = await selectedId(deps);
  const old = await oldCodexLoginIds(deps.home);
  // Each login answers for itself, at the same time.
  const rows = await Promise.all([DEFAULT_LOGIN, ...await codexLoginIds(deps.home)].map((id) => readRow(deps, id, id === selected, withUsage)));
  return [...rows, ...old.map((id) => ({ id, selected: id === selected, status: 'sign-in required' }))];
}

export async function codexLoginEmail(deps: CodexAccountDeps, id = DEFAULT_LOGIN): Promise<string | undefined> {
  return (await readLogin(deps, await loginEnv(deps, id))).identity;
}

function printRows(io: CliIo, json: boolean, rows: CodexAccountRow[]) {
  io.stdout(json ? JSON.stringify(rows, null, 2) + '\n'
    : rows.map((r) => (r.selected ? '* ' : '  ') + r.id + '  ' + (r.email ?? '-') + (r.id === DEFAULT_LOGIN ? '  (Codex app login)' : '') +
      (r.status === 'ready' ? '' : '  [' + r.status + ']')).join('\n') + '\n');
}

function nextId(ids: string[]): string {
  for (let n = 1; ; n++) if (!ids.includes('chatgpt-' + n)) return 'chatgpt-' + n;
}

/** Add an account, or sign an existing one in again. The sign-in goes to a folder of its own, which
 * becomes the login only when it is the account wanted: a login that still works is never lost. */
export async function enrollCodex(deps: CodexAccountDeps, io: CliIo, requested?: string): Promise<string> {
  if (requested !== undefined && (!CODEX_LOGIN_ID.test(requested) || requested === DEFAULT_LOGIN)) {
    throw new Error('Choose an account ID that starts with a lowercase letter and is not "default". The default account is your Codex app login.');
  }
  await removeCodexLeftovers(deps.home);
  const ids = await codexLoginIds(deps.home), old = await oldCodexLoginIds(deps.home);
  const existing = requested && ids.includes(requested) ? requested : undefined;
  const id = existing ?? requested ?? nextId([...ids, ...old]);
  const others = await Promise.all([DEFAULT_LOGIN, ...ids.filter((i) => i !== id)].map(async (i): Promise<Login & { id: string }> => {
    try { return { id: i, ...await readLogin(deps, await loginEnv(deps, i)) }; }
    catch { return { id: i, state: 'unknown' }; }
  }));
  const original = others[0];
  const folder = await createCodexSignInFolder(id, deps.env, deps.home);
  let attempted = false, kept = false;
  try {
    const again = existing || old.includes(id);
    io.stdout('AgentMux · Sign in with ChatGPT in your browser to ' + (again ? 'sign in to Codex account ' + id + ' again' : 'add Codex account ' + id) + '.\n');
    const code = await deps.signIn(folder.env, io);
    attempted = true;
    // Codex asks OpenAI about the account: a sign-in is not given up for one answer that did not come.
    let after = await readLogin(deps, folder.env);
    if (code === 0 && after.state === 'unknown') after = await readLogin(deps, folder.env);
    const unchanged = again ? ' Account ' + id + ' was not changed.' : ' Nothing was added.';
    if (code !== 0 || after.state !== 'ready' || !after.identity) throw new Error('Codex did not confirm a ChatGPT sign-in.' + unchanged);
    if (existing && await isPinnedAccount(await codexLoginDir(id, deps.home), after.identity) === false) {
      throw new Error('The browser signed in to a different ChatGPT account than ' + id + '.' + unchanged + BROWSER_HINT);
    }
    const duplicate = others.find((o) => o.identity === after.identity);
    if (duplicate) {
      throw new Error('That ChatGPT account is already ' + (duplicate.id === DEFAULT_LOGIN ? 'your Codex app login' : 'account ' + duplicate.id) + '.' + unchanged + BROWSER_HINT);
    }
    await pinAccount(folder.dir, after.identity);
    // The folder it replaces may be the one a turn runs in.
    if (existing) await deps.assertIdle();
    await installCodexLogin(id, folder.dir, deps.home);
    kept = true;
    // A removed account may have had this ID: its usage is not this one's.
    if (!existing) await deps.store.updateUsage((usage) => forgetProfileUsage(usage, 'codex', usageProfile(deps, id)));
  } finally {
    if (!kept) {
      // A sign-in that is not kept ends here too, not only on this computer.
      if (attempted) await deps.signOut(folder.env).catch(() => undefined);
      await removeCodexSignInFolder(folder.dir).catch(() => undefined);
    }
  }
  if (original.identity && (await readLogin(deps, deps.env)).identity !== original.identity) {
    throw new Error('Saved Codex account ' + id + ', but the Codex app login could not be confirmed unchanged. Check it before continuing.');
  }
  io.stdout('Saved Codex account ' + id + '. Codex app login unchanged' + (await selectedId(deps) === id ? '.' : '; selection unchanged.') + '\n');
  return id;
}

/** Choose the login AgentMux's Codex workers use from their next turn. A running turn finishes with
 * the login it started with, so nothing has to stop. */
export async function switchCodex(deps: CodexAccountDeps, selector: string): Promise<{ changed: boolean; id: string }> {
  const ids = [DEFAULT_LOGIN, ...await codexLoginIds(deps.home), ...await oldCodexLoginIds(deps.home)];
  if (!ids.includes(selector)) throw new Error('Select one account by ID from agentmux accounts saved codex.');
  const before = await selectedId(deps);
  if (before === selector) return { changed: false, id: selector };
  // Back to the Codex app login is always possible: it is how workers ran before any of this.
  if (selector !== DEFAULT_LOGIN) {
    const { state } = await loginEnv(deps, selector).then((env) => readLogin(deps, env), (): Login => ({ state: 'required' }));
    if (state !== 'ready') {
      throw new Error('Codex account ' + selector + ' is not signed in' + (state === 'unknown' ? ' or could not be checked' : '') + '. Selection unchanged: ' + before + '.');
    }
  }
  await chooseCodexLogin(selector, selectionDir(deps));
  if (await selectedId(deps) !== selector) throw new Error('Could not confirm the new selection. Check agentmux accounts saved codex.');
  return { changed: true, id: selector };
}

export async function removeCodex(deps: CodexAccountDeps, id: string, email?: string): Promise<void> {
  if (id === DEFAULT_LOGIN) throw new Error('AgentMux does not remove the Codex app login. Sign out in Codex itself.');
  const signedIn = (await codexLoginIds(deps.home)).includes(id);
  if (!signedIn && !(await oldCodexLoginIds(deps.home)).includes(id)) throw new Error('No Codex account ' + id + '. Refresh the account list.');
  if (await selectedId(deps) === id) throw new Error('Select another account before removing ' + id + '.');
  await deps.assertIdle();
  if (signedIn) {
    const env = await loginEnv(deps, id);
    if (email) {
      const login = await readLogin(deps, env);
      if (login.identity && login.identity !== email.trim().toLowerCase()) throw new Error('Account ' + id + ' changed. Refresh the account list.');
    }
    // End this folder's own sign-in where Codex can, then delete it.
    await deps.signOut(env).catch(() => undefined);
  }
  await removeCodexLogin(id, deps.home);
}

/** No AgentMux Codex turn may be running while a login's folder goes. */
export async function assertNoCodexTurn(store: StateStore) {
  const state = await store.load();
  const busy = Object.values(state.jobs ?? {}).filter((job) => job.status === 'running' && job.provider === 'codex');
  if (busy.length) throw new Error(busy.length + ' AgentMux Codex turn(s) running. Wait for them to finish, or cancel them, before removing an account.');
}

/** Run Codex's own command in a login's folder, its output passed on line by line. */
function runCodex(executable: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, io?: CliIo): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args, ...codexLoginArgs(env)], { cwd: homedir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    const timer = setTimeout(() => { terminateTree(child); resolve(124); }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => io?.stdout(line + '\n'));
    }
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (status) => { clearTimeout(timer); resolve(status ?? 1); });
  });
}

export function codexAccountDeps(executable: string): CodexAccountDeps {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  return {
    executable, store, home: agentmuxHome(), env: process.env,
    assertIdle: () => assertNoCodexTurn(store),
    signIn: (env, io) => runCodex(executable, ['login'], env, SIGN_IN_MS, io),
    signOut: async (env) => { await runCodex(executable, ['logout'], env, 30_000); },
  };
}

export async function runCodexAccounts(action: 'saved' | 'enroll' | 'switch' | 'remove', args: string[], json: boolean, io: CliIo, deps: CodexAccountDeps) {
  if (action === 'remove') {
    await removeCodex(deps, args[1], args[2]);
    io.stdout(json ? JSON.stringify({ removed: args[1] }) + '\n' : 'Removed Codex account ' + args[1] + '.\n');
    return 0;
  }
  if (action === 'switch') {
    const result = await switchCodex(deps, args[1]);
    io.stdout(json ? JSON.stringify(result) + '\n' : 'Codex workers use ' + result.id + (result.changed ? ' from their next turn.\n' : ' (already selected).\n'));
    return 0;
  }
  if (action === 'enroll') await enrollCodex(deps, io, args[1]);
  printRows(io, json, await codexRows(deps, json));
  return 0;
}
