import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { AgentManager } from './manager.js';
import { progressLine, type JobProgress } from './progress.js';
import { ACCESS_MODES, PROVIDERS, WORKSPACE_MODES, isPendingJob, type AgentJob, type AgentMessage, type AgentSession, type PendingPermission } from './types.js';
import { NeedsInputError } from './model-policy.js';
import { usageStatus } from './usage.js';
import type { RuntimeProviderHealth } from './provider-health.js';
import { CHANNEL_CAPABILITY, HostPush, waitCommand, type CallMeta, type Continuation } from './host-push.js';

/** How long the wait tool (and spawn for a host that cannot be woken) blocks before returning a running job.
 * Below the 60-second tool timeout of common MCP clients (Codex). */
export const INLINE_WAIT_MS = 45_000;

const INSTRUCTIONS =
  'When the user names Codex, Claude Code, AGY or Antigravity as a subagent, reviewer or worker, use AgentMux spawn, not a native subagent or shell command. ' +
  'spawn, spawn_many and send return at once with job ids; the result comes to you, so do not poll. The reply\'s continuation says how: ' +
  '"background": run wait_command as a background shell command (Claude Code: Bash with run_in_background; AGY: run_command that goes async), then keep working or end your turn; you are woken with the results when it exits. ' +
  '"queue": the result arrives as a new message in this conversation when the job ends; keep working or end your turn. ' +
  '"push": the result arrives as a channel event; tell the user what was dispatched and end your turn (if none arrives, call inbox). ' +
  '"wait": call wait with the job ids until they finish. ' +
  'Use read-only access for reviews and analysis. Omit model unless the user names one; if a reply has status needs_input, nothing started: ask the user to choose, then retry. ' +
  'Report the worker\'s actual outcome, not only the job status. If a result lists permissions, decide with permission_respond (never beyond your own access). Workers message their parent with message_send to "parent".';

function clean<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== '')) as Partial<T>;
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

/** What a calling model needs about a job: the outcome when it is done, one activity line while it runs. */
export function brief(job: AgentJob, progress?: JobProgress) {
  const done = !isPendingJob(job);
  return clean({
    job: job.id, agent: job.agentId, provider: progress?.provider ?? job.provider, name: progress?.name, status: job.status,
    ...(done
      ? { response: job.response, error: job.error, code: job.failure?.code, action: job.failure?.action, session: job.nativeSessionId }
      : { activity: progress?.phase, elapsed_s: progress ? Math.round(progress.elapsedMs / 1000) : undefined }),
  });
}

export function permissionBrief(p: PendingPermission) {
  return clean({ id: p.id, job: p.jobId, agent: p.agentId, kind: p.toolCall.kind, tool: p.toolCall.title, paths: p.toolCall.paths,
    input: p.toolCall.input, options: p.options.map(o => clean({ id: o.optionId, kind: o.kind, name: o.name !== o.optionId ? o.name : undefined })), expires: p.expiresAt });
}

function message(m: AgentMessage) {
  return clean({ id: m.id, from: m.fromAgentId, kind: m.kind, job: m.jobId, permission: m.permissionId, text: m.body, at: m.createdAt });
}

function failure(error: unknown) {
  // An unresolved model is a question for the user, not a tool error.
  if (error instanceof NeedsInputError) {
    return text({ status: 'needs_input', instruction: 'Nothing was started. Ask the user to choose from the candidates (or name a model), then retry with the chosen id.', items: error.items });
  }
  return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true as const };
}

const spawnProvider = z.enum([...PROVIDERS, 'agy']).transform(provider => provider === 'agy' ? 'antigravity' : provider);
const spawnItem = {
  provider: spawnProvider,
  prompt: z.string().min(1),
  access: z.enum(ACCESS_MODES).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  name: z.string().min(1).max(80).optional(),
  role: z.string().min(1).max(200).optional(),
  cwd: z.string().optional(),
  workspace: z.enum(WORKSPACE_MODES).optional(),
  timeout_ms: z.number().int().min(1000).max(7_200_000).optional(),
};

export function buildServer(manager: AgentManager): McpServer {
  manager.attachMcp();
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const server = new McpServer(
    { name: 'agentmux', version },
    { capabilities: { experimental: { [CHANNEL_CAPABILITY]: {} } }, instructions: INSTRUCTIONS },
  );
  const push = new HostPush(server, manager);
  const previousClose = server.server.onclose;
  server.server.onclose = () => { push.stop(); previousClose?.(); };

  type Ctx = { mcpReq: { signal: AbortSignal; _meta?: { progressToken?: string | number } & CallMeta; notify: (n: never) => Promise<void> } };
  /** How the result of dispatched jobs reaches this host; only a host that cannot be woken blocks here. */
  async function dispatched(jobIds: string[], ctx: Ctx, started: number, each = false) {
    const how: Continuation = await push.dispatched(jobIds, ctx.mcpReq._meta);
    if (how === 'wait') {
      const settled = await settle(jobIds, INLINE_WAIT_MS - (Date.now() - started), ctx);
      const pending = settled.jobs.some(j => j.status === 'queued' || j.status === 'running');
      return { how, settled: { ...settled, ...(pending ? { continuation: how } : {}) } };
    }
    return { how, next: { continuation: how, ...(how === 'background' ? { wait_command: waitCommand(jobIds, process.env, { any: each && jobIds.length > 1 }) } : {}) } };
  }
  /** Wait for jobs and return them briefly; progress notifications go to hosts that asked for them. */
  async function settle(jobIds: string[], timeoutMs: number, ctx: Ctx) {
    const token = ctx.mcpReq._meta?.progressToken;
    let sequence = 0;
    // A canceled call still reports the jobs it started; the jobs keep running.
    const result = await manager.wait(jobIds, Math.max(0, timeoutMs), {
      signal: ctx.mcpReq.signal,
      ...(token === undefined ? {} : { onProgress: async (jobs: JobProgress[]) => {
        await ctx.mcpReq.notify({ method: 'notifications/progress', params: {
          progressToken: token, progress: ++sequence, message: jobs.map(progressLine).join('\n').slice(0, 4096),
        } } as never);
      } }),
    }).catch(error => { if (ctx.mcpReq.signal.aborted) return manager.wait(jobIds, 0); throw error; });
    return {
      jobs: result.jobs.map((job, index) => brief(job, result.progress[index])),
      ...(result.permissions?.length ? { permissions: result.permissions.map(permissionBrief) } : {}),
    };
  }
  const options = ({ timeout_ms, ...input }: { timeout_ms?: number } & Record<string, unknown>) => ({ ...input, timeoutMs: timeout_ms });
  // Quota windows when parsed; a report that could not be parsed is shown as is, never guessed at.
  const quotaView = (p: RuntimeProviderHealth) => {
    const status = usageStatus(p.usage);
    return clean({
      quota: status === 'windows' ? p.usage!.windows : status === 'unparsed' ? 'usage unparsed' : undefined,
      quota_report: status === 'unparsed' ? p.usage!.report : undefined,
      quota_observed_at: p.usage?.observedAt,
      quota_freshness: p.usage ? p.usageFreshness : undefined,
      quota_note: p.usageNote,
      quota_setup: p.usageSetup,
    });
  };
  // The model and thought level the worker was started with (registry defaults apply when none was named).
  const describeAgent = (agent: AgentSession) => clean({ provider: agent.provider, name: agent.name, model: agent.model, effort: agent.effort, worktree: agent.worktreePath });

  server.registerTool('spawn', {
    description: 'Start a coding-agent worker (Codex, Claude Code or AGY). Returns at once; continuation says how the result reaches you. Children inherit the caller cwd and access.',
    inputSchema: z.object(spawnItem),
  }, async (input, ctx) => {
    try {
      const started = Date.now();
      const { agent, job } = await manager.spawn(options(input) as never);
      const head = describeAgent(agent);
      const d = await dispatched([job.id], ctx as never, started);
      if (d.settled) return text({ ...d.settled.jobs[0], ...head, ...(d.settled.permissions ? { permissions: d.settled.permissions } : {}) });
      return text({ ...brief(job), ...head, ...d.next });
    } catch (error) { return failure(error); }
  });

  server.registerTool('spawn_many', {
    description: 'Start up to 16 workers that run in parallel (concurrent writers get separate worktrees). Returns at once; continuation says how the results reach you.',
    inputSchema: z.object({
      agents: z.array(z.object(spawnItem)).min(1).max(16),
      wake: z.enum(['all', 'each']).optional().describe('With continuation "background": "all" (default) wakes you once when every job has ended, "each" as each one ends. Codex and channel hosts get each result as it ends.'),
    }),
  }, async ({ agents, wake }, ctx) => {
    try {
      const started = Date.now();
      const results = await manager.spawnMany(agents.map(a => options(a) as never));
      const errors = results.flatMap(r => r.ok ? [] : [{ index: r.index, error: r.error }]);
      const ok = results.flatMap(r => r.ok ? [r] : []);
      if (!ok.length) return text({ jobs: [], errors });
      const heads = new Map(ok.map(r => [r.job.id, describeAgent(r.agent)]));
      const extra = errors.length ? { errors } : {};
      const d = await dispatched(ok.map(r => r.job.id), ctx as never, started, wake === 'each');
      if (d.settled) return text({ ...d.settled, jobs: d.settled.jobs.map(j => ({ ...j, ...heads.get(String(j.job)) })), ...extra });
      return text({ jobs: ok.map(r => ({ ...brief(r.job), ...heads.get(r.job.id) })), ...extra, ...d.next });
    } catch (error) { return failure(error); }
  });

  server.registerTool('send', {
    description: 'Send a follow-up to an existing worker (same native session). Returns at once; continuation says how the reply reaches you.',
    inputSchema: z.object({ agent_id: z.string().min(1), prompt: z.string().min(1) }),
  }, async ({ agent_id, prompt }, ctx) => {
    try {
      const started = Date.now();
      const job = await manager.send(agent_id, prompt);
      const d = await dispatched([job.id], ctx as never, started);
      if (d.settled) return text({ ...d.settled.jobs[0], ...(d.settled.permissions ? { permissions: d.settled.permissions } : {}) });
      return text({ ...brief(job), ...d.next });
    } catch (error) { return failure(error); }
  });

  server.registerTool('wait', {
    description: 'Block up to timeout_ms (default 45s) for jobs to finish; timeout_ms 0 reads their state now. Only when continuation is "wait" or a result is overdue. A timeout does not cancel jobs.',
    inputSchema: z.object({ job_ids: z.array(z.string().min(1)).min(1).max(32), timeout_ms: z.number().int().min(0).max(60_000).optional() }),
  }, async ({ job_ids, timeout_ms }, ctx) => {
    try { return text(await settle(job_ids, timeout_ms ?? INLINE_WAIT_MS, ctx as never)); } catch (error) { return failure(error); }
  });

  server.registerTool('list', {
    description: 'List your workers and named host sessions.',
    inputSchema: z.object({}),
  }, async () => {
    try {
      return text((await manager.listSessions()).map(s => s.kind === 'external'
        ? clean({ id: s.id, name: s.name, provider: s.provider, kind: 'host' })
        : clean({ id: s.id, name: s.name, provider: s.provider, model: s.model, status: s.status, job: s.latestJobId, parent: s.parentAgentId, worktree: s.worktreePath })));
    } catch (error) { return failure(error); }
  });

  server.registerTool('kill', {
    description: 'Cancel a worker\'s running and queued work and stop it.',
    inputSchema: z.object({ agent_id: z.string().min(1) }),
  }, async ({ agent_id }) => {
    try { const agent = await manager.kill(agent_id); return text({ agent: agent.id, status: agent.status }); } catch (error) { return failure(error); }
  });

  server.registerTool('recover', {
    description: 'Recover an interrupted job: retry (confirmed pre-launch failures only), resume (needs a prompt with the remaining work) or handoff (new native session). Never replay blindly; set effects_checked after inspecting what the job already did.',
    inputSchema: z.object({
      job_id: z.string().min(1), mode: z.enum(['retry', 'resume', 'handoff']), prompt: z.string().min(1).max(65536).optional(),
      provider: z.enum(PROVIDERS).optional(), model: z.string().min(1).optional(), effects_checked: z.boolean().default(false),
    }),
  }, async ({ job_id, mode, prompt, provider, model, effects_checked }, ctx) => {
    try {
      const started = Date.now();
      const { job } = await manager.recover({ jobId: job_id, mode, prompt, provider, model, refreshAuth: true, effectsChecked: effects_checked });
      const d = await dispatched([job.id], ctx as never, started);
      if (d.settled) return text({ ...d.settled.jobs[0], ...(d.settled.permissions ? { permissions: d.settled.permissions } : {}) });
      return text({ ...brief(job), ...d.next });
    } catch (error) { return failure(error); }
  });

  server.registerTool('message_send', {
    description: 'Send a message to a worker, to "parent", or to a named host session. wake=true starts a turn for an idle managed worker.',
    inputSchema: z.object({ to_agent_id: z.string().min(1), message: z.string().min(1).max(65_536), wake: z.boolean().default(false) }),
  }, async ({ to_agent_id, message: body, wake }) => {
    try {
      const sent = await manager.messageSend(to_agent_id, body, wake);
      return text(clean({ id: sent.message.id, wake_job: sent.wakeJob?.id, wake_error: sent.wakeError }));
    } catch (error) { return failure(error); }
  });

  server.registerTool('inbox', {
    description: 'Read your unread messages (marked read). wait_ms long-polls up to 60s without model calls.',
    inputSchema: z.object({ wait_ms: z.number().int().min(0).max(60_000).default(0) }),
  }, async ({ wait_ms }, ctx) => {
    try {
      return text((await manager.inbox({ unreadOnly: true, markRead: true, waitMs: wait_ms, signal: ctx.mcpReq.signal })).map(message));
    } catch (error) { return failure(error); }
  });

  server.registerTool('session_register', {
    description: 'Only when the user asks to talk with an independently opened host: give this session a name others can message. Pass a previous session_id only to reconnect after the old host exited.',
    inputSchema: z.object({ name: z.string().min(1).max(80), provider: z.enum(PROVIDERS), session_id: z.string().min(1).optional() }),
  }, async ({ name, provider, session_id }) => {
    try { const host = await manager.registerSession({ name, provider, sessionId: session_id }); return text({ id: host.id, name: host.name }); }
    catch (error) { return failure(error); }
  });

  server.registerTool('permission_respond', {
    description: 'Answer a worker\'s permission request with one of its option ids. remember=true with an approval also approves that worker\'s later requests of the same kind, within its access. Unanswered requests are rejected after 10 minutes.',
    inputSchema: z.object({ request_id: z.string().min(1), option_id: z.string().min(1), remember: z.boolean().default(false) }),
  }, async ({ request_id, option_id, remember }) => {
    try { const p = await manager.permissionRespond(request_id, option_id, remember); return text(clean({ id: p.id, status: p.status, option: p.optionId })); }
    catch (error) { return failure(error); }
  });

  server.registerTool('providers', {
    description: 'Check which agents are installed, signed in or cooling down, and (usage=true) their remaining quota. No model calls.',
    inputSchema: z.object({ refresh: z.boolean().optional(), usage: z.boolean().optional() }),
  }, async ({ refresh, usage }) => {
    try {
      return text((await manager.providers({ refresh, usage })).map(p => clean({
        provider: p.provider, available: p.available, availability: p.availability, auth: p.auth, version: p.version,
        default_model: p.defaultModel, blocked_until: p.blocks[0]?.until, ...quotaView(p),
        error: p.error,
      })));
    } catch (error) { return failure(error); }
  });

  server.registerTool('workspace', {
    description: 'Manage a worker\'s isolated worktree: status, diff (full patch), apply (to the clean base repository) or cleanup (force removes a dirty one).',
    inputSchema: z.object({ action: z.enum(['status', 'diff', 'apply', 'cleanup']), agent_id: z.string().min(1), force: z.boolean().default(false) }),
  }, async ({ action, agent_id, force }) => {
    try {
      switch (action) {
        case 'status': return text(await manager.workspaceStatus(agent_id));
        case 'diff': return text(await manager.workspaceDiff(agent_id));
        case 'apply': return text(await manager.workspaceApply(agent_id));
        case 'cleanup': return text(await manager.workspaceCleanup(agent_id, force));
      }
    } catch (error) { return failure(error); }
  });

  return server;
}
