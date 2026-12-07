export const PROVIDERS = ['codex', 'claude', 'antigravity'] as const;
export type ProviderName = (typeof PROVIDERS)[number];
export type FallbackPolicy = 'strict' | 'suggest' | 'auto';

export const ACCESS_MODES = ['read-only', 'workspace-write', 'full'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

export const WORKSPACE_MODES = ['shared', 'worktree', 'auto'] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];
export type ResolvedWorkspaceMode = Exclude<WorkspaceMode, 'auto'>;

export type AgentStatus = 'idle' | 'running' | 'stopped' | 'error';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'canceled' | 'unknown';

export function isPendingJob(job: { status: JobStatus }): boolean {
  return job.status === 'queued' || job.status === 'running';
}

export const EVENT_TYPES = [
  'team.created',
  'agent.spawned',
  'agent.stopped',
  'job.created',
  'job.started',
  'job.succeeded',
  'job.failed',
  'job.blocked',
  'job.recovery_created',
  'job.canceled',
  'job.unknown',
  'message.sent',
  'message.woken',
  'message.wake_failed',
  'message.read',
  'delegation.created',
  'delegation.accepted',
  'delegation.completed',
  'delegation.canceled',
  'workspace.applied',
  'workspace.cleaned',
  'provider.progress',
  'provider.fallback',
  'provider.tool_started',
  'provider.tool_completed',
  'permission.requested',
  'permission.resolved',
] as const;
export type AgentEventType = (typeof EVENT_TYPES)[number];
export type AgentEventDetailValue = string | number | boolean | null;

export const DELEGATION_STATUSES = ['pending', 'active', 'completed', 'canceled'] as const;
export type DelegationStatus = (typeof DELEGATION_STATUSES)[number];

export interface AgentTeam {
  id: string;
  name?: string;
  supervisorAgentId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSession {
  id: string;
  name?: string;
  provider: ProviderName;
  requestedProvider?: ProviderName;
  /** Profile used by the last launched native turn; never a credential. */
  executionProfile?: string;
  fallbackPolicy?: FallbackPolicy;
  fallbackProviders?: ProviderName[];
  nativeSessionId?: string;
  cwd: string;
  model?: string;
  effort?: string;
  role?: string;
  access: AccessMode;
  /** Tool kinds the parent approved for the rest of this session (permission_respond remember=true). */
  approvedKinds?: string[];
  /** Native transport: 'acp' (agy acp, other ACP agents), 'app-server' (Codex), or the v0.2 headless 'cli'. */
  transport?: 'acp' | 'app-server' | 'cli';
  timeoutMs?: number;
  baseCwd?: string;
  requestedWorkspace?: WorkspaceMode;
  workspace?: ResolvedWorkspaceMode;
  worktreePath?: string;
  gitRoot?: string;
  worktreeBaseCommit?: string;
  worktreeAppliedAt?: string;
  worktreeCleanedAt?: string;
  teamId?: string;
  parentAgentId?: string;
  /** External MCP mailbox that initiated this worker, not a native session. */
  supervisorSessionId?: string;
  status: AgentStatus;
  activeJobId?: string;
  /** A previous execution may still have side effects; do not resume automatically. */
  recoveryRequired?: boolean;
  blockedByJobId?: string;
  latestJobId?: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface AgentJob {
  id: string;
  agentId: string;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  nativeSessionId?: string;
  response?: string;
  error?: string;
  stderr?: string;
  failure?: ProviderFailure;
  checkpoint?: JobCheckpoint;
  /** Last observed native activity; not a guessed completion percentage. */
  activity?: { label:string; state?:string; at:string };
  /** Latest plan reported by a native transport. */
  plan?: { content: string; status: string }[];
  /** Context window use (and cost when reported) of the native session. */
  contextUsage?: { used: number; size: number; cost?: { amount: number; currency: string }; at: string };
  /** Permission request waiting for the parent's decision. */
  pendingPermissionId?: string;
  /** Non-fatal configuration notes, e.g. a thought level the agent could not apply. */
  warnings?: string[];
  /** Address of the caller for the durable terminal receipt. */
  replyToId?: string;
  /** Retained only for interrupted work, not a provider conversation dump. */
  recoveryPrompt?: string;
  recoveryOf?: string;
  recoveryJobId?: string;
  blockedByJobId?: string;
  provider?: ProviderName;
  executionProfile?: string;
  preflightAttempts?: { provider: ProviderName; code?: ProviderFailureCode }[];
  alternatives?: ProviderName[];
  refreshAuth?: boolean;
  exitCode?: number | null;
  ownerPid?: number;
  ownerInstanceId?: string;
  ownerMode?: ExecutionOwner['mode'];
  /** Persisted before dispatch; removed on confirmed terminal completion. */
  request?: { prompt: string; firstRun: boolean };
  messageId?: string;
  delegationId?: string;
  cancelRequestedAt?: string;
  waitingFor?: string[];
  waitUntil?: number;
}

export interface AgentMessage {
  id: string;
  teamId?: string;
  fromAgentId?: string;
  toAgentId: string;
  body: string;
  createdAt: string;
  readAt?: string;
  wakeRequested?: boolean;
  wokenAt?: string;
  wakeJobId?: string;
  kind?: 'job_result' | 'permission_request';
  jobId?: string;
  permissionId?: string;
  jobStatus?: JobStatus;
}

/** Opt-in named mailbox (or anonymous caller mailbox) per MCP connection. */
export interface HostSession {
  id:string;
  name?:string;
  provider?:ProviderName;
  connectionId:string;
  ownerPid:number;
  createdAt:string;
  updatedAt:string;
  disconnectedAt?:string;
}

export type PermissionStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'canceled';

/** A worker's native permission request, decided by its parent (agent or host). */
export interface PendingPermission {
  id: string;
  agentId: string;
  jobId: string;
  teamId?: string;
  /** Mailbox that must answer: parent agent ID or external host session ID. */
  recipientId: string;
  toolCall: { title?: string; kind?: string; paths?: string[]; input?: string };
  /** Access an approval effectively grants (set for sandbox escalations); defaults to what toolCall.kind implies. */
  requiredAccess?: AccessMode;
  options: { optionId: string; name: string; kind: string }[];
  status: PermissionStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  /** When a background agentmux wait reported it to the host; it does not wake the host again. */
  surfacedAt?: string;
  decidedBy?: string;
  optionId?: string;
  reason?: string;
}

export interface AgentDelegation {
  id: string;
  teamId?: string;
  fromAgentId?: string;
  toAgentId: string;
  task: string;
  status: DelegationStatus;
  createdAt: string;
  updatedAt: string;
  messageId?: string;
  wakeJobId?: string;
  acceptedAt?: string;
  completedAt?: string;
  canceledAt?: string;
  summary?: string;
}

export interface AgentEvent {
  id: string;
  seq: number;
  type: AgentEventType;
  createdAt: string;
  teamId?: string;
  agentId?: string;
  actorAgentId?: string;
  jobId?: string;
  messageId?: string;
  detail?: Record<string, AgentEventDetailValue>;
}

export interface AgentmuxState {
  version: 5;
  agents: Record<string, AgentSession>;
  jobs: Record<string, AgentJob>;
  teams: Record<string, AgentTeam>;
  messages: Record<string, AgentMessage>;
  delegations: Record<string, AgentDelegation>;
  events: AgentEvent[];
  nextEventSeq: number;
  providerBlocks?: Record<string, ProviderBlock>;
  providerUsage?: Record<string, UsageSnapshot>;
  /** User-selected defaults, shared by hosts of this state; never credentials. */
  providerDefaults?: Partial<Record<ProviderName,string>>;
  hostSessions?: Record<string,HostSession>;
  permissions?: Record<string,PendingPermission>;
}

export interface RunRequest {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  access: AccessMode;
  /** Claude Code: MCP config file that replaces the user's MCP servers for this run. */
  mcpConfig?: string;
}

export interface ExecutionOwner {
  pid: number;
  instanceId: string;
  persistent: boolean;
  mode: 'local' | 'broker';
}

export interface ExecutionRequest {
  agentId: string;
  jobId: string;
  prompt: string;
  firstRun: boolean;
}

export interface ExecutionStatus {
  mode: 'local' | 'broker';
  owner: ExecutionOwner;
  activeJobs: number;
  endpoint?: string;
}

export interface ExecutionController {
  readonly owner: ExecutionOwner;
  submit(request: ExecutionRequest): Promise<void>;
  cancel(jobId: string): Promise<void>;
  status(): Promise<ExecutionStatus>;
  shutdown(): Promise<void>;
  providers?(options?: import('./provider-health.js').ProviderHealthOptions): Promise<import('./provider-health.js').RuntimeProviderHealth[]>;
  models?(provider: ProviderName, query?: string): Promise<import('./models.js').ProviderModelCatalog>;
}

export interface CommandSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
}

export interface ProviderProgress {
  kind: 'progress' | 'tool_started' | 'tool_completed';
  label?: string;
  state?: string;
  detail?: Record<string, AgentEventDetailValue>;
}

export type ProviderFailureCode =
  | 'PROVIDER_NOT_INSTALLED' | 'PROVIDER_NOT_EXECUTABLE' | 'VERSION_UNSUPPORTED'
  | 'AUTH_REQUIRED' | 'AUTH_EXPIRED' | 'QUOTA_EXHAUSTED' | 'RATE_LIMITED'
  | 'PROVIDER_OVERLOADED' | 'NETWORK_ERROR' | 'BILLING_ERROR'
  | 'MODEL_UNAVAILABLE' | 'CONTEXT_LIMIT' | 'OUTPUT_LIMIT' | 'SESSION_NOT_FOUND'
  | 'MCP_UNAVAILABLE' | 'PERMISSION_REQUIRED' | 'PROTOCOL_MISMATCH'
  | 'EXECUTION_TIMEOUT' | 'EXECUTION_UNKNOWN' | 'PROVIDER_FAILED' | 'DEPENDENCY_BLOCKED';

export interface ProviderFailure {
  code: ProviderFailureCode;
  phase: 'preflight' | 'execution' | 'recovery';
  source: 'probe' | 'structured' | 'diagnostic' | 'runtime';
  message: string;
  action: string;
  retryable: boolean;
  safeToRetry: boolean;
  retryAt?: string;
  scope: 'provider' | 'model' | 'job';
}

export interface JobCheckpoint {
  nativeSessionId?: string;
  partialResponse?: string;
  toolActivity?: boolean;
  /** Presence means launch was attempted; absence of tools does not prove no effects. */
  launchAttempted?: boolean;
  updatedAt: string;
}

export interface ProviderBlock {
  provider: ProviderName;
  model?: string;
  profile: string;
  observedAt: string;
  until: string;
  failure: ProviderFailure;
}

export interface UsageWindow {
  pool: string;
  window: string;
  usedPercent?: number;
  resetsAt?: string;
  status?: string;
  durationMinutes?: number;
  observedAt?: string;
}

export interface UsageSnapshot {
  provider: ProviderName;
  source: 'codex-app-server' | 'claude-stream' | 'claude-statusline' | 'agy-report';
  observedAt: string;
  windows: UsageWindow[];
  ordinaryUsageAllowed?: boolean;
  /** Native report, not inferred numerical quota. */
  report?: string;
}

export interface ProviderOutput {
  nativeSessionId?: string;
  response?: string;
  error?: string;
  success: boolean;
  /** Context-window fill after the last model call of this run, and this run's own cost.
   * Either part may be missing, for example a run that failed before its first model call. */
  usage?: { used?: number; size?: number; cost?: { amount: number; currency: string } };
}

export interface ProviderAdapter {
  readonly name: ProviderName;
  start(request: RunRequest): CommandSpec;
  resume(request: RunRequest, nativeSessionId: string): CommandSpec;
  parse(stdout: string): ProviderOutput;
  parseProgressLine?(line: string): ProviderProgress[];
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  failure?: string;
}
