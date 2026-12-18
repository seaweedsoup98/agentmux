import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

async function json(path: string) {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

test('native plugin marketplaces point at bundled agentmux plugins', async () => {
  const codexMarketplace = await json(join('.agents', 'plugins', 'marketplace.json'));
  const claudeMarketplace = await json(join('.claude-plugin', 'marketplace.json'));

  assert.equal(codexMarketplace.name, 'agentmux');
  assert.equal(claudeMarketplace.name, 'agentmux');

  const codexPlugins = codexMarketplace.plugins as Array<Record<string, unknown>>;
  const claudePlugins = claudeMarketplace.plugins as Array<Record<string, unknown>>;

  assert.equal(codexPlugins[0]?.name, 'agentmux');
  assert.deepEqual(codexPlugins[0]?.source, {
    source: 'local',
    path: './plugins/codex',
  });
  assert.equal(claudePlugins[0]?.name, 'agentmux');
  assert.equal(claudePlugins[0]?.source, './plugins/claude');
});

test('all native plugin bundles launch the published agentmux package', async () => {
  const packageVersion=(await json('package.json')).version;
  const paths = [
    join('plugins', 'codex', 'mcp.json'),
    join('plugins', 'codex', '.mcp.json'),
    join('plugins', 'claude', '.mcp.json'),
    join('plugins', 'antigravity', 'mcp_config.json'),
  ];

  for (const path of paths) {
    const value = await json(path);
    const servers = value.mcpServers as Record<
      string,
      { command: string; args: string[]; type?: string }
    >;
    assert.equal(servers.agentmux?.command, 'npx');
    assert.deepEqual(servers.agentmux?.args, ['-y', '@jiho.ko/agentmux@'+packageVersion]);
    if (path.endsWith(join('codex', 'mcp.json'))) {
      assert.equal(servers.agentmux?.type, 'stdio');
      assert.equal(
        value.$schema,
        'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      );
    }
  }
});

test('plugin manifests keep the integration surface intentionally small', async () => {
  const portableCodex = await json(join('plugins', 'codex', 'plugin.json'));
  const codex = await json(
    join('plugins', 'codex', '.codex-plugin', 'plugin.json'),
  );
  const claude = await json(
    join('plugins', 'claude', '.claude-plugin', 'plugin.json'),
  );
  const antigravity = await json(
    join('plugins', 'antigravity', 'plugin.json'),
  );

  assert.equal(
    portableCodex.$schema,
    'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  );
  assert.equal(portableCodex.name, 'agentmux');
  assert.equal(codex.name, 'agentmux');
  assert.equal(codex.mcpServers, './.mcp.json');
  assert.equal(claude.name, 'agentmux');
  assert.equal(claude.mcpServers, './.mcp.json');
  assert.equal(antigravity.name, 'agentmux');
});


test('Antigravity bundle includes a command-free read-only reviewer agent', async () => {
  const source = await readFile(
    join('plugins', 'antigravity', 'agents', 'agentmux-readonly.md'),
    'utf8',
  );

  assert.match(source, /name:\s*agentmux-readonly/);
  // Read-only tools only, with no command execution or file writes. AGY CLI 1.5 gives a worker read_file
  // alone of these (the rest are allowed for when it offers them), so the profile does not promise more.
  assert.match(source, /- read_file/);
  assert.match(source, /do not guess paths/);
  assert.match(source, /- list_dir/);
  assert.match(source, /- grep_search/);
  assert.match(source, /- find_by_name/);
  assert.doesNotMatch(source, /- view_file/);
  assert.doesNotMatch(source, /- run_command/);
  assert.doesNotMatch(source, /- write_file/);
  assert.doesNotMatch(source, /- edit_file/);
  assert.doesNotMatch(source, /- write_to_file/);
  assert.doesNotMatch(source, /- replace_file_content/);
  assert.doesNotMatch(source, /- multi_replace_file_content/);
  assert.match(source, /commandExecutionPolicy:\s*off/);
});
