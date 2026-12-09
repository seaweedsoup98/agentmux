/** Line edits of Codex `config.toml` for the `[mcp_servers.agentmux]` entry. Only conventional
 * CLI-written layouts are edited; anything unusual is left alone and reported, never rewritten. */
import { CODEX_FORWARDED_ENV, LEGACY_CHANNEL_ENV } from './env.js';

const HEADER = /^\s*\[mcp_servers\.(?:agentmux|"agentmux"|'agentmux')\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;

function sectionBounds(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((l) => HEADER.test(l));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  return { start, end };
}

/** `[mcp_servers.agentmux]` command and args from a Codex config.toml (basic and literal strings). */
export function tomlServer(text: string): { command?: string; args?: string[] } | undefined {
  const section = /^\[mcp_servers\.(?:agentmux|"agentmux")\][ \t]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1];
  if (section === undefined) return undefined;
  const commandRaw = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m.exec(section)?.[1];
  const argsRaw = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(section)?.[1];
  const args = argsRaw ? [...argsRaw.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g)].map((m) => tomlString(m[0])) : [];
  return { command: commandRaw ? tomlString(commandRaw) : undefined, args };
}

function tomlString(raw: string): string {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  try { return JSON.parse(raw) as string; } catch { return raw.slice(1, -1); }
}

export function hasCodexSection(source: string): boolean {
  return sectionBounds(source.split(/\r?\n/)) !== undefined;
}

/** `env_vars` of the AgentMux entry: undefined when there is no entry or no simple one-line list. */
export function codexEnvVars(source: string): string[] | undefined {
  const lines = source.split(/\r?\n/);
  const bounds = sectionBounds(lines);
  if (!bounds) return undefined;
  const line = lines.slice(bounds.start + 1, bounds.end).find((l) => /^\s*env_vars\s*=/.test(l));
  if (!line) return [];
  const match = /^\s*env_vars\s*=\s*(\[[^\]]*\])\s*(?:#.*)?$/.exec(line);
  if (!match) return undefined;
  try {
    const values = JSON.parse(match[1].replace(/'([A-Za-z_][A-Za-z0-9_]*)'/g, '"$1"').replace(/,\s*\]/, ']')) as unknown;
    return Array.isArray(values) && values.every((v) => typeof v === 'string') ? values : undefined;
  } catch { return undefined; }
}

/** Rewrite the entry's one-line `env_vars` list (added when missing). Undefined when the layout is
 * not one this can edit safely, or when there is no entry. */
function editEnvVars(source: string, edit: (values: string[]) => string[]): string | undefined {
  const lines = source.split(/\r?\n/);
  const bounds = sectionBounds(lines);
  if (!bounds) return undefined;
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  // Do not guess at arbitrary TOML syntax, multiline arrays or strings.
  if (lines.slice(bounds.start + 1, bounds.end).some((l) => l.includes('"""') || l.includes("'''"))) return undefined;
  const at = lines.findIndex((l, i) => i > bounds.start && i < bounds.end && /^\s*env_vars\s*=/.test(l));
  if (at < 0) {
    const values = edit([]);
    if (!values.length) return source;
    lines.splice(bounds.start + 1, 0, 'env_vars = ' + JSON.stringify(values));
    return lines.join(newline);
  }
  const match = /^(\s*env_vars\s*=\s*)(\[[^\]]*\])(\s*(?:#.*)?)$/.exec(lines[at]);
  const values = codexEnvVars(source);
  if (!match || !values) return undefined;
  const next = edit(values);
  if (next.length === values.length && next.every((v, i) => v === values[i])) return source;
  if (next.length) lines[at] = match[1] + JSON.stringify(next) + match[3];
  else lines.splice(at, 1);
  return lines.join(newline);
}

/** Forward AgentMux's variables (keeping the user's own) and drop the 0.6 channel variable. */
export function addCodexForwarding(source: string): string | undefined {
  return editEnvVars(source, (values) => {
    const kept = values.filter((v) => v !== LEGACY_CHANNEL_ENV);
    return [...kept, ...CODEX_FORWARDED_ENV.filter((k) => !kept.includes(k))];
  });
}

/** Take AgentMux's variables out of `env_vars`, keeping the user's own. */
export function removeCodexForwarding(source: string): string | undefined {
  return editEnvVars(source, (values) => values.filter((v) => v !== LEGACY_CHANNEL_ENV && !CODEX_FORWARDED_ENV.includes(v)));
}

/** Update a conventional CLI-generated direct MCP entry in place so that per-tool approvals and
 * forwarded variables survive upgrades. For unusual TOML layouts, refuse rather than removing the
 * existing registration. */
export function replaceCodexLaunch(source: string, command: string, args: string[]): string | undefined {
  const lines = source.split(/\r?\n/);
  const bounds = sectionBounds(lines);
  if (!bounds) return undefined;
  const { start, end } = bounds;
  const section = lines.slice(start + 1, end);
  if (section.some((l) => l.includes('"""') || l.includes("'''") || /^\s*(?:url|httpUrl|serverUrl)\s*=/.test(l))) return undefined;
  const cmd = section.findIndex((l) => /^\s*command\s*=/.test(l));
  if (cmd < 0 || !/^\s*command\s*=\s*(?:"(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/.test(section[cmd])) return undefined;
  section[cmd] = 'command = ' + JSON.stringify(command);
  const arg = section.findIndex((l) => /^\s*args\s*=/.test(l));
  if (arg < 0) section.splice(cmd + 1, 0, 'args = ' + JSON.stringify(args));
  else {
    let last = arg;
    let value = section[arg].replace(/^\s*args\s*=\s*/, '');
    // Standard generated arrays can span multiple lines. Strings cannot
    // contain a literal newline; comments or exotic syntax are left alone.
    while (!/\]\s*(?:#.*)?$/.test(value) && last + 1 < section.length) { last++; value += '\n' + section[last]; }
    if (!/^\s*\[\s*(?:(?:"(?:\\.|[^"\\])*"|'[^']*')\s*(?:,\s*(?:"(?:\\.|[^"\\])*"|'[^']*')\s*)*,?\s*)?\]\s*(?:#.*)?$/.test(value)) return undefined;
    section.splice(arg, last - arg + 1, 'args = ' + JSON.stringify(args));
  }
  lines.splice(start + 1, end - start - 1, ...section);
  return lines.join(source.includes('\r\n') ? '\r\n' : '\n');
}

/** Remove `[mcp_servers.agentmux]` and its subtables (tool approvals), leaving every other table. */
export function removeCodexSection(source: string): string {
  const lines = source.split(/\r?\n/);
  const kept: string[] = [];
  let inside = false;
  for (const line of lines) {
    const header = ANY_HEADER.exec(line);
    if (header) {
      const key = header[1].replace(/["']/g, '').replace(/\s*\.\s*/g, '.');
      inside = key === 'mcp_servers.agentmux' || key.startsWith('mcp_servers.agentmux.');
    }
    if (!inside) kept.push(line);
  }
  return kept.join(source.includes('\r\n') ? '\r\n' : '\n');
}
