// Starting workers: spawn, spawnMany and teams.
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { appendEvent } from '../events.js';
import { addressableName, nameKey, NAME_RULE } from '../host-sessions.js';
import { NeedsInputError, type NeedsInput } from '../model-policy.js';
import { ToolError } from '../tool-error.js';
import { chooseWorkspace, createWorktree } from '../workspace.js';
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
  prompt: string;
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

export async function spawn(ctx: ManagerContext, options: SpawnOptions): Promise<{ agent: AgentSession; job: AgentJob }> {
  if (options.fallbackPolicy === 'auto' && (!options.fallbackProviders?.length || options.model || options.effort)) {
    throw new Error('Auto fallback requires an explicit provider allowlist and no provider-specific model or effort');
  }
  const selection = await selectModel(ctx, options);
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
    const baseCwd = await realpath(resolve(parent?.cwd ?? process.cwd(), options.cwd ?? '.'));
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

    const workspace = chooseWorkspace(
      requestedWorkspace,
      access,
      hasRunningSharedWriter(state, baseCwd),
    );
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
      ...(selection.transport ? { transport: selection.transport } : {}),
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
  if (!caller && effective.length > 1 && effective.every((option) => !option.teamId && !option.team && !option.parentAgentId)) {
    const team = await createTeam(ctx, {});
    for (const option of effective) option.teamId = team.id;
  }
  const normalized = normalizeBatchWorkspaces(effective);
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

  return results;
}

function normalizeBatchWorkspaces(options: SpawnOptions[]): SpawnOptions[] {
  const sharedWriterCounts = new Map<string, number>();

  for (const option of options) {
    const access = option.access ?? 'workspace-write';
    const workspace = option.workspace ?? 'auto';
    if (access === 'read-only' || workspace === 'worktree') continue;
    const baseCwd = resolve(option.cwd ?? process.cwd());
    sharedWriterCounts.set(baseCwd, (sharedWriterCounts.get(baseCwd) ?? 0) + 1);
  }

  return options.map((option) => {
    const access = option.access ?? 'workspace-write';
    const workspace = option.workspace ?? 'auto';
    if (access === 'read-only' || workspace !== 'auto') return option;

    const baseCwd = resolve(option.cwd ?? process.cwd());
    if ((sharedWriterCounts.get(baseCwd) ?? 0) <= 1) return option;

    return { ...option, workspace: 'worktree' };
  });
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

function hasRunningSharedWriter(
  state: AgentmuxState,
  baseCwd: string,
): boolean {
  return Object.values(state.agents).some((agent) => {
    const agentBaseCwd = resolve(agent.baseCwd ?? agent.cwd);
    const workspace = agent.workspace ?? 'shared';
    return (
      (agentHasPending(state, agent.id) || agent.recoveryRequired) &&
      agent.access !== 'read-only' &&
      workspace === 'shared' &&
      agentBaseCwd === baseCwd
    );
  });
}
