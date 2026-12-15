import spawn from 'cross-spawn';
import { terminateTree } from './process.js';
import { nativeProcessEnvironment } from './provider-env.js';

export interface CommandResult {
  command: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut: boolean;
}

export async function runCommand(
  command: string,
  args: string[] = [],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxOutput?: number;
    input?: string;
  } = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxOutput = options.maxOutput ?? 128 * 1024;

  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: nativeProcessEnvironment(command, options.env),
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true, detached: process.platform !== 'win32',
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {}); // A command can reject the request before reading stdin.
      child.stdin.end(options.input);
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let spawnError: string | undefined;
    let timedOut = false;

    const collect = (target: 'stdout' | 'stderr', value: string): void => {
      if (target === 'stdout' && stdout.length < maxOutput) {
        stdout += value.slice(0, maxOutput - stdout.length);
      }
      if (target === 'stderr' && stderr.length < maxOutput) {
        stderr += value.slice(0, maxOutput - stderr.length);
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => collect('stdout', chunk));
    child.stderr?.on('data', (chunk: string) => collect('stderr', chunk));
    child.once('error', (error) => {
      spawnError = error.message;
    });
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: spawnError,
        timedOut,
      });
    };
    child.once('close', finish);

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish(null);
    }, timeoutMs);
    timer.unref();
  });
}

export function firstLine(value: string): string | undefined {
  return value.trim().split(/\r?\n/).find(Boolean);
}
