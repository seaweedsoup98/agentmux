import { randomUUID } from 'node:crypto';
import { BrokerExecutionController } from './broker-client.js';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctorProviders } from './doctor.js';
import { initializeE2EWorkspace } from './e2e-workspace.js';
import { AgentManager } from './manager.js';
import { StateStore } from './state.js';
import { PROVIDERS, type AgentJob, type ProviderName } from './types.js';

interface CaseResult {
  name: string;
  ok: boolean;
  durationMs: number;
  detail?: string;
  evidence?: {
    agentId: string;
    jobIds: string[];
    nativeSessionId: string;
    parentAgentId?: string;
    parentJobId?: string;
    messageIds?: string[];
    delegationId?: string;
    eventSeqs?: number[];
  };
}

interface ProviderReport {
  provider: ProviderName;
  available: boolean;
  state: string;
  auth: string;
  version?: string;
  error?: string;
}

const args = process.argv.slice(2);
const liveMcp = args.includes('--mcp');
const matrix = args.includes('--matrix') || liveMcp;
const includeSame = args.includes('--include-same');
const explicitProviders = parseProviders(args);
const codexModel = process.env.AGENTMUX_E2E_CODEX_MODEL?.trim() || undefined;
const delayMs = Math.max(
  0,
  Number.parseInt(process.env.AGENTMUX_E2E_DELAY_MS ?? '', 10) || 2_000,
);
const timeoutMs = Math.max(
  30_000,
  Number.parseInt(process.env.AGENTMUX_E2E_TIMEOUT_MS ?? '', 10) || 5 * 60_000,
);

const health = await doctorProviders();
const providers: ProviderReport[] = health.map((item) => ({
  provider: item.provider,
  available: item.available,
  state: item.state,
  auth: item.auth,
  version: item.version,
  error: item.error,
}));

const selected = explicitProviders ??
  health
    .filter((item) => item.installed && item.state !== 'auth_required')
    .map((item) => item.provider);

const unavailableSelected = selected.filter(
  (provider) => !health.find((item) => item.provider === provider)?.installed,
);
const authRequiredSelected = selected.filter(
  (provider) =>
    health.find((item) => item.provider === provider)?.state === 'auth_required',
);

const root = await mkdtemp(join(tmpdir(), 'agentmux-real-e2e-'));
const cwd = join(root, 'workspace');
const statePath = join(root, 'state.json');
await mkdir(cwd);
await initializeE2EWorkspace(cwd);
const store = new StateStore(statePath);
if (liveMcp) process.env.AGENTMUX_BROKER_IDLE_MS = '1000';
const external = await AgentManager.create(store, undefined, liveMcp ? await BrokerExecutionController.create(statePath) : undefined);
const cases: CaseResult[] = [];
const managers = new Set<AgentManager>([external]);
let lastCallAt = 0;

try {
  for (const provider of unavailableSelected) {
    cases.push({
      name: provider + ':availability',
      ok: false,
      durationMs: 0,
      detail: 'Provider CLI is unavailable: ' +
        (health.find((item) => item.provider === provider)?.error ?? 'unknown'),
    });
  }

  for (const provider of authRequiredSelected) {
    const item = health.find((entry) => entry.provider === provider);
    cases.push({
      name: provider + ':auth',
      ok: false,
      durationMs: 0,
      detail:
        'Provider authentication is required. ' +
        (item?.loginHint ? 'Run: ' + item.loginHint : ''),
    });
  }

  for (const provider of liveMcp ? [] : selected) {
    if (
      unavailableSelected.includes(provider) ||
      authRequiredSelected.includes(provider)
    ) {
      continue;
    }
    await runCase(provider + ':spawn-resume', async () => {
      await pace();
      const spawned = await external.spawn({
        provider,
        model: modelFor(provider),
        prompt:
          'Connection test only. Do not call tools, read files, or modify files. ' +
          'Reply with exactly: AGENTMUX_E2E_OK',
        cwd,
        access: 'read-only',
        workspace: 'shared',
      });
      const first = await waitJob(external, spawned.job.id);
      requireResponse(first, 'AGENTMUX_E2E_OK');

      await pace();
      const followUp = await external.send(
        spawned.agent.id,
        'Reply with exactly: AGENTMUX_E2E_RESUME_OK',
      );
      const resumed = await waitJob(external, followUp.id);
      requireResponse(resumed, 'AGENTMUX_E2E_RESUME_OK');
      if (!first.nativeSessionId || resumed.nativeSessionId !== first.nativeSessionId) {
        throw new Error('The follow-up did not use the initial native session ID');
      }
      return { agentId: spawned.agent.id, jobIds: [first.id, resumed.id], nativeSessionId: first.nativeSessionId };
    });
  }

  if (liveMcp && selected.length < (includeSame ? 1 : 2)) cases.push({ name: 'mcp:provider-count', ok: false, durationMs: 0, detail: includeSame ? 'Select at least one installed provider' : 'Select at least two installed providers' });
  if (matrix) {
    for (const parentProvider of selected) {
      if (
        unavailableSelected.includes(parentProvider) ||
        authRequiredSelected.includes(parentProvider)
      ) continue;
      for (const childProvider of selected) {
        if (
          (!includeSame && parentProvider === childProvider) ||
          unavailableSelected.includes(childProvider) ||
          authRequiredSelected.includes(childProvider)
        ) {
          continue;
        }

        if (liveMcp) {
          await runCase(parentProvider + '->' + childProvider + ':live-mcp-roundtrip', () => verifyLivePair(parentProvider, childProvider));
          continue;
        }
        await runCase(
          parentProvider + '->' + childProvider + ':nested-delegation',
          async () => {
            await pace();
            const parent = await external.spawn({
              provider: parentProvider,
              model: modelFor(parentProvider),
              prompt:
                'Connection test only. Do not call tools, read files, or modify files. ' +
                'Reply with exactly: AGENTMUX_PARENT_OK',
              cwd,
              access: 'read-only',
              workspace: 'shared',
            });
            requireResponse(
              await waitJob(external, parent.job.id),
              'AGENTMUX_PARENT_OK',
            );

            const parentManager = await AgentManager.create(
              new StateStore(statePath),
              parent.agent.id,
            );
            managers.add(parentManager);

            await pace();
            const child = await parentManager.spawn({
              provider: childProvider,
              model: modelFor(childProvider),
              prompt:
                'Connection test only. Do not call tools, read files, or modify files. ' +
                'Reply with exactly: AGENTMUX_CHILD_OK',
              cwd,
              access: 'read-only',
              workspace: 'shared',
            });
            requireResponse(
              await waitJob(external, child.job.id),
              'AGENTMUX_CHILD_OK',
            );

            if (child.agent.parentAgentId !== parent.agent.id) {
              throw new Error('Nested child parent identity was not preserved');
            }
            if (!child.agent.teamId) {
              throw new Error('Nested child did not inherit/create a team');
            }

            await pace();
            const delegated = await parentManager.delegate(
              child.agent.id,
              'Connection test delegation. Reply with exactly: AGENTMUX_DELEGATE_OK',
              true,
            );
            if (!delegated.wakeJob) {
              throw new Error(
                'Delegation did not wake target: ' +
                  (delegated.wakeError ?? 'unknown'),
              );
            }
            requireResponse(
              await waitJob(external, delegated.wakeJob.id),
              'AGENTMUX_DELEGATE_OK',
            );

            const childManager = await AgentManager.create(
              new StateStore(statePath),
              child.agent.id,
            );
            managers.add(childManager);
            const completed = await childManager.completeDelegation(
              delegated.delegation.id,
              'E2E delegation complete',
            );
            if (completed.status !== 'completed') {
              throw new Error('Delegation did not reach completed state');
            }
          },
        );
      }
    }
  }
} finally {
  let preserveRoot = false;
  if (liveMcp) {
    // The state is disposable; never terminate sessions outside it.
    const beforeCleanup = await store.load();
    const unknownAgents = new Set(Object.values(beforeCleanup.jobs)
      .filter((job) => job.status === 'unknown').map((job) => job.agentId));
    preserveRoot = unknownAgents.size > 0;
    for (const agent of await external.list()) {
      if (!unknownAgents.has(agent.id)) await external.kill(agent.id).catch(() => undefined);
    }
    const state = await store.load();
    const pending = Object.values(state.jobs).filter((job) => job.status === 'running' || job.status === 'queued');
    if (pending.length) {
      const result = await external.wait(pending.map((job) => job.id), 10000).catch(() => undefined);
      preserveRoot ||= !result || result.timedOut;
    }
    if (preserveRoot) console.error('Retaining E2E state for recovery: ' + root);
  }
  for (const manager of managers) {
    await manager.shutdown().catch(() => undefined);
  }
  if (!preserveRoot) await rm(root, { recursive: true, force: true }).catch(() => undefined);
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  matrix,
  liveMcp,
  includeSame,
  delayMs,
  timeoutMs,
  selectedProviders: selected,
  codexModel,
  providers,
  cases,
  passed: cases.filter((item) => item.ok).length,
  failed: cases.filter((item) => !item.ok).length,
};

process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (report.failed > 0 || selected.length === 0) process.exitCode = 1;

async function runCase(name: string, run: () => Promise<CaseResult['evidence'] | void>): Promise<void> {
  const started = Date.now();
  try {
    const evidence = await run();
    cases.push({ name, ok: true, durationMs: Date.now() - started, ...(evidence ? { evidence } : {}) });
  } catch (error) {
    cases.push({
      name,
      ok: false,
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

async function pace(): Promise<void> {
  const remaining = lastCallAt + delayMs - Date.now();
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  lastCallAt = Date.now();
}

function modelFor(provider: ProviderName): string | undefined {
  return provider === 'codex' ? codexModel : undefined;
}

async function waitJob(
  manager: AgentManager,
  jobId: string,
): Promise<AgentJob> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Timed out waiting for job ' + jobId);
    const result = await manager.wait(
      [jobId],
      Math.min(60_000, remaining),
    );
    const job = result.jobs[0];
    if (!job) throw new Error('Missing job result: ' + jobId);
    if (!result.timedOut) {
      if (job.status !== 'succeeded') {
        throw new Error(job.error ?? 'Provider job failed: ' + job.status);
      }
      return job;
    }
  }
}

function requireResponse(job: AgentJob, expected: string): void {
  if ((job.response ?? '').trim() !== expected) {
    throw new Error(
      'Unexpected provider response. Expected ' +
        JSON.stringify(expected) +
        ', got ' +
        JSON.stringify((job.response ?? '').trim()),
    );
  }
}

function parseProviders(argv: string[]): ProviderName[] | undefined {
  const index = argv.indexOf('--providers');
  if (index < 0) return undefined;

  const rawValues: string[] = [];
  for (let cursor = index + 1; cursor < argv.length; cursor += 1) {
    const value = argv[cursor];
    if (!value || value.startsWith('-')) break;
    rawValues.push(value);
  }
  if (rawValues.length === 0) {
    throw new Error('--providers requires at least one value');
  }

  const values = rawValues
    .join(',')
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const invalid = values.filter(
    (value) => !(PROVIDERS as readonly string[]).includes(value),
  );
  if (invalid.length > 0) {
    throw new Error('Unknown providers: ' + invalid.join(', '));
  }
  return [...new Set(values)] as ProviderName[];
}

/** Unlike the legacy matrix, no manager impersonates the parent or child. */
async function verifyLivePair(parentProvider: ProviderName, childProvider: ProviderName): Promise<NonNullable<CaseResult['evidence']>> {
  await pace();
  const nonce = randomUUID();
  const firstMarker = 'AGENTMUX_FIRST_' + nonce;
  const secondMarker = 'AGENTMUX_SECOND_' + nonce;
  const childPrompt = [
    'This is a live MCP test in a disposable repository. Do not modify files or run shell commands.',
    'Call the actual AgentMux whoami tool to identify your parent.',
    'Call AgentMux message_send with to_agent_id set to your parentAgentId, message exactly ' + firstMarker + ', and wake=false.',
    'Return the marker after the tool call succeeds.',
  ].join(' ');
  const followUp = [
    'Use AgentMux message_ack on the message ID in the wake prompt.',
    'Call delegation_complete with the delegation ID in the prompt and a short summary.',
    'Call message_send to your parent with message exactly ' + secondMarker + ' and wake=false.',
    'Return the marker. Do not spawn additional agents or modify files.',
  ].join(' ');
  const parent = await external.spawn({
    provider: parentProvider, model: modelFor(parentProvider), cwd, access: 'read-only', workspace: 'shared',
    timeoutMs: Math.min(7_200_000, timeoutMs),
    prompt: [
      'This is a live AgentMux MCP test. Do NOT simulate tool calls, run shell commands, or change files.',
      'Call actual AgentMux whoami; it must report managed=true.',
      'Use AgentMux spawn to create exactly one ' + childProvider + ' child in your workspace. Omit access so it inherits read-only.' +
        (modelFor(childProvider) ? ' Set its model to ' + JSON.stringify(modelFor(childProvider)) + '.' : '') +
        ' Its prompt must be: ' + JSON.stringify(childPrompt),
      'Wait for the returned job ID to succeed (repeat wait if timedOut). Use inbox with mark_read=true to receive ' + firstMarker + '.',
      'Use AgentMux delegate(to_agent_id=the child ID, wake=true) with task: ' + JSON.stringify(followUp),
      'Wait for the returned wakeJob to succeed; use inbox with mark_read=true to receive ' + secondMarker + '.',
      'Return a brief final response. Stop if an MCP call fails; never claim success without real calls.',
    ].join('\n'),
  });
  const parentResult = await waitJob(external, parent.job.id);
  const state = await store.load();
  const child = Object.values(state.agents).filter((agent) => agent.parentAgentId === parent.agent.id);
  if (child.length !== 1 || child[0].provider !== childProvider || child[0].access !== 'read-only') {
    throw new Error('Actual child spawn/identity not observed in shared state (parent job ' + parentResult.id +
      '): ' + (parentResult.response?.trim().slice(0, 500) || 'no provider response'));
  }
  const worker = child[0];
  if (!worker.teamId || worker.teamId !== state.agents[parent.agent.id].teamId) throw new Error('Team inheritance failed');
  const turns = Object.values(state.jobs).filter((job) => job.agentId === worker.id);
  if (turns.length !== 2 || turns.some((job) => job.status !== 'succeeded') ||
      !turns[0].nativeSessionId || turns[0].nativeSessionId !== turns[1].nativeSessionId) {
    throw new Error('Two successful turns with an identical native session ID are required');
  }
  const replies = Object.values(state.messages).filter((message) =>
    message.fromAgentId === worker.id && message.toAgentId === parent.agent.id && message.readAt);
  const replyIds = [firstMarker, secondMarker].map((marker) => {
    const message = replies.find((item) => item.body === marker);
    if (!message) throw new Error('Missing attributed/acknowledged reply: ' + marker);
    return message.id;
  });
  const delegation = Object.values(state.delegations).find((item) =>
    item.fromAgentId === parent.agent.id && item.toAgentId === worker.id && item.status === 'completed');
  const spawnedEvent = state.events.find((event) => event.type === 'agent.spawned' &&
    event.agentId === worker.id && event.actorAgentId === parent.agent.id);
  const completionEvent = state.events.find((event) => event.type === 'delegation.completed' &&
    event.actorAgentId === worker.id && event.detail?.delegationId === delegation?.id);
  if (!delegation || !delegation.messageId || !state.messages[delegation.messageId]?.readAt ||
      delegation.wakeJobId !== turns[1].id || !spawnedEvent || !completionEvent) {
    throw new Error('Attributed MCP delegation, wake acknowledgement, and completion evidence is incomplete');
  }
  return {
    agentId: worker.id,
    parentAgentId: parent.agent.id,
    parentJobId: parentResult.id,
    jobIds: turns.map((job) => job.id),
    nativeSessionId: turns[0].nativeSessionId,
    messageIds: [...replyIds, delegation.messageId],
    delegationId: delegation.id,
    eventSeqs: [spawnedEvent.seq, completionEvent.seq],
  };
}
