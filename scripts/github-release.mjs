// Tags the commit on main that set a version and creates its GitHub release.
//
//   node scripts/github-release.mjs [<x.y.z>] [--ref <ref>] [--dry-run]
//
// Without a version it uses package.json's on <ref> (default origin/main). The tag is
// `v<x.y.z>`, annotated, on the commit npm records the version was published from
// (gitHead), which must be on <ref>. The release is titled `AgentMux <x.y.z>` and holds
// the `## <x.y.z>` section of CHANGELOG.md on <ref>. It leaves an existing tag where it
// is and does nothing when the release exists, so it can be re-run.
// publish.yml runs it after `npm publish`; by hand it needs push rights and gh.
import { execFileSync, execSync } from 'node:child_process';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const refAt = args.indexOf('--ref');
const ref = refAt >= 0 ? args[refAt + 1] : 'origin/main';
const positional = args.filter((arg, i) => !arg.startsWith('--') && (refAt < 0 || i !== refAt + 1));

function fail(message) {
  console.error('github-release: ' + message);
  process.exit(1);
}

function run(command, argv, options = {}) {
  const settings = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options };
  // npm is npm.cmd on Windows, which Node starts only through a shell; npm's arguments
  // here (package name, x.y.z, field) need no quoting.
  const out = command === 'npm' && process.platform === 'win32'
    ? execSync(['npm', ...argv].join(' '), settings)
    : execFileSync(command, argv, settings);
  // null when stdout is inherited.
  return (out ?? '').trim();
}

function tryRun(command, argv) {
  try {
    return run(command, argv);
  } catch {
    return null;
  }
}

function compare(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const pkg = JSON.parse(run('git', ['show', ref + ':package.json']));
const version = positional[0] ?? pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail('expected a version x.y.z, got ' + JSON.stringify(version));
const tag = 'v' + version;

// npm records the commit each version was published from (gitHead); that commit gets the tag.
if (tryRun('npm', ['view', pkg.name + '@' + version, 'version']) !== version) {
  fail(pkg.name + '@' + version + ' is not on npm; publish it first.');
}
const commit = tryRun('npm', ['view', pkg.name + '@' + version, 'gitHead']);
if (!commit || !/^[0-9a-f]{40}$/.test(commit)) fail('npm has no git commit (gitHead) for ' + pkg.name + '@' + version + '.');
if (tryRun('git', ['merge-base', '--is-ancestor', commit, ref]) === null) {
  fail(pkg.name + '@' + version + ' was published from ' + commit.slice(0, 7) + ', which is not on ' + ref + '; fetch it or tag it by hand.');
}
const subject = run('git', ['log', '-1', '--format=%h %s', commit]);

const lines = run('git', ['show', ref + ':CHANGELOG.md']).split(/\r?\n/);
const start = lines.indexOf('## ' + version);
if (start < 0) fail('CHANGELOG.md on ' + ref + ' has no "## ' + version + '" heading.');
const end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
const notes = lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
if (!notes) fail('the "## ' + version + '" section of CHANGELOG.md is empty.');

const releaseExists = tryRun('gh', ['release', 'view', tag, '--json', 'tagName']) !== null;

// An annotated tag is listed twice when asked for both names; the `^{}` line names its commit.
const remote = (tryRun('git', ['ls-remote', 'origin', 'refs/tags/' + tag, 'refs/tags/' + tag + '^{}']) ?? '').split('\n').filter(Boolean);
const peeled = remote.find((line) => line.endsWith('refs/tags/' + tag + '^{}')) ?? remote.find((line) => line.endsWith('refs/tags/' + tag));
const remoteCommit = peeled?.split(/\s+/)[0] ?? null;
if (remoteCommit && remoteCommit !== commit) {
  console.warn('github-release: warning: ' + tag + ' is on ' + remoteCommit.slice(0, 7) + ', not on ' + commit.slice(0, 7) + '; keeping it there.');
}

const others = JSON.parse(run('gh', ['release', 'list', '--limit', '1000', '--exclude-drafts', '--json', 'tagName,isPrerelease']));
const latest = !others.some((r) => !r.isPrerelease && /^v\d+\.\d+\.\d+$/.test(r.tagName) && compare(r.tagName.slice(1), version) > 0);

console.log(tag + ' -> ' + subject);
console.log('tag: ' + (remoteCommit ? 'on GitHub' : 'to create') + '; release: ' + (releaseExists ? 'exists' : 'to create' + (latest ? ' as Latest' : '')) + '; notes: ' + notes.split('\n').length + ' lines');
if (releaseExists || dryRun) process.exit(0);

if (!remoteCommit) {
  const local = tryRun('git', ['rev-parse', '-q', '--verify', 'refs/tags/' + tag + '^{commit}']);
  if (local && local !== commit) fail('a local tag ' + tag + ' is on ' + local.slice(0, 7) + '; delete it or push it first.');
  if (!local) {
    // In GitHub Actions there is no git identity; tag as the Actions bot.
    const identity = process.env.GITHUB_ACTIONS
      ? ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com']
      : [];
    run('git', [...identity, 'tag', '-a', tag, commit, '-m', 'AgentMux ' + version]);
  }
  run('git', ['push', 'origin', 'refs/tags/' + tag], { stdio: ['pipe', 'pipe', 'inherit'] });
}

run('gh', ['release', 'create', tag, '--verify-tag', '--title', 'AgentMux ' + version, '--notes-file', '-', '--latest=' + latest], {
  input: notes + '\n',
  stdio: ['pipe', 'inherit', 'inherit'],
});
