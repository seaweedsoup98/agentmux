---
name: orchestrate
description: Delegate to any installed coding agent from the current native control tower.
---

# agentmux orchestration

Use only when delegation adds value. Keep the current agent in charge of decisions and synthesis.

- Ordinary tasks: call `spawn` (one) or `spawn_many` (independent parallel work), then `wait` on the returned job IDs. A batch creates its team automatically; no team setup or separate result call is required.
- Specify `read-only` for review/research, `workspace-write` only for requested edits. Keep `workspace=auto`. Managed workers inherit the parent's cwd, team, and access ceiling.
- Follow up with `send` to a managed child/session; use `message_send` for attributed peer communication. `wake=true` queues a next turn; `wake=false` is a mailbox message. Acknowledge received messages via `inbox(mark_read=true)` or `message_ack`. Do not process a queued wake twice.
- Use `delegate` only when explicit ownership is needed; complete it with `delegation_complete`. A busy parent's reply should use `wake=false`, not a blocking wake. Never wait on self or ancestors; avoid automatic wake loops and bound discussion rounds.
- A `wait` timeout only limits the wait call; it does not end execution. Keep waiting when needed, or use `kill` to stop a session and its pending turns. Never automatically replay unknown executions.
- Check `doctor`/`providers` when availability is uncertain. For AGY model names, pass model through or consult `models` when ambiguous.
- Use status/list, events, and worktree inspection only as needed. Review isolated changes before workspace_apply. Do not create a separate orchestration workflow or dashboard.
