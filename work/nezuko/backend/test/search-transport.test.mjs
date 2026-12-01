import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createZeoSearch } from '../search.mjs';

const endpoint='https://relay.example/v1/responses';
const base={baseUrl:'https://relay.example/v1',apiKey:'mock-local-key',maxOutputTokens:8192,searchMaxOutputTokens:600,searchConnectTimeoutMs:100,searchTimeoutMs:100,timeoutMs:800};
const event=(type,sequence_number,extra={})=>({type,sequence_number,...extra});
const frame=value=>`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const source={url:'https://example.com/report',title:'资料标题'};
const call={type:'web_search_call',id:'call_1',status:'completed',action:{queries:['query'],sources:[source]}};
const message={type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'结果与引用',annotations:[{type:'url_citation',url:source.url,title:source.title,start_index:0,end_index:2}]}]};
const completed=event('response.completed',7,{response:{status:'completed',output:[call,message]}});
function transport({events=[],interval=0,hang=false,chunkSize=Infinity,onCancel}={}){
  const encoder=new TextEncoder(),chunks=[];
  for(const value of events){const data=encoder.encode(typeof value==='string'?value:frame(value));for(let i=0;i<data.length;i+=chunkSize)chunks.push(data.slice(i,i+chunkSize));}
  let timer;
  return new ReadableStream({
    start(controller){let n=0;timer=setInterval(()=>{if(n<chunks.length)controller.enqueue(chunks[n++]);else if(!hang){clearInterval(timer);controller.close();}},interval||1);},
    cancel(){clearInterval(timer);onCancel?.();}
  });
}
function make(fetchImpl,options={}){return createZeoSearch({config:{...base,...options},enabled:true,query:'请联网核实',fetchImpl});}

test('search toggle retains the complete Pi Responses input and never adds unsupported max_tool_calls',()=>{
  const search=make(async()=>new Response(null));
  const input=[{role:'system',content:'system'},...Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',content:`constraint-${i}`})),{role:'user',content:'我的名字是什么？'}];
  const payload=search.preparePayload({model:'configured-model',input,max_tool_calls:1});
  assert.strictEqual(payload.input,input);
  assert.equal(payload.input.length,22);
  assert.equal(payload.input[1].content,'constraint-0');
  assert.equal(payload.max_output_tokens,600);
  assert(!('max_tool_calls'in payload));
  assert.deepEqual(payload.tools,[{type:'web_search'}]);
});

test('chunked final event is delivered once, saves final sources and citations, and closes a hanging upstream',async()=>{
  let cancelled=false;
  const events=[event('response.created',0,{response:{status:'in_progress'}}),event('response.web_search_call.searching',1,{item_id:'call_1'}),event('response.output_text.delta',2,{delta:'结果'}),event('response.output_text.delta',2,{delta:'结果'}),completed,event('response.output_text.delta',8,{delta:'迟到内容'})];
  const search=make(async()=>new Response(transport({events,chunkSize:64,hang:true,onCancel:()=>{cancelled=true;}}),{headers:{'Content-Type':'text/event-stream'}}),{searchTimeoutMs:1000,timeoutMs:3000});
  const response=await search.fetch(endpoint,{});
  const raw=await Promise.race([response.text(),delay(900).then(()=>{throw new Error('terminal waited for physical EOF');})]);
  assert.equal((raw.match(/"type":"response.completed"/g)||[]).length,1);
  assert.equal((raw.match(/"type":"response.output_text.delta"/g)||[]).length,1);
  assert(!raw.includes('迟到内容'));
  assert.equal(search.state.status,'completed');
  assert.equal(search.state.sources.length,1);
  assert.equal(search.state.citations.length,1);
  assert.equal(search.state.citations[0].end,2);
  await delay(10);assert(cancelled);
});

test('first-response deadline also bounds a fetch implementation that ignores abort',async()=>{
  const search=make(()=>new Promise(()=>{}),{searchConnectTimeoutMs:30,searchTimeoutMs:300,timeoutMs:300});
  await assert.rejects(search.fetch(endpoint,{}),/等待首个响应超时/);
  assert.equal(search.state.status,'failed');
});

test('idle deadline ignores heartbeats and repeated searching events',async()=>{
  const search=make(async()=>new Response(transport({events:[event('response.created',0),event('response.web_search_call.searching',1,{item_id:'call_1'}),...Array.from({length:20},(_,i)=>i%2?'\n\n':event('response.web_search_call.searching',i+2,{item_id:'call_1'}))],interval:10,hang:true})),{searchConnectTimeoutMs:100,searchTimeoutMs:45,timeoutMs:400});
  const response=await search.fetch(endpoint,{});
  await assert.rejects(response.text(),/没有有效进展/);
  assert.equal(search.state.status,'failed');
});

test('meaningful search and answer progress refreshes idle while total deadline stays finite',async()=>{
  const progress=[event('response.created',0),event('response.web_search_call.in_progress',1,{item_id:'call_1'}),event('response.web_search_call.searching',2,{item_id:'call_1'}),event('response.output_item.done',3,{item:call}),event('response.output_text.delta',4,{delta:'结果'}),completed];
  const good=make(async()=>new Response(transport({events:progress,interval:22,hang:true})),{searchConnectTimeoutMs:80,searchTimeoutMs:45,timeoutMs:500});
  const answer=await(await good.fetch(endpoint,{})).text();assert(answer.includes('response.completed'));assert.equal(good.state.status,'completed');
  const ongoing=make(async()=>new Response(transport({events:[event('response.created',0),event('response.output_item.done',1,{item:call}),...Array.from({length:50},(_,i)=>event('response.output_text.delta',i+2,{delta:String(i%10)}))],interval:15,hang:true})),{searchConnectTimeoutMs:80,searchTimeoutMs:50,timeoutMs:90});
  const response=await ongoing.fetch(endpoint,{});await assert.rejects(response.text(),/总时限/);
  assert.equal(ongoing.state.status,'answer_incomplete');assert.equal(ongoing.state.sources.length,1);
});

test('sources followed by an idle timeout remain readable and are not labeled as search failure',async()=>{
  const search=make(async()=>new Response(transport({events:[event('response.created',0),event('response.output_item.done',1,{item:call}),event('response.output_text.delta',2,{delta:'部分回答'})],interval:10,hang:true})),{searchTimeoutMs:45,timeoutMs:400});
  const response=await search.fetch(endpoint,{});await assert.rejects(response.text(),/已保留部分来源/);
  assert.equal(search.state.status,'answer_incomplete');assert.equal(search.state.sources[0].url,source.url);assert.match(search.state.error,/没有有效进展/);
});

test('response.incomplete preserves terminal text and citations, then closes the stream',async()=>{
  const search=make(async()=>new Response(transport({events:[event('response.created',0),event('response.incomplete',1,{response:{status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output:[call,message]}})],hang:true})),{searchTimeoutMs:100});
  const response=await search.fetch(endpoint,{});const raw=await Promise.race([response.text(),delay(500).then(()=>{throw new Error('incomplete terminal waited for EOF');})]);
  assert(raw.includes('response.incomplete'));
  assert.equal(search.state.status,'answer_incomplete');assert.equal(search.state.sources.length,1);assert.equal(search.state.citations.length,1);assert.match(search.state.error,/输出上限/);
});

test('a completed search without answer text does not claim the whole reply succeeded',async()=>{
  const final=event('response.completed',1,{response:{status:'completed',output:[call]}});
  const search=make(async()=>new Response(transport({events:[event('response.created',0),final],hang:true})));
  const raw=await(await search.fetch(endpoint,{})).text();
  assert(raw.includes('response.completed'));
  assert.equal(search.state.status,'answer_incomplete');
  assert.equal(search.state.sources.length,1);
  assert.match(search.state.error,/没有返回可显示的回答/);
});

test('two search runs use independent deadlines and retain separate sources',async()=>{
  const stalled=make(async()=>new Response(transport({events:[event('response.created',0)],hang:true})),{searchTimeoutMs:45,timeoutMs:300});
  const working=make(async()=>new Response(transport({events:[event('response.created',0),event('response.output_item.done',1,{item:call}),completed],interval:28,hang:true})),{searchTimeoutMs:50,timeoutMs:300});
  const [a,b]=await Promise.all([stalled.fetch(endpoint,{}),working.fetch(endpoint,{})]);
  const [bad,good]=await Promise.allSettled([a.text(),b.text()]);
  assert.equal(bad.status,'rejected');assert.equal(good.status,'fulfilled');
  assert.equal(stalled.state.status,'failed');assert.equal(working.state.status,'completed');assert.equal(stalled.state.sources.length,0);assert.equal(working.state.sources.length,1);
});
