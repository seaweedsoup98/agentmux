import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { profileKey } from './discovery.js';
import { selectedAgyEnvironment } from './agy-login.js';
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
    defaultProfile(kind), ...(kind==='antigravity' ? [] : Object.values(state.accountProfiles?.[kind] ?? {})),
  ].map(({ id, provider, label, kind }) => ({ id, provider, label, kind, isDefault: (state.defaultAccounts?.[provider] ?? DEFAULT_ACCOUNT) === id })));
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

export async function addAccount(store: StateStore, provider: ProviderName, id: string, label?: string): Promise<AccountProfile> {
  id = accountId(id);
  if (id === DEFAULT_ACCOUNT) throw new ToolError('INVALID_INPUT', 'The native default profile already exists.', 'Check agentmux accounts list or accounts help.');
  if (provider === 'antigravity') throw new ToolError('INVALID_INPUT', 'Isolated Antigravity login is not enabled until native profile isolation is verified.', 'Check agentmux accounts list or accounts help.');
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
  if (profile.kind === 'default') return profile.provider === 'antigravity' ? selectedAgyEnvironment(base) : base;
  if (profile.provider === 'antigravity') throw new ToolError('INVALID_INPUT', 'Isolated Antigravity login is not enabled.', 'Check agentmux accounts list or accounts help.');
  const root = profileRoot(store, profile.provider, profile.id);
  const normalized = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  // Fail closed if the directory went away or any component now points elsewhere.
  if (normalized(await realpath(root).catch(() => '')) !== normalized(root)) {
    throw new ToolError('INVALID_INPUT', 'The isolated profile directory is missing or points elsewhere: ' + profile.id, 'Check agentmux accounts list or accounts help.');
  }
  const env = credentialFreeEnvironment(profile.provider, base);
  env[profile.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = root;
  return env;
}

/** The environment without anything that would choose the provider's login or endpoint. */
export function credentialFreeEnvironment(provider: ProviderName, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !CREDENTIAL_ENV[provider].has(key.toUpperCase())));
}

export function accountScope(profile: AccountProfile, env: NodeJS.ProcessEnv): string {
  const native = profileKey(profile.provider, env);
  return profile.kind === 'default' ? native : profile.id + ':' + native;
}

/** Pin an isolated directory to the first subscription confirmed by its native CLI.
 * No tokens or account identifier leave this function or reach state. */
export async function verifyAccountIdentity(store: StateStore, profile: AccountProfile, executable: string, env: NodeJS.ProcessEnv) {
  if (profile.kind === 'default') return { state: 'native-default' as const };
  const native = await readSubscriptionIdentity(profile.provider, executable, env);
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

/** `loginEnv`: where the login is read, when it is not the profile's own folder (an AgentMux
 * Claude login). Its usage is still kept by account, so one account has one scope. */
export async function nativeDefaultUsageScope(store: StateStore, profile: AccountProfile, executable: string, env: NodeJS.ProcessEnv, loginEnv = env) {
  const login = await readSubscriptionIdentity(profile.provider, executable, loginEnv);
  if (!login.identity) return { state: login.state, plan: login.plan };
  const salt = (await store.load()).accountUsageSalt ?? await store.transaction(state => state.accountUsageSalt ??= randomUUID());
  return { state: 'verified' as const, plan: login.plan, identity: login.identity, loginExpiresAt: login.loginExpiresAt, apiKey: login.apiKey,
    scope: nativeLoginScope(salt, profile, env, login.identity, login.organization) };
}

/** Where the usage of one native login is kept: a salted fingerprint, so no account identifier is
 * stored. A saved login that is not signed in now keeps the scope it had while it was. */
export function nativeLoginScope(salt: string, profile: AccountProfile, env: NodeJS.ProcessEnv, identity: string, organization?: string): string {
  // One Claude email can belong to several organizations, each with its own limits.
  const account = [identity, ...(profile.provider === 'claude' ? [organization?.toLowerCase() ?? null] : [])];
  const fingerprint = createHash('sha256').update(JSON.stringify([salt, profile.provider, ...account])).digest('hex');
  return accountScope(profile, env) + ':native:' + fingerprint;
}
