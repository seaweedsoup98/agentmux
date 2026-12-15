import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A loopback stand-in for OpenAI's Sign in with ChatGPT endpoints (authorize, token, JWKS,
 * revocation, /v1/models) with the documented request contract. Tokens are random test values. */

export interface MockAccount { sub: string; email: string; workspace: string }

interface Code { clientId: string; redirectUri: string; challenge: string; nonce: string; account: MockAccount; resource: string }
interface Grant { clientId: string; account: MockAccount; refresh: string; used: Set<string> }

export interface MockSiwc {
  issuer: string;
  close(): Promise<void>;
  /** The account the next browser approval signs in as. */
  approveAs: MockAccount;
  /** Make the next browser approval decline. */
  decline: boolean;
  /** Return no chatgpt.tokens.use.direct scope. */
  withholdPlanScope: boolean;
  /** Fail refreshes with this error code (or an HTTP 503 for 'unavailable'). */
  refreshFailure?: string;
  /** Sign refreshed ID tokens for another subject. */
  refreshAsSubject?: string;
  accessTtl: number;
  /** Models returned by /v1/models. */
  models: { slug: string; efforts?: string[] }[];
  modelsStatus: number;
  log: { method: string; path: string; params: Record<string, string> }[];
  revoked: string[];
  registrations: number;
  refreshes: number;
  /** Access tokens currently valid, by token. */
  accessTokens: Map<string, { clientId: string; sub: string; expires: number }>;
  /** Simulate the browser: follow the start URL through authorize back to the loopback callback. */
  browser(startUrl: string): Promise<void>;
}

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

export async function startMockSiwc(): Promise<MockSiwc> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
  const codes = new Map<string, Code>();
  const grants = new Map<string, Grant>();
  const clients = new Map<string, MockAccount>();
  let issuer = '';
  const idToken = (account: MockAccount, clientId: string, nonce?: string, sub = account.sub) => {
    const now = Math.floor(Date.now() / 1000);
    const body = b64({ alg: 'RS256', kid: 'test-key', typ: 'JWT' }) + '.' + b64({
      iss: issuer, aud: clientId, sub, email: account.email, iat: now, exp: now + 3600, ...(nonce ? { nonce } : {}),
    });
    return body + '.' + sign('sha256', Buffer.from(body), privateKey).toString('base64url');
  };
  const mock: MockSiwc = {
    issuer: '', approveAs: { sub: 'user-a', email: 'a@example.invalid', workspace: 'ws-a' }, decline: false, withholdPlanScope: false,
    accessTtl: 3600, models: [{ slug: 'gpt-test', efforts: ['low', 'high'] }], modelsStatus: 200,
    log: [], revoked: [], registrations: 0, refreshes: 0, accessTokens: new Map(),
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
    async browser(startUrl: string) {
      const res = await fetch(startUrl, { redirect: 'follow' });
      await res.text();
    },
  };
  const issue = (clientId: string, account: MockAccount, nonce?: string, refreshSub?: string) => {
    const access = 'at-' + randomBytes(12).toString('hex');
    const refresh = 'rt-' + randomBytes(12).toString('hex');
    mock.accessTokens.set(access, { clientId, sub: account.sub, expires: Date.now() + mock.accessTtl * 1000 });
    const grant = [...grants.values()].find((g) => g.clientId === clientId && g.account.sub === account.sub) ?? { clientId, account, refresh, used: new Set<string>() };
    grant.refresh = refresh;
    grants.set(refresh, grant);
    const scope = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', ...(mock.withholdPlanScope ? [] : ['chatgpt.tokens.use.direct'])].join(' ');
    return { access_token: access, refresh_token: refresh, id_token: idToken(account, clientId, nonce, refreshSub), token_type: 'Bearer', expires_in: mock.accessTtl, scope };
  };
  const json = (res: any, status: number, body?: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const params = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(raw) : url.searchParams);
    mock.log.push({ method: req.method!, path: url.pathname, params });
    if (url.pathname === '/.well-known/openid-configuration') return json(res, 200, { issuer, jwks_uri: issuer + '/jwks', revocation_endpoint: issuer + '/revoke' });
    if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
    if (url.pathname === '/api/accounts/authorize') {
      const redirect = new URL(params.redirect_uri);
      if (redirect.hostname !== '127.0.0.1' || redirect.pathname !== '/auth/callback') return json(res, 400, { error: 'invalid_request' });
      if (params.code_challenge_method !== 'S256' || params.response_type !== 'code' || params.resource !== 'https://api.openai.com/v1' || !params.ext_agent_host_id) return json(res, 400, { error: 'invalid_request' });
      redirect.searchParams.set('state', params.state);
      if (mock.decline) { redirect.searchParams.set('error', 'access_denied'); res.writeHead(302, { Location: redirect.toString() }); return res.end(); }
      let clientId = params.client_id;
      if (clientId === 'dynamic_agent_client') {
        if (params.agent_name_hint !== 'AgentMux') return json(res, 400, { error: 'invalid_request' });
        clientId = 'oaiapp_' + (++mock.registrations);
        clients.set(clientId, mock.approveAs);
        redirect.searchParams.set('client_id', clientId);
      } else if (!clients.has(clientId) || params.agent_name_hint) return json(res, 400, { error: 'invalid_client' });
      const code = 'code-' + randomBytes(8).toString('hex');
      codes.set(code, { clientId, redirectUri: params.redirect_uri, challenge: params.code_challenge, nonce: params.nonce, account: mock.approveAs, resource: params.resource });
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('scope', 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
      res.writeHead(302, { Location: redirect.toString() });
      return res.end();
    }
    if (url.pathname === '/api/accounts/oauth/token' && req.method === 'POST') {
      if (params.resource !== 'https://api.openai.com/v1' || params.client_id === 'dynamic_agent_client') return json(res, 400, { error: 'invalid_request' });
      if (params.grant_type === 'authorization_code') {
        const code = codes.get(params.code);
        codes.delete(params.code);
        if (!code || code.clientId !== params.client_id || code.redirectUri !== params.redirect_uri ||
            createHash('sha256').update(params.code_verifier ?? '').digest('base64url') !== code.challenge) return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, issue(code.clientId, code.account, code.nonce));
      }
      if (params.grant_type === 'refresh_token') {
        mock.refreshes++;
        if (params.scope) return json(res, 400, { error: 'invalid_request' });
        if (mock.refreshFailure === 'unavailable') return json(res, 503, { error: 'temporarily_unavailable' });
        if (mock.refreshFailure) return json(res, 400, { error: mock.refreshFailure });
        const grant = grants.get(params.refresh_token);
        if (!grant || grant.clientId !== params.client_id) return json(res, 400, { error: 'invalid_grant' });
        if (grant.used.has(params.refresh_token) || grant.refresh !== params.refresh_token) return json(res, 400, { error: 'refresh_token_reused' });
        grant.used.add(params.refresh_token);
        return json(res, 200, issue(grant.clientId, grant.account, undefined, mock.refreshAsSubject));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/revoke' && req.method === 'POST') { mock.revoked.push(params.token); return json(res, 200); }
    if (url.pathname === '/v1/models') {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const live = token ? mock.accessTokens.get(token) : undefined;
      if (!live || live.expires < Date.now()) return json(res, 401, { error: { code: 'invalid_api_key' } });
      if (mock.modelsStatus !== 200) return json(res, mock.modelsStatus, { error: { code: 'subscription_sharing_user_not_eligible' } });
      return json(res, 200, { models: mock.models.map((m) => ({ slug: m.slug, display_name: m.slug, visibility: 'list',
        ...(m.efforts ? { supported_reasoning_levels: m.efforts.map((effort) => ({ effort })) } : {}) })) });
    }
    json(res, 404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  issuer = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  mock.issuer = issuer;
  return mock;
}

/** A reversible stand-in for DPAPI where Windows is unavailable. Never plaintext on disk. */
export function testProtector() {
  const key = randomBytes(32);
  const xor = (b: Buffer) => Buffer.from(b.map((v, i) => v ^ key[i % key.length]));
  return {
    calls: 0,
    async protect(items: Buffer[]) { this.calls++; return items.map((b) => Buffer.concat([Buffer.from('T1'), xor(b)])); },
    async unprotect(items: Buffer[]) {
      this.calls++;
      return items.map((b) => { if (b.subarray(0, 2).toString() !== 'T1') throw new Error('bad blob'); return xor(b.subarray(2)); });
    },
  };
}
