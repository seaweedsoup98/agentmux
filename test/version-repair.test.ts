import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerExecutionController, existingBroker, stopIdleBroker } from '../src/broker-client.js';
import { BROKER_PROTOCOL, agentmuxVersion, brokerEndpoint, brokerTokenPath, ensureBrokerToken } from '../src/broker-protocol.js';
import { hostAgentmuxTarget, tomlServer } from '../src/host-targets.js';
import { backupFolder } from '../src/install/files.js';
import { createInstallContext, mcpItems } from '../src/install/items.js';

/** A stand-in for an AgentMux 0.2 broker: protocol 5, no version, and stop-idle support. */
async function oldBroker(statePath: string, busy: boolean) {
  const token = await ensureBrokerToken(brokerTokenPath(statePath));
  const canonical = process.platform === 'win32' ? join(await realpath(join(statePath, '..')), 'state.json') : statePath;
  const endpoint = brokerEndpoint(canonical);
  const seen: string[] = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      seen.push(request.type);
      const owner = { pid: 4242, instanceId: 'b_old', persistent: true, mode: 'broker' };
      if (request.type === 'stop-idle') {
        socket.end(JSON.stringify({ id: request.id, ok: true, owner, stopped: !busy }) + '\n');
        if (!busy) server.close();
        return;
      }
      socket.end(JSON.stringify({ id: request.id, ok: true, owner, protocol: 5 }) + '\n');
    });
  });
  if (process.platform !== 'win32') await rm(endpoint, { force: true });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  return { seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('a host replaces an idle broker of the old protocol; observers and busy brokers are left alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-version-'));
  const statePath = join(root, 'state.json');
  const busy = await oldBroker(statePath, true);
  try {
    // The tray and doctor only report the mismatch, naming the old broker.
    await assert.rejects(existingBroker(statePath), /protocol 5, pid 4242.*this is AgentMux/);
    assert.ok(!busy.seen.includes('stop-idle'));
    // A host does not stop a broker with pending work: it says so and starts nothing.
    await assert.rejects(BrokerExecutionController.create(statePath), /older AgentMux broker \(an AgentMux broker with protocol 5, pid 4242\) is busy.*left it running/);
  } finally {
    await busy.close();
  }

  const idle = await oldBroker(statePath, false);
  try {
    const execution = await BrokerExecutionController.create(statePath);
    assert.ok(idle.seen.includes('stop-idle'));
    assert.notEqual(execution.owner!.pid, 4242);
    assert.equal(BROKER_PROTOCOL, 7);
  } finally {
    await stopIdleBroker(statePath).catch(() => undefined);
    await idle.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('host registrations are checked against this AgentMux version', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-hosts-'));
  try {
    const old = join(home, 'old-checkout');
    await mkdir(join(old, 'dist'), { recursive: true });
    await writeFile(join(old, 'dist', 'index.js'), '');
    await writeFile(join(old, 'package.json'), JSON.stringify({ name: '@jiho.ko/agentmux', version: '0.2.0' }));
    const oldEntry = join(old, 'dist', 'index.js');

    await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { agentmux: { command: 'node', args: [oldEntry] } } }));
    const claude = await hostAgentmuxTarget('claude', home);
    assert.equal(claude.status, agentmuxVersion() === '0.2.0' ? 'current' : 'other_version');
    assert.equal(claude.version, '0.2.0');

    await mkdir(join(home, '.codex'));
    const toml = '[mcp_servers.agentmux]\nenv_vars = ["AGENTMUX_AGENT_ID"]\ncommand = "C:\\\\Program Files\\\\nodejs\\\\node.exe"\nargs = [' +
      JSON.stringify(join(home, 'gone', 'dist', 'index.js')) + ']\n\n[windows]\nsandbox = "elevated"\n';
    await writeFile(join(home, '.codex', 'config.toml'), toml);
    const codex = await hostAgentmuxTarget('codex', home);
    assert.equal(codex.status, 'missing_entry');
    assert.equal(codex.command, 'C:\\Program Files\\nodejs\\node.exe');
    assert.deepEqual(tomlServer("[mcp_servers.agentmux]\ncommand = 'npx'\nargs = ['-y', '@jiho.ko/agentmux@0.3.0']\n"),
      { command: 'npx', args: ['-y', '@jiho.ko/agentmux@0.3.0'] });
    assert.equal((await hostAgentmuxTarget('antigravity', home)).status, 'not_registered');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('setup updates an existing Claude user entry in place, keeping its env and the rest of the file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-claude-entry-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    const path = join(home, '.claude.json');
    const ctx = createInstallContext({ homeDir: home, runtime: { command: 'node', args: ['/new/dist/index.js'], source: 'local' }, executables: {} });
    await writeFile(path, JSON.stringify({ projects: { a: 1 }, mcpServers: { other: { command: 'x' }, agentmux: { type: 'stdio', command: 'node', args: ['/old/dist/index.js'], env: { KEEP: '1', AGENTMUX_CLAUDE_CHANNEL: '1' } } } }, null, 2) + '\n');
    const change = await mcpItems.claude.apply(ctx);
    assert.equal(change.status, 'changed', change.detail);
    const value = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(value.projects, { a: 1 });
    assert.deepEqual(value.mcpServers.other, { command: 'x' });
    // The AgentMux 0.6 channel switch goes; the user's own variables stay.
    assert.deepEqual(value.mcpServers.agentmux, { type: 'stdio', command: 'node', args: ['/new/dist/index.js'], env: { KEEP: '1' } });
    assert.equal(change.backups?.length, 1);
    assert.equal((await readdir(backupFolder(path))).length, 1);
    assert.equal((await mcpItems.claude.check(ctx)).state, 'installed');
    assert.equal((await mcpItems.claude.apply(ctx)).status, 'unchanged');
  } finally {
    if (previous !== undefined) process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});
