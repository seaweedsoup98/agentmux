import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { writeFakeCommand } from './helpers.js';

// Every path below is a fixture: no real home, settings, state or provider CLI is reached.
const root = await mkdtemp(join(tmpdir(), 'agentmux-claude-usage-'));
const bin = join(root, 'bin');
const config = join(root, 'claude');
const settings = join(config, 'settings.json');
await mkdir(bin, { recursive: true });
await mkdir(config, { recursive: true });
await writeFakeCommand(bin, 'claude', [
  '#!/usr/bin/env node',
  'const args = process.argv.slice(2);',
  "if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }",
  "if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }",
  'process.exit(2);',
].join('\n'));
Object.assign(process.env, {
  AGENTMUX_HOME: join(root, 'amx'), AGENTMUX_STATE_PATH: join(root, 'amx', 'state.json'),
  HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'),
  CLAUDE_CONFIG_DIR: config, PATH: [bin, dirname(process.execPath)].join(process.platform === 'win32' ? ';' : ':'),
});

const { claudeStatuslineStatus, installClaudeStatusline, removeClaudeStatusline } = await import('../src/claude-statusline.js');
const { rememberUsage } = await import('../src/provider-health.js');
const { StateStore } = await import('../src/state.js');
const { traySnapshot } = await import('../src/tray-cli.js');

test.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined));

const runtime = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\agentmux\\dist\\index.js'] };
const line = (command: string) => JSON.stringify({ statusLine: { type: 'command', command } });
const claudeUsage = async () => {
  const snapshot = await traySnapshot({ startUpdateCheck() {}, startAgentUpdateCheck() {} });
  for (const p of snapshot.providers) if (p.provider !== 'claude') assert.equal(p.usage.setup, null);
  return snapshot.providers.find((p) => p.provider === 'claude')!.usage;
};

test('the snapshot reads the Claude statusline again each time and never writes it', async () => {
  const cases: [string | undefined, string][] = [
    [undefined, 'missing'],
    ['{"model":"opus"}', 'missing'],
    [line('~/.claude/private-line.sh --token SECRET'), 'conflict'],
    [JSON.stringify({ statusLine: { type: 'static', text: 'hi' } }), 'conflict'],
    [line('node /x/dist/index.js usage capture-claude'), 'installed'],
    [line('tee >(agentmux usage capture-claude --quiet) | ~/mine.sh'), 'installed'],
    ['{ not json', 'unknown'],
    ['{}', 'missing'],
  ];
  for (const [text, expected] of cases) {
    if (text === undefined) await rm(settings, { force: true }); else await writeFile(settings, text);
    const usage = await claudeUsage();
    assert.equal(usage.setup?.status, expected, text);
    assert.deepEqual(usage.windows, []);
    assert.match(usage.note ?? '', /^No Claude usage has been observed yet\./);
    assert.deepEqual(usage.setup?.action ?? null, expected === 'missing'
      ? { label: 'Set up usage', kind: 'agentmux', args: ['usage', 'claude-statusline', 'install'] } : null, 'install is offered only when none is set');
    assert.doesNotMatch(JSON.stringify(usage), /SECRET|private-line/, 'the user\'s command is not exposed');
    assert.equal(await readFile(settings, 'utf8').catch(() => undefined), text, 'reading changes nothing');
    assert.deepEqual(await readdir(config), text === undefined ? [] : ['settings.json']);
  }
});

test('another Claude config folder is read at the next snapshot', async () => {
  await writeFile(settings, line('agentmux usage capture-claude'));
  assert.equal((await claudeUsage()).setup?.status, 'installed');
  const other = join(root, 'claude-other');
  await mkdir(other, { recursive: true });
  await writeFile(join(other, 'settings.json'), line('~/mine.sh'));
  process.env.CLAUDE_CONFIG_DIR = other;
  try { assert.equal((await claudeUsage()).setup?.status, 'conflict'); } finally { process.env.CLAUDE_CONFIG_DIR = config; }
  assert.equal((await claudeUsage()).setup?.status, 'installed');
});

test('a Claude limit without a percentage is explained; one with a percentage needs no note', async () => {
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const observe = (source: 'claude-stream' | 'claude-statusline', usedPercent?: number) => store.updateUsage((u) => {
    const observedAt = new Date().toISOString();
    rememberUsage(u, { provider: 'claude', source, observedAt, windows: [{ pool: 'claude', window: 'five_hour', status: 'allowed', observedAt, ...(usedPercent === undefined ? {} : { usedPercent }) }] });
  });
  await writeFile(settings, '{}');
  await observe('claude-stream');
  const bare = await claudeUsage();
  assert.equal(bare.windows[0]?.usedPercent, null);
  assert.equal(bare.windows[0]?.resetsAt, null);
  assert.equal(bare.setup?.status, 'missing');
  assert.match(bare.note ?? '', /without a percentage\. Set up the Claude Code statusline/);
  await store.updateUsage((u) => { for (const s of Object.values(u)) for (const w of s.windows) w.status = 'reset'; });
  assert.match((await claudeUsage()).note ?? '', /period that has ended/);
  await writeFile(settings, line('~/mine.sh'));
  assert.match((await claudeUsage()).note ?? '', /Your own statusline does not feed AgentMux/);

  await observe('claude-statusline', 0);
  const full = await claudeUsage();
  assert.equal(full.windows[0]?.usedPercent, 0);
  assert.equal(full.note, null, '0% is a percentage');
  assert.equal(full.setup?.status, 'conflict', 'setup stays when usage is known');
});

test('install and remove leave every statusline that is not AgentMux\'s own byte for byte', async () => {
  const theirs = [
    line('~/mine.sh'), line(''), JSON.stringify({ statusLine: { type: 'static', text: 'hi' } }),
    line('bash ~/mine.sh agentmux usage capture-claude'),
    line('node C:/me/wrap.js C:/agentmux/dist/index.js usage capture-claude'),
    line('~/my-wrapper usage capture-claude'),
    line('agentmux usage capture-claude --quiet | ~/mine.sh'),
  ];
  for (const text of theirs) {
    await writeFile(settings, text);
    assert.match((await installClaudeStatusline(runtime)).status, /^(exists|already)$/, text);
    assert.equal((await removeClaudeStatusline()).removed, false, text);
    assert.equal(await readFile(settings, 'utf8'), text);
  }
  await writeFile(settings, '{ not json');
  await assert.rejects(installClaudeStatusline(runtime));
  assert.equal(await readFile(settings, 'utf8'), '{ not json');

  // AgentMux's own, from any launch it writes, still moves to this AgentMux.
  for (const own of ['"C:\\Program Files\\nodejs\\node.exe" C:\\old\\dist\\index.js usage capture-claude', 'npx -y @jiho.ko/agentmux@0.7.0 usage capture-claude',
    'node C:/npm/bin/npx-cli.js -y @jiho.ko/agentmux@0.7.0 usage capture-claude', 'agentmux usage capture-claude']) {
    await writeFile(settings, line(own));
    assert.equal((await installClaudeStatusline(runtime)).status, 'updated', own);
    assert.equal(await claudeStatuslineStatus(), 'installed');
  }
  assert.equal((await removeClaudeStatusline()).removed, true);
});
