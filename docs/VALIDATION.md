# Release validation (0.3.0)

## Zero-quota checks

```sh
npm install
npm run check
npm run release:check
```

CI checks fake providers, TypeScript, the build and npm packaging on Windows and Ubuntu with Node 20, 22 and 24. This does not establish real-provider interoperability.

## Live provider checks (uses subscription quota)

1. Build this checkout with `npm run build`.
2. In the selected providers, configure the AgentMux MCP server to use the candidate's absolute `dist/index.js` path with `node`. Temporarily disable the existing AgentMux MCP registration to avoid duplicate tools or launching the published @latest version. Use disposable provider profiles when possible. Do not overwrite personal configuration without backing it up.
3. On Codex, add `env_vars = ["AGENTMUX_STATE_PATH", "AGENTMUX_AGENT_ID", "AGENTMUX_BROKER_IDLE_MS"]` under `[mcp_servers.agentmux]` in `config.toml`. These variables give managed MCP clients the test state path, actor identity and idle policy. If the CLI requires approval for MCP calls in headless mode, set `approval_mode = "approve"` under `[mcp_servers.agentmux.tools.<tool>]` for the tools exercised by the test: `whoami`, `spawn`, `wait`, `inbox`, `message_send`, `message_ack`, `delegate`, and `delegation_complete`.
4. For Antigravity with a direct MCP registration, copy `plugins/antigravity/agents/agentmux-readonly.md` to `~/.gemini/config/agents/agentmux-readonly.md`. If using a native plugin, refresh its bundled profile. In the CLI permission settings, add matching `mcp(agentmux/<tool>)` allow rules for the same tools and retain other permission policies. Ensure the CLI supports stream-json stdin.
5. Start fresh host processes, and run:

```sh
npm run e2e:real -- --providers codex,antigravity
npm run e2e:real:mcp -- --providers codex,antigravity
```

If the native Codex configuration selects a model unavailable on the CLI account, set `AGENTMUX_E2E_CODEX_MODEL` to a model from its native catalog before running the commands. This setting applies only to Codex turns in the test, including Codex as a child provider. Successful smoke results include both job IDs and the shared native session ID. Successful MCP results also include the relevant agent, message, delegation and event identifiers.

For all six ordered cross-provider directions, run `npm run e2e:real:mcp -- --providers codex,claude,antigravity`. Add `--include-same` to also exercise the three same-provider directions, or select one installed provider with `--include-same`. A native nested-session restriction is a real compatibility failure, not permission to bypass it. Include `claude` only if installed and authenticated. The second command verifies both directions of each selected provider pair. It uses disposable state and a temporary repository; a successful response alone is insufficient. The harness checks actual child creation, attribution, acknowledged messages, completed delegation, and continuity of the native session ID. The parent/child must themselves call the tools. If permission or environment propagation prevents MCP use, report failure instead of falling back to harness-impersonated calls.

On Windows, additionally confirm actual process-tree termination after cancellation, provider read-only refusal for writes, and the absence of orphaned provider processes. Process-tree termination is best-effort; OS/provider sandboxing remains distinct from AgentMux's orchestration checks.

## 0.3 native transports, registry and tray

Zero-quota (CI and locally): `npm run check` covers the scripted ACP agent (`test/fixtures/fake-acp-agent.mjs`, `test/fixtures/acp-runtime-agent.mjs`), the catalog parser, the session pool, Codex app-server over a fake server, the permission answer rule, the agents CLI and `tray-snapshot`. On Windows, `npm run build:tray` and the tray `--smoke` run (also in CI) render the menu and every window from a real snapshot.

Live, with minimal quota (one short read-only turn per provider):

1. Register agents in a disposable home: `AGENTMUX_HOME=<tmp> agentmux agents register antigravity --model "<informal name>"` and the same for codex. Registration only probes catalogs (`initialize`, `session/new`, `session/close` or `model/list`); confirm no prompt is sent.
2. `npx tsx src/e2e-acp-smoke.ts <cwd> "<model>" antigravity` and `... codex`: two turns, the second resuming the same native session in the same process, with usage recorded. Prior evidence: AGY 1.5.21 `gemini-4-neon` and Codex 0.155.1 `gpt-6-luna`, both passing on Windows 11.
3. From a control tower, spawn with an unknown and an ambiguous model name; confirm `needs_input` with candidates and no job created.
4. Permissions (no worker waits for an approval): a read-only AGY worker asked to review named files and call an AgentMux tool finishes with a full answer; a workspace-write AGY worker edits a file and runs a command in its workspace without asking; a read-only Codex worker asked to write a file is refused, keeps going and can call an AgentMux tool. `npx tsx src/e2e-permissions.ts <new folder> agy|codex` creates a scratch repo there and runs these against a disposable AgentMux home and state.
5. Claude Code with `--claude-channel`: start `claude --dangerously-load-development-channels server:agentmux`, dispatch a short job, end the turn, and confirm the result arrives as a channel event that continues the conversation. Without the launch flag, confirm `continuation` guidance falls back to inbox.
6. `agentmux tray install`, open the tray: register, change a default, disable and remove an agent; compare usage and sessions with `agentmux tray-snapshot --json`. `agentmux tray uninstall` removes the Run key and files.

## Compatibility and recovery validation

The fake-CLI regression tests cover a missing executable, authentication required, post-install/login recovery, quota interruption and FIFO dependency blocking, partial checkpoints, explicit handoff, strict vs opt-in fallback, API override refusal, unknown AGY auth, broker environment changes and crash reconciliation. Quota probe fixtures check Codex initialization/account/rate-limit RPCs without creating a model turn, and check that AGY usage is skipped when slash-command handling is not verified.

On a real installation (do not deliberately exhaust quota or revoke credentials):

1. Run `agentmux doctor --json` and `agentmux doctor --usage`. Compare provider paths/auth/capabilities and reported usage with native interfaces. Codex should agree with its native account limits; Claude observations may require a real model response or optional statusline input. AGY should return a CLI-handled report without a model turn or clearly report unknown/skipped; verify that the installed CLI accepts the explicit boolean flag and respects native slash-command handling.
2. With a disposable state and a missing/invalid CLI path, confirm the first attempt blocks before inference and gives an actionable error; restore configuration using a fresh host/broker and explicitly retry.
3. When a naturally occurring auth or rate-limit interruption happens, inspect native session ID, partial response and worktree. Do not repeatedly relaunch, change billing mode, or force reauthentication. After native login/reset, use recover in the appropriate mode. Inspect process termination and external side effects for unknown executions before confirming them.
4. On a disposable project, check that handoff retains workspace/access, does not pass a prior provider's session ID, and does not execute queued dependent turns until explicitly recovered.
5. Check cold/warm startup, RSS/CPU and tool calls in the actual Windows environment. CI verifies behavior, not a quantified performance improvement.

References for native interfaces: [Codex App Server](https://developers.openai.com/codex/app-server), [Claude Code statusline](https://code.claude.com/docs/en/statusline), [Antigravity headless CLI](https://antigravity.google/docs/cli/headless/).

## Final user-experience checks

Prior Windows evidence at commit 1ff7c54: 83/83 tests, four authenticated Codex/AGY MCP pairs, two fresh natural-language host calls, native cancellation/read-only observations, broker lifecycle and usage probes. Claude was installed but unauthenticated; no Claude inference was requested. Re-run only affected native paths as appropriate, not the expensive full matrix by default.

1. In the candidate checkout, run the checks, build, and use direct `node dist/index.js setup --hosts codex,claude,antigravity --dry-run` then actual setup after backups and disabling only conflicting AgentMux plugins. Verify exactly one registration per host, the current candidate path, identity forwarding and personal skills/read-only profile. No global approval bypass. Test existing-config update and idempotence. If setup skips an active plugin or refuses complex TOML, preserve it and explicitly repair only AgentMux settings.
2. In a native control tower using the correct state namespace, ask it to inspect models and set a verified worker default via MCP models(default_model=...). The prior local model was gpt-6-sol, not a global hard-coded value. Verify native host launch defaults separately. After a fresh host/broker launch, ask for a named cross-provider subagent without the AgentMux name or model in the prompt.
3. While a harmless read-only job is active, record MCP wait requests, progress notifications and terminal display timing. Check short-wait messages, partial output, native ID and terminal state alongside what the worker actually achieved. Confirm a terminal job generates exactly one runtime-created job_result receipt, including when the host exits first, and check explicit read acknowledgement. Open completed native sessions without submitting another model turn.
4. On Windows observe top-level window creation and visibility during setup, discovery, spawn, resume, Git worktree, cancel and broker restart. Correlate unexpected windows with the executable and parent process, and distinguish hidden pseudoconsole handles from visible windows. Test a fresh native-host process and broker restart. Leave PC reboot for a user-requested check.
5. For Claude without subscription/auth, confirm install/setup/auth detection and a preflight block with no Claude model call. Fake CLI covers normal execution, resume, recovery, tool mapping and failure paths. Run the six ordered cross-provider and three same-provider live tests only when all three are authenticated and the user permits usage. A native nested or approval restriction must be reported, never bypassed silently.
6. Open two genuinely independent native host processes using the same candidate state. Ask each to register its own unique name, then verify different mailbox IDs. Ask one to wait in its inbox and the other to send a message by name; return a reply and explicit acknowledgement. Verify the message reaches the already-open receiver without a new provider process, wrong-session delivery, false read receipt, or auto-wake claim. Close the receiver and explicitly reconnect its mailbox ID from a fresh process to check durable offline delivery. If a UI shares one MCP process across tabs, report that limitation instead of claiming native chat identity.

## Release gate

Keep the PR as a draft until CI and actual provider round trips pass. Merging the version bump into main triggers npm publishing. Close old AgentMux hosts and let the previous broker exit before upgrading; protocol 5 refuses incompatible brokers. Earlier v0.2 test candidates also need to stop their old broker using the old checkout (or allow it to exit) before starting this build.

No new runtime dependency, dashboard, tmux, database, or standalone model API is required. Benchmark real cold/warm latency and RSS/CPU before considering more infrastructure or replacing MCP.
