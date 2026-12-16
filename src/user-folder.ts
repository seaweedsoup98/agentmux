// Imported first by the entry point: before any other module reads the user folder.
import { leaveAgyLogin } from './agy-login.js';

if (process.platform === 'win32') leaveAgyLogin();
