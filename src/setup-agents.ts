/** The part of `agentmux setup` that leaves each agent usable: register it (model and a level that
 * model offers), offer the Claude quota feed and the tray, then report readiness. Changes to the
 * user's own configuration (statusline, autostart) are made only when asked. */
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { levelsForModel, type CatalogChoice } from './acp/catalog.js';
import { KIND_LABELS, probeAgentCatalog } from './agent-catalog.js';
import { catalogCurrent, refreshAgentCatalog } from './agent-upkeep.js';
import { storeRegistration, currentRegistryPath } from './agents-cli.js';
import { loadRegistry } from './agents.js';
import { classifyFailure } from './compatibility.js';
import { loginHint, type ProviderHealth } from './doctor.js';
import { statuslineItem, trayItem, type InstallContext, type InstallItem, type ItemChange } from './install/items.js';
import { agentmuxCommand, npxSkipReason } from './install/launch.js';
import { checkReadiness, type AgentReadiness } from './readiness.js';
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

/** An agent that is not signed in is reported on its own; setup goes on with the others. */
function loginNeeded(kind: ProviderName): ExtraAction {
  return { item: KIND_LABELS[kind], status: 'skipped', detail: 'login needed: run ' + loginHint(kind) + ', then ' + agentmuxCommand('agents register ' + kind) };
}

/** Register every installed agent that is not registered yet; bring older registrations up to date. */
export async function setupAgents(kinds: ProviderName[], p: Prompter, dryRun: boolean, providers: ProviderHealth[] = []): Promise<ExtraAction[]> {
  const path = currentRegistryPath();
  const actions: ExtraAction[] = [];
  for (const kind of kinds) {
    const label = KIND_LABELS[kind];
    const existing = (await loadRegistry(path).catch(() => undefined))?.agents[kind];
    if (existing) {
      const chosen = existing.defaults.model ? existing.defaults.model + (existing.defaults.thoughtLevel ? ' / ' + existing.defaults.thoughtLevel : '') : 'no default model';
      if (catalogCurrent(existing) || dryRun) { actions.push({ item: label, status: 'kept', detail: 'already registered (' + chosen + ')' }); continue; }
      try {
        const done = await refreshAgentCatalog(path, kind);
        actions.push({ item: label, status: 'done', detail: 'catalog updated (' + chosen + ')' + (done?.repaired ? '; ' + done.repaired : '') });
      } catch (error) {
        actions.push({ item: label, status: 'failed', detail: 'catalog refresh failed: ' + message(error) });
      }
      continue;
    }
    if (providers.find((h) => h.provider === kind)?.auth === 'required') { actions.push(loginNeeded(kind)); continue; }
    if (p.interactive && no(await p.ask('Register ' + label + ' as a worker agent? [Y/n] ', 'y'))) {
      actions.push({ item: label, status: 'skipped', detail: 'not registered, so it cannot be spawned; to use it later run ' + agentmuxCommand('agents register ' + kind + ' --model <name>') });
      continue;
    }
    if (dryRun) { actions.push({ item: label, status: 'planned', detail: 'read its model list (no prompt), choose a default model and level, register' }); continue; }
    let probe;
    try { probe = await probeAgentCatalog(kind); } catch (error) {
      const code = classifyFailure({ provider: kind, exception: message(error), phase: 'preflight' }).code;
      if (code === 'AUTH_REQUIRED' || code === 'AUTH_EXPIRED') { actions.push(loginNeeded(kind)); continue; }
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
      await storeRegistration(path, kind, probe, model, level);
      actions.push({ item: label, status: 'done', detail: 'registered with ' + model + (level ? ' / ' + level : '') });
    } catch (error) {
      actions.push({ item: label, status: 'failed', detail: message(error) });
    }
  }
  return actions;
}

function extraOf(item: string, change: ItemChange): ExtraAction {
  const status: ExtraAction['status'] = change.status === 'changed' ? 'done' : change.status === 'unchanged' ? 'kept' : change.status;
  return { item, status, detail: change.detail };
}

/** The Claude quota feed: AgentMux's own statusline is kept current; none is set without consent;
 * a statusline the user set is left alone. Only from a global install. */
export async function setupClaudeStatusline(p: Prompter, ctx: InstallContext, want: boolean | undefined,
  claude: AgentReadiness | undefined, record: (item: InstallItem) => Promise<ItemChange>): Promise<ExtraAction | undefined> {
  if (!claude?.installed || claude.usage.state === 'unsupported' || want === false) return undefined;
  const check = await statuslineItem.check(ctx);
  if (check.state === 'installed') return undefined;
  if (ctx.launch.kind === 'npx') return { item: 'Claude quota', status: 'skipped', detail: npxSkipReason('The Claude statusline', ctx.launch) };
  if (check.state === 'outdated') return extraOf('Claude quota', await record(statuslineItem));
  if (/your own statusline/.test(check.detail)) {
    return { item: 'Claude quota', status: 'skipped', detail: 'your Claude Code statusline runs its own command; to track Claude quota, also pipe its stdin JSON to `' + agentmuxCommand('usage capture-claude --quiet', ctx.launch) + '` from that script' };
  }
  // Quota Claude Code reported (its usage query, a worker run) counts as tracked; an explicit
  // --claude-statusline still sets the feed.
  if (claude.usage.state === 'tracked' && want !== true) return undefined;
  let consent: boolean | undefined = want;
  if (consent === undefined && p.interactive) {
    output.write('\nThis Claude Code did not report plan usage to AgentMux; updating Claude Code fixes that. Claude Code also\n' +
      'passes plan usage (Pro/Max) to its statusline command, so AgentMux can track it if the statusline runs AgentMux.\n' +
      'This sets "statusLine" in your Claude Code settings.json (a backup is kept); the status line then shows model,\n' +
      'context and plan usage. Undo with `' + agentmuxCommand('usage claude-statusline remove', ctx.launch) + '`.\n');
    consent = yes(await p.ask('Set the Claude Code statusline? [y/N] ', 'n'));
  }
  if (!consent) return { item: 'Claude quota', status: 'skipped', detail: 'not tracked until a Claude worker runs; set it up later with `' + agentmuxCommand('usage claude-statusline install', ctx.launch) + '`' };
  return extraOf('Claude quota', await record(statuslineItem));
}

/** The Windows tray: an installed one is kept current; a new one is asked for (default yes, and
 * --yes installs it), with autostart asked the same way. Only from a global install. */
export async function setupTray(p: Prompter, ctx: InstallContext, choice: { want?: boolean; autostart?: boolean; yes: boolean },
  onChange: (change: ItemChange) => void): Promise<ExtraAction | undefined> {
  const asked = choice.want !== undefined || choice.autostart !== undefined;
  if (ctx.platform !== 'win32') return asked ? { item: 'Tray', status: 'skipped', detail: 'Windows only: the tray options do nothing on ' + ctx.platform } : undefined;
  if (choice.want === false) return undefined;
  if (ctx.launch.kind === 'npx') return { item: 'Tray', status: 'skipped', detail: npxSkipReason('The tray', ctx.launch) };
  const check = await trayItem.check(ctx);
  const present = check.state !== 'missing';
  if (present && check.state === 'installed' && choice.autostart === undefined) return { item: 'Tray', status: 'kept', detail: check.detail };
  let install = present || choice.want === true || choice.autostart === true;
  if (!install) {
    install = p.interactive ? !no(await p.ask('\nInstall the AgentMux tray (status, warnings and quota in the notification area)? [Y/n] ', 'y')) : choice.yes;
  }
  if (!install) return { item: 'Tray', status: 'skipped', detail: 'install later with `' + agentmuxCommand('tray install', ctx.launch) + '`' };
  let autostart = choice.autostart;
  if (autostart === undefined && !present) autostart = p.interactive ? !no(await p.ask('Start the tray with Windows (adds a per-user Run entry)? [Y/n] ', 'y')) : true;
  const change = await trayItem.apply(ctx, { ...(autostart !== undefined ? { autostart } : {}), start: true })
    .catch((error): ItemChange => ({ status: 'failed', detail: message(error) }));
  onChange(change);
  return extraOf('Tray', change);
}

export async function setupReadiness(probeUsage = true, homeDir?: string): Promise<AgentReadiness[]> {
  return checkReadiness({ probeUsage, ...(homeDir ? { homeDir } : {}) });
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
