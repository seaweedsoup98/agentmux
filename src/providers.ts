import { isDiagnosticEvent } from './compatibility.js';
import { channel } from 'node:diagnostics_channel';

import type {
  AccessMode,
  AgentEventDetailValue,
  CommandSpec,
  OutputParser,
  ProviderAdapter,
  ProviderName,
  ProviderOutput,
  ProviderProgress,
  RunRequest,
} from './types.js';

const turnTrace = channel('agentmux.turn');
const MAX_DIAGNOSTIC_LINES = 32;
const MAX_DIAGNOSTIC_LINE_CHARS = 64 * 1024;

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Provider diagnostics can appear alongside structured stdout.
  }
  return undefined;
}

function compactDiagnosticValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 4096 ? value.slice(0, 4096) : value;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) return value.slice(0, 10).map((entry) => compactDiagnosticValue(entry, depth + 1));
  const obj = objectValue(value);
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (key === 'content') continue;
    if (key === 'message' && objectValue(entry)) continue;
    const compacted = compactDiagnosticValue(entry, depth + 1);
    if (compacted !== undefined) out[key] = compacted;
  }
  return out;
}

function compactDiagnosticLine(line: string, event: Record<string, unknown>): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_DIAGNOSTIC_LINE_CHARS) return trimmed;
  return JSON.stringify(compactDiagnosticValue(event) ?? {});
}

function createDiagnosticBuffer(max = MAX_DIAGNOSTIC_LINES): {
  push(line: string): void;
  values(): string[];
} {
  const lines: string[] = [];
  return {
    push(line: string): void {
      if (lines.length >= max) lines.shift();
      lines.push(line);
    },
    values(): string[] {
      return [...lines];
    },
  };
}

function parseWith(create: () => OutputParser, stdout: string): ProviderOutput {
  const parser = create();
  for (const line of stdout.split(/\r?\n/)) {
    parser.push(line);
  }
  return parser.result();
}

function extractText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === 'string') return item.text;
  if (typeof item.message === 'string') return item.message;
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((part) => {
        if (!part || typeof part !== 'object') return undefined;
        const value = part as Record<string, unknown>;
        return typeof value.text === 'string' ? value.text : undefined;
      })
      .filter((value): value is string => Boolean(value));
    if (parts.length > 0) return parts.join('');
  }
  return undefined;
}

function primitiveDetail(
  entries: Array<[string, unknown]>,
): Record<string, AgentEventDetailValue> | undefined {
  const detail: Record<string, AgentEventDetailValue> = {};
  for (const [key, value] of entries) {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value === null
    ) {
      detail[key] = value;
    }
  }
  return Object.keys(detail).length > 0 ? detail : undefined;
}

function codexSandbox(access: AccessMode): string {
  if (access === 'read-only') return 'read-only';
  if (access === 'full') return 'danger-full-access';
  return 'workspace-write';
}

/** `codex exec` refuses a folder outside git that Codex does not trust. A read-only worker cannot change
 * anything there, so it skips that check; a writer keeps it, since git is how the user undoes its edits. */
function codexExecArgs(access: AccessMode): string[] {
  return ['exec', '--json', '--sandbox', codexSandbox(access), ...(access === 'read-only' ? ['--skip-git-repo-check'] : [])];
}

const codex: ProviderAdapter = {
  name: 'codex',
  start(request): CommandSpec {
    const args = codexExecArgs(request.access);
    if (request.model) args.push('--model', request.model);
    if (request.effort) {
      args.push('-c', 'model_reasoning_effort="' + request.effort + '"');
    }
    args.push('-');
    return { command: 'codex', args, cwd: request.cwd, stdin: request.prompt };
  },
  resume(request, nativeSessionId): CommandSpec {
    const args = codexExecArgs(request.access);
    if (request.model) args.push('--model', request.model);
    if (request.effort) {
      args.push('-c', 'model_reasoning_effort="' + request.effort + '"');
    }
    args.push('resume', nativeSessionId, '-');
    return { command: 'codex', args, cwd: request.cwd, stdin: request.prompt };
  },
  parser(): OutputParser {
    let nativeSessionId: string | undefined;
    let response: string | undefined;
    let error: string | undefined;
    let completed = false;
    const diag = createDiagnosticBuffer();

    return {
      push(line: string): void {
        const event = parseJsonLine(line);
        if (!event) return;
        if (isDiagnosticEvent('codex', event)) diag.push(compactDiagnosticLine(line, event));
        if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
          nativeSessionId = event.thread_id;
        }
        if (event.type === 'item.completed' && event.item && typeof event.item === 'object') {
          const item = event.item as Record<string, unknown>;
          if (item.type === 'assistant_message' || item.type === 'agent_message') {
            response = extractText(item) ?? response;
          }
          if (item.type === 'error') error = extractText(item) ?? 'Codex item failed';
        }
        if (event.type === 'turn.completed') {
          completed = true;
          error = undefined; // Native reconnect/retry may have recovered.
        }
        if (event.type === 'turn.failed') {
          completed = false;
          const detail = event.error && typeof event.error === 'object'
            ? event.error as Record<string, unknown> : event;
          error = typeof detail.message === 'string' ? detail.message : 'Codex turn failed';
        } else if (event.type === 'error' && !completed) {
          error = typeof event.message === 'string' ? event.message : 'Codex turn failed';
        }
      },
      result(): ProviderOutput {
        return { nativeSessionId, response, error, success: completed && !error };
      },
      diagnostics(): string[] {
        return diag.values();
      },
    };
  },
  parse(stdout): ProviderOutput {
    return parseWith(() => codex.parser(), stdout);
  },
  parseProgressLine(line): ProviderProgress[] {
    const event = parseJsonLine(line);
    if (!event || (event.type !== 'item.started' && event.type !== 'item.completed')) {
      return [];
    }
    if (!event.item || typeof event.item !== 'object') return [];
    const item = event.item as Record<string, unknown>;
    const itemType = typeof item.type === 'string' ? item.type : 'item';
    if (itemType === 'error') {
      return [{ kind: 'progress', label: 'provider diagnostic' }];
    }
    if (
      itemType === 'assistant_message' ||
      itemType === 'agent_message' ||
      itemType === 'reasoning'
    ) {
      return [];
    }
    return [{
      kind: event.type === 'item.started' ? 'tool_started' : 'tool_completed',
      label: itemType,
      ...(typeof item.status === 'string' ? { state: item.status } : {}),
      detail: primitiveDetail([['itemId', item.id]]),
    }];
  },
};

function claudeMcpArgs(request: RunRequest): string[] {
  return request.mcpConfig ? ['--strict-mcp-config', '--mcp-config', request.mcpConfig] : [];
}

/** Headless Claude cannot ask anyone, so tools must be pre-approved. AgentMux's own tools are
 * approved by server name: the AgentMux server enforces the worker's access ceiling itself.
 * Read-only workers have only Read, Glob and Grep built in, and dontAsk denies everything else
 * (plan mode used to block AgentMux's tools too, so a read-only worker could not report back). */
function claudePermissionArgs(access: AccessMode, strictMcp: boolean): string[] {
  // dontAsk honours the user's own allow rules, which may cover write-capable MCP tools of their
  // servers; only with the AgentMux-only config is that safe. Otherwise keep plan mode.
  if (access === 'read-only' && !strictMcp) return ['--permission-mode', 'plan'];
  if (access === 'read-only') return ['--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__agentmux'];
  if (access === 'full') return ['--dangerously-skip-permissions'];
  return ['--permission-mode', 'acceptEdits', '--allowedTools', 'mcp__agentmux'];
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function usageField(usage: ProviderOutput['usage']): Pick<ProviderOutput, 'usage'> {
  return usage ? { usage } : {};
}

interface ClaudeAssistantUsage {
  model?: string;
  usage: Record<string, unknown>;
}

const CONTEXT_TOKEN_FIELDS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];

/** Context fill after the last model call, the model's context window, and the run's cost.
 * `usage` and `modelUsage` on the result add up every call of the run, so the fill comes from
 * the last iteration (or the last assistant message), not from the totals. */
function claudeUsage(assistant: ClaudeAssistantUsage | undefined, terminal: Record<string, unknown>): ProviderOutput['usage'] {
  const totals = objectValue(terminal.usage);
  const iterations = Array.isArray(totals?.iterations) ? totals.iterations : [];
  const last = objectValue(iterations.at(-1)) ?? assistant?.usage ?? totals;
  const used = last ? CONTEXT_TOKEN_FIELDS.reduce((sum, key) => sum + (typeof last[key] === 'number' ? last[key] as number : 0), 0) : 0;

  const models = objectValue(terminal.modelUsage) ?? {};
  const model = assistant?.model;
  const windows = Object.values(models).map((entry) => objectValue(entry)?.contextWindow).filter((size): size is number => typeof size === 'number' && size > 0);
  const named = model ? objectValue(models[model])?.contextWindow : undefined;
  const size = typeof named === 'number' && named > 0 ? named : windows.length ? Math.max(...windows) : undefined;
  const cost = typeof terminal.total_cost_usd === 'number' && Number.isFinite(terminal.total_cost_usd) && terminal.total_cost_usd > 0
    ? { amount: terminal.total_cost_usd, currency: 'USD' } : undefined;
  const fill = used > 0 && size !== undefined ? { used, size } : {};
  return fill.used !== undefined || cost ? { ...fill, ...(cost ? { cost } : {}) } : undefined;
}

const claude: ProviderAdapter = {
  name: 'claude',
  start(request): CommandSpec {
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      ...claudeMcpArgs(request),
      ...claudePermissionArgs(request.access, Boolean(request.mcpConfig)),
    ];
    if (request.model) args.push('--model', request.model);
    if (request.effort) args.push('--effort', request.effort);
    return { command: 'claude', args, cwd: request.cwd, stdin: request.prompt };
  },
  resume(request, nativeSessionId): CommandSpec {
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--resume',
      nativeSessionId,
      ...(request.allowAccountSwitch ? ['--allow-account-switch'] : []),
      ...claudeMcpArgs(request),
      ...claudePermissionArgs(request.access, Boolean(request.mcpConfig)),
    ];
    if (request.model) args.push('--model', request.model);
    if (request.effort) args.push('--effort', request.effort);
    return { command: 'claude', args, cwd: request.cwd, stdin: request.prompt };
  },
  parser(): OutputParser {
    let sessionId: string | undefined;
    let lastAssistantUsage: ClaudeAssistantUsage | undefined;
    let typedTerminal: Record<string, unknown> | undefined;
    let untypedTerminal: Record<string, unknown> | undefined;
    const diag = createDiagnosticBuffer();

    return {
      push(line: string): void {
        const value = parseJsonLine(line);
        if (!value) return;
        if (isDiagnosticEvent('claude', value)) diag.push(compactDiagnosticLine(line, value));
        if (!value.parent_tool_use_id && typeof value.session_id === 'string') {
          sessionId = value.session_id;
        }
        // Messages of Claude's own subagents (Task tool) carry parent_tool_use_id and another model's window.
        if (value.type === 'assistant' && !value.parent_tool_use_id) {
          const message = objectValue(value.message);
          const usage = objectValue(message?.usage);
          if (usage) {
            lastAssistantUsage = {
              model: typeof message?.model === 'string' ? message.model : undefined,
              usage,
            };
          }
        }
        if (value.type === 'result') {
          if (turnTrace.hasSubscribers && !value.parent_tool_use_id) {
            turnTrace.publish({ method: 'claude/result', sessionId: value.session_id,
              resultId: value.uuid, turns: value.num_turns });
          }
          typedTerminal = value;
        } else if (
          value.type === undefined &&
          (typeof value.result === 'string' || value.is_error === true) &&
          (typeof value.session_id === 'string' || value.is_error === true)
        ) {
          untypedTerminal = value;
        }
      },
      result(): ProviderOutput {
        const value = typedTerminal ?? untypedTerminal;
        if (!value) {
          return { success: false, error: 'Claude Code returned no JSON result' };
        }
        const isError =
          value.is_error === true ||
          (typeof value.subtype === 'string' && value.subtype !== 'success');
        const terminalSuccess = !isError && typeof value.result === 'string';
        return {
          nativeSessionId:
            typeof value.session_id === 'string' ? value.session_id : sessionId,
          response: typeof value.result === 'string' ? value.result : undefined,
          error: isError
            ? typeof value.result === 'string' ? value.result :
              Array.isArray(value.errors) ? value.errors.filter((entry) => typeof entry === 'string').join('; ') : 'Claude Code run failed'
            : terminalSuccess ? undefined : 'Claude Code returned no successful terminal result',
          success: terminalSuccess,
          ...usageField(claudeUsage(lastAssistantUsage, value)),
        };
      },
      diagnostics(): string[] {
        return diag.values();
      },
    };
  },
  parse(stdout): ProviderOutput {
    return parseWith(() => claude.parser(), stdout);
  },
  parseProgressLine(line): ProviderProgress[] {
    const value = parseJsonLine(line);
    if (!value || (value.type !== 'assistant' && value.type !== 'user')) return [];
    if (!value.message || typeof value.message !== 'object') return [];
    const message = value.message as Record<string, unknown>;
    if (!Array.isArray(message.content)) return [];

    const updates: ProviderProgress[] = [];
    for (const raw of message.content) {
      if (!raw || typeof raw !== 'object') continue;
      const block = raw as Record<string, unknown>;
      if (value.type === 'assistant' && block.type === 'tool_use') {
        updates.push({
          kind: 'tool_started',
          label: typeof block.name === 'string' ? block.name : 'tool',
          detail: primitiveDetail([['toolUseId', block.id]]),
        });
      }
      if (value.type === 'user' && block.type === 'tool_result') {
        updates.push({
          kind: 'tool_completed',
          label: 'tool_result',
          detail: primitiveDetail([['toolUseId', block.tool_use_id]]),
        });
      }
    }
    return updates;
  },
};

const ANTIGRAVITY_READONLY_AGENT = 'agentmux-readonly';

/** Read-only stays in AGY's default mode: its plan mode writes a plan file and waits for approval. */
function antigravityPermissionArgs(access: AccessMode): string[] {
  if (access === 'read-only') return ['--sandbox', '--agent', ANTIGRAVITY_READONLY_AGENT];
  if (access === 'full') {
    return ['--mode=accept-edits', '--dangerously-skip-permissions'];
  }
  return ['--mode=accept-edits', '--sandbox'];
}

function agyModelArgs(args: string[], request: RunRequest): void {
  if (request.orchestrator) {
    // ACP accepts --settings but ignores these roles. Print mode uses the outer display name.
    const labels: Record<string,string> = {
      'gemini-pro-orchestrator': 'Carbon', 'gemini-pro-orchestrator-neon': 'Neon',
      'gemini-pro-orchestrator-argon': 'Argon',
    };
    const family = labels[request.model ?? ''];
    if (!family) throw new Error('Missing AGY Orchestrator model');
    const {planner, executor} = request.orchestrator;
    args.unshift('--settings', JSON.stringify({model:'Orchestrator (' + family + ')', orchestrator:{planner,executor}}));
    return;
  }
  if (request.model) args.push('--model', request.model);
  if (request.effort) args.push('--effort', request.effort);
}

const antigravity: ProviderAdapter = {
  name: 'antigravity',
  start(request): CommandSpec {
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      ...antigravityPermissionArgs(request.access),
    ];
    agyModelArgs(args, request);
    return {
      command: 'agy', args, cwd: request.cwd,
      stdin: JSON.stringify({ event: 'user', message: { content: request.prompt } }) + '\n',
    };
  },
  resume(request, nativeSessionId): CommandSpec {
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--conversation',
      nativeSessionId,
      ...antigravityPermissionArgs(request.access),
    ];
    agyModelArgs(args, request);
    return {
      command: 'agy', args, cwd: request.cwd,
      stdin: JSON.stringify({ event: 'user', message: { content: request.prompt } }) + '\n',
    };
  },
  parser(): OutputParser {
    let eventTerminal: Record<string, unknown> | undefined;
    let untypedTerminal: Record<string, unknown> | undefined;
    const diag = createDiagnosticBuffer();

    return {
      push(line: string): void {
        const value = parseJsonLine(line);
        if (!value) return;
        if (isDiagnosticEvent('antigravity', value)) diag.push(compactDiagnosticLine(line, value));
        if (value.event === 'result') {
          eventTerminal = value.result && typeof value.result === 'object'
            ? value.result as Record<string, unknown>
            : undefined;
        } else if (
          value.event === undefined &&
          typeof value.status === 'string' &&
          (typeof value.conversation_id === 'string' || typeof value.error === 'string')
        ) {
          untypedTerminal = value;
        }
      },
      result(): ProviderOutput {
        const value = eventTerminal ?? untypedTerminal;
        if (!value) {
          return { success: false, error: 'Antigravity returned no JSON result' };
        }
        const status = typeof value.status === 'string' ? value.status : undefined;
        const error = typeof value.error === 'string' ? value.error : undefined;
        return {
          nativeSessionId:
            typeof value.conversation_id === 'string'
              ? value.conversation_id
              : undefined,
          response: typeof value.response === 'string' ? value.response : undefined,
          error,
          success: status === 'SUCCESS' && !error && typeof value.response === 'string',
        };
      },
      diagnostics(): string[] {
        return diag.values();
      },
    };
  },
  parse(stdout): ProviderOutput {
    return parseWith(() => antigravity.parser(), stdout);
  },
  parseProgressLine(line): ProviderProgress[] {
    const value = parseJsonLine(line);
    if (!value || value.event !== 'step_update') return [];
    if (!value.step_update || typeof value.step_update !== 'object') return [];
    const step = value.step_update as Record<string, unknown>;
    const stepType = typeof step.step_type === 'string' ? step.step_type : 'step';
    if (stepType === 'user_input' || stepType === 'agent_response') return [];
    const state = typeof step.state === 'string' ? step.state : undefined;
    const toolish = /tool|command|shell|terminal|file|search|browser|mcp/i.test(stepType);
    const terminal = state
      ? /done|complete|success|error|fail|cancel/i.test(state)
      : false;
    return [{
      kind: toolish
        ? terminal
          ? 'tool_completed'
          : 'tool_started'
        : 'progress',
      label: stepType,
      state,
      detail: primitiveDetail([
        ['stepIndex', step.step_index],
        ['durationSeconds', step.duration_seconds],
      ]),
    }];
  },
};

const adapters: Record<ProviderName, ProviderAdapter> = {
  codex,
  claude,
  antigravity,
};

export function getProvider(name: ProviderName): ProviderAdapter {
  return adapters[name];
}

export function listProviders(): { name: ProviderName; command: string }[] {
  return [
    { name: 'codex', command: 'codex' },
    { name: 'claude', command: 'claude' },
    { name: 'antigravity', command: 'agy' },
  ];
}
