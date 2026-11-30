import spawn from 'cross-spawn';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { runCommand } from './command.js';
import { jsonObject, object, redactDiagnostic } from './compatibility.js';
import { terminateTree } from './process.js';
import type { UsageSnapshot, UsageWindow } from './types.js';

type Obj = Record<string,unknown>;
export interface UsageProbe { snapshot?: UsageSnapshot; note?: string }

function resetTime(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 8.64e12) return undefined;
  return new Date(value*1000).toISOString();
}
function percent(value:unknown): number|undefined {
  return typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100 ? value:undefined;
}
function safeLabel(value: unknown, fallback:string):string {
  return typeof value==='string' ? redactDiagnostic(value,96):fallback;
}

export function parseCodexRateLimits(result: unknown, observedAt=new Date().toISOString()): UsageSnapshot|undefined {
  const r=object(result);
  if(!r) return undefined;
  const multi=object(r.rateLimitsByLimitId);
  const single=object(r.rateLimits);
  const buckets=multi&&Object.keys(multi).length ? Object.entries(multi):single?[[String(single.limitId??'codex'),single]]:[];
  const windows:UsageWindow[]=[];
  for(const [key,raw] of buckets){
    const b=object(raw);if(!b)continue;
    for(const name of ['primary','secondary']){
      const w=object(b[name]);if(!w)continue;
      const usedPercent=percent(w.usedPercent),resetsAt=resetTime(w.resetsAt);
      const durationMinutes=typeof w.windowDurationMins==='number'&&Number.isFinite(w.windowDurationMins)&&w.windowDurationMins>0?w.windowDurationMins:undefined;
      if(usedPercent===undefined&&!resetsAt)continue;
      windows.push({pool:safeLabel(b.limitId,String(key)),window:name,usedPercent,resetsAt,durationMinutes,observedAt,
        ...(typeof b.rateLimitReachedType==='string'?{status:safeLabel(b.rateLimitReachedType,'unknown')}:{}),
      });
    }
  }
  if(!windows.length)return undefined;
  return {provider:'codex',source:'codex-app-server',observedAt,windows:windows.slice(0,16)};
}

/** Official stdio RPCs only. No thread/turn/login/reset request is issued.
 * Account identity and credentials are never returned or persisted. */
export async function readCodexUsage(executable:string,timeoutMs=10_000,cwd=homedir()):Promise<UsageProbe>{
  return new Promise(resolve=>{
    const child=spawn(executable,['app-server'],{
      cwd,stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',
    });
    let settled=false,stage=0,chars=0;
    const reader=child.stdout?createInterface({input:child.stdout,crlfDelay:Infinity}):undefined;
    const finish=(result:UsageProbe)=>{
      if(settled)return;settled=true;clearTimeout(timer);
      reader?.close();
      child.stdin?.end();
      terminateTree(child);
      child.stdout?.destroy();child.stderr?.destroy();child.unref();
      resolve(result);
    };
    const send=(message:Obj)=>{ if(!settled)child.stdin?.write(JSON.stringify(message)+'\n'); };
    const timer=setTimeout(()=>finish({note:'Codex App Server quota probe timed out'}),timeoutMs);
    child.stderr?.resume(); // Do not collect account/credential diagnostics.
    child.stdin?.on('error',()=>finish({note:'Codex App Server input closed'}));
    child.once('error',()=>finish({note:'Codex App Server could not be started'}));
    child.once('close',()=>finish({note:'Codex App Server exited before returning quota'}));
    reader?.on('line',line=>{
      chars+=line.length;
      if(chars>512*1024){finish({note:'Codex App Server probe output exceeded limit'});return;}
      const event=jsonObject(line);if(!event)return;
      if(event.id!==stage)return;
      if(event.error){finish({note:'Codex App Server rejected '+['initialize','account/read','account/rateLimits/read'][stage]});return;}
      const result=object(event.result);
      if(stage===0){
        stage=1;send({method:'initialized',params:{}});
        send({method:'account/read',id:1,params:{refreshToken:false}});
      }else if(stage===1){
        const account=object(result?.account);
        if(!account||!['chatgpt','chatgptAuthTokens'].includes(String(account.type))){
          finish({note:'Current native Codex account did not confirm ChatGPT-backed authentication'});return;
        }
        stage=2;send({method:'account/rateLimits/read',id:2});
      }else{
        const snapshot=parseCodexRateLimits(result);
        finish(snapshot?{snapshot}:{note:'Codex returned no recognized rate-limit windows'});
      }
    });
    if(!reader||!child.stdin){finish({note:'Codex App Server stdio unavailable'});return;}
    send({method:'initialize',id:0,params:{clientInfo:{name:'agentmux',title:'AgentMux',version:'0.2.0'}}});
  });
}

/** /usage is a CLI-handled command, not an agent turn. Require the explicit
 * slash-command switch so a user setting cannot send /usage to the model.
 * The text report has no stable JSON schema, so do not infer quota fractions. */
export async function readAgyUsage(executable:string,timeoutMs=8000,cwd=homedir()):Promise<UsageProbe>{
  const help=await runCommand(executable,['--help'],{cwd,timeoutMs:3000,maxOutput:64*1024});
  if(help.exitCode!==0||!(/--disable-slash-commands\b/.test(help.stdout+'\n'+help.stderr))){
    return {note:'AGY /usage probe skipped: explicit slash-command handling could not be verified; use native /usage'};
  }
  const r=await runCommand(executable,['-p','/usage','--disable-slash-commands=false','--output-format','text'],{cwd,timeoutMs,maxOutput:16384});
  if(r.exitCode!==0||r.timedOut||r.error||!/\b(?:quota|usage|reset|remaining)\b/i.test(r.stdout)){
    return {note:'AGY did not return a recognized native quota report; use native /usage'};
  }
  // Do not store email addresses or known credential patterns in the report.
  const report=redactDiagnostic(r.stdout,8192).replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[account]');
  return {snapshot:{provider:'antigravity',source:'agy-report',observedAt:new Date().toISOString(),windows:[],report}};
}

/** Optional official statusline feed; callers supply only the native JSON. */
export function parseClaudeStatusline(input:unknown,observedAt=new Date().toISOString()):UsageSnapshot|undefined{
  const limits=object(object(input)?.rate_limits);
  if(!limits)return undefined;
  const windows:UsageWindow[]=[];
  for(const name of ['five_hour','seven_day','spend_limit']){
    const w=object(limits[name]);if(!w)continue;
    const usedPercent=percent(w.used_percentage),resetsAt=resetTime(w.resets_at);
    if(usedPercent===undefined&&!resetsAt)continue;
    windows.push({pool:name==='spend_limit'?'gateway-spend':'claude',window:name,usedPercent,resetsAt,observedAt});
  }
  return windows.length?{provider:'claude',source:'claude-statusline',observedAt,windows}:undefined;
}
