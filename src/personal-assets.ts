import { mkdir, readFile, writeFile, rename, rm, copyFile, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ProviderName } from './types.js';

/** Only AgentMux-owned filenames are refreshed; preserve previous contents. */
export async function updatePersonalFile(path:string,contents:string,expected?:{before?:string}):Promise<string|undefined>{
  let before:string|undefined;
  try{before=await readFile(path,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(expected&&before!==expected.before)throw new Error('Configuration changed during setup: '+path);
  if(before===contents)return undefined;
  await mkdir(dirname(path),{recursive:true});
  const suffix=randomUUID();
  let backup:string|undefined;
  if(before!==undefined){
    backup=path+'.agentmux-backup-'+suffix;
    await copyFile(path,backup);
    if(process.platform!=='win32')await chmod(backup,0o600);
  }
  const temp=path+'.'+suffix+'.tmp';
  try{
    await writeFile(temp,contents,{encoding:'utf8',mode:0o600});
    let current:string|undefined;
    try{current=await readFile(path,'utf8');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(current!==before)throw new Error('Configuration changed during setup; retry with hosts closed: '+path);
    await rename(temp,path);
  }finally{await rm(temp,{force:true}).catch(()=>undefined);}
  return backup;
}

export async function installPersonalAssets(host:ProviderName,homeDir:string):Promise<void>{
  const root=host==='antigravity'?join(homeDir,'.gemini','config'):
    host==='claude'?(process.env.CLAUDE_CONFIG_DIR??join(homeDir,'.claude')):join(homeDir,'.agents');
  const bundle=new URL('../plugins/'+host+'/',import.meta.url);
  const source=await readFile(new URL('skills/orchestrate/SKILL.md',bundle),'utf8');
  const skill=source.replace(/^name:\s*orchestrate\s*$/m,'name: agentmux-orchestrate');
  await updatePersonalFile(join(root,'skills','agentmux-orchestrate','SKILL.md'),skill);
  if(host==='antigravity'){
    const profile=await readFile(new URL('agents/agentmux-readonly.md',bundle),'utf8');
    await updatePersonalFile(join(root,'agents','agentmux-readonly.md'),profile);
  }
}
