// Imported first by the entry point: before any other module reads the user folder or the Codex home.
import { leaveAgyLogin } from './agy-login.js';
import { leaveCodexLogin } from './codex-login.js';

if (process.platform === 'win32') {
  leaveAgyLogin();
  leaveCodexLogin();
}
