import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { CLI_TABLE } from '../src/cli/commands.js';

// The CLI list in docs/reference.md names every command a user can run, and nothing else.

const PATH_WORD = /^[a-z][a-z-]*(\|[a-z][a-z-]*)*$/;

/** Command paths of the `## CLI` text block: `agentmux tray uninstall|start` gives `tray uninstall`
 * and `tray start`; bare `agentmux` (the MCP server) gives ''. */
async function documentedPaths(): Promise<string[]> {
  const doc = await readFile(new URL('../docs/reference.md', import.meta.url), 'utf8');
  const section = doc.split(/^## CLI[ \t\r]*$/m)[1];
  assert.ok(section, 'docs/reference.md has a "## CLI" section');
  const block = /```text\r?\n([\s\S]*?)```/.exec(section)?.[1];
  assert.ok(block, 'the CLI section has a text block');
  const paths: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line.startsWith('agentmux')) continue;
    // The command and its arguments, then two or more spaces, then what it does.
    const words = line.split(/ {2,}/)[0].trim().split(/\s+/).slice(1);
    let expanded: string[][] = [[]];
    for (const word of words) {
      if (!PATH_WORD.test(word)) break;
      expanded = expanded.flatMap((prefix) => word.split('|').map((alt) => [...prefix, alt]));
    }
    paths.push(...expanded.map((path) => path.join(' ')));
  }
  return paths;
}

test('every command a user can run is in the CLI list of docs/reference.md', async () => {
  const documented = new Set(await documentedPaths());
  const runnable = CLI_TABLE.commands.filter((command) => command.run).map((command) => command.path.join(' '));
  assert.ok(runnable.includes('status') && runnable.includes('cancel'));
  assert.deepEqual(runnable.filter((path) => !documented.has(path)), []);
});

test('every command in the CLI list of docs/reference.md exists', async () => {
  const known = new Set(['']);
  for (const command of CLI_TABLE.commands) {
    for (const path of [command.path, ...(command.aliases ?? [])]) known.add(path.join(' '));
  }
  const documented = await documentedPaths();
  assert.ok(documented.length > 10);
  assert.deepEqual(documented.filter((path) => !known.has(path)), []);
});
