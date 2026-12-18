/** The Windows tray: its folder under ~/.agentmux/tray (executable and agentmux-tray.json), the
 * per-user autostart value and the Start menu shortcut. AgentMux 0.6 named the last two
 * "AgentMuxTray" and "AgentMux Tray.lnk"; applying or removing the tray clears those names. */
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { formatCommand } from '../cli/shell-quote.js';
import { runCommand } from '../command.js';
import { agentmuxHome } from '../state.js';
import { parseJsonObject, readText, removeOwned, writeOwnedFile } from './files.js';
import { npxSkipReason, packageSpec } from './launch.js';
import type { InstallContext, InstallItem, ItemChange, ItemCheck } from './types.js';

export const TRAY_EXE = 'agentmux-tray.exe';
export const TRAY_CONFIG = 'agentmux-tray.json';
/** The autostart value under HKCU\Software\Microsoft\Windows\CurrentVersion\Run. */
export const RUN_VALUE = 'AgentMux';
export const LEGACY_RUN_VALUE = 'AgentMuxTray';
export const SHORTCUT = 'AgentMux.lnk';
export const LEGACY_SHORTCUT = 'AgentMux Tray.lnk';

export interface TrayOptions {
  /** true: start with Windows; false: do not; undefined: keep what is set (also under the 0.6 name). */
  autostart?: boolean;
  /** Start menu shortcut (default on). */
  shortcut?: boolean;
  /** Launch the tray afterwards. */
  start?: boolean;
  /** An existing agentmux-tray.exe to install. */
  from?: string;
  /** Let the tray run AgentMux through npx instead of this install. */
  npx?: boolean;
}

export function trayInstallDir(): string { return join(agentmuxHome(), 'tray'); }

/** How the tray invokes AgentMux: the command hosts use, or npx when asked. */
export function trayInvocation(ctx: InstallContext, npx = false): { command: string; args: string[] } {
  if (npx) return { command: 'cmd.exe', args: ['/d', '/c', 'npx', '--yes', packageSpec(ctx.launch)] };
  return { command: ctx.runtime.command, args: ctx.runtime.args };
}

interface TrayConfig { command?: string; args?: string[]; packageVersion?: string | null; [key: string]: unknown }

async function readConfig(dir: string): Promise<TrayConfig | undefined> {
  try { return parseJsonObject(await readText(join(dir, TRAY_CONFIG)), TRAY_CONFIG) as TrayConfig | undefined; } catch { return undefined; }
}

async function legacyLeftovers(ctx: InstallContext): Promise<{ names: string[]; run: Record<string, string>; error?: string }> {
  const names: string[] = [];
  const menu = ctx.windows.startMenuDir();
  if (menu && existsSync(join(menu, LEGACY_SHORTCUT))) names.push(LEGACY_SHORTCUT);
  let run: Record<string, string> = {};
  let error: string | undefined;
  try { run = await ctx.windows.readRunValues([RUN_VALUE, LEGACY_RUN_VALUE]); } catch (e) { error = message(e); }
  if (run[LEGACY_RUN_VALUE] !== undefined) names.push('autostart value ' + LEGACY_RUN_VALUE);
  return { names, run, ...(error ? { error } : {}) };
}

async function checkTray(ctx: InstallContext): Promise<ItemCheck> {
  if (ctx.platform !== 'win32') return { state: 'missing', detail: 'Windows only' };
  const dir = trayInstallDir();
  const exe = join(dir, TRAY_EXE);
  if (!existsSync(exe)) return { state: 'missing', detail: 'not installed', path: dir };
  const config = await readConfig(dir);
  const legacy = await legacyLeftovers(ctx);
  const menu = ctx.windows.startMenuDir();
  const parts = [
    'starts with Windows: ' + (legacy.error ? 'unknown (' + legacy.error + ')' : legacy.run[RUN_VALUE] !== undefined || legacy.run[LEGACY_RUN_VALUE] !== undefined ? 'yes' : 'no'),
    'Start menu: ' + (menu && existsSync(join(menu, SHORTCUT)) ? 'yes' : 'no'),
  ];
  if (!config?.command) return { state: 'broken', detail: TRAY_CONFIG + ' is missing or unreadable; ' + parts.join(', '), path: dir };
  if (config.packageVersion !== ctx.launch.version) {
    return { state: 'outdated', detail: 'the tray of AgentMux ' + (config.packageVersion ?? 'unknown') + ' (this is ' + ctx.launch.version + '); ' + parts.join(', '), path: dir };
  }
  if (legacy.names.length) return { state: 'outdated', detail: 'AgentMux 0.6 names left: ' + legacy.names.join(', ') + '; ' + parts.join(', '), path: dir };
  const invocation = trayInvocation(ctx, config.command === 'cmd.exe');
  if (config.command !== invocation.command || JSON.stringify(config.args ?? []) !== JSON.stringify(invocation.args)) {
    return { state: 'outdated', detail: 'runs ' + formatCommand([config.command, ...(config.args ?? [])]) + ', not this AgentMux; ' + parts.join(', '), path: dir };
  }
  return { state: 'installed', detail: parts.join(', '), path: dir };
}

async function locateTrayExecutable(ctx: InstallContext, from: string | undefined, notes: string[]): Promise<string> {
  if (from) {
    const path = resolve(from);
    if (!existsSync(path)) throw new Error('Tray executable not found: ' + path);
    return path;
  }
  const root = ctx.launch.packageRoot;
  const shipped = join(root, 'tray', 'win-x64', TRAY_EXE);
  if (existsSync(shipped)) return shipped;
  const project = join(root, 'tray', 'windows', 'AgentMuxTray.csproj');
  if (!existsSync(project)) throw new Error('This package ships no tray executable (' + shipped + ') and no tray sources to build.');
  const dotnet = await findDotnet();
  if (!dotnet) throw new Error('No shipped tray executable and the .NET SDK was not found to build ' + project + '.');
  const out = join(root, 'tray', 'win-x64');
  notes.push('Built the tray from source with ' + dotnet);
  const built = await runCommand(dotnet, ['build', project, '-c', 'Release', '-o', out, '-nologo', '-v', 'q'], { timeoutMs: 300_000, maxOutput: 512 * 1024 });
  if (built.exitCode !== 0 || !existsSync(shipped)) {
    throw new Error('dotnet build failed: ' + (built.stdout + built.stderr).trim().split(/\r?\n/).slice(-8).join(' | '));
  }
  return shipped;
}

async function findDotnet(): Promise<string | undefined> {
  const candidates = [process.env.DOTNET_ROOT ? join(process.env.DOTNET_ROOT, 'dotnet.exe') : undefined,
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'dotnet', 'dotnet.exe')].filter((c): c is string => Boolean(c));
  for (const c of candidates) if (existsSync(c)) return c;
  const probe = await runCommand('dotnet', ['--version'], { timeoutMs: 15_000 });
  return probe.exitCode === 0 ? 'dotnet' : undefined;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([stat(a), stat(b)]);
    if (x.size !== y.size) return false;
    return (await readFile(a)).equals(await readFile(b));
  } catch { return false; }
}

export interface TrayApplied extends ItemChange {
  executable?: string;
  config?: string;
  invocation?: { command: string; args: string[] };
  shortcut?: string | null;
  autostart?: boolean;
  started?: boolean;
  size?: number;
  notes?: string[];
}

export async function applyTray(ctx: InstallContext, options: TrayOptions = {}): Promise<TrayApplied> {
  if (ctx.platform !== 'win32') return { status: 'skipped', detail: 'Windows only' };
  if (ctx.launch.kind === 'npx' && !options.npx) return { status: 'skipped', detail: npxSkipReason('The tray', ctx.launch) };
  const dir = trayInstallDir();
  const exe = join(dir, TRAY_EXE);
  const invocation = trayInvocation(ctx, options.npx);
  if (ctx.dryRun) {
    return { status: 'planned', detail: 'install the tray in ' + dir + (options.autostart ? ', start it with Windows' : '') + (options.shortcut === false ? '' : ', add the Start menu shortcut ' + SHORTCUT) };
  }
  const notes: string[] = [];
  const changes: string[] = [];
  const source = await locateTrayExecutable(ctx, options.from, notes);
  await mkdir(dir, { recursive: true });
  if (resolve(source).toLowerCase() !== resolve(exe).toLowerCase() && !(await sameFile(source, exe))) {
    try { await copyFile(source, exe); } catch (error: any) {
      if (!['EBUSY', 'EPERM'].includes(error?.code)) throw error;
      // The running tray locks its executable; replace it after stopping it.
      await ctx.windows.stopTray(TRAY_EXE);
      await new Promise((r) => setTimeout(r, 500));
      await copyFile(source, exe);
    }
    const appConfig = source + '.config';
    if (existsSync(appConfig)) await copyFile(appConfig, exe + '.config');
    changes.push('executable');
  }
  const env: Record<string, string> = {};
  for (const key of ['AGENTMUX_HOME', 'AGENTMUX_STATE_PATH']) {
    const value = process.env[key];
    if (value) env[key] = isAbsolute(value) ? value : resolve(value);
  }
  const wanted = { version: 1, command: invocation.command, args: invocation.args, cwd: homedir(), env, packageRoot: ctx.launch.packageRoot, packageVersion: ctx.launch.version };
  const current = await readConfig(dir);
  const { installedAt: _at, ...currentFields } = current ?? {};
  if (JSON.stringify(currentFields) !== JSON.stringify(wanted)) {
    await writeOwnedFile(join(dir, TRAY_CONFIG), JSON.stringify({ ...wanted, installedAt: new Date().toISOString() }, null, 2) + '\n');
    changes.push('settings');
  }

  // The Start menu shortcut, under its 0.7 name.
  let shortcut: string | null = null;
  const menu = ctx.windows.startMenuDir();
  if (menu && await removeOwned(join(menu, LEGACY_SHORTCUT))) changes.push('removed ' + LEGACY_SHORTCUT);
  if (menu && options.shortcut !== false) {
    const lnk = join(menu, SHORTCUT);
    if (existsSync(lnk)) shortcut = lnk;
    else {
      try { await mkdir(menu, { recursive: true }); await ctx.windows.createShortcut(lnk, exe, dir); shortcut = lnk; changes.push('Start menu shortcut'); }
      catch (error) { notes.push('Start-menu shortcut not created: ' + message(error)); }
    }
  }

  // Autostart, under its 0.7 name; a 0.6 value carries over.
  let autostart = false;
  try {
    const run = await ctx.windows.readRunValues([RUN_VALUE, LEGACY_RUN_VALUE]);
    const on = options.autostart ?? (run[RUN_VALUE] !== undefined || run[LEGACY_RUN_VALUE] !== undefined);
    const value = '"' + exe + '"';
    if (on && run[RUN_VALUE] !== value) { await ctx.windows.setRunValue(RUN_VALUE, value); changes.push('autostart'); }
    const stale = on ? [LEGACY_RUN_VALUE] : [RUN_VALUE, LEGACY_RUN_VALUE];
    const present = stale.filter((name) => run[name] !== undefined);
    const removed = present.length ? await ctx.windows.deleteRunValues(present) : [];
    if (removed.length) changes.push('removed autostart value ' + removed.join(', '));
    autostart = on;
  } catch (error) { notes.push('Autostart not changed: ' + message(error)); }

  let started = false;
  if (options.start) {
    // A tray still running the old executable keeps its old menu: restart it when it changed.
    if (changes.includes('executable')) await ctx.windows.stopTray(TRAY_EXE);
    await ctx.windows.startTray(exe, dir);
    started = true;
  }
  const size = (await stat(exe)).size;
  return {
    status: changes.length ? 'changed' : 'unchanged',
    detail: (changes.length ? 'updated ' + changes.join(', ') : 'up to date') + ' in ' + dir +
      (autostart ? '; starts with Windows' : '') + (notes.length ? '; ' + notes.join('; ') : ''),
    executable: exe, config: join(dir, TRAY_CONFIG), invocation, shortcut, autostart, started, size, notes,
  };
}

export async function removeTray(ctx: InstallContext): Promise<ItemChange> {
  if (ctx.platform !== 'win32') return { status: 'unchanged', detail: 'Windows only' };
  const dir = trayInstallDir();
  if (ctx.dryRun) return { status: 'planned', detail: 'stop the tray and remove ' + dir + ', its autostart value and Start menu shortcut' };
  const removed: string[] = [];
  const notes: string[] = [];
  const installed = existsSync(join(dir, TRAY_EXE));
  if (installed) await ctx.windows.stopTray(TRAY_EXE);
  try {
    const run = await ctx.windows.readRunValues([RUN_VALUE, LEGACY_RUN_VALUE]);
    const present = [RUN_VALUE, LEGACY_RUN_VALUE].filter((name) => run[name] !== undefined);
    const gone = present.length ? await ctx.windows.deleteRunValues(present) : [];
    if (gone.length) removed.push('autostart value ' + gone.join(', '));
  } catch (error) { notes.push('Could not remove the autostart value: ' + message(error)); }
  const menu = ctx.windows.startMenuDir();
  for (const name of [SHORTCUT, LEGACY_SHORTCUT]) if (menu && await removeOwned(join(menu, name))) removed.push(name);
  if (await removeWithRetry(dir)) removed.push(dir);
  if (!removed.length) return { status: notes.length ? 'failed' : 'unchanged', detail: notes.length ? notes.join('; ') : 'the tray is not installed' };
  return { status: 'changed', detail: 'removed ' + removed.join(', ') + (notes.length ? '; ' + notes.join('; ') : '') };
}

async function removeWithRetry(path: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try { return await removeOwned(path); } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}

export const trayItem: InstallItem & { apply(ctx: InstallContext, options?: TrayOptions): Promise<TrayApplied> } = {
  id: 'tray',
  label: 'Windows tray',
  check: checkTray,
  apply: applyTray,
  remove: removeTray,
};

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
