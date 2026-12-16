import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import lockfile from 'proper-lockfile';
import { agentmuxHome } from './state.js';

/** AGY logins. `windows` is AGY's own login, in Windows Credential Manager: the one the AGY CLI and
 * Antigravity use, which AgentMux never signs in, out or over. Every login AgentMux adds is a folder
 * of its own under ~/.agentmux/agy-logins that AGY runs in as the Windows user folder: AGY keeps its
 * file login only there (USERPROFILE), signs it in once and renews it. AgentMux never reads or moves
 * its token. The folder also keeps the login safe: AGY deletes the file login of the user folder it
 * runs in whenever it renews the Windows login's token (seen in 1.5.31).
 * Its conversations and setup are the user's own: those folders are linked into it and the settings
 * copied at every use, so a worker switched to another login resumes its conversation.
 * `file` is the file login of AgentMux 0.8.0, in the user's own folder, still usable while AGY keeps it. */

export const WINDOWS_LOGIN = 'windows';
export const LEGACY_FILE_LOGIN = 'file';
export const AGY_LOGIN_ID = /^[a-z][a-z0-9-]{0,31}$/;
export type AgyLogin = string;

export const isAgyFolderLogin = (id: string) => AGY_LOGIN_ID.test(id) && id !== WINDOWS_LOGIN && id !== LEGACY_FILE_LOGIN;

/** Linked to the user's own: AGY's setup (MCP servers, skills, agents, plugins, hooks), the runtime of
 * its sandbox, and the conversations with what resuming one needs. The sign-in and per-process state
 * (logs, caches, the conversation list) stay in the login's folder. */
const LINKED = [
  ['.gemini', 'config'], ['.gemini', 'sandbox'],
  ['.gemini', 'antigravity-cli', 'conversations'], ['.gemini', 'antigravity-cli', 'brain'], ['.gemini', 'antigravity-cli', 'implicit'],
  ['.gemini', 'antigravity-cli', 'annotations'], ['.gemini', 'antigravity-cli', 'knowledge'],
] as const;
/** Copied, not linked: a file link needs Developer Mode on Windows. The user's own copy is the one to edit. */
const COPIED = [['.gemini', 'settings.json'], ['.gemini', 'antigravity-cli', 'settings.json']] as const;

export function agyLoginsDir(home = agentmuxHome()): string {
  return join(home, 'agy-logins');
}

export function agyLoginDir(id: string, home = agentmuxHome()): string {
  if (!isAgyFolderLogin(id)) throw new Error('Invalid AGY account ID: ' + id);
  return join(agyLoginsDir(home), id);
}

export async function agyLoginIds(home = agentmuxHome()): Promise<string[]> {
  const entries = await readdir(agyLoginsDir(home), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  return entries.filter((e) => e.isDirectory() && isAgyFolderLogin(e.name)).map((e) => e.name).sort();
}

const clean = (p: string) => {
  const path = resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
};
const samePath = (a: string, b: string) => clean(a) === clean(b);
const inside = (path: string, folder: string) => clean(path) === clean(folder) || clean(path).startsWith(clean(folder) + sep);

/** The user's own folder. In a turn under one of these logins the user folder is the login's, and
 * HOME is the user's own (see agyFolderEnvironment). */
export function agyUserFolder(env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): string {
  const own = homedir();
  if (!inside(own, agyLoginsDir(home))) return own;
  if (env.HOME && !inside(env.HOME, agyLoginsDir(home))) return env.HOME;
  throw new Error('Cannot find your own user folder from an AGY account folder.');
}

/** Link one folder; true when it now is the user's own. Runs under the folder's lock. */
async function linkShared(path: string, target: string): Promise<boolean> {
  await mkdir(target, { recursive: true });
  const stat = await lstat(path).catch(() => undefined);
  if (stat?.isSymbolicLink()) {
    if (samePath(await readlink(path), target)) return true;
    await unlink(path);
  } else if (stat?.isDirectory()) {
    // Made by AGY before it was linked: an empty one is replaced, one with files kept.
    if ((await readdir(path)).length) return false;
    await rmdir(path);
  } else if (stat) return false;
  await mkdir(join(path, '..'), { recursive: true });
  await symlink(target, path, 'junction');
  return true;
}

async function linked(dir: string, user: string): Promise<boolean> {
  for (const parts of LINKED) {
    const path = join(dir, ...parts);
    if (!(await lstat(path).catch(() => undefined))?.isSymbolicLink()) return false;
    if (!samePath(await readlink(path).catch(() => ''), join(user, ...parts))) return false;
  }
  return true;
}

/** Link the shared folders into a login's folder and copy the settings into it. Only one caller at
 * a time changes a folder's links: on Windows a junction is a plain folder for a moment. */
async function shareAgySetup(dir: string, user: string): Promise<void> {
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) throw new Error('The AGY account folder is missing: ' + dir);
  if (!(await linked(dir, user))) {
    await mkdir(join(dir, '.gemini', 'antigravity-cli'), { recursive: true });
    const release = await lockfile.lock(dir, { realpath: false, stale: 30_000, retries: { retries: 100, factor: 1, minTimeout: 50, maxTimeout: 50 } });
    try {
      for (const parts of LINKED) {
        if (!(await linkShared(join(dir, ...parts), join(user, ...parts))) && parts[parts.length - 1] === 'conversations') {
          throw new Error('This AGY account\'s conversation folder is not the shared one, so its conversations would not continue: ' + join(dir, ...parts));
        }
      }
    } finally { await release(); }
  }
  for (const parts of COPIED) {
    const from = join(user, ...parts), to = join(dir, ...parts);
    const want = await readFile(from).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
    const have = await readFile(to).catch(() => undefined);
    if (want === undefined ? have === undefined : have !== undefined && want.equals(have)) continue;
    const temp = to + '.' + randomUUID() + '.tmp';
    try {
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

/** Names the login an AGY environment is for, so AgentMux started inside it can leave it. */
export const AGY_LOGIN_ENV = 'AGENTMUX_AGY_LOGIN';
const REPLACED = ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', AGY_LOGIN_ENV, 'SSH_TTY', 'SSH_CONNECTION', 'SSH_CLIENT'];

/** The environment of AGY's own login, or of the 0.8.0 file login in the user's own folder. */
export function agyEnvironment(id: typeof WINDOWS_LOGIN | typeof LEGACY_FILE_LOGIN, base = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !REPLACED.includes(key.toUpperCase())));
  if (id === LEGACY_FILE_LOGIN) Object.assign(env, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', [AGY_LOGIN_ENV]: LEGACY_FILE_LOGIN });
  return env;
}

/** Which login an environment from agyLoginEnvironment is for. */
export function agyLoginOf(env: NodeJS.ProcessEnv): AgyLogin {
  const id = Object.entries(env).find(([key]) => key.toUpperCase() === AGY_LOGIN_ENV)?.[1];
  return id && AGY_LOGIN_ID.test(id) ? id : WINDOWS_LOGIN;
}

/** AgentMux started by an AGY worker (as its MCP server) runs in that login's environment. What it
 * starts in turn, the broker and other agents' workers among them, belongs to the user's own: put
 * the user folder and AGY's storage back before anything reads them. */
export function leaveAgyLogin(env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): void {
  if (env[AGY_LOGIN_ENV] === undefined) return;
  delete env[AGY_LOGIN_ENV];
  delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  if (env.USERPROFILE && inside(env.USERPROFILE, agyLoginsDir(home)) && env.HOME && !inside(env.HOME, agyLoginsDir(home))) env.USERPROFILE = env.HOME;
}

/** The environment AGY runs in for a login's folder, with its shared setup renewed. What AGY starts
 * sees that folder as the user folder too; Git (HOME) and AgentMux (AGENTMUX_HOME) keep the user's own. */
async function agyFolderEnvironment(dir: string, id: string, base: NodeJS.ProcessEnv, home: string): Promise<NodeJS.ProcessEnv> {
  const user = agyUserFolder(base, home);
  await shareAgySetup(dir, user);
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => ![...REPLACED, 'USERPROFILE', 'HOME', 'AGENTMUX_HOME'].includes(key.toUpperCase())));
  return { ...env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', [AGY_LOGIN_ENV]: id, USERPROFILE: dir, HOME: user, AGENTMUX_HOME: home };
}

export function agyLoginEnvironment(id: string, base: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<NodeJS.ProcessEnv> {
  if (id === WINDOWS_LOGIN || id === LEGACY_FILE_LOGIN) return Promise.resolve(agyEnvironment(id, base));
  return agyFolderEnvironment(agyLoginDir(id, home), id, base, home);
}

/** A folder to sign in to before it becomes a login. Its name is never a login ID. */
export async function createAgySignInFolder(base: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = join(agyLoginsDir(home), '.signin-' + randomUUID().slice(0, 8));
  await mkdir(agyLoginsDir(home), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  try { return { dir, env: await agyFolderEnvironment(dir, 'signin', base, home) }; }
  catch (error) { await removeAgyFolder(dir).catch(() => undefined); throw error; }
}

/** Make a signed-in folder login `id`. The folder it replaces is deleted. */
export async function installAgyLogin(id: string, from: string, home = agentmuxHome()): Promise<void> {
  const dir = agyLoginDir(id, home);
  const old = (await lstat(dir).catch(() => undefined)) ? join(agyLoginsDir(home), '.old-' + id + '-' + randomUUID().slice(0, 8)) : undefined;
  if (old) await rename(dir, old);
  try { await rename(from, dir); }
  catch (error) {
    if (old) await rename(old, dir).catch(() => undefined);
    throw error;
  }
  if (old) await removeAgyFolder(old).catch(() => undefined);
}

/** Folders of sign-ins that did not finish. Only while no sign-in runs (the selection lock). */
export async function removeAgySignInLeftovers(home = agentmuxHome()): Promise<void> {
  const names = await readdir(agyLoginsDir(home)).catch(() => [] as string[]);
  for (const name of names) {
    if (/^\.(signin|old)-/.test(name) && !name.endsWith('.lock')) await removeAgyFolder(join(agyLoginsDir(home), name)).catch(() => undefined);
  }
}

async function hasLink(dir: string): Promise<boolean> {
  for (const name of await readdir(dir)) {
    const stat = await lstat(join(dir, name));
    if (stat.isSymbolicLink() || (stat.isDirectory() && await hasLink(join(dir, name)))) return true;
  }
  return false;
}

/** Delete a login folder. The links go first, so nothing of the user's own is touched. */
async function removeAgyFolder(dir: string): Promise<void> {
  if (!(await lstat(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; }))) return;
  for (const parts of LINKED) {
    const path = join(dir, ...parts);
    if ((await lstat(path).catch(() => undefined))?.isSymbolicLink()) await unlink(path);
  }
  if (await hasLink(dir)) throw new Error('Could not unlink every shared folder in ' + dir + '. Nothing was deleted.');
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function removeAgyLogin(id: string, home = agentmuxHome()): Promise<void> {
  return removeAgyFolder(agyLoginDir(id, home));
}

export function removeAgySignInFolder(dir: string, home = agentmuxHome()): Promise<void> {
  if (!inside(dir, agyLoginsDir(home)) || samePath(dir, agyLoginsDir(home))) throw new Error('Not an AGY sign-in folder: ' + dir);
  return removeAgyFolder(dir);
}

// ---------------------------------------------------------------------------------------------
// Selection: which login AgentMux's AGY workers use for their next turn.

const selection = (home = agentmuxHome()) => join(home, 'agy-login');

export async function selectedAgyLogin(home = agentmuxHome()): Promise<AgyLogin | undefined> {
  const id = await readFile(selection(home), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (id === undefined || id === WINDOWS_LOGIN || AGY_LOGIN_ID.test(id)) return id;
  throw new Error('Invalid AgentMux agy login selection.');
}

export async function chooseAgyLogin(id: AgyLogin, home = agentmuxHome()) {
  if (!AGY_LOGIN_ID.test(id)) throw new Error('Invalid AGY account ID: ' + id);
  await mkdir(home, { recursive: true });
  const path = selection(home);
  const temp = path + '.' + randomUUID();
  await writeFile(temp, id, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

/** The environment AgentMux's AGY workers run in: the selected login's. Outside a local Windows
 * session, or with storage chosen by the caller, it stays as it is. */
export async function selectedAgyEnvironment(base = process.env) {
  if (process.platform !== 'win32' || base.SSH_TTY || base.SSH_CONNECTION || base.SSH_CLIENT || base.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) return base;
  const id = await selectedAgyLogin();
  return id ? agyLoginEnvironment(id, base) : base;
}
