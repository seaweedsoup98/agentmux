import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentmuxHome } from './state.js';

// Only the storage choice is ours. Both logins use the same native workspace,
// settings and conversation databases. Never read or move the token file.
export type AgyLogin = 'windows' | 'file';
const selection = () => join(agentmuxHome(), 'agy-login');

export async function selectedAgyLogin(): Promise<AgyLogin | undefined> {
  const id = await readFile(selection(), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (id === undefined || id === 'windows' || id === 'file') return id;
  throw new Error('Invalid AgentMux agy login selection.');
}

export async function chooseAgyLogin(id: AgyLogin) {
  await mkdir(agentmuxHome(), { recursive: true });
  const path = selection();
  const temp = path + '.' + randomUUID();
  await writeFile(temp, id, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

const fileLoginRecord = () => join(agentmuxHome(), 'agy-file-login.json');
type FileLoginRecord = { email?: string; seenAt: string; missingSince?: string };

async function writeRecord(record: FileLoginRecord) {
  await mkdir(agentmuxHome(), { recursive: true });
  const path = fileLoginRecord(), temp = path + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

/** AGY can sign its file login out, or clear its token file, by itself. AgentMux keeps the address of the file
 * login it saw and since when that login is missing, so a login that vanished stays listed and can be signed in
 * again; the time says when to look in AGY's own logs. No token is kept. `state` is what `agy login --status`
 * says for the file login now, and `email` the address it gives; an answer that is not known changes nothing.
 * Returns the missing login, or undefined while it is there or was never seen. */
export async function noteAgyFileLogin(state: 'ready' | 'required' | 'unknown', email?: string, now = new Date()) {
  let record: Partial<FileLoginRecord> | undefined;
  try { record = JSON.parse(await readFile(fileLoginRecord(), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  if (state === 'ready') {
    if (!record?.seenAt || record.missingSince || record.email !== email) await writeRecord({ email, seenAt: now.toISOString() });
    return undefined;
  }
  if (!record?.seenAt || state === 'unknown' && !record.missingSince) return undefined;
  if (!record.missingSince) await writeRecord({ email: record.email, seenAt: record.seenAt, missingSince: now.toISOString() });
  return { email: record.email, since: record.missingSince ?? now.toISOString() };
}

/** The file login was removed in AgentMux: it is not listed as missing. */
export async function forgetAgyFileLogin() {
  await rm(fileLoginRecord(), { force: true });
}

export function agyEnvironment(id: AgyLogin, base = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) =>
    !['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'SSH_TTY', 'SSH_CONNECTION', 'SSH_CLIENT'].includes(key.toUpperCase())));
  if (id === 'file') env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
  return env;
}

export async function selectedAgyEnvironment(base = process.env) {
  if (process.platform !== 'win32' || base.SSH_TTY || base.SSH_CONNECTION || base.SSH_CLIENT || base.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) return base;
  const id = await selectedAgyLogin();
  return id ? agyEnvironment(id, base) : base;
}
