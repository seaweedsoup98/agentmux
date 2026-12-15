import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import spawn from 'cross-spawn';
import { nativeProcessEnvironment } from '../provider-env.js';
import { terminateTree } from '../process.js';

// Opt-in live verification. Never publish prompts, responses or login RPCs.
const turnTrace = channel('agentmux.turn');

/** Minimal ACP v1 JSON-RPC 2.0 client over a child's stdio (newline-delimited JSON).
 * No fs or terminal client capabilities are advertised: agents use their own sandboxed tools. */

export const ACP_PROTOCOL_VERSION = 1;
const MAX_STDERR = 64 * 1024;
const MAX_LINE = 8 * 1024 * 1024;

export class AcpError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) { super(message); }
}

export interface AcpLaunch {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

type RequestHandler = (params: any) => Promise<unknown>;
type NotificationHandler = (params: any) => void;

export class AcpConnection {
  private readonly child: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<string, NotificationHandler>();
  private buffer = '';
  private stderrText = '';
  private exitError?: Error;
  private readonly exitListeners = new Set<(error: Error) => void>();
  readonly exited: Promise<Error>;

  /** `label` names the agent in start/exit errors (default "ACP agent"); the wire format is
   * plain newline-delimited JSON-RPC, so other stdio JSON-RPC servers (Codex app-server) reuse it. */
  constructor(launch: AcpLaunch, options: { label?: string } = {}) {
    const label = options.label ?? 'ACP agent';
    this.child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: nativeProcessEnvironment(launch.command, launch.env ?? process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const { stdout, stderr, stdin } = this.child;
    if (!stdout || !stderr || !stdin) throw new Error(label + ' process did not expose stdio pipes');
    stdout.setEncoding('utf8');
    stderr.setEncoding('utf8');
    stdout.on('data', (chunk: string) => this.onData(chunk));
    stderr.on('data', (chunk: string) => {
      this.stderrText = (this.stderrText + chunk).slice(-MAX_STDERR);
    });
    stdin.on('error', () => undefined);
    this.exited = new Promise<Error>((resolve) => {
      const finish = (error: Error) => {
        if (this.exitError) return;
        this.exitError = error;
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
        for (const listener of this.exitListeners) listener(error);
        resolve(error);
      };
      this.child.once('error', (error) => finish(new AcpError(label + ' failed to start: ' + error.message)));
      this.child.once('close', (code, signal) => finish(new AcpError(
        label + ' exited (' +(signal ?? 'code ' + code) + ')' + (this.stderrText.trim() ? ': ' + lastLines(this.stderrText) : ''))));
    });
  }

  get alive(): boolean { return !this.exitError; }
  get pid(): number | undefined { return this.child.pid; }
  get stderr(): string { return this.stderrText; }

  onExit(listener: (error: Error) => void): () => void {
    if (this.exitError) { listener(this.exitError); return () => undefined; }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onRequest(method: string, handler: RequestHandler): void { this.requestHandlers.set(method, handler); }
  onNotification(method: string, handler: NotificationHandler): void { this.notificationHandlers.set(method, handler); }

  request<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.exitError) return Promise.reject(this.exitError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (fn: () => void) => { if (timer) clearTimeout(timer); fn(); };
      this.pending.set(id, {
        method,
        resolve: (value) => settle(() => {
          if (turnTrace.hasSubscribers && ['turn/start', 'turn/steer', 'session/prompt'].includes(method)) {
            const p = params as { threadId?: string; sessionId?: string; expectedTurnId?: string } | undefined;
            const r = value as { turn?: { id?: string }; turnId?: string } | undefined;
            turnTrace.publish({ method, rpcId: id, sessionId: p?.threadId ?? p?.sessionId,
              expected: p?.expectedTurnId, turnId: r?.turn?.id ?? r?.turnId });
          }
          resolve(value);
        }),
        reject: (error) => settle(() => reject(error)),
      });
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpError('ACP request timed out: ' + method));
        }, timeoutMs);
        timer.unref();
      }
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.exitError) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  /** Close stdin, then terminate the process tree if it does not exit promptly. */
  async close(graceMs = 1500): Promise<void> {
    if (this.exitError) return;
    try { this.child.stdin?.end(); } catch { /* already closed */ }
    const timer = new Promise<void>((resolve) => { const t = setTimeout(resolve, graceMs); t.unref(); });
    await Promise.race([this.exited.then(() => undefined), timer]);
    if (!this.exitError) {
      terminateTree(this.child);
      await Promise.race([this.exited.then(() => undefined), new Promise<void>((r) => { const t = setTimeout(r, 3000); t.unref(); })]);
    }
  }

  kill(): void { if (!this.exitError) terminateTree(this.child); }

  private write(message: unknown): void {
    try { this.child.stdin?.write(JSON.stringify(message) + '\n', 'utf8'); } catch { /* exit handler reports */ }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE && this.buffer.indexOf('\n') < 0) {
      this.buffer = '';
      this.kill();
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let message: any;
    try { message = JSON.parse(line); } catch { return; } // Diagnostics on stdout are ignored.
    if (!message || typeof message !== 'object') return;
    if (message.method === undefined && message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) {
        const err = message.error;
        entry.reject(new AcpError(entry.method + ': ' + (typeof err.message === 'string' ? err.message : 'ACP error'), err.code, err.data));
      } else entry.resolve(message.result);
      return;
    }
    if (typeof message.method !== 'string') return;
    if (message.id === undefined || message.id === null) {
      try { this.notificationHandlers.get(message.method)?.(message.params); } catch { /* listener errors never kill the stream */ }
      return;
    }
    const handler = this.requestHandlers.get(message.method);
    if (!handler) {
      this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not supported by agentmux: ' + message.method } });
      return;
    }
    // A handler that throws synchronously still answers the request instead of crashing the stream.
    Promise.resolve().then(() => handler(message.params)).then(
      (result) => this.write({ jsonrpc: '2.0', id: message.id, result: result ?? null }),
      (error) => this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }),
    );
  }
}

function lastLines(text: string): string {
  return text.trim().split(/\r?\n/).slice(-5).join(' | ').slice(0, 600);
}
