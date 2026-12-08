import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { doctorHosts, doctorProviders } from './doctor.js';
import { runCommand } from './command.js';
import { installPersonalAssets, updatePersonalFile } from './personal-assets.js';
import { ensureCodexForwarding,updateExistingCodexLaunch } from './setup-codex.js';
import { discoverExecutable } from './discovery.js';
import { PROVIDERS, type ProviderName } from './types.js';
import { askClaudeChannel, makePrompter, setupAgents, setupClaudeStatusline, setupReadiness, setupTray, type ExtraAction } from './setup-agents.js';
import { formatCommand } from './cli/shell-quote.js';
import type { AgentReadiness } from './readiness.js';

export interface RuntimeSpec {
  command: string;
  args: string[];
  source: 'local' | 'npx';
}

export interface SetupOptions {
  hosts?: ProviderName[];
  dryRun?: boolean;
  yes?: boolean;
  runtime?: RuntimeSpec;
  homeDir?: string;
  /** Register AgentMux for Claude Code with AGENTMUX_CLAUDE_CHANNEL=1 (dispatch-and-continue via channels). */
  claudeChannel?: boolean;
  /** Set the Claude Code statusline to feed AgentMux's Claude quota (only when none is set). Asked when undefined. */
  claudeStatusline?: boolean;
  /** Install the Windows tray. Asked when undefined. */
  tray?: boolean;
  /** Start the tray with Windows. Asked when undefined. */
  trayAutostart?: boolean;
  /** Register the installed agents (default true). */
  registerAgents?: boolean;
}

export interface SetupAction {
  host: ProviderName;
  status: 'planned' | 'configured' | 'skipped' | 'failed';
  method: 'cli' | 'config';
  detail: string;
}

export interface SetupResult {
  runtime: RuntimeSpec;
  selectedHosts: ProviderName[];
  actions: SetupAction[];
  /** Agent registration, quota feed and tray steps. */
  extras: ExtraAction[];
  /** Per agent: registered, defaults valid, login, usage. */
  readiness: AgentReadiness[];
  ok: boolean;
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const providers = await doctorProviders();
  const installed = providers.filter((item) => item.installed).map((item) => item.provider);
  const selectedHosts = options.hosts ?? await selectHosts(installed, Boolean(options.yes));
  const runtime = options.runtime ?? await resolveRuntimeSpec();
  const homeDir = options.homeDir ?? homedir();
  const hostHealth = await doctorHosts(providers, homeDir);
  const actions: SetupAction[] = [];
  const prompter = makePrompter(!options.yes && Boolean(input.isTTY && output.isTTY));
  try {
  let claudeChannel = options.claudeChannel;
  if (claudeChannel === undefined && selectedHosts.includes('claude')) claudeChannel = await askClaudeChannel(prompter, homeDir);

  for (const host of selectedHosts) {
    const health = providers.find((item) => item.provider === host);
    const hostState = hostHealth.find((item) => item.host === host);
    if (!health?.installed) {
      actions.push({
        host,
        status: 'failed',
        method: host === 'antigravity' ? 'config' : 'cli',
        detail:
          hostLabel(host) +
          ' is not installed. agentmux itself is installed; configure this host after installing it.' +
          (health?.installHint ? ' Install: ' + health.installHint : ''),
      });
      continue;
    }

    if (hostState?.pluginConfigured) {
      actions.push({
        host,
        status: 'skipped',
        method: host === 'antigravity' ? 'config' : 'cli',
        detail:
          'Native agentmux plugin is already configured; direct MCP registration was skipped to avoid duplicate tools.',
      });
      continue;
    }

    try {
      const action = await configureHost(
        host,
        runtime,
        Boolean(options.dryRun),
        homeDir,
        health.executable,
        { claudeChannel },
      );
      actions.push(action);
    } catch (error) {
      actions.push({
        host,
        status: 'failed',
        method: host === 'antigravity' ? 'config' : 'cli',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Workers: every installed agent ends registered with a model and a level that model offers.
  const extras: ExtraAction[] = [];
  if (options.registerAgents !== false) extras.push(...(await setupAgents(installed, prompter, Boolean(options.dryRun))).map((a) => ({ ...a, item: 'Agent ' + a.item })));
  let readiness = await setupReadiness(!options.dryRun, options.homeDir);
  const statusline = await setupClaudeStatusline(prompter, runtime, homeDir, options.claudeStatusline, Boolean(options.dryRun), readiness.find((r) => r.kind === 'claude'));
  if (statusline) extras.push(statusline);
  const tray = await setupTray(prompter, options.tray, options.trayAutostart, Boolean(options.dryRun));
  if (tray) extras.push(tray);
  if (statusline?.status === 'done') readiness = await setupReadiness(!options.dryRun, options.homeDir);

  return {
    runtime,
    selectedHosts,
    actions,
    extras,
    readiness,
    ok: actions.every((action) => action.status !== 'failed') && extras.every((e) => e.status !== 'failed'),
  };
  } finally {
    prompter.close();
  }
}

export async function resolveRuntimeSpec(): Promise<RuntimeSpec> {
  const packageRoot = fileURLToPath(new URL('../', import.meta.url));
  const entry = join(packageRoot, 'dist', 'index.js');
  const packageJson = JSON.parse(
    await readFile(join(packageRoot, 'package.json'), 'utf8'),
  ) as { name?: string; version?: string };
  if(!packageJson.version||!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(packageJson.version))throw new Error('Invalid AgentMux package version');
  const publishedSpec = (packageJson.name ?? '@jiho.ko/agentmux') + '@' + packageJson.version;
  const npxLike = /[\\/]_npx[\\/]/i.test(packageRoot);

  if (npxLike) {
    if(process.platform==='win32'){
      // Native MCP clients may not launch .cmd shims consistently. Prefer
      // the stable npm JavaScript entry, never an ephemeral npx package path.
      const npmEntry=process.env.npm_execpath;
      const candidates=[
        ...(npmEntry&&isAbsolute(npmEntry)?[join(dirname(npmEntry),'npx-cli.js')]:[]),
        join(dirname(process.execPath),'node_modules','npm','bin','npx-cli.js'),
      ];
      for(const candidate of candidates){
        if(/[\\/]_npx[\\/]/i.test(candidate))continue;
        try{await access(candidate);return {command:process.execPath,args:[candidate,'-y',publishedSpec],source:'npx'};}
        catch{/* try the next native npm installation path */}
      }
      throw new Error('Cannot resolve a stable Windows npx entry. Install AgentMux globally with '+formatCommand(['npm','install','-g',publishedSpec])+' and run agentmux setup');
    }
    return {command:'npx',args:['-y',publishedSpec],source:'npx'};
  }
  try{await access(entry);return {command:process.execPath,args:[entry],source:'local'};}
  catch{throw new Error('Local AgentMux build missing. Run npm run build instead of silently registering a published version.');}
}

export function parseHostList(raw: string): ProviderName[] {
  const values = raw
    .split(/[\s,;]+/)
    .map((value) => normalizeHost(value.trim()))
    .filter(Boolean);
  const invalid = values.filter(
    (value) => !(PROVIDERS as readonly string[]).includes(value),
  );
  if (invalid.length > 0) {
    throw new Error('Unknown hosts: ' + invalid.join(', '));
  }
  return [...new Set(values)] as ProviderName[];
}

async function selectHosts(
  installed: ProviderName[],
  yes: boolean,
): Promise<ProviderName[]> {
  if (yes) return installed;

  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      'No hosts selected in a non-interactive terminal. Use --hosts codex,antigravity or --yes.',
    );
  }

  if (installed.length === 0) return [];

  const rl = createInterface({ input, output });
  const selected: ProviderName[] = [];
  try {
    for (const host of installed) {
      const answer = await rl.question(
        'Configure agentmux for ' + hostLabel(host) + '? [Y/n] ',
      );
      if (!/^n(?:o)?$/i.test(answer.trim())) selected.push(host);
    }
  } finally {
    rl.close();
  }
  return selected;
}

export async function configureHost(
  host: ProviderName,
  runtime: RuntimeSpec,
  dryRun: boolean,
  homeDir: string,
  executable?:string,
  options: { claudeChannel?: boolean } = {},
): Promise<SetupAction> {
  const native=executable??(await discoverExecutable(host)).executable;
  if(!native)throw new Error('Native provider executable unavailable: '+host);
  if (host === 'codex') {
    const rendered = ['codex', 'mcp', 'add', 'agentmux', '--', runtime.command, ...runtime.args];
    if (dryRun) {
      return {
        host,
        status: 'planned',
        method: 'cli',
        detail: renderCommand(rendered)+' | install personal AgentMux skill; preserve native permission settings',
      };
    }

    const updated=await updateExistingCodexLaunch(homeDir,runtime.command,runtime.args);
    if(!updated){
      const result=await runCommand(native,['mcp','add','agentmux','--',runtime.command,...runtime.args],{timeoutMs:15000});
      assertSuccess(result,'codex mcp add (existing ambiguous registrations must be edited explicitly)');
    }
    await installPersonalAssets(host,homeDir);
    const forwarding=await ensureCodexForwarding(homeDir);
    return {
      host,
      status: 'configured',
      method: 'cli',
      detail: renderCommand(rendered)+' | '+forwarding,
    };
  }

  if (host === 'claude') {
    const channelEnv = options.claudeChannel ? ['-e', 'AGENTMUX_CLAUDE_CHANNEL=1'] : [];
    const rendered = [
      'claude',
      'mcp',
      'add',
      '--scope',
      'user',
      ...channelEnv,
      'agentmux',
      '--',
      runtime.command,
      ...runtime.args,
    ];
    if (dryRun) {
      return {
        host,
        status: 'planned',
        method: 'cli',
        detail: renderCommand(rendered)+' | install personal AgentMux skill; preserve native permission settings',
      };
    }

    // An existing user-scope entry (for example one left by an older AgentMux) is updated in
    // place; `claude mcp add` refuses to replace it.
    const updated = await updateClaudeUserEntry(homeDir, runtime, Boolean(options.claudeChannel));
    if (!updated) await upsertCliMcp(
      native,
      [
        'mcp',
        'add',
        '--scope',
        'user',
        ...channelEnv,
        'agentmux',
        '--',
        runtime.command,
        ...runtime.args,
      ],
      'claude mcp add',
    );
    await installPersonalAssets(host,homeDir);
    return {
      host,
      status: 'configured',
      method: 'cli',
      detail: renderCommand(rendered),
    };
  }

  const configPath = join(homeDir, '.gemini', 'config', 'mcp_config.json');
  const server = {
    command: runtime.command,
    args: runtime.args,
  };

  if (dryRun) {
    return {
      host,
      status: 'planned',
      method: 'config',
      detail:
        configPath +
        ' -> mcpServers.agentmux = ' +
        JSON.stringify(server)+' | install personal AgentMux skill and read-only agent',
    };
  }

  await mergeJsonMcpConfig(configPath, server);
  await installPersonalAssets(host,homeDir);
  return {
    host,
    status: 'configured',
    method: 'config',
    detail: configPath,
  };
}

async function mergeJsonMcpConfig(
  path: string,
  server: { command: string; args: string[] },
): Promise<void> {
  let value: Record<string, unknown> = {};
  let before:string|undefined;
  try {
    before=await readFile(path,'utf8');
    const raw = before.replace(/^\uFEFF/, '');
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected a JSON object');
      }
      value = parsed as Record<string, unknown>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        'Cannot safely update Antigravity MCP config ' +
          path +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  if (
    value.mcpServers !== undefined &&
    (!value.mcpServers ||
      typeof value.mcpServers !== 'object' ||
      Array.isArray(value.mcpServers))
  ) {
    throw new Error('Existing mcpServers value is not a JSON object');
  }

  const existing = (value.mcpServers as Record<string, unknown> | undefined) ?? {};

  const old = existing.agentmux;
  const metadata = old && typeof old==='object' && !Array.isArray(old) ? old as Record<string,unknown> : {};
  // Keep native tool restrictions and environment configuration, but replace
  // remote transport fields when explicitly installing this local server.
  const { url:_url,httpUrl:_httpUrl,serverUrl:_serverUrl,headers:_headers,type:_type,...preserved }=metadata;
  value.mcpServers = {...existing,agentmux:{...preserved,...server}};
  await updatePersonalFile(path,JSON.stringify(value,null,2)+'\n',{before});
}

export async function removeAntigravityMcpEntry(
  homeDir = homedir(),
): Promise<boolean> {
  const path = join(homeDir, '.gemini', 'config', 'mcp_config.json');
  let value: Record<string, unknown>;

  try {
    const raw = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
    if (!raw.trim()) return false;

    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object');
    }
    value = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error(
      'Cannot safely update Antigravity MCP config ' +
        path +
        ': ' +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  if (
    value.mcpServers !== undefined &&
    (!value.mcpServers ||
      typeof value.mcpServers !== 'object' ||
      Array.isArray(value.mcpServers))
  ) {
    throw new Error('Existing mcpServers value is not a JSON object');
  }

  const servers = value.mcpServers as Record<string, unknown> | undefined;
  if (!servers || !Object.prototype.hasOwnProperty.call(servers, 'agentmux')) {
    return false;
  }

  const nextServers = { ...servers };
  delete nextServers.agentmux;
  value.mcpServers = nextServers;

  const temporary = path + '.' + process.pid + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
    await replaceFile(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return true;
}

async function replaceFile(source: string, destination: string): Promise<void> {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const attempts = process.platform === 'win32' ? 9 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !retryable.has(code) || attempt + 1 >= attempts) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, 10 * 2 ** attempt)),
      );
    }
  }
}

/** Points Claude Code's user-scope `agentmux` MCP entry at this AgentMux, keeping its other
 * fields (env, type). Returns false when there is no such entry. The file is replaced only if
 * Claude did not change it meanwhile, with a backup next to it. */
export async function updateClaudeUserEntry(homeDir: string, runtime: { command: string; args: string[] }, channel: boolean): Promise<boolean> {
  const path = join(process.env.CLAUDE_CONFIG_DIR ?? homeDir, '.claude.json');
  let before: string;
  try { before = await readFile(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const value = JSON.parse(before.replace(/^﻿/, '')) as { mcpServers?: Record<string, Record<string, unknown>> };
  const entry = value.mcpServers?.agentmux;
  if (!entry || typeof entry !== 'object') return false;
  const env = { ...(entry.env && typeof entry.env === 'object' ? entry.env as Record<string, string> : {}) };
  if (channel) env.AGENTMUX_CLAUDE_CHANNEL = '1';
  value.mcpServers!.agentmux = { ...entry, type: entry.type ?? 'stdio', command: runtime.command, args: runtime.args, ...(Object.keys(env).length ? { env } : {}) };
  await updatePersonalFile(path, JSON.stringify(value, null, 2) + (before.endsWith('\n') ? '\n' : ''), { before });
  return true;
}

async function upsertCliMcp(
  command: string,
  addArgs: string[],
  label: string,
): Promise<void> {
  const first = await runCommand(command, addArgs, { timeoutMs: 15_000 });
  if (first.exitCode === 0) return;

  const output = [
    first.error,
    first.stderr,
    first.stdout,
  ]
    .filter(Boolean)
    .join('\n');

  if (!/already exists|already configured|duplicate|name.*exists/i.test(output)) {
    assertSuccess(first, label);
    return;
  }

  // Claude manages its user MCP configuration (which can also contain
  // unrelated account/project data). Do not delete it and hope a re-add works.
  // A repeated setup may be left unchanged only after a native get confirms the
  // exact launch command and arguments; otherwise require scoped migration.
  const current=await runCommand(command,['mcp','get','agentmux'],{timeoutMs:10000});
  const expected=addArgs.slice(addArgs.indexOf('--')+1);
  const lines=current.stdout.split(/\r?\n/);
  const commandLine=lines.find(l=>/^\s*Command:\s*/i.test(l))?.replace(/^\s*Command:\s*/i,'').trim();
  const argsLine=lines.find(l=>/^\s*Args:\s*/i.test(l))?.replace(/^\s*Args:\s*/i,'').trim();
  // Compare only unambiguous renderings, not a substring match.
  const sameCommand=commandLine===expected[0]||commandLine===JSON.stringify(expected[0]);
  const expectedArgs=expected.slice(1);
  const scopeLine=lines.find(l=>/^\s*Scope:\s*/i.test(l));
  const userScope=/^\s*Scope:\s*User(?:\s|$)/i.test(scopeLine??'');
  const sameArgs=argsLine===JSON.stringify(expectedArgs)||argsLine===expectedArgs.map(part=>(/\s|"/.test(part)?JSON.stringify(part):part)).join(' ')||
    (expectedArgs.length===1&&argsLine===expectedArgs[0])||
    (expectedArgs.every(a=>!/\s|"/.test(a))&&argsLine===expectedArgs.join(' '));
  if(current.exitCode===0&&userScope&&sameCommand&&sameArgs)return;
  throw new Error(label+' found an existing AgentMux entry; preserve it and update only that entry using the native user-scope MCP configuration, then rerun setup');
}

function assertSuccess(
  result: Awaited<ReturnType<typeof runCommand>>,
  label: string,
): void {
  if (result.exitCode === 0) return;
  throw new Error(
    label +
      ' failed: ' +
      (result.error || result.stderr || result.stdout || 'exit code ' + result.exitCode),
  );
}

function normalizeHost(value: string): string {
  if (/^(agy|antigravity)$/i.test(value)) return 'antigravity';
  if (/^claude(?:-code)?$/i.test(value)) return 'claude';
  if (/^codex$/i.test(value)) return 'codex';
  return value.toLowerCase();
}

function hostLabel(host: ProviderName): string {
  if (host === 'claude') return 'Claude Code';
  if (host === 'antigravity') return 'Antigravity';
  return 'Codex';
}

function renderCommand(parts: string[]): string {
  return formatCommand(parts);
}
