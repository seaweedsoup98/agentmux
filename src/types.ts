export const PROVIDERS = ['codex', 'claude', 'antigravity'] as const;
export type ProviderName = (typeof PROVIDERS)[number];

export const ACCESS_MODES = ['read-only', 'workspace-write', 'full'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

export const WORKSPACE_MODES = ['shared', 'worktree', 'auto'] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];
export type ResolvedWorkspaceMode = Exclude<WorkspaceMode, 'auto'>;

export type AgentStatus = 'idle' | 'running' | 'stopped' | 'error';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'unknown';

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
  'provider.tool_started',
  'provider.tool_completed',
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
  nativeSessionId?: string;
  cwd: string;
  model?: string;
  effort?: string;
  role?: string;
  access: AccessMode;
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
  status: AgentStatus;
  activeJobId?: string;
  /** A previous execution may still have side effects; do not resume automatically. */
  recoveryRequired?: boolean;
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
}

export interface RunRequest {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  access: AccessMode;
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

export interface ProviderOutput {
  nativeSessionId?: string;
  response?: string;
  error?: string;
  success: boolean;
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
