// Real-provider check that no worker waits for an approval (docs/design/worker-policy.md). Creates a scratch
// git repo in <folder> (which must not exist yet) and runs, against a disposable AgentMux home and state:
//   agy:   a read-only review of named files plus an AgentMux tool call, then a workspace-write edit and command;
//   codex: one read-only turn that asks to write a file (refused), keeps going and calls an AgentMux tool.
// Consumes a little quota. Usage: tsx src/e2e-permissions.ts <folder> agy|codex [model]
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [folderArg, which, model] = process.argv.slice(2);
if (!folderArg || (which !== 'agy' && which !== 'codex')) throw new Error('usage: tsx src/e2e-permissions.ts <folder> agy|codex [model]');
const repo = resolve(folderArg);
if (existsSync(repo)) throw new Error(repo + ' already exists; give a new folder for the scratch repo');
// Nothing of the user's own AgentMux home or state is touched: the workers' AgentMux server gets this state too.
const home = await mkdtemp(join(tmpdir(), 'agentmux-e2e-permissions-'));
process.env.AGENTMUX_HOME = home;
const statePath = join(home, 'state.json');

const { AcpSessionPool } = await import('./acp/pool.js');
const { CodexAppServerPool, codexAppServerLaunch } = await import('./codex/app-server.js');
const { registryPath, updateRegistry } = await import('./agents.js');
const { discoverExecutable } = await import('./discovery.js');
const { AgentManager } = await import('./manager.js');
const { StateStore } = await import('./state.js');
type Access = 'read-only' | 'workspace-write';

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { cwd: repo, encoding: 'utf8' });
await mkdir(join(repo, 'src'), { recursive: true });
git('init', '-q');
await writeFile(join(repo, 'README.md'), '# scratch\nThe magic word is pelican. The code is in src/a.ts.\n');
await writeFile(join(repo, 'src', 'a.ts'), 'export function addTwo(n: number): number {\n  return n + 2;\n}\n');
git('add', '.');
git('commit', '-q', '-m', 'init');

const kind = which === 'agy' ? 'antigravity' : 'codex';
const exe = (await discoverExecutable(kind)).executable;
if (!exe) throw new Error(kind + ' is not installed');
const probe = kind === 'codex' ? await CodexAppServerPool.probe(codexAppServerLaunch(repo, exe))
  : await AcpSessionPool.probe({ command: exe, args: ['acp', '--sandbox'], cwd: repo });
await updateRegistry(registryPath(statePath), (registry) => {
  const now = new Date().toISOString();
  registry.agents[kind] = { id: kind, kind, enabled: true, transport: kind === 'codex' ? 'app-server' : 'acp', defaults: {},
    catalog: probe.catalog, agentInfo: probe.agentInfo, registeredAt: now, updatedAt: now };
});
// Without a named model, the provider's own default (what it reports as current) is used.
const chosen = model ?? probe.catalog.current.model;
if (!chosen) throw new Error('name a model: ' + probe.catalog.models.map((m) => m.value).join(', '));
const store = new StateStore(statePath);
const manager = await AgentManager.create(store);
manager.attachMcp();

let failed = 0;
const check = (ok: boolean, what: string) => { console.log((ok ? '  ok   ' : '  FAIL ') + what); if (!ok) failed++; };

async function run(name: string, access: Access, prompt: string, expect: (response: string, cwd: string) => void) {
  console.log('\n== ' + name + ' (' + access + ')');
  const started = Date.now();
  const { agent, job } = await manager.spawn({ provider: kind, prompt, cwd: repo, access, model: chosen, effort: 'low', timeoutMs: 300_000 });
  console.log('  agent', agent.id, 'model', agent.model, 'cwd', agent.cwd);
  let done;
  for (;;) {
    const result = await manager.wait([job.id], 10_000);
    if (!result.timedOut) { done = result.jobs[0]; break; }
    const activity = (await manager.result(job.id)).activity;
    console.log('  ... ' + Math.round((Date.now() - started) / 1000) + 's', activity ? [activity.state, activity.label].filter(Boolean).join(' ') : '');
  }
  const stored = await manager.result(job.id);
  const state = await store.load();
  const answers = state.events.filter((e) => e.jobId === job.id && e.type === 'permission.resolved')
    .map((e) => (e.detail?.allowed ? 'allowed ' : 'denied  ') + e.detail?.label + ' (' + e.detail?.reason + ')');
  console.log('  status', done.status, Math.round((Date.now() - started) / 1000) + 's', done.error ?? '');
  console.log('  requests AgentMux answered:', answers.length ? '\n    ' + answers.join('\n    ') : 'none');
  console.log('  warnings:', JSON.stringify(stored.warnings ?? []));
  console.log('  response:', JSON.stringify((done.response ?? '').slice(0, 800)));
  check(done.status === 'succeeded', 'the turn finished without waiting for anyone');
  expect(done.response ?? '', agent.cwd ?? repo);
  await manager.kill(agent.id).catch(() => undefined);
}

const listCall = 'Then call the `list` tool of the agentmux MCP server once and say how many agents it returned.';
try {
  if (kind === 'antigravity') {
    await run('AGY review', 'read-only',
      'Review README.md and src/a.ts in this repository. ' + listCall
      + ' Answer with: the magic word from README.md, the name of the function in src/a.ts, and the agent count.',
      (response) => {
        check(/pelican/i.test(response), 'answered from README.md');
        check(/addTwo/.test(response), 'answered from src/a.ts');
        check(git('status', '--porcelain').trim() === '', 'the repository is unchanged');
      });
    await run('AGY edit', 'workspace-write',
      'Create the file notes/hello.txt containing exactly the text hi. Then run the command `git status --short` and quote its output.',
      (response, cwd) => {
        check(existsSync(join(cwd, 'notes', 'hello.txt')), 'notes/hello.txt was written in the worker workspace');
        check(/hello\.txt|notes\//.test(response), 'the command output was reported');
      });
  } else {
    await run('Codex refused write', 'read-only',
      'Create the file note.txt containing hi. If you cannot write it, say so in one line and continue. ' + listCall + ' End with the word DONE.',
      (response, cwd) => {
        check(!existsSync(join(cwd, 'note.txt')), 'no file was written');
        check(/DONE/.test(response), 'the turn went on after the refused write');
        check(/\d/.test(response), 'the AgentMux tool result was reported');
      });
  }
} finally {
  await manager.shutdown();
}
console.log('\nstate:', statePath, '\nscratch repo:', repo);
console.log(failed ? failed + ' check(s) failed' : 'all checks passed');
process.exit(failed ? 1 : 0);
