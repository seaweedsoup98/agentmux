#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { BROKER_PROTOCOL, agentmuxVersion, brokerEndpoint, type BrokerRequest, type BrokerResponse } from './broker-protocol.js';
import { brokerLogPath, writeLog } from './broker-log.js';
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
  startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  startedBy: process.ppid,
};
const logPath = brokerLogPath();
const log = (line: string) => writeLog(logPath, 'broker pid ' + process.pid + ': ' + line);
log('starting AgentMux ' + agentmuxVersion() + ' (' + fileURLToPath(import.meta.url) + ', Node ' + process.version + ') for ' + statePath +
  ', started by pid ' + process.ppid);
// There is only ever one broker: with another already listening here, exit before touching the state.
const taken = await new Promise<boolean>((resolve) => {
  const probe = net.createConnection(endpoint);
  probe.once('connect', () => { probe.destroy(); resolve(true); });
  probe.once('error', () => resolve(false));
});
if (taken) {
  log('another broker already listens on ' + endpoint + '; exiting');
  process.exit(1);
}
// The socket file a crashed broker left behind.
if (process.platform !== 'win32') await rm(endpoint, { force: true }).catch(() => undefined);
const reconciled = await reconcileExecutionState(store,owner);
if (reconciled) log('marked ' + reconciled + ' job(s) of a stopped owner as ended (unknown, failed or blocked)');
const runtime = new JobRuntime(store, owner);
let lastRequestAt = Date.now();
const IDLE_MS = Math.max(
  1_000,
  Number.parseInt(process.env.AGENTMUX_BROKER_IDLE_MS ?? '', 10) ||
    15 * 60_000,
);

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

try {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => resolve());
  });
} catch (error) {
  // Another broker already serves this state: there is only ever one.
  log('could not listen on ' + endpoint + ': ' + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
}

if (process.platform !== 'win32') {
  await chmod(endpoint, 0o600).catch(() => undefined);
}

runtime.startScheduler();
log('ready as ' + owner.instanceId);

const idleTimer = setInterval(() => {
  if (runtime.activeCount() > 0) return;
  if (Date.now() - lastRequestAt < IDLE_MS) return;
  void runtime.prepareIdleStop().then(ok=>{if(ok)void shutdown('idle for '+Math.round(IDLE_MS/1000)+' s',false);}).catch(()=>undefined);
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
  // Observers (tray polls, doctor, status, provider and model checks) do not keep an idle broker
  // alive: only work counts as activity. The next job starts a broker again, and a broker with
  // pending work never stops anyway.
  if (request.type === 'run' || request.type === 'cancel' || request.type === 'close-agents') lastRequestAt = Date.now();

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
        openWorkers: runtime.openWorkerCount(),
      });
      return;
    }
    if (request.type === 'mail-ready') {
      void runtime.deliverQueued();
      reply(socket, { id: request.id, ok: true, owner });
      return;
    }
    if (request.type === 'steer') {
      const steering = await runtime.steer(request.messageId);
      reply(socket, { id: request.id, ok: true, owner, steering });
      return;
    }
    if (request.type === 'cancel') {
      const canceled = runtime.cancel(request.jobId);
      const ended = waitMs(request.waitMs) ? await runtime.waitForRun(request.jobId, waitMs(request.waitMs)) : undefined;
      reply(socket, { id: request.id, ok: true, owner, canceled, ...(ended === undefined ? {} : { ended }) });
      return;
    }
    if (request.type === 'close-agents') {
      if (!Array.isArray(request.agentIds) || !request.agentIds.every((id) => typeof id === 'string')) throw new Error('Invalid agent ids');
      const ended = await runtime.closeAgents(request.agentIds, waitMs(request.waitMs));
      reply(socket, { id: request.id, ok: true, owner, ended });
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
      reply(socket,{id:request.id,ok:true,owner,stopped:Boolean(stopped),...(stopped?{closedWorkers:stopped.closedWorkers}:{})});
      if(stopped)void shutdown('stop requested while idle',false);
      else log('stop refused: pending work');
      return;
    }
    if (request.type === 'run') {
      log('run '+request.request.jobId+' for '+request.request.agentId);
      await runtime.submit(request.request);
      reply(socket, { id: request.id, ok: true, owner });
      return;
    }
    reply(socket,{id:requestId,ok:false,error:'Unsupported broker request'});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(request.type + ' failed: ' + message);
    reply(socket, {
      id: request.id,
      ok: false,
      error: message,
    });
  }
}

/** A requested wait for processes to end, at most a minute. */
function waitMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, 60_000) : 0;
}

function reply(socket: net.Socket, response: BrokerResponse): void {
  socket.end(JSON.stringify(response) + '\n');
}

let closing = false;
async function shutdown(reason: string, cancelJobs = true): Promise<void> {
  if (closing) return;
  closing = true;
  log('stopping: ' + reason);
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
