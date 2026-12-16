# Access and safety

[README](../README.md) · [Install](install.md) · [Reference](reference.md) · **Access and safety** · [Operations](operations.md)

## Access modes

`spawn` accepts a provider-neutral `access` mode. Without one, a worker gets `workspace-write`, or `read-only` when its parent is read-only; ask for `read-only` for reviews and analysis. Adapters map each mode to the nearest native behavior:

| AgentMux | Codex | Claude Code | Antigravity |
| --- | --- | --- | --- |
| `read-only` | `read-only` sandbox, approvals off | `dontAsk` with only Read, Glob, Grep and AgentMux tools (`plan` when workers load your own MCP servers) | `default` mode + sandbox + read-only tool profile |
| `workspace-write` | `workspace-write` sandbox, approvals off | `acceptEdits`, AgentMux tools pre-allowed | `accept-edits` + terminal sandbox |
| `full` | `danger-full-access`, approvals off | skip permission prompts | `accept-edits` + skip permission prompts |

Codex workers run with approval policy `never`: an action the sandbox blocks comes back to Codex as an error and the turn goes on. AgentMux's MCP tools are pre-approved for them. Claude `-p` cannot ask, so it refuses tools it was not given; at `workspace-write` it runs only the commands your own Claude settings already allow, and these are not sandboxed on Windows. Claude Code and Codex registered with the ACP transport run in a fixed mode per level (Claude Code ACP: `plan`, `acceptEdits`, `bypassPermissions`; Codex ACP: `read-only`, `workspace-write`, `agent-full-access`); a job fails before its prompt when the agent does not offer that mode.

For Antigravity, `read-only` uses the bundled `agentmux-readonly` custom agent in AGY's `default` mode (its `plan` mode writes a plan file and waits for approval). Its native tool allowlist is `read_file` only and excludes `run_command` and native file-writing tools. The current AGY CLI has no separate listing or search tool (it lists and searches through `run_command`), so a read-only AGY worker reads the paths it is given and the files that name others. It inherits AGY's MCP servers so it can call AgentMux; a call to another server is refused.

These mappings are intentionally conservative and are not identical security models.

## Worker permissions

Workers never wait for an approval. Each provider is launched in its own mode for the worker's access level, so it does not ask. When a provider asks anyway, AgentMux answers at once from the access level, and nobody else is asked:

- Reads, searches and AgentMux's own tools are allowed.
- At `workspace-write`, edits inside the workspace are allowed, and so are AGY commands, which run in AGY's sandbox.
- Below `full`, anything outside the workspace (also through a link whose target does not exist yet), a sandbox escape, a mode switch and other MCP servers' tools are refused. `full` allows everything.

A refused action is listed in the job's warnings, which `wait`, `spawn` and `send` replies and the result receipt show. AGY ends its turn when an action is refused, so its answer may be missing; send a follow-up, or spawn it again with more access if the user's request needs it. A child never runs with more access than its parent.

The design and its live results are in [design/worker-policy.md](design/worker-policy.md).

## Worker MCP servers

Claude Code and Codex (app-server transport) workers start with only the AgentMux MCP server, not every MCP server in your settings. A large personal MCP setup can add well over 100k tokens of tool definitions to every worker turn.

- Claude workers use `--strict-mcp-config`.
- Codex workers start their thread with your MCP servers, plugins and ChatGPT apps turned off and AgentMux pointed at the running version. Your `config.toml` is not changed; other settings such as the service tier are kept. A Codex worker's first turn waits up to 15 seconds for its AgentMux server to start, because Codex fixes a turn's tools when the turn starts.
- Codex registered with another transport keeps your servers.
- Claude Code or Codex registered with the ACP transport receive the AgentMux server in their session, so they can call `message_send` and `spawn` too. AGY's own config already registers AgentMux.

If your workers need your own servers, run `agentmux agents worker-mcp claude user` or `agentmux agents worker-mcp codex user`; `... agentmux` restores the default. The setting is stored in `~/.agentmux/settings.json`, separate from the agent registry.

## Workspace isolation

Each spawned agent accepts `workspace: shared | worktree | auto`.

- `shared` uses the requested working directory directly. From a host, `cwd` is required and must be absolute; a worker's child defaults to its parent's folder.
- `worktree` creates a detached Git worktree under `~/.agentmux/worktrees/<agent-id>`.
- `auto` is the default. Read-only agents share the workspace. A single writable agent normally shares it; writable agents that work in the same Git repository (decided by the repository root, not by the `cwd` string) conflict: those in one `spawn_many` batch are isolated before they start, and a later one is isolated when another shared writer is active (a stopped worker is not). Outside Git a second conflicting writer, in the same folder or one inside or around it, is refused: use read-only access, another folder or a Git repository.

Worktrees are created from Git `HEAD`, and the exact base commit is recorded on the agent session. To avoid silently dropping local edits, worktree creation refuses a dirty repository; commit or stash first, or explicitly choose `shared`.

The host inspects and integrates isolated writable work explicitly:

```text
workspace(action="status", agent_id="<agent>")
workspace(action="diff", agent_id="<agent>")
workspace(action="apply", agent_id="<agent>")
kill(agent_id="<agent>")
workspace(action="cleanup", agent_id="<agent>", force=true)
```

`diff` builds one base-relative patch using a temporary Git index, so committed, staged, unstaged, deleted and untracked files are represented without modifying the agent's real index. `apply` is external-control-tower only, refuses a dirty base repository, runs `git apply --check`, and never performs an automatic merge. Cleanup requires the session to be stopped; dirty isolated worktrees require an explicit `force=true`.

This keeps parallel writers reproducible while leaving integration authority with the interactive host.

## Team scope

Managed agents are team-scoped: they can inspect and send work within their team, read only their own inbox, and stop only themselves or their descendants. An external Codex, Claude Code or Antigravity UI has no inherited agent ID and remains the unrestricted host. Managed children inherit cwd and an access ceiling, and the resolved requested cwd must remain within the parent's authorized workspace.

This is a coordination boundary, not an OS-level security sandbox.

## What AgentMux does not touch

AgentMux invokes the installed provider CLIs and reuses their authentication. It does not install missing CLIs, sign in unless you ask it to [add a login](design/account-profiles.md), read OAuth secrets, change subscription plans, switch to paid APIs or store provider credentials. The broker inherits the environment of the host process that starts it, minus that host session's own variables, so API keys, proxy and certificate settings reach the provider CLIs as they would from your shell; AgentMux itself does not read or store them. On Windows, AgentMux-owned provider, probe and git subprocesses request hidden windows; native login and approval UI remain under provider control.
