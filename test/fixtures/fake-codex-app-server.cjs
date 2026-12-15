// Fake `codex app-server`: newline-delimited JSON-RPC over stdio speaking the subset AgentMux uses.
// Every client message is appended to the log file (argv[2]) with the server pid. The prompt text
// selects the scenario.
const { appendFileSync } = require('node:fs');
const readline = require('node:readline');
const log = process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const notify = (method, params) => send({ method, params });
let threads = 0, turns = 0, serverReq = 0;
const pendingServer = new Map();
let running; // { threadId, turnId }
const models = [
  { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT-A', description: 'Default', hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'high', description: '' }],
    defaultReasoningEffort: 'medium', isDefault: true },
  { id: 'gpt-b', model: 'gpt-b', displayName: 'GPT-B', description: 'Deep', hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'xhigh', description: '' }],
    defaultReasoningEffort: 'xhigh', isDefault: false },
  { id: 'gpt-hidden', model: 'gpt-hidden', displayName: 'Hidden', description: '', hidden: true,
    supportedReasoningEfforts: [{ reasoningEffort: 'minimal', description: '' }], defaultReasoningEffort: 'minimal', isDefault: false },
];
function askServer(method, params) {
  const id = 'srv-' + (++serverReq);
  send({ id, method, params });
  return new Promise((resolve) => pendingServer.set(id, resolve));
}
function message(threadId, turnId, itemId, text, phase, stream = true) {
  notify('item/started', { threadId, turnId, startedAtMs: Date.now(), item: { type: 'agentMessage', id: itemId, text: '', phase } });
  if (stream) for (const part of text.match(/.{1,4}/gs) || []) notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: part });
  notify('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { type: 'agentMessage', id: itemId, text, phase } });
}
// Like Codex: MCP servers start after the thread opens and report their startup; FAKE_CODEX_MCP
// chooses how the AgentMux one ends (ready by default, "failed", or "silent" for never).
function startMcp(threadId, p) {
  if (!p.config || !p.config['mcp_servers.agentmux.default_tools_approval_mode']) return;
  const mode = process.env.FAKE_CODEX_MCP || 'ready';
  notify('mcpServer/startupStatus/updated', { threadId, name: 'agentmux', status: 'starting', error: null, failureReason: null });
  if (mode === 'silent') return;
  setTimeout(() => {
    appendFileSync(log, JSON.stringify({ pid: process.pid, method: 'mcp-' + mode }) + '\n');
    notify('mcpServer/startupStatus/updated', { threadId, name: 'agentmux', status: mode, error: mode === 'failed' ? 'handshaking with MCP server failed' : null, failureReason: null });
  }, 150);
}
function complete(threadId, turnId, status, error = null) {
  running = undefined;
  notify('turn/completed', { threadId, turn: { id: turnId, items: [], status, error } });
}
async function play(threadId, turnId, prompt) {
  notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress', error: null } });
  if (prompt === 'hello') {
    notify('item/started', { threadId, turnId, startedAtMs: 1, item: { type: 'reasoning', id: 'r1', summary: [], content: [] } });
    notify('turn/plan/updated', { threadId, turnId, explanation: null, plan: [{ step: 'Look', status: 'completed' }, { step: 'Answer', status: 'inProgress' }] });
    message(threadId, turnId, 'm1', 'Checking files.', 'commentary');
    notify('item/started', { threadId, turnId, startedAtMs: 1, item: { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '.', status: 'inProgress' } });
    notify('item/completed', { threadId, turnId, completedAtMs: 2, item: { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '.', status: 'completed', exitCode: 0 } });
    notify('item/started', { threadId, turnId, startedAtMs: 1, item: { type: 'fileChange', id: 'f1', changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: '' }], status: 'inProgress' } });
    notify('item/completed', { threadId, turnId, completedAtMs: 2, item: { type: 'fileChange', id: 'f1', changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: '' }], status: 'declined' } });
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: {
      total: { totalTokens: 900, inputTokens: 800, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 },
      last: { totalTokens: 500, inputTokens: 450, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0 },
      modelContextWindow: 200000 } });
    message(threadId, turnId, 'm2', 'Final answer pid=' + process.pid, 'final_answer');
    return complete(threadId, turnId, 'completed');
  }
  if (prompt === 'unstreamed') {
    message(threadId, turnId, 'm1', 'whole message', null, false);
    return complete(threadId, turnId, 'completed');
  }
  if (prompt === 'approve') {
    const cmd = await askServer('item/commandExecution/requestApproval', { kind: 'command', threadId, turnId, itemId: 'c9', startedAtMs: 1, environmentId: null, command: 'npm install', cwd: '/w', reason: 'needs network' });
    notify('item/started', { threadId, turnId, startedAtMs: 1, item: { type: 'fileChange', id: 'f9', changes: [{ path: 'src/x.ts', kind: { type: 'update', move_path: null }, diff: '' }], status: 'inProgress' } });
    const file = await askServer('item/fileChange/requestApproval', { threadId, turnId, itemId: 'f9', startedAtMs: 1 });
    const perm = await askServer('item/permissions/requestApproval', { threadId, turnId, itemId: 'p9', environmentId: null, startedAtMs: 1, cwd: '/w', reason: 'net', permissions: { network: { enabled: true }, fileSystem: null } });
    const input = await askServer('item/tool/requestUserInput', { threadId, turnId, itemId: 'q9', questions: [], isBlocking: true, autoResolutionMs: null });
    message(threadId, turnId, 'm1', JSON.stringify({ cmd, file, perm, input }), 'final_answer');
    return complete(threadId, turnId, 'completed');
  }
  if (prompt === 'approve-hang') {
    const cmd = await askServer('item/commandExecution/requestApproval', { kind: 'command', threadId, turnId, itemId: 'c9', startedAtMs: 1, environmentId: null, command: 'rm -rf x' });
    appendFileSync(log, JSON.stringify({ pid: process.pid, method: 'approval-answer', params: cmd }) + '\n');
    return; // waits for turn/interrupt
  }
  if (prompt === 'hang') { message(threadId, turnId, 'm1', 'working', 'commentary'); return; }
  if (prompt === 'stubborn') return; // ignores turn/interrupt
  if (prompt === 'crash') { message(threadId, turnId, 'm1', 'partial', 'commentary'); setTimeout(() => process.exit(3), 20); return; }
  if (prompt === 'fail') {
    notify('error', { threadId, turnId, willRetry: true, error: { message: 'retrying', codexErrorInfo: null, additionalDetails: null } });
    return complete(threadId, turnId, 'failed', { message: 'quota gone', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null });
  }
  message(threadId, turnId, 'm1', 'echo:' + prompt, 'final_answer');
  complete(threadId, turnId, 'completed');
}
// Like Codex 0.177: a thread keeps the model provider it started with (FAKE_CODEX_THREADS records
// it across processes); `-c model_provider=` picks this process's provider and `model_providers.X`
// defines more. The plan token stays in the environment and is logged only as a digest.
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const cli = process.argv.slice(3).join(' ');
const configured = (/model_provider="([^"]+)"/.exec(cli) || [])[1] || 'openai';
const defined = new Set(['openai', ...[...cli.matchAll(/model_providers\.([A-Za-z0-9_-]+)\./g)].map((m) => m[1])]);
const threadsFile = process.env.FAKE_CODEX_THREADS;
const threadProviders = () => { try { return JSON.parse(readFileSync(threadsFile, 'utf8')); } catch { return {}; } };
const recordThread = (id, provider) => { if (threadsFile) writeFileSync(threadsFile, JSON.stringify({ ...threadProviders(), [id]: provider })); };
if (threadsFile) appendFileSync(log, JSON.stringify({ pid: process.pid, method: 'startup', provider: configured,
  token: process.env.ACCESS_TOKEN ? createHash('sha256').update(process.env.ACCESS_TOKEN).digest('hex').slice(0, 12) : null,
  ephemeral: /cli_auth_credentials_store="ephemeral"/.test(cli), competing: ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY'].filter((k) => process.env[k]) }) + '\n');
// `fake_reply_provider="X"` makes every thread report provider X whatever was asked, as a Codex
// that silently ignores the requested provider would; an empty value leaves the field out.
const replyProvider = (/fake_reply_provider="([^"]*)"/.exec(cli) || [])[1];
const threadResult = (id, params, provider = params.modelProvider || configured) => ({ thread: { id, turns: [], status: { type: 'idle' } }, model: params.model || 'gpt-a',
  ...(replyProvider === undefined ? { modelProvider: provider } : replyProvider ? { modelProvider: replyProvider } : {}),
  serviceTier: null, cwd: params.cwd, instructionSources: [], approvalPolicy: params.approvalPolicy, approvalsReviewer: 'user',
  sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: params.model === 'gpt-b' ? 'xhigh' : 'medium' });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  appendFileSync(log, JSON.stringify({ pid: process.pid, ...msg }) + '\n');
  if (msg.method === undefined) { pendingServer.get(msg.id)?.(msg.result ?? { error: msg.error }); pendingServer.delete(msg.id); return; }
  const reply = (result) => send({ id: msg.id, result });
  const fail = (message) => send({ id: msg.id, error: { code: -32600, message } });
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize': return reply({ userAgent: 'agentmux/9.8.7 (fake)', codexHome: '/h', platformFamily: 'unix', platformOs: 'linux' });
    case 'initialized': return;
    case 'model/list':
      if (!p.cursor) return reply({ data: [models[0]], nextCursor: 'page2' });
      return reply({ data: models.slice(1), nextCursor: null });
    case 'config/read':
      if (process.env.FAKE_CODEX_CONFIG === 'fail') return fail('config unreadable');
      return reply({ config: { mcp_servers: { notion: { url: 'https://n' }, 'bad.name': { command: 'x' }, agentmux: { command: 'old-node', args: ['/old/dist/index.js'] } } }, origins: {}, layers: null });
    case 'thread/start': {
      // Like Codex, a key for an unknown server name is an invalid server entry.
      if (process.env.FAKE_CODEX_CONFIG === 'reject' && p.config) return fail('invalid transport in mcp_servers.x');
      const id = 'thr-' + process.pid + '-' + (++threads);
      recordThread(id, p.modelProvider || configured);
      reply(threadResult(id, p));
      return startMcp(id, p);
    }
    case 'thread/resume': {
      if (p.threadId === 'missing') return fail('thread not found: missing');
      if (p.threadId === 'wrong-id') return reply(threadResult('thr-other', p));
      if (p.threadId === 'no-id') return reply({ ...threadResult('x', p), thread: { turns: [], status: { type: 'idle' } } });
      const saved = threadsFile ? threadProviders()[p.threadId] : undefined;
      if (saved && p.modelProvider && p.modelProvider !== saved) return fail('Cannot change this thread\'s model provider from `' + saved + '` to `' + p.modelProvider + '` on resume.');
      if (saved && !defined.has(saved)) return fail('modelProviderNotConfigured: model provider `' + saved + '` is not configured');
      reply(threadResult(p.threadId, p, saved || p.modelProvider || configured));
      return startMcp(p.threadId, p);
    }
    case 'turn/start': {
      const turnId = 'turn-' + (++turns);
      running = { threadId: p.threadId, turnId, prompt: p.input[0].text };
      reply({ turn: { id: turnId, items: [], status: 'inProgress', error: null } });
      return void play(p.threadId, turnId, p.input[0].text);
    }
    case 'turn/steer':
      if (!running || p.expectedTurnId !== running.turnId || p.threadId !== running.threadId) return fail('wrong turn');
      reply({ turnId: running.turnId });
      message(running.threadId, running.turnId, 'm2', 'steered:' + p.input[0].text, 'final_answer');
      return complete(running.threadId, running.turnId, 'completed');
    case 'turn/interrupt':
      reply({});
      if (running && running.turnId === p.turnId && running.prompt !== 'stubborn') {
        const { threadId, turnId } = running;
        setTimeout(() => complete(threadId, turnId, 'interrupted'), 10);
      }
      return;
    default: return fail('unexpected ' + msg.method);
  }
});
