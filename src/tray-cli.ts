import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CliError, EXIT_OK, agentView, kindsView, registeredAgents, type CliOutput } from './agents-cli.js';
import { KIND_LABELS } from './agent-catalog.js';
import { ensureCurrentCatalogs } from './agent-upkeep.js';
import { loadRegistry, registryPath, type AgentRegistry, type RegisteredAgent } from './agents.js';
import { existingBroker } from './broker-client.js';
import { parseCommandArgs } from './cli/parser.js';
import { formatCommand } from './cli/shell-quote.js';
import { UsageError, type CommandSpec, type OptionSpec } from './cli/types.js';
import { loginEmail } from './cli/native-accounts.js';
import { hostAgentmuxTarget } from './host-targets.js';
import { fullJob } from './job-body.js';
import { claudeStatuslineStatus, type ClaudeStatuslineStatus } from './claude-statusline.js';
import { redactDiagnostic } from './compatibility.js';
import { parseJsonObject, readText, writeOwnedFile } from './install/files.js';
import { createInstallContext, trayItem, type InstallContext } from './install/items.js';
import { agentmuxCommand, currentLaunch, resolveRuntimeSpec, type RuntimeSpec } from './install/launch.js';
import { TRAY_EXE, trayInstallDir } from './install/tray.js';
import { snapshotUpdate } from './install/update.js';
import { snapshotAgentUpdates, type AgentUpdateStatus } from './agent-updates.js';
import { buildAlerts, isUnread, type AlertAction, type AlertInput, type TraySeen } from './tray-alerts.js';
import { claudeUsageSetup } from './usage.js';
import { defaultPools, poolLabel, windowLabel } from './usage-labels.js';
import { systemWindowsShell } from './install/windows.js';
import type { RuntimeProviderHealth } from './provider-health.js';
import { JobRuntime } from './runtime.js';
import { workerLogin } from './saved-login.js';
import { StateStore } from './state.js';
import { PROVIDERS, isPendingJob, type AgentJob, type AgentSession, type AgentmuxState, type ProviderName } from './types.js';

// ---------------------------------------------------------------------------
// tray-snapshot: one JSON document with everything the tray shows.

const RECENT_MS = 24 * 60 * 60_000;
const MAX_SESSIONS = 50;
const MAX_FAILURES = 20;
const MAX_JOBS = 100;
/** A job's text in the list; `tray job` gives the whole of it. */
const JOB_TEXT = 400;

export const TRAY_SNAPSHOT_OPTIONS: readonly OptionSpec[] = [
  { name: 'json', type: 'boolean', description: 'Output machine-readable JSON' },
  { name: 'usage', type: 'boolean', description: 'Probe provider quota usage' },
];

export const TRAY_INSTALL_OPTIONS: readonly OptionSpec[] = [
  { name: 'autostart', type: 'boolean', negatable: true, description: 'Start the tray when Windows signs in' },
  { name: 'start', type: 'boolean', description: 'Launch the tray immediately after installing' },
  { name: 'npx', type: 'boolean', description: 'Launch AgentMux via npx instead of local Node' },
  { name: 'shortcut', type: 'boolean', negatable: true, description: 'Create Start menu shortcut (default: on)' },
  { name: 'from', type: 'string', arg: '<path>', description: 'Path to an existing agentmux-tray.exe' },
  { name: 'json', type: 'boolean', description: 'Output machine-readable JSON' },
];

export const TRAY_JSON_OPTIONS: readonly OptionSpec[] = [
  { name: 'json', type: 'boolean', description: 'Output machine-readable JSON' },
];

type Loose = Record<string, any>;

function sessionState(agent: AgentSession, latest: AgentJob | undefined): string {
  const explicit = (agent as Loose).sessionState ?? (agent as Loose).state;
  if (typeof explicit === 'string') return explicit;
  if (agent.status === 'running') return 'running';
  if (agent.status === 'error') return 'failed';
  if (agent.status === 'stopped') return 'closed';
  if (latest?.status === 'queued') return 'queued';
  return 'idle';
}

function sessionsView(state: AgentmuxState, now: number) {
  const jobsByAgent = new Map<string, AgentJob[]>();
  for (const job of Object.values(state.jobs)) {
    const list = jobsByAgent.get(job.agentId) ?? [];
    list.push(job);
    jobsByAgent.set(job.agentId, list);
  }
  const sessions = [];
  for (const agent of Object.values(state.agents)) {
    const jobs = (jobsByAgent.get(agent.id) ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const pending = jobs.filter(isPendingJob);
    const active = agent.status === 'running' || pending.length > 0;
    const recent = now - Date.parse(agent.updatedAt) < RECENT_MS;
    if (!active && (agent.status === 'stopped' || !recent)) continue;
    const latest = (agent.activeJobId ? state.jobs[agent.activeJobId] : undefined) ?? (agent.latestJobId ? state.jobs[agent.latestJobId] : undefined) ?? jobs[0];
    sessions.push({
      id: agent.id, name: agent.name ?? null, provider: agent.provider,
      status: agent.status, state: sessionState(agent, latest), active,
      activity: latest?.activity ?? null,
      startedAt: latest?.startedAt ?? latest?.createdAt ?? agent.updatedAt,
      updatedAt: agent.updatedAt,
    });
  }
  sessions.sort((x, y) => Number(y.active) - Number(x.active) || y.updatedAt.localeCompare(x.updatedAt));
  return sessions.slice(0, MAX_SESSIONS);
}

const failedAt = (job: AgentJob): string => job.finishedAt ?? job.createdAt;
/** A failed job the tray tells about: one of the last 24 hours. */
const recentFailure = (job: AgentJob, now: number): boolean =>
  (job.status === 'failed' || job.status === 'blocked') && now - Date.parse(failedAt(job)) < RECENT_MS;

function failuresView(state: AgentmuxState, now: number, seen: TraySeen) {
  return Object.values(state.jobs)
    .filter((j) => recentFailure(j, now))
    .sort((a, b) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt))
    .slice(0, MAX_FAILURES)
    .map((j) => {
      const agent = state.agents[j.agentId];
      return {
        id: j.id, agentId: j.agentId, agentName: agent?.name ?? null, provider: j.provider ?? agent?.provider ?? null,
        status: j.status, finishedAt: failedAt(j), unread: isUnread({ id: j.id, finishedAt: failedAt(j) }, seen),
        error: j.error ? redactDiagnostic(j.error, 300) : null, failureCode: j.failure?.code ?? null,
        action: j.failure?.action ? redactDiagnostic(j.failure.action, 200) : null,
      };
    });
}

/** What there is to read about a job: its task while it waits or runs (it is deleted once the job ends),
 * then its result, or what went wrong and what to do. */
function jobText(job: AgentJob): { text: string; cut: boolean } {
  if (isPendingJob(job)) return { text: job.request?.prompt ?? '', cut: false };
  const failed = job.status !== 'succeeded' && (job.error ?? job.failure?.message);
  if (!failed) return { text: job.response ?? '', cut: job.body?.chars.response !== undefined };
  const action = job.failure?.action;
  return {
    text: redactDiagnostic(failed, Infinity) + (action ? '\n\n' + redactDiagnostic(action, Infinity) : ''),
    cut: job.body?.chars[job.error !== undefined ? 'error' : 'failure.message'] !== undefined,
  };
}

function jobView(job: AgentJob, agent: AgentSession | undefined, registry: AgentRegistry | undefined, max = Infinity, unread = false) {
  const provider = job.provider ?? agent?.provider ?? null;
  const catalog = provider ? registry?.agents[provider]?.catalog : undefined;
  const { text, cut } = jobText(job);
  return {
    id: job.id, agentId: job.agentId, name: agent?.name ?? null, provider, status: job.status,
    model: agent?.orchestrator ? 'Orchestrator' : catalog?.models.find((m) => m.value === agent?.model)?.name ?? agent?.model ?? null,
    effort: agent?.orchestrator || !agent?.effort ? null : catalog?.thoughtLevels.find((l) => l.value === agent.effort)?.name ?? agent.effort,
    cwd: agent?.baseCwd ?? agent?.cwd ?? null,
    activity: job.status === 'running' ? job.activity?.label ?? null : null,
    createdAt: job.createdAt, startedAt: job.startedAt ?? null, finishedAt: job.finishedAt ?? null,
    text: text.slice(0, max), truncated: cut || text.length > max,
    // A failure the tray's alert counts: the Jobs tab marks it until it is opened.
    unread,
  };
}

/** Running and queued jobs, then the finished ones that are still kept, newest first. */
function jobsView(state: AgentmuxState, registry: AgentRegistry | undefined, now: number, seen: TraySeen) {
  return Object.values(state.jobs)
    .sort((a, b) => Number(isPendingJob(b)) - Number(isPendingJob(a)) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_JOBS).map((job) => jobView(job, state.agents[job.agentId], registry, JOB_TEXT,
      recentFailure(job, now) && isUnread({ id: job.id, finishedAt: failedAt(job) }, seen)));
}

/** The login a kind's workers use. Its email starts the agent's CLI, so it is read with usage only; a
 * worker does not learn it. */
async function loginView(p: RuntimeProviderHealth, statePath: string, identify: boolean) {
  const id = await workerLogin(p.provider, statePath).catch(() => undefined);
  const email = identify && process.platform === 'win32' && !process.env.AGENTMUX_AGENT_ID && p.installed && p.executable
    ? await loginEmail(p.provider, p.executable, id).catch(() => undefined) : undefined;
  return { id: id ?? (p.provider === 'antigravity' ? 'windows' : 'default'), own: !id, email: email ?? null };
}

/** How Claude's quota feed stands. `action` is what a click runs; it is offered only when no statusline
 * is set, so it never competes with the user's own. Reading this changes nothing. */
export interface TrayUsageSetup { status: ClaudeStatuslineStatus; text: string; action: AlertAction | null }

/** Whether a statusline is what would bring Claude's percentages: this refresh found Claude Code too old
 * for its own usage query or, without an answer now, no percentage or query result is stored. Never
 * for a login without plan limits. */
function claudeNeedsStatusline(p: RuntimeProviderHealth): boolean {
  if (p.authMethod === 'api' || p.usageQuery === 'unavailable') return false;
  if (p.usageQuery) return p.usageQuery === 'unsupported';
  return p.usage?.source !== 'claude-usage' && !p.usage?.windows.some((w) => w.usedPercent !== undefined);
}

function claudeSetupView(status: ClaudeStatuslineStatus, p: RuntimeProviderHealth): TrayUsageSetup {
  const text = status === 'installed' ? 'Your Claude Code statusline feeds AgentMux. Percentages appear after Claude Code gets a reply on a plan that reports them (Pro or Max).'
    : status === 'unknown' ? 'Claude Code\'s settings.json cannot be read, so AgentMux cannot tell whether a statusline is set. Nothing was changed.'
    : claudeUsageSetup({ hasCustomStatusline: status === 'conflict' });
  // From npx the install is refused (npxSkipReason), so it is not offered.
  const offer = status === 'missing' && p.installed && claudeNeedsStatusline(p) && currentLaunch().kind !== 'npx';
  return { status, text, action: offer ? { label: 'Set up usage', kind: 'agentmux', args: ['usage', 'claude-statusline', 'install'] } : null };
}

/** Why Claude shows no percentage; null when it shows one. Worker streams often carry only a limit's status. */
function claudeUsageNote(p: RuntimeProviderHealth, status: ClaudeStatuslineStatus): string | null {
  const windows = p.usage?.windows ?? [];
  if (windows.some((w) => typeof w.usedPercent === 'number')) return null;
  const seen = !windows.length ? 'No Claude usage has been observed yet.'
    : windows.every((w) => w.status === 'reset') ? 'The last Claude usage observed was for a period that has ended.'
    : 'Claude reported its plan limits without a percentage.';
  if (!claudeNeedsStatusline(p)) return seen;
  const next = {
    missing: 'Set up the Claude Code statusline to get percentages.',
    installed: 'The statusline is set up; percentages arrive with Claude Code\'s next reply, if your plan reports them.',
    conflict: 'Your own statusline does not feed AgentMux, and AgentMux leaves it alone.',
    unknown: 'Claude Code\'s settings could not be read to check the statusline.',
  }[status];
  return seen + ' ' + next;
}

function providerView(p: RuntimeProviderHealth, update: AgentUpdateStatus | undefined, statusline: ClaudeStatuslineStatus, login: Awaited<ReturnType<typeof loginView>>,
  defaults: RegisteredAgent['defaults'] | undefined) {
  // The sign-in state is the agent's own login's: workers on another saved login do not need it.
  const loginRequired = login.own && (p.auth === 'required' || p.state === 'auth_required' ||
    p.blocks.some((b) => b.failure.code === 'AUTH_REQUIRED' || b.failure.code === 'AUTH_EXPIRED'));
  return {
    provider: p.provider, label: KIND_LABELS[p.provider], installed: p.installed, installation: p.installation ?? null, state: p.state, auth: p.auth,
    authMethod: p.authMethod ?? null, version: p.version ?? null, executable: p.executable ?? null,
    available: p.available, availability: p.availability ?? 'unknown',
    login, loginRequired, loginHint: p.loginHint ?? null, installHint: p.installHint ?? null,
    error: p.error ? redactDiagnostic(p.error, 300) : null,
    warnings: (p.warnings ?? []).map((w) => redactDiagnostic(w, 500)),
    blocks: p.blocks.map((b) => ({ code: b.failure.code, model: b.model ?? null, until: b.until, message: redactDiagnostic(b.failure.message, 200) })),
    usage: {
      freshness: p.usageFreshness ?? 'unknown',
      source: p.usage?.source ?? null,
      observedAt: p.usage?.observedAt ?? null,
      windows: (p.usage?.windows ?? []).map((w) => ({
        pool: w.pool, window: w.window, label: windowLabel(w.window, w.durationMinutes), poolLabel: poolLabel(p.provider, w.pool),
        usedPercent: w.usedPercent ?? null, resetsAt: w.resetsAt ?? null,
        durationMinutes: w.durationMinutes ?? null, status: w.status ?? null, observedAt: w.observedAt ?? p.usage?.observedAt ?? null,
      })),
      report: p.usage?.report ?? null,
      // What the tray sums up an agent's usage by; its other pools are shown apart.
      defaultPools: defaultPools(p.provider, defaults),
      note: p.usageNote ?? (p.provider === 'claude' ? claudeUsageNote(p, statusline) : null),
      setup: p.provider === 'claude' ? claudeSetupView(statusline, p) : null,
    },
    // Whether a newer version of the agent's CLI is published (src/agent-updates.ts).
    update: update ?? null,
  };
}

async function providerHealth(store: StateStore, usage: boolean, notes: string[], problems: AlertInput['problems']): Promise<RuntimeProviderHealth[]> {
  const options = { details: false, usage };
  try {
    const existing = await existingBroker(store.path);
    if (existing) return await existing.providers(options);
  } catch (error) {
    const detail = redactDiagnostic(error instanceof Error ? error.message : String(error), 600);
    notes.push('Broker: ' + detail);
    problems.push({ id: 'broker', title: 'The AgentMux broker did not answer', detail: 'Status was read without it. ' + detail });
  }
  const local = new JobRuntime(store, { mode: 'local', persistent: false, pid: process.pid, instanceId: 'tray-snapshot' });
  return await local.providers(options);
}

/** `startUpdateCheck` and `startAgentUpdateCheck` are for tests: what starts the background update
 * checks (AgentMux's own, the agent CLIs') when the cached answers are stale. */
export async function traySnapshot(options: { usage?: boolean; startUpdateCheck?: () => void; startAgentUpdateCheck?: () => void } = {}) {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const regPath = registryPath(store.path);
  const notes: string[] = [];
  const problems: AlertInput['problems'] = [];
  const hostProblems: AlertInput['hostProblems'] = [];
  let registry: AgentRegistry | undefined;
  try { registry = await loadRegistry(regPath); } catch (error) {
    const detail = redactDiagnostic(error instanceof Error ? error.message : String(error), 200);
    notes.push('Agent registry unreadable: ' + detail);
    problems.push({ id: 'registry', title: 'AgentMux cannot read its agent list', detail: regPath + ': ' + detail });
  }
  const state = await store.load();
  const health = await providerHealth(store, options.usage === true, notes, problems);
  if (registry) {
    // Catalogs from an older AgentMux, or from another version of the agent's CLI than the installed
    // one, are probed again (no prompt), so the dialogs offer what the agent offers now.
    const versions = Object.fromEntries(health.map((h) => [h.provider, h.version]));
    await ensureCurrentCatalogs(regPath, undefined, versions).catch(() => []);
    registry = await loadRegistry(regPath).catch(() => registry);
    for (const agent of registeredAgents(registry)) if (agent.notice) notes.push(agent.notice.message);
  }
  for (const host of PROVIDERS) {
    const target = await hostAgentmuxTarget(host, homedir()).catch(() => undefined);
    if (target?.status === 'other_version' || target?.status === 'missing_entry') {
      const text = KIND_LABELS[host] + ' launches ' + (target.status === 'missing_entry' ? 'a missing AgentMux file' : 'AgentMux ' + target.version) +
        ' (' + (target.entry ?? target.command) + '). Run ' + agentmuxCommand('setup') + ' from this version, then fully quit and reopen it.';
      notes.push(text);
      hostProblems.push({ host, text });
    }
  }
  const now = Date.now();
  const versions = Object.fromEntries(health.map((h) => [h.provider, h.version]));
  const agentUpdates = await snapshotAgentUpdates(versions, options.startAgentUpdateCheck);
  // Read here, not from the broker's cached health: an account switch or a settings edit shows at once.
  const statusline = await claudeStatuslineStatus();
  const found = PROVIDERS.map((kind) => health.find((h) => h.provider === kind)).filter((p): p is RuntimeProviderHealth => Boolean(p));
  const providers = await Promise.all(found.map(async (p) => {
    const login = await loginView(p, store.path, options.usage === true);
    // Switched since the usage was read, or read by a broker that does not know logins: it is another one's.
    const read = (p.login ?? null) === (login.own ? null : login.id) ? p : { ...p, usage: undefined, usageFreshness: 'unknown' as const };
    return providerView(read, agentUpdates.find((u) => u.provider === p.provider), statusline, login, registry?.agents[p.provider]?.defaults);
  }));
  const sessions = sessionsView(state, now);
  const seen = await readTraySeen(traySeenPath(store.path));
  const failures = failuresView(state, now, seen);

  const agents = registeredAgents(registry).map((agent) => {
    const provider = providers.find((p) => p.provider === agent.kind);
    return {
      ...agentView(agent),
      health: provider ? {
        installed: provider.installed, state: provider.state, auth: provider.auth, available: provider.available,
        availability: provider.availability, version: provider.version, loginRequired: provider.loginRequired,
        warnings: provider.warnings, blocks: provider.blocks,
      } : null,
      usage: { quota: provider?.usage ?? null },
    };
  });

  const all = Object.values(state.jobs);
  // From update-check.json only: npm is asked in a process of its own, at most every 6 hours.
  const update = await snapshotUpdate(currentLaunch(), options.startUpdateCheck);
  const inUse = registry ? agents.filter((a) => a.enabled).map((a) => a.kind) : providers.filter((p) => p.installed).map((p) => p.provider);
  const alerts = buildAlerts({ inUse, providers, agentUpdates, agentmuxUpdate: update, failures, hostProblems, problems, seen });
  return {
    ok: true as const,
    generatedAt: new Date(now).toISOString(),
    summary: {
      registeredAgents: agents.length,
      enabledAgents: agents.filter((a) => a.enabled).length,
      activeSessions: sessions.filter((s) => s.active).length,
      running: all.filter((j) => j.status === 'running').length,
      queued: all.filter((j) => j.status === 'queued').length,
      failedRecent: failures.length,
      loginRequired: providers.filter((p) => p.loginRequired && p.installed).map((p) => p.provider),
    },
    kinds: kindsView(registry),
    agents,
    providers,
    sessions,
    jobs: jobsView(state, registry, now, seen),
    failures,
    notes,
    /** What the user needs to do, each with its action (src/tray-alerts.ts). */
    alerts,
    update,
  };
}

export async function traySnapshotAction(args: { usage: boolean }, out: CliOutput): Promise<number> {
  const snapshot = await traySnapshot({ usage: args.usage });
  if (out.json) out.write(JSON.stringify(snapshot, null, 2) + '\n');
  else {
    const s = snapshot.summary;
    out.write('agents ' + s.enabledAgents + '/' + s.registeredAgents + ' enabled, ' + s.running + ' running, ' + s.queued + ' queued, ' +
      s.failedRecent + ' failed (24h)' +
      (s.loginRequired.length ? ', login required: ' + s.loginRequired.join(', ') : '') + '\n' +
      snapshot.alerts.filter((a) => !a.dismissed).map((a) => (a.level === 'update' ? '↑ ' : '! ') + a.title + (a.action ? ' [' + a.action.label + ']' : '') + '\n').join(''));
  }
  return EXIT_OK;
}

/** What the user dismissed in the tray. It sits beside state.json, as the jobs it names do. */
export function traySeenPath(statePath: string): string { return join(dirname(statePath), 'tray-seen.json'); }

async function readTraySeen(path: string): Promise<TraySeen> {
  try {
    const value = parseJsonObject(await readText(path), path) ?? {};
    return {
      ...(typeof value.failuresThrough === 'string' ? { failuresThrough: value.failuresThrough } : {}),
      ...(Array.isArray(value.readJobs) ? { readJobs: value.readJobs.filter((id: unknown): id is string => typeof id === 'string') } : {}),
      ...(Array.isArray(value.updates) ? { updates: value.updates.filter((id: unknown): id is string => typeof id === 'string') } : {}),
    };
  } catch { return {}; }
}

const UPDATE_ALERT = /^(agentmux-update|agent-update:[^:]+):[^:]+$/;

/** Keeps the jobs read one by one only while they still count: unread failures of the last 24 hours. */
function keepRead(seen: TraySeen, state: AgentmuxState, now = Date.now()): TraySeen {
  const readJobs = [...new Set(seen.readJobs ?? [])].filter((id) => {
    const job = state.jobs[id];
    return job && recentFailure(job, now) && isUnread({ id, finishedAt: failedAt(job) }, { ...seen, readJobs: [] });
  });
  const { readJobs: _, ...rest } = seen;
  return readJobs.length ? { ...rest, readJobs } : rest;
}

/** Dismisses alerts as the tray's ×, Dismiss all and Mark all read do. A failure alert marks every failure up
 * to the job that names it read. An update alert dismisses that version; a newer one is announced again. */
export async function trayDismissAction(ids: string[], out: CliOutput): Promise<number> {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const path = traySeenPath(store.path);
  let seen = await readTraySeen(path);
  const state = await store.load();
  for (const id of ids) {
    if (id.startsWith('failures:')) {
      const job = state.jobs[id.slice('failures:'.length)];
      if (!job) throw new CliError('not_found', 'Job ' + id.slice('failures:'.length) + ' is no longer kept, so ' + id + ' cannot be dismissed. Read tray snapshot again.');
      if (!(Date.parse(seen.failuresThrough ?? '') >= Date.parse(failedAt(job)))) seen.failuresThrough = failedAt(job);
    } else if (UPDATE_ALERT.test(id)) {
      // Only the newest dismissed version of each is kept.
      const target = id.slice(0, id.lastIndexOf(':') + 1);
      seen.updates = [...(seen.updates ?? []).filter((other) => !other.startsWith(target)), id];
    } else {
      throw new CliError('not_dismissible', 'Only failure and update alerts can be dismissed; ' + id + ' goes away once it is done.');
    }
  }
  seen = keepRead(seen, state);
  await writeOwnedFile(path, JSON.stringify(seen, null, 2) + '\n');
  out.write(out.json ? JSON.stringify({ ok: true, dismissed: ids, seen }, null, 2) + '\n' : 'Dismissed ' + ids.join(', ') + '\n');
  return EXIT_OK;
}

/** Marks failed jobs read, as opening one in the tray's Jobs tab does. The failure alert then counts the rest. */
export async function trayReadAction(ids: string[], out: CliOutput): Promise<number> {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const path = traySeenPath(store.path);
  const state = await store.load();
  const gone = ids.find((id) => !state.jobs[id]);
  if (gone) throw new CliError('not_found', 'Job ' + gone + ' is no longer kept. Finished jobs are kept for 7 days, and the newest 200 longer.');
  const before = await readTraySeen(path);
  const seen = keepRead({ ...before, readJobs: [...(before.readJobs ?? []), ...ids] }, state);
  await writeOwnedFile(path, JSON.stringify(seen, null, 2) + '\n');
  out.write(out.json ? JSON.stringify({ ok: true, read: ids, seen }, null, 2) + '\n' : 'Marked read ' + ids.join(', ') + '\n');
  return EXIT_OK;
}

/** One job with the whole text of its result, for the tray's Jobs list. */
export async function trayJobAction(id: string, out: CliOutput): Promise<number> {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const state = await store.load();
  const job = state.jobs[id];
  if (!job) throw new CliError('not_found', 'Job ' + id + ' is no longer kept. Finished jobs are kept for 7 days, and the newest 200 longer.');
  const view = jobView(await fullJob(store, job), state.agents[job.agentId], await loadRegistry(registryPath(store.path)).catch(() => undefined));
  out.write(out.json ? JSON.stringify({ ok: true, job: view }, null, 2) + '\n'
    : (view.name ?? view.agentId) + ' (' + view.id + ') ' + view.status + '\n' + (view.text ? '\n' + view.text + '\n' : ''));
  return EXIT_OK;
}

export async function runTraySnapshot(argv: string[], out: CliOutput): Promise<number> {
  const spec: CommandSpec = { path: ['tray', 'snapshot'], summary: 'Tray status document', options: TRAY_SNAPSHOT_OPTIONS };
  const parsed = parseCommandArgs(spec, argv);
  return traySnapshotAction({ usage: parsed.options.usage === true }, { ...out, json: out.json || parsed.options.json === true });
}

// ---------------------------------------------------------------------------
// agentmux tray install | uninstall | start  (Windows only). The work is the tray install item's
// (src/install/tray.ts); these print its result.

function trayDone(out: CliOutput, notes: string[], value: Record<string, unknown>, human: string): number {
  out.write(out.json ? JSON.stringify({ ok: true, ...value, notes }, null, 2) + '\n' : human + (notes.length ? '\n' + notes.join('\n') : '') + '\n');
  return EXIT_OK;
}

function requireWin32Tray(): void {
  if (process.platform !== 'win32') throw new CliError('unsupported_platform', 'The AgentMux tray is available on Windows only.');
}

async function trayContext(npx: boolean): Promise<InstallContext> {
  const launch = currentLaunch();
  let runtime: RuntimeSpec;
  try { runtime = await resolveRuntimeSpec(launch); } catch (error) {
    const fallback = npx ? { command: 'npx', args: [], source: 'npx' as const } : sourceCheckoutRuntime();
    if (!fallback) throw new CliError('not_built', (error instanceof Error ? error.message : String(error)) + ' (or pass --npx)');
    runtime = fallback;
  }
  return createInstallContext({ homeDir: homedir(), runtime, launch });
}

/** An unbuilt source checkout run through tsx (development): the tray runs the same entry, with the
 * loader explicit so any working directory works. Hosts are never registered this way. */
function sourceCheckoutRuntime(): RuntimeSpec | undefined {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) return undefined;
  if (/\.(?:c|m)?js$/i.test(entry)) return { command: process.execPath, args: [resolve(entry)], source: 'local' };
  if (!/\.ts$/i.test(entry)) return undefined;
  try { return { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), resolve(entry)], source: 'local' }; }
  catch { return undefined; }
}

export async function trayStartAction(out: CliOutput): Promise<number> {
  requireWin32Tray();
  const dir = trayInstallDir();
  const exe = join(dir, TRAY_EXE);
  if (!existsSync(exe)) throw new CliError('not_installed', 'The tray is not installed. Run ' + agentmuxCommand('tray install') + '.');
  await systemWindowsShell.startTray(exe, dir);
  return trayDone(out, [], { action: 'started', executable: exe }, 'Started ' + exe);
}

export async function trayUninstallAction(out: CliOutput): Promise<number> {
  requireWin32Tray();
  const dir = trayInstallDir();
  const result = await trayItem.remove(await trayContext(true));
  if (result.status === 'failed') throw new CliError('tray_uninstall_failed', result.detail);
  const removed = result.status === 'changed';
  return trayDone(out, [], { action: removed ? 'uninstalled' : 'not_installed', directory: dir, removed, detail: result.detail },
    removed ? 'Removed the AgentMux tray: ' + result.detail.replace(/^removed /, '') : 'The AgentMux tray is not installed; nothing was removed.');
}

export async function trayInstallAction(
  args: { from?: string; npx: boolean; shortcut: boolean; autostart?: boolean; start: boolean },
  out: CliOutput,
): Promise<number> {
  requireWin32Tray();
  if (args.from !== undefined && !args.from) throw new UsageError('--from requires a path');
  const ctx = await trayContext(args.npx);
  let result;
  try {
    result = await trayItem.apply(ctx, {
      ...(args.from ? { from: args.from } : {}), npx: args.npx, shortcut: args.shortcut, start: args.start,
      ...(args.autostart !== undefined ? { autostart: args.autostart } : {}),
    });
  } catch (error) {
    throw new CliError('tray_missing', error instanceof Error ? error.message : String(error));
  }
  if (result.status === 'skipped') throw new CliError('tray_skipped', result.detail);
  if (result.status === 'failed') throw new CliError('tray_install_failed', result.detail);
  const invocation = result.invocation!;
  const notes = result.notes ?? [];
  return trayDone(out, notes, {
    action: 'installed', changed: result.status === 'changed', executable: result.executable, size: result.size, config: result.config,
    invocation, shortcut: result.shortcut ?? null, autostart: Boolean(result.autostart), started: Boolean(result.started),
  },
  (result.status === 'changed' ? 'Installed the AgentMux tray: ' : 'The AgentMux tray is up to date: ') + result.executable +
    '\nAgentMux command: ' + formatCommand([invocation.command, ...invocation.args]) +
    (result.shortcut ? '\nStart-menu shortcut: ' + result.shortcut : '') + (result.autostart ? '\nStarts with Windows.' : '') +
    (result.started ? '' : '\nRun ' + agentmuxCommand('tray start') + ' to launch it.'));
}
