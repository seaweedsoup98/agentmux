// Waits until npm serves a published version: its metadata (with gitHead) and its tarball.
//
//   node scripts/wait-for-npm.mjs [<x.y.z>] [--minutes <n>]
//
// npm accepts a publish at once but processes the version for a few minutes before it serves
// it (0.9.0: metadata after 4 minutes, tarball after 9). The release steps after `npm publish`
// read the version from npm, so publish.yml runs this first. Without a version it uses
// package.json's. It gives up after --minutes (default 20).
import { execFileSync, execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const minutesAt = args.indexOf('--minutes');
const minutes = minutesAt >= 0 ? Number(args[minutesAt + 1]) : 20;
const positional = args.filter((arg, i) => !arg.startsWith('--') && (minutesAt < 0 || i !== minutesAt + 1));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const version = positional[0] ?? pkg.version;
const spec = pkg.name + '@' + version;
if (!/^\d+\.\d+\.\d+$/.test(version) || !(minutes > 0)) {
  console.error('wait-for-npm: usage: node scripts/wait-for-npm.mjs [<x.y.z>] [--minutes <n>]');
  process.exit(1);
}

/** The version's metadata from npm, asked anew each time; undefined while npm does not have it. */
function metadata() {
  // npm is npm.cmd on Windows, which Node starts only through a shell; these arguments need no quoting.
  const argv = ['view', spec, '--json', '--prefer-online'];
  try {
    const out = process.platform === 'win32'
      ? execSync(['npm', ...argv].join(' '), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      : execFileSync('npm', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const value = JSON.parse(out || 'null');
    return value?.version === version ? value : undefined;
  } catch (error) {
    if (/E404/.test(String(error.stderr ?? ''))) return undefined;
    throw error;
  }
}

async function tarball(url) {
  const response = await fetch(url, { method: 'HEAD' });
  return response.status;
}

/** 0 once npm serves the version, 1 at the deadline. */
async function wait() {
  const started = Date.now();
  const deadline = started + minutes * 60_000;
  for (;;) {
    let state;
    try {
      const found = metadata();
      if (!found) state = 'not on npm yet';
      else if (!found.gitHead || !found.dist?.tarball) state = 'on npm without gitHead or tarball';
      else {
        const status = await tarball(found.dist.tarball);
        if (status === 200) {
          console.log(spec + ' is on npm, from ' + found.gitHead.slice(0, 7) + ', after ' + Math.round((Date.now() - started) / 1000) + ' s.');
          return 0;
        }
        state = 'its tarball answers ' + status;
      }
    } catch (error) {
      // A registry or network error is not an answer: try again until the deadline.
      state = 'npm could not be asked (' + String(error.stderr || error.message || error).trim().split('\n')[0] + ')';
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      console.error('wait-for-npm: ' + spec + ' ' + state + ' after ' + minutes + ' minutes. If npm published it, run the workflow again later.');
      return 1;
    }
    console.log(spec + ' ' + state + '; asking again in 15 s.');
    await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, left)));
  }
}

// Not process.exit: on Windows it can abort while fetch still closes its connection.
process.exitCode = await wait();
