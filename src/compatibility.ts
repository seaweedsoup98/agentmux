import type {
  JobCheckpoint, ProviderFailure, ProviderFailureCode, ProviderName, UsageSnapshot, UsageWindow,
} from './types.js';

type Obj = Record<string, unknown>;
export function object(value: unknown): Obj | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined;
}
export function jsonObject(line: string): Obj | undefined {
  try { return object(JSON.parse(line)); } catch { return undefined; }
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function iso(value: unknown): string | undefined {
  const n = number(value);
  const t = n !== undefined ? (n < 1e12 ? n * 1000 : n) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(t) && Math.abs(t) <= 8.64e15 ? new Date(t).toISOString() : undefined;
}

export function isDiagnosticEvent(provider: ProviderName, e: Obj): boolean {
  if (provider === 'codex') return e.type === 'turn.failed' || e.type === 'error';
  if (provider === 'claude') {
    if (e.type === 'result') return e.is_error === true || (typeof e.subtype === 'string' && e.subtype !== 'success');
    if (e.type === 'assistant') return Boolean(e.error);
    return e.type === undefined && e.is_error === true;
  }
  const result = e.event === 'result' ? object(e.result) : e.event === undefined ? e : undefined;
  return Boolean(result && (result.status === 'ERROR' || result.status === 'FAILED' || result.error));
}

/** Never classify a model's answer or tool output as an account failure. */
function diagnostic(provider: ProviderName, lines: string[], stderr: string): { structured: string[]; details: Obj[] } {
  const structured: string[] = [];
  const details: Obj[] = [];
  function add(v: unknown, depth = 0): void {
    if (depth > 3) return;
    if (typeof v === 'string' || typeof v === 'number') { structured.push(String(v)); return; }
    if (Array.isArray(v)) { for (const x of v.slice(0, 10)) add(x, depth + 1); return; }
    const o = object(v);
    if (!o) return;
    details.push(o);
    for (const k of ['code','status','type','message','error','errors','errorCode','error_code','http_status','httpStatus','httpCode','grpc_code','grpcCode','canonical_status','canonicalStatus','category','reason','subtype','rateLimitReachedType']) {
      if (o[k] !== undefined) add(o[k], depth + 1);
    }
  }
  for (const line of lines) {
    const e = jsonObject(line);
    if (!e) continue;
    if (provider === 'codex' && (e.type === 'turn.failed' || e.type === 'error')) add(e);
    if (provider === 'claude') {
      if (e.type === 'result' && (e.is_error === true || typeof e.subtype === 'string' && e.subtype !== 'success')) {
        add(e);
        add(e.result);
      } else if (e.type === 'assistant' && e.error) add(e.error);
      else if (e.type === undefined && e.is_error === true) { add(e); add(e.result); }
    }
    if (provider === 'antigravity') {
      const result = e.event === 'result' ? object(e.result) : e.event === undefined ? e : undefined;
      if (result && (result.status === 'ERROR' || result.status === 'FAILED' || result.error)) add(result);
    }
  }
  for (const line of stderr.split(/\r?\n/)) {
    const match = /^\s*AGY_ERROR:\s*(\{.*\})\s*$/.exec(line);
    if (provider === 'antigravity' && match) add(jsonObject(match[1]));
  }
  return { structured, details };
}

export function redactDiagnostic(text: string, max = 1024): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|password)\s*["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+)\b/g, '[redacted]')
    .trim().slice(0, max);
}

const ACTIONS: Record<ProviderFailureCode, string> = {
  PROVIDER_NOT_INSTALLED: 'Install the native CLI or choose an installed provider; refresh providers afterwards.',
  PROVIDER_NOT_EXECUTABLE: 'Check the executable path, permissions and broker PATH; refresh after repair.',
  VERSION_UNSUPPORTED: 'Update the native CLI or choose a compatible provider. Do not remove sandbox flags.',
  AUTH_REQUIRED: 'Sign in with the native CLI, then explicitly recover the interrupted job.',
  AUTH_EXPIRED: 'Reauthenticate using the native CLI; AgentMux does not access OAuth credentials.',
  QUOTA_EXHAUSTED: 'Wait for the reported reset or explicitly choose an allowed alternative.',
  RATE_LIMITED: 'Respect the reported delay and retry only when execution is known not to have started.',
  PROVIDER_OVERLOADED: 'Wait briefly or choose an allowed alternative; do not replay an interrupted turn.',
  NETWORK_ERROR: 'Check connectivity; use bounded retry only before execution.',
  BILLING_ERROR: 'Check the native account/billing settings; no automatic paid API fallback.',
  MODEL_UNAVAILABLE: 'Refresh native model choices or specify a supported model.',
  CONTEXT_LIMIT: 'Compact context or explicitly hand off the remaining task to a new session.',
  OUTPUT_LIMIT: 'Continue the existing session with a remaining-work prompt.',
  SESSION_NOT_FOUND: 'Inspect the workspace/checkpoint and start a new session explicitly.',
  MCP_UNAVAILABLE: 'Check native plugin/MCP registration and permission settings.',
  WORKSPACE_UNTRUSTED: 'Codex edits only a git repository or a folder it trusts: run git init in the folder (or trust it in Codex), then retry. A read-only worker does not need this.',
  PERMISSION_REQUIRED: 'Use provider-native approval settings or ask the user; never bypass permissions.',
  PROTOCOL_MISMATCH: 'Check the CLI version and structured output contract.',
  EXECUTION_TIMEOUT: 'Inspect partial work and process termination before continuing.',
  EXECUTION_UNKNOWN: 'Confirm the old process and side effects before any new execution.',
  PROVIDER_FAILED: 'Inspect the native CLI and checkpoint before continuing.',
  DEPENDENCY_BLOCKED: 'Recover or cancel the earlier interrupted turn before scheduling further work.',
};

function identify(s: string): ProviderFailureCode | undefined {
  if (/\bENOENT\b|not recognized as an internal or external command|(?:command|executable|cli) (?:was )?not found/i.test(s)) return 'PROVIDER_NOT_INSTALLED';
  if (/\bEACCES\b|\bENOEXEC\b|exec format error|cannot execute/i.test(s)) return 'PROVIDER_NOT_EXECUTABLE';
  if (/unknown (?:option|flag|argument|subcommand)|unexpected argument|unrecognized (?:option|argument)|unsupported (?:flag|option)/i.test(s)) return 'VERSION_UNSUPPORTED';
  if (/token[_ -]expired|expired (?:access|refresh|oauth|authentication|login|token|credential)|invalid_grant|token has expired|credentials? (?:have )?expired|refresh token.*(?:invalid|revoked|expired)/i.test(s)) return 'AUTH_EXPIRED';
  if (/authentication[_ -]failed|authentication required|auth(?:entication)?[_ -]required|not logged in|not authenticated|unauthenticated|unauthorized|invalid[_ -]api[_ -]key|(?:HTTP|status(?: code)?|error code)\s*[:=]?\s*401\b|\b401\b(?=\s*$)/i.test(s)) return 'AUTH_REQUIRED';
  if (/insufficient_quota|quota[_ -](?:exhausted|exceeded|depleted)|(?:weekly|daily|subscription|usage|plan|five.hour|5.hour|seven.day|7.day) (?:usage )?(?:quota|limit).*(?:reached|exhausted|exceeded)|(?:hit|reached) (?:your |the )?(?:usage|weekly|daily|subscription|plan) limit|usage_limit_reached|usage limit reached|out of (?:credits|quota)/i.test(s)) return 'QUOTA_EXHAUSTED';
  if (/billing[_ -]error|payment[_ -]required|credit balance|insufficient (?:credits|balance)/i.test(s)) return 'BILLING_ERROR';
  if (/model[_ -]not[_ -]found|unknown model|model.*(?:unavailable|not supported|does not exist|not found|no access)/i.test(s)) return 'MODEL_UNAVAILABLE';
  if (/session[_ -]not[_ -]found|(?:session|thread|conversation).*(?:not found|does not exist|no longer exists)|no (?:session|thread|conversation) found/i.test(s)) return 'SESSION_NOT_FOUND';
  if (/context[_ -](?:length|limit|window)|context.*(?:too long|exceeded|overflow)|prompt is too long/i.test(s)) return 'CONTEXT_LIMIT';
  if (/max_output_tokens|max_tokens|output[_ -](?:limit|token limit)/i.test(s)) return 'OUTPUT_LIMIT';
  if (/mcp.*(?:not configured|unavailable|failed to (?:start|initialize|connect)|initialization failed)|nested.*(?:not supported|cannot)|cannot.*nested.*claude|claude code cannot be launched inside another claude code session|cannot launch claude code inside another/i.test(s)) return 'MCP_UNAVAILABLE';
  if (/not inside a trusted directory|--skip-git-repo-check was not specified/i.test(s)) return 'WORKSPACE_UNTRUSTED';
  if (/permission[_ -](?:required|denied)|approval required|tool.*(?:soft.denied|requires approval)|sandbox denied/i.test(s)) return 'PERMISSION_REQUIRED';
  if (/rate[_ -]limit|too many requests|resource_exhausted|(?:HTTP|status(?: code)?|error code)\s*[:=]?\s*429\b|\b429\b(?=\s*$)/i.test(s)) return 'RATE_LIMITED';
  if (/overloaded|server[_ -]error|service[_ -]unavailable|internal[_ -]server[_ -]error|(?:HTTP|status(?: code)?|error code)\s*[:=]?\s*(?:500|502|503|504|529)\b|\b(?:500|502|503|504|529)\b(?=\s*$)/i.test(s)) return 'PROVIDER_OVERLOADED';
  if (/ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|network (?:error|failure|unreachable)|connection (?:reset|refused|timed out)|temporary DNS failure/i.test(s)) return 'NETWORK_ERROR';
  if (/no (?:JSON result|successful terminal result)|without a successful terminal result|invalid (?:JSON|NDJSON)|protocol mismatch/i.test(s)) return 'PROTOCOL_MISMATCH';
  return undefined;
}

export function makeFailure(
  code: ProviderFailureCode, phase: ProviderFailure['phase'], source: ProviderFailure['source'],
  message: string, retryAt?: string,
): ProviderFailure {
  const retryable = code === 'RATE_LIMITED' || code === 'PROVIDER_OVERLOADED' || code === 'NETWORK_ERROR';
  const scope = ['AUTH_REQUIRED','AUTH_EXPIRED','PROVIDER_NOT_INSTALLED','PROVIDER_NOT_EXECUTABLE','VERSION_UNSUPPORTED','BILLING_ERROR'].includes(code)
    ? 'provider' : ['QUOTA_EXHAUSTED','RATE_LIMITED','PROVIDER_OVERLOADED','MODEL_UNAVAILABLE'].includes(code) ? 'model' : 'job';
  return { code, phase, source, message: redactDiagnostic(message) || code, action: ACTIONS[code],
    retryable, safeToRetry: phase === 'preflight', scope, ...(retryAt ? { retryAt } : {}) };
}

export function classifyFailure(input: {
  provider: ProviderName; diagnostics?: string[]; stdout?: string; stderr?: string; parsedError?: string;
  exception?: string; timedOut?: boolean; processFailure?: string;
  phase?: ProviderFailure['phase']; exitCode?: number | null;
}): ProviderFailure {
  const phase = input.phase ?? 'execution';
  if (input.timedOut) return makeFailure('EXECUTION_TIMEOUT', phase, 'runtime', 'Provider execution deadline exceeded');
  const lines = input.diagnostics ?? (input.stdout ? input.stdout.split(/\r?\n/) : []);
  const { structured, details } = diagnostic(input.provider, lines, input.stderr ?? '');
  // Canonical provider error codes take priority. A generic 429 is not evidence of quota exhaustion.
  const structuredText = structured.join('\n');
  const fallback = [input.exception, input.processFailure, input.stderr, input.parsedError].filter(Boolean).join('\n');
  let code = identify(structuredText);
  if (!code) {
    // Codes may be followed by additional fields, so do not depend on the
    // position of a numeric status in a flattened diagnostic string.
    const statuses = details.flatMap(d => [
      d.code, d.status, d.http_status, d.httpStatus, d.httpCode,
      d.statusCode, d.status_code, d.errorCode,
    ]).map(String);
    if (statuses.includes('401')) code = 'AUTH_REQUIRED';
    else if (statuses.includes('429')) code = 'RATE_LIMITED';
    else if (statuses.some(s => ['500','502','503','504','529'].includes(s))) code = 'PROVIDER_OVERLOADED';
  }
  let source: ProviderFailure['source'] = code ? 'structured' : 'diagnostic';
  if (!code || code === 'RATE_LIMITED') {
    const c = identify(fallback);
    if (!code || c === 'QUOTA_EXHAUSTED') { code = c ?? code; if (c) source = 'diagnostic'; }
  }
  if (!code) { code = 'PROVIDER_FAILED'; source = 'runtime'; }
  const now = Date.now();
  let retryAt: string | undefined;
  for (const d of details) {
    const at = iso(d.resetsAt ?? d.resetAt ?? d.retryAt ?? d.retry_at);
    const seconds = number(d.retryAfterSeconds ?? d.retry_after_seconds);
    const ms = number(d.retryAfterMs ?? d.retry_after_ms);
    const delay = ms ?? (seconds === undefined ? undefined : seconds * 1000);
    const candidate = at ?? (delay !== undefined && delay >= 0 && delay <= 31 * 86400_000 ? iso(now + delay) : undefined);
    if (candidate && Date.parse(candidate) > now && (!retryAt || candidate > retryAt)) retryAt = candidate;
  }
  if (!retryAt) {
    const match = /(?:^|\n)\s*retry-after\s*:\s*(\d+)\s*(?:\r?\n|$)/i.exec(input.stderr ?? '');
    if (match && Number(match[1]) <= 31 * 86400) retryAt = iso(now + Number(match[1]) * 1000);
  }
  return makeFailure(code, phase, source, (source === 'structured' ? structuredText : fallback) || 'Provider failed without a recognized error', retryAt);
}

/**
 * AGY reports an exhausted quota as an ordinary reply that ends the turn normally:
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 46m44s."
 * With a model from another vendor the notice is "⚠ Third-party quota reached. Please switch to Gemini models or upgrade
 * your subscription to increase your limits. Resets in 4h51m38s."
 * Only a final line in that shape counts, so a reply that merely quotes the notice still succeeds.
 */
export function replyQuotaFailure(provider: ProviderName, response: string | undefined, now = Date.now()): ProviderFailure | undefined {
  if (provider !== 'antigravity' || !response) return undefined;
  const last = response.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
  if (!/^\u26A0\uFE0F?\s*(?:[\w-]+ )?quota reached\b/i.test(last)) return undefined;
  const reset = /\bResets in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(last)?.[1];
  let ms = 0;
  for (const [, amount, unit] of reset?.matchAll(/(\d+)\s*([dhms])/gi) ?? []) {
    ms += Number(amount) * { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }[unit.toLowerCase() as 'd' | 'h' | 'm' | 's'];
  }
  const retryAt = ms > 0 && ms <= 31 * 86_400_000 ? iso(now + ms) : undefined;
  return makeFailure('QUOTA_EXHAUSTED', 'execution', 'diagnostic', last.replace(/^\u26A0\uFE0F?\s*/, ''), retryAt);
}

export function isBlockedFailure(f: ProviderFailure): boolean {
  return !['PROVIDER_FAILED','PROTOCOL_MISMATCH','EXECUTION_TIMEOUT','EXECUTION_UNKNOWN'].includes(f.code);
}

const CLAUDE_WINDOW = /^[a-z][a-z0-9_]{0,39}$/;

/** One window of a Claude rate_limit_event: utilization is the fraction of the window used (above 1
 * when usage runs past the cap), resetsAt is in epoch seconds. */
function claudeWindow(name: string, raw: Obj): UsageWindow {
  const status = string(raw.status);
  const utilization = number(raw.utilization);
  const resetsAt = iso(raw.resetsAt ?? raw.resets_at);
  return {
    pool: 'claude', window: name,
    ...(status ? { status } : {}),
    ...(utilization !== undefined && utilization >= 0 ? { usedPercent: Math.min(100, Math.round(utilization * 10_000) / 100) } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** Newer Claude Code lists every plan window in unifiedWindows, each with its own utilization, on
 * every event. The top-level fields describe only the window that limits now and carry utilization
 * only near a limit; older versions send nothing else. */
function claudeStreamWindows(info: Obj): UsageWindow[] {
  const windows = new Map<string, UsageWindow>();
  for (const [name, raw] of Object.entries(object(info.unifiedWindows ?? info.unified_windows) ?? {})) {
    const w = object(raw);
    if (w && CLAUDE_WINDOW.test(name)) windows.set(name, claudeWindow(name, w));
  }
  const limiting = string(info.rateLimitType ?? info.rate_limit_type);
  if (!windows.size || (limiting && !windows.has(limiting))) windows.set(limiting ?? 'unknown', claudeWindow(limiting ?? 'unknown', info));
  return [...windows.values()].slice(0, 8);
}

/** Capture only documented identity and assistant output, never raw tool input/transcripts. */
export function observeProviderLine(provider: ProviderName, line: string): {
  sessionId?: string; response?: string; append?: boolean; toolActivity?: boolean; usage?: UsageSnapshot;
} {
  const e = jsonObject(line);
  if (!e) return {};
  if (provider === 'codex') {
    if (e.type === 'thread.started') return { sessionId: string(e.thread_id) };
    const item = object(e.item);
    if (item && (e.type === 'item.started' || e.type === 'item.completed')) {
      if (item.type === 'agent_message' || item.type === 'assistant_message') return { response: string(item.text) };
      if (!['reasoning','error','plan','todo_list'].includes(String(item.type))) return { toolActivity: true };
    }
  } else if (provider === 'claude') {
    if (e.type === 'system' && e.subtype === 'init') return { sessionId: string(e.session_id) };
    if (e.type === 'rate_limit_event') {
      const info = object(e.rate_limit_info ?? e.rateLimitInfo);
      const windows = info ? claudeStreamWindows(info) : [];
      if (windows.length) return { usage: { provider, source: 'claude-stream', observedAt: new Date().toISOString(), windows } };
    }
    if (e.type === 'assistant' && !e.error) {
      const content = object(e.message)?.content;
      if (Array.isArray(content)) {
        const blocks = content.map(object).filter((x): x is Obj => Boolean(x));
        return { sessionId: string(e.session_id),
          response: blocks.filter(b => b.type === 'text').map(b => string(b.text) ?? '').join('') || undefined,
          toolActivity: blocks.some(b => b.type === 'tool_use') };
      }
    }
  } else {
    if (e.event === 'init') return { sessionId: string(e.conversation_id) };
    const step = object(e.step_update);
    if (e.event === 'step_update' && step) {
      if (step.step_type === 'agent_response') return { sessionId: string(step.conversation_id), response: string(step.text_delta), append: true };
      if (/tool|command|shell|terminal|file|search|browser|mcp/i.test(String(step.step_type))) return { toolActivity: true };
    }
  }
  return {};
}

export function mergeCheckpoint(previous: JobCheckpoint, update: ReturnType<typeof observeProviderLine>): JobCheckpoint {
  return {
    ...previous,
    ...(update.sessionId ? { nativeSessionId: update.sessionId } : {}),
    ...(update.response !== undefined ? { partialResponse: (update.append ? (previous.partialResponse ?? '') + update.response : update.response).slice(-8192) } : {}),
    ...(update.toolActivity ? { toolActivity: true } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function recoveryPrompt(prompt: string): string {
  return prompt.length <= 65536 ? prompt : prompt.slice(0, 32768) + '\n[... original task truncated ...]\n' + prompt.slice(-32768);
}
