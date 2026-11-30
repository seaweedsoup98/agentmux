---
name: orchestrate
description: Use when the user asks to spawn, delegate to, discuss with, or get independent review from Codex, Claude Code, AGY (Antigravity), or another coding agent, including requests that omit the AgentMux name.
---

# agentmux orchestration

Use AgentMux MCP for explicitly named coding-agent subagents, including same-provider requests, unless the user explicitly asks for the host's own built-in subagent. Do not substitute an ordinary built-in agent or launch an improvised shell process. Keep the current agent in charge of decisions and synthesis.

- Ordinary tasks: call `spawn` (one) or `spawn_many` (independent parallel work), then `wait` on the returned job IDs. A batch creates its team automatically; no team setup or separate result call is required.
- Specify `read-only` for review/research, `workspace-write` only for requested edits. Keep `workspace=auto`. Managed workers inherit the parent's cwd, team, and access ceiling.
- Follow up with `send` to a managed worker; use `message_send` for attributed messages. For a user-requested connection between manually opened native hosts, register this connection with `session_register(name,provider)` and use `list` and `message_send` to a unique registered name/ID. Use `inbox(wait_ms=30000)` for bounded waiting and acknowledge received messages. `wake=true` only schedules a managed worker; do not claim to wake an independent native UI. Do not process a queued wake twice.
- Use `delegate` only when explicit ownership is needed; complete it with `delegation_complete`. A busy parent's reply should use `wake=false`, not a blocking wake. Never wait on self or ancestors; avoid automatic wake loops and bound discussion rounds.
- Immediately send a user-visible update after `spawn` with the worker, provider and agent/job ID, before calling `wait`. Pass the returned IDs in `job_ids` (an array) and set `timeout_ms=5000`. On timeout, relay newly observed tool activity or partial public output in a user-visible update, then wait again unless the user asked to detach. Report the terminal state, native session ID and actual outcome. A completed provider turn can still report that the requested work could not be performed. The runtime creates one terminal job-result receipt. Read and acknowledge it as information, and check the inbox on the next turn for detached work. Use the native host for ordinary operations. A wait timeout leaves the job active. Use `kill` to stop the session and pending turns, and inspect uncertain executions before recovery.
- `providers` reports the actual execution owner's availability, auth and cooldowns. Keep a named provider strict; never silently switch account/billing or install/login. Use `providers(usage=true)` only when quota data matters. Unknown is not exhausted.
- On `blocked` or `failed`, inspect the structured failure and checkpoint. `recover` retry is only for confirmed pre-launch failures; resume/handoff require reviewed remaining work and effects_checked after launch. Unknown executions require external confirmation; never repeat completed actions. For AGY model names, consult `models` when ambiguous.
- Use status/list, events, and worktree inspection only as needed. Review isolated changes before workspace_apply. Do not create a separate orchestration workflow or dashboard.
