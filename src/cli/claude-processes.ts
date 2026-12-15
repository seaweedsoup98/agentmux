import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../command.js';
import { jsonObject } from '../compatibility.js';

// Keep command lines inside the process query. They can contain prompts or
// other private arguments. Only return metadata for relevant processes.
const query = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$rows = Get-CimInstance Win32_Process -Filter "Name='claude.exe' OR Name='claude-code.exe' OR Name='cswap.exe' OR Name='claude-swap.exe' OR Name='claude-account-switcher.exe' OR Name='node.exe'" |
  Where-Object { $_.Name -ne 'node.exe' -or !$_.CommandLine -or $_.CommandLine -match '[/\\]@anthropic-ai[/\\]claude-code[/\\]' } |
  ForEach-Object { [pscustomobject]@{ name=$_.Name; path=$_.ExecutablePath; pid=$_.ProcessId; parent=$_.ParentProcessId; start=[string]$_.CreationDate.ToFileTimeUtc() } }
ConvertTo-Json -InputObject @($rows) -Compress
`;

interface Client { name: string; path: string | null; pid: number; parent: number; start: string }
const desktop = (p: Client) => p.name.toLowerCase() === 'claude.exe' &&
  /\\WindowsApps\\Claude_[\d.]+_\w+__pzs8sxrjxfjjc\\app\\Claude\.exe$/i.test(p.path ?? '');
const bundled = /\\Claude-Data\\claude_pzs8sxrjxfjjc\\claude-code\\[\d.]+\\[a-f0-9]+\\claude\.exe$/i;

export async function assertClaudeCliIdle(rows: Client[], metadata: (pid: number) => Promise<string>) {
  for (const p of rows) {
    if (desktop(p)) continue;
    if (p.name.toLowerCase() === 'claude-account-switcher.exe') {
      const state = jsonObject(await readFile(join(homedir(), '.claude-account-switcher', 'state.json'), 'utf8'));
      if (state && Array.isArray(state.accounts) && !state.cliFollow) continue;
    }
    // A bundled executable can also be invoked from the terminal. Match its
    // parent AND the native session registration, including PID reuse.
    if (bundled.test(p.path ?? '') && rows.some(parent => parent.pid === p.parent && desktop(parent))) {
      const session = jsonObject(await metadata(p.pid).catch(() => ''));
      if (session?.entrypoint === 'claude-desktop' && session.pid === p.pid &&
          typeof session.procStart === 'string' && /^\d+$/.test(session.procStart) &&
          BigInt(session.procStart) / 10n === BigInt(p.start) / 10n) continue; // CIM truncates to microseconds.
    }
    throw new Error('Claude Code CLI or an unverified client is running. Wait for it to exit before switching.');
  }
}

export async function verifyClaudeIdle(systemRoot: string) {
  const shell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await runCommand(shell, ['-NoProfile','-NonInteractive','-Command',query], { timeoutMs:10000 });
  if (result.exitCode !== 0 || result.timedOut) throw new Error('Could not inspect Claude Code clients.');
  let rows;
  try { rows = JSON.parse(result.stdout); } catch { /* fail closed */ }
  if (!Array.isArray(rows)) throw new Error('Unrecognized Windows process list.');
  await assertClaudeCliIdle(rows, pid => readFile(join(homedir(), '.claude', 'sessions', pid + '.json'), 'utf8'));
}
