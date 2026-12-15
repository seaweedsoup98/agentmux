import { randomUUID } from 'node:crypto';
import { loadRegistry, registryPath } from './agents.js';
import { LocalExecutionController } from './execution.js';
import { inspectProviderModels } from './models.js';
import { ProviderRegistry, type ProviderHealthOptions } from './provider-health.js';
import { reconcileExecutionState, reconcileStaleWork } from './reconciliation.js';
import type { JobProgress } from './progress.js';
import type { PublicHostSession } from './host-sessions.js';
import { StateStore } from './state.js';
import { workerSpawnEnabled } from './worker-mcp.js';
import type {
  AgentDelegation,
  AgentEvent,
  AgentJob,
  AgentMessage,
  AgentSession,
  AgentTeam,
  DeliveryRoute,
  ExecutionController,
  ExecutionOwner,
  ProviderName,
} from './types.js';
import type { ManagerContext } from './manager/context.js';
import * as hosts from './manager/hosts.js';
import * as mail from './manager/mail.js';
import * as spawning from './manager/spawn.js';
import * as turns from './manager/turns.js';
import * as worktrees from './manager/worktrees.js';
import type { SpawnManyResult, SpawnOptions, TeamCreateOptions } from './manager/spawn.js';
import type { KillResult, RecoverOptions } from './manager/turns.js';
import type { EventsOptions, InboxOptions, WaitOptions } from './manager/mail.js';

export type { SpawnOptions, TeamCreateOptions } from './manager/spawn.js';
export type { KillResult, RecoverOptions } from './manager/turns.js';
export type { InboxOptions, EventsOptions } from './manager/mail.js';
export type { WorkspaceApplyOptions, WorkspaceDiffOptions } from './manager/worktrees.js';

export interface DelegationListOptions {
  teamId?: string;
  agentId?: string;
  status?: AgentDelegation['status'];
  limit?: number;
}

/** The public API. Each operation lives in a module under ./manager/ and receives a shared context in place of `this`. */
export class AgentManager {
  private mcpConnection=false;
  private readonly connectionId='h_'+randomUUID().replaceAll('-','');
  private hostSessionId=this.connectionId;
  private registering=false;
  private client?:{name:string;version?:string};
  private readonly ctx: ManagerContext;
  readonly isWorker: boolean;
  private constructor(
    private readonly store: StateStore,
    private readonly execution: ExecutionController,
    private readonly callerAgentId?: string,
    readonly workerSpawn = false,
  ) {
    this.isWorker = Boolean(callerAgentId);
    // The host fields above stay owned by this object. The modules read them (and registration
    // writes them) through these accessors, so they always see the current values.
    const manager = this;
    this.ctx = {
      store,
      execution,
      callerAgentId,
      connectionId: this.connectionId,
      get mcpConnection() { return manager.mcpConnection; },
      get hostSessionId() { return manager.hostSessionId; },
      set hostSessionId(value: string) { manager.hostSessionId = value; },
      get registering() { return manager.registering; },
      set registering(value: boolean) { manager.registering = value; },
      get client() { return manager.client; },
      attachMcp: () => this.attachMcp(),
    };
  }

  static async create(
    store = new StateStore(),
    callerAgentId = process.env.AGENTMUX_AGENT_ID || undefined,
    execution?: ExecutionController,
  ): Promise<AgentManager> {
    const controller = execution ?? new LocalExecutionController(store);
    await reconcileExecutionState(store,inProcessOwner(controller),callerAgentId);
    const workerSpawn = callerAgentId ? await workerSpawnEnabled(store.path).catch(() => false) : false;

    // An explicit empty caller disables an inherited worker identity for host sessions.
    return new AgentManager(store, controller, callerAgentId || undefined, workerSpawn);
  }

  /** Activate host mailbox semantics only for actual MCP connections.
   * Internal execution harnesses are not falsely registered as user sessions.
   */
  attachMcp():void {this.mcpConnection=true;}

  /** The MCP client of this connection, once a request names it: kept in the host session record. */
  noteClient(name:string,version?:string):void{
    if(this.client?.name===name&&this.client.version===version)return;
    this.client={name,...(version?{version}:{})};
    if(!this.mcpConnection||this.callerAgentId)return;
    void (async()=>{
      const host=(await this.store.load()).hostSessions?.[this.hostSessionId];
      if(!host||host.connectionId!==this.connectionId||(host.client===name&&host.clientVersion===version))return;
      await this.store.transaction(state=>{
        const current=state.hostSessions?.[this.hostSessionId];
        if(current?.connectionId===this.connectionId){current.client=name;current.clientVersion=version;}
      });
    })().catch(()=>undefined);
  }

  /** Readers end work whose owner is gone, so a job never shows as running after its broker died. */
  private async reconcile():Promise<void>{
    await reconcileStaleWork(this.store,inProcessOwner(this.execution)).catch(()=>undefined);
  }

  registerSession(options:{name:string;provider:ProviderName;sessionId?:string;threadId?:string}):Promise<PublicHostSession>{
    return hosts.registerSession(this.ctx,options);
  }

  async listSessions(){
    await this.reconcile();
    return hosts.listSessions(this.ctx);
  }

  async setModelDefault(provider:ProviderName,value:string|null):Promise<void>{
    if(this.callerAgentId)throw new Error('Only a host may change a user-selected worker default');
    if(value!==null&&!/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/.test(value))throw new Error('Provide a native model ID or null to clear');
    await this.store.transaction(state=>{
      const defaults=state.providerDefaults??={};
      if(value===null)delete defaults[provider];else defaults[provider]=value;
    });
  }

  async providers(options: ProviderHealthOptions = {}) {
    if (this.execution.providers) return this.execution.providers(options);
    const state = await this.store.load();
    const agentRegistry = await loadRegistry(registryPath(this.store.path)).catch(() => undefined);
    return new ProviderRegistry().all(state, await this.store.usage(state), options, agentRegistry);
  }

  async models(provider: ProviderName, query?: string) {
    return this.execution.models ? this.execution.models(provider,query) : {...await inspectProviderModels(provider, query),configuredDefault:(await this.store.load()).providerDefaults?.[provider]};
  }

  whoami(): Promise<
    | { managed: false; session?:PublicHostSession }
    | { managed: true; agent: AgentSession; team?: AgentTeam }
  > {
    return hosts.whoami(this.ctx);
  }

  createTeam(options?: TeamCreateOptions): Promise<AgentTeam> {
    return spawning.createTeam(this.ctx, options);
  }

  teamStatus(
    teamId: string,
  ): Promise<{ team: AgentTeam; members: AgentSession[] }> {
    return spawning.teamStatus(this.ctx, teamId);
  }

  teams(): Promise<AgentTeam[]> {
    return spawning.teams(this.ctx);
  }

  spawn(options: SpawnOptions): Promise<{ agent: AgentSession; job: AgentJob }> {
    return spawning.spawn(this.ctx, options);
  }

  spawnMany(options: SpawnOptions[]): Promise<SpawnManyResult[]> {
    return spawning.spawnMany(this.ctx, options);
  }

  send(agentId: string, prompt: string): Promise<AgentJob> {
    return turns.send(this.ctx, agentId, prompt);
  }

  recover(options: RecoverOptions): Promise<{agent:AgentSession;job:AgentJob}> {
    return turns.recover(this.ctx, options);
  }

  messageSend(
    toAgentId: string,
    body: string,
    wake?: boolean,
    immediate?: boolean,
  ): Promise<{ message: AgentMessage; wakeJob?: AgentJob; wakeError?: string }> {
    return mail.messageSend(this.ctx, toAgentId, body, wake, immediate);
  }

  inbox(options?: InboxOptions): Promise<AgentMessage[]> {
    return mail.inbox(this.ctx, options);
  }

  acknowledgeMessages(messageIds: string[]): Promise<AgentMessage[]> {
    return mail.acknowledgeMessages(this.ctx, messageIds);
  }

  /** Store how the results of dispatched jobs (and their workers' messages) reach this host. */
  recordDelivery(jobIds: string[], delivery: DeliveryRoute): Promise<void> {
    return mail.recordDelivery(this.ctx, jobIds, delivery);
  }

  async workspaceStatus(agentId: string) {
    await this.reconcile();
    return worktrees.workspaceStatus(this.ctx, agentId);
  }

  async workspaceDiff(agentId: string, options?: worktrees.WorkspaceDiffOptions) {
    await this.reconcile();
    return worktrees.workspaceDiff(this.ctx, agentId, options);
  }

  async workspaceApply(agentId: string, options?: worktrees.WorkspaceApplyOptions) {
    await this.reconcile();
    return worktrees.workspaceApply(this.ctx, agentId, options);
  }

  async workspaceCleanup(agentId: string, force?: boolean) {
    await this.reconcile();
    return worktrees.workspaceCleanup(this.ctx, agentId, force);
  }

  events(options?: EventsOptions): Promise<AgentEvent[]> {
    return mail.events(this.ctx, options);
  }

  async status(
    agentId: string,
  ): Promise<{ agent: AgentSession; latestJob?: AgentJob; blockedJob?: AgentJob }> {
    await this.reconcile();
    return mail.status(this.ctx, agentId);
  }

  async result(jobId: string): Promise<AgentJob> {
    await this.reconcile();
    return mail.result(this.ctx, jobId);
  }

  async wait(
    jobIds: string[],
    timeoutMs?: number,
    options?: WaitOptions,
  ): Promise<{ jobs: AgentJob[]; timedOut: boolean; progress:JobProgress[]; messages?: AgentMessage[] }> {
    await this.reconcile();
    return mail.wait(this.ctx, jobIds, timeoutMs, options);
  }

  /** Progress of jobs without waiting or marking anything read. */
  async jobProgress(jobIds: string[]): Promise<JobProgress[]> {
    await this.reconcile();
    return mail.jobProgress(this.ctx, jobIds);
  }

  async shutdown(): Promise<void> {
    await hosts.disconnectHost(this.ctx);
    await this.execution.shutdown();
  }

  runtimeStatus() {
    return mail.runtimeStatus(this.ctx);
  }

  async list(): Promise<AgentSession[]> {
    await this.reconcile();
    return mail.list(this.ctx);
  }

  /** Stop a worker for good, with the workers it started; waits up to 10 s for their processes. */
  kill(agentId: string): Promise<KillResult> {
    return turns.kill(this.ctx, agentId);
  }

  /** Stop one turn (a job, or a worker's running turn); the worker stays. Waits up to 10 s for it to end. */
  cancel(target: string): Promise<{ job: AgentJob; ended: boolean }> {
    return turns.cancel(this.ctx, target);
  }
}

/** The owner that runs in this process, whose jobs a reader here never ends: only local execution. */
function inProcessOwner(execution: ExecutionController): ExecutionOwner | undefined {
  return execution.owner?.mode === 'local' ? execution.owner : undefined;
}
