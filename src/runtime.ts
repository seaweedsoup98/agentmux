import { ProcessRunner } from './process.js';
import { getProvider } from './providers.js';
import { appendEvent } from './events.js';
import { StateStore } from './state.js';
import { isPendingJob } from './types.js';
import { classifyFailure, isBlockedFailure, makeFailure, mergeCheckpoint, observeProviderLine, redactDiagnostic, recoveryPrompt } from './compatibility.js';
import { activeBlock, blockAsPreflight, clearAuthBlock, ProviderRegistry, rememberFailure, rememberUsage, type ProviderHealthOptions } from './provider-health.js';
import { invalidateModelCatalog, inspectProviderModels, resolveProviderModel } from './models.js';
import { setTimeout as delay } from 'node:timers/promises';
import { acpWorkerMcpServers, claudeWorkerMcpConfig, workerMcpMode, type WorkerMcpConfig } from './worker-mcp.js';
import { profileKey } from './discovery.js';
import { loginHint } from './doctor.js';
import { readCodexUsage, readAgyUsage, type UsageProbe } from './usage.js';
import type { RuntimeProviderHealth } from './provider-health.js';
import { AcpSessionPool } from './acp/pool.js';
import { CODEX_APP_SERVER_ARGS, CodexAppServerPool } from './codex/app-server.js';
import { ACP_PACKAGES, acpCommand, acpLaunchArgs, loadRegistry, registryPath } from './agents.js';
import { discoverCommand } from './discovery.js';
import { accessFor, allowOnceDecision, ceilingPolicy, createPermission, outsideWorkspace, rejectDecision, settlePermission } from './permissions.js';
import type { NormalizedUpdate, PermissionDecision, PermissionRequest, TurnTransport } from './transport.js';
import type {
  AgentSession,
  AgentJob,
  AgentmuxState,
  JobCheckpoint,
  ProviderFailure,
  ProviderName,
  ProviderOutput,
  ExecutionOwner,
  ExecutionRequest,
  RunRequest,
} from './types.js';

export class JobRuntime {
  private scanning = false;
  private closing = false;
  private scanTimer?: ReturnType<typeof setInterval>;
  private readonly scheduled = new Set<string>();
  private readonly registry = new ProviderRegistry();
  private readonly usageProbes = new Map<ProviderName,Promise<UsageProbe>>();

  constructor(
    private readonly store: StateStore,
    readonly owner: ExecutionOwner,
    private readonly runner = new ProcessRunner(),
    private readonly transports: Partial<Record<'acp' | 'app-server', TurnTransport>> = defaultTransports(),
  ) {}

  async providers(options: ProviderHealthOptions = {}): Promise<RuntimeProviderHealth[]> {
    const health=await this.registry.all(await this.store.load(), options);
    if(!options.usage)return health;
    return Promise.all(health.map(async item=>{
      if(item.provider==='claude'||!item.executable||!item.installed||item.auth==='required')return item;
      if(!options.refresh&&item.usage&&Date.now()-Date.parse(item.usage.observedAt)<60_000)return item;
      let probe=this.usageProbes.get(item.provider);
      if(!probe){
        probe=item.provider==='codex'?readCodexUsage(item.executable):readAgyUsage(item.executable);
        this.usageProbes.set(item.provider,probe);
      }
      try {
        const result=await probe;
        if(result.snapshot){
          const snapshot=result.snapshot;
          await this.store.transaction(state=>rememberUsage(state,snapshot));
          return {...item,usage:snapshot,usageFreshness:'observed' as const};
        }
        return {...item,usageNote:result.note,usageFreshness:item.usage?'stale' as const:'unknown' as const};
      }catch{
        return {...item,usageNote:'Native quota probe failed',usageFreshness:item.usage?'stale' as const:'unknown' as const};
      }finally{
        if(this.usageProbes.get(item.provider)===probe)this.usageProbes.delete(item.provider);
      }
    }));
  }

  async models(provider: ProviderName, query?: string) {
    const health = await this.registry.inspect(provider);
    if (!health.executable) throw new Error('Provider executable is unavailable: ' + provider);
    return {...await inspectProviderModels(provider, query, health.executable),configuredDefault:(await this.store.load()).providerDefaults?.[provider]};
  }

  activeCount(): number {
    const native = Object.values(this.transports).reduce((n, t) => n + (t?.activeCount() ?? 0), 0);
    return Math.max(this.runner.activeCount() + native, this.scheduled.size);
  }

  cancel(jobId: string): boolean {
    if (this.runner.cancel(jobId)) return true;
    return Object.values(this.transports).some((t) => t?.cancel(jobId));
  }

  startScheduler(): void {
    if (this.scanTimer || this.closing) return;
    this.scanTimer = setInterval(() => { void this.scan(); }, 500);
    this.scanTimer.unref();
    void this.scan();
  }

  /** Submission acknowledges a job already stored by the manager, not provider receipt. */
  async submit(request: ExecutionRequest): Promise<void> {
    if(this.closing)throw new Error('Broker is stopping; the persisted job will be reconciled on restart');
    const job = (await this.store.load()).jobs[request.jobId];
    if (!job || job.agentId !== request.agentId) throw new Error('Job must be persisted before submission');
    if (job.request && (job.request.prompt !== request.prompt || job.request.firstRun !== request.firstRun)) {
      throw new Error('Execution request does not match persisted job');
    }
    // Legacy jobs from pre-queue clients remain executable.
    if (!job.request && job.status === 'running' && !job.startedAt) {
      void this.execute(request);
      return;
    }
    this.startScheduler();
    void this.scan();
  }

  private ownsQueued(job: { ownerMode?: ExecutionOwner['mode']; ownerInstanceId?: string }): boolean {
    return this.owner.mode === 'broker' ? job.ownerMode === 'broker' : job.ownerInstanceId === this.owner.instanceId;
  }

  private async scan(): Promise<void> {
    if (this.closing || this.scanning) return;
    this.scanning = true;
    try {
      const state = await this.store.load();
      if(this.closing)return;
      for (const job of Object.values(state.jobs)) {
        if (job.status === 'running' && job.ownerInstanceId === this.owner.instanceId &&
            (job.cancelRequestedAt || state.agents[job.agentId]?.status === 'stopped')) this.cancel(job.id);
      }
      for (const agent of Object.values(state.agents)) {
        if (agent.status === 'stopped' && agent.transport && agent.transport !== 'cli') void this.transports[agent.transport]?.closeAgent(agent.id);
      }
      const seen = new Set<string>();
      // Insertion order is preserved by the JSON store and transactions.
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'queued' || seen.has(job.agentId)) continue;
        seen.add(job.agentId);
        const agent = state.agents[job.agentId];
        if (!agent || agent.status === 'stopped' || agent.recoveryRequired || agent.blockedByJobId || !job.request ||
            !this.ownsQueued(job) || this.scheduled.has(job.id) ||
            (agent.activeJobId && agent.activeJobId !== job.id)) continue;
        this.scheduled.add(job.id);
        const request = { agentId: job.agentId, jobId: job.id, ...job.request };
        void this.execute(request).finally(() => {
          this.scheduled.delete(job.id);
          void this.scan();
        }).catch(() => undefined);
      }
    } catch {
      // A transient state read must not kill the scheduler.
    } finally {
      this.scanning = false;
    }
  }

  async execute(request: ExecutionRequest): Promise<void> {
    const { agentId, jobId, prompt, firstRun } = request;
    let cancelMonitor: ReturnType<typeof setInterval> | undefined;
    let failureProvider: AgentSession['provider'] | undefined;
    let checkpoint: JobCheckpoint = { launchAttempted: false, updatedAt: new Date().toISOString() };

    try {
      let prepared = await this.store.transaction((state) => {
        const agent = state.agents[agentId];
        const job = state.jobs[jobId];
        if (!agent || !job || agent.status === 'stopped' || agent.recoveryRequired || agent.blockedByJobId || !isPendingJob(job) || job.startedAt || this.closing) return undefined;
        if (job.agentId !== agent.id || (agent.activeJobId && agent.activeJobId !== job.id)) return undefined;
        if (job.status === 'queued') {
          if (!job.request || !this.ownsQueued(job)) return undefined;
          const head = Object.values(state.jobs).find((other) => other.agentId === agentId && other.status === 'queued');
          if (head?.id !== job.id) return undefined;
          if (!firstRun && !agent.nativeSessionId) {
            finishFailedJob(state,agent,job,makeFailure('SESSION_NOT_FOUND','preflight','runtime','Previous turn did not produce a resumable session'),prompt,checkpoint);
            return undefined;
          }
          // A turn queued to ask for a permission decision is not run once the request was decided or expired.
          const asked = job.messageId ? state.messages[job.messageId] : undefined;
          const request = state.permissions?.[asked?.permissionId ?? ''];
          if (asked?.kind === 'permission_request' && (request?.status !== 'pending' || Date.parse(request.expiresAt) <= Date.now())) {
            const now = new Date().toISOString();
            job.status = 'canceled'; job.finishedAt = now; job.request = undefined; job.error = 'Permission request was already settled';
            if (agent.activeJobId === job.id) agent.activeJobId = undefined;
            if (!agent.activeJobId) agent.status = 'idle';
            agent.updatedAt = now;
            appendEvent(state, { type: 'job.canceled', createdAt: now, teamId: agent.teamId, agentId: agent.id, jobId: job.id, detail: { reason: job.error } });
            return undefined;
          }
        }
        job.status = 'running';
        agent.activeJobId = jobId;
        agent.status = 'running';
        agent.updatedAt = new Date().toISOString();
        job.error = undefined;
        job.ownerPid = this.owner.pid;
        job.ownerInstanceId = this.owner.instanceId;
        job.ownerMode = this.owner.mode;
        job.startedAt = new Date().toISOString();
        job.provider = agent.provider;
        job.activity={label:'checking provider',at:job.startedAt};
        job.checkpoint = { ...checkpoint, ...(agent.nativeSessionId ? { nativeSessionId: agent.nativeSessionId } : {}) };
        appendEvent(state, {
          type: 'job.started',
          createdAt: job.startedAt,
          teamId: agent.teamId,
          agentId: agent.id,
          jobId: job.id,
        });
        return structuredClone(agent);
      });
      if (!prepared) return;
      failureProvider = prepared.provider;

      // Normal broker operation uses one shared scanner, not one JSON poll per worker.
      // Direct runtime calls still need a cancellation monitor.
      let checking = false;
      if (!this.scanTimer) cancelMonitor = setInterval(() => {
        if (checking) return;
        checking = true;
        void this.store
          .load()
          .then((state) => {
            const job = state.jobs[jobId];
            const agent = state.agents[agentId];
            if (job?.cancelRequestedAt || job?.status === 'canceled' || agent?.status === 'stopped') {
              this.cancel(jobId);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            checking = false;
          });
      }, 250);
      cancelMonitor?.unref();

      const initial = (await this.readBeforeLaunch()).jobs[jobId];
      if (!initial || initial.status !== 'running') return;
      let probe = await this.preflight(prepared, Boolean(initial?.refreshAuth), jobId);
      const attempts: NonNullable<AgentJob['preflightAttempts']> = [{ provider: prepared.provider, code: probe.failure?.code }];

      // Automatic fallback is intentionally restricted to a never-launched
      // first turn, an explicit allowlist, and a confirmed subscription login.
      if (probe.failure && firstRun && !initial.recoveryOf && !prepared.nativeSessionId &&
          prepared.fallbackPolicy === 'auto' && !prepared.model && !prepared.effort) {
        for (const candidate of [...new Set(prepared.fallbackProviders ?? [])]) {
          if (candidate === prepared.provider) continue;
          const alternate = { ...prepared, provider: candidate };
          const other = await this.preflight(alternate,false,jobId);
          attempts.push({ provider: candidate, code: other.failure?.code });
          if (!other.failure && other.authMethod === 'subscription' && automaticSubscriptionSafe(candidate)) {
            const oldProvider = prepared.provider;
            prepared = alternate;
            probe = other;
            failureProvider = candidate;
            await this.store.transaction(state => {
              const agent = state.agents[agentId], job = state.jobs[jobId];
              if (job?.status !== 'running' || agent?.activeJobId !== jobId || job.cancelRequestedAt || agent.status === 'stopped') return;
              agent.requestedProvider ??= oldProvider;
              agent.provider = candidate;
              job.provider = candidate;
              appendEvent(state,{ type:'provider.fallback',createdAt:new Date().toISOString(),teamId:agent.teamId,agentId,jobId,detail:{from:oldProvider,to:candidate,phase:'preflight'} });
            });
            break;
          }
        }
      }
      await this.store.transaction(state => {
        const job = state.jobs[jobId];
        if (job?.status === 'running') job.preflightAttempts = attempts;
      });
      if (probe.failure) {
        await this.recordFailure(agentId,jobId,probe.failure,prompt,checkpoint);
        return;
      }
      const selected = prepared;
      const provider = getProvider(selected.provider);
      checkpoint = { ...checkpoint, ...(selected.nativeSessionId ? {nativeSessionId:selected.nativeSessionId} : {}) };
      // Only the headless CLI takes the MCP config; native transports start their own servers.
      const workerMcp: WorkerMcpConfig = selected.provider === 'claude' && (!selected.transport || selected.transport === 'cli')
        ? await claudeWorkerMcpConfig(this.store.path) : {};
      const mcpConfig = workerMcp.path;
      const runRequest: RunRequest = {
        prompt, cwd: selected.cwd, model: probe.model, effort: selected.effort, access: selected.access,
        ...(mcpConfig ? { mcpConfig } : {}),
      };
      const command = firstRun ? provider.start(runRequest) : provider.resume(runRequest,selected.nativeSessionId as string);
      command.command = probe.executable!;
      command.env = agentEnvironment(selected);
      command.env.AGENTMUX_STATE_PATH = this.store.path;

      // Persist a launch barrier before starting the provider. A crash after
      // this barrier is ambiguous and must never trigger an automatic replay.
      const canLaunch = await this.store.transaction(state => {
        const agent = state.agents[agentId], job = state.jobs[jobId];
        if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId ||
            agent.activeJobId !== jobId || job.cancelRequestedAt || agent.status === 'stopped' || this.closing) return false;
        const block = activeBlock(state,selected.provider,probe.model);
        const permittedAuthRecovery = initial?.refreshAuth && block && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(block.failure.code);
        if (block && !permittedAuthRecovery) {
          finishFailedJob(state,agent,job,blockAsPreflight(block),prompt,checkpoint);
          return false;
        }
        checkpoint = { ...checkpoint, launchAttempted:true, updatedAt:new Date().toISOString() };
        job.checkpoint = checkpoint;
        job.activity={label:'launching native provider',at:checkpoint.updatedAt};
        if (workerMcp.warning) job.warnings = [...(job.warnings ?? []), workerMcp.warning].slice(-8);
        if (job.messageId) {
          const message = state.messages[job.messageId];
          if (message) {
            message.wokenAt = checkpoint.updatedAt;
            appendEvent(state, { type: 'message.woken', createdAt: checkpoint.updatedAt, teamId: agent.teamId, agentId, actorAgentId: message.fromAgentId, jobId, messageId: message.id });
          }
        }
        agent.model = probe.model;
        agent.executionProfile = profileKey(agent.provider);
        job.executionProfile = agent.executionProfile;
        return true;
      });
      if (!canLaunch) {
        await this.recordFailure(agentId,jobId,makeFailure('PROVIDER_FAILED','preflight','runtime','Execution canceled or blocked before launch'),prompt,checkpoint);
        return;
      }
      if (selected.transport && selected.transport !== 'cli') {
        await this.executeNative(selected, request, probe.executable!, checkpoint);
        return;
      }

      const recentProgress = new Map<string, number>();
      let lastCheckpointWrite = 0;
      let sessionMismatch = false;
      const processResult = await this.runner.run(jobId,command,async line => {
        const observed = observeProviderLine(selected.provider,line);
        const previous = checkpoint;
        checkpoint = mergeCheckpoint(checkpoint,observed);
        if (!firstRun && observed.sessionId && selected.nativeSessionId && observed.sessionId !== selected.nativeSessionId) {
          sessionMismatch = true;
          this.runner.cancel(jobId);
        }
        const nowMs = Date.now();
        const checkpointChanged = previous.nativeSessionId !== checkpoint.nativeSessionId ||
          previous.toolActivity !== checkpoint.toolActivity ||
          (observed.response !== undefined && nowMs - lastCheckpointWrite >= 750);
        const updates = (provider.parseProgressLine?.(line) ?? []).filter(update => {
          const k = JSON.stringify([update.kind,update.label,update.state,update.detail]);
          if (nowMs - (recentProgress.get(k) ?? 0) < 1000) return false;
          recentProgress.set(k,nowMs);
          return true;
        });
        if (!checkpointChanged && !observed.usage && updates.length === 0) return;
        await this.store.transaction(state => {
          const liveAgent = state.agents[agentId], liveJob = state.jobs[jobId];
          if (!liveAgent || !liveJob || liveJob.status !== 'running' || liveJob.ownerInstanceId !== this.owner.instanceId) return;
          liveJob.checkpoint = checkpoint;
          const last=updates.at(-1);
          if(last){liveJob.activity={label:redactDiagnostic(last.label??last.kind,120),state:last.state?redactDiagnostic(last.state,80):last.kind,at:new Date().toISOString()};}
          else if(observed.response!==undefined){liveJob.activity={label:'assistant output',at:new Date().toISOString()};}
          else if(observed.sessionId){liveJob.activity={label:'native session connected',at:new Date().toISOString()};}
          if (checkpoint.nativeSessionId && !sessionMismatch) {
            liveJob.nativeSessionId = checkpoint.nativeSessionId;
            liveAgent.nativeSessionId = checkpoint.nativeSessionId;
          }
          lastCheckpointWrite = nowMs;
          if (observed.usage) rememberUsage(state,observed.usage);
          for (const update of updates) {
            appendEvent(state,{
              type:update.kind === 'tool_started' ? 'provider.tool_started' : update.kind === 'tool_completed' ? 'provider.tool_completed' : 'provider.progress',
              createdAt:new Date().toISOString(),teamId:liveAgent.teamId,agentId,jobId,
              detail:{provider:selected.provider,...(update.label?{label:update.label}:{}),...(update.state?{state:update.state}:{}),...(update.detail??{})},
            });
          }
        });
      },selected.timeoutMs);
      const parsed = provider.parse(processResult.stdout);
      if (!firstRun && parsed.nativeSessionId && selected.nativeSessionId && parsed.nativeSessionId !== selected.nativeSessionId) sessionMismatch = true;
      if (parsed.nativeSessionId) checkpoint = { ...checkpoint, nativeSessionId:parsed.nativeSessionId };
      const ok = !sessionMismatch && !processResult.timedOut && !processResult.failure && processResult.exitCode === 0 && parsed.success &&
        (!firstRun || Boolean(checkpoint.nativeSessionId));
      const failure = ok ? undefined : sessionMismatch
        ? makeFailure('PROTOCOL_MISMATCH','execution','runtime','Provider returned a different native session ID during resume')
        : classifyFailure({ provider:selected.provider, stdout:processResult.stdout, stderr:processResult.stderr,
            parsedError:parsed.error ?? (processResult.exitCode === 0 ? 'Provider exited without a successful terminal result or native session ID' : undefined),
            processFailure:processResult.failure, timedOut:processResult.timedOut,exitCode:processResult.exitCode });
      if (failure) this.invalidateAfterFailure(selected.provider,failure);
      await this.store.transaction(state => {
        const agent = state.agents[agentId], job = state.jobs[jobId];
        if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId || agent.activeJobId !== jobId) return;
        const canceled = Boolean(job.cancelRequestedAt || agent.status === 'stopped');
        job.exitCode = processResult.exitCode;
        job.response = failure ? (checkpoint.partialResponse ?? (selected.provider==='antigravity' && parsed.response ? redactDiagnostic(parsed.response,8192) : undefined)) : parsed.response ?? checkpoint.partialResponse;
        job.stderr = processResult.stderr.trim() ? redactDiagnostic(processResult.stderr,8192) : undefined;
        if (!sessionMismatch && checkpoint.nativeSessionId) {
          job.nativeSessionId = checkpoint.nativeSessionId;
          agent.nativeSessionId = checkpoint.nativeSessionId;
        }
        if (parsed.usage && !sessionMismatch) job.contextUsage = sessionUsage(state,job,parsed.usage) ?? job.contextUsage;
        if (failure && !canceled) {
          finishFailedJob(state,agent,job,withProviderAction(agent.provider,failure),prompt,checkpoint,this.registry.knownAlternatives(state,agent.provider));
          rememberFailure(state,agent.provider,agent.model,failure);
          return;
        }
        job.finishedAt = new Date().toISOString();
        job.status = canceled ? 'canceled' : 'succeeded';
        job.request = undefined; job.waitingFor = undefined; job.waitUntil = undefined;
        job.error = canceled ? job.error ?? 'Canceled by agentmux' : undefined;
        job.checkpoint = canceled ? checkpoint : undefined;
        job.recoveryPrompt = canceled && checkpoint.launchAttempted ? recoveryPrompt(prompt) : undefined;
        if (!canceled) clearAuthBlock(state,agent.provider);
        if (agent.status !== 'stopped') agent.status = canceled && !agent.nativeSessionId ? 'error' : 'idle';
        agent.activeJobId = undefined; agent.updatedAt = job.finishedAt; agent.error = job.error;
        appendEvent(state,{type:canceled?'job.canceled':'job.succeeded',createdAt:job.finishedAt,teamId:agent.teamId,agentId,jobId,detail:canceled?{error:job.error!}:{exitCode:processResult.exitCode??0}});
      });
    } catch (error) {
      if (failureProvider) {
        const message = error instanceof Error ? error.message : String(error);
        const failure = classifyFailure({provider:failureProvider,exception:message,phase:checkpoint.launchAttempted?'execution':'preflight'});
        this.invalidateAfterFailure(failureProvider,failure);
        await this.recordFailure(agentId,jobId,failure,prompt,checkpoint).catch(() => undefined);
      }
    } finally {
      if (cancelMonitor) clearInterval(cancelMonitor);
    }
  }

  /** One turn over a long-lived native transport (ACP or Codex app-server). */
  private async executeNative(selected: AgentSession, request: ExecutionRequest, executable: string, launchCheckpoint: JobCheckpoint): Promise<void> {
    const { agentId, jobId, prompt, firstRun } = request;
    let checkpoint = launchCheckpoint;
    const kind = selected.transport as 'acp' | 'app-server';
    const transport = this.transports[kind];
    if (!transport) {
      await this.recordFailure(agentId,jobId,makeFailure('PROVIDER_NOT_EXECUTABLE','preflight','runtime','Native transport unavailable in this execution owner: '+kind),prompt,{...checkpoint,launchAttempted:false});
      return;
    }
    const registry = await loadRegistry(registryPath(this.store.path)).catch(() => undefined);
    const entry = registry?.agents[selected.provider];
    let command: string | undefined;
    let args: string[];
    if (kind === 'acp') {
      const name = acpCommand({ kind: selected.provider, command: entry?.command });
      command = selected.provider === 'antigravity' && !entry?.command ? executable : await discoverCommand(name);
      args = acpLaunchArgs({ kind: selected.provider, args: entry?.args }, selected.access);
    } else {
      command = entry?.command ? await discoverCommand(entry.command) : executable;
      args = entry?.args ?? [...CODEX_APP_SERVER_ARGS];
    }
    if (!command) {
      const hint = ACP_PACKAGES[selected.provider].install;
      await this.recordFailure(agentId,jobId,{...makeFailure('PROVIDER_NOT_INSTALLED','preflight','probe','ACP agent command not found for '+selected.provider),
        ...(hint ? { action: 'Install it with: '+hint } : {})},prompt,{...checkpoint,launchAttempted:false});
      return;
    }
    const env = agentEnvironment(selected);
    env.AGENTMUX_STATE_PATH = this.store.path;
    const flusher = new NativeUpdateFlusher(this.store, this.owner.instanceId, agentId, jobId, selected);
    // ACP agents get this build's AgentMux server for the session. AGY already starts the one its
    // own mcp_config.json registers (agentmux setup keeps it current), and a second server of
    // the same name would collide.
    // Codex app-server workers load only AgentMux unless the user chose their own servers.
    const runWarnings: string[] = [];
    let mcpServers: Awaited<ReturnType<typeof acpWorkerMcpServers>> | undefined;
    let isolateMcp = false;
    if (kind === 'acp' && selected.provider !== 'antigravity') mcpServers = await acpWorkerMcpServers(env);
    else if (kind === 'app-server') {
      const mode = await workerMcpMode(this.store.path, 'codex').catch((error) => {
        runWarnings.push('Could not read AgentMux settings (' + (error instanceof Error ? error.message : String(error)) + '); this Codex worker loads your own MCP servers.');
        return 'user' as const;
      });
      if (mode === 'agentmux') {
        mcpServers = await acpWorkerMcpServers(env);
        isolateMcp = true;
      }
    }
    const result = await transport.runTurn({
      agentId, jobId,
      launch: { command, args, cwd: selected.cwd, env },
      // Worker MCP isolation is fixed when the thread opens, so a settings change restarts it.
      launchKey: JSON.stringify([command, args, selected.cwd, selected.access, isolateMcp]),
      nativeSessionId: firstRun ? undefined : selected.nativeSessionId,
      prompt, access: selected.access, model: selected.model, thoughtLevel: selected.effort,
      timeoutMs: selected.timeoutMs ?? 30 * 60_000,
      ...(mcpServers?.length ? { mcpServers } : {}),
      ...(isolateMcp ? { isolateMcp } : {}),
      onUpdate: (update) => flusher.push(update),
      onSession: async (sessionId) => {
        // A resume that lands in a different conversation is never prompted or persisted.
        if (!firstRun && selected.nativeSessionId && sessionId !== selected.nativeSessionId) {
          throw new Error('Agent opened native session ' + sessionId + ' instead of ' + selected.nativeSessionId);
        }
        checkpoint = { ...checkpoint, nativeSessionId: sessionId, updatedAt: new Date().toISOString() };
        await this.store.transaction(state => {
          const agent = state.agents[agentId], job = state.jobs[jobId];
          if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId) return;
          job.nativeSessionId = sessionId; agent.nativeSessionId = sessionId; job.checkpoint = checkpoint;
          job.activity = { label: 'native session connected', at: checkpoint.updatedAt };
        });
      },
      onPermission: (permission) => this.decidePermission(selected, jobId, permission),
    });
    await flusher.close();
    const sessionMismatch = !firstRun && Boolean(result.nativeSessionId && selected.nativeSessionId && result.nativeSessionId !== selected.nativeSessionId);
    if (result.nativeSessionId && !sessionMismatch) checkpoint = { ...checkpoint, nativeSessionId: result.nativeSessionId };
    checkpoint = { ...checkpoint, ...(flusher.text ? { partialResponse: redactDiagnostic(flusher.text, 65536) } : {}), toolActivity: checkpoint.toolActivity || flusher.toolActivity, updatedAt: new Date().toISOString() };
    const ok = !sessionMismatch && !result.error && !result.canceled && !result.timedOut && result.stopReason === 'end_turn' && Boolean(checkpoint.nativeSessionId);
    let failure: ProviderFailure | undefined;
    if (!ok) {
      if (sessionMismatch) failure = makeFailure('PROTOCOL_MISMATCH','execution','runtime','Agent returned a different native session ID during resume');
      else if (result.timedOut) failure = makeFailure('EXECUTION_TIMEOUT','execution','runtime','Native turn exceeded its deadline');
      else if (result.errorKind === 'model') failure = makeFailure('MODEL_UNAVAILABLE','execution','runtime',result.error ?? 'Model could not be selected');
      else if (result.errorKind === 'session') failure = makeFailure('SESSION_NOT_FOUND','execution','runtime',result.error ?? 'Native session could not be resumed');
      else if (result.stopReason === 'max_tokens') failure = makeFailure('OUTPUT_LIMIT','execution','structured','Agent stopped: max_tokens');
      else if (result.stopReason === 'refusal') failure = makeFailure('PROVIDER_FAILED','execution','structured','Agent refused the request');
      else if (result.canceled) failure = makeFailure('PROVIDER_FAILED','execution','runtime','Turn ended as cancelled');
      else failure = classifyFailure({ provider: selected.provider, stderr: result.stderr, parsedError: result.error ?? 'Native turn failed', phase: 'execution' });
      if (!result.canceled || result.timedOut) this.invalidateAfterFailure(selected.provider, failure);
    }
    await this.store.transaction(state => {
      const agent = state.agents[agentId], job = state.jobs[jobId];
      if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId || agent.activeJobId !== jobId) return;
      const canceled = Boolean(job.cancelRequestedAt || agent.status === 'stopped');
      job.response = failure ? checkpoint.partialResponse : result.response ?? checkpoint.partialResponse;
      job.stderr = !ok && result.stderr.trim() ? redactDiagnostic(result.stderr, 8192) : undefined;
      const warnings = [...runWarnings, ...result.configWarnings];
      if (warnings.length) job.warnings = warnings.slice(0, 8);
      job.pendingPermissionId = undefined;
      if (!sessionMismatch && checkpoint.nativeSessionId) { job.nativeSessionId = checkpoint.nativeSessionId; agent.nativeSessionId = checkpoint.nativeSessionId; }
      if (failure && !canceled) {
        finishFailedJob(state,agent,job,withProviderAction(agent.provider,failure),prompt,checkpoint,this.registry.knownAlternatives(state,agent.provider));
        rememberFailure(state,agent.provider,agent.model,failure);
        return;
      }
      job.finishedAt = new Date().toISOString();
      job.status = canceled ? 'canceled' : 'succeeded';
      job.request = undefined; job.waitingFor = undefined; job.waitUntil = undefined;
      job.error = canceled ? job.error ?? 'Canceled by agentmux' : undefined;
      job.checkpoint = canceled ? checkpoint : undefined;
      job.recoveryPrompt = canceled && checkpoint.launchAttempted ? recoveryPrompt(prompt) : undefined;
      job.activity = { label: canceled ? 'canceled' : 'completed', at: job.finishedAt };
      if (!canceled) clearAuthBlock(state,agent.provider);
      if (agent.status !== 'stopped') agent.status = canceled && !agent.nativeSessionId ? 'error' : 'idle';
      agent.activeJobId = undefined; agent.updatedAt = job.finishedAt; agent.error = job.error;
      appendEvent(state,{type:canceled?'job.canceled':'job.succeeded',createdAt:job.finishedAt,teamId:agent.teamId,agentId,jobId,
        detail:canceled?{error:job.error!}:{transport:kind,...(result.stopReason?{stopReason:result.stopReason}:{})}});
    });
  }

  /** Ceiling first; otherwise the parent decides through permission_respond. */
  private async decidePermission(agent: AgentSession, jobId: string, original: PermissionRequest): Promise<PermissionDecision> {
    // A change outside the worker's workspace needs full access, whatever the tool kind.
    const request = !original.requires && accessFor(original) !== 'read-only' && outsideWorkspace(agent.cwd, original.toolCall.locations)
      ? { ...original, requires: 'full' as const } : original;
    const policy = ceilingPolicy(agent.access, request);
    if (policy) {
      await this.store.transaction(state => {
        appendEvent(state,{type:'permission.resolved',createdAt:new Date().toISOString(),teamId:agent.teamId,agentId:agent.id,jobId,
          detail:{automatic:true,reason:policy.reason,outcome:policy.decision.outcome==='selected'?policy.decision.optionId:'cancelled',...(request.toolCall.kind?{toolKind:request.toolCall.kind}:{})}});
      }).catch(() => undefined);
      return policy.decision;
    }
    // A sandbox escalation (Codex outside its sandbox, AGY BypassSandbox) always asks again.
    const escalates = Boolean(request.requires) || /"BypassSandbox"\s*:\s*true/.test(JSON.stringify(request.toolCall.rawInput ?? null));
    const remembered = escalates ? undefined : (await this.store.load().catch(() => undefined))?.agents[agent.id]?.approvedKinds;
    if (remembered?.includes(request.toolCall.kind ?? 'tool')) {
      const decision = allowOnceDecision(request);
      await this.store.transaction(state => {
        appendEvent(state,{type:'permission.resolved',createdAt:new Date().toISOString(),teamId:agent.teamId,agentId:agent.id,jobId,
          detail:{automatic:true,reason:'approved earlier for this session',outcome:decision.outcome==='selected'?decision.optionId:'cancelled',...(request.toolCall.kind?{toolKind:request.toolCall.kind}:{})}});
      }).catch(() => undefined);
      return decision;
    }
    const created = await this.store.transaction(state => createPermission(state, {
      agentId: agent.id, jobId, request, ownerMode: this.owner.mode, ownerPid: this.owner.pid, ownerInstanceId: this.owner.instanceId,
    }));
    if (!created) return rejectDecision(request);
    void this.scan();
    for (;;) {
      await delay(300);
      if (this.closing) return rejectDecision(request);
      const state = await this.store.load().catch(() => undefined);
      if (!state) continue; // transient read error: keep waiting
      const live = state?.permissions?.[created.id];
      const job = state?.jobs[jobId];
      const stillWaiting = live?.status === 'pending' && Date.parse(live.expiresAt) > Date.now() && job && isPendingJob(job) && !job.cancelRequestedAt && !this.closing;
      if (stillWaiting) continue;
      const settled = await this.store.transaction(s => settlePermission(s, created.id)).catch(() => undefined);
      if (settled?.decision) return settled.decision;
      if (!settled && !state.permissions?.[created.id]) return rejectDecision(request);
    }
  }

  private async preflight(agent: AgentSession, refreshAuth: boolean, jobId: string): Promise<{
    executable?: string; model?: string; authMethod?: 'subscription'|'api'|'unknown'; failure?: ProviderFailure;
  }> {
    const state=await this.readBeforeLaunch();
    const requested=agent.model??(!agent.nativeSessionId?state.providerDefaults?.[agent.provider]:undefined);
    const existing = activeBlock(state,agent.provider,requested);
    const authOverride = refreshAuth && existing && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(existing.failure.code);
    if (agent.nativeSessionId && agent.executionProfile && agent.executionProfile !== profileKey(agent.provider)) {
      return {failure:makeFailure('SESSION_NOT_FOUND','preflight','runtime','Execution profile changed; inspect old session and explicitly start a new native session')};
    }
    if (existing && !authOverride) return {failure:blockAsPreflight(existing)};
    const deadline = Date.now() + 30_000;
    let probe = await this.registry.preflight(agent.provider,{refresh:refreshAuth});
    // Only read-only probes may retry; a native model turn is never replayed.
    for (let i=0; probe.failure?.retryable && i<2; i++) {
      const sleep = Math.max(1000 * 2**i, probe.failure.retryAt ? Date.parse(probe.failure.retryAt)-Date.now() : 0);
      if (Date.now()+sleep+9000 > deadline) break;
      const live = (await this.readBeforeLaunch()).jobs[jobId];
      if (!live || live.cancelRequestedAt || live.status !== 'running') break;
      await delay(sleep);
      probe = await this.registry.preflight(agent.provider,{refresh:true});
    }
    if (probe.failure) return {failure:probe.failure};
    let model = requested;
    try {
      // Native transports receive a model already resolved against the agent's own catalog at spawn.
      if (!agent.transport || agent.transport === 'cli') model = await resolveProviderModel(agent.provider,requested,probe.health.executable);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const diagnosed = classifyFailure({provider:agent.provider,exception:message,phase:'preflight'});
      return {failure:diagnosed.code === 'PROVIDER_FAILED' ? makeFailure('MODEL_UNAVAILABLE','preflight','probe',message) : diagnosed};
    }
    const block = activeBlock(await this.readBeforeLaunch(),agent.provider,model);
    if (block && !(refreshAuth && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(block.failure.code) && (probe.health.auth === 'ready' || agent.provider === 'antigravity'))) return {failure:blockAsPreflight(block)};
    return { executable:probe.health.executable,model,authMethod:probe.health.authMethod };
  }

  /** Only retry state reads before launch, never a model turn. */
  private async readBeforeLaunch(): Promise<AgentmuxState> {
    for (let attempt=0;;attempt++) {
      try { return await this.store.load(); }
      catch (error) {
        if (attempt >= 2) throw error;
        await delay(25 * (attempt+1));
      }
    }
  }

  private invalidateAfterFailure(provider: ProviderName, failure: ProviderFailure) {
    this.registry.invalidate(provider);
    if (failure.code === 'MODEL_UNAVAILABLE' && provider === 'antigravity') invalidateModelCatalog();
  }

  private async recordFailure(agentId: string,jobId: string,failure: ProviderFailure,prompt: string,checkpoint: JobCheckpoint): Promise<void> {
    await this.store.transaction(state => {
      const agent = state.agents[agentId],job = state.jobs[jobId];
      if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId || agent.activeJobId !== jobId) return;
      if (job.cancelRequestedAt || agent.status === 'stopped') {
        job.status='canceled'; job.finishedAt=new Date().toISOString(); job.error ??='Canceled by agentmux';
        job.request=undefined; job.waitingFor=undefined; job.waitUntil=undefined;
        job.checkpoint=checkpoint; agent.activeJobId=undefined; agent.updatedAt=job.finishedAt;
        if (agent.status !== 'stopped') agent.status=agent.nativeSessionId?'idle':'error';
        appendEvent(state,{type:'job.canceled',createdAt:job.finishedAt,teamId:agent.teamId,agentId,jobId,detail:{reason:job.error}});
        return;
      }
      finishFailedJob(state,agent,job,withProviderAction(agent.provider,failure),prompt,checkpoint,this.registry.knownAlternatives(state,agent.provider));
      // Do not extend a cooldown merely by encountering the same cached block.
      if (!activeBlock(state,agent.provider,agent.model)) rememberFailure(state,agent.provider,agent.model,failure);
    });
  }

  /** Idle stop is deliberately not a forced cancellation. Queued requests
   * arriving just after this check stay persisted for the next broker. */
  async prepareIdleStop():Promise<boolean>{
    if(this.closing)return false;
    this.closing=true;
    try{
      const state=await this.store.load();
      if(this.activeCount()>0||this.usageProbes.size>0||Object.values(state.jobs).some(job=>isPendingJob(job)&&this.ownsQueued(job))){
        this.closing=false;return false;
      }
      if(this.scanTimer)clearInterval(this.scanTimer);
      await Promise.all(Object.values(this.transports).map(t=>t?.closeAll().catch(()=>undefined)));
      return true;
    }catch(error){this.closing=false;throw error;}
  }

  async shutdown(reason = 'Execution owner shut down'): Promise<void> {
    this.closing = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.runner.cancelAll();
    const now = new Date().toISOString();
    await this.store.transaction((state) => {
      for (const job of Object.values(state.jobs)) {
        if (
          !isPendingJob(job) ||
          !this.ownsQueued(job)
        ) {
          continue;
        }
        job.status = job.startedAt ? 'unknown' : 'canceled';
        job.finishedAt = now;
        if (job.request) job.recoveryPrompt = recoveryPrompt(job.request.prompt);
        if (job.status === 'unknown') job.failure = makeFailure('EXECUTION_UNKNOWN','recovery','runtime',reason);
        job.request = undefined;
        job.error = job.startedAt ? reason + '; process termination not confirmed' : reason;
        const agent = state.agents[job.agentId];
        appendEvent(state, {
          type: job.status === 'unknown' ? 'job.unknown' : 'job.canceled',
          createdAt: now,
          teamId: agent?.teamId,
          agentId: job.agentId,
          jobId: job.id,
          detail: { reason: 'owner_shutdown' },
        });
        if (!agent || agent.activeJobId !== job.id) continue;
        if (job.status === 'unknown') { agent.recoveryRequired = true; agent.blockedByJobId = job.id; }
        if (agent.status !== 'stopped') agent.status = agent.recoveryRequired || !agent.nativeSessionId ? 'error' : 'idle';
        agent.activeJobId = undefined;
        agent.updatedAt = now;
        agent.error = agent.nativeSessionId ? undefined : reason;
      }
    });
    // Close native agents only after their jobs are marked, so a turn ended by the close is
    // recorded as unknown (like the CLI path) rather than as an agent failure.
    await Promise.all(Object.values(this.transports).map((t) => t?.closeAll().catch(() => undefined)));
  }
}

function defaultTransports(): Partial<Record<'acp' | 'app-server', TurnTransport>> {
  return { acp: new AcpSessionPool(), 'app-server': new CodexAppServerPool() };
}

/** Batches native progress into bounded state writes and metadata-only events. */
class NativeUpdateFlusher {
  text = '';
  toolActivity = false;
  private activity?: { label: string; state?: string };
  private plan?: { content: string; status: string }[];
  private usage?: { used: number; size: number; cost?: { amount: number; currency: string } };
  private events: { type: 'provider.tool_started' | 'provider.tool_completed' | 'provider.progress'; detail: Record<string, string | number | boolean | null> }[] = [];
  private readonly toolsStarted = new Set<string>();
  private readonly toolsDone = new Set<string>();
  /** Titles seen per tool call: a tool_call_update often carries only the id and status. */
  private readonly toolTitles = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;
  private chain: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(private readonly store: StateStore, private readonly ownerInstanceId: string, private readonly agentId: string, private readonly jobId: string, private readonly agent: AgentSession) {}

  push(update: NormalizedUpdate): void {
    switch (update.kind) {
      case 'message': this.text += update.text; this.activity = { label: 'assistant output' }; break;
      case 'thought': this.activity = { label: 'thinking' }; break;
      case 'tool': {
        this.toolActivity = true;
        const known = this.toolTitles.get(update.id);
        const label = redactDiagnostic(update.title ?? known ?? update.toolKind ?? 'tool', 120);
        if ((update.title || !known) && (known || this.toolTitles.size < 256)) this.toolTitles.set(update.id, label);
        const done = update.status === 'completed' || update.status === 'failed';
        this.activity = { label, state: update.status ?? (done ? 'completed' : 'in_progress') };
        if (!done && !this.toolsStarted.has(update.id)) {
          this.toolsStarted.add(update.id);
          this.events.push({ type: 'provider.tool_started', detail: { provider: this.agent.provider, label, ...(update.toolKind ? { toolKind: update.toolKind } : {}) } });
        }
        if (done && !this.toolsDone.has(update.id)) {
          this.toolsDone.add(update.id);
          this.events.push({ type: 'provider.tool_completed', detail: { provider: this.agent.provider, label, state: update.status ?? 'completed' } });
        }
        break;
      }
      case 'plan': {
        this.plan = update.entries;
        // The plan step in progress says what the agent is doing between tool calls.
        const step = update.entries.find((e) => e.status === 'in_progress');
        const busyTool = this.activity?.state === 'in_progress' || this.activity?.state === 'pending';
        if (step && !busyTool) {
          const done = update.entries.filter((e) => e.status === 'completed').length;
          this.activity = { label: redactDiagnostic(step.content, 120), state: 'plan ' + done + '/' + update.entries.length };
        }
        this.events.push({ type: 'provider.progress', detail: { provider: this.agent.provider, label: 'plan', entries: update.entries.length,
          completed: update.entries.filter((e) => e.status === 'completed').length } });
        break;
      }
      case 'usage': this.usage = { used: update.used, size: update.size, ...(update.cost ? { cost: update.cost } : {}) }; break;
      default: return;
    }
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.chain = this.chain.then(() => this.flush()); }, 750);
      this.timer.unref();
    }
  }

  async close(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.chain = this.chain.then(() => this.flush());
    await this.chain;
  }

  private async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const events = this.events.splice(0);
    const activity = this.activity, plan = this.plan, usage = this.usage, text = this.text, toolActivity = this.toolActivity;
    await this.store.transaction(state => {
      const agent = state.agents[this.agentId], job = state.jobs[this.jobId];
      if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.ownerInstanceId) return;
      const at = new Date().toISOString();
      if (activity && !job.pendingPermissionId) job.activity = { ...activity, at };
      if (plan) job.plan = plan;
      if (usage) job.contextUsage = { ...usage, at };
      job.checkpoint = { ...(job.checkpoint ?? { updatedAt: at }), ...(text ? { partialResponse: redactDiagnostic(text, 65536) } : {}), toolActivity: Boolean(job.checkpoint?.toolActivity || toolActivity), updatedAt: at };
      for (const event of events) appendEvent(state, { type: event.type, createdAt: at, teamId: agent.teamId, agentId: this.agentId, jobId: this.jobId, detail: event.detail });
    }).catch(() => undefined);
  }
}

/** A CLI run reports only its own cost; add it to the session's running total, so the job carries
 * the session's cumulative cost as ACP agents report it. The total comes from the session's last
 * finished job that recorded usage (turns of one agent run one at a time). A run that reports
 * no context fill keeps the last known fill. */
function sessionUsage(state: AgentmuxState, job: AgentJob, usage: NonNullable<ProviderOutput['usage']>): AgentJob['contextUsage'] {
  let previous: AgentJob | undefined;
  if (job.nativeSessionId) {
    for (const other of Object.values(state.jobs)) {
      if (other.id === job.id || other.agentId !== job.agentId || other.nativeSessionId !== job.nativeSessionId) continue;
      if (!other.contextUsage || !other.finishedAt) continue;
      if (!previous || other.finishedAt > previous.finishedAt! ||
        (other.finishedAt === previous.finishedAt && other.createdAt > previous.createdAt)) previous = other;
    }
  }
  const used = usage.used ?? previous?.contextUsage?.used;
  const size = usage.size ?? previous?.contextUsage?.size;
  if (used === undefined || size === undefined) return undefined;
  const earlier = previous?.contextUsage?.cost;
  const cost = usage.cost
    ? { amount: (earlier?.currency === usage.cost.currency ? earlier.amount : 0) + usage.cost.amount, currency: usage.cost.currency }
    : earlier;
  return { used, size, ...(cost ? { cost } : {}), at: new Date().toISOString() };
}

function agentEnvironment(agent: AgentSession): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The broker's credentials are its own; a worker's AgentMux server reads the token file.
  delete env.AGENTMUX_BROKER_TOKEN;
  delete env.AGENTMUX_BROKER_ENDPOINT;
  delete env.AGENTMUX_AGENT_ID;
  delete env.AGENTMUX_TEAM_ID;
  delete env.AGENTMUX_PARENT_AGENT_ID;
  delete env.AGENTMUX_ROLE;

  env.AGENTMUX_AGENT_ID = agent.id;
  if (agent.teamId) env.AGENTMUX_TEAM_ID = agent.teamId;
  if (agent.parentAgentId) env.AGENTMUX_PARENT_AGENT_ID = agent.parentAgentId;
  if (agent.role) env.AGENTMUX_ROLE = agent.role;
  return env;
}


/** One failed turn is a dependency boundary; never execute later queued turns
 * against an uncertain or incomplete conversation. */
function finishFailedJob(
  state: AgentmuxState,agent: AgentSession,job: AgentJob,failure: ProviderFailure,
  prompt: string,checkpoint: JobCheckpoint,alternatives: ProviderName[] = [],
): void {
  const now = new Date().toISOString();
  job.status = isBlockedFailure(failure) ? 'blocked' : 'failed';
  job.failure=failure; job.error=failure.message; job.finishedAt=now;
  job.checkpoint=checkpoint; job.recoveryPrompt=recoveryPrompt(prompt);
  if (failure.code === 'PROTOCOL_MISMATCH' && checkpoint.launchAttempted) agent.recoveryRequired=true;
  job.response ??= checkpoint.partialResponse;
  job.request=undefined; job.waitingFor=undefined; job.waitUntil=undefined;
  if (agent.fallbackPolicy !== 'strict' && alternatives.length) job.alternatives=alternatives;
  agent.status='error'; agent.activeJobId=undefined; agent.blockedByJobId=job.id;
  agent.updatedAt=now; agent.error=job.error;
  appendEvent(state,{type:job.status==='blocked'?'job.blocked':'job.failed',createdAt:now,teamId:agent.teamId,agentId:agent.id,jobId:job.id,detail:{code:failure.code,error:failure.message}});
  let previousBlockedId=job.id;
  for (const queued of Object.values(state.jobs)) {
    if (queued.agentId !== agent.id || queued.status !== 'queued') continue;
    queued.status='blocked'; queued.finishedAt=now; queued.blockedByJobId=previousBlockedId;
    previousBlockedId=queued.id;
    queued.failure=makeFailure('DEPENDENCY_BLOCKED','preflight','runtime','Earlier turn blocked: '+queued.blockedByJobId);
    queued.error=queued.failure.message;
    if (queued.request) queued.recoveryPrompt=recoveryPrompt(queued.request.prompt);
    queued.request=undefined;
    appendEvent(state,{type:'job.blocked',createdAt:now,teamId:agent.teamId,agentId:agent.id,jobId:queued.id,detail:{code:'DEPENDENCY_BLOCKED',blockedBy:queued.blockedByJobId!}});
  }
}

function withProviderAction(provider: ProviderName, failure: ProviderFailure): ProviderFailure {
  return ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(failure.code)
    ? {...failure,action:loginHint(provider)+'; then use recover.'} : failure;
}
function automaticSubscriptionSafe(provider: ProviderName): boolean {
  const forbidden = provider === 'codex'
    ? ['OPENAI_API_KEY','OPENAI_BASE_URL','AZURE_OPENAI_API_KEY','CODEX_API_KEY']
    : provider === 'claude'
      ? ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY']
      : ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_GENAI_USE_VERTEXAI'];
  return !forbidden.some(key=>Boolean(process.env[key]));
}
