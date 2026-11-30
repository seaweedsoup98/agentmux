# Release validation (0.2.0)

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
3. While a harmless read-only job is active, check progress callbacks and returned wait snapshots inside the control tower only. Confirm a terminal job generates exactly one runtime-created job_result mailbox message, including when the host exits first. Check actual statuses, native ID and explicit read acknowledgement. Host rendering is not guaranteed by MCP alone; use short waits as the fallback. No standalone monitor or manual AgentMux session commands are required.
4. On Windows check unexpected console/terminal flashes during setup, discovery, spawn, resume, git worktree, cancel and broker restart. If seen, record the responsible executable and parent process before changing the launcher; no global shell or permission bypass. Test a full native-host restart and, when the user explicitly chooses to reboot, a clean post-reboot natural-language delegation. Do not reboot automatically.
5. For Claude without subscription/auth, confirm install/setup/auth detection and a preflight block with no Claude model call. Fake CLI covers normal execution, resume, recovery, tool mapping and failure paths. Run the six ordered cross-provider and three same-provider live tests only when all three are authenticated and the user permits usage. A native nested or approval restriction must be reported, never bypassed silently.
6. Open two genuinely independent native host processes using the same candidate state. Ask each to register its own unique name, then verify different mailbox IDs. Ask one to wait in its inbox and the other to send a message by name; return a reply and explicit acknowledgement. Verify the message reaches the already-open receiver without a new provider process, wrong-session delivery, false read receipt, or auto-wake claim. Close the receiver and explicitly reconnect its mailbox ID from a fresh process to check durable offline delivery. If a UI shares one MCP process across tabs, report that limitation instead of claiming native chat identity.

## Release gate

Keep the PR as a draft until CI and actual provider round trips pass. Merging the version bump into main triggers npm publishing. Close old AgentMux hosts and let the previous broker exit before upgrading; protocol 5 refuses incompatible brokers. Earlier v0.2 test candidates also need to stop their old broker using the old checkout (or allow it to exit) before starting this build.

No new runtime dependency, dashboard, tmux, database, or standalone model API is required. Benchmark real cold/warm latency and RSS/CPU before considering more infrastructure or replacing MCP.
