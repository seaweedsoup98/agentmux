# Manual account selection on Windows

Use a native `default` worker. Wait for the provider process to exit, including any idle ACP process held by the broker. Switch in AgentMux, then send to the same worker. AgentMux keeps its workspace, transport, settings paths and native session ID. An interrupted job still requires explicit recovery in `resume` mode. A handoff starts another conversation.

### Antigravity

```text
agentmux accounts saved agy
agentmux accounts enroll agy
agentmux accounts switch agy file
agentmux accounts switch agy windows
```

The two choices are the current Windows sign-in and one additional native agy file sign-in. Enrollment requires a working Windows login and an empty file store. Authorize the second Google account in the browser. The CLI stores that login **outside Windows Credential Manager** in its own files under `~/.gemini/antigravity-cli`. Do not share or commit those files.

AgentMux stores just the selection in `agy-login` under the AgentMux home. It sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` for the file login and checks `agy login --status` with the same environment. Both use the same conversations directory. A plain agy invocation outside AgentMux and the desktop app keep the original Windows sign-in. No agy-switch installation, dashboard or token import is involved. Use a local Windows shell without SSH or a forced storage override. This behavior was tested with agy 1.5.30.

### Claude Code

```text
agentmux accounts saved claude
agentmux accounts enroll claude
agentmux accounts saved claude
agentmux accounts switch claude 2
agentmux accounts switch claude 1
```

The Windows adapter requires [cswap 1.3.0](https://github.com/realiti4/claude-swap/tree/v1.3.0) on PATH. When the current login is unsaved, enrollment first saves it. Repeat enrollment for each additional account. AgentMux opens the provider browser login and checks for a new slot. Use `--email <address>` to accept only a specific unsaved address. The helper uses a temporary directory during authorization and manages the saved credentials. Worker turns always use the original CLI configuration and projects directory.

Switching changes the shared terminal login. AgentMux reads only the helper's slot index and verifies the actual email and organization with `claude auth status`. It never uses rotation or force. The Windows Store desktop app has its own login. A bundled child is exempt from the busy check only when its path, parent and native session registration identify it as a desktop client. Standalone or unknown clients and an active desktop switcher configured to sync terminal sign-ins block switching.

### Codex

```text
agentmux accounts enroll codex            # adds chatgpt-1, chatgpt-2, ...
agentmux accounts enroll codex work       # or a chosen ID; an existing ID signs in again
agentmux accounts saved codex
agentmux accounts switch codex work
agentmux accounts switch codex default
```

`default` is the Codex app's own login (`CODEX_HOME/auth.json`), which AgentMux never signs in, out or over. Every other account comes from AgentMux's own browser sign-in, [Sign in with ChatGPT for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source): AgentMux registers its own OAuth client with PKCE on a loopback callback, validates the ID token against OpenAI's published keys, and requires the `chatgpt.tokens.use.direct` permission. It saves the registration and tokens per account as one Windows DPAPI (CurrentUser) blob under `~/.agentmux/codex-logins`, renews the one-hour access token with the rotating refresh token under a cross-process lock, and keeps the registration when renewal fails for good, so `accounts enroll codex <id>` signs the same account in again. A renewal that returns another identity is never used. ChatGPT Plus or Pro is required; enrollment checks the account's own model list before saving and revokes a sign-in it does not keep.

A turn under such an account runs `codex app-server` exactly as OpenAI documents for this flow (a `openai_chatgpt_plan` Responses provider on `https://api.openai.com/v1`, the access token only in that child's `ACCESS_TOKEN`), plus `cli_auth_credentials_store="ephemeral"` so the process never reads, renews or rewrites the Codex app login. All accounts share `CODEX_HOME`: settings, sessions and thread IDs. A renewed token restarts the app-server and resumes the same thread. Before the prompt, the thread's model and reasoning effort must be in that account's own model list; AgentMux never substitutes another. Switching waits until no AgentMux Codex turn is running, verifies the target first and leaves the selection unchanged on any failure. A failed sign-in never falls back to another account. The selection (`codex-login`) sits beside the AgentMux state file.

**Thread families.** Codex 0.177 fixes a thread's model provider when it is resumed ([thread/resume](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/README.md)). A worker started under `default` stays on the Codex app login; one started under a signed-in account moves freely between signed-in accounts (A → B → A, same thread ID and context). Crossing families fails before any prompt is sent. To switch your main account and another one on one thread, enroll the main account too and start the worker under it. Threads of signed-in accounts are recorded with that provider, so the Codex app's default thread list does not show them.

**Differences from a Codex app login turn**, from the documented preview limits and the Codex 0.177.3 source: no hosted MCP/connectors (ChatGPT apps), plugins or image generation; Responses `tool_search` is not supported on this route, and Codex 0.177.3 sends it when MCP tools are deferred; compaction is local summarization rather than remote; HTTP streaming instead of WebSocket; the model list is the account's own. Local shell, file edits and MCP servers run as usual. Usage counts against the account's ChatGPT plan; ChatGPT Plus shares its five-hour limit across all apps (see ChatGPT Settings → Usage). OpenAI allows a refresh only from the token's `earliest_refresh_at`, about 54 minutes into its hour, so a turn that is still running when its access token expires fails and needs `recover`.

```text
node scripts/verify-codex-account-switch.mjs <A> --wait-for-renewal   # restart, real renewal (waits ~1 h) and resume
node scripts/verify-codex-account-switch.mjs <A> <B>             # A -> B -> A on one thread
```

The script ends `pass` (exit 0), `fail` (1) or `inconclusive` (2). AgentMux's own account label for a turn is not proof of the identity that served it, so a two-ID run passes only with an identity verified independently for every turn; none is available yet, so it currently ends `inconclusive`.

### Verification and limits

AgentMux serializes account operations, requires a verified saved original and checks the selected login again after switching. If verification fails, it attempts restoration while the provider remains idle. Keep other account management tools idle during the operation. A verified login alone says nothing about whether the provider will answer.

After `npm run build`, these opt-in checks use real provider requests in a disposable repository. They leave the provider's test conversation in its normal history. Substitute the actual saved IDs for the other accounts. The script adds the original account as the final step.

```text
node scripts/verify-account-switch.mjs antigravity file
node scripts/verify-account-switch.mjs claude 2 3
node scripts/verify-account-switch.mjs codex
```

Each turn opens a fresh execution owner, verifies the native login before and after, checks the same session ID and native transcript, and asks for random markers from all previous turns. The test compares the provider settings file before and after. It closes only its own workers and attempts restoration in a finally block. Omit saved IDs for a single-login baseline. A diagnostic `--login-only=2` skips the request at slot 2 and reports an incomplete run with exit code 2.

On Windows with agy 1.5.30, A → B → A passed all three turns. On Claude Code 2.1.346, B returned a weekly limit error on resume. A separate A → B → C → A check verified all logins and resumed on C and A, skipping the request on B. Codex CLI 0.177.3 passed the single-login baseline. Its [App Server](https://developers.openai.com/codex/app-server/) exposes login and current account inspection, but no saved-login picker. Switching between file and keyring stores is unsafe because [saving to the keyring can remove the existing file](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/login/src/auth/storage.rs#L383-L400), so Codex accounts use AgentMux's own sign-in (above) instead of the Codex login store.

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
