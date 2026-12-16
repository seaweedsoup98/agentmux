import { dirname } from 'node:path';
import { selectedAgyEnvironment } from './agy-login.js';
import { selectedClaudeLogin } from './claude-login.js';
import { DEFAULT_LOGIN, selectedCodexLogin } from './codex-login.js';
import type { ProviderName } from './types.js';

/** The saved login AgentMux's workers of a kind use, when it is not the agent's own one (the Codex app,
 * Claude Code or AGY Windows login). The agent's health and its profile's usage are its own login's. */
export async function workerLogin(provider: ProviderName, statePath: string): Promise<string | undefined> {
  if (provider === 'antigravity') {
    const env = await selectedAgyEnvironment();
    return env !== process.env && env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ? 'file' : undefined;
  }
  // A Codex account of AgentMux's own is kept with Windows DPAPI.
  if (provider === 'codex' && process.platform !== 'win32') return undefined;
  const id = provider === 'claude' ? await selectedClaudeLogin(dirname(statePath)) : await selectedCodexLogin(dirname(statePath));
  return id === DEFAULT_LOGIN ? undefined : id;
}

/** What is stored for one login of a profile: its limits, apart from the agent's own login's. */
export const loginProfile = (profile: string, login: string) => profile + ':login:' + login;
