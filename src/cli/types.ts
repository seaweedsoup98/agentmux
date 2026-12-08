import { EXIT_USAGE } from './exit-codes.js';

export interface OptionSpec {
  /** Canonical long option name without leading `--`. */
  name: string;
  type: 'boolean' | 'string';
  /** Single-character short flag without leading `-`. */
  short?: string;
  /** Allow repeated occurrences and collect values into an array. */
  multiple?: boolean;
  /** For boolean options: also accept `--no-<name>` (and `--no-<alias>`). */
  negatable?: boolean;
  /** Placeholder shown for string option values in generated help. */
  arg?: string;
  description: string;
  /** Hidden backward-compatible long option names without leading `--`. */
  aliases?: readonly string[];
  /** Omit from generated help when true. */
  hidden?: boolean;
}

export interface PositionalSpec {
  name: string;
  description?: string;
  /** Defaults to true. */
  required?: boolean;
  /** Collect zero or more (or one or more if required) remaining arguments. Must be last. */
  variadic?: boolean;
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  isStdinTTY(): boolean;
  stdin?: NodeJS.ReadableStream;
}

export interface ParsedCommand {
  command: CommandSpec;
  options: Record<string, unknown>;
  positionals: string[];
}

export interface CommandContext {
  options: Record<string, unknown>;
  positionals: string[];
  io: CliIo;
  version: () => Promise<string>;
  table: CommandTable;
}

export interface CommandSpec {
  /** Word sequence identifying this command (e.g. `['agents', 'set-default']`). */
  path: readonly string[];
  /** Hidden command-path aliases (e.g. `[['tray-snapshot']]`). */
  aliases?: readonly (readonly string[])[];
  summary: string;
  description?: string;
  /** Default child command name when a group command is invoked without a subcommand. */
  defaultSubcommand?: string;
  positionals?: readonly PositionalSpec[];
  options?: readonly OptionSpec[];
  examples?: readonly string[];
  /** Handler returning an exit code. Omit on pure subcommand groups. */
  run?: (ctx: CommandContext) => Promise<number> | number;
}

export interface CommandTable {
  name: string;
  summary: string;
  examples?: readonly string[];
  notes?: readonly string[];
  commands: readonly CommandSpec[];
}

/** Usage / invocation error reported with a single-line message + `Usage:` line on stderr (exit 2). */
export class UsageError extends Error {
  readonly exitCode = EXIT_USAGE;

  constructor(message: string, readonly command?: CommandSpec) {
    super(message);
    this.name = 'UsageError';
  }
}
