
const io=require('node:readline').createInterface({input:process.stdin});
const fs=require('node:fs');
const model='gemini-3.8-flash';
const conf=[{id:'model',category:'model',type:'select',currentValue:model,options:[{value:model,name:'Gemini 3.8 Flash'}]},{id:'mode',category:'mode',type:'select',currentValue:'default',options:[{value:'default',name:'Default'}]}];
let seq=0;
const send=(v)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...v})+'\n');
io.on('line',line=>{
 const m=JSON.parse(line), reply=result=>send({id:m.id,result}), p=m.params??{};
 if(m.id===undefined)return;
 if(m.method==='initialize')return reply({protocolVersion:1,agentInfo:{name:'agy-fixture',version:'1'},agentCapabilities:{sessionCapabilities:{resume:{}}},authMethods:[]});
 if(m.method==='session/new')return reply({sessionId:'agy-fixture-'+(++seq),configOptions:conf});
 if(m.method==='session/resume'||m.method==='session/load'||m.method==='session/set_config_option')return reply({configOptions:conf});
 if(m.method==='session/close')return reply({});
 if(m.method==='session/prompt'){
   const prompt=p.prompt.map(x=>x.text??'').join('');
   fs.appendFileSync(process.argv[2],JSON.stringify({provider:'antigravity',args:['--model',model],prompt,id:p.sessionId})+'\n');
   send({method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}});
   return reply({stopReason:'end_turn'});
 }
 send({id:m.id,error:{code:-32601,message:'unknown '+m.method}});
});
