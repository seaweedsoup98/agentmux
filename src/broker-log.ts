import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentmuxHome } from './state.js';

/** A log past this size is moved to <name>.1 (replacing the older one), so at most two files exist. */
export const BROKER_LOG_LIMIT = 4 * 1024 * 1024;

export function brokerLogPath(home = agentmuxHome()): string {
  return join(home, 'logs', 'broker.log');
}

/** Rotate the log when it has passed the limit. A file another process holds open is left to the next try. */
export function rotateLog(path: string, limit = BROKER_LOG_LIMIT): void {
  let size: number;
  try { size = statSync(path).size; } catch { return; }
  if (size <= limit) return;
  try { renameSync(path, path + '.1'); } catch { /* rotated by the next writer */ }
}

/** Append one timestamped line. Logging never breaks the broker. */
export function writeLog(path: string, line: string, limit = BROKER_LOG_LIMIT): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rotateLog(path, limit);
    appendFileSync(path, new Date().toISOString() + ' ' + line.replace(/\r?\n/g, '\n  ') + '\n', { mode: 0o600 });
  } catch { /* the log is a diagnostic aid only */ }
}

/** Open the log for a starting broker's stdout and stderr, so even a crash before its first line is kept.
 * Returns the size before the start, to read back what this start wrote. */
export function openLogForChild(path: string, limit = BROKER_LOG_LIMIT): { fd: number; offset: number } | undefined {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rotateLog(path, limit);
    let offset = 0;
    try { offset = statSync(path).size; } catch { /* a new file */ }
    return { fd: openSync(path, 'a', 0o600), offset };
  } catch { return undefined; }
}

/** The last lines written since offset (at most about 4 KiB), for an error message: without stack frames,
 * which would push the error itself out. */
export function logTail(path: string, offset: number, lines = 8): string {
  try {
    const size = statSync(path).size;
    const start = Math.max(offset, size - 4096);
    if (size <= start) return '';
    const buffer = Buffer.alloc(size - start);
    const fd = openSync(path, 'r');
    try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
    return buffer.toString('utf8').split(/\r?\n/)
      .filter((line) => line.trim() && !/^\s+at\s/.test(line) && !/^Node\.js v\d/.test(line))
      .slice(-lines).map((line) => line.trim()).join(' | ');
  } catch { return ''; }
}
