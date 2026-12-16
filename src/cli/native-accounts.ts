import { join } from 'node:path';
import { homedir } from 'node:os';
import lockfile from 'proper-lockfile';
import { parseAgentKind } from '../agent-catalog.js';
import { discoverExecutable } from '../discovery.js';
import { currentUsage } from '../usage.js';
import { poolLabel, windowLabel } from '../usage-labels.js';
import { agyAccountDeps, agyLoginEmail, runAgyAccounts } from './agy-accounts.js';
import { claudeAccountDeps, claudeLoginEmail, runClaudeAccounts } from './claude-accounts.js';
import { codexAccountDeps, codexLoginEmail, runCodexAccounts } from './codex-accounts.js';
import type { ProviderName, UsageSnapshot } from '../types.js';
import type { CliIo } from './types.js';

async function withSelectionLock<T>(provider: ProviderName, run: (executable: string) => Promise<T>): Promise<T> {
  if (process.platform !== 'win32') throw new Error('Manual account selection currently requires Windows.');
  if (process.env.AGENTMUX_AGENT_ID) throw new Error('Manage saved logins locally outside a worker.');
  const {executable} = await discoverExecutable(provider);
  if (!executable) throw new Error('Provider CLI not found.');
  // The list, a switch or a cancelled sign-in lets go within seconds: a process that was stopped
  // leaves its lock, which is stale after 10.
  const release = await lockfile.lock(join(homedir(), '.agentmux-login-' + provider), {
    realpath:false, stale:10_000, retries:{retries:12, factor:1, minTimeout:1000, maxTimeout:1000},
  }).catch(() => { throw new Error('Could not lock account selection. Check for another enrollment or switch.'); });
  try { return await run(executable); }
  finally { await release(); }
}

/** A saved login's plan windows for the accounts list: what is left of each, as last seen. */
export function loginUsageView(provider: ProviderName, snapshot: UsageSnapshot | undefined) {
  const usage = currentUsage(snapshot);
  if (!usage) return undefined;
  // Windows are kept as they arrive: the list is as old as its oldest percentage.
  const seen = usage.windows.filter(w => w.usedPercent !== undefined).map(w => w.observedAt ?? usage.observedAt).sort()[0];
  return {
    observedAt: seen ?? usage.observedAt,
    windows: usage.windows.map(w => ({
      pool: w.pool, label: windowLabel(w.window, w.durationMinutes), poolLabel: poolLabel(provider, w.pool),
      usedPercent: w.usedPercent ?? null, resetsAt: w.resetsAt ?? null, status: w.status ?? null,
    })),
  };
}

/** The email of a saved login, or of the agent's own one. It starts the agent's CLI, and is only
 * shown: the tray keeps the names for its next start, in logins.json. */
export async function loginEmail(provider: ProviderName, executable: string, id?: string): Promise<string | undefined> {
  if (provider === 'antigravity') return agyLoginEmail(agyAccountDeps(executable), id);
  if (provider === 'claude') return claudeLoginEmail(claudeAccountDeps(executable), id);
  return codexLoginEmail(codexAccountDeps(executable), id);
}

/** Every agent keeps its app's own login as is and adds AgentMux's own signed-in accounts beside it. */
export async function runNativeAccounts(action: 'saved' | 'enroll' | 'switch' | 'remove', args: string[], json: boolean, io: CliIo, address?: string) {
  const provider = parseAgentKind(args[0]);
  if (address && provider !== 'claude') throw new Error('--email is only supported for Claude Code.');
  if (provider === 'codex') return withSelectionLock(provider, executable => runCodexAccounts(action, args, json, io, codexAccountDeps(executable)));
  if (provider === 'claude') return withSelectionLock(provider, executable => runClaudeAccounts(action, args, json, io, claudeAccountDeps(executable), address));
  return withSelectionLock(provider, executable => runAgyAccounts(action, args, json, io, agyAccountDeps(executable)));
}
