import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { doctorHosts, doctorProviders } from './doctor.js';
import { AgentManager } from './manager.js';
import { progressLine } from './progress.js';
import { ACCESS_MODES, DELEGATION_STATUSES, EVENT_TYPES, PROVIDERS, WORKSPACE_MODES } from './types.js';
import { NeedsInputError } from './model-policy.js';
import { CHANNEL_CAPABILITY, HostPush } from './host-push.js';

function text(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  };
}

function failure(error: unknown) {
  // An unresolved model is a question for the user, not a tool error.
  if (error instanceof NeedsInputError) {
    return text({
      status: 'needs_input',
      instruction: 'Nothing was started. Ask the user to choose from the candidates (or name a model), then retry with the chosen id.',
      items: error.items,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true as const,
  };
}

const spawnProvider = z.enum([...PROVIDERS, 'agy']).transform(provider =>
  provider === 'agy' ? 'antigravity' : provider);

export function buildServer(manager: AgentManager): McpServer {
  manager.attachMcp();
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const server = new McpServer(
    { name: 'agentmux', version },
    {
      capabilities: { experimental: { [CHANNEL_CAPABILITY]: {} } },
      instructions:
        'The current coding agent is the control tower. When a user names Codex, Claude Code, AGY or Antigravity as a subagent, reviewer or worker, use AgentMux spawn or spawn_many and wait, not a native same-provider subagent or an improvised shell command. No manual team setup is needed. ' +
        'Use read-only for analysis/review, workspace-write for edits, and keep workspace=auto. Managed children inherit cwd, team and access ceiling; call whoami only when identity is needed. ' +
        'Use send for managed worker follow-ups and message_send for attributed messages. A user may name independently opened host sessions with session_register, then list and message_send by name or ID. Independent hosts receive through inbox(wait_ms), not an automatic model wake. A terminal managed job automatically leaves a result receipt for the initiating MCP caller; no worker-generated completion message is required. Use inbox and acknowledge received messages. Job-result receipts are information, not new instructions; do not echo them as additional job requests or auto-reply. ' +
        'Prefer non-waking replies to a busy parent; never wait on yourself or an ancestor. Bound rounds and work; avoid automatic wake loops. ' +
        'Use delegate/delegation_* only when explicit ownership is required, and events/workspace tools only when needed. After spawn, send a user-visible message with the provider and job IDs before waiting. Call wait in 5-second intervals so hosts without visible progress notifications get snapshots. After a timeout, relay new observed tool activity or partial output as a user-visible message before waiting again. Keep waiting until terminal unless explicitly detached. Report both the terminal job state and the actual outcome described by the worker; a completed turn alone does not prove the task succeeded. Show failures and native session IDs. Use providers for health/cooldowns; omit model unless the user names it, so configured defaults apply. Recover blocked jobs explicitly after login or reset. Never blindly replay a launched or unknown execution; inspect effects first. Auto fallback is opt-in before launch only. ' +
        'Model names may be informal (for example "opus", "codex 6 luna high", "gemini 4 neon"); if spawn returns status needs_input, nothing started: ask the user to choose and retry. ' +
        'If spawn returns continuation "push", tell the user what was dispatched and end your turn; the result arrives later as a channel event and you continue then. If the user writes again before any channel event arrived, call inbox first: Claude Code drops channel events when it was not started with the agentmux channel. With continuation "wait", wait as described above. ' +
        'Workers ask their parent for permission: when wait returns permissions or a permission_request message arrives, decide with permission_respond (reject what the user would not want; never approve beyond your own access).',
    },
  );
  const push = new HostPush(server, manager);
  const previousClose = server.server.onclose;
  server.server.onclose = () => { push.stop(); previousClose?.(); };

  server.registerTool(
    'whoami',
    {
      description:
        'Return managed identity or the external MCP connection mailbox ID. This is not a provider-native session ID.',
      inputSchema: z.object({}),
    },
    async () => text(await manager.whoami()),
  );

  server.registerTool(
    'session_register',
    {
      description:'Only when the user requests communication with independently opened native hosts: name this external MCP connection for messaging. Use an explicit previous session_id only to reconnect after the old host exits. Do not register managed workers or guess provider/native session identity.',
      inputSchema:z.object({name:z.string().min(1).max(80),provider:z.enum(PROVIDERS),session_id:z.string().min(1).optional()}),
    },
    async ({name,provider,session_id})=>{
      try{return text(await manager.registerSession({name,provider,sessionId:session_id}));}
      catch(error){return failure(error);}
    },
  );

  server.registerTool(
    'spawn',
    {
      description:
        'Spawn a coding-agent session asynchronously. Managed children inherit the caller cwd, access and team by default. Specify read-only for reviews, and timeout_ms to bound execution (default 30 minutes).',
      inputSchema: z.object({
        provider: spawnProvider,
        fallbackPolicy: z.enum(['strict','suggest','auto']).optional(),
        fallbackProviders: z.array(z.enum(PROVIDERS)).max(3).optional(),
        prompt: z.string().min(1),
        cwd: z.string().optional(),
        name: z.string().min(1).max(80).optional(),
        role: z.string().min(1).max(200).optional(),
        model: z.string().min(1).optional(),
        effort: z.string().min(1).optional(),
        access: z.enum(ACCESS_MODES).optional(),
        timeout_ms: z.number().int().min(1000).max(7_200_000).optional(),
        workspace: z.enum(WORKSPACE_MODES).default('auto'),
        team_id: z.string().min(1).optional(),
        parent_agent_id: z.string().min(1).optional(),
      }),
    },
    async ({ team_id, parent_agent_id, timeout_ms, ...input }) => {
      try {
        const spawned = await manager.spawn({
          ...input,
          timeoutMs: timeout_ms,
          teamId: team_id,
          parentAgentId: parent_agent_id,
        });
        push.arm();
        return text({ ...spawned, continuation: push.continuation() });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'spawn_many',
    {
      description:
        'Spawn up to 16 coding-agent sessions. Sessions are started sequentially but their jobs run concurrently.',
      inputSchema: z.object({
        agents: z
          .array(
            z.object({
              provider: spawnProvider,
              fallbackPolicy: z.enum(['strict','suggest','auto']).optional(),
              fallbackProviders: z.array(z.enum(PROVIDERS)).max(3).optional(),
              prompt: z.string().min(1),
              cwd: z.string().optional(),
              name: z.string().min(1).max(80).optional(),
              role: z.string().min(1).max(200).optional(),
              model: z.string().min(1).optional(),
              effort: z.string().min(1).optional(),
              access: z.enum(ACCESS_MODES).optional(),
              timeout_ms: z.number().int().min(1000).max(7_200_000).optional(),
              workspace: z.enum(WORKSPACE_MODES).default('auto'),
              team_id: z.string().min(1).optional(),
              parent_agent_id: z.string().min(1).optional(),
            }),
          )
          .min(1)
          .max(16),
      }),
    },
    async ({ agents }) => {
      try {
        const results = await manager.spawnMany(
          agents.map(({ team_id, parent_agent_id, timeout_ms, ...input }) => ({
            ...input,
            timeoutMs: timeout_ms,
            teamId: team_id,
            parentAgentId: parent_agent_id,
          })),
        );
        push.arm();
        return text({ results, continuation: push.continuation() });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'send',
    {
      description:
        'Queue a follow-up on an existing provider-native session. Managed callers may control descendants; peers use message_send or delegate.',
      inputSchema: z.object({
        agent_id: z.string().min(1),
        prompt: z.string().min(1),
      }),
    },
    async ({ agent_id, prompt }) => {
      try {
        return text(await manager.send(agent_id, prompt));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'recover',
    {
      description:'Explicitly recover an interrupted job. retry is only for confirmed pre-launch failures; resume requires a remaining-work prompt; handoff starts a new native session in the same authorized workspace. Unknown execution requires external confirmation. Never blindly replay or change providers.',
      inputSchema:z.object({
        job_id:z.string().min(1),
        mode:z.enum(['retry','resume','handoff']),
        prompt:z.string().min(1).max(65536).optional(),
        provider:z.enum(PROVIDERS).optional(),
        model:z.string().min(1).optional(),
        refresh_auth:z.boolean().default(true),
        effects_checked:z.boolean().default(false),
      }),
    },
    async ({job_id,mode,prompt,provider,model,refresh_auth,effects_checked})=>{
      try{return text(await manager.recover({jobId:job_id,mode,prompt,provider,model,refreshAuth:refresh_auth,effectsChecked:effects_checked}));}
      catch(error){return failure(error);}
    },
  );

  server.registerTool(
    'message_send',
    {
      description:
        'Persist an attributed message to a managed agent ID or registered external session name/ID. wake=true queues only managed workers, never starts a turn in an independent native host. Receipt requires inbox acknowledgement.',
      inputSchema: z.object({
        to_agent_id: z.string().min(1),
        message: z.string().min(1).max(65_536),
        wake: z.boolean().default(false),
      }),
    },
    async ({ to_agent_id, message, wake }) => {
      try {
        return text(await manager.messageSend(to_agent_id, message, wake));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'inbox',
    {
      description:
        'Read the current MCP caller mailbox. wait_ms long-polls for messages (up to 60 seconds, no model calls); mark_read acknowledges returned messages. External hosts must be separately connected to receive in their own mailbox.',
      inputSchema: z.object({
        agent_id: z.string().min(1).optional(),
        unread_only: z.boolean().default(true),
        mark_read: z.boolean().default(false),
        wait_ms:z.number().int().min(0).max(60_000).default(0),
      }),
    },
    async ({ agent_id, unread_only, mark_read,wait_ms },ctx) => {
      try {
        return text(
          await manager.inbox({
            agentId: agent_id,
            unreadOnly: unread_only,
            markRead: mark_read,
            waitMs:wait_ms,signal:ctx.mcpReq.signal,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'message_ack',
    {
      description: 'Mark one or more inbox messages as read.',
      inputSchema: z.object({
        message_ids: z.array(z.string().min(1)).min(1).max(100),
      }),
    },
    async ({ message_ids }) => {
      try {
        return text(await manager.acknowledgeMessages(message_ids));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'delegate',
    {
      description:
        'Create a tracked delegation to an accessible agent. The task is persisted atomically with a message; wake=true queues a tracked turn. Read receipts require acknowledgement.',
      inputSchema: z.object({
        to_agent_id: z.string().min(1),
        task: z.string().min(1).max(65_536),
        wake: z.boolean().default(true),
      }),
    },
    async ({ to_agent_id, task, wake }) => {
      try {
        return text(await manager.delegate(to_agent_id, task, wake));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'delegation_list',
    {
      description:
        'List tracked delegations visible to the caller, optionally filtered by team, agent, or status.',
      inputSchema: z.object({
        team_id: z.string().min(1).optional(),
        agent_id: z.string().min(1).optional(),
        status: z.enum(DELEGATION_STATUSES).optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
    },
    async ({ team_id, agent_id, status, limit }) => {
      try {
        return text(
          await manager.delegations({
            teamId: team_id,
            agentId: agent_id,
            status,
            limit,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'delegation_accept',
    {
      description:
        'Accept a pending delegation. Managed agents may accept only delegations assigned to themselves.',
      inputSchema: z.object({ delegation_id: z.string().min(1) }),
    },
    async ({ delegation_id }) => {
      try {
        return text(await manager.acceptDelegation(delegation_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'delegation_complete',
    {
      description:
        'Mark a delegation complete with an optional concise result summary.',
      inputSchema: z.object({
        delegation_id: z.string().min(1),
        summary: z.string().max(16_384).optional(),
      }),
    },
    async ({ delegation_id, summary }) => {
      try {
        return text(await manager.completeDelegation(delegation_id, summary));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'delegation_cancel',
    {
      description:
        'Cancel a non-terminal delegation. Managed callers may cancel delegations they sent or received.',
      inputSchema: z.object({ delegation_id: z.string().min(1) }),
    },
    async ({ delegation_id }) => {
      try {
        return text(await manager.cancelDelegation(delegation_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'events',
    {
      description:
        'Read the durable orchestration event stream after a sequence number. Managed agents are restricted to their team.',
      inputSchema: z.object({
        after_seq: z.number().int().min(0).default(0),
        team_id: z.string().min(1).optional(),
        agent_id: z.string().min(1).optional(),
        types: z.array(z.enum(EVENT_TYPES)).min(1).max(EVENT_TYPES.length).optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
    },
    async ({ after_seq, team_id, agent_id, types, limit }) => {
      try {
        return text(
          await manager.events({
            afterSeq: after_seq,
            teamId: team_id,
            agentId: agent_id,
            types,
            limit,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'events_wait',
    {
      description:
        'Long-poll the durable orchestration event stream until matching events arrive or the timeout expires.',
      inputSchema: z.object({
        after_seq: z.number().int().min(0).default(0),
        team_id: z.string().min(1).optional(),
        agent_id: z.string().min(1).optional(),
        types: z.array(z.enum(EVENT_TYPES)).min(1).max(EVENT_TYPES.length).optional(),
        limit: z.number().int().min(1).max(500).default(100),
        timeout_ms: z.number().int().min(0).max(60_000).default(30_000),
      }),
    },
    async ({ after_seq, team_id, agent_id, types, limit, timeout_ms }) => {
      try {
        return text(
          await manager.waitEvents(
            {
              afterSeq: after_seq,
              teamId: team_id,
              agentId: agent_id,
              types,
              limit,
            },
            timeout_ms,
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'wait',
    {
      description:
        'Wait for terminal jobs or return a current progress snapshot after 5 seconds by default (30 seconds with an MCP progress token). To show updates in the conversation, pass timeout_ms: 5000 and relay new observed activity or partial output after each timed-out wait. Keep waiting until terminal. A timeout does not cancel the jobs.',
      inputSchema: z.object({
        job_ids: z.array(z.string().min(1)).min(1).max(32),
        timeout_ms: z.number().int().min(0).max(60_000).optional(),
      }),
    },
    async ({ job_ids, timeout_ms },ctx) => {
      try {
        const token=ctx.mcpReq._meta?.progressToken;
        let sequence=0;
        return text(await manager.wait(job_ids,timeout_ms ?? (token === undefined ? 5_000 : 30_000),{
          signal:ctx.mcpReq.signal,
          ...(token===undefined?{}:{onProgress:async jobs=>{
            await ctx.mcpReq.notify({method:'notifications/progress',params:{
              progressToken:token,progress:++sequence,message:jobs.map(progressLine).join('\n').slice(0,4096),
            }});
          }}),
        }));
      } catch(error){return failure(error);}
    },
  );

  server.registerTool(
    'status',
    {
      description: 'Get one accessible agent and its latest job.',
      inputSchema: z.object({ agent_id: z.string().min(1) }),
    },
    async ({ agent_id }) => {
      try {
        return text(await manager.status(agent_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'result',
    {
      description: 'Get an accessible job result by job ID.',
      inputSchema: z.object({ job_id: z.string().min(1) }),
    },
    async ({ job_id }) => {
      try {
        return text(await manager.result(job_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list',
    {
      description:
        'List managed workers and registered external host mailboxes (kind=external), with names/IDs. Managed workers see their team and their own external supervisor mailbox.',
      inputSchema: z.object({}),
    },
    async () => text(await manager.listSessions()),
  );

  server.registerTool(
    'kill',
    {
      description:
        'Request cancellation of running work, cancel queued work and stop a session. Managed callers may stop only themselves or their descendants.',
      inputSchema: z.object({ agent_id: z.string().min(1) }),
    },
    async ({ agent_id }) => {
      try {
        return text(await manager.kill(agent_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'team_create',
    {
      description:
        'Create a top-level logical team. This tool is available to external control-tower hosts.',
      inputSchema: z.object({
        name: z.string().min(1).max(80).optional(),
        supervisor_agent_id: z.string().min(1).optional(),
      }),
    },
    async ({ name, supervisor_agent_id }) => {
      try {
        return text(
          await manager.createTeam({
            name,
            supervisorAgentId: supervisor_agent_id,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'team_status',
    {
      description:
        'Get a team and its members. Managed agents are limited to their own team.',
      inputSchema: z.object({ team_id: z.string().min(1) }),
    },
    async ({ team_id }) => {
      try {
        return text(await manager.teamStatus(team_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'team_list',
    {
      description:
        'List visible teams. Managed agents see their own team; external supervisors see all teams.',
      inputSchema: z.object({}),
    },
    async () => text(await manager.teams()),
  );

  server.registerTool(
    'workspace_status',
    {
      description:
        'Inspect an isolated agent worktree without modifying it.',
      inputSchema: z.object({ agent_id: z.string().min(1) }),
    },
    async ({ agent_id }) => {
      try {
        return text(await manager.workspaceStatus(agent_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'workspace_diff',
    {
      description:
        'Build a complete base-relative patch for an isolated worktree, including staged, unstaged, committed, deleted, and untracked files.',
      inputSchema: z.object({ agent_id: z.string().min(1) }),
    },
    async ({ agent_id }) => {
      try {
        return text(await manager.workspaceDiff(agent_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'workspace_apply',
    {
      description:
        'Apply an isolated worktree patch to a clean base repository after git apply --check. External control towers only.',
      inputSchema: z.object({ agent_id: z.string().min(1) }),
    },
    async ({ agent_id }) => {
      try {
        return text(await manager.workspaceApply(agent_id));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'workspace_cleanup',
    {
      description:
        'Remove a stopped agent isolated worktree. Dirty worktrees require force=true. External control towers only.',
      inputSchema: z.object({
        agent_id: z.string().min(1),
        force: z.boolean().default(false),
      }),
    },
    async ({ agent_id, force }) => {
      try {
        return text(await manager.workspaceCleanup(agent_id, force));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'runtime_status',
    {
      description:
        'Report whether provider jobs are owned by the detached broker or the current MCP process.',
      inputSchema: z.object({}),
    },
    async () => text(await manager.runtimeStatus()),
  );

  server.registerTool(
    'providers',
    {
      description: 'Inspect actual native provider availability, auth, cooldown and advertised capabilities. No inference requests.',
      inputSchema: z.object({refresh:z.boolean().optional(),details:z.boolean().optional(),usage:z.boolean().optional()}),
    },
    async options => { try { return text(await manager.providers(options)); } catch(error) { return failure(error); } },
  );

  server.registerTool(
    'models',
    {
      description:
        'Inspect native model catalogs and configured worker defaults. Only on explicit user request, set default_model to a native ID or null to clear; existing sessions retain their model. Never silently switch models after failure.',
      inputSchema: z.object({
        provider: z.enum(PROVIDERS),
        query: z.string().min(1).optional(),
        default_model:z.string().min(1).max(160).nullable().optional(),
      }),
    },
    async ({ provider, query,default_model }) => {
      try {
        if(default_model!==undefined)await manager.setModelDefault(provider,default_model);
        return text(await manager.models(provider, query));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'doctor',
    {
      description:
        'Check provider install/auth health and whether agentmux is configured in installed MCP hosts.',
      inputSchema: z.object({usage:z.boolean().optional()}),
    },
    async ({usage}) => {
      try {
        const hostProviders=await doctorProviders();
        const providers=await manager.providers({refresh:true,details:true,usage});
        return text({providers,hosts:await doctorHosts(hostProviders),hostProviders,pathDifferences:providers.filter(p=>hostProviders.find(h=>h.provider===p.provider)?.executable!==p.executable).map(p=>p.provider)});
      }catch(error){return failure(error);}
    },
  );

  server.registerTool(
    'permission_list',
    {
      description: 'List worker permission requests waiting for your decision (a worker you started asked to run a tool). Answer with permission_respond.',
      inputSchema: z.object({ include_resolved: z.boolean().default(false) }),
    },
    async ({ include_resolved }) => {
      try { return text(await manager.permissionList(include_resolved)); } catch (error) { return failure(error); }
    },
  );

  server.registerTool(
    'permission_respond',
    {
      description: 'Answer a worker permission request with one of its option IDs (allow_once, reject_once, ...). Only the parent of the worker or the external control tower may answer; you cannot approve beyond your own access. Unanswered requests are rejected automatically after 10 minutes.',
      inputSchema: z.object({ request_id: z.string().min(1), option_id: z.string().min(1) }),
    },
    async ({ request_id, option_id }) => {
      try { return text(await manager.permissionRespond(request_id, option_id)); } catch (error) { return failure(error); }
    },
  );

  return server;
}
