import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,readFile,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,delimiter,dirname } from 'node:path';
import { addCodexForwarding,replaceCodexLaunch } from '../src/install/codex-config.js';
import { CODEX_FORWARDED_ENV as FORWARDED_ENV } from '../src/install/env.js';
import { createInstallContext,mcpItems } from '../src/install/items.js';
import { runSetup } from '../src/setup.js';
import { installNativePlugins } from '../src/plugin-install.js';
import { writeFakeCommand } from './helpers.js';

// setup registers agents and records usage: keep that out of the user's ~/.agentmux.
process.env.AGENTMUX_HOME = await (await import('node:fs/promises')).mkdtemp((await import('node:path')).join((await import('node:os')).tmpdir(), 'agentmux-setup-home-'));
delete process.env.AGENTMUX_STATE_PATH;

test('Codex identity forwarding is idempotent and preserves native tool approvals',()=>{
  const source='model = "custom"\r\n[mcp_servers.agentmux]\r\ncommand = "node"\r\nenv_vars = ["PATH", "EXISTING"] # keep\r\n[mcp_servers.agentmux.tools.spawn]\r\napproval_mode = "prompt"\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
  const after=addCodexForwarding(source)!;
  for(const k of FORWARDED_ENV)assert.ok(after.includes('"'+k+'"'));
  assert.match(after,/"PATH",\s*"EXISTING"/);
  assert.match(after,/approval_mode = "prompt"/);
  assert.match(after,/model = "custom"/);
  assert.equal(addCodexForwarding(after),after);
  assert.equal(addCodexForwarding('[mcp_servers.agentmux]\nenv_vars = [\n "PATH"\n]\n'),undefined);
});

test('AGY failed plugin install falls back to direct MCP and read-only profile, preserves unrelated config',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-direct-fallback-'));
  const home=join(root,'home'),bin=join(root,'bin'),config=join(home,'.gemini','config');
  await mkdir(bin);await mkdir(config,{recursive:true});
  const path=join(config,'mcp_config.json');
  await writeFile(path,JSON.stringify({keep:true,mcpServers:{other:{command:'other'},agentmux:{command:'old',args:[],env:{CUSTOM:'value'}}}}));
  await writeFakeCommand(bin,'agy',[
    '#!/usr/bin/env node',
    "const args=process.argv.slice(2);",
    "if(args[0]==='--version'){console.log('agy 1.5.20');process.exit(0);}",
    "if(args.join(' ')==='plugin list')process.exit(0);",
    "if(args[0]==='plugin'&&args[1]==='install'){console.error('Access is denied');process.exit(1);}",
    'process.exit(2);'
  ].join('\n'));
  const previous=process.env.PATH;process.env.PATH=bin+delimiter+dirname(process.execPath);
  try{
    const dry=await installNativePlugins({hosts:['antigravity'],homeDir:home,dryRun:true});
    assert.equal(dry.actions[0].status,'planned');
    assert.equal(JSON.parse(await readFile(path,'utf8')).mcpServers.agentmux.command,'old');
    const result=await installNativePlugins({hosts:['antigravity'],homeDir:home,replaceMcp:true,runtime:{command:process.execPath,args:['candidate.js'],source:'local'}});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.actions[0].method,'direct');
    assert.equal(result.actions[0].directMcpRemoved,false);
    const actual=JSON.parse(await readFile(path,'utf8'));
    assert.equal(actual.keep,true);
    assert.equal(actual.mcpServers.other.command,'other');
    assert.notEqual(actual.mcpServers.agentmux.command,'old');
    assert.equal(actual.mcpServers.agentmux.env.CUSTOM,'value');
    assert.match(await readFile(join(config,'agents','agentmux-readonly.md'),'utf8'),/inheritMcp: true/);
    assert.match(await readFile(join(config,'skills','agentmux-orchestrate','SKILL.md'),'utf8'),/Claude Code/);
  }finally{process.env.PATH=previous;await rm(root,{recursive:true,force:true}).catch(()=>undefined);}
});

test('direct setup supports Claude without login and installs its personal orchestration skill',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agentmux-claude-setup-'));const home=join(root,'home'),bin=join(root,'bin');
  await mkdir(bin);await mkdir(home);
  await writeFakeCommand(bin,'claude',[
    '#!/usr/bin/env node',
    "const args=process.argv.slice(2);",
    "if(args[0]==='--version'){console.log('claude 2.1.308');process.exit(0);}",
    "if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:false}));process.exit(0);}",
    "if(args[0]==='mcp'||args[0]==='plugin'&&args[1]==='list')process.exit(0);",
    'process.exit(2);'
  ].join('\n'));
  const previous=process.env.PATH,previousConfig=process.env.CLAUDE_CONFIG_DIR;
  process.env.PATH=bin+delimiter+dirname(process.execPath);process.env.CLAUDE_CONFIG_DIR=join(home,'.claude');
  try{
    const result=await runSetup({ registerAgents: false, tray: false, claudeStatusline: false, hosts:['claude'],homeDir:home,runtime:{command:process.execPath,args:['candidate.js'],source:'local'}});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.actions[0].status,'configured');
    assert.match(await readFile(join(home,'.claude','skills','agentmux-orchestrate','SKILL.md'),'utf8'),/AGY/);
  }finally{
    process.env.PATH=previous;if(previousConfig===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previousConfig;
    await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
});


test('Codex direct upgrade preserves per-tool approvals and unrelated entries',()=>{
  const old='model = "custom"\n[mcp_servers.agentmux]\ncommand = "old"\nargs = [\n "old.js",\n]\nenv_vars = ["PATH"]\n[mcp_servers.agentmux.tools.spawn]\napproval_mode = "approve"\n[mcp_servers.other]\ncommand = "other"\n';
  const updated=replaceCodexLaunch(old,'C:\\Program Files\\nodejs\\node.exe',['C:\\AgentMux\\dist\\index.js'])!;
  assert.ok(updated);
  assert.match(updated,/approval_mode = "approve"/);
  assert.match(updated,/command = "other"/);
  assert.match(updated,/model = "custom"/);
  assert.ok(updated.includes(JSON.stringify('C:\\AgentMux\\dist\\index.js')));
  assert.ok(!updated.includes('old.js'));
  assert.equal(replaceCodexLaunch(updated,'C:\\Program Files\\nodejs\\node.exe',['C:\\AgentMux\\dist\\index.js']),updated);
  assert.equal(replaceCodexLaunch('[mcp_servers.agentmux]\nurl="https://example.invalid"\n','node',['x']),undefined);
});


test('a Claude user entry with spaces in its path is read from .claude.json; a project-scope entry is not the user entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-claude-existing-'));
  const bin = join(root, 'bin');
  const log = join(root, 'claude.log');
  const runtime = { command: process.execPath, args: [join(root, 'project with spaces', 'index.js')], source: 'local' as const };
  await mkdir(bin);
  await writeFakeCommand(bin, 'claude', [
    '#!/usr/bin/env node',
    "require('node:fs').appendFileSync(" + JSON.stringify(log) + ", JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10));",
    'process.exit(0);',
  ].join('\n'));
  const native = join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  const oldConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, '.claude');
  await mkdir(process.env.CLAUDE_CONFIG_DIR);
  const config = join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
  try {
    const ctx = createInstallContext({ homeDir: root, runtime, executables: { claude: native } });
    await writeFile(config, JSON.stringify({ mcpServers: { agentmux: { type: 'stdio', command: runtime.command, args: runtime.args } } }));
    assert.equal((await mcpItems.claude.check(ctx)).state, 'installed');
    assert.equal((await mcpItems.claude.apply(ctx)).status, 'unchanged');
    // Only a project has it: the user scope is still empty, so setup adds the user entry.
    await writeFile(config, JSON.stringify({ projects: { [root]: { mcpServers: { agentmux: { command: runtime.command, args: runtime.args } } } } }));
    assert.equal((await mcpItems.claude.check(ctx)).state, 'missing');
    const added = await mcpItems.claude.apply(ctx);
    assert.equal(added.status, 'changed', added.detail);
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    assert.deepEqual(calls, [['mcp', 'add', '--scope', 'user', 'agentmux', '--', ...[runtime.command, ...runtime.args]]]);
  } finally {
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfig;
    await rm(root, { recursive: true, force: true });
  }
});
