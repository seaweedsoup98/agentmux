/** How this AgentMux was launched, and the commands AgentMux prints for the user and registers in
 * hosts. One place decides: a global npm install (or a source checkout) prints `agentmux ...`; a
 * copy that npx unpacked into its cache prints `npx -y "@jiho.ko/agentmux@<version>" ...`, because
 * npx does not put `agentmux` on PATH. */
import { access, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCommand } from '../cli/shell-quote.js';

export const PACKAGE_NAME = '@jiho.ko/agentmux';

export interface Launch {
  /** 'global' also covers a source checkout: both run from a folder that stays. */
  kind: 'global' | 'npx';
  packageName: string;
  version: string;
  /** The folder of this AgentMux package. */
  packageRoot: string;
}

/** The command a host or the tray runs to start AgentMux. 'local' is a global install or a checkout. */
export interface RuntimeSpec {
  command: string;
  args: string[];
  source: 'local' | 'npx';
}

const NPX_CACHE = /[\\/]_npx[\\/]/i;

export function packageRoot(): string { return fileURLToPath(new URL('../../', import.meta.url)); }

export function launchFrom(root: string, pkg: { name?: string; version?: string }): Launch {
  return {
    kind: NPX_CACHE.test(root) ? 'npx' : 'global',
    packageName: pkg.name ?? PACKAGE_NAME,
    version: pkg.version ?? 'unknown',
    packageRoot: root,
  };
}

let detected: Launch | undefined;
let override: Launch | undefined;

export function currentLaunch(): Launch {
  if (override) return override;
  if (!detected) {
    const root = packageRoot();
    let pkg: { name?: string; version?: string } = {};
    try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { /* unknown version */ }
    detected = launchFrom(root, pkg);
  }
  return detected;
}

/** For tests: act as if launched another way (undefined restores detection). */
export function overrideLaunch(launch: Launch | undefined): void { override = launch; }

/** How this copy updates: a global npm install (inside a node_modules folder), npx's cache, or a
 * source checkout (any other folder, `npm link` included), which updates with git. */
export type InstallKind = 'global' | 'npx' | 'source';

export function installKind(launch = currentLaunch()): InstallKind {
  if (launch.kind === 'npx') return 'npx';
  return /[\\/]node_modules[\\/]/i.test(launch.packageRoot) ? 'global' : 'source';
}

/** The published package spec, pinned to this version. */
export function packageSpec(launch = currentLaunch()): string {
  return launch.packageName + '@' + launch.version;
}

/** `agentmux <rest>`, or the npx form when launched through npx. `rest` is pasted as written, so
 * placeholders such as `<name>` stay readable. */
export function agentmuxCommand(rest: string, launch = currentLaunch()): string {
  const prefix = launch.kind === 'npx' ? formatCommand(['npx', '-y', packageSpec(launch)]) : 'agentmux';
  return rest ? prefix + ' ' + rest : prefix;
}

/** The command to install this version globally. */
export function globalInstallCommand(launch = currentLaunch()): string {
  return formatCommand(['npm', 'install', '-g', packageSpec(launch)]);
}

/** The command that removes the global install (any version), for after `agentmux uninstall`. */
export function globalUninstallCommand(launch = currentLaunch()): string {
  return formatCommand(['npm', 'uninstall', '-g', launch.packageName]);
}

/** Why the tray and the Claude statusline are installed only from a global install (they keep
 * running AgentMux later, and npm may clear the npx cache at any time). */
export function npxSkipReason(what: string, launch = currentLaunch()): string {
  return what + ' runs AgentMux long after setup, and npx may delete its cached copy at any time, so it is installed only from a global install: ' +
    globalInstallCommand(launch) + ', then agentmux setup';
}

/** The command hosts register to start AgentMux: this Node and this package's dist/index.js, or,
 * from npx, npx with the pinned package (never a path inside the npx cache). */
export async function resolveRuntimeSpec(launch = currentLaunch()): Promise<RuntimeSpec> {
  const root = launch.packageRoot;
  const entry = join(root, 'dist', 'index.js');
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { name?: string; version?: string };
  if (!packageJson.version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(packageJson.version)) throw new Error('Invalid AgentMux package version');
  const publishedSpec = (packageJson.name ?? PACKAGE_NAME) + '@' + packageJson.version;

  if (launch.kind === 'npx') {
    if (process.platform === 'win32') {
      // Native MCP clients may not launch .cmd shims consistently. Prefer
      // the stable npm JavaScript entry, never an ephemeral npx package path.
      const npmEntry = process.env.npm_execpath;
      const candidates = [
        ...(npmEntry && isAbsolute(npmEntry) ? [join(dirname(npmEntry), 'npx-cli.js')] : []),
        join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'),
      ];
      for (const candidate of candidates) {
        if (NPX_CACHE.test(candidate)) continue;
        try { await access(candidate); return { command: process.execPath, args: [candidate, '-y', publishedSpec], source: 'npx' }; }
        catch { /* try the next native npm installation path */ }
      }
      throw new Error('Cannot resolve a stable Windows npx entry. Install AgentMux globally with ' + formatCommand(['npm', 'install', '-g', publishedSpec]) + ' and run agentmux setup');
    }
    return { command: 'npx', args: ['-y', publishedSpec], source: 'npx' };
  }
  try { await access(entry); return { command: process.execPath, args: [entry], source: 'local' }; }
  catch { throw new Error('Local AgentMux build missing. Run npm run build instead of silently registering a published version.'); }
}
