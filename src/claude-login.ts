import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import lockfile from 'proper-lockfile';
import { credentialFreeEnvironment } from './accounts.js';
import { agentmuxHome } from './state.js';

/** Claude logins AgentMux keeps beside the Claude Code login (~/.claude, or CLAUDE_CONFIG_DIR).
 * Each is a Claude Code config folder of its own, signed in once with Claude Code's own browser
 * sign-in and renewed by Claude Code there, so a login is never kept in two places. Its
 * conversations and setup are the Claude Code login's: those folders are linked into it and the
 * settings copied at every use, so a worker switched to another login resumes its session. */

export const DEFAULT_LOGIN = 'default';
export const CLAUDE_LOGIN_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** Shared with the Claude Code login: the conversations and what resuming one needs, and the
 * user's own agents, commands, skills, hooks and plugins. The sign-in, its account record
 * (.claude.json) and per-process state stay in the login's folder. */
const SHARED = ['projects', 'file-history', 'todos', 'tasks', 'plans', 'shell-snapshots', 'session-env', 'paste-cache',
  'agents', 'commands', 'skills', 'hooks', 'plugins', 'output-styles', 'rules'] as const;
/** Files are copied, not linked: a file link needs Developer Mode on Windows. The Claude Code
 * login's copy is the one to edit. */
const COPIED = ['settings.json', 'CLAUDE.md', 'keybindings.json'] as const;
/** Which account a login folder was signed in to, as a salted fingerprint. */
const PIN = '.agentmux-account';

export function claudeLoginsDir(home = agentmuxHome()): string {
  return join(home, 'claude-logins');
}

export function claudeLoginDir(id: string, home = agentmuxHome()): string {
  if (!CLAUDE_LOGIN_ID.test(id) || id === DEFAULT_LOGIN) throw new Error('Invalid Claude account ID: ' + id);
  return join(claudeLoginsDir(home), id);
}

const clean = (p: string) => {
  const path = resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
};
const samePath = (a: string, b: string) => clean(a) === clean(b);
const inside = (path: string, folder: string) => clean(path) === clean(folder) || clean(path).startsWith(clean(folder) + sep);

/** The Claude Code login's own config folder, whose conversations every login shares. In a turn
 * under one of these logins, CLAUDE_CONFIG_DIR is that login's folder: its links lead back. */
export async function claudeBaseDir(env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<string> {
  const dir = resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'));
  if (!inside(dir, claudeLoginsDir(home))) return dir;
  const target = await readlink(join(dir, 'projects')).catch(() => undefined);
  const base = target ? dirname(resolve(target.replace(/^\\\\\?\\/, ''))) : undefined;
  return base && !inside(base, claudeLoginsDir(home)) ? base : join(homedir(), '.claude');
}

export async function claudeLoginIds(home = agentmuxHome()): Promise<string[]> {
  const entries = await readdir(claudeLoginsDir(home), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  return entries.filter((e) => e.isDirectory() && CLAUDE_LOGIN_ID.test(e.name) && e.name !== DEFAULT_LOGIN).map((e) => e.name).sort();
}

/** Whether every shared folder is linked to the Claude Code login's. Only reads. */
async function linked(dir: string, base: string): Promise<boolean> {
  for (const name of SHARED) {
    const path = join(dir, name);
    if (!(await lstat(path).catch(() => undefined))?.isSymbolicLink()) return false;
    if (!samePath(await readlink(path).catch(() => ''), join(base, name))) return false;
    if (!(await lstat(join(base, name)).catch(() => undefined))?.isDirectory()) return false;
  }
  return true;
}

/** Link one shared folder; true when it now is the Claude Code login's. Runs under the folder's lock. */
async function linkShared(path: string, target: string): Promise<boolean> {
  await mkdir(target, { recursive: true });
  const stat = await lstat(path).catch(() => undefined);
  if (stat?.isSymbolicLink()) {
    if (samePath(await readlink(path), target)) return true;
    await unlink(path);
  } else if (stat?.isDirectory()) {
    // Made by Claude Code before it was linked: an empty one is replaced, one with files kept.
    if ((await readdir(path)).length) return false;
    await rmdir(path);
  } else if (stat) return false;
  await symlink(target, path, 'junction');
  return true;
}

/** Link the shared folders into a login's folder and copy the settings into it. Only one caller
 * at a time changes a folder's links: on Windows a junction is a plain folder for a moment. */
async function shareClaudeSetup(dir: string, base: string): Promise<void> {
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) throw new Error('The Claude account folder is missing: ' + dir);
  if (!(await linked(dir, base))) {
    const release = await lockfile.lock(dir, { realpath: false, stale: 30_000, retries: { retries: 100, factor: 1, minTimeout: 50, maxTimeout: 50 } });
    try {
      for (const name of SHARED) {
        if (!(await linkShared(join(dir, name), join(base, name))) && name === 'projects') {
          throw new Error('This Claude account\'s conversation folder is not the shared one, so its sessions would not continue: ' + join(dir, name));
        }
      }
    } finally { await release(); }
  }
  for (const name of COPIED) {
    const from = join(base, name), to = join(dir, name);
    if ((await lstat(to).catch(() => undefined))?.isSymbolicLink()) await unlink(to);
    const want = await readFile(from).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
    const have = await readFile(to).catch(() => undefined);
    if (want === undefined ? have === undefined : have !== undefined && want.equals(have)) continue;
    const temp = to + '.' + randomUUID() + '.tmp';
    try {
      // Not set up in the Claude Code login: not in this one either.
      if (want === undefined) await rm(to, { force: true });
      else {
        await writeFile(temp, want, { flag: 'wx' });
        await rename(temp, to);
      }
    } catch (error) {
      await rm(temp, { force: true });
      // Held open by a running turn of this login: the next turn copies it again.
      if (!['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}

/** What the Claude desktop app tells the Claude Code it starts about its own account and sign-in.
 * A turn under another login carries none of it. */
const HOST_ACCOUNT = /^CLAUDE_CODE_(USER_EMAIL|ORGANIZATION_UUID|ACCOUNT_UUID|SDK_HAS_HOST_AUTH_REFRESH|SDK_HAS_OAUTH_REFRESH|SESSION_ACCESS_TOKEN)$/i;

/** The environment Claude Code runs in for a login folder, with its shared setup renewed. */
export async function claudeFolderEnvironment(dir: string, env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<NodeJS.ProcessEnv> {
  await shareClaudeSetup(dir, await claudeBaseDir(env, home));
  const own = Object.fromEntries(Object.entries(credentialFreeEnvironment('claude', env)).filter(([key]) => !HOST_ACCOUNT.test(key)));
  return { ...own, CLAUDE_CONFIG_DIR: dir };
}

export function claudeLoginEnvironment(id: string, env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<NodeJS.ProcessEnv> {
  return claudeFolderEnvironment(claudeLoginDir(id, home), env, home);
}

/** A new, empty login folder, its shared folders linked before Claude Code first runs in it. */
export async function createClaudeLogin(id: string, env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<string> {
  const dir = claudeLoginDir(id, home);
  await mkdir(claudeLoginsDir(home), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  try { await claudeFolderEnvironment(dir, env, home); }
  catch (error) { await removeClaudeFolder(dir).catch(() => undefined); throw error; }
  return dir;
}

/** A folder to sign in to before it becomes a login. Its name is never a login ID. */
export async function createClaudeSignInFolder(env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = join(claudeLoginsDir(home), '.signin-' + randomUUID().slice(0, 8));
  await mkdir(claudeLoginsDir(home), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  try { return { dir, env: await claudeFolderEnvironment(dir, env, home) }; }
  catch (error) { await removeClaudeFolder(dir).catch(() => undefined); throw error; }
}

/** Make a signed-in folder login `id`. The folder it replaces is deleted. */
export async function installClaudeLogin(id: string, from: string, home = agentmuxHome()): Promise<void> {
  const dir = claudeLoginDir(id, home);
  const old = (await lstat(dir).catch(() => undefined)) ? join(claudeLoginsDir(home), '.old-' + id + '-' + randomUUID().slice(0, 8)) : undefined;
  if (old) await rename(dir, old);
  try { await rename(from, dir); }
  catch (error) {
    if (old) await rename(old, dir).catch(() => undefined);
    throw error;
  }
  // What is left of it is never a login, and goes with the next sign-in.
  if (old) await removeClaudeFolder(old).catch(() => undefined);
}

/** Folders of sign-ins that did not finish. Only while no sign-in runs (the selection lock). */
export async function removeClaudeSignInLeftovers(home = agentmuxHome()): Promise<void> {
  const names = await readdir(claudeLoginsDir(home)).catch(() => [] as string[]);
  for (const name of names) {
    if (/^\.(signin|old)-/.test(name) && !name.endsWith('.lock')) await removeClaudeFolder(join(claudeLoginsDir(home), name)).catch(() => undefined);
  }
}

/** Delete a login folder. The links go first, so nothing of the Claude Code login is touched. */
async function removeClaudeFolder(dir: string): Promise<void> {
  const entries = await readdir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
  if (!entries) return;
  for (const name of entries) {
    const path = join(dir, name);
    if ((await lstat(path)).isSymbolicLink()) await unlink(path);
  }
  for (const name of await readdir(dir)) {
    if ((await lstat(join(dir, name))).isSymbolicLink()) throw new Error('Could not unlink ' + join(dir, name) + '. Nothing was deleted.');
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function removeClaudeLogin(id: string, home = agentmuxHome()): Promise<void> {
  return removeClaudeFolder(claudeLoginDir(id, home));
}

export function removeClaudeSignInFolder(dir: string, home = agentmuxHome()): Promise<void> {
  if (!inside(dir, claudeLoginsDir(home)) || samePath(dir, claudeLoginsDir(home))) throw new Error('Not a Claude sign-in folder: ' + dir);
  return removeClaudeFolder(dir);
}

const accountFingerprint = (salt: string, identity: string, organization?: string) =>
  createHash('sha256').update(JSON.stringify([salt, identity.trim().toLowerCase(), (organization ?? '').toLowerCase()])).digest('hex');

/** Remember which account a folder was signed in to, so signing in again can check it even
 * when the folder is signed out by then. No account identifier is stored. */
export async function pinClaudeAccount(dir: string, identity: string, organization?: string): Promise<void> {
  const salt = randomUUID();
  await writeFile(join(dir, PIN), JSON.stringify({ salt, account: accountFingerprint(salt, identity, organization) }), { mode: 0o600 });
}

/** True or false when the folder knows its account; undefined when it does not. */
export async function isPinnedClaudeAccount(dir: string, identity: string, organization?: string): Promise<boolean | undefined> {
  const pin = await readFile(join(dir, PIN), 'utf8').then((s) => JSON.parse(s) as { salt?: unknown; account?: unknown }).catch(() => undefined);
  if (typeof pin?.salt !== 'string' || typeof pin.account !== 'string') return undefined;
  return accountFingerprint(pin.salt, identity, organization) === pin.account;
}

// ---------------------------------------------------------------------------------------------
// Selection: which login AgentMux's Claude workers use for their next turn. It sits beside the
// state file, like the worker records it applies to.

const selectionFile = (dir: string) => join(dir, 'claude-login');

export async function selectedClaudeLogin(dir = agentmuxHome()): Promise<string | undefined> {
  const id = await readFile(selectionFile(dir), 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
  if (id === undefined) return undefined;
  if (id === DEFAULT_LOGIN || CLAUDE_LOGIN_ID.test(id)) return id;
  throw new Error('Invalid AgentMux Claude account selection.');
}

export async function chooseClaudeLogin(id: string, dir = agentmuxHome()): Promise<void> {
  if (id !== DEFAULT_LOGIN && !CLAUDE_LOGIN_ID.test(id)) throw new Error('Invalid Claude account ID: ' + id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = selectionFile(dir), temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, id, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}
