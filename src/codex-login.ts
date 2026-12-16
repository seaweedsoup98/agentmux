import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { credentialFreeEnvironment } from './accounts.js';
import { ACCOUNT_PIN, copyShared, inside, isLinkTo, linkShared, withFolderLock } from './login-folder.js';
import { replaceFile } from './replace-file.js';
import { agentmuxHome } from './state.js';

/** Codex logins AgentMux keeps beside the Codex app's own (~/.codex, or CODEX_HOME), which it never
 * signs in, out or over. Each is a Codex home of its own, signed in once with Codex's own browser
 * sign-in, which Codex keeps there encrypted and renews; AgentMux never reads it. Its conversations,
 * sandbox and setup are the Codex app login's: those folders are linked into it, the settings copied
 * at every use and the database shared, so a thread continues under any login.
 *
 * A login's folder, <id>.<tag>, keeps its name for good: Codex finds the key of the encrypted sign-in
 * by the folder's path. Signing in again therefore makes a new folder. And Codex finds a thread by the
 * path it was started under, so the links to the conversations stay when the login goes. */

export const DEFAULT_LOGIN = 'default';
export const CODEX_LOGIN_ID = /^[a-z][a-z0-9-]{0,31}$/;
const FOLDER = /^([a-z][a-z0-9-]{0,31})\.[0-9a-f]{8}$/;
/** An account AgentMux 0.8.0 signed in itself, not through Codex. It has to sign in again. */
const OLD_LOGIN = /^([a-z][a-z0-9-]{0,31})\.json$/;
/** In a folder from its creation until its sign-in is confirmed. */
const SIGNING_IN = '.agentmux-signin';

/** What a thread needs to be found again, also after the login it was started under is removed. */
const CONVERSATIONS = ['sessions', 'archived_sessions', 'generated_images'] as const;
/** Always the Codex app login's, made there when missing. The writer locks keep two logins from writing
 * one thread at once. Windows has one set of sandbox users for every Codex home: a second home with a
 * sandbox setup of its own would change their passwords and break the Codex app's. */
const SHARED = [...CONVERSATIONS, 'thread-writer-locks', '.sandbox', '.sandbox-bin', '.sandbox-secrets'] as const;
/** The user's own setup, linked where it exists. */
const SETUP = ['skills', 'prompts', 'rules', 'agents', 'hooks'] as const;
const COPIED = ['AGENTS.md', 'AGENTS.override.md', 'hooks.json'] as const;

/** What a login's environment replaced, for AgentMux started inside it (leaveCodexLogin). */
const OWN_ENV = 'AGENTMUX_CODEX_OWN';

/** Arguments for every Codex that AgentMux runs in one of these environments; none for the Codex app login.
 * - The sign-in's store: in the user folder Codex reads ~/.codex/config.toml as that project's setup too,
 *   over the login's own copy.
 * - Codex's upkeep of the conversation files (both off by default in 0.177) locks one home only, so it
 *   stays with the Codex app login. */
export function codexLoginArgs(env: NodeJS.ProcessEnv | undefined): string[] {
  return env?.[OWN_ENV] === undefined ? [] : ['cli_auth_credentials_store=keyring',
    'features.local_thread_store_compression=false', 'features.background_paginated_rollout_migration=false'].flatMap((value) => ['-c', value]);
}

export function codexLoginsDir(home = agentmuxHome()): string {
  return join(home, 'codex-logins');
}

async function entries(home: string) {
  return readdir(codexLoginsDir(home), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
}

const exists = async (path: string) => Boolean(await lstat(path).catch(() => undefined));

/** The folder of every login, by ID. When signing in again was cut short after it was confirmed, the
 * folder it replaces is still there: the newer one is the login. */
async function loginFolders(home: string): Promise<Map<string, string>> {
  const found = new Map<string, { dir: string; at: number }>();
  for (const entry of await entries(home)) {
    const id = entry.isDirectory() ? FOLDER.exec(entry.name)?.[1] : undefined;
    if (!id) continue;
    const dir = join(codexLoginsDir(home), entry.name);
    const at = (await stat(join(dir, ACCOUNT_PIN)).catch(() => undefined))?.mtimeMs;
    if (at === undefined || await exists(join(dir, SIGNING_IN)) || at < (found.get(id)?.at ?? 0)) continue;
    found.set(id, { dir, at });
  }
  return new Map([...found].sort(([a], [b]) => a.localeCompare(b)).map(([id, { dir }]) => [id, dir]));
}

export async function codexLoginIds(home = agentmuxHome()): Promise<string[]> {
  return [...(await loginFolders(home)).keys()];
}

/** Accounts of AgentMux 0.8.0 that were not signed in again since. */
export async function oldCodexLoginIds(home = agentmuxHome()): Promise<string[]> {
  const folders = await loginFolders(home);
  return (await entries(home)).filter((e) => e.isFile()).map((e) => OLD_LOGIN.exec(e.name)?.[1])
    .filter((id): id is string => id !== undefined && id !== DEFAULT_LOGIN && !folders.has(id)).sort();
}

export async function codexLoginDir(id: string, home = agentmuxHome()): Promise<string> {
  const dir = (await loginFolders(home)).get(id);
  if (dir) return dir;
  throw new Error((await oldCodexLoginIds(home)).includes(id)
    ? 'it was added by AgentMux 0.8.0 and has to sign in once more' : 'it is not signed in');
}

/** The Codex app login's own home, whose conversations every login shares. */
export function codexBaseDir(env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): string {
  const dir = resolve(env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
  if (inside(dir, codexLoginsDir(home))) throw new Error('CODEX_HOME is an AgentMux account folder: ' + dir);
  return dir;
}

/** The user's config.toml with the sign-in kept encrypted in the folder (keyring), never in auth.json.
 * It is in the file, not only an argument, so that a Codex the worker starts finds the login too. */
function loginConfig(own = ''): string {
  return 'cli_auth_credentials_store = "keyring"\n' +
    own.replace(/^﻿/, '').replace(/^[ \t]*["']?cli_auth_credentials_store["']?[ \t]*=.*(?:\r?\n|$)/gm, '');
}

/** Link the shared folders into a login's folder and copy the settings into it. */
async function shareCodexSetup(dir: string, base: string): Promise<void> {
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) throw new Error('The Codex account folder is missing: ' + dir);
  const setup: string[] = [];
  for (const name of SETUP) if ((await stat(join(base, name)).catch(() => undefined))?.isDirectory()) setup.push(name);
  const names = [...SHARED, ...setup];
  const linked = async () => {
    for (const name of names) if (!await isLinkTo(join(dir, name), join(base, name)) || !await exists(join(base, name))) return false;
    return true;
  };
  if (!await linked()) {
    await withFolderLock(dir, async () => {
      for (const name of names) {
        if (!(await linkShared(join(dir, name), join(base, name))) && !setup.includes(name)) {
          throw new Error('This Codex account\'s ' + name + ' folder is not the shared one, so its threads would not continue: ' + join(dir, name));
        }
      }
    });
  }
  await copyShared(join(base, 'config.toml'), join(dir, 'config.toml'), loginConfig);
  for (const name of COPIED) await copyShared(join(base, name), join(dir, name));
}

/** The environment Codex runs in for a login folder, with its shared setup renewed. */
export async function codexFolderEnvironment(dir: string, env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<NodeJS.ProcessEnv> {
  const base = codexBaseDir(env, home);
  await shareCodexSetup(dir, base);
  const { CODEX_HOME, CODEX_SQLITE_HOME } = env;
  // The database is never linked: SQLite must see one path to it.
  return { ...credentialFreeEnvironment('codex', env), CODEX_HOME: dir, CODEX_SQLITE_HOME: CODEX_SQLITE_HOME || base,
    [OWN_ENV]: JSON.stringify({ CODEX_HOME, CODEX_SQLITE_HOME }) };
}

export async function codexLoginEnvironment(id: string, env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<NodeJS.ProcessEnv> {
  return codexFolderEnvironment(await codexLoginDir(id, home), env, home);
}

/** AgentMux started by a Codex worker runs in that login's environment. What it starts in turn, the
 * broker and other workers among them, belongs to the user's own: put the Codex home back first. */
export function leaveCodexLogin(env: NodeJS.ProcessEnv = process.env): void {
  const own = env[OWN_ENV];
  if (own === undefined) return;
  for (const name of [OWN_ENV, 'CODEX_HOME', 'CODEX_SQLITE_HOME']) delete env[name];
  Object.assign(env, JSON.parse(own));
}

/** A new folder for a login to be signed in to. It is not a login before installCodexLogin. */
export async function createCodexSignInFolder(id: string, env: NodeJS.ProcessEnv = process.env, home = agentmuxHome()): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  if (!CODEX_LOGIN_ID.test(id) || id === DEFAULT_LOGIN) throw new Error('Invalid Codex account ID: ' + id);
  const dir = join(codexLoginsDir(home), id + '.' + randomBytes(4).toString('hex'));
  await mkdir(codexLoginsDir(home), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  try {
    await writeFile(join(dir, SIGNING_IN), '');
    return { dir, env: await codexFolderEnvironment(dir, env, home) };
  } catch (error) { await removeCodexSignInFolder(dir).catch(() => undefined); throw error; }
}

/** Make a signed-in folder with its account pinned the login `id`, in place of the one it had. */
export async function installCodexLogin(id: string, dir: string, home = agentmuxHome()): Promise<void> {
  await unlink(join(dir, SIGNING_IN));
  await removeCodexLeftovers(home);
  await removeOldCodexLogin(id, home);
}

/** Delete what is in a folder, its links first, so nothing of the Codex app login is touched. A
 * process of that login may still hold a file open: what cannot be deleted goes the next time. */
async function emptyFolder(dir: string, keep: readonly string[]): Promise<void> {
  const names = (await readdir(dir)).filter((name) => !keep.includes(name));
  for (const name of names) if ((await lstat(join(dir, name))).isSymbolicLink()) await unlink(join(dir, name));
  let failed: unknown;
  for (const name of names) {
    const path = join(dir, name);
    if ((await lstat(path).catch(() => undefined))?.isSymbolicLink()) throw new Error('Could not unlink ' + path);
    await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
      if (['secrets', 'auth.json', ACCOUNT_PIN].includes(name)) failed = error;
    });
  }
  if (failed) throw failed;
}

/** The sign-in goes; the links to the conversations stay, for the threads started under it. */
async function retireFolder(dir: string): Promise<void> {
  await emptyFolder(dir, CONVERSATIONS);
}

export async function removeCodexLogin(id: string, home = agentmuxHome()): Promise<void> {
  const dir = (await loginFolders(home)).get(id);
  if (dir) await retireFolder(dir);
  await removeCodexLeftovers(home);
  await removeOldCodexLogin(id, home);
}

/** A sign-in that is not kept. No thread was started in it, so nothing of it stays. */
export async function removeCodexSignInFolder(dir: string): Promise<void> {
  if (!await exists(join(dir, SIGNING_IN))) throw new Error('Not a Codex sign-in folder: ' + dir);
  await emptyFolder(dir, [SIGNING_IN]);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

/** Sign-ins that did not finish, and what is left of replaced and removed logins. Only while no sign-in
 * runs (the selection lock). */
export async function removeCodexLeftovers(home = agentmuxHome()): Promise<void> {
  const logins = new Set((await loginFolders(home)).values());
  for (const entry of await entries(home)) {
    const dir = join(codexLoginsDir(home), entry.name);
    if (!entry.isDirectory() || !FOLDER.test(entry.name) || logins.has(dir)) continue;
    await (await exists(join(dir, SIGNING_IN)) ? removeCodexSignInFolder(dir) : retireFolder(dir)).catch(() => undefined);
  }
}

async function removeOldCodexLogin(id: string, home: string): Promise<void> {
  await rm(join(codexLoginsDir(home), id + '.json'), { force: true });
  if (!(await entries(home)).some((e) => e.isFile() && OLD_LOGIN.test(e.name))) await rm(join(codexLoginsDir(home), 'host-id'), { force: true });
}

/** Delete every login (uninstall --purge). True when links to conversations stay, in codexLoginsDir. */
export async function retireCodexLogins(home = agentmuxHome()): Promise<boolean> {
  for (const id of await codexLoginIds(home)) await removeCodexLogin(id, home);
  await removeCodexLeftovers(home);
  let links = false;
  for (const entry of await entries(home)) {
    if (entry.isDirectory() && FOLDER.test(entry.name)) links = true;
    else await rm(join(codexLoginsDir(home), entry.name), { recursive: true, force: true, maxRetries: 3 });
  }
  return links;
}

// ---------------------------------------------------------------------------------------------
// Selection: which login AgentMux's Codex workers use for their next turn. It sits beside the
// state file, like the worker records it applies to.

const selectionFile = (dir: string) => join(dir, 'codex-login');

export async function selectedCodexLogin(dir = agentmuxHome()): Promise<string | undefined> {
  const id = await readFile(selectionFile(dir), 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
  if (id === undefined) return undefined;
  if (id === DEFAULT_LOGIN || CODEX_LOGIN_ID.test(id)) return id;
  throw new Error('Invalid AgentMux Codex login selection.');
}

export async function chooseCodexLogin(id: string, dir = agentmuxHome()): Promise<void> {
  if (id !== DEFAULT_LOGIN && !CODEX_LOGIN_ID.test(id)) throw new Error('Invalid Codex account ID: ' + id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = selectionFile(dir), temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, id, { flag: 'wx', mode: 0o600 });
  try { await replaceFile(temp, path); }
  finally { await rm(temp, { force: true }); }
}
