import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './command.js';
import type { AcpMcpServer, PermissionRequest } from './transport.js';
import type { WslAgyProfile } from './types.js';
import { parseAgyLoginStatus, parseAgyUsageJson, type UsageProbe } from './usage.js';
import { jsonObject } from './compatibility.js';

const DISTRO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const LINUX_HOME = /^\/(?!mnt\/|root\/|tmp\/)(?:[\w.-]+\/)+\.local\/share\/agentmux\/agy-profiles\/agy\.[A-Za-z0-9]{8}$/;

function wslPrefix(distro: string) {
  if (!DISTRO.test(distro)) throw new Error('Use a WSL distribution name such as Ubuntu.');
  return ['--distribution', distro];
}

export function validateWslProfile(profile: WslAgyProfile) {
  if (!LINUX_HOME.test(profile.home) || posix.normalize(profile.home) !== profile.home) {
    throw new Error('Invalid Antigravity WSL profile directory.');
  }
  return wslPrefix(profile.distro);
}

export async function linuxPath(distro: string, path: string): Promise<string> {
  const r = await runCommand('wsl.exe', [...wslPrefix(distro),'--exec','/usr/bin/wslpath','-a','-u',path], {timeoutMs:8000,maxOutput:8192});
  const value = r.stdout.trim();
  if (r.exitCode !== 0 || !posix.isAbsolute(value) || /[\r\n\0]/.test(value)) {
    throw new Error('The WSL distribution could not map the Windows path.');
  }
  return value;
}

async function scriptPath(distro: string) {
  return linuxPath(distro, fileURLToPath(new URL('../scripts/agy-wsl.sh', import.meta.url)));
}

export async function createWslAgyProfile(distro: string): Promise<WslAgyProfile> {
  if (process.platform !== 'win32') throw new Error('This Antigravity profile backend requires Windows with WSL.');
  const script = await scriptPath(distro);
  const template = await linuxPath(distro, fileURLToPath(new URL('../plugins/antigravity/agents/agentmux-readonly.md', import.meta.url)));
  const r = await runCommand('wsl.exe', [...wslPrefix(distro),'--exec','/bin/sh',script,'create',template], {timeoutMs:12000,maxOutput:8192});
  const profile = { distro, home:r.stdout.trim() };
  if (r.exitCode !== 0) throw new Error('Could not create a private Antigravity profile in WSL. Confirm the distribution and dbus-run-session are available.');
  validateWslProfile(profile);
  return profile;
}

export async function wslAgyCommand(profile: WslAgyProfile, args: string[], sessionCwd?: string) {
  return {command:'wsl.exe', args:[...validateWslProfile(profile),
    ...(sessionCwd ? ['--cd',sessionCwd] : []),'--exec','/bin/sh',await scriptPath(profile.distro),'run',profile.home,...args]};
}

export async function wslAgyIdentity(profile: WslAgyProfile) {
  const call = await wslAgyCommand(profile,['login','--status']);
  const r = await runCommand(call.command,call.args,{timeoutMs:12000,maxOutput:4096});
  if (r.exitCode === 69) return {state:'missing' as const};
  return parseAgyLoginStatus(r);
}

export async function wslAgyUsage(profile: WslAgyProfile): Promise<UsageProbe> {
  const call = await wslAgyCommand(profile,['usage','--json']);
  const r = await runCommand(call.command,call.args,{timeoutMs:15000,maxOutput:64*1024});
  const snapshot = !r.timedOut && r.exitCode === 0 ? parseAgyUsageJson(jsonObject(r.stdout)) : undefined;
  return snapshot ? {snapshot} : {note:'Antigravity WSL did not return recognized usage.'};
}

/** Reject unrecognized Linux paths. The existing Windows permission check still
 * checks real paths (including symlinks) after this translation. */
export function translateWslPermission(request: PermissionRequest, linuxCwd: string, windowsCwd: string): PermissionRequest {
  const locations = request.toolCall.locations?.map(location => {
    const incoming = location.path;
    const rel = typeof incoming === 'string' && incoming.length > 0 && !incoming.includes('\\')
      ? posix.relative(linuxCwd,posix.resolve(linuxCwd,incoming)) : '..';
    const safe = rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel) && !rel.includes(':');
    return {...location,path:safe ? win32.resolve(windowsCwd,...rel.split('/')) : ''};
  });
  return {...request,toolCall:{...request.toolCall,locations}};
}

export async function bridgeWslMcp(distro: string, servers: AcpMcpServer[]): Promise<AcpMcpServer[]> {
  return Promise.all(servers.map(async server => {
    const command = await linuxPath(distro,server.command);
    const names = server.env.map(item => item.name).filter(name => /^AGENTMUX_[A-Z_]+$/.test(name));
    return {...server,command:'/usr/bin/env',
      args:['WSLENV='+names.map(name => name+'/w').join(':'),command,...server.args]};
  }));
}
