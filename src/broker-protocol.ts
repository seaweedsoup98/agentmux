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
 * 7: workers never ask their parent; an older broker that still does is retired. */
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

export type BrokerRequest =
  | { id: string; token: string; type: 'hello' }
  | { id: string; token: string; type: 'run'; request: ExecutionRequest }
  | { id: string; token: string; type: 'cancel'; jobId: string }
  | { id: string; token: string; type: 'status' }
  | { id: string; token: string; type: 'providers'; options?: ProviderHealthOptions }
  | { id: string; token: string; type: 'models'; provider: ProviderName; query?: string }
  | { id: string; token: string; type: 'stop-idle' };

export interface BrokerResponse {
  id: string;
  ok: boolean;
  owner?: ExecutionOwner;
  protocol?: number;
  /** AgentMux version and broker script of the broker (protocol 6 and later). */
  version?: string;
  entry?: string;
  activeJobs?: number;
  canceled?: boolean;
  stopped?: boolean;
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
