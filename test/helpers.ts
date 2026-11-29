import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function writeFakeCommand(
  bin: string,
  name: string,
  source: string,
): Promise<void> {
  // Worker fixtures predate automatic zero-inference probes. Explicit
  // probe fixtures retain their own behaviour; workers implement safe probes.
  if (['codex','claude','agy'].includes(name) && !source.includes('--version') &&
      /thread\.started|session_id|conversation_id/.test(source)) {
    const probes = [
      "if (process.argv.includes('--version')) { console.log('fixture 1.0.0'); process.exit(0); }",
      "if (process.argv.includes('--help')) { console.log('Usage: --json --print --output-format --input-format --sandbox --permission-mode --resume --conversation resume'); process.exit(0); }",
      "if (process.argv[2] === 'login' && process.argv[3] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }",
      "if (process.argv[2] === 'auth' && process.argv[3] === 'status') { console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai'})); process.exit(0); }",
    ].join('\n') + '\n';
    source = source.startsWith('#!') ? source.replace(/\n/, '\n' + probes) : probes + source;
  }
  if (process.platform === 'win32') {
    const scriptName = name + '.js';
    await writeFile(join(bin, scriptName), source, 'utf8');
    const node = process.execPath.replaceAll('%', '%%');
    await writeFile(
      join(bin, name + '.cmd'),
      '@echo off\r\n"' + node + '" "%~dp0' + scriptName + '" %*\r\n',
      'utf8',
    );
    return;
  }

  const executable = join(bin, name);
  await writeFile(executable, source, 'utf8');
  await chmod(executable, 0o755);
}
