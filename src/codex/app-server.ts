import { AcpConnection, AcpError, type AcpLaunch } from '../acp/connection.js';
import { levelName, levelRank, type AgentCatalog, type CatalogChoice } from '../acp/catalog.js';
import type {
  AcpTurnRequest, AcpTurnResult, NormalizedUpdate, TurnTransport,
} from '../transport.js';
import type { AccessMode } from '../types.js';
import { codexWorkerConfig } from '../worker-mcp.js';
import { CODEX_PLAN_PROVIDER } from '../codex-login.js';

/** Codex workers over the official Codex app-server protocol (`codex app-server`, stdio,
 * newline-delimited JSON-RPC). Mirrors AcpSessionPool: one long-lived app-server process per
 * AgentMux agent, reused across turns and closed after an idle period; the native session ID
 * is the app-server thread ID, resumed with thread/resume on a fresh process.
 *
 * Protocol (verified against codex-cli 0.155.1 `codex app-server generate-ts`):
 *   client -> server: initialize, initialized (notification), model/list, config/read, thread/start,
 *                     thread/resume, turn/start, turn/interrupt
 *   server -> client: turn/started, turn/completed, item/started, item/completed,
 *                     item/agentMessage/delta, item/reasoning/summaryPartAdded, turn/plan/updated,
 *                     thread/tokenUsage/updated, error, model/rerouted
 *   server requests:  item/commandExecution/requestApproval, item/fileChange/requestApproval,
 *                     item/permissions/requestApproval, item/tool/requestUserInput,
 *                     mcpServer/elicitation/request, execCommandApproval, applyPatchApproval (legacy) */

export const CODEX_APP_SERVER_ARGS = ['app-server'];

export function codexAppServerLaunch(cwd: string, command = 'codex', env?: NodeJS.ProcessEnv): AcpLaunch {
  return { command, args: [...CODEX_APP_SERVER_ARGS], cwd, ...(env ? { env } : {}) };
}

const LABEL = 'Codex app-server';
const INIT_TIMEOUT = 60_000;
const MODEL_LIST_TIMEOUT = 30_000;
const THREAD_TIMEOUT = 120_000;
/** Codex starts MCP servers when a thread opens and fixes the model's tools when a turn starts, so
 * the first turn waits this long for the AgentMux server (Codex's own startup timeout is 10 s). */
const MCP_STARTUP_TIMEOUT = 15_000;
const AGENTMUX_SERVER = 'agentmux';
const TURN_START_TIMEOUT = 120_000;
const INTERRUPT_TIMEOUT = 10_000;
const CANCEL_GRACE = 5_000;
const MAX_MODEL_PAGES = 20;
/** High-volume notifications AgentMux does not use. */
const OPT_OUT_NOTIFICATIONS = [
  'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'command/exec/outputDelta',
  'process/outputDelta', 'rawResponseItem/completed', 'rawResponse/completed', 'item/reasoning/textDelta',
  'item/reasoning/summaryTextDelta', 'thread/realtime/outputAudio/delta',
];

type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** The worker's access level is its sandbox. Workers run with approval policy "never" at every
 * level: an action the sandbox blocks comes back to Codex as an error and the turn goes on. */
export function sandboxForAccess(access: AccessMode): SandboxMode {
  return access === 'read-only' ? 'read-only' : access === 'full' ? 'danger-full-access' : 'workspace-write';
}

/** Fails closed unless Codex reports the thread's model provider and it is the one this turn may
 * use. A signed-in account (`expected` set) needs exactly that provider. The Codex app login
 * (`expected` unset) keeps any provider the user configured except AgentMux's plan provider: a
 * plan thread silently opened there would run on the wrong login. */
export function checkThreadProvider(expected: string | undefined, reported: unknown, threadId: string): void {
  if (typeof reported !== 'string' || !reported) {
    throw new TaggedError('Codex did not report the model provider of thread ' + threadId + ', so its login cannot be checked. No prompt was sent.', 'session');
  }
  if (expected ? reported !== expected : reported === CODEX_PLAN_PROVIDER) {
    throw new TaggedError('Codex opened thread ' + threadId + ' with model provider ' + reported + ' instead of '
      + (expected ?? 'the Codex app login\'s provider') + ': it belongs to '
      + (expected ? 'the Codex app login and cannot continue under an AgentMux-signed-in account' : 'an AgentMux-signed-in account and cannot continue under the Codex app login')
      + '. No prompt was sent.', 'session');
  }
}

export interface CodexModel { id: string; displayName: string; description?: string; hidden: boolean; efforts: string[]; defaultEffort?: string; isDefault: boolean }

interface ModelInfo { catalog: AgentCatalog; models: Map<string, CodexModel> }

interface ActiveTurn {
  jobId: string;
  threadId?: string;
  turnId?: string;
  /** Streamed text per agentMessage item. */
  streamed: Map<string, string>;
  lastMessageItem?: string;
  finalText?: string;
  lastText?: string;
  emittedAny: boolean;
  /** turn/completed payloads seen, keyed by turn ID (may arrive before the turn/start response). */
  completed: Map<string, any>;
  onCompleted?: (turn: any) => void;
  errorMessage?: string;
  canceled: boolean;
  timedOut: boolean;
  interruptSent: boolean;
  onUpdate?: (update: NormalizedUpdate) => void;
  cancel: () => void;
}

interface Entry {
  conn: AcpConnection;
  launchKey: string;
  init: any;
  threadId?: string;
  catalog: AgentCatalog;
  models: Map<string, CodexModel>;
  catalogWarning?: string;
  active?: ActiveTurn;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** MCP server startup reported by Codex, keyed by thread ID and server name. */
  mcpStartup: Map<string, { status: string; error?: string }>;
  mcpWaiters: Set<() => void>;
}

class TaggedError extends Error {
  constructor(message: string, readonly kind: NonNullable<AcpTurnResult['errorKind']>) { super(message); }
}

export class CodexAppServerPool implements TurnTransport {
  private readonly entries = new Map<string, Entry>();
  private readonly byJob = new Map<string, string>();
  /** Jobs whose app-server is still starting; cancel() marks them so the turn never sends a prompt. */
  private readonly starting = new Map<string, { canceled: boolean }>();

  constructor(private readonly idleMs = 10 * 60_000) {}

  activeCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry.active) n++;
    return n;
  }

  openCount(): number {
    return this.entries.size;
  }

  async steer(jobId: string, text: string): Promise<import('../types.js').SteerResult> {
    const entry = this.entries.get(this.byJob.get(jobId) ?? '');
    const active = entry?.active;
    if (!entry || !active || active.jobId !== jobId || !active.threadId || !active.turnId ||
        active.canceled || active.timedOut || active.completed.has(active.turnId)) return 'unavailable';
    try {
      const result = await entry.conn.request('turn/steer', {
        threadId: active.threadId, expectedTurnId: active.turnId,
        input: [{ type: 'text', text, text_elements: [] }],
      }, 5000);
      return result?.turnId === active.turnId ? 'steer' : 'unknown';
    } catch (error) {
      return error instanceof AcpError && error.code !== undefined ? 'unavailable' : 'unknown';
    }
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

  /** Probe without a thread or turn: initialize + model/list. Used for registration. */
  static async probe(launch: AcpLaunch, timeoutMs = 60_000): Promise<{ catalog: AgentCatalog; agentInfo?: { name?: string; version?: string }; authMethods: string[] }> {
    const conn = new AcpConnection(launch, { label: LABEL });
    try {
      const init = await initialize(conn, timeoutMs);
      const { catalog } = await listModels(conn, timeoutMs);
      return { catalog, agentInfo: agentInfo(init), authMethods: [] };
    } catch (error) {
      throw withStderr(error, conn);
    } finally {
      await conn.close();
    }
  }

  async runTurn(request: AcpTurnRequest): Promise<AcpTurnResult> {
    const warnings: string[] = [];
    let entry: Entry;
    const startup = { canceled: false };
    this.starting.set(request.jobId, startup);
    try {
      entry = await this.ensureEntry(request);
    } catch (error) {
      return { error: message(error), errorKind: 'exited', stderr: '', configWarnings: warnings, ...(startup.canceled ? { canceled: true } : {}) };
    } finally {
      this.starting.delete(request.jobId);
    }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    if (entry.active) return { error: 'Agent session already has an active turn', errorKind: 'protocol', stderr: '', configWarnings: warnings };
    if (entry.catalogWarning) warnings.push(entry.catalogWarning);

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const active: ActiveTurn = {
      jobId: request.jobId, streamed: new Map(), emittedAny: false, completed: new Map(),
      canceled: startup.canceled, timedOut: false, interruptSent: false,
      onUpdate: request.onUpdate,
      cancel: () => { active.canceled = true; requestCancel(); },
    };
    const requestCancel = () => {
      for (const check of entry.mcpWaiters) check();
      this.sendInterrupt(entry, active);
      if (!killTimer) {
        killTimer = setTimeout(() => entry.conn.kill(), CANCEL_GRACE);
        killTimer.unref();
      }
    };
    entry.active = active;
    this.byJob.set(request.jobId, request.agentId);
    const timer = setTimeout(() => { active.timedOut = true; requestCancel(); }, request.timeoutMs);
    timer.unref();
    const notSent = () => new AcpError(active.timedOut ? 'Turn timed out before the prompt was sent' : 'Canceled before the prompt was sent');

    try {
      if (active.canceled) throw notSent();
      await this.ensureThread(entry, request, warnings);
      active.threadId = entry.threadId;
      if (active.canceled || active.timedOut) throw notSent();
      await request.onSession?.(entry.threadId!, entry.catalog);
      const overrides = this.turnOverrides(entry, request, warnings);
      if (active.canceled || active.timedOut) throw notSent();

      const completion = new Promise<any>((resolve) => { active.onCompleted = resolve; });
      const exited = entry.conn.exited.then((error) => { throw new TaggedError(error.message, 'exited'); });
      exited.catch(() => undefined);
      const started = await Promise.race([
        entry.conn.request('turn/start', {
          threadId: entry.threadId,
          input: [{ type: 'text', text: request.prompt, text_elements: [] }],
          ...overrides,
        }, TURN_START_TIMEOUT),
        exited,
      ]);
      const turnId = typeof started?.turn?.id === 'string' ? started.turn.id : undefined;
      if (!turnId) throw new TaggedError('turn/start returned no turn ID', 'protocol');
      active.turnId = turnId;
      if (overrides.model) entry.catalog.current.model = overrides.model;
      if (overrides.effort) entry.catalog.current.thoughtLevel = overrides.effort;
      if (active.canceled || active.timedOut) this.sendInterrupt(entry, active);
      const turn = active.completed.get(turnId) ?? await Promise.race([completion, exited]);
      return this.result(entry, active, turn, warnings);
    } catch (error) {
      const kind = error instanceof TaggedError ? error.kind : entry.conn.alive ? 'protocol' : 'exited';
      const res: AcpTurnResult = {
        error: message(error), errorKind: kind, stderr: entry.conn.stderr, configWarnings: warnings,
        nativeSessionId: entry.threadId, response: responseText(active), canceled: active.canceled,
        timedOut: active.timedOut, catalog: entry.catalog,
      };
      if (active.timedOut) res.error = 'Codex turn timed out';
      return res;
    } finally {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      entry.active = undefined;
      this.byJob.delete(request.jobId);
      if (!entry.conn.alive) {
        if (this.entries.get(request.agentId) === entry) this.entries.delete(request.agentId);
      } else {
        entry.idleTimer = setTimeout(() => { void this.closeAgent(request.agentId); }, this.idleMs);
        entry.idleTimer.unref();
      }
    }
  }

  private result(entry: Entry, active: ActiveTurn, turn: any, warnings: string[]): AcpTurnResult {
    const status = typeof turn?.status === 'string' ? turn.status : undefined;
    const stopReason = status === 'completed' ? 'end_turn' : status === 'interrupted' ? 'cancelled' : status;
    const out: AcpTurnResult = {
      nativeSessionId: entry.threadId, response: responseText(active), stopReason,
      canceled: active.canceled || status === 'interrupted', timedOut: active.timedOut,
      stderr: entry.conn.stderr, catalog: entry.catalog, configWarnings: warnings,
    };
    if (active.timedOut) out.error = 'Codex turn timed out';
    else if (status === 'failed') {
      const err = turn?.error ?? {};
      const info = errorInfo(err.codexErrorInfo);
      out.error = 'Codex turn failed' + (info ? ' (' + info + ')' : '') + ': '
        + (typeof err.message === 'string' && err.message ? err.message : active.errorMessage ?? 'unknown error');
      out.errorKind = 'agent';
    } else if (status !== 'completed' && status !== 'interrupted') {
      out.error = 'Codex turn ended with unexpected status ' + String(status);
      out.errorKind = 'protocol';
    }
    return out;
  }

  private sendInterrupt(entry: Entry, active: ActiveTurn): void {
    if (active.interruptSent || !active.threadId || !active.turnId || !entry.conn.alive) return;
    active.interruptSent = true;
    entry.conn.request('turn/interrupt', { threadId: active.threadId, turnId: active.turnId }, INTERRUPT_TIMEOUT).catch(() => undefined);
  }

  private async ensureEntry(request: AcpTurnRequest): Promise<Entry> {
    const existing = this.entries.get(request.agentId);
    if (existing && existing.conn.alive && existing.launchKey === request.launchKey) return existing;
    if (existing) await this.closeAgent(request.agentId);
    const conn = new AcpConnection(request.launch, { label: LABEL });
    const entry: Entry = { conn, launchKey: request.launchKey, init: undefined, catalog: emptyCatalog(), models: new Map(), mcpStartup: new Map(), mcpWaiters: new Set() };
    this.wire(entry);
    conn.onExit(() => { if (this.entries.get(request.agentId) === entry) this.entries.delete(request.agentId); });
    this.entries.set(request.agentId, entry);
    try {
      entry.init = await initialize(conn, INIT_TIMEOUT);
    } catch (error) {
      this.entries.delete(request.agentId);
      await conn.close();
      throw withStderr(error, conn);
    }
    try {
      const info = await listModels(conn, MODEL_LIST_TIMEOUT);
      entry.catalog = info.catalog;
      entry.models = info.models;
    } catch (error) {
      // The catalog is advisory: the thread still starts with Codex's configured default model.
      entry.catalogWarning = 'Could not read the Codex model catalog: ' + message(error);
    }
    return entry;
  }

  private async ensureThread(entry: Entry, request: AcpTurnRequest, warnings: string[]): Promise<void> {
    if (entry.threadId && request.nativeSessionId === entry.threadId) return;
    // Another thread is about to open: until it passes every check, this entry has none.
    entry.threadId = undefined;
    if (request.model) this.checkModel(entry, request.model);
    const common = {
      cwd: request.launch.cwd,
      sandbox: sandboxForAccess(request.access),
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      ...(request.model ? { model: request.model } : {}),
      ...(request.codexModelProvider ? { modelProvider: request.codexModelProvider } : {}),
    };
    const config = await this.workerConfig(entry, request, warnings);
    let overridden = false;
    // The overrides are not a reason to fail the turn: a Codex that rejects them runs the thread
    // with the user's own configuration.
    const open = async (method: string, params: Record<string, unknown>) => {
      if (!config) return entry.conn.request(method, params, THREAD_TIMEOUT);
      try {
        const opened = await entry.conn.request(method, { ...params, config }, THREAD_TIMEOUT);
        overridden = true;
        return opened;
      } catch (error) {
        // Only a JSON-RPC error about the configuration: after a timeout Codex may still open
        // the thread, and a session error (thread not found) is not the overrides' fault.
        if (!entry.conn.alive || !(error instanceof AcpError) || error.code === undefined
            || !/config|mcp_servers|feature|plugin|transport|approval/i.test(error.message)) throw error;
        warnings.push('Codex rejected the worker MCP overrides (' + message(error) + '); this Codex worker uses your own MCP configuration'
          + ' and may be refused AgentMux tools.');
        return entry.conn.request(method, params, THREAD_TIMEOUT);
      }
    };
    let result: any;
    let threadId: string;
    if (request.nativeSessionId) {
      try {
        result = await open('thread/resume', { threadId: request.nativeSessionId, ...common, excludeTurns: true });
      } catch (error) {
        if (!entry.conn.alive) throw new TaggedError(message(error), 'exited');
        // Codex keeps the model provider a thread was started with: a thread of the Codex app login
        // ("openai") and one of an AgentMux-signed-in account cannot trade places on resume.
        if (/model provider|modelProviderNotConfigured|provider .*not configured/i.test(message(error))) {
          throw new TaggedError('Codex thread ' + request.nativeSessionId + ' was started under ' + (request.codexModelProvider
            ? 'the Codex app login, so it cannot continue under an AgentMux-signed-in account. Switch back with agentmux accounts switch codex default, or start a new worker.'
            : 'an AgentMux-signed-in account, so it cannot continue under the Codex app login. Switch to a signed-in account with agentmux accounts switch codex <id>, or start a new worker.')
            + ' No prompt was sent. (' + message(error) + ')', 'session');
        }
        throw new TaggedError('Could not resume Codex thread ' + request.nativeSessionId + ': ' + message(error), 'session');
      }
      // Only the exact thread asked for may receive the prompt: never fill in a missing ID.
      const resumed = typeof result?.thread?.id === 'string' ? result.thread.id : undefined;
      if (resumed !== request.nativeSessionId) {
        throw new TaggedError(resumed ? 'Codex resumed thread ' + resumed + ' instead of ' + request.nativeSessionId + '; no prompt was sent'
          : 'thread/resume returned no thread ID for ' + request.nativeSessionId + '; no prompt was sent', 'session');
      }
      threadId = resumed;
    } else {
      result = await open('thread/start', common);
      if (typeof result?.thread?.id !== 'string') throw new TaggedError('thread/start returned no thread ID', 'protocol');
      threadId = result.thread.id;
    }
    // The thread ID is cached on the entry only once every check below passed: a cached ID skips
    // ensureThread on the next turn, so a rejected thread must never be remembered.
    checkThreadProvider(request.codexModelProvider, result?.modelProvider, threadId);
    // The approval override is set exactly when the thread has an AgentMux server.
    if (overridden && config?.['mcp_servers.agentmux.default_tools_approval_mode']) await this.awaitMcpServer(entry, threadId, AGENTMUX_SERVER, warnings);
    if (typeof result?.model === 'string') entry.catalog.current.model = result.model;
    if (typeof result?.reasoningEffort === 'string') entry.catalog.current.thoughtLevel = result.reasoningEffort;
    else if (entry.catalog.current.model) {
      const effort = entry.models.get(entry.catalog.current.model)?.defaultEffort;
      if (effort) entry.catalog.current.thoughtLevel = effort;
    }
    this.checkAccountModel(request, request.model ?? entry.catalog.current.model, request.thoughtLevel ?? entry.catalog.current.thoughtLevel);
    entry.threadId = threadId;
  }

  /** An AgentMux-signed-in account runs only a model and effort its own catalog lists. AgentMux never
   * substitutes another model or level: the turn fails before the prompt instead. */
  private checkAccountModel(request: AcpTurnRequest, model: string | undefined, effort: string | undefined): void {
    const account = request.codexAccountModels;
    if (!account) return;
    if (!model) throw new TaggedError('Codex did not report the thread model, so it cannot be checked against account ' + account.account + '; no prompt was sent', 'model');
    const listed = account.models.find((m) => m.slug === model);
    if (!listed) {
      throw new TaggedError('Codex account ' + account.account + ' does not offer model ' + model + ' (offers: ' + account.models.map((m) => m.slug).join(', ')
        + '). The model was not changed; switch accounts or choose a model explicitly.', 'model');
    }
    if (effort && listed.efforts?.length && !listed.efforts.includes(effort)) {
      throw new TaggedError('Codex account ' + account.account + ' does not offer reasoning effort ' + effort + ' for ' + model + ' (offers: ' + listed.efforts.join(', ')
        + '). The effort was not changed.', 'model');
    }
  }

  /** Waits until Codex reports the thread's MCP server as started or failed: a turn that starts
   * earlier runs without that server's tools. */
  private async awaitMcpServer(entry: Entry, threadId: string, name: string, warnings: string[]): Promise<void> {
    const key = threadId + '/' + name;
    const settled = () => { const s = entry.mcpStartup.get(key); return s && s.status !== 'starting' ? s : undefined; };
    let wake = () => {};
    const timer = new Promise<void>((resolve) => { const t = setTimeout(resolve, MCP_STARTUP_TIMEOUT); t.unref(); wake = () => { clearTimeout(t); resolve(); }; });
    // A cancel or timeout before the prompt is sent ends the wait too.
    const check = () => { if (settled() || entry.active?.canceled || entry.active?.timedOut) wake(); };
    entry.mcpWaiters.add(check);
    try {
      check();
      await Promise.race([timer, entry.conn.exited]);
    } finally { entry.mcpWaiters.delete(check); }
    const state = settled();
    if (!entry.conn.alive || state?.status === 'ready') return;
    warnings.push(state
      ? 'The AgentMux server did not start in this Codex worker (' + (state.error ?? state.status) + '); it runs without AgentMux tools.'
      : 'The AgentMux server had not started in this Codex worker after ' + MCP_STARTUP_TIMEOUT / 1000 + ' s; this turn may run without AgentMux tools.');
  }

  /** Overrides for a worker (see codexWorkerConfig), from the user's effective config. */
  private async workerConfig(entry: Entry, request: AcpTurnRequest, warnings: string[]): Promise<Record<string, unknown> | undefined> {
    try {
      const read = await entry.conn.request('config/read', { cwd: request.launch.cwd }, THREAD_TIMEOUT);
      return codexWorkerConfig(read?.config, request.mcpServers?.[0], Boolean(request.isolateMcp));
    } catch (error) {
      if (!entry.conn.alive) throw new TaggedError(message(error), 'exited');
      warnings.push('Could not read the Codex configuration (' + message(error) + '); this Codex worker uses your own MCP configuration'
        + ' and may be refused AgentMux tools.');
      return undefined;
    }
  }

  private checkModel(entry: Entry, model: string): void {
    if (entry.models.size && !entry.models.has(model)) {
      throw new TaggedError('Unknown Codex model ' + model + ' (known: ' + entry.catalog.models.map((m) => m.value).join(', ') + ')', 'model');
    }
  }

  /** Model and reasoning effort are turn/start overrides ("this turn and subsequent turns"). */
  private turnOverrides(entry: Entry, request: AcpTurnRequest, warnings: string[]): { model?: string; effort?: string } {
    const out: { model?: string; effort?: string } = {};
    if (request.model) {
      this.checkModel(entry, request.model);
      out.model = request.model;
    }
    this.checkAccountModel(request, out.model ?? entry.catalog.current.model, request.thoughtLevel ?? entry.catalog.current.thoughtLevel);
    if (request.thoughtLevel) {
      const modelId = out.model ?? entry.catalog.current.model;
      const supported = modelId ? entry.models.get(modelId)?.efforts : undefined;
      if (supported && supported.length && !supported.includes(request.thoughtLevel)) {
        warnings.push('Codex model ' + modelId + ' does not support reasoning effort ' + request.thoughtLevel
          + ' (supported: ' + supported.join(', ') + '); it was not applied');
      } else out.effort = request.thoughtLevel;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Server -> client traffic

  private wire(entry: Entry): void {
    const { conn } = entry;
    const current = (params: any): ActiveTurn | undefined => {
      const active = entry.active;
      if (!active || !params || params.threadId !== active.threadId) return undefined;
      if (active.turnId && typeof params.turnId === 'string' && params.turnId !== active.turnId) return undefined;
      return active;
    };
    const emit = (active: ActiveTurn, update: NormalizedUpdate) => { try { active.onUpdate?.(update); } catch { /* listener errors never break the turn */ } };

    conn.onNotification('mcpServer/startupStatus/updated', (params) => {
      if (typeof params?.threadId !== 'string' || typeof params?.name !== 'string' || typeof params?.status !== 'string') return;
      entry.mcpStartup.set(params.threadId + '/' + params.name, { status: params.status, ...(typeof params.error === 'string' ? { error: params.error } : {}) });
      for (const check of entry.mcpWaiters) check();
    });
    conn.onNotification('turn/completed', (params) => {
      const active = entry.active;
      const turn = params?.turn;
      if (!active || params?.threadId !== active.threadId || typeof turn?.id !== 'string') return;
      active.completed.set(turn.id, turn);
      if (active.turnId === turn.id) active.onCompleted?.(turn);
    });
    conn.onNotification('item/agentMessage/delta', (params) => {
      const active = current(params);
      if (!active || typeof params.delta !== 'string' || typeof params.itemId !== 'string') return;
      this.startMessage(active, params.itemId, emit);
      active.streamed.set(params.itemId, (active.streamed.get(params.itemId) ?? '') + params.delta);
      if (params.delta) { active.emittedAny = true; emit(active, { kind: 'message', text: params.delta }); }
    });
    conn.onNotification('item/started', (params) => {
      const active = current(params);
      const item = params?.item;
      if (!active || !item || typeof item.type !== 'string') return;
      if (item.type === 'agentMessage') { this.startMessage(active, String(item.id), emit); return; }
      if (item.type === 'reasoning') { emit(active, { kind: 'thought' }); return; }
      const update = toolUpdate(item, 'started');
      if (update) emit(active, update);
    });
    conn.onNotification('item/completed', (params) => {
      const active = current(params);
      const item = params?.item;
      if (!active || !item || typeof item.type !== 'string') return;
      if (item.type === 'agentMessage') {
        const id = String(item.id);
        const text = typeof item.text === 'string' ? item.text : active.streamed.get(id) ?? '';
        if (!active.streamed.has(id) && text) {
          // Not streamed: deliver the whole message once.
          this.startMessage(active, id, emit);
          active.emittedAny = true;
          emit(active, { kind: 'message', text });
        }
        active.streamed.set(id, text);
        active.lastText = text;
        if (item.phase === 'final_answer') active.finalText = text;
        return;
      }
      const update = toolUpdate(item, 'completed');
      if (update) emit(active, update);
    });
    conn.onNotification('item/reasoning/summaryPartAdded', (params) => {
      const active = current(params);
      if (active) emit(active, { kind: 'thought' });
    });
    conn.onNotification('turn/plan/updated', (params) => {
      const active = current(params);
      if (!active || !Array.isArray(params.plan)) return;
      emit(active, {
        kind: 'plan',
        entries: params.plan.filter((s: any) => typeof s?.step === 'string').slice(0, 50)
          .map((s: any) => ({ content: String(s.step).slice(0, 200), status: planStatus(s.status) })),
      });
    });
    conn.onNotification('thread/tokenUsage/updated', (params) => {
      const active = current(params);
      const usage = params?.tokenUsage;
      if (!active || !usage) return;
      const used = usage.last?.totalTokens;
      const size = usage.modelContextWindow;
      if (typeof used === 'number' && typeof size === 'number') emit(active, { kind: 'usage', used, size });
    });
    conn.onNotification('error', (params) => {
      const active = current(params);
      if (active && params.willRetry !== true && typeof params.error?.message === 'string') active.errorMessage = params.error.message;
    });
    conn.onNotification('model/rerouted', (params) => {
      const active = current(params);
      if (!active || typeof params.toModel !== 'string') return;
      entry.catalog.current.model = params.toModel;
      emit(active, { kind: 'config', catalog: entry.catalog });
    });

    // Workers run with approval policy "never", so Codex does not ask; anything it asks anyway is
    // declined. No human is attached: questions get no answers and MCP elicitations are declined.
    conn.onRequest('item/commandExecution/requestApproval', async () => ({ decision: 'decline' }));
    conn.onRequest('item/fileChange/requestApproval', async () => ({ decision: 'decline' }));
    conn.onRequest('item/permissions/requestApproval', async () => ({ permissions: {}, scope: 'turn' }));
    const legacyDenied = { decision: { denied: { rejection: 'AgentMux workers run without approvals' } } };
    conn.onRequest('execCommandApproval', async () => legacyDenied);
    conn.onRequest('applyPatchApproval', async () => legacyDenied);
    conn.onRequest('item/tool/requestUserInput', async () => ({ answers: {} }));
    conn.onRequest('mcpServer/elicitation/request', async () => ({ action: 'decline', content: null, _meta: null }));
  }

  private startMessage(active: ActiveTurn, itemId: string, emit: (a: ActiveTurn, u: NormalizedUpdate) => void): void {
    if (active.lastMessageItem === itemId) return;
    // Separate consecutive agent messages (commentary, final answer) in the streamed output.
    if (active.lastMessageItem !== undefined && active.emittedAny) emit(active, { kind: 'message', text: '\n\n' });
    active.lastMessageItem = itemId;
  }
}

// ---------------------------------------------------------------------------
// Helpers

async function initialize(conn: AcpConnection, timeoutMs: number): Promise<any> {
  const init = await conn.request('initialize', {
    clientInfo: { name: 'agentmux', title: 'AgentMux', version: '0.3.0' },
    capabilities: { experimentalApi: false, requestAttestation: false, optOutNotificationMethods: OPT_OUT_NOTIFICATIONS },
  }, timeoutMs);
  if (!init || typeof init !== 'object') throw new AcpError('Codex app-server initialize returned no result');
  conn.notify('initialized', undefined);
  return init;
}

async function listModels(conn: AcpConnection, timeoutMs: number): Promise<ModelInfo> {
  const models = new Map<string, CodexModel>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    const res = await conn.request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) }, timeoutMs);
    for (const raw of Array.isArray(res?.data) ? res.data : []) {
      const model = parseModel(raw);
      if (model && !models.has(model.id)) models.set(model.id, model);
    }
    cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
    if (!cursor) break;
  }
  return { catalog: catalogFromModels([...models.values()]), models };
}

function parseModel(raw: any): CodexModel | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const id = typeof raw.model === 'string' && raw.model ? raw.model : typeof raw.id === 'string' ? raw.id : undefined;
  if (!id) return undefined;
  const efforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts.map((e: any) => typeof e === 'string' ? e : e?.reasoningEffort).filter((e: unknown): e is string => typeof e === 'string')
    : [];
  return {
    id,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : id,
    ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
    hidden: raw.hidden === true,
    efforts,
    ...(typeof raw.defaultReasoningEffort === 'string' ? { defaultEffort: raw.defaultReasoningEffort } : {}),
    isDefault: raw.isDefault === true,
  };
}

/** Visible models become the catalog; thought levels are the union of their reasoning efforts. */
export function catalogFromModels(models: CodexModel[], observedAt = new Date().toISOString()): AgentCatalog {
  const visible = models.filter((m) => !m.hidden);
  const efforts = new Map<string, CatalogChoice>();
  for (const model of visible) for (const effort of model.efforts) if (!efforts.has(effort)) efforts.set(effort, { value: effort, name: levelName(effort) });
  const fallback = visible.find((m) => m.isDefault) ?? models.find((m) => m.isDefault);
  return {
    models: visible.map((m) => ({ value: m.id, name: m.displayName, ...(m.description ? { description: m.description } : {}) })),
    thoughtLevels: [...efforts.values()].sort((a, b) => levelRank(a.value) - levelRank(b.value)),
    modes: [],
    current: { ...(fallback ? { model: fallback.id } : {}), ...(fallback?.defaultEffort ? { thoughtLevel: fallback.defaultEffort } : {}) },
    configIds: {},
    observedAt,
  };
}

function emptyCatalog(): AgentCatalog {
  return { models: [], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: new Date().toISOString() };
}

function agentInfo(init: any): { name?: string; version?: string } | undefined {
  const ua = typeof init?.userAgent === 'string' ? init.userAgent : '';
  const version = /^[^/\s]+\/(\S+)/.exec(ua)?.[1];
  return { name: 'codex-app-server', ...(version ? { version } : {}) };
}

function toolUpdate(item: any, phase: 'started' | 'completed'): NormalizedUpdate | undefined {
  const id = typeof item.id === 'string' ? item.id : undefined;
  if (!id) return undefined;
  let title: string | undefined;
  let toolKind: string;
  switch (item.type) {
    case 'commandExecution': title = typeof item.command === 'string' ? item.command : undefined; toolKind = 'execute'; break;
    case 'fileChange': {
      const paths = Array.isArray(item.changes) ? item.changes.map((c: any) => c?.path).filter((p: unknown) => typeof p === 'string') : [];
      title = paths.length ? 'Edit ' + paths.slice(0, 3).join(', ') + (paths.length > 3 ? ' (+' + (paths.length - 3) + ')' : '') : 'Edit files';
      toolKind = 'edit';
      break;
    }
    case 'mcpToolCall': title = [item.server, item.tool].filter((s) => typeof s === 'string').join('.') || undefined; toolKind = 'other'; break;
    case 'dynamicToolCall': title = typeof item.tool === 'string' ? item.tool : undefined; toolKind = 'other'; break;
    case 'collabAgentToolCall': title = 'Subagent ' + String(item.tool ?? ''); toolKind = 'other'; break;
    case 'webSearch': title = typeof item.query === 'string' ? 'Web search: ' + item.query : 'Web search'; toolKind = 'fetch'; break;
    case 'imageView': title = typeof item.path === 'string' ? 'View ' + item.path : 'View image'; toolKind = 'read'; break;
    case 'imageGeneration': title = 'Generate image'; toolKind = 'other'; break;
    default: return undefined;
  }
  const status = phase === 'started' ? 'in_progress' : toolStatus(item);
  return { kind: 'tool', id, ...(title ? { title: title.slice(0, 300) } : {}), toolKind, status };
}

function toolStatus(item: any): string {
  if (item.success === false) return 'failed';
  switch (item.status) {
    case 'inProgress': return 'in_progress';
    case 'failed': case 'declined': return 'failed';
    default: return 'completed';
  }
}

function planStatus(status: unknown): string {
  return status === 'inProgress' ? 'in_progress' : status === 'completed' ? 'completed' : 'pending';
}

function errorInfo(info: unknown): string | undefined {
  if (typeof info === 'string') return info === 'other' ? undefined : info;
  if (info && typeof info === 'object') return Object.keys(info)[0];
  return undefined;
}

function responseText(active: ActiveTurn): string | undefined {
  const text = active.finalText ?? active.lastText ?? (active.lastMessageItem ? active.streamed.get(active.lastMessageItem) : undefined);
  return text || undefined;
}

function compactObject(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null));
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function withStderr(error: unknown, conn: AcpConnection): Error {
  if (conn.alive) return error instanceof Error ? error : new Error(String(error));
  return new Error(message(error) + (conn.stderr.trim() ? ' — ' + conn.stderr.trim().slice(-400) : ''));
}
