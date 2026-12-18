# AgentMux reference

[README](../README.md) · [Install](install.md) · **Reference** · [Access and safety](access.md) · [Operations](operations.md)

## MCP tools

The MCP server exposes 13 tools (about 2k tokens of definitions):

- `spawn` / `spawn_many` — start one or several workers; returns at once with how the result will arrive (`continuation`)
- `send` — continue the same provider-native conversation; the reply arrives the same way
- `wait` — block up to 2 minutes on Codex, 45 seconds elsewhere, for jobs (only for `continuation: "wait"` or an overdue result); returns each result or the current activity
- `list` — list your workers and named host sessions
- `cancel` — stop a running turn, by job id or by worker; the worker stays and its next `send` continues the same native session
- `kill` — stop a worker for good, with its running and queued work and the workers it started; waits up to 10 seconds for them to end and lists the workers stopped with it
- `recover` — explicitly retry, resume or hand off an interrupted job (see [Recovery](operations.md#provider-compatibility-and-recovery))
- `message_send` / `inbox` — messages between workers, their parent (`"parent"`) and named hosts; `inbox` marks what it returns as read (`include_read` shows the newest 50 read ones again)
- `session_register` — optionally name an independently opened host for messaging
- `providers` — registered agents with their default model and effort, models and effort levels; install, sign-in and cooldown state, and remaining quota with `usage=true`
- `workspace` — status, diff, apply or clean up a worker's isolated worktree (see [Workspace isolation](access.md#workspace-isolation))

Every argument's description says its default. A worker's `name` stands for its id in `send`, `message_send`, `cancel`, `kill`, `recover` and `workspace`; no two live workers you can see share one. Host session names are looked up apart from worker names.

Replies are compact JSON: a finished job is its response (or error and recovery action), its native session ID and any warnings; a running job is one activity line. A failed call returns `isError` with `{ error, code, next }`: `code` is one of `INVALID_INPUT`, `NOT_FOUND`, `AMBIGUOUS_NAME`, `DUPLICATE_NAME`, `PERMISSION_DENIED`, `SELF_SEND`, `HOST_DEAD`, `SESSION_CONFLICT`, `AGENT_DISABLED`, `BROKER_UNAVAILABLE`, `JOB_NOT_STARTED`, `NOT_RUNNING`, `AGENT_STOPPED`, `RECOVERY_REQUIRED`, `NOT_RECOVERABLE`, `EFFECTS_NOT_CHECKED` or `FAILED`, and `next` says what to do. A model or agent the user must choose, or an agent kind that is not registered, is not an error: the reply is `status: needs_input` and nothing starts. `agentmux doctor` and `agentmux agents list` cover diagnostics and model catalogs from the command line.

## How results arrive

For a new, independent read-only AGY CLI session, run `agentmux agy-host reviewer` in the project folder. It requires the installed `agentmux-readonly` profile. Type one prompt per line. Another host can send to `reviewer` with `message_send`. The CLI owns one inbox listener and rearms it after each batch. It passes the batch to the same AGY process as a new input. During a busy turn AGY may finish its first answer before replying to that input. EOF closes the session. This command does not attach to an existing UI.

`spawn`, `spawn_many` and `send` return at once, and their `continuation` says how the result will arrive:

| Host | `continuation` | How the result arrives |
|---|---|---|
| Claude Code, Antigravity | `background` | The host runs the reply's `wait_command` (`agentmux wait <jobs>`) as a background shell command. When it exits, the host starts a new turn with the results, also when it was idle. `spawn_many(wake="each")` wakes the host as each job ends instead of once. |
| Codex, managed workers, other MCP clients | `wait` | Pass the unfinished job IDs to `wait`. Read questions in `messages` and results in `jobs`. Continue until all jobs finish. |

Codex receives delegated work through `wait` only. Thread metadata, CLI availability and `AGENTMUX_CODEX_QUEUE` do not change this. Direct messages between independently registered hosts can still target a Codex thread. Jobs already dispatched by older versions retain their stored routes.

The runtime stores a terminal receipt for the initiating mailbox. Returning a finished job through `wait` or the host background command marks its receipt read. The job retains the full output.

A worker can ask its host something with `message_send` to `"parent"`. A waiting host receives it when `wait` returns early or `agentmux wait --host <id>` exits with a command to resume waiting. A child reporting to a running managed parent with the same access can also steer it when it is outside `wait`. A report alone never creates a new parent job. Answer a busy worker with `message_send` and `wake=true`.

The `wait` tool blocks up to 2 minutes per call on Codex 0.141 and later, which ends an MCP tool call only after 5 minutes. Other clients get 45 seconds by default and 60 at most, below the 60-second tool timeout common among MCP clients. Call it again until the job finishes. Codex does not end a running `wait` for a message you type, so the model sees that message when the call returns; press Esc to stop at once (the workers keep running). `agentmux wait` that times out exits 1 and prints the command to run again. Hosts that send a progress token also get progress notifications. Report both the terminal job state and what the worker actually accomplished.

There is no separate AgentMux user-facing monitor or session UI.

## Agents and models

### Registered agents

`agentmux setup` registers every installed agent (see [Install](install.md#recommended-global-install-and-direct-mcp)). Register or change agents later in the Windows tray or from the CLI. Registration asks each agent for its own model and thought-level list (no prompt, no quota), records the levels each model offers, and requires a default model; a level the chosen model does not offer is asked back:

```bash
agentmux agents register antigravity --model "gemini 4 neon" --effort high
agentmux agents register codex --model "6 luna" --effort medium
agentmux agents set-default codex --model "5.6 luna"
agentmux agents set-default agy --model gemini-pro-orchestrator --orchestrator '{"planner":"Gemini 4 Carbon (Low)","executor":"Gemini 4 Neon (Medium)"}'
agentmux agents disable claude
agentmux agents list
```

In the Windows tray, open **AGY** and choose **Orchestrator** as the model to set each role's model and effort. For Windows PowerShell 5.1 use the npm command shim with stop-parsing to preserve JSON quotes.

```powershell
agentmux.cmd --% agents set-default agy --model gemini-pro-orchestrator --orchestrator "{\"planner\":\"Gemini 4 Carbon (Low)\",\"executor\":\"Gemini 4 Neon (Medium)\"}"
```

Explicit role pairs use AGY's local stream-json mode and resume by conversation ID. AGY 1.5.31 accepts the same settings under ACP but ignores the individual roles. Messages sent to a busy Orchestrator with explicit roles wait for the next turn. Other AGY workers continue to use ACP.

Every `agents` subcommand is in the [CLI](#cli) list.

Agent kinds are `antigravity` (`agy`), `codex` and `claude`. Without a registry (`~/.agentmux/agents.json`) installed providers use the same default transports listed below.

### Informal model names

For registered agents, model names are matched against the list the agent itself reports (Claude Code on the CLI transport uses a built-in list and also accepts full model ids such as `claude-opus-5-5`):

```text
"gemini 4 neon", "agy gemini 4 neon high"   -> gemini-4-neon (+ thought level high)
"6 luna", "codex 6 luna"                     -> gpt-6-luna
"opus", "claude opus 5.5"                    -> the Opus entry
```

Version numbers must match. If no model is named, the default chosen at registration is used. If the name is unknown, ambiguous (for example "gemini 4" matches several AGY models) or no default exists, `spawn` returns `status: needs_input` with candidates; nothing starts and no quota is used, and the host asks you to choose. A name missing from a cached catalog refreshes it once (catalogs older than 10 minutes) before asking back.

## Transports and native sessions

| Provider | Transport | Native session |
| --- | --- | --- |
| Antigravity | ACP (`agy acp`), or local stream-json for explicit Orchestrator role pairs | `conversation_id` |
| Codex | Codex app-server (official JSON-RPC) | `thread_id` |
| Claude Code | headless CLI (`claude -p`) | `session_id` |

With the ACP and app-server transports, one agent process per managed session is kept alive across turns and closed after 10 idle minutes; later turns resume the native session. The CLI transport starts a process per turn and resumes the native session by ID. Tool calls, plans, context-window usage and cost are recorded on the job and in the event journal; `wait` shows the current activity.

Without a registry, Codex still uses app-server, Claude Code uses its CLI and AGY uses ACP.

Job results include the provider-native session ID. Use the native provider to inspect a completed conversation if supported; do not resume the same active session from two places.

## Main agent and subagents

AgentMux does not hard-code one model as the main agent. The interactive MCP host that spawns workers is their host:

```text
You
 |
Codex UI                 <- host
 |
agentmux team
 |- Claude reviewer
 |- Antigravity implementer
 `- Codex researcher
```

A managed agent can also supervise children. Provider subprocesses inherit `AGENTMUX_AGENT_ID`, `AGENTMUX_TEAM_ID`, `AGENTMUX_PARENT_AGENT_ID` and `AGENTMUX_ROLE`. If that coding agent starts its configured AgentMux MCP server, nested `spawn` automatically creates children inside the same team (nested delegation depth at most 2), and `message_send` to `"parent"` reaches the agent that started it. Independent batches automatically get a team. Named roles are lightweight session metadata, not persistent templates.

Managed agents are team-scoped; see [Team scope](access.md#team-scope).

### Example prompts

Once AgentMux is registered in your host, ask the host agent naturally. The host stays in charge:

```text
Use Codex as the host.
Ask Claude Code to review the API design.
Ask Antigravity to inspect the implementation for edge cases.
Wait for both and summarize the disagreements.
```

```text
Spawn two Antigravity agents to review this repository independently.
Use one Codex agent to compare their findings, then report the consensus.
```

```text
Delegate the implementation to Claude Code in an isolated worktree.
Have Codex review the resulting diff before applying it to the main workspace.
```

## Messaging

### Between agents

Direct `send` is available to the host and to managed agents for their descendants or their own session; peers in a team use messages. A worker's final answer is its result and reaches whoever started it by itself; a worker uses `message_send(to_agent_id="parent", ...)` only to ask something or when its task asks for updates. Before its first task, every worker is told this, that another agent reads its answer, and to cite files as `path:line` rather than `file://` links. A managed agent must not wait on its own turn or an ancestor.

```text
message_send(
  to_agent_id="<peer>",
  message="I changed the repository interface. Rebase your implementation on it.",
  wake=false
)
```

AgentMux saves messages before delivery. Use `wake=true` for a managed worker. An idle worker resumes its session. A running worker can take input through Codex `turn/steer`, Claude Code’s JSON input stream or another AGY `session/prompt` on the same session. `immediate=false` schedules a follow-up instead. A definite lack of support falls back to a follow-up. `wake=false` leaves peer mail in the inbox. Reports to the supervising host follow the job route.

`message_send` returns `delivery`. `steer` means Codex accepted the input for that turn. `stream` means the transport received input, which the model may handle after its current reply. `queued` is a new worker job and `queue` is a persisted Codex message. `pending` and `listening` indicate a delivery path, with no model acknowledgement. `inbox` means stored mail. Check the recipient before resending `unknown` mail because the acknowledgement may have been lost.

### Independently opened native hosts

Open two independent native host processes with the same AgentMux state, for example Codex and AGY. In each host, ask naturally:

- Codex: "Register this session as optimizer for communication with other agents."
- AGY: "Register this session as reviewer and wait for a message."
- Codex: "Send reviewer a message asking it to check my formulation."
- AGY: "Send the counterexample to optimizer."

Register each independent session with `session_register(name, provider)` and use `list` to find its name or ID. Each MCP connection has one mailbox. A separate host can reattach the name after the original host exits. Use separate MCP connections for separate chats. A live Codex connection cannot bind one mailbox to two threads. `alive` reports process presence. `receiver` reports `codex`, `listening`, `inbox` or `offline`.

Between independent hosts, `message_send` requests delivery by default. `wake=false` opts out. Codex uses the thread ID supplied by the interactive MCP client when available. AgentMux never opens a second copy of the conversation. Claude Code and AGY receive a `wait_command` at registration. Run it as a background task in the receiving host and restart it after each notification while collaborating. It waits up to two hours for a batch, even without jobs. The native host decides when to handle background task completion. Without a listener or supported Codex route, use `inbox` or `inbox(wait_ms=60000)`. Mail to a disconnected named host fails with `HOST_DEAD`.

### Event journal

Lifecycle transitions (spawns, jobs, messages, workspace integration, provider progress) are appended to an ordered event journal, `events.jsonl` next to the state file, one JSON object per line in `seq` order. At 4 MiB it is renamed to `events.1.jsonl`, replacing the previous one. It records metadata only, not message bodies or provider output, and no AgentMux tool reads it: it is for diagnosis.

## CLI

On Windows, `accounts saved`, `enroll`, `switch` and `remove` manage the logins AgentMux's workers use. A switch takes effect at each worker's next turn. `accounts use` is something else: it only chooses the isolated profile for new workers. See the [account guide](design/account-profiles.md).

```text
agentmux                 Start the MCP stdio server
agentmux setup [--hosts <list>] [--yes] [--dry-run]   MCP and skills for installed hosts, register each agent, show readiness
agentmux setup --refresh [--dry-run]   Update only what is installed and out of date; asks nothing
agentmux status [--json]   What is installed, the broker, hosts to restart; exits 1 when an item is outdated or broken
agentmux doctor [--json] [--usage]   Check native CLI/host/broker state and optional quota
agentmux update [--check [--refresh]] [--yes] [--json]   Install the latest version globally, then run its setup --refresh; --check only looks
agentmux uninstall [--yes] [--dry-run] [--purge [--force]] [--json]   Remove what setup installed; run before npm uninstall -g
agentmux accounts saved <agy|claude|codex> [--json]   List the logins and mark the selected one; --json adds the current usage of each
agentmux accounts enroll <agy|claude|codex> [<account>] [--email <address>]   Add a login with the agent's own browser sign-in; an existing ID signs in again. --email (Claude) fills in the sign-in page
agentmux accounts switch <agy|claude|codex> <account> [--json]   Use a login, by its ID, from each worker's next turn
agentmux accounts remove <agy|claude|codex> <id> [<email>] [--json]   Sign out and delete a login that is not selected; with an email, only when it matches
agentmux accounts list [<kind>] [--json]   List account profiles
agentmux accounts add <codex|claude> <account> [<label>] [--json]   Create an isolated native profile
agentmux accounts use <kind> <account> [--json]   Choose the default account for new workers
agentmux accounts status <kind> <account> [--json]   Show login and last quota observation
agentmux accounts doctor [<kind>] [--json]   Check account login and identity
agentmux accounts login <codex|claude> <account>   Use the provider's native login interactively
agentmux usage [--all] [--json]   Show the quota of the isolated profiles, the Codex app and Claude Code logins and the selected AGY login; --all reads Codex and AGY again
agentmux agents list [--json]   Registered agents, defaults and catalogs (also plain `agentmux agents`)
agentmux agents probe <kind>   Read the live model catalog (no prompt is sent)
agentmux agents register <kind> --model <name> [--effort <level>] [--orchestrator <json>]   Register an agent
agentmux agents set-default <kind> --model <name> [--effort <level>] [--clear-effort] [--orchestrator <json>]   Change its defaults
agentmux agents enable|disable|remove|refresh <kind>   Enable, disable, remove, or re-read its catalog
agentmux agents check [kind...] [--no-usage]   Readiness: registered, defaults valid, login, usage tracked
agentmux agents update <kind...> | --check [--refresh] [kind]   Run the agent CLIs' own updates one at a time (codex/claude/agy update), or show newer versions
agentmux agents role-default <role> --effort <level> | --clear   Default effort for a worker role
agentmux agents worker-mcp <claude|codex> <agentmux|user>   Which MCP servers managed workers load
agentmux agents worker-spawn <on|off>   Let workers spawn their own workers (default off)
agentmux plugins show    Native plugin paths and commands (also plain `agentmux plugins`)
agentmux plugins install [--hosts <list>] [--dry-run] [--replace-mcp]   Optional native plugins
agentmux plugins status   Native plugin or direct MCP, per host
agentmux broker stop     Stop an idle broker of any version; list a busy one's jobs
agentmux agy-host <name>                                  Open a read-only AGY session with automatic host mail
agentmux wait <job...|inbox> [--any] [--timeout <duration>] [--state F] [--host <id>]   Wait for jobs or receive one batch of host mail with --host
agentmux cancel <job or worker> [--json]   Stop a running turn; the worker stays
agentmux usage capture-claude [--quiet]   Claude statusline feed (stdin JSON)
agentmux usage claude-statusline status|install|remove   Show, set or remove the AgentMux statusline in Claude Code
agentmux tray install [--autostart] [--start] [--npx] [--no-shortcut]   Windows tray
agentmux tray uninstall|start   Remove or launch the Windows tray
agentmux tray snapshot --json [--usage]   Tray status document (also `agentmux tray-snapshot`)
agentmux tray job <job> [--json]   One job with its whole result, as the tray's Jobs tab shows it
agentmux tray read <job...> [--json]   Mark failed jobs read, as opening them in the tray does
agentmux tray dismiss <alert...> [--json]   Dismiss failure and update alerts, as the tray's × and Dismiss all do
agentmux version         Print the version
agentmux help [command...]   Help for AgentMux or one command
```

`agentmux --help` prints the full list.

## Environment variables

A variable can be set in three places; the last column says which apply:

- **Shell**: the shell or OS environment the host app (or the `agentmux` command) starts from. The host's MCP server inherits it.
- **MCP `env`**: the `env` of the host's `agentmux` MCP entry (`~/.claude.json`, AGY `mcp_config.json`, or `[mcp_servers.agentmux.env]` in Codex `config.toml`). It applies to that host only.
- **Codex `env_vars`**: Codex starts its MCP server with only the variables its `env_vars` names, so a shell value reaches AgentMux under Codex only through that list. `agentmux setup` lists the variables marked here in `[mcp_servers.agentmux]`; add any other name yourself.

The broker inherits the environment of the host process that starts it, so it uses that host's values until it stops.

| Variable | Effect | Where to set it |
| --- | --- | --- |
| `AGENTMUX_HOME` | Directory for state, worktrees, settings and `logs/broker.log` (default `~/.agentmux`) | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_STATE_PATH` | Explicit state file path (`events.jsonl`, `usage.json`, `agents.json` and `jobs/` sit in its folder) | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_EXECUTION=local` | Run jobs in the MCP process instead of the detached broker. Without it there is no fallback: a broker that cannot be used refuses the job | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_CODEX_QUEUE=0` | Disable thread delivery for independent Codex host registration | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_MAX_PENDING_JOBS` | Pending-job limit across the state (default 32) | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_BROKER_IDLE_MS` | How long an idle broker waits before it stops (default 15 minutes); read when the broker starts | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH`, `AGENTMUX_AGY_PATH` | Absolute provider executable overrides | Shell, MCP `env`, Codex `env_vars` |
| `AGENTMUX_E2E_DELAY_MS`, `AGENTMUX_E2E_TIMEOUT_MS`, `AGENTMUX_E2E_CODEX_MODEL` | Pacing, timeout and Codex model of the real-provider smoke run (`npm run e2e:real`, from a repository checkout) | Shell |

AgentMux sets `AGENTMUX_AGENT_ID`, `AGENTMUX_TEAM_ID`, `AGENTMUX_PARENT_AGENT_ID` and `AGENTMUX_ROLE` for managed workers, and `AGENTMUX_BROKER_ENDPOINT` and `AGENTMUX_BROKER_TOKEN` for the broker; do not set them yourself.

## Design principles

1. Keep the existing Codex, Claude Code or other MCP-host UI.
2. Treat main vs subagent as a session relationship, not a model property.
3. Preserve native provider sessions instead of flattening everything into stateless API calls.
4. Make workspace isolation optional; `auto` only isolates concurrent writers.
5. Keep the core small. Worktrees, messaging policy and richer supervision sit above provider adapters.

## Deliberate non-goals

To keep the runtime small, AgentMux intentionally does not add:

- a separate multi-agent UI — the existing Codex, Claude Code or Antigravity UI stays in control
- a workflow/task-DAG DSL — nested agents, `send` and messages cover ownership without another orchestration language
- tracked delegations or event-stream tools — they were removed in 0.5 to keep the tool list small
- automatic worktree merging — the host explicitly inspects and applies isolated changes
- provider-specific workflow abstractions in the core — provider adapters stop at execution/session/progress normalization
