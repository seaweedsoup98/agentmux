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
