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
  'message.delivery_failed',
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
  'permission.resolved',
] as const;
export type AgentEventType = (typeof EVENT_TYPES)[number];
export type AgentEventDetailValue = string | number | boolean | null;

export const DELEGATION_STATUSES = ['pending', 'active', 'completed', 'canceled'] as const;
export type DelegationStatus = (typeof DELEGATION_STATUSES)[number];

/** How a job's result (and a worker's messages) reach the host that dispatched the work, decided when
 * the host's call returned: see host-push.ts. Only 'queue' is delivered by the execution owner. */
export interface DeliveryRoute {
  route: 'queue' | 'background' | 'wait';
  /** The Codex thread a 'queue' route delivers to. */
  threadId?: string;
}

/** Only "unavailable" permits automatic fallback. A lost acknowledgement can mean acceptance. */
export type SteerResult = 'steer' | 'stream' | 'unavailable' | 'unknown';

/** The state of delivering one message to a Codex thread (route 'queue'), kept on the message. */
export interface MessageDelivery {
  via?: 'steer' | 'queue' | 'stream' | 'unknown';
  /** The execution owner (instanceId) that is sending the message, and since when: a claim older than a minute may be taken over. */
  claimedBy?: string;
  claimedAt?: string;
  attempts?: number;
  lastError?: string;
  /** No new attempt before this. */
  nextAttemptAt?: string;
  deliveredAt?: string;
  /** The attempts ran out: the message stays unread for inbox and wait. */
  gaveUpAt?: string;
}

export interface AgentTeam {
  id: string;
  name?: string;
  supervisorAgentId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AccountProfile {
  id: string;
  provider: ProviderName;
  label: string;
  kind: 'default' | 'isolated';
  identitySalt?: string;
  identityFingerprint?: string;
}

export interface AgentSession {
  id: string;
  name?: string;
  provider: ProviderName;
  requestedProvider?: ProviderName;
  /** Fixed at spawn; older workers stay on the native default. */
  accountId?: string;
  /** Profile used by the last launched native turn; never a credential. */
  executionProfile?: string;
  fallbackPolicy?: FallbackPolicy;
  fallbackProviders?: ProviderName[];
  nativeSessionId?: string;
  cwd: string;
  model?: string;
  /** Snapshot the per-role AGY selections for this worker, including resumed turns. */
  orchestrator?: { planner: string; executor: string };
  effort?: string;
  role?: string;
  access: AccessMode;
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
  /** The route of the latest job dispatched to this worker by a host: its messages to "parent" take it. */
  delivery?: DeliveryRoute;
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
  /** Non-fatal configuration notes, e.g. a thought level the agent could not apply. */
  warnings?: string[];
  /** Address of the caller for the durable terminal receipt. */
  replyToId?: string;
  /** How its result reaches the host that dispatched it; absent for jobs dispatched before this was stored. */
  delivery?: DeliveryRoute;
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
  /** When the owning process started, so a reused pid is not mistaken for the owner. */
  ownerStartedAt?: string;
  /** Persisted before dispatch; removed on confirmed terminal completion. */
  request?: { prompt: string; firstRun: boolean };
  messageId?: string;
  delegationId?: string;
  cancelRequestedAt?: string;
  waitingFor?: string[];
  waitUntil?: number;
  /** Set once the job has ended with a text field longer than 400 characters: the whole text is in
   * jobs/<id>.json next to the state file, and the field here keeps its first 400 characters (job-body.ts). */
  body?: JobBody;
}

/** Where the text of a finished job went. */
export interface JobBody {
  /** The full length of each field that was cut, by its path: response, stderr, error, recoveryPrompt,
   * failure.message, checkpoint.partialResponse. */
  chars: Partial<Record<string, number>>;
  /** Only on a copy from fullJob: the file could not be read, so the cut fields end with a note that says so. */
  missing?: boolean;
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
  /** Active job at send time, for an immediate message to a managed worker. */
  steerJobId?: string;
  /** Destination selected when posted by a worker without an active job or between named hosts. */
  destination?: DeliveryRoute;
  kind?: 'job_result';
  jobId?: string;
  jobStatus?: JobStatus;
  /** Set while the execution owner delivers the message to a Codex thread. */
  delivery?: MessageDelivery;
}

/** Opt-in named mailbox (or anonymous caller mailbox) per MCP connection. */
export interface HostSession {
  id:string;
  name?:string;
  provider?:ProviderName;
  connectionId:string;
  /** A registered Codex host may bind the thread supplied by the MCP client. */
  threadId?:string;
  listener?: { pid: number; until: number };
  ownerPid:number;
  /** AgentMux version of the MCP process that holds this mailbox; a host not restarted after an upgrade shows an older one. */
  agentmuxVersion?:string;
  /** MCP client name (and version) of that process, once a request names it. */
  client?:string;
  clientVersion?:string;
  createdAt:string;
  updatedAt:string;
  disconnectedAt?:string;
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
  /** Written empty: the event log is events.jsonl. AgentMux 0.6 requires the field and still appends
   * here; the next write moves those events to the log. Inside a transaction it holds the events
   * appendEvent staged, which StateStore appends to the log once the state is written. */
  events: AgentEvent[];
  /** Seq of the next event, kept here so it stays monotonic across processes and versions. */
  nextEventSeq: number;
  accountProfiles?: Partial<Record<ProviderName, Record<string, AccountProfile>>>;
  defaultAccounts?: Partial<Record<ProviderName, string>>;
  accountUsageSalt?: string;
  accountUsageChecks?: Record<string, { checkedAt: string; note?: string }>;
  providerBlocks?: Record<string, ProviderBlock>;
  /** Quota as AgentMux 0.6 stored it. It now lives in usage.json; the next write moves it there. */
  providerUsage?: Record<string, UsageSnapshot>;
  /** User-selected defaults, shared by hosts of this state; never credentials. */
  providerDefaults?: Partial<Record<ProviderName,string>>;
  hostSessions?: Record<string,HostSession>;
}

export interface RunRequest {
  orchestrator?: AgentSession['orchestrator'];
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  access: AccessMode;
  /** Claude Code: MCP config file that replaces the user's MCP servers for this run. */
  mcpConfig?: string;
  /** Claude Code: continue the session although another account started it. */
  allowAccountSwitch?: boolean;
}

export interface ExecutionOwner {
  pid: number;
  instanceId: string;
  persistent: boolean;
  mode: 'local' | 'broker';
  /** Process start time (ISO). Brokers before AgentMux 0.7 do not report it. */
  startedAt?: string;
  /** A broker's parent: the pid of the host process that started it (its host session's ownerPid). */
  startedBy?: number;
}

export interface ExecutionRequest {
  agentId: string;
  jobId: string;
  prompt: string;
  firstRun: boolean;
}

export interface ExecutionStatus {
  mode: 'local' | 'broker';
  /** Absent when no broker is running: it starts with the first dispatched job. */
  owner?: ExecutionOwner;
  activeJobs: number;
  /** Worker processes a broker keeps open for their next turn, busy or idle. */
  openWorkers?: number;
  endpoint?: string;
}

export interface ExecutionController {
  /** Who executes jobs. A broker that starts on demand has none until prepare(). */
  readonly owner?: ExecutionOwner;
  /** Connect to (or start) the execution owner. Called before a job is recorded, so a failure records nothing. */
  prepare?(): Promise<ExecutionOwner>;
  submit(request: ExecutionRequest): Promise<void>;
  steer?(messageId: string): Promise<SteerResult>;
  /** Nudge the running owner to check for new host mail before its periodic retry. */
  signalDelivery?(): Promise<void>;
  /** Ask the owner to end a running job's turn. With waitMs, resolve once that run has ended, or after waitMs. */
  cancel(jobId: string, waitMs?: number): Promise<void>;
  /** Close the agent processes kept for these stopped workers. With waitMs, resolve once they have exited, or after waitMs. */
  closeAgents?(agentIds: string[], waitMs?: number): Promise<void>;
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
  | 'MCP_UNAVAILABLE' | 'PERMISSION_REQUIRED' | 'WORKSPACE_UNTRUSTED' | 'PROTOCOL_MISMATCH'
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
  source: 'codex-app-server' | 'claude-usage' | 'claude-stream' | 'claude-statusline' | 'agy-report' | 'agy-json';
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

export interface OutputParser {
  push(line: string): void;
  result(): ProviderOutput;
  diagnostics(): string[];
}

export interface ProviderAdapter {
  readonly name: ProviderName;
  start(request: RunRequest): CommandSpec;
  resume(request: RunRequest, nativeSessionId: string): CommandSpec;
  parse(stdout: string): ProviderOutput;
  parser(): OutputParser;
  parseProgressLine?(line: string): ProviderProgress[];
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  failure?: string;
  droppedLines?: number;
}
