/** For a Claude Code too old for its usage query (readClaudeUsage). Claude Code passes its plan rate
 * limits (Pro/Max) to the statusline command on stdin, so a statusline that runs `agentmux usage
 * capture-claude` keeps AgentMux's Claude quota current. AgentMux sets one up only when asked and
 * only when none exists; an existing statusline is left alone (the user adds one pipe to it). */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeSharedConfig } from './install/files.js';

const CAPTURE = /\busage\s+capture-claude\b/;
/** The command AgentMux sets: one program ending in `usage capture-claude`, nothing chained to it. */
const OWN = /\busage\s+capture-claude\s*$/;
const SHELL = /[|;&<>`\r\n]|\$\(/;
const isOwn = (command: string) => OWN.test(command) && !SHELL.test(command) && startsAgentmux(command.replace(OWN, ''));

/** Whether the command starts AgentMux itself, in a form AgentMux writes (resolveRuntimeSpec): Node with
 * its index.js, npx with its package, or `agentmux`. A script of the user's that only takes
 * `usage capture-claude` as its last arguments is theirs. */
function startsAgentmux(launch: string): boolean {
  const parts = [...launch.matchAll(/"((?:\\"|[^"])*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  const name = (part = '') => part.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(?:exe|cmd)$/, '');
  const [program, ...args] = parts;
  if (name(program) === 'agentmux') return args.length === 0;
  if (name(program) === 'npx') return isPackage(args);
  if (name(program) !== 'node' && program !== process.execPath) return false;
  return name(args[0]) === 'npx-cli.js' ? isPackage(args.slice(1)) : args.length === 1 && name(args[0]) === 'index.js';
}
const isPackage = (args: string[]) => args.length === 2 && args[0] === '-y' && /(?:^|\/)agentmux(?:@[^/]*)?$/.test(args[1]!);

export function claudeSettingsFile(homeDir = homedir()): string {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude');
  return join(base, 'settings.json');
}

async function readSettingsText(file: string): Promise<{ text?: string; settings?: Record<string, any> }> {
  let text: string;
  try { text = await readFile(file, 'utf8'); } catch (error: any) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
  const value = JSON.parse(text.replace(/^﻿/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(file + ' is not a JSON object');
  return { text, settings: value };
}

export async function claudeStatuslineState(homeDir?: string): Promise<{ command?: string; capturing: boolean }> {
  const { settings } = await readSettingsText(claudeSettingsFile(homeDir));
  const command = typeof settings?.statusLine?.command === 'string' ? settings.statusLine.command : undefined;
  return { ...(command ? { command } : {}), capturing: Boolean(command && CAPTURE.test(command)) };
}

/** missing: no statusline is set. installed: the one set feeds AgentMux (its own, or the user's with the
 * pipe). conflict: the user's own, which does not. unknown: settings.json cannot be read. */
export type ClaudeStatuslineStatus = 'missing' | 'installed' | 'conflict' | 'unknown';

/** Read from settings.json on every call and never written: only `installClaudeStatusline` changes it. */
export async function claudeStatuslineStatus(homeDir?: string): Promise<ClaudeStatuslineStatus> {
  try {
    const { settings } = await readSettingsText(claudeSettingsFile(homeDir));
    const line = settings?.statusLine;
    if (line === undefined || line === null) return 'missing';
    return line.type === 'command' && typeof line.command === 'string' && CAPTURE.test(line.command) ? 'installed' : 'conflict';
  } catch { return 'unknown'; }
}

/** Quote for the shell Claude Code runs the statusline with (bash, or cmd on some Windows setups). */
function quote(part: string): string {
  return /[\s"'$`\\&|<>()^]/.test(part) ? '"' + part.replace(/"/g, '\\"') + '"' : part;
}

export function captureCommand(runtime: { command: string; args: string[] }): string {
  return [runtime.command, ...runtime.args, 'usage', 'capture-claude'].map(quote).join(' ');
}

export type StatuslineInstall =
  | { status: 'installed' | 'updated'; file: string; command: string; backup?: string }
  | { status: 'already'; file: string; command: string }
  | { status: 'exists'; file: string; command: string };

/** Where the statusline stands: none, AgentMux's own (current for `runtime` or not), or the user's. */
export async function statuslineSetting(runtime: { command: string; args: string[] }, homeDir?: string):
  Promise<{ file: string; kind: 'none' | 'own' | 'own-outdated' | 'user'; command?: string; capturing: boolean }> {
  const file = claudeSettingsFile(homeDir);
  const { settings } = await readSettingsText(file);
  const line = settings?.statusLine;
  if (line === undefined || line === null) return { file, kind: 'none', capturing: false };
  const command = typeof line?.command === 'string' ? line.command as string : JSON.stringify(line);
  const capturing = CAPTURE.test(command);
  if (line?.type !== 'command' || !isOwn(command)) return { file, kind: 'user', command, capturing };
  return { file, kind: command === captureCommand(runtime) ? 'own' : 'own-outdated', command, capturing };
}

export async function installClaudeStatusline(runtime: { command: string; args: string[] }, homeDir?: string, dryRun = false): Promise<StatuslineInstall> {
  const file = claudeSettingsFile(homeDir);
  const { text, settings = {} } = await readSettingsText(file);
  const command = captureCommand(runtime);
  // Any statusLine the user has, whatever its shape, is theirs. AgentMux's own is pointed at this AgentMux.
  let status: 'installed' | 'updated' = 'installed';
  if (settings.statusLine !== undefined && settings.statusLine !== null) {
    const existing = typeof settings.statusLine?.command === 'string' ? settings.statusLine.command as string : JSON.stringify(settings.statusLine);
    if (existing === command || settings.statusLine?.type !== 'command' || !isOwn(existing)) {
      return { status: CAPTURE.test(existing) ? 'already' : 'exists', file, command: existing };
    }
    status = 'updated';
  }
  if (dryRun) return { status, file, command };
  settings.statusLine = { ...(status === 'updated' ? settings.statusLine : {}), type: 'command', command };
  // A backup (required when the file exists), an atomic replace, and no write over a concurrent edit.
  const backup = await writeSharedConfig(file, JSON.stringify(settings, null, 2) + '\n', text);
  return { status, file, command, ...(backup ? { backup } : {}) };
}

/** Remove the statusline only if it is the one AgentMux set up. */
export async function removeClaudeStatusline(homeDir?: string): Promise<{ removed: boolean; file: string; command?: string }> {
  const file = claudeSettingsFile(homeDir);
  const { text, settings } = await readSettingsText(file);
  const command = typeof settings?.statusLine?.command === 'string' ? settings.statusLine.command as string : undefined;
  if (!settings || !command || !isOwn(command)) return { removed: false, file, ...(command ? { command } : {}) };
  delete settings.statusLine;
  await writeSharedConfig(file, JSON.stringify(settings, null, 2) + '\n', text);
  return { removed: true, file, command };
}

/** The line the AgentMux statusline prints: model, context use and plan windows. */
export function statuslineText(input: any): string {
  const parts: string[] = [];
  const model = input?.model?.display_name ?? input?.model?.id;
  if (typeof model === 'string') parts.push(model);
  const ctx = input?.context_window?.used_percentage;
  if (typeof ctx === 'number') parts.push('ctx ' + Math.round(ctx) + '%');
  const limits = input?.rate_limits ?? {};
  for (const [name, label] of [['five_hour', '5h'], ['seven_day', '7d']] as const) {
    const used = limits?.[name]?.used_percentage;
    if (typeof used === 'number') parts.push(label + ' ' + Math.round(used) + '%');
  }
  return parts.join(' · ') || 'AgentMux';
}
