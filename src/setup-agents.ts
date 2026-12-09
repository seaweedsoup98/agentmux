/** The part of `agentmux setup` that leaves each agent usable: register it (model and a level that
 * model offers), offer the Claude quota feed, the Claude channel and the tray, then report readiness.
 * Changes to the user's own configuration (statusline, autostart) are made only when asked. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { levelsForModel, type CatalogChoice } from './acp/catalog.js';
import { KIND_LABELS, probeAgentCatalog } from './agent-catalog.js';
import { catalogCurrent, refreshAgentCatalog } from './agent-upkeep.js';
import { storeRegistration, currentRegistryPath } from './agents-cli.js';
import { DEFAULT_TRANSPORT, loadRegistry } from './agents.js';
import { claudeStatuslineState, installClaudeStatusline } from './claude-statusline.js';
import { checkReadiness, type AgentReadiness } from './readiness.js';
import { TRAY_EXE, runTrayCommand, trayInstallDir } from './tray-cli.js';
import type { ProviderName } from './types.js';

export interface Prompter { interactive: boolean; ask(question: string, fallback: string): Promise<string>; close(): void }

export function makePrompter(interactive: boolean): Prompter {
  if (!interactive) return { interactive: false, ask: async (_q, fallback) => fallback, close() {} };
  const rl = createInterface({ input, output });
  return {
    interactive: true,
    ask: async (question, fallback) => (await rl.question(question)).trim() || fallback,
    close: () => rl.close(),
  };
}

const yes = (answer: string) => /^y(?:es)?$/i.test(answer.trim());
const no = (answer: string) => /^n(?:o)?$/i.test(answer.trim());

export interface ExtraAction { item: string; status: 'done' | 'planned' | 'kept' | 'skipped' | 'failed'; detail: string }

function choose(list: CatalogChoice[], index: number): string {
  return list.map((c, i) => (i === index ? ' *' : '  ') + String(i + 1).padStart(2) + ') ' + (c.name && c.name !== c.value ? c.name + ' (' + c.value + ')' : c.value)).join('\n');
}

async function pick(p: Prompter, title: string, list: CatalogChoice[], fallback: number): Promise<number> {
  if (!p.interactive) return fallback;
  output.write(title + '\n' + choose(list, fallback) + '\n');
  for (;;) {
    const answer = await p.ask('Number [' + (fallback + 1) + ']: ', String(fallback + 1));
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= list.length) return n - 1;
    output.write('Enter a number from 1 to ' + list.length + '.\n');
  }
}

/** Register every installed agent that is not registered yet; bring older registrations up to date. */
export async function setupAgents(kinds: ProviderName[], p: Prompter, dryRun: boolean): Promise<ExtraAction[]> {
  const path = currentRegistryPath();
  const actions: ExtraAction[] = [];
  for (const kind of kinds) {
    const label = KIND_LABELS[kind];
    const existing = (await loadRegistry(path).catch(() => undefined))?.agents[kind];
    if (existing) {
      if (catalogCurrent(existing) || dryRun) { actions.push({ item: label, status: 'kept', detail: 'already registered' }); continue; }
      try {
        const done = await refreshAgentCatalog(path, kind);
        actions.push({ item: label, status: 'done', detail: 'catalog updated' + (done?.repaired ? '; ' + done.repaired : '') });
      } catch (error) {
        actions.push({ item: label, status: 'failed', detail: 'catalog refresh failed: ' + message(error) });
      }
      continue;
    }
    if (p.interactive && no(await p.ask('Register ' + label + ' as a worker agent? [Y/n] ', 'y'))) {
      actions.push({ item: label, status: 'skipped', detail: 'not registered, so it cannot be spawned; to use it later run agentmux agents register ' + kind + ' --model <name>' });
      continue;
    }
    if (dryRun) { actions.push({ item: label, status: 'planned', detail: 'read its model list (no prompt), choose a default model and level, register' }); continue; }
    const transport = DEFAULT_TRANSPORT[kind];
    let probe;
    try { probe = await probeAgentCatalog(kind, { transport }); } catch (error) {
      actions.push({ item: label, status: 'failed', detail: 'could not read its model list: ' + message(error) });
      continue;
    }
    const catalog = probe.catalog;
    if (!catalog.models.length) { actions.push({ item: label, status: 'failed', detail: 'it reported no models' }); continue; }
    const currentIndex = Math.max(0, catalog.models.findIndex((m) => m.value === catalog.current.model));
    const model = catalog.models[await pick(p, label + ' default model:', catalog.models, currentIndex)].value;
    // Only this model's levels; the probe session's level counts only if this is its model.
    const levels = levelsForModel(catalog, model);
    let level: string | undefined;
    if (levels.length) {
      const choices: CatalogChoice[] = [{ value: '', name: "model's own default" }, ...levels];
      const preset = model === catalog.current.model ? levels.findIndex((l) => l.value === catalog.current.thoughtLevel) + 1 : 0;
      level = choices[await pick(p, label + ' thought level for ' + model + ':', choices, Math.max(0, preset))].value || undefined;
    }
    try {
      await storeRegistration(path, kind, transport, probe, model, level);
      actions.push({ item: label, status: 'done', detail: 'registered with ' + model + (level ? ' / ' + level : '') });
    } catch (error) {
      actions.push({ item: label, status: 'failed', detail: message(error) });
    }
  }
  return actions;
}

/** Whether Claude Code's AgentMux entry already has channel push on. */
export function claudeChannelOn(homeDir: string): boolean {
  try {
    const value = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR ?? homeDir, '.claude.json'), 'utf8').replace(/^﻿/, ''));
    return value?.mcpServers?.agentmux?.env?.AGENTMUX_CLAUDE_CHANNEL === '1';
  } catch { return false; }
}

/** Ask before host setup: the channel changes how Claude Code must be launched. */
export async function askClaudeChannel(p: Prompter, homeDir: string): Promise<boolean | undefined> {
  if (!p.interactive || claudeChannelOn(homeDir)) return undefined;
  output.write('\nClaude Code gets worker results by running `agentmux wait` in the background (no setup needed).\n' +
    'Channel push delivers them as channel events instead, but Claude Code must then always be started with\n' +
    '  claude --dangerously-load-development-channels server:agentmux\n');
  return yes(await p.ask('Use channel push for Claude Code? [y/N] ', 'n'));
}

export async function setupClaudeStatusline(p: Prompter, runtime: { command: string; args: string[] }, homeDir: string,
  want: boolean | undefined, dryRun: boolean, claude: AgentReadiness | undefined): Promise<ExtraAction | undefined> {
  if (!claude?.installed || claude.usage.state === 'unsupported') return undefined;
  // Quota seen in a past worker run counts as tracked; an explicit --claude-statusline still sets the feed.
  if (claude.usage.state === 'tracked' && want !== true) return undefined;
  const state = await claudeStatuslineState(homeDir).catch(() => undefined);
  if (state?.command) {
    return { item: 'Claude quota', status: 'skipped', detail: 'your Claude Code statusline runs its own command; to track Claude quota, also pipe its stdin JSON to `agentmux usage capture-claude --quiet` from that script' };
  }
  let consent = want;
  if (consent === undefined && p.interactive) {
    output.write('\nClaude has no quota API. Claude Code passes plan usage (Pro/Max) to its statusline command, so AgentMux can\n' +
      'track it if the statusline runs AgentMux. This sets "statusLine" in your Claude Code settings.json (a backup is kept);\n' +
      'the status line then shows model, context and plan usage. Undo with `agentmux usage claude-statusline remove`.\n');
    consent = yes(await p.ask('Set the Claude Code statusline? [y/N] ', 'n'));
  }
  if (!consent) return { item: 'Claude quota', status: 'skipped', detail: 'not tracked until a Claude worker runs; set it up later with `agentmux usage claude-statusline install`' };
  try {
    const r = await installClaudeStatusline(runtime, homeDir, dryRun);
    return { item: 'Claude quota', status: dryRun ? 'planned' : 'done', detail: 'statusline set in ' + r.file + ': ' + r.command };
  } catch (error) {
    return { item: 'Claude quota', status: 'failed', detail: message(error) };
  }
}

export async function setupTray(p: Prompter, want: boolean | undefined, autostart: boolean | undefined, dryRun: boolean): Promise<ExtraAction | undefined> {
  if (process.platform !== 'win32') return undefined;
  const installed = existsSync(join(trayInstallDir(), TRAY_EXE));
  let install = want ?? (autostart ? true : installed ? false : undefined);
  if (install === undefined) {
    install = p.interactive ? !no(await p.ask('\nInstall the AgentMux tray (status, warnings and quota in the notification area)? [Y/n]', 'y')) : false;
  }
  if (!install) return installed ? { item: 'Tray', status: 'kept', detail: 'already installed' } : { item: 'Tray', status: 'skipped', detail: 'install later with `agentmux tray install`' };
  let start = autostart;
  if (start === undefined && p.interactive) start = yes(await p.ask('Start the tray with Windows (adds a per-user Run entry)? [y/N] ', 'n'));
  const args = ['install', ...(start ? ['--autostart'] : []), '--start'];
  if (dryRun) return { item: 'Tray', status: 'planned', detail: 'agentmux tray ' + args.join(' ') };
  let text = '';
  try {
    const code = await runTrayCommand(args, { json: false, write: (t) => { text += t; } });
    return { item: 'Tray', status: code === 0 ? 'done' : 'failed', detail: text.trim().split('\n')[0] || 'tray install exited ' + code };
  } catch (error) {
    return { item: 'Tray', status: 'failed', detail: message(error) };
  }
}

export async function setupReadiness(probeUsage = true, homeDir?: string): Promise<AgentReadiness[]> {
  return checkReadiness({ probeUsage, ...(homeDir ? { homeDir } : {}) });
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
