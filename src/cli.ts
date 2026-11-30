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
import { PROVIDERS, type ProviderName } from './types.js';
import { visibleJobs,progressLine,watchJobs } from './progress.js';

export const CLI_COMMANDS = new Set([
  'setup',
  'doctor',
  'status',
  'watch',
  'session',
  'broker',
  'usage',
  'models',
  'model-default',
  'plugins',
  'help',
  '--help',
  '-h',
  '--version',
  '-v',
]);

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

  if(command==='models'||command==='model-default'){
    const store=new StateStore(process.env.AGENTMUX_STATE_PATH);
    if(command==='model-default'&&!argv[1]){
      process.stdout.write(JSON.stringify((await store.load()).providerDefaults??{},null,2)+'\n');
      return 0;
    }
    const provider=argv[1] as ProviderName;
    if(!PROVIDERS.includes(provider))throw new Error('Specify codex, claude, or antigravity');
    if(command==='models'){
      const broker=await existingBroker(store.path);
      const catalog=broker?await broker.models(provider):await new JobRuntime(store,{mode:'local',persistent:false,pid:process.pid,instanceId:'models'}).models(provider);
      process.stdout.write(JSON.stringify(catalog,null,2)+'\n');
      return 0;
    }
    const value=argv[2];
    if(!value){
      process.stdout.write(((await store.load()).providerDefaults?.[provider]??'native default')+'\n');
      return 0;
    }
    if(process.env.AGENTMUX_AGENT_ID)throw new Error('Only the external user may change provider defaults');
    if(argv.length!==3||(value!=='--clear'&&(!/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/.test(value))))throw new Error('Provide one native model ID or --clear');
    await store.transaction(s=>{
      const defaults=s.providerDefaults??={};
      if(value==='--clear')delete defaults[provider];else defaults[provider]=value;
    });
    process.stdout.write(provider+' worker default: '+(value==='--clear'?'native default':value)+'\n');
    return 0;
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
        if(p.usage?.report)process.stdout.write(p.usage.report+'\n');
        if(p.usageNote)process.stdout.write(p.provider+': '+p.usageNote+'\n');
        if(!p.usage)process.stdout.write(p.provider+' quota: unknown\n');
      }
    }
    return 0;
  }

  if(command==='session'){
    if(!argv[1])throw new Error('Use agentmux session <agent-or-job-id>');
    const state=await new StateStore(process.env.AGENTMUX_STATE_PATH).load();
    const jobs=visibleJobs(state,process.env.AGENTMUX_AGENT_ID,argv[1]);
    const job=jobs.find(j=>j.jobId===argv[1])??jobs.at(-1);
    if(!job)throw new Error('Session has no job history');
    const agent=state.agents[job.agentId];
    const busy=Object.values(state.jobs).some(j=>j.agentId===agent.id&&(j.status==='queued'||j.status==='running'));
    const uncertain=agent.recoveryRequired||job.status==='unknown';
    const nativeId=job.nativeSessionId;
    const command=nativeId&&/^[A-Za-z0-9._:-]{1,200}$/.test(nativeId)&&!busy&&!uncertain
      ? job.provider==='codex'?['codex','resume',nativeId]:job.provider==='claude'?['claude','--resume',nativeId]:['agy','--conversation',nativeId]
      :undefined;
    process.stdout.write(JSON.stringify({agentId:agent.id,jobId:job.jobId,provider:job.provider,nativeSessionId:nativeId,
      cwd:job.cwd,status:job.status,nativeResume:command,
      note:busy?'AgentMux is still using this session; observe with watch instead.':
        uncertain?'Execution outcome needs inspection before resuming.':
        command?'After all AgentMux work ends, run the native command in cwd to inspect/resume. This is interactive, not read-only; do not simultaneously send another AgentMux turn.':
        'Native session ID is not available for interactive resume.'},null,2)+'\n');
    return 0;
  }
  if(command==='watch'){
    const store=new StateStore(process.env.AGENTMUX_STATE_PATH);
    const controller=new AbortController();
    const stop=()=>controller.abort();
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    try{
      process.stdout.write('AgentMux read-only activity monitor; Ctrl+C stops the monitor, not jobs.\n');
      await watchJobs(()=>store.load(),{callerId:process.env.AGENTMUX_AGENT_ID,target:argv[1],signal:controller.signal,emit:line=>process.stdout.write(line+'\n')});
    }finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
    return 0;
  }
  if(command==='status'){
    const state=await new StateStore(process.env.AGENTMUX_STATE_PATH).load();
    const caller=process.env.AGENTMUX_AGENT_ID?state.agents[process.env.AGENTMUX_AGENT_ID]:undefined;
    if(process.env.AGENTMUX_AGENT_ID&&!caller)throw new Error('Unknown managed agent');
    const sessions=Object.values(state.agents).filter(a=>!caller||a.id===caller.id||Boolean(caller.teamId&&caller.teamId===a.teamId)).map(a=>{
      const jobs=Object.values(state.jobs).filter(j=>j.agentId===a.id);
      const compact=(j:typeof jobs[number]|undefined)=>j?{id:j.id,status:j.status,provider:j.provider,code:j.failure?.code,error:j.failure?.message??j.error,action:j.failure?.action,recoveryJobId:j.recoveryJobId}:undefined;
      return {id:a.id,teamId:a.teamId,provider:a.provider,status:a.status,cwd:a.cwd,access:a.access,model:a.model,nativeSessionId:a.nativeSessionId,
        latest:compact(jobs.find(j=>j.id===a.latestJobId)),blocked:compact(jobs.find(j=>j.id===a.blockedByJobId)),
        pending:jobs.filter(j=>j.status==='queued'||j.status==='running').map(compact)};
    });
    const progress=visibleJobs(state,process.env.AGENTMUX_AGENT_ID);
    const report={stateOnly:true,sessions,progress};
    if(argv.includes('--json'))process.stdout.write(JSON.stringify(report,null,2)+'\n');
    else{
      process.stdout.write('AgentMux persisted sessions (not a live-process assertion)\n');
      for(const p of progress)process.stdout.write(progressLine(p)+'\n');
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
      '  agentmux status [--json] Inspect persisted work, progress and native session IDs',
      '  agentmux watch [agent-or-job-id] Read-only live monitor in this terminal',
      '  agentmux session <agent-or-job-id> Native session ID and safe resume guidance',
      '  agentmux models <provider> Inspect native model catalog where supported',
      '  agentmux model-default [provider] [model|--clear] Set a persistent worker default',
      '  agentmux broker stop    Stop only an idle broker',
      '  agentmux usage capture-claude  Optional native statusline stdin feed',
      '  agentmux plugins         Show native plugin installation paths',
      '  agentmux plugins install Optional native plugin installation',
      '  agentmux plugins status  Show native-plugin/direct-MCP status',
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
