/** What `agentmux status` shows: this AgentMux, its broker, hosts still running an older one, git,
 * and every install item checked where it lives. Starts nothing. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { brokerInfo, type BrokerInfo } from '../broker-client.js';
import { agentmuxVersion } from '../broker-protocol.js';
import { checkMark } from '../readiness.js';
import { doctorGit, type CheckState, type GitHealth } from '../doctor.js';
import { hostProcessPresent } from '../host-sessions.js';
import { StateStore } from '../state.js';
import type { HostSession } from '../types.js';
import { HOST_LABELS } from './host-config.js';
import { checkItems, createInstallContext, type CheckedItem } from './items.js';
import { agentmuxCommand, currentLaunch, packageSpec, resolveRuntimeSpec, type Launch, type RuntimeSpec } from './launch.js';
import type { InstallContext, ItemState } from './types.js';

/** The command setup would register, for checks: never fails, even in an unbuilt checkout. */
export async function expectedRuntime(launch: Launch = currentLaunch()): Promise<RuntimeSpec> {
  return resolveRuntimeSpec(launch).catch((): RuntimeSpec => launch.kind === 'npx'
    ? { command: 'npx', args: ['-y', packageSpec(launch)], source: 'npx' }
    : { command: process.execPath, args: [join(launch.packageRoot, 'dist', 'index.js')], source: 'local' });
}

/** A context that only checks (status, doctor): nothing is applied through it. */
export async function inspectionContext(homeDir = homedir()): Promise<InstallContext> {
  const launch = currentLaunch();
  return createInstallContext({ homeDir, launch, runtime: await expectedRuntime(launch) });
}

/** How an item's state reads as a check: missing is optional, outdated needs setup. */
export function itemCheckState(state: ItemState): CheckState {
  return state === 'installed' ? 'ok' : state === 'missing' ? 'na' : state === 'unknown' ? 'unknown' : 'problem';
}

export interface HostProcess { id: string; name?: string; provider?: string; client?: string; pid: number; agentmuxVersion?: string }

function hostView(host: HostSession): HostProcess {
  return {
    id: host.id, pid: host.ownerPid,
    ...(host.name ? { name: host.name } : {}), ...(host.provider ? { provider: host.provider } : {}),
    ...(host.client ? { client: host.client } : {}), ...(host.agentmuxVersion ? { agentmuxVersion: host.agentmuxVersion } : {}),
  };
}

export function describeHost(host: HostProcess): string {
  const who = host.provider ? HOST_LABELS[host.provider as keyof typeof HOST_LABELS] ?? host.provider : host.client ?? 'a host';
  return who + (host.name ? ' "' + host.name + '"' : '') + ' (AgentMux pid ' + host.pid + ')';
}

/** Hosts whose AgentMux process is alive and runs another version: they were not restarted since setup. */
export async function hostsToRestart(statePath: string): Promise<HostProcess[]> {
  const state = await new StateStore(statePath).load().catch(() => undefined);
  const current = agentmuxVersion();
  return Object.values(state?.hostSessions ?? {})
    .filter((host) => hostProcessPresent(host) && host.agentmuxVersion !== current)
    .map(hostView);
}

export interface BrokerReport { info: BrokerInfo; startedBy?: HostProcess }

export async function brokerReport(statePath: string): Promise<BrokerReport> {
  const info = await brokerInfo(statePath);
  if (info.running !== true || !info.owner?.startedBy) return { info };
  const state = await new StateStore(statePath).load().catch(() => undefined);
  const host = Object.values(state?.hostSessions ?? {}).find((h) => h.ownerPid === info.owner!.startedBy);
  return { info, ...(host ? { startedBy: hostView(host) } : {}) };
}

export function describeBroker(report: BrokerReport): string {
  const info = report.info;
  if (info.running === false) return 'not running (starts with the first job)';
  if (info.running === 'unknown') return 'could not be checked: ' + info.error;
  const parts = ['AgentMux ' + (info.version ?? 'unknown')];
  if (info.owner?.pid) parts.push('pid ' + info.owner.pid);
  if (info.activeJobs !== undefined) parts.push(info.activeJobs + ' job' + (info.activeJobs === 1 ? '' : 's') + ' running');
  if (info.openWorkers !== undefined) parts.push(info.openWorkers + ' worker process' + (info.openWorkers === 1 ? '' : 'es') + ' open');
  const starter = report.startedBy ? 'started by ' + describeHost(report.startedBy)
    : info.owner?.startedBy ? 'started by pid ' + info.owner.startedBy : undefined;
  if (starter) parts.push(starter);
  return 'running, ' + parts.join(', ');
}

export interface StatusReport {
  version: string;
  install: { kind: 'global' | 'npx'; path: string };
  broker: BrokerReport;
  hostsToRestart: HostProcess[];
  git: GitHealth;
  items: (CheckedItem & { check: CheckState })[];
}

export async function statusReport(ctx: InstallContext, statePath: string): Promise<StatusReport> {
  const [items, broker, restart, git] = await Promise.all([checkItems(ctx), brokerReport(statePath), hostsToRestart(statePath), doctorGit()]);
  return {
    version: ctx.launch.version,
    install: { kind: ctx.launch.kind, path: ctx.launch.packageRoot },
    broker,
    hostsToRestart: restart,
    git,
    items: items.map((item) => ({ ...item, check: itemCheckState(item.state) })),
  };
}

const STATE_WORDS: Record<ItemState, string> = { installed: 'installed', outdated: 'outdated', missing: 'not installed', broken: 'broken', unknown: 'unknown' };

/** The item lines, as status and doctor print them. */
export function formatItems(items: StatusReport['items'], launch: InstallContext['launch']): string {
  const width = Math.max(...items.map((i) => i.label.length)) + 2;
  const lines = items.map((item) => checkMark(item.check) + ' ' + item.label.padEnd(width) + STATE_WORDS[item.state] + ': ' + item.detail);
  if (items.some((i) => i.check === 'problem')) lines.push('  Run ' + agentmuxCommand('setup', launch) + ' to bring outdated items up to date.');
  return lines.join('\n');
}

export function formatStatus(report: StatusReport, launch: InstallContext['launch']): string {
  const git = report.git;
  const out = [
    'agentmux status',
    '',
    'AgentMux ' + report.version + ' (' + (report.install.kind === 'npx' ? 'run through npx' : 'installed') + ' at ' + report.install.path + ')',
    'Broker: ' + describeBroker(report.broker),
    'Git: ' + (!git.installed ? 'not installed (needed only for worktree isolation)' : (git.version ?? 'installed') + (git.supported ? '' : ' (' + (git.error ?? 'too old') + ')')),
  ];
  if (report.hostsToRestart.length) {
    out.push('', 'Hosts to restart (they still run an older AgentMux)');
    for (const host of report.hostsToRestart) out.push('  ' + describeHost(host) + ': AgentMux ' + (host.agentmuxVersion ?? 'before 0.7') + '; fully quit and reopen it');
  }
  out.push('', 'Installed items', formatItems(report.items, launch));
  return out.join('\n') + '\n';
}
