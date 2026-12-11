/** The version of an agent's own CLI (`codex --version` and the like), read the way the doctor reads it. */
import { firstLine, runCommand } from './command.js';
import { discoverExecutable } from './discovery.js';
import type { ProviderName } from './types.js';

const VERSION_TIMEOUT_MS = 15_000;

/** The x.y.z[-pre] in a version line: "codex-cli 0.177.0" and "2.1.341 (Claude Code)" alike. */
export function versionNumber(text: string | null | undefined): string | undefined {
  return text?.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0];
}

/** The installed CLI's version number, or undefined when it is missing or does not say. */
export async function readNativeVersion(kind: ProviderName, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const found = await discoverExecutable(kind, env);
  if (!found.executable) return undefined;
  const result = await runCommand(found.executable, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS, ...(env ? { env } : {}) });
  if (result.error || result.timedOut || result.exitCode !== 0) return undefined;
  return versionNumber(firstLine(result.stdout || result.stderr));
}
