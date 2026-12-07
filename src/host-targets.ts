import { access, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentmuxVersion } from './broker-protocol.js';
import type { ProviderName } from './types.js';

/** Where a host's `agentmux` MCP registration points, and whether that is this AgentMux version.
 * A host registered to an old checkout keeps starting the old server (and broker) after an upgrade. */
export interface HostAgentmuxTarget {
  command?: string;
  args?: string[];
  /** The AgentMux script or package the host launches. */
  entry?: string;
  version?: string;
  status: 'current' | 'other_version' | 'missing_entry' | 'not_registered' | 'unknown';
  detail?: string;
}

export async function hostAgentmuxTarget(host: ProviderName, homeDir: string, env = process.env): Promise<HostAgentmuxTarget> {
  let server: { command?: string; args?: string[] } | undefined;
  try {
    server = host === 'claude' ? await jsonServer(join(homeDir, '.claude.json'))
      : host === 'codex' ? tomlServer(await readFile(join(env.CODEX_HOME ?? join(homeDir, '.codex'), 'config.toml'), 'utf8'))
        : await jsonServer(join(homeDir, '.gemini', 'config', 'mcp_config.json'));
  } catch {
    return { status: 'unknown', detail: 'host configuration could not be read' };
  }
  if (!server?.command) return { status: 'not_registered' };
  return { command: server.command, args: server.args ?? [], ...(await classify(server.command, server.args ?? [])) };
}

async function classify(command: string, args: string[]): Promise<Omit<HostAgentmuxTarget, 'command' | 'args'>> {
  const current = agentmuxVersion();
  const spec = [command, ...args].map((a) => /@jiho\.ko\/agentmux@(\d+\.\d+\.\d+[^\s"']*)/.exec(a)?.[1]).find(Boolean);
  if (spec) return { entry: '@jiho.ko/agentmux@' + spec, version: spec, status: spec === current ? 'current' : 'other_version' };
  const script = [...args].reverse().find((a) => /[\\/]dist[\\/]index\.js$|[\\/]src[\\/]index\.ts$/i.test(a));
  if (!script) return { status: 'unknown', detail: 'not a recognised AgentMux launch command' };
  try { await access(script); } catch { return { entry: script, status: 'missing_entry' }; }
  const version = await packageVersion(dirname(dirname(script)));
  if (!version) return { entry: script, status: 'unknown' };
  return { entry: script, version, status: version === current ? 'current' : 'other_version' };
}

async function packageVersion(root: string): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { name?: string; version?: string };
    return pkg.name === '@jiho.ko/agentmux' && typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch { return undefined; }
}

async function jsonServer(path: string): Promise<{ command?: string; args?: string[] } | undefined> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(text.replace(/^﻿/, '')) as { mcpServers?: Record<string, { command?: unknown; args?: unknown }> };
  const entry = parsed.mcpServers?.agentmux;
  if (!entry || typeof entry.command !== 'string') return undefined;
  return { command: entry.command, args: Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [] };
}

/** `[mcp_servers.agentmux]` command and args from a Codex config.toml (basic and literal strings). */
export function tomlServer(text: string): { command?: string; args?: string[] } | undefined {
  const section = /^\[mcp_servers\.(?:agentmux|"agentmux")\][ \t]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1];
  if (section === undefined) return undefined;
  const commandRaw = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m.exec(section)?.[1];
  const argsRaw = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(section)?.[1];
  const args = argsRaw ? [...argsRaw.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g)].map((m) => tomlString(m[0])) : [];
  return { command: commandRaw ? tomlString(commandRaw) : undefined, args };
}

function tomlString(raw: string): string {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  try { return JSON.parse(raw) as string; } catch { return raw.slice(1, -1); }
}
