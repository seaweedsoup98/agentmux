import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeFailure } from '../src/compatibility.js';
import { readableMessages, truncationNote } from '../src/delivery.js';
import { appendEvent } from '../src/events.js';
import { fullJob, jobBodyPath, jobsDir } from '../src/job-body.js';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { ToolError } from '../src/tool-error.js';
import type { AgentJob, AgentSession, AgentmuxState, ExecutionController, ExecutionRequest, JobStatus } from '../src/types.js';
import { executeWait } from '../src/wait-cli.js';

const DAY = 24 * 60 * 60_000;
const now = () => new Date().toISOString();
/** 10,000 characters whose parts differ, so a cut shows where it was made. */
const ANSWER = 'A'.repeat(4000) + 'B'.repeat(4000) + 'C'.repeat(1991) + ' the end.';
const GONE = (chars: number) => '\n[AgentMux: the full text (' + chars + ' characters) is gone; this is its first 400.]';

function worker(id: string, extra: Partial<AgentSession> = {}): AgentSession {
  return { id, provider: 'codex', cwd: '.', access: 'read-only', status: 'idle', nativeSessionId: 'thread-' + id, createdAt: now(), updatedAt: now(), ...extra };
}

/** A temporary state and a manager whose execution only records what it is given: nothing runs. */
async function fixture(name: string) {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-job-body-' + name + '-'));
  const store = new StateStore(join(root, 'state.json'));
  const submitted: ExecutionRequest[] = [];
  const execution: ExecutionController = {
    owner: { pid: process.pid, instanceId: 'm_job_body', persistent: false, mode: 'local' },
    async submit(request) { submitted.push(request); },
    async cancel() {},
    async status() { return { mode: 'local', owner: this.owner, activeJobs: 0 }; },
    async shutdown() {},
  };
  const manager = () => AgentManager.create(store, undefined, execution);
  return { root, store, submitted, manager, cleanup: () => rm(root, { recursive: true, force: true }).catch(() => undefined) };
}

/** A job of worker `agent` that runs and then ends with `fields`, in a transaction of its own as the runtime
 * ends one; its receipt goes to worker a_p unless `replyTo` is null. */
async function finish(store: StateStore, id: string, fields: Partial<AgentJob>, options: { agent?: string; status?: JobStatus; replyTo?: string | null } = {}) {
  const agent = options.agent ?? 'a_w', status = options.status ?? 'succeeded';
  await store.transaction((s) => {
    s.agents.a_p ??= worker('a_p');
    s.agents[agent] ??= worker(agent);
    s.agents[agent].latestJobId = id;
    s.jobs[id] = { id, agentId: agent, status: 'running', createdAt: now(), startedAt: now(), ...(options.replyTo === null ? {} : { replyToId: options.replyTo ?? 'a_p' }) };
  });
  await store.transaction((s) => {
    Object.assign(s.jobs[id], { status, finishedAt: now() }, fields);
    if (status !== 'succeeded') Object.assign(s.agents[agent], { status: 'error', blockedByJobId: id });
    appendEvent(s, { type: ('job.' + status) as 'job.succeeded', createdAt: now(), agentId: agent, jobId: id });
  });
}

const stateFile = async (store: StateStore): Promise<AgentmuxState> => JSON.parse(await readFile(store.path, 'utf8'));
const bodyFile = async (store: StateStore, id: string) => JSON.parse(await readFile(jobBodyPath(store.path, id), 'utf8'));
const exists = (path: string) => stat(path).then(() => true, () => false);

test('a job that ends with a long answer keeps 400 characters in the state and all of it in its file, and wait, result and a receipt read it whole', async () => {
  const x = await fixture('answer');
  try {
    await finish(x.store, 'j_long', { response: ANSWER });
    const stored = (await stateFile(x.store)).jobs.j_long;
    assert.equal(stored.response, ANSWER.slice(0, 400));
    assert.deepEqual(stored.body, { chars: { response: 10_000 } });
    assert.deepEqual(await bodyFile(x.store, 'j_long'), { job: 'j_long', text: { response: ANSWER } });

    const manager = await x.manager();
    const waited = await manager.wait(['j_long'], 0);
    assert.equal(waited.jobs[0].response, ANSWER, 'the wait tool returns all of it');
    assert.equal(waited.jobs[0].body, undefined);
    assert.equal((await manager.result('j_long')).response, ANSWER);

    const lines: string[] = [];
    assert.equal(await executeWait({ jobIds: ['j_long'], any: false }, (line) => { lines.push(line); }, { store: x.store }), 0);
    assert.equal(JSON.parse(lines[1]).response, ANSWER, 'agentmux wait prints all of it');

    const [receipt] = await manager.inbox({ agentId: 'a_p' });
    assert.equal(receipt.body, 'codex job j_long succeeded\n' + ANSWER.slice(0, 2000) + '\n' + truncationNote(2000, 10_000, 'j_long'));

    // A reader that lists jobs keeps what the state holds.
    const listed = await manager.status('a_w');
    assert.equal(listed.latestJob?.response, ANSWER.slice(0, 400));
    assert.deepEqual(listed.latestJob?.body, { chars: { response: 10_000 } });
  } finally { await x.cleanup(); }
});

test('only finished jobs move, only their long fields, and a short field needs no file', async () => {
  const x = await fixture('which');
  try {
    await x.store.transaction((s) => {
      s.agents.a_w = worker('a_w', { status: 'running', activeJobId: 'j_run' });
      s.jobs.j_run = { id: 'j_run', agentId: 'a_w', status: 'running', createdAt: now(), startedAt: now(),
        checkpoint: { partialResponse: ANSWER, updatedAt: now() } };
      s.jobs.j_short = { id: 'j_short', agentId: 'a_w', status: 'succeeded', createdAt: now(), finishedAt: now(), response: 'x'.repeat(400), stderr: 'warning' };
    });
    const state = await stateFile(x.store);
    assert.equal(state.jobs.j_run.checkpoint?.partialResponse, ANSWER, 'a running job is not touched');
    assert.equal(state.jobs.j_run.body, undefined);
    assert.equal(state.jobs.j_short.response, 'x'.repeat(400));
    assert.equal(state.jobs.j_short.body, undefined);
    assert.deepEqual(await readdir(jobsDir(x.store.path)).catch(() => []), []);
  } finally { await x.cleanup(); }
});

test('recover of a failed job uses the whole task from its file, and every long field of the job moves', async () => {
  const x = await fixture('recover');
  try {
    const task = 'T'.repeat(9000) + ' and then finish the task.';
    const message = 'M'.repeat(1000);
    await finish(x.store, 'j_failed', {
      failure: makeFailure('PROVIDER_FAILED', 'preflight', 'runtime', message), error: message, stderr: 'E'.repeat(5000),
      recoveryPrompt: task, checkpoint: { launchAttempted: false, partialResponse: 'P'.repeat(3000), updatedAt: now() },
    }, { status: 'failed' });
    const stored = (await stateFile(x.store)).jobs.j_failed;
    assert.deepEqual(stored.body, { chars: { error: 1000, stderr: 5000, recoveryPrompt: task.length, 'failure.message': 1000, 'checkpoint.partialResponse': 3000 } });
    for (const value of [stored.error, stored.stderr, stored.recoveryPrompt, stored.failure?.message, stored.checkpoint?.partialResponse]) assert.equal(value?.length, 400);
    assert.equal(stored.failure?.code, 'PROVIDER_FAILED', 'the rest of the job stays');

    const manager = await x.manager();
    const recovered = await manager.recover({ jobId: 'j_failed', mode: 'retry' });
    assert.equal(recovered.job.recoveryOf, 'j_failed');
    assert.equal(x.submitted.at(-1)?.prompt, task);
  } finally { await x.cleanup(); }
});

test('a deleted body file gives the head and a note, never an error', async () => {
  const x = await fixture('gone');
  try {
    await finish(x.store, 'j_long', { response: ANSWER });
    await finish(x.store, 'j_task', { failure: makeFailure('PROVIDER_FAILED', 'preflight', 'runtime', 'not started'), error: 'not started',
      recoveryPrompt: ANSWER, checkpoint: { launchAttempted: false, updatedAt: now() } }, { agent: 'a_f', status: 'failed' });
    await rm(jobBodyPath(x.store.path, 'j_long'));
    await rm(jobBodyPath(x.store.path, 'j_task'));
    const manager = await x.manager();

    const [job] = (await manager.wait(['j_long'], 0)).jobs;
    assert.equal(job.response, ANSWER.slice(0, 400) + GONE(10_000));
    assert.equal(job.body?.missing, true);
    const lines: string[] = [];
    assert.equal(await executeWait({ jobIds: ['j_long'], any: false }, (line) => { lines.push(line); }, { store: x.store }), 0);
    assert.equal(JSON.parse(lines[1]).response, ANSWER.slice(0, 400) + GONE(10_000));
    const receipts = await manager.inbox({ agentId: 'a_p' });
    assert.equal(receipts.find((m) => m.jobId === 'j_long')?.body, 'codex job j_long succeeded\n' + ANSWER.slice(0, 400) + GONE(10_000));

    // recover does not run what is left of a task as if it were the task.
    await assert.rejects(manager.recover({ jobId: 'j_task', mode: 'retry' }), (error) => error instanceof ToolError && error.code === 'INVALID_INPUT');
    await manager.recover({ jobId: 'j_task', mode: 'retry', prompt: 'the reviewed task' });
    assert.equal(x.submitted.at(-1)?.prompt, 'the reviewed task');
  } finally { await x.cleanup(); }
});

test('pruning a job deletes its body file, and an orphan body file older than a day is deleted', async () => {
  const x = await fixture('prune');
  try {
    await finish(x.store, 'j_old', { response: ANSWER }, { agent: 'a_old', replyTo: null });
    await finish(x.store, 'j_kept', { response: ANSWER }, { replyTo: null });
    const oldFile = jobBodyPath(x.store.path, 'j_old');
    assert.ok(await exists(oldFile));
    // A worker stopped two days ago goes, with its jobs.
    await x.store.transaction((s) => { Object.assign(s.agents.a_old, { status: 'stopped', updatedAt: new Date(Date.now() - 2 * DAY).toISOString() }); });
    assert.equal((await x.store.load()).jobs.j_old, undefined);
    assert.equal(await exists(oldFile), false, 'the body file of a pruned job is deleted');

    const dir = jobsDir(x.store.path);
    const twoDaysAgo = new Date(Date.now() - 2 * DAY);
    const orphan = join(dir, 'j_orphan.json'), recent = join(dir, 'j_recent.json'), temporary = join(dir, 'j_kept.json.123.abc.tmp');
    await writeFile(orphan, JSON.stringify({ job: 'j_orphan', text: {} }));
    for (const path of [recent, temporary]) await writeFile(path, '{}');
    // Files AgentMux did not write stay, however old: the folder may sit next to the user's own files.
    const notes = join(dir, 'notes.json'), lookalike = join(dir, 'j_mine.json');
    await writeFile(notes, '{}');
    await writeFile(lookalike, JSON.stringify({ job: 'someone else' }));
    for (const path of [orphan, temporary, notes, lookalike, jobBodyPath(x.store.path, 'j_kept')]) await utimes(path, twoDaysAgo, twoDaysAgo);
    // A store looks for orphans on its first transaction, then hourly.
    await new StateStore(x.store.path).transaction(() => undefined);
    assert.equal(await exists(orphan), false, 'an orphan older than a day is deleted');
    assert.equal(await exists(temporary), false, 'so is the temporary file of an interrupted write');
    assert.ok(await exists(recent), 'a recent orphan stays: its state may not be written yet');
    assert.ok(await exists(jobBodyPath(x.store.path, 'j_kept')), 'the file of a job in the state stays, however old');
    assert.ok(await exists(notes), 'a file not named like a job body stays');
    assert.ok(await exists(lookalike), 'a file named like one but holding something else stays');
  } finally { await x.cleanup(); }
});

test('a state written the old way, with the whole text inline, reads correctly, and its text moves on the next write', async () => {
  const x = await fixture('inline');
  try {
    const manager = await x.manager();
    const task = 'T'.repeat(9000) + ' and then finish the task.';
    const at = now();
    const old: AgentmuxState = {
      version: 5, teams: {}, delegations: {}, events: [], nextEventSeq: 1,
      agents: { a_p: worker('a_p'), a_w: worker('a_w', { latestJobId: 'j_inline' }), a_f: worker('a_f', { status: 'error', latestJobId: 'j_fail', blockedByJobId: 'j_fail' }) },
      jobs: {
        j_inline: { id: 'j_inline', agentId: 'a_w', status: 'succeeded', createdAt: at, finishedAt: at, replyToId: 'a_p', response: ANSWER },
        j_fail: { id: 'j_fail', agentId: 'a_f', status: 'failed', createdAt: at, finishedAt: at, recoveryPrompt: task, error: 'not started',
          failure: makeFailure('PROVIDER_FAILED', 'preflight', 'runtime', 'not started'), checkpoint: { launchAttempted: false, updatedAt: at } },
      },
      messages: { msg_done_j_inline: { id: 'msg_done_j_inline', fromAgentId: 'a_w', toAgentId: 'a_p', body: 'codex job j_inline succeeded', createdAt: at, kind: 'job_result', jobId: 'j_inline', jobStatus: 'succeeded' } },
    };
    await writeFile(x.store.path, JSON.stringify(old));

    const state = await x.store.load();
    assert.equal(state.jobs.j_inline.response, ANSWER);
    assert.equal((await fullJob(x.store, state.jobs.j_inline)).response, ANSWER);
    const [receipt] = await readableMessages(x.store, state, [state.messages.msg_done_j_inline]);
    assert.equal(receipt.body, 'codex job j_inline succeeded\n' + ANSWER.slice(0, 2000) + '\n' + truncationNote(2000, 10_000, 'j_inline'));
    assert.equal((await manager.inbox({ agentId: 'a_p' }))[0].body, receipt.body);
    assert.equal((await manager.wait(['j_inline'], 0)).jobs[0].response, ANSWER);
    const lines: string[] = [];
    await executeWait({ jobIds: ['j_inline'], any: false }, (line) => { lines.push(line); }, { store: x.store });
    assert.equal(JSON.parse(lines[1]).response, ANSWER);

    // recover is the first write: it reads the inline task, and the write moves the text out.
    await manager.recover({ jobId: 'j_fail', mode: 'retry' });
    assert.equal(x.submitted.at(-1)?.prompt, task);
    const moved = await stateFile(x.store);
    assert.equal(moved.jobs.j_inline.response, ANSWER.slice(0, 400));
    assert.equal(moved.jobs.j_fail.recoveryPrompt, task.slice(0, 400));
    assert.equal((await bodyFile(x.store, 'j_fail')).text.recoveryPrompt, task);
    assert.equal((await manager.wait(['j_inline'], 0)).jobs[0].response, ANSWER);
  } finally { await x.cleanup(); }
});

test('50 finished jobs with 20 KB answers leave a state file under 100 KB', async () => {
  const x = await fixture('small');
  try {
    await x.store.transaction((s) => {
      s.agents.a_w = worker('a_w');
      for (let i = 0; i < 50; i++) {
        s.jobs['j_' + i] = { id: 'j_' + i, agentId: 'a_w', status: 'succeeded', createdAt: now(), finishedAt: now(), response: ('answer ' + i + ' ').padEnd(20_000, '.') };
      }
    });
    const size = (await stat(x.store.path)).size;
    assert.ok(size < 100_000, 'state.json is ' + size + ' bytes');
    assert.equal((await readdir(jobsDir(x.store.path))).length, 50);
    assert.equal((await bodyFile(x.store, 'j_49')).text.response, 'answer 49 '.padEnd(20_000, '.'));
  } finally { await x.cleanup(); }
});

test('when a body file cannot be written, the text stays in the state until a later write moves it', async () => {
  const x = await fixture('order');
  try {
    // A file where the jobs folder should be: no body file can be written.
    await writeFile(jobsDir(x.store.path), 'not a directory');
    await finish(x.store, 'j_long', { response: ANSWER });
    assert.equal((await stateFile(x.store)).jobs.j_long.response, ANSWER);
    await rm(jobsDir(x.store.path));
    await mkdir(jobsDir(x.store.path));
    await x.store.transaction(() => undefined);
    assert.equal((await stateFile(x.store)).jobs.j_long.response, ANSWER.slice(0, 400));
    assert.equal((await bodyFile(x.store, 'j_long')).text.response, ANSWER);
  } finally { await x.cleanup(); }
});
