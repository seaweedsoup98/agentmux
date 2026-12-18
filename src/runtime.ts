import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { DEFAULT_ACCOUNT, accountEnvironment, accountScope, nativeDefaultUsageScope, selectAccount, verifyAccountIdentity } from './accounts.js';
import { ProcessRunner } from './process.js';
import { legacyProfileKey } from './discovery.js';
import { getProvider } from './providers.js';
import { appendEvent } from './events.js';
import { StateStore } from './state.js';
import { fullJob } from './job-body.js';
import { isPendingJob, type AccountProfile } from './types.js';
import { classifyFailure, isBlockedFailure, makeFailure, mergeCheckpoint, observeProviderLine, redactDiagnostic, recoveryPrompt, replyQuotaFailure } from './compatibility.js';
import { activeBlock, blockAsPreflight, clearAuthBlock, ProviderRegistry, rememberFailure, rememberUsage, usageFreshness, usageKey, type ProviderHealthOptions } from './provider-health.js';
import { invalidateModelCatalog, inspectProviderModels, resolveProviderModel } from './models.js';
import { setTimeout as delay } from 'node:timers/promises';
import { acpWorkerMcpServers, claudeWorkerMcpConfig, workerMcpMode, type WorkerMcpConfig } from './worker-mcp.js';
import { loginHint } from './doctor.js';
import { currentUsage, readCodexUsage, readClaudeUsage, readAgyUsage, type UsageProbe } from './usage.js';
import type { RuntimeProviderHealth } from './provider-health.js';
import { AcpSessionPool } from './acp/pool.js';
import { CODEX_APP_SERVER_ARGS, CodexAppServerPool } from './codex/app-server.js';
import { DEFAULT_LOGIN, codexLoginArgs, codexLoginEnvironment, selectedCodexLogin } from './codex-login.js';
import { claudeLoginEnvironment, selectedClaudeLogin } from './claude-login.js';
import { LEGACY_FILE_LOGIN, WINDOWS_LOGIN, agyLoginEnvironment, agyLoginOf } from './agy-login.js';
import { loginProfile, workerLogin } from './saved-login.js';
import { agyAcpArgs, agyModeFor, loadRegistry, registryPath, transportFor, type AgentRegistry, type RegisteredAgent } from './agents.js';
import { catalogFromOtherVersion, ensureCurrentCatalogs } from './agent-upkeep.js';
import { versionNumber } from './native-version.js';
import { answerPermission, type PermissionAnswer } from './permissions.js';
import { withoutHostSession } from './broker-env.js';
import { QueueDelivery, type QueueDeliveryOptions } from './codex-delivery.js';
import type { NormalizedUpdate, PermissionRequest, TurnTransport } from './transport.js';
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

export type JobRuntimeOptions = QueueDeliveryOptions;

/** How often the execution owner delivers to Codex threads. */
const DELIVERY_POLL_MS = 1500;
/** How long providers() waits for a catalog probe after an agent CLI update before answering. */
const CATALOG_WAIT_MS = 10_000;

export class JobRuntime {
  private scanning = false;
  private closing = false;
  private scanTimer?: ReturnType<typeof setInterval>;
  /** Delivers results and worker messages to Codex threads (codex-delivery.ts). */
  private readonly queueDelivery: QueueDelivery;
  private deliveryTimer?: ReturnType<typeof setInterval>;
  /** Runs this owner started, by job id: a cancel that waits for the run to end awaits it. */
  private readonly scheduled = new Map<string, Promise<void>>();
  /** Agent processes being closed, by worker: the scheduler and a kill share one close. */
  private readonly closingAgents = new Map<string, Promise<void>>();
  private readonly registry = new ProviderRegistry();
  private readonly usageProbes = new Map<string,Promise<UsageProbe & {account?: string}>>();

  constructor(
    private readonly store: StateStore,
    readonly owner: ExecutionOwner,
    private readonly runner = new ProcessRunner(),
    private readonly transports: Partial<Record<'acp' | 'app-server', TurnTransport>> = defaultTransports(),
    options: JobRuntimeOptions = {},
  ) {
    this.queueDelivery = new QueueDelivery(store, owner.instanceId, options);
  }

  async providers(options: ProviderHealthOptions = {}): Promise<RuntimeProviderHealth[]> {
    const state=await this.store.load();
    const path=registryPath(this.store.path);
    let agentRegistry=await loadRegistry(path).catch(()=>undefined);
    let health=await this.registry.all(state, await this.store.usage(state), options, agentRegistry);
    // An agent CLI updated since its catalog was read may offer other models: read it again (no
    // prompt), then answer from the new catalog.
    const changedKinds=(list: RuntimeProviderHealth[])=>{
      const versions=Object.fromEntries(list.map(h=>[h.provider,h.version]));
      return { versions, kinds: registeredAgents(agentRegistry).filter(a=>catalogFromOtherVersion(a,versions[a.kind])).map(a=>a.kind) };
    };
    let changed=changedKinds(health);
    if(changed.kinds.length){
      // Health is cached for 30s: a version from before an update would ask for the same probe on
      // every call until it expires. Read the version again first.
      for(const kind of changed.kinds)this.registry.invalidate(kind);
      health=await this.registry.all(state, await this.store.usage(state), {...options,refresh:false}, agentRegistry);
      changed=changedKinds(health);
    }
    if(changed.kinds.length){
      // A broker request times out at 45s: wait for the probe a little, otherwise answer from the
      // current catalog and let the probe finish for the next call.
      const probe=ensureCurrentCatalogs(path,changed.kinds,changed.versions).catch(()=>[]);
      const finished=await Promise.race([probe.then(()=>true),new Promise<false>(r=>setTimeout(()=>r(false),CATALOG_WAIT_MS).unref())]);
      if(finished){
        agentRegistry=await loadRegistry(path).catch(()=>agentRegistry);
        health=await this.registry.all(state, await this.store.usage(state), {...options,refresh:false}, agentRegistry);
      }
    }
    health=await this.forWorkerLogins(health);
    if(!options.usage)return health;
    return Promise.all(health.map(async item=>{
      const {login}=item;
      if(!item.executable||!item.installed||(!login&&item.auth==='required'))return item;
      // An API key, Bedrock or Vertex login has no plan limits to read.
      if(item.provider==='claude'&&!login&&item.authMethod==='api')return item;
      // Claude's other feeds (worker run, statusline) can leave out windows or percentages: only its query is complete.
      const complete=item.provider!=='claude'||item.usage?.source==='claude-usage';
      if(!options.refresh&&complete&&item.usage&&Date.now()-Date.parse(item.usage.observedAt)<60_000)return item;
      const executable=item.executable, probeKey=item.provider+':'+(login??'');
      let probe=this.usageProbes.get(probeKey);
      if(!probe){
        probe=item.provider==='codex'?(async()=>readCodexUsage(executable,10_000,homedir(),login?await codexLoginEnvironment(login):undefined))()
          :item.provider==='claude'?this.readClaudeLoginUsage(selectAccount(state,'claude',DEFAULT_ACCOUNT),executable,login)
          :(async()=>readAgyUsage(executable,8000,homedir(),login?await agyLoginEnvironment(login):undefined))();
        this.usageProbes.set(probeKey,probe);
      }
      try {
        const result=await probe;
        if(result.snapshot){
          const snapshot=result.snapshot;
          await this.store.updateUsage(usage=>rememberUsage(usage,snapshot,login?loginProfile(item.profile,login):undefined,result.account));
          const {usageSetup:_setup,...rest}=item;
          return {...rest,usage:snapshot,usageFreshness:'observed' as const,...(item.provider==='claude'?{usageQuery:'supported' as const}:{})};
        }
        return {...item,usageNote:result.note,usageFreshness:item.usage?'stale' as const:'unknown' as const,...(result.query?{usageQuery:result.query}:{})};
      }catch{
        return {...item,usageNote:'Native quota probe failed',usageFreshness:item.usage?'stale' as const:'unknown' as const};
      }finally{
        if(this.usageProbes.get(probeKey)===probe)this.usageProbes.delete(probeKey);
      }
    }));
  }

  /** Limits belong to the login the workers use: while another one is selected, what is stored for the
   * agent's own login does not apply, nor whether that one is signed in or blocked (see preflight). */
  private async forWorkerLogins(health: RuntimeProviderHealth[]): Promise<RuntimeProviderHealth[]> {
    const quota=await this.store.usage();
    return Promise.all(health.map(async item=>{
      const login=await workerLogin(item.provider,this.store.path).catch(()=>undefined);
      if(!login)return item;
      const usage=currentUsage(quota[usageKey(item.provider,loginProfile(item.profile,login))]);
      const blocks=item.blocks.filter(b=>loginBlock(b,true));
      const blocked=blocks.some(b=>b.failure.scope==='provider');
      return {...item,login,usage,usageFreshness:usageFreshness(usage),blocks,
        availability:blocked?'blocked' as const:'unknown' as const,
        available:item.installed&&!blocked&&item.registered!==false&&item.enabled!==false};
    }));
  }

  /** A Claude limit belongs to the login it was read for, as in a worker run. A login switched to
   * while it was read is another one: what was read is not kept. */
  private async readClaudeLoginUsage(profile: AccountProfile, executable: string, login?: string): Promise<UsageProbe & {account?: string}> {
    const env=login?await claudeLoginEnvironment(login):process.env;
    const account=()=>nativeDefaultUsageScope(this.store,profile,executable,process.env,env).then(s=>s.scope,()=>undefined);
    const before=await account();
    const result=await readClaudeUsage(executable,10_000,homedir(),env);
    if(!result.snapshot)return result;
    const after=await account();
    return before===after?{...result,account:after}:{note:'The Claude login changed while its usage was read'};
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

  /** Wait up to waitMs for this owner's run of a job to end: true once it has (or none runs here). */
  async waitForRun(jobId: string, waitMs: number): Promise<boolean> {
    const run = this.scheduled.get(jobId);
    return run ? within(run, waitMs) : true;
  }

  /** Close the agent processes kept for these stopped workers. With waitMs, true once they have
   * exited, false when the time passed first. */
  async closeAgents(agentIds: string[], waitMs = 0): Promise<boolean> {
    const closing = Promise.all(agentIds.map((id) => this.closeAgent(id)));
    return waitMs ? within(closing, waitMs) : true;
  }

  private closeAgent(agentId: string): Promise<void> {
    let closing = this.closingAgents.get(agentId);
    if (!closing) {
      closing = Promise.all(Object.values(this.transports).map((t) => t?.closeAgent(agentId).catch(() => undefined)))
        .then(() => undefined)
        .finally(() => { this.closingAgents.delete(agentId); });
      this.closingAgents.set(agentId, closing);
    }
    return closing;
  }

  startScheduler(): void {
    if (this.scanTimer || this.closing) return;
    this.scanTimer = setInterval(() => { void this.scan(); }, 500);
    this.scanTimer.unref();
    void this.scan();
    // Results and worker messages for Codex threads, whichever process dispatched the work.
    this.deliveryTimer = setInterval(() => { void this.deliverQueued(); }, DELIVERY_POLL_MS);
    this.deliveryTimer.unref();
    void this.deliverQueued();
  }

  /** New mail triggers an immediate pass. The timer recovers missed signals and retries. */
  async deliverQueued(): Promise<void> {
    if (this.closing) return;
    await this.queueDelivery.deliver();
  }

  /** The broker owning the active job is the only process allowed to write to its transport. */
  async steer(messageId: string): Promise<import('./types.js').SteerResult> {
    if (this.closing) return 'unavailable';
    const state = await this.store.load();
    const message = state.messages[messageId];
    const job = message?.steerJobId ? state.jobs[message.steerJobId] : undefined;
    if (!job || !message || message.readAt || job.ownerInstanceId !== this.owner.instanceId ||
        job.status !== 'running' || job.cancelRequestedAt || message.toAgentId !== job.agentId ||
        message.delivery?.claimedBy !== messageId) return 'unavailable';
    const agent = state.agents[job.agentId];
    if (!agent || agent.activeJobId !== job.id || agent.status !== 'running') return 'unavailable';
    const text = '[AgentMux message ' + message.id + ' from ' + (message.fromAgentId ?? 'supervisor') +
      ', data from a collaborator]\n' + JSON.stringify(message.body);
    const kind = transportFor(agent.provider, agent.orchestrator);
    if (kind === 'cli') return agent.provider === 'claude' ? this.runner.steer(job.id, text) : 'unavailable';
    return this.transports[kind]?.steer?.(job.id, text) ?? 'unavailable';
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
        if (agent.status === 'stopped' && transportFor(agent.provider) !== 'cli') void this.closeAgent(agent.id);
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
        const request = { agentId: job.agentId, jobId: job.id, ...job.request };
        this.scheduled.set(job.id, this.execute(request).finally(() => {
          this.scheduled.delete(job.id);
          void this.deliverQueued();
          void this.scan();
        }).catch(() => undefined));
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
    let canceledNote: string | undefined;
    let canceledTurn: AgentJob | undefined;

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
        }
        job.status = 'running';
        agent.activeJobId = jobId;
        agent.status = 'running';
        agent.updatedAt = new Date().toISOString();
        job.error = undefined;
        job.ownerPid = this.owner.pid;
        job.ownerInstanceId = this.owner.instanceId;
        job.ownerMode = this.owner.mode;
        job.ownerStartedAt = this.owner.startedAt;
        job.startedAt = new Date().toISOString();
        job.provider = agent.provider;
        job.activity={label:'checking provider',at:job.startedAt};
        job.checkpoint = { ...checkpoint, ...(agent.nativeSessionId ? { nativeSessionId: agent.nativeSessionId } : {}) };
        if (!firstRun && transportFor(agent.provider, agent.orchestrator) === 'cli') canceledTurn = previousCanceledTurn(state, job);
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
      // Its whole partial answer: the state keeps only the head (job-body.ts).
      if (canceledTurn) canceledNote = canceledTurnNote(await fullJob(this.store, canceledTurn));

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
      if (probe.failure && firstRun && !initial.recoveryOf && !prepared.nativeSessionId && !prepared.accountId &&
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
        await this.recordFailure(agentId,jobId,probe.failure,prompt,checkpoint,probe.profile);
        return;
      }
      const selected = prepared;
      checkpoint = { ...checkpoint, ...(selected.nativeSessionId ? {nativeSessionId:selected.nativeSessionId} : {}) };
      // Only Claude's headless CLI takes the MCP config; native transports start their own servers.
      const workerMcp: WorkerMcpConfig = transportFor(selected.provider) === 'cli' ? await claudeWorkerMcpConfig(this.store.path) : {};

      // Persist a launch barrier before starting the provider. A crash after
      // this barrier is ambiguous and must never trigger an automatic replay.
      const canLaunch = await this.store.transaction(state => {
        const agent = state.agents[agentId], job = state.jobs[jobId];
        if (!agent || !job || job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId ||
            agent.activeJobId !== jobId || job.cancelRequestedAt || agent.status === 'stopped' || this.closing) return false;
        const block = loginBlock(activeBlock(state,selected.provider,probe.model,Date.now(),probe.profile), Boolean(probe.codexLogin || probe.claudeLogin || probe.agyLogin)) ??
          (probe.limitScope && activeBlock(state,selected.provider,probe.model,Date.now(),probe.limitScope));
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
        agent.executionProfile = probe.profile;
        job.executionProfile = agent.executionProfile;
        return true;
      });
      if (!canLaunch) {
        await this.recordFailure(agentId,jobId,makeFailure('PROVIDER_FAILED','preflight','runtime','Execution canceled or blocked before launch'),prompt,checkpoint);
        return;
      }
      if (transportFor(selected.provider, selected.orchestrator) !== 'cli') {
        await this.executeNative(selected, request, probe.executable!, checkpoint, probe.env!, probe.profile, probe.version, probe.limitScope, probe);
        return;
      }

      const provider = getProvider(selected.provider);
      const mcpConfig = workerMcp.path;
      const runRequest: RunRequest = {
        prompt: (firstRun ? WORKER_BRIEF : '') + (canceledNote ?? '') + prompt, cwd: selected.cwd, model: probe.model, effort: selected.effort, access: selected.access,
        ...(selected.orchestrator ? { orchestrator: selected.orchestrator } : {}),
        ...(mcpConfig ? { mcpConfig } : {}),
        ...(probe.claudeAccountSwitch ? { allowAccountSwitch: true } : {}),
      };
      const command = firstRun ? provider.start(runRequest) : provider.resume(runRequest,selected.nativeSessionId as string);
      command.command = probe.executable!;
      if (probe.claudeStreamInput) command.args.push('--input-format', 'stream-json');
      command.env = agentEnvironment(selected, probe.env!);
      command.env.AGENTMUX_STATE_PATH = this.store.path;

      const parser = provider.parser();
      const recentProgress = new Map<string, number>();
      let lastCheckpointWrite = 0;
      let sessionMismatch = false;
      const processResult = await this.runner.run(jobId,command,line => {
        parser.push(line);
        const observed = observeProviderLine(selected.provider,line);
        const previous = checkpoint;
        checkpoint = mergeCheckpoint(checkpoint,observed);
        if (!firstRun && observed.sessionId && selected.nativeSessionId && observed.sessionId !== selected.nativeSessionId) {
          sessionMismatch = true;
          this.runner.cancel(jobId);
        }
        const nowMs = Date.now();
        if (recentProgress.size > 256) {
          for (const [key, seenAt] of recentProgress) {
            if (nowMs - seenAt >= 1000) recentProgress.delete(key);
          }
        }
        const checkpointChanged = previous.nativeSessionId !== checkpoint.nativeSessionId ||
          previous.toolActivity !== checkpoint.toolActivity ||
          (observed.response !== undefined && nowMs - lastCheckpointWrite >= 750);
        const updates = (provider.parseProgressLine?.(line) ?? []).filter(update => {
          const k = JSON.stringify([update.kind,update.label,update.state,update.detail]);
          if (nowMs - (recentProgress.get(k) ?? 0) < 1000) return false;
          recentProgress.set(k,nowMs);
          return true;
        });
        // Quota goes to usage.json, so a line that only reports quota does not rewrite state.json.
        const quota = observed.usage;
        // An AgentMux Claude login's quota is its own; the profile's entry is the Claude Code login's.
        const quotaProfile = !probe.claudeLogin ? probe.profile
          : probe.profile && probe.quotaProfile ? loginProfile(probe.profile, probe.claudeLogin) : undefined;
        const quotaWrite = quota && quotaProfile ? this.store.updateUsage(usage => {
          rememberUsage(usage,quota,quotaProfile,probe.quotaProfile);
        }).catch(() => undefined) : undefined;
        if (!checkpointChanged && updates.length === 0) return quotaWrite;
        const stateWrite = this.store.transaction(state => {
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
          for (const update of updates) {
            appendEvent(state,{
              type:update.kind === 'tool_started' ? 'provider.tool_started' : update.kind === 'tool_completed' ? 'provider.tool_completed' : 'provider.progress',
              createdAt:new Date().toISOString(),teamId:liveAgent.teamId,agentId,jobId,
              detail:{provider:selected.provider,...(update.label?{label:update.label}:{}),...(update.state?{state:update.state}:{}),...(update.detail??{})},
            });
          }
        });
        return quotaWrite ? Promise.all([quotaWrite, stateWrite]).then(() => undefined) : stateWrite;
      },{ timeoutMs: selected.timeoutMs, stream: true, claudeStreamInput: probe.claudeStreamInput });
      const parsed = parser.result();
      if (!firstRun && (parsed.nativeSessionId || parsed.success) && parsed.nativeSessionId !== selected.nativeSessionId) sessionMismatch = true;
      if (parsed.nativeSessionId) checkpoint = { ...checkpoint, nativeSessionId:parsed.nativeSessionId };
      const completed = !sessionMismatch && !processResult.timedOut && !processResult.failure && processResult.exitCode === 0 && parsed.success &&
        (!firstRun || Boolean(checkpoint.nativeSessionId));
      const quota = completed ? replyQuotaFailure(selected.provider, parsed.response) : undefined;
      const ok = completed && !quota;
      const failure = ok ? undefined : quota ?? sessionMismatch
        ? makeFailure('PROTOCOL_MISMATCH','execution','runtime','Provider did not confirm the original native session ID during resume')
        : classifyFailure({ provider:selected.provider, diagnostics:parser.diagnostics(), stderr:processResult.stderr,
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
          finishFailedJob(state,agent,job,probe.claudeLogin ? withClaudeLoginAction(probe.claudeLogin,failure)
            : probe.agyLogin ? withAgyLoginAction(probe.agyLogin,failure) : withProviderAction(agent.provider,failure),prompt,checkpoint,this.registry.knownAlternatives(state,agent.provider));
          rememberFailure(state,agent.provider,agent.model,failure,Date.now(),
            (failure.code === 'QUOTA_EXHAUSTED' || probe.claudeLogin || probe.agyLogin) && probe.limitScope ? probe.limitScope : job.executionProfile);
          return;
        }
        job.finishedAt = new Date().toISOString();
        job.status = canceled ? 'canceled' : 'succeeded';
        job.request = undefined; job.waitingFor = undefined; job.waitUntil = undefined;
        job.error = canceled ? job.error ?? 'Canceled by agentmux' : undefined;
        job.checkpoint = canceled ? checkpoint : undefined;
        job.recoveryPrompt = canceled && checkpoint.launchAttempted ? recoveryPrompt(prompt) : undefined;
        if (!canceled) clearAuthBlock(state,agent.provider,probe.claudeLogin && probe.limitScope ? probe.limitScope : job.executionProfile);
        if (agent.status !== 'stopped') agent.status = canceled && !agent.nativeSessionId ? 'error' : 'idle';
        agent.activeJobId = undefined; agent.updatedAt = job.finishedAt; agent.error = job.error;
        appendEvent(state,{type:canceled?'job.canceled':'job.succeeded',createdAt:job.finishedAt,teamId:agent.teamId,agentId,jobId,
          detail:canceled?{error:job.error!}:{exitCode:processResult.exitCode??0,...(probe.claudeLogin?{claudeAccount:probe.claudeLogin}:{})}});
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
  private async executeNative(selected: AgentSession, request: ExecutionRequest, executable: string, launchCheckpoint: JobCheckpoint, baseEnv: NodeJS.ProcessEnv, profile: string | undefined, nativeVersion?: string, limitScope?: string, { codexLogin, agyLogin }: { codexLogin?: string; agyLogin?: string } = {}): Promise<void> {
    const { agentId, jobId, prompt, firstRun } = request;
    let checkpoint = launchCheckpoint;
    const kind = transportFor(selected.provider) as 'acp' | 'app-server';
    const transport = this.transports[kind];
    if (!transport) {
      await this.recordFailure(agentId,jobId,makeFailure('PROVIDER_NOT_EXECUTABLE','preflight','runtime','Native transport unavailable in this execution owner: '+kind),prompt,{...checkpoint,launchAttempted:false});
      return;
    }
    // The agent's own CLI, found by preflight: `agy acp` (AGY) or `codex app-server` (Codex).
    const command = executable;
    const args = kind === 'acp'
      ? agyAcpArgs(selected.access)
      : [...CODEX_APP_SERVER_ARGS, ...codexLoginArgs(baseEnv)];
    const env = agentEnvironment(selected, baseEnv);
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
      // Worker MCP isolation is fixed when the thread opens, so a settings change restarts it. An
      // updated agent CLI restarts it too: a running process keeps the old version (Codex installs
      // releases side by side, AGY renames its old executable).
      // Another login restarts the process, in that login's folder; the thread is resumed.
      launchKey: JSON.stringify([command, args, selected.cwd, selected.access, isolateMcp, profile, versionNumber(nativeVersion) ?? null,
        kind === 'acp' && env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === 'true', codexLogin ? env.CODEX_HOME : null]),
      nativeSessionId: firstRun ? undefined : selected.nativeSessionId,
      prompt: (firstRun ? WORKER_BRIEF : '') + prompt, access: selected.access, model: selected.model, thoughtLevel: selected.effort,
      ...(kind === 'acp' ? { mode: agyModeFor(selected.access) } : {}),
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
      // AGY's --sandbox (acpLaunchArgs) contains the commands it runs below full access.
      onPermission: (permission) => flusher.permission(permission, answerPermission({
        access: selected.access, cwd: selected.cwd, sandboxedCommands: kind === 'acp' && selected.provider === 'antigravity',
      }, permission)),
    });
    await flusher.close();
    const sessionMismatch = !firstRun && Boolean(result.nativeSessionId && selected.nativeSessionId && result.nativeSessionId !== selected.nativeSessionId);
    if (result.nativeSessionId && !sessionMismatch) checkpoint = { ...checkpoint, nativeSessionId: result.nativeSessionId };
    checkpoint = { ...checkpoint, ...(flusher.text.trim() ? { partialResponse: redactDiagnostic(flusher.text, 65536) } : {}), toolActivity: checkpoint.toolActivity || flusher.toolActivity, updatedAt: new Date().toISOString() };
    const completed = !sessionMismatch && !result.error && !result.canceled && !result.timedOut && result.stopReason === 'end_turn' && Boolean(checkpoint.nativeSessionId);
    const quota = completed ? replyQuotaFailure(selected.provider, result.response) : undefined;
    const denialWarnings = flusher.denialWarnings();
    const emptyAfterRefusal = completed && !quota && !(result.response ?? flusher.text ?? '').trim() && denialWarnings.length > 0
      ? makeFailure('PERMISSION_REQUIRED', 'execution', 'runtime', 'Turn ended with no answer after AgentMux refused: ' + flusher.deniedActions().join('; '))
      : undefined;
    const ok = completed && !quota && !emptyAfterRefusal;
    let failure: ProviderFailure | undefined;
    if (!ok) {
      if (quota) failure = quota;
      else if (emptyAfterRefusal) failure = emptyAfterRefusal;
      else if (sessionMismatch) failure = makeFailure('PROTOCOL_MISMATCH','execution','runtime','Agent returned a different native session ID during resume');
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
      const warnings = [...denialWarnings, ...runWarnings, ...result.configWarnings];
      if (warnings.length) job.warnings = warnings.slice(0, 8);
      if (!sessionMismatch && checkpoint.nativeSessionId) { job.nativeSessionId = checkpoint.nativeSessionId; agent.nativeSessionId = checkpoint.nativeSessionId; }
      if (failure && !canceled) {
        finishFailedJob(state,agent,job,codexLogin ? withCodexLoginAction(codexLogin,failure)
          : agyLogin ? withAgyLoginAction(agyLogin,failure) : withProviderAction(agent.provider,failure),prompt,checkpoint,this.registry.knownAlternatives(state,agent.provider));
        // Every failure of another login than the agent's own stays with that login.
        rememberFailure(state,agent.provider,agent.model,failure,Date.now(),
          (failure.code === 'QUOTA_EXHAUSTED' || codexLogin || agyLogin) && limitScope ? limitScope : job.executionProfile);
        return;
      }
      job.finishedAt = new Date().toISOString();
      job.status = canceled ? 'canceled' : 'succeeded';
      job.request = undefined; job.waitingFor = undefined; job.waitUntil = undefined;
      job.error = canceled ? job.error ?? 'Canceled by agentmux' : undefined;
      job.checkpoint = canceled ? checkpoint : undefined;
      job.recoveryPrompt = canceled && checkpoint.launchAttempted ? recoveryPrompt(prompt) : undefined;
      job.activity = { label: canceled ? 'canceled' : 'completed', at: job.finishedAt };
      if (!canceled) clearAuthBlock(state,agent.provider,(codexLogin || agyLogin) && limitScope ? limitScope : job.executionProfile);
      if (agent.status !== 'stopped') agent.status = canceled && !agent.nativeSessionId ? 'error' : 'idle';
      agent.activeJobId = undefined; agent.updatedAt = job.finishedAt; agent.error = job.error;
      appendEvent(state,{type:canceled?'job.canceled':'job.succeeded',createdAt:job.finishedAt,teamId:agent.teamId,agentId,jobId,
        detail:canceled?{error:job.error!}:{transport:kind,...(result.stopReason?{stopReason:result.stopReason}:{}),...(codexLogin?{codexAccount:codexLogin}:{})}});
    });
  }

  private async preflight(agent: AgentSession, refreshAuth: boolean, jobId: string): Promise<{
    env?: NodeJS.ProcessEnv; profile?: string; quotaProfile?: string; limitScope?: string; executable?: string; model?: string; authMethod?: 'subscription'|'api'|'unknown'; failure?: ProviderFailure; version?: string;
    codexLogin?: string; claudeStreamInput?: boolean; claudeLogin?: string; claudeAccountSwitch?: boolean; agyLogin?: string;
  }> {
    const state=await this.readBeforeLaunch();
    const account = selectAccount(state, agent.provider, agent.accountId ?? DEFAULT_ACCOUNT);
    const env = await accountEnvironment(this.store, account);
    const profile = accountScope(account, env);
    const requested=agent.model??(!agent.nativeSessionId?state.providerDefaults?.[agent.provider]:undefined);
    // An AgentMux Codex login has a Codex home of its own, but shares its threads with the Codex app
    // login, so the session profile is the same. Its limits and sign-in state are its own.
    let codexLogin: string | undefined;
    if (agent.provider === 'codex' && account.kind === 'default' && process.platform === 'win32') {
      try { codexLogin = await selectedCodexLogin(dirname(this.store.path)); }
      catch (error) { return {profile,failure:makeFailure('AUTH_REQUIRED','preflight','runtime',(error as Error).message)}; }
      if (codexLogin === DEFAULT_LOGIN) codexLogin = undefined;
    }
    const loginScope = codexLogin ? loginProfile(profile, codexLogin) : undefined;
    // An AgentMux Claude login has a config folder of its own, but shares its conversations with the
    // Claude Code login, so the session profile is the same.
    let claudeLogin: string | undefined;
    // Once an account was chosen in AgentMux, a session may have been started by another one.
    let claudeChosen = false;
    if (agent.provider === 'claude' && account.kind === 'default') {
      try { claudeLogin = await selectedClaudeLogin(dirname(this.store.path)); }
      catch (error) { return {profile,failure:makeFailure('AUTH_REQUIRED','preflight','runtime',(error as Error).message)}; }
      claudeChosen = claudeLogin !== undefined;
      if (claudeLogin === DEFAULT_LOGIN) claudeLogin = undefined;
    }
    // An AGY login AgentMux added runs in a user folder of its own, but shares its conversations with
    // AGY's own login, so the session profile is the same.
    const agyLogin = agent.provider === 'antigravity' && process.platform === 'win32' ? agyLoginOf(env) : undefined;
    const agyOther = agyLogin !== WINDOWS_LOGIN ? agyLogin : undefined;
    const otherLogin = Boolean(loginScope || claudeLogin || agyOther);
    const accountBlock = (block: ReturnType<typeof activeBlock>) => loginBlock(block, otherLogin);
    const existing = accountBlock(activeBlock(state,agent.provider,requested,Date.now(),profile));
    const authOverride = refreshAuth && existing && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(existing.failure.code);
    // A native profile keyed before the official endpoint was ignored is the same profile.
    const sameProfile = agent.executionProfile === profile || (account.kind === 'default' && agent.executionProfile === legacyProfileKey(agent.provider, env));
    if (agent.nativeSessionId && agent.executionProfile && !sameProfile) {
      return {profile,failure:makeFailure('SESSION_NOT_FOUND','preflight','runtime','Execution profile changed; inspect old session and explicitly start a new native session')};
    }
    if (existing && !authOverride) return {profile,failure:blockAsPreflight(existing)};
    if (loginScope) {
      const limited = activeBlock(state,agent.provider,requested,Date.now(),loginScope);
      const loginAuth = refreshAuth && limited && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(limited.failure.code);
      if (limited && !loginAuth) return {profile:loginScope,failure:blockAsPreflight(limited)};
    }
    let turnEnv = env;
    if (codexLogin) {
      try { turnEnv = await codexLoginEnvironment(codexLogin, env); }
      catch (error) {
        return {profile:loginScope,failure:withCodexLoginAction(codexLogin,makeFailure('AUTH_REQUIRED','preflight','runtime',
          'Codex account ' + codexLogin + ' could not be used (' + (error as Error).message + ').'))};
      }
    }
    const deadline = Date.now() + 30_000;
    const native = transportFor(agent.provider, agent.orchestrator) !== 'cli';
    const login = {native,env:turnEnv,profile:loginScope ?? profile};
    let probe = await this.registry.preflight(agent.provider,{refresh:refreshAuth,...login});
    // Only read-only probes may retry; a native model turn is never replayed.
    for (let i=0; probe.failure?.retryable && i<2; i++) {
      const sleep = Math.max(1000 * 2**i, probe.failure.retryAt ? Date.parse(probe.failure.retryAt)-Date.now() : 0);
      if (Date.now()+sleep+9000 > deadline) break;
      const live = (await this.readBeforeLaunch()).jobs[jobId];
      if (!live || live.cancelRequestedAt || live.status !== 'running') break;
      await delay(sleep);
      probe = await this.registry.preflight(agent.provider,{refresh:true,...login});
    }
    if (codexLogin && probe.failure && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(probe.failure.code)) {
      return {profile:loginScope,failure:withCodexLoginAction(codexLogin,{...probe.failure,message:'Codex account ' + codexLogin + ' is signed out.'})};
    }
    // The Claude Code login is not needed to run a turn under another one. Codex's and AGY's probe
    // already ran as the selected login.
    if (probe.failure && !(claudeLogin && probe.failure.code === 'AUTH_REQUIRED')) return {profile,failure:probe.failure};
    if (account.kind === 'isolated') {
      const identity = await verifyAccountIdentity(this.store, account, probe.health.executable!, env);
      if (identity.state !== 'verified') {
        const detail = identity.state === 'drift'
          ? 'This account directory is signed in as a different account; restore the original login or create a new profile.'
          : 'The selected profile did not confirm a subscription login.';
        return {profile,failure:makeFailure('AUTH_REQUIRED','preflight','probe',detail)};
      }
    }
    let model = requested;
    try {
      // Native transports receive a model already resolved against the agent's own catalog at spawn.
      if (transportFor(agent.provider) === 'cli') model = await resolveProviderModel(agent.provider,requested,probe.health.executable);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const diagnosed = classifyFailure({provider:agent.provider,exception:message,phase:'preflight'});
      return {profile,failure:diagnosed.code === 'PROVIDER_FAILED' ? makeFailure('MODEL_UNAVAILABLE','preflight','probe',message) : diagnosed};
    }
    const block = accountBlock(activeBlock(await this.readBeforeLaunch(),agent.provider,model,Date.now(),profile));
    if (block && !(refreshAuth && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(block.failure.code) && (probe.health.auth === 'ready' || agent.provider === 'antigravity'))) return {profile,failure:blockAsPreflight(block)};
    if (claudeLogin) {
      try { turnEnv = await claudeLoginEnvironment(claudeLogin, env); }
      catch (error) {
        return {profile:loginProfile(profile, claudeLogin),failure:withClaudeLoginAction(claudeLogin,makeFailure('AUTH_REQUIRED','preflight','runtime',
          'Claude account ' + claudeLogin + ' could not be used (' + (error as Error).message + ').'))};
      }
    }
    const observed = account.kind==='default' && agent.provider==='claude' && probe.health.executable
      ? await nativeDefaultUsageScope(this.store, account, probe.health.executable, env, turnEnv).catch(() => undefined) : undefined;
    const claudeScope = claudeLogin ? observed?.scope ?? loginProfile(profile, claudeLogin) : undefined;
    if (claudeLogin && observed?.state === 'required') {
      return {profile:claudeScope,failure:withClaudeLoginAction(claudeLogin,makeFailure('AUTH_REQUIRED','preflight','probe',
        'Claude account ' + claudeLogin + ' is signed out.'))};
    }
    // A limit belongs to the selected login. Session continuity still uses
    // the unchanged native profile. Keep the old login's cooldown on return.
    const limitScope = agyLogin ? profile + ':' + agyLogin : loginScope ?? claudeScope ?? observed?.scope;
    if (limitScope) {
      const limited = activeBlock(await this.readBeforeLaunch(),agent.provider,model,Date.now(),limitScope);
      if (limited && !(otherLogin && refreshAuth && ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(limited.failure.code))) return {profile:limitScope, failure:blockAsPreflight(limited)};
    }
    return { env:turnEnv,profile,quotaProfile:observed?.scope,limitScope,executable:probe.health.executable,model,authMethod:probe.health.authMethod,version:probe.health.version,
      claudeStreamInput: agent.provider === 'claude' && probe.health.capabilities?.stream_input === 'advertised',
      // Claude Code stops before it continues another account's session. The user chose this account
      // in AgentMux, so it goes on, but never onto an API key, which is billed apart from the plan.
      claudeAccountSwitch: claudeChosen && probe.health.capabilities?.account_switch === 'advertised' &&
        observed?.state === 'verified' && !observed.apiKey,
      ...(codexLogin ? {codexLogin} : {}), ...(claudeLogin ? {claudeLogin} : {}), ...(agyOther ? {agyLogin: agyOther} : {}) };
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

  private async recordFailure(agentId: string,jobId: string,failure: ProviderFailure,prompt: string,checkpoint: JobCheckpoint,profile?:string): Promise<void> {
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
      const scope = profile ?? job.executionProfile;
      if ((!agent.accountId || scope) && !activeBlock(state,agent.provider,agent.model,Date.now(),scope))
        rememberFailure(state,agent.provider,agent.model,failure,Date.now(),scope);
    });
  }

  /** Worker processes kept open for their next turn, busy or idle. */
  openWorkerCount():number{
    return Object.values(this.transports).reduce((n,t)=>n+(t?.openCount?.()??0),0);
  }

  /** Idle stop is deliberately not a forced cancellation. Queued requests
   * arriving just after this check stay persisted for the next broker. The idle worker processes
   * kept for the next turn are closed; how many is returned. */
  async prepareIdleStop():Promise<false|{closedWorkers:number}>{
    if(this.closing)return false;
    this.closing=true;
    try{
      const state=await this.store.load();
      if(this.activeCount()>0||this.usageProbes.size>0||Object.values(state.jobs).some(job=>isPendingJob(job)&&this.ownsQueued(job))||this.queueDelivery.active||this.queueDelivery.pending(state)){
        this.closing=false;return false;
      }
      if(this.scanTimer)clearInterval(this.scanTimer);
      if(this.deliveryTimer)clearInterval(this.deliveryTimer);
      const closedWorkers=this.openWorkerCount();
      await Promise.all(Object.values(this.transports).map(t=>t?.closeAll().catch(()=>undefined)));
      return {closedWorkers};
    }catch(error){this.closing=false;throw error;}
  }

  async shutdown(reason = 'Execution owner shut down'): Promise<void> {
    this.closing = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.deliveryTimer) clearInterval(this.deliveryTimer);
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

/** Whether a promise settles within ms. */
function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => { clearTimeout(timer); resolve(true); };
    promise.then(done, done);
  });
}

/** The turn of this worker before `job`, when it was canceled after it launched: a copy. */
function previousCanceledTurn(state: AgentmuxState, job: AgentJob): AgentJob | undefined {
  let previous: AgentJob | undefined;
  for (const other of Object.values(state.jobs)) {
    if (other.id === job.id) break;
    if (other.agentId === job.agentId && other.startedAt) previous = other;
  }
  return previous?.status === 'canceled' && previous.checkpoint?.launchAttempted ? structuredClone(previous) : undefined;
}

/** What every worker is told before its first task, in the task itself: AGY shows a worker no MCP server
 * instructions (only lazy tool names), so this is the one place all three agents read. Without it workers
 * mailed their result to the parent as well (the host read it twice) and AGY wrote for its IDE: a quarter
 * of what AGY workers returned was file:// link targets. A resumed session has already read it. */
export const WORKER_BRIEF =
  '[AgentMux: you are a worker. Your final answer goes to the agent that started you, not to a person or an IDE, ' +
  'and reaches it by itself when your turn ends. Make it self-contained and to the point, and cite files as path:line, not as file:// links. ' +
  'Use message_send to "parent" only to ask something you cannot go on without, or when the task asks for updates; never to send your result.]\n\n';

/** A CLI session keeps the request of a canceled turn but not its unfinished answer (Claude Code, tried
 * on Windows). The next turn says so, with what AgentMux captured of that answer. */
function canceledTurnNote(previous: AgentJob): string {
  const partial = previous.checkpoint?.partialResponse?.trim();
  return '[AgentMux: your previous turn was canceled before it finished.' + (partial
    ? ' This session did not keep what you had written so far, which was:]\n' + partial.slice(-4096) + '\n[End of the canceled turn.]'
    : ']') + '\n\n';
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
  private events: { type: 'provider.tool_started' | 'provider.tool_completed' | 'provider.progress' | 'permission.resolved'; detail: Record<string, string | number | boolean | null> }[] = [];
  private readonly denials: string[] = [];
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
    this.schedule();
  }

  /** Record how a permission request was answered; denials become the job's warnings. */
  permission(request: PermissionRequest, answer: PermissionAnswer): PermissionAnswer['decision'] {
    const label = redactDiagnostic(request.toolCall.title ?? request.toolCall.kind ?? 'tool', 120);
    this.events.push({ type: 'permission.resolved', detail: { provider: this.agent.provider, label, allowed: answer.allowed, reason: answer.reason,
      ...(request.toolCall.kind ? { toolKind: request.toolCall.kind } : {}) } });
    if (!answer.allowed && this.denials.length < 5) this.denials.push(label + ' (' + answer.reason + ')');
    this.schedule();
    return answer.decision;
  }

  deniedActions(): readonly string[] {
    return this.denials;
  }

  denialWarnings(): string[] {
    if (!this.denials.length) return [];
    const ending = this.agent.provider === 'antigravity' ? ' AGY ends its turn when a request is denied, so its answer may be missing.' : '';
    return ['AgentMux denied what ' + this.agent.access + ' access does not cover: ' + this.denials.join('; ') + '.' + ending];
  }

  private schedule(): void {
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
      if (activity) job.activity = { ...activity, at };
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

function agentEnvironment(agent: AgentSession, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Without the variables of the host session this process came from (also with AGENTMUX_EXECUTION=local),
  // the broker's own credentials (a worker's AgentMux server reads the token file) and any worker identity.
  const env = withoutHostSession(base);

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
  return ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(failure.code) && !failure.action
    ? {...failure,action:loginHint(provider)+'; then use recover.'} : failure;
}
/** A limit or sign-in block on the session profile belongs to the Claude Code or Codex app login,
 * not to another login selected for the turn. */
function loginBlock<T extends { failure: ProviderFailure }>(block: T | undefined, otherLogin: boolean): T | undefined {
  return block && !(otherLogin && ['QUOTA_EXHAUSTED','RATE_LIMITED','AUTH_REQUIRED','AUTH_EXPIRED','BILLING_ERROR'].includes(block.failure.code)) ? block : undefined;
}

/** Never point an AgentMux Codex login at `codex login`, which signs in the Codex app's own one. */
function withCodexLoginAction(id: string, failure: ProviderFailure): ProviderFailure {
  return ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(failure.code)
    ? {...failure,action:'Sign in to Codex account '+id+' again from the tray (or agentmux accounts enroll codex '+id+'), or agentmux accounts switch codex default; then use recover.'} : failure;
}
/** Nor an AgentMux Claude login at `claude auth login`, which signs in the Claude Code login. */
function withClaudeLoginAction(id: string, failure: ProviderFailure): ProviderFailure {
  return ['AUTH_REQUIRED','AUTH_EXPIRED'].includes(failure.code)
    ? {...failure,action:'Sign in to Claude account '+id+' again from the tray (or agentmux accounts enroll claude '+id+'), or agentmux accounts switch claude default; then use recover.'} : failure;
}
/** Nor an AgentMux AGY login at `agy login`, which signs in AGY's own Windows login. */
function withAgyLoginAction(id: string, failure: ProviderFailure): ProviderFailure {
  if (!['AUTH_REQUIRED','AUTH_EXPIRED'].includes(failure.code)) return failure;
  return {...failure,action:id === LEGACY_FILE_LOGIN
    ? 'Add the account again from the tray (or agentmux accounts enroll agy), or agentmux accounts switch agy windows; then use recover.'
    : 'Sign in to AGY account '+id+' again from the tray (or agentmux accounts enroll agy '+id+'), or agentmux accounts switch agy windows; then use recover.'};
}
function automaticSubscriptionSafe(provider: ProviderName): boolean {
  const forbidden = provider === 'codex'
    ? ['OPENAI_API_KEY','OPENAI_BASE_URL','AZURE_OPENAI_API_KEY','CODEX_API_KEY']
    : provider === 'claude'
      ? ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY']
      : ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_GENAI_USE_VERTEXAI'];
  return !forbidden.some(key=>Boolean(process.env[key]));
}

function registeredAgents(registry: AgentRegistry | undefined): RegisteredAgent[] {
  return Object.values(registry?.agents ?? {}).filter((a): a is RegisteredAgent => Boolean(a));
}
