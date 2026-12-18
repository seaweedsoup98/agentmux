import { runNativeAccounts } from './native-accounts.js';
import { runAccounts, runAccountUsage } from './accounts.js';
import { readFile } from 'node:fs/promises';
import {
  agentsCheck,
  agentsList,
  agentsProbe,
  agentsRefresh,
  agentsRegister,
  agentsRoleDefault,
  agentsSetDefault,
  agentsToggleOrRemove,
  agentsWorkerMcp,
  agentsWorkerSpawn,
  reportCliError,
  type CliOutput,
} from '../agents-cli.js';
import {
  TRAY_INSTALL_OPTIONS,
  TRAY_JSON_OPTIONS,
  TRAY_SNAPSHOT_OPTIONS,
  trayInstallAction,
  traySnapshotAction,
  trayJobAction,
  trayDismissAction,
  trayReadAction,
  trayStartAction,
  trayUninstallAction,
} from '../tray-cli.js';
import { CANCEL_COMMAND } from './cancel.js';
import { EXIT_OK } from './exit-codes.js';
import {
  runBrokerStopHandler,
  runDoctorHandler,
  runPluginsInstallHandler,
  runPluginsShowHandler,
  runPluginsStatusHandler,
  runSetupHandler,
  runUsageCaptureClaudeHandler,
  runUsageStatuslineInstallHandler,
  runUsageStatuslineRemoveHandler,
  runUsageStatuslineStatusHandler,
} from './handlers.js';
import { formatCommandHelp, formatRootHelp } from './help.js';
import { runStatusHandler } from './status.js';
import { runUninstallHandler } from './uninstall.js';
import { runUpdateHandler } from './update.js';
import { runAgentsUpdateHandler } from './agents-update.js';
import { matchCommandPath } from './parser.js';
import { UsageError, type CliIo, type CommandSpec, type CommandTable, type OptionSpec, type PositionalSpec } from './types.js';

const JSON_OPTION: OptionSpec = {
  name: 'json',
  type: 'boolean',
  description: 'Output machine-readable JSON',
};

const HOSTS_OPTION: OptionSpec = {
  name: 'hosts',
  type: 'string',
  multiple: true,
  arg: '<list>',
  description: 'Comma-separated hosts: codex, claude, antigravity (agy)',
};

const DRY_RUN_OPTION: OptionSpec = {
  name: 'dry-run',
  type: 'boolean',
  description: 'Show changes without modifying configuration',
};

const KIND_POSITIONAL: PositionalSpec = {
  name: 'kind',
  description: 'Agent kind: antigravity (agy), codex, or claude',
};

const MODEL_OPTION: OptionSpec = {
  name: 'model',
  type: 'string',
  arg: '<name>',
  description: 'Model ID or informal name',
};

const ORCHESTRATOR_OPTION: OptionSpec = {
  name: 'orchestrator',
  type: 'string',
  arg: '<json>',
  description: 'Antigravity orchestrator models: {"planner":"<name> (<effort>)","executor":"<name> (<effort>)"}',
};

const EFFORT_OPTION: OptionSpec = {
  name: 'effort',
  type: 'string',
  arg: '<level>',
  aliases: ['thought'],
  description: 'Reasoning effort level (low, medium, high, xhigh, max)',
};

const USAGE_PROBE_OPTION: OptionSpec = {
  name: 'usage',
  type: 'boolean',
  negatable: true,
  description: 'Probe provider quota usage (default: on)',
};

async function runWithCliError(
  json: boolean,
  io: CliIo,
  fn: (out: CliOutput) => Promise<number>,
): Promise<number> {
  const out: CliOutput = { json, write: (text) => io.stdout(text) };
  try {
    return await fn(out);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    return reportCliError(error, out, (text) => io.stderr(text));
  }
}

export async function readPackageVersion(): Promise<string> {
  const pkg = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version?: string };
  return pkg.version ?? 'unknown';
}

export const WAIT_COMMAND: CommandSpec = {
  path: ['wait'],
  summary: 'Block until jobs finish and print results',
  description:
    'Used by hosts as a background shell command so they are woken when worker jobs finish. Only a host marks the results it receives read: pass --host with the host session id; without it the results are printed and nothing is marked.',
  positionals: [
    { name: 'job_id', description: 'Job ID(s) or inbox with --host for a registered Claude or AGY host', required: true, variadic: true },
  ],
  options: [
    { name: 'any', type: 'boolean', description: 'Return as soon as any job finishes' },
    {
      name: 'timeout',
      type: 'string',
      arg: '<duration>',
      aliases: ['timeout-s'],
      description: 'Max wait time (e.g. 30, 30s, 30m, 2h; default 2h)',
    },
    { name: 'state', type: 'string', arg: '<path>', description: 'Path to state.json' },
    {
      name: 'host',
      type: 'string',
      arg: '<id>',
      description: 'Host session id the results are addressed to; only its receipts are marked read',
    },
  ],
  examples: ['agentmux wait j_123 --timeout 30m', 'agentmux wait j_1 j_2 --any --host h_abc'],
  run: async (ctx) => {
    const { parseDurationMs, executeWait } = await import('../wait-cli.js');
    const timeoutRaw = ctx.options.timeout as string | undefined;
    const timeoutMs = timeoutRaw !== undefined ? parseDurationMs(timeoutRaw) : undefined;
    return executeWait(
      {
        jobIds: ctx.positionals,
        any: ctx.options.any === true,
        host: ctx.options.host as string | undefined,
        timeoutMs,
        statePath: ctx.options.state as string | undefined,
      },
      (line) => ctx.io.stdout(line + '\n'),
    );
  },
};

export const CLI_TABLE: CommandTable = {
  name: 'agentmux',
  summary: 'Use any coding agent as a subagent of another',
  notes: [
    'Agent kinds: antigravity (agy), codex, claude.',
    'Model names may be informal (e.g. "opus 5.5", "3.8 flash high").',
  ],
  examples: [
    'agentmux setup --hosts codex,antigravity',
    'agentmux setup --yes',
    'agentmux doctor --usage',
  ],
  commands: [
    {
      path: ['agy-host'],
      summary: 'Open a named read-only AGY session with automatic inbox input',
      description: 'Type one prompt per line. Incoming host messages use the same session and may run after the current reply. EOF closes the session.',
      positionals: [{ name: 'name', description: 'Independent host name', required: true }],
      run: async ctx => (await import('./agy-host.js')).runAgyHost(ctx.positionals[0], ctx.io),
    },
    {
      path: ['setup'],
      summary: 'Configure hosts, skills, and registered agents',
      description:
        'Registers MCP and skills for installed hosts, registers worker agents, and optionally sets up the Claude quota feed and the Windows tray. ' +
        'A second run changes only what is out of date; `status` lists what is installed.',
      options: [
        HOSTS_OPTION,
        DRY_RUN_OPTION,
        {
          name: 'yes',
          type: 'boolean',
          short: 'y',
          description: 'Configure all detected installed hosts without prompting',
        },
        {
          name: 'agents',
          type: 'boolean',
          negatable: true,
          description: 'Register installed agents (default: on)',
        },
        {
          name: 'claude-channel',
          type: 'boolean',
          negatable: true,
          hidden: true,
          description: 'Ignored: Claude Code channel push was removed',
        },
        {
          name: 'claude-statusline',
          type: 'boolean',
          negatable: true,
          description: 'Set up Claude Code statusline quota feed',
        },
        {
          name: 'tray',
          type: 'boolean',
          negatable: true,
          description: 'Install or skip the Windows tray app (Windows only; --yes installs it)',
        },
        {
          name: 'autostart',
          type: 'boolean',
          negatable: true,
          aliases: ['tray-autostart'],
          description: 'Start the Windows tray on sign-in (Windows only)',
        },
        {
          name: 'refresh',
          type: 'boolean',
          description: 'Update only what is installed and out of date, and ask nothing (agentmux update runs it)',
        },
      ],
      examples: [
        'agentmux setup --hosts codex,antigravity',
        'agentmux setup --yes',
        'agentmux setup --hosts claude --dry-run',
      ],
      run: (ctx) =>
        runSetupHandler(
          {
            hosts: ctx.options.hosts as string[] | undefined,
            dryRun: ctx.options['dry-run'] === true,
            yes: ctx.options.yes === true,
            claudeChannel: ctx.options['claude-channel'] as boolean | undefined,
            claudeStatusline: ctx.options['claude-statusline'] as boolean | undefined,
            tray: ctx.options.tray as boolean | undefined,
            autostart: ctx.options.autostart as boolean | undefined,
            agents: ctx.options.agents as boolean | undefined,
            refresh: ctx.options.refresh === true,
          },
          ctx.io,
        ),
    },
    {
      path: ['status'],
      summary: 'Show this AgentMux, its broker, hosts to restart, and installed items',
      description:
        'Reads host config files and asks a running broker; it starts nothing and runs no host mcp command. ' +
        'Exits 1 when an installed item is outdated or broken.',
      options: [JSON_OPTION],
      run: (ctx) => runStatusHandler({ json: ctx.options.json === true }, ctx.io),
    },
    {
      path: ['doctor'],
      summary: 'Check native CLIs, hosts, and broker state',
      options: [
        JSON_OPTION,
        { name: 'usage', type: 'boolean', description: 'Probe provider quota usage' },
      ],
      run: (ctx) =>
        runDoctorHandler(
          { json: ctx.options.json === true, usage: ctx.options.usage === true },
          ctx.io,
        ),
    },
    {
      path: ['update'],
      summary: 'Update a global install to the latest AgentMux, then refresh what setup installed',
      description:
        'Asks npm for the latest published version (npm view @jiho.ko/agentmux dist-tags.latest, with your npm config). ' +
        'With --check it only shows the running and latest versions and how AgentMux was launched; the answer is kept for 6 hours. ' +
        'Without it, from a global install, it runs npm install -g with that version, then setup --refresh of the new version, ' +
        'which updates only what is installed and out of date. It asks first; without a terminal only --yes updates. ' +
        'npx runs whatever version you name, and a source checkout updates with git, so neither is updated. Exits 0 when already up to date.',
      options: [
        { name: 'check', type: 'boolean', description: 'Only show whether a newer version is published' },
        { name: 'refresh', type: 'boolean', description: 'With --check: ask npm now instead of using the answer from the last 6 hours' },
        { name: 'yes', type: 'boolean', short: 'y', description: 'Update without asking' },
        { name: 'pause', type: 'boolean', hidden: true, description: 'Wait for Enter at the end (the tray\'s console window)' },
        JSON_OPTION,
      ],
      examples: ['agentmux update --check', 'agentmux update', 'agentmux update --yes'],
      run: (ctx) =>
        runUpdateHandler(
          {
            check: ctx.options.check === true,
            refresh: ctx.options.refresh === true,
            yes: ctx.options.yes === true,
            json: ctx.options.json === true,
            pause: ctx.options.pause === true,
          },
          ctx.io,
        ),
    },
    {
      path: ['uninstall'],
      summary: 'Remove what setup installed; run it before npm uninstall -g',
      description:
        'Removes what setup installed: the AgentMux MCP entries, skills, the Antigravity worker profile, Codex env_vars, ' +
        'the AgentMux Claude statusline, the Windows tray and config backups. Your own statusline, other MCP servers and ' +
        'the rest of your settings stay. It also removes an enabled native AgentMux plugin when the host has a command for it ' +
        '(otherwise it says how), stops an idle broker (a busy one keeps running), and removes the worktrees workers made in ' +
        'your repositories that have no work left; worktrees with work are kept and listed. It shows the plan and asks first. ' +
        'Run it before npm uninstall -g @jiho.ko/agentmux. If the package is already gone, ' +
        'npx -y "@jiho.ko/agentmux@latest" uninstall does it. Exits 1 when something could not be removed.',
      options: [
        { name: 'yes', type: 'boolean', short: 'y', description: 'Uninstall without asking' },
        { name: 'dry-run', type: 'boolean', description: 'Show the plan; change nothing' },
        {
          name: 'purge',
          type: 'boolean',
          description: 'Also delete ~/.agentmux (state, logs, backups, tray files) once the broker is stopped',
        },
        {
          name: 'force',
          type: 'boolean',
          description: 'With --purge: delete it even when worktrees with work are kept there',
        },
        JSON_OPTION,
      ],
      examples: [
        'agentmux uninstall',
        'agentmux uninstall --dry-run',
        'agentmux uninstall --yes --purge',
        'npx -y "@jiho.ko/agentmux@latest" uninstall',
      ],
      run: (ctx) =>
        runUninstallHandler(
          {
            yes: ctx.options.yes === true,
            dryRun: ctx.options['dry-run'] === true,
            purge: ctx.options.purge === true,
            force: ctx.options.force === true,
            json: ctx.options.json === true,
          },
          ctx.io,
        ),
    },
    { path: ['accounts'], summary: 'Manage saved logins and worker profiles', defaultSubcommand: 'list' },
    ...(['saved','enroll','switch','remove'] as const).map((action): CommandSpec => ({
      path:['accounts',action],
      summary:{saved:'List the logins and mark the selected one; --json adds their usage (agy, claude, codex)',
        enroll:'Add a login with the agent\'s own browser sign-in (agy, claude, codex)',
        remove:'Sign out and delete a login that is not selected',
        switch:'Use a login from the next turn of each worker (agy, claude, codex)'}[action],
      positionals:[KIND_POSITIONAL,...(action==='remove' ? [{name:'account',description:'Saved account ID'}, {name:'email',required:false,description:'Remove it only if this is its email'}]
        : action==='switch' ? [{name:'account',description:'Saved account ID'}]
        : action==='enroll' ? [{name:'account',required:false,description:'ID for a new account, or an existing one to sign in again'}] : [])],
      options:action==='enroll' ? [{name:'email',type:'string',description:'Claude: fill in this email on the sign-in page'}] : [JSON_OPTION],
      run:ctx=>runNativeAccounts(action,ctx.positionals,ctx.options.json===true,ctx.io,ctx.options.email as string | undefined),
    })),
    ...(['list', 'add', 'use', 'status', 'doctor', 'login'] as const).map((action): CommandSpec => {
      const descriptions = {
        list: 'List native and isolated account profiles', add: 'Create an isolated account profile',
        use: 'Choose the default for new workers', status: 'Inspect the account and its last usage observation',
        doctor: 'Check account login and identity', login: 'Sign in through the provider CLI in an isolated profile',
      };
      const required = !['list','doctor'].includes(action);
      const positionals: PositionalSpec[] = [{...KIND_POSITIONAL, required,
        ...(action === 'add' || action === 'login' ? {description:'Agent kind: codex or claude'} : {})}];
      if (required) positionals.push({name:'account', description:'Local account ID'});
      if (action === 'add') positionals.push({name:'label', required:false, description:'Short label, not an email address'});
      return {path:['accounts',action],summary:descriptions[action],positionals,options:action==='login' ? [] : [JSON_OPTION],
        run:ctx=>runAccounts(action,ctx.positionals,ctx.options.json===true,ctx.io)};
    }),
    {
      path: ['agents'],
      summary: 'Manage registered worker agents and defaults',
      defaultSubcommand: 'list',
    },
    {
      path: ['agents', 'list'],
      summary: 'Show registered agents, defaults, and catalogs',
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => agentsList(out)),
    },
    {
      path: ['agents', 'probe'],
      summary: 'Read a live model catalog without sending a prompt',
      positionals: [KIND_POSITIONAL],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => agentsProbe({ kind: ctx.positionals[0] }, out)),
    },
    {
      path: ['agents', 'register'],
      summary: 'Register a worker agent with a default model and effort',
      positionals: [KIND_POSITIONAL],
      options: [MODEL_OPTION, EFFORT_OPTION, ORCHESTRATOR_OPTION, USAGE_PROBE_OPTION, JSON_OPTION],
      examples: [
        'agentmux agents register codex --model gpt-5.5-codex --effort high',
        'agentmux agents register claude --model claude-opus-4-7',
      ],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsRegister(
            {
              kind: ctx.positionals[0],
              model: ctx.options.model as string | undefined,
              effort: ctx.options.effort as string | undefined,
              orchestrator: ctx.options.orchestrator as string | undefined,
              probeUsage: ctx.options.usage !== false,
            },
            out,
          ),
        ),
    },
    {
      path: ['agents', 'set-default'],
      summary: 'Update the default model or effort for a registered agent',
      positionals: [
        KIND_POSITIONAL,
        { name: 'model', description: 'Optional positional model name', required: false },
      ],
      options: [
        MODEL_OPTION,
        EFFORT_OPTION,
        ORCHESTRATOR_OPTION,
        {
          name: 'clear-effort',
          type: 'boolean',
          aliases: ['clear-thought'],
          description: 'Clear the stored default effort level',
        },
        JSON_OPTION,
      ],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsSetDefault(
            {
              kind: ctx.positionals[0],
              model: ctx.options.model as string | undefined,
              modelPositional: ctx.positionals[1],
              effort: ctx.options.effort as string | undefined,
              clearEffort: ctx.options['clear-effort'] === true,
              orchestrator: ctx.options.orchestrator as string | undefined,
            },
            out,
          ),
        ),
    },
    {
      path: ['agents', 'enable'],
      summary: 'Enable a registered agent',
      positionals: [KIND_POSITIONAL],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsToggleOrRemove('enable', { kind: ctx.positionals[0] }, out),
        ),
    },
    {
      path: ['agents', 'disable'],
      summary: 'Disable a registered agent',
      positionals: [KIND_POSITIONAL],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsToggleOrRemove('disable', { kind: ctx.positionals[0] }, out),
        ),
    },
    {
      path: ['agents', 'remove'],
      summary: 'Remove an agent from the registry',
      positionals: [KIND_POSITIONAL],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsToggleOrRemove('remove', { kind: ctx.positionals[0] }, out),
        ),
    },
    {
      path: ['agents', 'refresh'],
      summary: 'Re-probe a registered agent catalog',
      positionals: [KIND_POSITIONAL],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsRefresh({ kind: ctx.positionals[0] }, out),
        ),
    },
    {
      path: ['agents', 'update'],
      summary: 'Update agent CLIs with their own update commands, or check for newer versions',
      description:
        "Runs each agent's own update command (codex update, claude update, agy update), one after another, then reads a registered agent's " +
        'model list again when its version changed. It refuses an agent that has running or queued jobs. ' +
        'With --check it only shows the installed and latest versions: Codex and Claude Code are asked of npm ' +
        '(npm view <package> dist-tags; Claude Code follows its autoUpdatesChannel), and the answer is kept for 6 hours. ' +
        'Antigravity publishes no version to compare with.',
      positionals: [{ ...KIND_POSITIONAL, required: false, variadic: true }],
      options: [
        { name: 'check', type: 'boolean', description: 'Only show whether newer versions are published' },
        { name: 'refresh', type: 'boolean', description: 'With --check: ask npm now instead of using the answer from the last 6 hours' },
        { name: 'pause', type: 'boolean', hidden: true, description: "Wait for Enter at the end (the tray's console window)" },
        JSON_OPTION,
      ],
      examples: ['agentmux agents update --check', 'agentmux agents update codex', 'agentmux agents update codex claude'],
      run: (ctx) =>
        runAgentsUpdateHandler(
          {
            kinds: ctx.positionals,
            check: ctx.options.check === true,
            refresh: ctx.options.refresh === true,
            json: ctx.options.json === true,
            pause: ctx.options.pause === true,
          },
          ctx.io,
        ),
    },
    {
      path: ['agents', 'check'],
      summary: 'Check registration, defaults, login, and quota tracking',
      positionals: [
        { name: 'kind', description: 'Agent kind(s) to check', required: false, variadic: true },
      ],
      options: [USAGE_PROBE_OPTION, JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsCheck(
            {
              kinds: ctx.positionals.length ? ctx.positionals : undefined,
              probeUsage: ctx.options.usage !== false,
            },
            out,
          ),
        ),
    },
    {
      path: ['agents', 'worker-mcp'],
      summary: 'Control which MCP servers managed workers load',
      positionals: [
        { name: 'kind', description: 'claude or codex' },
        { name: 'mode', description: 'agentmux (default) or user' },
      ],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsWorkerMcp({ kind: ctx.positionals[0], mode: ctx.positionals[1] }, out),
        ),
    },
    {
      path: ['agents', 'worker-spawn'],
      summary: 'Allow or block workers from spawning their own workers',
      positionals: [
        { name: 'mode', description: 'on or off (default: off)' },
      ],
      options: [JSON_OPTION],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsWorkerSpawn({ mode: ctx.positionals[0] }, out),
        ),
    },
    {
      path: ['agents', 'role-default'],
      summary: 'Set or clear the default effort level for a worker role',
      positionals: [{ name: 'role', description: 'Role name' }],
      options: [
        EFFORT_OPTION,
        { name: 'clear', type: 'boolean', description: 'Clear the role default' },
        JSON_OPTION,
      ],
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          agentsRoleDefault(
            {
              role: ctx.positionals[0],
              effort: ctx.options.effort as string | undefined,
              clear: ctx.options.clear === true,
            },
            out,
          ),
        ),
    },
    {
      path: ['plugins'],
      summary: 'Show or install native host plugin bundles',
      defaultSubcommand: 'show',
    },
    {
      path: ['plugins', 'show'],
      summary: 'Show native plugin installation paths and commands',
      run: (ctx) => runPluginsShowHandler(ctx.io),
    },
    {
      path: ['plugins', 'install'],
      summary: 'Install native plugins for detected or selected hosts',
      options: [
        HOSTS_OPTION,
        DRY_RUN_OPTION,
        {
          name: 'replace-mcp',
          type: 'boolean',
          description: 'Remove direct MCP registration when installing plugin',
        },
      ],
      examples: [
        'agentmux plugins install',
        'agentmux plugins install --hosts codex,antigravity --replace-mcp',
      ],
      run: (ctx) =>
        runPluginsInstallHandler(
          {
            hosts: ctx.options.hosts as string[] | undefined,
            dryRun: ctx.options['dry-run'] === true,
            replaceMcp: ctx.options['replace-mcp'] === true,
          },
          ctx.io,
        ),
    },
    {
      path: ['plugins', 'status'],
      summary: 'Show native-plugin vs direct-MCP status per host',
      run: (ctx) => runPluginsStatusHandler(ctx.io),
    },
    {
      path: ['broker'],
      summary: 'Manage the background worker broker',
    },
    {
      path: ['broker', 'stop'],
      summary: 'Stop an idle background broker',
      run: (ctx) => runBrokerStopHandler(ctx.io),
    },
    WAIT_COMMAND,
    CANCEL_COMMAND,
    {
      path: ['usage'],
      summary: 'Inspect account quota or manage Claude Code statusline capture',
      options: [JSON_OPTION, {name:'all',type:'boolean',description:'Refresh and show quota for all configured accounts'}],
      run: ctx => runAccountUsage(ctx.io,{json:ctx.options.json===true,refresh:ctx.options.all===true}),
    },
    {
      path: ['usage', 'capture-claude'],
      summary: 'Read Claude statusline JSON from stdin and record quota',
      options: [
        { name: 'quiet', type: 'boolean', description: 'Suppress statusline text on stdout' },
      ],
      run: (ctx) =>
        runUsageCaptureClaudeHandler({ quiet: ctx.options.quiet === true }, ctx.io),
    },
    {
      path: ['usage', 'claude-statusline'],
      summary: 'Inspect, install, or remove the Claude statusline hook',
      defaultSubcommand: 'status',
    },
    {
      path: ['usage', 'claude-statusline', 'status'],
      summary: 'Show current Claude Code statusline configuration',
      run: (ctx) => runUsageStatuslineStatusHandler(ctx.io),
    },
    {
      path: ['usage', 'claude-statusline', 'install'],
      summary: 'Install the AgentMux statusline if none is configured',
      options: [DRY_RUN_OPTION],
      run: (ctx) =>
        runUsageStatuslineInstallHandler({ dryRun: ctx.options['dry-run'] === true }, ctx.io),
    },
    {
      path: ['usage', 'claude-statusline', 'remove'],
      summary: 'Remove the AgentMux statusline if set by AgentMux',
      run: (ctx) => runUsageStatuslineRemoveHandler(ctx.io),
    },
    {
      path: ['tray'],
      summary: 'Manage the Windows system tray and status snapshot',
    },
    {
      path: ['tray', 'install'],
      summary: 'Install the Windows tray application',
      options: TRAY_INSTALL_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          trayInstallAction(
            {
              from: ctx.options.from as string | undefined,
              npx: ctx.options.npx === true,
              shortcut: ctx.options.shortcut !== false,
              autostart: ctx.options.autostart as boolean | undefined,
              start: ctx.options.start === true,
            },
            out,
          ),
        ),
    },
    {
      path: ['tray', 'uninstall'],
      summary: 'Stop and remove the Windows tray application',
      options: TRAY_JSON_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => trayUninstallAction(out)),
    },
    {
      path: ['tray', 'start'],
      summary: 'Launch the installed Windows tray application',
      options: TRAY_JSON_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => trayStartAction(out)),
    },
    {
      path: ['tray', 'snapshot'],
      aliases: [['tray-snapshot']],
      summary: 'Print tray status snapshot (agents, health, usage, sessions)',
      options: TRAY_SNAPSHOT_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) =>
          traySnapshotAction({ usage: ctx.options.usage === true }, out),
        ),
    },
    {
      path: ['tray', 'job'],
      summary: 'Show one job with its whole result, as the tray does',
      positionals: [{ name: 'id', description: 'Job id' }],
      options: TRAY_JSON_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => trayJobAction(ctx.positionals[0], out)),
    },
    {
      path: ['tray', 'dismiss'],
      summary: 'Dismiss failure and update alerts, as the tray does',
      positionals: [{ name: 'alert_id', description: 'Alert id(s) from tray snapshot', required: true, variadic: true }],
      options: TRAY_JSON_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => trayDismissAction(ctx.positionals, out)),
    },
    {
      path: ['tray', 'read'],
      summary: 'Mark failed jobs read, as opening them in the tray does',
      positionals: [{ name: 'job', description: 'Job id(s)', required: true, variadic: true }],
      options: TRAY_JSON_OPTIONS,
      run: (ctx) =>
        runWithCliError(ctx.options.json === true, ctx.io, (out) => trayReadAction(ctx.positionals, out)),
    },
    {
      path: ['version'],
      summary: 'Show the AgentMux version',
      run: async (ctx) => {
        ctx.io.stdout(ctx.table.name + ' ' + (await ctx.version()) + '\n');
        return EXIT_OK;
      },
    },
    {
      path: ['help'],
      summary: 'Show help for AgentMux or a specific command',
      positionals: [
        {
          name: 'command',
          description: 'Command path to show help for',
          required: false,
          variadic: true,
        },
      ],
      run: (ctx) => {
        if (ctx.positionals.length === 0) {
          ctx.io.stdout(formatRootHelp(ctx.table));
          return EXIT_OK;
        }
        const matched = matchCommandPath(ctx.table, ctx.positionals);
        if (matched.command && matched.matchedLength === ctx.positionals.length) {
          ctx.io.stdout(formatCommandHelp(ctx.table, matched.command));
          return EXIT_OK;
        }
        if (matched.command) {
          throw new UsageError(
            'Unknown ' +
              matched.command.path.join(' ') +
              ' subcommand: ' +
              ctx.positionals[matched.matchedLength],
            matched.command,
          );
        }
        throw new UsageError('Unknown command: ' + ctx.positionals[0]);
      },
    },
  ],
};
