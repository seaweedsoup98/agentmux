import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  // Keep per-test process/queue stimuli, but serve product Codex workers from
  // their actual App Server boundary. Explicit protocol/probe fixtures are not wrapped.
  if (name === 'codex' && source.includes('thread.started') && !source.includes('thread/start')) {
    const payload = join(bin, 'codex-legacy-worker.cjs');
    await writeFile(payload, source, 'utf8');
    const match = /thread_id\s*:\s*(['"])([^'"]+)\1(\s*\+\s*agent)?/.exec(source);
    const threadId = match ? match[2] + (match[3] ? '@agent@' : '') : '';
    const peer = fileURLToPath(new URL('./fixtures/legacy-codex-peer.cjs', import.meta.url));
    const entry = "if (process.argv[2] === 'app-server') { process.argv.splice(2, process.argv.length, " +
      JSON.stringify(payload) + ', ' + JSON.stringify(threadId) + '); require(' + JSON.stringify(peer) + '); } else {\n';
    source = source.startsWith('#!') ? source.replace(/\n/, '\n' + entry) : entry + source;
    source += '\n}\n';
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

/** Native stdio peer used at the provider executable boundary, not via registry overrides.
 * `passArgs`: the peer also receives the arguments that followed the subcommand (Codex `-c` overrides). */
export async function writeProtocolCommand(bin: string, name: 'codex' | 'agy', peer: string, args: string[] = [], passArgs = false): Promise<void> {
  const cmd = name === 'codex' ? 'app-server' : 'acp';
  await writeFakeCommand(bin, name, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === " + JSON.stringify(cmd) + ") {",
    '  const path = ' + JSON.stringify(peer) + ';',
    '  process.argv.splice(2, process.argv.length, ...' + JSON.stringify(args) + (passArgs ? ', ...process.argv.slice(3)' : '') + ');',
    "  void import(require('node:url').pathToFileURL(path).href);",
    "} else if (process.argv.includes('--version')) console.log('fixture 1.0.0');",
    "else if (process.argv.includes('--help')) console.log('Usage: agent --json --sandbox --model --resume --effort acp app-server');",
    "else if (process.argv[2] === 'login') console.log('Logged in using ChatGPT');",
  ].join('\n'));
}
