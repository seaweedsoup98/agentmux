import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadRegistry, updateRegistry } from '../src/agents.js';

test('old agent registrations keep defaults but discard obsolete launch overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentmux-transport-migration-'));
  const path = join(root, 'agents.json');
  const base = { registeredAt: '2026-12-12', updatedAt: '2026-12-12', transport: 'cli',
    command: 'override', args: ['test'], catalogVersion: 2 };
  const disk = JSON.stringify({ version: 1, agents: {
    codex: { ...base, id: 'codex', kind: 'codex', enabled: true, defaults: { model: 'user-model', thoughtLevel: 'high' } },
    claude: { ...base, id: 'claude', kind: 'claude', enabled: false, defaults: { model: 'sonnet' } },
  } });
  try {
    await writeFile(path, disk);
    const loaded = (await loadRegistry(path))!;
    assert.deepEqual(loaded.agents.codex?.defaults, { model: 'user-model', thoughtLevel: 'high' });
    assert.equal(loaded.agents.codex?.catalogVersion, undefined);
    assert.equal(loaded.agents.claude?.catalogVersion, 2);
    assert.equal(loaded.agents.claude?.enabled, false);
    assert.equal(await readFile(path, 'utf8'), disk, 'reading does not modify the existing file');
    await updateRegistry(path, () => {});
    const migrated = JSON.parse(await readFile(path, 'utf8')).agents;
    for (const registration of Object.values(migrated) as object[]) {
      for (const key of ['transport', 'command', 'args']) assert.equal(Object.hasOwn(registration, key), false, key);
    }
    assert.deepEqual(migrated, loaded.agents);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
