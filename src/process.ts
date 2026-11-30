import type { ChildProcess } from 'node:child_process';
import spawn from 'cross-spawn';
import { nativeProcessEnvironment } from './provider-env.js';
import type { CommandSpec, ProcessResult } from './types.js';

const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

export class ProcessRunner {
  private readonly active = new Map<string, ChildProcess>();

  run(
    jobId: string,
    spec: CommandSpec,
    onStdoutLine?: (line: string) => void | Promise<void>,
    timeoutMs = 30 * 60_000,
  ): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: nativeProcessEnvironment(spec.command, spec.env),
        stdio: [spec.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // A private POSIX process group lets cancellation include descendants.
        detached: process.platform !== 'win32',
      });
      const stdoutStream = child.stdout;
      const stderrStream = child.stderr;

      if (!stdoutStream || !stderrStream) {
        child.kill();
        reject(new Error('Provider process did not expose stdout/stderr pipes'));
        return;
      }

      this.active.set(jobId, child);

      let stdout = '';
      let stderr = '';
      let overflow: string | undefined;
      let inputError: string | undefined;
      let settled = false;
      let lineBuffer = '';
      let lineQueue: Promise<void> = Promise.resolve();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        terminateTree(child);
      }, timeoutMs);
      timer.unref();

      const enqueueLine = (line: string): void => {
        if (!onStdoutLine || !line.trim()) return;
        lineQueue = lineQueue
          .then(() => onStdoutLine(line))
          .then(() => undefined)
          .catch(() => undefined);
      };

      const collect = (target: 'stdout' | 'stderr', text: string): void => {
        if (overflow) return;
        if (target === 'stdout') {
          stdout += text;
          if (onStdoutLine) {
            lineBuffer += text;
            let newline = lineBuffer.indexOf('\n');
            while (newline >= 0) {
              const line = lineBuffer.slice(0, newline).replace(/\r$/, '');
              lineBuffer = lineBuffer.slice(newline + 1);
              enqueueLine(line);
              newline = lineBuffer.indexOf('\n');
            }
          }
        } else {
          stderr += text;
        }
        if (stdout.length + stderr.length > MAX_OUTPUT_CHARS) {
          overflow = 'Provider output exceeded 4 MiB';
          terminateTree(child);
        }
      };

      // Stream decoders preserve multibyte UTF-8 characters across chunks.
      stdoutStream.setEncoding('utf8');
      stderrStream.setEncoding('utf8');
      stdoutStream.on('data', (chunk: string) => collect('stdout', chunk));
      stderrStream.on('data', (chunk: string) => collect('stderr', chunk));
      if (spec.stdin !== undefined && child.stdin) {
        child.stdin.on('error', (error) => { inputError = 'Provider stdin: ' + error.message; });
        child.stdin.end(spec.stdin, 'utf8');
      }

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.active.delete(jobId);
        reject(error);
      });

      child.once('close', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.active.delete(jobId);
        if (lineBuffer) {
          enqueueLine(lineBuffer.replace(/\r$/, ''));
          lineBuffer = '';
        }
        if (overflow) stderr = (stderr + '\n' + overflow).trim();
        void lineQueue.then(() => resolve({ exitCode, signal, stdout, stderr, timedOut, failure: overflow ?? inputError }));
      });
    });
  }

  activeCount(): number {
    return this.active.size;
  }

  cancel(jobId: string): boolean {
    const child = this.active.get(jobId);
    if (!child) return false;
    return terminateTree(child);
  }

  cancelAll(): void {
    for (const child of this.active.values()) {
      terminateTree(child);
    }
  }
}

// A successful return means cancellation was requested, not that every child
// has exited. The runner still waits for the provider's close event.
const terminating = new WeakSet<ChildProcess>();
export function terminateTree(child: ChildProcess): boolean {
  if (!child.pid) return false;
  if (terminating.has(child)) return true;
  if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null)) return false;
  terminating.add(child);
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.once('error', () => { child.kill(); });
    killer.once('exit', (code) => { if (code !== 0) child.kill(); });
    return true;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    return true;
  } catch {
    return child.kill('SIGKILL');
  }
}
