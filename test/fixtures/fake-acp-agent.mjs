// Fake ACP v1 agent speaking newline-delimited JSON-RPC 2.0 over stdio.
// Launch it with `process.execPath <this file>` (no shebang, so it works on Windows).
//
// Configuration (environment):
//   FAKE_ACP_CATALOG       agy | codex | legacy | bare          (default agy)
//   FAKE_ACP_CAPS          JSON agentCapabilities               (default {"loadSession":true})
//   FAKE_ACP_PROTOCOL      protocolVersion answered to initialize (default 1)
//   FAKE_ACP_STATE         directory persisting session history across processes
//   FAKE_ACP_LOG           file receiving one JSON line per message read from stdin
//   FAKE_ACP_IGNORE_CANCEL 1 = session/cancel is ignored (the prompt never ends)
//   FAKE_ACP_FAIL_CONFIG   comma-separated config IDs (or "set_mode"/"set_model") that fail
//   FAKE_ACP_HANG_CONFIG   comma-separated config IDs whose set_config_option is never answered
//   FAKE_ACP_STARTUP       "crash" = exit before answering initialize; "noise" = print non-JSON to stdout
//   FAKE_ACP_CRASH_ON      comma-separated request methods that make the agent exit with code 4
//   FAKE_ACP_STDERR        text written to stderr at startup
//   FAKE_ACP_LEVELLESS     comma-separated model IDs without a thought level: while one is selected the
//                          thought_level option is left out of config options and cannot be set (as AGY does)
// The same options may be passed as argv flags, for example `--catalog=codex`.
//
// Prompt keywords (anywhere in the prompt text):
//   SLOW            stream one chunk, then wait for session/cancel and stop with "cancelled"
//   HANG            stream one chunk and never answer, even on cancel
//   CRASH           stream one chunk, then exit with code 3 mid-turn
//   ASK_PERMISSION  ask session/request_permission and report the outcome in the reply
//   REFUSE          stop with "refusal"
//   MAX_TOKENS      stop with "max_tokens"
//   NO_STOP         answer the prompt without a stopReason
//   PROMPT_ERROR    answer the prompt with a JSON-RPC error
//   THINK           emit an agent_thought_chunk
//   CONFIG_UPDATE   emit config_option_update and current_mode_update
//   OTHER_SESSION   emit a chunk for an unrelated session ID (must be ignored)
//   NOISE           print a non-JSON diagnostics line on stdout
//   STATUS          reply with the session's current model / thought level / mode
//   FINISH_PRIMARY  resolve any prior waiting prompts on the session with "end_turn"
//   SAY:<token>     stream <token> immediately before DELAY/SLOW/HANG
//   DELAY:<ms>      wait <ms> (or until session/cancel) before continuing
//   AFTER:<token>   stream <token> after DELAY completes

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CATALOGS } from './acp-catalogs.mjs';

const argv = Object.fromEntries(process.argv.slice(2)
  .filter((a) => a.startsWith('--') && a.includes('='))
  .map((a) => { const i = a.indexOf('='); return [a.slice(2, i).toLowerCase().replace(/-/g, '_'), a.slice(i + 1)]; }));
const opt = (name, fallback) => argv[name] ?? process.env['FAKE_ACP_' + name.toUpperCase()] ?? fallback;

const catalogName = opt('catalog', 'agy');
const capabilities = JSON.parse(opt('caps', '{"loadSession":true}'));
const protocolVersion = Number(opt('protocol', '1'));
const stateDir = opt('state', '');
const logFile = opt('log', '');
const ignoreCancel = opt('ignore_cancel', '') === '1';
const failConfig = new Set(opt('fail_config', '').split(',').filter(Boolean));
const hangConfig = new Set(opt('hang_config', '').split(',').filter(Boolean));
const startup = opt('startup', '');
const crashOn = new Set(opt('crash_on', '').split(',').filter(Boolean));
const levelless = new Set(opt('levelless', '').split(',').filter(Boolean));

if (opt('stderr', '')) process.stderr.write(opt('stderr', '') + '\n');
if (startup === 'noise') process.stdout.write('fake-acp-agent starting (not JSON)\n');

/** @type {Map<string, {id: string, config: any, history: {role: string, text: string}[], turns: number}>} */
const sessions = new Map();
/** sessionId -> Set of resolve functions of prompts waiting for cancel or timer */
const waitingForCancel = new Map();
function addWaiter(sessionId, resolve) {
  let set = waitingForCancel.get(sessionId);
  if (!set) { set = new Set(); waitingForCancel.set(sessionId, set); }
  set.add(resolve);
}
function finishWaiters(sessionId, reason) {
  const set = waitingForCancel.get(sessionId);
  if (!set) return;
  waitingForCancel.delete(sessionId);
  for (const resolve of [...set]) resolve(reason);
}
function waitForDelayOrCancel(sessionId, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waitingForCancel.get(sessionId)?.delete(finish);
      resolve(reason);
    };
    const timer = setTimeout(() => finish('end_turn'), ms);
    timer.unref();
    addWaiter(sessionId, finish);
  });
}
/** sessions that received session/cancel during the current prompt */
const cancelRequested = new Set();
let nextRequestId = 1;
const pendingClientRequests = new Map();

function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
function respond(id, result) { send({ id, result }); }
function fail(id, code, message) { send({ id, error: { code, message } }); }
function update(sessionId, payload) { send({ method: 'session/update', params: { sessionId, update: payload } }); }
function chunk(sessionId, text, kind = 'agent_message_chunk') { update(sessionId, { sessionUpdate: kind, content: { type: 'text', text } }); }
function requestClient(method, params) {
  const id = 'agent-' + nextRequestId++;
  send({ id, method, params });
  return new Promise((resolve, reject) => pendingClientRequests.set(id, { resolve, reject }));
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function sessionFile(id) { return join(stateDir, id.replace(/[^a-z0-9-]/gi, '_') + '.json'); }
function persist(session) {
  if (!stateDir) return;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(sessionFile(session.id), JSON.stringify(session));
}
function lookup(id) {
  if (sessions.has(id)) return sessions.get(id);
  if (!stateDir) return undefined;
  try {
    const session = JSON.parse(readFileSync(sessionFile(id), 'utf8'));
    sessions.set(id, session);
    return session;
  } catch { return undefined; }
}
/** The options the agent reports now: a model without thought levels hides that option. */
function visibleOptions(session) {
  const options = session.config.configOptions;
  if (!options) return options;
  const model = options.find((o) => (o.category ?? o.id) === 'model')?.currentValue;
  return levelless.has(model) ? options.filter((o) => (o.category ?? o.id) !== 'thought_level') : options;
}
function publicConfig(session) {
  const { models, modes } = session.config;
  const configOptions = visibleOptions(session);
  return {
    ...(configOptions ? { configOptions } : {}),
    ...(models ? { models } : {}),
    ...(modes ? { modes } : {}),
  };
}
function currentOf(session, category) {
  const option = session.config.configOptions?.find((o) => (o.category ?? o.id) === category);
  if (option) return option.currentValue;
  if (category === 'model') return session.config.models?.currentModelId;
  if (category === 'mode') return session.config.modes?.currentModeId;
  return undefined;
}

const handlers = {
  async initialize(params) {
    return {
      protocolVersion,
      agentCapabilities: capabilities,
      agentInfo: { name: opt('agent_name', 'fake-acp-agent'), version: '9.9.9' },
      authMethods: [{ id: 'fake-login', name: 'Fake login' }],
      _clientProtocolVersion: params?.protocolVersion,
    };
  },

  async 'session/new'(params) {
    if (typeof params?.cwd !== 'string') throw rpcError(-32602, 'cwd is required');
    const session = { id: 'sess-' + randomBytes(6).toString('hex'), config: CATALOGS[catalogName](), history: [], turns: 0 };
    sessions.set(session.id, session);
    persist(session);
    return { sessionId: session.id, ...publicConfig(session) };
  },

  async 'session/resume'(params) {
    if (process.env.FAKE_ACP_WRONG_RESUME) return {sessionId:'unexpected-new-session'};
    if (!capabilities.sessionCapabilities?.resume) throw rpcError(-32601, 'Method not found: session/resume');
    const session = lookup(params?.sessionId);
    if (!session) throw rpcError(-32002, 'Unknown session ' + params?.sessionId);
    return publicConfig(session);
  },

  async 'session/load'(params) {
    if (!capabilities.loadSession) throw rpcError(-32601, 'Method not found: session/load');
    const session = lookup(params?.sessionId);
    if (!session) throw rpcError(-32002, 'Unknown session ' + params?.sessionId);
    // History is replayed as session/update notifications before the response.
    for (const entry of session.history) {
      chunk(session.id, entry.text, entry.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk');
    }
    update(session.id, { sessionUpdate: 'tool_call', toolCallId: 'replayed-tool', title: 'Replayed tool', kind: 'read', status: 'completed' });
    update(session.id, { sessionUpdate: 'usage_update', used: 1, size: 2 });
    return publicConfig(session);
  },

  async 'session/set_config_option'(params) {
    const session = lookup(params?.sessionId);
    if (!session) throw rpcError(-32002, 'Unknown session');
    if (failConfig.has(params.configId)) throw rpcError(-32603, 'Refusing to change ' + params.configId);
    if (hangConfig.has(params.configId)) return new Promise(() => {});
    const option = session.config.configOptions?.find((o) => o.id === params.configId);
    if (!option) throw rpcError(-32602, 'Unknown config option ' + params.configId);
    if (!visibleOptions(session).includes(option)) {
      throw rpcError(-32602, 'Thinking level "' + params.value + '" is not offered for model "' + currentOf(session, 'model') + '"');
    }
    if (!option.options.some((o) => o.value === params.value)) throw rpcError(-32602, 'Invalid value ' + params.value + ' for ' + params.configId);
    option.currentValue = params.value;
    persist(session);
    return { configOptions: visibleOptions(session) };
  },

  async 'session/set_mode'(params) {
    const session = lookup(params?.sessionId);
    if (!session || !session.config.modes) throw rpcError(-32602, 'Modes not supported');
    if (failConfig.has('set_mode')) throw rpcError(-32603, 'Refusing to change mode');
    if (!session.config.modes.availableModes.some((m) => m.id === params.modeId)) throw rpcError(-32602, 'Unknown mode ' + params.modeId);
    session.config.modes.currentModeId = params.modeId;
    persist(session);
    update(session.id, { sessionUpdate: 'current_mode_update', currentModeId: params.modeId });
    return {};
  },

  async 'session/set_model'(params) {
    const session = lookup(params?.sessionId);
    if (!session || !session.config.models) throw rpcError(-32602, 'Models not supported');
    if (failConfig.has('set_model')) throw rpcError(-32603, 'Refusing to change model');
    if (!session.config.models.availableModels.some((m) => m.modelId === params.modelId)) throw rpcError(-32602, 'Unknown model ' + params.modelId);
    session.config.models.currentModelId = params.modelId;
    persist(session);
    return {};
  },

  async 'session/close'(params) {
    sessions.delete(params?.sessionId);
    return {};
  },

  async 'session/prompt'(params) {
    const session = lookup(params?.sessionId);
    if (!session) throw rpcError(-32002, 'Unknown session ' + params?.sessionId);
    const text = (params.prompt ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
    session.turns++;
    const id = session.id;
    cancelRequested.delete(id);
    const reply = [];
    const say = (t) => { reply.push(t); chunk(id, t); };
    if (text === 'STEER' && waitingForCancel.get(id)?.size) {
      finishWaiters(id, 'end_turn');
      // AGY can finish the first RPC before sending updates on the second.
      await delay(180);
      say('steered');
      return { stopReason: 'end_turn' };
    }
    if (text.includes('FINISH_PRIMARY')) finishWaiters(id, 'end_turn');
    for (const match of text.matchAll(/SAY:(\S+)/g)) say(match[1]);
    const delayMatch = /DELAY:(\d+)/.exec(text);
    if (delayMatch) {
      const reason = await waitForDelayOrCancel(id, Number(delayMatch[1]));
      if (reason === 'cancelled') return { stopReason: 'cancelled' };
    }
    for (const match of text.matchAll(/AFTER:(\S+)/g)) say(match[1]);

    if (text.includes('INVALID_PARAMS')) throw rpcError(-32602, 'Invalid params');
    if (text.includes('PROMPT_ERROR')) throw rpcError(-32603, 'Prompt failed on purpose');
    if (text.includes('NOISE')) process.stdout.write('diagnostic line that is not JSON\n');
    if (text.includes('OTHER_SESSION')) chunk('sess-somebody-else', 'LEAKED FROM ANOTHER SESSION');
    if (text.includes('THINK')) chunk(id, 'thinking about it', 'agent_thought_chunk');

    if (text.includes('SLOW') || text.includes('HANG')) {
      if (!/SAY:\S+/.test(text)) say('working...');
      if (text.includes('HANG')) return new Promise(() => undefined);
      const reason = await waitForDelayOrCancel(id, 30_000);
      return { stopReason: reason };
    }
    if (text.includes('CRASH')) {
      say('about to crash');
      await delay(20);
      process.stderr.write('fatal: simulated crash\n');
      process.exit(3);
    }
    if (text.includes('ASK_PERMISSION')) {
      update(id, { sessionUpdate: 'tool_call', toolCallId: 'perm-tool', title: 'Write notes.txt', kind: 'edit', status: 'pending', locations: [{ path: 'notes.txt' }] });
      const answer = await requestClient('session/request_permission', {
        sessionId: id,
        toolCall: { toolCallId: 'perm-tool', title: 'Write notes.txt', kind: 'edit', locations: [{ path: 'notes.txt' }], rawInput: { path: 'notes.txt' } },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const outcome = answer?.outcome?.outcome === 'selected' ? 'selected ' + answer.outcome.optionId : String(answer?.outcome?.outcome);
      update(id, { sessionUpdate: 'tool_call_update', toolCallId: 'perm-tool', status: outcome.startsWith('selected allow') ? 'completed' : 'failed' });
      say('permission: ' + outcome);
      return finish(session, text, reply, cancelRequested.has(id) ? 'cancelled' : 'end_turn');
    }
    if (text.includes('CONFIG_UPDATE')) {
      const thought = session.config.configOptions?.find((o) => o.id === 'thought_level');
      if (thought) thought.currentValue = 'low';
      update(id, { sessionUpdate: 'config_option_update', configOptions: session.config.configOptions ?? [] });
      update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
    }
    if (text.includes('STATUS')) {
      say('model=' + currentOf(session, 'model') + ' thought=' + currentOf(session, 'thought_level') + ' mode=' + currentOf(session, 'mode'));
      return finish(session, text, reply, 'end_turn');
    }
    if (text.includes('REFUSE')) { say('I will not do that.'); return finish(session, text, reply, 'refusal'); }
    if (text.includes('MAX_TOKENS')) { say('truncated'); return finish(session, text, reply, 'max_tokens'); }
    if (text.includes('NO_STOP')) { say('no stop reason'); finish(session, text, reply); return {}; }
    if (delayMatch || /SAY:\S+|AFTER:\S+/.test(text)) return finish(session, text, reply, 'end_turn');

    // Default turn: plan, tool call, streamed reply and usage.
    update(id, { sessionUpdate: 'plan', entries: [
      { content: 'Read the prompt', status: 'completed', priority: 'high' },
      { content: 'Reply', status: 'in_progress', priority: 'medium' },
    ] });
    update(id, { sessionUpdate: 'tool_call', toolCallId: 'tool-' + session.turns, title: 'Read README.md', kind: 'read', status: 'pending' });
    update(id, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-' + session.turns, status: 'in_progress' });
    update(id, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-' + session.turns, status: 'completed' });
    say('Hello');
    say(' from fake agent.');
    say(' turn=' + session.turns + ' pid=' + process.pid + ' echo=' + text);
    update(id, { sessionUpdate: 'usage_update', used: 1200 * session.turns, size: 200000, cost: { amount: 0.01 * session.turns, currency: 'USD' } });
    return finish(session, text, reply, 'end_turn');
  },
};

function finish(session, prompt, reply, stopReason) {
  session.history.push({ role: 'user', text: prompt }, { role: 'agent', text: reply.join('') });
  persist(session);
  return stopReason ? { stopReason } : {};
}

const notifications = {
  'session/cancel'(params) {
    if (ignoreCancel) return;
    cancelRequested.add(params?.sessionId);
    finishWaiters(params?.sessionId, 'cancelled');
    // Pending permission requests for the session are answered by the client as cancelled.
  },
};

function rpcError(code, message) { const error = new Error(message); error.code = code; return error; }

async function onMessage(message) {
  if (logFile) appendFileSync(logFile, JSON.stringify(message) + '\n');
  if (message.method === undefined && message.id !== undefined) {
    const pending = pendingClientRequests.get(message.id);
    if (!pending) return;
    pendingClientRequests.delete(message.id);
    if (message.error) pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else pending.resolve(message.result);
    return;
  }
  if (message.id === undefined || message.id === null) {
    notifications[message.method]?.(message.params);
    return;
  }
  if (message.method === 'initialize' && startup === 'crash') {
    process.stderr.write('fatal: cannot start\n');
    process.exit(2);
  }
  if (crashOn.has(message.method)) {
    process.stderr.write('fatal: crashed in ' + message.method + '\n');
    process.exit(4);
  }
  const handler = handlers[message.method];
  if (!handler) { fail(message.id, -32601, 'Method not found: ' + message.method); return; }
  try {
    respond(message.id, await handler(message.params));
  } catch (error) {
    fail(message.id, typeof error?.code === 'number' ? error.code : -32603, error instanceof Error ? error.message : String(error));
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data) => {
  buffer += data;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) {
      let message;
      try { message = JSON.parse(line); } catch { message = undefined; }
      if (message) void onMessage(message);
    }
    newline = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => process.exit(0));
