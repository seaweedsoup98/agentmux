import assert from 'node:assert/strict';
import test from 'node:test';
import { NeedsInputError, resolveSelection } from '../src/model-policy.js';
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
