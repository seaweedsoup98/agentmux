import { Duplex } from 'node:stream';
import spawn from 'cross-spawn';
import WebSocket from 'ws';
import { agentmuxVersion } from '../broker-protocol.js';
import type { SteerResult } from '../types.js';

export class SteerNotSentError extends Error {}

export interface SteerHostOptions {
  args?: string[];
  timeoutMs?: number;
  handshakeTimeoutMs?: number;
}

const MAX_LOADED_PAGES = 20;

/** Codex's proxy carries a WebSocket over stdio, not the worker's NDJSON protocol.
 * Never start or resume a thread here. A different Desktop process may own it. */
export async function steerCodexHost(executable: string, threadId: string, text: string, options?: SteerHostOptions): Promise<SteerResult> {
  const child = spawn(executable, options?.args ?? ['app-server', 'proxy'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
  const ws = new WebSocket('ws://localhost/rpc', {
    createConnection: () => stream,
    perMessageDeflate: false,
    handshakeTimeout: options?.handshakeTimeoutMs ?? 2000,
    maxPayload: 4 * 1024 * 1024,
  });
  let waiting: { id: number; resolve: (value: any) => void; reject: (error: Error) => void } | undefined;
  let failed = false;
  function fail() {
    failed = true;
    const current = waiting;
    waiting = undefined;
    current?.reject(new Error('Codex proxy unavailable'));
  }
  child.on('error', fail);
  child.on('close', fail);
  child.stdin?.on('error', fail);
  child.stdout?.on('error', fail);
  stream.on('error', fail);
  ws.on('error', fail);
  ws.on('close', fail);
  ws.on('message', raw => {
    let value: any;
    try { value = JSON.parse(raw.toString()); } catch { return fail(); }
    if (waiting && value && typeof value === 'object' && value.id === waiting.id && value.method === undefined) {
      const current = waiting;
      waiting = undefined;
      current.resolve(value);
    }
  });
  const timer = setTimeout(fail, options?.timeoutMs ?? 4500);
  timer.unref?.();
  try {
    if (failed) throw new Error('Codex proxy unavailable');
    if (ws.readyState !== WebSocket.OPEN) {
      await new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          waiting = undefined;
          resolve();
        };
        waiting = { id: 0, resolve: onOpen, reject };
        ws.once('open', onOpen);
      });
    }
    let id = 0;
    return await steerLoadedThread(threadId, text, async (method, params) => {
      if (failed || ws.readyState !== WebSocket.OPEN) throw new SteerNotSentError('Codex proxy closed');
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        waiting = { id: requestId, resolve, reject };
        try {
          ws.send(JSON.stringify({ id: requestId, method, params }), err => { if (err) fail(); });
        } catch (error) {
          waiting = undefined;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }, () => {
      if (failed || ws.readyState !== WebSocket.OPEN) throw new SteerNotSentError('Codex proxy closed');
      ws.send(JSON.stringify({ method: 'initialized', params: {} }), err => { if (err) fail(); });
    });
  } catch { return 'unavailable'; }
  finally {
    clearTimeout(timer);
    waiting = undefined;
    failed = true;
    ws.terminate();
    stream.destroy();
    if (child.exitCode === null) child.kill(); // only the helper we just spawned
  }
}

type Rpc = (method: string, params: object) => Promise<any>;

/** No replay if the steer went out and its response was lost. */
export async function steerLoadedThread(threadId: string, text: string, rpc: Rpc, initialized: () => void): Promise<SteerResult> {
  if (!threadId) return 'unavailable';
  let sent = false;
  try {
    const init = await rpc('initialize', { clientInfo: { name: 'agentmux', version: agentmuxVersion() }, capabilities: { experimentalApi: false } });
    if (init?.error || !init?.result) return 'unavailable';
    initialized();
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    let loaded = false;
    for (let i = 0; i < MAX_LOADED_PAGES; i++) {
      const reply = await rpc('thread/loaded/list', cursor ? { limit: 100, cursor } : { limit: 100 });
      const page = reply?.result;
      if (reply?.error || !Array.isArray(page?.data)) return 'unavailable';
      if (page.data.includes(threadId)) {
        loaded = true;
        break;
      }
      const next = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (!next || seenCursors.has(next)) return 'unavailable';
      seenCursors.add(next);
      cursor = next;
    }
    if (!loaded) return 'unavailable';
    const turns = await rpc('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    if (turns?.error || !Array.isArray(turns?.result?.data)) return 'unavailable';
    const items = turns.result.data;
    const row = items[0];
    const active = row?.turn ?? row;
    if ((typeof row?.threadId === 'string' && row.threadId !== threadId) ||
        (typeof active?.threadId === 'string' && active.threadId !== threadId)) return 'unavailable';
    if (active?.status !== 'inProgress' || typeof active.id !== 'string' || !active.id.trim()) return 'unavailable';
    if (items.slice(1).some((entry: any) => { const t = entry?.turn ?? entry; return t?.status === 'inProgress' && t?.id !== active.id; })) {
      return 'unavailable';
    }
    sent = true;
    const reply = await rpc('turn/steer', {
      threadId, expectedTurnId: active.id, input: [{ type: 'text', text, text_elements: [] }],
    });
    if (reply?.error !== undefined) {
      const code = reply.error?.code;
      const wrongTurn = code === -32000 && /expectedTurnId mismatch|wrong turn/i.test(reply.error?.message ?? '');
      return reply.result === undefined && (wrongTurn || code === -32600 || code === -32601 || code === -32602)
        ? 'unavailable' : 'unknown';
    }
    return reply?.result?.turnId === active.id ? 'steer' : 'unknown';
  } catch (error) {
    if (error instanceof SteerNotSentError) return 'unavailable';
    return sent ? 'unknown' : 'unavailable';
  }
}
