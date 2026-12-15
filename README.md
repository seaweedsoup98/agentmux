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

`agentmux status` shows what is installed, the broker and the hosts still to restart. Setup does not install provider CLIs, log in, change billing, or store credentials. Workers reuse the sign-ins your CLIs already have.

To uninstall, run `agentmux uninstall` first, then `npm uninstall -g '@jiho.ko/agentmux'` ([details](docs/install.md#uninstall)).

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

Handing off returns at once and the result comes back to the host by itself, so the host never polls. The job keeps running if the host closes; ask for it later by job ID.

## Hosts and workers

|  | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| Native session it keeps | `thread_id` | `session_id` | `conversation_id` |
| As your host, results arrive as | worker questions and results through `wait(job_ids)` | a background `agentmux wait` command | a background `agentmux wait` command |

Other MCP clients and `codex exec` get the job at once and call `wait` for the result. To approve the background wait once in Claude Code, add the allow rule `Bash(agentmux wait:*)`: the command starts with `agentmux wait` when the `agentmux` on your PATH is the same install as the MCP server. Workers cannot spawn workers by default; opt in with `agentmux agents worker-spawn on`.

**Models.** Name them informally: "opus", "codex 6 luna high", "gemini 4 neon". Setup registers each provider with a default model and a thought level that model offers; Codex and Antigravity then run over their native protocols (app-server, ACP) with one process kept alive across turns. With explicit Orchestrator roles, AGY runs in local print mode and resumes the conversation each turn. Change defaults from the CLI or the Windows tray.

```bash
agentmux agents set-default codex --model "6 luna" --effort medium
```

An unknown or ambiguous model name, or a level the model does not offer, is asked back before anything starts. Claude Code, and providers you do not register, run through their headless CLIs and resume the native session each turn. `agentmux agents check` shows whether every provider is ready. See [docs/reference.md](docs/reference.md#agents-and-models).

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
- Twelve small tools, about 2k tokens of definitions; replies are compact JSON.
- A follow-up to a worker continues the same native conversation.
- By default, workers only see `message_send` and `inbox`. With `agentmux agents worker-spawn on`, they can start their own workers up to 2 levels deep, never with more access than their parent.
- Jobs, messages and results live in a local state file. AgentMux stores no provider credentials.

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

`agentmux tray install` adds the AgentMux icon. Left-click for remaining quota, alerts and active sessions. Select an agent to register it or change its defaults. Right-click for quick actions. See [docs/operations.md](docs/operations.md#windows-tray).

When a newer AgentMux is published, the menu shows **Update to x.y.z**: after you confirm, a console window runs `agentmux update --yes`, and its setup restarts the tray.

## Troubleshooting

- **A host doesn't show the AgentMux tools.** Fully quit it (the process, not only the window) and reopen it, then run `agentmux status`: it lists what is installed and the hosts still to restart. `agentmux doctor` also checks the provider CLIs and broker state.
- **An older broker is still running after an upgrade.** Run `agentmux setup` again: it stops an idle broker of an older AgentMux, never a busy one.
- **Codex worker results.** Call `wait(job_ids)` with unfinished jobs. Answer questions returned in `messages`, then continue waiting. Worker replies stay out of the Codex input queue.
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
