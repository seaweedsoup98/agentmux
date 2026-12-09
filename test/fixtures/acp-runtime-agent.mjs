// Minimal scripted ACP v1 agent used by runtime integration tests.
import { randomUUID } from 'node:crypto';

const sessions = new Map();
let pendingPrompt;
let nextRequestId = 1000;
const waiting = new Map();
let buffer = '';

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });
const ask = (method, params) => new Promise((resolve) => { const id = nextRequestId++; waiting.set(id, resolve); send({ id, method, params }); });

function configOptions(s) {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: [{ value: 'm-alpha', name: 'Alpha One' }, { value: 'm-beta', name: 'Beta Two' }] },
    { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: s.thought, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode, options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }] },
  ];
}

async function handle(msg) {
  if (msg.method === undefined && msg.id !== undefined) { waiting.get(msg.id)?.(msg.result); waiting.delete(msg.id); return; }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fixture', version: '1' }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }, authMethods: [] } });
    case 'session/new': {
      const s = { id: randomUUID(), model: 'm-alpha', thought: 'low', mode: 'default', turns: 0 };
      sessions.set(s.id, s);
      return send({ id, result: { sessionId: s.id, configOptions: configOptions(s) } });
    }
    case 'session/resume': {
      const s = sessions.get(params.sessionId) ?? { id: params.sessionId, model: 'm-alpha', thought: 'low', mode: 'default', turns: 0 };
      sessions.set(s.id, s);
      return send({ id, result: { configOptions: configOptions(s) } });
    }
    case 'session/close': return send({ id, result: {} });
    case 'session/set_config_option': {
      const s = sessions.get(params.sessionId);
      if (params.configId === 'model') s.model = params.value;
      if (params.configId === 'thought_level') s.thought = params.value;
      if (params.configId === 'mode') s.mode = params.value;
      return send({ id, result: { configOptions: configOptions(s) } });
    }
    case 'session/cancel':
      if (pendingPrompt) { const p = pendingPrompt; pendingPrompt = undefined; clearTimeout(p.timer); send({ id: p.id, result: { stopReason: 'cancelled' } }); }
      return;
    case 'session/prompt': {
      const s = sessions.get(params.sessionId);
      s.turns += 1;
      const text = params.prompt.map((b) => b.text ?? '').join('');
      update(s.id, { sessionUpdate: 'plan', entries: [{ content: 'answer', priority: 'high', status: 'in_progress' }] });
      update(s.id, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', kind: 'read', status: 'pending' });
      update(s.id, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      update(s.id, { sessionUpdate: 'usage_update', used: 1200 * s.turns, size: 200000 });
      if (text.includes('PERMISSION')) {
        const result = await ask('session/request_permission', {
          sessionId: s.id,
          toolCall: { toolCallId: 't2', title: 'Edit README.md', kind: 'edit', locations: [{ path: 'README.md' }], ...(text.includes('BYPASS') ? { rawInput: { BypassSandbox: true } } : {}) },
          options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
        });
        const decision = result?.outcome?.outcome === 'selected' ? result.outcome.optionId : 'cancelled';
        if (text.includes('WHITESPACE')) {
          update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   \n\t  ' } });
        } else if (!text.includes('EMPTY')) {
          update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'decision=' + decision } });
        }
        return send({ id, result: { stopReason: 'end_turn' } });
      }
      if (text.includes('SLOW')) {
        pendingPrompt = { id, timer: setTimeout(() => { pendingPrompt = undefined; send({ id, result: { stopReason: 'end_turn' } }); }, 30000) };
        return;
      }
      update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo ' + [s.model, s.thought, s.mode, 'turn' + s.turns, 'pid' + process.pid].join('/') + ': ' } });
      update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'unsupported ' + method } });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (line) void handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
