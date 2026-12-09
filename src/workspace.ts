import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { appendEvent } from './events.js';
import { agentmuxHome, StateStore } from './state.js';
import {
  isPendingJob,
  type AccessMode,
  type AgentSession,
  type AgentmuxState,
  type ResolvedWorkspaceMode,
  type WorkspaceMode,
} from './types.js';

const MAX_GIT_OUTPUT = 8 * 1024 * 1024;
export const MAX_INLINE_DIFF_BYTES = 64 * 1024;
export const ORPHAN_WORKTREE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const MIN_GIT_VERSION = { major: 2, minor: 40 } as const;

// Snapshot commits are internal tree objects; fixed author/committer vars avoid requiring user git config.
const SNAPSHOT_IDENTITY_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'AgentMux',
  GIT_AUTHOR_EMAIL: 'agentmux@local',
  GIT_COMMITTER_NAME: 'AgentMux',
  GIT_COMMITTER_EMAIL: 'agentmux@local',
};

export interface ParsedGitVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
  display: string;
}

export interface WorktreeInfo {
  cwd: string;
  worktreePath: string;
  gitRoot: string;
  baseCommit: string;
}

export interface WorktreeStatus {
  exists: boolean;
  worktreePath: string;
  gitRoot: string;
  baseCommit: string;
  currentHead?: string;
  changed: boolean;
  porcelain: string;
}

export interface WorktreeDiffFile {
  path: string;
  added: number | null;
  removed: number | null;
  binary?: boolean;
}

export interface DiffWorktreeOptions {
  files?: string[];
  maxInlinePatchBytes?: number;
}

export interface WorktreeDiff {
  worktreePath: string;
  gitRoot: string;
  baseCommit: string;
  currentHead: string;
  changed: boolean;
  files: WorktreeDiffFile[];
  totalAdded: number;
  totalRemoved: number;
  patchBytes: number;
  patch?: string;
  patchOmitted?: boolean;
}

export type ApplyConflictsMode = 'abort' | 'markers';

export interface ApplyWorktreeOptions {
  conflicts?: ApplyConflictsMode;
}

export interface WorktreeApplyResult {
  applied: boolean;
  conflicts: string[];
  conflictMarkers?: boolean;
  patchBytes: number;
  baseCommit: string;
  targetHead?: string;
}

export interface SweepOrphanWorktreesOptions {
  home?: string;
  store?: StateStore;
  state?: Pick<AgentmuxState, 'agents' | 'jobs'>;
  gitRoots?: string[];
  maxAgeMs?: number;
  now?: number;
}

export interface SweepOrphanWorktreesResult {
  removed: Array<{
    path: string;
    agentId?: string;
    reason: 'finished' | 'stale-unrecorded' | 'missing-repo';
  }>;
  kept: string[];
  prunedRepos: string[];
  errors: Array<{ path: string; error: string }>;
}

function gitExec(
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    preserveOutput?: boolean;
    allowExitCodes?: number[];
  } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: MAX_GIT_OUTPUT,
        env: options.env ? { ...process.env, ...options.env } : process.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const rawCode = (error as NodeJS.ErrnoException & { code?: string | number }).code;
          const exitCode = typeof rawCode === 'number' ? rawCode : null;
          if (exitCode !== null && options.allowExitCodes?.includes(exitCode)) {
            resolvePromise({
              exitCode,
              stdout: options.preserveOutput ? stdout : stdout.trim(),
              stderr: stderr.trim(),
            });
            return;
          }
          const detail = stderr.trim() || stdout.trim() || error.message;
          reject(new Error(detail));
          return;
        }
        resolvePromise({
          exitCode: 0,
          stdout: options.preserveOutput ? stdout : stdout.trim(),
          stderr: stderr.trim(),
        });
      },
    );
  });
}

async function git(
  args: string[],
  env?: NodeJS.ProcessEnv,
  preserveOutput = false,
): Promise<string> {
  const result = await gitExec(args, { env, preserveOutput });
  return result.stdout;
}

function gitStream(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; maxInlineBytes?: number } = {},
): Promise<{ bytes: number; buffer?: Buffer; omitted: boolean }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overflowed = false;
    let stderr = '';
    let settled = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (options.maxInlineBytes !== undefined) {
        if (!overflowed && totalBytes <= options.maxInlineBytes) {
          chunks.push(chunk);
        } else if (!overflowed) {
          overflowed = true;
          chunks.length = 0;
        }
      } else {
        chunks.push(chunk);
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) {
        stderr += chunk.slice(0, 64 * 1024 - stderr.length);
      }
    });

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });

    child.once('close', (exitCode) => {
      if (settled) return;
      settled = true;
      if (exitCode !== 0) {
        const outText = overflowed ? '' : Buffer.concat(chunks).toString('utf8').trim();
        reject(new Error(stderr.trim() || outText || `git exited with code ${exitCode}`));
        return;
      }
      resolvePromise({
        bytes: totalBytes,
        buffer: overflowed ? undefined : Buffer.concat(chunks),
        omitted: overflowed,
      });
    });
  });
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

async function resolveHead(repoDir: string): Promise<string | undefined> {
  try {
    return await git(['-C', repoDir, 'rev-parse', '--verify', 'HEAD']);
  } catch {
    return undefined;
  }
}

export function parseGitVersion(output: string): ParsedGitVersion | undefined {
  const match = /\b(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }
  const display = match[3] ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
  return { major, minor, patch, raw: output.trim(), display };
}

export function isSupportedGitVersion(
  version: Pick<ParsedGitVersion, 'major' | 'minor'>,
): boolean {
  return (
    version.major > MIN_GIT_VERSION.major ||
    (version.major === MIN_GIT_VERSION.major && version.minor >= MIN_GIT_VERSION.minor)
  );
}

export function assertSupportedGitVersion(output: string): ParsedGitVersion {
  const parsed = parseGitVersion(output);
  const required = `${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}`;
  if (!parsed) {
    throw new Error(
      `Git ${required} or later is required for isolated worktrees (could not parse git version: ${output.trim() || 'empty output'})`,
    );
  }
  if (!isSupportedGitVersion(parsed)) {
    throw new Error(
      `Git ${required} or later is required for isolated worktrees (found ${parsed.display}). Upgrade Git before using worktree isolation.`,
    );
  }
  return parsed;
}

export async function requireGitVersion(): Promise<ParsedGitVersion> {
  let output: string;
  try {
    output = await git(['--version']);
  } catch (error) {
    const required = `${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}`;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Git ${required} or later is required for isolated worktrees (${detail})`,
    );
  }
  return assertSupportedGitVersion(output);
}

/** Capture staged, unstaged, and untracked files (excluding ignored files) into a commit
 * without modifying the repository's real index or working tree. */
export async function snapshotWorkingTree(
  repoPath: string,
  message = 'AgentMux workspace snapshot',
): Promise<string> {
  const root = await git(['-C', repoPath, 'rev-parse', '--show-toplevel']);
  const rawIndexPath = await git(['-C', root, 'rev-parse', '--git-path', 'index']);
  const realIndexPath = resolve(root, rawIndexPath);
  const tempIndexPath = join(
    tmpdir(),
    'agentmux-index-' + randomUUID().replaceAll('-', ''),
  );
  const env: NodeJS.ProcessEnv = {
    ...SNAPSHOT_IDENTITY_ENV,
    GIT_INDEX_FILE: tempIndexPath,
  };

  try {
    if (await exists(realIndexPath)) {
      await copyFile(realIndexPath, tempIndexPath);
      // The copy is new, so git would trust every cached stat older than it and miss an edit made in
      // the same second at the same size. An index time of 1 s makes those entries racy: git then
      // compares their content. (0 would mean "unknown" and turn the check off.)
      await utimes(tempIndexPath, 1, 1);
    }
    await git(['-C', root, 'add', '-A'], env);
    const tree = await git(['-C', root, 'write-tree'], env);
    const head = await resolveHead(root);
    const commitArgs = ['-C', root, 'commit-tree', tree];
    if (head) commitArgs.push('-p', head);
    commitArgs.push('-m', message);
    return await git(commitArgs, env);
  } finally {
    await rm(tempIndexPath, { force: true }).catch(() => undefined);
  }
}

export function chooseWorkspace(
  requested: WorkspaceMode,
  access: AccessMode,
  hasRunningSharedWriter: boolean,
): ResolvedWorkspaceMode {
  if (requested === 'shared' || requested === 'worktree') return requested;
  if (access === 'read-only') return 'shared';
  return hasRunningSharedWriter ? 'worktree' : 'shared';
}

/** Where a folder really is: its real path, and the top folder of the git repository around it (none outside git). */
export interface FolderIdentity {
  real: string;
  gitRoot?: string;
}

/** The real path and git root of a folder. Never throws: a folder that cannot be read keeps its resolved path and no git root. */
export async function folderIdentity(dir: string): Promise<FolderIdentity> {
  const real = await realpath(resolve(dir)).catch(() => resolve(dir));
  try {
    const top = await git(['-C', real, 'rev-parse', '--show-toplevel']);
    if (top) return { real, gitRoot: await realpath(top).catch(() => resolve(top)) };
  } catch {
    // Not a git repository (or git is not installed): the folder is not isolatable.
  }
  return { real };
}

/** folderIdentity that asks git once per folder. */
export function folderIdentityCache(): (dir: string) => Promise<FolderIdentity> {
  const known = new Map<string, Promise<FolderIdentity>>();
  return (dir) => {
    const key = resolve(dir);
    let found = known.get(key);
    if (!found) known.set(key, found = folderIdentity(key));
    return found;
  };
}

function samePath(a: string, b: string): boolean {
  return relative(a, b) === '';
}

function pathContains(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/** Whether two writers in these folders would write over each other. In git that is the same repository
 * (its root, not the folder); where either folder is outside git, one folder is the other or holds it. */
export function writersConflict(a: FolderIdentity, b: FolderIdentity): boolean {
  if (a.gitRoot && b.gitRoot) return samePath(a.gitRoot, b.gitRoot);
  return pathContains(a.real, b.real) || pathContains(b.real, a.real);
}

export async function createWorktree(
  agentId: string,
  baseCwd: string,
  home = agentmuxHome(),
): Promise<WorktreeInfo> {
  await requireGitVersion();
  const gitRoot = await git(['-C', baseCwd, 'rev-parse', '--show-toplevel']);
  const baseCommit = await snapshotWorkingTree(
    gitRoot,
    `AgentMux workspace snapshot (${agentId})`,
  );
  const relativeCwd = (
    await git(['-C', baseCwd, 'rev-parse', '--show-prefix'])
  ).replace(/[\\/]+$/, '');

  const worktreePath = join(home, 'worktrees', agentId);
  await mkdir(dirname(worktreePath), { recursive: true });
  await git(['-C', gitRoot, 'worktree', 'add', '--detach', worktreePath, baseCommit]);

  const cwd =
    relativeCwd && relativeCwd !== '.'
      ? join(worktreePath, relativeCwd)
      : worktreePath;
  if (cwd !== worktreePath) {
    await mkdir(cwd, { recursive: true });
  }

  return {
    cwd,
    worktreePath,
    gitRoot,
    baseCommit,
  };
}

export async function inspectWorktree(
  worktreePath: string,
  gitRoot: string,
  baseCommit: string,
): Promise<WorktreeStatus> {
  if (!(await exists(worktreePath))) {
    return {
      exists: false,
      worktreePath,
      gitRoot,
      baseCommit,
      changed: false,
      porcelain: '',
    };
  }

  const [currentHead, porcelain] = await Promise.all([
    resolveHead(worktreePath),
    git([
      '-C',
      worktreePath,
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
    ]),
  ]);
  return {
    exists: true,
    worktreePath,
    gitRoot,
    baseCommit,
    currentHead,
    changed: Boolean(porcelain) || (currentHead !== undefined && currentHead !== baseCommit),
    porcelain,
  };
}

function parseNumstat(output: string): {
  files: WorktreeDiffFile[];
  totalAdded: number;
  totalRemoved: number;
} {
  const files: WorktreeDiffFile[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const firstTab = entry.indexOf('\t');
    const secondTab = firstTab >= 0 ? entry.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) continue;

    const addedRaw = entry.slice(0, firstTab);
    const removedRaw = entry.slice(firstTab + 1, secondTab);
    const filePath = entry.slice(secondTab + 1);

    if (addedRaw === '-' || removedRaw === '-') {
      files.push({ path: filePath, added: null, removed: null, binary: true });
      continue;
    }

    const added = Number.parseInt(addedRaw, 10);
    const removed = Number.parseInt(removedRaw, 10);
    const safeAdded = Number.isFinite(added) ? added : 0;
    const safeRemoved = Number.isFinite(removed) ? removed : 0;
    totalAdded += safeAdded;
    totalRemoved += safeRemoved;
    files.push({ path: filePath, added: safeAdded, removed: safeRemoved });
  }

  return { files, totalAdded, totalRemoved };
}

export async function diffWorktree(
  worktreePath: string,
  gitRoot: string,
  baseCommit: string,
  options: DiffWorktreeOptions = {},
): Promise<WorktreeDiff> {
  if (!(await exists(worktreePath))) {
    throw new Error('Worktree no longer exists: ' + worktreePath);
  }

  const currentHead = (await resolveHead(worktreePath)) ?? baseCommit;
  const workerSnapshot = await snapshotWorkingTree(
    worktreePath,
    'AgentMux worktree diff snapshot',
  );
  const requestedFiles = options.files
    ?.map((file) => (process.platform === 'win32' ? file.replaceAll('\\', '/') : file).trim())
    .filter(Boolean);
  const hasFileFilter = Boolean(requestedFiles && requestedFiles.length > 0);
  const pathspecArgs = hasFileFilter ? ['--', ...requestedFiles!] : [];

  const numstatOutput = await git(
    [
      '-C',
      worktreePath,
      'diff',
      '--no-ext-diff',
      '--no-color',
      '--no-renames',
      '--numstat',
      '-z',
      baseCommit,
      workerSnapshot,
      ...pathspecArgs,
    ],
    undefined,
    true,
  );
  const { files, totalAdded, totalRemoved } = parseNumstat(numstatOutput);

  const maxInline = options.maxInlinePatchBytes ?? MAX_INLINE_DIFF_BYTES;
  const patchStream = await gitStream(
    [
      '-C',
      worktreePath,
      'diff',
      '--no-ext-diff',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--binary',
      '--full-index',
      baseCommit,
      workerSnapshot,
      ...pathspecArgs,
    ],
    { maxInlineBytes: hasFileFilter ? undefined : maxInline },
  );

  const patch = patchStream.buffer?.toString('utf8');
  return {
    worktreePath,
    gitRoot,
    baseCommit,
    currentHead,
    changed: files.length > 0 || patchStream.bytes > 0,
    files,
    totalAdded,
    totalRemoved,
    patchBytes: patchStream.bytes,
    ...(patch !== undefined ? { patch } : {}),
    ...(patchStream.omitted ? { patchOmitted: true } : {}),
  };
}

function parseMergeTreeOutput(stdout: string, stderr: string, exitCode: number): {
  resultTree: string;
  conflicts: string[];
} {
  const oidMatch = /^([0-9a-f]{40,64})(?:\r?\n|\0|$)/i.exec(stdout);
  if (!oidMatch) {
    throw new Error(
      'Unexpected git merge-tree output: ' + (stderr || stdout.slice(0, 200)),
    );
  }
  const resultTree = oidMatch[1]!;
  const rest = stdout.slice(oidMatch[0].length);
  const conflicts: string[] = [];
  if (exitCode === 1) {
    for (const entry of rest.split('\0')) {
      if (entry === '') break;
      conflicts.push(entry);
    }
  }
  return { resultTree, conflicts };
}

export async function applyWorktree(
  worktreePath: string,
  gitRoot: string,
  baseCommit: string,
  options: ApplyWorktreeOptions = {},
): Promise<WorktreeApplyResult> {
  await requireGitVersion();
  if (!(await exists(worktreePath))) {
    throw new Error('Worktree no longer exists: ' + worktreePath);
  }

  const [userSnapshot, workerSnapshot, targetHead] = await Promise.all([
    snapshotWorkingTree(gitRoot, 'AgentMux apply base snapshot'),
    snapshotWorkingTree(worktreePath, 'AgentMux apply worker snapshot'),
    resolveHead(gitRoot),
  ]);

  const merge = await gitExec(
    [
      '-C',
      gitRoot,
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      '--merge-base=' + baseCommit,
      userSnapshot,
      workerSnapshot,
    ],
    { preserveOutput: true, allowExitCodes: [1] },
  );

  const { resultTree, conflicts } = parseMergeTreeOutput(
    merge.stdout,
    merge.stderr,
    merge.exitCode,
  );
  const hasConflicts = merge.exitCode === 1 || conflicts.length > 0;
  const conflictsMode = options.conflicts ?? 'abort';

  if (hasConflicts && conflictsMode !== 'markers') {
    return {
      applied: false,
      conflicts,
      patchBytes: 0,
      baseCommit,
      ...(targetHead ? { targetHead } : {}),
    };
  }

  const patchStream = await gitStream([
    '-C',
    gitRoot,
    'diff',
    '--no-ext-diff',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--binary',
    '--full-index',
    userSnapshot,
    resultTree,
  ]);
  const patch = patchStream.buffer ?? Buffer.alloc(0);
  if (patch.length === 0) {
    return {
      applied: false,
      conflicts,
      ...(hasConflicts ? { conflictMarkers: false } : {}),
      patchBytes: 0,
      baseCommit,
      ...(targetHead ? { targetHead } : {}),
    };
  }

  const patchPath = join(
    tmpdir(),
    'agentmux-patch-' + randomUUID().replaceAll('-', '') + '.patch',
  );
  try {
    await writeFile(patchPath, patch);
    await git(['-C', gitRoot, 'apply', '--whitespace=nowarn', '--check', '--binary', patchPath]);
    await git(['-C', gitRoot, 'apply', '--whitespace=nowarn', '--binary', patchPath]);
  } finally {
    await rm(patchPath, { force: true }).catch(() => undefined);
  }

  return {
    applied: true,
    conflicts,
    ...(hasConflicts ? { conflictMarkers: true } : {}),
    patchBytes: patch.length,
    baseCommit,
    ...(targetHead ? { targetHead } : {}),
  };
}

export async function cleanupWorktree(
  worktreePath: string,
  gitRoot: string,
  force = false,
): Promise<{ removed: boolean }> {
  const repoExists = await exists(gitRoot);
  if (!(await exists(worktreePath))) {
    if (repoExists) {
      await git(['-C', gitRoot, 'worktree', 'prune']).catch(() => undefined);
    }
    return { removed: false };
  }

  if (!repoExists) {
    await rm(worktreePath, { recursive: true, force: true });
    return { removed: true };
  }

  if (!force) {
    const porcelain = await git([
      '-C',
      worktreePath,
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
    ]);
    if (porcelain) {
      throw new Error(
        'Worktree has uncommitted changes. Apply or discard them explicitly, or use force=true.',
      );
    }
  }

  const args = ['-C', gitRoot, 'worktree', 'remove'];
  if (force) args.push('--force');
  args.push(worktreePath);
  try {
    await git(args);
  } catch (error) {
    if (!force) throw error;
    await rm(worktreePath, { recursive: true, force: true });
  }
  await git(['-C', gitRoot, 'worktree', 'prune']).catch(() => undefined);
  return { removed: true };
}

function normalizePathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Running, waiting for recovery, or with pending work: its worktree is in use. */
function isActiveWorktreeAgent(
  agent: AgentSession,
  jobs: AgentmuxState['jobs'],
): boolean {
  if (agent.status !== 'stopped' || agent.recoveryRequired) return true;
  return Object.values(jobs).some(
    (job) => job.agentId === agent.id && isPendingJob(job),
  );
}

/** A recorded worker's worktree is kept unless its result was applied, or the worker was stopped
 * more than `maxAgeMs` ago with nothing pending. A stopped worker's unapplied changes stay
 * available to apply until then. */
function keepRecordedWorktree(
  agent: AgentSession,
  jobs: AgentmuxState['jobs'],
  now: number,
  maxAgeMs: number,
): boolean {
  if (agent.recoveryRequired) return true;
  if (Object.values(jobs).some((job) => job.agentId === agent.id && isPendingJob(job))) return true;
  if (agent.worktreeAppliedAt) return false;
  if (agent.status !== 'stopped') return true;
  const stoppedAt = Date.parse(agent.updatedAt);
  return !Number.isFinite(stoppedAt) || now - stoppedAt <= maxAgeMs;
}

async function inspectWorktreeGitPointer(worktreeDir: string): Promise<{
  isWorktree: boolean;
  repoExists: boolean;
  repoRoot?: string;
}> {
  let rawGitFile: string;
  try {
    rawGitFile = await readFile(join(worktreeDir, '.git'), 'utf8');
  } catch {
    return { isWorktree: false, repoExists: false };
  }

  const match = /^gitdir:\s*(.+)$/m.exec(rawGitFile);
  if (!match) {
    return { isWorktree: false, repoExists: false };
  }

  const gitdir = resolve(worktreeDir, match[1]!.trim());
  let commonDir: string | undefined;
  if (await exists(gitdir)) {
    try {
      const commonRaw = await readFile(join(gitdir, 'commondir'), 'utf8');
      commonDir = resolve(gitdir, commonRaw.trim());
    } catch {
      commonDir = dirname(dirname(gitdir));
    }
  } else if (basename(dirname(gitdir)).toLowerCase() === 'worktrees') {
    commonDir = dirname(dirname(gitdir));
  }

  if (!commonDir || !(await exists(commonDir))) {
    return { isWorktree: true, repoExists: false };
  }

  const repoRoot =
    basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir;
  if (!(await exists(repoRoot))) {
    return { isWorktree: true, repoExists: false };
  }

  return { isWorktree: true, repoExists: true, repoRoot };
}

/** Remove stale or orphaned worktree directories under `<home>/worktrees`, prune git worktree
 * metadata, and mark cleaned workers with `worktreeCleanedAt`. Never removes a live worker's
 * worktree. */
export async function sweepOrphanWorktrees(
  options: SweepOrphanWorktreesOptions = {},
): Promise<SweepOrphanWorktreesResult> {
  const home = options.home ?? agentmuxHome();
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? ORPHAN_WORKTREE_MAX_AGE_MS;

  let state: Pick<AgentmuxState, 'agents' | 'jobs'> | undefined = options.state;
  const store =
    options.store ??
    (state ? undefined : new StateStore(options.home ? join(home, 'state.json') : undefined));
  if (!state && store) {
    state = await store.load();
  }

  const agentsById = state?.agents ?? {};
  const jobs = state?.jobs ?? {};
  const agentsByPath = new Map<string, AgentSession>();
  for (const agent of Object.values(agentsById)) {
    if (agent.worktreePath) {
      agentsByPath.set(normalizePathKey(agent.worktreePath), agent);
    }
  }

  const removed: SweepOrphanWorktreesResult['removed'] = [];
  const kept: string[] = [];
  const prunedRepos: string[] = [];
  const errors: SweepOrphanWorktreesResult['errors'] = [];
  const reposToPrune = new Map<string, string>();
  const cleanedAgentIds = new Set<string>();

  const addRepoToPrune = async (repo: string | undefined) => {
    if (!repo) return;
    // The real path: git reports long paths while a recorded root may be a Windows 8.3 short path
    // (C:\Users\RUNNER~1\...), and the same repo must be pruned once.
    const real = await realpath(repo).catch(() => undefined);
    if (!real) return;
    const key = normalizePathKey(real);
    if (!reposToPrune.has(key)) reposToPrune.set(key, real);
  };

  for (const repo of options.gitRoots ?? []) {
    await addRepoToPrune(repo);
  }

  const worktreesDir = join(home, 'worktrees');
  if (await exists(worktreesDir)) {
    const entries = await readdir(worktreesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryPath = join(worktreesDir, entry.name);
      const agent = agentsById[entry.name] ?? agentsByPath.get(normalizePathKey(entryPath));

      if (agent && keepRecordedWorktree(agent, jobs, now, maxAgeMs)) {
        kept.push(entryPath);
        continue;
      }

      const pointer = await inspectWorktreeGitPointer(entryPath);
      const sourceRepo =
        pointer.repoRoot ??
        (agent?.gitRoot && (await exists(agent.gitRoot)) ? agent.gitRoot : undefined);

      let reason: 'finished' | 'stale-unrecorded' | 'missing-repo' | undefined;
      if (agent) {
        reason = 'finished';
      } else if (pointer.isWorktree && !pointer.repoExists) {
        reason = 'missing-repo';
      } else {
        try {
          const info = await lstat(entryPath);
          if (now - info.mtimeMs > maxAgeMs) {
            reason = 'stale-unrecorded';
          }
        } catch {
          continue;
        }
      }

      if (!reason) {
        kept.push(entryPath);
        continue;
      }

      try {
        if (sourceRepo) {
          try {
            await git(['-C', sourceRepo, 'worktree', 'remove', '--force', entryPath]);
          } catch {
            await rm(entryPath, { recursive: true, force: true });
          }
          await addRepoToPrune(sourceRepo);
        } else {
          await rm(entryPath, { recursive: true, force: true });
        }
        removed.push({
          path: entryPath,
          ...(agent ? { agentId: agent.id } : {}),
          reason,
        });
        if (agent && !agent.worktreeCleanedAt) {
          cleanedAgentIds.add(agent.id);
        }
      } catch (error) {
        errors.push({
          path: entryPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  for (const agent of Object.values(agentsById)) {
    if (
      agent.workspace !== 'worktree' ||
      !agent.worktreePath ||
      agent.worktreeCleanedAt ||
      isActiveWorktreeAgent(agent, jobs)
    ) {
      continue;
    }
    if (!(await exists(agent.worktreePath))) {
      cleanedAgentIds.add(agent.id);
      await addRepoToPrune(agent.gitRoot);
    }
  }

  for (const repo of reposToPrune.values()) {
    try {
      await git(['-C', repo, 'worktree', 'prune']);
      prunedRepos.push(repo);
    } catch (error) {
      errors.push({
        path: repo,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (cleanedAgentIds.size > 0) {
    const cleanedAt = new Date(now).toISOString();
    if (store) {
      await store.transaction((fresh) => {
        for (const id of cleanedAgentIds) {
          const target = fresh.agents[id];
          if (!target || target.worktreeCleanedAt || isActiveWorktreeAgent(target, fresh.jobs)) {
            continue;
          }
          target.worktreeCleanedAt = cleanedAt;
          target.updatedAt = cleanedAt;
          appendEvent(fresh, {
            type: 'workspace.cleaned',
            createdAt: cleanedAt,
            teamId: target.teamId,
            agentId: target.id,
            detail: { forced: true, removed: true, orphanSweep: true },
          });
        }
      });
    } else if (options.state) {
      for (const id of cleanedAgentIds) {
        const target = options.state.agents[id];
        if (!target || target.worktreeCleanedAt || isActiveWorktreeAgent(target, options.state.jobs)) {
          continue;
        }
        target.worktreeCleanedAt = cleanedAt;
        target.updatedAt = cleanedAt;
      }
    }
  }

  return { removed, kept, prunedRepos, errors };
}
