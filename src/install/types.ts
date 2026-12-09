import type { ProviderName } from '../types.js';
import type { PluginState } from './host-config.js';
import type { Launch, RuntimeSpec } from './launch.js';
import type { WindowsShell } from './windows.js';

/** Where an item stands, checked where it lives (there is no install record). */
export type ItemState = 'installed' | 'outdated' | 'missing' | 'broken' | 'unknown';

export interface ItemCheck {
  state: ItemState;
  detail: string;
  /** The file or folder it lives in. */
  path?: string;
}

export type ChangeStatus = 'changed' | 'unchanged' | 'planned' | 'skipped' | 'failed';

export interface ItemChange {
  status: ChangeStatus;
  detail: string;
  /** Copies of shared config files made before they were changed. */
  backups?: string[];
}

export interface InstallContext {
  homeDir: string;
  /** How this AgentMux runs; decides the printed commands and whether the tray and statusline install. */
  launch: Launch;
  /** The command hosts, the tray and the statusline run to start this AgentMux. */
  runtime: RuntimeSpec;
  platform: NodeJS.Platform;
  windows: WindowsShell;
  dryRun: boolean;
  /** A host's native CLI, when it is installed and runs. */
  executable(host: ProviderName): Promise<string | undefined>;
  /** Whether the native AgentMux plugin is enabled in a host (read once per run). */
  plugin(host: ProviderName): Promise<{ state: PluginState; detail?: string }>;
  /** Forget the plugin states read so far (after a plugin was installed). */
  forgetPlugins(): void;
}

export interface InstallItem {
  id: string;
  label: string;
  host?: ProviderName;
  check(ctx: InstallContext): Promise<ItemCheck>;
  apply(ctx: InstallContext): Promise<ItemChange>;
  remove(ctx: InstallContext): Promise<ItemChange>;
}
