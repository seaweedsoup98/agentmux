# agentmux

**English** | [한국어](README.ko.md)

**Use Codex, Claude Code, and Antigravity as each other's subagents — without leaving the coding-agent UI you already use.**

[![npm](https://img.shields.io/npm/v/%40jiho.ko%2Fagentmux?label=npm)](https://www.npmjs.com/package/@jiho.ko/agentmux)
[![CI](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml/badge.svg)](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

`agentmux` is a local MCP orchestration layer for coding-agent CLIs. Keep Codex, Claude Code, or Antigravity as your control tower, then delegate work to other installed providers while preserving their native sessions.

## Quick start

**Requirements:** Node.js 20+ and at least one supported provider CLI installed (`codex`, `claude`, or `agy`).

Install once using a stable local executable and configure the native hosts you have:

```bash
npm install -g '@jiho.ko/agentmux@latest'
agentmux setup
agentmux doctor
```

Select installed hosts interactively, or use `agentmux setup --hosts codex,claude,antigravity`. The common direct MCP path installs personal orchestration skills and the AGY read-only agent. A provider can be configured without login; inference still requires valid authentication and usage. Setup does not install provider CLIs, log in, change billing or grant tool approvals.

If an AgentMux plugin is already active, setup skips that host to prevent duplicate registration. To switch, disable only the old AgentMux plugin first. Native plugins remain optional; the installer falls back to direct MCP only when a fresh listing confirms no conflicting plugin. Prefer direct setup on Windows and for local candidate builds.

Fully restart native hosts. Use their native approval UI to allow only necessary AgentMux tools. Ask a normal question such as "Create an AGY subagent to review this code." AgentMux's MCP server starts on host launch, and the broker starts as needed. No startup service or manual broker launch is required, including after reboot. Interrupted execution is not automatically replayed.

## Why agentmux?

- **Keep your existing agent UI.** No separate multi-agent dashboard is required; Codex, Claude Code, or Antigravity stays in control.
- **Mix providers in one task.** A Codex session can delegate to Claude Code or Antigravity, and managed agents can spawn children across providers.
- **Preserve native conversations.** Codex `thread_id`, Claude `session_id`, and Antigravity `conversation_id` are retained so work can resume in the same provider-native session.
- **Delegate durable work.** By default, jobs run through a detached local broker, and jobs and messages are persisted across MCP/UI process restarts.
- **Cheap for the calling agent.** 12 small MCP tools (about 1.6k tokens of definitions), and `spawn` returns at once: the result comes back to the host by itself (a background command, a queued Codex message or a channel event), so the calling model never polls.
- **Parallelize without immediately colliding on files.** Writable agents can be isolated in Git worktrees, with explicit diff/apply control before changes reach the base workspace.
- **Reuse provider authentication.** agentmux invokes the installed provider CLIs and does not store provider credentials itself.
- **Configure all three with one command.** Direct MCP and personal skills are the common path; native plugins are optional.

## Use cases

### Cross-provider control tower

Keep your preferred agent as the supervisor and send specialist work elsewhere.

```text
Use Codex as the control tower.
Ask Claude Code to review the API design.
Ask Antigravity to inspect the implementation for edge cases.
Wait for both and summarize the disagreements.
```

### Parallel independent review

Run multiple providers on the same question before committing to a change.

```text
Spawn one Codex and one Antigravity reviewer for this pull request.
Have them review independently, then compare their findings.
```

### Builder + reviewer

Separate implementation from verification.

```text
Delegate the implementation to Claude Code in an isolated worktree.
Have Codex review the resulting diff before applying it to the main workspace.
```

### Long-running delegated work

Start work from one UI and let the local broker keep ownership if that UI or MCP process exits. Reconnect later with `wait` on the job ID.

## Registered agents (0.3)

Register the agents you want to use once, in the Windows tray or from the CLI. Registration asks each agent for its own model and thought-level list (no prompt, no quota) and requires a default model:

```bash
agentmux agents register antigravity --model "gemini 4 neon" --thought high
agentmux agents register codex --model "6 luna" --thought medium
agentmux agents set-default codex --model "5.6 luna"
agentmux agents disable claude
agentmux agents list
```

Without a registry (`~/.agentmux/agents.json`) AgentMux keeps the v0.2 behaviour: every installed provider is usable through its headless CLI.

### Informal model names

For registered agents, model names are matched against the list the agent itself reports, for every provider:

```text
"gemini 4 neon", "agy gemini 4 neon high"   -> gemini-4-neon (+ thought level high)
"6 luna", "codex 6 luna"                     -> gpt-6-luna
"opus", "claude opus 5.5"                    -> the Opus entry
```

Version numbers must match. If no model is named, the default chosen at registration is used. If the name is unknown, ambiguous (for example "gemini 4" matches several AGY models) or no default exists, `spawn` returns `status: needs_input` with candidates; nothing starts and no quota is used, and the control tower asks you to choose.

## Native transports

| Provider | 0.3 transport | Native session |
| --- | --- | --- |
| Antigravity | Agent Client Protocol (`agy acp`) | `conversation_id` |
| Codex | Codex app-server (official JSON-RPC) | `thread_id` |
| Claude Code | headless CLI (`claude -p`, as in 0.2); `claude-agent-acp` optional | `session_id` |
| Other ACP agents | Agent Client Protocol | agent session ID |

One agent process per managed session is kept alive across turns and closed after 10 idle minutes; later turns resume the native session. Tool calls, plans, context-window usage and cost are recorded on the job and in the state's event journal; `wait` shows the current activity.

Claude Code and Codex (app-server transport) workers start with only the AgentMux MCP server, not every MCP server in your settings. A large personal MCP setup can add well over 100k tokens of tool definitions to every worker turn. Claude workers use `--strict-mcp-config`; Codex workers start their thread with your MCP servers, plugins and ChatGPT apps turned off and AgentMux pointed at the running version (your `config.toml` is not changed; other settings such as the service tier are kept). If your workers need your own servers, run `agentmux agents worker-mcp claude user` or `agentmux agents worker-mcp codex user`; `... agentmux` restores the default. Codex registered with another transport keeps your servers. The setting is stored in `~/.agentmux/settings.json`, separate from the agent registry. Other ACP workers (not AGY, whose own config already registers AgentMux) receive the AgentMux server in their session, so they can call `message_send` and `spawn` too.

### Worker permissions

Workers never wait for an approval. Each provider is launched in its own mode for the worker's access level, so it does not ask (see [Access modes](#access-modes)). When a provider asks anyway, AgentMux answers at once from the access level, and nobody else is asked:

- Reads, searches and AgentMux's own tools are allowed.
- At `workspace-write`, edits inside the workspace are allowed, and so are AGY commands, which run in AGY's sandbox.
- Below `full`, anything outside the workspace, a sandbox escape, a mode switch and other MCP servers' tools are refused. `full` allows everything.

A refused action is listed in the job's warnings. AGY ends its turn when an action is refused, so its answer may be missing; send a follow-up, or spawn it again with more access if the user's request needs it. A child never runs with more access than its parent.

### Dispatch-and-continue

A control tower dispatches work, keeps working or ends its turn, and continues the same conversation when the result arrives. `spawn`, `spawn_many` and `send` return at once, and their `continuation` says how the result will arrive:

| Host | `continuation` | How the result arrives |
|---|---|---|
| Claude Code, Antigravity | `background` | The host runs the reply's `wait_command` (`agentmux wait <jobs>`) as a background shell command. When it exits, the host starts a new turn with the results, also when it was idle. `spawn_many(wake="each")` wakes the host as each job ends instead of once. |
| Codex | `queue` | AgentMux runs `codex queue --thread <id>` for the thread that dispatched the job. An idle thread starts a turn with the receipt within seconds, a busy one after its current turn. `AGENTMUX_CODEX_QUEUE=0` turns it off. |
| Claude Code with the AgentMux channel | `push` | A channel event (research preview, opt-in, below). |
| Managed workers, `codex exec`, other MCP clients | `wait` | The call waits up to 45 seconds; then `wait` until the job finishes, because a worker's turn must not end before its children report and a `codex exec` run ends before a queued message could arrive. |

No hook, daemon or settings change is needed for `background` and `queue`. To use Claude Code channels instead:

```bash
agentmux setup --hosts claude --claude-channel
claude --dangerously-load-development-channels server:agentmux
```

## Windows tray

```bash
agentmux tray install            # add --autostart to start with Windows
```

The tray is a right-click menu, with no separate window: status and running count, warnings (click one to copy it), remaining quota per provider ("Codex — 5h 72% left · 7d 90% left · resets 18:20"), running sessions, an Agents submenu to register, enable or disable agents and change their defaults, Refresh quota, Start with Windows and Quit. Quota is checked at start, every 5 minutes and when the menu opens (at most every 2 minutes). Claude Code quota appears after a Claude worker has run, because Claude reports it only during a turn. It is a small .NET Framework 4.8 WinForms app that ships with Windows; it talks to AgentMux through `agentmux agents ... --json` and `agentmux tray-snapshot --json`. It never dispatches work or approves permissions.

## How it works

```text
          your existing coding-agent UI
     Codex / Claude Code / Antigravity
                     |
                agentmux MCP
                     |
          local orchestration runtime
          /          |           \
       Codex       Claude     Antigravity
       worker      worker        worker
```

The interactive host can remain the external control tower, or a managed agent can supervise nested children. agentmux supplies the shared session, messaging, execution, and workspace layer rather than introducing another UI.

> **Status:** early alpha. The 0.3 native transports were validated live on Windows with AGY 1.5.21 (ACP) and Codex 0.155.1 (app-server); Claude Code live coverage is pending. Command surfaces may still evolve.

## Current scope

The MCP server exposes 12 tools:

- `spawn` / `spawn_many` — start one or several workers; returns at once with how the result will arrive (`continuation`)
- `send` — continue the same provider-native conversation; the reply arrives the same way
- `wait` — block up to 45 seconds for jobs (only for `continuation: "wait"` or an overdue result); returns each result or the current activity
- `list` — list your workers and named host sessions
- `kill` — cancel a worker's running and queued work and stop it
- `recover` — explicitly retry, resume or hand off an interrupted job
- `message_send` / `inbox` — messages between workers, their parent (`"parent"`) and named hosts; `inbox` marks what it returns as read
- `session_register` — optionally name an independently opened host for messaging
- `providers` — install, sign-in and cooldown state, and remaining quota with `usage=true`
- `workspace` — status, diff, apply or clean up a worker's isolated worktree

Replies are compact JSON: a finished job is its response (or error and recovery action) and native session ID; a running job is one activity line. `agentmux doctor` and `agentmux agents models` cover diagnostics and model catalogs from the command line.

Provider sessions are preserved using their native IDs:

| Provider | CLI | Native session ID |
| --- | --- | --- |
| Codex | `codex exec --json ... -` | `thread_id` |
| Claude Code | `claude -p --output-format stream-json --verbose` | `session_id` |
| Antigravity | `agy --input-format stream-json --output-format stream-json` | `conversation_id` |

## Main vs subagent

`agentmux` does not hard-code one model as the main agent.

When a team has no `supervisorAgentId`, the interactive MCP host is the control tower:

```text
You
 |
Codex UI                 <- external supervisor
 |
agentmux team
 |- Claude reviewer
 |- Antigravity implementer
 `- Codex researcher
```

A managed agent can also supervise children. Provider subprocesses inherit `AGENTMUX_AGENT_ID`, `AGENTMUX_TEAM_ID`, `AGENTMUX_PARENT_AGENT_ID`, and `AGENTMUX_ROLE`. If that coding agent starts its configured agentmux MCP server, nested `spawn` automatically creates children inside the same team, and `message_send` to `"parent"` reaches the agent that started it.

Managed agents are team-scoped: they can inspect and send work within their team, read only their own inbox, and stop only themselves or descendants. An external Codex/Claude Code/Antigravity UI has no inherited agent ID and remains the unrestricted control tower. Managed children inherit cwd and an access ceiling. The resolved requested cwd must remain within the parent's authorized workspace. This is a coordination boundary, not an OS-level security sandbox.

Multiple agentmux MCP processes on the same machine can share this state safely. State mutations are serialized with an inter-process filesystem lock and committed by atomic replacement.

Provider jobs are owned by a small detached local broker by default, not by the MCP stdio process that happened to launch them. Codex UI, Claude Code UI, Antigravity UI, and nested managed agents therefore share one local execution owner, and a running delegated job can continue if its launching UI or MCP process exits. The broker uses a local Unix socket or Windows named pipe plus a per-state capability token, and shuts itself down after an idle period.

If the broker cannot start, agentmux falls back to MCP-owned execution and reports the mode through `agentmux doctor`. Set `AGENTMUX_EXECUTION=local` to force that fallback behavior explicitly.

## Requirements

- Node.js 20+
- Provider CLIs are optional. Install only the workers you actually plan to use: `codex`, `claude`, and/or `agy`.
- Git is needed only for worktree isolation/integration.

A valid installation can therefore be Codex + Antigravity only, Claude Code only, or even agentmux with no provider installed yet.

## Installation details

For normal installations, use the **Quick start** at the top of this README. The sections below cover direct-MCP fallback and development setups.

### Direct MCP fallback

If a host does not support or should not use plugins, register agentmux directly as MCP instead:

```bash
npx -y '@jiho.ko/agentmux@latest' setup
```

Or install the CLI globally:

```bash
npm install -g '@jiho.ko/agentmux'
agentmux setup
```

The quotes around the scoped package are intentionally shown so the commands can be pasted unchanged into PowerShell as well as POSIX shells.

### Local checkout for development

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux
npm install
npm run build
npm link
agentmux setup
```

Interactive setup detects installed Codex, Claude Code, and Antigravity hosts and asks which ones to configure. Non-interactive examples:

```bash
agentmux setup --hosts codex,antigravity
agentmux setup --hosts claude
agentmux setup --yes
agentmux setup --hosts codex,antigravity --dry-run
```

The setup command uses native host configuration paths:

- Codex: `codex mcp add`
- Claude Code: user-scoped `claude mcp add`
- Antigravity: merges only `mcpServers.agentmux` into `~/.gemini/config/mcp_config.json`

Existing Antigravity MCP entries and unrelated JSON keys are preserved. If a native agentmux plugin is already installed for a host, setup does not add a second direct MCP registration.

Verify the machine afterwards:

```bash
agentmux doctor
agentmux doctor --json
```

### Provider health and authentication

`agentmux doctor` separates installation from authentication instead of treating every provider as a required dependency.

Typical states:

- `ready`: CLI installed and its non-inference authentication status says it is logged in.
- `auth_required`: CLI installed but login is required.
- `installed`: CLI installed, but authentication cannot be verified without a real model request.
- `missing`: CLI is not installed.
- `unhealthy`: the status probe itself failed unexpectedly.

Codex uses `codex login status`; Claude Code uses `claude auth status`. Antigravity has no documented zero-cost shell auth-status command, so doctor reports its auth as `unknown` rather than consuming quota or opening a browser. A real headless Antigravity run is the authoritative check.

If a provider is missing, doctor prints its official installation command rather than installing software implicitly. Provider installation can modify PATH, shell profiles, or system state, so it remains an explicit user action.

If authentication expires, agentmux does not store or repair provider credentials. Re-authenticate with the provider itself:

```text
Codex:       codex login
Claude Code: claude auth login
Antigravity: run agy interactively once and complete sign-in
```

Runtime failures that look like missing executables or authentication errors include the corresponding remediation hint.

When setup runs from an npx cache, it pins the exact package version using a stable npm launcher, rather than an ephemeral cache directory. A local checkout/global installation uses the absolute Node and built entry paths. Update deliberately, close old hosts and stop the idle old broker before switching runtimes.

## Provider compatibility and recovery

AgentMux does not install missing CLIs, sign in, read OAuth secrets, change subscription plans, or switch to paid APIs automatically. Before dispatching each turn, the execution owner checks the native executable and cached capability/auth probes. Missing executables, explicit authentication failures and missing required advertised capabilities stop work before model invocation. Unknown authentication or capability information is not treated as a successful live check.

- `providers` with `refresh=true` refreshes CLI/auth metadata. Add `details=true` to inspect advertised flags. These flags are not proof of actual sandbox/MCP behavior.
- `providers(usage=true)` requests native usage data on demand. Codex uses the read-only App Server account and rate-limit RPCs. Claude uses observed stream events and optionally the official statusline feed. AGY uses its native CLI /usage report only when the explicit slash-command handling flag is advertised. Unsupported, missing or stale data is labeled; no normalized percentage is inferred from AGY text.
- Failure objects provide a code, execution phase, evidence source, action, retry safety, and (when reported) reset/retry time. An HTTP 429 alone does not establish exhausted subscription quota. Cooldowns are keyed by provider, local execution profile, and model where applicable; they are conservative observations, not exact account identity or cross-model pool mapping.
- Automatic retries are limited to safe pre-launch probes (up to two retries within a 30-second probe budget). A native model turn is never automatically replayed. A blocked turn stops dependent queued work and preserves the task, native ID, bounded partial response and tool-activity evidence.
- `fallbackPolicy` defaults to suggest; no provider is silently switched. Use strict for a specifically requested provider. Auto requires `fallbackProviders` (an explicit list), no provider-specific model/effort, and a confirmed subscription-auth candidate without known API overrides. It only applies before the initial native turn launches. It is not a billing guarantee for every possible native CLI configuration.
- Work recovery is explicit: retry only a confirmed pre-launch failure; resume with a remaining-work prompt in the original native session; handoff with an explicitly selected provider starts a new native session using the same logical worker/workspace and links its job to the old job. After a launch, inspect effects and set `effects_checked=true`; an unknown execution requires the external control tower to confirm termination and effects. Recover linked queued dependencies in order. Do not use an old native ID with a different provider.

Example MCP calls (arguments shown as JSON):

```json
{"job_id":"j_example","mode":"retry","refresh_auth":true}
{"job_id":"j_example","mode":"resume","prompt":"Continue the remaining checks only.","effects_checked":true}
{"job_id":"j_example","mode":"handoff","provider":"claude","prompt":"Inspect the existing work and finish the remaining checks.","effects_checked":true}
```

The first call after login/install can retry only if launch was confirmed not to have happened. Each accepted recovery creates one linked job; repeated calls for the same original job return its existing recovery. If that recovery fails, recover the new failed job ID instead. The durable state stores bounded recovery prompts and partial responses locally; it is not a credential store. Inspect changed files with the existing workspace tools before handing off writes.

### Local diagnostics without a control tower

```sh
agentmux doctor --json
agentmux doctor --usage
agentmux broker stop
```

The last command refuses to stop a busy broker. If CLI installation, PATH or environment configuration changed, finish/cancel active work, close old native hosts, stop the idle broker, and reopen a host from the updated shell. No credentials or arbitrary environment variables are transferred from host to broker. Explicit absolute executable overrides: `AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH`, `AGENTMUX_AGY_PATH`. AgentMux-launched AGY processes on Windows suppress the native background updater for that launch to avoid its separate console window. AGY launched directly follows its native update configuration. Quota observations are profile-scoped and may be stale if the native account changes within a profile.

Optional Claude statusline integration: pipe the original native statusline JSON to `agentmux usage capture-claude` from your existing statusline script. It stores only supported rate-limit fields; it does not read authentication files or overwrite the statusline configuration. If no events/feed are available, Claude's usage remains unknown. 

See [validation](docs/VALIDATION.md) for live checks and limits.

## Native plugins

The repository ships optional native plugin bundles for Codex/OpenAI, Claude Code, and Antigravity. To use a native plugin instead of direct setup:

```bash
npx -y '@jiho.ko/agentmux@latest' plugins install
```

### Codex / OpenAI

Manual equivalent:

```bash
codex plugin marketplace add seaweedsoup98/agentmux --ref main
codex plugin add agentmux@agentmux
```

The repository marketplace is `.agents/plugins/marketplace.json`; the plugin bundle is `plugins/codex`.

### Claude Code

Manual equivalent:

```bash
claude plugin marketplace add seaweedsoup98/agentmux@main --scope user
claude plugin install agentmux@agentmux --scope user
claude plugin enable agentmux@agentmux --scope user
```

The Claude marketplace is `.claude-plugin/marketplace.json`; the plugin bundle is `plugins/claude`.

### Antigravity

The universal installer stages the npm-bundled plugin automatically. From a repository checkout, the manual equivalent is:

```bash
agy plugin install ./plugins/antigravity
```

The plugin bundle is `plugins/antigravity`.

All three native plugins bundle the orchestration skill and pin their matching published MCP runtime version. Direct MCP registration and native plugin installation are alternative integration methods; use `--replace-mcp` when migrating to avoid duplicate tool surfaces.

## Development

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux
npm install
npm run check
```

Run the MCP server over stdio:

```bash
npm run dev
```

The server stores local session metadata in `~/.agentmux/state.json`. Override that directory with `AGENTMUX_HOME`.

The state store is shared across local agentmux MCP processes. Reads use fresh snapshots; mutations use a process-safe lock plus atomic file replacement. Windows transient replace failures are retried without falling back to a non-atomic delete-and-rewrite path. A running job records its owner PID/instance so starting another MCP host does not incorrectly recover or overwrite work owned by a live host.

## Example

Once the MCP server is registered in your host, you can ask the host agent naturally:

```text
Spawn two Antigravity agents to review this repository independently.
Use one Codex agent to compare their findings, then report the consensus.
```

The host remains the control tower. `agentmux` provides the runtime/session layer.

### Agent-to-agent messaging

Direct `send` is available to the external control tower and managed agents for their descendants or their own session; peers in a team use messages. A worker reports to whoever started it with `message_send(to_agent_id="parent", ...)`. A managed agent must not wait on its own turn or an ancestor.

```text
message_send(
  to_agent_id="<peer>",
  message="I changed the repository interface. Rebase your implementation on it.",
  wake=false
)
```

Messages are persisted before delivery. `wake=false` leaves the message unread in the peer's inbox; `inbox` returns unread messages and marks them read. For a managed worker only, `wake=true` queues the next turn even when busy, and the turn carries the message. Independent external hosts use inbox delivery without a new turn.

Lifecycle transitions (spawns, jobs, messages, workspace integration, provider progress) are also appended to an ordered, bounded event journal in the state file. It records metadata only, not message bodies or provider output.

## Completion and communication inside the native harness

There is no separate AgentMux user-facing monitor or session UI. `spawn`, `spawn_many` and `send` return at once, and the result reaches the control tower through a background `agentmux wait` command, a queued Codex message or a channel event (see Dispatch-and-continue). Managed workers instead wait up to 45 seconds in the call (below the 60-second tool timeout of common MCP clients) and then call `wait` until the job finishes. Hosts that send a progress token also get progress notifications. Report both the terminal job state and what the worker actually accomplished.

Each MCP-initiated job has an initiating caller mailbox. The runtime atomically creates one terminal result message for that caller on success, failure, blocked, canceled or unknown execution. The message contains the actual status, job ID and a bounded result/error preview. It is not a new task and never wakes an agent. When `wait` (or an inline `spawn`) already returned the result to that caller, the receipt is marked read, so the result is not delivered twice. If the control tower finishes its turn before the worker, the receipt stays unread for the next inbox call.

### Independently opened native hosts

Open two independent native host processes with the same AgentMux state, for example Codex and AGY. In each host, ask naturally:

- Codex: "Register this session as optimizer for communication with other agents."
- AGY: "Register this session as reviewer and wait for a message."
- Codex: "Send reviewer a message asking it to check my formulation."
- AGY: "Send the counterexample to optimizer."

The harness uses `session_register(name,provider)`, existing `list`, `message_send(to_agent_id,message)` (ID or unique session name) and `inbox(wait_ms)`. Registration binds an address to the current MCP connection, not a provider's native conversation ID. A shared MCP connection serving multiple native chats cannot distinguish those chats. Use separate native host processes, verify distinct mailbox IDs, and use explicit session_id to reconnect a mailbox after its previous owner exits. The process-presence hint is not proof of an active model.

An independent host can wait in its MCP inbox for up to 60 seconds per call; a user-authorized bounded receive loop can repeat that wait. Messages remain unread until `inbox` returns them. A disconnected or idle host receives durable mailbox messages on its next MCP request. Standard MCP cannot promise an unsolicited new model turn in every native UI. `wake=true` is available only for managed workers; for independently launched hosts it stores the message and reports that no wake was launched. No native-session takeover, simulated keyboard input, provider-specific private API, background model polling, or automatic reply loop is used.

Job results include the provider-native session ID. Use the native provider to inspect a completed conversation if supported; do not resume the same active session from two places. On Windows, AgentMux-owned provider/probe/git subprocesses request hidden windows. Actual native login and approval UI remain under provider control.

## Workspace isolation

Each spawned agent accepts `workspace: shared | worktree | auto`.

- `shared` uses the requested working directory directly.
- `worktree` creates a detached Git worktree under `~/.agentmux/worktrees/<agent-id>`.
- `auto` is the default. Read-only agents share the workspace. A single writable agent normally shares it; parallel writable agents in the same `spawn_many` batch are isolated before they start, and a later writable agent is isolated when another shared writer is already running.

Worktrees are created from Git `HEAD`, and the exact base commit is recorded on the agent session. To avoid silently dropping local edits, worktree creation refuses a dirty repository; commit/stash first or explicitly choose `shared`.

The control tower can inspect and integrate isolated writable work explicitly:

```text
workspace(action="status", agent_id="<agent>")
workspace(action="diff", agent_id="<agent>")
workspace(action="apply", agent_id="<agent>")
kill(agent_id="<agent>")
workspace(action="cleanup", agent_id="<agent>", force=true)
```

`diff` builds one base-relative patch using a temporary Git index, so committed, staged, unstaged, deleted, and untracked files are represented without modifying the agent's real index. `apply` is external-control-tower only, refuses a dirty base repository, runs `git apply --check`, and never performs an automatic merge. Cleanup requires the session to be stopped; dirty isolated worktrees require an explicit `force=true`.

This keeps parallel writers reproducible while leaving integration authority with the interactive control tower.

## Lightweight runtime limits

- Normal delegation: `spawn` or `spawn_many` returns at once; follow the reply's `continuation` (run the `wait_command` in the background, or let the queued message or channel event arrive). Independent batches automatically get a team.
- Defaults: 30-minute execution deadline per turn, nesting depth at most 4, at most 16 pending turns per agent and 32 pending jobs across the state (`AGENTMUX_MAX_PENDING_JOBS` overrides the last).
- Prompts travel over UTF-8 stdin, not command-line arguments; the broker uses one shared scheduler and persistent JSON state.
- `queued` is persisted but not started, `running` is claimed, and `unknown` means execution may have had side effects before the broker disappeared. Never blindly replay unknown work.
- A `wait` timeout does not cancel the job. Use `kill` to request termination and cancel queued turns, then verify completion before workspace cleanup.
- A provider path override (`AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH`, `AGENTMUX_AGY_PATH`) that points to a missing file falls back to the CLI on PATH; `doctor` and the tray warn about the stale variable.
- Upgrading (0.2.x or 0.3.0 to 0.4): a 0.4 host that finds an idle broker of another protocol stops it and starts its own. A broker with pending work is left running and reported; let it finish, then retry. `agentmux doctor` and the tray warn when a host still launches another AgentMux version (an old checkout or a missing file); run `agentmux setup` from the version you want and restart the host. Setup updates an existing Claude Code user entry in place, keeping its env.
- Upgrade from 0.1.x: close old hosts and let their broker exit before starting 0.2.0. The new runtime refuses incompatible broker protocols.

## Access modes

`spawn` accepts a provider-neutral access mode. Adapters map it to the nearest native behavior:

| agentmux | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| `read-only` | `read-only` sandbox, approvals off | `dontAsk` with only Read, Glob, Grep and AgentMux tools (`plan` when workers load your own MCP servers) | `default` mode + sandbox + read-only tool profile |
| `workspace-write` | `workspace-write` sandbox, approvals off | `acceptEdits`, AgentMux tools pre-allowed | `accept-edits` + terminal sandbox |
| `full` | `danger-full-access`, approvals off | skip permission prompts | `accept-edits` + skip permission prompts |

Codex workers run with approval policy `never`: an action the sandbox blocks comes back to Codex as an error and the turn goes on. AgentMux's MCP tools are pre-approved for them. Claude `-p` cannot ask, so it refuses tools it was not given; at `workspace-write` it runs only the commands your own Claude settings already allow, and these are not sandboxed on Windows. Other ACP agents run in a fixed mode per level (Claude Code ACP: `plan`, `acceptEdits`, `bypassPermissions`; Codex ACP: `read-only`, `workspace-write`, `agent-full-access`); a job fails before its prompt when the agent does not offer that mode.

For Antigravity, `read-only` uses the bundled `agentmux-readonly` custom agent in AGY's `default` mode (its `plan` mode writes a plan file and waits for approval). Its native tool allowlist is `read_file` only and excludes `run_command` and native file-writing tools. The current AGY CLI has no separate listing or search tool (it lists and searches through `run_command`), so a read-only AGY worker reads the paths it is given and the files that name others. It inherits AGY's MCP servers so it can call AgentMux; a call to another server is refused.

These mappings are intentionally conservative and are not identical security models.

## Design principles

1. Keep the existing Codex, Claude Code, or other MCP-host UI.
2. Treat main vs subagent as a session relationship, not a model property.
3. Preserve native provider sessions instead of flattening everything into stateless API calls.
4. Make workspace isolation optional; `auto` only isolates concurrent writers.
5. Keep the core small. Worktrees, messaging policy, and richer supervision sit above provider adapters.

## Deliberate non-goals

To keep the runtime small, agentmux intentionally does not add:

- a separate multi-agent UI — the existing Codex, Claude Code, or Antigravity UI stays in control
- a workflow/task-DAG DSL — nested agents, `send` and messages cover ownership without another orchestration language
- tracked delegations or event-stream tools — they were removed in 0.5 to keep the tool list small
- automatic worktree merging — the control tower explicitly inspects and applies isolated changes
- provider-specific workflow abstractions in the core — provider adapters stop at execution/session/progress normalization

Named roles remain lightweight session metadata instead of persistent templates.

## Real-provider validation

Normal CI uses deterministic fake provider executables and never consumes Codex, Claude Code, or Antigravity quota. Providers reported as `auth_required` are excluded from the default real-provider smoke run rather than making an otherwise valid partial installation fail. To validate installed authenticated CLIs explicitly:

```bash
npm run e2e:real
```

The smoke harness detects installed providers, then sequentially verifies initial spawn and native-session resume using read-only prompts. Requests are spaced by 2 seconds by default to avoid aggressive traffic. Select providers explicitly with:

```bash
npm run e2e:real -- --providers codex,claude
```

Run the full heterogeneous parent/child matrix only when desired:

```bash
npm run e2e:real:matrix
```

Matrix mode uses the test harness to exercise every selected cross-provider parent -> child pair. To verify the models themselves invoke MCP tools and exchange attributed messages, run `npm run e2e:real:mcp -- --providers codex,antigravity` after configuring the candidate MCP server. See [validation instructions](docs/VALIDATION.md). It writes one machine-readable JSON report to stdout and uses a disposable local state/workspace. It never requests `full` access.

Tune pacing and timeout with `AGENTMUX_E2E_DELAY_MS` and `AGENTMUX_E2E_TIMEOUT_MS`.

## License

Apache-2.0
