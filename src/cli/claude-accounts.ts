import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { jsonObject, object } from '../compatibility.js';
import { runCommand } from '../command.js';
import { discoverCommand } from '../discovery.js';
import { readSubscriptionIdentity } from '../usage.js';
import type { LoginOps, SavedLogin } from './native-accounts.js';

const emailPattern = /^[a-z0-9][a-z0-9.+_-]*@[a-z0-9.-]+\.[a-z]{2,}$/i;
const key = (email: string, organization: string) => JSON.stringify([email.toLowerCase(), organization.toLowerCase()]);

// cswap 1.3's list --json can refresh usage. Only read its slot metadata,
// never the backup credentials, account configs, or reported active slot.
export function claudeSlots(raw: string): SavedLogin[] {
  const data = jsonObject(raw);
  const accounts = object(data?.accounts);
  if (!accounts || !Array.isArray(data?.sequence)) throw new Error('Unrecognized Claude account index.');
  const rows: SavedLogin[] = [];
  for (const number of data.sequence) {
    const id = String(number);
    const row = object(accounts[id]);
    const email = row?.email;
    const org = row?.organizationUuid;
    if (!Number.isSafeInteger(number) || number <= 0 || rows.some(r => r.id === id)) throw new Error('Invalid Claude account slot.');
    if (row?.kind === 'api_key' || typeof email !== 'string' || !emailPattern.test(email) || email.endsWith('@token.local') ||
        typeof org !== 'string' || !org) continue;
    rows.push({ id, email: email.toLowerCase(), identity: key(email, org) });
  }
  return rows;
}

export function claudeAccounts(executable: string, assertIdle: LoginOps['assertIdle']): LoginOps {
  if (Object.keys(process.env).some(k => /^(CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|CLAUDE_CODE_OAUTH_.*|ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|CONFIG_DIR)|CLAUDE_CODE_USE_.*|CLAUDE_CODE_FORCE_WINDOWS_CREDMAN)$/i.test(k))) {
    throw new Error('Use a terminal with the default Claude Code subscription and storage.');
  }
  const helper = async () => {
    const path = await discoverCommand('cswap');
    if (!path?.toLowerCase().endsWith('.exe') || (await runCommand(path, ['--version'])).stdout !== 'cswap 1.3.0') {
      throw new Error('Claude Code switching requires cswap 1.3.0 on PATH.');
    }
    return path;
  };
  const list = async () => claudeSlots(await readFile(join(homedir(), '.claude-swap-backup', 'sequence.json'), 'utf8')
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '{"accounts":{},"sequence":[]}';
      throw err;
    }));
  const identity = async () => {
    const status = await readSubscriptionIdentity('claude', executable, process.env);
    return status.identity && status.organization ? key(status.identity, status.organization) : undefined;
  };
  return {
    assertIdle, list, identity,
    async switchTo(id) {
      if (!/^[1-9]\d*$/.test(id)) return false;
      const path = await helper();
      await assertIdle();
      const result = await runCommand(path, ['switch', id, '--json'], { cwd: homedir(), timeoutMs: 60000 });
      return result.exitCode === 0 && !result.timedOut;
    },
    async remove(id) {
      if (!/^[1-9]\d*$/.test(id)) throw new Error('Invalid Claude slot.');
      const path = await helper();
      await assertIdle();
      const result = await runCommand(path, ['remove', id], {cwd:homedir(),input:'y\n',timeoutMs:30000});
      if (result.exitCode !== 0 || (await list()).some(row => row.id === id))
        throw new Error('Claude backup removal was not confirmed.');
    },
    async enroll(io, address) {
      const path = await helper();
      const original = await identity();
      if (!original) throw new Error('Claude Code did not confirm the current subscription and organization.');
      const saved = await list();
      if (!saved.some(row => row.identity === original)) {
        await assertIdle();
        const result = await runCommand(path, ['add'], {cwd: homedir(), timeoutMs: 30000});
        if (result.exitCode !== 0 || !(await list()).some(row => row.identity === original)) {
          throw new Error('Could not register the current Claude Code login.');
        }
      }
      if (address || saved.some(row => row.identity === original)) {
        // An unconstrained re-login could replace a dead live slot. While
        // a client is running, require a different, unsaved address.
        const email = address?.trim().toLowerCase();
        const previous = await list();
        if (email && (!emailPattern.test(email) || previous.some(row => row.email === email))) throw new Error('Choose a different, unsaved email.');
        if (!email) await assertIdle();
        io.stdout('AgentMux · Authorize the new Claude Code account in your browser.\n');
        const result = await runCommand(path, ['login', '--browser', ...(email ? ['--email',email] : [])],
          { cwd: homedir(), timeoutMs: 300000, maxOutput: 4096 });
        if (await identity() !== original) throw new Error('Unable to verify the original Claude Code login after registration.');
        const added = (await list()).filter(row => !previous.some(old => old.identity === row.identity));
        if (result.exitCode !== 0 || added.length !== 1 || (email && added[0].email !== email)) {
          throw new Error('No matching new Claude Code login confirmed. Check the account selected in your browser.');
        }
      } else if (await identity() !== original) throw new Error('Unable to verify the original Claude Code login after registration.');
      io.stdout('Login saved. Original Claude Code login verified.\n');
    },
  };
}
