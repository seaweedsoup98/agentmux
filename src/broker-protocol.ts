import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ExecutionOwner, ExecutionRequest, ProviderName } from './types.js';
import type { ProviderHealthOptions, RuntimeProviderHealth } from './provider-health.js';
import type { ProviderModelCatalog } from './models.js';

// Terminal mailbox receipts require the updated broker.
/** 6: AgentMux 0.3 (native transports, parent-approved permissions); hello reports version and entry.
 * 7: workers never ask their parent; an older broker that still does is retired.
 * Stays 7 while requests stay compatible: an AgentMux 0.6 host stops any idle broker whose protocol
 * differs, even a newer one. Hosts tell broker builds apart by package version (hello's version). */
export const BROKER_PROTOCOL = 7;

let packageVersion: string | undefined;
/** The version of this AgentMux build, as its package.json says. */
export function agentmuxVersion(): string {
  if (packageVersion === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: string };
      packageVersion = typeof pkg.version === 'string' ? pkg.version : 'unknown';
    } catch { packageVersion = 'unknown'; }
  }
  return packageVersion;
}

/** Order two AgentMux versions (x.y.z with an optional -prerelease, which sorts first). A missing
 * version (a broker from AgentMux 0.2) is older than any; when this build's own version is unknown,
 * the two count as equal. */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  if (!b || b === 'unknown') return 0;
  if (!a || a === 'unknown') return -1;
  const parse = (v: string) => {
    const dash = v.indexOf('-');
    const main = dash < 0 ? v : v.slice(0, dash);
    return { parts: main.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: dash < 0 ? undefined : v.slice(dash + 1) };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

export type BrokerRequest =
  | { id: string; token: string; type: 'hello' }
  | { id: string; token: string; type: 'run'; request: ExecutionRequest }
  | { id: string; token: string; type: 'steer'; messageId: string }
  | { id: string; token: string; type: 'mail-ready' }
  /** waitMs (AgentMux 0.7): answer once the job's run has ended, or after waitMs. Older brokers answer at once. */
  | { id: string; token: string; type: 'cancel'; jobId: string; waitMs?: number }
  /** AgentMux 0.7: close the agent processes kept for stopped workers; older brokers reject it and close them on their own. */
  | { id: string; token: string; type: 'close-agents'; agentIds: string[]; waitMs?: number }
  | { id: string; token: string; type: 'status' }
  | { id: string; token: string; type: 'providers'; options?: ProviderHealthOptions }
  | { id: string; token: string; type: 'models'; provider: ProviderName; query?: string }
  | { id: string; token: string; type: 'stop-idle' };

export interface BrokerResponse {
  steering?: import('./types.js').SteerResult;
  id: string;
  ok: boolean;
  owner?: ExecutionOwner;
  protocol?: number;
  /** AgentMux version and broker script of the broker (protocol 6 and later). */
  version?: string;
  entry?: string;
  activeJobs?: number;
  canceled?: boolean;
  /** cancel and close-agents with waitMs: whether the run or the processes ended within it. */
  ended?: boolean;
  stopped?: boolean;
  /** stop-idle: idle worker processes closed with the broker (AgentMux 0.7 and later). */
  closedWorkers?: number;
  /** status: worker processes the broker keeps open, busy or idle (AgentMux 0.7 and later). */
  openWorkers?: number;
  providers?: RuntimeProviderHealth[];
  models?: ProviderModelCatalog;
  error?: string;
}

export function brokerEndpoint(statePath: string): string {
  const hash = createHash('sha256')
    .update(resolve(statePath))
    .digest('hex')
    .slice(0, 20);
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\agentmux-' + hash;
  }
  return join(tmpdir(), 'agentmux-' + hash + '.sock');
}

export function brokerTokenPath(statePath: string): string {
  return statePath + '.broker-token';
}

export async function ensureBrokerToken(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const token = randomBytes(32).toString('hex');
  try {
    await writeFile(path, token + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return (await readFile(path, 'utf8')).trim();
  }
}
