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
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
  assert.equal(statuslineText({ model: { display_name: 'Opus 5.5' }, context_window: { used_percentage: 33.6 },
    rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 40.2 } } }), 'Opus 5.5 · ctx 34% · 5h 12% · 7d 40%');
});
