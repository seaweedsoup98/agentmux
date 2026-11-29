import { ProcessRunner } from './process.js';
import { getProvider } from './providers.js';
import { appendEvent } from './events.js';
import { StateStore } from './state.js';
import { isPendingJob } from './types.js';
import type {
  AgentSession,
  ExecutionOwner,
  ExecutionRequest,
  RunRequest,
} from './types.js';

export class JobRuntime {
  private scanning = false;
  private closing = false;
  private scanTimer?: ReturnType<typeof setInterval>;
  private readonly scheduled = new Set<string>();

  constructor(
    private readonly store: StateStore,
    readonly owner: ExecutionOwner,
    private readonly runner = new ProcessRunner(),
  ) {}

  activeCount(): number {
    return Math.max(this.runner.activeCount(), this.scheduled.size);
  }

  cancel(jobId: string): boolean {
    return this.runner.cancel(jobId);
  }

  startScheduler(): void {
    if (this.scanTimer || this.closing) return;
    this.scanTimer = setInterval(() => { void this.scan(); }, 500);
    this.scanTimer.unref();
    void this.scan();
  }

  /** Submission acknowledges a job already stored by the manager, not provider receipt. */
  async submit(request: ExecutionRequest): Promise<void> {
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
      for (const job of Object.values(state.jobs)) {
        if (job.status === 'running' && job.ownerInstanceId === this.owner.instanceId &&
            (job.cancelRequestedAt || state.agents[job.agentId]?.status === 'stopped')) this.runner.cancel(job.id);
      }
      const seen = new Set<string>();
      // Insertion order is preserved by the JSON store and transactions.
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'queued' || seen.has(job.agentId)) continue;
        seen.add(job.agentId);
        const agent = state.agents[job.agentId];
        if (!agent || agent.status === 'stopped' || agent.recoveryRequired || !job.request ||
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

    try {
      const prepared = await this.store.transaction((state) => {
        const agent = state.agents[agentId];
        const job = state.jobs[jobId];
        if (!agent || !job || agent.status === 'stopped' || agent.recoveryRequired || !isPendingJob(job) || job.startedAt || this.closing) return undefined;
        if (job.agentId !== agent.id || (agent.activeJobId && agent.activeJobId !== job.id)) return undefined;
        if (job.status === 'queued') {
          if (!job.request || !this.ownsQueued(job)) return undefined;
          const head = Object.values(state.jobs).find((other) => other.agentId === agentId && other.status === 'queued');
          if (head?.id !== job.id) return undefined;
          if (!firstRun && !agent.nativeSessionId) {
            job.status = 'failed';
            job.finishedAt = new Date().toISOString();
            job.error = 'Previous turn did not produce a resumable session';
            job.request = undefined;
            if (agent.activeJobId === job.id) agent.activeJobId = undefined;
            agent.status = 'error';
            agent.error = job.error;
            appendEvent(state, { type: 'job.failed', createdAt: job.finishedAt, teamId: agent.teamId, agentId, jobId, detail: { error: job.error } });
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
        appendEvent(state, {
          type: 'job.started',
          createdAt: job.startedAt,
          teamId: agent.teamId,
          agentId: agent.id,
          jobId: job.id,
        });
        if (job.messageId) {
          const message = state.messages[job.messageId];
          if (message) {
            message.wokenAt = job.startedAt;
            appendEvent(state, { type: 'message.woken', createdAt: job.startedAt, teamId: agent.teamId, agentId, actorAgentId: message.fromAgentId, jobId, messageId: message.id });
          }
        }
        if (job.delegationId) {
          const delegation = state.delegations[job.delegationId];
          if (delegation?.status === 'pending') {
            delegation.status = 'active';
            delegation.acceptedAt = job.startedAt;
            delegation.updatedAt = job.startedAt;
            appendEvent(state, { type: 'delegation.accepted', createdAt: job.startedAt, teamId: agent.teamId, agentId, actorAgentId: delegation.fromAgentId, jobId, messageId: job.messageId, detail: { delegationId: delegation.id, automatic: true } });
          }
        }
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
              this.runner.cancel(jobId);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            checking = false;
          });
      }, 250);
      cancelMonitor?.unref();

      const provider = getProvider(prepared.provider);
      const runRequest: RunRequest = {
        prompt,
        cwd: prepared.cwd,
        model: prepared.model,
        effort: prepared.effort,
        access: prepared.access,
      };
      const command = firstRun
        ? provider.start(runRequest)
        : provider.resume(runRequest, prepared.nativeSessionId as string);
      command.env = agentEnvironment(prepared);
      // Nested MCP hosts must use the same state, even with a custom StateStore.
      command.env.AGENTMUX_STATE_PATH = this.store.path;

      const recentProgress = new Map<string, number>();
      const processResult = await this.runner.run(
        jobId,
        command,
        provider.parseProgressLine
          ? async (line) => {
              const updates = provider.parseProgressLine?.(line) ?? [];
              for (const update of updates) {
                const key = JSON.stringify([
                  update.kind,
                  update.label,
                  update.state,
                  update.detail,
                ]);
                const nowMs = Date.now();
                const previous = recentProgress.get(key) ?? 0;
                if (nowMs - previous < 1000) continue;
                recentProgress.set(key, nowMs);

                await this.store.transaction((state) => {
                  const liveAgent = state.agents[agentId];
                  const liveJob = state.jobs[jobId];
                  if (
                    !liveAgent ||
                    !liveJob ||
                    liveJob.status !== 'running' ||
                    liveJob.ownerInstanceId !== this.owner.instanceId
                  ) {
                    return;
                  }

                  const detail = {
                    provider: prepared.provider,
                    ...(update.label ? { label: update.label } : {}),
                    ...(update.state ? { state: update.state } : {}),
                    ...(update.detail ?? {}),
                  };
                  appendEvent(state, {
                    type:
                      update.kind === 'tool_started'
                        ? 'provider.tool_started'
                        : update.kind === 'tool_completed'
                          ? 'provider.tool_completed'
                          : 'provider.progress',
                    createdAt: new Date().toISOString(),
                    teamId: liveAgent.teamId,
                    agentId: liveAgent.id,
                    jobId: liveJob.id,
                    detail,
                  });
                });
              }
            }
          : undefined,
        prepared.timeoutMs,
      );
      const parsed = provider.parse(processResult.stdout);

      await this.store.transaction((state) => {
        const agent = state.agents[agentId];
        const job = state.jobs[jobId];
        if (!agent || !job) return;
        if (job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId || agent.activeJobId !== jobId) return;
        const canceled = Boolean(job.cancelRequestedAt || agent.status === 'stopped');

        if (parsed.nativeSessionId) agent.nativeSessionId = parsed.nativeSessionId;
        job.nativeSessionId = parsed.nativeSessionId;
        const ok = !canceled && !processResult.timedOut && !processResult.failure && processResult.exitCode === 0 && parsed.success;
        job.exitCode = processResult.exitCode;
        job.response = parsed.response;
        job.stderr = tail(processResult.stderr, 8192);
        job.finishedAt = new Date().toISOString();
        job.status = canceled ? 'canceled' : ok ? 'succeeded' : 'failed';
        job.request = undefined;
        job.waitingFor = undefined;
        job.waitUntil = undefined;
        job.error = canceled ? (job.error ?? 'Canceled by agentmux') : ok
          ? undefined
          : processResult.timedOut
            ? 'Provider execution deadline exceeded'
            : processResult.failure ?? parsed.error ??
            tail(processResult.stderr, 2048) ??
            'Provider exited without a successful terminal result';

        if (agent.status !== 'stopped') agent.status = ok || (canceled && agent.nativeSessionId) ? 'idle' : 'error';
        agent.activeJobId = undefined;
        agent.updatedAt = job.finishedAt;
        agent.error = job.error;
        appendEvent(state, {
          type: canceled ? 'job.canceled' : ok ? 'job.succeeded' : 'job.failed',
          createdAt: job.finishedAt,
          teamId: agent.teamId,
          agentId: agent.id,
          jobId: job.id,
          detail: ok
            ? { exitCode: processResult.exitCode ?? 0 }
            : { error: (job.error ?? 'unknown').slice(0, 2048) },
        });
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const message = providerFailureMessage(failureProvider, raw);
      await this.recordFailure(agentId, jobId, message).catch(() => undefined);
    } finally {
      if (cancelMonitor) clearInterval(cancelMonitor);
    }
  }

  private async recordFailure(
    agentId: string,
    jobId: string,
    message: string,
  ): Promise<void> {
    await this.store.transaction((state) => {
      const agent = state.agents[agentId];
      const job = state.jobs[jobId];
      if (!agent || !job) return;
      if (job.status !== 'running' || job.ownerInstanceId !== this.owner.instanceId || agent.activeJobId !== jobId) return;
      const canceled = Boolean(job.cancelRequestedAt || agent.status === 'stopped');
      job.status = canceled ? 'canceled' : 'failed';
      job.error = canceled ? (job.error ?? 'Canceled by agentmux') : message;
      job.request = undefined;
      job.waitingFor = undefined;
      job.waitUntil = undefined;
      job.finishedAt = new Date().toISOString();
      if (agent.status !== 'stopped') agent.status = canceled && agent.nativeSessionId ? 'idle' : 'error';
      agent.activeJobId = undefined;
      agent.updatedAt = job.finishedAt;
      agent.error = job.error;
      appendEvent(state, {
        type: canceled ? 'job.canceled' : 'job.failed',
        createdAt: job.finishedAt,
        teamId: agent.teamId,
        agentId: agent.id,
        jobId: job.id,
        detail: { error: message.slice(0, 2048) },
      });
    });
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
        if (job.status === 'unknown') agent.recoveryRequired = true;
        if (agent.status !== 'stopped') agent.status = agent.recoveryRequired || !agent.nativeSessionId ? 'error' : 'idle';
        agent.activeJobId = undefined;
        agent.updatedAt = now;
        agent.error = agent.nativeSessionId ? undefined : reason;
      }
    });
  }
}

function agentEnvironment(agent: AgentSession): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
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

function tail(value: string, max: number): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(-max) : undefined;
}


function providerFailureMessage(
  provider: AgentSession['provider'] | undefined,
  message: string,
): string {
  if (!provider) return message;

  if (/ENOENT|not found|not recognized as an internal or external command/i.test(message)) {
    const name =
      provider === 'claude'
        ? 'Claude Code'
        : provider === 'antigravity'
          ? 'Antigravity'
          : 'Codex';
    return name + ' CLI is not available on PATH. Run "agentmux doctor" and install or select another provider. Original error: ' + message;
  }

  if (/auth|login|log in|sign in|unauthorized|401|credential/i.test(message)) {
    const hint =
      provider === 'claude'
        ? 'claude auth login'
        : provider === 'codex'
          ? 'codex login'
          : 'run agy interactively once to sign in';
    return message + ' Authentication may be required; try: ' + hint;
  }

  return message;
}
