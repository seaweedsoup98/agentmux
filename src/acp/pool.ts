import { AcpConnection, AcpError, ACP_PROTOCOL_VERSION, type AcpLaunch } from './connection.js';
import { mergeCatalog, parseCatalog, type AgentCatalog } from './catalog.js';
import type { AcpTurnRequest, AcpTurnResult, NormalizedUpdate, PermissionDecision, PermissionOption, PermissionRequest, TurnTransport } from '../transport.js';
export type { AcpTurnRequest, AcpTurnResult, NormalizedUpdate, PermissionDecision, PermissionOption, PermissionRequest } from '../transport.js';

/** Long-lived ACP sessions owned by the execution owner (normally the broker).
 * One agent process per managed AgentMux session; it is reused across turns and
 * closed after an idle period, then resumed or reloaded on the next turn. */

interface AdditionalPromptOutcome {
  result?: any;
  error?: Error;
  ignored?: boolean;
}

interface AdditionalPrompt {
  settled: Promise<AdditionalPromptOutcome>;
}

const ACP_ADDITIONAL_PROMPT_LIMIT_WARNING =
  'ACP has no mid-turn steer RPC; additional session/prompt ran on the same session and may execute after the initial reply, so the initial response was preserved.';

interface ActiveTurn {
  jobId: string;
  prompting: boolean;
  canceled: boolean;
  timedOut: boolean;
  additionalPrompts: AdditionalPrompt[];
  text: string;
  loading: boolean;
  onUpdate?: (update: NormalizedUpdate) => void;
  onPermission?: (request: PermissionRequest) => PermissionDecision;
  cancel: () => void;
}

interface Entry {
  conn: AcpConnection;
  launchKey: string;
  /** Resolves once initialize succeeded; concurrent callers share it. */
  ready: Promise<void>;
  init: any;
  sessionId?: string;
  catalog?: AgentCatalog;
  active?: ActiveTurn;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface AcpPoolOptions {
  /** Close an agent process after this long without a turn (default 10 min). */
  idleMs?: number;
  /** After session/cancel, kill the agent if the turn has not ended within this time (default 5 s). */
  cancelGraceMs?: number;
  /** Wait this long for an immediate accept/reject on an ACP follow-up prompt (default 100 ms). */
  steerAckMs?: number;
  initTimeoutMs?: number;
  sessionTimeoutMs?: number;
  configTimeoutMs?: number;
}

const DEFAULTS: Required<AcpPoolOptions> = {
  idleMs: 10 * 60_000,
  cancelGraceMs: 5_000,
  steerAckMs: 100,
  initTimeoutMs: 60_000,
  sessionTimeoutMs: 120_000,
  configTimeoutMs: 30_000,
};

export class AcpSessionPool implements TurnTransport {
  private readonly entries = new Map<string, Entry>();
  private readonly byJob = new Map<string, string>();
  /** Jobs whose agent process is still starting; cancel() marks them so the turn never sends a prompt. */
  private readonly starting = new Map<string, { canceled: boolean }>();
  private readonly options: Required<AcpPoolOptions>;

  constructor(options: number | AcpPoolOptions = {}) {
    this.options = { ...DEFAULTS, ...(typeof options === 'number' ? { idleMs: options } : options) };
  }

  async steer(jobId: string, text: string): Promise<import('../types.js').SteerResult> {
    const entry = this.entries.get(this.byJob.get(jobId) ?? '');
    const active = entry?.active;
    // ACP v1 has no mid-turn steer RPC: a second session/prompt is AGY-only and AGY may
    // finish its first answer before handling the follow-up rather than interrupting in flight.
    // All streamed output stays intact without truncating the initial answer.
    if (!entry?.sessionId || !entry.conn.alive || !active?.prompting || active.jobId !== jobId ||
        active.canceled || active.timedOut ||
        !/antigravity/i.test(entry.init?.agentInfo?.name ?? '')) return 'unavailable';
    // AGY may finish the original RPC immediately and route the rest of the same
    // turn to the new RPC. Keep collecting updates until all accepted prompts have settled.
    const reply = entry.conn.request('session/prompt', {
      sessionId: entry.sessionId, prompt: [{ type: 'text', text }],
    });
    let acked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ack = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => { acked = true; resolve('timeout'); }, Math.max(0, this.options.steerAckMs));
      timer.unref();
    });
    const settled: Promise<AdditionalPromptOutcome> = reply.then(
      (result) => ({ result }),
      (error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        // Internal errors can follow partial execution. Only a request rejected before
        // dispatch is safe to submit again as a new wake job.
        const ignored = !acked && !active.canceled && !active.timedOut && err instanceof AcpError &&
          (err.code === -32600 || err.code === -32601 || err.code === -32602);
        return { error: err, ignored };
      },
    );
    active.additionalPrompts.push({ settled });
    // A prompt response is a terminal result, so do not block the sender for the whole turn.
    try {
      const outcome = await Promise.race([settled, ack]);
      if (outcome === 'timeout') {
        return !entry.conn.alive || active.canceled || active.timedOut ? 'unknown' : 'stream';
      }
      if (outcome.error) return outcome.ignored ? 'unavailable' : 'unknown';
      const stopReason = typeof outcome.result?.stopReason === 'string' ? outcome.result.stopReason : undefined;
      if (!stopReason || stopReason === 'cancelled') return 'unknown';
      return 'stream';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  activeCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry.active) n++;
    return n;
  }

  openCount(): number {
    return this.entries.size;
  }

  cancel(jobId: string): boolean {
    const starting = this.starting.get(jobId);
    if (starting) { starting.canceled = true; return true; }
    const agentId = this.byJob.get(jobId);
    const active = agentId ? this.entries.get(agentId)?.active : undefined;
    if (!active || active.jobId !== jobId) return false;
    active.cancel();
    return true;
  }

  async closeAgent(agentId: string): Promise<void> {
    const entry = this.entries.get(agentId);
    if (!entry) return;
    this.entries.delete(agentId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    await entry.conn.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.closeAgent(id)));
  }

  /** Probe an agent without sending a prompt: initialize + session/new (+ close). Used for registration. */
  static async probe(launch: AcpLaunch, timeoutMs = 60_000): Promise<{ catalog: AgentCatalog; agentInfo?: { name?: string; version?: string }; authMethods: string[] }> {
    const conn = new AcpConnection(launch);
    try {
      const init = await conn.request('initialize', initializeParams(), timeoutMs);
      checkProtocol(init);
      const created = await conn.request('session/new', { cwd: launch.cwd, mcpServers: [] }, timeoutMs);
      if (!created || typeof created.sessionId !== 'string') throw new AcpError('session/new returned no session ID');
      const catalog = parseCatalog(created);
      await probeModelLevels(conn, created.sessionId, catalog, Math.min(timeoutMs / 2, 20_000));
      if (init?.agentCapabilities?.sessionCapabilities?.close) {
        await conn.request('session/close', { sessionId: created.sessionId }, 10_000).catch(() => undefined);
      }
      return {
        catalog,
        agentInfo: init?.agentInfo ? { name: init.agentInfo.name, version: init.agentInfo.version } : undefined,
        authMethods: Array.isArray(init?.authMethods) ? init.authMethods.map((m: any) => String(m?.id)) : [],
      };
    } catch (error) {
      if (!conn.alive) throw new Error(message(error) + stderrSuffix(conn));
      throw error;
    } finally {
      await conn.close();
    }
  }

  async runTurn(request: AcpTurnRequest): Promise<AcpTurnResult> {
    const warnings: string[] = [];
    const busy = this.entries.get(request.agentId);
    if (busy?.active) return { error: 'Agent session already has an active turn', errorKind: 'protocol', stderr: '', configWarnings: warnings };

    let entry: Entry;
    const startup = { canceled: false };
    this.starting.set(request.jobId, startup);
    try {
      entry = await this.ensureEntry(request);
    } catch (error) {
      return { ...failure(error, error instanceof TaggedError ? error.kind : 'exited', '', warnings), ...(startup.canceled ? { canceled: true } : {}) };
    } finally {
      this.starting.delete(request.jobId);
    }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    if (entry.active) return { error: 'Agent session already has an active turn', errorKind: 'protocol', stderr: '', configWarnings: warnings };

    let killed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const requestCancel = () => {
      if (entry.sessionId) entry.conn.notify('session/cancel', { sessionId: entry.sessionId });
      if (!killTimer) {
        killTimer = setTimeout(() => { killed = true; entry.conn.kill(); }, this.options.cancelGraceMs);
        killTimer.unref();
      }
    };
    const active: ActiveTurn = {
      jobId: request.jobId,
      prompting: false,
      canceled: startup.canceled,
      timedOut: false,
      additionalPrompts: [],
      text: '',
      loading: false,
      onUpdate: request.onUpdate,
      onPermission: request.onPermission,
      cancel: () => { active.prompting = false; active.canceled = true; requestCancel(); },
    };
    entry.active = active;
    this.byJob.set(request.jobId, request.agentId);
    const timer = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
      ? setTimeout(() => { active.prompting = false; active.timedOut = true; requestCancel(); }, request.timeoutMs)
      : undefined;
    timer?.unref();
    const stopIfCanceled = () => {
      if (active.timedOut) throw new AcpError('Turn timed out before the prompt was sent');
      if (active.canceled) throw new CanceledError('Canceled before the prompt was sent');
    };

    try {
      stopIfCanceled();
      await this.ensureSession(entry, request, active);
      stopIfCanceled();
      await request.onSession?.(entry.sessionId!, entry.catalog!);
      await this.applyConfig(entry, request, warnings);
      stopIfCanceled();
      active.prompting = true;
      let result: any;
      let turnError: unknown;
      let hasTurnError = false;
      try {
        result = await entry.conn.request('session/prompt', {
          sessionId: entry.sessionId,
          prompt: [{ type: 'text', text: request.prompt }],
        });
      } catch (error) {
        turnError = error;
        hasTurnError = true;
        active.prompting = false;
      }
      if (!hasTurnError && result?.stopReason !== 'end_turn') active.prompting = false;

      // Drain all follow-up prompts in FIFO order (including any added while an earlier
      // follow-up runs, and even after a primary or earlier follow-up error) before clearing
      // entry.active or timers so no in-flight chunks leak into the next turn.
      let acceptedAdditional = 0;
      for (let i = 0; i < active.additionalPrompts.length; i++) {
        const next = await active.additionalPrompts[i].settled;
        if (next.ignored) continue;
        acceptedAdditional++;
        if (next.error) {
          active.prompting = false;
          if (!hasTurnError) {
            turnError = next.error;
            hasTurnError = true;
          }
          continue;
        }
        if (!hasTurnError && result?.stopReason === 'end_turn') {
          result = next.result;
          if (result?.stopReason !== 'end_turn') active.prompting = false;
        }
      }
      active.prompting = false;
      if (acceptedAdditional > 0) warnings.push(ACP_ADDITIONAL_PROMPT_LIMIT_WARNING);
      if (hasTurnError) throw turnError;

      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : undefined;
      const out: AcpTurnResult = {
        nativeSessionId: entry.sessionId, response: active.text || undefined, stopReason,
        canceled: active.canceled || stopReason === 'cancelled', timedOut: active.timedOut, stderr: entry.conn.stderr,
        catalog: entry.catalog, configWarnings: warnings,
      };
      if (active.timedOut) out.error = 'ACP turn timed out';
      else if (stopReason && stopReason !== 'end_turn' && stopReason !== 'cancelled') {
        out.error = 'Agent stopped: ' + stopReason;
        out.errorKind = 'agent';
      } else if (!stopReason) { out.error = 'ACP prompt returned no stop reason'; out.errorKind = 'protocol'; }
      return out;
    } catch (error) {
      const alive = entry.conn.alive;
      const kind = error instanceof TaggedError ? error.kind : alive ? 'protocol' : 'exited';
      const res = failure(error, kind, entry.conn.stderr, warnings);
      res.nativeSessionId = entry.sessionId;
      res.response = active.text || undefined;
      res.canceled = active.canceled;
      res.timedOut = active.timedOut;
      res.catalog = entry.catalog;
      if (active.timedOut) res.error = 'ACP turn timed out' + (killed ? '; the agent ignored session/cancel and was terminated' : '');
      else if (active.canceled && killed) res.error = 'ACP turn canceled; the agent ignored session/cancel and was terminated';
      else if (error instanceof CanceledError) delete res.errorKind;
      return res;
    } finally {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      entry.active = undefined;
      this.byJob.delete(request.jobId);
      if (!entry.conn.alive) {
        if (this.entries.get(request.agentId) === entry) this.entries.delete(request.agentId);
      } else if (this.entries.get(request.agentId) === entry) {
        entry.idleTimer = setTimeout(() => { void this.closeAgent(request.agentId); }, this.options.idleMs);
        entry.idleTimer.unref();
      }
    }
  }

  private async ensureEntry(request: AcpTurnRequest): Promise<Entry> {
    const existing = this.entries.get(request.agentId);
    if (existing && existing.conn.alive && existing.launchKey === request.launchKey) {
      await existing.ready;
      return existing;
    }
    if (existing) await this.closeAgent(request.agentId);
    const conn = new AcpConnection(request.launch);
    const entry: Entry = { conn, launchKey: request.launchKey, init: undefined, ready: Promise.resolve() };
    conn.onNotification('session/update', (params) => this.onUpdate(entry, params));
    conn.onRequest('session/request_permission', async (params) => this.onPermission(entry, params));
    conn.onExit(() => { if (this.entries.get(request.agentId) === entry) this.entries.delete(request.agentId); });
    this.entries.set(request.agentId, entry);
    entry.ready = (async () => {
      try {
        entry.init = await conn.request('initialize', initializeParams(), this.options.initTimeoutMs);
        checkProtocol(entry.init);
      } catch (error) {
        const alive = conn.alive;
        if (this.entries.get(request.agentId) === entry) this.entries.delete(request.agentId);
        await conn.close();
        // A version mismatch or a JSON-RPC error is a protocol failure; a dead process is an exit.
        throw new TaggedError(message(error) + stderrSuffix(conn), alive ? 'protocol' : 'exited');
      }
    })();
    await entry.ready;
    return entry;
  }

  private async ensureSession(entry: Entry, request: AcpTurnRequest, active: ActiveTurn): Promise<void> {
    if (entry.sessionId && request.nativeSessionId === entry.sessionId) return;
    const caps = entry.init?.agentCapabilities ?? {};
    const cwd = request.launch.cwd;
    const timeout = this.options.sessionTimeoutMs;
    let result: any;
    if (request.nativeSessionId) {
      // Updates sent while the session reloads (its modes, for one) belong to it.
      entry.sessionId = request.nativeSessionId;
      try {
        if (caps.sessionCapabilities?.resume) {
          result = await entry.conn.request('session/resume', { sessionId: request.nativeSessionId, cwd, mcpServers: request.mcpServers ?? [] }, timeout);
        } else if (caps.loadSession) {
          active.loading = true; // History replay is not part of this turn's output.
          try { result = await entry.conn.request('session/load', { sessionId: request.nativeSessionId, cwd, mcpServers: request.mcpServers ?? [] }, timeout); }
          finally { active.loading = false; }
        } else {
          throw new TaggedError('Agent cannot resume or load sessions; the native conversation cannot continue', 'session');
        }
      } catch (error) {
        entry.sessionId = undefined;
        if (error instanceof TaggedError) throw error;
        // A crash while resuming is an exit, not a lost session: the next turn can still resume it.
        if (!entry.conn.alive) throw error;
        throw new TaggedError('Could not resume native session ' + request.nativeSessionId + ': ' + message(error), 'session');
      }
      if (result?.sessionId !== undefined && result.sessionId !== request.nativeSessionId) {
        entry.sessionId = undefined;
        throw new TaggedError('Agent returned a different session ID during resume', 'session');
      }
      entry.sessionId = request.nativeSessionId;
    } else {
      result = await entry.conn.request('session/new', { cwd, mcpServers: request.mcpServers ?? [] }, timeout);
      if (!result || typeof result.sessionId !== 'string') throw new TaggedError('session/new returned no session ID', 'protocol');
      entry.sessionId = result.sessionId;
    }
    entry.catalog = mergeCatalog(entry.catalog, parseCatalog(result));
  }

  private async applyConfig(entry: Entry, request: AcpTurnRequest, warnings: string[]): Promise<void> {
    const sessionId = entry.sessionId!;
    const timeout = this.options.configTimeoutMs;
    const catalog = () => entry.catalog!;
    const set = async (configId: string, value: string) => {
      const res = await entry.conn.request('session/set_config_option', { sessionId, configId, value }, timeout);
      entry.catalog = mergeCatalog(entry.catalog, parseCatalog(res));
    };
    // The worker's access level depends on its mode, so a turn never runs in another one.
    const mode = request.mode;
    if (mode && !catalog().modes.some((m) => m.value === mode)) {
      const modes = catalog().modes.map((m) => m.value);
      throw new TaggedError('Agent does not offer the ' + mode + ' mode that AgentMux uses for ' + request.access + ' access'
        + (modes.length ? ' (modes: ' + modes.join(', ') + ')' : ''), 'agent');
    }
    if (mode && catalog().current.mode !== mode) {
      try {
        if (catalog().configIds.mode) await set(catalog().configIds.mode!, mode);
        else await entry.conn.request('session/set_mode', { sessionId, modeId: mode }, timeout);
        catalog().current.mode = mode;
      } catch (error) {
        if (!entry.conn.alive) throw error;
        throw new TaggedError('Could not select agent mode ' + mode + ' for ' + request.access + ' access: ' + message(error), 'agent');
      }
    }
    // The agent is the authority on accepted values (it may accept models it does not list),
    // so values are not pre-validated; a refusal names what the catalog offers.
    const offered = (list: { value: string }[]) => list.length ? ' (available: ' + list.map((c) => c.value).join(', ') + ')' : '';
    // Whether the agent offered a thought level before the model switch: if it is gone after
    // the switch, the chosen model has none (AGY's Orchestrator models).
    const offeredLevels = Boolean(catalog().configIds.thoughtLevel);
    if (request.model && catalog().current.model !== request.model) {
      try {
        if (catalog().configIds.model) await set(catalog().configIds.model!, request.model);
        else if (catalog().legacyModelState) await entry.conn.request('session/set_model', { sessionId, modelId: request.model }, timeout);
        else throw new Error('agent exposes no model selection');
        catalog().current.model = request.model;
      } catch (error) {
        if (!entry.conn.alive) throw error;
        throw new TaggedError('Could not select model ' + request.model + ': ' + message(error) + offered(catalog().models), 'model');
      }
    }
    if (request.thoughtLevel && catalog().current.thoughtLevel !== request.thoughtLevel) {
      if (!catalog().configIds.thoughtLevel) {
        const model = catalog().current.model;
        warnings.push((offeredLevels && model ? model + ' has no thought level setting' : 'Agent exposes no thought level option') + '; ' + request.thoughtLevel + ' was not applied');
      } else {
        try {
          await set(catalog().configIds.thoughtLevel!, request.thoughtLevel);
          catalog().current.thoughtLevel = request.thoughtLevel;
        } catch (error) {
          if (!entry.conn.alive) throw error;
          warnings.push('Could not select thought level ' + request.thoughtLevel + ': ' + message(error) + offered(catalog().thoughtLevels));
        }
      }
    }
  }

  private onUpdate(entry: Entry, params: any): void {
    const active = entry.active;
    if (!params || params.sessionId !== entry.sessionId) return;
    const update = params.update;
    if (!update || typeof update.sessionUpdate !== 'string') return;
    if (update.sessionUpdate === 'config_option_update') {
      entry.catalog = mergeCatalog(entry.catalog, parseCatalog(update));
      if (active && !active.loading) active.onUpdate?.({ kind: 'config', catalog: entry.catalog });
      return;
    }
    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      if (entry.catalog) entry.catalog.current.mode = update.currentModeId;
      if (active && !active.loading) active.onUpdate?.({ kind: 'mode', mode: update.currentModeId });
      return;
    }
    if (!active || active.loading) return;
    const normalized = normalizeUpdate(update);
    if (!normalized) return;
    if (normalized.kind === 'message') active.text += normalized.text;
    try { active.onUpdate?.(normalized); } catch { /* listener errors never break the turn */ }
  }

  private onPermission(entry: Entry, params: any): { outcome: PermissionDecision } {
    const cancelled = { outcome: { outcome: 'cancelled' as const } };
    const active = entry.active;
    if (!active || !active.onPermission || params?.sessionId !== entry.sessionId) return cancelled;
    const options: PermissionOption[] = Array.isArray(params.options)
      ? params.options.filter((o: any) => o && typeof o.optionId === 'string').map((o: any) => ({ optionId: o.optionId, name: String(o.name ?? o.optionId), kind: String(o.kind ?? '') }))
      : [];
    const tc = params.toolCall ?? {};
    const request: PermissionRequest = {
      toolCall: {
        toolCallId: String(tc.toolCallId ?? ''),
        ...(typeof tc.title === 'string' ? { title: tc.title } : {}),
        ...(typeof tc.kind === 'string' ? { kind: tc.kind } : {}),
        // A location without a path is kept with an empty one, which the workspace check refuses.
        ...(Array.isArray(tc.locations) ? { locations: tc.locations.map((l: any) => ({ path: typeof l?.path === 'string' ? l.path : '' })) } : {}),
        ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
      },
      options,
    };
    try {
      const decision = active.onPermission(request);
      if (decision.outcome !== 'selected' || !options.some((o) => o.optionId === decision.optionId)) return cancelled;
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    } catch {
      return cancelled;
    }
  }
}

class TaggedError extends Error {
  constructor(message: string, readonly kind: NonNullable<AcpTurnResult['errorKind']>) { super(message); }
}

class CanceledError extends Error {}

export function normalizeUpdate(update: any): NormalizedUpdate | undefined {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const content = update.content;
      return content && content.type === 'text' && typeof content.text === 'string' ? { kind: 'message', text: content.text } : undefined;
    }
    case 'agent_thought_chunk': return { kind: 'thought' };
    case 'tool_call':
    case 'tool_call_update':
      if (typeof update.toolCallId !== 'string') return undefined;
      return {
        kind: 'tool', id: update.toolCallId,
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
        ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
        ...(typeof update.status === 'string' ? { status: update.status } : update.sessionUpdate === 'tool_call' ? { status: 'pending' } : {}),
      };
    case 'plan':
    case 'plan_update':
      return Array.isArray(update.entries) ? {
        kind: 'plan',
        entries: update.entries.filter((e: any) => typeof e?.content === 'string').slice(0, 50)
          .map((e: any) => ({ content: String(e.content).slice(0, 200), status: String(e.status ?? 'pending') })),
      } : undefined;
    case 'plan_removed': return { kind: 'plan', entries: [] };
    case 'usage_update':
      return typeof update.used === 'number' && typeof update.size === 'number' ? {
        kind: 'usage', used: update.used, size: update.size,
        ...(update.cost && typeof update.cost.amount === 'number' && typeof update.cost.currency === 'string' ? { cost: { amount: update.cost.amount, currency: update.cost.currency } } : {}),
      } : undefined;
    default: return undefined;
  }
}

function initializeParams() {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'agentmux', version: '0.3.0' },
  };
}

function checkProtocol(init: any): void {
  if (!init || typeof init.protocolVersion !== 'number') throw new AcpError('ACP initialize returned no protocol version');
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new AcpError('Unsupported ACP protocol version ' + init.protocolVersion + ' (agentmux supports ' + ACP_PROTOCOL_VERSION + ')');
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function stderrSuffix(conn: AcpConnection): string {
  const text = conn.stderr.trim();
  return text ? ' — ' + text.slice(-400) : '';
}

function failure(error: unknown, kind: NonNullable<AcpTurnResult['errorKind']>, stderr: string, warnings: string[]): AcpTurnResult {
  return { error: message(error), errorKind: kind, stderr, configWarnings: warnings };
}

/** Most models a probe switches through to learn per-model thought levels. */
const MAX_LEVEL_PROBES = 32;
/** Longest wait for one model switch; a slower answer is treated as a hung agent. */
const LEVEL_PROBE_REQUEST_MS = 5_000;

/** Switch the probe session through every model (no prompt is sent) and record which thought
 * levels each one offers. Agents such as AGY drop the thought_level option entirely for a model
 * that has none, so the union in catalog.thoughtLevels is not enough to validate a combination.
 * A model whose switch fails is left out, so callers fall back to the union for it. The whole pass
 * is bounded by budgetMs and stops at the first timeout, so it never turns a probe into a failure. */
async function probeModelLevels(conn: AcpConnection, sessionId: string, catalog: AgentCatalog, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs;
  const configId = catalog.configIds.model;
  if (!configId || !catalog.models.length) return;
  const original = catalog.current.model;
  const levels: Record<string, string[]> = {};
  const union = new Map(catalog.thoughtLevels.map((l) => [l.value, l]));
  let thoughtId = catalog.configIds.thoughtLevel;
  let switched = false;
  const remaining = () => Math.min(LEVEL_PROBE_REQUEST_MS, deadline - Date.now());
  for (const model of catalog.models.slice(0, MAX_LEVEL_PROBES)) {
    if (model.value === original) {
      levels[model.value] = catalog.configIds.thoughtLevel ? catalog.thoughtLevels.map((l) => l.value) : [];
      continue;
    }
    if (remaining() <= 0) break;
    // Set before the request: a switch that timed out on our side may still have happened.
    switched = true;
    try {
      const res = await conn.request('session/set_config_option', { sessionId, configId, value: model.value }, remaining());
      const seen = parseCatalog(res);
      // A reply without the config, or for another model (an agent may refuse a gated model quietly), says nothing about this one.
      if (!seen.configIds.model || (seen.current.model && seen.current.model !== model.value)) continue;
      levels[model.value] = seen.configIds.thoughtLevel ? seen.thoughtLevels.map((l) => l.value) : [];
      for (const l of seen.thoughtLevels) if (!union.has(l.value)) union.set(l.value, l);
      thoughtId ??= seen.configIds.thoughtLevel;
    } catch (error) {
      if (!conn.alive || /timed out/i.test(message(error))) break;
    }
  }
  if (switched && original && conn.alive) {
    await conn.request('session/set_config_option', { sessionId, configId, value: original }, LEVEL_PROBE_REQUEST_MS).catch(() => undefined);
  }
  if (!Object.keys(levels).length) return;
  catalog.modelThoughtLevels = levels;
  catalog.thoughtLevels = [...union.values()];
  if (thoughtId) catalog.configIds.thoughtLevel = thoughtId;
}
