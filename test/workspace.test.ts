import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentManager } from '../src/manager.js';
import { pruneState } from '../src/state-prune.js';
import { StateStore } from '../src/state.js';
import {
  applyWorktree,
  assertSupportedGitVersion,
  chooseWorkspace,
  cleanupWorktree,
  createWorktree,
  diffWorktree,
  inspectWorktree,
  isSupportedGitVersion,
  MAX_INLINE_DIFF_BYTES,
  parseGitVersion,
  requireGitVersion,
  snapshotWorkingTree,
  sweepOrphanWorktrees,
} from '../src/workspace.js';

async function readText(path: string): Promise<string> {
  return (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || stdout || error.message));
          return;
        }
        resolvePromise(stdout.trim());
      },
    );
  });
}

async function initRepo(
  dir: string,
  options: { configureUser?: boolean; autocrlf?: boolean } = {},
): Promise<void> {
  await run('git', ['init', dir]);
  if (options.autocrlf) {
    await run('git', ['-C', dir, 'config', 'core.autocrlf', 'true']);
  }
  if (options.configureUser !== false) {
    await run('git', ['-C', dir, 'config', 'user.email', 'agentmux@example.invalid']);
    await run('git', ['-C', dir, 'config', 'user.name', 'agentmux test']);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

test('auto workspace only isolates concurrent writable agents', () => {
  assert.equal(chooseWorkspace('auto', 'read-only', true), 'shared');
  assert.equal(chooseWorkspace('auto', 'workspace-write', false), 'shared');
  assert.equal(chooseWorkspace('auto', 'workspace-write', true), 'worktree');
  assert.equal(chooseWorkspace('shared', 'full', true), 'shared');
  assert.equal(chooseWorkspace('worktree', 'read-only', false), 'worktree');
});

test('git version parsing and >= 2.40 requirement', async () => {
  assert.deepEqual(parseGitVersion('git version 2.40.0'), {
    major: 2,
    minor: 40,
    patch: 0,
    raw: 'git version 2.40.0',
    display: '2.40.0',
  });
  assert.deepEqual(parseGitVersion('git version 2.53.0.windows.1'), {
    major: 2,
    minor: 53,
    patch: 0,
    raw: 'git version 2.53.0.windows.1',
    display: '2.53.0',
  });
  assert.equal(isSupportedGitVersion({ major: 2, minor: 39 }), false);
  assert.equal(isSupportedGitVersion({ major: 2, minor: 40 }), true);
  assert.equal(isSupportedGitVersion({ major: 3, minor: 0 }), true);

  assert.throws(
    () => assertSupportedGitVersion('git version 2.39.9'),
    /Git 2\.40 or later is required.*2\.39\.9/,
  );
  assert.throws(
    () => assertSupportedGitVersion('not a version'),
    /Git 2\.40 or later is required/,
  );

  const current = await requireGitVersion();
  assert.equal(isSupportedGitVersion(current), true);
});

test('snapshot captures modified, staged, and untracked files, excludes ignored, and leaves index unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-snapshot-'));
  const gitRepo = join(root, 'repo');

  await initRepo(gitRepo);
  await writeFile(join(gitRepo, '.gitignore'), 'ignored.log\n');
  await writeFile(join(gitRepo, 'modified.txt'), 'v1\n');
  await writeFile(join(gitRepo, 'staged-mod.txt'), 's1\n');
  await writeFile(join(gitRepo, 'clean.txt'), 'clean\n');
  await run('git', ['-C', gitRepo, 'add', '-A']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'initial']);

  await writeFile(join(gitRepo, 'modified.txt'), 'v2-unstaged\n');
  await writeFile(join(gitRepo, 'staged-mod.txt'), 's2-staged\n');
  await run('git', ['-C', gitRepo, 'add', 'staged-mod.txt']);
  await writeFile(join(gitRepo, 'staged-new.txt'), 'new-staged\n');
  await run('git', ['-C', gitRepo, 'add', 'staged-new.txt']);
  await writeFile(join(gitRepo, 'untracked.txt'), 'untracked\n');
  await writeFile(join(gitRepo, 'ignored.log'), 'ignored-content\n');

  const indexTreeBefore = await run('git', ['-C', gitRepo, 'write-tree']);
  const statusBefore = await run('git', [
    '-C',
    gitRepo,
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
  ]);

  const snapshot = await snapshotWorkingTree(gitRepo);
  assert.match(snapshot, /^[0-9a-f]{40,64}$/);

  const files = (await run('git', ['-C', gitRepo, 'ls-tree', '-r', '--name-only', snapshot]))
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(files, [
    '.gitignore',
    'clean.txt',
    'modified.txt',
    'staged-mod.txt',
    'staged-new.txt',
    'untracked.txt',
  ]);
  assert.equal(await run('git', ['-C', gitRepo, 'show', `${snapshot}:modified.txt`]), 'v2-unstaged');
  assert.equal(await run('git', ['-C', gitRepo, 'show', `${snapshot}:staged-mod.txt`]), 's2-staged');
  assert.equal(await run('git', ['-C', gitRepo, 'show', `${snapshot}:staged-new.txt`]), 'new-staged');
  assert.equal(await run('git', ['-C', gitRepo, 'show', `${snapshot}:untracked.txt`]), 'untracked');

  assert.equal(await run('git', ['-C', gitRepo, 'write-tree']), indexTreeBefore);
  assert.equal(
    await run('git', ['-C', gitRepo, 'status', '--porcelain=v1', '--untracked-files=all']),
    statusBefore,
  );
});

test('createWorktree starts from a dirty repository snapshot and excludes ignored files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-dirty-worktree-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  await initRepo(gitRepo);
  await writeFile(join(gitRepo, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(gitRepo, 'hello.txt'), 'clean\n');
  await run('git', ['-C', gitRepo, 'add', '-A']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'initial']);

  await writeFile(join(gitRepo, 'hello.txt'), 'dirty-unstaged\n');
  await writeFile(join(gitRepo, 'staged.txt'), 'dirty-staged\n');
  await run('git', ['-C', gitRepo, 'add', 'staged.txt']);
  await writeFile(join(gitRepo, 'untracked.txt'), 'dirty-untracked\n');
  await writeFile(join(gitRepo, 'ignored.txt'), 'do-not-copy\n');

  const worktree = await createWorktree('a_dirty', gitRepo, home);

  assert.notEqual(worktree.cwd, gitRepo);
  assert.match(worktree.baseCommit, /^[0-9a-f]{40,64}$/);
  assert.equal(await readText(join(worktree.cwd, 'hello.txt')), 'dirty-unstaged\n');
  assert.equal(await readText(join(worktree.cwd, 'staged.txt')), 'dirty-staged\n');
  assert.equal(await readText(join(worktree.cwd, 'untracked.txt')), 'dirty-untracked\n');
  assert.equal(await exists(join(worktree.cwd, 'ignored.txt')), false);

  const status = await inspectWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(status.exists, true);
  assert.equal(status.changed, false);

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('apply keeps both user and worker edits across different files and different parts of the same file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-merge-clean-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  await initRepo(gitRepo);
  const initialLines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  await writeFile(join(gitRepo, 'shared.txt'), initialLines);
  await writeFile(join(gitRepo, 'worker-file.txt'), 'w0\n');
  await writeFile(join(gitRepo, 'user-file.txt'), 'u0\n');
  await run('git', ['-C', gitRepo, 'add', '-A']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

  const worktree = await createWorktree('a_clean_merge', gitRepo, home);

  // Worker modifies worker-file.txt, adds new-worker.txt, and edits line 12 of shared.txt.
  await writeFile(join(worktree.worktreePath, 'worker-file.txt'), 'w1\n');
  await writeFile(join(worktree.worktreePath, 'new-worker.txt'), 'created\n');
  await writeFile(
    join(worktree.worktreePath, 'shared.txt'),
    Array.from({ length: 12 }, (_, i) => (i === 11 ? 'worker line 12' : `line ${i + 1}`)).join('\n') + '\n',
  );

  // User later edits user-file.txt, creates user-untracked.txt, stages user-staged.txt, and edits line 1 of shared.txt.
  await writeFile(join(gitRepo, 'user-file.txt'), 'u1\n');
  await writeFile(join(gitRepo, 'user-untracked.txt'), 'keep\n');
  await writeFile(join(gitRepo, 'user-staged.txt'), 'staged\n');
  await run('git', ['-C', gitRepo, 'add', 'user-staged.txt']);
  await writeFile(
    join(gitRepo, 'shared.txt'),
    Array.from({ length: 12 }, (_, i) => (i === 0 ? 'user line 1' : `line ${i + 1}`)).join('\n') + '\n',
  );

  const indexTreeBefore = await run('git', ['-C', gitRepo, 'write-tree']);
  const applied = await applyWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);

  assert.equal(applied.applied, true);
  assert.deepEqual(applied.conflicts, []);
  assert.equal(await readText(join(gitRepo, 'worker-file.txt')), 'w1\n');
  assert.equal(await readText(join(gitRepo, 'new-worker.txt')), 'created\n');
  assert.equal(await readText(join(gitRepo, 'user-file.txt')), 'u1\n');
  assert.equal(await readText(join(gitRepo, 'user-untracked.txt')), 'keep\n');
  assert.equal(
    await readText(join(gitRepo, 'shared.txt')),
    ['user line 1', ...Array.from({ length: 10 }, (_, i) => `line ${i + 2}`), 'worker line 12'].join('\n') + '\n',
  );
  assert.equal(await run('git', ['-C', gitRepo, 'write-tree']), indexTreeBefore);

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('same-line conflict leaves working tree unchanged, and markers mode writes conflict markers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-conflict-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  await initRepo(gitRepo);
  await writeFile(join(gitRepo, 'conflict.txt'), 'top\nshared\nbottom\n');
  await writeFile(join(gitRepo, 'clean.txt'), 'base\n');
  await run('git', ['-C', gitRepo, 'add', '-A']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

  const worktree = await createWorktree('a_conflict', gitRepo, home);

  await writeFile(join(worktree.worktreePath, 'conflict.txt'), 'top\nfrom-worker\nbottom\n');
  await writeFile(join(worktree.worktreePath, 'worker-only.txt'), 'worker\n');

  await writeFile(join(gitRepo, 'conflict.txt'), 'top\nfrom-user\nbottom\n');
  await writeFile(join(gitRepo, 'clean.txt'), 'user-edited\n');

  const aborted = await applyWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(aborted.applied, false);
  assert.deepEqual(aborted.conflicts, ['conflict.txt']);
  assert.equal(aborted.patchBytes, 0);
  assert.equal(await readText(join(gitRepo, 'conflict.txt')), 'top\nfrom-user\nbottom\n');
  assert.equal(await readText(join(gitRepo, 'clean.txt')), 'user-edited\n');
  assert.equal(await exists(join(gitRepo, 'worker-only.txt')), false);

  const marked = await applyWorktree(
    worktree.worktreePath,
    worktree.gitRoot,
    worktree.baseCommit,
    { conflicts: 'markers' },
  );
  assert.equal(marked.applied, true);
  assert.equal(marked.conflictMarkers, true);
  assert.deepEqual(marked.conflicts, ['conflict.txt']);
  assert.match(
    await readText(join(gitRepo, 'conflict.txt')),
    /<<<<<<<[\s\S]*from-user[\s\S]*=======[\s\S]*from-worker[\s\S]*>>>>>>>/,
  );
  assert.equal(await readText(join(gitRepo, 'clean.txt')), 'user-edited\n');
  assert.equal(await readText(join(gitRepo, 'worker-only.txt')), 'worker\n');

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('apply preserves CRLF line endings when core.autocrlf=true in repo config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-crlf-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  await initRepo(gitRepo, { autocrlf: true });
  const crlfBase = ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'line8'].join('\r\n') + '\r\n';
  await writeFile(join(gitRepo, 'crlf.txt'), crlfBase);
  await run('git', ['-C', gitRepo, 'add', 'crlf.txt']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

  const worktree = await createWorktree('a_crlf', gitRepo, home);

  await writeFile(
    join(gitRepo, 'crlf.txt'),
    ['user1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'line8'].join('\r\n') + '\r\n',
  );
  await writeFile(
    join(worktree.worktreePath, 'crlf.txt'),
    ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'worker8'].join('\r\n') + '\r\n',
  );

  const applied = await applyWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.conflicts, []);
  const raw = await readFile(join(gitRepo, 'crlf.txt'), 'utf8');
  assert.equal(
    raw,
    ['user1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'worker8'].join('\r\n') + '\r\n',
  );

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('diff and apply handle binary files and deletions accurately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-bin-del-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  const binBefore = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
  const binAfter = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xaa, 0xbb, 0xcc, 0x00]);
  const binAdded = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff, 0x00]);

  await initRepo(gitRepo);
  await writeFile(join(gitRepo, 'image.bin'), binBefore);
  await writeFile(join(gitRepo, 'delete-committed.txt'), 'remove me\n');
  await writeFile(join(gitRepo, 'keep.txt'), 'stay\n');
  await run('git', ['-C', gitRepo, 'add', '-A']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

  // Include an untracked file in the dirty start that the worker deletes.
  await writeFile(join(gitRepo, 'delete-untracked.txt'), 'remove untracked\n');

  const worktree = await createWorktree('a_bin_del', gitRepo, home);

  await writeFile(join(worktree.worktreePath, 'image.bin'), binAfter);
  await writeFile(join(worktree.worktreePath, 'added.bin'), binAdded);
  await rm(join(worktree.worktreePath, 'delete-committed.txt'));
  await rm(join(worktree.worktreePath, 'delete-untracked.txt'));
  await writeFile(join(worktree.worktreePath, 'keep.txt'), 'stay updated\n');

  const diff = await diffWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(diff.changed, true);
  assert.deepEqual(
    diff.files.find((file) => file.path === 'image.bin'),
    { path: 'image.bin', added: null, removed: null, binary: true },
  );
  assert.deepEqual(
    diff.files.find((file) => file.path === 'added.bin'),
    { path: 'added.bin', added: null, removed: null, binary: true },
  );
  assert.deepEqual(
    diff.files.find((file) => file.path === 'delete-committed.txt'),
    { path: 'delete-committed.txt', added: 0, removed: 1 },
  );

  // User adds an unrelated untracked file after worker starts; index must stay clean.
  await writeFile(join(gitRepo, 'user-note.txt'), 'note\n');
  const indexTreeBefore = await run('git', ['-C', gitRepo, 'write-tree']);

  const applied = await applyWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(applied.applied, true);
  assert.equal(Buffer.compare(await readFile(join(gitRepo, 'image.bin')), binAfter), 0);
  assert.equal(Buffer.compare(await readFile(join(gitRepo, 'added.bin')), binAdded), 0);
  assert.equal(await exists(join(gitRepo, 'delete-committed.txt')), false);
  assert.equal(await exists(join(gitRepo, 'delete-untracked.txt')), false);
  assert.equal(await readText(join(gitRepo, 'keep.txt')), 'stay updated\n');
  assert.equal(await readText(join(gitRepo, 'user-note.txt')), 'note\n');
  assert.equal(await run('git', ['-C', gitRepo, 'write-tree']), indexTreeBefore);

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('worktree create, diff, and apply work in a repository with no commits yet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-no-commits-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  await initRepo(gitRepo, { configureUser: false });
  await writeFile(join(gitRepo, 'notes.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n');

  const worktree = await createWorktree('a_unborn', gitRepo, home);
  assert.match(worktree.baseCommit, /^[0-9a-f]{40,64}$/);
  assert.equal(await readText(join(worktree.cwd, 'notes.txt')), 'line 1\nline 2\nline 3\nline 4\nline 5\n');

  await writeFile(join(gitRepo, 'notes.txt'), 'user 1\nline 2\nline 3\nline 4\nline 5\n');
  await writeFile(join(worktree.worktreePath, 'notes.txt'), 'line 1\nline 2\nline 3\nline 4\nworker 5\n');
  await writeFile(join(worktree.worktreePath, 'added.txt'), 'fresh\n');

  const diff = await diffWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(diff.changed, true);
  assert.equal(diff.files.length, 2);

  const applied = await applyWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(applied.applied, true);
  assert.equal(applied.targetHead, undefined);
  assert.equal(await readText(join(gitRepo, 'notes.txt')), 'user 1\nline 2\nline 3\nline 4\nworker 5\n');
  assert.equal(await readText(join(gitRepo, 'added.txt')), 'fresh\n');

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('diffWorktree returns file line counts and enforces the 64 KiB patch threshold', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-diff-cap-'));
  const gitRepo = join(root, 'repo');
  const home = join(root, 'home');

  await initRepo(gitRepo);
  await writeFile(join(gitRepo, 'small.txt'), 'one\ntwo\n');
  await writeFile(join(gitRepo, 'removed.txt'), 'gone\n');
  await run('git', ['-C', gitRepo, 'add', '-A']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

  const worktree = await createWorktree('a_diff_cap', gitRepo, home);
  await writeFile(join(worktree.worktreePath, 'small.txt'), 'one\ntwo-edited\nthree\n');
  await rm(join(worktree.worktreePath, 'removed.txt'));

  const smallDiff = await diffWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(smallDiff.changed, true);
  assert.deepEqual(smallDiff.files, [
    { path: 'removed.txt', added: 0, removed: 1 },
    { path: 'small.txt', added: 2, removed: 1 },
  ]);
  assert.equal(smallDiff.totalAdded, 2);
  assert.equal(smallDiff.totalRemoved, 2);
  assert.ok(smallDiff.patchBytes <= MAX_INLINE_DIFF_BYTES);
  assert.equal(typeof smallDiff.patch, 'string');
  assert.equal(smallDiff.patchOmitted, undefined);

  const bigLine = 'x'.repeat(800);
  const bigContent = Array.from({ length: 100 }, () => bigLine).join('\n') + '\n';
  await writeFile(join(worktree.worktreePath, 'big.txt'), bigContent);

  const largeDiff = await diffWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit);
  assert.equal(largeDiff.changed, true);
  assert.ok(largeDiff.patchBytes > MAX_INLINE_DIFF_BYTES);
  assert.equal(largeDiff.patch, undefined);
  assert.equal(largeDiff.patchOmitted, true);
  assert.equal(largeDiff.totalAdded, 102);
  assert.equal(largeDiff.totalRemoved, 2);
  assert.deepEqual(
    largeDiff.files.find((file) => file.path === 'big.txt'),
    { path: 'big.txt', added: 100, removed: 0 },
  );

  const smallOnly = await diffWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit, {
    files: ['small.txt'],
  });
  assert.deepEqual(smallOnly.files, [{ path: 'small.txt', added: 2, removed: 1 }]);
  assert.equal(typeof smallOnly.patch, 'string');
  assert.match(smallOnly.patch!, /small\.txt/);
  assert.doesNotMatch(smallOnly.patch!, /big\.txt/);

  const bigOnly = await diffWorktree(worktree.worktreePath, worktree.gitRoot, worktree.baseCommit, {
    files: ['big.txt'],
  });
  assert.deepEqual(bigOnly.files, [{ path: 'big.txt', added: 100, removed: 0 }]);
  assert.ok(bigOnly.patchBytes > MAX_INLINE_DIFF_BYTES);
  assert.equal(typeof bigOnly.patch, 'string');
  assert.equal(bigOnly.patchOmitted, undefined);
  assert.match(bigOnly.patch!, /big\.txt/);

  await cleanupWorktree(worktree.worktreePath, worktree.gitRoot, true);
});

test('sweepOrphanWorktrees keeps live workers and removes finished, stale unrecorded, and missing-repo dirs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-sweep-'));
  const home = join(root, 'home');
  const liveRepo = join(root, 'live-repo');
  const deletedRepo = join(root, 'deleted-repo');
  const store = new StateStore(join(root, 'state.json'));

  await initRepo(liveRepo);
  await writeFile(join(liveRepo, 'a.txt'), 'a\n');
  await run('git', ['-C', liveRepo, 'add', 'a.txt']);
  await run('git', ['-C', liveRepo, 'commit', '-m', 'init']);

  await initRepo(deletedRepo);
  await writeFile(join(deletedRepo, 'b.txt'), 'b\n');
  await run('git', ['-C', deletedRepo, 'add', 'b.txt']);
  await run('git', ['-C', deletedRepo, 'commit', '-m', 'init']);

  const wtIdle = await createWorktree('a_idle', liveRepo, home);
  const wtRunning = await createWorktree('a_running', liveRepo, home);
  const wtStopped = await createWorktree('a_stopped', liveRepo, home);
  const wtStoppedRecent = await createWorktree('a_stopped_recent', liveRepo, home);
  const wtUnrecOld = await createWorktree('a_unrec_old', liveRepo, home);
  const wtUnrecFresh = await createWorktree('a_unrec_fresh', liveRepo, home);
  const wtMissingRepo = await createWorktree('a_missing_repo', deletedRepo, home);

  const now = Date.now();
  const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60_000);
  const twoDaysAgoIso = new Date(now - 2 * 24 * 60 * 60_000).toISOString();
  const eightDaysAgoIso = new Date(now - 8 * 24 * 60 * 60_000).toISOString();
  await utimes(wtIdle.worktreePath, tenDaysAgo, tenDaysAgo);
  await utimes(wtUnrecOld.worktreePath, tenDaysAgo, tenDaysAgo);
  await rm(deletedRepo, { recursive: true, force: true });

  await store.transaction((state) => {
    state.agents.a_idle = {
      id: 'a_idle',
      provider: 'codex',
      cwd: wtIdle.cwd,
      access: 'workspace-write',
      workspace: 'worktree',
      worktreePath: wtIdle.worktreePath,
      gitRoot: liveRepo,
      worktreeBaseCommit: wtIdle.baseCommit,
      status: 'idle',
      createdAt: twoDaysAgoIso,
      updatedAt: twoDaysAgoIso,
    };
    state.agents.a_running = {
      id: 'a_running',
      provider: 'codex',
      cwd: wtRunning.cwd,
      access: 'workspace-write',
      workspace: 'worktree',
      worktreePath: wtRunning.worktreePath,
      gitRoot: liveRepo,
      worktreeBaseCommit: wtRunning.baseCommit,
      status: 'running',
      activeJobId: 'j_running',
      createdAt: twoDaysAgoIso,
      updatedAt: twoDaysAgoIso,
    };
    state.jobs.j_running = {
      id: 'j_running',
      agentId: 'a_running',
      status: 'running',
      createdAt: twoDaysAgoIso,
    };
    state.agents.a_stopped = {
      id: 'a_stopped',
      provider: 'codex',
      cwd: wtStopped.cwd,
      access: 'workspace-write',
      workspace: 'worktree',
      worktreePath: wtStopped.worktreePath,
      gitRoot: liveRepo,
      worktreeBaseCommit: wtStopped.baseCommit,
      status: 'stopped',
      createdAt: eightDaysAgoIso,
      updatedAt: eightDaysAgoIso,
    };
    // Stopped two days ago and never applied: its changes stay available.
    state.agents.a_stopped_recent = {
      id: 'a_stopped_recent',
      provider: 'codex',
      cwd: wtStoppedRecent.cwd,
      access: 'workspace-write',
      workspace: 'worktree',
      worktreePath: wtStoppedRecent.worktreePath,
      gitRoot: liveRepo,
      worktreeBaseCommit: wtStoppedRecent.baseCommit,
      status: 'stopped',
      createdAt: twoDaysAgoIso,
      updatedAt: twoDaysAgoIso,
    };
  });

  const sweep = await sweepOrphanWorktrees({ home, store, now });

  assert.equal(sweep.errors.length, 0);
  assert.equal(await exists(wtIdle.worktreePath), true);
  assert.equal(await exists(wtRunning.worktreePath), true);
  assert.equal(await exists(wtUnrecFresh.worktreePath), true);
  assert.equal(await exists(wtStopped.worktreePath), false);
  assert.equal(await exists(wtStoppedRecent.worktreePath), true);
  assert.equal(await exists(wtUnrecOld.worktreePath), false);
  assert.equal(await exists(wtMissingRepo.worktreePath), false);

  assert.deepEqual(
    sweep.removed.map((entry) => ({ agentId: entry.agentId, reason: entry.reason })).sort((a, b) =>
      a.reason.localeCompare(b.reason),
    ),
    [
      { agentId: 'a_stopped', reason: 'finished' },
      { agentId: undefined, reason: 'missing-repo' },
      { agentId: undefined, reason: 'stale-unrecorded' },
    ],
  );
  assert.deepEqual(
    sweep.kept.sort(),
    [wtIdle.worktreePath, wtRunning.worktreePath, wtStoppedRecent.worktreePath, wtUnrecFresh.worktreePath].sort(),
  );
  assert.equal(sweep.prunedRepos.length, 1);

  const registered = (await readdir(join(liveRepo, '.git', 'worktrees'))).sort();
  assert.deepEqual(registered, ['a_idle', 'a_running', 'a_stopped_recent', 'a_unrec_fresh']);

  const afterSweep = await store.load();
  assert.ok(afterSweep.agents.a_stopped?.worktreeCleanedAt);
  pruneState(afterSweep, now + 2 * 24 * 60 * 60_000);
  assert.equal(afterSweep.agents.a_stopped, undefined);
  assert.ok(afterSweep.agents.a_idle);
  assert.ok(afterSweep.agents.a_running);
});

test('AgentManager apply removes worktree, stops worker, sweeps orphans, and lets a managed parent apply its child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-mgr-worktree-'));
  const home = join(root, 'home');
  const gitRepo = join(root, 'repo');
  const store = new StateStore(join(root, 'state.json'));
  const previousHome = process.env.AGENTMUX_HOME;
  process.env.AGENTMUX_HOME = home;

  try {
    await initRepo(gitRepo);
    await writeFile(join(gitRepo, 'file.txt'), 'line 1\nline 2\nline 3\n');
    await writeFile(join(gitRepo, 'other.txt'), 'base\n');
    await run('git', ['-C', gitRepo, 'add', '-A']);
    await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

    const wtHost = await createWorktree('a_host_child', gitRepo, home);
    const wtChildConflict = await createWorktree('a_parent_child_1', gitRepo, home);
    const wtChildDiscard = await createWorktree('a_parent_child_2', gitRepo, home);
    const wtOrphan = await createWorktree('a_old_orphan', gitRepo, home);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    await utimes(wtOrphan.worktreePath, oldDate, oldDate);

    await writeFile(join(wtHost.worktreePath, 'other.txt'), 'host-child-edit\n');
    await writeFile(join(wtChildConflict.worktreePath, 'file.txt'), 'line 1\nchild-line\nline 3\n');
    await writeFile(join(wtChildDiscard.worktreePath, 'discard.txt'), 'dirty\n');

    const now = new Date().toISOString();
    await store.transaction((state) => {
      state.agents.a_parent = {
        id: 'a_parent',
        provider: 'codex',
        cwd: gitRepo,
        access: 'workspace-write',
        teamId: 't_1',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      state.agents.a_readonly = {
        id: 'a_readonly',
        provider: 'codex',
        cwd: gitRepo,
        access: 'read-only',
        teamId: 't_1',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      state.agents.a_peer = {
        id: 'a_peer',
        provider: 'codex',
        cwd: gitRepo,
        access: 'workspace-write',
        teamId: 't_1',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      state.agents.a_host_child = {
        id: 'a_host_child',
        provider: 'codex',
        cwd: wtHost.cwd,
        access: 'workspace-write',
        workspace: 'worktree',
        worktreePath: wtHost.worktreePath,
        gitRoot: gitRepo,
        worktreeBaseCommit: wtHost.baseCommit,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      state.agents.a_parent_child_1 = {
        id: 'a_parent_child_1',
        provider: 'codex',
        cwd: wtChildConflict.cwd,
        access: 'workspace-write',
        workspace: 'worktree',
        worktreePath: wtChildConflict.worktreePath,
        gitRoot: gitRepo,
        worktreeBaseCommit: wtChildConflict.baseCommit,
        teamId: 't_1',
        parentAgentId: 'a_parent',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      state.agents.a_parent_child_2 = {
        id: 'a_parent_child_2',
        provider: 'codex',
        cwd: wtChildDiscard.cwd,
        access: 'workspace-write',
        workspace: 'worktree',
        worktreePath: wtChildDiscard.worktreePath,
        gitRoot: gitRepo,
        worktreeBaseCommit: wtChildDiscard.baseCommit,
        teamId: 't_1',
        parentAgentId: 'a_parent',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      state.agents.a_readonly_child = {
        id: 'a_readonly_child',
        provider: 'codex',
        cwd: gitRepo,
        access: 'read-only',
        workspace: 'worktree',
        worktreePath: wtChildDiscard.worktreePath,
        gitRoot: gitRepo,
        worktreeBaseCommit: wtChildDiscard.baseCommit,
        teamId: 't_1',
        parentAgentId: 'a_readonly',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
    });

    const hostMgr = await AgentManager.create(store);
    const parentMgr = await AgentManager.create(store, 'a_parent');
    const peerMgr = await AgentManager.create(store, 'a_peer');
    const selfMgr = await AgentManager.create(store, 'a_parent_child_1');
    const roMgr = await AgentManager.create(store, 'a_readonly');

    const hostApplied = await hostMgr.workspaceApply('a_host_child');
    assert.equal(hostApplied.applied, true);
    assert.equal(hostApplied.removed, true);
    assert.equal(hostApplied.stopped, true);
    assert.equal(await readText(join(gitRepo, 'other.txt')), 'host-child-edit\n');
    assert.equal(await exists(wtHost.worktreePath), false);
    assert.equal(await exists(wtOrphan.worktreePath), false);
    const hostAgent = (await hostMgr.status('a_host_child')).agent;
    assert.equal(hostAgent.status, 'stopped');
    assert.ok(hostAgent.worktreeAppliedAt);
    assert.ok(hostAgent.worktreeCleanedAt);

    // Non-parents and read-only parents cannot apply.
    await assert.rejects(() => peerMgr.workspaceApply('a_parent_child_1'), /parent/);
    await assert.rejects(() => selfMgr.workspaceApply('a_parent_child_1'), /parent/);
    await assert.rejects(() => roMgr.workspaceApply('a_readonly_child'), /Read-only/);

    // Create a conflict on file.txt, test abort -> markers via managed parent.
    await writeFile(join(gitRepo, 'file.txt'), 'line 1\nparent-line\nline 3\n');
    const conflicted = await parentMgr.workspaceApply('a_parent_child_1');
    assert.equal(conflicted.applied, false);
    assert.deepEqual(conflicted.conflicts, ['file.txt']);
    assert.equal(await exists(wtChildConflict.worktreePath), true);
    assert.equal((await parentMgr.status('a_parent_child_1')).agent.status, 'idle');

    const marked = await parentMgr.workspaceApply('a_parent_child_1', { conflicts: 'markers' });
    assert.equal(marked.applied, true);
    assert.equal(marked.conflictMarkers, true);
    assert.equal(marked.removed, true);
    assert.equal(marked.stopped, true);
    assert.equal(await exists(wtChildConflict.worktreePath), false);
    assert.match(await readText(join(gitRepo, 'file.txt')), /<<<<<<<[\s\S]*parent-line[\s\S]*=======[\s\S]*child-line[\s\S]*>>>>>>>/);
    const child1 = (await parentMgr.status('a_parent_child_1')).agent;
    assert.equal(child1.status, 'stopped');
    assert.ok(child1.worktreeAppliedAt);
    assert.ok(child1.worktreeCleanedAt);

    // Dirty cleanup fails without force, succeeds with force even while worker was idle.
    await assert.rejects(() => parentMgr.workspaceCleanup('a_parent_child_2', false), /uncommitted changes/);
    assert.equal((await parentMgr.status('a_parent_child_2')).agent.status, 'idle');

    const cleaned = await parentMgr.workspaceCleanup('a_parent_child_2', true);
    assert.equal(cleaned.removed, true);
    assert.equal(await exists(wtChildDiscard.worktreePath), false);
    const child2 = (await parentMgr.status('a_parent_child_2')).agent;
    assert.equal(child2.status, 'stopped');
    assert.ok(child2.worktreeCleanedAt);

    await hostMgr.shutdown();
    await parentMgr.shutdown();
    await peerMgr.shutdown();
    await selfMgr.shutdown();
    await roMgr.shutdown();
  } finally {
    if (previousHome === undefined) delete process.env.AGENTMUX_HOME;
    else process.env.AGENTMUX_HOME = previousHome;
  }
});

test('a snapshot sees a same-size edit made in the same second as the index entries', async () => {
  // Linux git compares stat times to the second. A copied index is newer than its entries, so
  // without the racy-index handling git would trust the stale stat and keep the old content.
  const root = await mkdtemp(join(tmpdir(), 'agentmux-racy-'));
  const gitRepo = join(root, 'repo');
  await initRepo(gitRepo);
  await run('git', ['-C', gitRepo, 'config', 'core.checkStat', 'minimal']);
  await run('git', ['-C', gitRepo, 'config', 'core.trustctime', 'false']);
  const file = join(gitRepo, 'a.txt');
  await writeFile(file, 'w0\n');
  await run('git', ['-C', gitRepo, 'add', 'a.txt']);
  await run('git', ['-C', gitRepo, 'commit', '-m', 'base']);

  const before = await stat(file);
  await writeFile(file, 'w1\n');
  await utimes(file, before.atime, before.mtime);
  const later = new Date(Date.now() + 5000);
  await utimes(join(gitRepo, '.git', 'index'), later, later);

  const snapshot = await snapshotWorkingTree(gitRepo);
  assert.equal(await run('git', ['-C', gitRepo, 'cat-file', '-p', snapshot + ':a.txt']), 'w1');
});
