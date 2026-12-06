import spawn from 'cross-spawn';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT_OK, agentView, kindsView, registeredAgents, type CliOutput } from './agents-cli.js';
import { KIND_LABELS } from './agent-catalog.js';
import { loadRegistry, registryPath, type AgentRegistry } from './agents.js';
import { existingBroker } from './broker-client.js';
import { hostAgentmuxTarget } from './host-targets.js';
import { runCommand } from './command.js';
import { redactDiagnostic } from './compatibility.js';
import type { RuntimeProviderHealth } from './provider-health.js';
import { JobRuntime } from './runtime.js';
import { StateStore, agentmuxHome } from './state.js';
import { PROVIDERS, isPendingJob, type AgentJob, type AgentSession, type AgentmuxState } from './types.js';

// ---------------------------------------------------------------------------
// tray-snapshot: one JSON document with everything the tray shows.

export const SNAPSHOT_VERSION = 1;
const RECENT_MS = 24 * 60 * 60_000;
const MAX_SESSIONS = 50;
const MAX_FAILURES = 20;

type Loose = Record<string, any>;

function obj(value: unknown): Loose | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Loose : undefined;
}

/** Pending permission requests, if the state store carries them (v0.3 permission router). */
function pendingPermissions(state: AgentmuxState): Loose[] {
  const raw = (state as Loose).permissions;
  const list = Array.isArray(raw) ? raw : obj(raw) ? Object.values(raw) : [];
  return list.map(obj).filter((p): p is Loose => Boolean(p) && (p!.status === undefined || p!.status === 'pending'));
}
function permissionAgent(p: Loose): string | undefined {
  const value = p.agentId ?? p.workerAgentId ?? p.workerId ?? p.worker;
  return typeof value === 'string' ? value : undefined;
}

function planView(value: unknown) {
  const entries: unknown[] | undefined = Array.isArray(value) ? value : Array.isArray(obj(value)?.entries) ? obj(value)!.entries : undefined;
  if (!entries) return null;
  return entries.map(obj).filter((e): e is Loose => Boolean(e)).slice(0, 50)
    .map((e) => ({ content: String(e.content ?? '').slice(0, 200), status: String(e.status ?? 'pending') }));
}

function contextView(value: unknown) {
  const u = obj(value);
  if (!u || typeof u.used !== 'number' || typeof u.size !== 'number') return null;
  const cost = obj(u.cost);
  return {
    used: u.used, size: u.size,
    percent: u.size > 0 ? Math.round((u.used / u.size) * 1000) / 10 : null,
    cost: cost && typeof cost.amount === 'number' && typeof cost.currency === 'string' ? { amount: cost.amount, currency: cost.currency } : null,
    observedAt: typeof u.observedAt === 'string' ? u.observedAt : typeof u.at === 'string' ? u.at : null,
  };
}

function jobSummary(job: AgentJob | undefined) {
  if (!job) return null;
  return {
    id: job.id, status: job.status, createdAt: job.createdAt, startedAt: job.startedAt ?? null, finishedAt: job.finishedAt ?? null,
    activity: job.activity ?? null,
    error: job.error ? redactDiagnostic(job.error, 300) : null,
    failureCode: job.failure?.code ?? null,
  };
}

function sessionState(agent: AgentSession, latest: AgentJob | undefined, awaiting: boolean): string {
  const explicit = (agent as Loose).sessionState ?? (agent as Loose).state;
  if (typeof explicit === 'string') return explicit;
  if (awaiting) return 'awaiting_permission';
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
  const permissions = pendingPermissions(state);
  const sessions = [];
  for (const agent of Object.values(state.agents)) {
    const jobs = (jobsByAgent.get(agent.id) ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const pending = jobs.filter(isPendingJob);
    const active = agent.status === 'running' || pending.length > 0;
    const recent = now - Date.parse(agent.updatedAt) < RECENT_MS;
    if (!active && (agent.status === 'stopped' || !recent)) continue;
    const latest = (agent.activeJobId ? state.jobs[agent.activeJobId] : undefined) ?? (agent.latestJobId ? state.jobs[agent.latestJobId] : undefined) ?? jobs[0];
    const awaiting = permissions.filter((p) => permissionAgent(p) === agent.id).length;
    const a = agent as Loose;
    sessions.push({
      id: agent.id, name: agent.name ?? null, provider: agent.provider, role: agent.role ?? null,
      status: agent.status, state: sessionState(agent, latest, awaiting > 0), active,
      access: agent.access, cwd: agent.cwd, model: agent.model ?? null, effort: agent.effort ?? null,
      parentAgentId: agent.parentAgentId ?? null, supervisorSessionId: agent.supervisorSessionId ?? null, teamId: agent.teamId ?? null,
      activeJobId: agent.activeJobId ?? null, queuedJobs: pending.filter((j) => j.status === 'queued').length,
      activity: latest?.activity ?? null,
      plan: planView(a.plan ?? (latest as Loose | undefined)?.plan),
      contextUsage: contextView(a.contextUsage ?? a.usage ?? (latest as Loose | undefined)?.contextUsage ?? (latest as Loose | undefined)?.usage),
      pendingPermissions: awaiting,
      recoveryRequired: agent.recoveryRequired ?? false,
      latestJob: jobSummary(latest),
      error: agent.error ? redactDiagnostic(agent.error, 300) : null,
      updatedAt: agent.updatedAt,
    });
  }
  sessions.sort((x, y) => Number(y.active) - Number(x.active) || y.updatedAt.localeCompare(x.updatedAt));
  return sessions.slice(0, MAX_SESSIONS);
}

function failuresView(state: AgentmuxState, now: number) {
  return Object.values(state.jobs)
    .filter((j) => (j.status === 'failed' || j.status === 'blocked') && now - Date.parse(j.finishedAt ?? j.createdAt) < RECENT_MS)
    .sort((a, b) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt))
    .slice(0, MAX_FAILURES)
    .map((j) => {
      const agent = state.agents[j.agentId];
      return {
        id: j.id, agentId: j.agentId, agentName: agent?.name ?? null, provider: j.provider ?? agent?.provider ?? null,
        status: j.status, finishedAt: j.finishedAt ?? j.createdAt,
        error: j.error ? redactDiagnostic(j.error, 300) : null, failureCode: j.failure?.code ?? null,
        action: j.failure?.action ? redactDiagnostic(j.failure.action, 200) : null,
      };
    });
}

function providerView(p: RuntimeProviderHealth) {
  const loginRequired = p.auth === 'required' || p.state === 'auth_required' ||
    p.blocks.some((b) => b.failure.code === 'AUTH_REQUIRED' || b.failure.code === 'AUTH_EXPIRED');
  return {
    provider: p.provider, label: KIND_LABELS[p.provider], installed: p.installed, state: p.state, auth: p.auth,
    authMethod: p.authMethod ?? null, version: p.version ?? null, available: p.available, availability: p.availability ?? 'unknown',
    loginRequired, loginHint: p.loginHint ?? null, installHint: p.installHint ?? null,
    error: p.error ? redactDiagnostic(p.error, 300) : null,
    warnings: (p.warnings ?? []).map((w) => redactDiagnostic(w, 500)),
    blocks: p.blocks.map((b) => ({ code: b.failure.code, model: b.model ?? null, until: b.until, message: redactDiagnostic(b.failure.message, 200) })),
    usage: {
      freshness: p.usageFreshness ?? 'unknown',
      source: p.usage?.source ?? null,
      observedAt: p.usage?.observedAt ?? null,
      windows: (p.usage?.windows ?? []).map((w) => ({
        pool: w.pool, window: w.window, usedPercent: w.usedPercent ?? null, resetsAt: w.resetsAt ?? null,
        durationMinutes: w.durationMinutes ?? null, status: w.status ?? null, observedAt: w.observedAt ?? p.usage?.observedAt ?? null,
      })),
      report: p.usage?.report ?? null,
      note: p.usageNote ?? null,
    },
  };
}

async function providerHealth(store: StateStore, usage: boolean, notes: string[]): Promise<{ providers: RuntimeProviderHealth[]; broker: 'running' | 'not-running' | 'unavailable' }> {
  const options = { details: false, usage };
  let broker: 'running' | 'not-running' | 'unavailable' = 'not-running';
  try {
    const existing = await existingBroker(store.path);
    if (existing) {
      broker = 'running';
      return { providers: await existing.providers(options), broker };
    }
  } catch (error) {
    broker = 'unavailable';
    notes.push('Broker: ' + redactDiagnostic(error instanceof Error ? error.message : String(error), 600));
  }
  const local = new JobRuntime(store, { mode: 'local', persistent: false, pid: process.pid, instanceId: 'tray-snapshot' });
  return { providers: await local.providers(options), broker };
}

export async function traySnapshot(options: { usage?: boolean } = {}) {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const regPath = registryPath(store.path);
  const notes: string[] = [];
  let registry: AgentRegistry | undefined;
  try { registry = await loadRegistry(regPath); } catch (error) {
    notes.push('Agent registry unreadable: ' + redactDiagnostic(error instanceof Error ? error.message : String(error), 200));
  }
  const state = await store.load();
  const { providers: health, broker } = await providerHealth(store, options.usage === true, notes);
  for (const host of PROVIDERS) {
    const target = await hostAgentmuxTarget(host, homedir()).catch(() => undefined);
    if (target?.status === 'other_version' || target?.status === 'missing_entry') {
      notes.push(KIND_LABELS[host] + ' launches ' + (target.status === 'missing_entry' ? 'a missing AgentMux file' : 'AgentMux ' + target.version) +
        ' (' + (target.entry ?? target.command) + '). Run agentmux setup from this version and restart it.');
    }
  }
  const now = Date.now();
  const providers = PROVIDERS.map((kind) => health.find((h) => h.provider === kind)).filter((p): p is RuntimeProviderHealth => Boolean(p)).map(providerView);
  const sessions = sessionsView(state, now);
  const failures = failuresView(state, now);
  const permissions = pendingPermissions(state);

  const agents = registeredAgents(registry).map((agent) => {
    const provider = providers.find((p) => p.provider === agent.kind);
    const mine = sessions.filter((s) => s.provider === agent.kind);
    const contexts = mine.map((s) => s.contextUsage).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const costs = new Map<string, number>();
    for (const c of contexts) if (c.cost) costs.set(c.cost.currency, (costs.get(c.cost.currency) ?? 0) + c.cost.amount);
    return {
      ...agentView(agent),
      health: provider ? {
        installed: provider.installed, state: provider.state, auth: provider.auth, available: provider.available,
        availability: provider.availability, version: provider.version, loginRequired: provider.loginRequired,
        warnings: provider.warnings, blocks: provider.blocks,
      } : null,
      usage: {
        quota: provider?.usage ?? null,
        activeSessions: mine.filter((s) => s.active).length,
        context: contexts[0] ?? null,
        cost: [...costs].map(([currency, amount]) => ({ currency, amount })),
      },
    };
  });

  const jobs = Object.values(state.jobs);
  return {
    ok: true as const,
    snapshotVersion: SNAPSHOT_VERSION,
    generatedAt: new Date(now).toISOString(),
    agentmux: { version: await packageVersion(), statePath: store.path, registryPath: regPath, registryExists: Boolean(registry), broker },
    summary: {
      registeredAgents: agents.length,
      enabledAgents: agents.filter((a) => a.enabled).length,
      activeSessions: sessions.filter((s) => s.active).length,
      running: jobs.filter((j) => j.status === 'running').length,
      queued: jobs.filter((j) => j.status === 'queued').length,
      awaitingPermission: permissions.length,
      failedRecent: failures.length,
      loginRequired: providers.filter((p) => p.loginRequired && p.installed).map((p) => p.provider),
    },
    kinds: kindsView(registry),
    agents,
    roleDefaults: registry?.roleDefaults ?? {},
    providers,
    sessions,
    failures,
    notes,
  };
}

export async function runTraySnapshot(argv: string[], out: CliOutput): Promise<number> {
  const snapshot = await traySnapshot({ usage: argv.includes('--usage') });
  if (out.json) out.write(JSON.stringify(snapshot, null, 2) + '\n');
  else {
    const s = snapshot.summary;
    out.write('agents ' + s.enabledAgents + '/' + s.registeredAgents + ' enabled, ' + s.running + ' running, ' + s.queued + ' queued, ' +
      s.awaitingPermission + ' awaiting permission, ' + s.failedRecent + ' failed (24h)' +
      (s.loginRequired.length ? ', login required: ' + s.loginRequired.join(', ') : '') + '\n');
  }
  return EXIT_OK;
}

async function packageVersion(): Promise<string | null> {
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string; name?: string };
    return pkg.version ?? null;
  } catch { return null; }
}
async function packageName(): Promise<string> {
  try { return (JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { name?: string }).name ?? '@jiho.ko/agentmux'; }
  catch { return '@jiho.ko/agentmux'; }
}

// ---------------------------------------------------------------------------
// agentmux tray install | uninstall | start  (Windows only)

export const TRAY_EXE = 'agentmux-tray.exe';
export const TRAY_CONFIG = 'agentmux-tray.json';
export const RUN_VALUE = 'AgentMuxTray';
const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

export function packageRoot(): string { return fileURLToPath(new URL('../', import.meta.url)); }
export function trayInstallDir(): string { return join(agentmuxHome(), 'tray'); }

function startMenuShortcut(): string | undefined {
  const appData = process.env.APPDATA;
  return appData ? join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'AgentMux Tray.lnk') : undefined;
}

/** How the tray invokes AgentMux: the running Node plus this package's dist/index.js, or npx. */
export async function trayInvocation(useNpx: boolean): Promise<{ command: string; args: string[] }> {
  if (useNpx) return { command: 'cmd.exe', args: ['/d', '/c', 'npx', '--yes', (await packageName()) + '@' + ((await packageVersion()) ?? 'latest')] };
  const dist = join(packageRoot(), 'dist', 'index.js');
  if (existsSync(dist)) return { command: process.execPath, args: [dist] };
  const entry = process.argv[1];
  if (entry && /\.(?:c|m)?js$/i.test(entry) && existsSync(entry)) return { command: process.execPath, args: [resolve(entry)] };
  if (entry && /\.ts$/i.test(entry) && existsSync(entry)) {
    // Source checkout run through tsx (development): keep the loader explicit so any cwd works.
    try { return { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), resolve(entry)] }; } catch { /* fall through */ }
  }
  throw new CliError('not_built', 'dist/index.js was not found; run npm run build first or pass --npx');
}

async function powershell(script: string, env: Record<string, string>): Promise<{ ok: boolean; detail: string }> {
  const result = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { env: { ...process.env, ...env }, timeoutMs: 30_000 });
  return { ok: result.exitCode === 0 && !result.timedOut, detail: (result.stderr || result.error || '').trim().slice(0, 300) };
}

async function findDotnet(): Promise<string | undefined> {
  const candidates = [process.env.DOTNET_ROOT ? join(process.env.DOTNET_ROOT, 'dotnet.exe') : undefined,
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'dotnet', 'dotnet.exe')].filter((c): c is string => Boolean(c));
  for (const c of candidates) if (existsSync(c)) return c;
  const probe = await runCommand('dotnet', ['--version'], { timeoutMs: 15_000 });
  return probe.exitCode === 0 ? 'dotnet' : undefined;
}

async function locateTrayExecutable(from: string | undefined, notes: string[]): Promise<string> {
  if (from) {
    const path = resolve(from);
    if (!existsSync(path)) throw new CliError('tray_missing', 'Tray executable not found: ' + path);
    return path;
  }
  const root = packageRoot();
  const shipped = join(root, 'tray', 'win-x64', TRAY_EXE);
  if (existsSync(shipped)) return shipped;
  const project = join(root, 'tray', 'windows', 'AgentMuxTray.csproj');
  if (!existsSync(project)) throw new CliError('tray_missing', 'This package ships no tray executable (' + shipped + ') and no tray sources to build.');
  const dotnet = await findDotnet();
  if (!dotnet) throw new CliError('tray_missing', 'No shipped tray executable and the .NET SDK was not found to build ' + project + '.');
  const out = join(root, 'tray', 'win-x64');
  notes.push('Built the tray from source with ' + dotnet);
  const built = await runCommand(dotnet, ['build', project, '-c', 'Release', '-o', out, '-nologo', '-v', 'q'], { timeoutMs: 300_000, maxOutput: 512 * 1024 });
  if (built.exitCode !== 0 || !existsSync(shipped)) {
    throw new CliError('tray_build_failed', 'dotnet build failed: ' + (built.stdout + built.stderr).trim().split(/\r?\n/).slice(-8).join(' | '));
  }
  return shipped;
}

async function removeWithRetry(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return; } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}

async function stopRunningTray(): Promise<void> {
  await runCommand('taskkill.exe', ['/IM', TRAY_EXE, '/F'], { timeoutMs: 10_000 }).catch(() => undefined);
}

export async function runTrayCommand(argv: string[], out: CliOutput): Promise<number> {
  const sub = argv[0];
  if (!sub || !['install', 'uninstall', 'start'].includes(sub)) throw new CliError('invalid_arguments', 'Use agentmux tray install [--autostart] [--start] [--npx] [--no-shortcut] | uninstall | start');
  if (process.platform !== 'win32') throw new CliError('unsupported_platform', 'The AgentMux tray is available on Windows only.');
  const dir = trayInstallDir();
  const exe = join(dir, TRAY_EXE);
  const notes: string[] = [];
  const done = (value: Record<string, unknown>, human: string) => {
    out.write(out.json ? JSON.stringify({ ok: true, ...value, notes }, null, 2) + '\n' : human + (notes.length ? '\n' + notes.join('\n') : '') + '\n');
    return EXIT_OK;
  };

  if (sub === 'start') {
    if (!existsSync(exe)) throw new CliError('not_installed', 'The tray is not installed. Run agentmux tray install.');
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', cwd: dir });
    child.unref();
    return done({ action: 'started', executable: exe }, 'Started ' + exe);
  }

  if (sub === 'uninstall') {
    await stopRunningTray();
    const autostart = await powershell('Remove-ItemProperty -Path \'' + RUN_KEY + '\' -Name ' + RUN_VALUE + ' -ErrorAction SilentlyContinue; exit 0', {});
    if (!autostart.ok) notes.push('Could not remove autostart entry: ' + autostart.detail);
    const lnk = startMenuShortcut();
    if (lnk) await rm(lnk, { force: true }).catch(() => undefined);
    await removeWithRetry(dir);
    return done({ action: 'uninstalled', directory: dir }, 'Removed the AgentMux tray from ' + dir);
  }

  // install
  const fromIndex = argv.indexOf('--from');
  const from = fromIndex >= 0 ? argv[fromIndex + 1] : undefined;
  if (fromIndex >= 0 && (!from || from.startsWith('--'))) throw new CliError('invalid_arguments', '--from requires a path');
  const source = await locateTrayExecutable(from, notes);
  const invocation = await trayInvocation(argv.includes('--npx'));
  await mkdir(dir, { recursive: true });
  if (resolve(source).toLowerCase() !== resolve(exe).toLowerCase()) {
    try { await copyFile(source, exe); } catch (error: any) {
      if (!['EBUSY', 'EPERM'].includes(error?.code)) throw error;
      // The running tray locks its executable; replace it after stopping it.
      await stopRunningTray();
      await new Promise((r) => setTimeout(r, 500));
      await copyFile(source, exe);
    }
    const appConfig = source + '.config';
    if (existsSync(appConfig)) await copyFile(appConfig, exe + '.config');
  }
  const env: Record<string, string> = {};
  for (const key of ['AGENTMUX_HOME', 'AGENTMUX_STATE_PATH']) {
    const value = process.env[key];
    if (value) env[key] = isAbsolute(value) ? value : resolve(value);
  }
  const config = {
    version: 1,
    command: invocation.command,
    args: invocation.args,
    cwd: homedir(),
    env,
    packageRoot: packageRoot(),
    packageVersion: await packageVersion(),
    installedAt: new Date().toISOString(),
  };
  await writeFile(join(dir, TRAY_CONFIG), JSON.stringify(config, null, 2) + '\n', 'utf8');

  let shortcut: string | null = null;
  const lnk = startMenuShortcut();
  if (!argv.includes('--no-shortcut') && lnk) {
    await mkdir(dirname(lnk), { recursive: true });
    const r = await powershell('$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:AMX_LNK);$s.TargetPath=$env:AMX_EXE;$s.WorkingDirectory=$env:AMX_DIR;$s.Description=\'AgentMux tray\';$s.Save()',
      { AMX_LNK: lnk, AMX_EXE: exe, AMX_DIR: dir });
    if (r.ok) shortcut = lnk; else notes.push('Start-menu shortcut not created: ' + r.detail);
  }
  let autostart = false;
  if (argv.includes('--autostart')) {
    const r = await powershell('New-ItemProperty -Path \'' + RUN_KEY + '\' -Name ' + RUN_VALUE + ' -Value (\'"\' + $env:AMX_EXE + \'"\') -PropertyType String -Force | Out-Null',
      { AMX_EXE: exe });
    if (r.ok) autostart = true; else notes.push('Autostart not enabled: ' + r.detail);
  }
  let started = false;
  if (argv.includes('--start')) {
    spawn(exe, [], { detached: true, stdio: 'ignore', cwd: dir }).unref();
    started = true;
  }
  const size = (await stat(exe)).size;
  return done({ action: 'installed', executable: exe, size, config: join(dir, TRAY_CONFIG), invocation, shortcut, autostart, started },
    'Installed the AgentMux tray: ' + exe + '\nAgentMux command: ' + [invocation.command, ...invocation.args].join(' ') +
    (shortcut ? '\nStart-menu shortcut: ' + shortcut : '') + (autostart ? '\nStarts with Windows.' : '') +
    (started ? '' : '\nRun agentmux tray start to launch it.'));
}
