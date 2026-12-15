import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error The verification script's verdict is plain JavaScript without type declarations.
import { codexSwitchVerdict } from '../scripts/codex-switch-verdict.mjs';

/** The verdict of scripts/verify-codex-account-switch.mjs on synthetic reports: no real account,
 * sign-in or Codex process is involved. Subjects are stand-in digests. */

const ids = ['plan-a', 'plan-b'];
const expectedSubjects = { 'plan-a': 'subject-a', 'plan-b': 'subject-b' };
const switchChecks = { distinctSavedSubjects: true, desktopLoginUnchanged: true, configUnchanged: true, authFileUntouchedObserved: false, userSelectionUntouched: true };
const restartChecks = { restoredInNewProcess: true, tokenRenewed: true, desktopLoginUnchanged: true, configUnchanged: true, authFileUntouchedObserved: true, userSelectionUntouched: true };
const verified = (label: string, subject = expectedSubjects[label as keyof typeof expectedSubjects]) => ({ label, identity: { verified: true, subject } });
const labelOnly = (label: string) => ({ label, identity: { verified: false } });

test('a cross-account run never passes on AgentMux\'s own account labels', () => {
  const v = codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: ['plan-a', 'plan-b', 'plan-a'].map(labelOnly), expectedSubjects });
  assert.equal(v.result, 'inconclusive');
  assert.equal(v.crossAccountIdentity, 'unverified');
  // One unverified turn is enough to withhold the pass.
  const partly = codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [verified('plan-a'), labelOnly('plan-b'), verified('plan-a')], expectedSubjects });
  assert.equal(partly.result, 'inconclusive');
  // Turns that never covered the second account prove nothing about switching.
  assert.equal(codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [verified('plan-a')], expectedSubjects }).result, 'inconclusive');
  assert.equal(codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [], expectedSubjects }).result, 'inconclusive');
  for (const order of [['plan-a', 'plan-b'], ['plan-b', 'plan-a', 'plan-b'], ['plan-a', 'plan-a', 'plan-b']]) {
    const turns = order.map(label => verified(label));
    assert.equal(codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns, expectedSubjects }).result, 'inconclusive');
  }
});

test('a cross-account run passes only with independently verified, matching and distinct identities', () => {
  const ok = codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [verified('plan-a'), verified('plan-b'), verified('plan-a')], expectedSubjects });
  assert.deepEqual(ok, { result: 'pass', crossAccountIdentity: 'verified' });
  // The label said plan-b, but plan-a's identity served the turn.
  const wrong = codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [verified('plan-a'), verified('plan-b', 'subject-a'), verified('plan-a')], expectedSubjects });
  assert.equal(wrong.result, 'fail');
  assert.equal(wrong.crossAccountIdentity, 'mismatch');
  // Two IDs that resolve to the same person are not a switch.
  const same = codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [verified('plan-a'), verified('plan-b', 'subject-a')], expectedSubjects: { 'plan-a': 'subject-a', 'plan-b': 'subject-a' } });
  assert.equal(same.result, 'fail');
});

test('a verified claim without a subject is not evidence, and the return to A is checked like every other turn', () => {
  const run = (last: object) => codexSwitchVerdict({ mode: 'switch', ids, checks: switchChecks, turns: [verified('plan-a'), verified('plan-b'), last], expectedSubjects });
  for (const identity of [undefined, { verified: true }, { verified: true, subject: '' }, { verified: 'true', subject: 'subject-a' }, { verified: false, subject: 'subject-a' }]) {
    const v = run({ label: 'plan-a', identity });
    assert.equal(v.result, 'inconclusive', JSON.stringify(identity));
    assert.equal(v.crossAccountIdentity, 'unverified');
  }
  // The label returned to plan-a while plan-b still served the turn.
  const stuck = run(verified('plan-a', 'subject-b'));
  assert.equal(stuck.result, 'fail');
  assert.equal(stuck.crossAccountIdentity, 'mismatch');
});

test('a false or missing required check fails the run in either mode', () => {
  for (const name of ['restoredInNewProcess', 'userSelectionUntouched', 'desktopLoginUnchanged', 'configUnchanged']) {
    for (const value of [false, undefined, 'not yet']) {
      const v = codexSwitchVerdict({ mode: 'restart', ids: ['plan-a'], checks: { ...restartChecks, [name]: value }, turns: [labelOnly('plan-a')], expectedSubjects });
      assert.equal(v.result, 'fail', name + '=' + String(value));
      assert.match(v.reason, new RegExp(name));
    }
  }
  for (const name of ['userSelectionUntouched', 'distinctSavedSubjects']) {
    const v = codexSwitchVerdict({ mode: 'switch', ids, checks: { ...switchChecks, [name]: false }, turns: [verified('plan-a'), verified('plan-b')], expectedSubjects });
    assert.equal(v.result, 'fail', name);
  }
  // A failed check wins over a missing identity: the run fails, not just inconclusive.
  assert.equal(codexSwitchVerdict({ mode: 'switch', ids, checks: { ...switchChecks, userSelectionUntouched: false }, turns: [labelOnly('plan-a')], expectedSubjects }).result, 'fail');
});

test('a single-account restart run needs no cross-account identity and passes on its checks', () => {
  const v = codexSwitchVerdict({ mode: 'restart', ids: ['plan-a'], checks: restartChecks, turns: [labelOnly('plan-a'), labelOnly('plan-a')], expectedSubjects });
  assert.deepEqual(v, { result: 'pass', crossAccountIdentity: 'not-required' });
  // The Codex app may renew its own login meanwhile: an observed auth-file change is not a failure.
  assert.equal(codexSwitchVerdict({ mode: 'restart', ids: ['plan-a'], checks: { ...restartChecks, authFileUntouchedObserved: false }, turns: [], expectedSubjects }).result, 'pass');
});
