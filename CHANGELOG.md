# Changelog

## Unreleased

## 0.12.0

- Workers are told, before their first task, that another agent reads their answer and gets it by itself. They mailed their result to the parent as well, which the host then read twice, and AGY workers wrote for their IDE: a quarter of what they returned was `file://` link targets. Workers now cite files as `path:line` and use `message_send` only to ask something. AGY shows workers no MCP server instructions, so this is said in the task itself; a continued session is not told again.
- The instructions every host reads are shorter (950 bytes, from 1,362) and fit the 1,000 bytes Codex keeps of a plugin's instructions: the end, on answering worker questions, was cut off there. Each agent's skill now describes only how results reach that agent.
- `spawn` and `spawn_many` list `cwd` as required for a host, as the server already demanded. A spawn without it was refused only after the call.
- The read-only AGY profile no longer promises list and search tools: AGY CLI 1.5 gives a worker `read_file` alone. It reads the paths it is given instead of guessing them.
- On Codex, `wait` blocks up to 2 minutes instead of 45 seconds, so a Codex session waiting for a worker takes far fewer turns. Each turn rereads the whole conversation. A 13-minute job took 18 `wait` calls and now takes 7, and the average job 3 instead of 7. Codex 0.141 and later lets an MCP tool call run 5 minutes, so nothing in your Codex config changes. Other clients and older Codex keep 45 seconds. A message you type during a `wait` reaches the model when the call returns, now within 2 minutes; Esc still stops at once.

## 0.11.0

- The tray shows when each limit resets, to the minute: "16:26" today, "Dec 24 16:26" on another day. The panel showed only the date for a later day. The Agents page now shows it for each login too, and showed none there before.
- The Agents page lists the logins as a table: each limit's name stands once above the logins, and each login has a cell per limit with what is left, its reset and a bar.

## 0.10.0

- The tray no longer announces failed jobs you have already seen. A job that failed in the last 24 hours is unread until the Jobs tab shows it; a blue dot marks it there, and **Mark all read** reads them all. Each job shows its status as a symbol (✓ done, ⓧ failed, ⊘ blocked) instead of a colored dot, so the two do not look alike. The panel's failure alert counts only the unread ones ("2 unread failed jobs"), its **View** opens the newest of them, and **×** reads them all. This is kept after the tray restarts, and the Jobs tab still lists every failure.
- The tray's panel has **Dismiss all** for its failure and update alerts, and an update alert has **×**. A dismissed update comes back only for a newer version; the agent's page and the tray menu still offer it. Alerts about something still to do, such as a sign-in, stay until it is done.
- The panel's **Update all** updates every agent it shows, one after another and without a window, then offers the AgentMux update, which asks first and runs in a console window because it restarts the tray. An agent's **Update** also runs without a window: its console window closed before you could read whether it worked. While an update runs, the tray's tooltip and buttons say so; a balloon says when it is done, and a message says why an agent was not updated.
- `agentmux agents update` takes several agents and updates them one at a time. New `agentmux tray read <job...>` and `agentmux tray dismiss <alert...>` do from the command line what the tray does.

## 0.9.0

- **Upgrading from 0.8.0:** sign in once more to the accounts you added in 0.8.0, with `agentmux accounts enroll codex <id>` and `agentmux accounts enroll claude`. Codex workers that ran under an added account cannot continue their conversation; start new ones. Logins you only have in the Codex app, Claude Code or AGY need nothing.
- The Windows tray no longer closes when the app it was started from updates. Setup, update and `agentmux tray start` run in the Claude or Codex desktop app or in Windows Terminal left the tray inside that app, and the app's next update closed it until the next sign-in. The tray now starts outside the app, as it does at sign-in.
- Logins work the same way for Codex, Claude Code and AGY. Add as many as you like with the agent's own browser sign-in; each has a folder of its own under `~/.agentmux` and shares your conversations and setup. Switch at any time, also while jobs run: workers use the new login from their next turn and continue the same conversation. The agents keep the sign-ins, and AgentMux stores no token. Your own logins in the Codex app, Claude Code and AGY stay as they are.
- Claude workers keep their conversation after an account switch on new Claude Code versions too. Since 2.1.341, Claude Code can stop before it continues a session that another account started.
- The tray has one window instead of two. **Agents** has an agent's state, usage, defaults and logins on one page; **Jobs** lists up to 100 jobs with their task or whole result and can cancel one. The left-click panel is smaller and shows each agent's login and running jobs.
- The tray's login list shows what is left of every login's plan. Every login of an agent shows the same limits. The tray remembers the account names, so they show at once, with a loading circle until their usage is read. A Claude login warns 7 days before its sign-in expires and offers **Sign in again**.
- The tray and `agentmux tray snapshot` show the usage of the login AgentMux's workers use, not always the agent's own.
- The share left that the tray shows for an agent counts only the usage pools its defaults for new jobs use. With Gemini defaults, an empty Claude/GPT pool no longer shows AGY at 0%.
- An AGY limit that is not used yet shows as 100% left. It was left out, because AGY reports no reset time for it.
- Claude plan usage shows percentages. AgentMux asks Claude Code for it, as `/usage` does, without a model turn. The statusline setup is offered only for a Claude Code too old to report usage.
- Work started from the Claude desktop app shares Claude's quota, cooldowns and resumable sessions with the rest of AgentMux.
- Jobs no longer fail with `EPERM: operation not permitted, rename '...state.json...'` on Windows while other AgentMux processes read that file. If another program keeps it open for 5 seconds, the error says so.
- A sign-in or account command that was stopped halfway no longer blocks the next one for two minutes.
- `agentmux tray snapshot` lists `jobs` and each provider's selected `login`; new `agentmux tray job <job>` returns one job with its whole result.

## 0.8.0

- Manage Codex, Claude Code and Antigravity logins from the Windows tray. Switch between turns and confirm removal of an inactive login. The Codex app and AGY Windows logins are protected.
- View active sessions, account status and agent defaults in the new tray dashboard. Choose a model and effort separately for the AGY Orchestrator planner and executor.
- Explicit Orchestrator roles use local stream-json and resume by conversation ID. Busy workers in this mode receive follow-ups on the next turn.
- Collect Codex worker questions and results through AgentMux wait without duplicate queued messages. Improve host wake-up, reconnect and delivery diagnostics.
- After updating, run `agentmux setup --refresh` and restart your agent hosts to load the new integration.

## 0.7.1

### Upgrading from 0.7.0
- 0.7.0 has no `agentmux update`, so update this once by hand: `npm install -g "@jiho.ko/agentmux@latest"`, then `agentmux setup`. Later versions come from the tray's Update item or `agentmux update`.

### Update from the CLI and the tray
- `agentmux update` installs the latest version from a global install (`npm install -g`), then runs the new version's `setup --refresh`. It asks first; without a terminal only `--yes` updates. From npx or a source checkout it says why not and exits 1.
- `agentmux update --check` shows the running and latest versions and how AgentMux was launched. npm's answer is kept in `~/.agentmux/update-check.json` for 6 hours; `--refresh` asks again.
- `agentmux setup --refresh` updates only what is installed and out of date, asks nothing and installs nothing new. The tray keeps its autostart setting, and agent registrations stay as they are.
- The tray snapshot has an `update` field, read from the cached check only. The tray shows **Update to x.y.z** above Refresh, with one balloon per new version; it confirms, then runs `agentmux update --yes` in a console window.

## 0.7.0

### Upgrading from 0.6
- Run `npm install -g "@jiho.ko/agentmux@latest"`, then `agentmux setup`. Setup updates what it installed, renames the 0.6 tray shortcut and autostart value, removes the channel setting from host configs and stops an idle 0.6 broker. Then fully quit and reopen Codex, Claude Code and Antigravity.
- The state file keeps format 5, so a 0.6 host that is still open keeps working; it sees the first 400 characters of finished jobs, whose full text is now in `~/.agentmux/jobs/`.
- Channel push is gone: `--claude-channel` only prints a warning.
- Workers no longer start their own workers by default. `agentmux agents worker-spawn on` turns it back on, up to depth 2.
- To remove AgentMux: `agentmux uninstall`, then `npm uninstall -g "@jiho.ko/agentmux"`.

### Codex outside a git repository
- A read-only Codex worker now runs in a folder that is not a git repository: it can change nothing there, so AgentMux passes Codex's `--skip-git-repo-check`. Before, Codex refused with "Not inside a trusted directory".
- A Codex worker that edits files still needs a git repository or a folder Codex trusts, because git is how you undo its edits. That refusal is now the error code `WORKSPACE_UNTRUSTED`, which says to run `git init` in the folder or trust it in Codex.

### Finished jobs no longer keep their whole output in the state file
- When a job ends, its long text (the answer, stderr, the error, the task kept for `recover`, and a canceled turn's partial answer) moves to `~/.agentmux/jobs/<job id>.json`. `state.json`, which every change rewrites, keeps the first 400 characters of each and their full lengths (`body.chars`). The file is written before the state, so a crash loses nothing.
- `wait`, `agentmux wait`, a result receipt (`inbox`, the Codex queue), `recover`, `cancel` and the note a turn after a canceled one gets read the whole text from the file. `list` and `status` show the first 400 characters. If the file is gone, readers get those 400 characters and a note that the rest is gone, never an error; `recover` then asks for the task as `prompt`.
- A job's file is deleted with the job. Files no job refers to (left by a crash, or by AgentMux 0.6, which removes old jobs without knowing their files) are deleted once they are a day old.
- Jobs stored whole by an earlier version are moved on the next change to the state. The format version stays 5, and AgentMux 0.6 reads the 400-character heads.

### `agentmux uninstall`
- New `agentmux uninstall` removes what setup installed: the AgentMux entry in each host's MCP config, the skills, the Antigravity worker profile, AgentMux's variables in Codex `env_vars`, the Claude Code statusline when AgentMux set it, the Windows tray (files, autostart value, Start menu shortcut) and the AgentMux 0.6 backup files next to your configs. The copies of your configs in `~/.agentmux/backups/` stay with the rest of `~/.agentmux`, so the files uninstall changes can be restored. Your own statusline, other MCP servers, other `env_vars`, Run values and shortcuts stay.
- An enabled native AgentMux plugin is removed with the host's own command (Claude Code, Antigravity); for Codex the command says what to remove. An idle broker is stopped; a busy one keeps running and its jobs are listed. Worktrees that workers made in your repositories are removed when no work is left in them; the others are kept and listed with the worker and what is left.
- It shows the plan and asks once. `--yes` skips the question, `--dry-run` only shows the plan, and without a terminal nothing changes unless you pass `--yes`. `--purge` also deletes `~/.agentmux` once the broker is stopped (add `--force` when worktrees with work are kept there). `--json` prints the plan and the result. It exits 1 when something could not be removed.
- Run it before `npm uninstall -g @jiho.ko/agentmux`, which it prints at the end of a global install. If the package is already gone, `npx -y "@jiho.ko/agentmux@latest" uninstall` does it.

### Codex results survive a restart, and worker questions wake the host
- Codex results arrive even after the MCP server that dispatched the job has restarted. How a result reaches its host is now decided when the call returns and stored with the job (and with the worker, for its messages), and the process that runs the job queues it to the Codex thread, instead of the MCP server holding the thread in memory. Results the MCP server had not delivered yet were lost when Codex restarted it.
- Delivery failures are retried and recorded. A failed `codex queue` is retried after 5 seconds, 30 seconds, 2 minutes and 10 minutes, and each failure is written on the message (`delivery.attempts`, `lastError`, `nextAttemptAt`) instead of only to stderr. After 5 attempts AgentMux stops, records `delivery.gaveUpAt` and an event (`message.delivery_failed`), and leaves the message unread for `inbox` and `wait`. Two AgentMux processes never send the same message twice.
- Worker questions wake the host. A worker's `message_send` to `"parent"` is queued to the host's Codex thread like a result; for other hosts it ends the wait: the `wait` tool returns early with the message (`messages`, next to the jobs), and `agentmux wait --host <id>` exits 0, prints it as data and prints the command to run again for the jobs still running. Both mark the message read. The server instructions and the three orchestrate skills say to answer it with `message_send` to that worker.
- A job's result receipt now stores only its head line (and warnings) in the state file; the result text is filled in when the receipt is read, with the same 2000-character cap and the same note only when it was cut. State files written before keep their full receipts.
- The state format version stays 5; jobs, workers and messages gain optional fields (`delivery`).

### Setup keeps what it installed up to date, and `agentmux status` shows it
- Everything AgentMux puts on your machine is now one list, checked where it lives (there is no install record): the AgentMux entry in each host's MCP config, the orchestration skill of each host, the Antigravity worker profile, the variables Codex passes to AgentMux (`env_vars`), the Claude statusline, the Windows tray, and config backups.
- Running `agentmux setup` again changes only what is out of date. A second run in a row changes nothing. An installed native plugin is refreshed instead of skipped.
- New `agentmux status`: this AgentMux's version and install path, the broker (version, pid, running jobs, which host started it), hosts that still run an older AgentMux and need a restart, the git version, and every installed item as installed, outdated, not installed, broken or unknown. `agentmux doctor` shows the same items. Both exit `1` when an item is outdated or broken.
- `status`, `doctor`, `setup` and `plugins install` now read host registrations from the hosts' config files (`~/.claude.json`, Codex `config.toml`, Antigravity `mcp_config.json`, Claude Code `settings.json` for plugins). They no longer run `claude mcp list`, `codex mcp list` or `claude mcp get`, which start every MCP server you configured. `plugins install --replace-mcp` removes the direct entry in the config file.
- When setup changed anything, it ends by asking you to fully quit and reopen your hosts, and names any host still running an older AgentMux. It stops an idle broker of an older AgentMux so the next job starts the new one; a busy broker is left running.
- Upgrading from 0.6: setup renames the tray's Start menu shortcut (`AgentMux Tray.lnk` → `AgentMux.lnk`) and its autostart value (`AgentMuxTray` → `AgentMux`), keeping autostart on if it was, and removes `AGENTMUX_CLAUDE_CHANNEL` from the AgentMux entries in host configs. Channel push was removed: `--claude-channel` and `--no-claude-channel` are still accepted for this version and only print a warning.
- Backups: before changing a config file it shares with a host, setup keeps a copy under `~/.agentmux/backups/`, the newest 2 per file. AgentMux 0.6 left `*.agentmux-backup-*` files next to your configs; setup lists them and deletes them only if you say yes (a non-interactive run only lists them).
- Run through npx, AgentMux prints commands in the form `npx -y "@jiho.ko/agentmux@<version>" ...` instead of `agentmux ...`, which npx does not put on your PATH. The tray and the Claude statusline keep running AgentMux after setup, so they are installed only from a global install; through npx, setup says why it skips them.
- `setup --yes` now installs the tray on Windows (starting with Windows) and shows the model each agent was registered with. On macOS and Linux the tray options say they are Windows only.
- A provider CLI that is installed but fails to start is shown as broken and is not configured. An agent that is not logged in is shown as "login needed" with the command to run, and setup still succeeds.
- Only an enabled AgentMux plugin counts as installed; a plugin check that times out is shown as unknown instead of not installed.
- The Antigravity plugin manifest now has a version, so Antigravity's plugin marketplace can list it. Releases keep it, the tray project and the tray manifest at the package version.

### Cancel a turn, keep the worker
- A new `cancel` tool and `agentmux cancel <id>` command stop one running turn, given by job id or by worker id or name. The worker stays, and its next `send` continues the same native session: ACP agents (Antigravity) get `session/cancel`, Codex over app-server gets `turn/interrupt`, and a CLI turn has its process tree ended. A Claude Code session keeps the canceled request but not the unfinished answer, so the next turn through a CLI starts its prompt with a short note and the answer AgentMux captured. A queued turn that is canceled never starts. `cancel` waits up to 10 seconds for the turn to end; the reply says when it was still ending. The command never starts a broker.
- `kill` still stops a worker for good. It now waits up to 10 seconds for the turns and agent processes it stops to end, and its reply lists the workers stopped with it (`children`) and any turn still ending (`still_running`). Before, it returned at once, so a worktree cleanup right after it could find the processes still running. The host waits for the broker up to 15 seconds for `cancel` and `kill`, instead of the usual 2.
- `recover` accepts canceled jobs: one that never started with `retry`, one that had started with `resume` or `handoff` after `effects_checked`. Recovering a job again creates a new recovery once the earlier one has failed or been canceled; while it is pending, the same recovery is returned. A `handoff` keeps the worker's role and effort. Its errors say how the job stopped, whether a plain retry is safe and which call continues it, and the reply has `recovery_of`. A stopped worker is found by name.
- `send` to a worker that needs recovery (an unknown outcome, a blocked job, or a first turn that failed) returns `RECOVERY_REQUIRED` with the `recover` call to make, including the mode.
- New error codes: `NOT_RUNNING` (nothing to cancel), `AGENT_STOPPED` (the worker was killed; start a new one), `RECOVERY_REQUIRED`, `NOT_RECOVERABLE` (still pending, already succeeded or not the job to recover) and `EFFECTS_NOT_CHECKED`. A worker that tries to cancel or recover its own turn gets `PERMISSION_DENIED`. These came back as `FAILED` before.
- When `broker stop` or an upgrade finds a busy broker, the message now says to stop its work with `agentmux cancel <job id>`.
- The tool list every host loads is smaller: `spawn_many` lists its items by the two arguments they require and points to `spawn` for the rest (the server still checks every argument), and a worker is no longer offered `session_register`, which a worker could never use.

### Results reach the right host once, and nothing blocks for 45 seconds
- Only the host a result is addressed to marks it read. The background wait command now carries `--host <id>`; `agentmux wait` typed without it (by you, or by another session) prints the results and leaves them unread, so it no longer takes another session's results.
- A `wait` call that times out marks the results of the jobs that had already ended, so they do not come back later in `inbox`.
- spawn, spawn_many, send and recover return at once for every host, in the same shape. A host that cannot be woken by a background command (`codex exec`, other MCP clients) gets `continuation: "wait"` and calls `wait`, instead of the call blocking for up to 45 seconds.
- `message_send` with `wake: true` returns a continuation (and the wait command) for the job it started, and a Codex host gets that job's result queued to its thread like any other.
- Claude Code channel push is removed. Results reach Claude Code through the background wait command, which works in every Claude Code; `AGENTMUX_CLAUDE_CHANNEL` no longer changes anything.
- A result receipt says it was cut, and how to read the rest, only when it was cut. Results queued to Codex keep `<` and `>` (code such as `Promise<T>` arrives as written): each receipt is quoted as a JSON string instead.
- `list` shows a running worker's last progress line and how long its job has run.
- `agentmux wait` that times out says which jobs still run, prints the command to run again and exits 1.
- The background wait command starts with `agentmux wait` when the first `agentmux` on your PATH is the same install, so one Claude Code allow rule, `Bash(agentmux wait:*)`, approves it.
- `codex exec` is recognized even when Codex starts AgentMux with a PATH that leaves out Windows PowerShell. Before, such a run was taken for an interactive Codex thread, and its results were queued to a thread that never resumes.

### AGY's quota notice for Claude and GPT models
- Antigravity reports an exhausted Claude or GPT quota as "⚠ Third-party quota reached ... Resets in 4h51m38s." AgentMux now treats that reply as a quota failure with its reset time, as it already did for "Individual quota reached", instead of reporting the turn as succeeded.

### Workers always know their folder, and writers no longer collide
- `spawn` and `spawn_many` now need an absolute `cwd` when your agent host calls them. Before, a missing `cwd` meant whatever folder the AgentMux server happened to run in. A missing or relative `cwd` is now an `INVALID_INPUT` error that says to pass the absolute project folder; nothing is started or recorded, and one bad item refuses the whole `spawn_many` batch. A worker that starts its own children may still leave `cwd` out: the child uses the parent's folder, and a relative `cwd` is read from there. The orchestration skills and the server instructions tell hosts to pass it.
- Every `spawn` and `spawn_many` reply, and every worker in `list`, shows the worker's `cwd` (and its `worktree` when it has one).
- A child never gets more access than its parent; the `access` description now says so.
- Two writing workers conflict when they work in the same Git repository, even from different folders of it. With `workspace: "auto"`, the later one gets its own worktree, both against workers already running and within one `spawn_many` batch. A stopped worker no longer counts as a writer.
- Outside Git, a worktree is not possible, so a second `auto` writer in the same folder, or in a folder inside or around the first one's, is refused with `INVALID_INPUT`. Use read-only access, another folder, or a Git repository. Passing `workspace: "shared"` still shares the folder on purpose.
- A `spawn_many` where no worker could start is now an error (`{ error, code, next }` plus an `errors` list with each item's error) instead of an empty success, and it no longer leaves an empty team behind.

### Tighter worker defaults, read-only tools, and named-only triggering
- Orchestration skills and server instructions now ask hosts to use AgentMux only when you name AgentMux or another coding agent (Codex, Claude Code, or Antigravity) as a worker, reviewer, or subagent—not simply because parallel work might help—and remind hosts to include diffs or exact file paths in review requests for read-only workers since read-only workers cannot run `git`.
- Managed workers now see only `message_send` and `inbox` by default instead of all 13 tools. Turn worker spawning back on with `agentmux agents worker-spawn on` (`off` restores the default); when enabled, nesting depth is now capped at 2 levels instead of 4.
- Added MCP `readOnlyHint: true` annotations to read-only tools (`wait`, `list`, `inbox`, and `providers` on hosts, plus `message_send` and `inbox` on workers) so read-only Claude Code workers in plan mode can receive and send messages.
- The Antigravity `agentmux-readonly` agent profile now includes `list_dir`, `grep_search`, and `find_by_name` alongside `read_file` while keeping command execution and file modifications disabled.
- An Antigravity (ACP) turn that ends with an empty or whitespace-only answer after AgentMux refused a permission request is now recorded as failed (`PERMISSION_REQUIRED`) instead of `succeeded`, with the refusal warnings preserved.
- The READMEs now say that a read-only Claude worker can read and search files but cannot run commands or `git`, that Claude workers follow your own permission allow rules, and that Windows has no OS sandbox for Claude or Codex workers.

### A run ends when its process ends
- A worker run could wait forever after the provider CLI had exited if a process it started still held the output open. On Windows the timeout could not help, because the process it stops had already exited. This happened whenever `taskkill` could not end the process tree, for example inside Antigravity's sandbox: AgentMux's own tests hung there, and Antigravity then asked to leave its sandbox and was refused. AgentMux now reads the output that is already buffered and stops reading 2 seconds after the process exits. The job's stderr says when this happened.

### An Antigravity quota notice is a failure, not a result
- When Antigravity ends a turn with its "Individual quota reached … Resets in 46m44s" notice, the job is now `blocked` with `QUOTA_EXHAUSTED` and a `retryAt` from the reset time. Before, it was recorded as `succeeded` with the notice as the response. New turns on the same Antigravity model are refused until then, and `recover` continues the blocked worker after the reset. A reply that only quotes the notice still succeeds.

### Worktrees start from your current files and merge cleanly
- Isolated worktrees now start from a snapshot of your current files—including modified, staged and untracked files, while excluding ignored files—without requiring a clean repository, changing your git index, or needing an initial commit.
- `workspace` `apply` now performs a three-way merge so both your later edits and the worker's edits are kept (including binary files, deletions and Windows CRLF line endings), without changing your git index. On a clean apply it removes the worktree and stops the worker in one step.
- When `apply` hits a conflict, it leaves your working tree untouched and returns the conflicting files so you can either run `cleanup` to discard the worktree or re-run `apply` with `conflicts: "markers"` to write conflict markers into those files. A managed parent worker can now apply and clean up its own child's worktree.
- `workspace` `diff` now returns the changed files with added and removed line counts, and includes patch text only when the total is at most 64 KiB or when specific `files` are requested. `list` hides a worktree path once its worktree has been cleaned up.
- Leftover worktree folders are removed after `apply` and `cleanup`, followed by `git worktree prune`: those of workers whose result was applied, of workers stopped more than 7 days ago, folders with no worker record older than 7 days, and folders whose repository no longer exists. A stopped worker's unapplied changes stay available for 7 days.
- Worktree isolation now requires Git 2.40 or later and says so clearly when Git is older.

### Clearer checks, status labels, and exit codes
- Readiness and `agentmux doctor` checks now report four clear states instead of mixing verified checks and guesses: `✓` verified ok, `?` not verified or check failed (with the reason), `✗` broken or needs fixing, and `-` optional or not applicable.
- Antigravity login, which AgentMux cannot check without running a turn, now shows `?` instead of `✓`. Unset Claude quota tracking shows `-` (optional) instead of `!`, and cached quota and catalog checks show when they were checked (for example `checked 3 min ago`). `✓` is no longer shown on a header line above a warning for the same agent.
- A provider CLI that is on `PATH` but crashes or exits non-zero is now reported as `✗ installed but fails to start: <reason>` instead of `not installed` or `installed`, and `setup` skips configuring it.
- Updated Claude quota setup guidance across `doctor`, readiness, the tray snapshot, and the `providers` tool to explain `agentmux usage claude-statusline install` and piping to `agentmux usage capture-claude --quiet` from a custom statusline script.
- `agentmux agents list` now shows when a stored default thought level was cleared because it was invalid for the current model.
- Replaced internal labels in CLI output with plain descriptions: usage windows show as `5-hour` and `weekly` (with Antigravity pool names like `Gemini` and `Claude/GPT`), `current-shell` shows as `broker off (starts when needed)`, and transports (`acp`, `app-server`, `cli`) include short descriptions.
- `agentmux doctor` now shows the git version. Worktree isolation needs git 2.40 or later: an older git is `✗`, and a missing git is `-` because only worktree isolation uses it.
- `agentmux doctor` and `agentmux agents check` now exit `1` when a check is `✗` (problem) and `0` when checks only have `✓`, `?`, or `-`. `agents` commands keep exit code `3` when a choice is needed, and `--json` output adds a `state` field per check while keeping all existing fields.

### Clearer MCP tools, names and errors
- Every tool argument says what happens when you leave it out. `spawn` and `spawn_many` call the turn limit `turn_timeout_ms`; the old name `timeout_ms` still works, and passing both is an error. Their descriptions tell hosts to use them when you name Codex, Claude Code or AGY. Tools no longer repeat the JSON Schema version line, which keeps the tool list under 8000 characters.
- `"agy"` is read as `"antigravity"` in every tool that takes an agent kind: `spawn`, `spawn_many`, `recover` and `session_register`.
- A failed tool call returns `{ error, code, next }`: what went wrong, a stable code and what to do next. The codes are `INVALID_INPUT`, `NOT_FOUND`, `AMBIGUOUS_NAME`, `DUPLICATE_NAME`, `PERMISSION_DENIED`, `SELF_SEND`, `HOST_DEAD`, `SESSION_CONFLICT`, `AGENT_DISABLED`, `BROKER_UNAVAILABLE` (next names the broker log), `JOB_NOT_STARTED` (recover the job with mode `retry`), and `FAILED` for anything else. Arguments that do not fit a tool's schema get the same shape, and so does each failed item of `spawn_many`, with its `index`.
- Spawning an agent kind that is not registered returns `needs_input` with the command that registers it. `needs_input` text mentions candidates only when it lists some, and the AgentMux tray only on Windows.
- `providers` shows what `agents.json` holds for each agent: whether it is registered and enabled, its transport, default model and effort, and its models and effort levels. When `agents.json` exists, an agent that is not registered or is disabled shows `available: false`.
- A role's effort default applies only when `role` is that role's name, ignoring case and outer spaces. Before, `"preview builder"` got the default of `"review"`.
- No two live workers that one caller can see share a name: a taken name is refused with a free one to use, such as `reviewer-2`. Names that look like ids (`a_…`, `j_…`) or `parent` are refused. `send`, `message_send`, `kill`, `recover` and `workspace` take a worker's name in place of its id, and `recover` also takes a worker, for its blocked or latest job. A host session name never stands for a worker; a name that is both a worker's and your host session's is refused as ambiguous.
- `spawn` takes `team` (a team id or name) to join an existing team, and its reply and `list` show each worker's `team`. A worker that uses `send` or `message_send` on itself gets `SELF_SEND`; nothing is queued or stored.
- `inbox` takes `include_read` to show read messages again (the newest 50). `list` shows whether each named host session is `alive`. `message_send` to a named host that is no longer connected returns `HOST_DEAD` instead of storing mail nobody will read. `session_register` with the name of an exited session reattaches its mailbox without its `session_id`. The agent kind must match, and workers and mail of the new connection move with it.

### The command line is stricter and easier to read
- `--help` (or `-h`) on any command now only prints that command's help. Before, `agentmux setup --help` ran setup and `agentmux broker stop --help` stopped the broker.
- An unknown command, an unknown or misspelled option (such as `--dryrun`), a missing value or an extra argument now prints a one-line error and the command's usage, and exits with code 2. Exit codes: 0 success, 1 failure, 2 usage error, 3 a choice is needed from you.
- `--hosts=codex,claude`, `--hosts codex --hosts claude` and comma lists all work.
- Typing `agentmux` alone in a terminal shows a short getting-started note instead of waiting silently. Hosts start AgentMux over pipes, so they are not affected. `agentmux version` prints the version.
- New option names, with the old ones still accepted:
  - `--effort` replaces `--thought`, and `--clear-effort` replaces `--clear-thought`.
  - `setup --autostart` and `--no-autostart` replace `--tray-autostart`; `tray install` also accepts `--no-autostart`.
  - `wait --timeout 30s|5m|2h` replaces `wait --timeout-s`.
  - `tray snapshot` replaces `tray-snapshot`.
- Commands that AgentMux prints for you to paste are quoted for your shell: PowerShell rules on Windows, POSIX sh elsewhere. For example, a package name starting with `@` is now quoted for PowerShell.
- `agents role-default` no longer creates an empty agent list when no agent is registered.
- `agents register` and `agents set-default` accept full Claude model IDs that are not in the built-in list, as `spawn` already did.
- Model errors no longer point to the nonexistent `agentmux agents models`.
- `usage claude-statusline install` prints to stderr and exits 1 when another statusline is already set.

### The state file stays small
- The event journal moved out of `state.json` into `events.jsonl` next to it. It is only appended to; at 4 MiB it becomes `events.1.jsonl`, replacing the previous one. Events that a host still running AgentMux 0.6 writes into `state.json` are moved there on the next change.
- Quota is stored in `usage.json`. A Claude statusline refresh, a quota probe or a worker's rate-limit report no longer rewrites the whole state file. Quota stored by 0.6 is still read until the first update, and then moved.
- Old records are now removed, so `list` no longer shows workers from weeks ago:
  - Finished jobs after 7 days. The newest 200 are always kept.
  - Workers, with their jobs, 7 days after their last activity, or 1 day after they were stopped. A worker stays while it has a job pending, an unknown outcome to recover, a worktree that was not cleaned up, a worker of its own that stays, or unread mail to, from or about it.
  - Teams that nothing refers to.
  - Host sessions that disconnected, or whose process is gone: after 7 days, or 30 days if named, unless something still refers to them.
- `state.json` keeps format version 5 and an empty `events` list, so hosts still running 0.6.0 keep working during the upgrade.

### The broker is easier to trust after an upgrade
- The broker now starts with the first job you send, not when Claude Code, Codex or Antigravity starts AgentMux. `agentmux doctor`, the tray and provider or model checks never start one, and no longer keep an idle one running.
- AgentMux now tells broker versions apart. An idle broker from an older version is replaced. A busy one keeps running, and the job is refused with a list of the jobs it is still finishing. A newer broker is never stopped, and a broker of the same version is used wherever it is installed.
- When the broker cannot be used, the job is refused with the reason and the path of the new broker log (`~/.agentmux/logs/broker.log`). AgentMux no longer quietly runs the job inside the MCP server instead. Set `AGENTMUX_EXECUTION=local` if you want that.
- A job that was saved but could not be handed to the broker is marked failed and safe to retry, instead of staying queued.
- Jobs whose broker has died (after a crash or a restart) now show as `unknown` in `list`, `status`, `wait` and `agentmux wait`, instead of running forever. Jobs of a broker that is still running are left alone.
- The broker and its workers no longer inherit the variables that belong only to the host session that started the broker, such as `CLAUDECODE`. API keys, proxy and certificate settings still reach your workers, and the docs now say so.
- `agentmux broker stop` prints the stopped broker's PID and version and closes its idle worker processes. When the broker is busy, it lists each job with its worker and host and tells you how to stop them.
- Host sessions now record the AgentMux version and MCP client that hold them.

### Long worker runs no longer stop at 4 MiB of output
- AgentMux read a CLI worker's whole output and killed the run once it passed 4 MiB. A Claude worker that read many files hit that limit and stopped with its edits half done. Output is now handled line by line as it arrives: there is no total size limit, a single line over 16 MiB is skipped and counted, and only the last 64 KiB of error output is kept.
- Failures are classified from the error lines kept while streaming, with the same results as before.

### The Windows tray menu stays put and the dialogs are safer
- The menu is built once and updated in place. It no longer flickers or closes an open submenu every 15 seconds. While it is open, numbers and status text update in place; rows that appear or disappear update when it closes.
- Left click opens the menu too. An agent row no longer turns the agent on or off when clicked: use Enable or Disable in its submenu, and disabling asks first.
- At startup the tray shows "Checking…" instead of a gray "AgentMux unavailable", and the sign-in balloon appears only when sign-in state changes, not on every start.
- Warning rows open a window with the full text and a Copy button. Every usage pool is listed with its name, and the two refresh items are now one Refresh.
- Only one tray window opens at a time; the menu items for the others are disabled until it closes. While a window waits on AgentMux, its controls are locked and a progress bar shows, so nothing runs twice. Errors open in a resizable window whose text you can copy.
- Register agent lists only the agent kinds that are installed, and checks a kind only when you pick it.
- The tray has an AgentMux icon on its windows, tray icon and executable, and Task Manager shows it as "AgentMux".
- A damaged `agentmux-tray.json` no longer stops the tray from starting: it shows a warning and finds AgentMux on PATH. Windows are sharp on monitors with different scaling.

## 0.6.1

### Claude Code is recognized again on the newer MCP protocol
- Claude Code 2.1.232 and later connect to stdio MCP servers on protocol revision 2026-07-28. That revision sends no `initialize`: each request names the client in its `_meta`. AgentMux 0.6.0 read the client only from `initialize`, so Claude Code (and likely AGY) fell back to the `wait` continuation: every `spawn` and `send` held the host for up to 45 seconds and results arrived only through `wait`. AgentMux now reads the client from each request, so these hosts get the background `wait_command` again.
- Channel push is not used on that revision: Claude Code does not register a channel server that connects on it, so the result would be dropped. Hosts that opted in with `AGENTMUX_CLAUDE_CHANNEL=1` get the background `wait_command` instead.
- The MCP server logs the client name, version and protocol revision once per connection on stderr, in the host's MCP log.

## 0.6.0

### Thought levels are checked per model when you set them
- Registering or refreshing an ACP agent (AGY) switches the probe session through each model, without a prompt, and records the thought levels every model offers. A model whose config has no thought level option (the AGY Orchestrator models) is stored with none. Codex models that advertise no reasoning efforts are stored with none too.
- `agentmux agents register` and `set-default` check the level against the model it goes with: a level the model does not offer is asked back with that model's levels. Changing the default model to one that does not offer the stored level clears it, and the reply says so (`thoughtLevelCleared`). `refresh` warns when the stored pair is no longer valid.
- The tray's Register and Settings dialogs list only the chosen model's levels and switch the list when the model changes; a model without levels shows "(this model has no thought level)".
- At spawn, the same per-model check applies to AGY: a named level the model lacks is asked back, and a level from a role or the default is dropped.
- `spawn` and `spawn_many` report the `effort` the worker started with next to its `model`, so a default that applied is visible.
- Registering a model other than the one the probe session ran no longer stores the probe session's level as its default.
- After an upgrade, a catalog written by an older AgentMux is probed again once (no prompt), on the first spawn of that agent or when the tray refreshes, so per-model checks work without a manual `agents refresh`. A stored default level the model does not offer (such as an Orchestrator model with `xhigh`) is cleared, and the tray and `agents list` say what changed until the defaults are set again.

### Setup leaves every agent ready
- `agentmux setup` registers each installed agent as a worker: it reads the model list (no prompt), asks for a default model and then only that model's thought levels (`--yes` takes the agent's own current model and level). Older registrations get their catalog updated.
- Setup offers the Claude quota feed, Claude channel push (with what it requires: launching Claude Code with the development-channels flag) and the Windows tray. The statusline and autostart are changed only on a yes or with `--claude-statusline` / `--tray-autostart`; `--no-agents`, `--no-tray` and `--no-claude-statusline` skip steps.
- Setup, `agents register` and the new `agents check` end with a readiness summary per agent: registered, default model and level valid together, login, quota tracked or the exact step to track it (or why it is not available, such as API-key billing), and catalog freshness. `doctor` prints it too.
- `agentmux usage claude-statusline install|remove|status`: sets a Claude Code statusline that shows model, context and plan usage and keeps AgentMux's Claude quota current. It is set only when no statusline exists (a backup of settings.json is kept) and removed only if it is AgentMux's own. With your own statusline, pipe its stdin to `agentmux usage capture-claude --quiet`.
- The built-in Claude model list is labeled as possibly behind new releases; full model ids are accepted regardless.
- The test runner points `AGENTMUX_HOME` at a temporary folder, so no test can write to `~/.agentmux`.

### Usage and status
- An AGY quota report stored with no windows (written by an older broker) is parsed again when read, so its weekly and five-hour windows show without a new probe. A report that still cannot be parsed is shown as "usage unparsed" with the report.
- `providers(usage=true)` returns `quota_observed_at` and `quota_freshness`, and for Claude without data, how to get it (`quota_setup`): a Claude worker turn, or piping the statusline JSON to `agentmux usage capture-claude`. AgentMux changes the statusline only through setup (on a yes) or `agentmux usage claude-statusline install`. `agentmux doctor --usage` and the tray say the same.
- AGY job activity keeps a tool's title when its later updates carry only an id and status, and shows the plan step in progress between tool calls.

### Fixes
- An AGY worker on a model without thought levels (the Orchestrator models) no longer sends the registered thought level and gets it rejected. The level is left out with a clear warning ("<model> has no thought level setting; <level> was not applied"), and it is applied again after switching back to a model that has levels.

## 0.5.0

### Workers never wait for an approval
- Workers no longer send permission requests to their parent agent or host. Each provider is launched so that it does not ask, and AgentMux answers what it still asks at once from the worker's access level: reads, searches and AgentMux's own tools are allowed; at `workspace-write`, edits inside the workspace and AGY's sandboxed commands are allowed; below `full`, anything outside the workspace (also through a link whose target does not exist yet), a sandbox escape, a mode switch and other MCP servers' tools are refused. Refused actions are listed in the job's warnings, which `wait`, `spawn` and `send` replies and the result receipt now show. This removes the stalls of up to 10 minutes while a busy parent was asked, and AGY turns that ended empty after a parent's rejection or expiry.
- Codex workers run with approval policy `never` at every access level (before, only `full`); AgentMux's MCP tools are pre-approved for them, also when they load your own MCP servers.
- A Codex worker's turn on a newly opened thread waits up to 15 seconds for its AgentMux server to start. Codex fixes a turn's tools when the turn starts, so the first turn of every Codex worker used to run without AgentMux tools. A server that fails to start is reported in the job's warnings.
- ACP agents run in a fixed mode per access level instead of one guessed from mode names. Read-only AGY stays in `default` mode: its `plan` mode wrote a plan file and waited for approval. A job fails before its prompt when the agent does not offer the mode.
- The read-only AGY profile names the tool AGY declares (`read_file`).
- Breaking: the `permission_respond` tool is removed (12 tools), as are the `permissions` field of `wait`, `spawn` and `send` replies, `permission_request` messages, and the tray's waiting count. Pending requests and request messages in an existing state file are dropped on load, and parent turns queued to answer them are canceled. The broker protocol is now 7, so an idle older broker that still asks parents is replaced.

### Results come to the host; no wait loop
- `spawn`, `spawn_many`, `send` and `recover` return at once. The reply's `continuation` says how the result reaches the host, so the calling model no longer calls `wait` every 45 seconds:
  - `"background"` (Claude Code, Antigravity): the reply carries a `wait_command` (`agentmux wait <jobs>`). The host runs it as a background shell command and starts a new turn with the results when it exits, also when it was idle.
  - `"queue"` (Codex): Codex sends its thread id with every MCP call. When the job ends, AgentMux runs `codex queue --thread <id>` with the receipt; an idle thread starts a turn with it within seconds, a busy one after its current turn, a closed one on resume. No daemon or hook is needed. `AGENTMUX_CODEX_QUEUE=0` turns it off.
  - `"push"`: Claude Code with the AgentMux channel, as before.
  - `"wait"`: managed workers (their turn must not end before their children report) and Codex builds without a thread id still wait up to 45 seconds in the call.
- New CLI command `agentmux wait <job...> [--any] [--timeout-s N] [--state F]`.
- Each path marks the receipt it delivered as read, so a result is not delivered twice.
- `wait_ms` is removed from `spawn`, `spawn_many` and `send`.

### Delivery and lifecycle fixes
- `background` is used only for Claude Code and Antigravity (by MCP client name). Other clients, and Codex run as `codex exec`, wait in the call instead of being given a command or a queued message they would never act on.
- `agentmux wait --any` returns as each job ends and prints the command that waits for the rest; `spawn_many(wake="each")` hands it to a background host.
- The `wait_command` falls back to the node running AgentMux when the host shell has no `node` on PATH.
- A `message_send(wake=true)` message whose wake turn never started returns to the inbox.
- A model name missing from a cached catalog refreshes it once (catalogs older than 10 minutes) before asking back. Codex thought levels are checked against the chosen model; a level from a role or default that the model lacks is left to the model. Full Claude model ids (`claude-opus-5-5`) are accepted without a code update.
- Canceling a Codex job while its app-server starts no longer lets the prompt through. `kill` also stops the workers the killed worker started, and their workers; a stopped worker cannot be given new children.

### Fewer tokens between agents
- `spawn`, `spawn_many` and `send` wait up to 45 seconds and return the worker's result in the same call; a longer job returns as `running` with its current activity, and `wait` (now 45 seconds by default instead of 5) collects it. A short review is one tool call instead of a spawn followed by a wait every five seconds.
- Replies are compact JSON. A finished job is its response (or error and recovery action) and native session ID; a running job is one activity line. Runtime fields (owner process, checkpoints, duplicated progress, partial output) are no longer sent to the calling model.
- The MCP server has 12 tools instead of 34, about 1.5k tokens of definitions instead of 4.1k. Removed: delegations (`delegate`, `delegation_*`), `events`/`events_wait`, `team_*`, `whoami`, `status`, `result`, `message_ack`, `permission_list`, `models`, `doctor` and `runtime_status` (doctor and models remain CLI commands). The four `workspace_*` tools are one `workspace(action)` tool.
- Server instructions and the orchestrate skill are about a third of their previous length.
- Workers reach whoever started them with `message_send` to `"parent"`. `inbox` marks what it returns as read; a wake turn carries its message; a result already returned by `wait` is not delivered again as an unread inbox receipt.

### Fixes from the design review
- A job submitted while the broker was stopping for idleness stayed queued until some later call started a broker. The request is now retried against the next broker.
- The state file no longer grows forever: finished jobs older than 7 days (or beyond the newest 500), read messages older than 7 days, unread ones older than 30, unnamed host sessions gone for 7 days and journal entries older than 7 days are dropped. Running work, each worker's latest job and anything unread are kept. The file is written as compact JSON, and the journal holds at most 5,000 entries.

### Documentation
- The README is a short landing page: what AgentMux does, a three-step quick start, use cases, hosts, access and safety. Nothing was dropped; the details moved to `docs/install.md`, `docs/reference.md`, `docs/access.md` and `docs/operations.md`. The Korean README follows the same structure.
- Corrected documentation that did not match the code: there is no `agentmux agents models` command (`agentmux agents list` shows catalogs); `providers` has no `details` option and `recover` no `refresh_auth` (it always refreshes); the provider fallback policy is not exposed through the MCP tools; only Codex, Claude Code and Antigravity can be registered; Claude Code on the CLI transport starts a process per turn.

### Tray: one menu, visible quota
- The dashboard window is gone. The right-click menu shows status, warnings (click to copy), remaining quota per provider with the reset time of the tightest window, running sessions, and the Agents submenu.
- Quota is checked at start, every 5 minutes and when the menu opens (at most every 2 minutes), and is marked with its age once older than 10 minutes.
- Antigravity quota is parsed from its /usage report into 5-hour and weekly windows per model pool, instead of being shown as raw text.
- `tray-snapshot --json` is smaller: no plans, context details or role defaults, and provider health is an array.

## 0.4.0

- Claude Code CLI jobs record context-window usage and cost, like ACP and Codex jobs, so the tray shows usage for Claude sessions. The fill is taken from the last model call of the run; the cost is the session total.
- Claude Code workers load only the AgentMux MCP server instead of every MCP server in the user's Claude settings. With a large personal MCP setup this cut a one-word worker turn from about 176k to 16k tokens of context. `agentmux agents worker-mcp claude user` keeps the user's servers.
- The worker MCP preference lives in `~/.agentmux/settings.json`, so setting it no longer creates `agents.json` (which switches model resolution to registered agents only). A settings or config failure is reported as a job warning instead of being silent.
- Read-only Claude workers that load only AgentMux run in `dontAsk` mode with Read, Glob, Grep and AgentMux tools instead of plan mode, which blocked MCP tools (with `worker-mcp claude user` they stay in plan mode, since dontAsk would honour the user's allow rules for their own servers' tools); they can call `whoami`, `message_send` and `spawn`. Workspace-write Claude workers pre-allow AgentMux tools.
- ACP workers other than AGY receive the AgentMux MCP server, with their worker identity (never the broker token), in `session/new`, `resume` and `load`.
- Claude session cost is accumulated across turns, and usage from subagent calls no longer replaces the main conversation's context fill.
- Broker protocol 6. A host that finds an idle broker of another protocol stops it and starts its own; a busy one is left running and named in the error. The tray and `doctor` only report the mismatch.
- `agentmux doctor` and the tray warn when a host is registered to launch another AgentMux version or a missing entry file.
- `agentmux setup` updates an existing Claude Code user `agentmux` entry in place (with a backup), keeping its env, instead of refusing.
- Tray polls no longer keep an idle broker alive.
- Codex workers on the app-server transport load only the AgentMux MCP server: the thread starts with the user's MCP servers (by name, from `config/read`), plugins and ChatGPT apps turned off and `mcp_servers.agentmux` pointed at the running AgentMux. `config.toml` is not changed. A one-word turn went from about 20k to 14k tokens of context. `agentmux agents worker-mcp codex user` keeps the user's servers; a Codex that rejects the overrides runs with the user's configuration and a job warning.
- A stale `AGENTMUX_CODEX_PATH`, `AGENTMUX_CLAUDE_PATH` or `AGENTMUX_AGY_PATH` (a deleted file) falls back to the CLI on PATH, with a warning in `doctor` and the tray; it no longer counts toward the execution profile, so removing it keeps sessions resumable.
- The Windows tray shows snapshot warnings (old broker, hosts that launch another AgentMux version, stale path overrides) in its menu and dashboard, with the attention icon.
- Workers no longer inherit the broker's token and endpoint environment variables.

## 0.3.0

### Native transports
- Workers run over long-lived native protocols instead of one headless CLI process per turn: Antigravity over the Agent Client Protocol (`agy acp`), Codex over the official Codex app-server, and any other ACP agent. Claude Code keeps the v0.2 headless CLI by default; `claude-agent-acp` is optional.
- One agent process per managed session, reused across turns, closed after 10 idle minutes and resumed with the native session ID afterwards.
- Structured progress: tool calls, plans, context-window usage and cost are recorded on the job and in the event stream; job activity shows thinking, tool use, output or awaiting permission.
- Validated live on Windows: AGY 1.5.21 over ACP and Codex 0.155.1 over app-server, read-only spawn and resume in the same native session.

### Models
- Informal model names for every registered agent ("opus", "gemini 4 neon", "codex 6 luna high"), matched against the model and thought-level list the agent itself reports. Version numbers must match.
- Unknown, ambiguous or unset models return `status: needs_input` with candidates; nothing starts and no quota is used. `spawn_many` asks once for every unresolved item before starting any worker.
- Default model and thought level are chosen when an agent is registered (tray or `agentmux agents register`) and can be changed later; optional per-role thought levels (for example reviewer = high).

### Parent-approved permissions
- A worker's permission request (ACP `session/request_permission`, Codex approval requests) goes to its parent agent or host mailbox as a `permission_request` message; idle managed parents are woken.
- New MCP tools `permission_list` and `permission_respond`; `wait` returns early with pending permissions.
- The access ceiling decides first: read-only workers cannot write, `full` workers are approved; a parent cannot approve beyond its own access; `allow_always` is offered only to parents with full access; unanswered requests are rejected after 10 minutes.

### Dispatch-and-continue
- Claude Code hosts can receive job receipts and permission requests as channel events (`notifications/claude/channel`) and continue the conversation without waiting. Opt in with `agentmux setup --claude-channel` and start Claude Code with `--dangerously-load-development-channels server:agentmux` (research preview). Spawn results report `continuation: "push" | "wait"`.

### Registry and tray
- Agent registry `~/.agentmux/agents.json`: register, enable, disable or remove agents and set defaults. Without a registry AgentMux keeps v0.2 behaviour.
- Windows tray app (`agentmux tray install`) to register and unregister agents, change default models and see usage and running sessions.

## 0.2.0

Not published to npm: these changes were released as part of 0.3.0.

- Final Windows local validation of Codex/AGY bidirectional and same-provider native MCP round trips (baseline 1ff7c54); Claude login detection only, authenticated live coverage pending.
- Prefer one direct MCP setup path with personal skills for all three providers, AGY read-only profile, safe plugin fallback and scoped Codex forwarding. Pin plugin/runtime versions; preserve existing configuration and approvals where supported.
- Add persistent per-provider worker model defaults and optional Codex native model catalog; no hard-coded model substitution.
- Keep all ordinary use inside native harnesses: MCP activity/progress snapshots, automatic durable terminal-result receipts, optional named independent MCP host mailboxes and bounded inbox waiting. Remove standalone watch/status/session/model-management CLI commands. Hide Windows Git subprocesses.
- Use short observable waits without a progress token, distinguish Codex diagnostics from tool completions, accept AGY as a spawn provider alias, and carry configured provider paths into Codex MCP startup.
- Prevent the AGY updater console in AgentMux-launched Windows processes and record external mailbox disconnection when the host closes MCP stdin.

- Keep MCP, native CLIs, the detached local broker and JSON state; add no runtime dependencies.
- Persist per-session FIFO turns before dispatch; support busy-session follow-ups, explicit message acknowledgement, atomic delegation links and conservative unknown-execution recovery.
- Bound execution time, pending turns and nesting; inherit access/workspace ceilings; reject circular blocking waits.
- Transport prompts over stdin, preserve UTF-8 across chunks, and request process-tree cancellation across platforms.
- Simplify ordinary orchestration: spawn or spawn_many, then wait; teams are automatic for independent batches.
- Add deterministic runtime regressions and an opt-in live cross-provider MCP round-trip harness. Live provider validation is a release gate, not asserted by fake-CLI CI.
- Discover installed CLIs and absolute paths; cache zero-inference auth/capability probes in the actual execution owner and distinguish unknown information.
- Normalize provider failure codes, apply scoped cooldowns, preserve partial checkpoints and stop dependent queued work on failure.
- Add explicit retry/resume/handoff with linked job IDs and workspace/access retention. Permit opt-in pre-launch fallback only to explicitly allowed, confirmed subscription candidates without known API overrides.
- Add on-demand native Codex quota RPC, Claude stream/statusline observations and guarded AGY /usage reports. Label unavailable/stale usage; never read provider OAuth credentials.
- Keep installation, optional native statusline usage capture, broker-aware doctor, and idle-only broker stop as maintenance interfaces. Reconcile interrupted execution on broker startup.
- Broker protocol 5 requires closing old sessions and allowing the previous broker to exit before upgrading.

## 0.1.4

### Antigravity read-only execution
- Fix headless AGY read-only reviews that attempted repository reads through `run_command` and were soft-denied by the headless permission policy.
- Bundle an `agentmux-readonly` Antigravity custom agent exposing only `view_file`, `list_dir`, `find_by_name`, and `grep_search`.
- Exclude shell execution and all file-writing tools from that profile while keeping `plan` mode and sandbox isolation.
- Run every Antigravity `access=read-only` job with the bundled read-only custom agent.
- Refresh an already-installed Antigravity plugin when `agentmux plugins install` is run again, so updated plugin assets are staged into the AGY profile.
- Add regression tests for the read-only tool surface and existing-plugin refresh order.

## 0.1.3

### Model resolution
- Discover the installed Antigravity model catalog dynamically with `agy models`.
- Resolve informal AGY names such as `agy 3.8 flash high` or `Gemini 3.8 Flash High` to the canonical model slug before spawning.
- Return ambiguity/nearby candidates instead of silently choosing the wrong model.
- Add a provider-neutral `models` MCP tool; Antigravity uses dynamic discovery while Codex and Claude Code currently pass model names through to their native CLIs.

### Plugin onboarding
- Make the post-install restart requirement explicit: fully exit and relaunch Codex, Claude Code, or Antigravity after native plugin installation because opening only a new chat/thread may not reload plugin MCP servers.
- Update all bundled orchestration skills and English/Korean README guidance.

## 0.1.2

### Fixes
- Fix Antigravity native plugin installation from scoped npm packages on Linux/macOS by staging the bundled plugin in an `@`-free temporary local path before calling `agy plugin install`.
- Add a regression test that rejects scoped/marketplace-like install paths and verifies the staged plugin contains `plugin.json`.

## 0.1.1

### Native plugin installation
- Add one-command native plugin installation for Codex, Claude Code, and Antigravity.
- Add `agentmux plugins install --hosts ...` with automatic installed-host detection.
- Add `agentmux plugins status` for plugin/direct-MCP visibility.
- Add `--replace-mcp` migration so an installed native plugin can safely replace the existing direct `agentmux` MCP registration.
- Codex installation uses its repository marketplace and `codex plugin add`.
- Claude Code installation uses its repository marketplace, user-scope install, and explicit enable.
- Antigravity installation stages the bundled plugin directory through `agy plugin install`.
- Add cross-platform fake-CLI coverage for all three plugin installers and direct-MCP migration.

## 0.1.0

Initial public release.

### Runtime
- Cross-provider Codex, Claude Code, and Antigravity adapters with native session resume.
- Detached local execution broker shared across MCP hosts.
- Process-safe persistent state with migrations and bounded durable event history.
- Managed-agent identity, teams, nested spawning, messaging, tracked delegations, and wake/resume.
- Safe worktree isolation, diff, apply, and cleanup.
- Normalized provider progress events.

### Installation
- `agentmux setup` for Codex, Claude Code, and Antigravity host configuration.
- `agentmux doctor` for provider installation/auth/configuration health.
- Optional providers: partial installations such as Codex + Antigravity are supported.
- Native plugin bundles for Codex/OpenAI, Claude Code, and Antigravity.
- npm package: `@jiho.ko/agentmux`; CLI command remains `agentmux`.

### Validation
- Ubuntu and Windows CI on Node 20, 22, and 24.
- Real Codex 0.155.1 + Antigravity 1.2.7 smoke and heterogeneous nested-delegation matrix passed with zero failures.
