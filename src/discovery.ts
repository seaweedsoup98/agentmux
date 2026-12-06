import { access, stat } from 'node:fs/promises';
import { constants, accessSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import type { ProviderName } from './types.js';

export interface StaleOverride {
  envVar: string;
  path: string;
}

const COMMANDS: Record<ProviderName, string> = { codex: 'codex', claude: 'claude', antigravity: 'agy' };
const OVERRIDES: Record<ProviderName, string> = { codex: 'AGENTMUX_CODEX_PATH', claude: 'AGENTMUX_CLAUDE_PATH', antigravity: 'AGENTMUX_AGY_PATH' };
function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return env[key] ?? (process.platform === 'win32' ? Object.entries(env).find(([k]) => k.toUpperCase() === key.toUpperCase())?.[1] : undefined);
}
async function executable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch { return false; }
}
async function searchPath(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const suffixes = process.platform === 'win32'
    ? (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(s => /^\.[a-z0-9]+$/i.test(s))
    : [''];
  // Never search the current working directory implicitly. Repositories are
  // task data; they must not be able to shadow a native provider executable.
  for (const entry of (envValue(env, 'PATH') ?? '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!dir || !isAbsolute(dir)) continue;
    for (const suffix of suffixes) {
      const path = join(dir, command + suffix);
      if (await executable(path)) return path;
    }
  }
  return undefined;
}
export async function discoverExecutable(provider: ProviderName, env = process.env): Promise<{
  command: string; executable?: string; override?: string; invalidOverride?: boolean; staleOverride?: StaleOverride;
}> {
  const command = COMMANDS[provider];
  const envVar = OVERRIDES[provider];
  const override = envValue(env, envVar);
  let staleOverride: StaleOverride | undefined;
  if (override) {
    if (!isAbsolute(override)) return { command, override: envVar, invalidOverride: true };
    if (await executable(override)) return { command, executable: override, override: envVar };
    staleOverride = { envVar, path: override };
  }
  const found = await searchPath(command, env);
  if (found) return { command, executable: found, ...(staleOverride ? { staleOverride } : {}) };
  if (staleOverride) return { command, override: envVar, invalidOverride: true, staleOverride };
  return { command };
}
/** Find a named command on PATH (never the current directory). Absolute paths are checked directly. */
export async function discoverCommand(command: string, env = process.env): Promise<string | undefined> {
  if (isAbsolute(command)) return (await executable(command)) ? command : undefined;
  return searchPath(command, env);
}
/** An override that discovery would actually use; a stale one resolves through PATH, as if unset. */
function usableOverride(path: string | undefined): string | undefined {
  if (!path || !isAbsolute(path)) return path;
  try {
    if (!statSync(path).isFile()) return undefined;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return path;
  } catch { return undefined; }
}
/** Scope observations to the execution profile, not globally across homes. Never hash credentials. */
export function profileKey(provider: ProviderName, env = process.env): string {
  const keys = provider === 'codex' ? ['CODEX_HOME','OPENAI_BASE_URL','OPENAI_API_KEY']
    : provider === 'claude' ? ['CLAUDE_CONFIG_DIR','ANTHROPIC_BASE_URL','ANTHROPIC_API_KEY','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX']
    : ['GEMINI_CONFIG_DIR','GEMINI_API_KEY','GOOGLE_API_KEY'];
  return createHash('sha256').update(JSON.stringify([
    provider, envValue(env,'HOME') ?? envValue(env,'USERPROFILE') ?? homedir(),
    usableOverride(envValue(env, OVERRIDES[provider])) ?? '',
    ...keys.map(k => /KEY|TOKEN/.test(k) ? Boolean(envValue(env,k)) : envValue(env,k) ?? ''),
  ])).digest('hex').slice(0,24);
}
