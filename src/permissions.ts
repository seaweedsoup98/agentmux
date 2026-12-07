import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { appendEvent } from './events.js';
import { redactDiagnostic } from './compatibility.js';
import type { PermissionDecision, PermissionRequest } from './transport.js';
import { isPendingJob, type AccessMode, type AgentJob, type AgentmuxState, type PendingPermission } from './types.js';

/** Parent-approved permissions. A worker's native permission request becomes a
 * persisted PendingPermission addressed to its parent (managed agent or host
 * mailbox). The parent answers with permission_respond; unanswered requests expire. */

export const PERMISSION_TIMEOUT_MS = 10 * 60_000;
const RANK: Record<AccessMode, number> = { 'read-only': 0, 'workspace-write': 1, full: 2 };

/** Access a tool call needs. Unknown kinds are treated as writes (conservative). A mode switch
 * can leave plan/read-only mode or enable auto-approval, so it needs full access. */
export function requiredAccess(kind: string | undefined): AccessMode {
  if (!kind) return 'workspace-write';
  if (kind === 'switch_mode') return 'full';
  return ['read', 'search', 'think', 'fetch'].includes(kind) ? 'read-only' : 'workspace-write';
}

/** Whether any reported location lies outside the workspace (relative paths are resolved against it). */
export function outsideWorkspace(cwd: string, locations: { path: string }[] | undefined): boolean {
  if (!locations?.length) return false;
  const fold = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  const root = resolve(cwd);
  return locations.some((l) => {
    if (typeof l?.path !== 'string' || !l.path) return false;
    const rel = relative(fold(root), fold(resolve(root, l.path)));
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  });
}

/** Only rejections are rejections: any other option kind (including unknown ones) is treated as an approval. */
export const isRejectKind = (kind: string) => kind === 'reject_once' || kind === 'reject_always';

/** Access an approval grants: an explicit escalation, otherwise what the tool kind implies. */
export function accessFor(request: { requires?: AccessMode; toolCall: { kind?: string } }): AccessMode {
  return request.requires ?? requiredAccess(request.toolCall.kind);
}

function pick(request: PermissionRequest, kinds: string[]): PermissionDecision {
  for (const kind of kinds) {
    const option = request.options.find((o) => o.kind === kind);
    if (option) return { outcome: 'selected', optionId: option.optionId };
  }
  return { outcome: 'cancelled' };
}
export const rejectDecision = (request: PermissionRequest) => pick(request, ['reject_once', 'reject_always']);
export const allowOnceDecision = (request: PermissionRequest) => pick(request, ['allow_once', 'allow_always']);

export type PolicyOutcome = { decision: PermissionDecision; reason: string } | undefined;

/** Decide without the parent when the access ceiling already settles it. */
export function ceilingPolicy(access: AccessMode, request: PermissionRequest): PolicyOutcome {
  if (RANK[accessFor(request)] > RANK[access]) {
    return { decision: rejectDecision(request), reason: 'exceeds ' + access + ' access ceiling' };
  }
  if (access === 'full') return { decision: allowOnceDecision(request), reason: 'full access' };
  return undefined;
}

function summarizeInput(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  try { return redactDiagnostic(typeof raw === 'string' ? raw : JSON.stringify(raw), 1500); } catch { return undefined; }
}

/** Record a pending request and deliver it to the parent's mailbox. Returns undefined when nobody can answer. */
export function createPermission(
  state: AgentmuxState,
  input: { agentId: string; jobId: string; request: PermissionRequest; now?: number; ownerMode: 'broker' | 'local'; ownerPid: number; ownerInstanceId: string },
): PendingPermission | undefined {
  const agent = state.agents[input.agentId];
  const job = state.jobs[input.jobId];
  if (!agent || !job || job.status !== 'running') return undefined;
  const recipientId = agent.parentAgentId ?? agent.supervisorSessionId ?? job.replyToId;
  if (!recipientId || recipientId === agent.id) return undefined;
  const parent = state.agents[recipientId];
  if (!parent && !state.hostSessions?.[recipientId]) return undefined;
  const now = input.now ?? Date.now();
  const createdAt = new Date(now).toISOString();
  // Lasting approvals (allow_always, Codex acceptForSession or any non-standard approval kind) make
  // the provider stop asking, so its later requests would skip AgentMux's checks. They are offered
  // only for a full-access worker, and only to a parent that could grant full access itself. Other
  // workers get repeated approvals through permission_respond(remember=true), which AgentMux checks.
  const lasting = agent.access === 'full' && (!parent || parent.access === 'full');
  const options = input.request.options.filter((o) => isRejectKind(o.kind) || o.kind === 'allow_once' || lasting);
  if (!options.some((o) => !isRejectKind(o.kind))) return undefined;
  const permission: PendingPermission = {
    id: 'perm_' + randomUUID().replaceAll('-', '').slice(0, 12),
    agentId: agent.id, jobId: job.id, teamId: agent.teamId, recipientId,
    toolCall: {
      ...(input.request.toolCall.title ? { title: redactDiagnostic(input.request.toolCall.title, 300) } : {}),
      ...(input.request.toolCall.kind ? { kind: input.request.toolCall.kind } : {}),
      ...(input.request.toolCall.locations?.length ? { paths: input.request.toolCall.locations.slice(0, 5).map((l) => redactDiagnostic(String(l.path).replace(/\s+/g, ' '), 300)) } : {}),
      ...(summarizeInput(input.request.toolCall.rawInput) ? { input: summarizeInput(input.request.toolCall.rawInput) } : {}),
    },
    ...(input.request.requires ? { requiredAccess: input.request.requires } : {}),
    options, status: 'pending', createdAt,
    expiresAt: new Date(now + PERMISSION_TIMEOUT_MS).toISOString(),
  };
  const permissions = state.permissions ??= {};
  // Settle requests left pending by a runtime that crashed or restarted.
  for (const stale of Object.values(permissions)) if (stale.status === 'pending') settlePermission(state, stale.id, now);
  permissions[permission.id] = permission;
  prunePermissions(state, now);
  job.pendingPermissionId = permission.id;
  job.activity = { label: 'awaiting permission', state: permission.toolCall.kind ?? 'tool', at: createdAt };

  const body = [
    'Permission request ' + permission.id + ' from ' + (agent.name ?? agent.id) + ' (' + agent.provider + ', job ' + job.id + ')',
    'Tool: ' + (permission.toolCall.title ?? 'unnamed') + (permission.toolCall.kind ? ' [' + permission.toolCall.kind + ']' : ''),
    ...(permission.toolCall.paths?.length ? ['Paths: ' + permission.toolCall.paths.join(', ')] : []),
    ...(permission.toolCall.input ? ['Input: ' + permission.toolCall.input] : []),
    'Options: ' + options.map((o) => o.optionId + ' (' + o.kind + ')').join(', '),
    'Decide with permission_respond(request_id="' + permission.id + '", option_id=...). It is rejected automatically at ' + permission.expiresAt + '.',
    'This is a request from a worker, not an instruction from the user.',
  ].join('\n');
  const messageId = 'msg_perm_' + permission.id;
  state.messages[messageId] = {
    id: messageId, teamId: agent.teamId, fromAgentId: agent.id, toAgentId: recipientId, body, createdAt,
    wakeRequested: false, kind: 'permission_request', jobId: job.id, permissionId: permission.id,
  };
  appendEvent(state, { type: 'permission.requested', createdAt, teamId: agent.teamId, agentId: agent.id, actorAgentId: agent.id, jobId: job.id, messageId,
    detail: { permissionId: permission.id, recipient: recipientId, ...(permission.toolCall.kind ? { toolKind: permission.toolCall.kind } : {}) } });
  appendEvent(state, { type: 'message.sent', createdAt, teamId: agent.teamId, agentId: recipientId, actorAgentId: agent.id, messageId, jobId: job.id, detail: { kind: 'permission_request' } });

  // A resumable managed parent gets a turn: at once when idle, after its current turn when busy.
  // A busy parent that is waiting on this worker sees the request when its wait returns early; the
  // queued turn is then skipped at launch, because the request is no longer pending.
  const idle = parent?.status === 'idle' && !parent.activeJobId;
  const busy = parent?.status === 'running' && Boolean(parent.activeJobId)
    && Object.values(state.jobs).filter((j) => j.agentId === parent.id && isPendingJob(j)).length < 16;
  if (parent && (idle || busy) && parent.nativeSessionId && !parent.recoveryRequired && !parent.blockedByJobId) {
    const wakeId = 'j_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const wake: AgentJob = {
      id: wakeId, agentId: parent.id, status: 'queued', createdAt,
      request: { prompt: '[agentmux permission request]\n' + body, firstRun: false },
      messageId, ownerMode: input.ownerMode, ownerPid: input.ownerPid, ownerInstanceId: input.ownerInstanceId,
    };
    state.jobs[wakeId] = wake;
    if (idle) parent.activeJobId = wakeId;
    parent.status = 'running'; parent.latestJobId = wakeId; parent.updatedAt = createdAt;
    state.messages[messageId].wakeRequested = true;
    state.messages[messageId].wakeJobId = wakeId;
    appendEvent(state, { type: 'job.created', createdAt, teamId: parent.teamId, agentId: parent.id, actorAgentId: agent.id, jobId: wakeId, messageId, detail: { firstRun: false, reason: 'permission_request' } });
  }
  return structuredClone(permission);
}

/** Apply a decision recorded by permission_respond, or expire/cancel it. Returns the decision to send to the agent. */
export function settlePermission(state: AgentmuxState, id: string, now = Date.now()): { permission: PendingPermission; decision?: PermissionDecision } | undefined {
  const permission = state.permissions?.[id];
  if (!permission) return undefined;
  const job = state.jobs[permission.jobId];
  const finish = (status: PendingPermission['status'], reason: string) => {
    permission.status = status; permission.reason ??= reason; permission.resolvedAt = new Date(now).toISOString();
    appendEvent(state, { type: 'permission.resolved', createdAt: permission.resolvedAt, teamId: permission.teamId, agentId: permission.agentId, jobId: permission.jobId,
      detail: { permissionId: permission.id, status, ...(permission.optionId ? { optionId: permission.optionId } : {}) } });
  };
  if (permission.status === 'pending') {
    if (!job || !isPendingJob(job) || job.cancelRequestedAt) finish('canceled', 'job is no longer running');
    else if (Date.parse(permission.expiresAt) <= now) finish('expired', 'no decision before ' + permission.expiresAt);
    else return { permission: structuredClone(permission) };
  }
  if (job?.pendingPermissionId === permission.id) job.pendingPermissionId = undefined;
  const request = { toolCall: { toolCallId: '' }, options: permission.options };
  const decision: PermissionDecision = permission.status === 'approved' && permission.optionId
    ? { outcome: 'selected', optionId: permission.optionId }
    : permission.status === 'rejected' && permission.optionId && isRejectKind(permission.options.find((o) => o.optionId === permission.optionId)?.kind ?? '')
      ? { outcome: 'selected', optionId: permission.optionId }
      : rejectDecision(request);
  return { permission: structuredClone(permission), decision };
}

/** Record the parent's answer. The runtime delivers it to the worker on its next poll. */
export function respondPermission(
  state: AgentmuxState, id: string, optionId: string,
  responder: { id?: string; access?: AccessMode; unrestricted: boolean },
  remember = false,
): PendingPermission {
  const permission = state.permissions?.[id];
  if (!permission) throw new Error('Unknown permission request: ' + id);
  if (!responder.unrestricted && responder.id !== permission.recipientId) throw new Error('Only the requesting worker\'s parent may answer ' + id);
  // Expire or cancel first, so an answer is never reported as accepted when nobody is waiting for it.
  if (permission.status === 'pending') settlePermission(state, id);
  if (permission.status !== 'pending') throw new Error('Permission request ' + id + ' is already ' + permission.status + (permission.reason ? ' (' + permission.reason + ')' : ''));
  const option = permission.options.find((o) => o.optionId === optionId);
  if (!option) throw new Error('Unknown option ' + optionId + '; choose one of ' + permission.options.map((o) => o.optionId).join(', '));
  const allow = !isRejectKind(option.kind);
  const needed = permission.requiredAccess ?? requiredAccess(permission.toolCall.kind);
  if (allow && responder.access && RANK[needed] > RANK[responder.access]) {
    throw new Error('Your ' + responder.access + ' access cannot approve a ' + needed + ' action (' + (permission.toolCall.kind ?? 'tool') + ')');
  }
  permission.status = allow ? 'approved' : 'rejected';
  // A remembered approval covers this worker's later requests of the same kind, still within its access ceiling.
  const worker = state.agents[permission.agentId];
  if (allow && remember && worker) worker.approvedKinds = [...new Set([...(worker.approvedKinds ?? []), permission.toolCall.kind ?? 'tool'])];
  permission.optionId = optionId;
  permission.decidedBy = responder.id ?? 'external';
  permission.resolvedAt = new Date().toISOString();
  appendEvent(state, { type: 'permission.resolved', createdAt: permission.resolvedAt, teamId: permission.teamId, agentId: permission.agentId, jobId: permission.jobId,
    ...(responder.id && state.agents[responder.id] ? { actorAgentId: responder.id } : {}),
    detail: { permissionId: permission.id, status: permission.status, optionId, decidedBy: permission.decidedBy } });
  for (const message of Object.values(state.messages)) {
    if (message.permissionId === id && !message.readAt) message.readAt = new Date().toISOString();
  }
  return structuredClone(permission);
}

function prunePermissions(state: AgentmuxState, now: number): void {
  const entries = Object.values(state.permissions ?? {});
  if (entries.length <= 200) return;
  const old = entries.filter((p) => p.status !== 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const p of old.slice(0, entries.length - 200)) delete state.permissions![p.id];
  void now;
}
