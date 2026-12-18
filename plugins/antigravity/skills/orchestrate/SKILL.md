---
name: orchestrate
description: Use only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY / Antigravity) as a worker, reviewer, or subagent. Do not use it just because parallel work might help.
---

# agentmux orchestration

Use AgentMux only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY) as a worker, reviewer, or subagent; then use AgentMux, not a built-in subagent or a shell command. You stay in charge and summarize the outcome.

- `spawn(provider, cwd, prompt)` starts a worker and returns at once; `cwd` is the absolute project folder. Use `spawn_many` for parallel workers and `send(agent_id, prompt)` for a follow-up in the same worker session. A worker sees none of this conversation: say in the prompt what it needs.
- Run the reply's `wait_command` with `run_command` so that it goes async, then keep working or end your turn; you are woken with the results when it exits, so do not poll. With `spawn_many`, `wake: "each"` wakes you as each job ends and gives the command for the rest. If a reply's `continuation` is `"wait"` instead, call `wait(job_ids)` with the unfinished ids until all finish.
- Use `access: "read-only"` for reviews and analysis, and put the diff or exact file paths in the prompt: read-only workers cannot run git. Omit `model` unless the user names one. A `needs_input` reply started nothing and says what to ask the user.
- Report what the worker actually found or changed. On `blocked` or `failed`, show the error and its `action`; use `recover` only after checking what the job already did. A worker runs within its access level and never waits for approval; what the level does not cover is refused and listed in its warnings.
- A worker's final answer is its result. It writes to you with `message_send` only to ask something: answer with `message_send` and `wake=true`. Use `workspace` to review and apply a worker's isolated worktree.
- When the user asks independent hosts to collaborate, call `session_register` and follow its reply.
