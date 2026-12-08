import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { AgentCatalogError, probeAgentCatalog } from '../src/agent-catalog.js';
import { discoverExecutable, profileKey } from '../src/discovery.js';
import { doctorProviders } from '../src/doctor.js';
import { ProviderRegistry } from '../src/provider-health.js';
import { traySnapshot } from '../src/tray-cli.js';
import type { AgentmuxState } from '../src/types.js';
import { writeFakeCommand } from './helpers.js';

function cmdPath(bin: string, name: string): string {
  return join(bin, process.platform === 'win32' ? name + '.cmd' : name);
}

function assertSamePath(actual: string | undefined, expected: string): void {
  assert.ok(actual, 'expected executable path to be defined');
  if (process.platform === 'win32') {
    assert.equal(actual.toLowerCase(), expected.toLowerCase());
  } else {
    assert.equal(actual, expected);
  }
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const fakeClaude = (version = '3.0.0') => `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(${JSON.stringify('claude ' + version)});
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
process.exit(2);
`;

test('stale absolute override falls back to PATH and returns staleOverride', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-discovery-stale-hit-'));
  const bin = join(root, 'bin');
  const nonExecDir = join(root, 'not-a-file');
  await mkdir(bin);
  await mkdir(nonExecDir);
  try {
    await writeFakeCommand(bin, 'claude', fakeClaude());
    const missing = join(root, 'deleted', process.platform === 'win32' ? 'claude.exe' : 'claude');
    const env: NodeJS.ProcessEnv = {
      PATH: bin,
      AGENTMUX_CLAUDE_PATH: missing,
    };

    const found = await discoverExecutable('claude', env);
    assert.equal(found.command, 'claude');
    assertSamePath(found.executable, cmdPath(bin, 'claude'));
    assert.equal(found.invalidOverride, undefined);
    assert.equal(found.override, undefined);
    assert.deepEqual(found.staleOverride, {
      envVar: 'AGENTMUX_CLAUDE_PATH',
      path: missing,
    });

    const dirOverride = await discoverExecutable('claude', {
      PATH: bin,
      AGENTMUX_CLAUDE_PATH: nonExecDir,
    });
    assertSamePath(dirOverride.executable, cmdPath(bin, 'claude'));
    assert.equal(dirOverride.invalidOverride, undefined);
    assert.deepEqual(dirOverride.staleOverride, {
      envVar: 'AGENTMUX_CLAUDE_PATH',
      path: nonExecDir,
    });

    const catalog = await probeAgentCatalog('claude', { env });
    assertSamePath(catalog.executable, cmdPath(bin, 'claude'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stale absolute override with no PATH hit keeps invalidOverride and returns staleOverride', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-discovery-stale-miss-'));
  const emptyBin = join(root, 'empty');
  await mkdir(emptyBin);
  try {
    const missing = join(root, 'deleted', process.platform === 'win32' ? 'claude.exe' : 'claude');
    const env: NodeJS.ProcessEnv = {
      PATH: emptyBin,
      AGENTMUX_CLAUDE_PATH: missing,
    };

    const found = await discoverExecutable('claude', env);
    assert.equal(found.command, 'claude');
    assert.equal(found.executable, undefined);
    assert.equal(found.invalidOverride, true);
    assert.equal(found.override, 'AGENTMUX_CLAUDE_PATH');
    assert.deepEqual(found.staleOverride, {
      envVar: 'AGENTMUX_CLAUDE_PATH',
      path: missing,
    });

    await assert.rejects(
      () => probeAgentCatalog('claude', { env }),
      (error: unknown) => {
        assert.ok(error instanceof AgentCatalogError);
        assert.equal(error.code, 'not_installed');
        assert.ok(error.message.includes('AGENTMUX_CLAUDE_PATH'));
        assert.ok(error.message.includes(missing));
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('relative override stays invalid and never searches relative paths or PATH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-discovery-relative-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  try {
    await writeFakeCommand(bin, 'agy', `#!/usr/bin/env node\nprocess.exit(0);\n`);
    const found = await discoverExecutable('antigravity', {
      PATH: bin,
      AGENTMUX_AGY_PATH: './agy',
    });
    assert.deepEqual(found, {
      command: 'agy',
      override: 'AGENTMUX_AGY_PATH',
      invalidOverride: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('valid absolute override wins over PATH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-discovery-valid-'));
  const pathBin = join(root, 'path-bin');
  const overrideBin = join(root, 'override-bin');
  await mkdir(pathBin);
  await mkdir(overrideBin);
  try {
    await writeFakeCommand(pathBin, 'claude', fakeClaude('1.0.0'));
    await writeFakeCommand(overrideBin, 'claude', fakeClaude('2.0.0'));
    const overrideExe = cmdPath(overrideBin, 'claude');

    const found = await discoverExecutable('claude', {
      PATH: pathBin,
      AGENTMUX_CLAUDE_PATH: overrideExe,
    });
    assert.deepEqual(found, {
      command: 'claude',
      executable: overrideExe,
      override: 'AGENTMUX_CLAUDE_PATH',
    });

    await withEnv(
      {
        PATH: pathBin + delimiter + dirname(process.execPath),
        AGENTMUX_CLAUDE_PATH: overrideExe,
        AGENTMUX_CODEX_PATH: undefined,
        AGENTMUX_AGY_PATH: undefined,
      },
      async () => {
        const health = await doctorProviders();
        const claude = health.find((item) => item.provider === 'claude');
        assert.equal(claude?.executable, overrideExe);
        assert.equal(claude?.version, 'claude 2.0.0');
        assert.equal(claude?.warnings, undefined);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('doctor, provider health, and tray snapshot surface stale override warnings and broken errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-discovery-doctor-'));
  const bin = join(root, 'bin');
  const emptyBin = join(root, 'empty');
  const home = join(root, 'home');
  await mkdir(bin);
  await mkdir(emptyBin);
  await mkdir(home);
  try {
    await writeFakeCommand(bin, 'claude', fakeClaude('4.2.0'));
    const missing = join(root, 'app-old', process.platform === 'win32' ? 'claude.exe' : 'claude');

    await withEnv(
      {
        PATH: bin + delimiter + dirname(process.execPath),
        AGENTMUX_CLAUDE_PATH: missing,
        AGENTMUX_CODEX_PATH: undefined,
        AGENTMUX_AGY_PATH: undefined,
        AGENTMUX_HOME: home,
        AGENTMUX_STATE_PATH: join(home, 'state.json'),
      },
      async () => {
        const doctors = await doctorProviders();
        const claude = doctors.find((item) => item.provider === 'claude');
        assert.equal(claude?.installed, true);
        assert.equal(claude?.state, 'ready');
        assertSamePath(claude?.executable, cmdPath(bin, 'claude'));
        const expectedWarning =
          'AGENTMUX_CLAUDE_PATH points to a missing file (' +
          missing +
          '); using ' +
          claude!.executable +
          ' from PATH. Remove or update the variable.';
        assert.deepEqual(claude?.warnings, [expectedWarning]);

        const emptyState: AgentmuxState = {
          version: 5,
          agents: {},
          jobs: {},
          teams: {},
          messages: {},
          delegations: {},
          events: [],
          nextEventSeq: 1,
        };
        const runtimeHealth = await new ProviderRegistry().all(emptyState, {});
        assert.deepEqual(
          runtimeHealth.find((item) => item.provider === 'claude')?.warnings,
          [expectedWarning],
        );

        const snapshot = await traySnapshot();
        assert.deepEqual(
          snapshot.providers.find((item) => item.provider === 'claude')?.warnings,
          [expectedWarning],
        );
      },
    );

    await withEnv(
      {
        PATH: emptyBin,
        AGENTMUX_CLAUDE_PATH: missing,
        AGENTMUX_CODEX_PATH: undefined,
        AGENTMUX_AGY_PATH: undefined,
      },
      async () => {
        const doctors = await doctorProviders();
        const claude = doctors.find((item) => item.provider === 'claude');
        assert.equal(claude?.installed, false);
        assert.equal(claude?.installation, 'broken');
        assert.equal(claude?.state, 'unhealthy');
        assert.ok(claude?.error?.includes('AGENTMUX_CLAUDE_PATH'));
        assert.ok(claude?.error?.includes(missing));
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a stale override does not change the execution profile, so unsetting it keeps sessions resumable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-discovery-profile-'));
  try {
    await writeFakeCommand(root, 'claude', fakeClaude());
    const base: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
    const missing = join(root, 'deleted', 'claude.exe');
    assert.equal(profileKey('claude', { ...base, AGENTMUX_CLAUDE_PATH: missing }), profileKey('claude', base));
    const valid = cmdPath(root, 'claude');
    assert.notEqual(profileKey('claude', { ...base, AGENTMUX_CLAUDE_PATH: valid }), profileKey('claude', base));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
