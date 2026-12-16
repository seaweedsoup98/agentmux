import spawn from 'cross-spawn';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_ACCOUNT, nativeDefaultUsageScope, selectAccount } from '../accounts.js';
import {
  CLAUDE_LOGIN_ID, DEFAULT_LOGIN, chooseClaudeLogin, claudeLoginDir, claudeLoginEnvironment, claudeLoginIds, createClaudeSignInFolder,
  installClaudeLogin, removeClaudeLogin, removeClaudeSignInFolder, removeClaudeSignInLeftovers, selectedClaudeLogin,
} from '../claude-login.js';
import { isPinnedAccount, pinAccount } from '../login-folder.js';
import { terminateTree } from '../process.js';
import { profileKey } from '../discovery.js';
import { forgetProfileUsage, rememberUsage, usageKey } from '../provider-health.js';
import { loginProfile } from '../saved-login.js';
import { StateStore, agentmuxHome } from '../state.js';
import { readClaudeUsage, readSubscriptionIdentity } from '../usage.js';
import { loginUsageView } from './native-accounts.js';
import type { CliIo } from './types.js';

/** `accounts saved|enroll|switch|remove claude`. The default account is the Claude Code login
 * (~/.claude), which AgentMux never signs in, out or over. Other accounts are Claude Code config
 * folders of AgentMux's own, each signed in once with Claude Code's own browser sign-in and kept
 * signed in by Claude Code there. A switch only changes which login AgentMux's Claude workers use
 * from their next turn; their conversations are shared, so a session continues. */

export interface ClaudeAccountRow {
  id: string; email?: string; selected: boolean; status: string; loginExpiresAt?: string;
  usage?: ReturnType<typeof loginUsageView>;
}

export interface ClaudeAccountDeps {
  executable: string;
  store: StateStore;
  /** Where the login folders are (per Windows user, like the Codex sign-ins). */
  home: string;
  /** The environment of the Claude Code login, as AgentMux workers have it. */
  env: NodeJS.ProcessEnv;
  /** Throws when AgentMux has a Claude turn running. */
  assertIdle(): Promise<void>;
  /** Claude Code's own sign-in, in the login's folder. Resolves with its exit code. */
  signIn(env: NodeJS.ProcessEnv, io: CliIo, email?: string): Promise<number>;
  signOut(env: NodeJS.ProcessEnv): Promise<void>;
}

const SIGN_IN_MS = 6 * 60_000 + 30_000;
/** The browser signs in with whichever claude.ai account it is already signed in to. */
const BROWSER_HINT = ' If your browser is signed in to claude.ai with that account, sign out of claude.ai there (or switch accounts) first, then try again.';

const selectionDir = (deps: ClaudeAccountDeps) => dirname(deps.store.path);

async function loginEnv(deps: ClaudeAccountDeps, id: string) {
  return id === DEFAULT_LOGIN ? deps.env : claudeLoginEnvironment(id, deps.env, deps.home);
}

interface Login { state: 'ready' | 'required' | 'unknown'; identity?: string; organization?: string; loginExpiresAt?: string }

/** One login, as Claude Code reports it there. The organization is part of who it is. */
async function readLogin(deps: ClaudeAccountDeps, env: NodeJS.ProcessEnv): Promise<Login> {
  return readSubscriptionIdentity('claude', deps.executable, env).catch((): Login => ({ state: 'unknown' }));
}
const sameAccount = (a: Login, b: Login) =>
  Boolean(a.identity) && a.identity === b.identity && (a.organization ?? '').toLowerCase() === (b.organization ?? '').toLowerCase();
const expired = (login: { loginExpiresAt?: string }) => login.loginExpiresAt !== undefined && Date.parse(login.loginExpiresAt) <= Date.now();

const usageProfile = (deps: ClaudeAccountDeps, id: string) => loginProfile(profileKey('claude', deps.env), id);

/** A row with the login's current plan usage, read from Claude Code in that login's folder. What
 * was read is kept per account, so a row whose read fails shows what was last seen. */
async function readRow(deps: ClaudeAccountDeps, id: string, selected: boolean, withUsage: boolean): Promise<ClaudeAccountRow> {
  let env: NodeJS.ProcessEnv;
  try { env = await loginEnv(deps, id); }
  catch (error) { return { id, selected, status: 'unreadable: ' + (error as Error).message }; }
  const profile = selectAccount(await deps.store.load(), 'claude', DEFAULT_ACCOUNT);
  const scoped = () => nativeDefaultUsageScope(deps.store, profile, deps.executable, deps.env, env)
    .catch(() => ({ state: 'unknown' as const, identity: undefined, loginExpiresAt: undefined, scope: undefined }));
  const login = await scoped();
  const row: ClaudeAccountRow = {
    id, selected,
    ...('identity' in login && login.identity ? { email: login.identity } : {}),
    status: login.state === 'verified' && !expired(login) ? 'ready' : login.state === 'required' || expired(login) ? 'sign-in required'
      : id === DEFAULT_LOGIN ? 'Claude Code login not confirmed' : 'unknown',
    ...('loginExpiresAt' in login && login.loginExpiresAt ? { loginExpiresAt: login.loginExpiresAt } : {}),
  };
  const scope = 'scope' in login ? login.scope : undefined;
  if (!withUsage || !scope) return row;
  const read = row.status === 'ready' ? await readClaudeUsage(deps.executable, 15_000, homedir(), env) : undefined;
  // Kept only when the same login answered before and after: one signed in meanwhile is another account.
  const again = read?.snapshot ? await scoped() : undefined;
  if (read?.snapshot && again && 'scope' in again && again.scope === scope) {
    const snapshot = read.snapshot;
    // Kept for the login as a usage refresh keeps it; the Claude Code login's is the profile's.
    await deps.store.updateUsage((usage) => rememberUsage(usage, snapshot, id === DEFAULT_LOGIN ? undefined : usageProfile(deps, id), scope));
  }
  const usage = loginUsageView('claude', (await deps.store.usage())[usageKey('claude', scope)]);
  return { ...row, ...(usage ? { usage } : {}) };
}

export async function claudeRows(deps: ClaudeAccountDeps, withUsage = false): Promise<ClaudeAccountRow[]> {
  const selected = await selectedClaudeLogin(selectionDir(deps)) ?? DEFAULT_LOGIN;
  const ids = [DEFAULT_LOGIN, ...await claudeLoginIds(deps.home)];
  // Each login answers for itself, at the same time.
  return Promise.all(ids.map((id) => readRow(deps, id, id === selected, withUsage)));
}

export async function claudeLoginEmail(deps: ClaudeAccountDeps, id = DEFAULT_LOGIN): Promise<string | undefined> {
  return (await readLogin(deps, await loginEnv(deps, id))).identity;
}

function printRows(io: CliIo, json: boolean, rows: ClaudeAccountRow[]) {
  io.stdout(json ? JSON.stringify(rows, null, 2) + '\n'
    : rows.map((r) => (r.selected ? '* ' : '  ') + r.id + '  ' + (r.email ?? '-') + (r.id === DEFAULT_LOGIN ? '  (Claude Code login)' : '') +
      (r.status === 'ready' ? '' : '  [' + r.status + ']')).join('\n') + '\n');
}

function nextId(ids: string[]): string {
  for (let n = 1; ; n++) if (!ids.includes('claude-' + n)) return 'claude-' + n;
}

/** Add an account, or sign an existing one in again. The sign-in goes to a folder of its own, which
 * becomes the login only when it is the account wanted: a login that still works is never lost. */
export async function enrollClaude(deps: ClaudeAccountDeps, io: CliIo, requested?: string, email?: string): Promise<string> {
  if (requested !== undefined && (!CLAUDE_LOGIN_ID.test(requested) || requested === DEFAULT_LOGIN)) {
    throw new Error('Choose an account ID that starts with a lowercase letter and is not "default". The default account is your Claude Code login.');
  }
  await removeClaudeSignInLeftovers(deps.home);
  const ids = await claudeLoginIds(deps.home);
  const existing = requested && ids.includes(requested) ? requested : undefined;
  const id = existing ?? requested ?? nextId(ids);
  const others = await Promise.all([DEFAULT_LOGIN, ...ids.filter((i) => i !== id)].map(async (i): Promise<Login & { id: string }> => {
    try { return { id: i, ...await readLogin(deps, await loginEnv(deps, i)) }; }
    catch { return { id: i, state: 'unknown' }; }
  }));
  const original = others[0];
  const previous = existing ? await loginEnv(deps, id).then((env) => readLogin(deps, env), (): Login => ({ state: 'unknown' })) : undefined;
  const folder = await createClaudeSignInFolder(deps.env, deps.home);
  let attempted = false, kept = false;
  try {
    io.stdout('AgentMux · Sign in with Claude in your browser to ' + (existing ? 'sign in to Claude account ' + id + ' again' : 'add Claude account ' + id) + '.\n');
    const code = await deps.signIn(folder.env, io, email ?? previous?.identity);
    attempted = true;
    const after = await readLogin(deps, folder.env);
    const unchanged = existing ? ' Account ' + id + ' was not changed.' : ' Nothing was added.';
    if (code !== 0 || after.state !== 'ready' || !after.identity) throw new Error('Claude Code did not confirm a subscription sign-in.' + unchanged);
    const pinned = existing ? await isPinnedAccount(claudeLoginDir(id, deps.home), after.identity, after.organization) : undefined;
    if (pinned === false || (pinned === undefined && previous?.identity && !sameAccount(after, previous))) {
      throw new Error('The browser signed in to a different Claude account than ' + id + '.' + unchanged + BROWSER_HINT);
    }
    const duplicate = others.find((o) => sameAccount(o, after));
    if (duplicate) {
      throw new Error('That Claude account is already ' + (duplicate.id === DEFAULT_LOGIN ? 'your Claude Code login' : 'account ' + duplicate.id) + '.' + unchanged + BROWSER_HINT);
    }
    await pinAccount(folder.dir, after.identity, after.organization);
    // The folder it replaces may be the one a turn runs in.
    if (existing) await deps.assertIdle();
    await installClaudeLogin(id, folder.dir, deps.home);
    kept = true;
    // A removed account may have had this ID: its usage is not this one's.
    if (!existing) await deps.store.updateUsage((usage) => forgetProfileUsage(usage, 'claude', usageProfile(deps, id)));
  } finally {
    if (!kept) {
      // A sign-in that is not kept ends here too, not only on this computer.
      if (attempted) await deps.signOut(folder.env).catch(() => undefined);
      await removeClaudeSignInFolder(folder.dir, deps.home).catch(() => undefined);
    }
  }
  const now = await readLogin(deps, deps.env);
  if (original.identity && !sameAccount(now, original)) {
    throw new Error('Saved Claude account ' + id + ', but the Claude Code login could not be confirmed unchanged. Check it before continuing.');
  }
  io.stdout('Saved Claude account ' + id + '. Claude Code login unchanged' + ((await selectedClaudeLogin(selectionDir(deps)) ?? DEFAULT_LOGIN) === id ? '.' : '; selection unchanged.') + '\n');
  return id;
}

/** Choose the login AgentMux's Claude workers use from their next turn. A running turn finishes
 * with the login it started with, so nothing has to stop. */
export async function switchClaude(deps: ClaudeAccountDeps, selector: string): Promise<{ changed: boolean; id: string }> {
  const ids = [DEFAULT_LOGIN, ...await claudeLoginIds(deps.home)];
  if (!ids.includes(selector)) throw new Error('Select one account by ID from agentmux accounts saved claude.');
  const before = await selectedClaudeLogin(selectionDir(deps)) ?? DEFAULT_LOGIN;
  if (before === selector) return { changed: false, id: selector };
  // Back to the Claude Code login is always possible: it is how workers ran before any of this.
  const login = selector === DEFAULT_LOGIN ? undefined : await readLogin(deps, await loginEnv(deps, selector));
  if (login && (login.state !== 'ready' || expired(login))) {
    throw new Error('Claude account ' + selector + ' is not signed in' +
      (login.state === 'unknown' ? ' or could not be checked' : '') + '. Selection unchanged: ' + before + '.');
  }
  await chooseClaudeLogin(selector, selectionDir(deps));
  if ((await selectedClaudeLogin(selectionDir(deps))) !== selector) throw new Error('Could not confirm the new selection. Check agentmux accounts saved claude.');
  return { changed: true, id: selector };
}

export async function removeClaude(deps: ClaudeAccountDeps, id: string, email?: string): Promise<void> {
  if (id === DEFAULT_LOGIN) throw new Error('AgentMux does not remove the Claude Code login. Sign out in Claude Code itself.');
  if (!(await claudeLoginIds(deps.home)).includes(id)) throw new Error('No Claude account ' + id + '. Refresh the account list.');
  if ((await selectedClaudeLogin(selectionDir(deps)) ?? DEFAULT_LOGIN) === id) throw new Error('Select another account before removing ' + id + '.');
  const env = await loginEnv(deps, id);
  if (email) {
    const login = await readLogin(deps, env);
    if (login.identity && login.identity !== email.trim().toLowerCase()) throw new Error('Account ' + id + ' changed. Refresh the account list.');
  }
  await deps.assertIdle();
  // End this folder's own sign-in where Claude can, then delete the folder.
  await deps.signOut(env).catch(() => undefined);
  await removeClaudeLogin(id, deps.home);
}

/** No AgentMux Claude turn may be running while a login's folder goes. */
export async function assertNoClaudeTurn(store: StateStore) {
  const state = await store.load();
  const busy = Object.values(state.jobs ?? {}).filter((job) => job.status === 'running' && job.provider === 'claude');
  if (busy.length) throw new Error(busy.length + ' AgentMux Claude turn(s) running. Wait for them to finish, or cancel them, before removing an account.');
}

/** Run Claude Code's own command in a login's folder, its output passed on line by line. Its input
 * stays open: the sign-in also offers to paste a code, and ends at once when its input does, before
 * the browser returns the sign-in. */
function runClaude(executable: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, io?: CliIo): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: homedir(), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    child.stdin?.on('error', () => undefined);
    child.once('exit', () => child.stdin?.destroy());
    const timer = setTimeout(() => { terminateTree(child); resolve(124); }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => io?.stdout(line + '\n'));
    }
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (status) => { clearTimeout(timer); resolve(status ?? 1); });
  });
}

export function claudeAccountDeps(executable: string): ClaudeAccountDeps {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  return {
    executable, store, home: agentmuxHome(), env: process.env,
    assertIdle: () => assertNoClaudeTurn(store),
    signIn: (env, io, email) => runClaude(executable, ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])], env, SIGN_IN_MS, io),
    signOut: async (env) => { await runClaude(executable, ['auth', 'logout'], env, 30_000); },
  };
}

export async function runClaudeAccounts(action: 'saved' | 'enroll' | 'switch' | 'remove', args: string[], json: boolean, io: CliIo, deps: ClaudeAccountDeps, email?: string) {
  if (action === 'remove') {
    await removeClaude(deps, args[1], args[2]);
    io.stdout(json ? JSON.stringify({ removed: args[1] }) + '\n' : 'Removed Claude account ' + args[1] + '.\n');
    return 0;
  }
  if (action === 'switch') {
    const result = await switchClaude(deps, args[1]);
    io.stdout(json ? JSON.stringify(result) + '\n' : 'Claude workers use ' + result.id + (result.changed ? ' from their next turn.\n' : ' (already selected).\n'));
    return 0;
  }
  if (action === 'enroll') await enrollClaude(deps, io, args[1], email);
  printRows(io, json, await claudeRows(deps, json));
  return 0;
}
