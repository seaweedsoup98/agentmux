// Isolated worktrees: status, diff, apply and cleanup.
import { basename, dirname } from 'node:path';
import { appendEvent } from '../events.js';
import {
  applyWorktree,
  cleanupWorktree,
  diffWorktree,
  inspectWorktree,
  sweepOrphanWorktrees,
  type ApplyConflictsMode,
} from '../workspace.js';
import type { AgentSession, AgentmuxState } from '../types.js';
import {
  agentHasPending,
  assertCallerCanAccessAgent,
  requireAgent,
  resolveActor,
  resolveCaller,
  resolveWorker,
  type ManagerContext,
} from './context.js';
import { kill } from './turns.js';

export interface WorkspaceDiffOptions {
  files?: string[];
}

export interface WorkspaceApplyOptions {
  conflicts?: ApplyConflictsMode;
}

export async function workspaceStatus(ctx: ManagerContext, agentId: string) {
  const state = await ctx.store.load();
  const agent = resolveWorker(ctx, state, agentId, { allowStopped: true });
  assertCallerCanAccessAgent(ctx, state, agent);
  const workspace = requireWorktree(agent);
  return inspectWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    workspace.baseCommit,
  );
}

export async function workspaceDiff(
  ctx: ManagerContext,
  agentId: string,
  options: WorkspaceDiffOptions = {},
) {
  const state = await ctx.store.load();
  const agent = resolveWorker(ctx, state, agentId, { allowStopped: true });
  assertCallerCanAccessAgent(ctx, state, agent);
  const workspace = requireWorktree(agent);
  return diffWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    workspace.baseCommit,
    options,
  );
}

export async function workspaceApply(
  ctx: ManagerContext,
  agentId: string,
  options: WorkspaceApplyOptions = {},
) {
  const state = await ctx.store.load();
  const agent = resolveWorker(ctx, state, agentId, { allowStopped: true });
  assertCallerCanManageWorktree(ctx, state, agent, 'apply');
  if (agentHasPending(state, agent.id) || agent.recoveryRequired) {
    throw new Error('Cannot apply work while a turn is pending or its execution outcome is unknown');
  }
  const workspace = requireWorktree(agent);
  const result = await applyWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    workspace.baseCommit,
    options,
  );

  if (!result.applied && result.conflicts.length > 0) {
    return result;
  }

  const now = new Date().toISOString();
  const needsStop = await ctx.store.transaction((fresh) => {
    const target = requireAgent(fresh, agent.id);
    if (agentHasPending(fresh, target.id) || target.recoveryRequired) {
      throw new Error('Agent started running while workspace apply was in progress');
    }
    if (result.applied) {
      target.worktreeAppliedAt = now;
      target.updatedAt = now;
      appendEvent(fresh, {
        type: 'workspace.applied',
        createdAt: now,
        teamId: target.teamId,
        agentId: target.id,
        actorAgentId: resolveActor(ctx, fresh),
        detail: {
          patchBytes: result.patchBytes,
          baseCommit: workspace.baseCommit,
          ...(result.conflictMarkers
            ? { conflictMarkers: true, conflictCount: result.conflicts.length }
            : {}),
        },
      });
    }
    return target.status !== 'stopped';
  });

  if (needsStop) {
    await kill(ctx, agent.id);
  }

  const cleaned = await cleanupWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    true,
  );
  const cleanedAt = new Date().toISOString();
  await ctx.store.transaction((fresh) => {
    const target = requireAgent(fresh, agent.id);
    target.worktreeCleanedAt = cleanedAt;
    target.updatedAt = cleanedAt;
    appendEvent(fresh, {
      type: 'workspace.cleaned',
      createdAt: cleanedAt,
      teamId: target.teamId,
      agentId: target.id,
      actorAgentId: resolveActor(ctx, fresh),
      detail: { forced: true, removed: cleaned.removed },
    });
  });

  const home = worktreeHomeFromPath(workspace.worktreePath);
  await sweepOrphanWorktrees({
    store: ctx.store,
    gitRoots: [workspace.gitRoot],
    ...(home ? { home } : {}),
  }).catch(() => undefined);

  return {
    ...result,
    removed: cleaned.removed,
    stopped: true,
  };
}

export async function workspaceCleanup(
  ctx: ManagerContext,
  agentId: string,
  force = false,
) {
  const state = await ctx.store.load();
  const agent = resolveWorker(ctx, state, agentId, { allowStopped: true });
  assertCallerCanManageWorktree(ctx, state, agent, 'cleanup');
  if (agentHasPending(state, agent.id) || agent.recoveryRequired) {
    throw new Error(
      'Wait for pending executions to end and resolve recovery before cleaning an isolated worktree',
    );
  }
  const workspace = requireWorktree(agent);
  const effectiveForce = force || Boolean(agent.worktreeAppliedAt);
  const result = await cleanupWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    effectiveForce,
  );

  if (agent.status !== 'stopped') {
    await kill(ctx, agent.id);
  }

  const now = new Date().toISOString();
  await ctx.store.transaction((fresh) => {
    const target = requireAgent(fresh, agent.id);
    target.worktreeCleanedAt = now;
    target.updatedAt = now;
    appendEvent(fresh, {
      type: 'workspace.cleaned',
      createdAt: now,
      teamId: target.teamId,
      agentId: target.id,
      actorAgentId: resolveActor(ctx, fresh),
      detail: { forced: effectiveForce, removed: result.removed },
    });
  });

  const home = worktreeHomeFromPath(workspace.worktreePath);
  await sweepOrphanWorktrees({
    store: ctx.store,
    gitRoots: [workspace.gitRoot],
    ...(home ? { home } : {}),
  }).catch(() => undefined);

  return result;
}

function assertCallerCanManageWorktree(
  ctx: ManagerContext,
  state: AgentmuxState,
  target: AgentSession,
  action: 'apply' | 'cleanup',
): void {
  const caller = resolveCaller(ctx, state);
  if (!caller) return;
  if (target.parentAgentId !== caller.id) {
    throw new Error(
      `Only the host or the worker's parent can ${action} its isolated worktree`,
    );
  }
  if (action === 'apply' && caller.access === 'read-only') {
    throw new Error('Read-only workers cannot apply worktree changes');
  }
}

function worktreeHomeFromPath(worktreePath: string): string | undefined {
  const parent = dirname(worktreePath);
  if (basename(parent).toLowerCase() !== 'worktrees') return undefined;
  return dirname(parent);
}

function requireWorktree(agent: AgentSession): {
  worktreePath: string;
  gitRoot: string;
  baseCommit: string;
} {
  if (
    agent.workspace !== 'worktree' ||
    !agent.worktreePath ||
    !agent.gitRoot ||
    !agent.worktreeBaseCommit
  ) {
    throw new Error('Agent does not have an isolated worktree');
  }
  return {
    worktreePath: agent.worktreePath,
    gitRoot: agent.gitRoot,
    baseCommit: agent.worktreeBaseCommit,
  };
}
