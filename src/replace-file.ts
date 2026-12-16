import { rename } from 'node:fs/promises';

/** Less than others wait for the state lock (about 18 s), so a file that stays blocked fails one change, not all. */
const LIMIT_MS = 5_000;
/** Longer than one tick of the Windows timer (about 15.6 ms). */
const AT_ONCE_MS = 20;
const PAUSE_MS = 30;

/** rename() over a file that others may be reading. Windows refuses it (EPERM) while anyone has the
 * target open, a reader of AgentMux's own too, and Node cannot ask for the POSIX rename that would not.
 *
 * Each read takes about a millisecond, but waiting for a timer between two tries does not get past it:
 * Windows wakes the timers of all processes on the same tick, so every try met the same polling readers
 * again, for seconds. Trying again at once, for longer than a tick, finds the gap between two reads. The
 * pause is for a program that keeps the file open longer. */
export async function replaceFile(from: string, to: string, limitMs = LIMIT_MS): Promise<void> {
  const start = performance.now();
  let pauseAt = start + AT_ONCE_MS;
  for (;;) {
    try { return await rename(from, to); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      const now = performance.now();
      if (now - start >= limitMs) {
        throw Object.assign(new Error('Windows did not let AgentMux replace ' + to + ' for ' + limitMs / 1000 +
          ' s: another program keeps it open, or it may not be changed (' + code + ')', { cause: error }), { code });
      }
      if (now < pauseAt) continue;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      pauseAt = performance.now() + AT_ONCE_MS;
    }
  }
}
