import { wslAgyCommand, wslAgyUsage } from '../agy-wsl.js';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import spawn from 'cross-spawn';
import lockfile from 'proper-lockfile';
import { accountEnvironment, accountProfiles, accountScope, addAccount, nativeDefaultUsageScope, selectAccount, setDefaultAccount, verifyAccountIdentity } from '../accounts.js';
import { parseAgentKind } from '../agent-catalog.js';
import { discoverExecutable } from '../discovery.js';
import { ProviderRegistry, rememberUsage, usageKey } from '../provider-health.js';
import { nativeProcessEnvironment } from '../provider-env.js';
import { StateStore } from '../state.js';
import { currentUsage, readAgyUsage, readCodexUsage, type UsageProbe } from '../usage.js';
import type { AccountProfile } from '../types.js';
import type { CliIo } from './types.js';

const usageInFlight = new Map<string, Promise<UsageProbe>>();

async function refreshOnce(store: StateStore, quotaKey: string, run: () => Promise<UsageProbe>): Promise<UsageProbe> {
  const folder = join(dirname(store.path), 'usage-refresh');
  await mkdir(folder, {recursive:true,mode:0o700});
  const hash = createHash('sha256').update(quotaKey).digest('hex');
  const release = await lockfile.lock(join(folder,hash),{realpath:false,stale:60_000,retries:0}).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ELOCKED') throw error;
    return undefined;
  });
  if (!release) return {note:'Another process is refreshing this account.'};
  try { return await run(); }
  finally { await release(); }
}

function textOrJson(io: CliIo, json: boolean, data: unknown, lines: string[]) {
  io.stdout(json ? JSON.stringify(data, null, 2) + '\n' : lines.join('\n') + '\n');
}

function storeForCli() {
  return new StateStore(process.env.AGENTMUX_STATE_PATH);
}

export async function runAccounts(action: 'list' | 'add' | 'use' | 'status' | 'doctor' | 'login',
  args: string[], json: boolean, io: CliIo, wslDistro?:string): Promise<number> {
  const store = storeForCli();
  const provider = args[0] ? parseAgentKind(args[0]) : undefined;
  if (action === 'add' || action === 'use') {
    if (process.env.AGENTMUX_AGENT_ID) throw new Error('Only the local user can change account settings.');
    if (action === 'add') await addAccount(store, provider!, args[1], args[2], wslDistro);
    else await setDefaultAccount(store, provider!, args[1]);
  }
  if (action === 'login') {
    if (process.env.AGENTMUX_AGENT_ID || !io.isStdinTTY()) throw new Error('Run account login yourself in an interactive terminal.');
    const account = selectAccount(await store.load(), provider!, args[1]);
    if (account.kind !== 'isolated') throw new Error('Use the provider CLI directly to sign in to your native default account.');
    const env = await accountEnvironment(store, account);
    const executable = account.wsl ? 'wsl.exe' : (await discoverExecutable(account.provider, env)).executable;
    if (!executable) throw new Error('Provider executable not found.');
    const previous = account.identityFingerprint && await verifyAccountIdentity(store, account, executable, env);
    if (previous && previous.state === 'verified') {
      io.stdout('Subscription already confirmed for ' + account.provider + '/' + account.id + '.\n');
      return 0;
    }
    if (previous && previous.state === 'drift') throw new Error('This directory is signed in as a different account. Use a new profile or restore the pinned account.');
    const call = account.wsl ? await wslAgyCommand(account.wsl,['login','--no-browser']) :
      {command:executable,args:account.provider === 'codex' ? ['login'] : ['auth','login']};
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(call.command, call.args, {env:nativeProcessEnvironment(call.command, env),stdio:'inherit',windowsHide:true});
      child.once('error',reject);
      child.once('exit', (status) => resolve(status ?? 1));
    });
    if (code) return code;
    const identity = await verifyAccountIdentity(store, account, executable, env);
    if (identity.state === 'drift') throw new Error('The login is not the account already bound to this directory. Its workers stay blocked.');
    if (identity.state !== 'verified') throw new Error('Login finished but the CLI did not confirm the subscription identity.');
    io.stdout('Subscription confirmed for ' + account.provider + '/' + account.id + '.\n');
    return 0;
  }
  const profiles = accountProfiles(await store.load(), provider).filter(a => action !== 'status' || a.id === args[1]);
  if (action === 'status' && !profiles.length) throw new Error('No such account.');
  if (action === 'doctor' || action === 'status') return runAccountUsage(io, {json, refresh: false, profiles});
  textOrJson(io,json,profiles,profiles.map(p=>p.provider+'/'+p.id+(p.isDefault?' (default)':'')+'  '+p.label));
  return 0;
}

export async function runAccountUsage(io: CliIo, options: {
  json: boolean; refresh: boolean; profiles?: ReturnType<typeof accountProfiles>;
}): Promise<number> {
  const store = storeForCli();
  const state = await store.load();
  const health = new ProviderRegistry();
  // Serial by default: one user's request should not burst across provider accounts.
  const rows = [];
  for (const profile of options.profiles ?? accountProfiles(state)) {
    try {
      const account = selectAccount(state,profile.provider,profile.id);
      const env = await accountEnvironment(store, account);
      const scope = accountScope(account, env);
      const probe = account.wsl ? {executable:'wsl.exe',auth:'unknown'} as const
        : await health.inspect(profile.provider, {}, env, scope);
      const executable = probe.executable;
      const identity = executable && probe.auth !== 'required'
        ? profile.kind === 'default' ? await nativeDefaultUsageScope(store, account, executable, env)
          : await verifyAccountIdentity(store, account, executable, env)
        : {state:probe.auth === 'required' ? 'required' as const : 'unknown' as const};
      const verified = identity.state === 'verified';
      const quotaKey = verified ? usageKey(profile.provider, 'scope' in identity ? identity.scope : scope) : undefined;
      const quotaScope = 'scope' in identity ? identity.scope : scope;
      let note = identity.state === 'drift' ? 'Account changed; restore the original login or create a new profile.'
        : identity.state === 'missing' ? 'Install the official Linux Antigravity CLI in the selected WSL distribution.' : undefined;
      if (quotaKey && options.refresh && executable && profile.provider !== 'claude') {
        const key = store.path + '\0' + quotaKey;
        let pending = usageInFlight.get(key);
        if (!pending) {
          const method = profile.provider === 'codex' ? readCodexUsage : readAgyUsage;
          pending = refreshOnce(store,quotaKey,async () => {
            let result = account.wsl ? await wslAgyUsage(account.wsl) : await method(executable, undefined, undefined, env);
            if (result.snapshot) {
              const stillSame = profile.kind === 'isolated'
                ? (await verifyAccountIdentity(store, account, executable, env)).state === 'verified'
                : (await nativeDefaultUsageScope(store, account, executable, env)).scope === quotaScope;
              if (!stillSame) result = {note:'Account changed during the usage query; the observation was discarded.'};
              else await store.updateUsage(usage => rememberUsage(usage, result.snapshot!, quotaScope));
            }
            await store.transaction(s => {
              const checks = s.accountUsageChecks ??= {};
              checks[quotaKey] = {checkedAt:new Date().toISOString(), note:result.note};
              const keys = Object.keys(checks).sort((a,b)=>checks[a].checkedAt.localeCompare(checks[b].checkedAt));
              for (const k of keys.slice(0, Math.max(0,keys.length-32))) delete checks[k];
            });
            return result;
          }).finally(() => usageInFlight.delete(key));
          usageInFlight.set(key,pending);
        }
        note = (await pending).note;
      } else if (quotaKey) note ??= state.accountUsageChecks?.[quotaKey]?.note;
      const usage = quotaKey ? currentUsage((await store.usage())[quotaKey]) : undefined;
      if (!usage && profile.provider === 'claude' && verified) note ??= 'Usage unknown until this account emits a worker or statusline observation.';
      const freshness = usage ? (note || Date.now()-Date.parse(usage.observedAt)>600_000 ? 'stale' : 'observed') : 'unknown';
      rows.push({...profile, auth:identity.state==='verified' ? 'ready' : identity.state==='required' ? 'required' : probe.auth, identity:identity.state, plan:'plan' in identity ? identity.plan : undefined,
        usage:usage && {source:usage.source, observedAt:usage.observedAt, windows:usage.windows}, freshness, note});
    } catch {
      rows.push({...profile, auth:'unknown', identity:'unavailable', freshness:'unknown', usage:undefined,
        note:'The configured profile could not be inspected.'});
    }
  }
  textOrJson(io,options.json,rows,rows.flatMap(r => [
    r.provider+'/'+r.id+(r.isDefault?' (default)':'')+': '+r.auth+' · '+r.freshness+(r.note ? ' · '+r.note : ''),
    ...((r.usage?.windows ?? []).map(w => '  '+w.pool+' '+w.window+': '+(w.usedPercent === undefined ? (w.status ?? 'unknown') : w.usedPercent+'% used')+
      (w.resetsAt ? ' · reset '+w.resetsAt : ''))),
  ]));
  return 0;
}

export async function claudeObservationScope(store: StateStore, env = process.env) {
  // An isolated profile must match the configured directory. Never take an account ID from statusline input.
  if (!env.CLAUDE_CONFIG_DIR) return undefined;
  const state = await store.load();
  for (const entry of Object.values(state.accountProfiles?.claude ?? {}) as AccountProfile[]) {
    const profileEnv = await accountEnvironment(store, entry, env).catch(() => undefined);
    const actual = env.CLAUDE_CONFIG_DIR;
    const configured = profileEnv?.CLAUDE_CONFIG_DIR;
    if (configured && (process.platform === 'win32' ? configured.toLowerCase() === actual.toLowerCase() : configured === actual)) {
      const {executable} = await discoverExecutable('claude', env);
      if (!executable || (await verifyAccountIdentity(store, entry, executable, profileEnv!)).state !== 'verified') return null;
      return accountScope(entry, profileEnv!);
    }
  }
  return undefined;
}
