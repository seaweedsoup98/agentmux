/** The tray starts through WMI, outside the job of the app that ran setup or update, and directly
 * when WMI is unavailable or does not start it. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startOutsideJobs, type ProcessStarters } from '../src/install/windows.js';

function starters(wmi: () => Promise<string>): { start: ProcessStarters; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    start: {
      wmi: async (exe, cwd) => { calls.push('wmi ' + exe + ' in ' + cwd); return wmi(); },
      direct: (exe, cwd) => { calls.push('direct ' + exe + ' in ' + cwd); },
    },
  };
}

test('the tray starts through WMI and not also directly', async () => {
  const { start, calls } = starters(async () => '0\r\n');
  assert.equal(await startOutsideJobs('C:\\t\\agentmux-tray.exe', 'C:\\t', start), 'wmi');
  assert.deepEqual(calls, ['wmi C:\\t\\agentmux-tray.exe in C:\\t']);
});

test('the tray starts directly when WMI fails or does not start it', async () => {
  for (const wmi of [async () => '9', async () => '', async (): Promise<string> => { throw new Error('WMI service stopped'); }]) {
    const { start, calls } = starters(wmi);
    assert.equal(await startOutsideJobs('C:\\t\\agentmux-tray.exe', 'C:\\t', start), 'direct');
    assert.deepEqual(calls, ['wmi C:\\t\\agentmux-tray.exe in C:\\t', 'direct C:\\t\\agentmux-tray.exe in C:\\t']);
  }
});
