import assert from 'node:assert/strict';
import test from 'node:test';
import { getProvider } from '../src/providers.js';

const request = {
  prompt: 'hello',
  cwd: '/tmp/project',
  access: 'workspace-write' as const,
};

test('explicit AGY roles use local print settings for both start and resume with the original access ceiling', () => {
  const agy = getProvider('antigravity');
  const orchestrator = {planner:'Gemini 4 Carbon (Low)',executor:'Gemini 4 Neon (Medium)'};
  const options = {...request,model:'gemini-pro-orchestrator',orchestrator};
  for (const command of [agy.start(options),agy.resume(options,'existing')]) {
    assert.equal(command.args[0],'--settings');
    assert.deepEqual(JSON.parse(command.args[1]),{model:'Orchestrator (Carbon)',orchestrator});
    assert.ok(command.args.includes('--sandbox'));
    assert.ok(!command.args.includes('--model') && !command.args.includes('--effort'));
    assert.equal(JSON.parse(command.stdin!).message.content,request.prompt);
  }
  assert.ok(agy.resume(options,'existing').args.includes('existing'));
  assert.ok(agy.start({...options,access:'read-only'}).args.includes('agentmux-readonly'));
});

test('Codex parser extracts thread and final message', () => {
  const output = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'assistant_message', text: 'done' },
    }),
    JSON.stringify({ type: 'turn.completed', usage: {} }),
  ].join('\n');

  assert.deepEqual(getProvider('codex').parse(output), {
    nativeSessionId: 'thread-1',
    response: 'done',
    error: undefined,
    success: true,
  });
});

test('Claude adapter resumes by native session id', () => {
  const command = getProvider('claude').resume(request, 'session-1');
  assert.equal(command.command, 'claude');
  assert.ok(command.args.includes('--resume'));
  assert.ok(command.args.includes('session-1'));

  assert.equal(
    getProvider('claude').parse(
      JSON.stringify({
        session_id: 'session-1',
        result: 'ok',
        is_error: false,
      }),
    ).success,
    true,
  );
});

test('Antigravity parser extracts conversation id', () => {
  assert.deepEqual(
    getProvider('antigravity').parse(
      JSON.stringify({
        conversation_id: 'conversation-1',
        status: 'SUCCESS',
        response: 'ok',
      }),
    ),
    {
      nativeSessionId: 'conversation-1',
      response: 'ok',
      error: undefined,
      success: true,
    },
  );
});


test('Codex resume reapplies execution policy before the resume subcommand', () => {
  const command = getProvider('codex').resume(
    {
      prompt: 'continue',
      cwd: '/tmp/project',
      access: 'read-only',
      model: 'gpt-test',
      effort: 'high',
    },
    'thread-1',
  );

  assert.deepEqual(command.args, [
    'exec',
    '--json',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--model',
    'gpt-test',
    '-c',
    'model_reasoning_effort="high"',
    'resume',
    'thread-1',
    '-',
  ]);
  assert.equal(command.stdin, 'continue');
});

test('a read-only Codex worker runs outside git; a writer keeps Codex\'s trust check', () => {
  const codex = getProvider('codex');
  const base = { prompt: 'p', cwd: '/tmp/not-git' };
  assert.ok(codex.start({ ...base, access: 'read-only' }).args.includes('--skip-git-repo-check'));
  assert.ok(codex.resume({ ...base, access: 'read-only' }, 't').args.includes('--skip-git-repo-check'));
  for (const access of ['workspace-write', 'full'] as const) {
    assert.ok(!codex.start({ ...base, access }).args.includes('--skip-git-repo-check'), access);
    assert.ok(!codex.resume({ ...base, access }, 't').args.includes('--skip-git-repo-check'), access);
  }
});

test('Claude adapter applies model and effort on start and resume', () => {
  const configured = {
    prompt: 'hello',
    cwd: '/tmp/project',
    access: 'read-only' as const,
    model: 'opus',
    effort: 'high',
  };
  for (const command of [
    getProvider('claude').start(configured),
    getProvider('claude').resume(configured, 'session-1'),
  ]) {
    assert.ok(command.args.includes('--model'));
    assert.ok(command.args.includes('opus'));
    assert.ok(command.args.includes('--effort'));
    assert.ok(command.args.includes('high'));
  }
});


test('Antigravity access modes map to explicit execution and sandbox policy', () => {
  const adapter = getProvider('antigravity');
  const argsFor = (access: 'read-only' | 'workspace-write' | 'full') =>
    adapter.start({ prompt: 'x', cwd: '/tmp/project', access }).args;

  // Plan mode writes a plan file and waits for approval nobody gives; the read-only agent and sandbox are the limit.
  assert.equal(argsFor('read-only').some((arg) => arg.startsWith('--mode')), false);
  assert.ok(argsFor('read-only').includes('--sandbox'));
  assert.ok(argsFor('read-only').includes('--agent'));
  assert.ok(argsFor('read-only').includes('agentmux-readonly'));

  assert.ok(argsFor('workspace-write').includes('--mode=accept-edits'));
  assert.ok(argsFor('workspace-write').includes('--sandbox'));

  assert.ok(argsFor('full').includes('--mode=accept-edits'));
  assert.ok(argsFor('full').includes('--dangerously-skip-permissions'));
  assert.equal(argsFor('full').includes('--sandbox'), false);
});


test('Claude uses stream-json and parses terminal result events', () => {
  const adapter = getProvider('claude');
  const command = adapter.start(request);
  assert.ok(command.args.includes('stream-json'));
  assert.ok(command.args.includes('--verbose'));

  const output = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-2' }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }],
      },
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'session-2',
      result: 'done',
    }),
  ].join('\n');

  assert.deepEqual(adapter.parse(output), {
    nativeSessionId: 'session-2',
    response: 'done',
    error: undefined,
    success: true,
  });
  assert.deepEqual(
    adapter.parseProgressLine?.(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Read' }],
        },
      }),
    ),
    [{
      kind: 'tool_started',
      label: 'Read',
      detail: { toolUseId: 'tool-1' },
    }],
  );
});

test('Antigravity uses stream-json and parses result and step events', () => {
  const adapter = getProvider('antigravity');
  assert.ok(adapter.start(request).args.includes('stream-json'));

  const output = [
    JSON.stringify({
      event: 'init',
      conversation_id: 'conversation-2',
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'RUNNING',
        step_type: 'run_command',
      },
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conversation-2',
        status: 'SUCCESS',
        response: 'done',
      },
    }),
  ].join('\n');

  assert.deepEqual(adapter.parse(output), {
    nativeSessionId: 'conversation-2',
    response: 'done',
    error: undefined,
    success: true,
  });
  assert.deepEqual(
    adapter.parseProgressLine?.(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 3,
          state: 'DONE',
          step_type: 'run_command',
          duration_seconds: 1.25,
        },
      }),
    ),
    [{
      kind: 'tool_completed',
      label: 'run_command',
      state: 'DONE',
      detail: { stepIndex: 3, durationSeconds: 1.25 },
    }],
  );
});

test('Codex progress parser ignores response text and exposes tool lifecycle only', () => {
  const adapter = getProvider('codex');
  assert.deepEqual(
    adapter.parseProgressLine?.(
      JSON.stringify({
        type: 'item.started',
        item: { id: 'item-1', type: 'command_execution' },
      }),
    ),
    [{
      kind: 'tool_started',
      label: 'command_execution',
      detail: { itemId: 'item-1' },
    }],
  );
  assert.deepEqual(
    adapter.parseProgressLine?.(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item-2', type: 'assistant_message', text: 'secret text' },
      }),
    ),
    [],
  );
});

test('Codex distinguishes provider diagnostics and failed tools from successful tool activity', () => {
  const adapter = getProvider('codex');
  assert.deepEqual(adapter.parseProgressLine?.(JSON.stringify({
    type: 'item.completed', item: { type: 'error', message: 'native diagnostic' },
  })), [{ kind: 'progress', label: 'provider diagnostic' }]);
  assert.deepEqual(adapter.parseProgressLine?.(JSON.stringify({
    type: 'item.completed', item: { id: 'x', type: 'command_execution', status: 'failed' },
  })), [{ kind: 'tool_completed', label: 'command_execution', state: 'failed', detail: { itemId: 'x' } }]);
});

test('every provider sends multiline Unicode prompts through stdin rather than argv', () => {
  const prompt = '한글 검토\n' + 'x'.repeat(16000) + '\n% & " |';
  for (const provider of ['codex', 'claude', 'antigravity'] as const) {
    const adapter = getProvider(provider);
    for (const command of [
      adapter.start({ ...request, prompt }),
      adapter.resume({ ...request, prompt }, 'native-session'),
    ]) {
      assert.equal(command.args.includes(prompt), false);
      assert.equal(typeof command.stdin, 'string');
      if (provider === 'antigravity') {
        assert.deepEqual(JSON.parse(command.stdin!), { event: 'user', message: { content: prompt } });
        assert.ok(command.args.includes('--input-format'));
      } else assert.equal(command.stdin, prompt);
    }
  }
});


test('Claude read-only denies everything but read tools and AgentMux, without plan mode',()=>{
  const provider=getProvider('claude');
  const request={prompt:'review',cwd:process.cwd(),access:'read-only' as const,mcpConfig:'/s/claude-worker-mcp.json'};
  for(const spec of [provider.start(request),provider.resume(request,'native')]){
    assert.equal(spec.args[spec.args.indexOf('--permission-mode')+1],'dontAsk');
    assert.equal(spec.args[spec.args.indexOf('--allowedTools')+1],'Read,Glob,Grep,mcp__agentmux');
    assert.equal(spec.args[spec.args.indexOf('--tools')+1],'Read,Glob,Grep');
    assert.ok(!spec.args.includes('--dangerously-skip-permissions'));
    assert.ok(spec.args.includes('--strict-mcp-config'));
  }
});

test('Claude read-only keeps plan mode when the worker loads the user MCP servers',()=>{
  // dontAsk would honour the user's allow rules for write-capable tools of their own servers.
  const provider=getProvider('claude');
  const request={prompt:'review',cwd:process.cwd(),access:'read-only' as const};
  for(const spec of [provider.start(request),provider.resume(request,'native')]){
    assert.equal(spec.args[spec.args.indexOf('--permission-mode')+1],'plan');
    assert.ok(!spec.args.includes('dontAsk'));
    assert.ok(!spec.args.includes('--allowedTools'));
  }
});

test('Claude parser reads context fill from the last call, not the run totals', () => {
  const adapter = getProvider('claude');
  const output = [
    JSON.stringify({ type: 'assistant', message: { model: 'claude-big', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-big', usage: { input_tokens: 3, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 7 }, content: [] } }),
    JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, session_id: 's', result: 'ok',
      usage: { input_tokens: 13, output_tokens: 8 },
      modelUsage: { 'claude-small': { contextWindow: 200000 }, 'claude-big': { contextWindow: 1000000 } },
      total_cost_usd: 0.02,
    }),
  ].join('\n');
  assert.deepEqual(adapter.parse(output).usage, { used: 1000, size: 1000000, cost: { amount: 0.02, currency: 'USD' } });
  // Without a context window there is nothing to report.
  const bare = JSON.stringify({ type: 'result', subtype: 'success', session_id: 's', result: 'ok', usage: { input_tokens: 5 } });
  assert.equal(adapter.parse(bare).usage, undefined);
});

test('Claude runs with an MCP config replace the user servers only when one is given', () => {
  const adapter = getProvider('claude');
  const strict = adapter.start({ ...request, mcpConfig: '/state/claude-worker-mcp.json' }).args;
  const at = strict.indexOf('--mcp-config');
  assert.ok(strict.includes('--strict-mcp-config'));
  assert.equal(strict[at + 1], '/state/claude-worker-mcp.json');
  assert.ok(adapter.resume({ ...request, mcpConfig: '/x.json' }, 's').args.includes('--strict-mcp-config'));
  const plain = adapter.start(request).args;
  assert.ok(!plain.includes('--strict-mcp-config') && !plain.includes('--mcp-config'));
});

test('Claude parser keeps the cost of a run without context data and skips subagent messages', () => {
  const adapter = getProvider('claude');
  const failed = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's', total_cost_usd: 0.08, modelUsage: {} });
  assert.deepEqual(adapter.parse(failed).usage, { cost: { amount: 0.08, currency: 'USD' } });
  const output = [
    JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-big', usage: { input_tokens: 500 }, content: [] } }),
    JSON.stringify({ type: 'assistant', parent_tool_use_id: 'task-1', message: { model: 'claude-small', usage: { input_tokens: 40 }, content: [] } }),
    JSON.stringify({ type: 'result', subtype: 'success', session_id: 's', result: 'ok',
      modelUsage: { 'claude-big': { contextWindow: 1000000 }, 'claude-small': { contextWindow: 200000 } } }),
  ].join('\n');
  assert.deepEqual(adapter.parse(output).usage, { used: 500, size: 1000000 });
});

test('Claude workspace-write pre-approves AgentMux tools only', () => {
  const args = getProvider('claude').start({ ...request, access: 'workspace-write' }).args;
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__agentmux');
});

test('streaming OutputParser matches parse() across all provider fixtures', () => {
  const fixtures: Array<{ provider: 'codex' | 'claude' | 'antigravity'; stdout: string }> = [
    {
      provider: 'codex',
      stdout: [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'assistant_message', text: 'done' } }),
        JSON.stringify({ type: 'turn.completed', usage: {} }),
      ].join('\n'),
    },
    {
      provider: 'codex',
      stdout: [
        { type: 'thread.started', thread_id: 's' },
        { type: 'error', message: 'Reconnecting' },
        { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
        { type: 'turn.completed' },
      ].map((x) => JSON.stringify(x)).join('\n'),
    },
    {
      provider: 'codex',
      stdout: [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-fail' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } }),
        JSON.stringify({ type: 'turn.failed', error: { message: 'You hit your usage limit' } }),
      ].join('\n'),
    },
    {
      provider: 'claude',
      stdout: JSON.stringify({ session_id: 'session-1', result: 'ok', is_error: false }),
    },
    {
      provider: 'claude',
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-2' }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }] } }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'session-2', result: 'done' }),
      ].join('\n'),
    },
    {
      provider: 'claude',
      stdout: '{"type":"system","subtype":"init","session_id":"s"}',
    },
    {
      provider: 'claude',
      stdout: [
        JSON.stringify({ type: 'assistant', message: { model: 'claude-big', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } }),
        JSON.stringify({ type: 'assistant', message: { model: 'claude-big', usage: { input_tokens: 3, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 7 }, content: [] } }),
        JSON.stringify({
          type: 'result', subtype: 'success', is_error: false, session_id: 's', result: 'ok',
          usage: { input_tokens: 13, output_tokens: 8 },
          modelUsage: { 'claude-small': { contextWindow: 200000 }, 'claude-big': { contextWindow: 1000000 } },
          total_cost_usd: 0.02,
        }),
      ].join('\n'),
    },
    {
      provider: 'claude',
      stdout: JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's', total_cost_usd: 0.08, modelUsage: {} }),
    },
    {
      provider: 'claude',
      stdout: [
        JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-big', usage: { input_tokens: 500 }, content: [] } }),
        JSON.stringify({ type: 'assistant', parent_tool_use_id: 'task-1', message: { model: 'claude-small', usage: { input_tokens: 40 }, content: [] } }),
        JSON.stringify({
          type: 'result', subtype: 'success', session_id: 's', result: 'ok',
          modelUsage: { 'claude-big': { contextWindow: 1000000 }, 'claude-small': { contextWindow: 200000 } },
        }),
      ].join('\n'),
    },
    {
      provider: 'antigravity',
      stdout: JSON.stringify({ conversation_id: 'conversation-1', status: 'SUCCESS', response: 'ok' }),
    },
    {
      provider: 'antigravity',
      stdout: [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-2' }),
        JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'RUNNING', step_type: 'run_command' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-2', status: 'SUCCESS', response: 'done' } }),
      ].join('\n'),
    },
    {
      provider: 'antigravity',
      stdout: '{"event":"init","conversation_id":"s"}',
    },
  ];

  for (const fixture of fixtures) {
    const adapter = getProvider(fixture.provider);
    const parser = adapter.parser();
    for (const line of fixture.stdout.split(/\r?\n/)) {
      parser.push(line);
    }
    assert.deepEqual(parser.result(), adapter.parse(fixture.stdout));
  }
});

test('OutputParser.diagnostics captures only error-shaped lines and keeps the last 32', () => {
  const codexParser = getProvider('codex').parser();
  codexParser.push(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
  codexParser.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'HTTP 429 inside message' } }));
  for (let i = 1; i <= 40; i += 1) {
    codexParser.push(JSON.stringify({ type: 'error', message: `err-${i}` }));
  }
  const diags = codexParser.diagnostics();
  assert.equal(diags.length, 32);
  assert.equal(diags[0], JSON.stringify({ type: 'error', message: 'err-9' }));
  assert.equal(diags[31], JSON.stringify({ type: 'error', message: 'err-40' }));

  const claudeParser = getProvider('claude').parser();
  claudeParser.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'normal output' }] } }));
  claudeParser.push(JSON.stringify({
    type: 'assistant',
    error: 'authentication_failed',
    message: { content: [{ type: 'text', text: 'x'.repeat(70000) }] },
  }));
  const claudeDiags = claudeParser.diagnostics();
  assert.equal(claudeDiags.length, 1);
  assert.ok(claudeDiags[0]!.length < 1024);
  assert.equal(JSON.parse(claudeDiags[0]!).error, 'authentication_failed');
});
