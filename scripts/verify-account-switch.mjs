// Opt-in real network test. Use only a fresh worker in a disposable repository.
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, stat, readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentManager } from '../dist/manager.js';
import { StateStore } from '../dist/state.js';
import { initializeE2EWorkspace } from '../dist/e2e-workspace.js';
import { discoverExecutable } from '../dist/discovery.js';
import { readSubscriptionIdentity } from '../dist/usage.js';
import { withLoginOps, resolveLogin, switchLogin } from '../dist/cli/native-accounts.js';
import { claudeAccountDeps, switchClaude } from '../dist/cli/claude-accounts.js';
import { claudeLoginEnvironment } from '../dist/claude-login.js';
import { selectedAgyEnvironment } from '../dist/agy-login.js';

const [provider, ...args] = process.argv.slice(2);
// An explicit diagnostic option for an account already known to have no
// remaining turns. A login-only step always makes the overall run incomplete.
const loginOnly = args.find(arg => arg.startsWith('--login-only='))?.slice('--login-only='.length);
const selectors = args.filter(arg => !arg.startsWith('--login-only='));
if (loginOnly !== undefined && !selectors.includes(loginOnly)) throw Error('Specify the saved ID of a target account.');
const paths = {
  claude: ['.claude', 'settings.json'],
  codex: ['.codex', 'config.toml'],
  antigravity: ['.gemini', 'antigravity-cli', 'settings.json'],
};
if (!Object.hasOwn(paths, provider) || process.env.AGENTMUX_AGENT_ID) throw Error('Specify claude, codex or antigravity locally.');
const root = await mkdtemp(join(tmpdir(), 'agentmux-resume-'));
const cwd = join(root, 'workspace');
const store = new StateStore(join(root, 'state.json'));
const markers = [];
const { executable } = await discoverExecutable(provider);
let login = async () => (await readSubscriptionIdentity(provider, executable,
  provider === 'antigravity' ? await selectedAgyEnvironment() : process.env)).identity;
const settings = async () => {
  try { return createHash('sha256').update(await readFile(join(homedir(), ...paths[provider]))).digest('hex'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
let worker, session, stage = 'setup';
const report = { provider, mode: selectors.length ? 'switch' : 'baseline', turns: [] };

async function transcript() {
  const home = homedir();
  if (provider === 'antigravity') return join(home, '.gemini', 'antigravity-cli', 'conversations', session + '.db');
  if (provider === 'claude') {
    const folder = join(home, '.claude', 'projects');
    for (const name of await readdir(folder)) {
      const path = join(folder, name, session + '.jsonl');
      if (await stat(path).catch(() => undefined)) return path;
    }
  } else {
    const folder = join(home, '.codex', 'sessions');
    for (const name of await readdir(folder, { recursive: true })) {
      if (name.endsWith('-' + session + '.jsonl')) return join(folder, name);
    }
  }
  throw Error('No native transcript');
}

// Close only this test's local execution owner after each turn. A cached
// provider process could otherwise answer from memory under the old account.
async function turn(expected) {
  stage = 'login before turn';
  if (!expected || await login() !== expected) throw Error();
  const first = !worker;
  const marker = randomBytes(8).toString('hex');
  const expectedReply = first ? 'READY' : markers.join(' ');
  const manager = await AgentManager.create(store);
  try {
    stage = first ? 'spawn' : 'resume';
    const prefix = 'Do not use tools or access files. ';
    const job = first ? (await manager.spawn({
      provider, cwd, account: 'default', access: 'read-only', workspace: 'shared',
      fallbackPolicy: 'strict', timeoutMs: 120000,
      prompt: prefix + 'Remember this marker for later turns: ' + marker + '. Reply only READY.',
    })).job : await manager.send(worker, prefix + 'Remember a new marker for future turns: ' + marker +
      '. Reply with ONLY the markers I gave in PREVIOUS user messages in chronological order, separated by single spaces. Exclude the new marker.');
    worker ??= job.agentId;
    let result;
    do { result = await manager.wait([job.id], 60000); } while (result.timedOut);
    const done = result.jobs[0];
    if (done.status !== 'succeeded') {
      report.failure = done.failure?.code ?? done.status;
      throw Error();
    }
    session ??= done.nativeSessionId;
    stage = 'session ID';
    if (!session || !/^[a-f0-9-]{36}$/i.test(session) || session !== done.nativeSessionId || done.agentId !== worker) throw Error();
    stage = 'context';
    const usedTool = (await store.events()).some(event => event.jobId === job.id && event.type === 'provider.tool_started');
    if (done.response?.trim() !== expectedReply || usedTool) throw Error();
    markers.push(marker);
  } finally {
    await manager.shutdown();
  }
  stage = 'login after turn';
  if (await login() !== expected) throw Error();
  stage = 'native transcript';
  const file = await transcript();
  const info = await stat(file);
  if (!info.size) throw Error();
  report.turns.push({ session: createHash('sha256').update(session).digest('hex').slice(0,12),
    loginMatched: true, priorMarkersRecalled: markers.length - 1, nativeBytes: info.size });
}

try {
  if (!executable) throw Error();
  await mkdir(cwd);
  await initializeE2EWorkspace(cwd);
  const before = await settings();
  if (!selectors.length) {
    const original = await login();
    await turn(original);
    await turn(original);
  } else if (provider === 'claude') {
    // AgentMux's own Claude logins: the selection is this test's (beside its state file), and the
    // conversation is the one in ~/.claude/projects, continued under each login in turn.
    stage = 'preflight';
    const deps = { ...claudeAccountDeps(executable), store };
    const envOf = id => id === 'default' ? Promise.resolve(process.env) : claudeLoginEnvironment(id, process.env);
    const identityOf = async id => (await readSubscriptionIdentity('claude', executable, await envOf(id))).identity;
    let current = 'default';
    login = () => identityOf(current);
    const ids = ['default', ...selectors];
    const identities = await Promise.all(ids.map(identityOf));
    if (identities.some(i => !i) || new Set(identities).size !== ids.length) throw Error();
    await turn(identities[0]);
    report.switches = [];
    try {
      for (const target of [...selectors, 'default']) {
        stage = 'switch';
        if (!(await switchClaude(deps, target)).changed) throw Error();
        current = target;
        const step = { loginVerified: true, resumed: false };
        report.switches.push(step);
        if (target === loginOnly) {
          step.skipped = true;
          report.incomplete = true;
          process.exitCode = 2;
          continue;
        }
        await turn(identities[ids.indexOf(target)]);
        step.resumed = true;
      }
    } finally {
      if (current !== 'default') await switchClaude(deps, 'default');
      report.restored = true;
    }
  } else await withLoginOps(provider, async ops => {
    stage = 'preflight';
    login = ops.identity;
    const original = await login();
    const rows = await ops.list();
    const targets = selectors.map(id => resolveLogin(rows, id));
    const start = rows.find(row => row.identity === original);
    if (!start || targets.length !== 1 ||
        new Set([original, ...targets.map(t => t.identity)]).size !== targets.length + 1) throw Error();
    stage = 'provider idle check';
    await ops.assertIdle();
    await turn(original);
    report.switches = [];
    let previous = original;
    try {
      for (const target of [...targets, start]) {
        stage = 'switch';
        if (await login() !== previous || resolveLogin(await ops.list(), target.id).identity !== target.identity) throw Error();
        if (!(await switchLogin(target.id, ops)).changed || await login() !== target.identity) throw Error();
        const step = { loginVerified: true, resumed: false };
        report.switches.push(step);
        previous = target.identity;
        if (target.id === loginOnly) {
          step.skipped = true;
          report.incomplete = true;
          process.exitCode = 2;
          continue;
        }
        await turn(previous);
        step.resumed = true;
      }
    } finally {
      report.restored = false;
      if (await login() !== original && resolveLogin(await ops.list(), start.id).identity === original) {
        await switchLogin(start.id, ops);
      }
      report.restored = await login() === original;
      if (!report.restored) throw Error();
    }
  });
  stage = 'settings';
  report.settingsUnchanged = before === await settings();
  if (!report.settingsUnchanged) throw Error();
} catch {
  report.failedAt = stage;
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify(report));
  await rm(root, { recursive: true, force: true });
}
