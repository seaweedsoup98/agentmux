import { parseArgs } from 'node:util';
import { agentmuxCommand } from '../install/launch.js';
import { EXIT_OK } from './exit-codes.js';
import {
  childCommands,
  formatCommandHelp,
  formatQuickStart,
  formatRootHelp,
  formatUsageLine,
} from './help.js';
import {
  UsageError,
  type CliIo,
  type CommandSpec,
  type CommandTable,
  type OptionSpec,
  type ParsedCommand,
} from './types.js';

type ParseArgsConfigOption = {
  type: 'boolean' | 'string';
  short?: string;
  multiple?: boolean;
};

interface OptionMeta {
  spec: OptionSpec;
  negated: boolean;
}

export function defaultIo(): CliIo {
  return {
    stdout(text: string) {
      process.stdout.write(text);
    },
    stderr(text: string) {
      process.stderr.write(text);
    },
    isStdinTTY() {
      return Boolean(process.stdin.isTTY);
    },
    stdin: process.stdin,
  };
}

function mergeIo(partial?: Partial<CliIo>): CliIo {
  const base = defaultIo();
  return {
    stdout: partial?.stdout ?? base.stdout,
    stderr: partial?.stderr ?? base.stderr,
    isStdinTTY: partial?.isStdinTTY ?? base.isStdinTTY,
    stdin: partial?.stdin ?? base.stdin,
  };
}

/** Return true if `-h` or `--help` appears anywhere before `--`. */
export function hasHelpFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '-h' || arg === '--help') return true;
  }
  return false;
}

/** Resolve the longest matching command path (or hidden command-path alias) in `table`. */
export function matchCommandPath(
  table: CommandTable,
  argv: readonly string[],
): { command?: CommandSpec; matchedLength: number; rest: string[] } {
  let bestCommand: CommandSpec | undefined;
  let bestLength = 0;

  for (const cmd of table.commands) {
    const candidates: readonly (readonly string[])[] = [cmd.path, ...(cmd.aliases ?? [])];
    for (const tokens of candidates) {
      if (tokens.length === 0 || tokens.length > argv.length || tokens.length <= bestLength) continue;
      let matched = true;
      for (let i = 0; i < tokens.length; i += 1) {
        if (argv[i] !== tokens[i]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        bestCommand = cmd;
        bestLength = tokens.length;
      }
    }
  }

  return {
    command: bestCommand,
    matchedLength: bestLength,
    rest: argv.slice(bestLength),
  };
}

function normalizeParseArgsError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? 'Invalid arguments';
  return firstLine.replace(/\. To specify a positional argument[\s\S]*$/, '');
}

/** Parse arguments for a concrete command using `node:util` `parseArgs` in strict mode. */
export function parseCommandArgs(cmd: CommandSpec, args: readonly string[]): ParsedCommand {
  const parseOptions: Record<string, ParseArgsConfigOption> = {};
  const metaByKey = new Map<string, OptionMeta>();

  for (const spec of cmd.options ?? []) {
    parseOptions[spec.name] = {
      type: spec.type,
      ...(spec.short ? { short: spec.short } : {}),
      ...(spec.multiple ? { multiple: true } : {}),
    };
    metaByKey.set(spec.name, { spec, negated: false });

    if (spec.type === 'boolean' && spec.negatable) {
      const negatedKey = 'no-' + spec.name;
      parseOptions[negatedKey] = { type: 'boolean' };
      metaByKey.set(negatedKey, { spec, negated: true });
    }

    for (const alias of spec.aliases ?? []) {
      parseOptions[alias] = {
        type: spec.type,
        ...(spec.multiple ? { multiple: true } : {}),
      };
      metaByKey.set(alias, { spec, negated: false });

      if (spec.type === 'boolean' && spec.negatable) {
        const negatedAlias = 'no-' + alias;
        parseOptions[negatedAlias] = { type: 'boolean' };
        metaByKey.set(negatedAlias, { spec, negated: true });
      }
    }
  }

  let result: ReturnType<typeof parseArgs>;
  try {
    result = parseArgs({
      args: [...args],
      options: parseOptions,
      strict: true,
      allowPositionals: true,
      tokens: true,
    });
  } catch (error) {
    throw new UsageError(normalizeParseArgsError(error), cmd);
  }

  const options: Record<string, unknown> = {};
  const positiveRaw = new Map<string, string>();
  const negativeRaw = new Map<string, string>();
  const seenStringRaw = new Map<string, string>();

  for (const token of result.tokens ?? []) {
    if (token.kind !== 'option') continue;
    const meta = metaByKey.get(token.name);
    if (!meta) continue;
    const { spec, negated } = meta;

    if (spec.type === 'boolean' && spec.negatable) {
      if (negated) negativeRaw.set(spec.name, token.rawName);
      else positiveRaw.set(spec.name, token.rawName);
      const pos = positiveRaw.get(spec.name);
      const neg = negativeRaw.get(spec.name);
      if (pos && neg) {
        throw new UsageError('Conflicting options: ' + pos + ' and ' + neg, cmd);
      }
      options[spec.name] = !negated;
      continue;
    }

    if (spec.type === 'boolean') {
      if (spec.multiple) {
        const list = (options[spec.name] as boolean[] | undefined) ?? [];
        list.push(true);
        options[spec.name] = list;
      } else {
        options[spec.name] = true;
      }
      continue;
    }

    const value = typeof token.value === 'string' ? token.value : '';
    if (spec.multiple) {
      const list = (options[spec.name] as string[] | undefined) ?? [];
      list.push(value);
      options[spec.name] = list;
    } else {
      const prevRaw = seenStringRaw.get(spec.name);
      if (prevRaw && prevRaw !== token.rawName) {
        throw new UsageError('Cannot combine ' + prevRaw + ' and ' + token.rawName, cmd);
      }
      seenStringRaw.set(spec.name, token.rawName);
      options[spec.name] = value;
    }
  }

  const specs = cmd.positionals ?? [];
  const requiredCount = specs.filter((p) => p.required !== false).length;
  const maxCount = specs.length > 0 && specs[specs.length - 1].variadic ? Infinity : specs.length;

  if (result.positionals.length < requiredCount) {
    const missing = specs[result.positionals.length];
    throw new UsageError('Missing required argument: <' + (missing?.name ?? 'argument') + '>', cmd);
  }
  if (result.positionals.length > maxCount) {
    throw new UsageError('Unexpected argument: ' + result.positionals[maxCount], cmd);
  }

  return { command: cmd, options, positionals: result.positionals };
}

export interface DispatchOptions {
  io?: Partial<CliIo>;
  version?: () => Promise<string>;
}

/** Dispatch CLI arguments against `table`, handling `--help`, `--version`, usage errors, and execution. */
export async function dispatchCommand(
  table: CommandTable,
  argv: readonly string[],
  dispatchOptions: DispatchOptions = {},
): Promise<number> {
  const io = mergeIo(dispatchOptions.io);
  const getVersion = dispatchOptions.version ?? (async () => 'unknown');

  const usageFail = (message: string, cmd?: CommandSpec): number => {
    io.stderr(message + '\nUsage: ' + formatUsageLine(table, cmd) + '\n');
    return new UsageError(message, cmd).exitCode;
  };

  const { command, rest } = matchCommandPath(table, argv);

  if (hasHelpFlag(rest)) {
    io.stdout(command ? formatCommandHelp(table, command) : formatRootHelp(table));
    return EXIT_OK;
  }

  if (!command) {
    let parsedRoot: ReturnType<typeof parseArgs>;
    try {
      parsedRoot = parseArgs({
        args: [...argv],
        options: {
          version: { type: 'boolean', short: 'v' },
          help: { type: 'boolean', short: 'h' },
        },
        strict: true,
        allowPositionals: true,
      });
    } catch (error) {
      return usageFail(normalizeParseArgsError(error));
    }

    if (parsedRoot.values.version) {
      if (parsedRoot.positionals.length > 0) {
        return usageFail('Unexpected argument: ' + parsedRoot.positionals[0]);
      }
      io.stdout(table.name + ' ' + (await getVersion()) + '\n');
      return EXIT_OK;
    }

    if (parsedRoot.positionals.length > 0) {
      return usageFail('Unknown command: ' + parsedRoot.positionals[0]);
    }
    return usageFail('Missing command');
  }

  let target = command;
  if (!target.run) {
    if (rest.length > 0 && !rest[0].startsWith('-')) {
      return usageFail('Unknown ' + target.path.join(' ') + ' subcommand: ' + rest[0], target);
    }
    if (target.defaultSubcommand) {
      const def = childCommands(table, target.path).find(
        (child) => child.path[child.path.length - 1] === target.defaultSubcommand,
      );
      if (!def || !def.run) {
        throw new Error(
          'Invalid defaultSubcommand "' + target.defaultSubcommand + '" for ' + target.path.join(' '),
        );
      }
      target = def;
    } else if (rest.length === 0) {
      return usageFail('Missing subcommand for ' + target.path.join(' '), target);
    } else {
      return usageFail("Unknown option '" + rest[0] + "'", target);
    }
  }

  try {
    const parsed = parseCommandArgs(target, rest);
    return await target.run!({
      options: parsed.options,
      positionals: parsed.positionals,
      io,
      version: getVersion,
      table,
    });
  } catch (error) {
    if (error instanceof UsageError) {
      return usageFail(error.message, error.command ?? target);
    }
    throw error;
  }
}

export interface EntryDependencies {
  table: CommandTable;
  runMcp: () => Promise<void>;
  isStdinTTY?: () => boolean;
  io?: Partial<CliIo>;
  version?: () => Promise<string>;
}

/** Main process entry point: TTY bare `agentmux` prints quick-start; piped bare `agentmux` starts MCP. */
export async function runEntry(argv: readonly string[], deps: EntryDependencies): Promise<number> {
  const io = mergeIo({
    ...deps.io,
    ...(deps.isStdinTTY ? { isStdinTTY: deps.isStdinTTY } : {}),
  });
  if (argv.length === 0) {
    if (io.isStdinTTY()) {
      // From npx there is no `agentmux` on PATH: the quick start shows the npx form.
      io.stdout(formatQuickStart(deps.table.name === 'agentmux' ? agentmuxCommand('') : deps.table.name));
      return EXIT_OK;
    }
    await deps.runMcp();
    return EXIT_OK;
  }
  return dispatchCommand(deps.table, argv, { io, version: deps.version });
}
