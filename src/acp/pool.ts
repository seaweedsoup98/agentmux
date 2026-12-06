import { AcpConnection, AcpError, ACP_PROTOCOL_VERSION, type AcpLaunch } from './connection.js';
import { mergeCatalog, modeForAccess, parseCatalog, type AgentCatalog } from './catalog.js';
import type { AcpTurnRequest, AcpTurnResult, NormalizedUpdate, PermissionDecision, PermissionOption, PermissionRequest, TurnTransport } from '../transport.js';
export type { AcpTurnRequest, AcpTurnResult, NormalizedUpdate, PermissionDecision, PermissionOption, PermissionRequest } from '../transport.js';

/** Long-lived ACP sessions owned by the execution owner (normally the broker).
 * One agent process per managed AgentMux session; it is reused across turns and
 * closed after an idle period, then resumed or reloaded on the next turn. */

interface ActiveTurn {
  jobId: string;
  text: string;
  loading: boolean;
  onUpdate?: (update: NormalizedUpdate) => void;
  onPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
  cancel: () => void;
}

interface Entry {
  conn: AcpConnection;
  launchKey: string;
  init: any;
  sessionId?: string;
  catalog?: AgentCatalog;
  active?: ActiveTurn;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const INIT_TIMEOUT = 60_000;
const SESSION_TIMEOUT = 120_000;
const CONFIG_TIMEOUT = 30_000;
const CANCEL_GRACE = 5_000;

export class AcpSessionPool implements TurnTransport {
  private readonly entries = new Map<string, Entry>();
  private readonly byJob = new Map<string, string>();

  constructor(private readonly idleMs = 10 * 60_000) {}

  activeCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry.active) n++;
    return n;
  }

  cancel(jobId: string): boolean {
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
      if (created?.sessionId && init?.agentCapabilities?.sessionCapabilities?.close) {
        await conn.request('session/close', { sessionId: created.sessionId }, 10_000).catch(() => undefined);
      }
      return {
        catalog: parseCatalog(created),
        agentInfo: init?.agentInfo ? { name: init.agentInfo.name, version: init.agentInfo.version } : undefined,
        authMethods: Array.isArray(init?.authMethods) ? init.authMethods.map((m: any) => String(m?.id)) : [],
      };
    } catch (error) {
      if (!conn.alive) throw new Error((error instanceof Error ? error.message : String(error)) + (conn.stderr.trim() ? ' — ' + conn.stderr.trim().slice(-400) : ''));
      throw error;
    } finally {
      await conn.close();
    }
  }

  async runTurn(request: AcpTurnRequest): Promise<AcpTurnResult> {
    const warnings: string[] = [];
    let entry: Entry;
    try {
      entry = await this.ensureEntry(request);
    } catch (error) {
      return failure(error, 'exited', '', warnings);
    }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    if (entry.active) return { error: 'Agent session already has an active turn', errorKind: 'protocol', stderr: '', configWarnings: warnings };

    let canceled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const requestCancel = () => {
      if (entry.sessionId) entry.conn.notify('session/cancel', { sessionId: entry.sessionId });
      if (!killTimer) {
        killTimer = setTimeout(() => entry.conn.kill(), CANCEL_GRACE);
        killTimer.unref();
      }
    };
    const active: ActiveTurn = {
      jobId: request.jobId, text: '', loading: false,
      onUpdate: request.onUpdate, onPermission: request.onPermission,
      cancel: () => { canceled = true; requestCancel(); },
    };
    entry.active = active;
    this.byJob.set(request.jobId, request.agentId);
    const timer = setTimeout(() => { timedOut = true; requestCancel(); }, request.timeoutMs);
    timer.unref();

    try {
      await this.ensureSession(entry, request, active);
      if (canceled || timedOut) throw new AcpError(timedOut ? 'Turn timed out before the prompt was sent' : 'Canceled before the prompt was sent');
      await request.onSession?.(entry.sessionId!, entry.catalog!);
      await this.applyConfig(entry, request, warnings);
      if (canceled || timedOut) throw new AcpError(timedOut ? 'Turn timed out before the prompt was sent' : 'Canceled before the prompt was sent');
      const result = await entry.conn.request('session/prompt', {
        sessionId: entry.sessionId,
        prompt: [{ type: 'text', text: request.prompt }],
      });
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : undefined;
      const out: AcpTurnResult = {
        nativeSessionId: entry.sessionId, response: active.text || undefined, stopReason,
        canceled: canceled || stopReason === 'cancelled', timedOut, stderr: entry.conn.stderr,
        catalog: entry.catalog, configWarnings: warnings,
      };
      if (timedOut) out.error = 'ACP turn timed out';
      else if (stopReason && stopReason !== 'end_turn' && stopReason !== 'cancelled') {
        out.error = 'Agent stopped: ' + stopReason;
        out.errorKind = 'agent';
      } else if (!stopReason) { out.error = 'ACP prompt returned no stop reason'; out.errorKind = 'protocol'; }
      return out;
    } catch (error) {
      const kind = error instanceof TaggedError ? error.kind : entry.conn.alive ? 'protocol' : 'exited';
      const res = failure(error, kind, entry.conn.stderr, warnings);
      res.nativeSessionId = entry.sessionId;
      res.response = active.text || undefined;
      res.canceled = canceled;
      res.timedOut = timedOut;
      res.catalog = entry.catalog;
      if (timedOut) res.error = 'ACP turn timed out';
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

  private async ensureEntry(request: AcpTurnRequest): Promise<Entry> {
    const existing = this.entries.get(request.agentId);
    if (existing && existing.conn.alive && existing.launchKey === request.launchKey) return existing;
    if (existing) await this.closeAgent(request.agentId);
    const conn = new AcpConnection(request.launch);
    const entry: Entry = { conn, launchKey: request.launchKey, init: undefined };
    conn.onNotification('session/update', (params) => this.onUpdate(entry, params));
    conn.onRequest('session/request_permission', (params) => this.onPermission(entry, params));
    conn.onExit(() => { if (this.entries.get(request.agentId) === entry) this.entries.delete(request.agentId); });
    this.entries.set(request.agentId, entry);
    try {
      entry.init = await conn.request('initialize', initializeParams(), INIT_TIMEOUT);
      checkProtocol(entry.init);
    } catch (error) {
      this.entries.delete(request.agentId);
      await conn.close();
      throw new Error((error instanceof Error ? error.message : String(error)) + (conn.stderr.trim() ? ' — ' + conn.stderr.trim().slice(-400) : ''));
    }
    return entry;
  }

  private async ensureSession(entry: Entry, request: AcpTurnRequest, active: ActiveTurn): Promise<void> {
    if (entry.sessionId && (!request.nativeSessionId || request.nativeSessionId === entry.sessionId)) return;
    const caps = entry.init?.agentCapabilities ?? {};
    const cwd = request.launch.cwd;
    let result: any;
    if (request.nativeSessionId) {
      try {
        if (caps.sessionCapabilities?.resume) {
          result = await entry.conn.request('session/resume', { sessionId: request.nativeSessionId, cwd, mcpServers: [] }, SESSION_TIMEOUT);
        } else if (caps.loadSession) {
          active.loading = true; // History replay is not part of this turn's output.
          try { result = await entry.conn.request('session/load', { sessionId: request.nativeSessionId, cwd, mcpServers: [] }, SESSION_TIMEOUT); }
          finally { active.loading = false; }
        } else {
          throw new TaggedError('Agent cannot resume or load sessions; the native conversation cannot continue', 'session');
        }
      } catch (error) {
        if (error instanceof TaggedError) throw error;
        throw new TaggedError('Could not resume native session ' + request.nativeSessionId + ': ' + (error instanceof Error ? error.message : String(error)), 'session');
      }
      entry.sessionId = request.nativeSessionId;
    } else {
      result = await entry.conn.request('session/new', { cwd, mcpServers: [] }, SESSION_TIMEOUT);
      if (!result || typeof result.sessionId !== 'string') throw new TaggedError('session/new returned no session ID', 'protocol');
      entry.sessionId = result.sessionId;
    }
    entry.catalog = mergeCatalog(entry.catalog, parseCatalog(result));
  }

  private async applyConfig(entry: Entry, request: AcpTurnRequest, warnings: string[]): Promise<void> {
    const catalog = entry.catalog!;
    const sessionId = entry.sessionId!;
    const set = async (configId: string, value: string) => {
      const res = await entry.conn.request('session/set_config_option', { sessionId, configId, value }, CONFIG_TIMEOUT);
      entry.catalog = mergeCatalog(entry.catalog, parseCatalog(res));
    };
    const mode = modeForAccess(request.access, catalog.modes);
    if (mode && catalog.current.mode !== mode.value) {
      try {
        if (catalog.configIds.mode) await set(catalog.configIds.mode, mode.value);
        else if (catalog.legacyModeState) await entry.conn.request('session/set_mode', { sessionId, modeId: mode.value }, CONFIG_TIMEOUT);
        entry.catalog!.current.mode = mode.value;
      } catch (error) {
        // The access ceiling is still enforced by launch flags and the permission router.
        warnings.push('Could not select agent mode ' + mode.value + ': ' + message(error));
      }
    }
    if (request.model && entry.catalog!.current.model !== request.model) {
      try {
        if (entry.catalog!.configIds.model) await set(entry.catalog!.configIds.model, request.model);
        else if (entry.catalog!.legacyModelState) await entry.conn.request('session/set_model', { sessionId, modelId: request.model }, CONFIG_TIMEOUT);
        else throw new Error('agent exposes no model selection');
        entry.catalog!.current.model = request.model;
      } catch (error) {
        throw new TaggedError('Could not select model ' + request.model + ': ' + message(error), 'model');
      }
    }
    if (request.thoughtLevel && entry.catalog!.current.thoughtLevel !== request.thoughtLevel) {
      if (entry.catalog!.configIds.thoughtLevel) {
        try {
          await set(entry.catalog!.configIds.thoughtLevel, request.thoughtLevel);
          entry.catalog!.current.thoughtLevel = request.thoughtLevel;
        } catch (error) { warnings.push('Could not select thought level ' + request.thoughtLevel + ': ' + message(error)); }
      } else warnings.push('Agent exposes no thought level option; ' + request.thoughtLevel + ' was not applied');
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
    active.onUpdate?.(normalized);
  }

  private async onPermission(entry: Entry, params: any): Promise<{ outcome: PermissionDecision }> {
    const active = entry.active;
    if (!active || !active.onPermission || params?.sessionId !== entry.sessionId) return { outcome: { outcome: 'cancelled' } };
    const options: PermissionOption[] = Array.isArray(params.options)
      ? params.options.filter((o: any) => o && typeof o.optionId === 'string').map((o: any) => ({ optionId: o.optionId, name: String(o.name ?? o.optionId), kind: String(o.kind ?? '') }))
      : [];
    const tc = params.toolCall ?? {};
    const request: PermissionRequest = {
      toolCall: {
        toolCallId: String(tc.toolCallId ?? ''),
        ...(typeof tc.title === 'string' ? { title: tc.title } : {}),
        ...(typeof tc.kind === 'string' ? { kind: tc.kind } : {}),
        ...(Array.isArray(tc.locations) ? { locations: tc.locations.filter((l: any) => typeof l?.path === 'string').map((l: any) => ({ path: l.path })) } : {}),
        ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
      },
      options,
    };
    try {
      const decision = await active.onPermission(request);
      if (decision.outcome === 'selected' && !options.some((o) => o.optionId === decision.optionId)) return { outcome: { outcome: 'cancelled' } };
      return { outcome: decision };
    } catch {
      return { outcome: { outcome: 'cancelled' } };
    }
  }
}

class TaggedError extends Error {
  constructor(message: string, readonly kind: NonNullable<AcpTurnResult['errorKind']>) { super(message); }
}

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

function failure(error: unknown, kind: NonNullable<AcpTurnResult['errorKind']>, stderr: string, warnings: string[]): AcpTurnResult {
  return { error: message(error), errorKind: kind, stderr, configWarnings: warnings };
}
