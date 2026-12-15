/** `agentmux update`: install the latest AgentMux globally with npm, then run the NEW version's
 * `setup --refresh` as a process of its own, so what setup installed moves to that version. Only
 * from a global install. It asks once; without a terminal to ask in, only --yes changes anything.
 * `--check` only says whether a newer version is published (src/install/update.ts). */
import spawn from 'cross-spawn';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { agentmuxCommand, currentLaunch, installKind, type Launch } from '../install/launch.js';
import { checkForUpdate, updateRefusal, type UpdateStatus } from '../install/update.js';
import { discoverCommand } from '../discovery.js';
import { agentmuxHome } from '../state.js';
import { terminateTree } from '../process.js';
import { EXIT_FAILED, EXIT_OK } from './exit-codes.js';
import { formatCommand } from './shell-quote.js';
import { UsageError, type CliIo } from './types.js';
import { confirm } from './uninstall.js';

export interface UpdateArgs { check: boolean; refresh: boolean; yes: boolean; json: boolean; pause?: boolean }
export interface UpdateOptions { launch?: Launch }

const STEP_TIMEOUT_MS = 15 * 60_000;

export async function runUpdateHandler(args: UpdateArgs, io: CliIo, options: UpdateOptions = {}): Promise<number> {
  if (!args.pause) return runUpdate(args, io, options);
  // The tray starts this in a console window of its own: keep it open until the output is read.
  process.title = 'AgentMux update';
  const code = await runUpdate(args, io, options);
  await confirm(io, '\nPress Enter to close this window.').catch(() => false);
  return code;
}

async function runUpdate(args: UpdateArgs, io: CliIo, options: UpdateOptions): Promise<number> {
  if (args.refresh && !args.check) throw new UsageError('--refresh applies only with --check');
  const launch = options.launch ?? currentLaunch();
  const refusal = updateRefusal(launch);
  const where = { launch: installKind(launch), packageRoot: launch.packageRoot, canUpdate: !refusal, ...(refusal ? { reason: refusal } : {}) };
  const done = (code: number, value: Record<string, unknown>, text: string): number => {
    if (args.json) io.stdout(JSON.stringify({ ok: code === EXIT_OK, ...value, ...where }, null, 2) + '\n');
    else if (code === EXIT_OK) io.stdout(text);
    else io.stderr(text);
    return code;
  };

  if (args.check) {
    const status = await checkForUpdate(launch, { refresh: args.refresh });
    if (args.json) return done(status.error ? EXIT_FAILED : EXIT_OK, { ...status }, '');
    io.stdout(formatCheck(status, launch, refusal));
    return status.error ? EXIT_FAILED : EXIT_OK;
  }

  // A worker's shell must not change the AgentMux its host runs.
  if (process.env.AGENTMUX_AGENT_ID) return done(EXIT_FAILED, { updated: false }, 'A worker cannot update AgentMux; run it yourself in a terminal.\n');
  if (refusal) return done(EXIT_FAILED, { updated: false, current: launch.version }, refusal + '\n');

  const status = await checkForUpdate(launch, { refresh: true });
  if (status.error) return done(EXIT_FAILED, { updated: false, ...status }, 'Could not check for a newer version: ' + status.error + '\n');
  if (!status.available) return done(EXIT_OK, { updated: false, ...status }, 'AgentMux ' + status.current + ' is up to date (latest: ' + status.latest + ').\n');

  const target = status.latest!;
  const spec = launch.packageName + '@' + target;
  const install = ['npm', 'install', '-g', spec];
  if (!args.yes) {
    const plan = 'AgentMux ' + target + ' is available (this is ' + status.current + '). Updating runs ' + formatCommand(install) +
      ', then the new version\'s setup --refresh, which updates only what setup installed and asks nothing.\n';
    if (args.json || !io.isStdinTTY()) {
      return done(EXIT_FAILED, { updated: false, ...status, needsYes: true }, plan + 'Nothing was changed. Run ' + agentmuxCommand('update --yes', launch) + ' to update without asking.\n');
    }
    io.stdout(plan);
    if (!(await confirm(io, 'Update now? [y/N] '))) {
      io.stdout('Nothing was changed.\n');
      return EXIT_FAILED;
    }
  }

  // Two updates at once would run two npm installs into one folder (a second click in the tray).
  const lock = await takeUpdateLock();
  if (!lock) return done(EXIT_FAILED, { updated: false, ...status, busy: true }, 'Another AgentMux update is running; let it finish, then check again.\n');
  try {
  // Progress and the output of both steps go to stderr under --json, so stdout stays one document.
  const say = (text: string) => (args.json ? io.stderr(text) : io.stdout(text));
  say('\n> ' + formatCommand(install) + '\n');
  // npm from PATH only: a bare name would also be looked up in the current folder (a repository).
  const npm = await discoverCommand('npm');
  if (!npm) return done(EXIT_FAILED, { updated: false, ...status }, '\nnpm was not found on PATH; nothing was changed.\n');
  const installed = await passThrough(npm, install.slice(1), io, args.json);
  if (installed !== 0) {
    return done(EXIT_FAILED, { updated: false, ...status, npmExitCode: installed }, '\n' + formatCommand(install) + ' failed' + exitText(installed) + '; setup was not run.\n');
  }
  const now = await packageVersion(launch.packageRoot);
  if (now !== target) {
    return done(EXIT_FAILED, { updated: false, ...status, installedVersion: now ?? null },
      '\nnpm installed ' + spec + ', but ' + launch.packageRoot + ' still holds AgentMux ' + (now ?? 'of an unknown version') +
      ': this npm installs into another folder (npm root -g shows it). Update with the npm of the Node that runs this AgentMux.\n');
  }

  const setup = [process.execPath, join(launch.packageRoot, 'dist', 'index.js'), 'setup', '--refresh'];
  say('\n> ' + formatCommand(setup) + '\n');
  const refreshed = await passThrough(setup[0]!, setup.slice(1), io, args.json);
  if (refreshed !== 0) {
    return done(EXIT_FAILED, { updated: true, from: status.current, to: target, setupExitCode: refreshed },
      '\nAgentMux is now ' + target + ', but its setup --refresh failed' + exitText(refreshed) + '. Run ' + agentmuxCommand('setup', launch) + ' to finish.\n');
  }
  return done(EXIT_OK, { updated: true, from: status.current, to: target, setupExitCode: 0 }, '\nUpdated AgentMux ' + status.current + ' to ' + target + '.\n');
  } finally {
    await lock.release();
  }
}

/** `update.lock` in AGENTMUX_HOME while npm and setup run. One older than both steps' time limits
 * belongs to an update that died, and is taken over. */
async function takeUpdateLock(): Promise<{ release(): Promise<void> } | undefined> {
  const path = join(agentmuxHome(), 'update.lock');
  await mkdir(agentmuxHome(), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(path, 'wx');
      await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
      await file.close();
      return { release: () => rm(path, { force: true }).catch(() => undefined) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const since = await stat(path).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (since <= 2 * STEP_TIMEOUT_MS) return undefined;
      await rm(path, { force: true });
    }
  }
  return undefined;
}

function formatCheck(status: UpdateStatus & { cached: boolean }, launch: Launch, refusal: string | undefined): string {
  const kind = installKind(launch);
  const how = kind === 'global' ? 'a global install' : kind === 'npx' ? 'run through npx' : 'a source checkout';
  const lines = ['AgentMux ' + status.current + ', ' + how + ' at ' + launch.packageRoot];
  if (status.error) {
    lines.push('Could not check for a newer version (' + status.checkedAt + '): ' + status.error);
  } else {
    lines.push('Latest: ' + status.latest + ' (checked ' + status.checkedAt + (status.cached ? '; --refresh asks npm again' : '') + ')');
    lines.push(!status.available ? 'Up to date.' : refusal ? 'A newer version is available. ' + refusal : 'A newer version is available: run ' + agentmuxCommand('update', launch) + '.');
  }
  return lines.join('\n') + '\n';
}

async function packageVersion(root: string): Promise<string | undefined> {
  try { return (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version?: string }).version; } catch { return undefined; }
}

function exitText(code: number | null): string { return code === null ? ' (it did not finish)' : ' (exit code ' + code + ')'; }

/** Run a step and pass its output through as it comes; stdout goes to stderr when it must. */
function passThrough(command: string, args: string[], io: CliIo, stdoutToStderr: boolean): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(code); } };
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => (stdoutToStderr ? io.stderr(chunk) : io.stdout(chunk)));
    child.stderr?.on('data', (chunk: string) => io.stderr(chunk));
    child.once('error', (error) => { io.stderr('Could not run ' + command + ': ' + error.message + '\n'); finish(null); });
    child.once('close', (code) => finish(code));
    const timer = setTimeout(() => { io.stderr(command + ' did not finish in ' + STEP_TIMEOUT_MS / 60_000 + ' minutes; stopped it.\n'); terminateTree(child); finish(null); }, STEP_TIMEOUT_MS);
    timer.unref();
  });
}
