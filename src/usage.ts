import spawn from 'cross-spawn';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { runCommand } from './command.js';
import { jsonObject, object, redactDiagnostic } from './compatibility.js';
import { terminateTree } from './process.js';
import type { ProviderName, UsageSnapshot, UsageWindow } from './types.js';
import { agentmuxCommand } from './install/launch.js';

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
async function readCodexMetadata(
  executable:string,kind:'usage'|'models',timeoutMs:number,cwd:string,
):Promise<{result?:Obj;note?:string}>{
  return new Promise(resolve=>{
    const child=spawn(executable,['app-server'],{
      cwd,stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',
    });
    let settled=false,stage=0,chars=0;
    const reader=child.stdout?createInterface({input:child.stdout,crlfDelay:Infinity}):undefined;
    const finish=(result:{result?:Obj;note?:string})=>{
      if(settled)return;settled=true;clearTimeout(timer);
      reader?.close();child.stdin?.end();terminateTree(child);
      child.stdout?.destroy();child.stderr?.destroy();child.unref();resolve(result);
    };
    const send=(message:Obj)=>{if(!settled)child.stdin?.write(JSON.stringify(message)+'\n');};
    const timer=setTimeout(()=>finish({note:'Codex App Server metadata probe timed out'}),timeoutMs);
    child.stderr?.resume();
    child.stdin?.on('error',()=>finish({note:'Codex App Server input closed'}));
    child.once('error',()=>finish({note:'Codex App Server could not be started'}));
    child.once('close',()=>finish({note:'Codex App Server exited before returning metadata'}));
    const data:unknown[]=[];
    const cursors=new Set<string>();
    reader?.on('line',line=>{
      chars+=line.length;
      if(chars>512*1024){finish({note:'Codex App Server probe output exceeded limit'});return;}
      const event=jsonObject(line);if(!event||event.id!==stage)return;
      if(event.error){finish({note:'Codex App Server rejected the metadata request'});return;}
      const result=object(event.result);
      if(stage===0){
        stage=1;send({method:'initialized',params:{}});
        if(kind==='usage')send({method:'account/read',id:1,params:{refreshToken:false}});
        else send({method:'model/list',id:1,params:{limit:100,includeHidden:false}});
      }else if(kind==='usage'&&stage===1){
        const account=object(result?.account);
        if(!account||!['chatgpt','chatgptAuthTokens'].includes(String(account.type))){
          finish({note:'Current native Codex account did not confirm ChatGPT-backed authentication'});return;
        }
        stage=2;send({method:'account/rateLimits/read',id:2});
      }else if(kind==='models'){
        if(!Array.isArray(result?.data)){finish({note:'Codex returned an unrecognized model list'});return;}
        data.push(...result.data);
        const cursor=result.nextCursor;
        if(typeof cursor==='string'&&cursor&&!cursors.has(cursor)&&cursors.size<4){
          cursors.add(cursor);stage++;send({method:'model/list',id:stage,params:{limit:100,includeHidden:false,cursor}});
        }else{
          finish({result:{data},...(cursor?{note:'Catalog pagination was bounded'}:{})});
        }
      }else finish({result});
    });
    if(!reader||!child.stdin){finish({note:'Codex App Server stdio unavailable'});return;}
    send({method:'initialize',id:0,params:{clientInfo:{name:'agentmux',title:'AgentMux',version:'0.2.0'}}});
  });
}

export async function readCodexUsage(executable:string,timeoutMs=10_000,cwd=homedir()):Promise<UsageProbe>{
  const response=await readCodexMetadata(executable,'usage',timeoutMs,cwd);
  const snapshot=parseCodexRateLimits(response.result);
  return snapshot?{snapshot}:{note:response.note??'Codex returned no recognized rate-limit windows'};
}

export interface CodexCatalogModel {
  id:string;displayName:string;isDefault?:boolean;
  /** Reasoning efforts advertised by model/list (supportedReasoningEfforts), when present; [] when the model has none. */
  reasoningEfforts?:string[];
  defaultReasoningEffort?:string;
}
const EFFORT=/^[a-z][a-z0-9_-]{0,31}$/;
function reasoningEfforts(value:unknown):string[]{
  if(!Array.isArray(value))return [];
  const out:string[]=[];
  for(const raw of value){
    const effort=typeof raw==='string'?raw:typeof object(raw)?.reasoningEffort==='string'?String(object(raw)!.reasoningEffort):undefined;
    if(effort&&EFFORT.test(effort)&&!out.includes(effort))out.push(effort);
  }
  return out.slice(0,16);
}
export function parseCodexModels(result:unknown):CodexCatalogModel[]{
  const data=object(result)?.data;
  if(!Array.isArray(data))return [];
  const models=new Map<string,CodexCatalogModel>();
  for(const raw of data){
    const m=object(raw);
    if(!m||m.hidden===true)continue;
    const id=typeof m.model==='string'?m.model:typeof m.id==='string'?m.id:undefined;
    if(!id||!/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/.test(id))continue;
    const efforts=reasoningEfforts(m.supportedReasoningEfforts);
    const defaultEffort=typeof m.defaultReasoningEffort==='string'&&EFFORT.test(m.defaultReasoningEffort)?m.defaultReasoningEffort:undefined;
    models.set(id,{id,displayName:safeLabel(m.displayName,id),...(m.isDefault===true?{isDefault:true}:{}),
      ...(efforts.length||(Array.isArray(m.supportedReasoningEfforts)&&!m.supportedReasoningEfforts.length)?{reasoningEfforts:efforts}:{}),...(defaultEffort?{defaultReasoningEffort:defaultEffort}:{})});
  }
  return [...models.values()];
}
export async function readCodexModels(executable:string,timeoutMs=8000,cwd=homedir()):Promise<{models:CodexCatalogModel[];note?:string}>{
  const r=await readCodexMetadata(executable,'models',timeoutMs,cwd);
  const models=parseCodexModels(r.result);
  return {models,note:r.note??(!models.length?'Native catalog unavailable':undefined)};
}

export function parseAgyUsage(report:string,observedAt=new Date().toISOString()):UsageWindow[]{
  const windows:UsageWindow[]=[];
  for(const raw of report.split(/\r?\n/)){
    const cols=raw.split('\t').map(s=>s.trim());
    if(cols.length<3||!cols[0]||!cols[1])continue;
    const pct=/^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    if(!pct)continue;
    const remaining=Number(pct[1]);
    if(!Number.isFinite(remaining)||remaining<0||remaining>100)continue;
    const pool=/gemini/i.test(cols[0])?'gemini'
      :/claude/i.test(cols[0])&&/gpt/i.test(cols[0])?'claude-gpt'
      :cols[0].toLowerCase().replace(/\bmodels?\b/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'antigravity';
    const w=/five\s*hour|5\s*h/i.test(cols[1])?{window:'five_hour',durationMinutes:300}
      :/weekly|7\s*d|seven\s*day/i.test(cols[1])?{window:'weekly',durationMinutes:10080}
      :/monthly|30\s*d/i.test(cols[1])?{window:'monthly',durationMinutes:43200}
      :/daily|24\s*h|1\s*d/i.test(cols[1])?{window:'daily',durationMinutes:1440}
      :{window:cols[1].toLowerCase().replace(/\b(limit|remaining)\b/g,'').replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'')||'unknown'};
    const resetMs=cols[3]?Date.parse(cols[3]):NaN;
    const resetsAt=Number.isFinite(resetMs)&&resetMs>0?new Date(resetMs).toISOString():undefined;
    windows.push({pool,window:w.window,...(w.durationMinutes?{durationMinutes:w.durationMinutes}:{}),usedPercent:Math.round((100-remaining)*100)/100,...(resetsAt?{resetsAt}:{}),observedAt});
  }
  return windows.slice(0,16);
}

/** A stored AGY report whose windows were not parsed (an older broker wrote it) is parsed again,
 * so the windows show without a new probe. */
export function normalizeUsage(snapshot:UsageSnapshot|undefined):UsageSnapshot|undefined{
  if(!snapshot||snapshot.source!=='agy-report'||snapshot.windows.length||!snapshot.report)return snapshot;
  const windows=parseAgyUsage(snapshot.report,snapshot.observedAt);
  return windows.length?{...snapshot,windows}:snapshot;
}

/** How a provider's quota can be read: windows, a report that could not be parsed, or nothing yet. */
export function usageStatus(snapshot:UsageSnapshot|undefined):'windows'|'unparsed'|'none'{
  if(snapshot?.windows.length)return 'windows';
  return snapshot?.report?'unparsed':'none';
}

/** Shared guidance for optional Claude quota tracking (used by readiness, doctor, tray snapshot, and providers tool). */
export function claudeUsageSetup(options: { hasCustomStatusline?: boolean } = {}): string {
  if (options.hasCustomStatusline) {
    return 'Claude has no quota API; your statusline already runs its own command, so pipe its stdin JSON to `' + agentmuxCommand('usage capture-claude --quiet') + '` from that script';
  }
  return 'Claude quota appears after a Claude worker run; for continuous updates, run `' + agentmuxCommand('usage claude-statusline install') + '` or pipe stdin JSON to `' + agentmuxCommand('usage capture-claude --quiet') + '` from your own statusline script';
}

/** Claude has no quota RPC: it is seen only in worker stream events or a statusline feed the user sets up. */
export const CLAUDE_USAGE_SETUP=claudeUsageSetup();

/** Human-readable name for a usage window's time span ('5-hour', 'weekly', etc.). */
export function formatUsageWindowName(window: Pick<UsageWindow, 'window' | 'durationMinutes'>): string {
  switch (window.window) {
    case 'five_hour': return '5-hour';
    case 'seven_day':
    case 'weekly': return 'weekly';
    case 'daily': return 'daily';
    case 'monthly': return 'monthly';
    case 'spend_limit': return 'spend limit';
  }
  const mins = window.durationMinutes;
  if (typeof mins === 'number' && Number.isFinite(mins) && mins > 0) {
    const rounded = Math.round(mins);
    if (rounded === 300) return '5-hour';
    if (rounded === 10080) return 'weekly';
    if (rounded === 1440) return 'daily';
    if (rounded >= 28 * 1440) return 'monthly';
    if (rounded % 1440 === 0) return (rounded / 1440) + '-day';
    if (rounded % 60 === 0) return (rounded / 60) + '-hour';
    return rounded + '-min';
  }
  if (window.window === 'primary') return '5-hour';
  if (window.window === 'secondary') return 'weekly';
  return window.window.replace(/_/g, ' ');
}

/** Human-readable pool name, omitted when it only repeats the provider name. */
export function formatUsagePoolName(pool: string, provider?: ProviderName): string | undefined {
  const normalized = pool.trim().toLowerCase();
  if (!normalized) return undefined;
  if (provider === 'codex' && normalized === 'codex') return undefined;
  if (provider === 'claude' && (normalized === 'claude' || normalized === 'gateway-spend')) return undefined;
  if (normalized === 'gemini') return 'Gemini';
  if (normalized === 'claude-gpt') return 'Claude/GPT';
  if (normalized === 'antigravity') return 'Antigravity';
  return pool;
}

/** Human-readable label for a usage window, including pool names for AGY pools (e.g. 'Gemini 5-hour', 'Claude/GPT weekly'). */
export function formatUsageWindowLabel(
  window: Pick<UsageWindow, 'pool' | 'window' | 'durationMinutes'>,
  provider?: ProviderName,
): string {
  const span = formatUsageWindowName(window);
  const pool = formatUsagePoolName(window.pool, provider);
  return pool ? pool + ' ' + span : span;
}

/** /usage is a CLI-handled command, not an agent turn. Require the explicit
 * slash-command switch so a user setting cannot send /usage to the model. */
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
  const observedAt=new Date().toISOString();
  const report=redactDiagnostic(r.stdout,8192).replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[account]');
  return {snapshot:{provider:'antigravity',source:'agy-report',observedAt,windows:parseAgyUsage(report,observedAt),report}};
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
