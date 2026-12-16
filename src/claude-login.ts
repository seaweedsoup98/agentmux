import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { credentialFreeEnvironment } from './accounts.js';
import { copyShared, inside, isLinkTo, linkShared, samePath, withFolderLock } from './login-folder.js';
import { replaceFile } from './replace-file.js';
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

export function claudeLoginsDir(home = agentmuxHome()): string {
  return join(home, 'claude-logins');
}

export function claudeLoginDir(id: string, home = agentmuxHome()): string {
  if (!CLAUDE_LOGIN_ID.test(id) || id === DEFAULT_LOGIN) throw new Error('Invalid Claude account ID: ' + id);
  return join(claudeLoginsDir(home), id);
}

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
    if (!await isLinkTo(join(dir, name), join(base, name))) return false;
    if (!(await lstat(join(base, name)).catch(() => undefined))?.isDirectory()) return false;
  }
  return true;
}

/** Link the shared folders into a login's folder and copy the settings into it. */
async function shareClaudeSetup(dir: string, base: string): Promise<void> {
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) throw new Error('The Claude account folder is missing: ' + dir);
  if (!(await linked(dir, base))) {
    await withFolderLock(dir, async () => {
      for (const name of SHARED) {
        if (!(await linkShared(join(dir, name), join(base, name))) && name === 'projects') {
          throw new Error('This Claude account\'s conversation folder is not the shared one, so its sessions would not continue: ' + join(dir, name));
        }
      }
    });
  }
  for (const name of COPIED) await copyShared(join(base, name), join(dir, name));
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
  try { await replaceFile(temp, path); }
  finally { await rm(temp, { force: true }); }
}
