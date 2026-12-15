// After npm run build. No prompts or changes to the saved model selection.
import assert from 'node:assert/strict';
import { getProvider } from '../dist/providers.js';
import { selectedAgyEnvironment } from '../dist/agy-login.js';
import { probeAgentCatalog } from '../dist/agent-catalog.js';
import { transportFor } from '../dist/agents.js';
import { runCommand } from '../dist/command.js';
import { cwd } from 'node:process';
import { validateOrchestrator } from '../dist/orchestrator.js';

const env = await selectedAgyEnvironment();
const {catalog, executable} = await probeAgentCatalog('antigravity');
const result = await runCommand(executable, ['models'], {env,timeoutMs:30000});
assert.equal(result.exitCode, 0);
const variants = result.stdout.split(/\r?\n/).filter(line => line.includes('\t')).map(line => line.split('\t')[0]);
const expected = catalog.models.flatMap(({value}) => {
  const levels = catalog.modelThoughtLevels?.[value];
  assert.ok(levels, 'Missing effort metadata for ' + value);
  return levels.length ? levels.map(level => value + '-' + level) : [value];
});
assert.deepEqual(expected.sort(), variants.sort());
console.log('Matched', catalog.models.length, 'ACP models and', variants.length, 'CLI variants');

// No billed turn here. Confirm routing and the exact CLI settings accepted by this AGY version.
const model = 'gemini-pro-orchestrator';
const roles = {planner:'Gemini 4 Carbon (Low)', executor:'Gemini 4 Neon (Medium)'};
validateOrchestrator(roles, model, catalog);
assert.equal(transportFor('antigravity',roles),'cli');
const {args} = getProvider('antigravity').start({cwd:cwd(),prompt:'',access:'workspace-write',model,orchestrator:roles});
assert.deepEqual(JSON.parse(args[1]), {model:'Orchestrator (Carbon)', orchestrator:roles});
const check = await runCommand(executable,[...args.slice(0,2),'--help'],{env});
assert.equal(check.exitCode,0);
console.log('AGY parsed local print settings for', model);
