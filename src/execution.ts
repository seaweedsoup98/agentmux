import { randomUUID } from 'node:crypto';
import { JobRuntime } from './runtime.js';
import { StateStore } from './state.js';
import type {
  ExecutionController,
  ExecutionOwner,
  ExecutionRequest,
  ExecutionStatus,
  ProviderName,
} from './types.js';
import type { ProviderHealthOptions } from './provider-health.js';

export class LocalExecutionController implements ExecutionController {
  readonly owner: ExecutionOwner;
  private readonly runtime: JobRuntime;

  constructor(store: StateStore) {
    this.owner = {
      pid: process.pid,
      instanceId: 'm_' + randomUUID().replaceAll('-', '').slice(0, 12),
      persistent: false,
      mode: 'local',
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    };
    this.runtime = new JobRuntime(store, this.owner);
  }

  async submit(request: ExecutionRequest): Promise<void> {
    await this.runtime.submit(request);
  }

  steer(messageId: string) { return this.runtime.steer(messageId); }
  async signalDelivery(): Promise<void> { void this.runtime.deliverQueued(); }

  async cancel(jobId: string, waitMs?: number): Promise<void> {
    this.runtime.cancel(jobId);
    if (waitMs) await this.runtime.waitForRun(jobId, waitMs);
  }

  async closeAgents(agentIds: string[], waitMs?: number): Promise<void> {
    await this.runtime.closeAgents(agentIds, waitMs);
  }

  async status(): Promise<ExecutionStatus> {
    return {
      mode: 'local',
      owner: this.owner,
      activeJobs: this.runtime.activeCount(),
    };
  }

  async providers(options:ProviderHealthOptions={}) { return this.runtime.providers(options); }

  async models(provider:ProviderName,query?:string) { return this.runtime.models(provider,query); }

  async shutdown(): Promise<void> {
    await this.runtime.shutdown('Canceled because agentmux MCP host shut down');
  }
}
