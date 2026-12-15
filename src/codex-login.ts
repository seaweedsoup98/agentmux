import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import {
  OAuthError, PLAN_SCOPE, REAL_ISSUER, listPlanModels, oauthEndpoints, refreshTokens, validateIdToken,
  type Authorized, type Fetch, type OAuthEndpoints, type PlanModel, type TokenResponse,
} from './codex-oauth.js';
import { dpapiProtector, type SecretProtector } from './dpapi.js';
import { agentmuxHome } from './state.js';

/** Codex accounts added through Sign in with ChatGPT. The Codex Desktop/CLI login stays the
 * `default` account and is never read or written here. Every account shares the user's CODEX_HOME:
 * the same sessions, settings and thread IDs. Credentials are one DPAPI blob per registration. */

export const DEFAULT_LOGIN = 'default';
export const LOGIN_ID = /^[a-z][a-z0-9-]{0,31}$/;
const ENTROPY = 'agentmux/codex-plan-credential/v1';

export interface PlanCredential {
  issuer: string;
  subject: string;
  email?: string;
  client_id: string;
  ext_agent_host_id: string;
  id_token: string;
  access_token?: string;
  refresh_token?: string;
  token_type: string;
  /** Millisecond epochs. */
  expires_at?: number;
  earliest_refresh_at?: number;
  scopes: string[];
  saved_at: string;
  /** Set when the refresh token is unusable: only a new browser sign-in restores the account. */
  reauth?: boolean;
}

interface Envelope { version: 1; id: string; createdAt: string; protected: string }

export type CodexLoginErrorKind = 'reauth' | 'temporary' | 'identity' | 'storage' | 'missing' | 'permission';

export class CodexLoginError extends Error {
  constructor(message: string, readonly kind: CodexLoginErrorKind) { super(message); }
}

export interface FreshAccess { accessToken: string; expiresAt: number; generation: string }

export interface CodexLoginStoreOptions {
  dir?: string;
  protector?: SecretProtector;
  endpoints?: OAuthEndpoints;
  fetch?: Fetch;
  now?: () => number;
}

/** Credentials of the real sign-in service and of a test issuer (AGENTMUX_CODEX_OAUTH_TEST_ISSUER)
 * never share a directory: a test run cannot see, refresh or revoke a real account, and a test
 * credential can never be picked up by a real turn. Each test issuer gets its own directory. */
export function codexLoginDir(endpoints: OAuthEndpoints = oauthEndpoints()): string {
  if (endpoints.issuer === REAL_ISSUER) return join(agentmuxHome(), 'codex-logins');
  return join(agentmuxHome(), 'codex-logins-test', createHash('sha256').update(endpoints.issuer).digest('hex').slice(0, 16));
}

async function atomicWrite(path: string, data: string) {
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT';

export class CodexLoginStore {
  readonly dir: string;
  readonly endpoints: OAuthEndpoints;
  private readonly protector: SecretProtector;
  private readonly fetchImpl?: Fetch;
  private readonly now: () => number;

  constructor(options: CodexLoginStoreOptions = {}) {
    this.endpoints = options.endpoints ?? oauthEndpoints();
    this.dir = options.dir ?? codexLoginDir(this.endpoints);
    this.protector = options.protector ?? dpapiProtector(ENTROPY);
    this.fetchImpl = options.fetch;
    this.now = options.now ?? Date.now;
  }

  private file(id: string) {
    if (!LOGIN_ID.test(id) || id === DEFAULT_LOGIN) throw new CodexLoginError('Invalid Codex account ID: ' + id, 'missing');
    return join(this.dir, id + '.json');
  }

  /** A stable, opaque identifier for this host, chosen once before its first sign-in. Not a credential. */
  async hostId(): Promise<string> {
    const path = join(this.dir, 'host-id');
    const existing = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => { if (missing(e)) return undefined; throw e; });
    if (existing !== undefined) {
      if (!/^urn:uuid:[0-9a-f-]{36}$/.test(existing)) throw new CodexLoginError('The saved AgentMux host ID is invalid.', 'storage');
      return existing;
    }
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const value = 'urn:uuid:' + randomUUID();
    try { await writeFile(path, value, { flag: 'wx', mode: 0o600 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return this.hostId(); throw e; }
    return value;
  }

  async ids(): Promise<string[]> {
    const names = await readdir(this.dir).catch((e: NodeJS.ErrnoException) => { if (missing(e)) return [] as string[]; throw e; });
    return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((id) => LOGIN_ID.test(id) && id !== DEFAULT_LOGIN).sort();
  }

  private async envelope(id: string): Promise<Envelope> {
    const raw = await readFile(this.file(id), 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (missing(e)) throw new CodexLoginError('No saved Codex account named ' + id + '. Check agentmux accounts saved codex.', 'missing');
      throw e;
    });
    let env: any;
    try { env = JSON.parse(raw); } catch { /* checked below */ }
    if (env?.version !== 1 || env.id !== id || typeof env.protected !== 'string') throw new CodexLoginError('The saved Codex account ' + id + ' is unreadable.', 'storage');
    return env;
  }

  private decode(id: string, plain: Buffer): PlanCredential {
    let c: any;
    try { c = JSON.parse(plain.toString('utf8')); } catch { /* checked below */ }
    if (!c || typeof c.subject !== 'string' || typeof c.client_id !== 'string' || typeof c.id_token !== 'string' || !Array.isArray(c.scopes)) {
      throw new CodexLoginError('The saved Codex account ' + id + ' is unreadable.', 'storage');
    }
    this.checkIssuer(id, c);
    return c;
  }

  /** A credential is used, refreshed, revoked or reported only with the issuer it was issued by. */
  private checkIssuer(id: string, credential: { issuer?: unknown }): void {
    if (credential.issuer !== this.endpoints.issuer) {
      throw new CodexLoginError('The saved Codex account ' + id + ' belongs to another sign-in service and is not used here.', 'identity');
    }
  }

  async read(id: string): Promise<PlanCredential> {
    const env = await this.envelope(id);
    const [plain] = await this.protector.unprotect([Buffer.from(env.protected, 'base64')]).catch((e: Error) => { throw new CodexLoginError(e.message, 'storage'); });
    return this.decode(id, plain);
  }

  /** All saved accounts in one decryption call. Unreadable ones come back as errors. */
  async readAll(): Promise<{ id: string; credential?: PlanCredential; error?: string }[]> {
    const ids = await this.ids();
    const envelopes = await Promise.all(ids.map((id) => this.envelope(id).then((e) => ({ id, e }), (error: Error) => ({ id, error: error.message }))));
    const readable = envelopes.filter((x): x is { id: string; e: Envelope } => 'e' in x);
    const plains = await this.protector.unprotect(readable.map((x) => Buffer.from(x.e.protected, 'base64'))).catch(() => undefined);
    return envelopes.map((x) => {
      if (!('e' in x)) return { id: x.id, error: x.error };
      if (!plains) return { id: x.id, error: 'The saved credential could not be decrypted for this Windows user.' };
      try { return { id: x.id, credential: this.decode(x.id, plains[readable.findIndex((r) => r.id === x.id)]) }; }
      catch (e) { return { id: x.id, error: (e as Error).message }; }
    });
  }

  /** Encrypt first, then replace atomically: a failure leaves the previous record intact. */
  async write(id: string, credential: PlanCredential, options: { create?: boolean } = {}): Promise<void> {
    const path = this.file(id);
    this.checkIssuer(id, credential);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    let blob: Buffer;
    try { [blob] = await this.protector.protect([Buffer.from(JSON.stringify(credential), 'utf8')]); }
    catch (e) { throw new CodexLoginError((e as Error).message, 'storage'); }
    const createdAt = options.create ? new Date(this.now()).toISOString() : (await this.envelope(id)).createdAt;
    const envelope: Envelope = { version: 1, id, createdAt, protected: blob.toString('base64') };
    try {
      if (options.create) await writeFile(path, JSON.stringify(envelope) + '\n', { flag: 'wx', mode: 0o600 });
      else await atomicWrite(path, JSON.stringify(envelope) + '\n');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new CodexLoginError('A saved Codex account named ' + id + ' already exists.', 'storage');
      throw new CodexLoginError('Could not save the Codex credential (' + ((e as NodeJS.ErrnoException).code ?? 'write failed') + ').', 'storage');
    }
  }

  async remove(id: string, email: string): Promise<void> {
    await this.withLock(id, async () => {
      if (!email || (await this.read(id)).email !== email) throw new Error('Login changed. Refresh the account list.');
      await rm(this.file(id));
    });
  }

  /** Serializes refreshes and replacements of one registration across AgentMux processes. */
  async withLock<T>(id: string, run: () => Promise<T>): Promise<T> {
    const path = this.file(id);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(path, { realpath: false, stale: 60_000, retries: { retries: 40, minTimeout: 100, maxTimeout: 1000 } })
      .catch(() => { throw new CodexLoginError('Another AgentMux process is updating Codex account ' + id + '. Try again shortly.', 'temporary'); });
    try { return await run(); }
    finally { await release().catch(() => undefined); }
  }

  /** The credential an authorized sign-in produces. Requires ChatGPT plan permission. */
  credentialFrom(auth: Authorized, hostId: string): PlanCredential {
    if (!auth.scopes.includes(PLAN_SCOPE)) {
      throw new CodexLoginError('ChatGPT plan usage was not granted for this sign-in. Nothing was saved.', 'permission');
    }
    return this.withTokens({
      issuer: this.endpoints.issuer, subject: auth.claims.sub,
      ...(typeof auth.claims.email === 'string' ? { email: auth.claims.email.toLowerCase() } : {}),
      client_id: auth.clientId, ext_agent_host_id: hostId, id_token: auth.idToken,
      token_type: auth.tokens.token_type, scopes: auth.scopes, saved_at: '',
    }, auth.tokens);
  }

  private withTokens(base: PlanCredential, tokens: TokenResponse): PlanCredential {
    const now = this.now();
    const next: PlanCredential = {
      ...base,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? base.refresh_token,
      token_type: tokens.token_type,
      expires_at: now + (tokens.expires_in ?? 3600) * 1000,
      scopes: tokens.scope ? tokens.scope.split(/\s+/).filter(Boolean).sort() : base.scopes,
      saved_at: new Date(now).toISOString(),
    };
    if (tokens.id_token) next.id_token = tokens.id_token;
    if (tokens.earliest_refresh_at) next.earliest_refresh_at = tokens.earliest_refresh_at; else delete next.earliest_refresh_at;
    delete next.reauth;
    return next;
  }

  /** An access token valid for at least `minValidMs`, refreshed under the registration's lock
   * when needed. Another process may have refreshed already, so the record is re-read inside. */
  async freshAccess(id: string, minValidMs: number): Promise<FreshAccess> {
    return this.withLock(id, async () => {
      const current = await this.read(id);
      const now = this.now();
      const usable = (c: PlanCredential, needed: number) => c.access_token && c.expires_at && c.expires_at - now >= needed;
      const result = (c: PlanCredential): FreshAccess => ({ accessToken: c.access_token!, expiresAt: c.expires_at!, generation: c.saved_at });
      if (current.reauth || !current.refresh_token) {
        throw new CodexLoginError('Codex account ' + id + ' must sign in again: agentmux accounts enroll codex ' + id, 'reauth');
      }
      if (!current.scopes.includes(PLAN_SCOPE)) throw new CodexLoginError('Codex account ' + id + ' no longer has ChatGPT plan permission. Sign in again: agentmux accounts enroll codex ' + id, 'permission');
      if (usable(current, minValidMs)) return result(current);
      // Not yet renewable: keep the current token while it still covers a short turn.
      if (current.earliest_refresh_at && now < current.earliest_refresh_at && usable(current, 5 * 60_000)) return result(current);
      let tokens: TokenResponse;
      try {
        tokens = await refreshTokens({ endpoints: this.endpoints, clientId: current.client_id, refreshToken: current.refresh_token, fetch: this.fetchImpl });
      } catch (error) {
        if (error instanceof OAuthError && (error.kind === 'reauth' || error.kind === 'client')) {
          // Clear the unusable tokens, keep the registration and hints for the next sign-in.
          await this.write(id, { ...current, access_token: undefined, refresh_token: undefined, expires_at: undefined, reauth: true }).catch(() => undefined);
          throw new CodexLoginError('Codex account ' + id + ' could not renew its sign-in (' + (error.code ?? error.kind) + '). Sign in again: agentmux accounts enroll codex ' + id, 'reauth');
        }
        if (usable(current, 5 * 60_000)) return result(current);
        throw new CodexLoginError('Could not renew Codex account ' + id + ': ' + (error as Error).message + ' The saved sign-in was kept.', 'temporary');
      }
      if (tokens.id_token) {
        let sub: string | undefined;
        try { sub = (await validateIdToken(tokens.id_token, { endpoints: this.endpoints, clientId: current.client_id, fetch: this.fetchImpl })).sub; }
        catch { sub = undefined; }
        if (sub !== current.subject) {
          // The old refresh token was rotated away; never store tokens for another identity.
          await this.write(id, { ...current, access_token: undefined, refresh_token: undefined, expires_at: undefined, reauth: true }).catch(() => undefined);
          throw new CodexLoginError('The renewed sign-in for Codex account ' + id + ' did not match its saved identity. Nothing was used. Sign in again: agentmux accounts enroll codex ' + id, 'identity');
        }
      }
      const next = this.withTokens(current, tokens);
      if (!next.scopes.includes(PLAN_SCOPE)) {
        await this.write(id, { ...current, access_token: undefined, refresh_token: undefined, expires_at: undefined, reauth: true }).catch(() => undefined);
        throw new CodexLoginError('Codex account ' + id + ' no longer has ChatGPT plan permission. Sign in again: agentmux accounts enroll codex ' + id, 'permission');
      }
      try { await this.write(id, next); }
      catch (error) {
        throw new CodexLoginError('Renewed Codex account ' + id + ' but could not save it (' + (error as Error).message + '). Sign in again if the next turn fails.', 'storage');
      }
      return result(next);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Launch: the documented Codex app-server setup for ChatGPT plan usage
// (https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server).

/** Codex's built-in provider for the Codex app login. */
export const CODEX_DEFAULT_PROVIDER = 'openai';
export const CODEX_PLAN_PROVIDER = 'openai_chatgpt_plan';
const PLAN_TOKEN_ENV = 'ACCESS_TOKEN';
/** Credentials that would compete with the plan token in that process. */
const COMPETING_ENV = /^(ACCESS_TOKEN|CODEX_API_KEY|CODEX_ACCESS_TOKEN|OPENAI_API_KEY|OPENAI_BASE_URL|AZURE_OPENAI_API_KEY)$/i;

/** `-c` overrides for one app-server process. They never touch config.toml. */
export function codexPlanArgs(apiBase: string): string[] {
  const p = 'model_providers.' + CODEX_PLAN_PROVIDER;
  return [
    '-c', 'model_provider="' + CODEX_PLAN_PROVIDER + '"',
    '-c', p + '.name="ChatGPT plan"',
    '-c', p + '.base_url="' + apiBase + '"',
    '-c', p + '.env_key="' + PLAN_TOKEN_ENV + '"',
    '-c', p + '.wire_api="responses"',
    '-c', p + '.requires_openai_auth=false',
    '-c', p + '.supports_websockets=false',
    // This process must not load, renew or rewrite the Codex app login in CODEX_HOME/auth.json.
    '-c', 'cli_auth_credentials_store="ephemeral"',
  ];
}

export interface CodexTurnLogin {
  id: string; accessToken: string; generation: string; apiBase: string; models: PlanModel[];
}

const modelCache = new Map<string, { at: number; models: PlanModel[] }>();

/** Everything a turn under an AgentMux-signed-in account needs: a token that outlives the turn and
 * the account's own model catalog (cached per token generation for ten minutes). */
export async function prepareCodexLogin(id: string, minValidMs: number, store = new CodexLoginStore()): Promise<CodexTurnLogin> {
  const fresh = await store.freshAccess(id, minValidMs);
  const key = store.dir + '\0' + id + '\0' + fresh.generation;
  let cached = modelCache.get(key);
  if (!cached || Date.now() - cached.at > 10 * 60_000) {
    let models: PlanModel[];
    try { models = await listPlanModels({ endpoints: store.endpoints, accessToken: fresh.accessToken }); }
    catch (error) {
      if (error instanceof OAuthError && error.kind === 'reauth') throw new CodexLoginError('Codex account ' + id + ' was not accepted (' + error.message + '). Sign in again: agentmux accounts enroll codex ' + id, 'reauth');
      if (error instanceof OAuthError && error.kind !== 'temporary') throw new CodexLoginError('Codex account ' + id + ' cannot use its ChatGPT plan here (' + error.message + ').', 'permission');
      throw new CodexLoginError('Could not read the model list of Codex account ' + id + ': ' + (error as Error).message, 'temporary');
    }
    if (!models.length) throw new CodexLoginError('Codex account ' + id + ' lists no models for ChatGPT plan usage.', 'permission');
    cached = { at: Date.now(), models };
    for (const k of modelCache.keys()) if (k.startsWith(store.dir + '\0' + id + '\0')) modelCache.delete(k);
    modelCache.set(key, cached);
  }
  return { id, accessToken: fresh.accessToken, generation: fresh.generation, apiBase: store.endpoints.apiBase, models: cached.models };
}

/** The plan token goes only to this child's environment, which CODEX_HOME stays shared in. */
export function codexPlanEnvironment(base: NodeJS.ProcessEnv, accessToken: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !COMPETING_ENV.test(key)));
  env[PLAN_TOKEN_ENV] = accessToken;
  return env;
}

// ---------------------------------------------------------------------------------------------
// Selection: which login AgentMux's Codex workers use for their next turn. It sits beside the
// state file, like the worker records it applies to; the credentials stay per Windows user.

const selectionFile = (dir: string) => join(dir, 'codex-login');

export async function selectedCodexLogin(dir = agentmuxHome()): Promise<string | undefined> {
  const id = await readFile(selectionFile(dir), 'utf8').catch((e: NodeJS.ErrnoException) => { if (missing(e)) return undefined; throw e; });
  if (id === undefined) return undefined;
  if (id === DEFAULT_LOGIN || LOGIN_ID.test(id)) return id;
  throw new Error('Invalid AgentMux Codex login selection.');
}

export async function chooseCodexLogin(id: string, dir = agentmuxHome()) {
  if (id !== DEFAULT_LOGIN && !LOGIN_ID.test(id)) throw new Error('Invalid Codex account ID: ' + id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await atomicWrite(selectionFile(dir), id);
}
