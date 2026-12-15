const {basename}=require('node:path');
const scope=basename(process.env.CODEX_HOME||'native');
const readline=require('node:readline');
if(process.env.OPENAI_API_KEY) process.exit(4);
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line), p=m.params??{};
 const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
 const reply=result=>send({id:m.id,result});
 const emit=(method,params)=>send({method,params});
 if(m.id===undefined)return;
 switch(m.method){
   case 'initialize': return reply({userAgent:'fixture/1.0.0',platformFamily:process.platform,platformOs:process.platform});
   case 'model/list': return reply({data:[{id:scope+'-model',model:scope+'-model',displayName:scope+' model',isDefault:true,
     supportedReasoningEfforts:[{reasoningEffort:'medium',description:''}],defaultReasoningEffort:'medium'}],nextCursor:null});
   case 'account/read': return reply({account:{type:'chatgpt',email:scope+'@example.invalid',planType:'pro'}});
   case 'account/rateLimits/read': return reply({rateLimits:{limitId:'codex',primary:{usedPercent:scope==='first'?10:50,windowDurationMins:300,resetsAt:2000000000}}});
   case 'thread/start':
   case 'thread/resume': {
     const id=scope+'-thread';
     if(p.threadId && p.threadId!==id)return send({id:m.id,error:{code:-32602,message:'wrong account'}});
     if (p.model && p.model!==scope+'-model')return send({id:m.id,error:{code:-32602,message:'wrong account model'}});
     reply({thread:{id,status:{type:'idle'},turns:[]},model:scope+'-model',modelProvider:p.modelProvider||'openai',cwd:p.cwd,sandbox:{type:'readOnly'},reasoningEffort:'medium'});
     if(p.config?.['mcp_servers.agentmux.default_tools_approval_mode'])emit('mcpServer/startupStatus/updated',{threadId:id,name:'agentmux',status:'ready'});
     return;
   }
   case 'turn/start': {
     const threadId=p.threadId, turnId=scope+'-turn';
     if(threadId!==scope+'-thread')return send({id:m.id,error:{code:-32602,message:'wrong thread'}});
     reply({turn:{id:turnId,status:'inProgress',items:[],error:null}});
     emit('item/completed',{threadId,turnId,item:{id:turnId+'-item',type:'agentMessage',phase:'final_answer',text:scope}});
     emit('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[],error:null}});
     return;
   }
   case 'thread/unsubscribe': return reply({status:'unsubscribed'});
   default: return send({id:m.id,error:{code:-32601,message:'unsupported fixture method'}});
 }
});
