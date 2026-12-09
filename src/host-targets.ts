import { access, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentmuxVersion } from './broker-protocol.js';
import { readMcpEntry } from './install/host-config.js';
import type { ProviderName } from './types.js';

export { tomlServer } from './install/codex-config.js';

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

export async function hostAgentmuxTarget(host: ProviderName, homeDir: string): Promise<HostAgentmuxTarget> {
  const read = await readMcpEntry(host, homeDir);
  if (read.error) return { status: 'unknown', detail: 'host configuration could not be read' };
  const server = read.entry;
  if (!server?.command) return { status: 'not_registered' };
  return { command: server.command, args: server.args, ...(await classifyLaunch(server.command, server.args)) };
}

/** Which AgentMux a launch command starts: a pinned npm package, or a checkout's or install's script. */
export async function classifyLaunch(command: string, args: string[]): Promise<Omit<HostAgentmuxTarget, 'command' | 'args'>> {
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
