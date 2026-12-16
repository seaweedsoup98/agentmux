/** Writing the files AgentMux puts on the machine. Files AgentMux owns (skills, the AGY profile) are
 * replaced as they are. Config files shared with a host or the user (`~/.claude.json`, Claude
 * `settings.json`, Codex `config.toml`, AGY `mcp_config.json`) are replaced only if nobody changed
 * them meanwhile, after a copy into `~/.agentmux/backups/`, which keeps the newest two per file. */
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFile } from '../replace-file.js';
import { agentmuxHome } from '../state.js';

export const BACKUPS_KEPT = 2;
/** AgentMux 0.6 left `<file>.agentmux-backup-<uuid>` next to each config it changed. */
export const LEGACY_BACKUP = '.agentmux-backup-';

export function backupRoot(): string { return join(agentmuxHome(), 'backups'); }

/** The text of a file, or undefined when it does not exist. */
export async function readText(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A JSON object file: undefined when missing or blank; an error when it is not an object. */
export function parseJsonObject(text: string | undefined, path: string): Record<string, any> | undefined {
  if (text === undefined) return undefined;
  const raw = text.replace(/^﻿/, '');
  if (!raw.trim()) return undefined;
  const value = JSON.parse(raw) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' is not a JSON object');
  return value as Record<string, any>;
}

async function atomicWrite(path: string, contents: string, before: string | undefined): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, contents, { encoding: 'utf8', mode: 0o600 });
    // A host may have rewritten the file while this run read it: never write over that.
    if ((await readText(path)) !== before) throw new Error('Configuration changed during setup; retry with hosts closed: ' + path);
    await replaceFile(temp, path);
  } finally { await rm(temp, { force: true }).catch(() => undefined); }
}

/** Write a file AgentMux owns. Returns whether it changed. */
export async function writeOwnedFile(path: string, contents: string): Promise<boolean> {
  const before = await readText(path);
  if (before === contents) return false;
  await atomicWrite(path, contents, before);
  return true;
}

/** Remove a file or folder AgentMux owns. Returns whether it was there. */
export async function removeOwned(path: string): Promise<boolean> {
  const there = await stat(path).then(() => true, () => false);
  if (there) await rm(path, { recursive: true, force: true });
  return there;
}

/** Replace a shared config file whose text was `before` when read. Returns the backup, if one was
 * made; undefined also when nothing changed. */
export async function writeSharedConfig(path: string, contents: string, before: string | undefined, root = backupRoot()): Promise<string | undefined> {
  if (before === contents) return undefined;
  if ((await readText(path)) !== before) throw new Error('Configuration changed during setup: ' + path);
  const backup = before === undefined ? undefined : await backupFile(path, root);
  await atomicWrite(path, contents, before);
  return backup;
}

/** The backup folder of one config file: its name and a short hash of its full path. */
export function backupFolder(path: string, root = backupRoot()): string {
  const full = resolve(path);
  const key = createHash('sha256').update(process.platform === 'win32' ? full.toLowerCase() : full).digest('hex').slice(0, 8);
  return join(root, basename(full).replace(/^\.+/, '') + '-' + key);
}

let sequence = 0;
async function backupFile(path: string, root: string): Promise<string> {
  const folder = backupFolder(path, root);
  await mkdir(folder, { recursive: true });
  // Names sort oldest first: a timestamp, then a counter for writes within one millisecond.
  const name = new Date().toISOString().replace(/[:.]/g, '-') + '-' + String(++sequence % 10000).padStart(4, '0') + '-' + basename(path);
  const target = join(folder, name);
  await copyFile(path, target);
  if (process.platform !== 'win32') await chmod(target, 0o600);
  await pruneFolder(folder);
  return target;
}

async function pruneFolder(folder: string): Promise<string[]> {
  const names = (await readdir(folder).catch(() => [] as string[])).sort();
  const old = names.slice(0, Math.max(0, names.length - BACKUPS_KEPT));
  for (const name of old) await rm(join(folder, name), { force: true });
  return old.map((name) => join(folder, name));
}

export interface BackupSummary { folders: number; files: number; overLimit: number }

export async function backupSummary(root = backupRoot()): Promise<BackupSummary> {
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  let files = 0, overLimit = 0;
  for (const entry of folders) {
    if (!entry.isDirectory()) continue;
    const count = (await readdir(join(root, entry.name)).catch(() => [])).length;
    files += count;
    if (count > BACKUPS_KEPT) overLimit += 1;
  }
  return { folders: folders.filter((f) => f.isDirectory()).length, files, overLimit };
}

/** Keep the newest two backups of every file. Returns what was deleted. */
export async function pruneBackups(root = backupRoot()): Promise<string[]> {
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  const removed: string[] = [];
  for (const entry of folders) if (entry.isDirectory()) removed.push(...(await pruneFolder(join(root, entry.name))));
  return removed;
}

/** AgentMux 0.6 backups lying next to the given config files. */
export async function legacyBackups(configs: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const config of configs) {
    const prefix = basename(config) + LEGACY_BACKUP;
    const names = await readdir(dirname(config)).catch(() => [] as string[]);
    for (const name of names.sort()) if (name.startsWith(prefix)) found.push(join(dirname(config), name));
  }
  return found;
}
