import { redactDiagnostic } from './compatibility.js';
import { steerCodexHost } from './codex/host-steer.js';
import { deliveryInFlight, readableMessages } from './delivery.js';
import { discoverExecutable } from './discovery.js';
import { appendEvent } from './events.js';
import { chunks, codexQueue, QueueAckLost, queueLimit, render, type QueueRunner } from './host-push.js';
import type { StateStore } from './state.js';
import type { AgentMessage, AgentmuxState, MessageDelivery } from './types.js';

/** Delivery to Codex threads, run by the execution owner (JobRuntime): the broker, or the process that
 * runs the jobs in local mode. The route was stored when the host's call returned (host-push.ts), so
 * this does not depend on the MCP server that dispatched the work still running.
 *
 * What is delivered: every unread message to a host session whose route is 'queue' with a thread id.
 * Only legacy jobs can carry queue routes. Independent hosts bind a thread at registration.
 * Try the existing turn first, falling back to `codex queue` only when steering is unavailable.
 *
 * Several owner processes may run (local mode), so a message is claimed in a state transaction before it
 * is sent: only the owner that holds the claim sends it. A claim older than CLAIM_STALE_MS is taken over
 * (its owner died). A failed send is recorded on the message and retried with a growing delay; after
 * DELIVERY_ATTEMPTS the message is left unread for inbox and wait, with `gaveUpAt` and an event. */

export { CLAIM_STALE_MS } from './delivery.js';
export const DELIVERY_ATTEMPTS = 5;
/** The wait after the first, second, third and fourth failed attempt. */
export const DELIVERY_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000];
const CODEX_RETRY_MS = 60_000;

export interface QueueDeliveryOptions {
  steerHost?: typeof steerCodexHost;
  /** Runs `codex queue`. Default: the real command. */
  runQueue?: QueueRunner;
  /** The codex executable. Default: found like the MCP server does (AGENTMUX_CODEX_PATH, then PATH). */
  codex?: () => Promise<string | undefined>;
  env?: NodeJS.ProcessEnv;
  /** The clock, in ms. */
  now?: () => number;
}

/** The Codex thread a message is to be queued to, or undefined when it is not a queue delivery
 * (read, not to a host session, or its job or worker has another route). */
export function queueThread(state: AgentmuxState, message: AgentMessage): string | undefined {
  if (message.readAt || !state.hostSessions?.[message.toAgentId]) return undefined;
  let route;
  if (message.jobId) {
    const job = state.jobs[message.jobId];
    if (!job || job.replyToId !== message.toAgentId || job.agentId !== message.fromAgentId) return undefined;
    route = job.delivery;
  } else if (!message.kind && message.fromAgentId) {
    route = message.destination;
    if (route?.route === 'queue' && message.fromAgentId.startsWith('h_') &&
        state.hostSessions[message.toAgentId].threadId !== route.threadId) return undefined;
  }
  return route?.route === 'queue' && route.threadId ? route.threadId : undefined;
}

/** Whether a message may be sent now: not given up, past its retry time, and not claimed by a live owner. */
function ready(message: AgentMessage, now: number): boolean {
  const d = message.delivery;
  if (!d) return true;
  if (d.gaveUpAt) return false;
  if (d.nextAttemptAt && Date.parse(d.nextAttemptAt) > now) return false;
  if (deliveryInFlight(message, now)) return false;
  return true;
}

export class QueueDelivery {
  private running = false;
  private codex?: { path?: string; at: number };
  private readonly runQueue: QueueRunner;
  private readonly now: () => number;

  constructor(
    private readonly store: StateStore,
    /** The instanceId of the owner: what a claim names. */
    private readonly ownerId: string,
    private readonly options: QueueDeliveryOptions = {},
  ) {
    this.runQueue = options.runQueue ?? codexQueue;
    this.now = options.now ?? Date.now;
  }

  /** Whether a pass is sending right now. */
  get active(): boolean { return this.running; }

  /** Whether a message is still to be delivered by an owner: it keeps a broker from stopping idle. */
  pending(state: AgentmuxState): boolean {
    return Object.values(state.messages).some((m) => !m.delivery?.gaveUpAt && queueThread(state, m) !== undefined);
  }

  /** One pass: send what is due. Never throws; a failure is recorded on the messages or retried on the next pass. */
  async deliver(onlyMessageId?: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const state = await this.store.load();
      const now = this.now();
      const byThread = new Map<string, AgentMessage[]>();
      const due = Object.values(state.messages).filter((m) => ready(m, now)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const message of due) {
        if (onlyMessageId && message.id !== onlyMessageId) continue;
        const thread = queueThread(state, message);
        if (thread) byThread.set(thread, [...(byThread.get(thread) ?? []), message]);
      }
      if (!byThread.size) return;
      const codex = await this.codexPath();
      for (const [thread, batch] of byThread) {
        await this.deliverThread(thread, await readableMessages(this.store, state, batch), codex).catch(() => undefined);
      }
    } catch {
      // A transient state read or lock failure: the next pass retries, and nothing was marked.
    } finally {
      this.running = false;
    }
  }

  private async deliverThread(thread: string, batch: AgentMessage[], codex: string | undefined): Promise<void> {
    // Nothing is cut off: each message is capped on its own and the batch split to fit one command line.
    const limit = codex ? queueLimit(codex) : Infinity;
    for (const group of codex ? chunks(batch, limit) : [batch]) {
      const claimed = await this.claim(thread, group.map((m) => m.id));
      const mine = group.filter((m) => claimed.has(m.id));
      if (!mine.length) continue;
      const ids = mine.map((m) => m.id);
      let via: 'queue' | 'steer' | 'unknown' = 'queue';
      try {
        if (!codex) throw new Error('codex executable not found');
        const body = render(mine, Math.floor(limit / 2));
        const steer = this.options.steerHost ?? (this.options.runQueue ? undefined : steerCodexHost);
        const accepted = steer ? await steer(codex, thread, body).catch(() => 'unknown' as const) : 'unavailable';
        if (accepted === 'unavailable') await this.runQueue(codex, thread, body);
        else via = accepted === 'steer' ? 'steer' : 'unknown';
      } catch (error) {
        if (error instanceof QueueAckLost) via = 'unknown';
        else {
          await this.failed(ids, error);
          continue;
        }
      }
      // The message is sent: marking it must not be lost, or it would go out again.
      await this.delivered(ids, via).catch(() => this.delivered(ids, via));
    }
  }

  /** Take the messages still due, in one transaction: the ones another owner claimed or delivered are left to it. */
  private claim(thread: string, ids: string[]): Promise<Set<string>> {
    return this.store.transaction((state) => {
      const now = this.now();
      const claimed = new Set<string>();
      for (const id of ids) {
        const message = state.messages[id];
        if (!message || !ready(message, now) || queueThread(state, message) !== thread) continue;
        message.delivery = { ...message.delivery, claimedBy: this.ownerId, claimedAt: new Date(now).toISOString() };
        claimed.add(id);
      }
      return claimed;
    });
  }

  private delivered(ids: string[], via: 'queue' | 'steer' | 'unknown'): Promise<void> {
    return this.store.transaction((state) => {
      const at = new Date(this.now()).toISOString();
      for (const id of ids) {
        const message = state.messages[id];
        if (!message || message.delivery?.claimedBy !== this.ownerId) continue;
        if (via === 'unknown') {
          if (message.readAt) {
            const delivery: MessageDelivery = { ...message.delivery };
            delete delivery.claimedBy; delete delivery.claimedAt;
            message.delivery = delivery;
            continue;
          }
          const attempts = (message.delivery.attempts ?? 0) + 1;
          const lastError = 'Unconfirmed Codex delivery. No automatic replay.';
          message.delivery = { via, attempts, gaveUpAt: at, lastError };
          appendEvent(state, {
            type: 'message.delivery_failed',
            createdAt: at,
            teamId: message.teamId,
            agentId: message.toAgentId,
            messageId: id,
            ...(message.jobId ? { jobId: message.jobId } : {}),
            detail: { via, attempts, error: lastError },
          });
          continue;
        }
        if (!message.readAt) {
          message.readAt = at;
          appendEvent(state, { type: 'message.read', createdAt: at, teamId: message.teamId, agentId: message.toAgentId, messageId: message.id, detail: { via: 'codex_' + via } });
        }
        const delivery: MessageDelivery = { ...message.delivery, via, deliveredAt: at };
        delete delivery.claimedBy; delete delivery.claimedAt; delete delivery.nextAttemptAt; delete delivery.lastError;
        message.delivery = delivery;
      }
    });
  }

  /** Record a failed attempt, and when to try again; the fifth ends the attempts. */
  private async failed(ids: string[], error: unknown): Promise<void> {
    const reason = redactDiagnostic(error instanceof Error ? error.message : String(error), 300);
    await this.store.transaction((state) => {
      const now = this.now();
      const at = new Date(now).toISOString();
      for (const id of ids) {
        const message = state.messages[id];
        // A claim another owner has taken over is its to settle.
        if (!message || message.readAt || message.delivery?.claimedBy !== this.ownerId) continue;
        const attempts = (message.delivery.attempts ?? 0) + 1;
        const delivery: MessageDelivery = { ...message.delivery, attempts, lastError: reason };
        delete delivery.claimedBy; delete delivery.claimedAt;
        if (attempts >= DELIVERY_ATTEMPTS) {
          delivery.gaveUpAt = at;
          delete delivery.nextAttemptAt;
          appendEvent(state, { type: 'message.delivery_failed', createdAt: at, teamId: message.teamId, agentId: message.toAgentId, messageId: message.id,
            ...(message.jobId ? { jobId: message.jobId } : {}), detail: { attempts, error: reason } });
        } else {
          delivery.nextAttemptAt = new Date(now + DELIVERY_BACKOFF_MS[attempts - 1]).toISOString();
        }
        message.delivery = delivery;
      }
    }).catch(() => undefined);
  }

  /** The codex executable. A miss is looked for again after a minute, not on every pass. */
  private async codexPath(): Promise<string | undefined> {
    const now = this.now();
    if (this.codex && (this.codex.path || now - this.codex.at < CODEX_RETRY_MS)) return this.codex.path;
    const find = this.options.codex ?? (() => discoverExecutable('codex', this.options.env ?? process.env).then((d) => d.executable, () => undefined));
    this.codex = { path: await find().catch(() => undefined), at: now };
    return this.codex.path;
  }
}
