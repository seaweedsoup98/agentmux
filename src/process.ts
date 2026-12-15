import type { ChildProcess } from 'node:child_process';
import spawn from 'cross-spawn';
import { nativeProcessEnvironment } from './provider-env.js';
import type { CommandSpec, ProcessResult } from './types.js';

const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
export const MAX_STREAM_LINE_CHARS = 16 * 1024 * 1024;
export const MAX_STREAM_STDERR_CHARS = 64 * 1024;
/** How long output may stay open after the process itself has exited. */
export const PIPE_GRACE_MS = 2000;

export interface ProcessRunOptions {
  claudeStreamInput?: boolean;
  timeoutMs?: number;
  stream?: boolean;
  maxLineChars?: number;
  maxStderrChars?: number;
  maxOutputChars?: number;
}

function claudeInput(content: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }) + '\n';
}

export class ProcessRunner {
  private readonly active = new Map<string, ChildProcess>();
  private readonly input = new Map<string, ChildProcess>();

  async steer(jobId: string, text: string): Promise<import('./types.js').SteerResult> {
    const child = this.input.get(jobId);
    if (!child?.stdin?.writable || child.exitCode !== null || child.signalCode !== null) return 'unavailable';
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve('unknown'), 5000);
      child.stdin!.write(claudeInput(text), error => {
        clearTimeout(timer);
        resolve(error ? 'unknown' : 'stream');
      });
    });
  }

  run(
    jobId: string,
    spec: CommandSpec,
    onStdoutLine?: (line: string) => void | Promise<void>,
    timeoutOrOptions: number | ProcessRunOptions = 30 * 60_000,
  ): Promise<ProcessResult> {
    const options: ProcessRunOptions =
      typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
    const timeoutMs = options.timeoutMs ?? 30 * 60_000;
    const stream = Boolean(options.stream);
    const maxLineChars = options.maxLineChars ?? MAX_STREAM_LINE_CHARS;
    const maxStderrChars = options.maxStderrChars ?? MAX_STREAM_STDERR_CHARS;
    const maxOutputChars = options.maxOutputChars ?? MAX_OUTPUT_CHARS;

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
      let lineParts: string[] = [];
      let lineLength = 0;
      let droppingLine = false;
      let droppedLines = 0;
      let pendingLines: string[] = [];
      let pendingIndex = 0;
      let draining = false;
      let drainWaiters: Array<() => void> = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        terminateTree(child);
      }, timeoutMs);
      timer.unref();

      const drainQueue = (): void => {
        while (pendingIndex < pendingLines.length) {
          const next = pendingLines[pendingIndex++]!;
          let res: void | Promise<void>;
          try {
            res = onStdoutLine!(next);
          } catch {
            res = undefined;
          }
          if (res && typeof (res as PromiseLike<void>).then === 'function') {
            Promise.resolve(res).then(drainQueue, drainQueue);
            return;
          }
        }
        pendingLines = [];
        pendingIndex = 0;
        draining = false;
        const waiters = drainWaiters;
        drainWaiters = [];
        for (const done of waiters) done();
        if (!settled && !stdoutStream.destroyed) stdoutStream.resume();
      };

      const enqueueLine = (line: string): void => {
        if (options.claudeStreamInput && !child.stdin?.writableEnded) {
          // Accept follow-ups only between init and the terminal result, on this exact process.
          try {
            const event = JSON.parse(line);
            if (event.type === 'system' && event.subtype === 'init') this.input.set(jobId, child);
            if (event.type === 'result') {
              this.input.delete(jobId);
              child.stdin?.end();
            }
          } catch { /* The provider parser handles invalid output. */ }
        }
        if (!onStdoutLine || !line.trim()) return;
        if (draining) {
          pendingLines.push(line);
          return;
        }
        let res: void | Promise<void>;
        try {
          res = onStdoutLine(line);
        } catch {
          res = undefined;
        }
        if (res && typeof (res as PromiseLike<void>).then === 'function') {
          draining = true;
          if (!settled && !stdoutStream.destroyed) stdoutStream.pause();
          Promise.resolve(res).then(drainQueue, drainQueue);
        }
      };

      const waitForLines = (): Promise<void> => {
        if (!draining) return Promise.resolve();
        return new Promise<void>((done) => {
          drainWaiters.push(done);
        });
      };

      const collect = (target: 'stdout' | 'stderr', text: string): void => {
        if (stream) {
          if (target === 'stdout') {
            let start = 0;
            while (start < text.length) {
              const newline = text.indexOf('\n', start);
              if (newline === -1) {
                const rest = start === 0 ? text : text.slice(start);
                if (!droppingLine) {
                  // Allow 1 extra char tolerance in case the trailing char is '\r' before '\n'.
                  if (lineLength + rest.length > maxLineChars + 1) {
                    lineParts = [];
                    lineLength = 0;
                    droppingLine = true;
                  } else {
                    lineParts.push(rest);
                    lineLength += rest.length;
                  }
                }
                break;
              }
              const segment = text.slice(start, newline);
              start = newline + 1;
              if (droppingLine) {
                droppedLines += 1;
                droppingLine = false;
                continue;
              }
              const rawLength = lineLength + segment.length;
              const endsWithCr = segment.length > 0
                ? segment.charCodeAt(segment.length - 1) === 13
                : (lineParts.length > 0 && lineParts[lineParts.length - 1]!.endsWith('\r'));
              const effectiveLength = endsWithCr ? rawLength - 1 : rawLength;
              if (effectiveLength > maxLineChars) {
                droppedLines += 1;
                lineParts = [];
                lineLength = 0;
                continue;
              }
              const rawLine = lineParts.length === 0
                ? segment
                : (lineParts.push(segment), lineParts.join(''));
              lineParts = [];
              lineLength = 0;
              enqueueLine(endsWithCr ? rawLine.slice(0, -1) : rawLine);
            }
          } else {
            if (text.length >= maxStderrChars) {
              stderr = text.slice(-maxStderrChars);
            } else {
              stderr += text;
              if (stderr.length > maxStderrChars) {
                stderr = stderr.slice(-maxStderrChars);
              }
            }
          }
          return;
        }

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
        if (stdout.length + stderr.length > maxOutputChars) {
          overflow = maxOutputChars === MAX_OUTPUT_CHARS
            ? 'Provider output exceeded 4 MiB'
            : 'Provider output exceeded ' + maxOutputChars + ' chars';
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
        if (options.claudeStreamInput) child.stdin.write(claudeInput(spec.stdin));
        else child.stdin.end(spec.stdin, 'utf8');
      }

      child.once('error', (error) => {
        this.input.delete(jobId);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.active.delete(jobId);
        reject(error);
      });

      // 'close' waits for every holder of the output pipes. A descendant that outlives the
      // process (a background helper, or a tree taskkill could not end, as in AGY's sandbox)
      // would hold them open forever. Once the process has exited, read what is already
      // buffered, then stop. Time spent paused for our own line handlers does not count.
      let pipesHeld = false;
      let exitTimer: NodeJS.Timeout | undefined;
      const stopReadingAfterExit = (): void => {
        if (settled) return;
        if (draining) {
          exitTimer = setTimeout(stopReadingAfterExit, PIPE_GRACE_MS);
          return;
        }
        pipesHeld = true;
        stdoutStream.destroy();
        stderrStream.destroy();
      };
      child.once('exit', () => {
        exitTimer = setTimeout(stopReadingAfterExit, PIPE_GRACE_MS);
      });

      child.once('close', (exitCode, signal) => {
        this.input.delete(jobId);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(exitTimer);
        if (pipesHeld) {
          stderr = (stderr + '\nAgentMux stopped reading output ' + PIPE_GRACE_MS / 1000 +
            ' s after the process exited: a process it started still held the output open.').trim();
        }
        this.active.delete(jobId);
        if (stream) {
          if (droppingLine) {
            droppedLines += 1;
            droppingLine = false;
          } else if (lineLength > 0) {
            const rawLine = lineParts.join('');
            lineParts = [];
            lineLength = 0;
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (line.length > maxLineChars) {
              droppedLines += 1;
            } else {
              enqueueLine(line);
            }
          }
        } else if (lineBuffer) {
          enqueueLine(lineBuffer.replace(/\r$/, ''));
          lineBuffer = '';
        }
        if (overflow) stderr = (stderr + '\n' + overflow).trim();
        void waitForLines().then(() => resolve({ exitCode, signal, stdout, stderr, timedOut, failure: overflow ?? inputError, droppedLines }));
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
