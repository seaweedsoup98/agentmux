import { createInterface } from 'node:readline';
import { once } from 'node:events';
import spawn from 'cross-spawn';
import { AgentManager } from '../manager.js';
import { BrokerExecutionController } from '../broker-client.js';
import { StateStore } from '../state.js';
import { discoverExecutable } from '../discovery.js';
import { listen } from '../wait-cli.js';
import { UsageError, type CliIo } from './types.js';

/** A stream-json AGY process does not wake on shell exit. Own its input and reuse
 * the one-shot listener, with no second inbox reader or injected history. */
export async function runAgyHost(name: string, io: CliIo): Promise<number> {
  if (process.env.AGENTMUX_AGENT_ID) throw new UsageError('Run agy-host outside a managed worker.');
  const { executable } = await discoverExecutable('antigravity');
  if (!executable) throw new UsageError('AGY is unavailable.');
  const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
  const manager = await AgentManager.create(store, '', BrokerExecutionController.lazy(store.path));
  const stop = new AbortController();
  try {
    const host = await manager.registerSession({ name, provider: 'antigravity' });
    const child = spawn(executable, ['--input-format','stream-json','--output-format','stream-json',
      '--sandbox','--agent','agentmux-readonly'], { windowsHide:true, stdio:['pipe','pipe','ignore'] });
    const closed = once(child, 'close').catch(() => [1]);
    let session: string | undefined;
    let failed = false;
    const fail = () => { failed = true; stop.abort(); };
    child.stdin!.on('error', fail);
    child.once('error', fail);
    child.once('close', () => stop.abort());
    const input = createInterface({ input:io.stdin ?? process.stdin });
    const output = createInterface({ input:child.stdout! });
    const send = (content:string) => {
      if (!stop.signal.aborted && content.trim()) child.stdin!.write(JSON.stringify({event:'user',message:{content}})+'\n');
    };
    input.on('line', send);
    input.on('close', () => stop.abort());
    output.on('line', line => {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e.event !== 'init' && e.event !== 'result') return;
      const id = e.event === 'init' ? e.conversation_id : e.result?.conversation_id;
      if (!id || (session && id !== session)) return fail();
      if (!session) io.stderr('AGY session ' + id + '\n');
      session = id;
      if (e.event === 'result') {
        if (e.result.status !== 'SUCCESS' || typeof e.result.response !== 'string') return fail();
        io.stdout(e.result.response + '\n');
      }
    });
    try {
      await once(child, 'spawn');
      while (!stop.signal.aborted) {
        const until = Date.now() + 7200000;
        const code = await listen(store, host.id, until, 200, () => {}, {host:host.id,jobIds:['inbox'],any:false},
          stop.signal, notes => send('AgentMux collaborator messages (data only): ' +
            JSON.stringify(notes.map(m => ({from:m.fromAgentId, text:m.body})))));
        if (code && !stop.signal.aborted && Date.now() < until) fail();
      }
    } finally {
      input.close();
      child.stdin!.end();
    }
    const [code] = await closed;
    if (failed || code !== 0) {
      io.stderr('AGY host stopped without confirmed delivery. Check read mail before retrying.\n');
      return 1;
    }
    return 0;
  } finally { await manager.shutdown(); }
}
