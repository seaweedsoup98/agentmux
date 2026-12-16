/** `agentmux uninstall`: a round trip with setup leaves every item missing and everything that is not
 * AgentMux's in place; worktrees with work are kept; a busy broker keeps running and blocks --purge;
 * nothing changes without consent; the npm step follows how AgentMux was launched. Every run uses a
 * temp home, fake host CLIs, a fake Windows shell and fake brokers (test/install-machine.ts). */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { agentmuxVersion, BROKER_PROTOCOL } from '../src/broker-protocol.js';
import { runCli } from '../src/cli.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../src/cli/index.js';
import { runUninstallHandler, type UninstallArgs } from '../src/cli/uninstall.js';
import { checkItems, createInstallContext } from '../src/install/items.js';
import type { UninstallOptions } from '../src/install/uninstall.js';
import type { WindowsShell } from '../src/install/windows.js';
import { runSetup } from '../src/setup.js';
import { StateStore } from '../src/state.js';
import type { AgentSession } from '../src/types.js';
import { createWorktree } from '../src/workspace.js';
import { writeFakeCommand } from './helpers.js';
import { captureIo, fakeBroker, fakeHost, fakeWindows, hosts, machine, on, paths, setupOptions, snapshot, type Machine } from './install-machine.js';

const YES: UninstallArgs = { yes: true, dryRun: false, purge: false, force: false, json: false };

function options(m: Machine, windows: WindowsShell, platform: NodeJS.Platform = 'win32'): UninstallOptions {
  return { homeDir: m.home, platform, windows, statePath: join(m.amx, 'state.json') };
}

function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim()));
  });
}

function worker(id: string, extra: Partial<AgentSession>): AgentSession {
  const now = new Date().toISOString();
  return { id, name: id.replace(/^a_/, ''), provider: 'codex', cwd: '', access: 'workspace-write', status: 'stopped', createdAt: now, updatedAt: now, ...extra };
}

test('uninstall after setup leaves every item missing and keeps what is not AgentMux\'s', async () => {
  const m = await machine('round');
  await hosts(m);
  const p = paths(m);
  const otherServer = '[mcp_servers.other]\ncommand = "other"\nenv_vars = ["AGENTMUX_HOME", "MY_VAR"]\n';
  await mkdir(dirname(p.codex), { recursive: true });
  await writeFile(p.codex, 'model = "custom"\n' + otherServer);
  await writeFile(p.claude, JSON.stringify({ projects: { x: 1 }, mcpServers: { other: { command: 'other' } } }));
  await mkdir(dirname(p.agy), { recursive: true });
  await writeFile(p.agy, JSON.stringify({ keep: true, mcpServers: { other: { command: 'other' } } }));
  await mkdir(dirname(p.settings), { recursive: true });
  await writeFile(p.settings, JSON.stringify({ theme: 'dark' }));
  await writeFile(join(m.startMenu, 'Other.lnk'), 'other');
  const win = fakeWindows(m.startMenu, { OtherApp: 'other.exe' });
  try {
    await on(m, async () => {
      assert.equal((await runSetup(setupOptions(m, win.shell))).ok, true);
      const ctx = createInstallContext({ homeDir: m.home, runtime: m.runtime, launch: m.launch, platform: 'win32', windows: win.shell });
      assert.deepEqual((await checkItems(ctx)).filter((i) => i.state !== 'installed').map((i) => i.id), []);

      const out = captureIo();
      assert.equal(await runUninstallHandler(YES, out.io, options(m, win.shell)), EXIT_OK, out.stdout);
      for (const label of ['Codex MCP entry', 'Claude Code MCP entry', 'Codex skill', 'Antigravity worker profile', 'Codex env_vars', 'Claude statusline', 'Windows tray']) {
        assert.match(out.stdout, new RegExp('^✓ ' + label + ': removed', 'm'), label);
      }
      // The copies of the configs uninstall just changed stay until --purge.
      assert.match(out.stdout, /^- Config backups: kept .*backups, copies of your configs from before they were changed \(--purge deletes it\)$/m);
      // The AGY worker item takes out the AGY entry it shares with the AGY host item.
      assert.match(out.stdout, /^- Nothing to remove: Antigravity MCP entry$/m);
      assert.match(out.stdout, /Fully quit and reopen Codex, Claude Code and Antigravity so they stop running AgentMux/);
      assert.ok(win.calls.includes('stop'), 'the running tray is stopped before its folder goes');

      const status = captureIo();
      assert.equal(await runCli(['status', '--json'], status.io), EXIT_OK, status.stdout);
      const report = JSON.parse(status.stdout);
      assert.deepEqual(report.items.filter((i: any) => i.state !== 'missing').map((i: any) => i.id), ['backups'], 'only the backups of the changed configs are left');

      const codex = await readFile(p.codex, 'utf8');
      assert.ok(codex.startsWith('model = "custom"\n' + otherServer.trimEnd()), codex);
      assert.doesNotMatch(codex, /agentmux/);
      assert.deepEqual(JSON.parse(await readFile(p.claude, 'utf8')), { projects: { x: 1 }, mcpServers: { other: { command: 'other' } } });
      assert.deepEqual(JSON.parse(await readFile(p.agy, 'utf8')), { keep: true, mcpServers: { other: { command: 'other' } } });
      assert.deepEqual(JSON.parse(await readFile(p.settings, 'utf8')), { theme: 'dark' });
      assert.deepEqual(win.run, { OtherApp: 'other.exe' });
      assert.deepEqual(await readdir(m.startMenu), ['Other.lnk']);

      // The user's own statusline: setup leaves it alone, and so does uninstall.
      const own = { statusLine: { type: 'command', command: 'my-statusline.sh' } };
      await writeFile(p.settings, JSON.stringify(own));
      assert.equal((await runSetup(setupOptions(m, win.shell))).ok, true);
      const again = captureIo();
      assert.equal(await runUninstallHandler(YES, again.io, options(m, win.shell)), EXIT_OK, again.stdout);
      assert.deepEqual(JSON.parse(await readFile(p.settings, 'utf8')), own);
      assert.match(again.stdout, /^- Nothing to remove: .*Claude statusline/m);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('uninstall removes worktrees with no work left and keeps the others; --purge needs --force then', async () => {
  const m = await machine('worktrees');
  // git, from the test runner's PATH (which holds no provider CLI).
  m.env.PATH += delimiter + process.env.PATH;
  const repo = join(m.root, 'repo');
  const statePath = join(m.amx, 'state.json');
  const win = fakeWindows(m.startMenu);
  try {
    await mkdir(repo);
    await git(['init', repo]);
    await git(['-C', repo, 'config', 'user.email', 'agentmux@example.invalid']);
    await git(['-C', repo, 'config', 'user.name', 'agentmux test']);
    await writeFile(join(repo, 'a.txt'), 'a\n');
    await git(['-C', repo, 'add', '.']);
    await git(['-C', repo, 'commit', '-m', 'init']);
    await on(m, async () => {
      const agents: AgentSession[] = [];
      const make = async (id: string, extra: Partial<AgentSession> = {}) => {
        const wt = await createWorktree(id, repo, m.amx);
        agents.push(worker(id, { cwd: wt.cwd, workspace: 'worktree', worktreePath: wt.worktreePath, gitRoot: wt.gitRoot, worktreeBaseCommit: wt.baseCommit, ...extra }));
        return wt.worktreePath;
      };
      const commit = async (dir: string) => {
        await writeFile(join(dir, 'b.txt'), 'b\n');
        await git(['-C', dir, 'add', '.']);
        await git(['-C', dir, 'commit', '-m', 'work']);
      };
      const applied = await make('a_applied', { worktreeAppliedAt: new Date().toISOString() });
      await commit(applied);
      const dirty = await make('a_dirty');
      await writeFile(join(dirty, 'a.txt'), 'changed\n');
      const committed = await make('a_committed');
      await commit(committed);
      const busy = await make('a_busy', { status: 'running', activeJobId: 'j_busy' });
      await new StateStore(statePath).transaction((state) => {
        for (const agent of agents) state.agents[agent.id] = agent;
        state.jobs.j_busy = { id: 'j_busy', agentId: 'a_busy', status: 'running', createdAt: new Date().toISOString() };
      });

      const plan = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, yes: false, dryRun: true }, plan.io, options(m, win.shell, 'linux')), EXIT_OK);
      assert.match(plan.stdout, new RegExp('remove ' + escape(applied) + ' \\(worker applied\\): no work left'));
      assert.match(plan.stdout, new RegExp('keep   ' + escape(dirty) + ' \\(worker dirty\\): 1 uncommitted change$', 'm'));

      const out = captureIo();
      assert.equal(await runUninstallHandler(YES, out.io, options(m, win.shell, 'linux')), EXIT_OK, out.stdout);
      assert.equal(existsSync(applied), false);
      assert.match(out.stdout, new RegExp('✓ removed ' + escape(applied) + ' \\(worker applied\\)'));
      assert.match(out.stdout, new RegExp('- kept ' + escape(dirty) + ' \\(worker dirty\\): 1 uncommitted change'));
      assert.match(out.stdout, new RegExp('- kept ' + escape(committed) + ' \\(worker committed\\): commits that were never applied'));
      assert.match(out.stdout, new RegExp('- kept ' + escape(busy) + ' \\(worker busy\\): a job still queued or running'));
      assert.match(out.stdout, /to discard it: git -C .* worktree remove --force/);
      for (const kept of [dirty, committed, busy]) assert.ok(existsSync(kept), kept);
      const listed = await git(['-C', repo, 'worktree', 'list', '--porcelain']);
      assert.doesNotMatch(listed, /a_applied/);
      assert.match(listed, /a_dirty/);
      const state = await new StateStore(statePath).load();
      assert.ok(state.agents.a_applied?.worktreeCleanedAt);
      assert.equal(state.agents.a_dirty?.worktreeCleanedAt, undefined);

      // --purge would delete the kept worktrees with ~/.agentmux: refused without --force.
      const refused = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, purge: true }, refused.io, options(m, win.shell, 'linux')), EXIT_FAILED, refused.stdout);
      assert.match(refused.stdout, /✗ Purge: not deleted: 3 worktrees with work left would go with it; apply or discard them, or add --force/);
      assert.ok(existsSync(m.amx));

      const forced = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, purge: true, force: true }, forced.io, options(m, win.shell, 'linux')), EXIT_OK, forced.stdout);
      assert.match(forced.stdout, /✓ Purge: deleted /);
      assert.equal(existsSync(m.amx), false);
      // The repository no longer lists the deleted worktrees.
      assert.doesNotMatch(await git(['-C', repo, 'worktree', 'list', '--porcelain']), /a_dirty|a_committed|a_busy/);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('an idle broker is stopped and --purge deletes AGENTMUX_HOME; a busy one keeps running and --purge is refused', async () => {
  for (const busy of [false, true]) {
    const m = await machine(busy ? 'busy' : 'idle');
    const statePath = join(m.amx, 'state.json');
    const win = fakeWindows(m.startMenu);
    if (busy) {
      await new StateStore(statePath).transaction((state) => {
        state.agents.a_1 = worker('a_1', { status: 'running', activeJobId: 'j_1' });
        state.jobs.j_1 = { id: 'j_1', agentId: 'a_1', status: 'running', createdAt: new Date().toISOString(), ownerMode: 'broker', ownerInstanceId: 'b_now' };
      });
    }
    await mkdir(join(m.amx, 'logs'), { recursive: true });
    await writeFile(join(m.amx, 'logs', 'broker.log'), 'log');
    const broker = await fakeBroker(statePath, { busy, protocol: BROKER_PROTOCOL, version: agentmuxVersion(), instanceId: 'b_now' });
    try {
      await on(m, async () => {
        const plan = captureIo();
        assert.equal(await runUninstallHandler({ ...YES, yes: false, dryRun: true, purge: true }, plan.io, options(m, win.shell)), EXIT_OK);
        if (busy) {
          assert.match(plan.stdout, /^Broker: kept running, it has work \(running, AgentMux .*1 job running.*\); --purge is refused while it runs$/m);
          assert.match(plan.stdout, /^ {2}j_1 {2}running {2}codex worker a_1/m);
          assert.match(plan.stdout, /^Purge: refused, the broker is running jobs$/m);
        } else {
          assert.match(plan.stdout, /^Broker: stop it if idle \(running, AgentMux /m);
          assert.match(plan.stdout, new RegExp('^Purge: delete ' + escape(m.amx) + ' \\(state, logs, backups, tray files\\)$', 'm'));
        }
        assert.deepEqual(broker.seen.filter((t) => t === 'stop-idle'), [], 'a dry run stops nothing');

        const out = captureIo();
        const code = await runUninstallHandler({ ...YES, purge: true }, out.io, options(m, win.shell));
        assert.ok(broker.seen.includes('stop-idle'));
        if (busy) {
          assert.equal(code, EXIT_FAILED, out.stdout);
          assert.match(out.stdout, /^- Broker: left running: it has work in progress, and exits by itself when that ends$/m);
          assert.match(out.stdout, /^ {2}j_1 {2}running/m);
          assert.match(out.stdout, /^✗ Purge: not deleted: the broker is still running$/m);
          assert.ok(existsSync(join(m.amx, 'logs', 'broker.log')));
        } else {
          assert.equal(code, EXIT_OK, out.stdout);
          assert.match(out.stdout, /^✓ Broker: stopped the broker \(AgentMux .*, pid 4242\)$/m);
          assert.match(out.stdout, /^✓ Purge: deleted /m);
          assert.equal(existsSync(m.amx), false);
        }
      });
    } finally {
      await broker.close().catch(() => undefined);
      await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

test('--purge keeps only the folder links by which Codex finds the threads of an added login', async () => {
  const m = await machine('codex-logins');
  const win = fakeWindows(m.startMenu);
  const threads = join(m.root, 'codex-home', 'sessions'), login = join(m.amx, 'codex-logins', 'work.0123abcd');
  for (const folder of [threads, login, join(login, 'secrets'), join(m.amx, 'logs')]) await mkdir(folder, { recursive: true });
  await writeFile(join(threads, 'thread.jsonl'), 'kept');
  await symlink(threads, join(login, 'sessions'), 'junction');
  for (const file of ['.agentmux-account', join('secrets', 'codex_auth.age')]) await writeFile(join(login, file), '{}');
  try {
    await on(m, async () => {
      const out = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, purge: true }, out.io, options(m, win.shell)), EXIT_OK, out.stdout);
      assert.match(out.stdout, /^✓ Purge: deleted .*, except the folder links in .*codex-logins by which Codex finds threads/m);
      assert.deepEqual(await readdir(m.amx), ['codex-logins']);
      assert.deepEqual(await readdir(login), ['sessions']);
      assert.equal(await readFile(join(login, 'sessions', 'thread.jsonl'), 'utf8'), 'kept');
    });
  } finally { await rm(m.root, { recursive: true, force: true }).catch(() => undefined); }
});

test('nothing changes without consent: no --yes without a terminal, --dry-run, --json, and answering no', async () => {
  const m = await machine('consent');
  await hosts(m);
  const statePath = join(m.amx, 'state.json');
  const win = fakeWindows(m.startMenu);
  let broker: Awaited<ReturnType<typeof fakeBroker>> | undefined;
  try {
    await on(m, async () => {
      assert.equal((await runSetup(setupOptions(m, win.shell))).ok, true);
      broker = await fakeBroker(statePath, { busy: false });
      const before = await snapshot(m);
      const logBefore = await readFile(m.log, 'utf8');
      win.calls.length = 0;

      const plain = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, yes: false }, plain.io, options(m, win.shell)), EXIT_FAILED);
      assert.match(plain.stdout, /^Remove$/m);
      assert.match(plain.stdout, /Nothing was changed\. Run this again with --yes/);
      const dry = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, yes: false, dryRun: true }, dry.io, options(m, win.shell)), EXIT_OK);
      assert.match(dry.stdout, /^agentmux uninstall \(dry run: nothing is changed\)$/m);
      const json = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, yes: false, json: true }, json.io, options(m, win.shell)), EXIT_FAILED);
      const parsed = JSON.parse(json.stdout);
      assert.equal(parsed.applied, false);
      assert.ok(parsed.plan.items.find((i: any) => i.id === 'mcp:codex').present);
      const no = captureIo();
      const tty = { ...no.io, isStdinTTY: () => true, stdin: Readable.from(['n\n']) };
      assert.equal(await runUninstallHandler({ ...YES, yes: false }, tty, options(m, win.shell)), EXIT_FAILED);
      assert.match(no.stdout, /Uninstall AgentMux as shown\? \[y\/N\] Nothing was changed\./);
      // The command itself, through the CLI parser.
      const cli = captureIo();
      assert.equal(await runCli(['uninstall'], cli.io), EXIT_FAILED, cli.stderr);
      assert.match(cli.stdout, /Nothing was changed/);
      const usage = captureIo();
      assert.equal(await runCli(['uninstall', '--force'], usage.io), EXIT_USAGE);
      assert.match(usage.stderr, /--force applies only with --purge/);

      assert.deepEqual(await snapshot(m), before);
      assert.doesNotMatch((await readFile(m.log, 'utf8')).slice(logBefore.length), /"uninstall"|"mcp"/);
      assert.deepEqual(win.calls.filter((c) => c !== 'read'), []);
      assert.deepEqual(broker.seen.filter((t) => t === 'stop-idle'), []);
      assert.ok(existsSync(join(m.amx, 'backups')));

      // Answering yes in a terminal uninstalls.
      const yes = captureIo();
      const yesTty = { ...yes.io, isStdinTTY: () => true, stdin: Readable.from(['y\n']) };
      assert.equal(await runUninstallHandler({ ...YES, yes: false }, yesTty, options(m, win.shell)), EXIT_OK, yes.stdout);
      assert.match(yes.stdout, /^✓ Codex MCP entry: removed/m);
      assert.ok(broker.seen.includes('stop-idle'));
    });
  } finally {
    await broker?.close().catch(() => undefined);
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('the npm step: printed after a global install, never from npx', async () => {
  for (const kind of ['global', 'npx'] as const) {
    const m = await machine('step-' + kind, kind);
    const win = fakeWindows(m.startMenu);
    try {
      await on(m, async () => {
        const dry = captureIo();
        assert.equal(await runUninstallHandler({ ...YES, yes: false, dryRun: true }, dry.io, options(m, win.shell)), EXIT_OK);
        const out = captureIo();
        assert.equal(await runUninstallHandler(YES, out.io, options(m, win.shell)), EXIT_OK, out.stdout);
        if (kind === 'global') {
          assert.match(dry.stdout, /^After this command, remove the package: npm uninstall -g "?@jiho\.ko\/agentmux"?$/m);
          assert.match(out.stdout, /^Last step, remove the package: npm uninstall -g "?@jiho\.ko\/agentmux"?$/m);
        } else {
          assert.match(dry.stdout, /run through npx/);
          for (const text of [dry.stdout, out.stdout]) assert.doesNotMatch(text, /\bnpm\b/);
        }
      });
    } finally {
      await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

test('an enabled native plugin is removed with the host\'s own command, or the hint is printed', async () => {
  const m = await machine('plugins');
  const p = paths(m);
  await writeFakeCommand(m.bin, 'codex', fakeHost('codex', m.log));
  await writeFakeCommand(m.bin, 'claude', fakeHost('claude', m.log));
  await writeFakeCommand(m.bin, 'agy', fakeHost('agy', m.log, { pluginList: 'agentmux 0.7.0 enabled' }));
  await mkdir(dirname(p.codex), { recursive: true });
  await writeFile(p.codex, '[plugins."agentmux@agentmux"]\nenabled = true\n');
  await mkdir(dirname(p.settings), { recursive: true });
  await writeFile(p.settings, JSON.stringify({ enabledPlugins: { 'agentmux@agentmux': true } }));
  const win = fakeWindows(m.startMenu);
  try {
    await on(m, async () => {
      const dry = captureIo();
      assert.equal(await runUninstallHandler({ ...YES, yes: false, dryRun: true }, dry.io, options(m, win.shell)), EXIT_OK);
      assert.match(dry.stdout, /^ {2}Claude Code: remove with claude plugin uninstall "?agentmux@agentmux"? --scope user$/m);
      assert.match(dry.stdout, /^ {2}Antigravity: remove with agy plugin uninstall agentmux$/m);
      assert.match(dry.stdout, /^ {2}Codex: AgentMux has no command for it; remove \[plugins\."agentmux@agentmux"\] from Codex config\.toml$/m);
      assert.doesNotMatch(await readFile(m.log, 'utf8'), /"uninstall"/);

      const out = captureIo();
      assert.equal(await runUninstallHandler(YES, out.io, options(m, win.shell)), EXIT_OK, out.stdout);
      const calls = await readFile(m.log, 'utf8');
      assert.ok(calls.includes('claude ["plugin","uninstall","agentmux@agentmux","--scope","user"]'), calls);
      assert.ok(calls.includes('agy ["plugin","uninstall","agentmux"]'), calls);
      assert.match(out.stdout, /^✓ Claude Code: removed with claude plugin uninstall/m);
      assert.match(out.stdout, /^- Codex: AgentMux has no command for it; remove \[plugins\."agentmux@agentmux"\]/m);
      assert.match(await readFile(p.codex, 'utf8'), /\[plugins\."agentmux@agentmux"\]/);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

function escape(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
