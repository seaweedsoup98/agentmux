import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TRANSPORT_DESCRIPTIONS } from '../src/agents-cli.js';
import { runCli } from '../src/cli.js';
import { EXIT_FAILED, EXIT_NEEDS_INPUT, EXIT_OK, type CliIo } from '../src/cli/index.js';
import { formatExecutionEnvironment } from '../src/cli/handlers.js';
import { doctorHosts, doctorProviders, providerCheckState } from '../src/doctor.js';
import { ProviderRegistry, rememberUsage, usageKey } from '../src/provider-health.js';
import { checkReadiness, formatReadiness, type AgentReadiness } from '../src/readiness.js';
import { runSetup } from '../src/setup.js';
import { StateStore } from '../src/state.js';
import { traySnapshot } from '../src/tray-cli.js';
import type { AgentmuxState } from '../src/types.js';
import { CLAUDE_USAGE_SETUP, claudeUsageSetup, formatUsageWindowLabel } from '../src/usage.js';
import { writeFakeCommand } from './helpers.js';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

function captureIo() {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    stdout(text: string) { stdout += text; },
    stderr(text: string) { stderr += text; },
    isStdinTTY() { return false; },
  };
  return {
    io,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function baseEnv(root: string, home: string, bin: string): Record<string, string | undefined> {
  return {
    PATH: bin + delimiter + dirname(process.execPath),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    AGENTMUX_HOME: root,
    AGENTMUX_STATE_PATH: join(root, 'state.json'),
    AGENTMUX_CODEX_PATH: undefined,
    AGENTMUX_CLAUDE_PATH: undefined,
    AGENTMUX_AGY_PATH: undefined,
  };
}

function assertNoOkBeforeWarning(formatted: string): void {
  const lines = formatted.split(/\r?\n/);
  let currentHeaderOk = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (!line.startsWith(' ')) {
      currentHeaderOk = line.startsWith('✓ ');
      continue;
    }
    if (currentHeaderOk) {
      const trimmed = line.trimStart();
      assert.equal(
        /^[✗?!]/.test(trimmed) || trimmed.startsWith('warning:'),
        false,
        'Header marked ✓ had following warning/problem line:\n' + formatted,
      );
    }
  }
}

class McpClient {
  private seq = 0;
  private readonly pending = new Map<number, (value: { result?: unknown; error?: { message?: string } }) => void>();
  private readonly child: ChildProcessWithoutNullStreams;
  private stderr = '';

  constructor(envOverrides: Record<string, string | undefined>) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    delete env.AGENTMUX_EXECUTION;
    this.child = spawn(process.execPath, ['--import', 'tsx', entry], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (s: string) => { this.stderr = (this.stderr + s).slice(-8000); });
    this.child.stdin.on('error', () => undefined);
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (message.id !== undefined) this.pending.get(message.id)?.(message);
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error('MCP timeout: ' + method + ' ' + this.stderr)), 25_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message));
        else done(message.result);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async init() {
    await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '9.9.9' },
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }

  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const reply = await this.request('tools/call', { name, arguments: args }) as {
      content?: { text?: string }[];
      isError?: boolean;
    };
    if (reply.isError) throw new Error(reply.content?.[0]?.text ?? 'tool failed');
    return JSON.parse(reply.content?.[0]?.text ?? 'null') as T;
  }

  async close() {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((done) => this.child.once('exit', done));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }
}

test('readiness maps ok, unknown (?), problem (✗), and optional (-) with cache age and never pairs ✓ with a warning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-readiness-states-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const statePath = join(root, 'state.json');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(bin, { recursive: true });

  const now = Date.parse('2026-12-09T12:00:00.000Z');
  const threeMinAgo = new Date(now - 3 * 60_000).toISOString();
  const cat = (models: string[], extra: Record<string, unknown> = {}) => ({
    models: models.map((value) => ({ value, name: value })),
    thoughtLevels: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
    modelThoughtLevels: Object.fromEntries(models.map((m) => [m, ['low', 'high']])),
    modes: [],
    current: {},
    configIds: {},
    observedAt: threeMinAgo,
    ...extra,
  });

  await writeFile(join(root, 'agents.json'), JSON.stringify({
    version: 1,
    agents: {
      codex: {
        id: 'codex', kind: 'codex', enabled: true, transport: 'app-server',
        defaults: { model: 'gpt-5', thoughtLevel: 'high' },
        catalog: cat(['gpt-5']), catalogVersion: 2,
        registeredAt: threeMinAgo, updatedAt: threeMinAgo,
      },
      claude: {
        id: 'claude', kind: 'claude', enabled: true, transport: 'cli',
        defaults: { model: 'claude-opus-5-5' },
        catalog: cat(['claude-opus-5-5']), catalogVersion: 2,
        registeredAt: threeMinAgo, updatedAt: threeMinAgo,
      },
      antigravity: {
        id: 'antigravity', kind: 'antigravity', enabled: true, transport: 'acp',
        defaults: { model: 'gemini-3.8-pro', thoughtLevel: 'low' },
        catalog: cat(['gemini-3.8-pro']), catalogVersion: 2,
        registeredAt: threeMinAgo, updatedAt: threeMinAgo,
      },
    },
  }), 'utf8');

  try {
    await withEnv(baseEnv(root, home, bin), async () => {
      const store = new StateStore(statePath);
      await store.updateUsage((u) => {
        rememberUsage(u, {
          provider: 'codex',
          source: 'codex-app-server',
          observedAt: threeMinAgo,
          windows: [
            { pool: 'codex', window: 'primary', usedPercent: 15, durationMinutes: 300, observedAt: threeMinAgo },
            { pool: 'codex', window: 'secondary', usedPercent: 40, durationMinutes: 10080, observedAt: threeMinAgo },
          ],
        });
        rememberUsage(u, {
          provider: 'antigravity',
          source: 'agy-report',
          observedAt: threeMinAgo,
          windows: [
            { pool: 'gemini', window: 'five_hour', usedPercent: 10, durationMinutes: 300, observedAt: threeMinAgo },
            { pool: 'claude-gpt', window: 'weekly', usedPercent: 25, durationMinutes: 10080, observedAt: threeMinAgo },
          ],
        });
      });

      const providers = [
        { provider: 'codex', command: 'codex', installed: true, available: true, state: 'ready', auth: 'ready', authMethod: 'subscription', executable: 'codex' },
        { provider: 'claude', command: 'claude', installed: true, available: true, state: 'ready', auth: 'ready', authMethod: 'subscription', executable: 'claude' },
        { provider: 'antigravity', command: 'agy', installed: true, available: true, state: 'ready', auth: 'unknown', executable: 'agy' },
      ] as any;

      const items = await checkReadiness({ statePath, homeDir: home, providers, now });
      const codex = items.find((r) => r.kind === 'codex')!;
      const claude = items.find((r) => r.kind === 'claude')!;
      const agy = items.find((r) => r.kind === 'antigravity')!;

      assert.equal(codex.state, 'ok');
      assert.equal(codex.usage.checkState, 'ok');
      assert.equal(codex.checks.find((c) => c.name === 'login')?.state, 'ok');

      // AGY login is ?, never ✓.
      assert.equal(agy.ready, true);
      assert.equal(agy.state, 'unknown');
      assert.equal(agy.login.ok, false);
      assert.equal(agy.login.state, 'unknown');
      assert.equal(agy.login.checkState, 'unknown');
      assert.equal(agy.usage.checkState, 'ok');

      // Unset Claude usage is optional (-), never '!'.
      assert.equal(claude.ready, true);
      assert.equal(claude.state, 'ok');
      assert.equal(claude.usage.state, 'needs_setup');
      assert.equal(claude.usage.checkState, 'na');

      const text = formatReadiness(items, now);
      assertNoOkBeforeWarning(text);
      assert.match(text, /^✓ Codex ready/m);
      assert.match(text, /✓ usage: tracked \(checked 3 min ago\), 2 windows \(5-hour, weekly\)/);
      assert.match(text, /^✓ Claude Code ready/m);
      assert.match(text, /    - usage: optional,/);
      assert.equal(text.includes('! usage:'), false);
      assert.match(text, /^\? Antigravity ready/m);
      assert.match(text, /    \? login: not checked/);
      assert.match(text, /✓ usage: tracked \(checked 3 min ago\), 2 windows \(Gemini 5-hour, Claude\/GPT weekly\)/);

      // Failing auth check and failing quota probe become ? with their reason, and header is not ✓.
      await writeFakeCommand(bin, 'codex', '#!/usr/bin/env node\nprocess.stderr.write("app-server boom\\n");process.exit(1);\n');
      const [failingCodex] = await checkReadiness({
        kinds: ['codex'],
        statePath: join(root, 'empty-state.json'),
        homeDir: home,
        probeUsage: true,
        now,
        providers: [{
          provider: 'codex',
          command: 'codex',
          installed: true,
          available: true,
          state: 'installed',
          auth: 'unknown',
          error: 'Authentication status check timed out',
          executable: join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'),
        } as any],
      });
      assert.equal(failingCodex.state, 'unknown');
      assert.equal(failingCodex.login.checkState, 'unknown');
      assert.match(failingCodex.login.detail, /Authentication status check timed out/);
      assert.equal(failingCodex.usage.checkState, 'unknown');
      assert.match(failingCodex.usage.detail, /Codex App Server exited before returning metadata/);
      const failingText = formatReadiness([failingCodex], now);
      assertNoOkBeforeWarning(failingText);
      assert.match(failingText, /^\? Codex/m);

      // Live quota probe that fails on a ready provider becomes ? with reason (never ✓).
      const [probeFail] = await checkReadiness({
        kinds: ['codex'],
        statePath: join(root, 'empty-state-2.json'),
        homeDir: home,
        probeUsage: true,
        now,
        providers: [{
          provider: 'codex',
          command: 'codex',
          installed: true,
          available: true,
          state: 'ready',
          auth: 'ready',
          executable: join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'),
        } as any],
      });
      assert.equal(probeFail.state, 'unknown');
      assert.equal(probeFail.usage.checkState, 'unknown');
      assert.match(probeFail.usage.detail, /Codex App Server exited before returning metadata/);
      assertNoOkBeforeWarning(formatReadiness([probeFail], now));

      // API-key Claude billing is - (unsupported), and older catalog is ? (not ✓).
      const oldReg = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8'));
      oldReg.agents.antigravity.catalogVersion = 1;
      await writeFile(join(root, 'agents.json'), JSON.stringify(oldReg), 'utf8');
      const [claudeApi, agyOldCat] = await checkReadiness({
        kinds: ['claude', 'antigravity'],
        statePath,
        homeDir: home,
        now,
        providers: [
          { provider: 'claude', command: 'claude', installed: true, available: true, state: 'ready', auth: 'ready', authMethod: 'api', executable: 'claude' } as any,
          { provider: 'antigravity', command: 'agy', installed: true, available: true, state: 'ready', auth: 'ready', executable: 'agy' } as any,
        ],
      });
      assert.equal(claudeApi.usage.state, 'unsupported');
      assert.equal(claudeApi.usage.checkState, 'na');
      assert.equal(agyOldCat.catalog.state, 'unknown');
      assert.equal(agyOldCat.state, 'unknown');
      assertNoOkBeforeWarning(formatReadiness([claudeApi, agyOldCat], now));
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('broken CLIs (exit 1 or crash) are ✗ installed but fails to start, not not installed, and setup skips them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-broken-cli-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const statePath = join(root, 'state.json');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });

  await writeFakeCommand(bin, 'codex', [
    '#!/usr/bin/env node',
    "process.stderr.write('config load failure\\n');",
    'process.exit(1);',
  ].join('\n'));
  await writeFakeCommand(bin, 'claude', [
    '#!/usr/bin/env node',
    "throw new Error('startup crash');",
  ].join('\n'));

  try {
    await withEnv(baseEnv(root, home, bin), async () => {
      const providers = await doctorProviders();
      const codex = providers.find((p) => p.provider === 'codex')!;
      const claude = providers.find((p) => p.provider === 'claude')!;
      const agy = providers.find((p) => p.provider === 'antigravity')!;

      for (const broken of [codex, claude]) {
        assert.equal(broken.installed, false, broken.provider + ' must not report installed=true');
        assert.equal(broken.installation, 'broken');
        assert.equal(broken.state, 'unhealthy');
        assert.equal(broken.available, false);
        assert.ok(broken.executable);
        assert.equal(providerCheckState(broken), 'problem');
        assert.match(broken.error ?? '', /^installed but fails to start: /);
      }
      assert.match(codex.error ?? '', /config load failure/);
      assert.match(claude.error ?? '', /startup crash/);
      assert.equal(agy.installation, 'missing');
      assert.equal(providerCheckState(agy), 'na');

      const hosts = await doctorHosts(providers, home);
      assert.equal(hosts.find((h) => h.host === 'codex')?.broken, true);
      assert.equal(hosts.find((h) => h.host === 'codex')?.state, 'problem');
      assert.equal(hosts.find((h) => h.host === 'claude')?.broken, true);
      assert.equal(hosts.find((h) => h.host === 'claude')?.state, 'problem');
      assert.equal(hosts.find((h) => h.host === 'antigravity')?.state, 'na');

      const readiness = await checkReadiness({ statePath, homeDir: home, providers });
      for (const kind of ['codex', 'claude'] as const) {
        const item = readiness.find((r) => r.kind === kind)!;
        assert.equal(item.broken, true);
        assert.equal(item.ready, false);
        assert.equal(item.state, 'problem');
        assert.equal(item.login.checkState, 'problem');
        assert.match(item.login.detail, /^installed but fails to start: /);
      }
      const rendered = formatReadiness(readiness);
      assert.match(rendered, /^✗ Codex installed but fails to start: .*config load failure/m);
      assert.match(rendered, /^✗ Claude Code installed but fails to start: .*startup crash/m);
      assert.doesNotMatch(rendered, /Codex not installed/);
      assert.doesNotMatch(rendered, /Claude Code not installed/);

      const docCap = captureIo();
      const docCode = await runCli(['doctor'], docCap.io);
      assert.equal(docCode, EXIT_FAILED);
      assertNoOkBeforeWarning(docCap.stdout);
      assert.match(docCap.stdout, /✗ Codex\s+installed but fails to start:/);
      assert.match(docCap.stdout, /✗ Claude Code\s+installed but fails to start:/);
      assert.match(docCap.stdout, /- Antigravity\s+not installed/);

      const setupResult = await runSetup({
        yes: true,
        homeDir: home,
        tray: false,
        claudeStatusline: false,
        runtime: { command: process.execPath, args: ['dist/index.js'], source: 'local' },
      });
      assert.deepEqual(setupResult.selectedHosts, []);
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('shared Claude usage wording is used in readiness, doctor --usage, tray snapshot, and MCP providers tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-usage-wording-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const statePath = join(root, 'state.json');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(bin, { recursive: true });

  await writeFakeCommand(bin, 'claude', [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2);",
    "if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }",
    "if (args.includes('--help')) { console.log('Usage: --print --output-format --permission-mode --resume'); process.exit(0); }",
    "if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }",
    "if (args[0] === 'mcp' || args[0] === 'plugin') process.exit(0);",
    'process.exit(2);',
  ].join('\n'));

  assert.equal(CLAUDE_USAGE_SETUP, claudeUsageSetup());
  assert.doesNotMatch(CLAUDE_USAGE_SETUP, /AgentMux does not change that setting/);
  assert.match(CLAUDE_USAGE_SETUP, /agentmux usage claude-statusline install/);
  assert.match(CLAUDE_USAGE_SETUP, /agentmux usage capture-claude --quiet/);

  const env = baseEnv(root, home, bin);
  let mcp: McpClient | undefined;
  try {
    await withEnv(env, async () => {
      const [claudeReadiness] = await checkReadiness({ kinds: ['claude'], statePath, homeDir: home });
      assert.equal(claudeReadiness.usage.checkState, 'na');
      assert.equal(claudeReadiness.usage.detail, CLAUDE_USAGE_SETUP);

      const state: AgentmuxState = {
        version: 5, agents: {}, jobs: {}, teams: {}, messages: {}, delegations: {}, events: [], nextEventSeq: 1,
      };
      const registryHealth = await new ProviderRegistry().all(state, {});
      assert.equal(registryHealth.find((p) => p.provider === 'claude')?.usageSetup, CLAUDE_USAGE_SETUP);

      const snapshot = await traySnapshot({ usage: false });
      assert.equal(snapshot.providers.find((p) => p.provider === 'claude')?.usage.setup, CLAUDE_USAGE_SETUP);

      const docCap = captureIo();
      const docCode = await runCli(['doctor', '--usage'], docCap.io);
      assert.equal(docCode, EXIT_OK);
      assert.ok(docCap.stdout.includes(CLAUDE_USAGE_SETUP), docCap.stdout);
      assert.doesNotMatch(docCap.stdout, /AgentMux does not change that setting/);

      mcp = new McpClient(env);
      await mcp.init();
      const toolsResult = await mcp.call<Array<{ provider: string; quota_setup?: string }>>('providers', { usage: true });
      const claudeTool = toolsResult.find((p) => p.provider === 'claude');
      assert.equal(claudeTool?.quota_setup, CLAUDE_USAGE_SETUP);
      await mcp.close();
      mcp = undefined;

      // When user has their own statusline script, guidance switches to capture-claude --quiet.
      await writeFile(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/custom.sh' } }),
        'utf8',
      );
      const [customReadiness] = await checkReadiness({ kinds: ['claude'], statePath, homeDir: home });
      assert.equal(customReadiness.usage.checkState, 'na');
      assert.equal(customReadiness.usage.detail, claudeUsageSetup({ hasCustomStatusline: true }));
      assert.match(customReadiness.usage.detail, /agentmux usage capture-claude --quiet/);
    });
  } finally {
    await mcp?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('human names replace internal window, broker-off, and transport labels', async () => {
  assert.equal(formatUsageWindowLabel({ pool: 'codex', window: 'primary' }, 'codex'), '5-hour');
  assert.equal(formatUsageWindowLabel({ pool: 'codex', window: 'secondary' }, 'codex'), 'weekly');
  assert.equal(formatUsageWindowLabel({ pool: 'claude', window: 'five_hour' }, 'claude'), '5-hour');
  assert.equal(formatUsageWindowLabel({ pool: 'claude', window: 'seven_day' }, 'claude'), 'weekly');
  assert.equal(formatUsageWindowLabel({ pool: 'gateway-spend', window: 'spend_limit' }, 'claude'), 'spend limit');
  assert.equal(formatUsageWindowLabel({ pool: 'gemini', window: 'five_hour' }, 'antigravity'), 'Gemini 5-hour');
  assert.equal(formatUsageWindowLabel({ pool: 'claude-gpt', window: 'weekly' }, 'antigravity'), 'Claude/GPT weekly');

  assert.equal(formatExecutionEnvironment('current-shell'), 'broker off (starts when needed)');
  assert.equal(formatExecutionEnvironment('broker'), 'broker running');

  assert.ok(TRANSPORT_DESCRIPTIONS.acp.length > 0);
  assert.ok(TRANSPORT_DESCRIPTIONS['app-server'].length > 0);
  assert.ok(TRANSPORT_DESCRIPTIONS.cli.length > 0);

  const helpCap = captureIo();
  assert.equal(await runCli(['agents', 'register', '--help'], helpCap.io), EXIT_OK);
  for (const desc of Object.values(TRANSPORT_DESCRIPTIONS)) {
    const normalized = helpCap.stdout.replace(/\s+/g, ' ');
    assert.ok(normalized.includes(desc), 'help missing transport description: ' + desc);
  }

  const root = await mkdtemp(join(tmpdir(), 'agentmux-human-names-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const statePath = join(root, 'state.json');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });

  await writeFakeCommand(bin, 'codex', [
    '#!/usr/bin/env node',
    "if (process.argv.includes('--version')) { console.log('codex-cli 0.155.1'); process.exit(0); }",
    "if (process.argv.includes('--help')) { console.log('Usage: --json --sandbox resume'); process.exit(0); }",
    "if (process.argv[2] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }",
    "if (process.argv[2] === 'mcp') process.exit(0);",
    'process.exit(1);',
  ].join('\n'));
  await writeFakeCommand(bin, 'agy', [
    '#!/usr/bin/env node',
    "if (process.argv.includes('--version')) { console.log('agy 1.5.21'); process.exit(0); }",
    "if (process.argv.includes('--help')) { console.log('Usage: --print --input-format --output-format --sandbox --conversation'); process.exit(0); }",
    "if (process.argv[2] === 'plugin') process.exit(0);",
    'process.exit(1);',
  ].join('\n'));

  try {
    await withEnv(baseEnv(root, home, bin), async () => {
      const store = new StateStore(statePath);
      const observedAt = new Date(Date.now() - 3 * 60_000).toISOString();
      await store.updateUsage((u) => {
        rememberUsage(u, {
          provider: 'codex',
          source: 'codex-app-server',
          observedAt,
          windows: [
            { pool: 'codex', window: 'primary', usedPercent: 20, durationMinutes: 300, observedAt },
            { pool: 'codex', window: 'secondary', usedPercent: 50, durationMinutes: 10080, observedAt },
          ],
        });
        rememberUsage(u, {
          provider: 'antigravity',
          source: 'agy-report',
          observedAt,
          windows: [
            { pool: 'gemini', window: 'five_hour', usedPercent: 10, durationMinutes: 300, observedAt },
            { pool: 'claude-gpt', window: 'weekly', usedPercent: 30, durationMinutes: 10080, observedAt },
          ],
        });
      });

      const docCap = captureIo();
      const docCode = await runCli(['doctor', '--usage'], docCap.io);
      assert.equal(docCode, EXIT_OK);
      assert.match(docCap.stdout, /Execution environment: broker off \(starts when needed\)/);
      assert.doesNotMatch(docCap.stdout, /current-shell/);
      assert.match(docCap.stdout, /Codex 5-hour: 20% used \(checked /);
      assert.match(docCap.stdout, /Codex weekly: 50% used \(checked /);
      assert.match(docCap.stdout, /Antigravity Gemini 5-hour: 10% used \(checked /);
      assert.match(docCap.stdout, /Antigravity Claude\/GPT weekly: 30% used \(checked /);
      assert.doesNotMatch(docCap.stdout, /codex\/primary|gemini\/five_hour|claude-gpt\/weekly/);
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('agents list shows cleared-default notice in human output and preserves JSON fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-list-notice-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const statePath = join(root, 'state.json');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });

  const now = '2026-12-09T00:00:00.000Z';
  const noticeMsg =
    'Antigravity: the default thought level high was cleared because gemini-3.8-pro-max has no thought level setting. Set another in the tray or with agentmux agents set-default.';
  await writeFile(join(root, 'agents.json'), JSON.stringify({
    version: 1,
    agents: {
      antigravity: {
        id: 'antigravity',
        kind: 'antigravity',
        enabled: true,
        transport: 'acp',
        defaults: { model: 'gemini-3.8-pro-max' },
        notice: { at: now, message: noticeMsg },
        catalog: {
          models: [{ value: 'gemini-3.8-pro-max', name: 'Gemini 3.8 Pro Max' }],
          thoughtLevels: [],
          modelThoughtLevels: { 'gemini-3.8-pro-max': [] },
          modes: [],
          current: {},
          configIds: {},
          observedAt: now,
        },
        catalogVersion: 2,
        registeredAt: now,
        updatedAt: now,
      },
    },
  }), 'utf8');

  try {
    await withEnv(baseEnv(root, home, bin), async () => {
      const human = captureIo();
      assert.equal(await runCli(['agents', 'list'], human.io), EXIT_OK);
      assert.ok(human.stdout.includes(noticeMsg), human.stdout);
      assert.ok(human.stdout.includes(TRANSPORT_DESCRIPTIONS.acp), human.stdout);

      const jsonCap = captureIo();
      assert.equal(await runCli(['agents', 'list', '--json'], jsonCap.io), EXIT_OK);
      const parsed = JSON.parse(jsonCap.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.registryPath, join(root, 'agents.json'));
      assert.equal(parsed.registryExists, true);
      assert.deepEqual(parsed.roleDefaults, {});
      assert.deepEqual(parsed.workerMcp, { claude: 'agentmux', codex: 'agentmux' });
      assert.equal(parsed.kinds.length, 3);
      assert.equal(parsed.agents.length, 1);
      assert.deepEqual(parsed.agents[0].notice, { at: now, message: noticeMsg });
      assert.deepEqual(parsed.agents[0].defaults, {
        model: 'gemini-3.8-pro-max',
        modelName: 'Gemini 3.8 Pro Max',
        thoughtLevel: null,
        thoughtLevelName: null,
      });
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('doctor and agents check exit codes, needs-choice exit 3, and JSON state compatibility', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-exit-codes-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const statePath = join(root, 'state.json');
  await mkdir(join(home, '.gemini', 'config'), { recursive: true });
  await mkdir(bin, { recursive: true });

  await writeFakeCommand(bin, 'agy', [
    '#!/usr/bin/env node',
    "if (process.argv.includes('--version')) { console.log('agy 1.5.21'); process.exit(0); }",
    "if (process.argv.includes('--help')) { console.log('Usage: --print --input-format --output-format --sandbox --conversation'); process.exit(0); }",
    "if (process.argv[2] === 'plugin') process.exit(0);",
    'process.exit(2);',
  ].join('\n'));

  const now = new Date().toISOString();
  await writeFile(join(root, 'agents.json'), JSON.stringify({
    version: 1,
    agents: {
      antigravity: {
        id: 'antigravity',
        kind: 'antigravity',
        enabled: true,
        transport: 'acp',
        defaults: { model: 'gemini-3.8-pro', thoughtLevel: 'low' },
        catalog: {
          models: [{ value: 'gemini-3.8-pro', name: 'Gemini 3.8 Pro' }],
          thoughtLevels: [{ value: 'low', name: 'Low' }],
          modelThoughtLevels: { 'gemini-3.8-pro': ['low'] },
          modes: [],
          current: {},
          configIds: {},
          observedAt: now,
        },
        catalogVersion: 2,
        registeredAt: now,
        updatedAt: now,
      },
    },
  }), 'utf8');

  try {
    await withEnv(baseEnv(root, home, bin), async () => {
      // ? (AGY login/usage unknown) and - (uninstalled codex/claude, broker off) exit 0.
      const docOk = captureIo();
      assert.equal(await runCli(['doctor'], docOk.io), EXIT_OK, docOk.stdout);
      assertNoOkBeforeWarning(docOk.stdout);

      const docJson = captureIo();
      assert.equal(await runCli(['doctor', '--json'], docJson.io), EXIT_OK);
      const docParsed = JSON.parse(docJson.stdout);
      assert.ok(Array.isArray(docParsed.providers));
      assert.ok(Array.isArray(docParsed.hosts));
      assert.equal(docParsed.executionEnvironment, 'current-shell');
      assert.ok(Array.isArray(docParsed.localProviders));
      assert.ok(Array.isArray(docParsed.pathDifferences));
      assert.ok(Array.isArray(docParsed.readiness));
      assert.ok(Array.isArray(docParsed.checks));
      assert.equal(docParsed.checks.some((c: any) => c.state === 'problem'), false);
      for (const c of docParsed.checks) {
        assert.ok(['ok', 'unknown', 'problem', 'na'].includes(c.state), JSON.stringify(c));
      }

      const checkAllOk = captureIo();
      assert.equal(await runCli(['agents', 'check', '--no-usage'], checkAllOk.io), EXIT_OK);
      const checkAgyOk = captureIo();
      assert.equal(await runCli(['agents', 'check', 'agy', '--no-usage', '--json'], checkAgyOk.io), EXIT_OK);
      const checkParsed = JSON.parse(checkAgyOk.stdout);
      assert.equal(checkParsed.ok, true);
      assert.equal(checkParsed.action, 'checked');
      assert.equal(checkParsed.ready, true);
      assert.equal(checkParsed.readiness.length, 1);
      const r0: AgentReadiness = checkParsed.readiness[0];
      assert.equal(r0.state, 'unknown');
      assert.equal(r0.defaults.ok, true);
      assert.equal(r0.defaults.state, 'ok');
      assert.equal(r0.login.ok, false);
      assert.equal(r0.login.state, 'unknown');
      assert.equal(r0.login.checkState, 'unknown');
      assert.equal(r0.usage.state, 'unknown');
      assert.equal(r0.usage.checkState, 'unknown');
      assert.equal(r0.catalog.ok, true);
      assert.equal(r0.catalog.state, 'ok');
      assert.ok(Array.isArray(r0.checks));

      // Needs-choice keeps exit code 3.
      const choiceCap = captureIo();
      assert.equal(
        await runCli(['agents', 'set-default', 'agy', '--effort', 'ludicrous', '--json'], choiceCap.io),
        EXIT_NEEDS_INPUT,
      );
      assert.equal(JSON.parse(choiceCap.stdout).status, 'needs_input');

      const roleChoiceCap = captureIo();
      assert.equal(
        await runCli(['agents', 'role-default', 'reviewer', '--effort', 'bogus', '--json'], roleChoiceCap.io),
        EXIT_NEEDS_INPUT,
      );

      // Problem 1: broken CLI exits 1 in both doctor and agents check.
      await writeFakeCommand(bin, 'codex', '#!/usr/bin/env node\nprocess.exit(1);\n');
      assert.equal(await runCli(['doctor'], captureIo().io), EXIT_FAILED);
      const brokenDocJson = captureIo();
      assert.equal(await runCli(['doctor', '--json'], brokenDocJson.io), EXIT_FAILED);
      assert.equal(
        JSON.parse(brokenDocJson.stdout).checks.find((c: any) => c.id === 'provider:codex')?.state,
        'problem',
      );
      assert.equal(await runCli(['agents', 'check', '--no-usage'], captureIo().io), EXIT_FAILED);
      assert.equal(await runCli(['agents', 'check', 'codex', '--no-usage'], captureIo().io), EXIT_FAILED);

      // Clean up broken codex and test auth_required on registered claude.
      // Replace it with a healthy fake: removing it would let PATH reach a real codex on this machine.
      await writeFakeCommand(bin, 'codex', [
        '#!/usr/bin/env node',
        "if (process.argv.includes('--version')) { console.log('codex-cli 1.0.0'); process.exit(0); }",
        "if (process.argv[2] === 'login' && process.argv[3] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }",
        'process.exit(0);',
      ].join('\n'));
      await writeFakeCommand(bin, 'claude', [
        '#!/usr/bin/env node',
        "if (process.argv.includes('--version')) { console.log('2.1.0'); process.exit(0); }",
        "if (process.argv.includes('--help')) { console.log('Usage: --print --output-format --permission-mode --resume'); process.exit(0); }",
        "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }",
        'process.exit(0);',
      ].join('\n'));
      const regWithClaude = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8'));
      regWithClaude.agents.claude = {
        id: 'claude',
        kind: 'claude',
        enabled: true,
        transport: 'cli',
        defaults: { model: 'opus' },
        catalog: { models: [{ value: 'opus', name: 'Opus' }], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: now },
        catalogVersion: 2,
        registeredAt: now,
        updatedAt: now,
      };
      await writeFile(join(root, 'agents.json'), JSON.stringify(regWithClaude), 'utf8');

      assert.equal(await runCli(['doctor'], captureIo().io), EXIT_FAILED);
      assert.equal(await runCli(['agents', 'check', '--no-usage'], captureIo().io), EXIT_FAILED);
      assert.equal(await runCli(['agents', 'check', 'claude', '--no-usage'], captureIo().io), EXIT_FAILED);

      // Fix claude auth, then break host MCP entry -> doctor exits 1 with ✗ host line.
      await writeFakeCommand(bin, 'claude', [
        '#!/usr/bin/env node',
        "if (process.argv.includes('--version')) { console.log('2.1.0'); process.exit(0); }",
        "if (process.argv.includes('--help')) { console.log('Usage: --print --output-format --permission-mode --resume'); process.exit(0); }",
        "if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }",
        'process.exit(0);',
      ].join('\n'));
      assert.equal(await runCli(['doctor'], captureIo().io), EXIT_OK);

      await writeFile(
        join(home, '.gemini', 'config', 'mcp_config.json'),
        JSON.stringify({ mcpServers: { agentmux: { command: process.execPath, args: [join(root, 'missing', 'dist', 'index.js')] } } }),
        'utf8',
      );
      const hostFailCap = captureIo();
      assert.equal(await runCli(['doctor'], hostFailCap.io), EXIT_FAILED);
      assertNoOkBeforeWarning(hostFailCap.stdout);
      assert.match(hostFailCap.stdout, /✗ Antigravity\s+configured\r?\n\s+warning: launches a missing file/);
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
