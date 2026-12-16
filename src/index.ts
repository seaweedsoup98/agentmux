#!/usr/bin/env node
import './user-folder.js';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { BrokerExecutionController } from './broker-client.js';
import { CLI_TABLE, EXIT_FAILED, readPackageVersion, runEntry } from './cli/index.js';
import { AgentManager } from './manager.js';
import { buildServer } from './server.js';
import { StateStore } from './state.js';

const args = process.argv.slice(2);
try {
  process.exitCode = await runEntry(args, {
    table: CLI_TABLE,
    runMcp,
    isStdinTTY: () => Boolean(process.stdin.isTTY),
    version: readPackageVersion,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = EXIT_FAILED;
}

async function runMcp(): Promise<void> {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  // The broker starts with the first dispatched job, not with the host. A broker that cannot be used
  // fails that job before it is recorded; AGENTMUX_EXECUTION=local runs jobs in this process instead.
  const execution = process.env.AGENTMUX_EXECUTION === 'local' ? undefined : BrokerExecutionController.lazy(store.path);

  const manager = await AgentManager.create(
    store,
    process.env.AGENTMUX_AGENT_ID || undefined,
    execution,
  );
  const handle = serveStdio(() => buildServer(manager));
  console.error('agentmux MCP server ready');

  let shuttingDown = false;

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error('agentmux shutting down on ' + signal);

    let exitCode = 0;
    try {
      try {
        await handle.close();
      } finally {
        await manager.shutdown();
      }
    } catch (error) {
      console.error(error);
      exitCode = 1;
    }

    process.exit(exitCode);
  }

  process.stdin.once('end', () => void shutdown('stdin EOF'));
  process.stdin.once('close', () => void shutdown('stdin closed'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}
