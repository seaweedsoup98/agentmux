# Worker permissions: the simple design

Status: approved 2026-12-08 and implemented on `fix/worker-permissions`. Replaces draft 3 of this file, which tried to contain hostile
workers and repositories and was more than the problem needs. Reviewed by AGY against the code; its
findings are folded in.

## 1. The problem

A worker sometimes stops mid-turn to ask "may I do this?". Below full access AgentMux settles some
of these itself, but sends the rest to the parent agent and waits up to 10 minutes:

- AGY: reads, commands and edits inside the worker's level. We measured 27-48 s for plain reads and
  340 s for one command. When AGY is told no, it ends its whole turn with no answer.
- Codex at workspace-write: file edits. (Commands outside its sandbox are already refused at once.)
- Claude: never, because `claude -p` cannot ask.

The parent is usually busy waiting on that same worker, so the worker stalls.

A second cause: AgentMux picks a provider's mode by guessing from mode names. On `main`, read-only AGY
lands in `plan`, a workflow that writes a plan file and then waits for approval.

## 2. What other tools do

Checked in their source code (December 2026):

| Tool | How it handles permissions | Who answers a worker's question | Default |
|---|---|---|---|
| [Orca](https://github.com/stablyai/orca) | A few modes, passed to each CLI as that CLI's own flags | A person. An agent may only deny; letting a coordinator agent allow is a setting, off by default (`worker-approval-access.ts`) | Full access |
| [T3 Code](https://github.com/pingdotgg/t3code) | Four modes mapped to each CLI's own settings; a delegated child never runs above its parent (`delegatedTaskModes.ts`) | A person; the agent-facing tool cannot approve a permission request. For ACP agents T3 answers from the mode: reads always allowed, edits inside the folder allowed in edit modes (`clientPolicy.ts`) | Full access |
| [PAL clink](https://github.com/BeehiveInnovations/pal-mcp-server) (an agent calling other CLIs, the closest to AgentMux) | None: Codex `--dangerously-bypass-approvals-and-sandbox`, Gemini `--yolo`, Claude `--permission-mode acceptEdits` | Nobody; the CLIs never ask | Effectively full |
| [herdr](https://github.com/ogulcancelik/herdr) | None (a terminal multiplexer) | A person; a waiting pane is marked "blocked" | - |

None of them builds its own permission engine, and none lets an agent approve another agent's
request by default.

## 3. Design

1. **Levels stay as they are:** `read-only`, `workspace-write`, `full`. A child never runs above its
   parent (already enforced).
2. **Launch each provider so that it does not ask.** One fixed table, no guessing (section 4).
3. **If a provider still asks, AgentMux answers at once from the level.** It never asks the parent
   and never waits (section 5).
4. **Remove the parent-approval path** (section 6).

## 4. Launch table

| Level | Codex (app-server) | Claude (CLI, the default) | AGY (ACP; the CLI fallback alike) |
|---|---|---|---|
| read-only | sandbox `read-only`, approval `never` | unchanged: `dontAsk` with Read, Glob, Grep and AgentMux tools (`plan` when the user's own MCP servers are loaded) | `--sandbox --agent agentmux-readonly`, mode `default` |
| workspace-write | sandbox `workspace-write`, approval `never` | unchanged: `acceptEdits` and AgentMux tools | `--sandbox`, mode `accept-edits` |
| full | sandbox `danger-full-access`, approval `never` | unchanged: `--dangerously-skip-permissions` | `--dangerously-skip-permissions` |

- Codex: today only `full` uses `never`. With `never` at every level, a blocked action comes back to
  Codex as an error and the turn goes on. Under `never` an MCP tool that needs approval is refused,
  so wherever the AgentMux server is in the worker's config (AgentMux's own or the user's), the
  thread also gets `mcp_servers.agentmux.default_tools_approval_mode = "approve"`. The `codex exec`
  fallback is unchanged: exec already runs without approvals.
- Claude already never asks: `claude -p` refuses tools it was not given and the turn goes on. At
  workspace-write it runs only commands the user's own Claude settings already allow; Claude has no
  working sandbox on Windows, so those commands are not contained. A parent that needs commands run
  asks for `full`.
- AGY read-only stays in `default` mode, never `plan` (the CLI fallback drops `--mode=plan` too).
  The `agentmux-readonly` profile gives it only `read_file` and no shell, so it has little to ask
  about besides some reads and AgentMux's own MCP tools.
- Optional ACP registrations: a fixed mode per level by exact name (`claude-agent-acp`: `plan`,
  `acceptEdits`, `bypassPermissions`; `codex-acp`: `read-only`, `workspace-write`,
  `agent-full-access`). If the agent does not offer the mode or refuses it, the job fails before its
  prompt instead of running at an unknown level.

## 5. Answer rule (only when a provider still asks)

Checked in this order; the first match decides.

1. `full` → allow.
2. A sandbox escape (`BypassSandbox`, a Codex escalation), a mode switch, or a path outside the
   workspace (resolved through links) → deny.
3. A read or search (`read`, `search`, `think`, `fetch`) → allow.
4. A tool of the AgentMux MCP server, recognized by the exact server name in the request → allow.
   The server enforces the worker's level itself.
5. `workspace-write`, and an edit, delete or move whose paths are all known and inside the
   workspace → allow.
6. `workspace-write`, a command, and an agent that runs commands in its sandbox (AGY with
   `--sandbox`) → allow.
7. Anything else (another MCP server, an unknown kind, edits with unknown paths) → deny.

Allowing picks a one-time option. Below `full`, AgentMux never picks an "always allow" option,
which would make the provider stop asking; with no one-time option, it denies.

A denial reaches the worker as the provider's own rejection. Codex and Claude carry on. AGY ends its
turn; the job's warnings then name the denied action, so the parent sees why there is no answer and
can send a follow-up. The launch table keeps this rare; the read-only profile still loads the user's
own AGY MCP servers (`inheritMcp: true`), so an AGY that calls one of them is the likely case.

## 6. What changes in the code

Removed:
- The `permission_respond` tool; permission requests in `wait`, `inbox`, the wait CLI and host push;
  the `permission_request` message kind and the wake turns it starts; `permissionList` and the
  answer checks in the manager; the tray's "awaiting permission" state.
- Pending-permission state: `permissions`, `pendingPermissionId`, remembered approvals
  (`approvedKinds`), the 10-minute timeout, their pruning. Old state files drop these fields and
  unanswered `permission_request` messages on load.
- Mode guessing (`modeForAccess`).
- The permission lines in the MCP server instructions, the orchestrate skills, the READMEs (tool
  count), `docs/VALIDATION.md`.

Simplified:
- The permission callback becomes a plain function of (level, workspace, request), with no waiting,
  polling or abort race.
- Codex's approval handlers shrink to "decline": under `never` Codex should not send any.

Kept: mode parsing from the catalog (for the fixed table), the workspace path check, and the
`permission.resolved` event, which now records every automatic decision.

## 7. Not doing, and why

Draft 3 also proposed private provider config folders, policy hooks, refusing repository
customizations, a new broker identity and token scheme, and per-agent clones. These guard against a
hostile worker or repository. The findings behind them are real (AGY runs a repository's own
`.agents` hooks; a sandboxed Codex can read `.env` and the broker token file), but the same is true
when the user runs these CLIs by hand, no peer tool guards against it, and none of it causes the
stalls. They can be proposed separately if wanted.

The broker shutting down when the first host exits is a real bug unrelated to permissions; it gets
its own change.

## 8. Verification

- Tests: every step of the answer rule at every level; the launch table (args, AGY mode, Codex
  `approvalPolicy` and MCP approval config); a missing ACP mode failing the job before its prompt;
  old state files loading without the removed fields.
- Real runs, one each:
  - AGY read-only review: reads files and calls an AgentMux tool; no stall, full answer.
  - AGY workspace-write: edits a file and runs a command in the workspace.
  - Codex read-only: a write is refused and the turn continues; an AgentMux tool call works.
    One Codex turn.
- Results (2026-12-08, `src/e2e-permissions.ts`): AGY read-only answered in 21 s with one AgentMux
  tool call allowed; AGY workspace-write wrote the file and ran `git status` in 23 s; Codex refused
  the write, went on and called AgentMux in 17 s. No request reached a parent.
- Found on the way: the Codex run first had no AgentMux tools. Codex starts MCP servers after the
  thread opens and fixes the model's tools when a turn starts; AgentMux sent the prompt at once, so
  every Codex worker's first turn ran without AgentMux (also before this change). The turn on a newly
  opened thread now waits up to 15 s for Codex to report the AgentMux server ready or failed.
- Earlier probes already support each part: a rejected AGY prompt ends the turn; the read-only
  profile leaves AGY no write or shell tools and MCP prompts name their server; Codex app-server under
  `never` with a read-only sandbox refuses writes and keeps going; `claude -p` refuses unlisted tools
  and keeps going.

## 9. The earlier patch (6c2b2f1, branch `fix/agy-readonly-stalls`)

Not merged. Kept from it: read-only AGY stays in `default` mode, and the profile names AGY's
`read_file` tool. Dropped: the secret-file checks and the automatic "continue without it" retry.
The work goes on a new branch from `main`.
