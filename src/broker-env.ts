/** Variables that describe the host session an AgentMux process was started from, not the user's
 * setup. The broker outlives that session and serves every host, so it drops them; everything else
 * (API keys, proxies, certificate settings, PATH, provider overrides) passes through unchanged.
 * Workers then never look like children of the session that happened to start the broker: a
 * Claude Code worker refuses to start under CLAUDECODE, for example. */
export const HOST_SESSION_ENV = [
  // Claude Code sets these for the processes of one session (its MCP servers among them).
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS', 'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA', 'CLAUDE_AGENT_SDK_VERSION',
  // Codex: its sandbox and network-proxy markers, session id, launcher and originator labels.
  'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_SESSION_ID',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE', 'CODEX_MANAGED_BY_NPM', 'CODEX_MANAGED_BY_BUN',
  'CODEX_MANAGED_BY_PNPM', 'CODEX_MANAGED_BY_VITE_PLUS', 'CODEX_NETWORK_PROXY_ACTIVE',
  'CODEX_NETWORK_POLICY_VIOLATION', 'CODEX_NETWORK_ALLOW_LOCAL_BINDING', 'CODEX_WINDOWS_SANDBOX_PROXY_PORTS',
  // Antigravity: the conversation and the language server of the window that ran the command.
  'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_TRAJECTORY_ID', 'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_LS_VERSION', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_CONTROL_IN', 'ANTIGRAVITY_CONTROL_OUT',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN', 'ANTIGRAVITY_SIDECAR_WEB_PORT',
  // A managed worker's identity, and the credentials of a broker that started this process.
  'AGENTMUX_AGENT_ID', 'AGENTMUX_TEAM_ID', 'AGENTMUX_PARENT_AGENT_ID', 'AGENTMUX_ROLE',
  'AGENTMUX_BROKER_TOKEN', 'AGENTMUX_BROKER_ENDPOINT',
] as const;

const DROPPED = new Set<string>(HOST_SESSION_ENV);

/** A copy of env without the host-session variables. On Windows names compare without case, as there. */
export function withoutHostSession(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || DROPPED.has(platform === 'win32' ? name.toUpperCase() : name)) continue;
    result[name] = value;
  }
  return result;
}
