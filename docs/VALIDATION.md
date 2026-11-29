# Release validation (0.2.0)

## Zero-quota checks

```sh
npm install
npm run check
npm run release:check
```

CI checks fake providers, TypeScript, the build and npm packaging on Windows and Ubuntu with Node 20, 22 and 24. This does not establish real-provider interoperability.

## Live provider checks (uses subscription quota)

1. Build this checkout with `npm run build`.
2. In the selected providers, configure the AgentMux MCP server to use the candidate's absolute `dist/index.js` path with `node`. Temporarily disable the existing AgentMux MCP registration to avoid duplicate tools or launching the published @latest version. Use disposable provider profiles when possible. Do not overwrite personal configuration without backing it up.
3. For Antigravity, refresh the bundled `agentmux-readonly` custom agent from this checkout. Use the provider's permission settings to allow AgentMux MCP tools and deny unrelated write-capable MCP tools. Do not disable global permission enforcement. Ensure the CLI supports stream-json stdin.
4. Fully restart the host processes, and run:

```sh
npm run e2e:real -- --providers codex,antigravity
npm run e2e:real:mcp -- --providers codex,antigravity
```

Include `claude` in the list if installed and authenticated. The second command verifies both directions of each selected provider pair. It uses disposable state and a temporary repository; a successful response alone is insufficient. The harness checks actual child creation, attribution, acknowledged messages, completed delegation, and continuity of the native session ID. The parent/child must themselves call the tools. If permission or environment propagation prevents MCP use, report failure instead of falling back to harness-impersonated calls.

On Windows, additionally confirm actual process-tree termination after cancellation, provider read-only refusal for writes, and the absence of orphaned provider processes. Process-tree termination is best-effort; OS/provider sandboxing remains distinct from AgentMux's orchestration checks.

## Release gate

Keep the PR as a draft until CI and actual provider round trips pass. Merging the version bump into main triggers npm publishing. Close old AgentMux hosts and let the previous broker exit before upgrading; protocol 2 refuses incompatible brokers.

No new runtime dependency, dashboard, tmux, database, or standalone model API is required. Benchmark real cold/warm latency and RSS/CPU before considering more infrastructure or replacing MCP.
