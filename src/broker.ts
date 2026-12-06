#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { BROKER_PROTOCOL, agentmuxVersion, brokerEndpoint, type BrokerRequest, type BrokerResponse } from './broker-protocol.js';
import { JobRuntime } from './runtime.js';
import { StateStore } from './state.js';
import { reconcileExecutionState } from './reconciliation.js';
import { PROVIDERS } from './types.js';
import type { ExecutionOwner } from './types.js';

const statePath = process.env.AGENTMUX_STATE_PATH;
if (!statePath) throw new Error('AGENTMUX_STATE_PATH is required for broker mode');

const endpoint = process.env.AGENTMUX_BROKER_ENDPOINT ?? brokerEndpoint(statePath);
const token = process.env.AGENTMUX_BROKER_TOKEN;
if (!token) throw new Error('AGENTMUX_BROKER_TOKEN is required for broker mode');

const store = new StateStore(statePath);
const owner: ExecutionOwner = {
  pid: process.pid,
  instanceId: 'b_' + randomUUID().replaceAll('-', '').slice(0, 12),
  persistent: true,
  mode: 'broker',
};
await reconcileExecutionState(store,owner);
const runtime = new JobRuntime(store, owner);
let lastRequestAt = Date.now();
const IDLE_MS = Math.max(
  1_000,
  Number.parseInt(process.env.AGENTMUX_BROKER_IDLE_MS ?? '', 10) ||
    15 * 60_000,
);

if (process.platform !== 'win32') {
  await rm(endpoint, { force: true }).catch(() => undefined);
}

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  let buffer = '';

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) {
      socket.destroy();
      return;
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    const line = buffer.slice(0, newline);
    buffer = '';
    void handle(socket, line);
  });
});

await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(endpoint, () => resolve());
});

if (process.platform !== 'win32') {
  await chmod(endpoint, 0o600).catch(() => undefined);
}

runtime.startScheduler();

const idleTimer = setInterval(() => {
  if (runtime.activeCount() > 0) return;
  if (Date.now() - lastRequestAt < IDLE_MS) return;
  void runtime.prepareIdleStop().then(ok=>{if(ok)void shutdown('idle timeout',false);}).catch(()=>undefined);
}, 30_000);
idleTimer.unref();

async function handle(socket: net.Socket, line: string): Promise<void> {
  let request: BrokerRequest;
  try {
    request = JSON.parse(line) as BrokerRequest;
  } catch {
    reply(socket, { id: '', ok: false, error: 'Invalid broker request JSON' });
    return;
  }
  if (!request || typeof request !== 'object' || typeof request.id !== 'string' || typeof request.token !== 'string') {
    reply(socket,{id:'',ok:false,error:'Invalid broker request'});return;
  }
  const requestId=request.id;
  // Observers (tray polls, doctor, status) must not keep an idle broker alive forever: only work
  // and explicit refreshes count as activity. A broker with pending work never stops anyway.
  if (request.type === 'run' || request.type === 'cancel' || request.type === 'models' ||
    (request.type === 'providers' && request.options?.refresh)) lastRequestAt = Date.now();

  if (request.token !== token) {
    reply(socket, { id: request.id, ok: false, error: 'Unauthorized broker request' });
    return;
  }

  try {
    if (request.type === 'hello') {
      reply(socket, { id: request.id, ok: true, owner, protocol: BROKER_PROTOCOL, version: agentmuxVersion(), entry: fileURLToPath(import.meta.url) });
      return;
    }
    if (request.type === 'status') {
      reply(socket, {
        id: request.id,
        ok: true,
        owner,
        activeJobs: runtime.activeCount(),
      });
      return;
    }
    if (request.type === 'cancel') {
      const canceled = runtime.cancel(request.jobId);
      reply(socket, { id: request.id, ok: true, owner, canceled });
      return;
    }
    if (request.type === 'providers') {
      reply(socket,{id:request.id,ok:true,owner,providers:await runtime.providers(request.options??{})});
      return;
    }
    if (request.type === 'models') {
      if(!PROVIDERS.includes(request.provider))throw new Error('Unsupported provider');
      reply(socket,{id:request.id,ok:true,owner,models:await runtime.models(request.provider,request.query)});
      return;
    }
    if (request.type === 'stop-idle') {
      const stopped=await runtime.prepareIdleStop();
      reply(socket,{id:request.id,ok:true,owner,stopped});
      if(stopped)void shutdown('user requested idle stop',false);
      return;
    }
    if (request.type === 'run') {
      await runtime.submit(request.request);
      reply(socket, { id: request.id, ok: true, owner });
      return;
    }
    reply(socket,{id:requestId,ok:false,error:'Unsupported broker request'});
  } catch (error) {
    reply(socket, {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function reply(socket: net.Socket, response: BrokerResponse): void {
  socket.end(JSON.stringify(response) + '\n');
}

let closing = false;
async function shutdown(reason: string, cancelJobs = true): Promise<void> {
  if (closing) return;
  closing = true;
  clearInterval(idleTimer);
  if (cancelJobs) await runtime.shutdown('Broker stopped: ' + reason);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (process.platform !== 'win32') {
    await rm(endpoint, { force: true }).catch(() => undefined);
  }
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
