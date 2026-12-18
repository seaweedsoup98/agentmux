/** What the tray asks the user to do. Only something that needs the user becomes an alert, and each
 * says what to do; a change AgentMux made on its own (a cleared default) stays with its agent as a
 * notice. The tray draws these as given, so the rules live here, not in the tray. */
import { isAbsolute } from 'node:path';
import { KIND_LABELS } from './agent-catalog.js';
import type { AgentUpdateStatus } from './agent-updates.js';
import type { UpdateStatus } from './install/update.js';
import type { ProviderName } from './types.js';

/** action: the user should do something; error: something failed; update: a newer version is out.
 * Only action and error change the tray icon. */
export type AlertLevel = 'action' | 'error' | 'update';

/** agentmux: run AgentMux with args in a console window. command: run args (a native command) in a
 * console window. agents: open the agent's settings. details: show the detail text. */
export interface AlertAction { label: string; kind: 'agentmux' | 'command' | 'agents' | 'details'; args?: string[] }

export interface TrayAlert {
  /** Stable while the situation lasts: the tray notifies once per id. */
  id: string;
  level: AlertLevel;
  agent: ProviderName | null;
  title: string;
  detail: string | null;
  action: AlertAction | null;
  /** An update the user dismissed: the tray neither lists nor announces it, but still offers the update. */
  dismissed?: true;
}

/** What the user dismissed in the tray (`agentmux tray dismiss`). Failures are dismissed up to the time
 * the newest one shown failed, so only a later one makes a new alert; an update by its id, so a newer
 * version is announced again. Whatever still needs doing (sign-in, a missing CLI) cannot be dismissed. */
export interface TraySeen { failuresThrough?: string; updates?: string[] }

export interface AlertProvider {
  provider: ProviderName;
  installed: boolean;
  /** missing or broken (installed but fails to start), when not installed. */
  installation?: 'installed' | 'missing' | 'broken' | null;
  error?: string | null;
  loginRequired: boolean;
  installHint: string | null;
  executable?: string | null;
  warnings: string[];
}

export interface AlertFailure {
  id: string;
  agentName: string | null;
  provider: string | null;
  status: string;
  /** When it failed. */
  finishedAt: string;
  error: string | null;
  failureCode: string | null;
  action: string | null;
}

export interface AlertInput {
  /** The agents in use: registered and enabled ones, or every installed one without a registry. */
  inUse: ProviderName[];
  providers: AlertProvider[];
  agentUpdates: AgentUpdateStatus[];
  agentmuxUpdate: UpdateStatus;
  failures: AlertFailure[];
  /** A host (Codex, Claude Code, AGY) that launches another AgentMux than this one. */
  hostProblems: { host: ProviderName; text: string }[];
  /** AgentMux's own problems: the registry cannot be read, the broker did not answer. */
  problems: { id: string; title: string; detail: string }[];
  seen?: TraySeen;
}

/** The native sign-in, run in a console window. AGY signs in when it runs interactively. Only the
 * discovered absolute executable is run: a bare name would be looked up where the tray runs. */
function loginAction(kind: ProviderName, executable: string | null | undefined): AlertAction {
  if (!executable || !isAbsolute(executable)) return { label: 'Open Agents', kind: 'agents' };
  const args = kind === 'codex' ? [executable, 'login'] : kind === 'claude' ? [executable, 'auth', 'login'] : [executable];
  return { label: 'Sign in', kind: 'command', args };
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : line.slice(0, max - 1).trimEnd() + '…';
}

export function buildAlerts(input: AlertInput): TrayAlert[] {
  const alerts: TrayAlert[] = [];
  const inUse = new Set(input.inUse);

  for (const problem of input.problems) {
    alerts.push({ id: problem.id, level: 'error', agent: null, title: problem.title, detail: problem.detail, action: { label: 'Details', kind: 'details' } });
  }

  for (const p of input.providers) {
    if (!inUse.has(p.provider)) continue;
    const label = KIND_LABELS[p.provider];
    if (!p.installed && p.installation === 'broken') {
      alerts.push({
        id: 'broken:' + p.provider, level: 'action', agent: p.provider, title: label + ' fails to start',
        detail: (p.error ? p.error + '. ' : '') + 'Reinstall or update it, or turn ' + label + ' off in Agents.',
        action: { label: 'Open Agents', kind: 'agents' },
      });
      continue;
    }
    if (!p.installed) {
      alerts.push({
        id: 'not-installed:' + p.provider, level: 'action', agent: p.provider, title: label + ' is not installed',
        detail: (p.installHint ? 'Install it: ' + p.installHint + '. ' : '') + 'Or turn ' + label + ' off in Agents.',
        action: { label: 'Open Agents', kind: 'agents' },
      });
      continue;
    }
    if (p.loginRequired) {
      alerts.push({
        id: 'login:' + p.provider, level: 'action', agent: p.provider, title: label + ' needs sign-in',
        detail: 'Workers cannot run until you sign in to ' + label + '. Sign in opens its own sign-in in a console window.',
        action: loginAction(p.provider, p.executable),
      });
    }
    p.warnings.forEach((warning, index) => {
      alerts.push({
        id: 'warning:' + p.provider + ':' + index + ':' + clip(warning, 40), level: 'action', agent: p.provider,
        title: label + ': ' + clip(warning, 80), detail: warning, action: { label: 'Details', kind: 'details' },
      });
    });
  }

  for (const problem of input.hostProblems) {
    const label = KIND_LABELS[problem.host];
    alerts.push({
      id: 'host:' + problem.host, level: 'action', agent: problem.host, title: label + ' runs another AgentMux',
      detail: problem.text, action: { label: 'Run setup', kind: 'agentmux', args: ['setup'] },
    });
  }

  // Only failures after the ones the user dismissed: those are not announced again. An unreadable
  // time dismisses nothing.
  const seenThrough = Date.parse(input.seen?.failuresThrough ?? '');
  const failures = input.failures.filter((f) => !(Date.parse(f.finishedAt) <= seenThrough));
  if (failures.length) {
    const n = failures.length, more = n < input.failures.length;
    const lines = failures.map((f) => {
      const who = f.agentName ?? (f.provider && f.provider in KIND_LABELS ? KIND_LABELS[f.provider as ProviderName] : 'agent');
      return who + ' (' + f.id + ') ' + f.status + ': ' + (f.error ?? f.failureCode ?? 'no detail') + (f.action ? '\n  What to do: ' + f.action : '');
    });
    const failed = n + (more ? ' more ' : ' ') + (n === 1 ? 'job' : 'jobs') + ' failed';
    alerts.push({
      // The newest failure names the alert: a new one makes it new again.
      id: 'failures:' + failures[0]!.id, level: 'error', agent: null,
      title: more ? failed : failed + ' in the last 24 hours',
      detail: lines.join('\n\n'), action: { label: 'Details', kind: 'details' },
    });
  }

  for (const u of input.agentUpdates) {
    if (!inUse.has(u.provider) || !u.available || !u.latest) continue;
    const label = KIND_LABELS[u.provider];
    alerts.push({
      id: 'agent-update:' + u.provider + ':' + u.latest, level: 'update', agent: u.provider,
      title: label + ' ' + u.latest + ' is available',
      detail: 'Installed: ' + u.current + '. Update runs ' + label + '\'s own update command, then reads its model list again.',
      action: { label: 'Update', kind: 'agentmux', args: ['agents', 'update', u.provider] },
    });
  }

  if (input.agentmuxUpdate.available && input.agentmuxUpdate.latest) {
    alerts.push({
      id: 'agentmux-update:' + input.agentmuxUpdate.latest, level: 'update', agent: null,
      title: 'AgentMux ' + input.agentmuxUpdate.latest + ' is available',
      detail: 'Installed: ' + input.agentmuxUpdate.current + '.', action: { label: 'Update', kind: 'agentmux', args: ['update'] },
    });
  }

  for (const alert of alerts) if (alert.level === 'update' && input.seen?.updates?.includes(alert.id)) alert.dismissed = true;
  return alerts;
}
