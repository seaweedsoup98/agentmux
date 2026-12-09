// `agentmux cancel <id>`: stop one running turn from a terminal, as the cancel tool does.
import { EXIT_FAILED, EXIT_OK } from './exit-codes.js';
import type { CommandSpec } from './types.js';

export const CANCEL_COMMAND: CommandSpec = {
  path: ['cancel'],
  summary: 'Stop a running turn; the worker stays',
  description:
    'Stops one job, or the running turn of a worker given by id or name, and waits up to 10 seconds for it to end. ' +
    'The worker stays: its next turn continues the same native session. It never starts a broker.',
  positionals: [{ name: 'id', description: 'Job id, or worker id or name' }],
  options: [{ name: 'json', type: 'boolean', description: 'Output machine-readable JSON' }],
  examples: ['agentmux cancel j_123', 'agentmux cancel reviewer'],
  run: async (ctx) => {
    // Loaded here, so other commands do not pay for them.
    const [{ BrokerExecutionController }, { AgentManager }, { StateStore }, { brief, toolErrorPayload }] = await Promise.all([
      import('../broker-client.js'), import('../manager.js'), import('../state.js'), import('../server.js'),
    ]);
    const json = ctx.options.json === true;
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    // A worker that runs this from its shell keeps a worker's rights.
    const manager = await AgentManager.create(store, process.env.AGENTMUX_AGENT_ID || undefined, BrokerExecutionController.lazy(store.path));
    try {
      const { job, ended } = await manager.cancel(ctx.positionals[0]);
      if (json) ctx.io.stdout(JSON.stringify({ ok: true, ...brief(job), ended }) + '\n');
      else {
        ctx.io.stdout(ended
          ? 'Job ' + job.id + ' of worker ' + job.agentId + ' is ' + job.status + '. Its next turn continues the same session.\n'
          : 'Asked job ' + job.id + ' of worker ' + job.agentId + ' to stop; it was still ending after 10 seconds.\n');
      }
      return EXIT_OK;
    } catch (error) {
      const payload = toolErrorPayload(error);
      if (json) ctx.io.stdout(JSON.stringify({ ok: false, ...payload }) + '\n');
      else ctx.io.stderr(payload.error + '\n' + payload.next + '\n');
      return EXIT_FAILED;
    } finally {
      await manager.shutdown().catch(() => undefined);
    }
  },
};
