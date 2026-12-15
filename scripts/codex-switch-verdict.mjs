// The pass/fail rule of scripts/verify-codex-account-switch.mjs, kept free of I/O so it is tested
// on synthetic input (test/codex-switch-verdict.test.ts).
//
// The account label AgentMux records for a turn is AgentMux's own claim about which account it
// selected, so it is never proof of the ChatGPT identity that actually served the turn. A
// cross-account ("switch") pass needs, for every turn, an identity verified independently of
// AgentMux's selection, matching the subject saved for that label, with the two accounts distinct.
// Without that evidence the run is inconclusive, never a pass.

/** Checks that must be exactly true for a pass, per mode. Missing or false fails the run. */
export const REQUIRED_CHECKS = {
  restart: ['restoredInNewProcess', 'desktopLoginUnchanged', 'configUnchanged', 'userSelectionUntouched'],
  switch: ['distinctSavedSubjects', 'desktopLoginUnchanged', 'configUnchanged', 'userSelectionUntouched'],
};

/**
 * @param {{ mode: 'restart' | 'switch', ids: string[], checks: Record<string, unknown>,
 *   turns: { label: string, identity?: { verified: boolean, subject?: string } }[],
 *   expectedSubjects: Record<string, string> }} input
 *   `turns` and `expectedSubjects` carry subject digests: they are compared here and never printed.
 * @returns {{ result: 'pass' | 'fail' | 'inconclusive', reason?: string, crossAccountIdentity: 'verified' | 'unverified' | 'mismatch' | 'not-required' }}
 */
export function codexSwitchVerdict({ mode, ids, checks, turns, expectedSubjects }) {
  const required = REQUIRED_CHECKS[mode];
  if (!required) return { result: 'fail', reason: 'unknown mode', crossAccountIdentity: 'not-required' };
  const failed = required.filter((name) => checks[name] !== true);
  const identity = mode === 'switch' ? crossAccountIdentity(ids, turns, expectedSubjects) : 'not-required';
  if (failed.length) return { result: 'fail', reason: 'checks not passed: ' + failed.join(', '), crossAccountIdentity: identity };
  if (identity === 'mismatch') return { result: 'fail', reason: 'a turn was served by an identity other than the one saved for its account', crossAccountIdentity: identity };
  if (identity === 'unverified') {
    return { result: 'inconclusive', reason: 'the account of each turn was not verified independently of AgentMux\'s own label', crossAccountIdentity: identity };
  }
  return { result: 'pass', crossAccountIdentity: identity };
}

function crossAccountIdentity(ids, turns, expectedSubjects) {
  if (ids.length !== 2 || !turns.length) return 'unverified';
  const [a, b] = ids.map((id) => expectedSubjects[id]);
  if (!a || !b || a === b) return 'mismatch';
  const sequence = [ids[0], ids[1], ids[0]];
  if (turns.length !== sequence.length || turns.some((turn, index) => turn.label !== sequence[index])) return 'unverified';
  let unverified = false;
  for (const turn of turns) {
    const expected = expectedSubjects[turn.label];
    if (!expected) return 'mismatch';
    if (turn.identity?.verified !== true || typeof turn.identity.subject !== 'string' || !turn.identity.subject) { unverified = true; continue; }
    if (turn.identity.subject !== expected) return 'mismatch';
  }
  return unverified ? 'unverified' : 'verified';
}
