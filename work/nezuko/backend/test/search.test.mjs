import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,writeFile,readFile,rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn, connection } from './auth-helper.mjs';
import { createSearchProvider } from './search-provider.mjs';
import { normalizeSearch,requiresSearch,safeSourceUrl } from '../search.mjs';
import { createRedactor } from '../secrets.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createZeoSearch } from '../search.mjs';
import { AppHistoryStore } from '../app-history.mjs';
import http from 'node:http';
const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'tmp');await mkdir(root,{recursive:true});
async function fixture(t){
  const dir=await mkdtemp(path.join(root,'search-')),configPath=path.join(dir,'config.env'),indexPath=path.join(dir,'index.html');await writeFile(indexPath,'<title>search test</title>');
  const mock=createSearchProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));
  // 提醒和待办关着：这里只看联网的载荷，请求里不带提醒的函数工具（两者同时在时见 tool-events.test.mjs）。
  await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=channel-configured-model\nSEARCH_TIMEOUT_SECONDS=1\nSEARCH_MAX_OUTPUT_TOKENS=600\nREQUEST_TIMEOUT_SECONDS=20\nREMINDERS=off\n`);
  const f={dir,mock,app:null};
  f.start=async()=>{f.app=createNezukoServer({configPath,indexPath});await new Promise(resolve=>f.app.listen(0,'127.0.0.1',resolve));await f.app.ready;f.url=`http://127.0.0.1:${f.app.address().port}`;f.headers=(await signIn(f.app)).headers;f.status=await connection(f.url,f.headers);};
  f.stop=async()=>{if(f.app?.listening){f.app.closeAllConnections();await new Promise(resolve=>f.app.close(resolve));await f.app.historyClosed;}};
  f.post=(url,body)=>fetch(f.url+url,{method:'POST',headers:f.headers,body:JSON.stringify(body)});
  f.view=id=>fetch(f.url+'/api/sessions/'+id,{headers:f.headers}).then(response=>response.json());
  f.run=async(message,searchEnabled=true,sessionId=randomUUID(),requestId=randomUUID())=>{const response=await f.post('/api/runs',{sessionId,requestId,message,searchEnabled});const body=await response.json();assert.equal(response.status,202,JSON.stringify(body));return {sessionId,runId:body.runId,message,searchEnabled,requestId};};
  f.wait=async(run,predicate=view=>!view.busy)=>{for(let n=0;n<200;n++){const view=await f.view(run.sessionId);if(predicate(view))return view;await delay(20);}assert.fail('Timed out waiting for search state');};
  t.after(async()=>{await f.stop();mock.server.closeAllConnections();await new Promise(resolve=>mock.server.close(resolve));assert(path.resolve(dir).startsWith(path.resolve(root)+path.sep));await rm(dir,{recursive:true,force:true});});await f.start();return f;
}
test('source contracts reject executable URLs, redact credentials and never trust arbitrary extra metadata',()=>{
  assert.equal(safeSourceUrl('javascript:alert(1)'),null);assert.equal(safeSourceUrl('https://user:pass@example.com/'),null);
  assert.equal(safeSourceUrl('https://example.com/?q=mock%2Dlocal%2Dkey',createRedactor(['mock-local-key'])),null);
  const normalized=normalizeSearch({enabled:true,sources:[{id:'a',url:'https://example.com/a#hash',title:'<script>title</script>'},{id:'b',url:'https://example.com/a',title:'duplicate'},{id:'key',url:'https://mock-local-key.example/x'}],citations:[{sourceId:'b',start:1,end:8},{sourceId:'invented',start:1,end:5}],apiKey:'mock-local-key'},createRedactor(['mock-local-key']));
  assert.equal(normalized.sources.length,1);assert.equal(normalized.citations.length,1);assert(!JSON.stringify(normalized).includes('mock-local-key'));assert(!('apiKey'in normalized));
  assert(requiresSearch('请联网核实这条消息'));assert(!requiresSearch('无需联网搜索，请直接解释'));assert(!requiresSearch('你好'));
});
test('off strictly excludes native search; on is opt-in per run and preserves configured model',async t=>{
  const f=await fixture(t),off=await f.run('请联网核实当前信息',false);const view=await f.wait(off);
  assert(!f.mock.requests[0].search);assert.equal(f.mock.requests[0].payload.tool_choice,'none');assert(!view.messages[1].search);
  const on=await f.run('请联网核实当前信息');const saved=await f.wait(on),request=f.mock.requests[1].payload;
  assert.deepEqual(request.tools,[{type:'web_search'}]);assert.equal(request.model,'channel-configured-model');assert.equal(request.tool_choice,'required');assert.equal(request.max_output_tokens,600);assert.equal(request.store,false);assert.equal(request.stream,true);assert(request.include.includes('web_search_call.action.sources'));assert(!('max_tool_calls'in request));
  assert.equal(saved.messages[1].status,'done');assert.equal(saved.messages[1].search.status,'completed');assert.equal(saved.messages[1].search.sources.length,2);assert.equal(saved.messages[1].search.citations.length,1);assert.equal(f.mock.requests.length,2);
});
test('auto mode can skip search and a required search without actual activity fails honestly',async t=>{
  const f=await fixture(t),plain=await f.run('你好 NO_SEARCH');const view=await f.wait(plain);assert.equal(view.messages[1].search.status,'not_used');assert.equal(view.messages[1].search.occurred,false);assert.equal(f.mock.requests[0].payload.tool_choice,'auto');
  const required=await f.run('请联网核实 NO_SEARCH');const failed=await f.wait(required);assert.equal(failed.messages[1].status,'error');assert.equal(failed.messages[1].search.status,'failed');assert(!failed.messages[1].search.occurred);
});
test('sources-only, citations-only and duplicates normalize without inventing citation links',async t=>{
  const f=await fixture(t);
  const a=await f.wait(await f.run('请联网查询 SOURCES_ONLY'));assert.equal(a.messages[1].search.sources.length,2);assert.equal(a.messages[1].search.citations.length,0);
  const b=await f.wait(await f.run('请联网查询 CITATIONS_ONLY'));assert.equal(b.messages[1].search.sources.length,1);assert.equal(b.messages[1].search.citations.length,1);assert.equal(b.messages[1].search.sources[0].origin,'citation');
});
test('search errors, unsupported parameters, auth, quota, broken streams and timeouts never become success',async t=>{
  const f=await fixture(t);
  for(const flag of ['SEARCH_AUTH','SEARCH_LIMIT','SEARCH_UNSUPPORTED','SEARCH_PARAM','SEARCH_BROKEN','SEARCH_TIMEOUT']){
    const view=await f.wait(await f.run('请联网核实 '+flag)),message=view.messages.at(-1);
    assert.equal(message.status,'error',flag);assert.equal(message.search.status,flag==='SEARCH_BROKEN'?'answer_incomplete':'failed',flag);assert(message.search.error);assert(!JSON.stringify(view).includes('mock-local-key'));
    if(flag==='SEARCH_UNSUPPORTED')assert.match(message.note,/不支持原生联网搜索/);
    if(flag==='SEARCH_AUTH')assert.match(message.note,/鉴权失败/);
    if(flag==='SEARCH_LIMIT')assert.match(message.note,/限额|余额/);
    if(flag==='SEARCH_PARAM')assert.match(message.note,/拒绝联网请求参数/);
  }
});
test('sources survive an answer-stage idle timeout in app.sqlite without labeling search as failed',async t=>{
  const f=await fixture(t),run=await f.run('请联网核实 SEARCH_SOURCE_TIMEOUT');
  const first=await f.wait(run),message=first.messages.at(-1);
  assert.equal(message.status,'error');
  assert.equal(message.search.status,'answer_incomplete');
  assert.equal(message.search.sources.length,2);
  assert.match(message.note,/没有有效进展|超时/);
  assert.doesNotMatch(message.note,/搜索失败/);
  assert.equal(f.mock.requests.length,1);
  await f.stop();await f.start();
  const restored=await f.view(run.sessionId);
  assert.deepEqual(restored.messages.at(-1).search,message.search);
  assert.equal(restored.messages.at(-1).status,'error');
  assert.equal(f.mock.requests.length,1);
});
test('background concurrent search, disconnect and targeted stop remain isolated and idempotent',async t=>{
  const f=await fixture(t),a=await f.run('请联网核实 SEARCH_SLOW'),b=await f.run('请联网核实 SOURCES_ONLY');
  const av=await f.wait(a,view=>view.messages.at(-1)?.search?.status==='searching');assert(av.busy);
  const controller=new AbortController(),response=await fetch(f.url+'/api/sessions/'+a.sessionId+'/events',{headers:f.headers,signal:controller.signal});await response.body.getReader().read();controller.abort();
  const bv=await f.wait(b);assert.equal(bv.messages.at(-1).search.status,'completed');assert(!f.mock.requests[0].closed);
  const replay=await f.post('/api/runs',a);assert.equal(replay.status,202);const conflict=await f.post('/api/runs',{...a,searchEnabled:false});assert.equal(conflict.status,409);assert.equal(f.mock.requests.length,2);
  await f.post('/api/cancel',{sessionId:a.sessionId,runId:a.runId});const stopped=await f.wait(a);assert.equal(stopped.messages[1].status,'stopped');assert.equal(stopped.messages[1].search.status,'stopped');assert.equal((await f.view(b.sessionId)).messages[1].search.status,'completed');
});
test('search citations survive reconciliation, server restart and later search-off turns without schema changes',async t=>{
  const f=await fixture(t),run=await f.run('请联网核实资料');const first=await f.wait(run),metadata=first.messages[1].search;
  await f.app.application.reconcile(run.sessionId);await f.stop();await f.start();const restored=await f.view(run.sessionId);assert.deepEqual(restored.messages[1].search,metadata);assert.equal(f.mock.requests.length,1);
  const second=await f.run('普通追问',false,run.sessionId);const next=await f.wait(second);assert.deepEqual(next.messages[1].search,metadata);assert(!next.messages[3].search);assert(!f.mock.requests[1].search);
  assert.equal(f.app.application.store.sql('SELECT version FROM app_schema').get().version,1);
  for(const database of ['app.sqlite','history.sqlite'])for(const suffix of ['','-wal'])try{assert(!(await readFile(path.join(f.dir,'data',database+suffix))).includes(Buffer.from('mock-local-key')));}catch(error){if(error.code!=='ENOENT')throw error;}
});

test('native search metadata repairs a failed application projection without repeating paid work',async t=>{
  const f=await fixture(t),store=f.app.application.store,original=store.saveSearch.bind(store);let rejected=false;
  store.saveSearch=(id,state)=>{if(state.status==='completed'&&!rejected){rejected=true;throw new Error('Injected application projection failure');}return original(id,state);};
  const run=await f.run('请联网核实元数据对账');let saved;
  for(let n=0;n<160;n++){saved=store.view(run.sessionId);if(!f.app.application.active.has(run.sessionId)&&saved.messages[1]?.search?.citations?.length&&['stopped','done','error'].includes(saved.messages[1].status))break;await delay(25);}
  assert(rejected);assert.equal(saved.messages.length,2);assert.equal(saved.messages[1].search.sources.length,2);assert.equal(saved.messages[1].search.citations.length,1);assert.equal(f.mock.requests.length,1);
  await f.app.application.reconcile(run.sessionId);assert.equal(store.view(run.sessionId).messages.length,2);
});

test('a pre-network search projection failure settles the accepted native run and releases its writer',async t=>{
  const f=await fixture(t),store=f.app.application.store,original=store.saveSearch.bind(store);let failed=false;
  store.saveSearch=(id,state)=>{if(!failed&&state.requests===1&&!state.occurred){failed=true;throw new Error('Cannot save initial search state');}return original(id,state);};
  const run=await f.run('请联网核实启动故障');let settled=false;
  for(let n=0;n<160;n++){const record=store.run(run.runId);if(failed&&!f.app.application.active.has(run.sessionId)&&['stopped','error','interrupted'].includes(record.status)){settled=true;break;}await delay(25);}
  assert(settled);assert.equal(f.mock.requests.length,0);const next=await f.run('普通聊天',false,run.sessionId);const view=await f.wait(next);assert.equal(view.messages.length,4);assert.equal(view.messages.at(-1).status,'done');
});

test('process interruption preserves search activity through official recovery without replaying search',async t=>{
  const f=await fixture(t);await f.stop();const id=randomUUID();
  await promisify(execFile)(process.execPath,[fileURLToPath(new URL('./search-crash-writer.mjs',import.meta.url)),path.join(f.dir,'data/history.sqlite'),path.join(f.dir,'data/app.sqlite'),path.join(f.dir,'config.env'),id],{windowsHide:true,timeout:15000});
  const count=f.mock.requests.length;await f.start();const view=await f.view(id);assert.equal(f.mock.requests.length,count);assert.equal(view.busy,false);assert.equal(view.messages[1].search.occurred,true);assert(['interrupted','stopped'].includes(view.messages[1].search.status));
});

test('public transport hook keeps normal Pi context and omits the known unsupported tool limit',async()=>{
  let calls=0;const search=createZeoSearch({config:{baseUrl:'https://relay.example/v1',maxOutputTokens:8192,searchMaxOutputTokens:600,searchContextChars:16000},enabled:true,query:'请联网核实',fetchImpl:async()=>{calls++;return new Response('not authorized',{status:401});}});
  const payload=search.preparePayload({model:'chosen-model',max_tool_calls:1,input:[{role:'system',content:'instructions'},...Array.from({length:40},(_,n)=>({role:'user',content:'private-old-'+n+'x'.repeat(2000)})),{role:'user',content:'current question'}]});
  assert(!('max_tool_calls'in payload));assert.equal(payload.input.at(-1).content,'current question');assert.equal(payload.input.length,42);assert(JSON.stringify(payload).includes('private-old-0'));assert.equal(payload.max_output_tokens,600);
  await assert.rejects(search.fetch('https://relay.example/v1/responses',{}),/鉴权/);await assert.rejects(search.fetch('https://relay.example/v1/responses',{}),/次数/);assert.equal(calls,1);
});

test('native citations in multiple text parts map to combined answer offsets and accept URL-only sources',async()=>{
  const event={type:'response.completed',response:{output:[{type:'web_search_call',id:'call',status:'completed',action:{sources:['https://example.com/one',{url:'https://example.com/two',title:'two'}]}},{type:'message',content:[{type:'output_text',text:'第一段。',annotations:[{type:'url_citation',url:'https://example.com/one',start_index:0,end_index:3}]},{type:'output_text',text:'第二段。',annotations:[{type:'url_citation',url:'https://example.com/two',start_index:0,end_index:3}]}]}]}};
  const bytes=new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n');let offset=0;
  const search=createZeoSearch({config:{baseUrl:'https://relay.example/v1'},enabled:true,query:'请联网核实',fetchImpl:async()=>new Response(new ReadableStream({pull(controller){if(offset===bytes.length){controller.close();return;}controller.enqueue(bytes.slice(offset,offset+=1));}}),{headers:{'Content-Type':'text/event-stream'}})});
  await(await search.fetch('https://relay.example/v1/responses',{})).text();assert.equal(search.state.status,'completed');assert.deepEqual(search.state.citations.map(c=>c.end),[3,7]);assert.equal(search.state.sources.length,2);
});

test('Pi and app.sqlite finish from response.completed while the mock upstream keeps HTTP open',async t=>{
  const dir=await mkdtemp(path.join(root,'search-open-terminal-'));
  const configPath=path.join(dir,'config.env'),indexPath=path.join(dir,'index.html'),sessionId=randomUUID();
  await writeFile(indexPath,'<title>terminal integration</title>');
  let upstreamClosed=false,requestCount=0,app;
  const relay=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const payload=JSON.parse(body);requestCount++;
    assert.deepEqual(payload.tools,[{type:'web_search'}]);assert.equal(payload.model,'mock-terminal-model');
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();
    const send=(type,sequence_number,extra={})=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number,...extra})}\n\n`);
    const call={id:'call_terminal',type:'web_search_call',status:'completed',action:{type:'search',queries:['local query'],sources:[{url:'https://example.org/final',title:'最终来源'}]}};
    const message={id:'message_terminal',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'已检索结果。',annotations:[{type:'url_citation',url:'https://example.org/final',title:'最终来源',start_index:0,end_index:3}]}]};
    send('response.created',0,{response:{id:'response_terminal',status:'in_progress',output:[]}});
    send('response.web_search_call.searching',1,{item_id:call.id});
    send('response.output_item.done',2,{output_index:0,item:call});
    send('response.output_item.added',3,{output_index:1,item:{id:message.id,type:'message',role:'assistant',status:'in_progress',content:[]}});
    send('response.output_text.delta',4,{output_index:1,delta:'已检索'});
    send('response.output_item.done',5,{output_index:1,item:message});
    send('response.completed',6,{response:{id:'response_terminal',status:'completed',output:[call,message],usage:{input_tokens:20,output_tokens:10,total_tokens:30}}});
    // Deliberately keep the TCP stream open; the search wrapper must settle
    // from the authoritative terminal event and release this connection.
    res.on('close',()=>{upstreamClosed=true;});
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  // 这个中转站断言每个请求都带联网工具，所以关掉长期记忆和她自己的小日子：关着时不会再发整理记忆、写小日子的请求。
  await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${relay.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=mock-terminal-model\nSEARCH_CONNECT_TIMEOUT_SECONDS=1\nSEARCH_TIMEOUT_SECONDS=1\nREQUEST_TIMEOUT_SECONDS=5\nMEMORY=off\nREMINDERS=off\nHER_LIFE=off\n`);
  const stop=async()=>{if(app?.listening){app.closeAllConnections();await new Promise(resolve=>app.close(resolve));await app.historyClosed;}};
  t.after(async()=>{await stop();relay.closeAllConnections();await new Promise(resolve=>relay.close(resolve));assert(path.resolve(dir).startsWith(path.resolve(root)+path.sep));await rm(dir,{recursive:true,force:true});});
  app=createNezukoServer({configPath,indexPath});await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));await app.ready;
  const url=`http://127.0.0.1:${app.address().port}`,headers=(await signIn(app)).headers;
  const started=await fetch(url+'/api/runs',{method:'POST',headers,body:JSON.stringify({sessionId,requestId:randomUUID(),message:'请联网核实最终资料',searchEnabled:true})});
  assert.equal(started.status,202,await started.text());
  let saved;
  for(let n=0;n<100;n++){saved=await(await fetch(url+'/api/sessions/'+sessionId,{headers})).json();if(!saved.busy)break;await delay(20);}
  assert.equal(saved.busy,false);
  assert.equal(saved.messages[1].status,'done');
  assert.equal(saved.messages[1].content,'已检索结果。');
  assert.equal(saved.messages[1].search.status,'completed');
  assert.equal(saved.messages[1].search.sources[0].url,'https://example.org/final');
  assert.equal(saved.messages[1].search.citations.length,1);
  assert.equal(requestCount,1);assert.equal(upstreamClosed,true);
  await stop();
  const persisted=new AppHistoryStore(path.join(dir,'data','app.sqlite'));
  try{const restored=persisted.view(sessionId);assert.equal(restored.messages[1].content,'已检索结果。');assert.deepEqual(restored.messages[1].search,saved.messages[1].search);}
  finally{persisted.close();}
});
