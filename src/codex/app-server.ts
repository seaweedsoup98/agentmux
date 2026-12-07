import { AcpConnection, AcpError, type AcpLaunch } from '../acp/connection.js';
import type { AgentCatalog, CatalogChoice } from '../acp/catalog.js';
import type {
  AcpTurnRequest, AcpTurnResult, NormalizedUpdate, PermissionDecision, PermissionOption, PermissionRequest, TurnTransport,
} from '../transport.js';
import type { AccessMode } from '../types.js';
import { codexWorkerConfig } from '../worker-mcp.js';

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
type ApprovalPolicy = 'on-request' | 'never';

export function sandboxForAccess(access: AccessMode): SandboxMode {
  return access === 'read-only' ? 'read-only' : access === 'full' ? 'danger-full-access' : 'workspace-write';
}

/** Approvals must reach the parent (onPermission) except for full access. */
export function approvalPolicyForAccess(access: AccessMode): ApprovalPolicy {
  return access === 'full' ? 'never' : 'on-request';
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
  fileChanges: Map<string, string[]>;
  canceled: boolean;
  timedOut: boolean;
  interruptSent: boolean;
  /** Resolves when the turn is canceled or timed out, so pending approvals are answered. */
  aborted: Promise<void>;
  abort: () => void;
  onUpdate?: (update: NormalizedUpdate) => void;
  onPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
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
    let abort!: () => void;
    const aborted = new Promise<void>((resolve) => { abort = resolve; });
    const active: ActiveTurn = {
      jobId: request.jobId, streamed: new Map(), emittedAny: false, completed: new Map(), fileChanges: new Map(),
      canceled: startup.canceled, timedOut: false, interruptSent: false, aborted, abort,
      onUpdate: request.onUpdate, onPermission: request.onPermission,
      cancel: () => { active.canceled = true; requestCancel(); },
    };
    const requestCancel = () => {
      active.abort();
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
      active.abort();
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
    const entry: Entry = { conn, launchKey: request.launchKey, init: undefined, catalog: emptyCatalog(), models: new Map() };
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
    if (request.model) this.checkModel(entry, request.model);
    const common = {
      cwd: request.launch.cwd,
      sandbox: sandboxForAccess(request.access),
      approvalPolicy: approvalPolicyForAccess(request.access),
      approvalsReviewer: 'user',
      ...(request.model ? { model: request.model } : {}),
    };
    const config = request.isolateMcp ? await this.workerConfig(entry, request, warnings) : undefined;
    // Worker isolation is a context saving, not a reason to fail the turn: a Codex that rejects
    // the overrides runs the thread with the user's own configuration.
    const open = async (method: string, params: Record<string, unknown>) => {
      if (!config) return entry.conn.request(method, params, THREAD_TIMEOUT);
      try {
        return await entry.conn.request(method, { ...params, config }, THREAD_TIMEOUT);
      } catch (error) {
        // Only a JSON-RPC error about the configuration: after a timeout Codex may still open
        // the thread, and a session error (thread not found) is not the overrides' fault.
        if (!entry.conn.alive || !(error instanceof AcpError) || error.code === undefined
            || !/config|mcp_servers|feature|plugin|transport/i.test(error.message)) throw error;
        warnings.push('Codex rejected the worker MCP overrides (' + message(error) + '); this Codex worker loads your own MCP servers.');
        return entry.conn.request(method, params, THREAD_TIMEOUT);
      }
    };
    let result: any;
    if (request.nativeSessionId) {
      try {
        result = await open('thread/resume', { threadId: request.nativeSessionId, ...common, excludeTurns: true });
      } catch (error) {
        if (!entry.conn.alive) throw new TaggedError(message(error), 'exited');
        throw new TaggedError('Could not resume Codex thread ' + request.nativeSessionId + ': ' + message(error), 'session');
      }
      entry.threadId = typeof result?.thread?.id === 'string' ? result.thread.id : request.nativeSessionId;
    } else {
      result = await open('thread/start', common);
      if (typeof result?.thread?.id !== 'string') throw new TaggedError('thread/start returned no thread ID', 'protocol');
      entry.threadId = result.thread.id;
    }
    if (typeof result?.model === 'string') entry.catalog.current.model = result.model;
    if (typeof result?.reasoningEffort === 'string') entry.catalog.current.thoughtLevel = result.reasoningEffort;
    else if (entry.catalog.current.model) {
      const effort = entry.models.get(entry.catalog.current.model)?.defaultEffort;
      if (effort) entry.catalog.current.thoughtLevel = effort;
    }
  }

  /** Overrides for a worker that loads only AgentMux, from the user's effective config. */
  private async workerConfig(entry: Entry, request: AcpTurnRequest, warnings: string[]): Promise<Record<string, unknown> | undefined> {
    try {
      const read = await entry.conn.request('config/read', { cwd: request.launch.cwd }, THREAD_TIMEOUT);
      return codexWorkerConfig(read?.config, request.mcpServers?.[0]);
    } catch (error) {
      if (!entry.conn.alive) throw new TaggedError(message(error), 'exited');
      warnings.push('Could not read the Codex configuration (' + message(error) + '); this Codex worker loads your own MCP servers.');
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
      if (item.type === 'fileChange' && Array.isArray(item.changes)) {
        active.fileChanges.set(String(item.id), item.changes.map((c: any) => c?.path).filter((p: unknown): p is string => typeof p === 'string'));
      }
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

    conn.onRequest('item/commandExecution/requestApproval', (params) => this.approveCommand(entry, params));
    conn.onRequest('item/fileChange/requestApproval', (params) => this.approveFileChange(entry, params));
    conn.onRequest('item/permissions/requestApproval', (params) => this.approvePermissions(entry, params));
    conn.onRequest('execCommandApproval', (params) => this.approveLegacy(entry, params, 'exec'));
    conn.onRequest('applyPatchApproval', (params) => this.approveLegacy(entry, params, 'patch'));
    // No human is attached: questions get no answers and MCP elicitations are declined.
    conn.onRequest('item/tool/requestUserInput', async () => ({ answers: {} }));
    conn.onRequest('mcpServer/elicitation/request', async () => ({ action: 'decline', content: null, _meta: null }));
  }

  private startMessage(active: ActiveTurn, itemId: string, emit: (a: ActiveTurn, u: NormalizedUpdate) => void): void {
    if (active.lastMessageItem === itemId) return;
    // Separate consecutive agent messages (commentary, final answer) in the streamed output.
    if (active.lastMessageItem !== undefined && active.emittedAny) emit(active, { kind: 'message', text: '\n\n' });
    active.lastMessageItem = itemId;
  }

  /** Route an approval through onPermission. Returns the selected option ID, or undefined when
   * declined, unanswered, canceled or invalid. `turnAborted` tells cancel apart from decline. */
  private async ask(entry: Entry, params: any, request: PermissionRequest): Promise<{ optionId?: string; turnAborted: boolean }> {
    const active = entry.active;
    if (!active || !active.onPermission || params?.threadId !== active.threadId) return { turnAborted: !active };
    if (active.canceled || active.timedOut) return { turnAborted: true };
    let decision: PermissionDecision | undefined;
    try {
      decision = await Promise.race([active.onPermission(request), active.aborted.then(() => undefined)]);
    } catch { decision = undefined; }
    if (active.canceled || active.timedOut) return { turnAborted: true };
    if (!decision || decision.outcome !== 'selected' || !request.options.some((o) => o.optionId === decision.optionId)) return { turnAborted: false };
    return { optionId: decision.optionId, turnAborted: false };
  }

  private async approveCommand(entry: Entry, params: any): Promise<{ decision: string }> {
    const command = typeof params?.command === 'string' ? params.command : undefined;
    const request: PermissionRequest = {
      toolCall: {
        toolCallId: String(params?.approvalId ?? params?.itemId ?? ''),
        title: command ?? (typeof params?.reason === 'string' ? params.reason : 'Run command'),
        kind: 'execute',
        ...(typeof params?.cwd === 'string' ? { locations: [{ path: params.cwd }] } : {}),
        rawInput: compactObject({ command, cwd: params?.cwd, reason: params?.reason, kind: params?.kind, networkApprovalContext: params?.networkApprovalContext }),
      },
      options: STANDARD_OPTIONS,
      // Under approvalPolicy on-request an approved command runs outside the sandbox.
      requires: 'full',
    };
    const answer = await this.ask(entry, params, request);
    return { decision: answer.optionId ?? (answer.turnAborted ? 'cancel' : 'decline') };
  }

  private async approveFileChange(entry: Entry, params: any): Promise<{ decision: string }> {
    const paths = entry.active?.fileChanges.get(String(params?.itemId)) ?? [];
    const request: PermissionRequest = {
      toolCall: {
        toolCallId: String(params?.itemId ?? ''),
        title: paths.length ? 'Edit ' + paths.slice(0, 3).join(', ') + (paths.length > 3 ? ' (+' + (paths.length - 3) + ')' : '') : 'Apply file changes',
        kind: 'edit',
        ...(paths.length ? { locations: paths.map((path) => ({ path })) } : {}),
        rawInput: compactObject({ reason: params?.reason, grantRoot: params?.grantRoot }),
      },
      options: STANDARD_OPTIONS,
      // A grant root allows writes outside the workspace for the rest of the session.
      ...(params?.grantRoot ? { requires: 'full' as const } : {}),
    };
    const answer = await this.ask(entry, params, request);
    return { decision: answer.optionId ?? (answer.turnAborted ? 'cancel' : 'decline') };
  }

  private async approvePermissions(entry: Entry, params: any): Promise<{ permissions: Record<string, unknown>; scope: 'turn' | 'session' }> {
    const requested = params?.permissions ?? {};
    const request: PermissionRequest = {
      toolCall: {
        toolCallId: String(params?.itemId ?? ''),
        title: typeof params?.reason === 'string' && params.reason ? params.reason : 'Grant additional permissions',
        kind: 'other',
        ...(typeof params?.cwd === 'string' ? { locations: [{ path: params.cwd }] } : {}),
        rawInput: compactObject({ permissions: requested, cwd: params?.cwd, reason: params?.reason }),
      },
      options: PERMISSION_OPTIONS,
      requires: 'full',
    };
    const answer = await this.ask(entry, params, request);
    if (answer.optionId !== 'grant_turn' && answer.optionId !== 'grant_session') return { permissions: {}, scope: 'turn' };
    const granted: Record<string, unknown> = {};
    if (requested.network) granted.network = requested.network;
    if (requested.fileSystem) granted.fileSystem = requested.fileSystem;
    return { permissions: granted, scope: answer.optionId === 'grant_session' ? 'session' : 'turn' };
  }

  /** Legacy (v1) approval requests; v2 clients normally receive the item/* variants. */
  private async approveLegacy(entry: Entry, params: any, kind: 'exec' | 'patch'): Promise<{ decision: unknown }> {
    const active = entry.active;
    const shaped = { ...params, threadId: params?.conversationId };
    const files = kind === 'patch' && params?.fileChanges && typeof params.fileChanges === 'object' ? Object.keys(params.fileChanges) : [];
    const command = kind === 'exec' && Array.isArray(params?.command) ? params.command.join(' ') : undefined;
    const request: PermissionRequest = {
      toolCall: {
        toolCallId: String(params?.approvalId ?? params?.callId ?? ''),
        title: command ?? (files.length ? 'Edit ' + files.slice(0, 3).join(', ') : 'Apply file changes'),
        kind: kind === 'exec' ? 'execute' : 'edit',
        ...(files.length ? { locations: files.map((path) => ({ path })) } : {}),
        rawInput: compactObject({ command: params?.command, cwd: params?.cwd, reason: params?.reason }),
      },
      options: STANDARD_OPTIONS,
      ...(kind === 'exec' || params?.grantRoot ? { requires: 'full' as const } : {}),
    };
    const answer = active ? await this.ask(entry, shaped, request) : { turnAborted: true };
    if (answer.optionId === 'accept') return { decision: 'approved' };
    if (answer.optionId === 'acceptForSession') return { decision: 'approved_for_session' };
    if (answer.turnAborted) return { decision: 'abort' };
    return { decision: { denied: { rejection: 'Declined by the AgentMux parent agent' } } };
  }
}

const STANDARD_OPTIONS: PermissionOption[] = [
  { optionId: 'accept', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'acceptForSession', name: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
];

const PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'grant_turn', name: 'Grant for this turn', kind: 'allow_once' },
  { optionId: 'grant_session', name: 'Grant for this session', kind: 'allow_always' },
  { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
];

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

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Visible models become the catalog; thought levels are the union of their reasoning efforts. */
export function catalogFromModels(models: CodexModel[], observedAt = new Date().toISOString()): AgentCatalog {
  const visible = models.filter((m) => !m.hidden);
  const efforts = new Map<string, CatalogChoice>();
  for (const model of visible) for (const effort of model.efforts) if (!efforts.has(effort)) efforts.set(effort, { value: effort, name: effort });
  const rank = (v: string) => { const i = EFFORT_ORDER.indexOf(v); return i < 0 ? EFFORT_ORDER.length : i; };
  const fallback = visible.find((m) => m.isDefault) ?? models.find((m) => m.isDefault);
  return {
    models: visible.map((m) => ({ value: m.id, name: m.displayName, ...(m.description ? { description: m.description } : {}) })),
    thoughtLevels: [...efforts.values()].sort((a, b) => rank(a.value) - rank(b.value)),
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
