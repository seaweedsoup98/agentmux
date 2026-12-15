import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Encrypts small secrets for the current Windows user (DPAPI, CurrentUser scope). The plaintext
 * only crosses a pipe to Windows PowerShell's ProtectedData; it never reaches a command line,
 * a file or a log. Every item in one call shares one PowerShell process. */
export interface SecretProtector {
  protect(items: Buffer[]): Promise<Buffer[]>;
  unprotect(items: Buffer[]): Promise<Buffer[]>;
}

const SCRIPT = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd() | ConvertFrom-Json
$entropy = [Convert]::FromBase64String($in.entropy)
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$out = @(foreach ($item in @($in.items)) {
  $bytes = [Convert]::FromBase64String($item)
  if ($in.op -eq 'protect') { $r = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope) }
  else { $r = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope) }
  [Convert]::ToBase64String($r)
})
[Console]::Out.Write((ConvertTo-Json -InputObject @($out) -Compress))
`;

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 4 * 1024 * 1024;

export class DpapiError extends Error {}

/** `entropy` binds the blobs to one purpose: another DPAPI caller of the same user needs it too. */
export function dpapiProtector(entropy: string, systemRoot = process.env.SystemRoot): SecretProtector {
  const run = async (op: 'protect' | 'unprotect', items: Buffer[]): Promise<Buffer[]> => {
    if (!items.length) return [];
    if (process.platform !== 'win32' || !systemRoot) throw new DpapiError('Windows DPAPI is not available on this system.');
    const shell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const input = JSON.stringify({ op, entropy: Buffer.from(entropy, 'utf8').toString('base64'), items: items.map((b) => b.toString('base64')) });
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      let stdout = '';
      let failed = false;
      const timer = setTimeout(() => { failed = true; child.kill(); reject(new DpapiError('Windows DPAPI did not answer in time.')); }, TIMEOUT_MS);
      timer.unref();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
      // Errors name the failing call only; never echo PowerShell's text, which can quote input.
      child.stderr.resume();
      child.once('error', () => { if (!failed) { failed = true; clearTimeout(timer); reject(new DpapiError('Could not start Windows PowerShell for DPAPI.')); } });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (failed) return;
        if (code !== 0) reject(new DpapiError(op === 'protect' ? 'Windows DPAPI could not encrypt the credential.' : 'Windows DPAPI could not decrypt the credential. It may belong to another Windows user.'));
        else resolve(stdout);
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
    let parsed: unknown;
    try { parsed = JSON.parse(output); } catch { /* checked below */ }
    if (!Array.isArray(parsed) || parsed.length !== items.length || !parsed.every((v) => typeof v === 'string')) {
      throw new DpapiError('Windows DPAPI returned an unrecognized result.');
    }
    return parsed.map((v: string) => Buffer.from(v, 'base64'));
  };
  return { protect: (items) => run('protect', items), unprotect: (items) => run('unprotect', items) };
}
