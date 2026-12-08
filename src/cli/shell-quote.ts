/** Shell-specific argument quoting for commands AgentMux prints for users to copy and paste. */

const PS_SAFE = /^(?!@)[A-Za-z0-9_./:\\+=@-]+$/;
const SH_SAFE = /^[A-Za-z0-9_./:@+=-]+$/;

/** Quote one argument for PowerShell (win32) or POSIX sh (other platforms). */
export function quoteArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    if (PS_SAFE.test(arg)) return arg;
    // Double quotes are safe when no variable/subexpression/escape/env-var metacharacter is present.
    if (!/["$`%]/.test(arg)) return '"' + arg + '"';
    return "'" + arg.replace(/'/g, "''") + "'";
  }
  if (SH_SAFE.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/** Format an argv tuple into a copy-pasteable shell command line. */
export function formatCommand(parts: readonly string[], platform: NodeJS.Platform = process.platform): string {
  if (parts.length === 0) return '';
  const [exe, ...rest] = parts;
  if (platform === 'win32') {
    const quotedExe = quoteArg(exe, platform);
    const rendered = [quotedExe, ...rest.map((part) => quoteArg(part, platform))].join(' ');
    // A quoted executable in PowerShell is parsed as a string expression unless invoked with &.
    return quotedExe !== exe ? '& ' + rendered : rendered;
  }
  // A leading `name=val` word in sh is parsed as an env assignment unless quoted.
  const quotedExe = exe.includes('=') ? "'" + exe.replace(/'/g, "'\\''") + "'" : quoteArg(exe, platform);
  return [quotedExe, ...rest.map((part) => quoteArg(part, platform))].join(' ');
}
