/** `agentmux uninstall`: show what will be removed, kept and stopped, ask once, then remove it
 * (src/install/uninstall.ts). Without a terminal to ask in, only --yes removes anything. */
import { createInterface } from 'node:readline';
import { formatUninstallPlan, formatUninstallResult, prepareUninstall, type UninstallOptions } from '../install/uninstall.js';
import { EXIT_FAILED, EXIT_OK } from './exit-codes.js';
import { UsageError, type CliIo } from './types.js';

export interface UninstallArgs { yes: boolean; dryRun: boolean; purge: boolean; force: boolean; json: boolean }

export async function runUninstallHandler(args: UninstallArgs, io: CliIo, options: UninstallOptions = {}): Promise<number> {
  if (args.force && !args.purge) throw new UsageError('--force applies only with --purge');
  // A worker's shell must not take AgentMux away from the user (the broker refuses it as well).
  if (process.env.AGENTMUX_AGENT_ID) {
    io.stderr('A worker cannot uninstall AgentMux; run it yourself in a terminal.\n');
    return EXIT_FAILED;
  }
  const uninstall = await prepareUninstall({ ...options, purge: args.purge, force: args.force });
  const plan = uninstall.plan;
  // JSON output is for scripts: it never asks.
  const canAsk = !args.json && io.isStdinTTY();
  if (args.dryRun || (!args.yes && !canAsk)) {
    io.stdout(args.json ? JSON.stringify({ applied: false, plan }, null, 2) + '\n' : formatUninstallPlan(plan, args.dryRun ? 'dry-run' : 'needs-yes'));
    return args.dryRun ? EXIT_OK : EXIT_FAILED;
  }
  if (!args.yes) {
    io.stdout(formatUninstallPlan(plan, 'ask') + '\n');
    if (!(await confirm(io, 'Uninstall AgentMux as shown? [y/N] '))) {
      io.stdout('Nothing was changed.\n');
      return EXIT_FAILED;
    }
    io.stdout('\n');
  }
  const result = await uninstall.run();
  io.stdout(args.json ? JSON.stringify({ applied: true, plan, result }, null, 2) + '\n' : formatUninstallResult(result));
  return result.ok ? EXIT_OK : EXIT_FAILED;
}

export async function confirm(io: CliIo, question: string): Promise<boolean> {
  io.stdout(question);
  const lines = createInterface({ input: io.stdin ?? process.stdin, terminal: false });
  try {
    const answer = await new Promise<string>((resolve) => {
      lines.once('line', resolve);
      lines.once('close', () => resolve(''));
    });
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    lines.close();
  }
}
