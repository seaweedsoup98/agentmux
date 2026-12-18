import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { BrokerUnavailableError } from './broker-client.js';
import { brokerLogPath } from './broker-log.js';
import { AgentManager } from './manager.js';
import { MAX_WAIT_MS } from './manager/mail.js';
import { progressLine, type JobProgress } from './progress.js';
import { ToolError, type ToolErrorPayload } from './tool-error.js';
import { ACCESS_MODES, PROVIDERS, WORKSPACE_MODES, isPendingJob, type AgentJob, type AgentMessage, type AgentSession, type ProviderName } from './types.js';
import { NeedsInputError, type NeedsInput } from './model-policy.js';
import { usageStatus } from './usage.js';
import type { RuntimeProviderHealth } from './provider-health.js';
import { HostPush, waitCommand, type CallMeta, type Continuation, type RequestEnvelope } from './host-push.js';

/** The wait tool's default timeout: how long it blocks before returning jobs that still run.
 * Below the 60-second tool timeout of common MCP clients, which also caps it. spawn, spawn_many and send never block. */
export const INLINE_WAIT_MS = 45_000;
/** The wait tool's default and cap on a host that allows a tool call 300 s (Codex 0.141+): fewer wait
 * calls, each a model turn, while a message the user types during one still reaches the model within
 * two minutes (Codex does not cancel a tool call for it). */
export const LONG_WAIT_MS = MAX_WAIT_MS;

/** Every host reads these in every conversation. Codex cuts a plugin server's instructions at 1,000 bytes
 * (MAX_AGENT_PLUGIN_MCP_NAMESPACE_DESCRIPTION_BYTES), so they stay below that; replies that need a next
 * step carry it themselves (needs_input, session_register), and each host's skill has the details. */
export const INSTRUCTIONS =
  'Use AgentMux only when the user names AgentMux or another coding agent (Codex, Claude Code, AGY / Antigravity) as a worker, reviewer or subagent, and then use its spawn, not a native subagent or a shell command; never just because parallel work might help. ' +
  'spawn, spawn_many and send return at once with job ids; the reply\'s continuation says how results reach you. ' +
  '"background": run wait_command as a background shell command (Claude Code: Bash run_in_background; AGY: run_command that goes async); you are woken when it exits, so do not poll. ' +
  '"wait": call wait(job_ids) with the unfinished ids until all finish; it also returns worker questions. ' +
  'Pass cwd, the absolute project folder. For reviews use read-only access and put the diff or exact file paths in the prompt: read-only workers cannot run git. ' +
  'Omit model unless the user names one. Report what workers actually found or changed. Answer a worker\'s question with message_send and wake=true.';

/** For a managed worker, whose final answer is its job's result. */
export const WORKER_INSTRUCTIONS =
  'You are an AgentMux worker. Your final answer reaches the agent that started you by itself: use message_send to "parent" only to ask something you cannot go on without, and inbox to read messages sent to you.';

function clean<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== '')) as Partial<T>;
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

/** Every tool error has one shape, as text for the model and as structured content. */
function toolErrorResult(payload: ToolErrorPayload & { errors?: unknown[] }) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload, isError: true as const };
}

/** What a calling model needs about a job: the outcome when it is done, one activity line while it runs. */
export function brief(job: AgentJob, progress?: JobProgress) {
  const done = !isPendingJob(job);
  return clean({
    job: job.id, agent: job.agentId, provider: progress?.provider ?? job.provider, name: progress?.name, status: job.status,
    ...(done
      ? { response: job.response, error: job.error, code: job.failure?.code, action: job.failure?.action, session: job.nativeSessionId,
          warnings: job.warnings?.length ? job.warnings : undefined }
      : { activity: progress?.phase, elapsed_s: progress ? Math.round(progress.elapsedMs / 1000) : undefined }),
  });
}

export function messageItem(m: AgentMessage) {
  return clean({ id: m.id, from: m.fromAgentId, kind: m.kind, job: m.jobId, text: m.body, at: m.createdAt, read_at: m.readAt, delivery: m.delivery?.via });
}

/** What the host should do with a needs_input reply: worded for what the items hold, and the tray only where it exists. */
export function needsInputInstruction(items: NeedsInput[], platform: NodeJS.Platform = process.platform): string {
  const tray = platform === 'win32';
  const kinds = [...new Set(items.map((i) => i.agent))];
  const all = (reason: NeedsInput['reason']) => items.length > 0 && items.every((i) => i.reason === reason);
  if (all('agent_not_registered')) {
    return 'Nothing was started. Ask the user to register ' + kinds.join(' and ') + ' (' +
      kinds.map((k) => '`agentmux agents register ' + k + ' --model <name>`').join(', ') + (tray ? ', or in the AgentMux tray' : '') +
      ') or to choose a registered agent, then retry.';
  }
  if (all('catalog_unavailable')) {
    return 'Nothing was started. The model list is unknown: ask the user to run ' +
      kinds.map((k) => '`agentmux agents refresh ' + k + '`').join(', ') + (tray ? ' (or refresh it in the AgentMux tray)' : '') + ', then retry.';
  }
  if (all('thought_level_unknown')) {
    return items.some((i) => i.thoughtLevels.length > 0)
      ? 'Nothing was started. Ask the user to choose one of the listed thoughtLevels (or omit effort), then retry.'
      : 'Nothing was started. This model takes no effort setting: ask the user whether to continue without one, then retry without effort.';
  }
  if (items.length > 0 && items.every((i) => i.candidates.length > 0)) {
    return 'Nothing was started. Ask the user to choose from the candidates (or name a model), then retry with the chosen id.';
  }
  return 'Nothing was started. Ask the user what each item\'s message asks' +
    (items.some((i) => i.candidates.length > 0) ? ' (choosing from its candidates where it lists them)' : '') + ', then retry.';
}

/** The { error, code, next } of a failed call. Codes come from where the error is thrown (ToolError);
 * the broker error is mapped here; any other error is FAILED, and its message says what went wrong. */
export function toolErrorPayload(error: unknown): ToolErrorPayload {
  if (error instanceof ToolError) return { error: error.message, code: error.code, next: error.next };
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof BrokerUnavailableError) {
    return { error: message, code: 'BROKER_UNAVAILABLE', next: 'Nothing was started. Read ' + brokerLogPath() + ' for the cause, fix it, then retry.' };
  }
  return { error: message, code: 'FAILED', next: 'Fix what the error names, then retry; list shows worker and job state.' };
}

function failure(error: unknown) {
  // An unresolved model or an unregistered agent is a question for the user, not a tool error.
  if (error instanceof NeedsInputError) {
    return text({ status: 'needs_input', instruction: needsInputInstruction(error.items), items: error.items });
  }
  return toolErrorResult(toolErrorPayload(error));
}

/** The one place an agent kind is read from tool input: "agy" is AGY's command name for antigravity. */
export function normalizeProvider(provider: ProviderName | 'agy'): ProviderName {
  return provider === 'agy' ? 'antigravity' : provider;
}
const providerInput = z.enum([...PROVIDERS, 'agy']).transform(normalizeProvider);

/** A tool's input schema without the "$schema" line: MCP reads JSON Schema 2020-12 when none is named,
 * and every host pays for the tool list in every conversation. Validation stays zod's. */
function listed<T extends z.ZodType>(schema: T, adjust?: (json: Record<string, any>) => void): T {
  const input = () => {
    const { $schema: _, ...json } = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' });
    adjust?.(json);
    return json;
  };
  return { '~standard': { ...schema['~standard'], jsonSchema: { input, output: input } } } as unknown as T;
}

const spawnFields = {
  provider: providerInput,
  account: z.string().max(32).optional(),
  prompt: z.string().min(1),
  access: z.enum(ACCESS_MODES).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  name: z.string().min(1).max(80).optional(),
  role: z.string().min(1).max(200).optional(),
  cwd: z.string().optional(),
  workspace: z.enum(WORKSPACE_MODES).optional(),
  team: z.string().min(1).max(80).optional(),
  turn_timeout_ms: z.number().int().min(1000).max(7_200_000).optional(),
  timeout_ms: z.number().int().min(1000).max(7_200_000).optional(),
};
const spawnHelp: Record<keyof typeof spawnFields, string> = {
  provider: 'Agent kind.',
  account: 'Account ID for a new worker. Default: configured profile for a host; inherit the parent account for the same provider.',
  prompt: 'The task.',
  access: 'Never above the parent\'s. Default: workspace-write; read-only under a read-only parent.',
  model: 'Default: the registered one.',
  effort: 'Default: the role\'s, else the registered one.',
  name: 'Unique among live workers; usable as agent_id. Default: none.',
  role: 'Role defaults match it exactly. Default: none.',
  cwd: 'Absolute. Default: your own folder.',
  workspace: 'Default: auto (a worktree if another writer is in the same repo).',
  team: 'Team id or name to join. Default: the parent\'s.',
  turn_timeout_ms: 'Per turn. Default: 1800000, or the parent\'s.',
  timeout_ms: 'Old name of turn_timeout_ms. Default: none.',
};
/** A host must name the worker's folder (manager/spawn.ts refuses a spawn without one), so its schema
 * lists cwd as required; a worker's children default to its own folder. zod still accepts either. */
const HOST_CWD = 'The absolute project folder the worker runs in.';
/** spawn documents each field; spawn_many items refer to it, which keeps the tool list small. */
const spawnItem = Object.fromEntries(
  Object.entries(spawnFields).map(([key, schema]) => [key, schema.describe(spawnHelp[key as keyof typeof spawnFields])]),
) as typeof spawnFields;

export function buildServer(manager: AgentManager): McpServer {
  manager.attachMcp();
  // A worker gets only messaging unless worker spawning is on (decision 2).
  const isWorker = Boolean(manager.isWorker);
  const fullTools = !isWorker || Boolean(manager.workerSpawn);
  // Claude plan mode allows only MCP tools marked read-only; --allowedTools does not open others.
  const readOnly = { annotations: { readOnlyHint: true } };
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const server = new McpServer(
    { name: 'agentmux', version },
    // A worker that may spawn is still a worker: its own result is its final answer.
    { instructions: isWorker ? WORKER_INSTRUCTIONS + (fullTools ? ' ' + INSTRUCTIONS : '') : INSTRUCTIONS },
  );
  // Arguments that fail the input schema never reach a handler: the SDK reports them through this
  // method, so they take the same shape as every other tool error.
  (server as unknown as { createToolError(message: string): unknown }).createToolError = (message: string) =>
    toolErrorResult({ error: message, code: 'INVALID_INPUT', next: 'Fix the arguments to match the tool schema, then retry.' });
  const push = new HostPush(server, manager);

  type Ctx = { mcpReq: { signal: AbortSignal; _meta?: { progressToken?: string | number } & CallMeta; envelope?: RequestEnvelope; notify: (n: never) => Promise<void> } };
  /** How the result of dispatched jobs reaches this host. Nothing blocks here: the reply is the same shape
   * in every continuation, and a host that must wait calls the wait tool. The wait command names the host
   * the jobs' receipts are addressed to (job.replyToId), so only that host marks them read. */
  async function dispatched(jobs: AgentJob[], ctx: Ctx, each = false) {
    const ids = jobs.map(j => j.id);
    const how: Continuation = await push.dispatched(ids, ctx.mcpReq._meta, ctx.mcpReq.envelope);
    const host = jobs.find(j => j.replyToId)?.replyToId;
    return { continuation: how,
      ...(how === 'background' ? { wait_command: waitCommand(ids, process.env, { any: each && ids.length > 1, host }) } : {}) };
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
    }).catch(error => { if (ctx.mcpReq.signal.aborted) return manager.wait(jobIds, 0, { markRead: false }); throw error; });
    return { jobs: result.jobs.map((job, index) => brief(job, result.progress[index])), ...(result.messages?.length ? { messages: result.messages.map(messageItem) } : {}) };
  }
  /** turn_timeout_ms, or its old name timeout_ms (0.6 hosts and skills still send it). */
  const options = ({ turn_timeout_ms, timeout_ms, ...input }: { turn_timeout_ms?: number; timeout_ms?: number } & Record<string, unknown>) => {
    if (turn_timeout_ms !== undefined && timeout_ms !== undefined) {
      throw new ToolError('INVALID_INPUT', 'Pass turn_timeout_ms or its old name timeout_ms, not both.', 'Retry with turn_timeout_ms only.');
    }
    return { ...input, timeoutMs: turn_timeout_ms ?? timeout_ms };
  };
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
  const describeAgent = (agent: AgentSession) => clean({ provider: agent.provider, account: agent.accountId, name: agent.name, model: agent.model, effort: agent.effort, team: agent.teamId, cwd: agent.cwd, worktree: agent.worktreePath });

  server.registerTool('message_send', {
    // On a worker the server itself keeps the worker inside its access ceiling.
    ...(isWorker ? readOnly : {}),
    description: 'Send a message to a worker, to "parent", or to a live named host session.',
    inputSchema: listed(z.object({
      to_agent_id: z.string().min(1).describe('Worker or host session id or name, or "parent".'),
      message: z.string().min(1).max(65_536).describe('The text.'),
      wake: z.boolean().optional().describe('Wake an idle worker or use a queued fallback. Default: on between hosts. A supervisor and its busy worker try live delivery. Worker reports to hosts follow the job route.'),
      immediate: z.boolean().optional().describe('With wake, steer a busy worker if supported. Default: true. Set false to queue a follow-up.'),
    })),
  }, async ({ to_agent_id, message: body, wake, immediate }, ctx) => {
    try {
      const sent = await manager.messageSend(to_agent_id, body, wake, immediate);
      // The wake job is dispatched like any other: the reply says how its result reaches this host.
      // A worker has no wait tool unless worker spawning is on, so it gets no continuation.
      const next = sent.wakeJob && !sent.wakeError && fullTools ? await dispatched([sent.wakeJob], ctx as never) : undefined;
      const delivery = sent.message.delivery?.via ?? (sent.wakeJob && !sent.wakeError ? 'queued' :
        sent.message.destination?.route === 'background' ? 'listening' :
        sent.message.destination?.route === 'queue' || sent.message.delivery?.claimedBy ? 'pending' : 'inbox');
      return text(clean({ id: sent.message.id, delivery, wake_job: sent.wakeJob?.id, wake_error: sent.wakeError, ...next }));
    } catch (error) { return failure(error); }
  });

  server.registerTool('inbox', {
    ...readOnly,
    description: 'Read unread mailbox messages and mark them read. Use wait for delegated work on Codex.',
    inputSchema: listed(z.object({
      wait_ms: z.number().int().min(0).max(60_000).default(0).describe('Long-poll up to this. Default: 0.'),
      include_read: z.boolean().default(false).describe('Also show read ones (newest 50). Default: false.'),
    })),
  }, async ({ wait_ms, include_read }, ctx) => {
    try {
      return text((await manager.inbox({ unreadOnly: !include_read, markRead: true, waitMs: wait_ms, signal: ctx.mcpReq.signal })).map(messageItem));
    } catch (error) { return failure(error); }
  });

  if (!fullTools) return server;

  server.registerTool('spawn', {
    description: 'Use when the user names Codex, Claude Code or AGY (Antigravity) as a worker, reviewer or subagent. Returns at once; continuation says how the result reaches you.',
    inputSchema: listed(z.object(spawnItem), (json) => {
      if (isWorker) return;
      json.required = [...json.required, 'cwd'];
      json.properties.cwd.description = HOST_CWD;
    }),
  }, async (input, ctx) => {
    try {
      const { agent, job } = await manager.spawn(options(input) as never);
      const head = describeAgent(agent);
      const next = await dispatched([job], ctx as never);
      return text({ ...brief(job), ...head, ...next });
    } catch (error) { return failure(error); }
  });

  server.registerTool('spawn_many', {
    description: 'Like spawn, for up to 16 workers in parallel. Use when the user names Codex, Claude Code or AGY (Antigravity) as workers.',
    inputSchema: listed(z.object({
      agents: z.array(z.object(spawnFields)).min(1).max(16).describe('Each takes the arguments of spawn.'),
      wake: z.enum(['all', 'each']).optional().describe('"background" continuation: wake once when all end, or as each ends. Default: all.'),
    }), (json) => {
      // spawn's schema is in the same list: an item is listed by what it requires, and zod still checks every argument.
      json.properties.agents.items = { type: 'object', required: isWorker ? ['provider', 'prompt'] : ['provider', 'cwd', 'prompt'] };
    }),
  }, async ({ agents, wake }, ctx) => {
    try {
      const results = await manager.spawnMany(agents.map(a => options(a) as never));
      const errors = results.flatMap(r => r.ok ? [] : [{ index: r.index, ...toolErrorPayload(r.cause ?? r.error) }]);
      const ok = results.flatMap(r => r.ok ? [r] : []);
      if (!ok.length) {
        // Nothing started: an error, not an empty success. One code and next step when every item failed alike.
        const same = errors.every(e => e.code === errors[0].code && e.next === errors[0].next);
        return toolErrorResult({
          error: 'No worker was started: ' + (errors.length === 1 ? errors[0].error : errors.length + ' items failed (see errors).'),
          code: same ? errors[0].code : 'FAILED',
          next: same ? errors[0].next : 'Fix what each item in errors names, then retry.',
          errors,
        });
      }
      const heads = new Map(ok.map(r => [r.job.id, describeAgent(r.agent)]));
      const extra = errors.length ? { errors } : {};
      const next = await dispatched(ok.map(r => r.job), ctx as never, wake === 'each');
      return text({ jobs: ok.map(r => ({ ...brief(r.job), ...heads.get(r.job.id) })), ...extra, ...next });
    } catch (error) { return failure(error); }
  });

  server.registerTool('send', {
    description: 'Send a follow-up to a worker (same native session). Returns at once, like spawn.',
    inputSchema: listed(z.object({ agent_id: z.string().min(1).describe('Worker id or name.'), prompt: z.string().min(1).describe('The follow-up.') })),
  }, async ({ agent_id, prompt }, ctx) => {
    try {
      const job = await manager.send(agent_id, prompt);
      return text({ ...brief(job), ...await dispatched([job], ctx as never) });
    } catch (error) { return failure(error); }
  });

  server.registerTool('wait', {
    ...readOnly,
    description: 'Block until the jobs end or timeout_ms passes (jobs keep running). On Codex this is the single receive path for delegated work. Marks the results it returns as read. Also returns early with messages workers sent you (messages; answer with message_send).',
    inputSchema: listed(z.object({
      job_ids: z.array(z.string().min(1)).min(1).max(32).describe('Job ids.'),
      timeout_ms: z.number().int().min(0).max(LONG_WAIT_MS).optional().describe('0 reads their state now. Default: 120000 on Codex 0.141+ (also the cap), else 45000 (cap 60000).'),
    })),
  }, async ({ job_ids, timeout_ms }, ctx) => {
    try {
      const long = push.allowsLongCalls((ctx as unknown as Ctx).mcpReq.envelope);
      const timeout = Math.min(timeout_ms ?? (long ? LONG_WAIT_MS : INLINE_WAIT_MS), long ? LONG_WAIT_MS : 60_000);
      return text(await settle(job_ids, timeout, ctx as never));
    } catch (error) { return failure(error); }
  });

  server.registerTool('list', {
    ...readOnly,
    description: 'List your workers and named host sessions. Check receiver for delivery readiness and alive for process presence.',
    inputSchema: listed(z.object({})),
  }, async () => {
    try {
      const sessions = await manager.listSessions();
      // A worker with a running job shows that job's last progress line and how long it has run.
      const running = sessions.flatMap(s => s.kind !== 'external' && s.status === 'running' && s.latestJobId ? [s.latestJobId] : []);
      const progress = new Map<string, JobProgress>();
      if (running.length) for (const p of await manager.jobProgress(running).catch(() => [] as JobProgress[])) progress.set(p.jobId, p);
      return text(sessions.map(s => {
        if (s.kind === 'external') return clean({ id: s.id, name: s.name, provider: s.provider, kind: 'host', alive: s.processPresent, receiver: s.receiver });
        const p = s.status === 'running' && s.latestJobId ? progress.get(s.latestJobId) : undefined;
        return clean({ id: s.id, name: s.name, provider: s.provider, model: s.model, status: s.status, job: s.latestJobId, parent: s.parentAgentId, team: s.teamId, cwd: s.worktreeCleanedAt ? s.baseCwd ?? s.cwd : s.cwd, worktree: s.worktreeCleanedAt ? undefined : s.worktreePath,
          progress: p ? progressLine(p) : undefined, elapsed_s: p ? Math.round(p.elapsedMs / 1000) : undefined });
      }));
    } catch (error) { return failure(error); }
  });

  server.registerTool('cancel', {
    description: 'Stop a turn; the worker stays.',
    inputSchema: listed(z.object({ job_id: z.string().min(1).describe('Job id, or worker id or name.') })),
  }, async ({ job_id }) => {
    try {
      const { job, ended } = await manager.cancel(job_id);
      return text({ ...brief(job), ...(ended ? {} : { note: 'Still ending after 10 s; list shows when it has.' }) });
    } catch (error) { return failure(error); }
  });

  server.registerTool('kill', {
    description: 'Stop a worker and those it started, for good.',
    inputSchema: listed(z.object({ agent_id: z.string().min(1).describe('Worker id or name.') })),
  }, async ({ agent_id }) => {
    try {
      const { agent, children, stillRunning } = await manager.kill(agent_id);
      return text(clean({ agent: agent.id, status: agent.status, children: children.length ? children : undefined,
        still_running: stillRunning.length ? stillRunning : undefined }));
    } catch (error) { return failure(error); }
  });

  server.registerTool('recover', {
    description: 'Continue a failed, blocked or canceled job: retry (never started), resume or handoff (new session).',
    inputSchema: listed(z.object({
      job_id: z.string().min(1).describe('Job id, or worker id or name.'),
      mode: z.enum(['retry', 'resume', 'handoff']).describe('How to recover.'),
      prompt: z.string().min(1).max(65536).optional().describe('The remaining work; required for resume. Default: the original task.'),
      provider: providerInput.optional().describe('Required for handoff. Default: none.'),
      model: z.string().min(1).optional().describe('handoff only. Default: the registered one.'),
      effects_checked: z.boolean().default(false).describe('Default: false.'),
    })),
  }, async ({ job_id, mode, prompt, provider, model, effects_checked }, ctx) => {
    try {
      const { job } = await manager.recover({ jobId: job_id, mode, prompt, provider, model, refreshAuth: true, effectsChecked: effects_checked });
      return text({ ...brief(job), recovery_of: job.recoveryOf, ...await dispatched([job], ctx as never) });
    } catch (error) { return failure(error); }
  });

  // A managed worker already has an identity: it can never register one, so it is not offered the tool.
  if (!isWorker) {
    server.registerTool('session_register', {
      description: 'Only when the user asks to talk with an independently opened host: give this session a name others can message. Taking the name of an exited session reattaches its mailbox.',
      inputSchema: listed(z.object({
        name: z.string().min(1).max(80).describe('The name others message.'),
        provider: providerInput.describe('This host\'s agent kind.'),
        session_id: z.string().min(1).optional().describe('Exited session to reattach. Default: the one with this name.'),
      })),
    }, async ({ name, provider, session_id }, ctx) => {
      try {
        const threadId = provider === 'codex' ? await push.registrationThread({ threadId: ctx.mcpReq._meta?.threadId }) : undefined;
        const host = await manager.registerSession({ name, provider, sessionId: session_id, threadId });
        const background = provider === 'claude' || provider === 'antigravity';
        return text({ id: host.id, name: host.name, receive: background && host.receiver !== 'listening' ? 'background' : host.receiver,
          ...(background && host.receiver !== 'listening' ? { wait_command: waitCommand(['inbox'], process.env, { host: host.id }),
            instruction: 'Start wait_command once in the background now (Claude Bash run_in_background, AGY async). It returns incoming messages. Restart it after each notification while collaboration is active.' } : {}) });
      }
      catch (error) { return failure(error); }
    });
  }

  server.registerTool('providers', {
    ...readOnly,
    description: 'Registered agents (defaults, models, effort levels), install, sign-in, cooldowns and quota. No model calls.',
    inputSchema: listed(z.object({
      refresh: z.boolean().optional().describe('Check again. Default: false.'),
      usage: z.boolean().optional().describe('Read quota. Default: false.'),
    })),
  }, async ({ refresh, usage }) => {
    try {
      return text((await manager.providers({ refresh, usage })).map(p => clean({
        provider: p.provider, registered: p.registered, enabled: p.enabled, available: p.available, availability: p.availability,
        auth: p.auth, version: p.version, transport: p.transport, default_model: p.defaultModel, default_effort: p.defaultEffort,
        models: p.models, effort_levels: p.effortLevels, model_effort_levels: p.modelEffortLevels,
        blocked_until: p.blocks[0]?.until, ...quotaView(p),
        error: p.error,
      })));
    } catch (error) { return failure(error); }
  });

  server.registerTool('workspace', {
    description: 'Manage a worker\'s isolated worktree: status, diff (summary; patch <=64 KiB or named files), apply (3-way merge; removes worktree and stops worker) or cleanup.',
    inputSchema: listed(z.object({
      action: z.enum(['status', 'diff', 'apply', 'cleanup']).describe('What to do.'),
      agent_id: z.string().min(1).describe('Worker id or name.'),
      force: z.boolean().default(false).describe('cleanup: drop unapplied changes. Default: false.'),
      files: z.array(z.string().min(1)).optional().describe('diff: patch only these. Default: all, if <=64 KiB.'),
      conflicts: z.enum(['abort', 'markers']).optional().describe('apply: on conflict, abort or write markers. Default: abort.'),
    })),
  }, async ({ action, agent_id, force, files, conflicts }) => {
    try {
      switch (action) {
        case 'status': return text(await manager.workspaceStatus(agent_id));
        case 'diff': return text(await manager.workspaceDiff(agent_id, files ? { files } : undefined));
        case 'apply': return text(await manager.workspaceApply(agent_id, conflicts ? { conflicts } : undefined));
        case 'cleanup': return text(await manager.workspaceCleanup(agent_id, force));
      }
    } catch (error) { return failure(error); }
  });

  return server;
}
