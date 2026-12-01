import http from 'node:http';
import { isMemoryRequest, answerMemory } from './memory-mock.mjs';
import { isGreetingRequest, answerGreeting } from './greeting-mock.mjs';
import { isRecentRequest, answerRecent } from './recent-mock.mjs';
import { isLifeRequest, answerLife } from './life-mock.mjs';
export function createSearchProvider(){
  const requests=[],memoryRequests=[],greetingRequests=[],recentRequests=[],lifeRequests=[];
  const server=http.createServer(async(req,res)=>{
    if(req.method==='GET'&&req.url==='/__test/stats'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({requests:requests.map(record=>({search:record.search,model:record.payload.model,choice:record.payload.tool_choice,completed:record.completed,closed:record.closed,forbiddenParameter:'max_tool_calls'in record.payload})),total:requests.length,memory:memoryRequests.length}));return;}
    let raw='';for await(const bytes of req)raw+=bytes;const payload=JSON.parse(raw);
    // 长期记忆的整理请求另外记数，不算进 requests。
    if(isMemoryRequest(payload)){const record={payload};memoryRequests.push(record);return answerMemory(res,payload,record);}
    // 开场问候的请求也另外记数，按 greeting-mock.mjs 回固定的问候。
    if(isGreetingRequest(payload)){const record={payload};greetingRequests.push(record);return answerGreeting(res,payload,record);}
    // 最近两天要用的上一段对话的摘要（recent-mock.mjs）也另外记数。
    if(isRecentRequest(payload)){const record={payload};recentRequests.push(record);return answerRecent(res,payload,record);}
    if(isLifeRequest(payload)){const record={payload};lifeRequests.push(record);return answerLife(res,payload,record);}
    const input=[...(payload.input||[])].reverse().find(item=>item.role==='user');
    const prompt=typeof input?.content==='string'?input.content:(input?.content||[]).map(part=>part.text||'').join('');
    const search=payload.tools?.some(tool=>tool.type==='web_search');const record={payload,prompt,search,closed:false,completed:false};requests.push(record);
    const code=prompt.includes('SEARCH_AUTH')?401:prompt.includes('SEARCH_LIMIT')?429:prompt.includes('SEARCH_UNSUPPORTED')||prompt.includes('SEARCH_PARAM')?400:0;
    if(search&&code){res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:code===401?'Invalid API key mock-local-key':code===429?'rate limit':prompt.includes('SEARCH_PARAM')?'Unsupported parameter: optional_search_flag':'web_search is not supported by this model'}}));record.closed=true;return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();let sequence=0;
    const emit=(type,extra={})=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number:sequence++,...extra})}\n\n`);
    const id='response_'+requests.length,messageId='message_'+requests.length,callId='search_'+requests.length;
    const using=search&&!prompt.includes('NO_SEARCH');
    emit('response.created',{response:{id,status:'in_progress',output:[]}});
    const sources=[{type:'url',url:'https://example.com/research',title:'研究资料'},{type:'url',url:'https://example.com/research#same',title:'重复资料'},{type:'url',url:'https://other.example/report',title:'<img src=x onerror=alert(1)>'},{type:'url',url:'javascript:alert(1)',title:'不安全地址'}];
    const searchItem={id:callId,type:'web_search_call',status:'completed',action:{type:'search',queries:[prompt],sources:prompt.includes('CITATIONS_ONLY')?[]:sources}};
    if(using){emit('response.output_item.added',{output_index:0,item:{id:callId,type:'web_search_call',status:'in_progress'}});emit('response.web_search_call.in_progress',{output_index:0,item_id:callId});emit('response.web_search_call.searching',{output_index:0,item_id:callId});}
    if(prompt.includes('SEARCH_SLOW')||prompt.includes('SEARCH_TIMEOUT')){res.on('close',()=>{record.closed=true;});return;}
    if(prompt.includes('SEARCH_SOURCE_TIMEOUT')){
      emit('response.web_search_call.completed',{item_id:callId,output_index:0});
      emit('response.output_item.done',{output_index:0,item:searchItem});
      res.on('close',()=>{record.closed=true;});return;
    }
    let count=0;const text=using?'根据检索摘要，资料已更新。':'这是普通回答，没有执行检索。';
    const annotations=using&&!prompt.includes('SOURCES_ONLY')?[{type:'url_citation',url:'https://example.com/research',title:'研究资料',start_index:0,end_index:8},{type:'url_citation',url:'javascript:alert(1)',title:'伪来源',start_index:0,end_index:8}]:[];
    const timer=setInterval(()=>{
      if(count++===0){if(using){emit('response.web_search_call.completed',{item_id:callId,output_index:0});emit('response.output_item.done',{output_index:0,item:searchItem});}
        emit('response.output_item.added',{output_index:using?1:0,item:{id:messageId,type:'message',role:'assistant',status:'in_progress',content:[]}});emit('response.content_part.added',{item_id:messageId,output_index:using?1:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});emit('response.output_text.delta',{item_id:messageId,output_index:using?1:0,content_index:0,delta:text});return;}
      clearInterval(timer);if(prompt.includes('SEARCH_BROKEN'))return res.end();
      for(const annotation of annotations)emit('response.output_text.annotation.added',{item_id:messageId,output_index:using?1:0,content_index:0,annotation});
      const message={id:messageId,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations}]};
      emit('response.output_text.done',{item_id:messageId,output_index:using?1:0,content_index:0,text});emit('response.output_item.done',{item:message,output_index:using?1:0});
      emit('response.completed',{response:{id,status:'completed',output:using?[searchItem,message]:[message],usage:{input_tokens:20,output_tokens:20,total_tokens:40}}});record.completed=true;res.end();
    },80);
    res.on('close',()=>{record.closed=true;clearInterval(timer);});
  });return {server,requests,memoryRequests,greetingRequests,recentRequests,lifeRequests};
}
