import { createWslAgyProfile, validateWslProfile, wslAgyIdentity } from './agy-wsl.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { profileKey } from './discovery.js';
import { readSubscriptionIdentity } from './usage.js';
import type { StateStore } from './state.js';
import { ToolError } from './tool-error.js';
import { PROVIDERS, type AccountProfile, type AgentmuxState, type ProviderName } from './types.js';

const ACCOUNT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
export const DEFAULT_ACCOUNT = 'default';

function accountId(id: string): string {
  if (!ACCOUNT_ID.test(id) || WINDOWS_DEVICE.test(id)) {
    throw new ToolError('INVALID_INPUT', 'Account IDs must start with a lowercase letter and use only lowercase letters, digits and hyphens.', 'Check agentmux accounts list or accounts help.');
  }
  return id;
}

function defaultProfile(provider: ProviderName): AccountProfile {
  return { id: DEFAULT_ACCOUNT, label: 'Default', provider, kind: 'default' };
}

export function accountProfiles(state: AgentmuxState, provider?: ProviderName) {
  return (provider ? [provider] : PROVIDERS).flatMap(kind => [
    defaultProfile(kind), ...Object.values(state.accountProfiles?.[kind] ?? {}),
  ].map(({ id, provider, label, kind, wsl }) => ({ id, provider, label, kind, ...(wsl ? {wslDistro:wsl.distro} : {}), isDefault: (state.defaultAccounts?.[provider] ?? DEFAULT_ACCOUNT) === id })));
}

export function selectAccount(state: AgentmuxState, provider: ProviderName, explicit?: string): AccountProfile {
  const id = accountId(explicit ?? state.defaultAccounts?.[provider] ?? DEFAULT_ACCOUNT);
  if (id === DEFAULT_ACCOUNT) return defaultProfile(provider);
  const entry = state.accountProfiles?.[provider];
  const profile = entry && Object.hasOwn(entry, id) ? entry[id] : undefined;
  if (!profile || profile.id !== id || profile.provider !== provider || profile.kind !== 'isolated') {
    throw new ToolError('INVALID_INPUT', 'Account "' + id + '" is not configured for ' + provider + '.', 'Check agentmux accounts list or accounts help.');
  }
  return profile;
}

function profileRoot(store: Pick<StateStore, 'path'>, provider: ProviderName, id: string): string {
  return resolve(dirname(store.path), 'accounts', provider, accountId(id));
}

export async function addAccount(store: StateStore, provider: ProviderName, id: string, label?: string, wslDistro?: string): Promise<AccountProfile> {
  id = accountId(id);
  if (id === DEFAULT_ACCOUNT) throw new ToolError('INVALID_INPUT', 'The native default profile already exists.', 'Check agentmux accounts list or accounts help.');
  if (provider === 'antigravity' && !wslDistro) throw new ToolError('INVALID_INPUT', 'Antigravity requires a WSL distribution for isolated login.', 'Pass --wsl-distro Ubuntu (or the name of another WSL distribution).');
  if (provider !== 'antigravity' && wslDistro) throw new ToolError('INVALID_INPUT', 'The WSL backend applies only to Antigravity.', 'Omit --wsl-distro for this provider.');
  const name = label?.trim() || id;
  if (name.length > 64 || /[\p{Cc}@]/u.test(name)) throw new ToolError('INVALID_INPUT', 'Use a short account label, not an email address.', 'Check agentmux accounts list or accounts help.');
  const profile: AccountProfile = { id, label: name, provider, kind: 'isolated' };
  return store.transaction(async state => {
    const profiles = (state.accountProfiles ??= {});
    const entries = (profiles[provider] ??= {});
    if (Object.hasOwn(entries, id)) throw new ToolError('INVALID_INPUT', 'An account with this ID already exists.', 'Check agentmux accounts list or accounts help.');
    const root = profileRoot(store, provider, id);
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    // Never adopt a pre-existing directory; it may have been used by a different account.
    await mkdir(root, { mode: 0o700 });
    if (provider === 'codex') await writeFile(join(root, 'config.toml'), 'cli_auth_credentials_store = "file"\n', {flag:'wx', mode:0o600});
    if (provider === 'antigravity') {
      const wsl = await createWslAgyProfile(wslDistro!).catch(async error => {
        await rmdir(root).catch(() => undefined);
        throw error;
      });
      profile.wsl = wsl;
      // The Windows metadata directory protects bulk purge; the login remains inside WSL.
      await writeFile(join(root,'wsl-profile.json'), JSON.stringify(wsl)+'\n', {flag:'wx',mode:0o600});
    }
    entries[id] = profile;
    return profile;
  });
}

export async function setDefaultAccount(store: StateStore, provider: ProviderName, id: string): Promise<AccountProfile> {
  return store.transaction(state => {
    const account = selectAccount(state, provider, id);
    (state.defaultAccounts ??= {})[provider] = account.id;
    return account;
  });
}

const CREDENTIAL_ENV: Record<ProviderName, ReadonlySet<string>> = {
  codex: new Set(['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'AZURE_OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']),
  claude: new Set(['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']),
  antigravity: new Set(),
};

export async function accountEnvironment(
  store: Pick<StateStore, 'path'>, profile: AccountProfile, base: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  if (profile.kind === 'default') return base;
  if (profile.provider === 'antigravity') {
    if (!profile.wsl) throw new ToolError('INVALID_INPUT', 'This Antigravity profile has no WSL backend.', 'Add a new WSL profile.');
    validateWslProfile(profile.wsl);
    return base;
  }
  const root = profileRoot(store, profile.provider, profile.id);
  const normalized = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  // Fail closed if the directory went away or any component now points elsewhere.
  if (normalized(await realpath(root).catch(() => '')) !== normalized(root)) {
    throw new ToolError('INVALID_INPUT', 'The isolated profile directory is missing or points elsewhere: ' + profile.id, 'Check agentmux accounts list or accounts help.');
  }
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !CREDENTIAL_ENV[profile.provider].has(key.toUpperCase())));
  env[profile.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = root;
  return env;
}

export function accountScope(profile: AccountProfile, env: NodeJS.ProcessEnv): string {
  const native = profileKey(profile.provider, env);
  if (profile.wsl) return profile.id + ':wsl:' + createHash('sha256').update(JSON.stringify(profile.wsl)).digest('hex').slice(0,24);
  return profile.kind === 'default' ? native : profile.id + ':' + native;
}

/** Pin an isolated directory to the first subscription confirmed by its native CLI.
 * No tokens or account identifier leave this function or reach state. */
export async function verifyAccountIdentity(store: StateStore, profile: AccountProfile, executable: string, env: NodeJS.ProcessEnv) {
  if (profile.kind === 'default') return { state: 'native-default' as const };
  const native = profile.wsl ? await wslAgyIdentity(profile.wsl) : await readSubscriptionIdentity(profile.provider, executable, env);
  if (native.state === 'missing') return {state:'missing' as const};
  if (!native.identity) return { state: native.state };
  return store.transaction(state => {
    const entry = selectAccount(state, profile.provider, profile.id);
    const salt = entry.identitySalt ?? randomUUID();
    const hash = createHash('sha256').update(JSON.stringify([salt, entry.provider, native.identity])).digest('hex');
    if (entry.identityFingerprint && hash !== entry.identityFingerprint) return { state: 'drift' as const };
    if (!entry.identityFingerprint) {
      entry.identitySalt = salt;
      entry.identityFingerprint = hash;
    }
    return { state: 'verified' as const, plan: native.plan, fingerprint: hash };
  });
}

export async function nativeDefaultUsageScope(store: StateStore, profile: AccountProfile, executable: string, env: NodeJS.ProcessEnv) {
  const login = await readSubscriptionIdentity(profile.provider, executable, env);
  if (!login.identity) return { state: login.state, plan: login.plan };
  const salt = (await store.load()).accountUsageSalt ?? await store.transaction(state => state.accountUsageSalt ??= randomUUID());
  const fingerprint = createHash('sha256').update(JSON.stringify([salt, profile.provider, login.identity])).digest('hex');
  return { state: 'verified' as const, plan: login.plan, scope: accountScope(profile, env) + ':native:' + fingerprint };
}
