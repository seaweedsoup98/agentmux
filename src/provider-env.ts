import { basename } from 'node:path';

/** AGY's detached Windows updater can create a new visible console for its
 * version probe. Suppress the updater only for AgentMux-launched programs. */
export function nativeProcessEnvironment(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return env;

  const launcher = command.toLowerCase();
  const overridden = Object.entries(env).some(([key, value]) =>
    key.toUpperCase() === 'AGENTMUX_AGY_PATH' && value?.toLowerCase() === launcher);
  if (!overridden && !/^agy(?:\.(?:exe|com|cmd|bat))?$/.test(basename(launcher))) return env;

  const scoped = Object.fromEntries(Object.entries(env).filter(([key]) =>
    key.toUpperCase() !== 'AGY_CLI_DISABLE_AUTO_UPDATE'));
  return { ...scoped, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
}
