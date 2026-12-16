import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { authorizeInBrowser, listPlanModels, OAuthError, revokeRefreshToken, type Authorized } from '../codex-oauth.js';
import {
  CodexLoginError, CodexLoginStore, DEFAULT_LOGIN, LOGIN_ID, chooseCodexLogin, selectedCodexLogin, type PlanCredential,
} from '../codex-login.js';
import { profileKey } from '../discovery.js';
import { usageKey } from '../provider-health.js';
import { StateStore } from '../state.js';
import { readSubscriptionIdentity } from '../usage.js';
import { loginUsageView } from './native-accounts.js';
import type { CliIo } from './types.js';

/** `accounts enroll|saved|switch codex`. The default account is the Codex Desktop/CLI login in
 * CODEX_HOME, which AgentMux never signs in, out or over. Other accounts come from AgentMux's own
 * browser sign-in (Sign in with ChatGPT for open-source apps) and are stored with Windows DPAPI.
 * A switch only changes which login AgentMux's Codex workers use for their next turn. */

export interface CodexAccountRow { id: string; email?: string; selected: boolean; status: string; usage?: ReturnType<typeof loginUsageView> }

export interface CodexAccountDeps {
  store: CodexLoginStore;
  /** The folder of the AgentMux state the selection applies to. */
  selectionDir: string;
  /** The Codex Desktop/CLI login's identity (email), if any. Read-only. */
  defaultIdentity(): Promise<string | undefined>;
  /** Throws when AgentMux has a Codex turn running. */
  assertIdle(): Promise<void>;
  openBrowser(url: string): Promise<void>;
  authorize?: typeof authorizeInBrowser;
  /** The Codex app login's plan usage as the last usage refresh read it. An AgentMux-signed-in
   * account has no usage query, and its turns do not report one. */
  appUsage?(): Promise<ReturnType<typeof loginUsageView>>;
}

const VERIFY_VALIDITY_MS = 10 * 60_000;

function status(c: PlanCredential | undefined, error?: string): string {
  if (!c) return error ? 'unreadable' : 'unknown';
  if (c.reauth || !c.refresh_token) return 'sign-in required';
  return 'ready';
}

export async function codexRows(deps: Pick<CodexAccountDeps, 'store' | 'selectionDir' | 'defaultIdentity'>): Promise<CodexAccountRow[]> {
  const selected = await selectedCodexLogin(deps.selectionDir) ?? DEFAULT_LOGIN;
  const email = await deps.defaultIdentity().catch(() => undefined);
  const rows: CodexAccountRow[] = [{ id: DEFAULT_LOGIN, ...(email ? { email } : {}), selected: selected === DEFAULT_LOGIN, status: email ? 'ready' : 'Codex login not confirmed' }];
  for (const { id, credential, error } of await deps.store.readAll()) {
    rows.push({ id, ...(credential?.email ? { email: credential.email } : {}), selected: selected === id, status: status(credential, error) });
  }
  return rows;
}

export async function codexLoginEmail(deps: Pick<CodexAccountDeps, 'store' | 'defaultIdentity'>, id = DEFAULT_LOGIN): Promise<string | undefined> {
  return id === DEFAULT_LOGIN ? deps.defaultIdentity() : (await deps.store.read(id)).email;
}

function printRows(io: CliIo, json: boolean, rows: CodexAccountRow[]) {
  io.stdout(json ? JSON.stringify(rows, null, 2) + '\n'
    : rows.map((r) => (r.selected ? '* ' : '  ') + r.id + '  ' + (r.email ?? '-') + (r.id === DEFAULT_LOGIN ? '  (Codex app login)' : '') +
      (r.status === 'ready' ? '' : '  [' + r.status + ']')).join('\n') + '\n');
}

async function nextId(store: CodexLoginStore): Promise<string> {
  const taken = new Set(await store.ids());
  for (let n = 1; ; n++) if (!taken.has('chatgpt-' + n)) return 'chatgpt-' + n;
}

/** Sign in a new account, or sign an existing one in again with its own registration. */
export async function enrollCodex(deps: CodexAccountDeps, io: CliIo, requested?: string): Promise<string> {
  if (requested !== undefined && (!LOGIN_ID.test(requested) || requested === DEFAULT_LOGIN)) {
    throw new Error('Choose an account ID that starts with a lowercase letter and is not "default". The default account is your Codex app login.');
  }
  const { store } = deps;
  const authorize = deps.authorize ?? authorizeInBrowser;
  const before = await deps.defaultIdentity().catch(() => undefined);
  const existing = requested && (await store.ids()).includes(requested) ? requested : undefined;
  const id = existing ?? requested ?? await nextId(store);
  const hostId = await store.hostId();
  const previous = existing ? await store.read(existing) : undefined;
  io.stdout('AgentMux · Continue with ChatGPT in your browser to ' + (previous ? 'sign in to Codex account ' + id + ' again' : 'add Codex account ' + id) + '.\n');
  let auth: Authorized;
  try {
    auth = await authorize({
      endpoints: store.endpoints, hostId,
      ...(previous ? { clientId: previous.client_id, idTokenHint: previous.id_token, ...(previous.email ? { loginHint: previous.email } : {}) } : {}),
      open: async (url) => {
        io.stdout('If no browser opened, visit ' + url + '\n');
        await deps.openBrowser(url).catch(() => undefined);
      },
    });
  } catch (error) {
    if (error instanceof OAuthError) throw new Error(error.message + ' Nothing was saved.');
    throw error;
  }
  const revoke = () => auth.tokens.refresh_token
    ? revokeRefreshToken({ endpoints: store.endpoints, clientId: auth.clientId, refreshToken: auth.tokens.refresh_token }) : Promise.resolve(false);
  try {
    if (previous && auth.claims.sub !== previous.subject) {
      throw new CodexLoginError('The browser signed in to a different ChatGPT account than ' + id + '. Nothing was replaced.', 'identity');
    }
    const credential = store.credentialFrom(auth, previous?.ext_agent_host_id ?? hostId);
    // The access token must work for this account's own model list before it is saved.
    try {
      const models = await listPlanModels({ endpoints: store.endpoints, accessToken: credential.access_token! });
      if (!models.length) throw new CodexLoginError('This ChatGPT account returned no models for plan usage. Nothing was saved.', 'permission');
    } catch (error) {
      if (error instanceof OAuthError && error.kind !== 'temporary') {
        throw new CodexLoginError('This ChatGPT account cannot use its plan in AgentMux (' + error.message + '). ChatGPT Plus or Pro is required. Nothing was saved.', 'permission');
      }
      if (!(error instanceof OAuthError)) throw error;
      io.stdout('Could not check the model list now (' + error.message + '). The account is saved; the first turn will confirm access.\n');
    }
    if (previous) await store.withLock(id, () => store.write(id, credential));
    else await store.write(id, credential, { create: true });
  } catch (error) {
    // Do not leave a renewable session behind for a sign-in AgentMux did not keep.
    await revoke();
    throw error;
  }
  const after = await deps.defaultIdentity().catch(() => undefined);
  if (after !== before) throw new Error('Saved Codex account ' + id + ', but the Codex app login could not be confirmed unchanged. Check it before continuing.');
  io.stdout('Saved Codex account ' + id + '. Codex app login unchanged' + ((await selectedCodexLogin(deps.selectionDir) ?? DEFAULT_LOGIN) === id ? '.' : '; selection unchanged.') + '\n');
  return id;
}

export async function switchCodex(deps: CodexAccountDeps, selector: string): Promise<{ changed: boolean; id: string }> {
  const rows = await codexRows(deps);
  const key = selector.trim().toLowerCase();
  const matches = rows.filter((r) => r.id === selector || (r.email !== undefined && r.email === key));
  if (matches.length !== 1) throw new Error('Select one distinct account by ID from agentmux accounts saved codex.');
  const target = matches[0];
  const before = await selectedCodexLogin(deps.selectionDir) ?? DEFAULT_LOGIN;
  if (before === target.id) return { changed: false, id: target.id };
  await deps.assertIdle();
  if (target.id !== DEFAULT_LOGIN) {
    // Renew if needed and confirm the token is still accepted. On any failure the selection stays.
    const fresh = await deps.store.freshAccess(target.id, VERIFY_VALIDITY_MS);
    try { await listPlanModels({ endpoints: deps.store.endpoints, accessToken: fresh.accessToken }); }
    catch (error) {
      if (!(error instanceof OAuthError) || error.kind !== 'temporary') {
        throw new Error('Codex account ' + target.id + ' was not accepted (' + (error as Error).message + '). Selection unchanged: ' + before + '.');
      }
    }
  } else if (!(await deps.defaultIdentity().catch(() => undefined))) {
    throw new Error('The Codex app login could not be confirmed. Selection unchanged: ' + before + '.');
  }
  await deps.assertIdle();
  await chooseCodexLogin(target.id, deps.selectionDir);
  if ((await selectedCodexLogin(deps.selectionDir)) !== target.id) throw new Error('Could not confirm the new selection. Check agentmux accounts saved codex.');
  return { changed: true, id: target.id };
}

/** No AgentMux Codex turn may be running while the selection changes. */
export async function assertNoCodexTurn(store = new StateStore(process.env.AGENTMUX_STATE_PATH)) {
  const state = await store.load();
  const busy = Object.values(state.jobs ?? {}).filter((job) => job.status === 'running' && job.provider === 'codex');
  if (busy.length) throw new Error(busy.length + ' AgentMux Codex turn(s) running. Wait for them to finish, or cancel them, before switching. Selection unchanged.');
}

export function openWindowsBrowser(url: string): Promise<void> {
  // Only AgentMux's own loopback start URL is opened this way; it carries no token or hint.
  if (!/^http:\/\/127\.0\.0\.1:\d+\/start\/[A-Za-z0-9_-]+$/.test(url) || !process.env.SystemRoot) return Promise.resolve();
  return new Promise((resolve) => {
    const child = spawn(join(process.env.SystemRoot!, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', windowsHide: true, detached: true });
    child.once('error', () => resolve());
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

/** The Desktop/CLI login itself, never an override. */
function codexAppEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(CODEX_HOME|CODEX_API_KEY|CODEX_ACCESS_TOKEN|OPENAI_API_KEY)$/i.test(name)) delete env[name];
  return env;
}

export function codexAccountDeps(executable: string): CodexAccountDeps {
  return {
    store: new CodexLoginStore(),
    selectionDir: dirname(new StateStore(process.env.AGENTMUX_STATE_PATH).path),
    async defaultIdentity() {
      const r = await readSubscriptionIdentity('codex', executable, codexAppEnvironment());
      return r.identity;
    },
    assertIdle: () => assertNoCodexTurn(),
    openBrowser: openWindowsBrowser,
    // Only what was read with that same login: a refresh under another CODEX_HOME is kept apart.
    async appUsage() { return loginUsageView('codex', (await new StateStore(process.env.AGENTMUX_STATE_PATH).usage())[usageKey('codex', profileKey('codex', codexAppEnvironment()))]); },
  };
}

export async function runCodexAccounts(action: 'saved' | 'enroll' | 'switch' | 'remove', args: string[], json: boolean, io: CliIo, deps: CodexAccountDeps) {
  if (action === 'remove') {
    const id = args[1];
    await deps.assertIdle();
    if (id === DEFAULT_LOGIN || id === await selectedCodexLogin(deps.selectionDir))
      throw new Error('Cannot remove the Codex app login or the selected account.');
    await deps.store.remove(id, args[2]);
    io.stdout(json ? JSON.stringify({removed:id}) + '\n' : 'Removed local Codex login.\n');
    return 0;
  }
  if (action === 'switch') {
    const result = await switchCodex(deps, args[1]);
    io.stdout(json ? JSON.stringify(result) + '\n' : 'Verified login ' + result.id + (result.changed ? ' (switched).\n' : ' (already selected).\n'));
    return 0;
  }
  if (action === 'enroll') await enrollCodex(deps, io, args[1]);
  const rows = await codexRows(deps);
  const app = json ? await deps.appUsage?.().catch(() => undefined) : undefined;
  if (app) rows[0].usage = app;
  printRows(io, json, rows);
  return 0;
}
