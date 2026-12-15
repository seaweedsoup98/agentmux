import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentCatalog } from '../src/acp/catalog.js';
import { CATALOG_VERSION } from '../src/agent-upkeep.js';
import { agentsSetDefault, storeRegistration } from '../src/agents-cli.js';
import { parseOrchestrator, validateOrchestrator } from '../src/orchestrator.js';

const levels = ['low', 'medium', 'high', 'xhigh'];
const models = [
  ['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
  ['gemini-5.1-carbon', 'Gemini 5.1 Carbon'], ['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'], ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
].map(([value, name]) => ({ value, name }));
const catalog: AgentCatalog = {
  models, thoughtLevels: levels.map((value) => ({ value, name: value })), modes: [], current: {}, configIds: {}, observedAt: '2026-01-01T00:00:00.000Z',
  modelThoughtLevels: Object.fromEntries(models.map(({ value }) => [value, value.includes('orchestrator') ? [] : value === 'gemini-4-hydrogen' ? ['low'] : levels])),
};
const config = { planner: 'Gemini 4 Carbon (Low)', executor: 'Gemini 4 Neon (Medium)' };

test('each planner family belongs to its own orchestrator model', () => {
  for (const [planner, model] of [
    ['Gemini 4 Neon (High)', 'gemini-pro-orchestrator-neon'], ['Gemini 4 Carbon (Low)', 'gemini-pro-orchestrator'],
    ['Gemini 5.1 Carbon (XHigh)', 'gemini-pro-orchestrator'], ['Claude Opus 5.5 (Medium)', 'gemini-pro-orchestrator-argon'],
  ]) {
    for (const executor of ['Gemini 4 Hydrogen (Low)', 'Gemini 4 Neon (XHigh)', 'Claude Sonnet 5.5 (High)']) {
      validateOrchestrator({ planner, executor }, model, catalog);
    }
    assert.throws(() => validateOrchestrator({ ...config, planner }, 'gemini-4-neon', catalog), /needs the default model/);
  }
});

test('rejects other roles, inexact names and efforts the model does not offer', () => {
  const check = (change: object) => () => validateOrchestrator({ ...config, ...change }, 'gemini-pro-orchestrator', catalog);
  assert.throws(check({ planner: 'Claude Sonnet 5.5 (Low)' }), /cannot be an orchestrator planner/);
  assert.throws(check({ executor: 'Gemini 4 Carbon (Low)' }), /cannot be an orchestrator executor/);
  assert.throws(check({ executor: 'Gemini 4 Hydrogen (High)' }), /does not offer effort High/);
  assert.throws(check({ executor: 'gemini 4 neon (Low)' }), /not in the Antigravity catalog/);
  for (const executor of ['Gemini 4 Neon', 'Gemini 4 Neon (low)', 'Gemini 4 Neon (Max)']) assert.throws(check({ executor }), /must be a model display name/);
  for (const json of ['{', 'null', '[]', '{"planner":"x"}', '{"planner":"x","executor":1}', '{"planner":"x","executor":"y","z":1}']) {
    assert.throws(() => parseOrchestrator(json), /must be JSON/);
  }
});

test('set-default stores the choice, keeps it for the same model and clears it when the model changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentmux-orchestrator-'));
  const previous = process.env.AGENTMUX_STATE_PATH;
  process.env.AGENTMUX_STATE_PATH = join(dir, 'state.json');
  const set = async (args: { model?: string; orchestrator?: string; kind?: string }) => {
    let text = '';
    await agentsSetDefault({ kind: 'antigravity', clearEffort: false, ...args }, { json: true, write: (s) => { text += s; } });
    return JSON.parse(text).agent.defaults;
  };
  try {
    const agent = await storeRegistration(join(dir, 'agents.json'), 'antigravity', { catalog } as any, 'gemini-pro-orchestrator', undefined, config);
    assert.equal(agent.catalogVersion, CATALOG_VERSION);
    assert.deepEqual((await set({ model: 'gemini-pro-orchestrator' })).orchestrator, config);
    const next = { planner: 'Claude Opus 5.5 (High)', executor: 'Claude Sonnet 5.5 (Low)' };
    assert.deepEqual((await set({ model: 'gemini-pro-orchestrator-argon', orchestrator: JSON.stringify(next) })).orchestrator, next);
    await assert.rejects(set({ kind: 'codex', orchestrator: JSON.stringify(next) }), /only supported for Antigravity/);
    assert.equal('orchestrator' in await set({ model: 'gemini-4-neon' }), false);
  } finally {
    if (previous === undefined) delete process.env.AGENTMUX_STATE_PATH; else process.env.AGENTMUX_STATE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
