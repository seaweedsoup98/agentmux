import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentManager } from '../src/manager.js';
import { StateStore } from '../src/state.js';
import { ToolError } from '../src/tool-error.js';
import { writeFakeCommand } from './helpers.js';

function git(dir: string, ...args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile('git', ['-C', dir, ...args], { windowsHide: true }, (error, _out, stderr) => (error ? reject(new Error(stderr || error.message)) : resolvePromise()));
  });
}

/** A git repository with two folders, a and b. */
async function makeRepo(root: string, name: string): Promise<string> {
  const dir = join(root, name);
  for (const sub of ['a', 'b']) {
    await mkdir(join(dir, sub), { recursive: true });
    await writeFile(join(dir, sub, 'file.txt'), sub + '\n');
  }
  await git(root, 'init', dir);
  await git(dir, 'config', 'user.email', 'agentmux@example.invalid');
  await git(dir, 'config', 'user.name', 'agentmux test');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-m', 'base');
  return dir;
}

async function folders(root: string, ...names: string[]): Promise<string[]> {
  const made: string[] = [];
  for (const name of names) {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    made.push(dir);
  }
  return made;
}

/** A host manager over a fake codex. A prompt with SLOW keeps the worker running (an active writer) until it is killed. */
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentmux-cwd-')));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFakeCommand(bin, 'codex', [
    '#!/usr/bin/env node',
    "const prompt = require('node:fs').readFileSync(0, 'utf8');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-x' }));",
    "if (prompt.includes('SLOW')) { setTimeout(() => {}, 120000); } else {",
    "  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));",
    "  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));",
    '}',
  ].join('\n'));
  const oldPath = process.env.PATH;
  const oldHome = process.env.AGENTMUX_HOME;
  // git must stay reachable; the test runner has already left real agent CLIs off PATH.
  process.env.PATH = bin + delimiter + dirname(process.execPath) + delimiter + (oldPath ?? '');
  process.env.AGENTMUX_HOME = join(root, 'home');
  const store = new StateStore(join(root, 'state.json'));
  const manager = await AgentManager.create(store);
  t.after(async () => {
    for (const agent of Object.values((await store.load()).agents)) {
      if (agent.status !== 'stopped') await manager.kill(agent.id).catch(() => undefined);
    }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.AGENTMUX_HOME; else process.env.AGENTMUX_HOME = oldHome;
  });
  return { root, store, manager };
}

async function recorded(store: StateStore) {
  const state = await store.load();
  return { agents: Object.keys(state.agents), jobs: Object.keys(state.jobs), teams: Object.keys(state.teams) };
}

function assertNonGitConflict(error: unknown): true {
  assert.ok(error instanceof ToolError, String(error));
  assert.equal(error.code, 'INVALID_INPUT');
  assert.match(error.message, /not a git repository/);
  assert.match(error.next, /read-only.*another folder.*git repository/);
  return true;
}

test('a host must pass an absolute cwd, and a refused spawn records nothing', async (t) => {
  const { root, store, manager } = await fixture(t);
  const refused = (call: Promise<unknown>, message: RegExp) => assert.rejects(call, (error: unknown) => {
    assert.ok(error instanceof ToolError, String(error));
    assert.equal(error.code, 'INVALID_INPUT');
    assert.match(error.message, message);
    assert.match(error.next, /absolute path of the project folder/);
    return true;
  });
  await refused(manager.spawn({ provider: 'codex', prompt: 'x' }), /cwd is required/);
  await refused(manager.spawn({ provider: 'codex', prompt: 'x', cwd: '   ' }), /cwd is required/);
  await refused(manager.spawn({ provider: 'codex', prompt: 'x', cwd: 'repo' }), /"repo" is not an absolute path/);
  await refused(manager.spawn({ provider: 'codex', prompt: 'x', cwd: '.' }), /not an absolute path/);
  // One bad item refuses the whole batch before its team or any worker is recorded.
  await refused(manager.spawnMany([
    { provider: 'codex', prompt: 'fine', cwd: root },
    { provider: 'codex', prompt: 'x', cwd: join('relative', 'dir') },
  ]), /agents\[1\]: cwd "/);
  assert.deepEqual(await recorded(store), { agents: [], jobs: [], teams: [] });
});

test('a child takes its parent folder, resolves a relative cwd against it, and never exceeds its access', async (t) => {
  const { root, store, manager } = await fixture(t);
  const [project, other] = await folders(root, 'project', 'other');
  await mkdir(join(project, 'sub'));

  const parent = await manager.spawn({ provider: 'codex', prompt: 'parent', cwd: project, access: 'read-only' });
  const asParent = await AgentManager.create(store, parent.agent.id);
  const inherited = await asParent.spawn({ provider: 'codex', prompt: 'child' });
  assert.equal(inherited.agent.cwd, project);
  assert.equal(inherited.agent.access, 'read-only');
  const relative = await asParent.spawn({ provider: 'codex', prompt: 'child', cwd: 'sub' });
  assert.equal(relative.agent.cwd, join(project, 'sub'));
  await assert.rejects(asParent.spawn({ provider: 'codex', prompt: 'child', access: 'workspace-write' }), /exceeds caller permission: read-only -> workspace-write/);

  // The parent is the ceiling for a writer too: workspace-write cannot hand out full.
  const writer = await manager.spawn({ provider: 'codex', prompt: 'writer', cwd: other, access: 'workspace-write' });
  const asWriter = await AgentManager.create(store, writer.agent.id);
  await assert.rejects(asWriter.spawn({ provider: 'codex', prompt: 'child', access: 'full' }), /exceeds caller permission: workspace-write -> full/);
  const equal = await asWriter.spawn({ provider: 'codex', prompt: 'child', access: 'read-only' });
  assert.equal(equal.agent.access, 'read-only');
  assert.equal(equal.agent.cwd, other);
});

test('writers in different folders of one git repository conflict, and the second gets a worktree', async (t) => {
  const { root, manager } = await fixture(t);
  const repo = await makeRepo(root, 'repo');
  const elsewhere = await makeRepo(root, 'elsewhere');

  const first = await manager.spawn({ provider: 'codex', prompt: 'one SLOW', cwd: join(repo, 'a') });
  assert.equal(first.agent.workspace, 'shared');
  assert.equal(first.agent.cwd, join(repo, 'a'));

  const second = await manager.spawn({ provider: 'codex', prompt: 'two SLOW', cwd: join(repo, 'b') });
  assert.equal(second.agent.workspace, 'worktree');
  assert.ok(second.agent.worktreePath);
  assert.equal(second.agent.cwd, join(second.agent.worktreePath, 'b'));
  assert.equal(await realpath(second.agent.gitRoot!), repo);

  // A reader never conflicts, another repository never does, and an explicit "shared" is honoured.
  const reader = await manager.spawn({ provider: 'codex', prompt: 'read SLOW', cwd: join(repo, 'a'), access: 'read-only' });
  assert.equal(reader.agent.workspace, 'shared');
  const unrelated = await manager.spawn({ provider: 'codex', prompt: 'other SLOW', cwd: join(elsewhere, 'a') });
  assert.equal(unrelated.agent.workspace, 'shared');
  const chosen = await manager.spawn({ provider: 'codex', prompt: 'chosen SLOW', cwd: join(repo, 'a'), workspace: 'shared' });
  assert.equal(chosen.agent.workspace, 'shared');
});

test('a stopped writer is not an active writer', async (t) => {
  const { root, manager } = await fixture(t);
  const repo = await makeRepo(root, 'repo');
  const [plain] = await folders(root, 'plain');

  const inGit = await manager.spawn({ provider: 'codex', prompt: 'one SLOW', cwd: join(repo, 'a') });
  await manager.kill(inGit.agent.id);
  const afterGit = await manager.spawn({ provider: 'codex', prompt: 'two SLOW', cwd: join(repo, 'b') });
  assert.equal(afterGit.agent.workspace, 'shared');
  assert.equal(afterGit.agent.worktreePath, undefined);

  const outside = await manager.spawn({ provider: 'codex', prompt: 'one SLOW', cwd: plain });
  await manager.kill(outside.agent.id);
  const afterOutside = await manager.spawn({ provider: 'codex', prompt: 'two SLOW', cwd: plain });
  assert.equal(afterOutside.agent.workspace, 'shared');
});

test('outside git a second writer in the same folder, or one inside or around it, is refused', async (t) => {
  const { root, store, manager } = await fixture(t);
  const [plain, inner, around, elsewhere] = await folders(root, 'plain', join('plain', 'inner'), join('around', 'inner'), 'elsewhere');

  const writer = await manager.spawn({ provider: 'codex', prompt: 'one SLOW', cwd: plain });
  assert.equal(writer.agent.workspace, 'shared');
  const before = await recorded(store);
  await assert.rejects(manager.spawn({ provider: 'codex', prompt: 'same SLOW', cwd: plain }), assertNonGitConflict);
  await assert.rejects(manager.spawn({ provider: 'codex', prompt: 'inside SLOW', cwd: inner }), (error: unknown) => {
    assertNonGitConflict(error);
    assert.match((error as ToolError).message, new RegExp(writer.agent.id));
    return true;
  });
  assert.deepEqual(await recorded(store), before, 'a refused writer records nothing');

  // The folder around a writer conflicts too.
  const nested = await manager.spawn({ provider: 'codex', prompt: 'nested SLOW', cwd: around });
  assert.equal(nested.agent.workspace, 'shared');
  await assert.rejects(manager.spawn({ provider: 'codex', prompt: 'outer SLOW', cwd: join(around, '..') }), assertNonGitConflict);

  // What does not conflict still starts: a reader, another folder, and a worker that asks for "shared".
  assert.equal((await manager.spawn({ provider: 'codex', prompt: 'read SLOW', cwd: plain, access: 'read-only' })).agent.workspace, 'shared');
  assert.equal((await manager.spawn({ provider: 'codex', prompt: 'far SLOW', cwd: elsewhere })).agent.workspace, 'shared');
  assert.equal((await manager.spawn({ provider: 'codex', prompt: 'knowing SLOW', cwd: plain, workspace: 'shared' })).agent.workspace, 'shared');
});

test('spawn_many isolates writers of one repository and refuses a later writer outside git', async (t) => {
  const { root, manager } = await fixture(t);
  const repo = await makeRepo(root, 'repo');
  const [plain, inner, elsewhere] = await folders(root, 'plain', join('plain', 'inner'), 'elsewhere');

  const batch = await manager.spawnMany([
    { provider: 'codex', prompt: 'one SLOW', cwd: join(repo, 'a') },
    { provider: 'codex', prompt: 'two SLOW', cwd: join(repo, 'b') },
    { provider: 'codex', prompt: 'read SLOW', cwd: join(repo, 'a'), access: 'read-only' },
  ]);
  assert.ok(batch.every((result) => result.ok));
  const agents = batch.flatMap((result) => (result.ok ? [result.agent] : []));
  assert.deepEqual(agents.map((agent) => agent.workspace), ['worktree', 'worktree', 'shared']);
  assert.notEqual(agents[0].worktreePath, agents[1].worktreePath);

  const outside = await manager.spawnMany([
    { provider: 'codex', prompt: 'one SLOW', cwd: plain },
    { provider: 'codex', prompt: 'inside SLOW', cwd: inner },
    { provider: 'codex', prompt: 'far SLOW', cwd: elsewhere },
  ]);
  assert.deepEqual(outside.map((result) => result.ok), [true, false, true]);
  const refused = outside[1];
  assert.ok(!refused.ok);
  assertNonGitConflict(refused.cause);
  assert.match(refused.error, /agents\[0\]/);
});
