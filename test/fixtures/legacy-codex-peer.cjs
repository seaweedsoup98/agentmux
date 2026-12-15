
/* Test-only App Server peer. Existing behavioral fixtures supply per-turn outcomes; the
   production process talks only JSON-RPC. Dedicated app-server tests cover wire details. */
const {spawn}=require('node:child_process');
const rl=require('node:readline');
const payload=process.argv[2], preferred=process.argv[3]||'';
const send=(m)=>process.stdout.write(JSON.stringify(m)+'\n');
const threads=new Map(), turns=new Map();
let seq=0;
function status(threadId,turnId,state,error=null){
 send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:state,error,items:[]}}});
}
function run(t,turnId,prompt){
 const {threadId,cwd,model,effort,resumed}=t;
 const args=[payload,'exec','--json','--sandbox',t.access];
 if(model)args.push('--model',model);
 if(effort)args.push('-c','model_reasoning_effort="'+effort+'"');
 if(resumed||t.runs++)args.push('resume',threadId);
 args.push('-');
 const child=spawn(process.execPath,args,{cwd,windowsHide:true,stdio:['pipe','pipe','pipe']});
 const active={child,canceled:false,lastError:'',turnEnded:false};
 turns.set(turnId,active);
 child.stdin.on('error',()=>{});child.stdin.end(prompt);
 const ev=(method,params)=>send({method,params:{threadId,turnId,...params}});
 child.stderr.on('data',c=>{active.lastError+=c.toString();process.stderr.write(c);});
 const names={agent_message:'agentMessage',command_execution:'commandExecution',file_change:'fileChange',mcp_tool_call:'mcpToolCall'};
 let itemId=0;
 rl.createInterface({input:child.stdout}).on('line',line=>{
  let x;try{x=JSON.parse(line)}catch{return};
  if(x.type==='item.started'||x.type==='item.completed'||x.type==='item.updated'){
    if(!x.item)return;const phase=x.type==='item.started'?'started':'completed';
    const item={...x.item,id:x.item.id??'item-'+(++itemId),type:names[x.item.type]??x.item.type};
    if(item.type==='agentMessage')item.phase='final_answer';
    ev('item/'+phase,{item});
  }
  if(x.type==='turn.completed'){
    active.turnEnded=true;
    if(x.usage)ev('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:x.usage.input_tokens??0,cachedInputTokens:x.usage.cached_input_tokens??0,outputTokens:x.usage.output_tokens??0},modelContextWindow:null}});
  }
  if(x.type==='turn.failed'||x.type==='error')active.lastError=x.error?.message||x.message||String(x.error||'fixture failed');
 });
 child.on('error',err=>{turns.delete(turnId);status(threadId,turnId,'failed',{message:err.message});});
 child.on('close',(code)=>{if(!turns.delete(turnId))return;
  if(active.canceled)status(threadId,turnId,'interrupted');
  else if(code===0&&!active.lastError)status(threadId,turnId,'completed');
  else {
    const message=active.lastError||('fixture exit '+code);
    status(threadId,turnId,'failed',{message,...(/quota|usage limit/i.test(message)?{codexErrorInfo:'usageLimitExceeded'}:{})});
  }
 });
}
const mkModel=(id,efforts=['minimal','low','medium','high','xhigh'])=>({id,model:id,displayName:id,hidden:false,description:'Fixture',isDefault:id==='fixture',defaultReasoningEffort:'medium',supportedReasoningEfforts:efforts.map(reasoningEffort=>({reasoningEffort,description:''}))});
rl.createInterface({input:process.stdin}).on('line',line=>{
 let m;try{m=JSON.parse(line)}catch{return}if(m.id===undefined)return;
 const p=m.params||{}, reply=(result)=>send({id:m.id,result});
 switch(m.method){
 case 'initialize':return reply({userAgent:'fixture/1.0.0',platformFamily:process.platform,platformOs:process.platform});
 case 'model/list':return reply({data:['fixture','gpt-a','gpt-b','gpt-big','gpt-small','gpt-test','gpt-x','codex-default','new-default','custom-model'].map(id=>mkModel(id)),nextCursor:null});
 case 'config/read':return reply({config:{},origins:{},layers:null});
 case 'thread/start':
 case 'thread/resume': {
  const resumed=m.method==='thread/resume';
  const native=resumed?p.threadId:preferred.replace('@agent@',process.env.AGENTMUX_AGENT_ID||'test')||'thread-fixture-'+process.pid+'-'+(++seq);
  const type=(typeof p.sandbox==='string'?p.sandbox:p.sandbox?.type)||'read-only';
  const access=type==='dangerFullAccess'?'danger-full-access':type==='workspaceWrite'?'workspace-write':type;
  threads.set(native,{threadId:native,cwd:p.cwd,model:p.model,effort:p.config?.model_reasoning_effort,access,resumed,runs:0});
  reply({thread:{id:native,turns:[],status:{type:'idle'}},model:p.model??'fixture',modelProvider:p.modelProvider||'openai',cwd:p.cwd,sandbox:{type:'readOnly'},reasoningEffort:'medium'});
  if(p.config?.['mcp_servers.agentmux.default_tools_approval_mode'])send({method:'mcpServer/startupStatus/updated',params:{threadId:native,name:'agentmux',status:'ready'}});
  return;
 }
 case 'turn/start': {
  const t=threads.get(p.threadId);
  if(!t)return send({id:m.id,error:{code:-32602,message:'Unknown test thread'}});
  const id='turn-'+(++seq);reply({turn:{id,status:'inProgress',items:[],error:null}});
  send({method:'turn/started',params:{threadId:p.threadId,turn:{id,status:'inProgress',items:[]}}});
  const s=p.sandboxPolicy?.type;if(s)t.access={readOnly:'read-only',workspaceWrite:'workspace-write',dangerFullAccess:'danger-full-access'}[s]??t.access;
  t.effort=p.effort??t.effort;t.model=p.model??t.model;
  return run(t,id,(p.input??[]).map(x=>x.text??'').join(''));
 }
 case 'turn/interrupt':{const a=turns.get(p.turnId);if(a){a.canceled=true;a.child.kill();}return reply({});}
 case 'thread/unsubscribe':return reply({status:'unsubscribed'});
 default:return send({id:m.id,error:{code:-32601,message:'Unknown fixture method: '+m.method}});
 }
});
process.stdin.on('end',()=>{for(const a of turns.values())a.child.kill();});
