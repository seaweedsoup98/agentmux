// Opt-in real verification of Codex accounts added with `agentmux accounts enroll codex`.
//
//   npm run build
//   node scripts/verify-codex-account-switch.mjs <A> [<B>] [--model=gpt-6-luna] [--effort=high] [--skip-desktop-turn] [--wait-for-renewal]
//
// One ID:  a thread under A, AgentMux restarted, the token renewed, the same thread resumed.
//          OpenAI allows a refresh only from the token's earliest_refresh_at (about 54 minutes
//          after it was issued); --wait-for-renewal waits for it so the renewal really happens.
// Two IDs: one thread A -> B -> A with the same thread ID and context, two distinct ChatGPT accounts.
// Both:    the Codex app login and an AgentMux-signed-in account never continue each other's
//          threads (no prompt is sent), and the Codex app login, config.toml and AgentMux's own
//          selection are left as they were.
//
// Runs on a temporary AgentMux state and workspace, so the user's own workers and account
// selection are not touched. Prints no token, email, account identifier or thread ID.
//
// Result (scripts/codex-switch-verdict.mjs): "pass" (exit 0), "fail" (exit 1) or "inconclusive"
// (exit 2). The account label AgentMux records for a turn is its own claim, not proof: a two-ID
// run passes only with an identity verified independently for every turn. No such source exists
// yet without changing how the token reaches Codex, so a two-ID run currently ends inconclusive.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentManager } from '../dist/manager.js';
import { StateStore } from '../dist/state.js';
import { initializeE2EWorkspace } from '../dist/e2e-workspace.js';
import { discoverExecutable } from '../dist/discovery.js';
import { readSubscriptionIdentity } from '../dist/usage.js';
import { CodexLoginStore, selectedCodexLogin } from '../dist/codex-login.js';
import { assertNoCodexTurn, switchCodex } from '../dist/cli/codex-accounts.js';
import { codexSwitchVerdict } from './codex-switch-verdict.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((a) => a.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
const ids = args.filter((a) => !a.startsWith('--'));
const model = option('model', 'gpt-6-luna');
const effort = option('effort', 'high');
const desktopTurn = !args.includes('--skip-desktop-turn');
const waitForRenewal = args.includes('--wait-for-renewal');
if (process.platform !== 'win32' || process.env.AGENTMUX_AGENT_ID || ![1, 2].includes(ids.length)) {
  throw Error('Run locally on Windows with one or two saved Codex account IDs.');
}
const digest = (v) => createHash('sha256').update(v).digest('hex').slice(0, 12);
const home = homedir();
const codexHome = process.env.CODEX_HOME || join(home, '.codex');
const root = await mkdtemp(join(tmpdir(), 'agentmux-codex-accounts-'));
const cwd = join(root, 'workspace');
const store = new StateStore(join(root, 'state.json'));
const logins = new CodexLoginStore();
const report = { mode: ids.length === 2 ? 'switch' : 'restart', model, effort, steps: [], checks: {} };
let stage = 'setup';
const { executable } = await discoverExecutable('codex');

const desktopIdentity = async () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CODEX_API_KEY|CODEX_ACCESS_TOKEN|OPENAI_API_KEY)$/i.test(k)) delete env[k];
  const id = (await readSubscriptionIdentity('codex', executable, env)).identity;
  return id ? digest(id) : null;
};
const fileState = async (path, content) => {
  try {
    const s = await stat(path);
    return content ? digest(await readFile(path)) : s.size + ':' + s.mtimeMs;
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};
const deps = {
  store: logins, selectionDir: root, defaultIdentity: async () => (await desktopIdentity()) ?? undefined,
  assertIdle: () => assertNoCodexTurn(store), openBrowser: async () => {},
};
async function rollout(thread) {
  const folder = join(codexHome, 'sessions');
  const hits = [];
  for (const name of await readdir(folder, { recursive: true })) if (name.endsWith('-' + thread + '.jsonl')) hits.push(join(folder, name));
  if (hits.length !== 1) throw Error('Expected exactly one rollout for the thread, found ' + hits.length);
  return (await stat(hits[0])).size;
}

let worker, thread;
const markers = [];
/** Per-turn identity evidence for the verdict. Holds subject digests, so it is never printed. */
const observed = [];
const expectedSubjects = {};
/** The ChatGPT identity that served a turn, verified independently of AgentMux's selection. None
 * is available: the job's account label is AgentMux's own, and Codex reports no account for a
 * plan-token process. Returning unverified keeps a two-ID run from passing on the label alone. */
const independentIdentity = async () => ({ verified: false });
// One AgentMux execution owner per turn: every turn starts a fresh Codex app-server.
async function turn(label) {
  const marker = randomBytes(6).toString('hex');
  const first = !worker;
  const prefix = 'Do not use tools or access files. ';
  const manager = await AgentManager.create(store);
  let done;
  try {
    const job = first ? (await manager.spawn({
      provider: 'codex', cwd, account: 'default', access: 'read-only', workspace: 'shared', fallbackPolicy: 'strict',
      timeoutMs: 180000, model, effort, prompt: prefix + 'Remember this marker for later turns: ' + marker + '. Reply only READY.',
    })).job : await manager.send(worker, prefix + 'Remember a new marker for future turns: ' + marker +
      '. Reply with ONLY the markers I gave in PREVIOUS user messages in chronological order, separated by single spaces. Exclude the new marker.');
    worker ??= job.agentId;
    let waited;
    do { waited = await manager.wait([job.id], 60000); } while (waited.timedOut);
    done = waited.jobs[0];
    const events = (await store.events()).filter((e) => e.jobId === job.id);
    // `agentmuxLabel` is the account AgentMux says it selected: a consistency check, not proof.
    const step = { label, status: done.status, failure: done.failure?.code, agentmuxLabel: events.find((e) => e.type === 'job.succeeded')?.detail?.codexAccount ?? null,
      toolUsed: events.some((e) => e.type === 'provider.tool_started' || e.type === 'provider.tool_completed') };
    report.steps.push(step);
    if (done.status !== 'succeeded') throw Error('turn failed');
    const identity = await independentIdentity(done);
    observed.push({ label, identity });
    step.identityVerified = identity.verified === true;
    thread ??= done.nativeSessionId;
    step.sameThread = !!thread && done.nativeSessionId === thread;
    if (!step.sameThread) throw Error('missing or changed thread');
    step.expected = first ? 'READY' : markers.join(' ');
    step.recalled = done.response?.trim() === step.expected;
    step.rolloutBytes = await rollout(thread);
    delete step.expected;
    if (!step.sameThread || !step.recalled || step.toolUsed || step.agentmuxLabel !== label) throw Error('turn check failed');
    markers.push(marker);
  } finally { await manager.shutdown(); }
}

/** A send that must fail before any prompt: the rollout of `onThread` does not change. */
async function refusedTurn(label, agentId, onThread) {
  const before = await rollout(onThread);
  const manager = await AgentManager.create(store);
  try {
    const job = await manager.send(agentId, 'Reply only NO.');
    let waited;
    do { waited = await manager.wait([job.id], 60000); } while (waited.timedOut);
    const done = waited.jobs[0];
    const step = { label, status: done.status, failure: done.failure?.code, rolloutUnchanged: (await rollout(onThread)) === before,
      noPrompt: /No prompt was sent/.test(done.error ?? '') };
    report.steps.push(step);
    if (done.status === 'succeeded' || !step.rolloutUnchanged || !step.noPrompt) throw Error('cross-login check failed');
  } finally { await manager.shutdown(); }
}

const accountsSavedInNewProcess = () => new Promise((resolve) => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
  const child = spawn(process.execPath, [cli, 'accounts', 'saved', 'codex', '--json'], { env: { ...process.env, AGENTMUX_STATE_PATH: store.path }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.once('close', (code) => {
    try { resolve(code === 0 ? JSON.parse(out).map((r) => ({ id: r.id, status: r.status })) : null); } catch { resolve(null); }
  });
});

try {
  if (!executable) throw Error('codex not found');
  stage = 'preconditions';
  const before = { desktop: await desktopIdentity(), config: await fileState(join(codexHome, 'config.toml'), true), auth: await fileState(join(codexHome, 'auth.json'), false),
    selection: await selectedCodexLogin() ?? null };
  if (!before.desktop) throw Error('Codex app login not confirmed');
  const credentials = [];
  for (const id of ids) {
    const c = await logins.read(id);
    if (c.reauth || !c.refresh_token) throw Error('Account ' + id + ' needs sign-in');
    credentials.push(c);
    expectedSubjects[id] = digest(c.subject);
  }
  if (ids.length === 2 && credentials[0].subject === credentials[1].subject) throw Error('The two accounts are the same ChatGPT user');
  // The saved records differ; which one served each turn is the verdict's identity check.
  report.checks.distinctSavedSubjects = ids.length === 2 ? true : undefined;
  await mkdir(cwd);
  await initializeE2EWorkspace(cwd);

  stage = 'first turn';
  await switchCodex(deps, ids[0]);
  await turn(ids[0]);
  if (ids.length === 2) {
    for (const id of [ids[1], ids[0]]) {
      stage = 'switch to ' + id;
      await switchCodex(deps, id);
      await turn(id);
    }
  } else {
    stage = 'restart and renew';
    report.checks.restoredInNewProcess = JSON.stringify(await accountsSavedInNewProcess()) === JSON.stringify([{ id: 'default', status: 'ready' }, ...(await logins.ids()).map((id) => ({ id, status: 'ready' }))]);
    const current = await logins.read(ids[0]);
    const notBefore = current.earliest_refresh_at ?? 0;
    if (waitForRenewal && notBefore > Date.now()) {
      if (notBefore - Date.now() > 70 * 60_000) throw Error('earliest_refresh_at is unexpectedly far away');
      await new Promise((r) => setTimeout(r, notBefore - Date.now() + 15_000));
    }
    await logins.freshAccess(ids[0], 59 * 60_000);
    const renewed = await logins.read(ids[0]);
    report.checks.tokenRenewed = renewed.saved_at !== current.saved_at ? true
      : notBefore > Date.now() ? 'not yet allowed by the server (earliest_refresh_at); use --wait-for-renewal' : false;
    if (waitForRenewal && report.checks.tokenRenewed !== true) throw Error('token not renewed');
    await turn(ids[0]);
  }

  stage = 'cross-login guard';
  await switchCodex(deps, 'default');
  await refusedTurn('default on signed-in thread', worker, thread);
  if (desktopTurn) {
    const manager = await AgentManager.create(store);
    let appThread, appWorker;
    try {
      const job = (await manager.spawn({ provider: 'codex', cwd, account: 'default', access: 'read-only', workspace: 'shared', fallbackPolicy: 'strict',
        timeoutMs: 180000, prompt: 'Do not use tools or access files. Reply only READY.' })).job;
      let waited;
      do { waited = await manager.wait([job.id], 60000); } while (waited.timedOut);
      appThread = waited.jobs[0].nativeSessionId; appWorker = job.agentId;
      report.steps.push({ label: 'default', status: waited.jobs[0].status });
      if (waited.jobs[0].status !== 'succeeded') throw Error('Codex app login turn failed');
    } finally { await manager.shutdown(); }
    await switchCodex(deps, ids[0]);
    await refusedTurn(ids[0] + ' on Codex app thread', appWorker, appThread);
  }

  stage = 'final state';
  const after = { desktop: await desktopIdentity(), config: await fileState(join(codexHome, 'config.toml'), true), auth: await fileState(join(codexHome, 'auth.json'), false) };
  report.checks.desktopLoginUnchanged = after.desktop === before.desktop;
  report.checks.configUnchanged = after.config === before.config;
  // The Codex app may renew its own login meanwhile; this run never writes it.
  report.checks.authFileUntouchedObserved = after.auth === before.auth;
  report.checks.userSelectionUntouched = (await selectedCodexLogin() ?? null) === before.selection;
  report.thread = thread ? digest(thread) : null;
  const verdict = codexSwitchVerdict({ mode: report.mode, ids, checks: report.checks, turns: observed, expectedSubjects });
  report.checks.crossAccountIdentity = verdict.crossAccountIdentity;
  report.result = verdict.result;
  if (verdict.reason) report.reason = verdict.reason;
  if (verdict.result !== 'pass') { report.failedAt = stage; process.exitCode = verdict.result === 'inconclusive' ? 2 : 1; }
} catch (error) {
  report.result = 'fail';
  report.failedAt = stage;
  // Provider errors can contain sign-in data. Only print messages defined by this verifier.
  const safe = new Set(['turn failed', 'turn check failed', 'cross-login check failed', 'codex not found',
    'Codex app login not confirmed', 'The two accounts are the same ChatGPT user', 'token not renewed',
    'Codex app login turn failed', 'earliest_refresh_at is unexpectedly far away']);
  report.reason = safe.has(error?.message) ? error.message : 'Verification failed at the reported stage.';
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify(report, null, 2));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
}
