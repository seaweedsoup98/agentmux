import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mergeCatalog,
  modeForAccess,
  parseCatalog,
  resolveModelName,
  resolveThoughtLevel,
  tokens,
  type AgentCatalog,
  type NameResolution,
} from '../src/acp/catalog.js';
// @ts-expect-error plain JavaScript fixture shared with the fake ACP agent
import { agySessionNew, codexSessionNew, legacySessionNew } from './fixtures/acp-catalogs.mjs';

const agy = parseCatalog(agySessionNew(), 'test');
const codex = parseCatalog(codexSessionNew(), 'test');

function resolved(result: NameResolution): { model: string; thoughtLevel?: string } {
  assert.equal(result.status, 'resolved', 'expected a resolved name, got ' + JSON.stringify(result));
  if (result.status !== 'resolved') throw new Error('unreachable');
  return { model: result.model.value, ...(result.thoughtLevel ? { thoughtLevel: result.thoughtLevel.value } : {}) };
}

function candidates(result: NameResolution, status: 'ambiguous' | 'unknown'): string[] {
  assert.equal(result.status, status, 'expected ' + status + ', got ' + JSON.stringify(result));
  if (result.status === 'resolved') throw new Error('unreachable');
  return result.candidates.map((c) => c.value);
}

// ---------------------------------------------------------------------------
// Parsing real session/new shapes

test('parses the agy 1.5.21 session/new catalog from configOptions, not the legacy state', () => {
  assert.deepEqual(agy.models.map((m) => m.value), [
    'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5', 'claude-sonnet-5-5',
  ]);
  assert.deepEqual(agy.thoughtLevels.map((l) => l.value), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(agy.modes.map((m) => m.value), ['default', 'accept-edits', 'auto', 'plan']);
  assert.deepEqual(agy.current, { model: 'gemini-4-neon', thoughtLevel: 'high', mode: 'default' });
  assert.deepEqual(agy.configIds, { model: 'model', thoughtLevel: 'thought_level', mode: 'mode' });
  assert.ok(!agy.legacyModelState);
  assert.ok(!agy.legacyModeState);
  assert.equal(agy.observedAt, 'test');
});

test('parses the codex-acp 2.13.0 catalog and ignores collaboration_mode', () => {
  assert.deepEqual(codex.models.map((m) => m.value), ['gpt-6.2-astra', 'gpt-6-luna', 'gpt-5.6-luna']);
  assert.deepEqual(codex.thoughtLevels, []);
  assert.deepEqual(codex.modes.map((m) => m.value), ['read-only', 'workspace-write', 'agent', 'agent-full-access']);
  assert.equal(codex.modes[1].name, 'Workspace access');
  assert.equal(codex.modes[0].description, 'Read files; ask before edits or commands');
  assert.deepEqual(codex.configIds, { mode: 'mode', model: 'model' });
  assert.deepEqual(codex.current, { mode: 'agent', model: 'gpt-6.2-astra' });
});

test('prefers the option whose ID names the slot when several options share a category', () => {
  const raw = codexSessionNew();
  const collaboration = raw.configOptions.find((o: any) => o.id === 'collaboration_mode');
  collaboration.category = 'mode';
  raw.configOptions.unshift(raw.configOptions.splice(raw.configOptions.indexOf(collaboration), 1)[0]);
  const catalog = parseCatalog(raw);
  assert.equal(catalog.configIds.mode, 'mode');
  assert.deepEqual(catalog.modes.map((m) => m.value), ['read-only', 'workspace-write', 'agent', 'agent-full-access']);
  assert.equal(catalog.current.mode, 'agent');
});

test('falls back to the legacy model and mode state', () => {
  const catalog = parseCatalog(legacySessionNew());
  assert.equal(catalog.legacyModelState, true);
  assert.equal(catalog.legacyModeState, true);
  assert.deepEqual(catalog.models.map((m) => m.value), [
    'gpt-6.2-astra[medium]', 'gpt-6.2-astra[high]', 'gpt-6-luna[medium]', 'gpt-6-luna[high]', 'gpt-5.6-luna[high]',
  ]);
  assert.equal(catalog.current.model, 'gpt-6.2-astra[medium]');
  assert.equal(catalog.current.mode, 'agent');
  assert.deepEqual(catalog.configIds, {});
});

test('flattens grouped select options and skips malformed entries', () => {
  const catalog = parseCatalog({
    configOptions: [
      null,
      { id: 'broken', type: 'boolean', currentValue: true },
      {
        id: 'model', category: 'model', type: 'select', currentValue: 'b',
        options: [{ group: 'One', name: 'One', options: [{ value: 'a', name: 'A' }, { name: 'no value' }] }, { value: 'b' }, 7],
      },
    ],
  });
  assert.deepEqual(catalog.models, [{ value: 'a', name: 'A' }, { value: 'b', name: 'b' }]);
  assert.equal(catalog.current.model, 'b');
});

test('parses empty or invalid results to an empty catalog', () => {
  for (const value of [undefined, null, 'x', {}, { configOptions: 'no' }]) {
    const catalog = parseCatalog(value);
    assert.deepEqual([catalog.models, catalog.thoughtLevels, catalog.modes, catalog.current, catalog.configIds], [[], [], [], {}, {}]);
  }
});

test('mergeCatalog drops the thought level when an update reports a model without one', () => {
  const [model, , mode] = agySessionNew().configOptions;
  const orchestrator = parseCatalog({ configOptions: [{ ...model, currentValue: 'gemini-pro-orchestrator-neon' }, mode] }, 'later');
  const merged = mergeCatalog(agy, orchestrator);
  assert.equal(merged.current.model, 'gemini-pro-orchestrator-neon');
  assert.deepEqual(merged.thoughtLevels, []);
  assert.equal(merged.configIds.thoughtLevel, undefined);
  assert.equal(merged.current.thoughtLevel, undefined);
  // Switching back reports the option again.
  const back = mergeCatalog(merged, agy);
  assert.equal(back.configIds.thoughtLevel, 'thought_level');
  assert.equal(back.thoughtLevels.length, 4);
});

test('mergeCatalog keeps slots an update does not mention', () => {
  const update = parseCatalog({ configOptions: [agySessionNew().configOptions[1]] }, 'later');
  update.current.thoughtLevel = 'low';
  const merged = mergeCatalog(agy, update);
  assert.equal(merged.models.length, 8);
  assert.equal(merged.modes.length, 4);
  assert.equal(merged.current.thoughtLevel, 'low');
  assert.equal(merged.current.model, 'gemini-4-neon');
  assert.equal(merged.observedAt, 'later');
  assert.equal(mergeCatalog(undefined, update), update);
});

// ---------------------------------------------------------------------------
// Tokens

test('tokenizes versions, separators and fused names', () => {
  assert.deepEqual(tokens('claude-opus-5-5'), ['claude', 'opus', '5.5']);
  assert.deepEqual(tokens('Opus 5-5'), ['opus', '5.5']);
  assert.deepEqual(tokens('gpt6.2-astra'), ['gpt', '6.2', 'astra']);
  assert.deepEqual(tokens('gpt-6-luna[high]'), ['gpt', '6', 'luna', 'high']);
  assert.deepEqual(tokens('Orchestrator (Neon)'), ['orchestrator', 'neon']);
  // A date stamp is not part of the version number.
  assert.deepEqual(tokens('claude-opus-4-5-20251101'), ['claude', 'opus', '4.5', '20251101']);
});

// ---------------------------------------------------------------------------
// Informal model names: agy

test('agy: exact IDs and display names resolve', () => {
  for (const model of agy.models) {
    assert.deepEqual(resolved(resolveModelName(model.value, agy)), { model: model.value });
    assert.deepEqual(resolved(resolveModelName(model.name, agy)), { model: model.value });
  }
  assert.deepEqual(resolved(resolveModelName('  GEMINI_4_NEON ', agy)), { model: 'gemini-4-neon' });
});

test('agy: short names resolve to the plain model, not a variant with extra words', () => {
  assert.deepEqual(resolved(resolveModelName('neon', agy)), { model: 'gemini-4-neon' });
  assert.deepEqual(resolved(resolveModelName('carbon', agy)), { model: 'gemini-4-carbon' });
  assert.deepEqual(resolved(resolveModelName('hydrogen', agy)), { model: 'gemini-4-hydrogen' });
  assert.deepEqual(resolved(resolveModelName('gemini 4 neon', agy)), { model: 'gemini-4-neon' });
  assert.deepEqual(resolved(resolveModelName('4 carbon', agy)), { model: 'gemini-4-carbon' });
  assert.deepEqual(resolved(resolveModelName('orchestrator neon', agy)), { model: 'gemini-pro-orchestrator-neon' });
  assert.deepEqual(resolved(resolveModelName('orchestrator argon', agy)), { model: 'gemini-pro-orchestrator-argon' });
  assert.deepEqual(resolved(resolveModelName('orchestrator carbon', agy)), { model: 'gemini-pro-orchestrator' });
});

test('agy: model and thought level are split', () => {
  assert.deepEqual(resolved(resolveModelName('agy gemini 4 carbon high', agy)), { model: 'gemini-4-carbon', thoughtLevel: 'high' });
  assert.deepEqual(resolved(resolveModelName('neon low', agy)), { model: 'gemini-4-neon', thoughtLevel: 'low' });
  assert.deepEqual(resolved(resolveModelName('Gemini 4 Neon (Medium)', agy)), { model: 'gemini-4-neon', thoughtLevel: 'medium' });
  assert.deepEqual(resolved(resolveModelName('opus extra', agy)), { model: 'claude-opus-5-5', thoughtLevel: 'xhigh' });
  assert.deepEqual(resolved(resolveModelName('opus max', agy)), { model: 'claude-opus-5-5', thoughtLevel: 'xhigh' });
  assert.deepEqual(resolved(resolveModelName('opus extra high', agy)), { model: 'claude-opus-5-5', thoughtLevel: 'xhigh' });
  assert.deepEqual(resolved(resolveModelName('opus x-high', agy)), { model: 'claude-opus-5-5', thoughtLevel: 'xhigh' });
  assert.deepEqual(resolved(resolveModelName('gemini-4-carbon-xhigh', agy)), { model: 'gemini-4-carbon', thoughtLevel: 'xhigh' });
});

test('agy: Claude names with and without vendor words and versions', () => {
  assert.deepEqual(resolved(resolveModelName('opus', agy)), { model: 'claude-opus-5-5' });
  assert.deepEqual(resolved(resolveModelName('claude opus 5.5', agy)), { model: 'claude-opus-5-5' });
  assert.deepEqual(resolved(resolveModelName('opus 5-5', agy)), { model: 'claude-opus-5-5' });
  assert.deepEqual(resolved(resolveModelName('Opus 5.5', agy)), { model: 'claude-opus-5-5' });
  assert.deepEqual(resolved(resolveModelName('agy claude sonnet', agy)), { model: 'claude-sonnet-5-5' });
});

test('agy: version numbers must match; a wrong version is unknown with the closest candidates', () => {
  const near = candidates(resolveModelName('opus 4.5', agy), 'unknown');
  assert.equal(near[0], 'claude-opus-5-5');
  assert.ok(!near.includes('gemini-4-neon'), 'unrelated models are not offered: ' + near.join(', '));
  assert.equal(candidates(resolveModelName('claude opus 4.5', agy), 'unknown')[0], 'claude-opus-5-5');
  assert.equal(resolveModelName('opus 5', agy).status, 'unknown');
  assert.equal(resolveModelName('opus 5.5.1', agy).status, 'unknown');
  assert.equal(resolveModelName('gemini 3 neon', agy).status, 'unknown');
  assert.equal(resolveModelName('gemini 4.5 neon', agy).status, 'unknown');
});

test('agy: ambiguous names list every candidate and are never guessed', () => {
  assert.deepEqual(candidates(resolveModelName('orchestrator', agy), 'ambiguous').sort(), [
    'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon',
  ]);
  assert.deepEqual(candidates(resolveModelName('claude', agy), 'ambiguous').sort(), ['claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.ok(candidates(resolveModelName('gemini 4', agy), 'ambiguous').length === 3);
  assert.ok(candidates(resolveModelName('gemini', agy), 'ambiguous').length === 6);
});

test('sonnet is ambiguous when two Sonnet versions exist', () => {
  const two: AgentCatalog = {
    ...agy,
    models: [...agy.models, { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' }],
  };
  assert.deepEqual(candidates(resolveModelName('sonnet', two), 'ambiguous').sort(), ['claude-sonnet-4-6', 'claude-sonnet-5-5']);
  assert.deepEqual(candidates(resolveModelName('claude sonnet high', two), 'ambiguous').sort(), ['claude-sonnet-4-6', 'claude-sonnet-5-5']);
  assert.deepEqual(resolved(resolveModelName('sonnet 4.6', two)), { model: 'claude-sonnet-4-6' });
  assert.deepEqual(resolved(resolveModelName('sonnet 4-6 high', two)), { model: 'claude-sonnet-4-6', thoughtLevel: 'high' });
  assert.deepEqual(resolved(resolveModelName('sonnet 5.5', two)), { model: 'claude-sonnet-5-5' });
});

test('agy: unknown names return the nearest candidates, or the whole catalog', () => {
  assert.deepEqual(candidates(resolveModelName('neon argon', agy), 'unknown').sort(), [
    'gemini-4-neon', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon',
  ]);
  assert.deepEqual(candidates(resolveModelName('codex 6 luna turbo', codex), 'unknown'), ['gpt-6-luna', 'gpt-5.6-luna']);
  const none = candidates(resolveModelName('llama 9', agy), 'unknown');
  assert.equal(none.length, 8);
  assert.equal(resolveModelName('', agy).status, 'unknown');
  assert.equal(resolveModelName('high', agy).status, 'unknown');
  assert.deepEqual(resolveModelName('neon', { models: [], thoughtLevels: [] }), { status: 'unknown', candidates: [] });
});

// ---------------------------------------------------------------------------
// Informal model names: codex

test('codex: informal names resolve with vendor words optional', () => {
  assert.deepEqual(resolved(resolveModelName('codex 6 luna', codex)), { model: 'gpt-6-luna' });
  assert.deepEqual(resolved(resolveModelName('6.2 astra', codex)), { model: 'gpt-6.2-astra' });
  assert.deepEqual(resolved(resolveModelName('astra', codex)), { model: 'gpt-6.2-astra' });
  assert.deepEqual(resolved(resolveModelName('GPT-6.2-Astra', codex)), { model: 'gpt-6.2-astra' });
  assert.deepEqual(resolved(resolveModelName('gpt 5.6 luna', codex)), { model: 'gpt-5.6-luna' });
  assert.deepEqual(resolved(resolveModelName('5-6 luna', codex)), { model: 'gpt-5.6-luna' });
  assert.deepEqual(resolved(resolveModelName('openai gpt 6 luna', codex)), { model: 'gpt-6-luna' });
});

test('codex: version mismatches and ambiguity are reported, not guessed', () => {
  assert.deepEqual(candidates(resolveModelName('luna', codex), 'ambiguous').sort(), ['gpt-5.6-luna', 'gpt-6-luna']);
  const near = candidates(resolveModelName('6.1 astra', codex), 'unknown');
  assert.equal(near[0], 'gpt-6.2-astra');
  assert.equal(resolveModelName('codex 6.2 luna', codex).status, 'unknown');
  assert.equal(resolveModelName('codex 7 luna', codex).status, 'unknown');
});

test('codex: a reasoning word is not dropped when the agent has no thought level option', () => {
  // codex-acp 2.13.0 exposes no thought_level option: "high" cannot be applied, so it is not silently ignored.
  assert.equal(resolveModelName('codex 6 luna high', codex).status, 'unknown');
  const legacy = parseCatalog(legacySessionNew());
  assert.deepEqual(resolved(resolveModelName('codex 6 luna high', legacy)), { model: 'gpt-6-luna[high]' });
  assert.deepEqual(resolved(resolveModelName('gpt-6-luna[high]', legacy)), { model: 'gpt-6-luna[high]' });
  assert.deepEqual(candidates(resolveModelName('6 luna', legacy), 'ambiguous').sort(), ['gpt-6-luna[high]', 'gpt-6-luna[medium]']);
  assert.deepEqual(resolved(resolveModelName('astra medium', legacy)), { model: 'gpt-6.2-astra[medium]' });
});

// ---------------------------------------------------------------------------
// Thought levels

test('resolveThoughtLevel understands informal levels', () => {
  const level = (input: string) => resolveThoughtLevel(input, agy)?.value;
  assert.equal(level('high'), 'high');
  assert.equal(level('HIGH'), 'high');
  assert.equal(level('hi'), 'high');
  assert.equal(level('Low'), 'low');
  assert.equal(level('med'), 'medium');
  assert.equal(level('medium'), 'medium');
  assert.equal(level('extra'), 'xhigh');
  assert.equal(level('Extra'), 'xhigh');
  assert.equal(level('max'), 'xhigh');
  assert.equal(level('xhigh'), 'xhigh');
  assert.equal(level('x-high'), 'xhigh');
  assert.equal(level('extra high'), 'xhigh');
  assert.equal(level('very high'), 'xhigh');
  assert.equal(level('minimal'), undefined, 'no minimal level exists, so it is not guessed');
  assert.equal(level('turbo'), undefined);
  assert.equal(level(''), undefined);
  assert.equal(resolveThoughtLevel('high', codex), undefined);
});

test('resolveThoughtLevel prefers a level that literally exists over an alias', () => {
  const withMax = { thoughtLevels: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'X-High' }, { value: 'max', name: 'Max' }] };
  assert.equal(resolveThoughtLevel('max', withMax)?.value, 'max');
  assert.equal(resolveThoughtLevel('extra', withMax)?.value, 'xhigh');
  assert.equal(resolveThoughtLevel('x high', withMax)?.value, 'xhigh');
});

// ---------------------------------------------------------------------------
// Access -> mode

test('modeForAccess maps AgentMux access to agy modes', () => {
  assert.equal(modeForAccess('read-only', agy.modes)?.value, 'plan');
  assert.equal(modeForAccess('workspace-write', agy.modes)?.value, 'accept-edits');
  assert.equal(modeForAccess('full', agy.modes)?.value, 'auto');
});

test('modeForAccess maps AgentMux access to codex-acp modes', () => {
  assert.equal(modeForAccess('read-only', codex.modes)?.value, 'read-only');
  assert.equal(modeForAccess('workspace-write', codex.modes)?.value, 'workspace-write');
  assert.equal(modeForAccess('full', codex.modes)?.value, 'agent-full-access');
});

test('modeForAccess maps claude-agent-acp style modes', () => {
  const modes = [
    { value: 'default', name: 'Default' }, { value: 'acceptEdits', name: 'Accept Edits' },
    { value: 'plan', name: 'Plan Mode' }, { value: 'bypassPermissions', name: 'Bypass Permissions' },
  ];
  assert.equal(modeForAccess('read-only', modes)?.value, 'plan');
  assert.equal(modeForAccess('workspace-write', modes)?.value, 'acceptEdits');
  assert.equal(modeForAccess('full', modes)?.value, 'bypassPermissions');
});

test('modeForAccess never maps a restricted access to a full-access mode', () => {
  const modes = [{ value: 'agent-full-access', name: 'Full access' }, { value: 'agent', name: 'Agent' }];
  assert.equal(modeForAccess('workspace-write', modes)?.value, 'agent');
  assert.equal(modeForAccess('workspace-write', [{ value: 'agent-full-access', name: 'Full access' }]), undefined);
  assert.equal(modeForAccess('read-only', [{ value: 'yolo-plan', name: 'Plan without asking (yolo)' }]), undefined);
  assert.equal(modeForAccess('workspace-write', [{ value: 'bypassPermissions', name: 'Bypass' }, { value: 'default', name: 'Default' }])?.value, 'default');
  assert.equal(modeForAccess('read-only', []), undefined);
});

test('never guesses across families, model tiers or variant suffixes (review cases)', () => {
  const multi = { models: [
    { value: 'gemini-3-pro', name: 'Gemini 3 Pro' }, { value: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
    { value: 'gpt-4o', name: 'GPT-4o' }, { value: 'claude-sonnet-4.5-1m', name: 'Claude Sonnet 4.5 (1M)' },
  ], thoughtLevels: [{ value: 'low', name: 'Low' }, { value: 'xhigh', name: 'Extra high' }] };
  assert.equal(resolveModelName('claude 3 pro', multi).status, 'unknown');
  assert.equal(resolveModelName('gpt 4', multi).status, 'unknown');
  assert.equal(resolveModelName('claude sonnet 1', multi).status, 'unknown');
  assert.equal(resolveModelName('claude sonnet 41m', multi).status, 'unknown');
  assert.deepEqual(resolved(resolveModelName('gpt 4o', multi)), { model: 'gpt-4o' });
  assert.deepEqual(resolved(resolveModelName('sonnet 4.5 1m', multi)), { model: 'claude-sonnet-4.5-1m' });
  const codex = { models: [{ value: 'gpt-5.2-codex', name: 'gpt-5.2-codex' }, { value: 'gpt-6-luna', name: 'GPT-6 Luna' }],
    thoughtLevels: [{ value: 'low', name: 'Low' }, { value: 'xhigh', name: 'Extra high' }] };
  assert.equal(resolveModelName('gpt-5.2-codex-max', codex).status, 'unknown');
  assert.equal(resolveModelName('gemini 6 luna', codex).status, 'unknown');
  assert.deepEqual(resolved(resolveModelName('6 luna max', codex)), { model: 'gpt-6-luna', thoughtLevel: 'xhigh' });
  assert.equal(resolveModelName('6 luna ultra', codex).status, 'unknown');
});
