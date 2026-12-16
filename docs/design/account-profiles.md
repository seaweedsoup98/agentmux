# Manual account selection on Windows

Use a native `default` worker. Switch in AgentMux, then send to the same worker. Every agent keeps its app's own login as it is; the logins you add are AgentMux's own. AgentMux keeps its workspace, transport, settings paths and native session ID. An interrupted job still requires explicit recovery in `resume` mode. A handoff starts another conversation.

### Antigravity

```text
agentmux accounts enroll agy               # adds agy-1, agy-2, ...
agentmux accounts enroll agy work          # or a chosen ID; an existing ID signs in again
agentmux accounts saved agy
agentmux accounts switch agy work
agentmux accounts switch agy windows
```

`windows` is AGY's own login, in Windows Credential Manager. The AGY CLI and Antigravity use it, and AgentMux never signs it in, out or over. Every login you add is a folder of its own, `~/.agentmux/agy-logins/<id>`, that AGY runs in as the Windows user folder (`USERPROFILE`) with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`. AGY signs it in there once, in the browser, and renews it. AgentMux never reads, copies or moves its token.

The folder is needed because AGY keeps its file login only under `USERPROFILE`, and deletes the file login found there whenever it renews the Windows login's token (seen in agy 1.5.31). A login in the user's own folder, as in AgentMux 0.8.0, is therefore signed out within about an hour. That one is listed as `file` while AGY keeps it or it is selected, and can only be used or removed.

Each login folder links, with directory junctions, to `~/.gemini/config`, `~/.gemini/sandbox` and, in `~/.gemini/antigravity-cli`, `conversations`, `brain`, `implicit`, `annotations` and `knowledge`. It gets a copy of both `settings.json` files at every use, so edit those in `~/.gemini`. A worker switched to another login resumes its conversation because that folder is shared. Removing a login signs it out and deletes its folder after unlinking; the shared folders stay.

A switch takes effect at each worker's next turn, and a running turn finishes with the login it started with. Programs that AGY starts under an added login see its folder as the user folder. `HOME` and `AGENTMUX_HOME` keep the user's own, and AgentMux started there (AGY's MCP server) restores `USERPROFILE` before it starts a broker or another agent. Use a local Windows shell without SSH or a forced storage override.

### Claude Code

```text
agentmux accounts enroll claude            # adds claude-1, claude-2, ...
agentmux accounts enroll claude work       # or a chosen ID; an existing ID signs in again
agentmux accounts saved claude             # every login, with its current plan usage
agentmux accounts switch claude work
agentmux accounts switch claude default
```

`default` is the Claude Code login (`~/.claude`, or `CLAUDE_CONFIG_DIR`), which AgentMux never signs in, out or over. Every other account is a Claude Code config folder of AgentMux's own, `~/.agentmux/claude-logins/<id>`, signed in once with Claude Code's own browser sign-in (`claude auth login` with `CLAUDE_CONFIG_DIR` set to that folder). Claude Code keeps the login there and renews it itself; AgentMux never reads, copies or moves a token, so one login is never kept in two places. It lasts until Claude's own sign-in expiry (`loginExpiresAt` in `claude auth status`), which the list shows; the tray warns 7 days ahead and offers **Sign in again**. `--email <address>` fills in the address on the sign-in page. Each sign-in goes to a folder of its own first. It becomes the login only when it is not an account already here and, for an existing ID, is the same account as before (kept as a salted fingerprint in the folder), so a login that still works is never lost to a wrong choice in the browser. A sign-in that is not kept is signed out again.

Each login folder links, with directory junctions (no Developer Mode needed), to the Claude Code login's `projects`, `file-history`, `todos`, `tasks`, `plans`, `shell-snapshots`, `session-env`, `paste-cache`, `agents`, `commands`, `skills`, `hooks`, `plugins`, `output-styles` and `rules`. It gets a copy of `settings.json`, `CLAUDE.md` and `keybindings.json` at every use, so edit those in `~/.claude`. The sign-in and its `.claude.json` (user-scope MCP servers included) stay per login. Removing a login signs it out and deletes its folder after unlinking; the shared folders stay.

A switch checks that the login is signed in, then writes only the selection (`claude-login`, beside the AgentMux state file). Claude workers on the default profile use it from their next turn and resume the same session, because the conversation is in the shared `projects`; a running turn finishes with the login it started with, so nothing has to close. Limits, cooldowns and sign-in blocks are kept per account. The account list asks Claude Code in every login folder for its plan usage (`get_usage`, as `/usage` does) at the same time. A Claude Code terminal outside AgentMux and the Claude desktop app keep their own login.

### Codex

```text
agentmux accounts enroll codex            # adds chatgpt-1, chatgpt-2, ...
agentmux accounts enroll codex work       # or a chosen ID; an existing ID signs in again
agentmux accounts saved codex             # every login, with its current plan usage
agentmux accounts switch codex work
agentmux accounts switch codex default
```

`default` is the Codex app's own login (`~/.codex`, or `CODEX_HOME`), which AgentMux never signs in, out or over. Every other account is a Codex home of AgentMux's own, `~/.agentmux/codex-logins/<id>.<tag>`, signed in once with Codex's own browser sign-in (`codex login` with `CODEX_HOME` set to that folder). Codex keeps the login there and renews it itself, encrypted on disk (`secrets/codex_auth.age`, its key in Windows Credential Manager); AgentMux never reads, copies or moves a token. Each sign-in goes to a folder of its own first. It becomes the login only when it is not an account already here and, for an existing ID, is the same account as before (kept as a salted fingerprint in the folder), so a login that still works is never lost to a wrong choice in the browser. A sign-in that is not kept is signed out again.

Each login folder links, with directory junctions, to the Codex app login's `sessions`, `archived_sessions`, `generated_images`, `thread-writer-locks`, `.sandbox`, `.sandbox-bin` and `.sandbox-secrets`, and to `skills`, `prompts`, `rules`, `agents` and `hooks` where they exist. It gets a copy of `config.toml` (with `cli_auth_credentials_store = "keyring"`), `AGENTS.md`, `AGENTS.override.md` and `hooks.json` at every use, so edit those in `~/.codex`. The thread database is the Codex app login's, through `CODEX_SQLITE_HOME`. Every login uses Codex's ordinary `openai` provider, so one thread continues under any of them, the Codex app login included, and all its threads stay in the Codex app's list.

Two things about Codex (0.177) shape this:

- It finds the key of the encrypted sign-in by the folder's path, so a login's folder is never renamed. Signing in again makes a new folder.
- It finds a thread by the path it was started under. So when a login is removed or signed in again, its old folder keeps its links to `sessions`, `archived_sessions` and `generated_images`, and nothing else. `agentmux uninstall --purge` leaves those links too. Deleting them by hand makes Codex refuse the threads started under that login ("no rollout found"); the conversation files themselves are in `~/.codex`.

A switch checks that the login is signed in, then writes only the selection (`codex-login`, beside the AgentMux state file). Codex workers on the default profile use it from their next turn and resume the same thread; a running turn finishes with the login it started with. Limits, cooldowns and sign-in blocks are kept per account, and a failed sign-in never falls back to another account. The account list asks Codex in every login folder for its plan usage at the same time. The Codex app and a `codex` terminal keep their own login.

What stays per login or differs:

- Plugins, memories, the model cache and sign-ins to web MCP servers are per folder. Codex keys its trust of hooks by the path of the hooks file, so it may ask again.
- A relative path in `config.toml` is read from the login's folder, except for the linked folders above.
- Windows has one set of sandbox users for all Codex homes, which is why the sandbox folders are shared. If a Codex update needs a new sandbox setup, run one turn with the Codex app login first: Codex does not set it up through linked folders.
- Turns under an added login switch off Codex's background upkeep of conversation files (compression and migration, both off by default), which locks one home only. It is left to the Codex app login.
- A worker whose folder is your user folder also reads `~/.codex` as that project's setup when you trust it in Codex, on top of the login's copy; its hooks may then run twice. AgentMux passes the sign-in store as an argument too, so the login is still the selected one.
- Codex leaves the key of a removed sign-in (`secrets|<hash>.codex`) in Windows Credential Manager. It opens nothing once the folder's encrypted file is gone.
- Codex reports an account by its email only, so one email is one account here.

An account added with AgentMux 0.8.0, which used a sign-in of AgentMux's own, is listed as **sign-in required** until it signs in once more under the same ID or is removed. Threads started under it were recorded with another model provider and cannot continue; start a new worker.

### Verification and limits

AgentMux serializes account operations. It checks that an added login is signed in before it switches to it, and leaves the selection unchanged if that fails. A verified login alone says nothing about whether the provider will answer.

After `npm run build`, these opt-in checks use real provider requests in a disposable repository. They leave the provider's test conversation in its normal history. Substitute the actual saved IDs for the other accounts. The script adds the original account as the final step.

```text
node scripts/verify-account-switch.mjs antigravity agy-1
node scripts/verify-account-switch.mjs claude claude-1 claude-2
node scripts/verify-account-switch.mjs codex chatgpt-1
```

Each turn opens a fresh execution owner, verifies the native login before and after, checks the same session ID and native transcript, and asks for random markers from all previous turns. The test compares the provider settings file before and after. It closes only its own workers and attempts restoration in a finally block. Omit saved IDs for a single-login baseline. A diagnostic `--login-only=2` skips the request at slot 2 and reports an incomplete run with exit code 2.

On Windows with agy 1.5.30, A → B → A passed all three turns. On Claude Code 2.1.346, B returned a weekly limit error on resume. A separate A → B → C → A check verified all logins and resumed on C and A, skipping the request on B. Codex CLI 0.177.3 passed the single-login baseline. Its [App Server](https://developers.openai.com/codex/app-server/) exposes login and current account inspection, but no saved-login picker. On Codex CLI 0.177.4, sign-in, one thread across three logins, usage per login, signing in again, removal and purge passed with made-up accounts and a local server, and so did the Windows sandbox with linked folders. Switching between real Codex accounts has not been run yet.

## Existing worker profiles

The ordinary CLI login is the implicit `default` profile. A named profile is pinned when a worker is created. Changing the new-worker default leaves existing workers on their original profiles.

| Provider | Existing native login | Separate profile | Usage observation |
| --- | --- | --- | --- |
| Codex | Unchanged | `CODEX_HOME`, with native file-backed sign-in in that home | Native App Server rate limits |
| Claude Code | Unchanged | `CLAUDE_CONFIG_DIR` | Headless worker events or a configured native statusline; idle may be unknown |
| Antigravity | Windows or file sign-in selected within AgentMux | No isolated Antigravity profiles | Native `usage --json`, with old CLI compatibility fallback |

## Try an isolated profile

```text
agentmux accounts add claude work "Work"
agentmux accounts login claude work
agentmux accounts status claude work --json
agentmux accounts use claude work
agentmux usage --all --json
```

The login step runs the provider's own sign-in. No OAuth token is copied or saved by AgentMux. Use `accounts use claude default` to send new workers back to the native login. A supervising host can choose a profile explicitly with `{"provider":"claude","account":"work", ...}` in the normal spawn tool, without changing the default. A named profile cannot use handoff to switch accounts. Explicitly spawn a new worker to use another account.

Isolated profiles do not share transcripts or copy provider configuration. A different identity in the same directory is blocked; sign back in as the original account or add a separate profile. Normal uninstall leaves native and isolated login directories alone. Purge refuses to delete a home that still contains an `accounts` directory.

## Data available for a later tray

`agentmux usage --all --json` reports provider, account ID, label, default selection, auth state, and the usage source and observation time when known. Keep each pool and window separate. A reset window no longer presents its old percentage; a disabled or absent window stays unknown. Claude has no supported idle refresh here. A failed quota query may retain the last observation, marked stale rather than current. Never display a percentage from an account with an identity mismatch.

## Verification still required before general release

- Run two *signed-in* isolated sessions concurrently on each supported OS and provider. Fake-provider tests model concurrent sessions, account switching, and drift; they are not proof of native keyring behavior.
- Repeat the full Claude sequence once all three accounts can answer.
- New account reports bind native-default quota to a locally salted identity key and do not adopt observations from the legacy provider-only cache. The existing single-account interfaces still use their existing cache for compatibility. An older CLI without a confirmed identity may show unknown in account reports.
- No automatic rotation or tray UI changes are included.
