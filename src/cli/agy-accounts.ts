import { access } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import spawn from 'cross-spawn';
import { discoverCommand, discoverExecutable } from '../discovery.js';
import { runCommand } from '../command.js';
import { object } from '../compatibility.js';
import { readSubscriptionIdentity } from '../usage.js';
import { parseAgentKind } from '../agent-catalog.js';
import type { CliIo } from './types.js';

interface SavedAccount { id: string; email: string }
type SwitchOps = {
  list(): Promise<SavedAccount[]>;
  identity(): Promise<string | undefined>;
  assertIdle(): Promise<void>;
  switchTo(id: string): Promise<boolean>;
};

const identityKey = (s: string) => s.trim().toLowerCase();
export function savedAgyAccounts(raw: unknown): SavedAccount[] {
  const data = object(raw);
  if (data?.schema_version !== 1 || !Array.isArray(data.accounts)) throw new Error('Unrecognized agy-switch account list.');
  const seen = new Set<string>();
  return data.accounts.flatMap(value => {
    const row = object(value);
    const id = row?.id ?? row?.account_id;
    const email = row?.email;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id) || seen.has(id) ||
        typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return [];
    seen.add(id);
    return [{id,email}];
  });
}

export async function switchNativeAgy(selector: string, ops: SwitchOps) {
  const rows = await ops.list();
  const target = rows.filter(r => r.id === selector || identityKey(r.email) === identityKey(selector));
  if (target.length !== 1) throw new Error('Select one saved account by ID from accounts saved agy.');
  const before = await ops.identity();
  if (!before) throw new Error('Could not verify the current native agy login. Nothing switched.');
  const old = rows.filter(r => identityKey(r.email) === identityKey(before));
  if (old.length !== 1) throw new Error('Save the current native login in accounts enroll agy before switching, so it can be restored.');
  if (old[0].id === target[0].id) return {changed:false, id:target[0].id};
  await ops.assertIdle();
  const ok = await ops.switchTo(target[0].id).catch(() => false);
  const after = await ops.identity().catch(() => undefined);
  if (ok && after && identityKey(after) === identityKey(target[0].email)) return {changed:true,id:target[0].id};
  if (!after || identityKey(after) !== identityKey(before)) await ops.switchTo(old[0].id).catch(() => false);
  const restored = await ops.identity().catch(() => undefined);
  if (restored && identityKey(restored) === identityKey(before)) {
    throw new Error('Could not verify the target login. Verified the original agy login instead.');
  }
  throw new Error('Could not verify or restore the native agy login. Stop and inspect agy login --status before further switches.');
}

async function helperPath() {
  if (process.platform !== 'win32') throw new Error('Native agy account switching is currently supported only on Windows.');
  const override = process.env.AGENTMUX_AGY_SWITCH_PATH;
  if (override) {
    if (!isAbsolute(override)) throw new Error('AGENTMUX_AGY_SWITCH_PATH must point to an absolute executable path.');
    await access(override);
    return override;
  }
  const installed = await discoverCommand('agy-switch');
  if (installed) return installed;
  const portable = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'agy-switch-portable','4.10.20','agy-switch.exe');
  if (portable && await access(portable).then(()=>true,()=>false)) return portable;
  throw new Error('agy-switch not found. Put its Windows console executable on PATH or set AGENTMUX_AGY_SWITCH_PATH.');
}

async function verifyIdle() {
  const r = await runCommand('tasklist.exe',['/FO','CSV','/NH'],{timeoutMs:10_000,maxOutput:1024*1024});
  if (r.exitCode !== 0 || r.timedOut) throw new Error('Could not check Windows processes. Nothing switched.');
  if (/^"(?:agy|antigravity|antigravity-ide|language_server|language_server_windows_x64)\.exe"\s*,/im.test(r.stdout)) {
    throw new Error('Close active Antigravity/agy processes before switching. Nothing switched.');
  }
}

export async function runNativeAgyAccounts(action: 'saved' | 'enroll' | 'switch', args: string[], json: boolean, io: CliIo) {
  if (parseAgentKind(args[0]) !== 'antigravity') throw new Error('Use accounts use for Codex/Claude worker-account selection. Native switch currently supports agy.');
  if (process.env.AGENTMUX_AGENT_ID && action !== 'saved') throw new Error('Only the local user may switch the shared Antigravity login.');
  const executable = await helperPath();
  const list = async () => {
    const r = await runCommand(executable,['accounts','list','--json'],{timeoutMs:10_000,maxOutput:256*1024});
    if (r.exitCode !== 0 || r.timedOut) throw new Error('Could not read saved agy-switch accounts.');
    return savedAgyAccounts(JSON.parse(r.stdout));
  };
  if (action === 'enroll') {
    if (!io.isStdinTTY()) throw new Error('Open this command in PowerShell, then use Add Account to authorize through Google.');
    return new Promise<number>((resolve,reject) => {
      const child=spawn(executable,[],{stdio:'inherit',windowsHide:true});
      child.once('error',reject);
      child.once('exit',status=>resolve(status??1));
    });
  }
  if (action === 'saved') {
    const rows=await list();
    io.stdout(json ? JSON.stringify(rows,null,2)+'\n' :
      rows.length ? rows.map(r=>r.id+'  '+r.email).join('\n')+'\n' : 'No saved accounts. Run agentmux accounts enroll agy.\n');
    return 0;
  }
  const agy=(await discoverExecutable('antigravity')).executable;
  if (!agy) throw new Error('Native Antigravity CLI executable not found.');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !['AGY_CLI_FORCE_FILE_TOKEN_STORAGE','SSH_TTY','SSH_CONNECTION','SSH_CLIENT'].includes(k.toUpperCase())));
  const result=await switchNativeAgy(args[1],{
    list,
    identity:async ()=>(await readSubscriptionIdentity('antigravity',agy,env)).identity,
    assertIdle:verifyIdle,
    switchTo:async id=>{
      const r=await runCommand(executable,['switch',id,'--target','agy','--json'],{timeoutMs:60_000,maxOutput:64*1024});
      return r.exitCode===0&&!r.timedOut;
    },
  });
  io.stdout(json ? JSON.stringify(result)+'\n' : result.changed ? 'Native Antigravity login switched and verified.\n' : 'Already signed in to that account.\n');
  return 0;
}
