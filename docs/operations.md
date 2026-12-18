# Operating AgentMux

[README](../README.md) · [Install](install.md) · [Reference](reference.md) · [Access and safety](access.md) · **Operations**

> **Status:** early alpha. Command surfaces may still evolve.

## Broker and state

Provider jobs are owned by a small detached local broker by default, not by the MCP stdio process that happened to launch them. Codex, Claude Code and Antigravity UIs and nested managed agents therefore share one local execution owner, and a running delegated job can continue if its launching UI or MCP process exits. Reconnect later with `wait` on the job ID. The broker uses a local Unix socket or Windows named pipe plus a per-state capability token. It starts with the first job a host dispatches, not when a host, `doctor` or the tray starts, and shuts itself down after 15 minutes without work (status, provider and model checks do not count).

If the broker cannot be used (it does not start, or another AgentMux version's broker is in the way), the job is refused before anything is recorded. The error names the cause and the broker log, `~/.agentmux/logs/broker.log` (rotated at 4 MiB, one older file kept). AgentMux never quietly runs the job in the MCP process instead; set `AGENTMUX_EXECUTION=local` to choose that explicitly. If a job was recorded but could not be handed to the broker, it fails as not started and `recover` with `mode: "retry"` runs it again.

The server stores local session metadata in `~/.agentmux/state.json`; override the directory with `AGENTMUX_HOME`. Multiple AgentMux MCP processes on the same machine share this state safely: reads use fresh snapshots, and mutations use an inter-process filesystem lock plus atomic file replacement. Windows refuses to replace a file while a process reads it, so AgentMux retries for up to 5 seconds and then fails with an error that names the file; it never falls back to a non-atomic delete-and-rewrite. A running job records its owner's PID, instance and start time, so starting another MCP host does not incorrectly recover or overwrite work owned by a live host. Any AgentMux process that reads the state (a host's `list` or `wait`, `agentmux wait`, a starting broker) marks running work whose owner is gone as `unknown`; work of a live owner is left alone, and queued turns wait for the next broker.

More files sit next to `state.json`: `events.jsonl`, the event journal (appended to, never rewritten; at 4 MiB it becomes `events.1.jsonl`, replacing the previous one), `usage.json`, the provider quota the Claude statusline and quota probes update (neither change rewrites `state.json`), and `jobs/`, one `<job id>.json` per finished job whose text was long. When a job ends, its answer, stderr, error, recovery prompt and partial answer move there if longer than 400 characters; `state.json` keeps their first 400 characters and full lengths (`body.chars`). `wait`, result receipts, `recover` and the tray's **Jobs** tab read the whole text from the file. A job's file goes with the job, and a file no job refers to is deleted once it is a day old.

The state file does not grow forever. Finished jobs are kept for 7 days, or the newest 200 if that keeps more. A worker is removed, with its jobs, 7 days after its last change (1 day once stopped), unless it has a job pending, an unknown outcome to recover, a worktree that was not cleaned up, a worker of its own that is still kept, or unread mail to, from or about it. A team that no worker or message refers to goes after a day. Host sessions that disconnected, or whose process is gone, are removed after 7 days, or 30 days if named, unless a worker, a pending job or unread mail still refers to them. Read messages go after 7 days and unread ones after 30. The durable state stores bounded recovery prompts and partial responses locally; it is not a credential store.

## Provider health and authentication

`agentmux doctor` separates installation from authentication instead of treating every provider as a required dependency.

Typical states:

- `ready`: CLI installed and its non-inference authentication status says it is logged in.
- `auth_required`: CLI installed but login is required.
- `installed`: CLI installed, but authentication cannot be verified without a real model request.
- `missing`: CLI is not installed.
- `unhealthy`: the status probe itself failed unexpectedly.

Codex uses `codex login status`; Claude Code uses `claude auth status`. Antigravity has no documented zero-cost shell auth-status command, so doctor reports its auth as `unknown` rather than consuming quota or opening a browser. A real headless Antigravity run is the authoritative check.

If a provider is missing, doctor prints its official installation command rather than installing software implicitly. Provider installation can modify PATH, shell profiles or system state, so it remains an explicit user action.

If authentication expires, AgentMux does not store or repair provider credentials. Re-authenticate with the provider itself:

```text
Codex:       codex login
Claude Code: claude auth login
Antigravity: run agy interactively once and complete sign-in
```

For a login you added in AgentMux, sign in again from its row in the tray or with `agentmux accounts enroll <agent> <id>`.

Runtime failures that look like missing executables or authentication errors include the corresponding remediation hint.

## Provider compatibility and recovery

AgentMux does not install missing CLIs, sign in, read OAuth secrets, change subscription plans or switch to paid APIs automatically. Before dispatching each turn, the execution owner checks the native executable and cached capability/auth probes. Missing executables, explicit authentication failures and missing required advertised capabilities stop work before model invocation. Unknown authentication or capability information is not treated as a successful live check.

- `providers(refresh=true)` refreshes CLI/auth metadata. `agentmux doctor --json` shows the advertised flags; they are not proof of actual sandbox/MCP behavior.
- `providers(usage=true)` requests native usage data on demand. Codex uses the read-only App Server account and rate-limit RPCs. Claude Code is asked for its plan usage, as `/usage` shows it. AGY quota comes from `agy usage --json`, or from its `/usage` report on an AGY without that command, with 5-hour and weekly windows per model pool. Unsupported, missing or stale data is labeled.
- Failure objects provide a code, execution phase, evidence source, action, retry safety and (when reported) reset/retry time. An HTTP 429 alone does not establish exhausted subscription quota. Cooldowns are keyed by provider, local execution profile and model where applicable; they are conservative observations, not exact account identity or cross-model pool mapping.
- Automatic retries are limited to safe pre-launch probes (up to two retries within a 30-second probe budget). A native model turn is never automatically replayed. A blocked turn stops dependent queued work and preserves the task, native ID, bounded partial response and tool-activity evidence.
- AgentMux never switches providers on its own. A failure may suggest another provider; moving the work there is an explicit `recover` with `mode: "handoff"` and a named `provider`.
- Work recovery is explicit: `retry` only a confirmed pre-launch failure; `resume` with a remaining-work prompt in the original native session; `handoff` with an explicitly selected provider starts a new native session using the same logical worker/workspace and links its job to the old job. After a launch, inspect effects and set `effects_checked=true`; an unknown execution requires the host to confirm termination and effects. Recover linked queued dependencies in order. Do not use an old native ID with a different provider.

Example `recover` calls (arguments shown as JSON):

```json
{"job_id":"j_example","mode":"retry"}
{"job_id":"j_example","mode":"resume","prompt":"Continue the remaining checks only.","effects_checked":true}
{"job_id":"j_example","mode":"handoff","provider":"claude","prompt":"Inspect the existing work and finish the remaining checks.","effects_checked":true}
```

`recover` refreshes the provider's install and sign-in state first. The first call after login or install can retry only if launch was confirmed not to have happened. A canceled job can be recovered too: one that never started with `retry`, one that had started with `resume` or `handoff` after its effects are checked. Each accepted recovery creates one linked job (`recovery_of` in the reply). Calling `recover` again for the same job returns that recovery while it is pending; once it has failed or been canceled, the call creates a new recovery of it, and once it has succeeded there is nothing left to recover. A `handoff` keeps the worker's role and effort when the new agent supports that effort. When `send` reaches a worker that needs recovery first, its error (`RECOVERY_REQUIRED`) names the job and the mode to use. Inspect changed files with the workspace tool before handing off writes.

## Local diagnostics without a host

```sh
agentmux doctor --json
agentmux doctor --usage
agentmux broker stop
```

`broker stop` stops an idle broker of any version, closes its idle worker processes and prints its PID and version. A busy broker is left running: the command lists each pending job with its worker and host. Stop that work with `agentmux cancel <job id>` (or the `cancel` tool from any AgentMux host), or let it finish, then run `broker stop` again. If CLI installation, PATH or environment configuration changed, stop the idle broker and reopen a host from the updated shell; its next job starts a broker with the new environment. The broker inherits the environment of the host process that starts it, minus the variables that belong only to that host session (Claude Code, Codex and Antigravity session markers, and AgentMux worker identity). API keys, proxy settings (`HTTPS_PROXY`, `NO_PROXY` and the like) and certificate settings (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and the like) pass through to the broker and its workers. Explicit absolute executable overrides: `AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH`, `AGENTMUX_AGY_PATH`. AgentMux-launched AGY processes on Windows suppress the native background updater for that launch to avoid its separate console window; AGY launched directly follows its native update configuration. Quota observations are profile-scoped and may be stale if the native account changes within a profile.

Claude quota: a usage refresh (the tray, `agentmux doctor --usage`, `providers(usage=true)`) asks Claude Code for its plan usage, as `/usage` shows it, with no model turn, no saved session and no MCP server or hook; Claude workers also report each window as they run. For a Claude Code too old to report it, there is an optional statusline integration: `agentmux usage claude-statusline install` sets the AgentMux statusline in Claude Code when none is set (it shows model, context and plan usage, and keeps the Claude quota current); `remove` and `status` undo and inspect it. With a statusline of your own, pipe its stdin JSON to `agentmux usage capture-claude --quiet` from that script instead. The feed stores only supported rate-limit fields; it does not read authentication files, and an existing statusline command is never overwritten. If no events or feed are available, Claude's usage remains unknown.

## Runtime limits

- Normal delegation: `spawn` or `spawn_many` returns at once; follow the reply's `continuation` (run the `wait_command` in the background, let the queued message arrive, or call `wait`). Independent batches automatically get a team.
- Defaults: 30-minute execution deadline per turn, nesting depth at most 2 (when worker spawning is on), at most 16 pending turns per agent and 32 pending jobs across the state (`AGENTMUX_MAX_PENDING_JOBS` overrides the last).
- Prompts travel over UTF-8 stdin, not command-line arguments; the broker uses one shared scheduler and persistent JSON state.
- `queued` is persisted but not started, `running` is claimed, and `unknown` means execution may have had side effects before the broker disappeared. Never blindly replay unknown work.
- A `wait` timeout does not cancel the job. `cancel` stops one running turn and keeps the worker: its next `send` continues the same native session. A turn run through a CLI (Claude Code's default transport) loses its unfinished answer from the native session when it is ended this way, so AgentMux puts what it captured of that answer at the start of the next turn's prompt. `kill` stops the worker for good, with its queued turns and the workers it started. Both wait up to 10 seconds for the processes to end; when they return with `still_running` or a note, check `list` before workspace cleanup.
- A provider path override (`AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH`, `AGENTMUX_AGY_PATH`) that points to a missing file falls back to the CLI on PATH; `doctor` and the tray warn about the stale variable.

## Upgrading

- A host uses a running broker of its own version or a newer one that speaks its protocol, wherever that is installed. It stops an idle broker of an older version and starts its own. An older broker with pending work is left running, and the job is refused with a list of that broker's jobs: let them finish (or `agentmux cancel` them), then retry. A newer broker is never stopped; if it speaks another protocol, jobs are refused until you run `agentmux setup` from the newer version and restart the host.
- `agentmux doctor` and the tray warn when a host still launches another AgentMux version (an old checkout or a missing file); run `agentmux setup` from the version you want and restart the host. Setup updates an existing Claude Code user entry in place, keeping its env.
- Upgrade from 0.1.x: close old hosts and let their broker exit before starting 0.2.0 or later. The new runtime refuses incompatible broker protocols.

## Windows tray

```bash
agentmux tray install            # add --autostart to start with Windows
```

Left-click for alerts, quota remaining by period and running jobs. Press Esc or click outside to close. A job that failed in the last 24 hours is unread until the Jobs tab shows it. The alert about failed jobs counts the unread ones: **View** opens the newest of them, and **×** reads them all without opening them. A job that fails later is announced again, with those still unread. **×** on an update dismisses that version; a newer one is announced again, and the agent's page and the tray menu still offer the update. **Dismiss all** does both for every failure and update shown. **Update all** updates every agent shown, one after another and without a window, then offers the AgentMux update, which asks first and runs in a console window because its setup restarts the tray. An agent's **Update** also runs without a window. While an update runs, the tooltip says so; a balloon says when it is done, and a message says why an agent was not updated. Alerts about something still to do, such as a sign-in, stay until it is done. What was read and dismissed is kept in `tray-seen.json` beside `state.json`, so it stays so after the tray restarts. Quota is checked at startup, every five minutes and when opening the panel if the last check was at least two minutes ago.

Click an agent, or the gear, to open the AgentMux window. It has two tabs:

- **Agents**: one page per agent. The switch enables or disables it at once. A changed model or effort shows **Save** and **Revert** and applies to new jobs. For a new agent, choose **Load models**, then **Register**. **Re-check models** requests a fresh catalog. The login list shows what is left of each login's plan, with a loading circle while it is read, and has **Use**, **Add login** and **Remove**; see [Accounts](design/account-profiles.md). Closing the window cancels a sign-in that is still open in the browser.
- **Jobs**: up to 100 jobs, running and queued ones first, with the task or the whole result of the selected one. **Cancel job** stops a running or queued job. A blue dot marks a failed job you have not seen; **Mark all read** reads them all.

Right-click the tray icon for Refresh, updates, Start with Windows and Quit.

It is a small .NET Framework 4.8 WinForms app that ships with Windows; it talks to AgentMux through the CLI (`agents`, `accounts`, `cancel`, `tray snapshot`, `tray job`, `tray read` and `tray dismiss`, with `--json`). It never dispatches work or approves permissions. To show the logins at once when it starts, it keeps their account names (email addresses, no tokens) in `~/.agentmux/tray/logins.json`; `agentmux tray uninstall` deletes that file.

## Real-provider validation

Normal CI uses deterministic fake provider executables and never consumes Codex, Claude Code or Antigravity quota. Providers reported as `auth_required` are excluded from the default real-provider smoke run rather than making an otherwise valid partial installation fail. These scripts are for AgentMux developers: they need a checkout of the repository with its dependencies installed (`npm install`), not the published package. To validate installed, authenticated CLIs explicitly, from that checkout:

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

Matrix mode uses the test harness to exercise every selected cross-provider parent → child pair. To verify the models themselves invoke MCP tools and exchange attributed messages, run `npm run e2e:real:mcp -- --providers codex,antigravity` after configuring the candidate MCP server. The harness writes one machine-readable JSON report to stdout, uses a disposable local state and workspace, and never requests `full` access.

Tune pacing and timeout with `AGENTMUX_E2E_DELAY_MS` and `AGENTMUX_E2E_TIMEOUT_MS`.

After `npm run build`, one script checks that a worker keeps its conversation across logins, with real requests in a disposable repository. Name the IDs of logins you added. It starts and ends with your own login (for AGY, the selected one), so leave that one out:

```bash
node scripts/verify-account-switch.mjs claude claude-1 claude-2
```
