---
name: orchestrate
description: Use only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY / Antigravity) as a worker, reviewer, or subagent. Do not use it just because parallel work might help.
---

# agentmux orchestration

Use AgentMux only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY) as a worker, reviewer, or subagent; when they do, use AgentMux rather than a built-in subagent or a shell command. Do not use AgentMux just because parallel work might help. You stay in charge and summarize the outcome.

- `spawn(provider, prompt)` starts the worker and returns at once; the result comes to you, so do not poll. Use `spawn_many` for parallel workers and `send(agent_id, prompt)` for follow-ups in the same worker session. The reply's `continuation` says how the result arrives:
  - `"background"`: run its `wait_command` as a background shell command (Claude Code: Bash with `run_in_background`; AGY: `run_command` that goes async), then keep working or end your turn. You are woken with the results when it exits. For `spawn_many`, pass `wake: "each"` to be woken as each job ends; the output then gives the command for the rest.
  - `"queue"` (Codex): the result arrives as a new message in this conversation when the job ends; keep working or end your turn.
  - `"push"` (Claude Code with the AgentMux channel): tell the user what was dispatched and end your turn; the result arrives as a channel event.
  - `"wait"`: the reply already waited up to 45 seconds; if the status is still `running`, call `wait(job_ids)` until it finishes.
- Pass `cwd`: the absolute path of the project folder the worker should work in.
- Use `access: "read-only"` for reviews and analysis, and the default for requested edits. Include the diff or exact file paths in a review request for a read-only worker, because read-only workers cannot run git. Omit `model` unless the user names one. On `status: needs_input` nothing started: ask the user to choose, then retry.
- Report what the worker actually concluded or changed, not just the status. On `blocked` or `failed`, show the error and its `action`; use `recover` only after checking what the job already did.
- Workers never wait for your approval: each runs within its access level, and what that level does not cover is refused and listed in the job's warnings. Give a worker more access (a new spawn) only when the user's request needs it.
- Workers report back with `message_send` to `"parent"`; read with `inbox`. A reply, a wake or `wait` may carry a worker's own message (a question or a request): answer it with `message_send` to that worker. Use `workspace` to review and apply a worker's isolated worktree.
