import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { answerPermission, outsideWorkspace, type PermissionContext } from '../src/permissions.js';
import type { PermissionRequest } from '../src/transport.js';
import type { AccessMode } from '../src/types.js';

const root = process.platform === 'win32' ? 'C:/work/repo' : '/work/repo';
const outside = process.platform === 'win32' ? 'D:/elsewhere/x.txt' : '/elsewhere/x.txt';
const options = [
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
];

function request(kind: string | undefined, extra: Partial<PermissionRequest['toolCall']> = {}, opts = options): PermissionRequest {
  return { toolCall: { toolCallId: '1', ...(kind ? { kind } : {}), ...extra }, options: opts };
}

function answer(access: AccessMode, req: PermissionRequest, sandboxedCommands = false) {
  const ctx: PermissionContext = { access, cwd: root, sandboxedCommands };
  return answerPermission(ctx, req);
}

const LEVELS: AccessMode[] = ['read-only', 'workspace-write', 'full'];

/** Expected allow (true) or deny (false) at read-only, workspace-write, full. */
const CASES: [string, PermissionRequest, [boolean, boolean, boolean], boolean?][] = [
  ['a read inside the workspace', request('read', { locations: [{ path: 'src/a.ts' }] }), [true, true, true]],
  ['a search without locations', request('search'), [true, true, true]],
  ['a fetch', request('fetch'), [true, true, true]],
  ['an AgentMux tool', request('other', { rawInput: { ServerName: 'agentmux', ToolName: 'message_send' } }), [true, true, true]],
  ['another MCP server', request('other', { rawInput: { ServerName: 'github', ToolName: 'create_issue' } }), [false, false, true]],
  ['a server name that only contains agentmux', request('other', { rawInput: { ServerName: 'agentmux-evil' } }), [false, false, true]],
  ['an AgentMux tool named the Claude Code way', request('other', { title: 'mcp__agentmux__list' }), [true, true, true]],
  ['another server named the Claude Code way', request('other', { title: 'mcp__agentmux_evil__list' }), [false, false, true]],
  ['an edit inside the workspace', request('edit', { locations: [{ path: 'src/a.ts' }] }), [false, true, true]],
  ['a delete inside the workspace', request('delete', { locations: [{ path: 'old.txt' }] }), [false, true, true]],
  ['an edit with unknown paths', request('edit'), [false, false, true]],
  ['an edit outside the workspace', request('edit', { locations: [{ path: outside }] }), [false, false, true]],
  ['a read outside the workspace', request('read', { locations: [{ path: '../other/a.ts' }] }), [false, false, true]],
  ['a command of a sandboxed agent', request('execute'), [false, true, true], true],
  ['a command of an agent without a sandbox', request('execute'), [false, false, true], false],
  ['a sandbox escape', request('execute', { rawInput: { CommandLine: 'ls', BypassSandbox: true } }), [false, false, true], true],
  ['a sandbox escape on a read', request('read', { rawInput: { BypassSandbox: true } }), [false, false, true]],
  ['a mode switch', request('switch_mode'), [false, false, true]],
  ['an unknown kind', request(undefined), [false, false, true]],
];

for (const [name, req, expected, sandboxed] of CASES) {
  test('answer rule: ' + name, () => {
    LEVELS.forEach((level, i) => {
      const result = answer(level, req, sandboxed ?? false);
      assert.equal(result.allowed, expected[i], level + ': ' + result.reason);
      assert.deepEqual(result.decision, { outcome: 'selected', optionId: expected[i] ? 'once' : 'no' }, level);
    });
  });
}

test('a lasting approval is chosen only at full access', () => {
  const lastingOnly = [options[1], options[2]];
  const read = request('read', {}, lastingOnly);
  const restricted = answer('workspace-write', read);
  assert.equal(restricted.allowed, false);
  assert.deepEqual(restricted.decision, { outcome: 'selected', optionId: 'no' });
  assert.deepEqual(answer('full', read).decision, { outcome: 'selected', optionId: 'always' });
});

test('a request without a rejection option is cancelled when denied', () => {
  const result = answer('read-only', request('edit', {}, [options[0]]));
  assert.equal(result.allowed, false);
  assert.deepEqual(result.decision, { outcome: 'cancelled' });
});

test('outsideWorkspace resolves relative paths, other drives and empty paths', () => {
  assert.equal(outsideWorkspace(root, [{ path: 'src/a.ts' }]), false);
  assert.equal(outsideWorkspace(root, [{ path: '../other/a.ts' }]), true);
  assert.equal(outsideWorkspace(root, [{ path: outside }]), true);
  assert.equal(outsideWorkspace(root, [{ path: '' }]), true);
  assert.equal(outsideWorkspace(root, []), false);
});

test('outsideWorkspace follows a link that points out of the workspace', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'agentmux-perm-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'repo');
  const secret = join(base, 'secret');
  mkdirSync(workspace); mkdirSync(secret);
  try { symlinkSync(secret, join(workspace, 'link'), 'junction'); } catch { t.skip('links unavailable'); return; }
  assert.equal(outsideWorkspace(workspace, [{ path: 'link/key.txt' }]), true);
  assert.equal(outsideWorkspace(workspace, [{ path: 'new/file.txt' }]), false);
});

test('outsideWorkspace follows a link whose target does not exist yet', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'agentmux-perm-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'repo');
  mkdirSync(workspace);
  // A folder junction needs no extra rights on Windows; elsewhere it is a plain link.
  try { symlinkSync(join(base, 'outside', 'dir'), join(workspace, 'dir'), 'junction'); } catch { t.skip('links unavailable'); return; }
  assert.equal(outsideWorkspace(workspace, [{ path: 'dir/new.txt' }]), true);
  try { symlinkSync(join(base, 'outside', 'new.txt'), join(workspace, 'out'), 'file'); } catch { return; }
  assert.equal(outsideWorkspace(workspace, [{ path: 'out' }]), true);
});
