---
name: orchestrate
description: Use when the user asks to spawn, delegate to, discuss with, or get independent review from Codex, Claude Code, AGY (Antigravity), or another coding agent, including requests that omit the AgentMux name.
---

# agentmux orchestration

Use AgentMux MCP for explicitly named coding-agent subagents, including same-provider requests, unless the user explicitly asks for the host's own built-in subagent. Do not substitute an ordinary built-in agent or launch an improvised shell process. Keep the current agent in charge of decisions and synthesis.

- Ordinary tasks: call `spawn` (one) or `spawn_many` (independent parallel work), then `wait` on the returned job IDs. A batch creates its team automatically; no team setup or separate result call is required.
- Specify `read-only` for review/research, `workspace-write` only for requested edits. Keep `workspace=auto`. Managed workers inherit the parent's cwd, team, and access ceiling.
- Follow up with `send` to a managed child/session; use `message_send` for attributed peer communication. `wake=true` queues a next turn; `wake=false` is a mailbox message. Acknowledge received messages via `inbox(mark_read=true)` or `message_ack`. Do not process a queued wake twice.
- Use `delegate` only when explicit ownership is needed; complete it with `delegation_complete`. A busy parent's reply should use `wake=false`, not a blocking wake. Never wait on self or ancestors; avoid automatic wake loops and bound discussion rounds.
- A `wait` timeout only limits the wait call; it does not end execution. Keep waiting when needed, or use `kill` to stop a session and its pending turns. Never automatically replay unknown executions.
- `providers` reports the actual execution owner's availability, auth and cooldowns. Keep a named provider strict; never silently switch account/billing or install/login. Use `providers(usage=true)` only when quota data matters. Unknown is not exhausted.
- On `blocked` or `failed`, inspect the structured failure and checkpoint. `recover` retry is only for confirmed pre-launch failures; resume/handoff require reviewed remaining work and effects_checked after launch. Unknown executions require external confirmation; never repeat completed actions. For AGY model names, consult `models` when ambiguous.
- Use status/list, events, and worktree inspection only as needed. Review isolated changes before workspace_apply. Do not create a separate orchestration workflow or dashboard.
