/** What the tray item changes outside its folder on Windows: the per-user Run value, the Start menu
 * shortcut, and the running tray process. Behind an interface so tests use a fake; the real one
 * refuses to run under `node --test`, so no test can touch the user's registry or tray. */
import spawn from 'cross-spawn';
import { join } from 'node:path';
import { runCommand } from '../command.js';

export const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

export interface WindowsShell {
  /** The given values under HKCU\...\Run that exist. */
  readRunValues(names: string[]): Promise<Record<string, string>>;
  setRunValue(name: string, value: string): Promise<void>;
  /** Returns the names that existed and were removed. */
  deleteRunValues(names: string[]): Promise<string[]>;
  /** The per-user Start menu Programs folder (undefined when unknown). */
  startMenuDir(): string | undefined;
  createShortcut(path: string, target: string, workingDirectory: string): Promise<void>;
  /** End every running tray process (it locks its executable). */
  stopTray(exeName: string): Promise<void>;
  startTray(exe: string, cwd: string): void;
}

function refuseInTests(): void {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('A test reached the real Windows registry, shortcut or tray process; inject a WindowsShell.');
}

async function powershell(script: string, env: Record<string, string>): Promise<string> {
  refuseInTests();
  const result = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { env: { ...process.env, ...env }, timeoutMs: 30_000 });
  if (result.exitCode !== 0 || result.timedOut) throw new Error((result.stderr || result.error || 'PowerShell exited ' + result.exitCode).trim().slice(0, 300));
  return result.stdout;
}

export const systemWindowsShell: WindowsShell = {
  startMenuDir() {
    // Under `node --test` there is no Start menu to touch, even through a CLI the test started.
    if (process.env.NODE_TEST_CONTEXT) return undefined;
    const appData = process.env.APPDATA;
    return appData ? join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : undefined;
  },
  async readRunValues(names) {
    const out = await powershell(
      "$o=@{}; $p=Get-ItemProperty -Path '" + RUN_KEY + "' -ErrorAction SilentlyContinue; " +
      "foreach($n in $env:AMX_NAMES.Split('|')){ if($p -and $p.PSObject.Properties[$n]){ $o[$n]=[string]$p.$n } }; " +
      'ConvertTo-Json $o -Compress', { AMX_NAMES: names.join('|') });
    const value = JSON.parse(out.trim() || '{}') as Record<string, string>;
    return value && typeof value === 'object' ? value : {};
  },
  async setRunValue(name, value) {
    await powershell("New-ItemProperty -Path '" + RUN_KEY + "' -Name $env:AMX_NAME -Value $env:AMX_VALUE -PropertyType String -Force | Out-Null",
      { AMX_NAME: name, AMX_VALUE: value });
  },
  async deleteRunValues(names) {
    const out = await powershell(
      "$p=Get-ItemProperty -Path '" + RUN_KEY + "' -ErrorAction SilentlyContinue; " +
      "foreach($n in $env:AMX_NAMES.Split('|')){ if($p -and $p.PSObject.Properties[$n]){ Remove-ItemProperty -Path '" + RUN_KEY + "' -Name $n; $n } }",
      { AMX_NAMES: names.join('|') });
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  },
  async createShortcut(path, target, workingDirectory) {
    await powershell('$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:AMX_LNK);$s.TargetPath=$env:AMX_EXE;$s.WorkingDirectory=$env:AMX_DIR;$s.Description=\'AgentMux\';$s.Save()',
      { AMX_LNK: path, AMX_EXE: target, AMX_DIR: workingDirectory });
  },
  async stopTray(exeName) {
    refuseInTests();
    await runCommand('taskkill.exe', ['/IM', exeName, '/F'], { timeoutMs: 10_000 }).catch(() => undefined);
  },
  startTray(exe, cwd) {
    refuseInTests();
    spawn(exe, [], { detached: true, stdio: 'ignore', cwd }).unref();
  },
};
