import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { PermissionDecision, PermissionRequest } from './transport.js';
import type { AccessMode } from './types.js';

/** A worker's permission request is answered at once from its access level. Nobody else is asked
 * and nothing waits: providers are launched so that they rarely ask at all
 * (docs/design/worker-policy.md). */

export interface PermissionContext {
  access: AccessMode;
  /** The worker's workspace. */
  cwd: string;
  /** The agent runs its commands in its own sandbox (AGY launched with --sandbox). */
  sandboxedCommands: boolean;
}

export interface PermissionAnswer {
  allowed: boolean;
  decision: PermissionDecision;
  reason: string;
}

const READ_KINDS = new Set(['read', 'search', 'think', 'fetch']);
const CHANGE_KINDS = new Set(['edit', 'delete', 'move']);
/** The name the AgentMux MCP server is registered under for every provider. */
const AGENTMUX_SERVER = 'agentmux';

export function answerPermission(ctx: PermissionContext, request: PermissionRequest): PermissionAnswer {
  const kind = request.toolCall.kind ?? '';
  const locations = request.toolCall.locations ?? [];
  const allow = (reason: string) => choose(request, true, ctx.access === 'full', reason);
  const deny = (reason: string) => choose(request, false, false, reason);

  if (ctx.access === 'full') return allow('full access');
  if (escapesSandbox(request)) return deny('asks to leave the sandbox');
  if (kind === 'switch_mode') return deny('asks to switch the agent mode');
  if (outsideWorkspace(ctx.cwd, locations)) return deny('reaches outside the workspace');
  if (READ_KINDS.has(kind)) return allow('read');
  if (mcpServerName(request) === AGENTMUX_SERVER) return allow('AgentMux tool');
  if (ctx.access === 'workspace-write') {
    if (CHANGE_KINDS.has(kind) && locations.length) return allow('change inside the workspace');
    if (kind === 'execute' && ctx.sandboxedCommands) return allow('command in the sandbox');
  }
  return deny(ctx.access + ' access does not cover ' + (kind || 'this request'));
}

/** Allow with a one-time option (a lasting one only at full access, since the provider would stop
 * asking); deny with a rejection, or cancel when the request offers none. */
function choose(request: PermissionRequest, allowed: boolean, lasting: boolean, reason: string): PermissionAnswer {
  const kinds = allowed ? (lasting ? ['allow_once', 'allow_always'] : ['allow_once']) : ['reject_once', 'reject_always'];
  for (const kind of kinds) {
    const option = request.options.find((o) => o.kind === kind);
    if (option) return { allowed, decision: { outcome: 'selected', optionId: option.optionId }, reason };
  }
  if (allowed) return { allowed: false, decision: choose(request, false, false, '').decision, reason: 'no one-time approval offered' };
  return { allowed: false, decision: { outcome: 'cancelled' }, reason };
}

/** An AGY sandbox escalation (`BypassSandbox`), whatever the tool kind. */
export function escapesSandbox(request: PermissionRequest): boolean {
  return /"BypassSandbox"\s*:\s*true/.test(JSON.stringify(request.toolCall.rawInput ?? null));
}

/** The MCP server a tool request names: AGY puts it in the raw input, Claude Code names its MCP
 * tools mcp__<server>__<tool>. */
function mcpServerName(request: PermissionRequest): string | undefined {
  const raw = request.toolCall.rawInput;
  const name = raw && typeof raw === 'object' ? (raw as { ServerName?: unknown }).ServerName : undefined;
  if (typeof name === 'string') return name;
  return /^mcp__([A-Za-z0-9_-]+?)__/.exec(request.toolCall.title ?? '')?.[1];
}

/** Whether any reported location lies outside the workspace, also through a link. Relative paths
 * are resolved against the workspace. */
export function outsideWorkspace(cwd: string, locations: { path: string }[], realpath: (p: string) => string = realpathOrSelf): boolean {
  if (!locations.length) return false;
  const fold = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  const root = fold(realpath(resolve(cwd)));
  return locations.some((l) => {
    if (typeof l?.path !== 'string' || !l.path) return true;
    const rel = relative(root, fold(realpath(resolve(cwd, l.path))));
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  });
}

/** The real path of an existing file, or of its nearest existing parent, so a link inside the
 * workspace cannot point outside it; a link whose target does not exist yet is followed too. */
function realpathOrSelf(p: string, hops = 0): string {
  try { return realpathSync.native(p); } catch { /* not there yet, or a dangling link */ }
  try {
    if (hops < 32 && lstatSync(p).isSymbolicLink()) return realpathOrSelf(resolve(dirname(p), readlinkSync(p)), hops + 1);
  } catch { /* not there */ }
  const parent = resolve(p, '..');
  if (parent === p) return p;
  return resolve(realpathOrSelf(parent, hops), relative(parent, p));
}
