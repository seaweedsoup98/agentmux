// Run with node --import tsx scripts/audit-receive.mjs. No real provider, mailbox or CLI calls.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state.ts';
import { AgentManager } from '../src/manager.ts';
import { QueueDelivery, queueThread } from '../src/codex-delivery.ts';
import { HostPush } from '../src/host-push.ts';
import { appendEvent } from '../src/events.ts';

const root = await mkdtemp(join(tmpdir(), 'agentmux-receive-audit-'));
const store = new StateStore(join(root, 'state.json'));
const execution = {
  owner: { pid: process.pid, instanceId: 'audit', mode: 'local', persistent: false },
  async submit() {}, async shutdown() {},
};
const hosts = [];
const findings = [];
const check = (name, ok) => {
  console.log(ok ? 'OK' : 'FINDING', name);
  if (!ok) findings.push(name);
};
try {
  for (const provider of ['codex', 'claude', 'antigravity']) {
    const manager = await AgentManager.create(store, '', execution);
    const { id } = await manager.registerSession({ name: provider + '-audit', provider });
    hosts.push({ manager, id, provider });
  }
  let stored = 0, signaled = 0;
  for (const from of hosts) for (const to of hosts) {
    if (from === to) continue;
    const r = await from.manager.messageSend(to.id, 'test', true);
    if (r.wakeJob || !r.wakeError) signaled++;
    const messages = await to.manager.inbox({ markRead: true });
    if (messages.length === 1 && messages[0].id === r.message.id) stored++;
  }
  check('All six named-host pairs receive their message in the inbox', stored === 6);
  check('No false wake acknowledgement without thread metadata or background listeners', signaled === 0);

  const [a] = hosts;
  const b = await AgentManager.create(store, '', execution);
  hosts.push({ manager: b, ...(await b.registerSession({ name: 'second-codex', provider: 'codex' })) });
  const routeA = { route: 'queue', threadId: 'thread-original' };
  const routeB = { route: 'queue', threadId: 'thread-other' };
  const now = new Date().toISOString();
  await store.transaction(s => {
    s.agents.a_worker = {
      id: 'a_worker', provider: 'claude', cwd: root, access: 'read-only', status: 'running',
      supervisorSessionId: a.id, activeJobId: 'j_active', latestJobId: 'j_active',
      nativeSessionId: 'worker-session', createdAt: now, updatedAt: now, delivery: routeA,
    };
    s.jobs.j_active = {
      id: 'j_active', agentId: 'a_worker', provider: 'claude', status: 'running',
      createdAt: now, replyToId: a.id, delivery: routeA, ownerPid: process.pid, ownerInstanceId: 'audit',
    };
  });
  const worker = await AgentManager.create(store, 'a_worker', execution);
  // Replay the four-worker Desktop case with a live mailbox and a transport that counts every attempt.
  const ids = ['j_c1','j_c2','j_g1','j_g2'];
  await store.transaction(s => {
    ids.forEach((id,i) => {
      const agentId = 'a_' + id;
      s.agents[agentId] = { ...s.agents.a_worker, id:agentId, provider:i<2?'claude':'antigravity',
        activeJobId:id, latestJobId:id };
      s.jobs[id] = { ...s.jobs.j_active, id, agentId, provider:s.agents[agentId].provider, delivery:undefined };
    });
  });
  const host = new HostPush({server:{getClientVersion:()=>({name:'codex'})}}, a.manager, {});
  const how = await host.dispatched(ids, {threadId:'desktop-test-thread'});
  let pushes = 0;
  const probe = new QueueDelivery(store,'probe',{codex:async()=>'fake.exe',
    steerHost:async()=>{ pushes++; return 'unavailable'; }, runQueue:async()=>{ pushes++; }});
  const child = await AgentManager.create(store,'a_j_c1',execution);
  const question = await child.messageSend('parent','which input?');
  await probe.deliver();
  const early = await a.manager.wait(ids,0);
  await store.transaction(s => {
    for (const id of ids) {
      Object.assign(s.jobs[id], { status:'succeeded', finishedAt:now, response:'reply ' + id });
      Object.assign(s.agents['a_'+id], { status:'idle', activeJobId:undefined });
      appendEvent(s,{type:'job.succeeded',createdAt:now,jobId:id,agentId:'a_'+id});
    }
  });
  await probe.deliver();
  const done = await a.manager.wait(ids,0);
  await probe.deliver();
  const receipts = (await store.load()).messages;
  check('Codex wait receives one question and four results with no steer, queue or unread duplicates',
    how==='wait' && early.messages?.length===1 && early.messages[0].id===question.message.id &&
    !done.messages && !done.timedOut && done.jobs.length===4 && done.jobs.every(j=>j.response==='reply '+j.id) &&
    ids.every(id=>receipts['msg_done_'+id]?.readAt) && pushes===0 && !(await a.manager.inbox()).length);
  await child.shutdown();
  const inFlight = await worker.messageSend('parent', 'question-during-queue');
  let shownInInbox = false, submitted = false;
  const delivery = new QueueDelivery(store, 'audit', {
    codex: async () => 'fake.exe',
    runQueue: async (_, thread, text) => {
      // Pause at exactly the point where the CLI is running, before success is recorded.
      const messages = await a.manager.inbox({ markRead: true });
      shownInInbox = messages.some(m => m.id === inFlight.message.id);
      submitted = thread === routeA.threadId && text.includes('question-during-queue');
    },
  });
  await delivery.deliver();
  check('A claimed message is delivered once across queue and inbox', submitted !== shownInInbox);

  const pending = await worker.messageSend('parent', 'question-before-followup');
  const later = await b.send('a_worker', 'follow-up for another host');
  await b.recordDelivery([later.id], routeB);
  const state = await store.load();
  check('Busy worker retains its active job and queues the follow-up',
    state.agents.a_worker.activeJobId === 'j_active' && state.jobs[later.id].status === 'queued');
  const route = queueThread(state, state.messages[pending.message.id]);
  check('An earlier question cannot be redirected to a different host by a later job',
    pending.message.toAgentId === a.id && route !== routeB.threadId);
  const during = await worker.messageSend('parent', 'question-after-followup');
  const latest = await store.load();
  check('A question during the original job cannot be delivered to the other thread',
    during.message.toAgentId === a.id && queueThread(latest, latest.messages[during.message.id]) !== routeB.threadId);
  const wake = await a.manager.messageSend('a_worker', 'please steer', true);
  const carried = (await store.load()).messages[wake.message.id];
  console.log('Busy worker wake:', wake.wakeJob?.status, 'marked read:', !!carried.readAt, 'started:', !!carried.wokenAt);
  if (findings.length) process.exitCode = 1;
} finally {
  for (const { manager } of hosts) await manager.shutdown();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
