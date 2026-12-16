import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CLAIM_STALE_MS, DELIVERY_ATTEMPTS, DELIVERY_BACKOFF_MS, QueueDelivery, queueThread } from '../src/codex-delivery.js';
import { SteerNotSentError, steerCodexHost, steerLoadedThread } from '../src/codex/host-steer.js';
import { truncationNote } from '../src/delivery.js';
import { appendEvent } from '../src/events.js';
import { QueueAckLost } from '../src/host-push.js';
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
    let calls = 0, clock = Date.now();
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

test('a worker without an active job cannot inherit a legacy queue route', async () => {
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
    assert.equal(queued.sent.length, 0);
    const stored = await message(store, sent.message.id);
    assert.equal(stored.readAt, undefined);
    assert.deepEqual(stored.destination, { route: 'wait' });
    for (const id of ['msg_wait', 'msg_none', 'msg_host']) assert.equal((await message(store, id)).readAt, undefined, id + ' is left in the inbox');

    // An old unbound message must not pick up the worker's previous route either.
    await say(store, 'msg_2', 'a_1', 'And one more thing');
    await runtime.deliverQueued();
    assert.equal(queued.sent.length, 0);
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
    // The saved result can be read shortly before the pass that wrote it has ended.
    let stopped = await runtime.prepareIdleStop();
    for (let i = 0; i < 100 && stopped === false; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      stopped = await runtime.prepareIdleStop();
    }
    assert.notEqual(stopped, false, 'nothing is left to deliver');
  } finally { await runtime.shutdown('test over'); await cleanup(); }
});

test('recordDelivery stores the route on the jobs, and on the worker only for the host that dispatched its job', async () => {
  const { store, cleanup } = await fixture();
  const host = await AgentManager.create(store, '');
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
    assert.deepEqual(state.jobs.j_new.delivery, { route: 'wait' });
    assert.deepEqual(state.jobs.j_other.delivery, { route: 'wait' });
    assert.deepEqual(state.agents.a_1.delivery, { route: 'wait' }, 'the worker\'s latest route');
    assert.equal(state.agents.a_2.delivery, undefined, 'a_2\'s latest job is not j_other');
    // Legacy queue requests are normalized even when the caller supplies a thread.
    // A worker that wakes a peer says nothing about its own host: the peer's job is recorded, the worker's route is not touched.
    await worker.recordDelivery(['j_peer'], { route: 'wait' });
    const after = await store.load();
    assert.deepEqual(after.jobs.j_peer.delivery, { route: 'wait' });
    assert.deepEqual(after.agents.a_1.delivery, { route: 'wait' });
    // A wait route is stored without a thread.
    await host.recordDelivery(['j_new'], { route: 'wait', threadId: THREAD });
    const last = await store.load();
    assert.deepEqual(last.jobs.j_new.delivery, { route: 'wait' });
    assert.deepEqual(last.agents.a_1.delivery, { route: 'wait' });
  } finally { await worker.shutdown(); await host.shutdown(); await cleanup(); }
});

test('steerLoadedThread enforces Desktop vs local daemon boundary across pagination, cycles, and init errors', async () => {
  // Empty threadId stops immediately without calling RPC.
  let initCalled = false;
  assert.equal(await steerLoadedThread('', 'hi', async () => { initCalled = true; return {}; }, () => {}), 'unavailable');
  assert.equal(initCalled, false);

  // Thread not loaded in local daemon (Desktop-owned): stops after loaded/list, never queries turns or starts/resumes/steers.
  const desktopMethods: string[] = [];
  const desktopRes = await steerLoadedThread(THREAD, 'hi', async (method) => {
    desktopMethods.push(method);
    if (method === 'initialize') return { result: { userAgent: 'codex' } };
    if (method === 'thread/loaded/list') return { result: { data: [OTHER_THREAD] } };
    throw new Error('unexpected ' + method);
  }, () => {});
  assert.equal(desktopRes, 'unavailable');
  assert.deepEqual(desktopMethods, ['initialize', 'thread/loaded/list']);

  // Multi-page thread/loaded/list finds the thread on page 2 and steers.
  const pagedMethods: Array<{ method: string; params: any }> = [];
  let inited = false;
  const pagedRes = await steerLoadedThread(THREAD, 'page2 steer', async (method, params: any) => {
    pagedMethods.push({ method, params });
    if (method === 'initialize') return { result: {} };
    if (method === 'thread/loaded/list') {
      return params.cursor === 'c2'
        ? { result: { data: [THREAD] } }
        : { result: { data: [OTHER_THREAD], nextCursor: 'c2' } };
    }
    if (method === 'thread/turns/list') return { result: { data: [{ id: 'turn_p2', status: 'inProgress' }] } };
    if (method === 'turn/steer') return { result: { turnId: 'turn_p2' } };
    throw new Error('unexpected ' + method);
  }, () => { inited = true; });
  assert.equal(inited, true);
  assert.equal(pagedRes, 'steer');
  assert.deepEqual(pagedMethods.map(m => m.method), ['initialize', 'thread/loaded/list', 'thread/loaded/list', 'thread/turns/list', 'turn/steer']);

  // Repeating nextCursor cycle stops cleanly without looping.
  let cycleCalls = 0;
  const cycleRes = await steerLoadedThread(THREAD, 'hi', async (method) => {
    if (method === 'initialize') return { result: {} };
    if (method === 'thread/loaded/list') {
      cycleCalls++;
      return { result: { data: [OTHER_THREAD], nextCursor: 'same-cursor' } };
    }
    throw new Error('unexpected ' + method);
  }, () => {});
  assert.equal(cycleRes, 'unavailable');
  assert.equal(cycleCalls, 2);

  // Exceeding MAX_LOADED_PAGES (20) stops cleanly without querying turns.
  let maxPageCalls = 0;
  const maxPageRes = await steerLoadedThread(THREAD, 'hi', async (method) => {
    if (method === 'initialize') return { result: {} };
    if (method === 'thread/loaded/list') {
      maxPageCalls++;
      return { result: { data: [OTHER_THREAD], nextCursor: 'cursor-' + maxPageCalls } };
    }
    throw new Error('unexpected ' + method);
  }, () => {});
  assert.equal(maxPageRes, 'unavailable');
  assert.equal(maxPageCalls, 20);

  // initialize error/null result and thread/loaded/list error all return unavailable before touching turns.
  for (const stub of [
    async (m: string) => (m === 'initialize' ? { error: { code: -32600, message: 'bad' } } : assert.fail(m)),
    async (m: string) => (m === 'initialize' ? { result: null } : assert.fail(m)),
    async (m: string) => (m === 'initialize' ? { result: {} } : m === 'thread/loaded/list' ? { error: { code: -32000, message: 'err' } } : assert.fail(m)),
  ]) {
    assert.equal(await steerLoadedThread(THREAD, 'hi', stub, () => {}), 'unavailable');
  }
});

test('steerLoadedThread prevents wrong-turn steering and distinguishes rejection from lost response', async () => {
  // Invalid/non-active turn payloads never call turn/steer.
  const badTurnLists: any[] = [
    { error: { code: -32000, message: 'turns failed' } },
    { result: { data: [] } },
    { result: { data: [{ id: 't1', status: 'completed' }] } },
    { result: { data: [{ id: 't1', status: 'interrupted' }] } },
    { result: { data: [{ id: 't1', status: 'failed' }] } },
    { result: { data: [{ id: '   ', status: 'inProgress' }] } },
    { result: { data: [{ status: 'inProgress' }] } },
    { result: { data: [{ threadId: OTHER_THREAD, turn: { id: 't1', status: 'inProgress' } }] } },
    { result: { data: [{ turn: { id: 't1', threadId: OTHER_THREAD, status: 'inProgress' } }] } },
    { result: { data: [{ id: 't1', status: 'inProgress' }, { id: 't2', status: 'inProgress' }] } },
  ];
  for (const turnsReply of badTurnLists) {
    let steered = false;
    const res = await steerLoadedThread(THREAD, 'msg', async (method) => {
      if (method === 'initialize') return { result: {} };
      if (method === 'thread/loaded/list') return { result: { data: [THREAD] } };
      if (method === 'thread/turns/list') return turnsReply;
      if (method === 'turn/steer') { steered = true; return { result: { turnId: 't1' } }; }
      throw new Error('unexpected ' + method);
    }, () => {});
    assert.equal(res, 'unavailable');
    assert.equal(steered, false);
  }

  // Both nested { turn: { id, status } } and flat { id, status } shapes steer with exact expectedTurnId and threadId.
  for (const row of [{ turn: { id: 't_nested', threadId: THREAD, status: 'inProgress' } }, { id: 't_flat', status: 'inProgress' }]) {
    const expectedId = 'turn' in row ? row.turn.id : row.id;
    let seenParams: any;
    const res = await steerLoadedThread(THREAD, 'msg', async (method, params) => {
      if (method === 'initialize') return { result: {} };
      if (method === 'thread/loaded/list') return { result: { data: [THREAD] } };
      if (method === 'thread/turns/list') return { result: { data: [row] } };
      if (method === 'turn/steer') { seenParams = params; return { result: { turnId: expectedId } }; }
      throw new Error('unexpected ' + method);
    }, () => {});
    assert.equal(res, 'steer');
    assert.deepEqual(seenParams, { threadId: THREAD, expectedTurnId: expectedId, input: [{ type: 'text', text: 'msg', text_elements: [] }] });
  }

  // Structured JSON-RPC error on turn/steer -> unavailable; ambiguous/lost replies -> unknown.
  const steerCases: Array<{ reply: any; expected: 'unavailable' | 'unknown' }> = [
    { reply: { error: { code: -32000, message: 'expectedTurnId mismatch' } }, expected: 'unavailable' },
    { reply: { error: { code: -32603, message: 'internal error' } }, expected: 'unknown' },
    { reply: { result: { turnId: 'other' } }, expected: 'unknown' },
    { reply: { result: {} }, expected: 'unknown' },
    { reply: { error: { message: 'missing numeric code' } }, expected: 'unknown' },
    { reply: { result: { turnId: 't1' }, error: { code: -32000, message: 'contradictory' } }, expected: 'unknown' },
  ];
  for (const { reply, expected } of steerCases) {
    const res = await steerLoadedThread(THREAD, 'msg', async (method) => {
      if (method === 'initialize') return { result: {} };
      if (method === 'thread/loaded/list') return { result: { data: [THREAD] } };
      if (method === 'thread/turns/list') return { result: { data: [{ id: 't1', status: 'inProgress' }] } };
      if (method === 'turn/steer') return reply;
      throw new Error('unexpected ' + method);
    }, () => {});
    assert.equal(res, expected);
  }

  // SteerNotSentError before sending returns unavailable; generic Error after send returns unknown.
  for (const [err, expected] of [[new SteerNotSentError('closed before send'), 'unavailable'], [new Error('socket drop'), 'unknown']] as const) {
    const res = await steerLoadedThread(THREAD, 'msg', async (method) => {
      if (method === 'initialize') return { result: {} };
      if (method === 'thread/loaded/list') return { result: { data: [THREAD] } };
      if (method === 'thread/turns/list') return { result: { data: [{ id: 't1', status: 'inProgress' }] } };
      if (method === 'turn/steer') throw err;
      throw new Error('unexpected ' + method);
    }, () => {});
    assert.equal(res, expected);
  }
});

test('steerCodexHost speaks WebSocket over stdio and handles proxy boundary and loss modes', async () => {
  const { root, cleanup } = await fixture();
  const proxyPath = join(root, 'fake-ws-proxy.cjs');
  await writeFile(proxyPath, `'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const [mode, logPath] = process.argv.slice(2);
const log = (v) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(v) + '\\n'); };
if (mode === 'exit_before_handshake') process.exit(1);

let buf = Buffer.alloc(0);
let upgraded = false;

function sendFrame(payload, opcode = 0x1) {
  const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  const header = data.length < 126
    ? Buffer.from([0x80 | opcode, data.length])
    : Buffer.from([0x80 | opcode, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
  process.stdout.write(Buffer.concat([header, data]));
}

function handleMessage(msg) {
  log(msg);
  if (!msg.method || msg.id === undefined) return;
  if (msg.method === 'initialize') {
    sendFrame({ id: msg.id, result: { userAgent: 'codex-test' } });
    return;
  }
  if (msg.method === 'thread/loaded/list') {
    if (!msg.params || !msg.params.cursor) {
      sendFrame({ id: msg.id, result: { data: ['other-1'], nextCursor: 'page-2' } });
      return;
    }
    if (mode === 'busy') {
      sendFrame({ method: 'turn/started', params: { threadId: '${THREAD}' } });
      sendFrame({ id: msg.id, method: 'item/commandExecution/requestApproval', params: {} });
    }
    const data = mode === 'desktop_owned' ? ['other-2'] : ['${THREAD}'];
    sendFrame({ id: msg.id, result: { data, nextCursor: null } });
    return;
  }
  if (msg.method === 'thread/turns/list') {
    sendFrame({ id: msg.id, result: { data: [{ turn: { id: 'turn_active', status: 'inProgress' } }] } });
    return;
  }
  if (msg.method === 'turn/steer') {
    if (mode === 'busy') sendFrame({ id: msg.id, result: { turnId: 'turn_active' } });
    else if (mode === 'wrong_turn_error') sendFrame({ id: msg.id, error: { code: -32000, message: 'wrong turn' } });
    else if (mode === 'wrong_turn_reply') sendFrame({ id: msg.id, result: { turnId: 'other' } });
    else if (mode === 'drop_after_steer') process.exit(1);
    else if (mode === 'corrupt_after_steer') sendFrame('not-json{');
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (!upgraded) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const head = buf.subarray(0, end).toString('utf8');
    const match = /Sec-WebSocket-Key:\\s*([^\\r\\n]+)/i.exec(head);
    if (!match) process.exit(2);
    const accept = crypto.createHash('sha1').update(match[1].trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    process.stdout.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
    upgraded = true;
    buf = buf.subarray(end + 4);
  }
  while (buf.length >= 2) {
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    const total = offset + (masked ? 4 : 0) + len;
    if (buf.length < total) return;
    let payload = Buffer.from(buf.subarray(offset + (masked ? 4 : 0), total));
    if (masked) {
      const mask = buf.subarray(offset, offset + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    buf = buf.subarray(total);
    if (opcode === 0x8) process.exit(0);
    if (opcode === 0x9) sendFrame(payload, 0xa);
    else if (opcode === 0x1) handleMessage(JSON.parse(payload.toString('utf8')));
  }
});
`);

  try {
    const cases: Array<{ mode: string; expected: 'steer' | 'unavailable' | 'unknown'; opts?: { timeoutMs?: number; handshakeTimeoutMs?: number } }> = [
      { mode: 'busy', expected: 'steer' },
      { mode: 'desktop_owned', expected: 'unavailable' },
      { mode: 'exit_before_handshake', expected: 'unavailable' },
      { mode: 'wrong_turn_error', expected: 'unavailable' },
      { mode: 'wrong_turn_reply', expected: 'unknown' },
      { mode: 'drop_after_steer', expected: 'unknown' },
      { mode: 'corrupt_after_steer', expected: 'unknown' },
      { mode: 'timeout_after_steer', expected: 'unknown', opts: { timeoutMs: 1200, handshakeTimeoutMs: 1200 } },
    ];
    for (const c of cases) {
      const logPath = join(root, c.mode + '.jsonl');
      const result = await steerCodexHost(process.execPath, THREAD, 'hello host', { args: [proxyPath, c.mode, logPath], ...c.opts });
      assert.equal(result, c.expected, c.mode);
      if (c.mode === 'busy') {
        const entries = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
        assert.deepEqual(entries.map(e => e.method), ['initialize', 'initialized', 'thread/loaded/list', 'thread/loaded/list', 'thread/turns/list', 'turn/steer']);
        const steer = entries.find(e => e.method === 'turn/steer');
        assert.equal(steer.params.threadId, THREAD);
        assert.equal(steer.params.expectedTurnId, 'turn_active');
      } else if (c.mode === 'desktop_owned') {
        const entries = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
        assert.deepEqual(entries.map(e => e.method), ['initialize', 'initialized', 'thread/loaded/list', 'thread/loaded/list']);
        assert.ok(!entries.some(e => ['thread/turns/list', 'thread/resume', 'thread/start', 'turn/start', 'turn/steer'].includes(e.method)));
      } else if (c.mode === 'timeout_after_steer') {
        const entries = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
        assert.ok(entries.some(e => e.method === 'turn/steer'), 'turn/steer went out before timeout');
      }
    }
  } finally { await cleanup(); }
});

test('QueueDelivery steers active host first and falls back to codex queue only when unavailable', async () => {
  // Steer succeeds: queue is skipped and message.read records codex_steer.
  {
    const { store, cleanup } = await fixture();
    try {
      await finish(store, 'j_1', 'steered receipt', QUEUE);
      let queued = 0;
      const runtime = owner(store, 'm_a', {
        steerHost: async () => 'steer',
        runQueue: async () => { queued++; },
      });
      await runtime.deliverQueued();
      await runtime.deliverQueued();
      assert.equal(queued, 0);
      const msg = await message(store, 'msg_done_j_1');
      assert.ok(msg.readAt && msg.delivery?.deliveredAt);
      assert.equal(msg.delivery?.via, 'steer');
      assert.equal(msg.delivery?.claimedBy, undefined);
      const readEvents = (await store.events()).filter(e => e.type === 'message.read' && e.messageId === 'msg_done_j_1');
      assert.equal(readEvents.length, 1);
      assert.equal(readEvents[0].detail?.via, 'codex_steer');
    } finally { await cleanup(); }
  }

  // Steer unavailable: falls back to codex queue, and transient queue error retries and clears error when steer succeeds later.
  {
    const { store, cleanup } = await fixture();
    try {
      await finish(store, 'j_1', 'queued receipt', QUEUE);
      let clock = Date.now();
      let mode: 'queue_ok' | 'queue_fail_then_steer' = 'queue_fail_then_steer';
      let queueCalls = 0;
      let steerCalls = 0;
      const runtime = owner(store, 'm_a', {
        now: () => clock,
        steerHost: async () => (++steerCalls === 1 ? 'unavailable' : 'steer'),
        runQueue: async () => { queueCalls++; throw new Error('temporary queue error'); },
      });
      await runtime.deliverQueued();
      assert.equal(queueCalls, 1);
      const afterFail = await message(store, 'msg_done_j_1');
      assert.equal(afterFail.delivery?.attempts, 1);
      assert.match(afterFail.delivery?.lastError ?? '', /temporary queue error/);
      assert.ok(afterFail.delivery?.nextAttemptAt);
      clock += DELIVERY_BACKOFF_MS[0];
      await runtime.deliverQueued();
      assert.equal(queueCalls, 1, 'retry succeeded via steer without calling queue');
      const recovered = await message(store, 'msg_done_j_1');
      assert.equal(recovered.delivery?.via, 'steer');
      assert.equal(recovered.delivery?.lastError, undefined);
      assert.equal(recovered.delivery?.nextAttemptAt, undefined);
      assert.ok(recovered.readAt);

      mode = 'queue_ok';
      assert.equal(mode, 'queue_ok');
      await finish(store, 'j_2', 'fallback ok', QUEUE);
      const { sent, runQueue } = collector();
      const qRuntime = owner(store, 'm_b', {
        steerHost: async () => 'unavailable',
        runQueue,
      });
      await qRuntime.deliverQueued();
      assert.equal(sent.length, 1);
      const msg2 = await message(store, 'msg_done_j_2');
      assert.equal(msg2.delivery?.via, 'queue');
      const readEvent = (await store.events()).find(e => e.type === 'message.read' && e.messageId === 'msg_done_j_2');
      assert.equal(readEvent?.detail?.via, 'codex_queue');
    } finally { await cleanup(); }
  }
});

test('QueueDelivery never retries or falls back after response loss (unknown steer or QueueAckLost)', async () => {
  for (const kind of ['steer_unknown', 'steer_rejects'] as const) {
    const { store, cleanup } = await fixture();
    try {
      await finish(store, 'j_1', 'lost ack', QUEUE);
      let steerCalls = 0;
      let queueCalls = 0;
      const runtime = owner(store, 'm_a', {
        steerHost: async () => {
          steerCalls++;
          if (kind === 'steer_rejects') throw new Error('proxy disconnected');
          return 'unknown';
        },
        runQueue: async () => { queueCalls++; },
      });
      await runtime.deliverQueued();
      await runtime.deliverQueued();
      assert.equal(steerCalls, 1);
      assert.equal(queueCalls, 0);
      const msg = await message(store, 'msg_done_j_1');
      assert.equal(msg.readAt, undefined);
      assert.equal(msg.delivery?.via, 'unknown');
      assert.equal(msg.delivery?.attempts, 1);
      assert.ok(msg.delivery?.gaveUpAt);
      assert.equal(msg.delivery?.claimedBy, undefined);
      assert.equal(msg.delivery?.claimedAt, undefined);
      assert.equal(msg.delivery?.nextAttemptAt, undefined);
      const ev = (await store.events()).find(e => e.type === 'message.delivery_failed' && e.messageId === 'msg_done_j_1');
      assert.equal(ev?.jobId, 'j_1');
      assert.equal(ev?.detail?.via, 'unknown');
      assert.notEqual(await runtime.prepareIdleStop(), false);
    } finally { await cleanup(); }
  }

  // Preserves prior retryable failure attempt count when a later QueueAckLost happens.
  {
    const { store, cleanup } = await fixture();
    try {
      await finish(store, 'j_1', 'ack lost after retry', QUEUE);
      let clock = Date.now();
      let queueCalls = 0;
      const runtime = owner(store, 'm_a', {
        now: () => clock,
        steerHost: async () => 'unavailable',
        runQueue: async () => {
          queueCalls++;
          if (queueCalls === 1) throw new Error('transient');
          throw new QueueAckLost('timed out waiting for queue ack');
        },
      });
      await runtime.deliverQueued();
      assert.equal((await message(store, 'msg_done_j_1')).delivery?.attempts, 1);
      clock += DELIVERY_BACKOFF_MS[0];
      await runtime.deliverQueued();
      clock += 3_600_000;
      await runtime.deliverQueued();
      assert.equal(queueCalls, 2);
      const msg = await message(store, 'msg_done_j_1');
      assert.equal(msg.readAt, undefined);
      assert.equal(msg.delivery?.via, 'unknown');
      assert.equal(msg.delivery?.attempts, 2);
      assert.ok(msg.delivery?.gaveUpAt);
      assert.equal(msg.delivery?.nextAttemptAt, undefined);
      assert.notEqual(await runtime.prepareIdleStop(), false);
    } finally { await cleanup(); }
  }
});

test('QueueDelivery preserves read state when unknown settles after inbox read and ignores empty queue threadId', async () => {
  const { store, cleanup } = await fixture();
  try {
    await finish(store, 'j_empty', 'empty thread', { route: 'queue', threadId: '' });
    await finish(store, 'j_1', 'already read while unknown', QUEUE);
    await store.transaction(state => {
      state.messages.msg_empty_dest = {
        id: 'msg_empty_dest', fromAgentId: 'a_1', toAgentId: 'h_1', body: 'hi',
        createdAt: new Date().toISOString(), destination: { route: 'queue', threadId: '' },
      };
    });
    const state = await store.load();
    assert.equal(queueThread(state, state.messages.msg_done_j_empty), undefined);
    assert.equal(queueThread(state, state.messages.msg_empty_dest), undefined);

    const runtime = owner(store, 'm_a', {
      steerHost: async () => {
        await store.transaction(s => { s.messages.msg_done_j_1.readAt = new Date().toISOString(); });
        return 'unknown';
      },
      runQueue: async () => { throw new Error('must not run'); },
    });
    await runtime.deliverQueued();
    const msg = await message(store, 'msg_done_j_1');
    assert.ok(msg.readAt);
    assert.equal(msg.delivery?.claimedBy, undefined);
    assert.equal(msg.delivery?.claimedAt, undefined);
    assert.equal(msg.delivery?.gaveUpAt, undefined);
    const failedEvents = (await store.events()).filter(e => e.type === 'message.delivery_failed' && e.messageId === 'msg_done_j_1');
    assert.equal(failedEvents.length, 0);
  } finally { await cleanup(); }
});
