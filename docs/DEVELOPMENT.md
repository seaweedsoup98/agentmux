# Development rules

Branch, version, merge and release rules for AgentMux. They apply to people and to coding agents (Claude Code, Codex, AGY) working in this repository. Releasing to npm is described in [RELEASING.md](RELEASING.md).

## Branches

`main` is the only long-lived branch. It must always build, pass CI and be releasable: a version bump merged into `main` publishes to npm (see Releases).

Work happens on short-lived branches cut from `main`:

| Branch | Use |
|---|---|
| `<type>/<slug>` | One change, merged by one PR. `<type>` is the commit type of the change: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`. `<slug>` is lowercase words joined by `-` (`fix/broker-stop-retry`). |
| `claude/<slug>` | A branch the Claude desktop app names for a session. Treated like `<type>/<slug>`. |
| `release/v<x.y.z>` | Only the version bump and the changelog cut for one release (Releases). |
| `worktree-agent-<id>` | Local work of an agent in `.claude/worktrees/`. Never pushed, never brought into `main` directly. Its commits are brought into the task branch that started the agent by fast-forward, rebase or cherry-pick (no merge commit), then the worktree and branch are removed. |

Rules:

- Keep a branch to one PR. Do not develop a version on a long-lived version branch (`feat/v0.3`, `feat/lean-0.5` were the last ones). Larger work lands in several PRs to `main`, each recorded under `## Unreleased` in `CHANGELOG.md`.
- Rebase on `main` instead of merging `main` into a branch.
- Delete a branch when its PR is merged or closed, remotely and locally. After a squash or rebase merge Git does not see the branch as merged, so check that the PR shows merged, then `git fetch --prune` and `git branch -D <branch>`. Remove agent worktrees with `git worktree remove` once their commits are on the task branch.

## Commits

Commit subjects use conventional types: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`, `ci:`, `release:`. Write what changed for a user of AgentMux, in the imperative or as a statement ("results come to the host instead of a wait loop"). Each commit should build and pass its tests on its own.

## Merging

- **Squash merge** is the default: one PR, one commit on `main`, subject `<type>: <summary> (#<pr>)`.
- **Rebase merge** for a PR whose commits are each a self-contained conventional commit on a linear branch, so `main` keeps them for bisect and revert. The branch must contain no merge commits.
- **No merge commits** on `main` from now on. `main` stays linear.
- A PR merges only with passing CI.

## Versions

AgentMux follows Semantic Versioning. While the version is `0.x`:

- **Minor** (`0.5.0`): new user-facing features, and any breaking change: an MCP tool, parameter or reply field removed or changed, a CLI command or flag changed, a state or registry format that older versions cannot read.
- **Patch** (`0.5.1`): backwards-compatible fixes, packaging and documentation-only releases.

`1.0.0` is decided explicitly; until then breaking changes ride on minor versions and are listed in the changelog.

`package.json` stays at the last published version during development. The bump happens only in a `release/v<x.y.z>` PR. These carry the same version:
- `package.json`;
- the plugin manifests (Codex, Claude Code and Antigravity), plugin MCP launchers and Claude marketplace entry, the MCP Registry entry (`server.json`, whose `name` is `package.json`'s `mcpName`), the tray project (`tray/windows/AgentMuxTray.csproj`) and the tray's `app.manifest`, which `npm version` updates through `scripts/sync-version.mjs`. `npm run release:check` fails when one of them differs.

`0.2.0` was never published; its changelog section was released as part of `0.3.0`.

## Changelog

`CHANGELOG.md` starts with `## Unreleased`. Every PR that changes behaviour adds its entry there, written for users. The release PR renames it to `## <x.y.z>` and opens a new empty `## Unreleased`.

## Releases

1. From `main`, create `release/v<x.y.z>`.
2. `npm version <minor|patch> --no-git-tag-version`. This syncs the plugin manifests and the tray project.
3. Rename `## Unreleased` to `## <x.y.z>` in `CHANGELOG.md` and add a new `## Unreleased`.
4. `npm run check` and `npm run release:check`. Run the real-provider E2E when the runtime changed materially (see RELEASING.md).
5. Open the PR (`release: <x.y.z>`), squash-merge it with passing CI. The push to `main` publishes to npm. The same workflow waits until npm serves the version (`scripts/wait-for-npm.mjs`, a few minutes), then tags the commit `v<x.y.z>` and creates the GitHub release `AgentMux <x.y.z>` from the `## <x.y.z>` section of `CHANGELOG.md` (`scripts/github-release.mjs`), and publishes `server.json` to the [MCP Registry](https://registry.modelcontextprotocol.io) through GitHub OIDC.
6. If the tag, the GitHub release or the MCP Registry entry is missing after npm has the version (the wait gives up after 20 minutes), run the workflow again: re-run the failed job, or **Actions → Publish npm package → Run workflow** on `main` with `dry_run` off. It skips the npm publish and creates only what is missing. With push rights, `node scripts/github-release.mjs <x.y.z>` does the same from a checkout; `--dry-run` shows what it would do.

Tags are annotated, `v<x.y.z>`, on the first-parent commit of `main` that set that version in `package.json`, which is the commit that published it. An existing tag is never moved. `v0.1.0` to `v0.4.0` have tags but no GitHub releases; `v0.2.0` has no tag.

## Repository settings

- Pull requests merge by squash or rebase only. A squash commit takes the PR title. Head branches are deleted on merge.
- `main` is protected, for admins too: changes come through a pull request whose CI passes (`test` on Ubuntu and Windows with Node 20, 22 and 24, `tray`, `package`), history stays linear, and force pushes and deletion are refused.
- CI and publishing install from `package-lock.json` with `npm ci`. Commit the lockfile with every dependency change.
