import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import lockfile from 'proper-lockfile';

/** What the login folders of every agent have in common (claude-login.ts, codex-login.ts, agy-login.ts):
 * each is a folder the agent is signed in to on its own, with the conversations and setup of the
 * agent's own login linked or copied into it. */

const clean = (p: string) => {
  const path = resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
};
export const samePath = (a: string, b: string) => clean(a) === clean(b);
export const inside = (path: string, folder: string) => samePath(path, folder) || clean(path).startsWith(clean(folder) + sep);

/** Whether `path` is a link to `target`. Only reads. */
export async function isLinkTo(path: string, target: string): Promise<boolean> {
  if (!(await lstat(path).catch(() => undefined))?.isSymbolicLink()) return false;
  return samePath(await readlink(path).catch(() => ''), target);
}

/** Link one shared folder (a junction: no Developer Mode needed), made at `target` when missing; true
 * when `path` now is that folder. Run it under the login folder's lock (withFolderLock). */
export async function linkShared(path: string, target: string): Promise<boolean> {
  await mkdir(target, { recursive: true });
  if (await isLinkTo(path, target)) return true;
  const stat = await lstat(path).catch(() => undefined);
  if (stat?.isSymbolicLink()) await unlink(path);
  else if (stat?.isDirectory()) {
    // Made by the agent before it was linked: an empty one is replaced, one with files kept.
    if ((await readdir(path)).length) return false;
    await rmdir(path);
  } else if (stat) return false;
  await mkdir(dirname(path), { recursive: true });
  await symlink(target, path, 'junction');
  return true;
}

/** Only one caller at a time changes a folder's links: on Windows a junction is a plain folder for a moment. */
export async function withFolderLock<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const release = await lockfile.lock(dir, { realpath: false, stale: 30_000, retries: { retries: 100, factor: 1, minTimeout: 50, maxTimeout: 50 } });
  try { return await run(); }
  finally { await release(); }
}

/** Make `to` the copy of `from`, and as absent when there is none: a file link needs Developer Mode on
 * Windows, so the agent's own file stays the one to edit. `change` gets its text, or undefined. */
export async function copyShared(from: string, to: string, change?: (text: string | undefined) => string): Promise<void> {
  if ((await lstat(to).catch(() => undefined))?.isSymbolicLink()) await unlink(to);
  const own = await readFile(from).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
  const want = change ? Buffer.from(change(own?.toString('utf8'))) : own;
  const have = await readFile(to).catch(() => undefined);
  if (want === undefined ? have === undefined : have !== undefined && want.equals(have)) return;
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

/** Which account a login folder was signed in to, as a salted fingerprint. */
export const ACCOUNT_PIN = '.agentmux-account';

const accountFingerprint = (salt: string, identity: string, organization?: string) =>
  createHash('sha256').update(JSON.stringify([salt, identity.trim().toLowerCase(), (organization ?? '').toLowerCase()])).digest('hex');

/** Remember which account a folder was signed in to, so signing in again can check it even
 * when the folder is signed out by then. No account identifier is stored. */
export async function pinAccount(dir: string, identity: string, organization?: string): Promise<void> {
  const salt = randomUUID();
  await writeFile(join(dir, ACCOUNT_PIN), JSON.stringify({ salt, account: accountFingerprint(salt, identity, organization) }), { mode: 0o600 });
}

/** True or false when the folder knows its account; undefined when it does not. */
export async function isPinnedAccount(dir: string, identity: string, organization?: string): Promise<boolean | undefined> {
  const pin = await readFile(join(dir, ACCOUNT_PIN), 'utf8').then((s) => JSON.parse(s) as { salt?: unknown; account?: unknown }).catch(() => undefined);
  if (typeof pin?.salt !== 'string' || typeof pin.account !== 'string') return undefined;
  return accountFingerprint(pin.salt, identity, organization) === pin.account;
}
