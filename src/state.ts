import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { pruneState } from './state-prune.js';
import type {
  AgentDelegation,
  AgentJob,
  AgentSession,
  AgentMessage,
  AgentTeam,
  AgentmuxState,
} from './types.js';

interface LegacyStateV1 {
  version: 1;
  agents: Record<string, AgentSession>;
  jobs: Record<string, AgentJob>;
}

interface LegacyStateV2 {
  version: 2;
  agents: Record<string, AgentSession>;
  jobs: Record<string, AgentJob>;
  teams: Record<string, AgentTeam>;
}

interface LegacyStateV3 {
  version: 3;
  agents: Record<string, AgentSession>;
  jobs: Record<string, AgentJob>;
  teams: Record<string, AgentTeam>;
  messages: Record<string, AgentMessage>;
}

interface LegacyStateV4 {
  version: 4;
  agents: Record<string, AgentSession>;
  jobs: Record<string, AgentJob>;
  teams: Record<string, AgentTeam>;
  messages: Record<string, AgentMessage>;
  events: AgentmuxState['events'];
  nextEventSeq: number;
}

const EMPTY_STATE: AgentmuxState = {
  version: 5,
  agents: {},
  jobs: {},
  teams: {},
  messages: {},
  delegations: {},
  events: [],
  nextEventSeq: 1,
};

export function agentmuxHome(): string {
  return process.env.AGENTMUX_HOME ?? join(homedir(), '.agentmux');
}

export class StateStore {
  readonly path: string;
  readonly lockPath: string;

  constructor(path = join(agentmuxHome(), 'state.json')) {
    this.path = path;
    this.lockPath = path + '.lock';
  }

  async load(): Promise<AgentmuxState> {
    return this.loadUnlocked();
  }

  async transaction<T>(
    mutate: (state: AgentmuxState) => T | Promise<T>,
  ): Promise<T> {
    const release = await this.acquireLock();
    try {
      const state = await this.loadUnlocked();
      const result = await mutate(state);
      pruneState(state);
      await this.writeUnlocked(state);
      return result;
    } finally {
      await release();
    }
  }

  private async loadUnlocked(): Promise<AgentmuxState> {
    try {
      const value = JSON.parse(
        await readFile(this.path, 'utf8'),
      ) as AgentmuxState | LegacyStateV1 | LegacyStateV2 | LegacyStateV3 | LegacyStateV4;

      if (value.version === 1 && value.agents && value.jobs) {
        return {
          version: 5,
          agents: value.agents,
          jobs: value.jobs,
          teams: {},
          messages: {},
          delegations: {},
          events: [],
          nextEventSeq: 1,
        };
      }
      if (
        value.version === 2 &&
        value.agents &&
        value.jobs &&
        value.teams
      ) {
        return {
          version: 5,
          agents: value.agents,
          jobs: value.jobs,
          teams: value.teams,
          messages: {},
          delegations: {},
          events: [],
          nextEventSeq: 1,
        };
      }
      if (
        value.version === 3 &&
        value.agents &&
        value.jobs &&
        value.teams &&
        value.messages
      ) {
        return {
          version: 5,
          agents: value.agents,
          jobs: value.jobs,
          teams: value.teams,
          messages: value.messages,
          delegations: {},
          events: [],
          nextEventSeq: 1,
        };
      }
      if (
        value.version === 4 &&
        value.agents &&
        value.jobs &&
        value.teams &&
        value.messages &&
        Array.isArray(value.events) &&
        typeof value.nextEventSeq === 'number'
      ) {
        return {
          version: 5,
          agents: value.agents,
          jobs: value.jobs,
          teams: value.teams,
          messages: value.messages,
          delegations: {},
          events: value.events,
          nextEventSeq: value.nextEventSeq,
        };
      }
      if (
        value.version !== 5 ||
        !value.agents ||
        !value.jobs ||
        !value.teams ||
        !value.messages ||
        !value.delegations ||
        !Array.isArray(value.events) ||
        typeof value.nextEventSeq !== 'number'
      ) {
        throw new Error('Unsupported state format');
      }
      return dropParentApprovals(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return structuredClone(EMPTY_STATE);
      }
      throw error;
    }
  }

  private async writeUnlocked(state: AgentmuxState): Promise<void> {
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary =
      this.path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
    // Compact: hosts and background waits read this file every second or two.
    const payload = JSON.stringify(state) + '\n';

    try {
      await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      await replaceFile(temporary, this.path);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });

    return lockfile.lock(this.path, {
      realpath: false,
      lockfilePath: this.lockPath,
      stale: 30_000,
      update: 10_000,
      retries: {
        retries: 80,
        factor: 1.2,
        minTimeout: 25,
        maxTimeout: 250,
        randomize: true,
      },
    });
  }
}


async function replaceFile(source: string, destination: string): Promise<void> {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const attempts = process.platform === 'win32' ? 9 : 1;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        attempt + 1 >= attempts ||
        !code ||
        !retryable.has(code)
      ) {
        throw error;
      }
      const delayMs = Math.min(250, 10 * 2 ** attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** AgentMux 0.5 and earlier sent workers' permission requests to the parent. Their pending
 * requests and request messages have no one to act on them any more, so they are dropped. */
function dropParentApprovals(state: AgentmuxState): AgentmuxState {
  const old = state as AgentmuxState & { permissions?: unknown };
  delete old.permissions;
  for (const agent of Object.values(state.agents) as { approvedKinds?: unknown }[]) delete agent.approvedKinds;
  for (const job of Object.values(state.jobs) as { pendingPermissionId?: unknown }[]) delete job.pendingPermissionId;
  for (const [id, message] of Object.entries(state.messages) as [string, { kind?: string; permissionId?: unknown; wakeJobId?: string }][]) {
    if (message.kind !== 'permission_request') { delete message.permissionId; continue; }
    // A parent turn queued to answer the request would ask for a tool that no longer exists.
    const wake = message.wakeJobId ? state.jobs[message.wakeJobId] : undefined;
    if (wake?.status === 'queued') {
      wake.status = 'canceled';
      wake.finishedAt = new Date().toISOString();
      wake.request = undefined;
      wake.error = 'Workers no longer ask their parent for permission';
      const parent = state.agents[wake.agentId];
      if (parent?.activeJobId === wake.id) parent.activeJobId = undefined;
    }
    delete state.messages[id];
  }
  return state;
}
