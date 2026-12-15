import { createHash, createPublicKey, constants as cryptoConstants, randomBytes, verify, type JsonWebKey } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** OpenAI "Sign in with ChatGPT" for open-source clients: dynamic client registration with PKCE,
 * ID-token validation, refresh and revocation. https://developers.openai.com/siwc/token-sharing-open-source
 * Tokens never appear in an error message, a URL AgentMux prints, or a command line. */

export const AGENT_NAME = 'AgentMux';
export const DYNAMIC_CLIENT = 'dynamic_agent_client';
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', PLAN_SCOPE];
const RESOURCE = 'https://api.openai.com/v1';
const HTTP_TIMEOUT = 30_000;
const CLOCK_SKEW = 120_000;
/** Codex's own login listener uses 1455 too; any free loopback port is accepted. */
const PREFERRED_PORT = 1455;

export interface OAuthEndpoints {
  issuer: string; authorize: string; token: string; discovery: string;
  /** The `resource` parameter: always the public Responses API. */
  resource: string;
  /** Where inference and the model list go. */
  apiBase: string;
}

export const REAL_ISSUER = 'https://auth.openai.com';
const OPENAI: OAuthEndpoints = {
  issuer: REAL_ISSUER,
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  discovery: 'https://auth.openai.com/.well-known/openid-configuration',
  resource: RESOURCE,
  apiBase: RESOURCE,
};

/** Tests point the whole flow at a loopback mock; nothing else can redirect it. */
export function oauthEndpoints(env: NodeJS.ProcessEnv = process.env): OAuthEndpoints {
  const test = env.AGENTMUX_CODEX_OAUTH_TEST_ISSUER;
  if (!test) return OPENAI;
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(test)) throw new OAuthError('The OAuth test issuer must be a loopback HTTP origin.', 'invalid');
  return {
    issuer: test, authorize: test + '/api/accounts/authorize', token: test + '/api/accounts/oauth/token',
    discovery: test + '/.well-known/openid-configuration', resource: RESOURCE, apiBase: test + '/v1',
  };
}

export type OAuthErrorKind = 'reauth' | 'client' | 'temporary' | 'denied' | 'invalid' | 'identity';

export class OAuthError extends Error {
  constructor(message: string, readonly kind: OAuthErrorKind, readonly code?: string, readonly status?: number) { super(message); }
}

/** Refresh-token failures that only a new sign-in can fix (Errors and recovery → Refresh errors). */
const REAUTH_CODES = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused']);

export interface TokenResponse {
  access_token: string; refresh_token?: string; id_token?: string; token_type: string;
  expires_in?: number; scope?: string; earliest_refresh_at?: number;
}

export interface IdClaims { sub: string; email?: string; exp: number; [key: string]: unknown }

export type Fetch = typeof fetch;

const b64url = (data: Buffer) => data.toString('base64url');

/** Seconds, milliseconds or an ISO time, as a millisecond epoch. */
export function epochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value) {
    const n = Number(value);
    if (Number.isFinite(n)) return epochMs(n);
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

async function postForm(fetchImpl: Fetch, url: string, form: Record<string, string>): Promise<{ status: number; body: any }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(HTTP_TIMEOUT), redirect: 'error',
    });
  } catch {
    throw new OAuthError('Could not reach the OpenAI sign-in service.', 'temporary');
  }
  const text = await response.text().catch(() => '');
  let body: any;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
  return { status: response.status, body };
}

function tokenError(status: number, body: any, phase: 'exchange' | 'refresh'): OAuthError {
  const code = typeof body?.error === 'string' ? body.error : typeof body?.error?.code === 'string' ? body.error.code : undefined;
  if (status >= 500 || status === 429) return new OAuthError('The OpenAI sign-in service is temporarily unavailable (HTTP ' + status + ').', 'temporary', code, status);
  if (code === 'invalid_client') return new OAuthError('OpenAI rejected the registered client (invalid_client).', 'client', code, status);
  if (code && REAUTH_CODES.has(code)) {
    return new OAuthError(phase === 'refresh' ? 'The saved sign-in can no longer be renewed (' + code + ').' : 'The authorization code was not accepted (' + code + ').', 'reauth', code, status);
  }
  return new OAuthError('The OpenAI token endpoint refused the request (HTTP ' + status + (code ? ', ' + code : '') + ').', 'invalid', code, status);
}

function parseTokens(body: any): TokenResponse {
  if (!body || typeof body.access_token !== 'string' || !body.access_token) throw new OAuthError('The token response had no access token.', 'invalid');
  return {
    access_token: body.access_token,
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refresh_token: body.refresh_token } : {}),
    ...(typeof body.id_token === 'string' && body.id_token ? { id_token: body.id_token } : {}),
    token_type: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
    ...(typeof body.expires_in === 'number' ? { expires_in: body.expires_in } : {}),
    ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
    ...(epochMs(body.earliest_refresh_at) ? { earliest_refresh_at: epochMs(body.earliest_refresh_at) } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Discovery and ID tokens

interface Discovery { issuer: string; jwks_uri: string; revocation_endpoint?: string }
const discoveries = new Map<string, { at: number; value: Discovery; keys?: JsonWebKey[] }>();

function trustedUrl(url: unknown, endpoints: OAuthEndpoints): url is string {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    const issuer = new URL(endpoints.issuer);
    return u.protocol === issuer.protocol && u.host === issuer.host;
  } catch { return false; }
}

async function getJson(fetchImpl: Fetch, url: string): Promise<any> {
  let response: Response;
  try { response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(HTTP_TIMEOUT), redirect: 'error' }); }
  catch { throw new OAuthError('Could not reach the OpenAI sign-in service.', 'temporary'); }
  if (!response.ok) throw new OAuthError('The OpenAI sign-in service answered HTTP ' + response.status + '.', response.status >= 500 ? 'temporary' : 'invalid', undefined, response.status);
  try { return await response.json(); } catch { throw new OAuthError('The OpenAI sign-in service returned invalid JSON.', 'invalid'); }
}

async function discovery(endpoints: OAuthEndpoints, fetchImpl: Fetch, needKeys: boolean) {
  const cached = discoveries.get(endpoints.discovery);
  const fresh = cached && Date.now() - cached.at < 10 * 60_000 ? cached : undefined;
  let entry = fresh;
  if (!entry) {
    const doc = await getJson(fetchImpl, endpoints.discovery);
    if (doc?.issuer !== endpoints.issuer || !trustedUrl(doc?.jwks_uri, endpoints)) throw new OAuthError('Unexpected OpenID configuration.', 'invalid');
    entry = { at: Date.now(), value: { issuer: doc.issuer, jwks_uri: doc.jwks_uri, ...(trustedUrl(doc.revocation_endpoint, endpoints) ? { revocation_endpoint: doc.revocation_endpoint } : {}) } };
    discoveries.set(endpoints.discovery, entry);
  }
  if (needKeys && !entry.keys) {
    const jwks = await getJson(fetchImpl, entry.value.jwks_uri);
    if (!Array.isArray(jwks?.keys)) throw new OAuthError('Unexpected signing keys.', 'invalid');
    entry.keys = jwks.keys;
  }
  return entry;
}

function decodePart(part: string): any {
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return undefined; }
}

function checkSignature(alg: string, key: ReturnType<typeof createPublicKey>, data: Buffer, signature: Buffer): boolean {
  switch (alg) {
    case 'RS256': return verify('sha256', data, key, signature);
    case 'PS256': return verify('sha256', data, { key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature);
    case 'ES256': return verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
    default: return false;
  }
}

/** Validate signature (published JWKS), issuer, audience, expiry and, on sign-in, the nonce. */
export async function validateIdToken(token: string, options: {
  endpoints: OAuthEndpoints; clientId: string; nonce?: string; fetch?: Fetch; now?: number; allowExpired?: boolean;
}): Promise<IdClaims> {
  const fetchImpl = options.fetch ?? fetch;
  const parts = token.split('.');
  const header = parts.length === 3 ? decodePart(parts[0]) : undefined;
  const claims = parts.length === 3 ? decodePart(parts[1]) : undefined;
  if (!header || !claims || typeof header.alg !== 'string') throw new OAuthError('The ID token is malformed.', 'invalid');
  const findKey = (keys: JsonWebKey[] | undefined) => {
    const usable = (keys ?? []).filter((k: any) => !k.use || k.use === 'sig');
    return typeof header.kid === 'string' ? usable.find((k: any) => k.kid === header.kid) : usable.length === 1 ? usable[0] : undefined;
  };
  let entry = await discovery(options.endpoints, fetchImpl, true);
  let jwk = findKey(entry.keys);
  if (!jwk) {
    // Keys rotate: fetch them once more before failing.
    discoveries.delete(options.endpoints.discovery);
    entry = await discovery(options.endpoints, fetchImpl, true);
    jwk = findKey(entry.keys);
  }
  if (!jwk) throw new OAuthError('The ID token was signed by an unknown key.', 'invalid');
  let ok = false;
  try {
    ok = checkSignature(header.alg, createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[0] + '.' + parts[1]), Buffer.from(parts[2], 'base64url'));
  } catch { ok = false; }
  if (!ok) throw new OAuthError('The ID token signature is invalid.', 'invalid');
  const now = options.now ?? Date.now();
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== options.endpoints.issuer) throw new OAuthError('The ID token has an unexpected issuer.', 'invalid');
  if (!audience.includes(options.clientId)) throw new OAuthError('The ID token was issued for another client.', 'invalid');
  if (typeof claims.exp !== 'number' || (!options.allowExpired && claims.exp * 1000 < now - CLOCK_SKEW)) throw new OAuthError('The ID token has expired.', 'invalid');
  if (options.nonce !== undefined && claims.nonce !== options.nonce) throw new OAuthError('The ID token nonce does not match this sign-in.', 'invalid');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new OAuthError('The ID token has no subject.', 'invalid');
  return claims as IdClaims;
}

// ---------------------------------------------------------------------------------------------
// Token endpoint

export async function exchangeCode(options: {
  endpoints: OAuthEndpoints; clientId: string; code: string; verifier: string; redirectUri: string; fetch?: Fetch;
}): Promise<TokenResponse> {
  const { status, body } = await postForm(options.fetch ?? fetch, options.endpoints.token, {
    grant_type: 'authorization_code', client_id: options.clientId, code: options.code,
    code_verifier: options.verifier, redirect_uri: options.redirectUri, resource: options.endpoints.resource,
  });
  if (status !== 200) throw tokenError(status, body, 'exchange');
  return parseTokens(body);
}

/** Omits `scope` to keep the grant (Accounts and sessions → Refreshing tokens). */
export async function refreshTokens(options: {
  endpoints: OAuthEndpoints; clientId: string; refreshToken: string; fetch?: Fetch;
}): Promise<TokenResponse> {
  const { status, body } = await postForm(options.fetch ?? fetch, options.endpoints.token, {
    grant_type: 'refresh_token', client_id: options.clientId, refresh_token: options.refreshToken, resource: options.endpoints.resource,
  });
  if (status !== 200) throw tokenError(status, body, 'refresh');
  return parseTokens(body);
}

/** Best effort: true only for the documented empty HTTP 200. */
export async function revokeRefreshToken(options: {
  endpoints: OAuthEndpoints; clientId: string; refreshToken: string; fetch?: Fetch;
}): Promise<boolean> {
  const fetchImpl = options.fetch ?? fetch;
  try {
    const { value } = await discovery(options.endpoints, fetchImpl, false);
    if (!value.revocation_endpoint) return false;
    const { status } = await postForm(fetchImpl, value.revocation_endpoint, {
      token: options.refreshToken, token_type_hint: 'refresh_token', client_id: options.clientId,
    });
    return status === 200;
  } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// Models

export interface PlanModel { slug: string; displayName: string; listed: boolean; efforts?: string[] }

/** The selected account's own catalog (Models and inference → List available models). */
export async function listPlanModels(options: { endpoints: OAuthEndpoints; accessToken: string; fetch?: Fetch }): Promise<PlanModel[]> {
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(options.endpoints.apiBase + '/models', {
      headers: { Authorization: 'Bearer ' + options.accessToken, Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT), redirect: 'error',
    });
  } catch { throw new OAuthError('Could not reach the OpenAI model list.', 'temporary'); }
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    let code: string | undefined;
    try { const body = JSON.parse(text); code = typeof body?.error?.code === 'string' ? body.error.code : typeof body?.error === 'string' ? body.error : undefined; } catch { /* diagnostic only */ }
    throw new OAuthError('The OpenAI model list answered HTTP ' + response.status + (code ? ' (' + code + ')' : '') + '.',
      response.status === 401 ? 'reauth' : response.status >= 500 || response.status === 429 ? 'temporary' : 'invalid', code, response.status);
  }
  let body: any;
  try { body = JSON.parse(text); } catch { throw new OAuthError('The OpenAI model list was not JSON.', 'invalid'); }
  const rows: any[] = Array.isArray(body?.models) ? body.models : Array.isArray(body?.data) ? body.data : [];
  const models: PlanModel[] = [];
  for (const row of rows) {
    const slug = typeof row?.slug === 'string' ? row.slug : typeof row?.id === 'string' ? row.id : undefined;
    if (!slug) continue;
    const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels
      : Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : undefined;
    const efforts = levels?.map((l: any) => typeof l === 'string' ? l : l?.effort ?? l?.reasoningEffort).filter((e: unknown): e is string => typeof e === 'string');
    models.push({
      slug, displayName: typeof row.display_name === 'string' ? row.display_name : slug,
      listed: row.visibility === undefined || row.visibility === 'list', ...(efforts ? { efforts } : {}),
    });
  }
  return models;
}

// ---------------------------------------------------------------------------------------------
// Browser authorization

export interface Authorized {
  clientId: string; tokens: TokenResponse; claims: IdClaims; scopes: string[]; idToken: string;
}

export interface AuthorizeOptions {
  endpoints: OAuthEndpoints;
  hostId: string;
  /** Reauthorize a saved registration; omit to register a new client. */
  clientId?: string;
  idTokenHint?: string;
  loginHint?: string;
  /** Opens the loopback start URL. It carries no hint or token, only a one-time path. */
  open(url: string): Promise<void> | void;
  timeoutMs?: number;
  fetch?: Fetch;
}

function page(res: ServerResponse, status: number, text: string) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
  res.end('<!doctype html><meta charset="utf-8"><title>AgentMux</title><p style="font-family:sans-serif">' + text + '</p>');
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  const attempt = (port: number) => new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve((server.address() as AddressInfo).port); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  try { return await attempt(PREFERRED_PORT); } catch { return attempt(0); }
}

/** One authorization attempt: fresh state, nonce and PKCE; exact loopback redirect URI. */
export async function authorizeInBrowser(options: AuthorizeOptions): Promise<Authorized> {
  const state = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const startPath = '/start/' + b64url(randomBytes(16));
  let authorizeUrl = '';
  let settle!: { resolve: (v: URLSearchParams) => void; reject: (e: Error) => void };
  const callback = new Promise<URLSearchParams>((resolve, reject) => { settle = { resolve, reject }; });
  // The browser can answer before open() returns; the rejection is awaited below.
  callback.catch(() => undefined);
  let done = false;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET') return page(res, 405, 'Method not allowed.');
    if (url.pathname === startPath && !done) {
      res.writeHead(302, { Location: authorizeUrl, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
      return res.end();
    }
    if (url.pathname !== '/auth/callback' || done) return page(res, 404, 'Not found.');
    // A callback without this attempt's state is not ours: ignore it and keep waiting.
    if (url.searchParams.get('state') !== state) return page(res, 400, 'This sign-in link is not the one AgentMux is waiting for.');
    done = true;
    if (url.searchParams.get('error')) {
      page(res, 200, 'Sign-in was not completed. You can close this tab and return to AgentMux.');
      settle.reject(new OAuthError(url.searchParams.get('error') === 'access_denied' ? 'Authorization was declined in the browser.' : 'The browser returned an authorization error (' + url.searchParams.get('error') + ').', 'denied', url.searchParams.get('error') ?? undefined));
      return;
    }
    page(res, 200, 'AgentMux received the sign-in. You can close this tab.');
    settle.resolve(url.searchParams);
  });
  const port = await listen(server);
  const redirectUri = 'http://127.0.0.1:' + port + '/auth/callback';
  const query = new URLSearchParams({
    client_id: options.clientId ?? DYNAMIC_CLIENT,
    ...(options.clientId ? {} : { agent_name_hint: AGENT_NAME }),
    ext_agent_host_id: options.hostId,
    ...(options.idTokenHint ? { id_token_hint: options.idTokenHint } : {}),
    ...(options.loginHint ? { login_hint: options.loginHint } : {}),
    response_type: 'code', redirect_uri: redirectUri, scope: SCOPES.join(' '), resource: options.endpoints.resource,
    state, nonce, code_challenge_method: 'S256', code_challenge: challenge,
  });
  authorizeUrl = options.endpoints.authorize + '?' + query.toString();
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    settle.reject(new OAuthError('Timed out waiting for the browser sign-in.', 'denied'));
  }, options.timeoutMs ?? 10 * 60_000);
  timer.unref();
  try {
    await options.open('http://127.0.0.1:' + port + startPath);
    const params = await callback;
    const code = params.get('code');
    if (!code) throw new OAuthError('The browser returned no authorization code.', 'invalid');
    const returned = params.get('client_id') ?? undefined;
    let clientId: string;
    if (options.clientId) {
      if (returned && returned !== options.clientId) throw new OAuthError('The browser returned a different client registration. Nothing was replaced.', 'identity');
      clientId = options.clientId;
    } else {
      if (!returned || returned === DYNAMIC_CLIENT) throw new OAuthError('Client registration did not complete: no issued client ID.', 'invalid');
      clientId = returned;
    }
    const tokens = await exchangeCode({ endpoints: options.endpoints, clientId, code, verifier, redirectUri, fetch: options.fetch });
    if (!tokens.id_token) throw new OAuthError('The token response had no ID token.', 'invalid');
    const claims = await validateIdToken(tokens.id_token, { endpoints: options.endpoints, clientId, nonce, fetch: options.fetch });
    const scopes = (tokens.scope ?? params.get('scope') ?? '').split(/[\s+]+/).filter(Boolean).sort();
    return { clientId, tokens, claims, scopes, idToken: tokens.id_token };
  } finally {
    clearTimeout(timer);
    done = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
