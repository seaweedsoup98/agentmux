import { DEFAULT_ACCOUNT, selectAccount } from '../accounts.js';
// Starting workers: spawn, spawnMany and teams.
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { appendEvent } from '../events.js';
import { addressableName, nameKey, NAME_RULE } from '../host-sessions.js';
import { NeedsInputError, type NeedsInput } from '../model-policy.js';
import { ToolError } from '../tool-error.js';
import {
  chooseWorkspace,
  createWorktree,
  folderIdentityCache,
  writersConflict,
  type FolderIdentity,
} from '../workspace.js';
import type {
  AccessMode,
  AgentJob,
  AgentSession,
  AgentTeam,
  AgentmuxState,
  FallbackPolicy,
  ProviderName,
  WorkspaceMode,
} from '../types.js';
import {
  agentHasPending,
  assertAccessCeiling,
  assertCallerCanAccessTeam,
  assertPendingCapacity,
  newId,
  prepareExecution,
  publicJob,
  requireAgent,
  requireTeam,
  resolveActor,
  resolveCaller,
  resolveTeam,
  visibleAgents,
  type ManagerContext,
} from './context.js';
import { selectModel } from './selection.js';
import { dispatch, newJob } from './turns.js';

export interface SpawnOptions {
  provider: ProviderName;
  account?: string;
  prompt: string;
  /** Required from a host (absolute). A worker's child defaults to the parent's folder and resolves a relative one against it. */
  cwd?: string;
  name?: string;
  role?: string;
  model?: string;
  effort?: string;
  access?: AccessMode;
  timeoutMs?: number;
  team?: string;
  teamId?: string;
  parentAgentId?: string;
  workspace?: WorkspaceMode;
  fallbackPolicy?: FallbackPolicy;
  fallbackProviders?: ProviderName[];
}

export interface TeamCreateOptions {
  name?: string;
  supervisorAgentId?: string;
}

export type SpawnManyResult =
  | { ok: true; agent: AgentSession; job: AgentJob }
  | { ok: false; index: number; error: string; cause?: unknown };

export async function createTeam(ctx: ManagerContext, options: TeamCreateOptions = {}): Promise<AgentTeam> {
  if (ctx.callerAgentId) {
    throw new Error('Managed agents cannot create top-level teams directly');
  }

  return ctx.store.transaction((state) => {
    const now = new Date().toISOString();
    let supervisor: AgentSession | undefined;

    if (options.supervisorAgentId) {
      supervisor = requireAgent(state, options.supervisorAgentId);
      if (supervisor.teamId) {
        throw new Error('Supervisor already belongs to team: ' + supervisor.teamId);
      }
    }

    const team: AgentTeam = {
      id: newId('t'),
      name: options.name,
      supervisorAgentId: supervisor?.id,
      createdAt: now,
      updatedAt: now,
    };
    state.teams[team.id] = team;

    if (supervisor) {
      supervisor.teamId = team.id;
      supervisor.updatedAt = now;
    }

    appendEvent(state, {
      type: 'team.created',
      createdAt: now,
      teamId: team.id,
      agentId: supervisor?.id,
      actorAgentId: resolveActor(ctx, state),
      detail: team.name ? { name: team.name } : undefined,
    });

    return structuredClone(team);
  });
}

export async function teamStatus(
  ctx: ManagerContext,
  teamId: string,
): Promise<{ team: AgentTeam; members: AgentSession[] }> {
  const state = await ctx.store.load();
  assertCallerCanAccessTeam(ctx, state, teamId);
  const team = requireTeam(state, teamId);
  const members = Object.values(state.agents)
    .filter((agent) => agent.teamId === teamId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((agent) => structuredClone(agent));

  return { team: structuredClone(team), members };
}

export async function teams(ctx: ManagerContext): Promise<AgentTeam[]> {
  const state = await ctx.store.load();
  const caller = resolveCaller(ctx, state);
  if (caller) {
    if (!caller.teamId) return [];
    return [structuredClone(requireTeam(state, caller.teamId))];
  }

  return Object.values(state.teams)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((team) => structuredClone(team));
}

/** A host has no folder of its own to default to: each worker it starts needs an absolute cwd. A worker's child
 * (the caller is a worker, or the host names a parent) takes its parent's folder instead. */
function requireHostCwd(ctx: ManagerContext, options: SpawnOptions, item?: number): void {
  if (ctx.callerAgentId || options.parentAgentId) return;
  const at = item === undefined ? '' : 'agents[' + item + ']: ';
  const next = 'Retry with cwd set to the absolute path of the project folder.';
  const cwd = options.cwd?.trim();
  if (!cwd) throw new ToolError('INVALID_INPUT', at + 'cwd is required: a host must say which folder the worker runs in.', next);
  // On Windows a path with a root but no drive ("\\repo") still depends on the current drive.
  const absolute = isAbsolute(cwd) && (process.platform !== 'win32' || /^([a-zA-Z]:[\\/]|[\\/]{2})/.test(cwd));
  if (!absolute) throw new ToolError('INVALID_INPUT', at + 'cwd "' + cwd + '" is not an absolute path.', next);
}

function nonGitConflict(folder: string, writer: string): ToolError {
  return new ToolError('INVALID_INPUT',
    folder + ' is not a git repository and ' + writer + ' already writes there, so a second writer there cannot get its own worktree.',
    'Use access "read-only", another folder, or a git repository (writers in git get separate worktrees). Pass workspace "shared" only to knowingly share the folder.');
}

interface ConflictingWriter { writer: AgentSession; folder: FolderIdentity }

function resolveCallerForSelection(ctx: ManagerContext, state: Parameters<typeof resolveCaller>[1]) {
  return ctx.callerAgentId ? resolveCaller(ctx, state) : undefined;
}

export async function spawn(ctx: ManagerContext, options: SpawnOptions): Promise<{ agent: AgentSession; job: AgentJob }> {
  requireHostCwd(ctx, options);
  if (options.fallbackPolicy === 'auto' && (!options.fallbackProviders?.length || options.model || options.effort)) {
    throw new Error('Auto fallback requires an explicit provider allowlist and no provider-specific model or effort');
  }
  const current = await ctx.store.load();
  const caller = resolveCallerForSelection(ctx, current);
  if (caller && options.account !== undefined && (caller.provider !== options.provider || options.account !== (caller.accountId ?? DEFAULT_ACCOUNT))) {
    throw new ToolError('PERMISSION_DENIED', 'Only the supervising host can choose another account.', 'Omit account or ask the supervisor.');
  }
  const target = options.account ?? (caller?.provider === options.provider ? caller.accountId ?? DEFAULT_ACCOUNT : undefined);
  const account = selectAccount(current, options.provider, target);
  if (account.kind === 'isolated' && options.fallbackPolicy === 'auto') {
    throw new ToolError('INVALID_INPUT', 'Automatic fallback is not available for an isolated account.', 'Use suggest or none.');
  }
  const selection = await selectModel(ctx, options, account);
  await prepareExecution(ctx);
  const spawned = await ctx.store.transaction(async (state) => {
    const now = new Date().toISOString();
    const agentId = newId('a');
    const requestedWorkspace = options.workspace ?? 'auto';
    const caller = resolveCaller(ctx, state);
    // team is the tool argument (an id or a name); teamId is the batch team spawnMany sets.
    const teamRef = options.team ?? options.teamId;
    let teamId = teamRef ? resolveTeam(state, teamRef).id : undefined;
    let parentAgentId = options.parentAgentId;
    let parent: AgentSession | undefined;

    if (caller) {
      if (options.parentAgentId && options.parentAgentId !== caller.id) {
        throw new Error('Managed agents can only spawn their own children');
      }
      if (
        teamId &&
        (!caller.teamId || teamId !== caller.teamId)
      ) {
        throw new Error('Managed agents can only spawn inside their own team');
      }
      parentAgentId = caller.id;
      teamId = caller.teamId;
    }

    if (teamId) requireTeam(state, teamId);

    if (parentAgentId) {
      parent = requireAgent(state, parentAgentId);
      if (parent.status === 'stopped') throw new Error('Parent ' + parent.id + ' is stopped');
      if (parent.teamId && teamId && parent.teamId !== teamId) {
        throw new Error('Parent belongs to a different team: ' + parent.teamId);
      }
      teamId ??= parent.teamId;
    }

    let workerName: string | undefined;
    if (options.name !== undefined) {
      workerName = addressableName(options.name);
      if (!workerName) throw new ToolError('INVALID_INPUT', 'Choose a worker name that is not an internal ID', 'Pass ' + NAME_RULE + '.');
      // Tools take a live worker's name in place of its id, so no two live workers one caller sees share one.
      const live = visibleAgents(ctx, state).filter((a) => a.status !== 'stopped');
      const taken = live.find((a) => a.name && nameKey(a.name) === nameKey(workerName!));
      if (taken) {
        const free = freeName(workerName, live);
        throw new ToolError('DUPLICATE_NAME', 'Live worker ' + taken.id + ' is already named "' + taken.name + '". Try "' + free + '".',
          'Retry spawn with name "' + free + '", or stop ' + taken.id + ' with kill first.');
      }
    }

    const access = options.access ?? (parent?.access === 'read-only' ? 'read-only' : 'workspace-write');
    assertPendingCapacity(state);
    const timeoutMs = options.timeoutMs ?? parent?.timeoutMs ?? 30 * 60_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 2 * 60 * 60_000) {
      throw new Error('timeoutMs must be between 1000 and 7200000');
    }
    const wanted = parent ? resolve(parent.cwd, options.cwd ?? '.') : options.cwd;
    if (!wanted) throw new ToolError('INVALID_INPUT', 'cwd is required: a host must say which folder the worker runs in.', 'Retry with cwd set to the absolute path of the project folder.');
    const baseCwd = await realpath(wanted);
    const info = await stat(baseCwd);
    if (!info.isDirectory()) throw new Error('cwd is not a directory: ' + baseCwd);
    if (parent) {
      assertAccessCeiling(parent.access, access);
      const root = await realpath(parent.cwd);
      const rel = relative(root, baseCwd);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
        throw new Error('Child cwd must be inside its parent workspace');
      }
      let depth = 1;
      let ancestor = parent;
      while (ancestor.parentAgentId) {
        depth += 1;
        if (depth > 2) throw new Error('Maximum nested delegation depth is 2');
        ancestor = requireAgent(state, ancestor.parentAgentId);
      }
    }

    const conflict = access !== 'read-only' && requestedWorkspace !== 'worktree'
      ? await findConflictingWriter(state, baseCwd)
      : undefined;
    const workspace = chooseWorkspace(requestedWorkspace, access, conflict !== undefined);
    // Only git can isolate a writer: outside it, "auto" cannot be honoured, so the second writer is refused.
    if (conflict && requestedWorkspace === 'auto' && !conflict.folder.gitRoot) {
      throw nonGitConflict(baseCwd, conflict.writer.id);
    }
    let cwd = baseCwd;
    let worktreePath: string | undefined;
    let gitRoot: string | undefined;
    let worktreeBaseCommit: string | undefined;

    if (workspace === 'worktree') {
      const worktree = await createWorktree(agentId, baseCwd);
      cwd = worktree.cwd;
      worktreePath = worktree.worktreePath;
      gitRoot = worktree.gitRoot;
      worktreeBaseCommit = worktree.baseCommit;
    }

    if (parent) {
      if (!teamId) {
        const team: AgentTeam = {
          id: newId('t'),
          supervisorAgentId: parent.id,
          createdAt: now,
          updatedAt: now,
        };
        state.teams[team.id] = team;
        parent.teamId = team.id;
        parent.updatedAt = now;
        teamId = team.id;
      } else if (!parent.teamId) {
        parent.teamId = teamId;
        parent.updatedAt = now;
      }
    }

    const actor=resolveActor(ctx,state);
    const agent: AgentSession = {
      id: agentId,
      name: workerName,
      provider: options.provider,
      cwd,
      model: selection.model,
      fallbackPolicy: options.fallbackPolicy ?? 'suggest',
      fallbackProviders: options.fallbackProviders,
      effort: selection.effort,
      orchestrator: selection.orchestrator,
      transport: selection.transport,
      ...(account.kind === 'isolated' ? { accountId: account.id } : {}),
      role: options.role,
      access,
      timeoutMs,
      baseCwd,
      requestedWorkspace,
      workspace,
      worktreePath,
      gitRoot,
      worktreeBaseCommit,
      teamId,
      parentAgentId: parent?.id,
      supervisorSessionId:parent?.supervisorSessionId??(actor?.startsWith('h_')?actor:undefined),
      status: 'running',
      createdAt: now,
      updatedAt: now,
    };
    const job = newJob(ctx, state,agent.id, now, options.prompt, true);

    agent.activeJobId = job.id;
    agent.latestJobId = job.id;
    state.agents[agent.id] = agent;
    state.jobs[job.id] = job;
    appendEvent(state, {
      type: 'agent.spawned',
      createdAt: now,
      teamId: agent.teamId,
      agentId: agent.id,
      actorAgentId: resolveActor(ctx, state),
      detail: {
        provider: agent.provider,
        access: agent.access,
        workspace: agent.workspace ?? 'shared',
        ...(agent.role ? { role: agent.role } : {}),
        ...(agent.model ? { model: agent.model } : {}),
      },
    });
    appendEvent(state, {
      type: 'job.created',
      createdAt: now,
      teamId: agent.teamId,
      agentId: agent.id,
      actorAgentId: resolveActor(ctx, state),
      jobId: job.id,
      detail: { firstRun: true },
    });

    return {
      agent: structuredClone(agent),
      job: publicJob(job),
    };
  });

  await dispatch(ctx, {
    agentId: spawned.agent.id,
    jobId: spawned.job.id,
    prompt: options.prompt,
    firstRun: true,
  });
  return spawned;
}

export async function spawnMany(ctx: ManagerContext, options: SpawnOptions[]): Promise<SpawnManyResult[]> {
  // A host's workers each need an absolute cwd: refuse the whole batch before anything is recorded.
  for (const [index, option] of options.entries()) requireHostCwd(ctx, option, index);
  // Ask once for every unresolved model before starting any worker.
  const unresolved: NeedsInput[] = [];
  for (const [index, option] of options.entries()) {
    try { await selectModel(ctx, option); } catch (error) {
      if (error instanceof NeedsInputError) unresolved.push(...error.items.map((item) => ({ ...item, index })));
    }
  }
  if (unresolved.length) throw new NeedsInputError(unresolved);
  // Before the batch's team is recorded: a broker that cannot be used stops the whole batch.
  await prepareExecution(ctx);
  const state = await ctx.store.load();
  const caller = resolveCaller(ctx, state);
  const effective = options.map((option) => {
    const parent = caller ?? (option.parentAgentId ? requireAgent(state, option.parentAgentId) : undefined);
    return parent ? {
      ...option,
      cwd: resolve(parent.cwd, option.cwd ?? '.'),
      access: option.access ?? (parent.access === 'read-only' ? 'read-only' : 'workspace-write'),
    } : { ...option };
  });
  let batchTeamId: string | undefined;
  if (!caller && effective.length > 1 && effective.every((option) => !option.teamId && !option.team && !option.parentAgentId)) {
    const team = await createTeam(ctx, {});
    batchTeamId = team.id;
    for (const option of effective) option.teamId = team.id;
  }
  const { options: normalized, refused } = await normalizeBatchWorkspaces(effective);
  const order = normalized
    .map((option, index) => ({ option, index }))
    .sort((a, b) => {
      const aIsolated = a.option.workspace === 'worktree' ? 0 : 1;
      const bIsolated = b.option.workspace === 'worktree' ? 0 : 1;
      return aIsolated - bIsolated || a.index - b.index;
    });
  const results = new Array<SpawnManyResult>(options.length);

  for (const { option, index } of order) {
    try {
      const refusal = refused.get(index);
      if (refusal) throw refusal;
      const spawned = await spawn(ctx, option);
      results[index] = { ok: true, ...spawned };
    } catch (error) {
      results[index] = {
        ok: false,
        index,
        error: error instanceof Error ? error.message : String(error),
        cause: error,
      };
    }
  }

  // No worker started: do not leave the batch's team behind empty.
  if (batchTeamId && !results.some((result) => result.ok)) {
    const emptyTeamId = batchTeamId;
    await ctx.store.transaction((current) => {
      if (!Object.values(current.agents).some((agent) => agent.teamId === emptyTeamId)) delete current.teams[emptyTeamId];
    });
  }

  return results;
}

/** The batch's writers, decided before anything starts. In one git repository the "auto" ones each get a
 * worktree; outside git the first keeps the folder and a later "auto" one that conflicts is refused. */
async function normalizeBatchWorkspaces(
  options: SpawnOptions[],
): Promise<{ options: SpawnOptions[]; refused: Map<number, ToolError> }> {
  const refused = new Map<number, ToolError>();
  const candidates = options.flatMap((option, index) => {
    const access = option.access ?? 'workspace-write';
    const workspace = option.workspace ?? 'auto';
    return access === 'read-only' || workspace === 'worktree' || !option.cwd ? [] : [index];
  });
  if (candidates.length < 2) return { options, refused };

  const identify = folderIdentityCache();
  const writers: Array<{ index: number; folder: FolderIdentity }> = [];
  for (const index of candidates) writers.push({ index, folder: await identify(options[index].cwd!) });

  const isolate = new Set<number>();
  const sharing: typeof writers = [];
  for (const writer of writers) {
    const clash = writers.some((other) => other !== writer && writersConflict(writer.folder, other.folder));
    if (!clash || (options[writer.index].workspace ?? 'auto') !== 'auto') { sharing.push(writer); continue; }
    if (writer.folder.gitRoot) { isolate.add(writer.index); continue; }
    const earlier = sharing.find((other) => writersConflict(writer.folder, other.folder));
    if (earlier) refused.set(writer.index, nonGitConflict(writer.folder.real, 'agents[' + earlier.index + ']'));
    else sharing.push(writer);
  }

  return { options: options.map((option, index) => (isolate.has(index) ? { ...option, workspace: 'worktree' as const } : option)), refused };
}

/** The name with the first free -2, -3, ... suffix. */
function freeName(base: string, live: AgentSession[]): string {
  const used = new Set(live.flatMap((a) => (a.name ? [nameKey(a.name)] : [])));
  const stem = base.replace(/-\d+$/, '');
  for (let n = 2; ; n++) {
    const suffix = '-' + n;
    const candidate = stem.slice(0, 80 - suffix.length) + suffix;
    if (!used.has(nameKey(candidate))) return candidate;
  }
}

/** An active writer in the shared folder of a repository (or folder tree) the new worker would write in.
 * A stopped worker is not one, and neither is one in its own worktree. Git is asked only when some writer is active. */
async function findConflictingWriter(state: AgentmuxState, baseCwd: string): Promise<ConflictingWriter | undefined> {
  const writers = Object.values(state.agents).filter((agent) =>
    agent.status !== 'stopped' &&
    (agentHasPending(state, agent.id) || agent.recoveryRequired) &&
    agent.access !== 'read-only' &&
    (agent.workspace ?? 'shared') === 'shared');
  if (!writers.length) return undefined;
  const identify = folderIdentityCache();
  const folder = await identify(baseCwd);
  for (const writer of writers) {
    if (writersConflict(folder, await identify(writer.baseCwd ?? writer.cwd))) return { writer, folder };
  }
  return undefined;
}
