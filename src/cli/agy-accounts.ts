import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agyEnvironment, chooseAgyLogin, noteAgyFileLogin, selectedAgyLogin, type AgyLogin } from '../agy-login.js';
import { runCommand } from '../command.js';
import { readSubscriptionIdentity } from '../usage.js';
import type { LoginOps } from './native-accounts.js';

function assertOwnStorage() {
  if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || process.env.SSH_TTY || process.env.SSH_CONNECTION || process.env.SSH_CLIENT) {
    throw new Error('Use a local Windows terminal without a storage override.');
  }
}

export async function agyLoginEmail(executable: string, id: AgyLogin = 'windows'): Promise<string | undefined> {
  assertOwnStorage();
  return (await readSubscriptionIdentity('antigravity', executable, agyEnvironment(id))).identity;
}

export function agyAccounts(executable: string, assertIdle: LoginOps['assertIdle']): LoginOps {
  assertOwnStorage();
  const probe = (id: AgyLogin) => readSubscriptionIdentity('antigravity', executable, agyEnvironment(id));
  const selected = async () => await selectedAgyLogin() ?? 'windows';
  let file: { state: 'ready' | 'required' | 'unknown'; identity?: string } = { state: 'unknown' };
  return {
    assertIdle,
    async list() {
      const rows = [];
      for (const id of ['windows', 'file'] as const) {
        const { state, identity } = await probe(id);
        if (id === 'file') file = { state: identity ? 'ready' : state === 'ready' ? 'unknown' : state, identity };
        if (identity) rows.push({ id, identity, email: identity });
      }
      return rows;
    },
    async lost() {
      const lost = await noteAgyFileLogin(file.state, file.identity);
      return lost && { id: 'file', ...lost, selected: await selected() === 'file' };
    },
    async identity() { return (await probe(await selected())).identity; },
    async switchTo(id) {
      if (id !== 'windows' && id !== 'file') return false;
      await chooseAgyLogin(id);
      return true;
    },
    async remove(id) {
      if (id !== 'file' || await selected() !== 'windows') throw new Error('The Windows login is protected.');
      const result = await runCommand(executable, ['logout'], {env:agyEnvironment('file'),cwd:homedir(),timeoutMs:30000});
      if (result.exitCode !== 0 || (await probe('file')).state !== 'required')
        throw new Error('Could not confirm sign-out of the second agy login.');
    },
    async enroll(io) {
      const original = (await probe('windows')).identity;
      if (!original) throw new Error('A verified Windows agy login is required.');
      if (await selected() !== 'windows') throw new Error('Select the Windows login before enrolling another account.');
      const existing = (await readdir(join(homedir(), '.gemini', 'antigravity-cli')))
        .some(name => /^antigravity-oauth-token(?:-|$)/i.test(name));
      if (existing || (await probe('file')).state !== 'required') {
        throw new Error('The agy file login is occupied or unavailable. No login was replaced. Check accounts saved agy.');
      }
      await assertIdle();
      io.stdout('AgentMux · Sign in to the second Google account in your browser. agy will store this login in its native token file.\n');
      // Capture provider output privately. It can contain a one-time authorization link.
      const result = await runCommand(executable, ['login'], {
        env: agyEnvironment('file'), timeoutMs: 300000, cwd: homedir(), maxOutput: 4096,
      });
      if ((await probe('windows')).identity !== original) throw new Error('Could not verify the original Windows login after enrollment.');
      const added = (await probe('file')).identity;
      if (result.exitCode !== 0 || !added || added === original) throw new Error('agy did not confirm a distinct second login. The Windows login remains selected.');
      io.stdout('Second login verified. Windows login still selected.\n');
    },
  };
}
