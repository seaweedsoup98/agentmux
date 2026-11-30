import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { updatePersonalFile } from './personal-assets.js';

// Forward variable names, never persist a particular worker identity or token.
export const FORWARDED_ENV=['AGENTMUX_AGENT_ID','AGENTMUX_STATE_PATH','AGENTMUX_HOME','AGENTMUX_BROKER_IDLE_MS'];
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
  await updatePersonalFile(path,after);
  return 'Managed identity forwarding configured';
}
