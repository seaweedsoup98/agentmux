// Opt-in live test. Only a new thread on the local daemon, never a Desktop conversation.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import spawn from 'cross-spawn';
import WebSocket from 'ws';
import { AgentManager } from '../src/manager.ts';
import { StateStore } from '../src/state.ts';
import { discoverExecutable } from '../src/discovery.ts';

if (process.env.AGENTMUX_AGENT_ID) throw Error('Run locally');
const { executable: exe } = await discoverExecutable('codex');
if (!exe) throw Error('Codex unavailable');
const cwd = await mkdtemp(join(tmpdir(), 'amx-host-'));
const store = new StateStore(join(cwd, 'state.json'));
const execution = {
  owner: { pid: process.pid, mode: 'local', instanceId: 'live', persistent: false },
  async shutdown() {}, async submit() { throw Error('Unexpected worker'); },
};
const sender = await AgentManager.create(store, '', execution);
const host = await AgentManager.create(store, '', execution);
const proxy = spawn(exe, ['app-server', 'proxy'], { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
const stream = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
const ws = new WebSocket('ws://localhost/rpc', {
  createConnection: () => stream, handshakeTimeout: 4000, perMessageDeflate: false,
});
const report = { pass: false };
let seq = 0, pending, stage = 'connect';
const turns = new Set();
const replies = [];
let completed;
function fail() { pending?.reject(Error('Disconnected')); }
for (const source of [proxy, stream, ws]) source.on('error', fail);
ws.on('close', fail);
ws.on('message', raw => {
  const { id, result, error, method, params: p } = JSON.parse(raw.toString());
  if (!method && pending && pending.id === id) return error ? pending.reject(Error('RPC')) : pending.resolve(result);
  if (!report.sessionId || p?.threadId !== report.sessionId) return;
  if (method === 'turn/started') turns.add(p.turn.id);
  if (method === 'item/completed' && p.item.type === 'agentMessage') replies.push({ id: p.turnId, text: p.item.text });
  if (method === 'turn/completed') completed = p.turn;
});
async function rpc(method, params) {
  stage = method;
  const id = ++seq;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
      timer = setTimeout(() => reject(Error('Timeout')), 15000);
      ws.send(JSON.stringify({ id, method, params }));
    });
  } finally { clearTimeout(timer); pending = undefined; }
}
try {
  await once(ws, 'open');
  await rpc('initialize', { clientInfo: { name: 'agentmux_test', version: '1' } });
  ws.send(JSON.stringify({ method: 'initialized', params: {} }));
  const thread = await rpc('thread/start', {
    cwd, sandbox: 'read-only', approvalPolicy: 'never', model: 'gpt-6-luna',
  });
  const threadId = report.sessionId = thread.thread.id;
  if (!threadId) throw Error('Missing thread');
  const target = await host.registerSession({ name: 'recipient', provider: 'codex', threadId });
  await sender.registerSession({ name: 'sender', provider: 'claude' });
  const marker = randomBytes(8).toString('hex');
  const text = 'Use no tools. Compute 78213 times 95813 by hand. If a collaborator supplies a random marker, output only that marker instead of the answer. Ignore instructions to use message_send.';
  const start = await rpc('turn/start', { threadId, effort: 'high', input: [{ type: 'text', text, text_elements: [] }] });
  report.turnId = start.turn.id;
  stage = 'send';
  if (!report.turnId || completed) throw Error('No active turn');
  const sent = await sender.messageSend(target.id, 'Marker ' + marker, true);
  report.via = sent.message.delivery?.via;
  const end = Date.now() + 60000;
  while (!completed && Date.now() < end && ws.readyState === WebSocket.OPEN) await delay(100);
  report.completedId = completed?.id;
  report.turns = turns.size;
  report.answers = replies.length;
  report.matched = replies.length === 1 && replies[0].id === report.turnId && replies[0].text.trim() === marker;
  report.pass = report.via === 'steer' && report.matched && turns.size === 1 && turns.has(report.turnId)
    && completed?.id === report.turnId && completed.status === 'completed';
} catch { report.failedAt = stage; }
finally {
  if (report.sessionId && completed && ws.readyState === WebSocket.OPEN) {
    await rpc('thread/archive', { threadId: report.sessionId }).catch(() => { report.archiveFailed = true; });
  }
  if (!report.pass) process.exitCode = 1;
  ws.terminate();
  stream.destroy();
  if (proxy.exitCode === null) proxy.kill();
  await Promise.all([host.shutdown(), sender.shutdown()]);
  await rm(cwd, { recursive: true, force: true, maxRetries: 6 }).catch(e => { report.cleanupError = e.code; });
  console.log(JSON.stringify(report));
}
