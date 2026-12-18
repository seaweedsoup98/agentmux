# Releasing agentmux to npm

## Important: package name

The unscoped npm package name `agentmux` is already owned by another project.
This repository publishes as `@jiho.ko/agentmux` while keeping the repository and CLI
command named `agentmux`.

Run:

```bash
npm run release:check
```

The release check also verifies the published package name and exact matching
version in the native plugin launchers. Use the stable direct setup path for
local candidates; marketplace installation references published releases.

## Initial publication

Version 0.1.0 has been published as `@jiho.ko/agentmux`.

PowerShell requires the scoped package argument to be quoted when typing commands
directly:

```powershell
npm view '@jiho.ko/agentmux' version
npx -y '@jiho.ko/agentmux@latest' --version
```

POSIX shells also accept the same quoted form, so documentation should prefer it.

## Configure trusted publishing after the first release

In npm package settings, add a GitHub Actions trusted publisher:

- GitHub owner: `seaweedsoup98`
- Repository: `agentmux`
- Workflow filename: `publish.yml`
- Allow direct `npm publish`

The workflow already has `id-token: write` and runs on GitHub-hosted Ubuntu with
Node 24. Future releases can then be published from **Actions → Publish npm package**
without storing a long-lived npm token.

Use `dry_run=true` first. Set it to false only for an intended release.

## Automatic releases from main

Publishing no longer requires pressing the **Run workflow** button for normal stable releases.

A push to `main` that changes `package.json` automatically runs
`.github/workflows/publish.yml`. The workflow publishes only when:

- `package.json.version` is a stable `x.y.z` version,
- that exact version is not already present on npm,
- the version is newer than the current npm `latest`, and
- `CHANGELOG.md` contains a matching `## x.y.z` section.

If the current version is already published, the workflow succeeds but skips the
publish step. Registry/network errors are treated as failures rather than as evidence
that a version is unpublished.

The manual **Run workflow** entry remains available for dry-run validation or
exceptional releases.

### Normal release flow

On a `release/v<x.y.z>` branch:

```bash
npm version patch --no-git-tag-version
```

(or use `minor` / `major`). The npm `version` lifecycle automatically syncs
the Codex, Claude Code and Antigravity plugin manifests, the Claude marketplace entry,
and the tray project and manifest to the same version.
Then rename `## Unreleased` in `CHANGELOG.md` to `## <x.y.z>` and add a new empty
`## Unreleased`, run `npm run check` and `npm run release:check`, and squash-merge the
PR into `main` with passing CI.

After the merge:

```text
package.json version change on main
  -> Publish npm package workflow
  -> check/test/build/release validation
  -> npm registry version check
  -> npm publish through Trusted Publishing
  -> wait until npm serves the version and its tarball (up to 20 minutes)
  -> annotated tag v<x.y.z> and GitHub release "AgentMux <x.y.z>" from CHANGELOG.md
  -> MCP Registry entry io.github.seaweedsoup98/agentmux from server.json (GitHub OIDC)
```

No workflow button or npm login is required. npm processes a new version for a few minutes
before it serves it (0.9.0: 9 minutes until its tarball), so the workflow waits for it
(`scripts/wait-for-npm.mjs`) before the steps that read it from npm. If the wait, tag, release
or registry step fails after npm published, run the workflow again: it skips the npm publish
and creates only what is missing. A re-run while npm still processes the version finds no
version, tries to publish it again, and goes on to the wait when npm answers that it has it.

## Version release checklist

Branch, version and tag rules are in [DEVELOPMENT.md](DEVELOPMENT.md); the release steps there are the short form of this checklist.

1. On a `release/v<x.y.z>` branch, bump `package.json.version` with `npm version <minor|patch> --no-git-tag-version`, and the tray project version by hand.
2. Rename `## Unreleased` in `CHANGELOG.md` to the matching `## <x.y.z>` section and add a new empty `## Unreleased`.
3. Run `npm run check` and `npm run release:check`, and the full CI suite.
4. Run real-provider E2E for the installed provider set when the runtime changed materially.
5. Squash-merge the release PR to `main`; npm publishing starts automatically.
6. Verify a clean-machine install using the exact npm package name (quote scoped names in PowerShell).
7. Check that the GitHub release `v<x.y.z>` exists and is marked Latest, and that the MCP Registry lists the version. The publish workflow creates both; if it does not, see DEVELOPMENT.md, Releases.
