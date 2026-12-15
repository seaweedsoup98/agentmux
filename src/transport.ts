import type { AcpLaunch } from './acp/connection.js';
import type { AgentCatalog } from './acp/catalog.js';
import type { AccessMode } from './types.js';

/** Shared contract for long-lived native agent transports (ACP, Codex app-server).
 * The execution runtime owns one transport instance per kind and calls runTurn once per job. */

export type NormalizedUpdate =
  | { kind: 'message'; text: string }
  | { kind: 'thought' }
  | { kind: 'tool'; id: string; title?: string; toolKind?: string; status?: string }
  | { kind: 'plan'; entries: { content: string; status: string }[] }
  | { kind: 'usage'; used: number; size: number; cost?: { amount: number; currency: string } }
  | { kind: 'config'; catalog: AgentCatalog }
  | { kind: 'mode'; mode: string };

export interface PermissionOption { optionId: string; name: string; kind: string }
export interface PermissionRequest {
  toolCall: { toolCallId: string; title?: string; kind?: string; locations?: { path: string }[]; rawInput?: unknown };
  options: PermissionOption[];
}
export type PermissionDecision = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

/** An MCP server handed to an ACP agent for its sessions (ACP McpServerStdio). */
export interface AcpMcpServer { name: string; command: string; args: string[]; env: { name: string; value: string }[] }

export interface AcpTurnRequest {
  agentId: string;
  jobId: string;
  launch: AcpLaunch;
  /** Changing launch parameters (command, args, cwd, access) restarts the agent process. */
  launchKey: string;
  nativeSessionId?: string;
  prompt: string;
  access: AccessMode;
  /** ACP only: the agent mode the session runs in for this access level. The turn fails before
   * the prompt when the agent does not offer it or refuses it. */
  mode?: string;
  model?: string;
  thoughtLevel?: string;
  timeoutMs: number;
  /** MCP servers for new, resumed or loaded ACP sessions; for the Codex app-server, see isolateMcp. */
  mcpServers?: AcpMcpServer[];
  /** Codex app-server only: start the thread with only the AgentMux server (`mcpServers[0]`),
   * turning off the user's MCP servers, plugins and apps for this worker. */
  isolateMcp?: boolean;
  /** Codex app-server only: the model provider every thread/start and thread/resume names, so a
   * thread moves between the Codex app login and AgentMux's ChatGPT plan logins unchanged. */
  codexModelProvider?: string;
  /** Codex app-server only, for an AgentMux-signed-in account: its own model catalog. The thread's
   * model and reasoning effort must be in it, or the turn fails before the prompt is sent. */
  codexAccountModels?: { account: string; models: { slug: string; efforts?: string[] }[] };
  onUpdate?: (update: NormalizedUpdate) => void;
  /** Answers a provider's permission request at once (see permissions.ts). */
  onPermission?: (request: PermissionRequest) => PermissionDecision;
  /** Called once the native session ID is known, before the prompt is sent. */
  onSession?: (sessionId: string, catalog: AgentCatalog) => void | Promise<void>;
}

export interface AcpTurnResult {
  nativeSessionId?: string;
  response?: string;
  stopReason?: string;
  error?: string;
  errorKind?: 'model' | 'session' | 'protocol' | 'exited' | 'agent';
  timedOut?: boolean;
  canceled?: boolean;
  stderr: string;
  catalog?: AgentCatalog;
  configWarnings: string[];
}

export type TurnRequest = AcpTurnRequest;
export type TurnResult = AcpTurnResult;

export interface TurnTransport {
  steer?(jobId: string, text: string): Promise<import('./types.js').SteerResult>;
  runTurn(request: TurnRequest): Promise<TurnResult>;
  /** Request cancellation of a running job's turn; resolves the turn as canceled. */
  cancel(jobId: string): boolean;
  closeAgent(agentId: string): Promise<void>;
  closeAll(): Promise<void>;
  activeCount(): number;
  /** Agent processes kept open, busy or idle. */
  openCount?(): number;
}
