/** `agentmux update`, `update --check`, `setup --refresh` and the snapshot's `update` field. npm is a
 * fake that logs every call; its `install -g` writes the new package.json and a fake dist/index.js
 * (the new setup), which logs how it was run. No real npm, registry, setup or tray is reached. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { formatSetup } from '../src/cli/handlers.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../src/cli/index.js';
import { runUpdateHandler, type UpdateArgs } from '../src/cli/update.js';
import type { Launch } from '../src/install/launch.js';
import { UPDATE_CHECK_FILE, isNewer } from '../src/install/update.js';
import { runSetup } from '../src/setup.js';
import { traySnapshot } from '../src/tray-cli.js';
import { writeFakeCommand } from './helpers.js';
import { captureIo, fakeWindows, hosts, machine, on, paths, setupOptions } from './install-machine.js';

const PACKAGE = '@jiho.ko/agentmux';

interface Npm { root: string; home: string; pkg: string; log: string; latest: string; launch(kind?: 'global' | 'npx' | 'source', version?: string): Launch }

/** A temp AGENTMUX_HOME, a global package folder of AgentMux 0.7.0 and a fake npm first on PATH. */
async function fakeNpm(): Promise<Npm> {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-update-'));
  const home = join(root, 'amx'), bin = join(root, 'bin'), log = join(root, 'calls.log'), latest = join(root, 'latest.txt');
  const pkg = join(root, 'npm', 'node_modules', '@jiho.ko', 'agentmux');
  for (const dir of [home, bin, join(pkg, 'dist')]) await mkdir(dir, { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: PACKAGE, version: '0.7.0' }));
  await writeFile(latest, '0.8.0');
  const newSetup = "require('fs').appendFileSync(" + JSON.stringify(log) + ", 'setup ' + JSON.stringify([process.argv[1]].concat(process.argv.slice(2))) + String.fromCharCode(10)); console.log('the new setup ran');";
  await writeFakeCommand(bin, 'npm', [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const args = process.argv.slice(2);',
    'fs.appendFileSync(' + JSON.stringify(log) + ", 'npm ' + JSON.stringify(args) + String.fromCharCode(10));",
    "const latest = fs.readFileSync(" + JSON.stringify(latest) + ", 'utf8').trim();",
    "if (args[0] === 'view') {",
    "  if (latest === 'FAIL') { console.error('npm error code E404'); process.exit(1); }",
    '  console.log(latest); process.exit(0);',
    '}',
    "if (args[0] === 'install') {",
    "  const version = args[2].slice(args[2].lastIndexOf('@') + 1);",
    '  fs.writeFileSync(path.join(' + JSON.stringify(pkg) + ", 'package.json'), JSON.stringify({ name: " + JSON.stringify(PACKAGE) + ', version }));',
    '  fs.writeFileSync(path.join(' + JSON.stringify(pkg) + ", 'dist', 'index.js'), " + JSON.stringify(newSetup) + ');',
    "  console.log('added 1 package'); process.exit(0);",
    '}',
    'process.exit(9);',
  ].join('\n'));
  return {
    root, home, pkg, log, latest,
    launch: (kind = 'global', version = '0.7.0') => ({
      kind: kind === 'npx' ? 'npx' : 'global', packageName: PACKAGE, version,
      packageRoot: kind === 'global' ? pkg : kind === 'npx' ? join(root, '_npx', 'f0', 'node_modules', '@jiho.ko', 'agentmux') : join(root, 'agentmux-checkout'),
    }),
  };
}

async function withNpm<T>(npm: Npm, fn: () => Promise<T>): Promise<T> {
  const saved = { PATH: process.env.PATH, AGENTMUX_HOME: process.env.AGENTMUX_HOME };
  process.env.PATH = join(npm.root, 'bin') + delimiter + dirname(process.execPath);
  process.env.AGENTMUX_HOME = npm.home;
  try { return await fn(); } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(npm.root, { recursive: true, force: true }).catch(() => undefined);
  }
}

const calls = async (npm: Npm) => (await readFile(npm.log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const CHECK: UpdateArgs = { check: true, refresh: false, yes: false, json: true };
const UPDATE: UpdateArgs = { check: false, refresh: false, yes: true, json: false };

async function check(npm: Npm, args: Partial<UpdateArgs> = {}, launch = npm.launch()) {
  const out = captureIo();
  const code = await runUpdateHandler({ ...CHECK, ...args }, out.io, { launch });
  return { code, json: JSON.parse(out.stdout), out };
}

test('update --check finds a newer version, keeps the answer for 6 hours, and --refresh asks again', async () => {
  const npm = await fakeNpm();
  await withNpm(npm, async () => {
    const first = await check(npm);
    assert.equal(first.code, EXIT_OK, first.out.stderr);
    assert.equal(first.json.current, '0.7.0');
    assert.equal(first.json.latest, '0.8.0');
    assert.equal(first.json.available, true);
    assert.equal(first.json.cached, false);
    assert.equal(first.json.launch, 'global');
    assert.equal(first.json.canUpdate, true);
    assert.ok(Date.parse(first.json.checkedAt) > 0);
    assert.deepEqual(await calls(npm), ['npm ' + JSON.stringify(['view', PACKAGE, 'dist-tags.latest'])]);
    const cache = JSON.parse(await readFile(join(npm.home, UPDATE_CHECK_FILE), 'utf8'));
    assert.equal(cache.latest, '0.8.0');

    // Within 6 hours the cached answer is used; npm is not asked.
    const again = await check(npm);
    assert.equal(again.json.cached, true);
    assert.equal(again.json.checkedAt, first.json.checkedAt);
    assert.equal((await calls(npm)).length, 1);

    // --refresh asks npm, and the same version is not an update.
    await writeFile(npm.latest, '0.7.0');
    const same = await check(npm, { refresh: true });
    assert.equal(same.code, EXIT_OK);
    assert.equal(same.json.available, false);
    assert.equal(same.json.cached, false);
    assert.equal((await calls(npm)).length, 2);

    // An answer older than 6 hours is asked again.
    await writeFile(join(npm.home, UPDATE_CHECK_FILE), JSON.stringify({ checkedAt: new Date(Date.now() - 7 * 3600_000).toISOString(), latest: '0.7.0' }));
    await writeFile(npm.latest, '0.8.1');
    const stale = await check(npm);
    assert.equal(stale.json.latest, '0.8.1');
    assert.equal((await calls(npm)).length, 3);

    // Human output names the versions and how AgentMux was launched.
    const human = captureIo();
    assert.equal(await runUpdateHandler({ ...CHECK, json: false }, human.io, { launch: npm.launch() }), EXIT_OK);
    assert.match(human.stdout, /AgentMux 0\.7\.0, a global install at .*\nLatest: 0\.8\.1 \(checked .*\)\nA newer version is available: run agentmux update\./);
  });
  assert.equal(isNewer('0.9.0-beta.1', '0.7.0'), false, 'a prerelease is never offered');
  assert.equal(isNewer('0.7.0', '0.7.0-rc.1'), true);
  assert.equal(isNewer('0.6.9', '0.7.0'), false);
});

test('update --check reports an npm failure and exits 1', async () => {
  const npm = await fakeNpm();
  await withNpm(npm, async () => {
    await writeFile(npm.latest, 'FAIL');
    const failed = await check(npm, { refresh: true });
    assert.equal(failed.code, EXIT_FAILED);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.available, false);
    assert.equal(failed.json.latest, null);
    assert.match(failed.json.error, /npm view @jiho\.ko\/agentmux dist-tags\.latest failed: npm error code E404/);
    // A failed answer is not reused by --check: the next one asks npm again.
    await writeFile(npm.latest, '0.8.0');
    assert.equal((await check(npm)).json.available, true);
    assert.equal((await calls(npm)).length, 2);
  });
});

test('update installs the latest version globally, then runs the new setup --refresh', async () => {
  const npm = await fakeNpm();
  await withNpm(npm, async () => {
    const out = captureIo();
    assert.equal(await runUpdateHandler(UPDATE, out.io, { launch: npm.launch() }), EXIT_OK, out.stderr);
    assert.deepEqual(await calls(npm), [
      'npm ' + JSON.stringify(['view', PACKAGE, 'dist-tags.latest']),
      'npm ' + JSON.stringify(['install', '-g', PACKAGE + '@0.8.0']),
      'setup ' + JSON.stringify([join(npm.pkg, 'dist', 'index.js'), 'setup', '--refresh']),
    ]);
    assert.match(out.stdout, /> npm install -g "?@jiho\.ko\/agentmux@0\.8\.0"?\nadded 1 package/);
    assert.match(out.stdout, /the new setup ran/);
    assert.match(out.stdout, /Updated AgentMux 0\.7\.0 to 0\.8\.0\./);

    // Already up to date: exits 0 and installs nothing.
    const current = captureIo();
    assert.equal(await runUpdateHandler(UPDATE, current.io, { launch: npm.launch('global', '0.8.0') }), EXIT_OK);
    assert.match(current.stdout, /AgentMux 0\.8\.0 is up to date/);
    assert.equal((await calls(npm)).filter((c) => c.includes('"install"')).length, 1);

    // A second update while one runs (a second click in the tray) installs nothing.
    const lock = join(npm.home, 'update.lock');
    await writeFile(lock, '{}');
    const busy = captureIo();
    assert.equal(await runUpdateHandler(UPDATE, busy.io, { launch: npm.launch() }), EXIT_FAILED);
    assert.match(busy.stderr, /Another AgentMux update is running/);
    assert.equal((await calls(npm)).filter((c) => c.includes('"install"')).length, 1);
    // One left by an update that died long ago is taken over, and released at the end.
    const longAgo = new Date(Date.now() - 2 * 3600_000);
    await utimes(lock, longAgo, longAgo);
    assert.equal(await runUpdateHandler(UPDATE, captureIo().io, { launch: npm.launch() }), EXIT_OK);
    assert.equal((await calls(npm)).filter((c) => c.includes('"install"')).length, 2);
    assert.ok(!existsSync(lock));
  });
});

test('update refuses npx and a source checkout, and without --yes or a terminal changes nothing', async () => {
  const npm = await fakeNpm();
  await withNpm(npm, async () => {
    const npx = captureIo();
    assert.equal(await runUpdateHandler(UPDATE, npx.io, { launch: npm.launch('npx') }), EXIT_FAILED);
    assert.match(npx.stderr, /npx, which runs whatever version you name/);
    const source = captureIo();
    assert.equal(await runUpdateHandler(UPDATE, source.io, { launch: npm.launch('source') }), EXIT_FAILED);
    assert.match(source.stderr, /source checkout .* updates with git/);
    assert.deepEqual(await calls(npm), [], 'npm is not even asked');
    // --check still answers, and says why update would not run.
    const checked = await check(npm, {}, npm.launch('npx'));
    assert.equal(checked.json.launch, 'npx');
    assert.equal(checked.json.canUpdate, false);
    assert.match(checked.json.reason, /npx/);

    const noTerminal = captureIo();
    assert.equal(await runUpdateHandler({ ...UPDATE, yes: false }, noTerminal.io, { launch: npm.launch() }), EXIT_FAILED);
    assert.match(noTerminal.stderr, /Nothing was changed\. Run agentmux update --yes/);
    assert.equal((await calls(npm)).filter((c) => c.includes('"install"')).length, 0);
    assert.equal(JSON.parse(await readFile(join(npm.pkg, 'package.json'), 'utf8')).version, '0.7.0');
  });
});

test('setup --refresh updates outdated items and never installs a missing one', async () => {
  const m = await machine('refresh');
  await hosts(m);
  const win = fakeWindows(m.startMenu);
  const p = paths(m);
  try {
    await on(m, async () => {
      assert.equal((await runSetup(setupOptions(m, win.shell, { tray: false, claudeStatusline: false }))).ok, true);
      assert.ok(!existsSync(p.trayExe));
      await writeFile(p.codexSkill, 'an older skill');
      await unlink(p.claudeSkill);
      win.calls.length = 0;

      const result = await runSetup(setupOptions(m, win.shell, { refresh: true }));
      assert.equal(result.ok, true, JSON.stringify([result.actions, result.extras]));
      assert.notEqual(await readFile(p.codexSkill, 'utf8'), 'an older skill');
      assert.ok(!existsSync(p.claudeSkill), 'a missing skill stays missing');
      assert.ok(!existsSync(p.trayExe), 'a missing tray stays missing');
      assert.ok(!(await readFile(p.settings, 'utf8').catch(() => '')).includes('statusLine'), 'no statusline is set');
      assert.deepEqual(win.calls.filter((c) => c !== 'read'), []);
      assert.deepEqual(result.actions.map((a) => [a.host, a.status]), [['codex', 'configured'], ['claude', 'unchanged'], ['antigravity', 'unchanged']]);
      assert.deepEqual(result.extras, []);
      assert.match(formatSetup(result), /fully quit and reopen Codex, Claude Code, Antigravity/);

      // An unreadable settings.json does not mean AgentMux set a statusline: refresh leaves it alone.
      await writeFile(p.settings, '{ not json');
      const unreadable = await runSetup(setupOptions(m, win.shell, { refresh: true }));
      assert.equal(unreadable.ok, true, JSON.stringify([unreadable.actions, unreadable.extras]));
      assert.equal(await readFile(p.settings, 'utf8'), '{ not json');
      assert.deepEqual(unreadable.extras, []);

      // Choices belong to setup without --refresh.
      const usage = captureIo();
      assert.equal(await runCli(['setup', '--refresh', '--hosts', 'codex', '--tray'], usage.io), EXIT_USAGE);
      assert.match(usage.stderr, /drop --hosts, --tray/);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('setup --refresh updates an outdated tray and keeps its autostart value', async () => {
  const m = await machine('refresh-tray');
  await hosts(m);
  const win = fakeWindows(m.startMenu, { OtherApp: 'other.exe' });
  const p = paths(m);
  try {
    await on(m, async () => {
      assert.equal((await runSetup(setupOptions(m, win.shell, { tray: true, trayAutostart: false, claudeStatusline: false }))).ok, true);
      assert.deepEqual(win.run, { OtherApp: 'other.exe' });
      const config = JSON.parse(await readFile(p.trayConfig, 'utf8'));
      await writeFile(p.trayConfig, JSON.stringify({ ...config, packageVersion: '0.6.9' }));
      await writeFile(p.trayExe, 'tray 0.6.9');
      win.calls.length = 0;

      const result = await runSetup(setupOptions(m, win.shell, { refresh: true }));
      assert.equal(result.ok, true, JSON.stringify([result.actions, result.extras]));
      assert.equal(JSON.parse(await readFile(p.trayConfig, 'utf8')).packageVersion, '0.7.0-test');
      assert.equal(await readFile(p.trayExe, 'utf8'), 'tray 0.7');
      assert.deepEqual(win.run, { OtherApp: 'other.exe' }, 'autostart stays off');
      assert.deepEqual(win.calls.filter((c) => c !== 'read'), ['stop', 'start'], 'the old tray is stopped, the new one started');
      assert.deepEqual(result.extras.map((e) => [e.item, e.status]), [['Tray', 'done']]);
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('the tray snapshot reads the update check from the cache and never runs npm itself', async () => {
  const npm = await fakeNpm();
  const m = await machine('snapshot');
  m.env.PATH = join(npm.root, 'bin') + delimiter + dirname(process.execPath);
  m.env.AGENTMUX_HOME = npm.home;
  m.env.AGENTMUX_STATE_PATH = join(npm.home, 'state.json');
  let started = 0;
  const startUpdateCheck = () => { started++; };
  const cacheFile = join(npm.home, UPDATE_CHECK_FILE);
  try {
    await on(m, async () => {
      const checkedAt = new Date().toISOString();
      await writeFile(cacheFile, JSON.stringify({ checkedAt, latest: '0.8.0' }));
      const fresh = await traySnapshot({ startUpdateCheck });
      assert.deepEqual(fresh.update, { current: '0.7.0-test', latest: '0.8.0', available: true, checkedAt });
      assert.equal(started, 0);

      // A stale answer is still shown; one check starts in the background, and only one.
      const old = new Date(Date.now() - 7 * 3600_000).toISOString();
      await writeFile(cacheFile, JSON.stringify({ checkedAt: old, latest: '0.7.0-test' }));
      const stale = await traySnapshot({ startUpdateCheck });
      assert.deepEqual(stale.update, { current: '0.7.0-test', latest: '0.7.0-test', available: false, checkedAt: old });
      await traySnapshot({ startUpdateCheck });
      assert.equal(started, 1);

      // A failed check shows no update.
      await writeFile(cacheFile, JSON.stringify({ checkedAt, error: 'npm view failed' }));
      assert.deepEqual((await traySnapshot({ startUpdateCheck })).update, { current: '0.7.0-test', latest: null, available: false, checkedAt, error: 'npm view failed' });

      // No answer yet: nothing to show, and a check starts.
      await unlink(cacheFile);
      assert.deepEqual((await traySnapshot({ startUpdateCheck })).update, { current: '0.7.0-test', latest: null, available: false, checkedAt: null });
      assert.equal(started, 2);

      // A cache that cannot be written starts no check: otherwise every snapshot would start one.
      await rm(cacheFile, { force: true });
      await mkdir(cacheFile);
      await traySnapshot({ startUpdateCheck });
      await traySnapshot({ startUpdateCheck });
      assert.equal(started, 2);
      assert.deepEqual(await calls(npm), [], 'the snapshot never runs npm');
    });
  } finally {
    await rm(m.root, { recursive: true, force: true }).catch(() => undefined);
    await rm(npm.root, { recursive: true, force: true }).catch(() => undefined);
  }
});
