import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CLAIM_STALE_MS, DELIVERY_ATTEMPTS, DELIVERY_BACKOFF_MS } from '../src/codex-delivery.js';
import { truncationNote } from '../src/delivery.js';
import { appendEvent } from '../src/events.js';
import { AgentManager } from '../src/manager.js';
import { JobRuntime, type JobRuntimeOptions } from '../src/runtime.js';
import { StateStore } from '../src/state.js';
import type { AgentMessage, DeliveryRoute } from '../src/types.js';

const THREAD = '01a24fd9-8fdd-78b0-8cf1-6eb639e5313f';
const OTHER_THREAD = '01a24fd9-8fdd-78b0-8cf1-6eb639e5aaaa';
const QUEUE: DeliveryRoute = { route: 'queue', threadId: THREAD };
/** An .exe: the larger command-line limit on every platform. */
const CODEX = '/fake/codex.exe';

type Sent = { thread: string; message: string };

/** A state with one host session (h_1) and one worker (a_1) that h_1 dispatched to a Codex thread. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-codex-delivery-'));
  const store = new StateStore(join(root, 'state.json'));
  const now = new Date().toISOString();
  await store.transaction(state => {
    state.hostSessions = { h_1: { id: 'h_1', connectionId: 'c_1', ownerPid: process.pid, createdAt: now, updatedAt: now } };
    state.agents.a_1 = { id: 'a_1', provider: 'codex', cwd: root, access: 'read-only', status: 'idle', supervisorSessionId: 'h_1',
      createdAt: now, updatedAt: now, delivery: QUEUE };
  });
  return { root, store, cleanup: () => rm(root, { recursive: true, force: true }).catch(() => undefined) };
}

/** A job that ended and its receipt, as the runtime records them. */
async function finish(store: StateStore, id: string, response: string, delivery?: DeliveryRoute, agentId = 'a_1') {
  const now = new Date().toISOString();
  await store.transaction(state => {
    state.jobs[id] = { id, agentId, status: 'succeeded', createdAt: now, finishedAt: now, provider: 'codex', response, replyToId: 'h_1', ...(delivery ? { delivery } : {}) };
    appendEvent(state, { type: 'job.succeeded', createdAt: now, agentId, jobId: id });
  });
}

async function say(store: StateStore, id: string, from: string, body: string) {
  await store.transaction(state => {
    state.messages[id] = { id, fromAgentId: from, toAgentId: 'h_1', body, createdAt: new Date().toISOString(), wakeRequested: false };
  });
}

/** The execution owner, with `codex queue` replaced by a function and no real transport. */
function owner(store: StateStore, instanceId: string, options: JobRuntimeOptions = {}) {
  return new JobRuntime(store, { pid: process.pid, instanceId, persistent: false, mode: 'local' }, undefined, {}, { codex: async () => CODEX, ...options });
}

function collector() {
  const sent: Sent[] = [];
  return { sent, runQueue: async (_codex: string, thread: string, message: string) => { sent.push({ thread, message }); } };
}

const message = async (store: StateStore, id: string): Promise<AgentMessage> => (await store.load()).messages[id];

test('after the MCP server that dispatched the job is gone, the owner still queues the result to its thread, once', async () => {
  const { store, cleanup } = await fixture();
  try {
    // Only the stored route matters: no HostPush and no MCP server exist in this test.
    await finish(store, 'j_1', 'all good', QUEUE);
    await finish(store, 'j_other', 'elsewhere', { route: 'queue', threadId: OTHER_THREAD });
    await finish(store, 'j_wait', 'waited', { route: 'wait' });
    await finish(store, 'j_bg', 'in the background', { route: 'background' });
    await finish(store, 'j_old', 'stored before the route was');
    const { sent, runQueue } = collector();
    const runtime = owner(store, 'm_a', { runQueue });
    await runtime.deliverQueued();
    assert.deepEqual(sent.map(s => s.thread).sort(), [OTHER_THREAD, THREAD].sort(), 'one message per thread');
    const mine = sent.find(s => s.thread === THREAD)!.message;
    assert.ok(mine.includes(JSON.stringify('codex job j_1 succeeded\nall good')), 'the receipt carries its output, quoted as JSON');
    assert.doesNotMatch(mine, /j_other|j_wait|j_bg|j_old/, 'only jobs this thread dispatched are queued into it');
    const delivered = await message(store, 'msg_done_j_1');
    assert.ok(delivered.readAt && delivered.delivery?.deliveredAt, 'delivered messages are read and say when');
    assert.equal(delivered.delivery?.claimedBy, undefined, 'the claim is released');
    for (const id of ['j_wait', 'j_bg', 'j_old']) {
      const left = await message(store, 'msg_done_' + id);
      assert.equal(left.readAt, undefined, id + ' is left for wait and inbox');
      assert.equal(left.delivery, undefined);
    }
    await runtime.deliverQueued();
    assert.equal(sent.length, 2, 'a delivered message is not queued again');
  } finally { await cleanup(); }
});

test('a failing codex queue records attempts and when to retry, and stops after five with gaveUpAt', async () => {
  const { store, cleanup } = await fixture();
  try {
    await finish(store, 'j_1', 'all good', QUEUE);
    let calls = 0, clock = Date.parse('2026-12-09T10:00:00.000Z');
    const runtime = owner(store, 'm_a', {
      now: () => clock,
      runQueue: async () => { calls++; throw new Error('codex queue exited 1: no such thread'); },
    });
    assert.deepEqual(DELIVERY_BACKOFF_MS, [5_000, 30_000, 120_000, 600_000]);
    for (let attempt = 1; attempt < DELIVERY_ATTEMPTS; attempt++) {
      await runtime.deliverQueued();
      const d = (await message(store, 'msg_done_j_1')).delivery!;
      assert.equal(calls, attempt);
      assert.equal(d.attempts, attempt);
      assert.match(d.lastError!, /no such thread/);
      assert.equal(d.nextAttemptAt, new Date(clock + DELIVERY_BACKOFF_MS[attempt - 1]).toISOString());
      assert.equal(d.claimedBy, undefined);
      assert.equal(d.gaveUpAt, undefined);
      // Before the retry time nothing is sent.
      clock += DELIVERY_BACKOFF_MS[attempt - 1] - 1;
      await runtime.deliverQueued();
      assert.equal(calls, attempt, 'no attempt before nextAttemptAt');
      clock += 1;
    }
    await runtime.deliverQueued();
    const last = await message(store, 'msg_done_j_1');
    assert.equal(calls, DELIVERY_ATTEMPTS);
    assert.equal(last.delivery?.attempts, DELIVERY_ATTEMPTS);
    assert.equal(last.delivery?.gaveUpAt, new Date(clock).toISOString());
    assert.equal(last.delivery?.nextAttemptAt, undefined);
    assert.equal(last.readAt, undefined, 'the message stays unread for inbox and wait');
    const events = (await store.events()).filter(e => e.type === 'message.delivery_failed');
    assert.equal(events.length, 1, 'giving up is an event');
    assert.equal(events[0].messageId, 'msg_done_j_1');
    clock += 3_600_000;
    await runtime.deliverQueued();
    assert.equal(calls, DELIVERY_ATTEMPTS, 'it does not try again');
  } finally { await cleanup(); }
});

test('without a codex executable the attempts are recorded on the message, not only written to stderr', async () => {
  const { store, cleanup } = await fixture();
  try {
    await finish(store, 'j_1', 'all good', QUEUE);
    const runtime = owner(store, 'm_a', { codex: async () => undefined, runQueue: async () => { throw new Error('must not run'); } });
    await runtime.deliverQueued();
    const d = (await message(store, 'msg_done_j_1')).delivery!;
    assert.equal(d.attempts, 1);
    assert.match(d.lastError!, /codex executable not found/);
    assert.ok(d.nextAttemptAt);
  } finally { await cleanup(); }
});

test('two owners never send one message: the claim', async () => {
  const { store, cleanup } = await fixture();
  try {
    await finish(store, 'j_1', 'all good', QUEUE);
    await finish(store, 'j_2', 'also good', QUEUE);
    const sent: Sent[] = [];
    // Slow enough that both owners are inside a pass at the same time.
    const runQueue = async (_codex: string, thread: string, text: string) => { sent.push({ thread, message: text }); await new Promise(resolve => setTimeout(resolve, 150)); };
    const a = owner(store, 'm_a', { runQueue }), b = owner(store, 'm_b', { runQueue });
    await Promise.all([a.deliverQueued(), b.deliverQueued()]);
    assert.equal(sent.length, 1, 'one queue command for the two receipts');
    assert.match(sent[0].message, /j_1 succeeded[\s\S]*j_2 succeeded/);
    await Promise.all([a.deliverQueued(), b.deliverQueued()]);
    assert.equal(sent.length, 1);
    assert.ok((await message(store, 'msg_done_j_1')).readAt);
  } finally { await cleanup(); }
});

test('a claim older than 60 seconds is taken over, a fresh one is left to its owner', async () => {
  const { store, cleanup } = await fixture();
  try {
    await finish(store, 'j_1', 'all good', QUEUE);
    const claim = (ageMs: number) => store.transaction(state => {
      state.messages.msg_done_j_1.delivery = { claimedBy: 'm_dead', claimedAt: new Date(Date.now() - ageMs).toISOString() };
    });
    const { sent, runQueue } = collector();
    const runtime = owner(store, 'm_a', { runQueue });
    assert.equal(CLAIM_STALE_MS, 60_000);
    await claim(30_000);
    await runtime.deliverQueued();
    assert.equal(sent.length, 0, 'another owner is sending it');
    await claim(61_000);
    await runtime.deliverQueued();
    assert.equal(sent.length, 1, 'its owner is gone');
    assert.ok((await message(store, 'msg_done_j_1')).readAt);
  } finally { await cleanup(); }
});

test('a worker\'s message to "parent" is queued to the Codex thread of its host when the worker\'s route is queue', async () => {
  const { store, cleanup } = await fixture();
  const child = await AgentManager.create(store, 'a_1');
  try {
    const now = new Date().toISOString();
    await store.transaction(state => {
      for (const [id, delivery] of [['a_wait', { route: 'wait' }], ['a_none', undefined]] as const) {
        state.agents[id] = { id, provider: 'claude', cwd: '.', access: 'read-only', status: 'idle', supervisorSessionId: 'h_1', createdAt: now, updatedAt: now, ...(delivery ? { delivery } : {}) };
      }
    });
    // The real path: the worker sends with message_send to "parent".
    const sent = await child.messageSend('parent', 'Which branch should I review?');
    await say(store, 'msg_wait', 'a_wait', 'a worker that is waited for');
    await say(store, 'msg_none', 'a_none', 'a worker whose route was never stored');
    await say(store, 'msg_host', 'h_2', 'another host');
    const queued = collector();
    const runtime = owner(store, 'm_a', { runQueue: queued.runQueue });
    await runtime.deliverQueued();
    assert.equal(queued.sent.length, 1);
    assert.equal(queued.sent[0].thread, THREAD);
    assert.match(queued.sent[0].message, /a worker sent a message[\s\S]*message_send to that worker/);
    assert.ok(queued.sent[0].message.includes(JSON.stringify('From worker a_1: Which branch should I review?')), 'the text is quoted, with the worker to answer');
    assert.doesNotMatch(queued.sent[0].message, /waited for|never stored|another host/);
    const stored = await message(store, sent.message.id);
    assert.ok(stored.readAt && stored.delivery?.deliveredAt);
    for (const id of ['msg_wait', 'msg_none', 'msg_host']) assert.equal((await message(store, id)).readAt, undefined, id + ' is left in the inbox');

    // A result and a worker's message for one thread go out in one message.
    await finish(store, 'j_1', 'all good', QUEUE);
    await say(store, 'msg_2', 'a_1', 'And one more thing');
    await runtime.deliverQueued();
    assert.equal(queued.sent.length, 2);
    assert.match(queued.sent[1].message, /delegated work finished and workers sent messages/);
    assert.match(queued.sent[1].message, /j_1 succeeded[\s\S]*From worker a_1: And one more thing/);
  } finally { await child.shutdown(); await cleanup(); }
});

test('long receipts are split across queued messages, never cut off', async () => {
  const { store, cleanup } = await fixture();
  try {
    const ids = Array.from({ length: 8 }, (_, i) => 'j_' + i);
    for (const id of ids) await finish(store, id, id + ': ' + 'x'.repeat(5_000), QUEUE);
    const { sent, runQueue } = collector();
    await owner(store, 'm_a', { runQueue }).deliverQueued();
    assert.ok(sent.length >= 2, 'the batch is split: ' + sent.length);
    assert.ok(sent.every(s => s.message.length <= 12_000));
    for (const id of ids) assert.ok(sent.some(s => s.message.includes('job ' + id + ' succeeded')), id + ' was delivered');
    assert.ok(ids.every(id => sent.filter(s => s.message.includes('job ' + id + ' succeeded')).length === 1), 'each once');
    for (const id of ids) assert.ok((await message(store, 'msg_done_' + id)).readAt);
  } finally { await cleanup(); }
});

test('a queued receipt is one JSON string: code survives, and only a cut one carries a note', async () => {
  const { store, cleanup } = await fixture();
  try {
    await finish(store, 'j_1', 'function f(): Promise<T> { return x; }', QUEUE);
    await finish(store, 'j_2', 'y'.repeat(7_000), QUEUE);
    const { sent, runQueue } = collector();
    await owner(store, 'm_a', { runQueue }).deliverQueued();
    const all = sent.map(s => s.message).join('\n\n');
    assert.ok(all.includes(JSON.stringify('codex job j_1 succeeded\nfunction f(): Promise<T> { return x; }')), 'the receipt is quoted as JSON, with < and > kept');
    assert.ok(all.includes(JSON.stringify('codex job j_2 succeeded\n' + 'y'.repeat(2_000) + '\n' + truncationNote(2_000, 7_000, 'j_2'))));
    assert.equal((all.match(/\[first /g) ?? []).length, 1, 'a receipt that fits has no note');
  } finally { await cleanup(); }
});

test('the scheduler of the owner delivers on its own, and a broker with something to deliver does not stop idle', async () => {
  const { store, cleanup } = await fixture();
  const { sent, runQueue } = collector();
  const runtime = owner(store, 'm_a', { runQueue });
  try {
    await finish(store, 'j_1', 'all good', QUEUE);
    assert.equal(await runtime.prepareIdleStop(), false, 'a result still to be queued is pending work');
    runtime.startScheduler();
    for (let i = 0; i < 100 && !(await message(store, 'msg_done_j_1')).readAt; i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(sent.length, 1);
    assert.ok((await message(store, 'msg_done_j_1')).readAt);
    assert.notEqual(await runtime.prepareIdleStop(), false, 'nothing is left to deliver');
  } finally { await runtime.shutdown('test over'); await cleanup(); }
});

test('recordDelivery stores the route on the jobs, and on the worker only for the host that dispatched its job', async () => {
  const { store, cleanup } = await fixture();
  const host = await AgentManager.create(store, undefined);
  host.attachMcp();
  const worker = await AgentManager.create(store, 'a_1');
  try {
    const who = await host.whoami();
    const hostId = who.managed ? undefined : who.session?.id;
    assert.ok(hostId);
    const now = new Date().toISOString();
    await store.transaction(state => {
      state.agents.a_1.latestJobId = 'j_new';
      state.agents.a_2 = { id: 'a_2', provider: 'codex', cwd: '.', access: 'read-only', status: 'idle', createdAt: now, updatedAt: now };
      state.jobs.j_new = { id: 'j_new', agentId: 'a_1', status: 'succeeded', createdAt: now, replyToId: hostId };
      state.jobs.j_peer = { id: 'j_peer', agentId: 'a_1', status: 'succeeded', createdAt: now, replyToId: 'a_2' };
      state.jobs.j_other = { id: 'j_other', agentId: 'a_2', status: 'succeeded', createdAt: now, replyToId: hostId };
    });
    await host.recordDelivery(['j_new', 'j_other', 'j_missing'], QUEUE);
    const state = await store.load();
    assert.deepEqual(state.jobs.j_new.delivery, QUEUE);
    assert.deepEqual(state.jobs.j_other.delivery, QUEUE);
    assert.deepEqual(state.agents.a_1.delivery, QUEUE, 'the worker\'s latest route');
    assert.equal(state.agents.a_2.delivery, undefined, 'a_2\'s latest job is not j_other');
    // A queue route needs its thread.
    await assert.rejects(host.recordDelivery(['j_new'], { route: 'queue' }), /thread id/);
    // A worker that wakes a peer says nothing about its own host: the peer's job is recorded, the worker's route is not touched.
    await worker.recordDelivery(['j_peer'], { route: 'wait' });
    const after = await store.load();
    assert.deepEqual(after.jobs.j_peer.delivery, { route: 'wait' });
    assert.deepEqual(after.agents.a_1.delivery, QUEUE);
    // A wait route is stored without a thread.
    await host.recordDelivery(['j_new'], { route: 'wait', threadId: THREAD });
    const last = await store.load();
    assert.deepEqual(last.jobs.j_new.delivery, { route: 'wait' });
    assert.deepEqual(last.agents.a_1.delivery, { route: 'wait' });
  } finally { await worker.shutdown(); await host.shutdown(); await cleanup(); }
});
