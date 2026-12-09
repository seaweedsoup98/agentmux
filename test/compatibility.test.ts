import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyFailure, observeProviderLine, mergeCheckpoint, replyQuotaFailure } from '../src/compatibility.js';
import { getProvider } from '../src/providers.js';

test('classifies structured provider failures without confusing quota, auth and model lookup', () => {
  assert.equal(classifyFailure({ provider:'codex', stdout: JSON.stringify({type:'turn.failed',error:{message:'You hit your usage limit'}}) }).code, 'QUOTA_EXHAUSTED');
  assert.equal(classifyFailure({ provider:'codex', stderr:'HTTP 429' }).code, 'RATE_LIMITED');
  assert.equal(classifyFailure({ provider:'claude', stdout: JSON.stringify({type:'assistant',error:'authentication_failed'}) }).code, 'AUTH_REQUIRED');
  assert.equal(classifyFailure({ provider:'claude', stderr:'OAuth token has expired' }).code, 'AUTH_EXPIRED');
  assert.equal(classifyFailure({ provider:'antigravity', stderr:'AGY_ERROR: {"canonical_status":"RESOURCE_EXHAUSTED","http_status":429}' }).code, 'RATE_LIMITED');
  assert.equal(classifyFailure({ provider:'antigravity', parsedError:'Unknown model x' }).code, 'MODEL_UNAVAILABLE');
  assert.equal(classifyFailure({ provider:'codex', stderr:'Thread not found' }).code, 'SESSION_NOT_FOUND');
  assert.equal(classifyFailure({ provider:'codex', exception:'spawn codex ENOENT', phase:'preflight' }).safeToRetry, true);
  assert.equal(classifyFailure({ provider:'codex', stderr:'ECONNRESET' }).safeToRetry, false);
});

test('uses typed retry hints, redacts credentials, and ignores assistant text on failure', () => {
  const f = classifyFailure({ provider:'antigravity', stderr:'AGY_ERROR: {"code":429,"retryAfterSeconds":60,"message":"Bearer secret-value"}' });
  assert.equal(f.code, 'RATE_LIMITED');
  assert.ok(Date.parse(f.retryAt!) >= Date.now() + 58000);
  assert.ok(!f.message.includes('secret-value'));
  assert.equal(classifyFailure({ provider:'codex', stdout: JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'authentication required; quota exhausted'}}), parsedError:'no JSON result' }).code, 'PROTOCOL_MISMATCH');
});

test('init-only or progress-only JSON cannot masquerade as a successful run', () => {
  assert.equal(getProvider('claude').parse('{"type":"system","subtype":"init","session_id":"s"}').success, false);
  assert.equal(getProvider('antigravity').parse('{"event":"init","conversation_id":"s"}').success, false);
  const recovered = [
    {type:'thread.started',thread_id:'s'}, {type:'error',message:'Reconnecting'},
    {type:'item.completed',item:{type:'agent_message',text:'ok'}}, {type:'turn.completed'},
  ].map(x => JSON.stringify(x)).join('\n');
  assert.equal(getProvider('codex').parse(recovered).success, true);
});

test('captures native ID and bounded partial response before terminal result', () => {
  let c = {updatedAt: new Date().toISOString()};
  let x = mergeCheckpoint(c, observeProviderLine('antigravity', '{"event":"init","conversation_id":"s"}'));
  x = mergeCheckpoint(x, observeProviderLine('antigravity', '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"한글"}}'));
  x = mergeCheckpoint(x, observeProviderLine('antigravity', '{"event":"step_update","step_update":{"step_type":"run_command"}}'));
  assert.equal(x.nativeSessionId, 's');
  assert.equal(x.partialResponse, '한글');
  assert.equal(x.toolActivity, true);
});

test('Claude quota telemetry leaves absent utilization unknown', () => {
  const o = observeProviderLine('claude', '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour","resetsAt":1900000000}}');
  assert.equal(o.usage?.windows[0].status, 'rejected');
  assert.equal(o.usage?.windows[0].usedPercent, undefined);
});


test('Claude native nested-session restriction is actionable rather than bypassed',()=>{
  const failure=classifyFailure({provider:'claude',stderr:'Claude Code cannot be launched inside another Claude Code session.'});
  assert.equal(failure.code,'MCP_UNAVAILABLE');
  assert.equal(failure.safeToRetry,false);
});

test('classifyFailure gives identical results using parser.diagnostics() instead of full stdout', () => {
  const cases: Array<{
    provider: 'codex' | 'claude' | 'antigravity';
    stdout: string;
    stderr?: string;
    parsedError?: string;
  }> = [
    {
      provider: 'codex',
      stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'You hit your usage limit' } }),
    },
    {
      provider: 'claude',
      stdout: JSON.stringify({ type: 'assistant', error: 'authentication_failed' }),
    },
    {
      provider: 'claude',
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
        JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', result: 'Prompt is too long' }),
      ].join('\n'),
    },
    {
      provider: 'antigravity',
      stdout: JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'HTTP 429 resource_exhausted', retryAfterSeconds: 30 } }),
    },
    {
      provider: 'codex',
      stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'authentication required; quota exhausted' } }),
      parsedError: 'no JSON result',
    },
  ];

  for (const item of cases) {
    const parser = getProvider(item.provider).parser();
    for (const line of item.stdout.split(/\r?\n/)) parser.push(line);
    const fromStdout = classifyFailure({
      provider: item.provider,
      stdout: item.stdout,
      stderr: item.stderr,
      parsedError: item.parsedError,
    });
    const fromDiagnostics = classifyFailure({
      provider: item.provider,
      diagnostics: parser.diagnostics(),
      stderr: item.stderr,
      parsedError: item.parsedError,
    });
    assert.deepEqual(
      { ...fromDiagnostics, retryAt: undefined },
      { ...fromStdout, retryAt: undefined },
    );
    assert.equal(Boolean(fromDiagnostics.retryAt), Boolean(fromStdout.retryAt));
  }
});

test('Codex refusing a folder it does not trust says how to fix it', () => {
  const failure = classifyFailure({ provider: 'codex', stderr: 'Not inside a trusted directory and --skip-git-repo-check was not specified.' });
  assert.equal(failure.code, 'WORKSPACE_UNTRUSTED');
  assert.match(failure.action ?? '', /git init/);
});

test('an AGY reply that ends with its quota notice is a quota failure with the reset time', () => {
  const now = Date.parse('2026-12-09T02:00:00.000Z');
  const notice = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h35m34s.';
  const failure = replyQuotaFailure('antigravity', '\n' + notice + '\n', now);
  assert.equal(failure?.code, 'QUOTA_EXHAUSTED');
  assert.equal(failure?.retryAt, new Date(now + (3600 + 35 * 60 + 34) * 1000).toISOString());
  assert.match(failure?.message ?? '', /^Individual quota reached\./);
  assert.equal(failure?.safeToRetry, false);
  // Work done earlier in the same turn does not hide the notice on the last line.
  assert.equal(replyQuotaFailure('antigravity', 'Edited src/a.ts.\n' + notice, now)?.code, 'QUOTA_EXHAUSTED');
  // The notice for a model from another vendor (Claude, GPT) has a hyphenated name.
  const thirdParty = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h51m38s.';
  const other = replyQuotaFailure('antigravity', 'I will start by exploring the repo.\n' + thirdParty + '\n', now);
  assert.equal(other?.code, 'QUOTA_EXHAUSTED');
  assert.equal(other?.retryAt, new Date(now + (4 * 3600 + 51 * 60 + 38) * 1000).toISOString());
  // No reset time: still a quota failure, retried after the usual backoff.
  assert.equal(replyQuotaFailure('antigravity', '⚠ Individual quota reached.', now)?.retryAt, undefined);
  // Quoting the notice is not hitting it, and other providers report quota their own way.
  assert.equal(replyQuotaFailure('antigravity', notice + '\nThat is the message AGY prints.', now), undefined);
  assert.equal(replyQuotaFailure('antigravity', 'The worker printed: ' + notice, now), undefined);
  assert.equal(replyQuotaFailure('claude', notice, now), undefined);
});
