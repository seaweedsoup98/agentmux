import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { writeFakeCommand } from './helpers.js';

// Everything below writes registries and settings: keep it out of the user's home.
const root = await mkdtemp(join(tmpdir(), 'agentmux-setup-agents-'));
process.env.AGENTMUX_HOME = join(root, 'agentmux');
delete process.env.AGENTMUX_STATE_PATH;

const { runSetup } = await import('../src/setup.js');
const { checkReadiness, formatReadiness } = await import('../src/readiness.js');
const { claudeStatuslineState, installClaudeStatusline, removeClaudeStatusline, statuslineText, captureCommand } = await import('../src/claude-statusline.js');

// AGY over ACP: gemini-x-pro has levels, gemini-x-orchestrator has none (its config drops the option).
const fakeAgy = [
  '#!/usr/bin/env node',
  "if(process.argv.includes('--version')){console.log('agy 1.5.21');process.exit(0);}",
  "if(process.argv.includes('--help')){console.log('usage: agy [--sandbox] [--output-format] [--resume] --disable-slash-commands');process.exit(0);}",
  "if(process.argv[2]==='usage'){console.error('Unknown command usage');process.exit(2);}",
  "if(process.argv[2]==='-p'){console.log('Gemini Models\\tWeekly Limit Remaining\\t80%\\t2030-01-01T00:00:00Z');process.exit(0);}",
  "if(process.argv[2]!=='acp')process.exit(2);",
  "const send=m=>process.stdout.write(JSON.stringify(Object.assign({jsonrpc:'2.0'},m))+'\\n');",
  "let model='gemini-x-pro';",
  "const config=()=>[{id:'model',type:'select',category:'model',currentValue:model,options:[{value:'gemini-x-pro',name:'Gemini X Pro'},{value:'gemini-x-orchestrator',name:'Orchestrator'}]}]",
  "  .concat(model==='gemini-x-orchestrator'?[]:[{id:'thought',type:'select',category:'thought_level',currentValue:'high',options:[{value:'low',name:'Low'},{value:'high',name:'High'}]}]);",
  "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);",
  "  if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'Fake AGY',version:'9'},agentCapabilities:{},authMethods:[]}});",
  "  else if(m.method==='session/new')send({id:m.id,result:{sessionId:'s1',configOptions:config()}});",
  "  else if(m.method==='session/set_config_option'){model=m.params.value;send({id:m.id,result:{configOptions:config()}});}",
  "  else send({id:m.id,error:{code:-32601,message:'unexpected'}});",
  '});',
].join('\n');

test('setup registers each installed agent with a model and a level that model offers, then reports readiness', async () => {
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  await mkdir(bin, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFakeCommand(bin, 'agy', fakeAgy);
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + dirname(process.execPath);
  try {
    const result = await runSetup({ hosts: [], yes: true, homeDir: home, tray: false, claudeStatusline: false,
      runtime: { command: process.execPath, args: ['index.js'], source: 'local' } });
    const agy = result.extras.find((e) => e.item === 'Agent Antigravity');
    assert.equal(agy?.status, 'done', JSON.stringify(result.extras));
    assert.match(agy!.detail, /registered with gemini-x-pro \/ high/);
    const registry = JSON.parse(await readFile(join(process.env.AGENTMUX_HOME!, 'agents.json'), 'utf8'));
    assert.deepEqual(registry.agents.antigravity.defaults, { model: 'gemini-x-pro', thoughtLevel: 'high' });
    assert.deepEqual(registry.agents.antigravity.catalog.modelThoughtLevels, { 'gemini-x-pro': ['low', 'high'], 'gemini-x-orchestrator': [] });
    assert.equal(registry.agents.antigravity.catalogVersion, 2);
    const ready = result.readiness.find((r) => r.kind === 'antigravity')!;
    assert.equal(ready.ready, true);
    assert.equal(ready.defaults.ok, true);
    assert.equal(ready.usage.state, 'tracked', JSON.stringify(ready.usage));
    assert.match(formatReadiness(result.readiness), /Antigravity ready/);

    // A stored pair the model rejects is reported with the fix.
    registry.agents.antigravity.defaults = { model: 'gemini-x-orchestrator', thoughtLevel: 'high' };
    await writeFile(join(process.env.AGENTMUX_HOME!, 'agents.json'), JSON.stringify(registry), 'utf8');
    const [bad] = await checkReadiness({ kinds: ['antigravity'] });
    assert.equal(bad.ready, false);
    assert.match(bad.defaults.detail, /does not offer thought level high/);
    assert.match(bad.defaults.step ?? '', /--clear-thought/);
  } finally {
    process.env.PATH = previous;
  }
});

test('readiness says what is missing: not installed, not registered, Claude quota setup', async () => {
  const providers = [
    { provider: 'codex', command: 'codex', installed: false, available: false, state: 'missing', auth: 'not_applicable', installHint: 'npm i -g @openai/codex' },
    { provider: 'claude', command: 'claude', installed: true, available: true, state: 'ready', auth: 'ready', authMethod: 'subscription', executable: 'claude' },
  ] as any;
  const home = join(root, 'home-claude');
  await mkdir(join(home, '.claude'), { recursive: true });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    const items = await checkReadiness({ kinds: ['codex', 'claude'], providers, homeDir: home, statePath: join(root, 'empty-state.json') });
    const [codex, claude] = items;
    assert.equal(codex.installed, false);
    assert.equal(codex.login.step, 'npm i -g @openai/codex');
    assert.equal(claude.registered, false);
    assert.match(claude.defaults.step ?? '', /agentmux agents register claude/);
    assert.equal(claude.usage.state, 'needs_setup');
    assert.equal(claude.usage.step, 'agentmux usage claude-statusline install');
    const api = await checkReadiness({ kinds: ['claude'], providers: [{ ...providers[1], authMethod: 'api' }], homeDir: home, statePath: join(root, 'empty-state.json') });
    assert.equal(api[0].usage.state, 'unsupported');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('the Claude statusline is set only when none exists, and removed only if it is AgentMux\'s', async () => {
  const home = join(root, 'home-statusline');
  const dir = join(home, '.claude');
  await mkdir(dir, { recursive: true });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ model: 'opus', permissions: { allow: ['Read'] } }), 'utf8');
    const runtime = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\agentmux\\dist\\index.js'] };
    assert.equal(captureCommand(runtime), '"C:\\Program Files\\nodejs\\node.exe" "C:\\agentmux\\dist\\index.js" usage capture-claude');
    const installed = await installClaudeStatusline(runtime, home);
    assert.equal(installed.status, 'installed');
    assert.ok(installed.status === 'installed' && installed.backup, 'an existing settings.json is backed up');
    assert.match(await readFile(installed.backup!, 'utf8'), /"permissions"/);
    const after = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(after.permissions, { allow: ['Read'] }, 'other settings are kept');
    assert.equal(after.statusLine.type, 'command');
    assert.equal((await claudeStatuslineState(home)).capturing, true);
    assert.equal((await installClaudeStatusline(runtime, home)).status, 'already');
    assert.equal((await removeClaudeStatusline(home)).removed, true);
    assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).statusLine, undefined);

    await writeFile(join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/statusline.sh' } }), 'utf8');
    const mine = await installClaudeStatusline(runtime, home);
    assert.equal(mine.status, 'exists', 'a statusline the user set is never replaced');
    assert.equal((await removeClaudeStatusline(home)).removed, false);
    assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).statusLine.command, '~/.claude/statusline.sh');

    // The user's own command that also feeds AgentMux is theirs, however it is chained.
    for (const own of ['node index.js usage capture-claude --quiet && ~/.claude/statusline.sh', 'sh -c "node index.js usage capture-claude; my-line"']) {
      await writeFile(join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: own } }), 'utf8');
      assert.equal((await removeClaudeStatusline(home)).removed, false, own);
      assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).statusLine.command, own);
    }
    // A statusLine of any other shape is kept as well.
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'static', text: 'hi' } }), 'utf8');
    assert.equal((await installClaudeStatusline(runtime, home)).status, 'exists');
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).statusLine, { type: 'static', text: 'hi' });
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
  assert.equal(statuslineText({ model: { display_name: 'Opus 5.5' }, context_window: { used_percentage: 33.6 },
    rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 40.2 } } }), 'Opus 5.5 · ctx 34% · 5h 12% · 7d 40%');
});

test('readiness is not ready when the CLI does not run or the agent has no models', async () => {
  const dir = join(root, 'readiness-broken');
  await mkdir(dir, { recursive: true });
  const statePath = join(dir, 'state.json');
  const catalog = (models: string[]) => ({ models: models.map((value) => ({ value })), thoughtLevels: [], current: {}, configIds: {}, observedAt: '2026-12-08T00:00:00Z' });
  await writeFile(join(dir, 'agents.json'), JSON.stringify({ version: 1, agents: {
    codex: { kind: 'codex', transport: 'app-server', enabled: true, defaults: { model: 'gpt-x' }, catalog: catalog(['gpt-x']), catalogVersion: 2 },
    claude: { kind: 'claude', transport: 'cli', enabled: true, defaults: { model: 'claude-opus-9-1' }, catalog: catalog(['claude-opus-5-5']), catalogVersion: 2 },
    antigravity: { kind: 'antigravity', transport: 'acp', enabled: true, defaults: { model: 'gemini-x-pro' }, catalog: catalog([]), catalogVersion: 2 },
  } }), 'utf8');
  const providers = [
    { provider: 'codex', command: 'codex', installed: true, available: false, installation: 'broken', state: 'unhealthy', auth: 'unknown', error: 'codex --version timed out' },
    { provider: 'claude', command: 'claude', installed: true, available: true, state: 'ready', auth: 'ready', authMethod: 'api', executable: 'claude' },
    { provider: 'antigravity', command: 'agy', installed: true, available: true, state: 'ready', auth: 'unknown', executable: 'agy' },
  ] as any;
  const [codex, claude, agy] = await checkReadiness({ kinds: ['codex', 'claude', 'antigravity'], providers, statePath, homeDir: dir });
  assert.equal(codex.ready, false, 'a CLI that does not run is not ready');
  assert.match(codex.login.detail, /does not run: codex --version timed out/);
  assert.equal(claude.ready, true, 'a full Claude model id is a valid default, as at spawn');
  assert.equal(agy.ready, false, 'an agent that reported no models is not ready');
  assert.equal(agy.catalog.ok, false);
});

test('--tray-autostart alone installs the tray with autostart; elsewhere the tray options say Windows only', async () => {
  const { makePrompter, setupTray } = await import('../src/setup-agents.js');
  const { createInstallContext } = await import('../src/install/items.js');
  const { overrideLaunch } = await import('../src/install/launch.js');
  const calls: string[] = [];
  const windows = {
    async readRunValues() { calls.push('read'); return {}; },
    async setRunValue() { calls.push('set'); },
    async deleteRunValues() { calls.push('delete'); return []; },
    startMenuDir() { return join(root, 'Start Menu'); },
    async createShortcut() { calls.push('shortcut'); },
    async stopTray() { calls.push('stop'); },
    async startTray() { calls.push('start'); },
  };
  const runtime = { command: process.execPath, args: ['agentmux.js'], source: 'local' as const };
  overrideLaunch({ kind: 'global', packageName: '@jiho.ko/agentmux', version: '9.9.9', packageRoot: root });
  try {
    const ctx = createInstallContext({ homeDir: root, runtime, platform: 'win32', windows, dryRun: true });
    const planned = await setupTray(makePrompter(false), ctx, { autostart: true, yes: false }, () => undefined);
    assert.equal(planned?.status, 'planned');
    assert.match(planned!.detail, /start it with Windows/);
    assert.deepEqual(calls, [], 'a dry run touches neither the registry nor the Start menu');

    const linux = createInstallContext({ homeDir: root, runtime, platform: 'linux', windows, dryRun: true });
    const skipped = await setupTray(makePrompter(false), linux, { want: true, autostart: true, yes: true }, () => undefined);
    assert.equal(skipped?.status, 'skipped');
    assert.match(skipped!.detail, /Windows only/);
    assert.equal(await setupTray(makePrompter(false), linux, { yes: true }, () => undefined), undefined, 'nothing to say when no tray option was given');
  } finally {
    overrideLaunch(undefined);
  }
});
