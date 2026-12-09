/** `agentmux status`: this AgentMux, its broker, hosts to restart, git, and every install item.
 * Reads files and asks a running broker; starts nothing and runs no host `mcp` command (J8). */
import { inspectionContext, formatStatus, statusReport } from '../install/report.js';
import { StateStore } from '../state.js';
import { EXIT_FAILED, EXIT_OK } from './exit-codes.js';
import type { CliIo } from './types.js';

export async function runStatusHandler(args: { json: boolean }, io: CliIo): Promise<number> {
  const ctx = await inspectionContext();
  const report = await statusReport(ctx, new StateStore(process.env.AGENTMUX_STATE_PATH).path);
  io.stdout(args.json ? JSON.stringify(report, null, 2) + '\n' : formatStatus(report, ctx.launch));
  return report.items.some((item) => item.check === 'problem') ? EXIT_FAILED : EXIT_OK;
}
