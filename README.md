# agentmux

**English** | [한국어](README.ko.md)

**Use Codex, Claude Code, and Antigravity as each other's subagents — without leaving the coding-agent UI you already use.**

[![npm](https://img.shields.io/npm/v/%40jiho.ko%2Fagentmux?label=npm)](https://www.npmjs.com/package/@jiho.ko/agentmux)
[![CI](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml/badge.svg)](https://github.com/seaweedsoup98/agentmux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

AgentMux is a local MCP server for Codex, Claude Code and Antigravity (AGY). The host, the app you work in, stays in charge: it hands work to workers of the other providers installed on your machine, keeps going, and gets their results back in the same conversation. Each worker keeps its own native session, so a follow-up continues where it left off.

For example, in Codex:

```text
You:    Have AGY review src/auth.ts while you write the tests.

Codex:  Started an AGY reviewer (read-only). Writing the tests meanwhile.
        ...
Codex:  AGY's review is back with two findings in refresh(). Fixing both,
        then running the tests.
```

## Connect sessions you opened yourself

Workers are sessions AgentMux starts for you. You can also open Codex, Claude Code and AGY yourself and let them message each other. All of them must use the same AgentMux state (the default `~/.agentmux`, or the same `AGENTMUX_HOME`). After the [Quick start](#quick-start), ask each session to register:

```text
Codex:        Register this session with AgentMux as "api".
Claude Code:  Register this session with AgentMux as "backend" and listen for messages.
AGY:          Register this session with AgentMux as "frontend" and listen for messages.
```

The tool calls behind those requests, one per session:

```text
session_register(name="api", provider="codex")
session_register(name="backend", provider="claude")
session_register(name="frontend", provider="antigravity")
```

Claude Code and AGY get a `wait_command` back and run it as a background task. It exits when messages arrive or it times out (two hours), so the session must start it again after each notification or timeout. Codex needs no listener when its client supplies a thread ID.

`list` shows each session's name, ID and `receiver`: `codex` or `listening` can receive now, `inbox` means that session must read its mail with `inbox`, and `offline` means it is gone. Then they can talk:

```text
# Codex (api) sends the API spec to Claude Code
message_send(to_agent_id="backend", message="API spec: POST /login takes {email, password} and returns {token}. Please implement it.")

# Claude Code (backend) tells AGY
message_send(to_agent_id="frontend", message="POST /login is ready and returns {token}. Please connect the login form.")

# AGY (frontend) replies
message_send(to_agent_id="backend", message="Login form connected. What does a 401 response look like?")
```

A chat has to register itself: AgentMux cannot attach to or message an open chat that has not. More in [Independently opened native hosts](docs/reference.md#independently-opened-native-hosts).

## Quick start

**Requirements:** Node.js 20+ and at least one supported provider CLI installed (`codex`, `claude`, or `agy`).

The commands are for PowerShell and paste unchanged into macOS and Linux shells; the quotes around the package name are intentional.

### Install

```powershell
npm install -g "@jiho.ko/agentmux"
agentmux setup
```

Setup registers AgentMux with the hosts you have and each installed provider as a worker, and ends with a readiness summary per provider: registered, default model and level valid, signed in, quota tracked. Then fully quit and reopen Codex, Claude Code or Antigravity and ask: *"Have Claude Code review this diff."*

### Upgrade

```powershell
npm install -g "@jiho.ko/agentmux@latest"
agentmux setup
```

Setup changes only what is out of date and stops an idle broker of the older version. Then fully quit and reopen your hosts.

`agentmux update` does both from a global install: it installs the latest version, then runs that version's `setup --refresh`, which updates only what is already installed (`agentmux update --check` only looks).

### Uninstall

```powershell
agentmux uninstall
npm uninstall -g "@jiho.ko/agentmux"
```

If the package is already gone: `npx -y "@jiho.ko/agentmux@latest" uninstall`.

`agentmux status` shows what is installed, the broker and the hosts still to restart. Setup does not install provider CLIs, log in, change billing, or store credentials. Workers reuse the sign-ins your CLIs already have; adding another login is a separate, explicit step ([Accounts and usage](#accounts-and-usage)).

Run `agentmux uninstall` before removing the npm package ([details](docs/install.md#uninstall)).

<details>
<summary>Setup options and caveats</summary>

- Choose hosts without the prompt: `agentmux setup --hosts codex,claude,antigravity`. Preview changes with `--dry-run`; skip provider registration with `--no-agents`.
- Setup also offers the Claude quota feed and the Windows tray (both only from a global install; `--yes` installs the tray). It changes your own configuration (the Claude Code statusline, starting the tray with Windows) only when you answer yes or pass `--claude-statusline`, `--tray` or `--tray-autostart`.
- Without a global install: `npx -y "@jiho.ko/agentmux@latest" setup`.
- If an AgentMux plugin is already enabled for a host, setup updates the plugin instead of adding a second entry, so the tools are not registered twice. Native plugins are optional; prefer this direct setup on Windows.
- In each host's own approval UI, allow only the AgentMux tools you need.
- Nothing runs at startup: the MCP server starts with the host, and a small broker starts on demand and exits when idle. Interrupted work is never replayed automatically.

More in [docs/install.md](docs/install.md).

</details>

## What you can do

### Get a second opinion from another provider

```text
Spawn one Codex and one Antigravity reviewer for this pull request.
Have them review independently, then compare their findings.
```

### Build with one provider, review with another

```text
Have Claude Code implement this in an isolated worktree.
Have Codex review the diff before you apply it here.
```

Parallel writers each get their own Git worktree. Nothing reaches your workspace until the host applies it.

### Hand off long work and keep going

```text
Ask AGY to profile the test suite and tell me what is slow.
Keep working on the parser meanwhile.
```

Handing off returns at once. The job keeps running if the host closes; ask for it later by job ID.

### Follow up or recover

```text
Ask the same reviewer to check my fix.
The Claude worker hit its limit. Hand its remaining work to Codex.
```

A follow-up (`send`) continues the same native conversation. After a failure nothing is replayed automatically; the host calls `recover` with one of three modes:

- `retry`: the job never started.
- `resume`: continue the remaining work in the same native session.
- `handoff`: give it to a provider you name, in a new session.

`resume` and `handoff` need the job's effects checked first. See [recovery](docs/operations.md#provider-compatibility-and-recovery).

## Hosts and workers

How delegated results reach your host:

- **Codex:** only through `wait(job_ids)`, which returns worker questions and results. It calls `wait` again until every job ends.
- **Claude Code and Antigravity:** a background `agentmux wait` command that wakes the host when it exits.
- **Other MCP clients:** `wait`, like Codex.

This is separate from messages between [sessions you opened yourself](#connect-sessions-you-opened-yourself). To approve the background wait once in Claude Code, add the allow rule `Bash(agentmux wait:*)`: the command starts with `agentmux wait` when the `agentmux` on your PATH is the same install as the MCP server. Workers cannot spawn workers by default; opt in with `agentmux agents worker-spawn on`.

**Models.** Name them informally: "opus", "codex 6 luna high", "gemini 4 neon". Setup registers each provider with a default model and a thought level that model offers; Codex and Antigravity then run over their native protocols (app-server, ACP) with one process kept alive across turns. Change defaults from the CLI or the Windows tray; `role-default` sets the effort for every worker with that role.

```bash
agentmux agents set-default codex --model "6 luna" --effort medium
agentmux agents role-default reviewer --effort high
```

An unknown or ambiguous model name, or a level the model does not offer, is asked back before anything starts. Claude Code resumes its native session through the CLI each turn. With no registry, Codex still uses app-server and AGY uses ACP. `agentmux agents check` shows whether every provider is ready. See [docs/reference.md](docs/reference.md#agents-and-models).

**AGY Orchestrator.** It uses one model to plan and another to execute. To set both in the Windows tray:

1. Click **AGY** in the tray panel and choose **Orchestrator** as the model.
2. Set **Planner** to Gemini 4 Carbon, **Low**.
3. Set **Executor** to Gemini 4 Neon, **Medium**.
4. Click **Save**. This applies to new workers.

![AGY planner and executor settings](docs/images/tray-orchestrator.png)

With explicit roles, AGY runs in its stream-json mode and resumes the same conversation each turn, so a message sent while it is busy waits for the next turn. Other AGY workers use ACP. The CLI equivalent is in the [reference](docs/reference.md#registered-agents).

**Read-only AGY session.** `agentmux agy-host reviewer` opens a new AGY session in your terminal, in the current project folder. It registers as `reviewer` and receives messages by itself. It does not attach to an open AGY chat. See [How results arrive](docs/reference.md#how-results-arrive).

## Accounts and usage

On Windows you can save more than one login per provider and switch between them by hand. AgentMux never rotates accounts.

In the tray, click a provider. Its page lists the saved logins with what is left of their plans. **Add login** saves one and opens a browser if needed, **Use** switches to it, and **Remove** deletes one that is not in use. The same from the CLI:

```powershell
agentmux accounts saved claude
agentmux accounts enroll claude
agentmux accounts switch claude claude-1
agentmux accounts remove claude claude-2 "inactive@example.com"
agentmux usage --all
```

![Claude Code page of the tray window with sample logins](docs/images/tray-accounts.png)

Removal needs the exact ID and email, and the login must not be the selected one.

| Provider | Logins | Switching and history |
| --- | --- | --- |
| Codex | The Codex app login (`default`, never changed or removed) plus extra logins, each signed in once with Codex's own browser sign-in | Switch at any time: AgentMux's Codex workers use the new login from their next turn and continue their threads. The list shows every login's current usage. The Codex app and the terminal `codex` keep their own login |
| Claude Code | The Claude Code login (`default`, never changed or removed) plus extra logins, each signed in once with Claude Code's own browser sign-in | Switch at any time: AgentMux's Claude workers use the new login from their next turn and continue their conversations. The list shows every login's current usage and sign-in expiry. The terminal `claude` keeps its own login |
| AGY | The Windows sign-in (never removed) plus any number of logins added in AgentMux | Switch between turns. Only AgentMux uses the selection; conversations continue |

Every extra login is the agent's own sign-in, in a folder of its own that shares your conversations and setup. The agent keeps and renews it there, and AgentMux never reads a token: Codex in `~/.agentmux/codex-logins` (encrypted), Claude Code in `~/.agentmux/claude-logins` and AGY in `~/.agentmux/agy-logins`. AGY runs in that folder as your Windows user folder, with your conversations and AGY setup linked in. Programs that an AGY job on such a login starts see that folder as the user folder, except Git (`HOME`).

**Isolated accounts are different.** `accounts add`, `login` and `use` create a separate Codex or Claude Code profile with its own settings and history. `accounts use` only chooses the profile for new workers; existing workers keep theirs.

`agentmux usage --all` shows the quota of every supported account; a value the provider does not report stays unknown. See the [account guide](docs/design/account-profiles.md).

## How it works

```text
   Codex / Claude Code / Antigravity      <- host: the app you already use
                   |
                   |  MCP, 13 tools
                   v
               agentmux
                   |
       local broker + state (~/.agentmux)
        /          |             \
     Codex     Claude Code    Antigravity  <- workers, each in its native session
```

- The MCP server starts with your host. A small local broker owns the jobs, so work continues if the host closes, and it exits when idle.
- Hosts get 13 small tools, about 2k tokens of definitions; replies are compact JSON.
- A follow-up to a worker continues the same native conversation.
- By default, workers only see `message_send` and `inbox`. With `agentmux agents worker-spawn on`, they can start their own workers up to 2 levels deep, never with more access than their parent.
- Jobs, messages and results live in local files under `~/.agentmux`. AgentMux stores no credentials itself; [extra logins](#accounts-and-usage) are kept by the agents.

## Access and safety

| `access` | What the worker may do |
| --- | --- |
| `read-only` | Read and search the workspace, and call AgentMux (Claude and Antigravity cannot run commands, so no `git`) |
| `workspace-write` (default) | Also edit inside its workspace; commands follow each provider's own rules |
| `full` | Everything, without prompts |

A read-only Claude worker can read and search files but cannot run commands (so no `git`). Claude workers follow your own Claude permission allow rules. Windows has no OS sandbox for Claude or Codex workers.

**Workers never wait for an approval.** Each provider runs in its own no-prompt mode for the level. If it asks anyway, AgentMux answers at once by the rules above: below `full`, anything outside the workspace, a sandbox escape and other MCP servers' tools are refused, and the refusal shows up in the job's warnings. Nobody is interrupted to approve a worker.

Writable workers that run in parallel are isolated in Git worktrees; the host reviews each diff and applies it explicitly. Access levels are a coordination boundary, not an OS sandbox. Details in [docs/access.md](docs/access.md).

## Windows tray

`agentmux tray install` adds the AgentMux icon. Left-click for remaining quota, alerts and running jobs. Click an agent to open the AgentMux window: **Agents** has its usage, defaults and [logins](#accounts-and-usage) on one page, and **Jobs** lists recent jobs with their results. Right-click for quick actions. See [docs/operations.md](docs/operations.md#windows-tray).

When a newer AgentMux is published, the menu shows **Update to x.y.z**: after you confirm, a console window runs `agentmux update --yes`, and its setup restarts the tray.

## Troubleshooting

- **A host doesn't show the AgentMux tools.** Fully quit it (the process, not only the window) and reopen it, then run `agentmux status`: it lists what is installed and the hosts still to restart. `agentmux doctor` also checks the provider CLIs and broker state.
- **An older broker is still running after an upgrade.** Run `agentmux setup` again: it stops an idle broker of an older AgentMux, never a busy one.
- **Codex worker results.** Call `wait(job_ids)` with unfinished jobs. Answer questions returned in `messages`, then continue waiting.
- **A session you opened gets no messages.** Check `receiver` in `list`. If it says `inbox`, start the `wait_command` again (Claude Code, AGY) or call `inbox`.
- **A worker is stuck.** `agentmux cancel <id>` stops its current turn; the worker stays, so you can send it a follow-up.
- **Setup says "login needed".** Setup still configures that provider, but its workers need you to sign in with the provider's own CLI.

## What AgentMux is not

- Not a separate multi-agent UI: the host you already use stays in control.
- Not an automatic merger: isolated changes reach your workspace only when the host applies them.
- Not a workflow DSL: nested workers, `send` and messages cover it.

## Documentation

- [Install](docs/install.md): setup paths, native plugins, approving the background wait, local checkout
- [Reference](docs/reference.md): tools, result delivery, models, messaging, CLI, environment variables
- [Access and safety](docs/access.md): access modes per provider, worker permissions, worktrees
- [Operations](docs/operations.md): doctor, recovery, limits, upgrades, tray, live validation
- [Accounts](docs/design/account-profiles.md): saved logins, switching limits, isolated profiles
- [Changelog](CHANGELOG.md)

AgentMux is early alpha; command surfaces may still change.

## Development

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux && npm install
npm run check
```

Branch, test and release rules are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## License

Apache-2.0
