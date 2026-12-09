/** The AgentMux environment variables, in one place. Codex starts an MCP server with only the
 * variables its `env_vars` names, so setup lists these there; managed ACP workers get the identity
 * and state subset for their own AgentMux server. */

/** Where AgentMux keeps its state and finds the provider CLIs. */
export const STATE_ENV = [
  'AGENTMUX_STATE_PATH', 'AGENTMUX_HOME', 'AGENTMUX_BROKER_IDLE_MS',
  'AGENTMUX_CODEX_PATH', 'AGENTMUX_CLAUDE_PATH', 'AGENTMUX_AGY_PATH',
] as const;

/** Behaviour switches a user may set for the MCP server a host starts. */
export const SWITCH_ENV = ['AGENTMUX_CODEX_QUEUE', 'AGENTMUX_EXECUTION', 'AGENTMUX_MAX_PENDING_JOBS'] as const;

/** Who a managed worker is. */
export const IDENTITY_ENV = ['AGENTMUX_AGENT_ID', 'AGENTMUX_TEAM_ID', 'AGENTMUX_PARENT_AGENT_ID', 'AGENTMUX_ROLE'] as const;

/** The `env_vars` setup writes into Codex's `[mcp_servers.agentmux]`. */
export const CODEX_FORWARDED_ENV: readonly string[] = ['AGENTMUX_AGENT_ID', ...STATE_ENV, ...SWITCH_ENV];

/** Passed to the AgentMux server of an ACP worker session. */
export const WORKER_ENV: readonly string[] = [...IDENTITY_ENV, ...STATE_ENV];

/** Set by AgentMux 0.6 `setup --claude-channel` in a host's MCP entry; channel push is gone. */
export const LEGACY_CHANNEL_ENV = 'AGENTMUX_CLAUDE_CHANNEL';
