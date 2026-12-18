import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFakeCommand } from './helpers.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = join(repo, 'src', 'index.ts');

interface CliRun { code: number | null; stdout: string; stderr: string; json: any }

function cli(env: NodeJS.ProcessEnv, ...args: string[]): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], { cwd: repo, env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code, stdout, stderr, json });
    });
  });
}

const fakeAgy = (log: string) => [
  '#!/usr/bin/env node',
  "const fs=require('node:fs');",
  "if(process.argv.includes('--version')){console.log('agy 1.5.21');process.exit(0);}",
  "if(process.argv[2]!=='acp'){console.error('unexpected argv '+process.argv.slice(2).join(' '));process.exit(2);}",
  'fs.appendFileSync(' + JSON.stringify(log) + ",'argv '+process.argv.slice(2).join(' ')+'\\n');",
  "const send=m=>process.stdout.write(JSON.stringify(Object.assign({jsonrpc:'2.0'},m))+'\\n');",
  // gemini-3.8-pro-max has no thought level: like AGY, its config leaves the thought option out.
  "let model='gemini-3.8-flash';",
  "const config=()=>[{id:'model',type:'select',category:'model',currentValue:model,options:[{value:'gemini-3.8-flash',name:'Gemini 3.8 Flash'},{value:'gemini-3.8-pro',name:'Gemini 3.8 Pro'},{value:'gemini-3.8-pro-max',name:'Gemini 3.8 Pro Max'}]}]",
  "  .concat(model==='gemini-3.8-pro-max'?[]:[{id:'thought',type:'select',category:'thought_level',currentValue:'medium',options:[{value:'low',name:'Low'},{value:'medium',name:'Medium'},{value:'high',name:'High'}]}]);",
  "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
  '  const m=JSON.parse(line);fs.appendFileSync(' + JSON.stringify(log) + ",m.method+'\\n');",
  "  if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'Fake AGY',version:'9.9.9'},agentCapabilities:{sessionCapabilities:{close:{}}},authMethods:[]}});",
  "  else if(m.method==='session/new')send({id:m.id,result:{sessionId:'s1',configOptions:config()}});",
  "  else if(m.method==='session/set_config_option'&&m.params.configId==='model'){model=m.params.value;send({id:m.id,result:{configOptions:config()}});}",
  "  else if(m.method==='session/close')send({id:m.id,result:{}});",
  "  else send({id:m.id,error:{code:-32601,message:'unexpected '+m.method}});",
  '});',
].join('\n');

const fakeCodex = (log: string) => [
  '#!/usr/bin/env node',
  "const fs=require('node:fs');",
  "if(process.argv.includes('--version')){console.log('codex-cli 0.155.1');process.exit(0);}",
  "if(process.argv[2]==='login'){console.log('Logged in using ChatGPT');process.exit(0);}",
  "if(process.argv[2]!=='app-server')process.exit(2);",
  "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
  '  const m=JSON.parse(line);fs.appendFileSync(' + JSON.stringify(log) + ",m.method+'\\n');",
  "  if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{}}));",
  "  else if(m.method==='model/list')console.log(JSON.stringify({id:m.id,result:{data:[",
  "    {id:'a',model:'gpt-5.5-codex',displayName:'GPT-5.5 Codex',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'},{reasoningEffort:'high'},{reasoningEffort:'xhigh'}]},",
  "    {id:'b',model:'gpt-5.5-mini',displayName:'GPT-5.5 Mini',supportedReasoningEfforts:['low','medium']},",
  "    {id:'c',model:'gpt-5.5-nano',displayName:'GPT-5.5 Nano',supportedReasoningEfforts:[]}]}}));",
  '});',
].join('\n');

const fakeClaude = [
  '#!/usr/bin/env node',
  "if(process.argv.includes('--version')){console.log('2.1.0 (Claude Code)');process.exit(0);}",
  "if(process.argv[2]==='auth'){console.log(JSON.stringify({loggedIn:false}));process.exit(1);}",
  'process.exit(2);',
].join('\n');

test('agents registry CLI and tray snapshot use live catalogs and a stable JSON contract', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-agents-cli-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  await mkdir(bin);
  await mkdir(home);
  const agyLog = join(root, 'agy.log');
  const codexLog = join(root, 'codex.log');
  await writeFakeCommand(bin, 'agy', fakeAgy(agyLog));
  await writeFakeCommand(bin, 'codex', fakeCodex(codexLog));
  await writeFakeCommand(bin, 'claude', fakeClaude);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === 'PATH' || key.toUpperCase().startsWith('AGENTMUX_')) continue;
    env[key] = value;
  }
  env.PATH = bin + delimiter + dirname(process.execPath);
  env.AGENTMUX_HOME = home;
  env.AGENTMUX_STATE_PATH = join(home, 'state.json');
  const registry = join(home, 'agents.json');

  try {
    await t.test('registration requires a default model and returns the live catalog', async () => {
      const r = await cli(env, 'agents', 'register', 'agy', '--json');
      assert.equal(r.code, 3, r.stderr);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.status, 'needs_input');
      assert.equal(r.json.reason, 'model_unset');
      assert.equal(r.json.error.code, 'model_unset');
      assert.deepEqual(r.json.candidates.map((c: any) => c.value), ['gemini-3.8-flash', 'gemini-3.8-pro', 'gemini-3.8-pro-max']);
      assert.deepEqual(r.json.thoughtLevels.map((c: any) => c.value), ['low', 'medium', 'high']);
      assert.equal(existsSync(registry), false);
    });

    await t.test('ambiguous and unknown names are asked back, never guessed', async () => {
      const ambiguous = await cli(env, 'agents', 'register', 'antigravity', '--model', 'gemini 3.8', '--json');
      assert.equal(ambiguous.code, 3);
      assert.equal(ambiguous.json.reason, 'model_ambiguous');
      assert.deepEqual(ambiguous.json.candidates.map((c: any) => c.value).sort(), ['gemini-3.8-flash', 'gemini-3.8-pro', 'gemini-3.8-pro-max']);
      const unknown = await cli(env, 'agents', 'register', 'agy', '--model', 'gpt 9', '--json');
      assert.equal(unknown.code, 3);
      assert.equal(unknown.json.reason, 'model_unknown');
      const level = await cli(env, 'agents', 'register', 'agy', '--model', 'flash', '--thought', 'ludicrous', '--json');
      assert.equal(level.code, 3);
      assert.equal(level.json.reason, 'thought_unknown');
      assert.equal(existsSync(registry), false);
    });

    await t.test('antigravity registers over ACP with an informal name (probe only, no prompt)', async () => {
      const r = await cli(env, 'agents', 'register', 'agy', '--model', '3.8 flash high', '--json');
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.json.ok, true);
      assert.equal(r.json.action, 'registered');
      assert.equal(r.json.agent.kind, 'antigravity');
      assert.equal(r.json.agent.transport, undefined);
      assert.equal(r.json.agent.enabled, true);
      assert.deepEqual(r.json.agent.defaults, { model: 'gemini-3.8-flash', modelName: 'Gemini 3.8 Flash', thoughtLevel: 'high', thoughtLevelName: 'High' });
      assert.deepEqual(r.json.agent.agentInfo, { name: 'Fake AGY', version: '9.9.9' });
      assert.equal(r.json.agent.catalog.models.length, 3);
      const log = await readFile(agyLog, 'utf8');
      assert.match(log, /argv acp --sandbox/);
      // The probe switches models (no prompt) to learn each model's thought levels, then closes.
      assert.match(log, /initialize\nsession\/new\n(session\/set_config_option\n)+session\/close/);
      assert.doesNotMatch(log, /session\/prompt/);
      assert.deepEqual(r.json.agent.catalog.modelThoughtLevels,
        { 'gemini-3.8-flash': ['low', 'medium', 'high'], 'gemini-3.8-pro': ['low', 'medium', 'high'], 'gemini-3.8-pro-max': [] });
    });

    await t.test('codex registers from app-server model/list with reasoning efforts as thought levels', async () => {
      const r = await cli(env, 'agents', 'register', 'codex', '--model', 'codex 5.5', '--thought', 'extra', '--json');
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.json.agent.transport, undefined);
      assert.equal(r.json.agent.defaults.model, 'gpt-5.5-codex');
      assert.equal(r.json.agent.defaults.thoughtLevel, 'xhigh');
      assert.deepEqual(r.json.agent.catalog.thoughtLevels.map((l: any) => l.value), ['low', 'medium', 'high', 'xhigh']);
      assert.deepEqual(r.json.agent.catalog.current, { model: 'gpt-5.5-codex', thoughtLevel: 'medium' });
      const log = await readFile(codexLog, 'utf8');
      assert.doesNotMatch(log, /thread\/start|turn\/start/);
    });

    await t.test('claude registers from the static alias catalog', async () => {
      const r = await cli(env, 'agents', 'register', 'claude-code', '--model', 'claude opus 5.5', '--thought', 'max', '--json');
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.json.agent.transport, undefined);
      assert.equal(r.json.agent.defaults.model, 'claude-opus-5-5');
      assert.equal(r.json.agent.defaults.thoughtLevel, 'max');
      const alias = await cli(env, 'agents', 'set-default', 'claude', '--model', 'sonnet', '--json');
      assert.equal(alias.code, 0, alias.stdout);
      assert.equal(alias.json.agent.defaults.model, 'sonnet');
      assert.equal(alias.json.agent.defaults.thoughtLevel, 'max');
      const unsupported = await cli(env, 'agents', 'register', 'claude', '--transport', 'app-server', '--model', 'opus', '--json');
      assert.equal(unsupported.code, 2);
      assert.match(unsupported.stderr + unsupported.stdout, /--transport/);
    });

    await t.test('set-default, enable/disable, role defaults and remove go through the registry', async () => {
      const ambiguous = await cli(env, 'agents', 'set-default', 'agy', '--model', 'gemini 3.8', '--json');
      assert.equal(ambiguous.code, 3);
      assert.equal(ambiguous.json.reason, 'model_ambiguous');
      const set = await cli(env, 'agents', 'set-default', 'agy', '--model', '3.8 pro', '--thought', 'low', '--json');
      assert.equal(set.code, 0, set.stdout);
      assert.equal(set.json.agent.defaults.model, 'gemini-3.8-pro');
      assert.equal(set.json.agent.defaults.thoughtLevel, 'low');
      assert.equal(set.json.catalogRefreshed, false);

      // A model without thought levels cannot be stored with one, and switching to it clears the old level.
      const noLevel = await cli(env, 'agents', 'set-default', 'agy', '--model', 'pro max', '--thought', 'high', '--json');
      assert.equal(noLevel.code, 3, noLevel.stdout);
      assert.equal(noLevel.json.reason, 'thought_unknown');
      assert.deepEqual(noLevel.json.thoughtLevels, []);
      assert.match(noLevel.json.error.message, /gemini-3\.8-pro-max has no thought level setting/);
      const cleared = await cli(env, 'agents', 'set-default', 'agy', '--model', 'pro max', '--json');
      assert.equal(cleared.code, 0, cleared.stdout);
      assert.equal(cleared.json.thoughtLevelCleared, true);
      assert.deepEqual(cleared.json.agent.defaults, { model: 'gemini-3.8-pro-max', modelName: 'Gemini 3.8 Pro Max', thoughtLevel: null, thoughtLevelName: null });
      const levelOnly = await cli(env, 'agents', 'set-default', 'agy', '--thought', 'low', '--json');
      assert.equal(levelOnly.code, 3, 'a level is checked against the stored default model');
      assert.equal(levelOnly.json.reason, 'thought_unknown');
      const restored = await cli(env, 'agents', 'set-default', 'agy', '--model', '3.8 pro', '--thought', 'low', '--json');
      assert.equal(restored.code, 0, restored.stdout);
      assert.equal(restored.json.thoughtLevelCleared, undefined);

      // Codex: a model that advertises no reasoning efforts takes no level; one with a subset lists only its own.
      const nano = await cli(env, 'agents', 'set-default', 'codex', '--model', 'nano', '--thought', 'low', '--json');
      assert.equal(nano.code, 3, nano.stdout);
      assert.deepEqual(nano.json.thoughtLevels, []);
      const mini = await cli(env, 'agents', 'set-default', 'codex', '--model', 'mini', '--thought', 'high', '--json');
      assert.equal(mini.code, 3, mini.stdout);
      assert.deepEqual(mini.json.thoughtLevels.map((l: any) => l.value), ['low', 'medium']);

      const disabled = await cli(env, 'agents', 'disable', 'codex', '--json');
      assert.equal(disabled.json.agent.enabled, false);
      const role = await cli(env, 'agents', 'role-default', 'reviewer', '--thought', 'HIGH', '--json');
      assert.deepEqual(role.json.roleDefaults, { reviewer: { thoughtLevel: 'high' } });
      const removed = await cli(env, 'agents', 'remove', 'claude', '--json');
      assert.deepEqual(removed.json, { ok: true, action: 'removed', kind: 'claude' });
      const missing = await cli(env, 'agents', 'enable', 'claude', '--json');
      assert.equal(missing.code, 1);
      assert.equal(missing.json.error.code, 'not_registered');

      const list = await cli(env, 'agents', 'list', '--json');
      assert.equal(list.code, 0);
      assert.deepEqual(list.json.agents.map((a: any) => [a.kind, a.enabled]), [['codex', false], ['antigravity', true]]);
      assert.deepEqual(list.json.roleDefaults, { reviewer: { thoughtLevel: 'high' } });
      assert.deepEqual(list.json.kinds.map((k: any) => [k.kind, k.registered]),
        [['codex', true], ['claude', false], ['antigravity', true]]);
      const stored = JSON.parse(await readFile(registry, 'utf8'));
      assert.equal(stored.version, 1);
      assert.equal(stored.agents.antigravity.defaults.model, 'gemini-3.8-pro');
    });

    await t.test('refresh re-probes the catalog and reports default validity', async () => {
      const r = await cli(env, 'agents', 'refresh', 'agy', '--json');
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(r.json.defaultsValid, { model: true, thoughtLevel: true });
      assert.equal(r.json.source, 'acp');
      assert.equal(JSON.parse(await readFile(registry, 'utf8')).agents.antigravity.catalogVersion, 2);
    });

    await t.test('the probe session level is not given to another model at registration', async () => {
      // The probe session runs gemini-3.8-flash at medium; registering pro must not inherit that level.
      const r = await cli(env, 'agents', 'register', 'agy', '--model', '3.8 pro', '--json');
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.json.agent.defaults.thoughtLevel, null);
      const flash = await cli(env, 'agents', 'register', 'agy', '--model', '3.8 flash', '--json');
      assert.equal(flash.json.agent.defaults.thoughtLevel, 'medium', 'the probe model keeps its own level');
    });

    await t.test('a registry from an older AgentMux is probed again and an invalid default is repaired', async () => {
      // As 0.4.0 left it: no catalog version, no per-model levels, and a level the model does not offer.
      const stored = JSON.parse(await readFile(registry, 'utf8'));
      const agy = stored.agents.antigravity;
      delete agy.catalogVersion;
      delete agy.catalog.modelThoughtLevels;
      agy.defaults = { model: 'gemini-3.8-pro-max', thoughtLevel: 'high' };
      await writeFile(registry, JSON.stringify(stored), 'utf8');
      const snap = await cli(env, 'tray-snapshot', '--json');
      assert.equal(snap.code, 0, snap.stderr + snap.stdout);
      assert.ok(snap.json.notes.some((n: string) => /default thought level high was cleared because gemini-3\.8-pro-max has no thought level setting/.test(n)), snap.stdout);
      const after = JSON.parse(await readFile(registry, 'utf8')).agents.antigravity;
      assert.equal(after.catalogVersion, 2);
      assert.deepEqual(after.catalog.modelThoughtLevels['gemini-3.8-pro-max'], []);
      assert.deepEqual(after.defaults, { model: 'gemini-3.8-pro-max' });
      assert.ok(after.notice);
      // Setting the defaults again ends the notice.
      const set = await cli(env, 'agents', 'set-default', 'agy', '--model', '3.8 pro', '--thought', 'low', '--json');
      assert.equal(set.json.agent.notice, null);
    });

    await t.test('tray-snapshot summarizes agents, health, sessions and failures', async () => {
      const now = Date.now();
      const iso = (offset: number) => new Date(now - offset).toISOString();
      const state = {
        version: 5,
        agents: {
          a1: { id: 'a1', name: 'reviewer-1', provider: 'antigravity', cwd: root, access: 'read-only', status: 'running', activeJobId: 'j1', latestJobId: 'j1',
            parentAgentId: 'p0', createdAt: iso(60_000), updatedAt: iso(1_000),
            plan: { entries: [{ content: 'Read files', status: 'completed' }, { content: 'Write review', status: 'in_progress' }] },
            contextUsage: { used: 25_000, size: 100_000, cost: { amount: 0.25, currency: 'USD' } } },
          a2: { id: 'a2', provider: 'codex', model: 'gpt-5.5-codex', effort: 'high', cwd: root, access: 'workspace-write', status: 'idle', latestJobId: 'j2', createdAt: iso(120_000), updatedAt: iso(30_000) },
          a3: { id: 'a3', provider: 'codex', cwd: root, access: 'read-only', status: 'stopped', createdAt: iso(120_000), updatedAt: iso(30_000) },
        },
        jobs: {
          j0: { id: 'j0', agentId: 'a2', provider: 'codex', status: 'succeeded', createdAt: iso(30_000), finishedAt: iso(20_000), response: 'Done. ' + 'x'.repeat(394), body: { chars: { response: 1206 } } },
          j1: { id: 'j1', agentId: 'a1', status: 'running', request: { prompt: 'Review the diff', firstRun: true }, createdAt: iso(50_000), startedAt: iso(49_000), activity: { label: 'read_file', state: 'running', at: iso(2_000) } },
          j2: { id: 'j2', agentId: 'a2', status: 'failed', createdAt: iso(40_000), finishedAt: iso(35_000), error: 'Quota exhausted',
            failure: { code: 'QUOTA_EXHAUSTED', phase: 'execution', source: 'structured', message: 'quota', action: 'Wait for reset', retryable: true, safeToRetry: true, scope: 'provider' } },
        },
        teams: {}, messages: {}, delegations: {}, events: [], nextEventSeq: 1,
      };
      await writeFile(join(home, 'state.json'), JSON.stringify(state), 'utf8');
      const r = await cli(env, 'tray-snapshot', '--json');
      assert.equal(r.code, 0, r.stderr + r.stdout);
      const s = r.json;
      assert.equal(s.ok, true);
      assert.deepEqual(s.summary, {
        registeredAgents: 2, enabledAgents: 1, activeSessions: 1, running: 1, queued: 0,
        failedRecent: 1, loginRequired: ['claude'],
      });
      assert.deepEqual(s.providers.map((p: any) => [p.provider, p.installed, p.loginRequired]), [['codex', true, false], ['claude', true, true], ['antigravity', true, false]]);
      assert.deepEqual(s.sessions.map((x: any) => x.id), ['a1', 'a2']);
      const a1 = s.sessions[0];
      assert.equal(a1.state, 'running');
      assert.deepEqual(a1.activity, { label: 'read_file', state: 'running', at: state.jobs.j1.activity.at });
      assert.equal(a1.startedAt, state.jobs.j1.startedAt);
      assert.deepEqual(s.failures.map((f: any) => [f.id, f.failureCode, f.provider]), [['j2', 'QUOTA_EXHAUSTED', 'codex']]);
      // Jobs: what runs first, then the newest; the task while it runs, then the result or what went wrong.
      assert.deepEqual(s.jobs.map((j: any) => [j.id, j.name, j.provider, j.status, j.truncated]),
        [['j1', 'reviewer-1', 'antigravity', 'running', false], ['j0', null, 'codex', 'succeeded', true], ['j2', null, 'codex', 'failed', false]]);
      assert.deepEqual([s.jobs[0].text, s.jobs[0].activity, s.jobs[0].cwd], ['Review the diff', 'read_file', root]);
      assert.deepEqual([s.jobs[1].model, s.jobs[1].effort], ['GPT-5.5 Codex', 'High']);
      assert.equal(s.jobs[1].text.length, 400);
      assert.equal(s.jobs[2].text, 'Quota exhausted\n\nWait for reset');
      // The whole result is in the job's own file.
      await mkdir(join(home, 'jobs'), { recursive: true });
      await writeFile(join(home, 'jobs', 'j0.json'), JSON.stringify({ job: 'j0', text: { response: 'Done. ' + 'x'.repeat(1200) } }));
      const whole = await cli(env, 'tray', 'job', 'j0', '--json');
      assert.equal(whole.code, 0, whole.stderr);
      assert.deepEqual([whole.json.job.text.length, whole.json.job.truncated], [1206, false]);
      assert.equal((await cli(env, 'tray', 'job', 'gone', '--json')).json.error.code, 'not_found');
      assert.ok(s.providers.every((p: any) => p.login.own && p.login.email === null), 'no identity is read without --usage');
      // Alerts: the failure, with what to do; a notice AgentMux wrote itself never becomes one.
      const failed = s.alerts.find((a: any) => a.id === 'failures:j2');
      assert.equal(failed.level, 'error');
      assert.match(failed.detail, /What to do: Wait for reset/);
      assert.ok(s.alerts.every((a: any) => a.action && ['action', 'error', 'update'].includes(a.level)));
      assert.equal(s.providers.find((p: any) => p.provider === 'antigravity').update.checkable, false);
      assert.equal(s.providers.find((p: any) => p.provider === 'codex').update.checkable, true);
      const agy = s.agents.find((a: any) => a.kind === 'antigravity');
      assert.equal(agy.health.installed, true);
      assert.ok('quota' in agy.usage);
      assert.ok(Array.isArray(agy.catalog.models));
    });

    await t.test('tray read and dismiss: a read failure is not counted again, a later one is alone', async () => {
      const now = Date.now();
      const iso = (offset: number) => new Date(now - offset).toISOString();
      const failed = (id: string, ago: number) => ({ id, agentId: 'a2', provider: 'codex', status: 'blocked', createdAt: iso(ago + 1_000), finishedAt: iso(ago), error: 'Refused' });
      const state = (jobs: Record<string, unknown>) => writeFile(join(home, 'state.json'), JSON.stringify({
        version: 5, teams: {}, messages: {}, delegations: {}, events: [], nextEventSeq: 1, jobs,
        agents: { a2: { id: 'a2', provider: 'codex', cwd: root, access: 'read-only', status: 'error', createdAt: iso(600_000), updatedAt: iso(1_000) } },
      }), 'utf8');
      // The failure alert, and which jobs the Jobs tab marks unread.
      const failureAlerts = async () => {
        const r = await cli(env, 'tray-snapshot', '--json');
        assert.equal(r.code, 0, r.stderr + r.stdout);
        return { failedRecent: r.json.summary.failedRecent, unread: r.json.jobs.filter((j: any) => j.unread).map((j: any) => j.id).sort().join(','),
          alerts: r.json.alerts.filter((a: any) => a.id.startsWith('failures:')).map((a: any) => [a.id, a.title, a.action.args[0]]) };
      };
      const three = { j1: failed('j1', 300_000), j2: failed('j2', 298_000), j3: failed('j3', 265_000) };
      await state(three);
      assert.deepEqual(await failureAlerts(), { failedRecent: 3, unread: 'j1,j2,j3', alerts: [['failures:j3', '3 unread failed jobs', 'j3']] });

      // Opening one in the Jobs tab reads it alone; the alert keeps its id and counts the rest.
      const read = await cli(env, 'tray', 'read', 'j3', '--json');
      assert.equal(read.code, 0, read.stderr + read.stdout);
      assert.deepEqual(read.json.seen, { readJobs: ['j3'] });
      assert.deepEqual(await failureAlerts(), { failedRecent: 3, unread: 'j1,j2', alerts: [['failures:j3', '2 unread failed jobs', 'j2']] });
      assert.equal((await cli(env, 'tray', 'read', 'gone', '--json')).json.error.code, 'not_found');

      // ×, Dismiss all or Mark all read: every failure up to the newest is read, and the jobs read one by one are no longer kept.
      const dismissed = await cli(env, 'tray', 'dismiss', 'failures:j3', '--json');
      assert.equal(dismissed.code, 0, dismissed.stderr + dismissed.stdout);
      assert.deepEqual(dismissed.json.seen, { failuresThrough: three.j3.finishedAt });
      // The failures stay in the snapshot and the Jobs tab; only the alert and the marks are gone.
      assert.deepEqual(await failureAlerts(), { failedRecent: 3, unread: '', alerts: [] });
      await state({ ...three, j4: failed('j4', 60_000) });
      assert.deepEqual(await failureAlerts(), { failedRecent: 4, unread: 'j4', alerts: [['failures:j4', '1 unread failed job', 'j4']] });
      // Dismissing an older alert again never brings dismissed failures back.
      assert.equal((await cli(env, 'tray', 'dismiss', 'failures:j1', '--json')).json.seen.failuresThrough, three.j3.finishedAt);

      // Updates: the newest dismissed version of each is kept.
      const updates = await cli(env, 'tray', 'dismiss', 'agentmux-update:9.0.0', 'agent-update:codex:1.0.0', 'agentmux-update:9.0.1', '--json');
      assert.deepEqual(updates.json.seen.updates, ['agent-update:codex:1.0.0', 'agentmux-update:9.0.1']);
      // What still needs doing cannot be dismissed, and nothing is written then.
      const refused = await cli(env, 'tray', 'dismiss', 'failures:j4', 'login:claude', '--json');
      assert.equal(refused.json.error.code, 'not_dismissible');
      assert.equal((await cli(env, 'tray', 'dismiss', 'failures:gone', '--json')).json.error.code, 'not_found');
      assert.deepEqual(JSON.parse(await readFile(join(home, 'tray-seen.json'), 'utf8')),
        { failuresThrough: three.j3.finishedAt, updates: ['agent-update:codex:1.0.0', 'agentmux-update:9.0.1'] });
      await rm(join(home, 'tray-seen.json'));
    });

    await t.test('tray install writes the invocation config next to the executable', async () => {
      if (process.platform !== 'win32') {
        const r = await cli(env, 'tray', 'install', '--json');
        assert.equal(r.code, 1);
        assert.equal(r.json.error.code, 'unsupported_platform');
        return;
      }
      const fakeExe = join(root, 'agentmux-tray.exe');
      await writeFile(fakeExe, 'not a real executable', 'utf8');
      const r = await cli(env, 'tray', 'install', '--from', fakeExe, '--no-shortcut', '--json');
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.json.autostart, false);
      assert.equal(r.json.shortcut, null);
      const config = JSON.parse(await readFile(join(home, 'tray', 'agentmux-tray.json'), 'utf8'));
      assert.equal(config.version, 1);
      assert.equal(config.command, process.execPath);
      assert.equal(config.env.AGENTMUX_HOME, home);
      assert.ok(existsSync(join(home, 'tray', 'agentmux-tray.exe')));
    });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
