import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acpWorkerMcpServers, claudeWorkerMcpConfig, settingsPath, updateSettings } from '../src/worker-mcp.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = join(repo, 'src', 'index.ts');

function cli(home: string, ...args: string[]): Promise<{ code: number | null; json: any }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, AGENTMUX_HOME: home, AGENTMUX_STATE_PATH: join(home, 'state.json') };
    const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], { cwd: repo, env, windowsHide: true });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.once('error', reject);
    child.once('close', (code) => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code, json });
    });
  });
}

test('worker-mcp is a preference in settings.json and never creates agents.json', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-worker-mcp-'));
  try {
    const set = await cli(home, 'agents', 'worker-mcp', 'claude', 'user', '--json');
    assert.equal(set.code, 0);
    assert.deepEqual(set.json.workerMcp, { claude: 'user' });
    assert.equal(existsSync(join(home, 'agents.json')), false, 'agents.json would switch every provider to registered-only mode');
    assert.equal(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8')).workerMcp.claude, 'user');
    assert.equal((await cli(home, 'agents', 'list', '--json')).json.workerMcp.claude, 'user');

    assert.equal((await cli(home, 'agents', 'worker-mcp', 'claude', 'agentmux', '--json')).code, 0);
    assert.equal((await cli(home, 'agents', 'list', '--json')).json.workerMcp.claude, 'agentmux');
    const codex = await cli(home, 'agents', 'worker-mcp', 'codex', 'user', '--json');
    assert.equal(codex.code, 0);
    assert.deepEqual((await cli(home, 'agents', 'list', '--json')).json.workerMcp, { claude: 'agentmux', codex: 'user' });
    assert.notEqual((await cli(home, 'agents', 'worker-mcp', 'antigravity', 'user', '--json')).code, 0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('worker-spawn is a preference in settings.json and never creates agents.json', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-worker-spawn-'));
  try {
    assert.equal((await cli(home, 'agents', 'list', '--json')).json.workerSpawn, false);

    const on = await cli(home, 'agents', 'worker-spawn', 'on', '--json');
    assert.equal(on.code, 0);
    assert.equal(on.json.workerSpawn, true);
    assert.equal(existsSync(join(home, 'agents.json')), false, 'agents.json would switch every provider to registered-only mode');
    assert.equal(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8')).workerSpawn, true);
    assert.equal((await cli(home, 'agents', 'list', '--json')).json.workerSpawn, true);

    const off = await cli(home, 'agents', 'worker-spawn', 'off', '--json');
    assert.equal(off.code, 0);
    assert.equal(off.json.workerSpawn, false);
    assert.equal(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8')).workerSpawn, undefined);
    assert.equal((await cli(home, 'agents', 'list', '--json')).json.workerSpawn, false);

    assert.equal((await cli(home, 'agents', 'worker-spawn', 'invalid', '--json')).code, 2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('the Claude worker MCP config is rewritten only when it changes and comes back after deletion', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-worker-mcp-'));
  const statePath = join(home, 'state.json');
  try {
    const first = await claudeWorkerMcpConfig(statePath);
    assert.ok(first.path && !first.warning);
    const before = await readFile(first.path!, 'utf8');
    assert.deepEqual(await claudeWorkerMcpConfig(statePath), first);
    await rm(first.path!);
    const again = await claudeWorkerMcpConfig(statePath);
    assert.equal(await readFile(again.path!, 'utf8'), before);

    await updateSettings(settingsPath(statePath), (s) => { s.workerMcp = { claude: 'user' }; });
    assert.deepEqual(await claudeWorkerMcpConfig(statePath), {});
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('worker MCP servers get the worker identity but never the broker token', async () => {
  const [server] = await acpWorkerMcpServers({
    AGENTMUX_AGENT_ID: 'a_1', AGENTMUX_TEAM_ID: 't_1', AGENTMUX_STATE_PATH: '/s/state.json',
    AGENTMUX_BROKER_TOKEN: 'secret', AGENTMUX_BROKER_ENDPOINT: 'pipe', AGENTMUX_ROLE: '', PATH: '/bin',
  });
  assert.deepEqual(server.env, [
    { name: 'AGENTMUX_AGENT_ID', value: 'a_1' }, { name: 'AGENTMUX_TEAM_ID', value: 't_1' },
    { name: 'AGENTMUX_STATE_PATH', value: '/s/state.json' },
  ]);
});
