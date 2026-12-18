import spawn from 'cross-spawn';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { codexLoginArgs } from './codex-login.js';
import { runCommand } from './command.js';
import { jsonObject, object, redactDiagnostic } from './compatibility.js';
import { terminateTree } from './process.js';
import type { ProviderName, UsageSnapshot, UsageWindow } from './types.js';
import { agentmuxCommand } from './install/launch.js';

type Obj = Record<string,unknown>;
/** `query`: why no quota came back, when it is lasting. unsupported: this version of the agent's
 * CLI has no usage query. unavailable: the login has no plan limits (an API key, for example). */
export interface UsageProbe { snapshot?: UsageSnapshot; note?: string; query?: 'unsupported' | 'unavailable' }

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
  executable:string,kind:'usage'|'models'|'identity',timeoutMs:number,cwd:string,env?:NodeJS.ProcessEnv,
):Promise<{result?:Obj;account?:Obj|null;note?:string}>{
  return new Promise(resolve=>{
    const child=spawn(executable,['app-server',...codexLoginArgs(env)],{
      cwd,env,stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',
    });
    let settled=false,stage=0,chars=0,account:Obj|null|undefined;
    const reader=child.stdout?createInterface({input:child.stdout,crlfDelay:Infinity}):undefined;
    const finish=(result:{result?:Obj;note?:string})=>{
      if(settled)return;settled=true;clearTimeout(timer);
      reader?.close();child.stdin?.end();terminateTree(child);
      child.stdout?.destroy();child.stderr?.destroy();child.unref();resolve({...result,account});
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
      if(kind!=='models'&&stage===1)account=result?.account===null?null:object(result?.account);
      if(stage===0){
        stage=1;send({method:'initialized',params:{}});
        if(kind!=='models')send({method:'account/read',id:1,params:{refreshToken:false}});
        else send({method:'model/list',id:1,params:{limit:100,includeHidden:false}});
      }else if(kind==='identity'){
        finish({result});
      }else if(kind==='usage'&&stage===1){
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

interface SubscriptionLogin { state: 'ready' | 'required' | 'unknown'; identity?: string; plan?: string }

function codexLogin(account: Obj | null | undefined): SubscriptionLogin {
  if (account === null) return {state:'required'};
  const email = account?.email;
  if (!['chatgpt','chatgptAuthTokens'].includes(String(account?.type ?? '')) || typeof email !== 'string' || !email.trim()) return {state:'unknown'};
  return {state:'ready', identity:email.trim().toLowerCase(), plan:typeof account?.planType === 'string' ? account.planType : undefined};
}

/** A Codex login with its plan usage, both from one App Server, so they are the same account's. */
export async function readCodexLoginUsage(executable: string, env: NodeJS.ProcessEnv): Promise<SubscriptionLogin & UsageProbe> {
  const {result, account, note} = await readCodexMetadata(executable, 'usage', 15_000, homedir(), env);
  const snapshot = parseCodexRateLimits(result);
  return {...codexLogin(account), ...(snapshot ? {snapshot} : {note})};
}

/** `loginExpiresAt` (Claude): when the sign-in itself lapses and Claude Code asks for a new one.
 * `apiKey` (Claude): an API key is set as well, so a turn may be billed to it instead of the plan. */
export async function readSubscriptionIdentity(provider: ProviderName, executable: string, env: NodeJS.ProcessEnv): Promise<SubscriptionLogin & {
  organization?: string; loginExpiresAt?: string; apiKey?: true;
}> {
  if (provider === 'codex') return codexLogin((await readCodexMetadata(executable, 'identity', 8_000, homedir(), env)).account);
  if (provider === 'claude') {
    const r = await runCommand(executable, ['auth','status'], {env,timeoutMs:5000,maxOutput:16384});
    const a = jsonObject(r.stdout);
    if (a?.loggedIn === false) return {state:'required'};
    if (r.exitCode !== 0 || a?.loggedIn !== true || !/claude\.ai|oauth|subscription/i.test(String(a.authMethod ?? '')) ||
        typeof a.email !== 'string' || !a.email.trim()) return {state:'unknown'};
    const expires = typeof a.loginExpiresAt === 'string' ? Date.parse(a.loginExpiresAt) : NaN;
    return {state:'ready', identity:a.email.trim().toLowerCase(), plan:typeof a.subscriptionType === 'string' ? a.subscriptionType : undefined,
      organization:typeof a.orgId === 'string' ? a.orgId : undefined,
      ...(a.apiKeySource && a.apiKeySource !== 'none' ? {apiKey:true as const} : {}),
      ...(Number.isFinite(expires) ? {loginExpiresAt:new Date(expires).toISOString()} : {})};
  }
  if (provider === 'antigravity') {
    const r = await runCommand(executable, ['login','--status'], {env,timeoutMs:4000,maxOutput:4096});
    const output = r.stdout + '\n' + r.stderr;
    if (!r.timedOut && r.exitCode === 1 && /not signed|not logged|not authenticated|login required/i.test(output)) return {state:'required'};
    const email = /^Signed in as ([^\s@]+@[^\s@]+\.[^\s@]+) \(Google OAuth\)\.\s*$/im.exec(output)?.[1];
    if (r.exitCode === 0 && email) return {state:'ready',identity:email.toLowerCase()};
  }
  return {state:'unknown'};
}

export async function readCodexUsage(executable:string,timeoutMs=10_000,cwd=homedir(),env?:NodeJS.ProcessEnv):Promise<UsageProbe>{
  const response=await readCodexMetadata(executable,'usage',timeoutMs,cwd,env);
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
export async function readCodexModels(executable:string,timeoutMs=8000,cwd=homedir(),env?:NodeJS.ProcessEnv):Promise<{models:CodexCatalogModel[];note?:string}>{
  const r=await readCodexMetadata(executable,'models',timeoutMs,cwd,env);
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

export function currentUsage(snapshot: UsageSnapshot | undefined, now = Date.now()): UsageSnapshot | undefined {
  const normalized = normalizeUsage(snapshot);
  return normalized && {...normalized, windows: normalized.windows.map(w => w.resetsAt && Date.parse(w.resetsAt) <= now
    ? {...w, usedPercent:undefined, status:'reset'} : w)};
}

/** Reset times of one period can differ by a rounding step between Claude's two feeds. */
const SAME_RESET_MS = 60_000;

/** Whether the period a window describes is over. Without a reset time, it ended at the latest one
 * full period after it was observed. */
export function usageWindowEnded(w: UsageWindow, now = Date.now()): boolean {
  if (w.resetsAt) return Date.parse(w.resetsAt) <= now;
  const minutes = w.durationMinutes ?? (w.window === 'five_hour' ? 300 : w.window.startsWith('seven_day') ? 10_080 : undefined);
  return minutes !== undefined && w.observedAt !== undefined && Date.parse(w.observedAt) + minutes * 60_000 <= now;
}

/** Two observations of one window of one account: the newer wins. If it has no percentage, the older
 * one's stays, with the time it was observed, as long as both describe the same period. 'rejected'
 * says the limit is used up, so an earlier percentage is no longer true. */
export function mergeUsageWindow<T extends UsageWindow & { observedAt: string }>(a: T, b: T): T {
  const [older, newer] = Date.parse(a.observedAt) > Date.parse(b.observedAt) ? [b, a] : [a, b];
  if (newer.usedPercent !== undefined || older.usedPercent === undefined || newer.status === 'rejected' || !older.resetsAt) return newer;
  // Without a reset time in the newer one, the older period is the current one: it has not ended.
  if (newer.resetsAt && Math.abs(Date.parse(newer.resetsAt) - Date.parse(older.resetsAt)) > SAME_RESET_MS) return newer;
  return { ...newer, usedPercent: older.usedPercent, resetsAt: newer.resetsAt ?? older.resetsAt, observedAt: older.observedAt };
}

/** How a provider's quota can be read: windows, a report that could not be parsed, or nothing yet. */
export function usageStatus(snapshot:UsageSnapshot|undefined):'windows'|'unparsed'|'none'{
  if(snapshot?.windows.length)return 'windows';
  return snapshot?.report?'unparsed':'none';
}

/** Shared guidance for Claude quota when none is observed (used by readiness, doctor, tray snapshot, and providers tool). */
export function claudeUsageSetup(options: { hasCustomStatusline?: boolean } = {}): string {
  const read = 'AgentMux reads Claude plan usage from Claude Code when it refreshes usage (`' + agentmuxCommand('doctor --usage') + '`); ';
  if (options.hasCustomStatusline) {
    return read + 'with a Claude Code too old to report it, update Claude Code, or pipe your statusline\'s stdin JSON to `' + agentmuxCommand('usage capture-claude --quiet') + '` from that script';
  }
  return read + 'with a Claude Code too old to report it, update Claude Code, or run `' + agentmuxCommand('usage claude-statusline install') + '` or pipe stdin JSON to `' + agentmuxCommand('usage capture-claude --quiet') + '` from your own statusline script';
}

/** Claude's quota comes from its usage query, worker stream events, or a statusline feed. */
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
  // Claude's weekly limit of one model (seven_day_opus).
  const scoped = /^seven_day_(.+)$/.exec(window.window);
  if (scoped) return 'weekly ' + scoped[1].replace(/_/g, ' ');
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

export function parseAgyUsageJson(input: unknown, observedAt = new Date().toISOString()): UsageSnapshot | undefined {
  const response = object(input);
  const command = object(response?.command);
  const groups = object(command?.data)?.groups;
  if (command?.name !== 'usage' || !Array.isArray(groups)) return undefined;
  const windows: UsageWindow[] = [];
  for (const rawGroup of groups) {
    const group = object(rawGroup);
    if (!Array.isArray(group?.buckets)) continue;
    const label = safeLabel(group?.name, 'Antigravity');
    const pool = /^gemini/i.test(label) ? 'gemini' : /claude.*gpt/i.test(label) ? 'claude-gpt' : label;
    for (const raw of group.buckets) {
      const bucket = object(raw);
      const window = bucket?.window;
      if (typeof window !== 'string') continue;
      const rawReset = bucket?.reset_time;
      const time = typeof rawReset === 'string' ? Date.parse(rawReset) : NaN;
      const resetsAt = Number.isFinite(time) ? new Date(time).toISOString() : undefined;
      const remaining = bucket?.remaining_fraction;
      // A limit that is not used yet has no reset time: AGY starts its period with the first use.
      const usedPercent = typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 0 && remaining <= 1
        ? Math.round((1 - remaining) * 10_000) / 100 : undefined;
      windows.push({pool, window:safeLabel(window, 'unknown'), observedAt, resetsAt, usedPercent,
        ...(usedPercent === undefined ? {status:'unknown'} : {}), ...(window==='5h' ? {durationMinutes:300} : window==='weekly' ? {durationMinutes:10_080} : {})});
    }
  }
  return {provider:'antigravity',source:'agy-json',observedAt,windows:windows.slice(0,32)};
}

/** /usage is a CLI-handled command, not an agent turn. Require the explicit
 * slash-command switch so a user setting cannot send /usage to the model. */
export async function readAgyUsage(executable:string,timeoutMs=8000,cwd=homedir(),env?:NodeJS.ProcessEnv):Promise<UsageProbe>{
  const native = await runCommand(executable,['usage','--json'],{cwd,env,timeoutMs,maxOutput:64*1024});
  if (native.exitCode === 0 && !native.timedOut) {
    const snapshot = parseAgyUsageJson(jsonObject(native.stdout));
    if (snapshot) return {snapshot};
  }
  if (native.timedOut || native.error) return {note:'Antigravity usage query did not finish'};
  const unsupported = /unknown (?:command|subcommand|flag)|unrecognized|unexpected argument|no such command/i.test(native.stdout+'\n'+native.stderr);
  if (native.exitCode !== 0 && !unsupported) return {note:'Antigravity did not return usage from the native command'};
  const help=await runCommand(executable,['--help'],{cwd,env,timeoutMs:3000,maxOutput:64*1024});
  if(help.exitCode!==0||!(/--disable-slash-commands\b/.test(help.stdout+'\n'+help.stderr))){
    return {note:'AGY /usage probe skipped: explicit slash-command handling could not be verified; use native /usage'};
  }
  const r=await runCommand(executable,['-p','/usage','--disable-slash-commands=false','--output-format','text'],{cwd,env,timeoutMs,maxOutput:16384});
  if(r.exitCode!==0||r.timedOut||r.error||!/\b(?:quota|usage|reset|remaining)\b/i.test(r.stdout)){
    return {note:'AGY did not return a recognized native quota report; use native /usage'};
  }
  // Do not store email addresses or known credential patterns in the report.
  const observedAt=new Date().toISOString();
  const report=redactDiagnostic(r.stdout,8192).replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[account]');
  return {snapshot:{provider:'antigravity',source:'agy-report',observedAt,windows:parseAgyUsage(report,observedAt),report}};
}

/** A row of Claude Code's get_usage answer: 'session' is the 5-hour window, 'weekly_all' the weekly
 * one, and 'weekly_scoped' a weekly limit of its own for a model, named after it as in rate_limits
 * (seven_day_opus). Other rows are not plan windows. */
function claudeUsageWindow(row: Obj): string | undefined {
  if (row.kind === 'session') return 'five_hour';
  if (row.kind === 'weekly_all') return 'seven_day';
  if (row.kind !== 'weekly_scoped') return undefined;
  const scope = object(row.scope);
  const name = [scope?.id, scope?.key, scope?.name, scope?.label, row.scope].find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
  const slug = name?.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24);
  return slug ? 'seven_day_' + slug : undefined;
}

/** Claude Code's get_usage answer: the plan's usage rows from the claude.ai usage endpoint, each a
 * share of its window, 0-100. */
export function parseClaudeUsage(result: unknown, observedAt = new Date().toISOString()): UsageSnapshot | undefined {
  // rate_limits is what the claude.ai usage endpoint answered: rows of meters, or an object per window.
  const limits = object(object(result)?.rate_limits);
  const windows: UsageWindow[] = [];
  const add = (window: string | undefined, value: unknown, resets: unknown) => {
    if (!window || windows.some(w => w.window === window)) return;
    const usedPercent = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(100, Math.round(value * 100) / 100) : undefined;
    const reset = typeof resets === 'string' ? Date.parse(resets) : NaN;
    const resetsAt = Number.isFinite(reset) ? new Date(reset).toISOString() : undefined;
    if (usedPercent !== undefined || resetsAt) windows.push({ pool: 'claude', window, usedPercent, resetsAt, observedAt });
  };
  if (Array.isArray(limits?.limits)) for (const raw of limits.limits) {
    const row = object(raw);
    if (row) add(claudeUsageWindow(row), typeof row.percent_precise === 'number' ? row.percent_precise : row.percent, row.resets_at);
  }
  // A window the rows left out is taken from the endpoint's own object. Its utilization is a
  // percentage too, as /usage shows it.
  if (limits) for (const name of CLAUDE_ENDPOINT_WINDOWS) {
    const w = object(limits[name]);
    if (w) add(name, typeof w.utilization_precise === 'number' ? w.utilization_precise : w.utilization, w.resets_at);
  }
  return windows.length ? { provider: 'claude', source: 'claude-usage', observedAt, windows: windows.slice(0, 16) } : undefined;
}
/** The plan windows of the endpoint's object form: the 5-hour one, the weekly one, and the weekly
 * one of a model. Its other entries are credits, promotions and spend, not windows. */
const CLAUDE_ENDPOINT_WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];

/** Print mode with no prompt: no model turn runs and no session is saved. No MCP server or hook
 * starts, so a refresh runs nothing of the user's. */
const CLAUDE_USAGE_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--strict-mcp-config', '--no-session-persistence', '--settings', '{"disableAllHooks":true}'];
/** How Claude Code answers a control request it does not have (its SDK docs list these words). */
const UNSUPPORTED_REQUEST = /Unsupported control request subtype|does not handle control_request subtype|is not supported in this context/i;
/** How its command line parser rejects an option or a value it does not know. */
const OPTION_REJECTED = /unknown option|unknown argument|unexpected argument|unrecognized|is invalid|invalid (?:value|choice|option|argument)/i;

/** Claude Code's own usage query (the get_usage control request, as /usage shows it). It reads the
 * signed-in account's plan limits; no credential passes through AgentMux. */
export async function readClaudeUsage(executable: string, timeoutMs = 10_000, cwd = homedir(), env?: NodeJS.ProcessEnv): Promise<UsageProbe> {
  return new Promise(resolve => {
    const child = spawn(executable, CLAUDE_USAGE_ARGS, {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    let settled = false, chars = 0, stderr = '';
    const reader = child.stdout ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : undefined;
    const finish = (probe: UsageProbe) => {
      if (settled) return; settled = true; clearTimeout(timer);
      reader?.close(); child.stdin?.end(); terminateTree(child);
      child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); resolve(probe);
    };
    const unsupported: UsageProbe = { note: 'This Claude Code version cannot report plan usage; update Claude Code', query: 'unsupported' };
    const timer = setTimeout(() => finish({ note: 'Claude Code usage query timed out' }), timeoutMs);
    child.stderr?.on('data', (data: Buffer) => { if (stderr.length < 4096) stderr += data.toString(); });
    // A CLI that exits at once closes its input too: its exit says why.
    child.stdin?.on('error', () => undefined);
    child.once('error', () => finish({ note: 'Claude Code could not be started' }));
    // A version without this mode or one of its flags rejects it at start; any other exit is not about the version.
    child.once('close', () => finish(OPTION_REJECTED.test(stderr) ? unsupported : { note: 'Claude Code exited before returning usage' }));
    reader?.on('line', line => {
      chars += line.length;
      if (chars > 512 * 1024) { finish({ note: 'Claude Code usage output exceeded limit' }); return; }
      const event = jsonObject(line);
      const response = event?.type === 'control_response' ? object(event.response) : undefined;
      if (response?.request_id !== 'agentmux-usage') return;
      if (response.subtype !== 'success') {
        finish(response.error_code === 'unsupported_request' || UNSUPPORTED_REQUEST.test(String(response.error ?? ''))
          ? unsupported : { note: 'Claude Code did not return plan usage' });
        return;
      }
      const result = object(response.response);
      if (result?.rate_limits_available === false) {
        finish({ note: 'This Claude login has no plan limits (API key, Bedrock or Vertex)', query: 'unavailable' }); return;
      }
      const snapshot = parseClaudeUsage(result);
      // rate_limits is null when Claude Code could not fetch them this time.
      finish(snapshot ? { snapshot } : { note: 'Claude Code could not fetch plan usage' });
    });
    if (!reader || !child.stdin) { finish({ note: 'Claude Code stdio unavailable' }); return; }
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'agentmux-usage', request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
  });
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
