import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { claudeStaticCatalog } from '../src/agent-catalog.js';
import { resolveSelection } from '../src/agents-cli.js';
import {
  CLI_TABLE,
  EXIT_FAILED,
  EXIT_NEEDS_INPUT,
  EXIT_OK,
  EXIT_USAGE,
  HELP_MAX_WIDTH,
  UsageError,
  dispatchCommand,
  formatCommandHelp,
  formatQuickStart,
  formatRootHelp,
  matchCommandPath,
  parseCommandArgs,
  runEntry,
  type CliIo,
  type CommandTable,
} from '../src/cli/index.js';
import { parseHostsOption, runUsageStatuslineInstallHandler } from '../src/cli/handlers.js';
import { runCli } from '../src/cli.js';
import { resolveProviderModel } from '../src/models.js';
import { parseDurationMs, runWaitCommand } from '../src/wait-cli.js';
import { writeFakeCommand } from './helpers.js';

function captureIo(isTTY = false) {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    stdout(text: string) {
      stdout += text;
    },
    stderr(text: string) {
      stderr += text;
    },
    isStdinTTY() {
      return isTTY;
    },
  };
  return {
    io,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function assertUsageErrorOutput(result: { code: number; stdout: string; stderr: string }, label: string) {
  assert.equal(result.code, EXIT_USAGE, label + ' stderr=' + result.stderr);
  assert.equal(result.stdout, '', label + ' must not write stdout');
  const lines = result.stderr.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2, label + ' expected 2 lines on stderr, got: ' + JSON.stringify(result.stderr));
  assert.match(lines[1], /^Usage: /, label + ' second line must start with Usage:');
}

test('exit code constants match the contract', () => {
  assert.equal(EXIT_OK, 0);
  assert.equal(EXIT_FAILED, 1);
  assert.equal(EXIT_USAGE, 2);
  assert.equal(EXIT_NEEDS_INPUT, 3);
});

test('--help and -h never run handlers across commands and respect -- terminator', async () => {
  let calls = 0;
  const bump = () => {
    calls += 1;
    return 0;
  };
  const spyTable: CommandTable = {
    name: 'agentmux',
    summary: 'Spy CLI',
    commands: [
      { path: ['setup'], summary: 'Setup', options: [{ name: 'dry-run', type: 'boolean', description: 'Dry run' }], run: bump },
      { path: ['broker'], summary: 'Broker' },
      { path: ['broker', 'stop'], summary: 'Stop broker', run: bump },
      {
        path: ['agents'],
        summary: 'Agents',
        defaultSubcommand: 'list',
      },
      { path: ['agents', 'list'], summary: 'List agents', run: bump },
      {
        path: ['agents', 'set-default'],
        summary: 'Set default',
        positionals: [{ name: 'kind' }],
        options: [{ name: 'model', type: 'string', description: 'Model' }],
        run: bump,
      },
      { path: ['usage'], summary: 'Usage' },
      { path: ['usage', 'claude-statusline'], summary: 'Statusline', defaultSubcommand: 'status' },
      { path: ['usage', 'claude-statusline', 'install'], summary: 'Install', run: bump },
      { path: ['tray'], summary: 'Tray' },
      { path: ['tray', 'install'], summary: 'Tray install', run: bump },
      { path: ['tray', 'snapshot'], aliases: [['tray-snapshot']], summary: 'Snapshot', run: bump },
      {
        path: ['echo'],
        summary: 'Echo positional',
        positionals: [{ name: 'arg' }],
        run: (ctx) => {
          calls += 1;
          ctx.io.stdout(ctx.positionals[0] + '\n');
          return 0;
        },
      },
    ],
  };

  for (const argv of [
    ['--help'],
    ['-h'],
    ['setup', '--help'],
    ['setup', '--dry-run', '-h'],
    ['setup', '--badflag', '--help'],
    ['broker', 'stop', '--help'],
    ['broker', '--help'],
    ['agents', '--help'],
    ['agents', 'set-default', 'claude', '--help'],
    ['usage', 'claude-statusline', 'install', '-h'],
    ['tray', 'install', '--help'],
    ['tray-snapshot', '--help'],
  ]) {
    const cap = captureIo();
    const code = await dispatchCommand(spyTable, argv, { io: cap.io, version: async () => '0.6.0' });
    assert.equal(code, EXIT_OK, argv.join(' '));
    assert.equal(cap.stderr, '', argv.join(' '));
    assert.ok(cap.stdout.includes('Usage:'), argv.join(' '));
  }
  assert.equal(calls, 0, 'help must never execute any command handler');

  // `--help` after `--` is passed as a positional rather than triggering help.
  const afterDash = captureIo();
  const code = await dispatchCommand(spyTable, ['echo', '--', '--help'], { io: afterDash.io });
  assert.equal(code, EXIT_OK);
  assert.equal(afterDash.stdout, '--help\n');
  assert.equal(calls, 1);
});

test('real CLI_TABLE --help and help [cmd...] print generated help without side effects', async () => {
  for (const argv of [
    ['--help'],
    ['-h'],
    ['help'],
    ['setup', '--help'],
    ['broker', 'stop', '--help'],
    ['usage', 'claude-statusline', 'install', '--help'],
    ['tray', 'install', '--help'],
    ['tray-snapshot', '--help'],
    ['agents', '--help'],
    ['agents', 'set-default', '--help'],
    ['agents', 'worker-spawn', '--help'],
    ['wait', 'j_1', '--help'],
    ['help', 'setup'],
    ['help', 'agents', 'set-default'],
    ['help', 'tray-snapshot'],
    ['help', 'broker'],
  ]) {
    const cap = captureIo();
    const code = await runCli(argv, cap.io);
    assert.equal(code, EXIT_OK, argv.join(' '));
    assert.equal(cap.stderr, '', argv.join(' '));
    assert.match(cap.stdout, /^Usage:/m, argv.join(' '));
  }

  for (const argv of [['-v'], ['--version'], ['version']]) {
    const cap = captureIo();
    const code = await runCli(argv, cap.io);
    assert.equal(code, EXIT_OK, argv.join(' '));
    assert.match(cap.stdout.trim(), /^agentmux \d+\.\d+\.\d+/);
    assert.equal(cap.stderr, '');
  }
});

test('unknown commands, typo flags, missing values, bad positionals and conflicts return exit 2 with Usage line', async () => {
  const cases: string[][] = [
    ['bogus'],
    ['setup', '--dryrun'],
    ['setup', '-x'],
    ['broker'],
    ['broker', 'start'],
    ['broker', '--wait'],
    ['broker', 'stop', '--wait'],
    ['agents', 'models'],
    ['agents', 'register', 'claude', '--model'],
    ['agents', 'register', 'claude', '--model', '--json'],
    ['agents', 'probe'],
    ['agents', 'probe', 'claude', 'extra'],
    ['agents', 'probe', 'notakind'],
    ['agents', 'set-default', 'claude'],
    ['agents', 'set-default', 'claude', 'opus', '--model', 'sonnet'],
    ['agents', 'set-default', 'claude', '--effort', 'high', '--clear-effort'],
    ['agents', 'role-default', 'reviewer'],
    ['agents', 'role-default', 'reviewer', '--effort', 'high', '--clear'],
    ['agents', 'worker-mcp', 'antigravity', 'user'],
    ['agents', 'worker-spawn'],
    ['agents', 'worker-spawn', 'bogus'],
    ['setup', '--hosts'],
    ['setup', '--hosts', 'unknownhost'],
    ['setup', '--autostart', '--no-autostart'],
    ['setup', '--tray-autostart', '--no-autostart'],
    ['setup', '--claude-channel', '--no-claude-channel'],
    ['setup', '--tray', '--no-tray'],
    ['setup', '--agents', '--no-agents'],
    ['tray'],
    ['tray', 'bogus'],
    ['tray', 'install', '--autostart', '--no-autostart'],
    ['tray', 'install', '--shortcut', '--no-shortcut'],
    ['wait'],
    ['wait', 'j_1', '--timeout', 'bogus'],
    ['wait', 'j_1', '--timeout-s', '-5'],
    ['help', 'bogus'],
    ['help', 'broker', 'bogus'],
    ['--version', 'extra'],
  ];

  for (const argv of cases) {
    const cap = captureIo();
    const code = await runCli(argv, cap.io);
    assertUsageErrorOutput({ code, stdout: cap.stdout, stderr: cap.stderr }, argv.join(' '));
  }
});

test('--hosts= forms, repeated --hosts, and comma lists all parse identically', () => {
  const setupCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'setup')!;
  const pluginsCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'plugins install')!;

  for (const argv of [
    ['--hosts=codex,claude'],
    ['--hosts', 'codex,claude'],
    ['--hosts', 'codex', '--hosts', 'claude'],
    ['--hosts=codex', '--hosts', 'claude-code'],
  ]) {
    const parsedSetup = parseCommandArgs(setupCmd, argv);
    assert.deepEqual(parseHostsOption(parsedSetup.options.hosts as string[]), ['codex', 'claude'], argv.join(' '));
    const parsedPlugins = parseCommandArgs(pluginsCmd, argv);
    assert.deepEqual(parseHostsOption(parsedPlugins.options.hosts as string[]), ['codex', 'claude'], argv.join(' '));
  }

  const mixed = parseCommandArgs(setupCmd, ['--hosts=codex', '--hosts', 'claude,agy']);
  assert.deepEqual(parseHostsOption(mixed.options.hosts as string[]), ['codex', 'claude', 'antigravity']);
  assert.throws(() => parseHostsOption(['']), UsageError);
});

test('backward-compatible aliases work and are hidden from generated help', () => {
  const setupCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'setup')!;
  const registerCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'agents register')!;
  const setDefaultCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'agents set-default')!;
  const roleDefaultCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'agents role-default')!;
  const waitCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'wait')!;
  const trayInstallCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'tray install')!;
  const traySnapshotCmd = CLI_TABLE.commands.find((c) => c.path.join(' ') === 'tray snapshot')!;

  assert.equal(parseCommandArgs(setupCmd, ['--tray-autostart']).options.autostart, true);
  assert.equal(parseCommandArgs(setupCmd, ['--autostart']).options.autostart, true);
  assert.equal(parseCommandArgs(setupCmd, ['--no-autostart']).options.autostart, false);
  assert.equal(parseCommandArgs(setupCmd, ['--claude-channel']).options['claude-channel'], true);
  assert.equal(parseCommandArgs(setupCmd, ['--no-claude-channel']).options['claude-channel'], false);
  assert.equal(parseCommandArgs(setupCmd, []).options['claude-channel'], undefined);

  assert.equal(parseCommandArgs(trayInstallCmd, ['--no-autostart']).options.autostart, false);
  assert.equal(parseCommandArgs(trayInstallCmd, ['--autostart']).options.autostart, true);

  assert.equal(parseCommandArgs(registerCmd, ['codex', '--model', 'gpt-5', '--thought', 'high']).options.effort, 'high');
  assert.equal(parseCommandArgs(setDefaultCmd, ['codex', '--thought', 'low']).options.effort, 'low');
  assert.equal(parseCommandArgs(setDefaultCmd, ['codex', '--clear-thought']).options['clear-effort'], true);
  assert.equal(parseCommandArgs(roleDefaultCmd, ['reviewer', '--thought', 'high']).options.effort, 'high');
  assert.throws(() => parseCommandArgs(registerCmd, ['codex', '--model', 'gpt-5', '--effort', 'high', '--thought', 'low']), UsageError);

  assert.equal(parseCommandArgs(waitCmd, ['j_1', '--timeout-s', '30']).options.timeout, '30');
  assert.equal(parseCommandArgs(waitCmd, ['j_1', '--timeout', '30m']).options.timeout, '30m');

  assert.equal(parseDurationMs('30'), 30_000);
  assert.equal(parseDurationMs('30s'), 30_000);
  assert.equal(parseDurationMs('30m'), 1_800_000);
  assert.equal(parseDurationMs('2h'), 7_200_000);
  assert.equal(parseDurationMs('500ms'), 500);
  assert.equal(parseDurationMs('0'), 0);
  for (const invalid of ['', 'bogus', '-5', '30d', 'NaN']) {
    assert.throws(() => parseDurationMs(invalid), UsageError, invalid);
  }

  // Hidden aliases do not appear in help output.
  const allHelp = [
    formatRootHelp(CLI_TABLE),
    formatCommandHelp(CLI_TABLE, setupCmd),
    formatCommandHelp(CLI_TABLE, registerCmd),
    formatCommandHelp(CLI_TABLE, setDefaultCmd),
    formatCommandHelp(CLI_TABLE, roleDefaultCmd),
    formatCommandHelp(CLI_TABLE, waitCmd),
    formatCommandHelp(CLI_TABLE, traySnapshotCmd),
  ].join('\n');
  for (const hidden of ['--thought', '--clear-thought', '--tray-autostart', '--timeout-s', 'tray-snapshot']) {
    assert.equal(allHelp.includes(hidden), false, 'hidden alias leaked into help: ' + hidden);
  }
});

test('every line of root help, quick-start, and every command help is <= 80 columns', () => {
  const texts: Array<[string, string]> = [
    ['root', formatRootHelp(CLI_TABLE)],
    ['quick-start', formatQuickStart(CLI_TABLE.name)],
    ...CLI_TABLE.commands.map((cmd): [string, string] => [cmd.path.join(' '), formatCommandHelp(CLI_TABLE, cmd)]),
  ];

  for (const [label, text] of texts) {
    for (const line of text.split(/\r?\n/)) {
      assert.ok(
        line.length <= HELP_MAX_WIDTH,
        `${label} exceeded ${HELP_MAX_WIDTH} columns (${line.length}): ${JSON.stringify(line)}`,
      );
    }
  }
});

test('bare invocation prints quick-start on TTY and starts MCP on non-TTY pipe', async () => {
  let mcpCalls = 0;
  const ttyCap = captureIo(true);
  const ttyCode = await runEntry([], {
    table: CLI_TABLE,
    runMcp: async () => {
      mcpCalls += 1;
    },
    isStdinTTY: () => true,
    io: ttyCap.io,
  });
  assert.equal(ttyCode, EXIT_OK);
  assert.equal(mcpCalls, 0);
  assert.equal(ttyCap.stderr, '');
  assert.match(ttyCap.stdout, /setup/);
  assert.match(ttyCap.stdout, /doctor/);
  assert.match(ttyCap.stdout, /help/);

  const pipeCap = captureIo(false);
  const pipeCode = await runEntry([], {
    table: CLI_TABLE,
    runMcp: async () => {
      mcpCalls += 1;
    },
    isStdinTTY: () => false,
    io: pipeCap.io,
  });
  assert.equal(pipeCode, EXIT_OK);
  assert.equal(mcpCalls, 1);
  assert.equal(pipeCap.stdout, '');
  assert.equal(pipeCap.stderr, '');
});

test('usage claude-statusline install prints to stderr and exits 1 when a custom statusline exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-statusline-exists-'));
  const claudeDir = join(root, '.claude');
  await mkdir(claudeDir, { recursive: true });
  await writeFile(
    join(claudeDir, 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/custom.sh' } }),
    'utf8',
  );
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  try {
    const cap = captureIo();
    const code = await runUsageStatuslineInstallHandler(
      { dryRun: true },
      cap.io,
      async () => ({ command: process.execPath, args: ['dist/index.js'], source: 'local' }),
    );
    assert.equal(code, EXIT_FAILED);
    assert.equal(cap.stdout, '');
    assert.match(cap.stderr, /runs its own command/);
    assert.match(cap.stderr, /~\/\.claude\/custom\.sh/);
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    await rm(root, { recursive: true, force: true });
  }
});

test('agents role-default refuses to create an empty agents.json when no agent is registered', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agentmux-role-guard-'));
  const prevState = process.env.AGENTMUX_STATE_PATH;
  const prevHome = process.env.AGENTMUX_HOME;
  process.env.AGENTMUX_HOME = home;
  process.env.AGENTMUX_STATE_PATH = join(home, 'state.json');
  try {
    const cap = captureIo();
    const code = await runCli(['agents', 'role-default', 'reviewer', '--effort', 'high', '--json'], cap.io);
    assert.equal(code, EXIT_FAILED);
    const parsed = JSON.parse(cap.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, 'not_registered');
    assert.equal(existsSync(join(home, 'agents.json')), false);
  } finally {
    if (prevState === undefined) delete process.env.AGENTMUX_STATE_PATH;
    else process.env.AGENTMUX_STATE_PATH = prevState;
    if (prevHome === undefined) delete process.env.AGENTMUX_HOME;
    else process.env.AGENTMUX_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  }
});

test('agents register and set-default accept full Claude model IDs not in the static list', async () => {
  const catalog = claudeStaticCatalog();
  const fullId = resolveSelection('claude', catalog, 'claude-opus-4-7', 'high');
  assert.equal(fullId.model?.value, 'claude-opus-4-7');
  assert.equal(fullId.thoughtLevel?.value, 'high');
  const datedId = resolveSelection('claude', catalog, 'claude-sonnet-4-5-20250929', undefined);
  assert.equal(datedId.model?.value, 'claude-sonnet-4-5-20250929');

  const root = await mkdtemp(join(tmpdir(), 'agentmux-claude-fullid-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  await mkdir(bin, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFakeCommand(
    bin,
    'claude',
    [
      '#!/usr/bin/env node',
      "if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }",
      "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }",
      'process.exit(2);',
    ].join('\n'),
  );
  const prevPath = process.env.PATH;
  const prevState = process.env.AGENTMUX_STATE_PATH;
  const prevHome = process.env.AGENTMUX_HOME;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  process.env.AGENTMUX_HOME = home;
  process.env.AGENTMUX_STATE_PATH = join(home, 'state.json');
  try {
    const regCap = captureIo();
    const regCode = await runCli(
      ['agents', 'register', 'claude', '--model', 'claude-opus-4-7', '--effort', 'high', '--no-usage', '--json'],
      regCap.io,
    );
    assert.equal(regCode, EXIT_OK, regCap.stderr + regCap.stdout);
    assert.equal(JSON.parse(regCap.stdout).agent.defaults.model, 'claude-opus-4-7');

    const setCap = captureIo();
    const setCode = await runCli(
      ['agents', 'set-default', 'claude', 'claude-sonnet-4-5-20250929', '--json'],
      setCap.io,
    );
    assert.equal(setCode, EXIT_OK, setCap.stderr + setCap.stdout);
    assert.equal(JSON.parse(setCap.stdout).agent.defaults.model, 'claude-sonnet-4-5-20250929');
  } finally {
    process.env.PATH = prevPath;
    if (prevState === undefined) delete process.env.AGENTMUX_STATE_PATH;
    else process.env.AGENTMUX_STATE_PATH = prevState;
    if (prevHome === undefined) delete process.env.AGENTMUX_HOME;
    else process.env.AGENTMUX_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('wait rejects invalid --timeout with exit 2 on stderr and accepts durations', async () => {
  const errLines: string[] = [];
  const outLines: string[] = [];
  const bad = await runWaitCommand(['j_1', '--timeout', 'not-a-duration'], (l) => outLines.push(l), {
    err: (l) => errLines.push(l),
  });
  assert.equal(bad, EXIT_USAGE);
  assert.equal(outLines.length, 0);
  assert.equal(errLines.length, 2);
  assert.match(errLines[1], /^Usage: agentmux wait/);
});

test('models.ts does not refer users to non-existent agentmux agents models command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-models-msg-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFakeCommand(
    bin,
    'agy',
    [
      '#!/usr/bin/env node',
      "if (process.argv[2] === 'models') {",
      "  console.log('gemini-3.8-flash-high   Gemini 3.8 Flash (High)');",
      "  console.log('gemini-3.8-flash-medium Gemini 3.8 Flash (Medium)');",
      '  process.exit(0);',
      '}',
      'process.exit(2);',
    ].join('\n'),
  );
  const prevPath = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  try {
    await assert.rejects(
      () => resolveProviderModel('antigravity', '3.8 flash'),
      (err: Error) => {
        assert.doesNotMatch(err.message, /agents models/);
        assert.match(err.message, /agents probe antigravity/);
        return true;
      },
    );
    await assert.rejects(
      () => resolveProviderModel('antigravity', 'nonexistent-model'),
      (err: Error) => {
        assert.doesNotMatch(err.message, /agents models/);
        assert.match(err.message, /agents probe antigravity/);
        return true;
      },
    );
  } finally {
    process.env.PATH = prevPath;
    await rm(root, { recursive: true, force: true });
  }
});

test('tray-snapshot resolves to tray snapshot and default subcommands work', async () => {
  const aliasMatch = matchCommandPath(CLI_TABLE, ['tray-snapshot', '--json']);
  assert.deepEqual(aliasMatch.command?.path, ['tray', 'snapshot']);
  assert.equal(aliasMatch.matchedLength, 1);
  assert.deepEqual(aliasMatch.rest, ['--json']);

  const canonicalMatch = matchCommandPath(CLI_TABLE, ['tray', 'snapshot', '--json']);
  assert.equal(canonicalMatch.command, aliasMatch.command);
  assert.equal(canonicalMatch.matchedLength, 2);

  const pluginsCap = captureIo();
  const pluginsCode = await runCli(['plugins'], pluginsCap.io);
  assert.equal(pluginsCode, EXIT_OK);
  assert.match(pluginsCap.stdout, /Native plugin bundles/);
  assert.match(pluginsCap.stdout, /agy plugin install /);

  const home = await mkdtemp(join(tmpdir(), 'agentmux-default-sub-'));
  const prevHome = process.env.AGENTMUX_HOME;
  const prevState = process.env.AGENTMUX_STATE_PATH;
  process.env.AGENTMUX_HOME = home;
  process.env.AGENTMUX_STATE_PATH = join(home, 'state.json');
  try {
    const agentsCap = captureIo();
    const agentsCode = await runCli(['agents', '--json'], agentsCap.io);
    assert.equal(agentsCode, EXIT_OK);
    assert.equal(JSON.parse(agentsCap.stdout).ok, true);
  } finally {
    if (prevHome === undefined) delete process.env.AGENTMUX_HOME;
    else process.env.AGENTMUX_HOME = prevHome;
    if (prevState === undefined) delete process.env.AGENTMUX_STATE_PATH;
    else process.env.AGENTMUX_STATE_PATH = prevState;
    await rm(home, { recursive: true, force: true });
  }
});
