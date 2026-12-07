/** Claude has no quota API. Claude Code passes its plan rate limits (Pro/Max) to the statusline
 * command on stdin, so a statusline that runs `agentmux usage capture-claude` keeps AgentMux's
 * Claude quota current. AgentMux sets one up only when asked and only when none exists; an
 * existing statusline is left alone (the user adds one pipe to it). */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const CAPTURE = /\busage\s+capture-claude\b/;

export function claudeSettingsFile(homeDir = homedir()): string {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude');
  return join(base, 'settings.json');
}

async function readSettings(file: string): Promise<Record<string, any> | undefined> {
  let text: string;
  try { text = await readFile(file, 'utf8'); } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  const value = JSON.parse(text.replace(/^﻿/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(file + ' is not a JSON object');
  return value;
}

export async function claudeStatuslineState(homeDir?: string): Promise<{ command?: string; capturing: boolean }> {
  const settings = await readSettings(claudeSettingsFile(homeDir));
  const command = typeof settings?.statusLine?.command === 'string' ? settings.statusLine.command : undefined;
  return { ...(command ? { command } : {}), capturing: Boolean(command && CAPTURE.test(command)) };
}

/** Quote for the shell Claude Code runs the statusline with (bash, or cmd on some Windows setups). */
function quote(part: string): string {
  return /[\s"'$`\\&|<>()^]/.test(part) ? '"' + part.replace(/"/g, '\\"') + '"' : part;
}

export function captureCommand(runtime: { command: string; args: string[] }): string {
  return [runtime.command, ...runtime.args, 'usage', 'capture-claude'].map(quote).join(' ');
}

export type StatuslineInstall =
  | { status: 'installed'; file: string; command: string; backup?: string }
  | { status: 'already'; file: string; command: string }
  | { status: 'exists'; file: string; command: string };

export async function installClaudeStatusline(runtime: { command: string; args: string[] }, homeDir?: string, dryRun = false): Promise<StatuslineInstall> {
  const file = claudeSettingsFile(homeDir);
  const settings = (await readSettings(file)) ?? {};
  const existing = typeof settings.statusLine?.command === 'string' ? settings.statusLine.command as string : undefined;
  if (existing && CAPTURE.test(existing)) return { status: 'already', file, command: existing };
  if (existing) return { status: 'exists', file, command: existing };
  const command = captureCommand(runtime);
  if (dryRun) return { status: 'installed', file, command };
  await mkdir(dirname(file), { recursive: true });
  let backup: string | undefined;
  try { backup = file + '.agentmux-backup'; await copyFile(file, backup); } catch { backup = undefined; }
  settings.statusLine = { type: 'command', command };
  await writeFile(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { status: 'installed', file, command, ...(backup ? { backup } : {}) };
}

/** Remove the statusline only if it is the one AgentMux set up. */
export async function removeClaudeStatusline(homeDir?: string): Promise<{ removed: boolean; file: string; command?: string }> {
  const file = claudeSettingsFile(homeDir);
  const settings = await readSettings(file);
  const command = typeof settings?.statusLine?.command === 'string' ? settings.statusLine.command as string : undefined;
  if (!settings || !command || !CAPTURE.test(command) || /\|/.test(command)) return { removed: false, file, ...(command ? { command } : {}) };
  delete settings.statusLine;
  await writeFile(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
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
