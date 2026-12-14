# Account profiles before the tray redesign

An account belongs to a provider. It is not a transport, a model selection, or a new password store. The ordinary CLI login is the implicit `default` profile. Creating or selecting a different account does not move or change that native login. Account choice is pinned when a worker is created; changing the new-worker default does not alter a running worker or an existing native session.

| Provider | Existing native login | Separate profile | Usage observation |
| --- | --- | --- | --- |
| Codex | Unchanged | `CODEX_HOME`, with native file-backed sign-in in that home | Native App Server rate limits |
| Claude Code | Unchanged | `CLAUDE_CONFIG_DIR` | Headless worker events or a configured native statusline; idle may be unknown |
| Antigravity | Shared, manually selected native Windows login | No isolated Antigravity profiles | Native `usage --json`, with old CLI compatibility fallback |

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

## Native Antigravity switching on Windows

The user-facing entry point is AgentMux, with no OAuth or token handling implemented by AgentMux.
Install the separately distributed agy-switch Windows console executable on PATH, or set
`AGENTMUX_AGY_SWITCH_PATH` to its absolute path. The tested portable 4.10.20 location under
`%LOCALAPPDATA%` is also recognized. The binary is not redistributed in AgentMux.

```text
agentmux accounts enroll agy    # Add Account and personally authorize each Google account
agentmux accounts saved agy
agentmux accounts switch agy <saved-account-id>
```

Close running Antigravity/agy processes before a switch. AgentMux requires the original login to
match one saved account, explicitly requests the helper's CLI-only switch, checks native login
status instead of the helper's cached selection, and attempts to restore the original if validation
fails. Antigravity App may see the new shared account the next time it starts. No WSL, automatic
rotation, parallel Antigravity profiles, or third-party quota refresh is involved. AgentMux does
not copy, export, or read OAuth secrets. This preserves ordinary Windows workspace and session paths.

## Data available for a later tray

`agentmux usage --all --json` reports provider, account ID, label, default selection, auth state, and the usage source and observation time when known. Keep each pool and window separate. A reset window no longer presents its old percentage; a disabled or absent window stays unknown. Claude has no supported idle refresh here. A failed quota query may retain the last observation, marked stale rather than current. Never display a percentage from an account with an identity mismatch.

## Verification still required before general release

- Run two *signed-in* isolated sessions concurrently on each supported OS and provider. Fake-provider tests model concurrent sessions, account switching, and drift; they are not proof of native keyring behavior.
- Verify actual Antigravity A → B → A with two saved Google accounts, fresh native login observations and the original conversation visible again. Unit tests simulate the switch and restoration; they do not exercise a live credential write.
- New account reports bind native-default quota to a locally salted identity key and do not adopt observations from the legacy provider-only cache. The existing single-account interfaces still use their existing cache for compatibility. An older CLI without a confirmed identity may show unknown in account reports.
- There is no automatic account rotation, credential swapping, cross-account resume, or tray UI change in this branch.
