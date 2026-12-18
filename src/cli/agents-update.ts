/** `agentmux agents update <kind...>`: run each agent CLI's own update command (`codex update`,
 * `claude update`, `agy update`), one after another, then re-read a registered agent's model list
 * when its version changed. `--check` only says which agents have a newer version published
 * (src/agent-updates.ts). The tray runs it without a window, with --json, and says how it went. */
import spawn from 'cross-spawn';
import { KIND_LABELS, parseAgentKind } from '../agent-catalog.js';
import { AGENT_UPDATE_ARGS, agentUpdateStatuses, checkAgentUpdates, type AgentUpdateCache, type AgentUpdateStatus } from '../agent-updates.js';
import { refreshAgentCatalog } from '../agent-upkeep.js';
import { loadRegistry, registryPath } from '../agents.js';
import { discoverExecutable } from '../discovery.js';
import { agentmuxCommand } from '../install/launch.js';
import { readNativeVersion } from '../native-version.js';
import { terminateTree } from '../process.js';
import { StateStore } from '../state.js';
import { PROVIDERS, isPendingJob, type ProviderName } from '../types.js';
import { EXIT_FAILED, EXIT_OK } from './exit-codes.js';
import { formatCommand } from './shell-quote.js';
import { UsageError, type CliIo } from './types.js';
import { confirm } from './uninstall.js';

export interface AgentsUpdateArgs { kinds?: string[]; check: boolean; refresh: boolean; json: boolean; pause?: boolean }

/** How one agent's update went. `message` is what the text output says. */
interface UpdateResult { code: number; value: Record<string, unknown>; text: string }

/** Seams for tests: npm, the installed versions, and the update command itself. */
export interface AgentsUpdateOptions {
  fetch?: (packageName: string) => Promise<{ tags?: Record<string, string>; error?: string }>;
  version?: (kind: ProviderName) => Promise<string | undefined>;
  run?: (command: string, args: string[], io: CliIo, stdoutToStderr: boolean) => Promise<number | null>;
}

const UPDATE_TIMEOUT_MS = 15 * 60_000;

export async function runAgentsUpdateHandler(args: AgentsUpdateArgs, io: CliIo, options: AgentsUpdateOptions = {}): Promise<number> {
  if (!args.pause) return agentsUpdate(args, io, options);
  // The tray starts this in a console window of its own: keep it open until the output is read.
  process.title = 'AgentMux agent update';
  try {
    return await agentsUpdate(args, io, options);
  } catch (error) {
    // The window would close with the error unread.
    io.stderr((error instanceof Error ? error.message : String(error)) + '\n');
    return EXIT_FAILED;
  } finally {
    await confirm(io, '\nPress Enter to close this window.').catch(() => false);
  }
}

async function agentsUpdate(args: AgentsUpdateArgs, io: CliIo, options: AgentsUpdateOptions): Promise<number> {
  if (args.refresh && !args.check) throw new UsageError('--refresh applies only with --check');
  const version = options.version ?? ((kind: ProviderName) => readNativeVersion(kind));
  let named: ProviderName[];
  try { named = [...new Set((args.kinds ?? []).map((kind) => parseAgentKind(kind)))]; } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }

  if (args.check) {
    const kinds = named.length ? named : [...PROVIDERS];
    const [versions, cache] = await Promise.all([
      Promise.all(kinds.map(async (k) => [k, await version(k).catch(() => undefined)] as const)).then(Object.fromEntries),
      checkAgentUpdates({ refresh: args.refresh, ...(options.fetch ? { fetch: options.fetch } : {}) }),
    ]);
    const statuses = (await agentUpdateStatuses(versions, cache)).filter((s) => kinds.includes(s.provider));
    const failed = statuses.some((s) => s.error);
    if (args.json) io.stdout(JSON.stringify({ ok: !failed, checkedAt: cache.checkedAt, cached: cache.cached, agents: statuses }, null, 2) + '\n');
    else io.stdout(statuses.map(formatStatus).join('\n') + '\n' + checkedLine(cache) + '\n');
    return failed ? EXIT_FAILED : EXIT_OK;
  }

  if (!named.length) throw new UsageError('Name the agent to update, as in ' + agentmuxCommand('agents update codex') + ', or check them all with ' + agentmuxCommand('agents update --check') + '.');
  // One at a time: two updaters at once could write the same npm folder.
  const results: (UpdateResult & { kind: ProviderName })[] = [];
  for (const kind of named) {
    const result = { kind, ...await updateOne(kind, args, io, options, version) };
    results.push(result);
    if (args.json) continue;
    if (result.code === EXIT_OK) io.stdout(result.text);
    else io.stderr(result.text);
  }
  const view = (r: (typeof results)[number]) => ({ ok: r.code === EXIT_OK, kind: r.kind, ...r.value, message: r.text.trim() });
  if (args.json) {
    io.stdout(JSON.stringify(results.length === 1 ? view(results[0]!) : { ok: results.every((r) => r.code === EXIT_OK), agents: results.map(view) }, null, 2) + '\n');
  }
  return results.find((r) => r.code !== EXIT_OK)?.code ?? EXIT_OK;
}

async function updateOne(kind: ProviderName, args: AgentsUpdateArgs, io: CliIo, options: AgentsUpdateOptions,
  version: (kind: ProviderName) => Promise<string | undefined>): Promise<UpdateResult> {
  const label = KIND_LABELS[kind];
  const done = (code: number, value: Record<string, unknown>, text: string): UpdateResult => ({ code, value, text });

  // A worker's shell must not change the CLI its own or other workers' turns run on.
  if (process.env.AGENTMUX_AGENT_ID) return done(EXIT_FAILED, { updated: false }, 'A worker cannot update agent CLIs; run it yourself in a terminal.\n');
  const busy = await pendingJobs(kind);
  if (busy) {
    return done(EXIT_FAILED, { updated: false, pendingJobs: busy },
      label + ' has ' + busy + ' running or queued job' + (busy === 1 ? '' : 's') + '. Update it after ' + (busy === 1 ? 'it finishes' : 'they finish') + ', so no turn runs on a CLI that changes under it.\n');
  }
  const found = await discoverExecutable(kind);
  if (!found.executable) return done(EXIT_FAILED, { updated: false }, label + ' (' + found.command + ') is not installed, so there is nothing to update.\n');

  const before = await version(kind).catch(() => undefined);
  const say = (text: string) => (args.json ? io.stderr(text) : io.stdout(text));
  say('> ' + formatCommand([found.command, ...AGENT_UPDATE_ARGS]) + '\n');
  const exitCode = await (options.run ?? passThrough)(found.executable, [...AGENT_UPDATE_ARGS], io, args.json);
  const after = await version(kind).catch(() => undefined);
  const from = before ?? null;
  const to = after ?? null;
  if (exitCode !== 0) {
    return done(EXIT_FAILED, { updated: false, from, to, exitCode },
      '\n' + formatCommand([found.command, ...AGENT_UPDATE_ARGS]) + ' failed' + (exitCode === null ? ' (it did not finish)' : ' (exit code ' + exitCode + ')') + '.' +
      ' If it says a file is in use, an idle ' + label + ' worker may hold it: close that worker, then try again.\n');
  }
  if (!after || after === before) {
    return done(EXIT_OK, { updated: false, from, to }, '\n' + label + ' is ' + (after ? 'still ' + after : 'updated; its version could not be read') + '.\n');
  }

  // New versions can bring new models (Codex 0.177 did): read a registered agent's list again.
  let catalog = '';
  let models: number | null = null;
  const path = registryPath(new StateStore(process.env.AGENTMUX_STATE_PATH).path);
  if ((await loadRegistry(path).catch(() => undefined))?.agents[kind]) {
    try {
      const refreshed = await refreshAgentCatalog(path, kind, 60_000, after);
      models = refreshed?.probe.catalog.models.length ?? null;
      catalog = models === null ? '' : ' Its model list was read again: ' + models + ' model' + (models === 1 ? '' : 's') + '.' + (refreshed?.repaired ? '\n' + refreshed.repaired : '');
    } catch (error) {
      catalog = ' Its model list could not be read again (' + (error instanceof Error ? error.message : String(error)) + '); ' +
        agentmuxCommand('agents refresh ' + kind) + ' tries again.';
    }
  }
  return done(EXIT_OK, { updated: true, from, to, models }, '\nUpdated ' + label + ' ' + (before ?? 'of an unknown version') + ' to ' + after + '.' + catalog + '\n');
}

function formatStatus(s: AgentUpdateStatus): string {
  const label = KIND_LABELS[s.provider];
  const named = label + (s.current ? ' ' + s.current : '');
  const command = agentmuxCommand('agents update ' + s.provider);
  if (!s.current) return label + ': not installed, or its version could not be read.';
  if (!s.checkable) return named + ': publishes no version to compare with; ' + command + ' runs its own update.';
  if (s.error) return named + ': could not check (' + s.error + ').';
  if (!s.latest) return named + ': not checked yet.';
  if (s.available) return named + ': ' + s.latest + ' is available. Run ' + command + '.';
  return named + ': up to date (latest ' + s.latest + ').';
}

function checkedLine(cache: AgentUpdateCache & { cached: boolean }): string {
  return 'Checked ' + cache.checkedAt + (cache.cached ? ' (--refresh asks npm again)' : '') + '.';
}

async function pendingJobs(kind: ProviderName): Promise<number> {
  const state = await new StateStore(process.env.AGENTMUX_STATE_PATH).load();
  return Object.values(state.jobs).filter((job) => isPendingJob(job) && (job.provider ?? state.agents[job.agentId]?.provider) === kind).length;
}

/** Run the update in this console, so its progress and any question reach the user. */
function passThrough(command: string, args: string[], io: CliIo, stdoutToStderr: boolean): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(code); } };
    const child = spawn(command, args, { stdio: ['inherit', stdoutToStderr ? 'pipe' : 'inherit', 'inherit'] });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => io.stderr(chunk));
    child.once('error', (error) => { io.stderr('Could not run ' + command + ': ' + error.message + '\n'); finish(null); });
    child.once('close', (code) => finish(code));
    // In a console the user sees it and can press Ctrl+C; stopping an installer halfway can leave
    // the CLI broken, so only an unattended (--json) run is stopped.
    const timer = setTimeout(() => {
      if (!stdoutToStderr) { io.stderr('\n' + command + ' is still running after ' + UPDATE_TIMEOUT_MS / 60_000 + ' minutes; press Ctrl+C to stop it.\n'); return; }
      io.stderr(command + ' did not finish in ' + UPDATE_TIMEOUT_MS / 60_000 + ' minutes; stopped it.\n');
      terminateTree(child);
      finish(null);
    }, UPDATE_TIMEOUT_MS);
    timer.unref();
  });
}
