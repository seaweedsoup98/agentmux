# Installing AgentMux

[README](../README.md) · **Install** · [Reference](reference.md) · [Access and safety](access.md) · [Operations](operations.md)

## Requirements

- Node.js 20+
- Provider CLIs are optional. Install only the workers you plan to use: `codex`, `claude` and/or `agy`.
- Git is needed only for worktree isolation and integration.

A valid installation can be Codex + Antigravity only, Claude Code only, or AgentMux with no provider installed yet.

## Recommended: global install and direct MCP

```bash
npm install -g '@jiho.ko/agentmux@latest'
agentmux setup
agentmux doctor
```

The quotes around the scoped package are intentional: the commands paste unchanged into PowerShell as well as POSIX shells.

Interactive setup detects installed Codex, Claude Code and Antigravity hosts and asks which ones to configure. Non-interactive examples:

```bash
agentmux setup --hosts codex,claude,antigravity
agentmux setup --hosts codex,antigravity
agentmux setup --hosts claude
agentmux setup --yes
agentmux setup --hosts codex,antigravity --dry-run
```

`--hosts` accepts `codex`, `claude` (or `claude-code`) and `antigravity` (or `agy`). `--dry-run` shows the changes without modifying host configuration; `--yes` configures every detected host without prompting.

Setup registers AgentMux through each host's native configuration path:

- Codex: `codex mcp add`
- Claude Code: user-scoped `claude mcp add` (an existing Claude Code user entry is updated in place and keeps its env)
- Antigravity: merges only `mcpServers.agentmux` into `~/.gemini/config/mcp_config.json`; existing MCP entries and unrelated JSON keys are preserved

The direct MCP path also installs the personal orchestration skills and the AGY read-only agent.

Setup then registers each installed agent as a worker. It reads the model list without a prompt; interactively you pick a default model and one of that model's thought levels, otherwise the agent's current model is used. An agent that is already registered is kept, and a catalog written by an older AgentMux is probed again. Setup reads Claude quota from Claude Code itself; only a Claude Code too old to report it gets the offer of the statusline feed (`agentmux usage claude-statusline install`). Setup also offers the Windows tray, and ends with a readiness summary per agent: registered, default model and level valid together, signed in, and whether quota is tracked or the one step that would track it. `agentmux agents check` prints the same summary later.

The Claude Code statusline is set only when you answer yes or pass the flag. `--yes` installs the tray and starts it with Windows; add `--no-tray-autostart` or `--no-tray` if you do not want that:

| Flag | Effect |
| --- | --- |
| `--no-agents` | Skip agent registration |
| `--claude-statusline` / `--no-claude-statusline` | Set the AgentMux statusline in Claude Code (only if none is set), or do not ask |
| `--claude-channel` / `--no-claude-channel` | Ignored, with a warning: channel push was removed. Accepted until the next minor version |
| `--tray` / `--no-tray` | Install the Windows tray, or do not ask (`--yes` installs it; Windows only) |
| `--tray-autostart` / `--no-tray-autostart` | Start the tray with Windows, or do not (Windows only) |

A provider can be configured without login (setup reports "login needed" for it and still succeeds); inference still requires valid authentication and usage. A CLI that is installed but fails to start is reported and not configured. **Setup does not install provider CLIs, log in, change billing, grant tool approvals or store credentials.**

Running setup again changes only what is out of date, and refreshes installed native plugins. Before it changes a config file it shares with a host (Codex `config.toml`, `~/.claude.json`, Claude Code `settings.json`, AGY `mcp_config.json`), it keeps a copy under `~/.agentmux/backups/`, the newest 2 per file. Setup also stops an idle broker of an older AgentMux (never a busy one), and when it changed anything it ends by asking you to fully quit and reopen your hosts. From an AgentMux 0.6 install it renames the tray's Start menu shortcut and autostart value, removes `AGENTMUX_CLAUDE_CHANNEL` from host configs, and lists the old `*.agentmux-backup-*` files next to your configs, deleting them only if you say so.

The tray and the Claude statusline keep running AgentMux after setup ends, so they are installed only from a global install; run through npx, setup says so and skips them. Commands that setup prints use the form you ran it with (`agentmux ...` or `npx -y "@jiho.ko/agentmux@<version>" ...`).

### Existing plugins

If an AgentMux plugin is enabled for a host, setup refreshes the plugin instead of adding a direct entry, so the tools are not registered twice. To switch to direct MCP, disable only the old AgentMux plugin first. Native plugins remain optional; the installer falls back to direct MCP only when a fresh listing confirms no conflicting plugin. Prefer direct setup on Windows.

### After setup

1. Fully restart the native hosts (quit the process, not only the window).
2. Use the host's own approval UI to allow only the AgentMux tools you need.
3. Ask a normal question, such as "Create an AGY subagent to review this code."

AgentMux's MCP server starts when the host launches, and the broker starts with the first job a host dispatches. No startup service or manual broker launch is required, also after a reboot. Interrupted execution is not replayed automatically.

Check the machine at any time:

```bash
agentmux status          # installed items, broker, hosts to restart
agentmux doctor
agentmux doctor --json
```

`status` and `doctor` read host config files to see what is registered; they never run a host's `mcp list` or `mcp get`, which would start every MCP server you configured.

## Upgrade

```bash
agentmux update --check          # the running and latest versions (npm's answer is kept for 6 hours)
agentmux update                  # asks, then installs the latest version and refreshes what setup installed
```

`agentmux update` works from a global install. It runs `npm install -g "@jiho.ko/agentmux@<latest>"` with your npm config, then the new version's `agentmux setup --refresh`: that updates only what is already installed and out of date (host entries, skills, the Codex `env_vars`, the statusline AgentMux set, the tray, which keeps its autostart setting), asks nothing, installs nothing new and leaves agent registrations alone. It also stops an idle older broker and does the 0.6 cleanup, like setup. Without a terminal, only `--yes` updates. Through npx there is nothing to update (npx runs the version you name), and a source checkout updates with git. Doing it by hand is the same: `npm install -g "@jiho.ko/agentmux@latest"`, then `agentmux setup`. Either way, fully quit and reopen your hosts afterwards.

The Windows tray shows **Update AgentMux to x.y.z** when a newer version is published (it checks at most every 6 hours, in the background) and runs `agentmux update --yes` in a console window after you confirm.

### The agents' own CLIs

AgentMux runs Codex, Claude Code and AGY, but does not update them. A newer CLI can bring new models (Codex 0.177 did), so AgentMux checks for them:

```bash
agentmux agents update --check   # installed and latest versions (npm's answer is kept for 6 hours)
agentmux agents update codex     # runs `codex update` (likewise `claude update`, `agy update`)
agentmux agents update codex claude   # one after another
```

Codex and Claude Code are checked against npm (`@openai/codex`, `@anthropic-ai/claude-code`; Claude Code follows its `autoUpdatesChannel`). AGY publishes no version to compare with, so it is only updated when you ask. `agents update` refuses while that agent has running or queued jobs. The tray's **Update all** updates every agent with a newer version this way, without a window. When the version changes, it reads a registered agent's model list again; AgentMux also does that by itself the next time it sees another installed version, and the next turn starts a fresh agent process on the new version.

## Without a global install (npx)

If you prefer not to install globally, run setup through npx:

```bash
npx -y '@jiho.ko/agentmux@latest' setup
```

When setup runs from an npx cache, it pins the exact package version using a stable npm launcher rather than an ephemeral cache directory. A local checkout or global installation uses the absolute Node and built entry paths. Update deliberately: close old hosts and stop the idle old broker before switching runtimes (see [Upgrading](operations.md#upgrading)).

## Native plugins (optional)

The repository ships optional native plugin bundles for Codex/OpenAI, Claude Code and Antigravity. To use a native plugin instead of direct setup:

```bash
npx -y '@jiho.ko/agentmux@latest' plugins install
```

`agentmux plugins` shows the installation paths and `agentmux plugins status` shows native-plugin and direct-MCP status.

### Codex / OpenAI

Manual equivalent:

```bash
codex plugin marketplace add seaweedsoup98/agentmux --ref main
codex plugin add agentmux@agentmux
```

The repository marketplace is `.agents/plugins/marketplace.json`; the plugin bundle is `plugins/codex`.

### Claude Code

Manual equivalent:

```bash
claude plugin marketplace add seaweedsoup98/agentmux@main --scope user
claude plugin install agentmux@agentmux --scope user
claude plugin enable agentmux@agentmux --scope user
```

The Claude marketplace is `.claude-plugin/marketplace.json`; the plugin bundle is `plugins/claude`.

### Antigravity

The universal installer stages the npm-bundled plugin automatically. From a repository checkout, the manual equivalent is:

```bash
agy plugin install ./plugins/antigravity
```

The plugin bundle is `plugins/antigravity`.

All three native plugins bundle the orchestration skill and pin their matching published MCP runtime version. Direct MCP registration and native plugin installation are alternative integration methods; use `--replace-mcp` when migrating to avoid duplicate tool surfaces:

```bash
agentmux plugins install --hosts codex,antigravity --replace-mcp
```

## Approving the background wait in Claude Code

Claude Code receives results through a background `agentmux wait` command (see [How results arrive](reference.md#how-results-arrive)) and may ask before running it. Add the allow rule `Bash(agentmux wait:*)` to approve it once. The command starts with `agentmux wait` when the first `agentmux` on your PATH is the same install as the MCP server; otherwise it names that install's `node` and entry file.

## Windows tray (optional)

```bash
agentmux tray install            # add --autostart to start with Windows
```

`agentmux tray uninstall` removes it and `agentmux tray start` starts it. See [Windows tray](operations.md#windows-tray) for what the menu shows.

## Uninstall

Remove what setup installed first, then the package, in this order:

```bash
agentmux uninstall
npm uninstall -g '@jiho.ko/agentmux'
```

Once the package is gone there is no `agentmux` to run. If you removed it first, run the first step through npx:

```bash
npx -y '@jiho.ko/agentmux@latest' uninstall
```

`agentmux uninstall` shows what it will remove, keep and stop, and asks once. `--yes` skips the question and `--dry-run` only shows the plan; without a terminal it changes nothing unless you pass `--yes`. It removes:

- the AgentMux entry in each host's MCP config, the skills and the Antigravity worker profile;
- AgentMux's variables in Codex `env_vars`, and the Claude Code statusline if AgentMux set it;
- the Windows tray (its files, autostart value and Start menu shortcut) and the AgentMux 0.6 backup files next to your configs. `~/.agentmux/backups/` stays, with the copies of the configs uninstall changes, until `--purge`.

Your own statusline, other MCP servers, other `env_vars`, Run values and shortcuts stay. An enabled native AgentMux plugin is removed with the host's own command (Claude Code, Antigravity); for Codex it prints what to remove from `config.toml`.

It also stops an idle broker. A busy one keeps running, its jobs are listed, and it exits by itself when they end. Worktrees that workers made in your repositories are removed when no work is left in them: no job queued, running or to recover, no uncommitted changes, and no commits that were never applied. Worktrees with work are kept and listed with the worker and what is left, so you can apply or discard that work.

`--purge` also deletes `~/.agentmux` (state, logs, backups, tray files). It runs only once the broker is stopped, and not while worktrees with work are kept there unless you add `--force`. It also stops while there are isolated profiles in `~/.agentmux/accounts`: back them up or delete them first. If you added Codex logins, folder links stay in `~/.agentmux/codex-logins`; Codex needs them to open the threads started under those logins. The command exits 1 when something could not be removed, and prints the npm step last when AgentMux is installed globally (run through npx, there is none).

## Local checkout for development

```bash
git clone https://github.com/seaweedsoup98/agentmux.git
cd agentmux
npm install
npm run build
npm link
agentmux setup
```

Run the MCP server over stdio from the checkout:

```bash
npm run dev
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for branch, test and release rules.
