import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { updatePersonalFile } from './personal-assets.js';

// Forward runtime settings by name so a broker started by Codex can see the
// same explicit provider paths as a broker started by another native host.
export const FORWARDED_ENV = [
  'AGENTMUX_AGENT_ID', 'AGENTMUX_STATE_PATH', 'AGENTMUX_HOME', 'AGENTMUX_BROKER_IDLE_MS',
  'AGENTMUX_CODEX_PATH', 'AGENTMUX_CLAUDE_PATH', 'AGENTMUX_AGY_PATH',
];
export function addCodexForwarding(source:string):string|undefined{
  const lines=source.split(/\r?\n/);
  const start=lines.findIndex(l=>/^\s*\[mcp_servers\.(?:agentmux|"agentmux"|'agentmux')\]\s*(?:#.*)?$/.test(l));
  if(start<0)return undefined;
  let end=start+1;
  while(end<lines.length&&!/^\s*\[/.test(lines[end]))end++;
  const existing=lines.findIndex((l,i)=>i>start&&i<end&&/^\s*env_vars\s*=/.test(l));
  const newline=source.includes('\r\n')?'\r\n':'\n';
  // Do not guess at arbitrary TOML syntax, multiline arrays or strings.
  if(lines.slice(start+1,end).some(l=>l.includes('"""')||l.includes("'''")))return undefined;
  if(existing<0){
    lines.splice(start+1,0,'env_vars = '+JSON.stringify(FORWARDED_ENV));
    return lines.join(newline);
  }
  const match=/^(\s*env_vars\s*=\s*)(\[[^\]]*\])(\s*(?:#.*)?)$/.exec(lines[existing]);
  if(!match)return undefined;
  try{
    const values=JSON.parse(match[2].replace(/'([A-Za-z_][A-Za-z0-9_]*)'/g,'"$1"').replace(/,\s*\]/,']')) as unknown;
    if(!Array.isArray(values)||!values.every(v=>typeof v==='string'))return undefined;
    if(FORWARDED_ENV.every(k=>values.includes(k)))return source;
    lines[existing]=match[1]+JSON.stringify([...new Set([...values,...FORWARDED_ENV])])+match[3];
    return lines.join(newline);
  }catch{return undefined;}
}
export async function ensureCodexForwarding(homeDir:string):Promise<string>{
  const path=join(process.env.CODEX_HOME??join(homeDir,'.codex'),'config.toml');
  let before:string;
  try{before=await readFile(path,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 'Verify Codex MCP env_vars manually';throw error;}
  const after=addCodexForwarding(before);
  if(after===undefined)return 'Preserved complex or missing Codex MCP section; verify env_vars includes '+FORWARDED_ENV.join(', ');
  await updatePersonalFile(path,after,{before});
  return 'Managed identity forwarding configured';
}


/** Update a conventional CLI-generated direct MCP entry in place so that
 * per-tool approvals and forwarded variables survive upgrades. For unusual
 * TOML layouts, refuse rather than removing the existing registration. */
export function replaceCodexLaunch(source:string,command:string,args:string[]):string|undefined{
  const lines=source.split(/\r?\n/);
  const start=lines.findIndex(l=>/^\s*\[mcp_servers\.(?:agentmux|"agentmux"|'agentmux')\]\s*(?:#.*)?$/.test(l));
  if(start<0)return undefined;
  let end=start+1;
  while(end<lines.length&&!/^\s*\[/.test(lines[end]))end++;
  const section=lines.slice(start+1,end);
  if(section.some(l=>l.includes('"""')||l.includes("'''")||/^\s*(?:url|httpUrl|serverUrl)\s*=/.test(l)))return undefined;
  const cmd=section.findIndex(l=>/^\s*command\s*=/.test(l));
  if(cmd<0||!/^\s*command\s*=\s*(?:"(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/.test(section[cmd]))return undefined;
  section[cmd]='command = '+JSON.stringify(command);
  const arg=section.findIndex(l=>/^\s*args\s*=/.test(l));
  if(arg<0)section.splice(cmd+1,0,'args = '+JSON.stringify(args));
  else{
    let last=arg;
    let value=section[arg].replace(/^\s*args\s*=\s*/,'');
    // Standard generated arrays can span multiple lines. Strings cannot
    // contain a literal newline; comments or exotic syntax are left alone.
    while(!/\]\s*(?:#.*)?$/.test(value)&&last+1<section.length){last++;value+='\n'+section[last];}
    if(!/^\s*\[\s*(?:(?:"(?:\\.|[^"\\])*"|'[^']*')\s*(?:,\s*(?:"(?:\\.|[^"\\])*"|'[^']*')\s*)*,?\s*)?\]\s*(?:#.*)?$/.test(value))return undefined;
    section.splice(arg,last-arg+1,'args = '+JSON.stringify(args));
  }
  lines.splice(start+1,end-start-1,...section);
  return addCodexForwarding(lines.join(source.includes('\r\n')?'\r\n':'\n'));
}

export async function updateExistingCodexLaunch(homeDir:string,command:string,args:string[]):Promise<boolean>{
  const path=join(process.env.CODEX_HOME??join(homeDir,'.codex'),'config.toml');
  let before:string;
  try{before=await readFile(path,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
  if(!/^\s*\[mcp_servers\.(?:agentmux|"agentmux"|'agentmux')\]\s*(?:#.*)?$/m.test(before))return false;
  const after=replaceCodexLaunch(before,command,args);
  if(after===undefined)throw new Error('Existing Codex AgentMux config has complex TOML or transport settings; preserve it and update only its command/args/env_vars manually');
  await updatePersonalFile(path,after,{before});
  return true;
}
