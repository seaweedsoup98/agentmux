---
name: orchestrate
description: Use when the user asks to spawn, delegate to, discuss with, or get independent review from Codex, Claude Code, AGY (Antigravity), or another coding agent, including requests that omit the AgentMux name.
---

# agentmux orchestration

When the user names another coding agent, use AgentMux; do not use a built-in subagent or a shell command. You stay in charge and summarize the outcome.

- `spawn(provider, prompt)` starts the worker and returns its result when it finishes within 45 seconds. If the status is still `running`, call `wait(job_ids)` until it finishes. Use `spawn_many` for parallel workers and `send(agent_id, prompt)` for follow-ups in the same worker session.
- Use `access: "read-only"` for reviews and analysis, and the default for requested edits. Omit `model` unless the user names one. On `status: needs_input` nothing started: ask the user to choose, then retry.
- Report what the worker actually concluded or changed, not just the status. On `blocked` or `failed`, show the error and its `action`; use `recover` only after checking what the job already did.
- If a reply lists `permissions`, answer each with `permission_respond`: allow only what the user's request covers, never beyond your own access. When the user asked the worker to make changes, approve with `remember: true` so it is not stopped again for the same kind of action.
- With `continuation: "push"`, tell the user what was dispatched and end your turn; the result arrives as a channel event (if it never does, call `wait` with the job id).
- Workers report back with `message_send` to `"parent"`; read with `inbox`. Use `workspace` to review and apply a worker's isolated worktree.
