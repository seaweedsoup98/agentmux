import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { doctorHosts, doctorProviders } from './doctor.js';
import { installNativePlugins } from './plugin-install.js';
import { parseHostList, runSetup } from './setup.js';
import { StateStore } from './state.js';
import { existingBroker, stopIdleBroker } from './broker-client.js';
import { JobRuntime } from './runtime.js';
import { parseClaudeStatusline } from './usage.js';
import { rememberUsage } from './provider-health.js';
import { reportCliError, runAgentsCommand, type CliOutput } from './agents-cli.js';
import { runTrayCommand, runTraySnapshot } from './tray-cli.js';

export async function runCli(argv: string[]): Promise<number> {
  const command = argv[0] ?? 'help';

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return 0;
  }

  if (command === '--version' || command === '-v') {
    const pkg = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: string };
    process.stdout.write('agentmux ' + (pkg.version ?? 'unknown') + '\n');
    return 0;
  }

  if (command === 'wait') {
    const { runWaitCommand } = await import('./wait-cli.js');
    return runWaitCommand(argv.slice(1), (line) => { process.stdout.write(line + '\n'); });
  }

  if (command === 'agents' || command === 'tray-snapshot' || command === 'tray') {
    const out: CliOutput = { json: argv.includes('--json'), write: (text) => { process.stdout.write(text); } };
    try {
      if (command === 'agents') return await runAgentsCommand(argv.slice(1), out);
      if (command === 'tray') return await runTrayCommand(argv.slice(1), out);
      return await runTraySnapshot(argv.slice(1), out);
    } catch (error) {
      return reportCliError(error, out, (text) => { process.stderr.write(text); });
    }
  }

  if (command === 'doctor') {
    const json = argv.includes('--json');
    const store = new StateStore(process.env.AGENTMUX_STATE_PATH);
    const localProviders=await doctorProviders();
    const hosts=await doctorHosts(localProviders);
    let providers:Awaited<ReturnType<JobRuntime['providers']>>;
    let executionEnvironment='current-shell';
    let brokerNote:string|undefined;
    const options={refresh:true,details:true,usage:argv.includes('--usage')};
    const local=()=>new JobRuntime(store,{mode:'local',persistent:false,pid:process.pid,instanceId:'doctor'}).providers(options);
    try{
      const broker=await existingBroker(store.path);
      if(broker){
        providers=await broker.providers(options);executionEnvironment='broker';
      }else providers=await local();
    }catch(error){
      brokerNote=error instanceof Error?error.message:String(error);
      providers=await local();
    }
    const pathDifferences=providers.filter(p=>localProviders.find(x=>x.provider===p.provider)?.executable!==p.executable).map(p=>p.provider);
    if(json){
      process.stdout.write(JSON.stringify({providers,hosts,executionEnvironment,localProviders,pathDifferences,brokerNote},null,2)+'\n');
      return 0;
    }
    printDoctor(providers,hosts);
    process.stdout.write('\nExecution environment: '+executionEnvironment+'\n');
    if(brokerNote)process.stdout.write('Broker diagnostic: '+brokerNote+'\n');
    if(pathDifferences.length)process.stdout.write('CLI paths differ from current shell: '+pathDifferences.join(', ')+'; after active work ends, close old hosts and run agentmux broker stop before reopening a fresh host.\n');
    for(const p of providers){
      for(const b of p.blocks)process.stdout.write(p.provider+' blocked ('+(b.model??'profile')+'): '+b.failure.code+' until '+b.until+'\n');
      if(options.usage){
        for(const w of p.usage?.windows??[])process.stdout.write(p.provider+' '+w.pool+'/'+w.window+': '+(w.usedPercent===undefined?'unknown':w.usedPercent+'% used')+(w.resetsAt?' resets '+w.resetsAt:'')+'; observed '+(w.observedAt??p.usage?.observedAt)+'\n');
        if(p.usage?.report&&!p.usage.windows.length)process.stdout.write(p.provider+' quota: usage unparsed; native report follows\n'+p.usage.report+'\n');
        if(p.usageNote)process.stdout.write(p.provider+': '+p.usageNote+'\n');
        if(!p.usage)process.stdout.write(p.provider+' quota: unknown'+(p.usageSetup?' ('+p.usageSetup+')':'')+'\n');
      }
    }
    return 0;
  }

  if(command==='broker'){
    if(argv[1]!=='stop')throw new Error('Use agentmux broker stop');
    const result=await stopIdleBroker(new StateStore(process.env.AGENTMUX_STATE_PATH).path);
    process.stdout.write(result==='stopped'?'Idle broker stopping. Reopen a fresh native host after exit.\n':'No running broker found.\n');
    return 0;
  }
  if(command==='usage'){
    if(argv[1]!=='capture-claude')throw new Error('Use agentmux usage capture-claude with native statusline JSON on stdin');
    if(process.stdin.isTTY)throw new Error('Claude statusline JSON must be piped on stdin');
    let input='';
    process.stdin.setEncoding('utf8');
    for await(const chunk of process.stdin){input+=chunk;if(input.length>256*1024)throw new Error('Statusline input exceeded limit');}
    const snapshot=parseClaudeStatusline(JSON.parse(input));
    if(snapshot){
      await new StateStore(process.env.AGENTMUX_STATE_PATH).transaction(s=>rememberUsage(s,snapshot));
      process.stdout.write(snapshot.windows.map(w=>w.window+' '+(w.usedPercent===undefined?'?':w.usedPercent+'%')).join(' | ')+'\n');
    }
    return 0;
  }

  if (command === 'setup') {
    const hostsRaw = valuesAfter(argv, '--hosts');
    const result = await runSetup({
      hosts: hostsRaw ? parseHostList(hostsRaw.join(',')) : undefined,
      dryRun: argv.includes('--dry-run'),
      yes: argv.includes('--yes') || argv.includes('-y'),
      claudeChannel: argv.includes('--claude-channel'),
    });

    process.stdout.write(
      'agentmux setup\n\nRuntime: ' +
        result.runtime.command +
        ' ' +
        result.runtime.args.join(' ') +
        '\n\n',
    );
    for (const action of result.actions) {
      const mark =
        action.status === 'configured'
          ? '✓'
          : action.status === 'planned'
            ? '→'
            : action.status === 'skipped'
              ? '-'
              : '✗';
      process.stdout.write(
        mark + ' ' + label(action.host) + ': ' + action.detail + '\n',
      );
    }

    if (result.selectedHosts.length === 0) {
      process.stdout.write(
        '\nNo installed host was selected. agentmux can remain installed without any provider or UI configured.\n',
      );
    }

    process.stdout.write(
      '\nRun "agentmux doctor" after provider login or configuration changes.\n',
    );
    return result.ok ? 0 : 1;
  }

  if (command === 'plugins') {
    const subcommand = argv[1] ?? 'show';

    if (subcommand === 'install') {
      const hostsRaw = valuesAfter(argv, '--hosts');
      const result = await installNativePlugins({
        hosts: hostsRaw ? parseHostList(hostsRaw.join(',')) : undefined,
        dryRun: argv.includes('--dry-run'),
        replaceMcp: argv.includes('--replace-mcp'),
      });

      process.stdout.write('agentmux native plugins\n\n');
      for (const action of result.actions) {
        const mark =
          action.status === 'installed'
            ? '✓'
            : action.status === 'planned'
              ? '→'
              : action.status === 'skipped'
                ? '-'
                : '✗';
        process.stdout.write(
          mark +
            ' ' +
            label(action.host) +
            ': ' +
            (action.detail ?? action.status) +
            '\n',
        );
        if (action.status === 'planned') {
          for (const command of action.commands) {
            process.stdout.write('    ' + command + '\n');
          }
        }
      }

      if (result.selectedHosts.length === 0) {
        process.stdout.write(
          'No installed plugin host was detected. Use --hosts to request a specific host.\n',
        );
      }

      process.stdout.write(
        '\nIMPORTANT: fully exit and relaunch each host after plugin installation. Starting only a new chat/thread may not reload plugin MCP tools.\n',
      );
      return result.ok ? 0 : 1;
    }

    if (subcommand === 'status') {
      const providers = await doctorProviders();
      const hosts = await doctorHosts(providers);
      process.stdout.write('agentmux native plugin status\n\n');
      for (const host of hosts) {
        const status = !host.installed
          ? 'host missing'
          : host.pluginConfigured
            ? 'plugin installed'
            : host.mcpConfigured
              ? 'direct MCP only'
              : 'not installed';
        process.stdout.write(pad(label(host.host), 16) + status + '\n');
      }
      return 0;
    }

    if (subcommand !== 'show') {
      throw new Error(
        'Unknown plugins subcommand: ' +
          subcommand +
          '. Use install, status, or show.',
      );
    }

    const root = fileURLToPath(new URL('../', import.meta.url));
    const codexPath = join(root, 'plugins', 'codex');
    const claudePath = join(root, 'plugins', 'claude');
    const antigravityPath = join(root, 'plugins', 'antigravity');

    process.stdout.write(
      [
        'Native plugin bundles',
        '',
        'Recommended:',
        '  agentmux plugins install',
        '  agentmux plugins install --hosts codex claude antigravity',
        '  agentmux plugins install --hosts codex antigravity --replace-mcp',
        '',
        'Codex / OpenAI: ' + codexPath,
        '  codex plugin marketplace add seaweedsoup98/agentmux --ref main',
        '  codex plugin add agentmux@agentmux',
        '',
        'Claude Code: ' + claudePath,
        '  claude plugin marketplace add seaweedsoup98/agentmux@main --scope user',
        '  claude plugin install agentmux@agentmux --scope user',
        '  claude plugin enable agentmux@agentmux --scope user',
        '',
        'Antigravity: ' + antigravityPath,
        '  agy plugin install ' + JSON.stringify(antigravityPath),
        '',
        'Plugin MCP bundles use their exact package version. For local candidates, use setup instead of marketplace installation.',
        '',
      ].join('\n'),
    );
    return 0;
  }

  process.stderr.write('Unknown agentmux command: ' + command + '\n\n');
  printHelp();
  return 2;
}

function printDoctor(
  providers: Awaited<ReturnType<typeof doctorProviders>>,
  hosts: Awaited<ReturnType<typeof doctorHosts>>,
): void {
  process.stdout.write('agentmux doctor\n\nProviders\n');
  for (const provider of providers) {
    const version = provider.version ? '  ' + provider.version : '';
    const auth = provider.auth === 'unknown' ? ' (auth unknown)' : '';
    process.stdout.write(
      pad(label(provider.provider), 16) +
        pad(provider.state, 16) +
        version +
        auth +
        '\n',
    );
    if (provider.state === 'missing' && provider.installHint) {
      process.stdout.write('  install: ' + provider.installHint + '\n');
    }
    if (provider.state === 'auth_required' && provider.loginHint) {
      process.stdout.write('  login: ' + provider.loginHint + '\n');
    }
    if (provider.error && provider.state !== 'missing') {
      process.stdout.write('  note: ' + provider.error + '\n');
    }
    for (const warning of provider.warnings ?? []) {
      process.stdout.write('  warning: ' + warning + '\n');
    }
  }

  process.stdout.write('\nMCP hosts\n');
  for (const host of hosts) {
    const status = !host.installed
      ? 'not installed'
      : host.mcpConfigured
        ? 'configured'
        : host.pluginConfigured
          ? 'plugin'
          : 'not configured';
    process.stdout.write(pad(label(host.host), 16) + status + '\n');
    const target = host.agentmuxServer;
    if (target?.status === 'other_version' || target?.status === 'missing_entry') {
      process.stdout.write('  warning: launches ' + (target.status === 'missing_entry' ? 'a missing file ' : 'AgentMux ' + target.version + ' at ') +
        (target.entry ?? target.command) + '; run agentmux setup from this version and restart the host\n');
    }
  }
}

function printHelp(): void {
  process.stdout.write(
    [
      'agentmux',
      '',
      'Usage:',
      '  agentmux                 Start the MCP stdio server',
      '  agentmux setup           Recommended: direct MCP and personal skills for installed hosts',
      '  agentmux doctor [--json] [--usage] Check native CLI/host/broker state and optional quota',
      '  agentmux broker stop    Stop only an idle broker',
      '  agentmux wait <job...> [--any] [--timeout-s N] [--state F]  Block until the jobs (--any: one of them) finish, then print their results (hosts run it in the background)',
      '  agentmux usage capture-claude  Optional native statusline stdin feed',
      '  agentmux plugins         Show native plugin installation paths',
      '  agentmux plugins install Optional native plugin installation',
      '  agentmux plugins status  Show native-plugin/direct-MCP status',
      '  agentmux agents list [--json]                 Registered agents, defaults and catalogs',
      '  agentmux agents probe <kind> [--transport t]  Read the live model catalog (no prompt is sent)',
      '  agentmux agents register <kind> --model <name> [--thought <level>] [--transport acp|app-server|cli]',
      '  agentmux agents set-default <kind> --model <name> [--thought <level>] [--clear-thought]',
      '  agentmux agents enable|disable|remove|refresh <kind>',
      '  agentmux agents role-default <role> --thought <level> | --clear',
      '  agentmux agents worker-mcp claude|codex agentmux|user  MCP servers workers load (default: only AgentMux)',
      '  agentmux tray-snapshot --json [--usage]      Tray status document (agents, health, usage, sessions)',
      '  agentmux tray install [--autostart] [--start] [--npx] [--no-shortcut]   Windows tray',
      '  agentmux tray uninstall | start',
      '',
      'Agent kinds: antigravity (agy), codex, claude. Model names may be informal ("opus 5.5", "3.8 flash high").',
      '',
      'Setup options:',
      '  --hosts <list>   codex,claude,antigravity (aliases: claude-code, agy)',
      '  --dry-run        Show changes without modifying host configuration',
      '  -y, --yes        Configure all detected installed hosts without prompting',
      '',
      'Examples:',
      '  agentmux setup --hosts codex,antigravity',
      '  agentmux setup --yes',
      '  agentmux setup --hosts claude --dry-run',
      '  agentmux setup --hosts claude --claude-channel   (push results into Claude Code; start it with',
      '                                                    claude --dangerously-load-development-channels server:agentmux)',
      '  agentmux plugins install --hosts codex antigravity --replace-mcp',
      '',
    ].join('\n'),
  );
}

function valuesAfter(argv: string[], flag: string): string[] | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;

  const values: string[] = [];
  for (let cursor = index + 1; cursor < argv.length; cursor += 1) {
    const value = argv[cursor];
    if (!value || value.startsWith('-')) break;
    values.push(value);
  }

  if (values.length === 0) {
    throw new Error(flag + ' requires at least one value');
  }
  return values;
}

function label(provider: 'codex' | 'claude' | 'antigravity'): string {
  if (provider === 'claude') return 'Claude Code';
  if (provider === 'antigravity') return 'Antigravity';
  return 'Codex';
}

function pad(value: string, width: number): string {
  return value.length >= width ? value + ' ' : value.padEnd(width);
}
