import assert from 'node:assert/strict';
import test from 'node:test';
import { accessFor, ceilingPolicy } from '../src/permissions.js';
import type { PermissionRequest } from '../src/transport.js';

const options = [
  { optionId: 'accept', name: 'Allow', kind: 'allow_once' as const },
  { optionId: 'decline', name: 'Reject', kind: 'reject_once' as const },
];

test('sandbox escalations need full access even when the tool kind implies less', () => {
  const edit: PermissionRequest = { toolCall: { toolCallId: '1', kind: 'edit' }, options };
  const escalated: PermissionRequest = { ...edit, requires: 'full' };
  assert.equal(accessFor(edit), 'workspace-write');
  assert.equal(accessFor(escalated), 'full');
  // A workspace-write worker's own edit goes to the parent; an escalation is rejected automatically.
  assert.equal(ceilingPolicy('workspace-write', edit), undefined);
  assert.deepEqual(ceilingPolicy('workspace-write', escalated)?.decision, { outcome: 'selected', optionId: 'decline' });
  assert.deepEqual(ceilingPolicy('full', escalated)?.decision, { outcome: 'selected', optionId: 'accept' });
});

test('mode switches need full access, and paths outside the workspace are detected', async () => {
  const { requiredAccess, outsideWorkspace, isRejectKind } = await import('../src/permissions.js');
  assert.equal(requiredAccess('switch_mode'), 'full');
  assert.equal(requiredAccess('read'), 'read-only');
  const root = process.platform === 'win32' ? 'C:/work/repo' : '/work/repo';
  assert.equal(outsideWorkspace(root, [{ path: 'src/a.ts' }]), false);
  assert.equal(outsideWorkspace(root, [{ path: '../other/a.ts' }]), true);
  assert.equal(outsideWorkspace(root, [{ path: process.platform === 'win32' ? 'D:/x.txt' : '/etc/passwd' }]), true);
  assert.equal(outsideWorkspace(root, undefined), false);
  // Unknown option kinds count as approvals, so the access check always applies to them.
  assert.equal(isRejectKind('approve_session'), false);
  assert.equal(isRejectKind('reject_always'), true);
});
