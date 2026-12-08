import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerExecutionController } from '../src/broker-client.js';
import { BROKER_PROTOCOL, agentmuxVersion } from '../src/broker-protocol.js';

/** A broker stub: the first run requests meet a broker that is shutting down for idleness. */
async function stubBroker(rejections: number) {
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\agentmux-test-' + randomUUID()
    : join(tmpdir(), 'agentmux-test-' + randomUUID() + '.sock');
  const owner = { mode: 'broker' as const, pid: process.pid, instanceId: 'b_stub' };
  const runs: string[] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end));
      if (request.type === 'hello') { socket.end(JSON.stringify({ id: request.id, ok: true, owner, protocol: BROKER_PROTOCOL, version: agentmuxVersion() }) +'\n'); return; }
      runs.push(request.request.jobId);
      if (runs.length <= rejections) {
        socket.end(JSON.stringify({ id: request.id, ok: false, error: 'Broker is stopping; the persisted job will be reconciled on restart' }) + '\n');
        return;
      }
      socket.end(JSON.stringify({ id: request.id, ok: true, owner }) + '\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  const controller = BrokerExecutionController.fromExisting(join(tmpdir(), 'agentmux-stub-state.json'), endpoint, 'token', owner);
  return { controller, runs, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('a job submitted while the broker stops for idleness is handed to the next broker', async () => {
  const stub = await stubBroker(2);
  try {
    await stub.controller.submit({ agentId: 'a_1', jobId: 'j_1', prompt: 'review', firstRun: true });
    assert.deepEqual(stub.runs, ['j_1', 'j_1', 'j_1'], 'retried until a broker accepted it');
  } finally { await stub.close(); }
});

test('other broker rejections are not retried', async () => {
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\agentmux-test-' + randomUUID() : join(tmpdir(), 'agentmux-test-' + randomUUID() + '.sock');
  let runs = 0;
  const server = net.createServer((socket) => socket.on('data', (chunk) => {
    const request = JSON.parse(String(chunk).split('\n')[0]);
    runs++;
    socket.end(JSON.stringify({ id: request.id, ok: false, error: 'Job must be persisted before submission' }) + '\n');
  }));
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  const controller = BrokerExecutionController.fromExisting(join(tmpdir(), 'agentmux-stub-state.json'), endpoint, 'token', { mode: 'broker', pid: 1, instanceId: 'b_x' } as never);
  try {
    await assert.rejects(controller.submit({ agentId: 'a_1', jobId: 'j_1', prompt: 'x', firstRun: true }), /must be persisted/);
    assert.equal(runs, 1);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
