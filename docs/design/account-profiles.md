# Accounts on Windows

There are two kinds of accounts:

- **Added logins** share your conversations and setup. Switch between them at any time, and the same worker continues under the new login. Every agent keeps its app's own login as it is.
- **[Isolated profiles](#isolated-profiles)** have settings and history of their own. A worker stays on the profile it was created with.

## Added logins

A switch takes effect at each worker's next turn; a running turn finishes with the login it started with. An interrupted job still requires explicit recovery in `resume` mode. A handoff starts another conversation.

AgentMux runs one account operation at a time. It checks that an added login is signed in before it switches to it, and leaves the selection unchanged if that fails. Removing a login, or signing in again under its ID, needs no running turn of that agent. The selected login cannot be removed.

### Antigravity

```text
agentmux accounts enroll agy               # adds agy-1, agy-2, ...
agentmux accounts enroll agy work          # or a chosen ID; an existing ID signs in again
agentmux accounts saved agy                # every login; --json adds its current usage
agentmux accounts switch agy work
agentmux accounts switch agy windows
```

`windows` is AGY's own login, in Windows Credential Manager. The AGY CLI and Antigravity use it, and AgentMux never signs it in, out or over. Every login you add is a folder of its own, `~/.agentmux/agy-logins/<id>`, that AGY runs in as the Windows user folder (`USERPROFILE`) with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`. AGY signs it in there once, in the browser, and renews it. AgentMux never reads, copies or moves its token.

The folder is needed because AGY keeps its file login only under `USERPROFILE`, and deletes the one in your own user folder whenever it renews the Windows login's token.

Each login folder links, with directory junctions, to `~/.gemini/config`, `~/.gemini/sandbox` and, in `~/.gemini/antigravity-cli`, `conversations`, `brain`, `implicit`, `annotations` and `knowledge`. It gets a copy of both `settings.json` files at every use, so edit those in `~/.gemini`. A worker switched to another login resumes its conversation because that folder is shared. Removing a login signs it out and deletes its folder after unlinking; the shared folders stay.

Programs that AGY starts under an added login see its folder as the user folder. `HOME` and `AGENTMUX_HOME` keep the user's own, and AgentMux started there (AGY's MCP server) restores `USERPROFILE` before it starts a broker or another agent. Use a local Windows shell without SSH or a forced storage override.

### Claude Code

```text
agentmux accounts enroll claude            # adds claude-1, claude-2, ...
agentmux accounts enroll claude work       # or a chosen ID; an existing ID signs in again
agentmux accounts saved claude             # every login; --json adds its current plan usage
agentmux accounts switch claude work
agentmux accounts switch claude default
```

`default` is the Claude Code login (`~/.claude`, or `CLAUDE_CONFIG_DIR`), which AgentMux never signs in, out or over. Every other account is a Claude Code config folder of AgentMux's own, `~/.agentmux/claude-logins/<id>`, signed in once with Claude Code's own browser sign-in (`claude auth login` with `CLAUDE_CONFIG_DIR` set to that folder). Claude Code keeps the login there and renews it itself; AgentMux never reads, copies or moves a token, so one login is never kept in two places. It lasts until Claude's own sign-in expiry (`loginExpiresAt` in `claude auth status`, also in `accounts saved claude --json`); the tray warns 7 days ahead and offers **Sign in again**. `--email <address>` fills in the address on the sign-in page. Each sign-in goes to a folder of its own first. It becomes the login only when it is not an account already here and, for an existing ID, is the same account as before (kept as a salted fingerprint in the folder), so a login that still works is never lost to a wrong choice in the browser. A sign-in that is not kept is signed out again.

Each login folder links, with directory junctions (no Developer Mode needed), to the Claude Code login's `projects`, `file-history`, `todos`, `tasks`, `plans`, `shell-snapshots`, `session-env`, `paste-cache`, `agents`, `commands`, `skills`, `hooks`, `plugins`, `output-styles` and `rules`. It gets a copy of `settings.json`, `CLAUDE.md` and `keybindings.json` at every use, so edit those in `~/.claude`. The sign-in and its `.claude.json` (user-scope MCP servers included) stay per login. Removing a login signs it out and deletes its folder after unlinking; the shared folders stay.

A switch checks that the login is signed in, then writes only the selection (`claude-login`, beside the AgentMux state file). Claude workers on the default profile use it from their next turn and resume the same session, because the conversation is in the shared `projects`; a running turn finishes with the login it started with, so nothing has to close. Claude Code 2.1.341 and later can stop before it continues a session that another account started. Once you have chosen an account in AgentMux, its workers resume with `--allow-account-switch`, so they go on. They do not when Claude Code reports an API key, because the turn could then be billed to it instead of the plan. Limits, cooldowns and sign-in blocks are kept per account. The tray and `accounts saved claude --json` ask Claude Code in every login folder for its plan usage (`get_usage`, as `/usage` does) at the same time. A Claude Code terminal outside AgentMux and the Claude desktop app keep their own login.

### Codex

```text
agentmux accounts enroll codex            # adds chatgpt-1, chatgpt-2, ...
agentmux accounts enroll codex work       # or a chosen ID; an existing ID signs in again
agentmux accounts saved codex             # every login; --json adds its current plan usage
agentmux accounts switch codex work
agentmux accounts switch codex default
```

`default` is the Codex app's own login (`~/.codex`, or `CODEX_HOME`), which AgentMux never signs in, out or over. Every other account is a Codex home of AgentMux's own, `~/.agentmux/codex-logins/<id>.<tag>`, signed in once with Codex's own browser sign-in (`codex login` with `CODEX_HOME` set to that folder). Codex keeps the login there and renews it itself, encrypted on disk (`secrets/codex_auth.age`, its key in Windows Credential Manager); AgentMux never reads, copies or moves a token. Each sign-in goes to a folder of its own first. It becomes the login only when it is not an account already here and, for an existing ID, is the same account as before (kept as a salted fingerprint in the folder), so a login that still works is never lost to a wrong choice in the browser. A sign-in that is not kept is signed out again.

Each login folder links, with directory junctions, to the Codex app login's `sessions`, `archived_sessions`, `generated_images`, `thread-writer-locks`, `.sandbox`, `.sandbox-bin` and `.sandbox-secrets`, and to `skills`, `prompts`, `rules`, `agents` and `hooks` where they exist. It gets a copy of `config.toml` (with `cli_auth_credentials_store = "keyring"`), `AGENTS.md`, `AGENTS.override.md` and `hooks.json` at every use, so edit those in `~/.codex`. The thread database is the Codex app login's, through `CODEX_SQLITE_HOME`. Every login uses Codex's ordinary `openai` provider, so one thread continues under any of them, the Codex app login included, and all its threads stay in the Codex app's list.

Leave these folders to AgentMux:

- Codex finds the key of the encrypted sign-in by the folder's path, so a login's folder is never renamed. Signing in again makes a new folder.
- Codex finds a thread by the path it was started under. So when a login is removed or signed in again, its old folder keeps its links to `sessions`, `archived_sessions` and `generated_images`, and nothing else. `agentmux uninstall --purge` leaves those links too. Deleting them by hand makes Codex refuse the threads started under that login ("no rollout found"); the conversation files themselves are in `~/.codex`.

A switch checks that the login is signed in, then writes only the selection (`codex-login`, beside the AgentMux state file). Codex workers on the default profile use it from their next turn and resume the same thread; a running turn finishes with the login it started with. Limits, cooldowns and sign-in blocks are kept per account, and a failed sign-in never falls back to another account. The tray and `accounts saved codex --json` ask Codex in every login folder for its plan usage at the same time. The Codex app and a `codex` terminal keep their own login.

What stays per login or differs:

- Plugins, memories, the model cache and sign-ins to web MCP servers are per folder. Codex keys its trust of hooks by the path of the hooks file, so it may ask again.
- A relative path in `config.toml` is read from the login's folder, except for the linked folders above.
- Windows has one set of sandbox users for all Codex homes, which is why the sandbox folders are shared. If a Codex update needs a new sandbox setup, run one turn with the Codex app login first: Codex does not set it up through linked folders.
- Turns under an added login switch off Codex's background upkeep of conversation files (compression and migration, both off by default), which locks one home only. It is left to the Codex app login.
- A worker whose folder is your user folder also reads `~/.codex` as that project's setup when you trust it in Codex, on top of the login's copy; its hooks may then run twice. AgentMux passes the sign-in store as an argument too, so the login is still the selected one.
- Codex leaves the key of a removed sign-in (`secrets|<hash>.codex`) in Windows Credential Manager. It opens nothing once the folder's encrypted file is gone.
- Codex reports an account by its email only, so one email is one account here.

## Isolated profiles

A named profile is a separate Codex or Claude Code home, pinned when a worker is created. Changing the default for new workers leaves existing workers on their original profiles.

| Provider | Separate profile | Usage in `agentmux usage --all` |
| --- | --- | --- |
| Codex | `CODEX_HOME`, with native file-backed sign-in in that home | Read from Codex |
| Claude Code | `CLAUDE_CONFIG_DIR` | The last one seen; not refreshed by this command |
| Antigravity | None | Read from AGY, for the selected login |

```text
agentmux accounts add claude work "Work"
agentmux accounts login claude work
agentmux accounts status claude work --json
agentmux accounts use claude work
agentmux usage --all --json
```

The login step runs the provider's own sign-in. No OAuth token is copied or saved by AgentMux. Use `accounts use claude default` to send new workers back to the native login. A supervising host can choose a profile explicitly with `{"provider":"claude","account":"work", ...}` in the normal spawn tool, without changing the default. A named profile cannot use handoff to switch accounts. Explicitly spawn a new worker to use another account.

Isolated profiles do not share transcripts or copy provider configuration. A different identity in the same directory is blocked; sign back in as the original account or add a separate profile. Normal uninstall leaves native and isolated login directories alone. Purge refuses to delete a home that still contains an `accounts` directory.

`agentmux usage --all --json` reports provider, account ID, label, default selection, auth state, and the source and time of the usage when known. It covers the isolated profiles, the Codex app and Claude Code logins and the selected AGY login; use `accounts saved <agent> --json` for every added login. A failed query may keep the last value, marked stale.
