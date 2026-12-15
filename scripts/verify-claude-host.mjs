// Opt-in live Claude Code stream-json host. Run npm run build first.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import spawn from 'cross-spawn';
import { AgentManager } from '../dist/manager.js';
import { StateStore } from '../dist/state.js';

if (process.env.AGENTMUX_AGENT_ID) throw Error('Run locally');
const cwd = await mkdtemp(join(tmpdir(), 'amx-claude-host-'));
const entry = resolve('dist/index.js').replaceAll('\\', '/');
const state = join(cwd, 'state.json');
const config = join(cwd, 'mcp.json');
await writeFile(config, JSON.stringify({ mcpServers: { probe: {
  command: process.execPath, args: [entry], env: { AGENTMUX_STATE_PATH: state, AGENTMUX_EXECUTION: 'local' },
} } }));
const store = new StateStore(state);
const sender = await AgentManager.create(store);
await sender.registerSession({ name: 'sender', provider: 'codex' });
const marker = randomBytes(8).toString('hex');
const session = randomUUID();
const busy = process.argv.includes('--busy');
const report = { session, resultIds: [], matched: 0, pass: false };
const child = spawn('claude', ['-p', '--verbose', '--no-session-persistence', '--session-id', session,
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--strict-mcp-config', '--mcp-config', config,
  '--permission-mode', 'dontAsk', '--tools', 'Bash', '--allowedTools', 'mcp__probe__session_register',
  'Bash(node "' + entry + '" wait --host *)', ...(busy ? ['Bash(sleep 8)'] : []), '--max-turns', '6'],
  { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
let closed = false;
child.on('error', () => { report.launchError = true; });
child.on('close', code => { closed = true; report.exit = code; });
child.stdin.on('error', () => {});
createInterface({ input: child.stdout }).on('line', line => {
  let e;
  try { e = JSON.parse(line); } catch { return; }
  if (e.session_id !== session) return;
  if (e.type === 'assistant') for (const b of e.message?.content ?? []) {
    if (b.type === 'tool_use' && b.name === 'Bash') {
      if (b.input.command?.includes(' wait --host ') && b.input.run_in_background === true) report.background = true;
      if (b.input.command === 'sleep 8' && !b.input.run_in_background) report.busy = true;
    }
    if (b.type === 'text' && b.text.trim() === marker) { report.matched++; report.replyId = e.message.id; }
  }
  if (e.type === 'result') {
    if (!report.resultIds.length) report.ready = !e.is_error && e.result?.trim() === 'READY';
    report.resultIds.push(e.uuid);
    report.denials = e.permission_denials?.length;
    if (!e.is_error && e.result?.trim() === marker) report.resultMatched = true;
  }
});
try {
  const text = 'Test. Call mcp__probe__session_register(name="receiver",provider="claude"). Run its wait_command with --timeout 25s appended via Bash run_in_background=true. ' +
    (busy ? 'Immediately run sleep 8 via Bash in foreground. ' : 'Reply only READY. ') +
    'On background completion output only the incoming hex marker. No other tools or rearming.';
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  const end = Date.now() + 75000;
  while (!closed && Date.now() < end) {
    const target = Object.values((await store.load()).hostSessions ?? {}).find(h => h.name === 'receiver');
    if (target) report.registered = true;
    if (target?.listener && (busy ? report.busy : report.ready) && !report.sent) {
      report.resultsBeforeSend = report.resultIds.length;
      const sent = await sender.messageSend(target.id, marker, true);
      report.sent = sent.message.destination?.route;
    }
    if (report.resultMatched || (report.resultIds.length && !report.sent && !report.ready) || report.denials) break;
    await delay(200);
  }
} finally {
  child.stdin.end();
  for (let i = 0; !closed && i < 50; i++) await delay(100);
  report.pass = report.sent === 'background' && !!report.background && report.matched === 1 &&
    !!report.replyId && !!report.resultMatched && report.resultsBeforeSend === (busy ? 0 : 1) &&
    report.resultIds.every(Boolean) && new Set(report.resultIds).size === report.resultIds.length &&
    report.resultIds.length === (busy ? 1 : 2);
  if (!report.pass) process.exitCode = 1;
  await sender.shutdown();
  if (closed) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  console.log(JSON.stringify(report));
}
