// Isolated worktrees: status, diff, apply and cleanup.
import { appendEvent } from '../events.js';
import { applyWorktree, cleanupWorktree, diffWorktree, inspectWorktree } from '../workspace.js';
import type { AgentSession } from '../types.js';
import { agentHasPending, assertCallerCanAccessAgent, requireAgent, type ManagerContext } from './context.js';

export async function workspaceStatus(ctx: ManagerContext, agentId: string) {
  const state = await ctx.store.load();
  const agent = requireAgent(state, agentId);
  assertCallerCanAccessAgent(ctx, state, agent);
  const workspace = requireWorktree(agent);
  return inspectWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    workspace.baseCommit,
  );
}

export async function workspaceDiff(ctx: ManagerContext, agentId: string) {
  const state = await ctx.store.load();
  const agent = requireAgent(state, agentId);
  assertCallerCanAccessAgent(ctx, state, agent);
  const workspace = requireWorktree(agent);
  return diffWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    workspace.baseCommit,
  );
}

export async function workspaceApply(ctx: ManagerContext, agentId: string) {
  if (ctx.callerAgentId) {
    throw new Error('Only an external control tower can apply isolated work');
  }

  const state = await ctx.store.load();
  const agent = requireAgent(state, agentId);
  if (agentHasPending(state, agent.id) || agent.recoveryRequired) {
    throw new Error('Cannot apply work while a turn is pending or its execution outcome is unknown');
  }
  const workspace = requireWorktree(agent);
  const result = await applyWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    workspace.baseCommit,
  );

  if (result.applied) {
    const now = new Date().toISOString();
    await ctx.store.transaction((fresh) => {
      const target = requireAgent(fresh, agentId);
      if (agentHasPending(fresh, target.id) || target.recoveryRequired) {
        throw new Error('Agent started running while workspace apply was in progress');
      }
      target.worktreeAppliedAt = now;
      target.updatedAt = now;
      appendEvent(fresh, {
        type: 'workspace.applied',
        createdAt: now,
        teamId: target.teamId,
        agentId: target.id,
        detail: {
          patchBytes: result.patchBytes,
          baseCommit: workspace.baseCommit,
        },
      });
    });
  }
  return result;
}

export async function workspaceCleanup(ctx: ManagerContext, agentId: string, force = false) {
  if (ctx.callerAgentId) {
    throw new Error('Only an external control tower can clean isolated worktrees');
  }

  const state = await ctx.store.load();
  const agent = requireAgent(state, agentId);
  if (agent.status !== 'stopped' || agentHasPending(state, agent.id) || agent.recoveryRequired) {
    throw new Error('Stop the agent and confirm all executions have ended before cleaning its isolated worktree');
  }
  const workspace = requireWorktree(agent);
  const result = await cleanupWorktree(
    workspace.worktreePath,
    workspace.gitRoot,
    force,
  );

  const now = new Date().toISOString();
  await ctx.store.transaction((fresh) => {
    const target = requireAgent(fresh, agentId);
    target.worktreeCleanedAt = now;
    target.updatedAt = now;
    appendEvent(fresh, {
      type: 'workspace.cleaned',
      createdAt: now,
      teamId: target.teamId,
      agentId: target.id,
      detail: { forced: force, removed: result.removed },
    });
  });
  return result;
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
