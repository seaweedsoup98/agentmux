# Account profiles before the tray redesign

An account belongs to a provider. It is not a transport, a model selection, or a new password store. The ordinary CLI login is the implicit `default` profile. Creating or selecting a different account does not move or change that native login. Account choice is pinned when a worker is created; changing the new-worker default does not alter a running worker or an existing native session.

| Provider | Existing native login | Separate profile | Usage observation |
| --- | --- | --- | --- |
| Codex | Unchanged | `CODEX_HOME`, with native file-backed sign-in in that home | Native App Server rate limits |
| Claude Code | Unchanged | `CLAUDE_CONFIG_DIR` | Headless worker events or a configured native statusline; idle may be unknown |
| Antigravity | Unchanged | Windows: fresh Linux home and private session bus in a selected WSL distribution | Native `usage --json`, with old CLI compatibility fallback |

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

## Additional Antigravity accounts on Windows

Use the [official Linux Antigravity CLI](https://github.com/google-antigravity/antigravity-cli#linux--macos) inside an existing WSL distribution, with `dbus-run-session` available. The runner looks for `$HOME/.local/bin/agy` or the AgentMux-specific Linux binary in `$HOME/.local/share/agentmux/agy-runtime/agy`. A first-account Windows setup needs neither WSL nor this binary.

```text
agentmux accounts add agy secondary --wsl-distro Ubuntu
agentmux accounts login agy secondary
agentmux accounts status agy secondary --json
```

Use the authorization URL shown by Google's native login. Enter the code **in that terminal only**. No login or logout runs against the Windows account. A profile's account identity is pinned before its first worker starts. Select it explicitly with `{"provider":"antigravity","account":"secondary", ...}`, or choose it for future jobs with `agentmux accounts use agy secondary`.

AgentMux maps the Windows workspace to a Linux path for ACP and bridges its own MCP server back to Windows. It does not inherit the Windows Antigravity configuration, keyring, API credentials, or plugins into the new account. The WSL user can administer its CLI and profile files; separate profiles are an authentication boundary, not a sandbox against the machine owner. Never replace this with a Windows credential swap. Keep the WSL distro and its home backed up if a profile's native sessions matter.

## Data available for a later tray

`agentmux usage --all --json` reports provider, account ID, label, default selection, auth state, and the usage source and observation time when known. Keep each pool and window separate. A reset window no longer presents its old percentage; a disabled or absent window stays unknown. Claude has no supported idle refresh here. A failed quota query may retain the last observation, marked stale rather than current. Never display a percentage from an account with an identity mismatch.

## Verification still required before general release

- Run two *signed-in* isolated sessions concurrently on each supported OS and provider. Fake-provider tests model concurrent sessions, account switching, and drift; they are not proof of native keyring behavior.
- On Windows with AGY 1.5.28, redirecting home/app-data paths still returned the same signed-in account via `agy login --status`. The [upstream Windows profile discussion](https://github.com/google-antigravity/antigravity-cli/issues/1261) documents a shared Windows Credential Manager entry. The separate WSL runtime avoids that route rather than rewriting the Windows credential.
- New account reports bind native-default quota to a locally salted identity key and do not adopt observations from the legacy provider-only cache. The existing single-account interfaces still use their existing cache for compatibility. An older CLI without a confirmed identity may show unknown in account reports.
- There is no automatic account rotation, credential swapping, cross-account resume, or tray UI change in this branch.
