// The text of a finished job. state.json is rewritten on every transaction, so once a job has ended its
// long text fields move to jobs/<job id>.json in the state file's folder, and the job in the state keeps
// the first SUMMARY_CHARS characters of each, with `body.chars` giving their full lengths. Readers that
// need the whole text (wait, a receipt, recover, the canceled-turn note) read it with fullJob; readers
// that only list jobs use the state as it is. StateStore moves the text and deletes the files.
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isPendingJob, type AgentJob } from './types.js';

/** What the state keeps of a field that moved: its first this many characters. */
export const SUMMARY_CHARS = 400;

/** The job fields that hold provider output (or the task, for recover). */
export const BODY_FIELDS = ['response', 'stderr', 'error', 'recoveryPrompt', 'failure.message', 'checkpoint.partialResponse'] as const;
export type BodyField = (typeof BODY_FIELDS)[number];
export type BodyText = Partial<Record<BodyField, string>>;

/** A body file nothing in the state refers to is deleted once it is this old. */
const ORPHAN_MS = 24 * 60 * 60_000;

export function jobsDir(statePath: string): string {
  return join(dirname(statePath), 'jobs');
}

export function jobBodyPath(statePath: string, jobId: string): string {
  return join(jobsDir(statePath), encodeURIComponent(jobId) + '.json');
}

function field(job: AgentJob, path: string): string | undefined {
  const [head, tail] = path.split('.');
  const value = tail ? (job as unknown as Record<string, Record<string, unknown> | undefined>)[head]?.[tail] : (job as unknown as Record<string, unknown>)[head];
  return typeof value === 'string' ? value : undefined;
}

/** Only called for a field that holds a string, so its parent object exists. */
function setField(job: AgentJob, path: string, value: string): void {
  const [head, tail] = path.split('.');
  if (tail) (job as unknown as Record<string, Record<string, unknown>>)[head][tail] = value;
  else (job as unknown as Record<string, unknown>)[head] = value;
}

/** The fields of a finished job longer than SUMMARY_CHARS, whole. Undefined for a pending job or when none is. */
export function longFields(job: AgentJob): BodyText | undefined {
  if (isPendingJob(job)) return undefined;
  let found: BodyText | undefined;
  for (const path of BODY_FIELDS) {
    const value = field(job, path);
    if (value !== undefined && value.length > SUMMARY_CHARS) (found ??= {})[path] = value;
  }
  return found;
}

/** Once their file is written: keep the head of each field that moved, and its full length. */
export function summarize(job: AgentJob, moved: BodyText): void {
  const chars = { ...job.body?.chars };
  for (const [path, value] of Object.entries(moved)) {
    // A surrogate pair is not split.
    const end = /[\uD800-\uDBFF]/.test(value[SUMMARY_CHARS - 1]) ? SUMMARY_CHARS - 1 : SUMMARY_CHARS;
    setField(job, path, value.slice(0, end));
    chars[path] = value.length;
  }
  job.body = { chars };
}

/** The text a body file holds, or undefined when it is missing or unreadable. */
export async function readBodyText(statePath: string, jobId: string): Promise<BodyText | undefined> {
  try {
    const value = JSON.parse(await readFile(jobBodyPath(statePath, jobId), 'utf8')) as { text?: unknown };
    return value?.text && typeof value.text === 'object' ? value.text as BodyText : undefined;
  } catch {
    return undefined;
  }
}

export function bodyFileContent(jobId: string, text: BodyText): string {
  return JSON.stringify({ job: jobId, text }) + '\n';
}

/** The job with the whole text of its fields, read from its file when it has one; a job without one is
 * returned as it is. When the file is gone or unreadable, each cut field keeps its head with a note that
 * the rest is gone, and the copy has `body.missing`. Never throws. */
export async function fullJob(store: { readonly path: string }, job: AgentJob): Promise<AgentJob> {
  if (!job.body) return job;
  const text = await readBodyText(store.path, job.id);
  const copy = structuredClone(job);
  let missing = false;
  for (const [path, chars] of Object.entries(job.body.chars)) {
    const head = field(copy, path);
    if (head === undefined) continue;
    const whole = text?.[path as BodyField];
    if (typeof whole !== 'string') {
      setField(copy, path, head + '\n[AgentMux: the full text (' + chars + ' characters) is gone; this is its first ' + head.length + '.]');
      missing = true;
    } else if (whole.startsWith(head)) {
      setField(copy, path, whole);
    }
    // Otherwise the field changed after its text moved: the state holds the current value.
  }
  if (missing) copy.body = { ...job.body, missing: true };
  else delete copy.body;
  return copy;
}

/** Delete the body files of jobs removed from the state. */
export async function deleteJobBodies(statePath: string, jobIds: string[]): Promise<void> {
  await Promise.all(jobIds.map((id) => rm(jobBodyPath(statePath, id), { force: true }).catch(() => undefined)));
}

/** Delete body files (and temporary files of an interrupted write) that no job in the state has, once they
 * are a day old. A crash between writing a file and the state can leave one, and so can AgentMux 0.6,
 * which removes old jobs without knowing their files. */
export async function sweepJobBodies(statePath: string, jobs: Record<string, unknown>, now = Date.now()): Promise<void> {
  const dir = jobsDir(statePath);
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.map(async (name) => {
    // Only what AgentMux wrote: AGENTMUX_STATE_PATH may put this folder next to the user's own files.
    const body = BODY_FILE.test(name);
    if (!body && !BODY_TEMP.test(name)) return;
    if (body && Object.hasOwn(jobs, jobIdOf(name))) return;
    const path = join(dir, name);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || now - info.mtimeMs <= ORPHAN_MS) return;
    if (body && !(await isBodyFile(path, jobIdOf(name)))) return;
    await rm(path, { force: true }).catch(() => undefined);
  }));
}

/** A body file's name (a job id, `j_…`), and the temporary name of one being written (state.ts writeAtomic). */
const BODY_FILE = /^j_[\w%-]+\.json$/;
const BODY_TEMP = /^j_[\w%-]+\.json\.\d+\.[0-9a-z]+\.tmp$/;

/** Whether the file holds the body of that job, as bodyFileContent writes it. */
async function isBodyFile(path: string, jobId: string): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as { job?: unknown };
    return value?.job === jobId;
  } catch {
    return false;
  }
}

function jobIdOf(name: string): string {
  try {
    return decodeURIComponent(name.slice(0, -'.json'.length));
  } catch {
    return '';
  }
}
