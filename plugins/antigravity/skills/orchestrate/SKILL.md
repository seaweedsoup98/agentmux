---
name: orchestrate
description: Use only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY / Antigravity) as a worker, reviewer, or subagent. Do not use it just because parallel work might help.
---

# agentmux orchestration

Use AgentMux only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY) as a worker, reviewer, or subagent; when they do, use AgentMux rather than a built-in subagent or a shell command. Do not use AgentMux just because parallel work might help. You stay in charge and summarize the outcome.

- `spawn(provider, prompt)` starts the worker and returns at once; the result comes to you, so do not poll. Use `spawn_many` for parallel workers and `send(agent_id, prompt)` for follow-ups in the same worker session. The reply's `continuation` says how the result arrives:
  - `"background"`: run its `wait_command` as a background shell command (Claude Code: Bash with `run_in_background`; AGY: `run_command` that goes async), then keep working or end your turn. You are woken with the results when it exits. For `spawn_many`, pass `wake: "each"` to be woken as each job ends; the output then gives the command for the rest.
  - `"wait"` (Codex): call `wait(job_ids)` for unfinished jobs. It returns worker questions in `messages` and results in `jobs`. Answer questions and continue waiting until all jobs finish. This is the only receive path for delegated work on Codex.
- Pass `cwd`: the absolute path of the project folder the worker should work in.
- Use `access: "read-only"` for reviews and analysis, and the default for requested edits. Include the diff or exact file paths in a review request for a read-only worker, because read-only workers cannot run git. Omit `model` unless the user names one. On `status: needs_input` nothing started: ask the user to choose, then retry.
- Report what the worker actually concluded or changed, not just the status. On `blocked` or `failed`, show the error and its `action`; use `recover` only after checking what the job already did.
- Workers never wait for your approval: each runs within its access level, and what that level does not cover is refused and listed in the job's warnings. Give a worker more access (a new spawn) only when the user's request needs it.
- Workers report to `"parent"` with `message_send`. Answer a worker with `message_send` and `wake=true` to reach the active job or resume the same session. Check the recipient before resending a message with `delivery="unknown"`. Use `workspace` to review and apply a worker's isolated worktree.
- When the user asks independent hosts to collaborate, call `session_register`. Run any returned `wait_command` in the background and rearm it after each notification while collaborating. Check `list` for the host's `receiver`. A host showing `inbox` needs a receiver or an explicit inbox read.
