import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { receiptBody } from '../src/delivery.js';
import { appendEvent } from '../src/events.js';
import { AgentManager } from '../src/manager.js';
import { rememberUsage, usageKey } from '../src/provider-health.js';
import { EVENT_LOG_MAX_BYTES, StateStore } from '../src/state.js';
import type { AgentEvent, AgentmuxState, UsageSnapshot } from '../src/types.js';

async function fresh(name: string) {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-' + name + '-'));
  return { root, store: new StateStore(join(root, 'state.json')) };
}

/** AgentMux 0.6.0 (src/state.ts) refuses any other state file with "Unsupported state format". */
function loadableBy060(text: string): boolean {
  const value = JSON.parse(text);
  return !(value.version !== 5 || !value.agents || !value.jobs || !value.teams || !value.messages ||
    !value.delegations || !Array.isArray(value.events) || typeof value.nextEventSeq !== 'number');
}

function event(seq: number, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { id: 'evt_' + seq.toString(36).padStart(8, '0'), seq, type: 'team.created', createdAt: '2026-12-01T00:00:00.000Z', ...extra };
}

/** A state file as AgentMux 0.6.0 writes it: events inside, usage inside. */
function v060(events: AgentEvent[], extra: Partial<AgentmuxState> = {}): AgentmuxState {
  return { version: 5, agents: {}, jobs: {}, teams: {}, messages: {}, delegations: {}, events, nextEventSeq: events.length + 1, ...extra };
}

async function logLines(path: string): Promise<AgentEvent[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as AgentEvent);
}

const at = () => new Date().toISOString();

test('a 0.6.0 state file: its events move to events.jsonl in order, and 0.6.0 can still load the file', async () => {
  const { store } = await fresh('migrate');
  const old = Array.from({ length: 50 }, (_, i) => event(i + 1));
  await writeFile(store.path, JSON.stringify(v060(old)));
  assert.deepEqual((await store.events()).map((e) => e.seq), old.map((e) => e.seq), 'readable before any write moves them');

  await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at() }); });
  const text = await readFile(store.path, 'utf8');
  assert.ok(loadableBy060(text), 'version 5 with events and delegations present');
  const written = JSON.parse(text) as AgentmuxState;
  assert.deepEqual(written.events, []);
  assert.equal(written.nextEventSeq, 52);
  assert.deepEqual((await logLines(store.eventLogPath)).map((e) => e.seq), Array.from({ length: 51 }, (_, i) => i + 1));

  // A 0.6.0 process that was not restarted keeps appending to the file: the next 0.7 write moves those too.
  const raw = JSON.parse(await readFile(store.path, 'utf8')) as AgentmuxState;
  raw.events.push(event(52), event(53));
  raw.nextEventSeq = 54;
  await writeFile(store.path, JSON.stringify(raw));
  await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at() }); });
  assert.deepEqual((await logLines(store.eventLogPath)).map((e) => e.seq), Array.from({ length: 54 }, (_, i) => i + 1));
  assert.ok(loadableBy060(await readFile(store.path, 'utf8')));
});

test('two 0.7 writers racing on a 0.6.0 state file move its events exactly once', async () => {
  const { store } = await fresh('migrate-race');
  await writeFile(store.path, JSON.stringify(v060(Array.from({ length: 40 }, (_, i) => event(i + 1)))));
  const stores = [store, new StateStore(store.path), new StateStore(store.path)];
  await Promise.all(stores.map((s, i) => s.transaction((state) => { appendEvent(state, { type: 'team.created', createdAt: at(), detail: { writer: i } }); })));
  const seqs = (await logLines(store.eventLogPath)).map((e) => e.seq);
  assert.deepEqual(seqs, Array.from({ length: 43 }, (_, i) => i + 1));
});

test('events reach the log only after the state is written, and never from a transaction that fails', async () => {
  const { store } = await fresh('after-commit');
  await store.transaction((s) => { s.teams.t = { id: 't', createdAt: at(), updatedAt: at() }; });

  await assert.rejects(store.transaction((s) => {
    appendEvent(s, { type: 'team.created', createdAt: at(), teamId: 't_bad' });
    s.teams.t_bad = { id: 't_bad', createdAt: at(), updatedAt: at() };
    throw new Error('validation failed');
  }), /validation failed/);
  assert.deepEqual(await logLines(store.eventLogPath), []);
  assert.equal((await store.load()).nextEventSeq, 1, 'the seq of a failed transaction is not used');

  // The state write itself fails: nothing reaches the log.
  const internals = store as unknown as { writeUnlocked: (s: AgentmuxState) => Promise<void>; appendEvents: (e: AgentEvent[]) => Promise<void> };
  const write = internals.writeUnlocked;
  internals.writeUnlocked = async () => { throw new Error('disk full'); };
  await assert.rejects(store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at() }); }), /disk full/);
  internals.writeUnlocked = write;
  assert.deepEqual(await logLines(store.eventLogPath), []);

  // When the log is written, the change it describes is already in state.json.
  const append = internals.appendEvents;
  let committed: AgentmuxState | undefined;
  internals.appendEvents = async (events) => {
    committed = JSON.parse(await readFile(store.path, 'utf8'));
    return append.call(store, events);
  };
  await store.transaction((s) => {
    s.teams.t2 = { id: 't2', createdAt: at(), updatedAt: at() };
    appendEvent(s, { type: 'team.created', createdAt: at(), teamId: 't2' });
  });
  assert.ok(committed?.teams.t2, 'state.json had the team when its event was appended');
  assert.deepEqual(committed?.events, []);
  assert.deepEqual((await logLines(store.eventLogPath)).map((e) => e.teamId), ['t2']);
});

test('the log rotates before passing 4 MiB and keeps one older file', async () => {
  const { root, store } = await fresh('rotate');
  const line = (seq: number) => JSON.stringify(event(seq, { type: 'provider.progress', detail: { pad: 'x'.repeat(1000) } })) + '\n';
  const fill = async (from: number) => {
    const lines: string[] = [];
    let size = 0, seq = from;
    while (size + line(seq).length < EVENT_LOG_MAX_BYTES - 200) { const l = line(seq++); lines.push(l); size += l.length; }
    await writeFile(store.eventLogPath, lines.join(''));
    return { size, next: seq };
  };
  const first = await fill(1);
  await writeFile(store.path, JSON.stringify(v060([], { nextEventSeq: first.next })));
  // Fits: no rotation yet.
  await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at() }); });
  assert.ok((await stat(store.eventLogPath)).size <= EVENT_LOG_MAX_BYTES);
  await assert.rejects(stat(join(root, 'events.1.jsonl')));
  // The next one would pass 4 MiB.
  await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at(), detail: { pad: 'y'.repeat(2000) } }); });
  assert.equal((await stat(join(root, 'events.1.jsonl'))).size > first.size, true);
  assert.deepEqual((await logLines(store.eventLogPath)).map((e) => e.seq), [first.next + 1]);
  assert.equal((await store.events()).length, first.next + 1, 'readers see both files');

  // A second rotation replaces the older file.
  const nextSeq = (await store.load()).nextEventSeq;
  const second = await fill(nextSeq);
  const state = JSON.parse(await readFile(store.path, 'utf8')) as AgentmuxState;
  state.nextEventSeq = second.next;
  await writeFile(store.path, JSON.stringify(state));
  await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at(), detail: { pad: 'y'.repeat(2000) } }); });
  const rotated = await logLines(join(root, 'events.1.jsonl'));
  assert.equal(rotated[0].seq, nextSeq);
  await assert.rejects(stat(join(root, 'events.2.jsonl')));
});

test('concurrent writers in separate processes keep every event once, in seq order', async () => {
  const { root, store } = await fresh('concurrent');
  const script = join(root, 'writer.mts');
  await writeFile(script, [
    "import { StateStore } from " + JSON.stringify(pathToFileURL(resolve('src/state.ts')).href) + ";",
    "import { appendEvent } from " + JSON.stringify(pathToFileURL(resolve('src/events.ts')).href) + ";",
    "const [path, tag, count] = process.argv.slice(2);",
    "const store = new StateStore(path);",
    "for (let i = 0; i < Number(count); i++) await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: new Date().toISOString(), detail: { tag, i } }); appendEvent(s, { type: 'team.created', createdAt: new Date().toISOString(), detail: { tag, i, second: true } }); });",
  ].join('\n'));
  const run = (tag: string) => new Promise<void>((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, store.path, tag, '12'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', fail);
    child.once('exit', (code) => (code === 0 ? done() : fail(new Error(tag + ' exited ' + code + ': ' + stderr))));
  });
  const local = (async () => {
    for (let i = 0; i < 12; i++) await store.transaction((s) => { appendEvent(s, { type: 'team.created', createdAt: at(), detail: { tag: 'local', i } }); });
  })();
  await Promise.all([run('a'), run('b'), local]);

  const lines = await logLines(store.eventLogPath);
  assert.deepEqual(lines.map((e) => e.seq), Array.from({ length: 60 }, (_, i) => i + 1), 'file order is seq order, none lost or repeated');
  for (const tag of ['a', 'b']) assert.equal(lines.filter((e) => e.detail?.tag === tag).length, 24);
  const state = JSON.parse(await readFile(store.path, 'utf8')) as AgentmuxState;
  assert.equal(state.nextEventSeq, 61);
  assert.deepEqual(state.events, []);
});

test('a terminal job event still creates the result receipt in the same transaction', async () => {
  const { store } = await fresh('receipt');
  const now = at();
  await store.transaction((s) => {
    s.hostSessions = { h_host: { id: 'h_host', connectionId: 'c', ownerPid: process.pid, createdAt: now, updatedAt: now } };
    s.agents.a_w = { id: 'a_w', provider: 'codex', cwd: '.', access: 'read-only', status: 'running', activeJobId: 'j_1', latestJobId: 'j_1', createdAt: now, updatedAt: now };
    s.jobs.j_1 = { id: 'j_1', agentId: 'a_w', status: 'running', createdAt: now, startedAt: now, replyToId: 'h_host' };
  });
  await store.transaction((s) => {
    const job = s.jobs.j_1;
    job.status = 'succeeded'; job.response = 'all done'; job.finishedAt = at();
    s.agents.a_w.status = 'idle'; s.agents.a_w.activeJobId = undefined;
    appendEvent(s, { type: 'job.succeeded', createdAt: job.finishedAt, agentId: 'a_w', jobId: 'j_1' });
  });
  const state = await store.load();
  const receipt = state.messages.msg_done_j_1;
  assert.equal(receipt?.toAgentId, 'h_host');
  assert.equal(receipt?.kind, 'job_result');
  assert.equal(receipt?.body, 'codex job j_1 succeeded', 'the state keeps the head line; the output stays on the job');
  assert.equal(receiptBody(state, receipt!), 'codex job j_1 succeeded\nall done');
  assert.deepEqual((await logLines(store.eventLogPath)).map((e) => [e.type, e.messageId]),
    [['job.succeeded', undefined], ['message.sent', 'msg_done_j_1']]);
});

test('the events API and selectEvents read the log files, with afterSeq and filters', async () => {
  const { root, store } = await fresh('events-api');
  await writeFile(join(root, 'events.1.jsonl'), [event(1), event(2, { type: 'agent.spawned', agentId: 'a_x' })].map((e) => JSON.stringify(e)).join('\n') + '\n');
  // A line cut short by a crash is skipped.
  await writeFile(store.eventLogPath, [event(3), event(4, { type: 'agent.spawned', agentId: 'a_x' })].map((e) => JSON.stringify(e)).join('\n') + '\n{"id":"evt_');
  // Left in state.json by a 0.6.0 process.
  await writeFile(store.path, JSON.stringify(v060([event(5, { type: 'agent.stopped', agentId: 'a_x' })])));
  assert.deepEqual((await store.events()).map((e) => e.seq), [1, 2, 3, 4, 5]);

  const manager = await AgentManager.create(store, undefined);
  assert.deepEqual((await manager.events()).map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual((await manager.events({ afterSeq: 2 })).map((e) => e.seq), [3, 4, 5]);
  assert.deepEqual((await manager.events({ agentId: 'a_x', types: ['agent.spawned'] })).map((e) => e.seq), [2, 4]);
  assert.deepEqual((await manager.events({ afterSeq: 1, limit: 2 })).map((e) => e.seq), [2, 3]);
  assert.deepEqual(JSON.parse(await readFile(store.path, 'utf8')).events, [], 'creating the manager wrote the state and moved event 5');
  await manager.shutdown();
  const text = await readFile(store.eventLogPath, 'utf8');
  assert.deepEqual(text.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l).seq]; } catch { return []; } }), [3, 4, 5],
    'an event appended after a line cut short is not merged into it');
});

function claude(window: string, used: number): UsageSnapshot {
  const observedAt = at();
  return { provider: 'claude', source: 'claude-statusline', observedAt,
    windows: [{ pool: 'claude', window, usedPercent: used, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), observedAt }] };
}

test('quota is written to usage.json and a usage update does not rewrite state.json', async () => {
  const { store } = await fresh('usage');
  await store.updateUsage((u) => rememberUsage(u, claude('five_hour', 10)));
  await assert.rejects(stat(store.path), 'no state.json was created');

  await store.transaction((s) => { s.teams.t = { id: 't', createdAt: at(), updatedAt: at() }; });
  const before = { text: await readFile(store.path, 'utf8'), mtime: (await stat(store.path)).mtimeMs };
  await new Promise((done) => setTimeout(done, 20));
  await store.updateUsage((u) => rememberUsage(u, claude('five_hour', 20)));
  assert.equal(await readFile(store.path, 'utf8'), before.text);
  assert.equal((await stat(store.path)).mtimeMs, before.mtime);
  const usage = JSON.parse(await readFile(store.usagePath, 'utf8'));
  assert.equal(usage[usageKey('claude')].windows[0].usedPercent, 20);
  assert.equal((await store.usage())[usageKey('claude')].windows[0].usedPercent, 20);
});

test('the statusline command writes usage.json and leaves state.json alone', async () => {
  const { root, store } = await fresh('statusline');
  await store.transaction((s) => { s.teams.t = { id: 't', createdAt: at(), updatedAt: at() }; });
  const before = { text: await readFile(store.path, 'utf8'), mtime: (await stat(store.path)).mtimeMs };
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 42, resets_at: Math.floor(Date.now() / 1000) + 3600 } } });
  const code = await new Promise<number | null>((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/index.ts'), 'usage', 'capture-claude', '--quiet'],
      { env: { ...process.env, AGENTMUX_HOME: root, AGENTMUX_STATE_PATH: store.path }, stdio: ['pipe', 'ignore', 'inherit'] });
    child.once('error', fail);
    child.once('exit', done);
    child.stdin.end(input);
  });
  assert.equal(code, 0);
  assert.equal(await readFile(store.path, 'utf8'), before.text);
  assert.equal((await stat(store.path)).mtimeMs, before.mtime);
  const usage = JSON.parse(await readFile(store.usagePath, 'utf8'));
  assert.equal(usage[usageKey('claude')].windows[0].usedPercent, 42);
});

test('quota a 0.6.0 process kept in state.json is read until usage.json exists, then moved once', async () => {
  const { store } = await fresh('usage-move');
  const old: Record<string, UsageSnapshot> = {};
  rememberUsage(old, claude('seven_day', 55));
  await writeFile(store.path, JSON.stringify(v060([], { providerUsage: old })));
  const stateText = await readFile(store.path, 'utf8');
  assert.equal((await store.usage())[usageKey('claude')].windows[0].window, 'seven_day', 'read from the old place');

  // A Claude update merges with the old windows; state.json is still not written.
  await store.updateUsage((u) => rememberUsage(u, claude('five_hour', 5)));
  assert.equal(await readFile(store.path, 'utf8'), stateText);
  const merged = (await store.usage())[usageKey('claude')].windows.map((w) => w.window).sort();
  assert.deepEqual(merged, ['five_hour', 'seven_day']);

  // The next state write drops the old copy; usage.json, which is newer, is kept.
  await store.transaction(() => undefined);
  const written = JSON.parse(await readFile(store.path, 'utf8')) as AgentmuxState;
  assert.equal(written.providerUsage, undefined);
  assert.ok(loadableBy060(JSON.stringify(written)));
  assert.deepEqual((await store.usage())[usageKey('claude')].windows.map((w) => w.window).sort(), ['five_hour', 'seven_day']);
});

test('a state write moves old quota to usage.json when no update has written it yet', async () => {
  const { store } = await fresh('usage-move-first');
  const old: Record<string, UsageSnapshot> = {};
  rememberUsage(old, claude('seven_day', 70));
  await writeFile(store.path, JSON.stringify(v060([], { providerUsage: old })));
  await store.transaction(() => undefined);
  assert.equal((JSON.parse(await readFile(store.path, 'utf8')) as AgentmuxState).providerUsage, undefined);
  assert.equal(JSON.parse(await readFile(store.usagePath, 'utf8'))[usageKey('claude')].windows[0].usedPercent, 70);
});
