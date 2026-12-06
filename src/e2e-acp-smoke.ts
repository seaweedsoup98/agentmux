// Real-provider native-transport smoke (AGY over ACP, Codex over app-server): isolated AGENTMUX_HOME,
// read-only, two short turns. Consumes a little quota. Usage: tsx src/e2e-acp-smoke.ts <cwd> <model> [antigravity|codex]
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpSessionPool } from './acp/pool.js';
import { CodexAppServerPool, codexAppServerLaunch } from './codex/app-server.js';
import { registryPath, updateRegistry } from './agents.js';
import { discoverExecutable } from './discovery.js';
import { AgentManager } from './manager.js';
import { StateStore } from './state.js';

const cwd = process.argv[2] ?? process.cwd();
const model = process.argv[3] ?? 'neon';
const home = await mkdtemp(join(tmpdir(), 'agentmux-acp-smoke-'));
const statePath = join(home, 'state.json');
const kind = (process.argv[4] ?? 'antigravity') as 'antigravity' | 'codex';
const exe = (await discoverExecutable(kind)).executable;
if (!exe) throw new Error(kind + ' not installed');
const probe = kind === 'codex' ? await CodexAppServerPool.probe(codexAppServerLaunch(cwd, exe))
  : await AcpSessionPool.probe({ command: exe, args: ['acp', '--sandbox'], cwd });
console.log('catalog models:', probe.catalog.models.map((m) => m.value).join(', '));
await updateRegistry(registryPath(statePath), (r) => {
  const now = new Date().toISOString();
  r.agents[kind] = { id: kind, kind, enabled: true, transport: kind === 'codex' ? 'app-server' : 'acp', defaults: {}, catalog: probe.catalog, agentInfo: probe.agentInfo, registeredAt: now, updatedAt: now };
});
const manager = await AgentManager.create(new StateStore(statePath));
manager.attachMcp();
const started = Date.now();
const { agent, job } = await manager.spawn({ provider: kind, prompt: 'Reply with exactly the word pong and nothing else. Do not use tools.', cwd, access: 'read-only', model, effort: 'low', timeoutMs: 180_000 });
console.log('spawned', agent.id, 'model', agent.model, 'effort', agent.effort);
const wait = async (id: string) => { for (;;) { const r = await manager.wait([id], 10_000); if (!r.timedOut) return r.jobs[0]; console.log('  ...', (await manager.result(id)).activity?.label); } };
const first = await wait(job.id);
console.log('turn1', first.status, JSON.stringify(first.response), first.error ?? '', 'session', first.nativeSessionId, Math.round((Date.now() - started) / 1000) + 's');
const stored = await manager.result(job.id);
console.log('  usage', JSON.stringify(stored.contextUsage), 'warnings', JSON.stringify(stored.warnings));
const next = await manager.send(agent.id, 'Now reply with exactly the word pong2 and nothing else.');
const second = await wait(next.id);
console.log('turn2', second.status, JSON.stringify(second.response), second.error ?? '', 'same session', second.nativeSessionId === first.nativeSessionId);
await manager.kill(agent.id).catch(() => undefined);
await manager.shutdown();
process.exit(first.status === 'succeeded' && second.status === 'succeeded' ? 0 : 1);
