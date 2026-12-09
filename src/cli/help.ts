import type { CommandSpec, CommandTable, OptionSpec, PositionalSpec } from './types.js';

export const HELP_MAX_WIDTH = 80;
const MAX_LEFT_COL = 28;

/** Wrap prose on whitespace to fit within `width` columns, applying `firstIndent` / `nextIndent`. */
export function wrapText(
  text: string,
  width = HELP_MAX_WIDTH,
  firstIndent = '',
  nextIndent = firstIndent,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let currentIndent = firstIndent;
    let current = '';
    for (const word of words) {
      const limit = Math.max(1, width - currentIndent.length);
      if (!current) {
        if (word.length <= limit) {
          current = word;
        } else {
          let rest = word;
          while (rest.length > limit) {
            lines.push(currentIndent + rest.slice(0, limit));
            currentIndent = nextIndent;
            rest = rest.slice(limit);
          }
          current = rest;
        }
        continue;
      }
      if (current.length + 1 + word.length <= limit) {
        current += ' ' + word;
      } else {
        lines.push(currentIndent + current);
        currentIndent = nextIndent;
        const nextLimit = Math.max(1, width - nextIndent.length);
        if (word.length <= nextLimit) {
          current = word;
        } else {
          let rest = word;
          while (rest.length > nextLimit) {
            lines.push(nextIndent + rest.slice(0, nextLimit));
            rest = rest.slice(nextLimit);
          }
          current = rest;
        }
      }
    }
    if (current) lines.push(currentIndent + current);
  }
  return lines;
}

function formatRows(rows: readonly [string, string][], maxWidth = HELP_MAX_WIDTH): string[] {
  if (rows.length === 0) return [];
  const fittingWidths = rows.map(([left]) => left.length).filter((len) => len <= MAX_LEFT_COL);
  const leftWidth = fittingWidths.length > 0 ? Math.max(...fittingWidths) : MAX_LEFT_COL;
  const colWidth = leftWidth + 2;
  const rightIndent = ' '.repeat(2 + colWidth);
  const out: string[] = [];
  for (const [left, right] of rows) {
    if (left.length <= leftWidth && 2 + colWidth + 16 <= maxWidth) {
      const wrapped = wrapText(right, maxWidth - (2 + colWidth));
      out.push('  ' + left.padEnd(colWidth) + (wrapped[0] ?? ''));
      for (const line of wrapped.slice(1)) {
        out.push(line ? rightIndent + line : '');
      }
    } else {
      out.push(...wrapText(left, maxWidth, '  ', '    '));
      out.push(...wrapText(right, maxWidth, '      ', '      '));
    }
  }
  return out;
}

export function childCommands(table: CommandTable, parentPath: readonly string[]): CommandSpec[] {
  return table.commands.filter(
    (cmd) =>
      cmd.path.length === parentPath.length + 1 &&
      parentPath.every((part, idx) => cmd.path[idx] === part),
  );
}

export function visibleOptions(cmd?: CommandSpec): OptionSpec[] {
  return (cmd?.options ?? []).filter((opt) => !opt.hidden);
}

function formatPositionalToken(spec: PositionalSpec): string {
  const inner = spec.variadic ? spec.name + '...' : spec.name;
  return spec.required === false ? '[' + inner + ']' : '<' + inner + '>';
}

function formatOptionLabel(opt: OptionSpec): string {
  const longForm =
    opt.type === 'boolean' && opt.negatable
      ? '--[no-]' + opt.name
      : opt.type === 'string'
        ? '--' + opt.name + ' ' + (opt.arg ?? '<value>')
        : '--' + opt.name;
  return opt.short ? '-' + opt.short + ', ' + longForm : longForm;
}

/** Single-line usage summary for errors and command help headers. */
export function formatUsageLine(table: CommandTable, cmd?: CommandSpec): string {
  if (!cmd) return table.name + ' <command> [options]';
  const children = childCommands(table, cmd.path);
  const parts = [table.name, ...cmd.path];
  if (children.length > 0 && !cmd.run) {
    parts.push(cmd.defaultSubcommand ? '[subcommand]' : '<subcommand>');
    parts.push('[options]');
    return parts.join(' ');
  }
  for (const pos of cmd.positionals ?? []) {
    parts.push(formatPositionalToken(pos));
  }
  if (visibleOptions(cmd).length > 0) parts.push('[options]');
  return parts.join(' ');
}

/** Generate full help text for the root command, wrapped to <= 80 columns. */
export function formatRootHelp(table: CommandTable): string {
  const lines: string[] = [];
  lines.push(...wrapText(table.name + ' - ' + table.summary, HELP_MAX_WIDTH));
  lines.push('');
  lines.push('Usage:');
  lines.push(...wrapText(table.name, HELP_MAX_WIDTH, '  ', '    '));
  lines.push(...wrapText(formatUsageLine(table), HELP_MAX_WIDTH, '  ', '    '));
  lines.push('');
  lines.push('Commands:');
  const top = table.commands.filter((cmd) => cmd.path.length === 1);
  lines.push(
    ...formatRows(
      top.map((cmd) => [
        cmd.path[0],
        cmd.defaultSubcommand
          ? cmd.summary + ' (default: ' + cmd.defaultSubcommand + ')'
          : cmd.summary,
      ]),
    ),
  );
  lines.push('');
  lines.push('Options:');
  lines.push(
    ...formatRows([
      ['-h, --help', 'Show help for a command'],
      ['-v, --version', 'Show the AgentMux version'],
    ]),
  );
  if (table.notes?.length) {
    lines.push('');
    for (const note of table.notes) {
      lines.push(...wrapText(note, HELP_MAX_WIDTH));
    }
  }
  if (table.examples?.length) {
    lines.push('');
    lines.push('Examples:');
    for (const example of table.examples) {
      lines.push(...wrapText(example, HELP_MAX_WIDTH, '  ', '    '));
    }
  }
  lines.push('');
  lines.push(...wrapText('Run "' + table.name + ' help <command>" for command details.', HELP_MAX_WIDTH));
  return lines.join('\n') + '\n';
}

/** Generate full help text for a matched command or subcommand group, wrapped to <= 80 columns. */
export function formatCommandHelp(table: CommandTable, cmd: CommandSpec): string {
  const lines: string[] = [];
  lines.push(...wrapText(table.name + ' ' + cmd.path.join(' ') + ' - ' + cmd.summary, HELP_MAX_WIDTH));
  if (cmd.description) {
    lines.push('');
    lines.push(...wrapText(cmd.description, HELP_MAX_WIDTH));
  }
  lines.push('');
  lines.push(...wrapText('Usage: ' + formatUsageLine(table, cmd), HELP_MAX_WIDTH, '', '  '));

  const children = childCommands(table, cmd.path);
  if (children.length > 0) {
    lines.push('');
    lines.push('Subcommands:');
    lines.push(
      ...formatRows(
        children.map((child) => {
          const name = child.path[child.path.length - 1];
          const suffix = cmd.defaultSubcommand === name ? ' (default)' : '';
          return [name, child.summary + suffix];
        }),
      ),
    );
  }

  const positionals = (cmd.positionals ?? []).filter((p) => p.description);
  if (positionals.length > 0) {
    lines.push('');
    lines.push('Arguments:');
    lines.push(...formatRows(positionals.map((p) => [formatPositionalToken(p), p.description ?? ''])));
  }

  lines.push('');
  lines.push('Options:');
  const optRows: [string, string][] = visibleOptions(cmd).map((opt) => [
    formatOptionLabel(opt),
    opt.description,
  ]);
  optRows.push(['-h, --help', 'Show help for this command']);
  lines.push(...formatRows(optRows));

  if (cmd.examples?.length) {
    lines.push('');
    lines.push('Examples:');
    for (const example of cmd.examples) {
      lines.push(...wrapText(example, HELP_MAX_WIDTH, '  ', '    '));
    }
  }
  return lines.join('\n') + '\n';
}

/** Short quick-start message printed when `agentmux` is invoked interactively in a TTY. */
export function formatQuickStart(name = 'agentmux'): string {
  return (
    [
      name + ' - use any coding agent as a subagent of another',
      '',
      'Quick start:',
      '  ' + name + ' setup     Configure hosts, skills, and registered agents',
      '  ' + name + ' status    Show what is installed and which hosts to restart',
      '  ' + name + ' doctor    Check native CLIs, hosts, and broker state',
      '  ' + name + ' help      Show all commands and options',
      '',
      'Run without arguments on a stdio pipe to start the MCP server.',
    ].join('\n') + '\n'
  );
}
