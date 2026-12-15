// A second process reading a DPAPI-protected Codex credential: prints digests, never values.
import { createHash } from 'node:crypto';
import { CodexLoginStore } from '../../src/codex-login.js';
import { dpapiProtector } from '../../src/dpapi.js';

const [dir, id] = process.argv.slice(2);
const store = new CodexLoginStore({ dir, protector: dpapiProtector('agentmux/codex-plan-credential/v1') });
const credential = await store.read(id);
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
process.stdout.write(JSON.stringify({ subject: digest(credential.subject), access: digest(credential.access_token ?? '') }));
