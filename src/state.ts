import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { bodyFileContent, deleteJobBodies, jobBodyPath, longFields, readBodyText, summarize, sweepJobBodies } from './job-body.js';
import { pruneState } from './state-prune.js';
import type {
  AgentDelegation,
  AgentEvent,
  AgentJob,
  AgentSession,
  AgentMessage,
  AgentTeam,
  AgentmuxState,
  UsageSnapshot,
} from './types.js';

/** events.jsonl is rotated before it grows past this; one older file is kept. */
export const EVENT_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** How often a store looks for body files no job has (job-body.ts). */
const BODY_SWEEP_MS = 60 * 60_000;
export type UsageStore = Record<string, UsageSnapshot>;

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

/** state.json holds the records (workers, jobs, messages, hosts). The event log, provider quota and the
 * text of finished jobs (jobs/, see job-body.ts) live next to it, so a log line or a statusline refresh
 * does not rewrite the whole file, and the file a transaction rewrites stays small. They sit in the state
 * file's folder, like agents.json, so a state path of its own keeps its own copies. */
export class StateStore {
  readonly path: string;
  readonly lockPath: string;
  readonly eventLogPath: string;
  readonly usagePath: string;
  private bodiesSweptAt = 0;

  constructor(path = join(agentmuxHome(), 'state.json')) {
    this.path = path;
    this.lockPath = path + '.lock';
    this.eventLogPath = join(dirname(path), 'events.jsonl');
    this.usagePath = join(dirname(path), 'usage.json');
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
      const pruned = pruneState(state);
      await this.moveUsage(state).catch(() => undefined);
      await this.moveJobBodies(state);
      // appendEvent stages events in state.events, and an AgentMux 0.6 process still appends its own
      // there. They go to events.jsonl only after the state is written, so the log never shows a
      // change that was not committed (a crash in between loses them instead). Appending under the
      // lock keeps the log in seq order. The field stays in the file, empty: 0.6 requires it.
      const events = state.events.splice(0);
      await this.writeUnlocked(state);
      // The change is committed; failing now would make the caller retry it. The log is diagnostic.
      if (events.length) await this.appendEvents(events).catch(() => undefined);
      // The files of removed jobs go once the state no longer names them; one left by a crash is swept later.
      if (pruned.length) await deleteJobBodies(this.path, pruned);
      if (Date.now() - this.bodiesSweptAt >= BODY_SWEEP_MS) {
        this.bodiesSweptAt = Date.now();
        await sweepJobBodies(this.path, state.jobs);
      }
      return result;
    } finally {
      await release();
    }
  }

  /** The event log, oldest first: events.jsonl, its rotated file, and events an AgentMux 0.6 process
   * left in state.json that no write has moved yet. Read under the state lock: a transaction writes
   * state.json and then appends its events, so an unlocked reader could see a finished job before
   * the event that finished it. */
  async events(): Promise<AgentEvent[]> {
    const release = await this.acquireLock();
    try {
      const pending = (await this.loadUnlocked()).events;
      const bySeq = new Map<number, AgentEvent>();
      for (const path of [this.eventLogPath, rotatedEventLog(this.eventLogPath)]) {
        for (const event of await readEventLog(path)) if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
      }
      for (const event of pending) if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    } finally {
      await release();
    }
  }

  private async appendEvents(events: AgentEvent[]): Promise<void> {
    await appendEventLog(this.eventLogPath, events);
  }

  /** Provider quota by profile. Until usage.json exists, the copy AgentMux 0.6 kept in state.json. */
  async usage(state?: AgentmuxState): Promise<UsageStore> {
    return (await this.readUsage()) ??
      (state ?? await this.loadUnlocked().catch(() => undefined))?.providerUsage ?? {};
  }

  /** Change usage.json under its own lock. The Claude statusline calls this on every refresh, so it
   * takes neither the state lock nor a rewrite of state.json. */
  async updateUsage(mutate: (usage: UsageStore) => void): Promise<void> {
    const release = await acquireLock(this.usagePath);
    try {
      const usage = await this.usage();
      mutate(usage);
      await writeAtomic(this.usagePath, JSON.stringify(usage) + '\n');
    } finally {
      await release();
    }
  }

  /** The long text of every job that has ended goes to its file in jobs/, and the state keeps its head
   * (job-body.ts). This covers every way a job ends, and the jobs a 0.6 process or an earlier version
   * stored whole. The file is written before the state that holds only the head, so a crash loses no
   * text; a file that cannot be written leaves the text in the state for the next transaction. */
  private async moveJobBodies(state: AgentmuxState): Promise<void> {
    await Promise.all(Object.values(state.jobs).map(async (job) => {
      const moved = longFields(job);
      if (!moved) return;
      try {
        // A job cut before (only if a field changed since) keeps the text already in its file.
        const earlier = job.body ? await readBodyText(this.path, job.id) : undefined;
        await writeAtomic(jobBodyPath(this.path, job.id), bodyFileContent(job.id, { ...earlier, ...moved }));
      } catch {
        return;
      }
      summarize(job, moved);
    }));
  }

  /** Quota an older version stored in state.json moves to usage.json once; usage.json wins after that. */
  private async moveUsage(state: AgentmuxState): Promise<void> {
    if (!state.providerUsage) return;
    const release = await acquireLock(this.usagePath);
    try {
      if (!(await this.readUsage())) await writeAtomic(this.usagePath, JSON.stringify(state.providerUsage) + '\n');
      delete state.providerUsage;
    } finally {
      await release();
    }
  }

  private async readUsage(): Promise<UsageStore | undefined> {
    try {
      const value = JSON.parse(await readFile(this.usagePath, 'utf8')) as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? value as UsageStore : undefined;
    } catch {
      // Missing or unreadable: the next update writes it again.
      return undefined;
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
    // Compact: hosts and background waits read this file every second or two.
    await writeAtomic(this.path, JSON.stringify(state) + '\n');
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    return acquireLock(this.path, this.lockPath);
  }
}

async function acquireLock(path: string, lockPath = path + '.lock'): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  return lockfile.lock(path, {
    realpath: false,
    lockfilePath: lockPath,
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

async function writeAtomic(path: string, payload: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
  try {
    await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 });
    await replaceFile(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export function rotatedEventLog(path: string): string {
  return path.replace(/\.jsonl$/, '') + '.1.jsonl';
}

/** Append one transaction's events. A file that would pass `maxBytes` is first renamed to the
 * rotated name, replacing the older one. Callers hold the state lock. */
export async function appendEventLog(path: string, events: AgentEvent[], maxBytes = EVENT_LOG_MAX_BYTES): Promise<void> {
  let text = events.map((event) => JSON.stringify(event) + '\n').join('');
  let size = await stat(path).then((info) => info.size, () => 0);
  if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
    // If a reader holds the old file open on Windows, keep appending and rotate on a later write.
    if (await replaceFile(path, rotatedEventLog(path)).then(() => true, () => false)) size = 0;
  }
  // A crash during an append can leave a line without its end: start on a new line.
  if (size > 0 && !(await endsWithNewline(path, size))) text = '\n' + text;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, text, { encoding: 'utf8', mode: 0o600 });
}

async function endsWithNewline(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const last = Buffer.alloc(1);
    await file.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    await file.close();
  }
}

/** Events of one log file. A line cut short by a crash, or not an event, is skipped. */
async function readEventLog(path: string): Promise<AgentEvent[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const events: AgentEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as AgentEvent;
      if (typeof event?.seq === 'number' && typeof event.type === 'string') events.push(event);
    } catch {
      // skipped
    }
  }
  return events;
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
