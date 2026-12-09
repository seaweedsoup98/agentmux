import assert from 'node:assert/strict';
import test from 'node:test';
import { NeedsInputError, resolveSelection } from '../src/model-policy.js';
import { ToolError } from '../src/tool-error.js';
import type { AgentRegistry } from '../src/agents.js';
import { claudeStaticCatalog } from '../src/agent-catalog.js';

const at = new Date().toISOString();
const choice = (value: string) => ({ value, name: value });

function registry(): AgentRegistry {
  return {
    version: 1,
    agents: {
      codex: {
        id: 'codex', kind: 'codex', enabled: true, transport: 'app-server', defaults: { model: 'gpt-big', thoughtLevel: 'xhigh' }, registeredAt: at, updatedAt: at,
        catalog: { models: [choice('gpt-big'), choice('gpt-mini')], thoughtLevels: ['low', 'medium', 'high', 'xhigh'].map(choice),
          modelThoughtLevels: { 'gpt-big': ['low', 'medium', 'high', 'xhigh'], 'gpt-mini': ['low', 'medium'] }, modes: [], current: {}, configIds: {}, observedAt: at },
      },
      claude: { id: 'claude', kind: 'claude', enabled: true, transport: 'cli', defaults: {}, registeredAt: at, updatedAt: at, catalog: claudeStaticCatalog(at) },
    },
  } as AgentRegistry;
}

const reason = (fn: () => unknown) => {
  try { fn(); } catch (error) { if (error instanceof NeedsInputError) return error.items[0]; throw error; }
  return undefined;
};

test('a Codex effort is checked against the chosen model, not the union of all models', () => {
  assert.equal(resolveSelection(registry(), 'codex', { model: 'gpt-big', effort: 'high' }).thoughtLevel, 'high');
  const asked = reason(() => resolveSelection(registry(), 'codex', { model: 'gpt-mini', effort: 'high' }));
  assert.equal(asked?.reason, 'thought_level_unknown');
  assert.deepEqual(asked?.thoughtLevels, ['low', 'medium']);
  const unknown = reason(() => resolveSelection(registry(), 'codex', { model: 'gpt-mini', effort: 'ludicrous' }));
  assert.deepEqual(unknown?.thoughtLevels, ['low', 'medium'], 'an unknown level lists what this model offers');
});

test('a default level the model does not support is left to the model', () => {
  const picked = resolveSelection(registry(), 'codex', { model: 'gpt-mini' });
  assert.equal(picked.model, 'gpt-mini');
  assert.equal(picked.thoughtLevel, undefined);
  assert.equal(resolveSelection(registry(), 'codex', {}).thoughtLevel, 'xhigh');
});

test('a full Claude model id goes through; an informal unknown name is still asked back', () => {
  assert.equal(resolveSelection(registry(), 'claude', { model: 'claude-opus-9-1' }).model, 'claude-opus-9-1');
  assert.equal(resolveSelection(registry(), 'claude', { model: 'claude-sonnet-9-1-20270101' }).model, 'claude-sonnet-9-1-20270101');
  assert.equal(reason(() => resolveSelection(registry(), 'claude', { model: 'claude-turbo' }))?.reason, 'model_unknown');
  assert.equal(reason(() => resolveSelection(registry(), 'codex', { model: 'claude-opus-9-1' }))?.reason, 'model_unknown');
});

test('an AGY model without thought levels drops a default level and asks back a named one', () => {
  const reg = registry();
  reg.agents.antigravity = {
    id: 'antigravity', kind: 'antigravity', enabled: true, transport: 'acp',
    // The registry this replaces stored exactly this pair, which AGY rejects at launch.
    defaults: { model: 'gemini-pro-orchestrator-neon', thoughtLevel: 'xhigh' }, registeredAt: at, updatedAt: at,
    catalog: { models: [choice('gemini-4-neon'), choice('gemini-pro-orchestrator-neon')], thoughtLevels: ['low', 'medium', 'high', 'xhigh'].map(choice),
      modelThoughtLevels: { 'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'], 'gemini-pro-orchestrator-neon': [] },
      modes: [], current: {}, configIds: { model: 'model', thoughtLevel: 'thought_level' }, observedAt: at },
  } as AgentRegistry['agents'][string];
  const picked = resolveSelection(reg, 'antigravity', {});
  assert.deepEqual([picked.model, picked.thoughtLevel], ['gemini-pro-orchestrator-neon', undefined]);
  const asked = reason(() => resolveSelection(reg, 'antigravity', { effort: 'high' }));
  assert.equal(asked?.reason, 'thought_level_unknown');
  assert.deepEqual(asked?.thoughtLevels, []);
  assert.match(asked?.message ?? '', /has no thought-level setting/);
  assert.equal(resolveSelection(reg, 'antigravity', { model: 'gemini-4-neon', effort: 'xhigh' }).thoughtLevel, 'xhigh');
  const other = reason(() => resolveSelection(reg, 'antigravity', { effort: 'ludicrous' }));
  assert.match(other?.message ?? '', /has no thought-level setting/, 'any named level on a model without levels gets the same answer');
});

test('an informal level matches the model\'s own levels before the union', () => {
  const reg = registry();
  const codex = reg.agents.codex!;
  codex.catalog!.thoughtLevels = ['low', 'medium', 'high', 'xhigh', 'max'].map(choice);
  codex.catalog!.modelThoughtLevels = { 'gpt-big': ['low', 'medium', 'high', 'xhigh'], 'gpt-mini': ['low', 'max'] };
  assert.equal(resolveSelection(reg, 'codex', { model: 'gpt-big', effort: 'extra' }).thoughtLevel, 'xhigh');
  assert.equal(resolveSelection(reg, 'codex', { model: 'gpt-mini', effort: 'max' }).thoughtLevel, 'max');
});

test('role defaults apply only on an exact case-insensitive trimmed match, never by substring', () => {
  const reg = registry();
  reg.roleDefaults = { review: { thoughtLevel: 'low' }, reviewer: { thoughtLevel: 'medium' } };
  assert.equal(resolveSelection(reg, 'codex', { role: 'preview builder' }).thoughtLevel, 'xhigh');
  assert.equal(resolveSelection(reg, 'codex', { role: 'code reviewer' }).thoughtLevel, 'xhigh');
  assert.equal(resolveSelection(reg, 'codex', { role: '  Review  ' }).thoughtLevel, 'low');
  assert.equal(resolveSelection(reg, 'codex', { role: 'REVIEWER' }).thoughtLevel, 'medium');
});

test('unregistered agent returns needs_input and platform messages omit tray outside win32', () => {
  const reg = registry();
  const asked = reason(() => resolveSelection(reg, 'antigravity', {}, 'linux'));
  assert.equal(asked?.reason, 'agent_not_registered');
  assert.deepEqual(asked?.candidates, []);
  assert.match(asked?.message ?? '', /agentmux agents register antigravity --model <name>/);
  assert.doesNotMatch(asked?.message ?? '', /tray/i);

  const askedWin = reason(() => resolveSelection(reg, 'antigravity', {}, 'win32'));
  assert.equal(askedWin?.reason, 'agent_not_registered');
  assert.match(askedWin?.message ?? '', /tray/i);

  reg.agents.codex!.enabled = false;
  assert.throws(() => resolveSelection(reg, 'codex', {}, 'linux'), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, 'AGENT_DISABLED');
    assert.doesNotMatch(err.message, /tray/i);
    return true;
  });

  reg.agents.codex!.enabled = true;
  reg.agents.codex!.defaults = {};
  const unsetLinux = reason(() => resolveSelection(reg, 'codex', {}, 'linux'));
  assert.equal(unsetLinux?.reason, 'model_unset');
  assert.doesNotMatch(unsetLinux?.message ?? '', /tray/i);

  reg.agents.codex!.catalog = { models: [], thoughtLevels: [], modes: [], current: {}, configIds: {}, observedAt: at };
  const unavailableLinux = reason(() => resolveSelection(reg, 'codex', {}, 'linux'));
  assert.equal(unavailableLinux?.reason, 'catalog_unavailable');
  assert.doesNotMatch(unavailableLinux?.message ?? '', /tray/i);
});
