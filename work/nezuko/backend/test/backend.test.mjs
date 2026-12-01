import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, copyFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createNezukoServer } from '../server.mjs';
import { signIn, connection } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
const parent=path.dirname(fileURLToPath(import.meta.url));
const tmpRoot=path.resolve(parent,'tmp');await mkdir(tmpRoot,{recursive:true});
const dir=await mkdtemp(path.join(tmpRoot,'backend-'));
const configPath=path.join(dir,'config.env'),indexPath=path.join(dir,'index.html');
await writeFile(indexPath,'<!doctype html><title>test</title>');
const mock=createMockProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${mock.server.address().port}/v1`;
async function config(key='mock-local-key',timeout=10){await writeFile(configPath,`API_BASE_URL=${base}\nAPI_KEY=${key}\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=${timeout}\n`);}
await config();
const app=createNezukoServer({configPath,indexPath});await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
const url=`http://127.0.0.1:${app.address().port}`;
const session=await signIn(app);
const headers=session.headers,status=await connection(url,headers);
const post=(route,body,options={})=>fetch(url+route,{method:'POST',headers,body:JSON.stringify(body),...options});
const parse=text=>text.split('\n\n').filter(frame=>frame.includes('data:')).map(frame=>({event:frame.match(/event: (.*)/)?.[1],data:JSON.parse(frame.split('\n').find(line=>line.startsWith('data:')).slice(5))}));
test.after(async()=>{app.closeAllConnections();mock.server.closeAllConnections();await Promise.all([new Promise(r=>app.close(r)),new Promise(r=>mock.server.close(r))]);await app.historyClosed;const safe=path.resolve(dir);assert(safe.startsWith(tmpRoot+path.sep));await rm(safe,{recursive:true,force:true});});
test('status exposes no API key; private application files stay private',async()=>{
 assert.equal(status.ready,true);assert.equal(status.protocol,'openai-responses');assert.equal(status.model,'gpt-6-astra');assert(!JSON.stringify(status).includes('mock-local-key'));
 for(const file of ['/config.env','/server.mjs','/node_modules/package.json'])assert.equal((await fetch(url+file)).status,404);
});
test('real Pi adapter calls Responses and relays Chinese text incrementally',async()=>{
 const response=await post('/api/chat',{sessionId:randomUUID(),message:'你好'});assert.equal(response.status,200);
 const events=parse(await response.text());assert(events.filter(e=>e.event==='delta').length>=2);
 const done=events.find(e=>e.event==='done');assert.equal(done.data.text,'你好，这是本地协议测试回复。 流式输出正常。');
 const upstream=mock.requests.at(-1);assert.equal(upstream.url,'/v1/responses');assert.equal(upstream.authorization,'Bearer mock-local-key');assert.equal(upstream.payload.model,'gpt-6-astra');assert.equal(upstream.payload.stream,true);assert.equal(upstream.payload.store,false);assert(!upstream.payload.reasoning);
});
test('multi-turn context reaches the model; new sessions preserve old history',async()=>{
 const sessionId=randomUUID();await(await post('/api/chat',{sessionId,message:'我的代号是月光七号'})).text();await(await post('/api/chat',{sessionId,message:'记得我的代号吗'})).text();
 assert(JSON.stringify(mock.requests.at(-1).payload.input).includes('月光七号'));
 await post('/api/reset',{sessionId});
 const saved=await(await fetch(`${url}/api/sessions/${sessionId}`,{headers})).json();
 if(saved.messages.length!==4){const mapping=app.application.store.mapping(sessionId);const snapshot=await app.application.registry.get('pi').readSnapshot({nativeSessionId:mapping.nativeSessionId});assert.fail(JSON.stringify({messages:saved.messages.map(x=>({id:x.id,runId:x.runId,role:x.role})),runs:snapshot.runs,entries:snapshot.entries.map(x=>({sourceEntryId:x.sourceEntryId,nativeRunId:x.nativeRunId,role:x.role}))}));}
 assert.equal(saved.messages.length,4);
 await(await post('/api/chat',{sessionId:randomUUID(),message:'新的对话'})).text();assert(!JSON.stringify(mock.requests.at(-1).payload.input).includes('月光七号'));
});
test('configuration reloads without restart and missing key blocks upstream',async()=>{
 await config('');const before=mock.requests.length;const res=await post('/api/chat',{sessionId:randomUUID(),message:'test'});assert.equal(res.status,503);assert.equal(mock.requests.length,before);
 await config();assert.equal((await connection(url,headers)).ready,true);
});
test('cross-origin and missing-token calls are rejected',async()=>{
 assert.equal((await post('/api/chat',{sessionId:randomUUID(),message:'test'},{headers:{...headers,Origin:'https://unrelated.example'}})).status,403);
 assert.equal((await post('/api/chat',{sessionId:randomUUID(),message:'test'},{headers:{'Content-Type':'application/json',Cookie:session.cookie}})).status,403);
 assert.equal((await post('/api/chat',{sessionId:randomUUID(),message:'test'},{headers:{'Content-Type':'application/json'}})).status,401);
});
test('gateway authentication errors reach the UI without disclosing key',async()=>{
 const text=await(await post('/api/chat',{sessionId:randomUUID(),message:'FAIL_AUTH'})).text();const events=parse(text);assert(events.some(e=>e.event==='error'&&e.data.message.includes('API Key')));assert(!text.includes('mock-local-key'));assert(!events.some(e=>e.event==='done'));
});
test('missing Responses completion is reported as failure',async()=>{
 const events=parse(await(await post('/api/chat',{sessionId:randomUUID(),message:'BROKEN_STREAM'})).text());assert(events.some(e=>e.event==='error'));assert(!events.some(e=>e.event==='done'));
});
test('length-limited response is marked truncated',async()=>{
 const events=parse(await(await post('/api/chat',{sessionId:randomUUID(),message:'INCOMPLETE'})).text());assert(events.some(e=>e.event==='done'),JSON.stringify(events));assert.equal(events.find(e=>e.event==='done').data.truncated,true);
});
test('explicit stop aborts the provider stream and a session can continue',async()=>{
 const sessionId=randomUUID(),runId=randomUUID(),controller=new AbortController();const response=await post('/api/chat',{sessionId,requestId:runId,message:'SLOW'},{signal:controller.signal});const reader=response.body.getReader();
 let observed='';while(!observed.includes('event: delta')){const item=await reader.read();observed+=new TextDecoder().decode(item.value);}
 const slow=mock.requests.at(-1);await post('/api/cancel',{sessionId,runId});controller.abort();await reader.cancel().catch(()=>{});await new Promise(r=>setTimeout(r,120));assert(slow.closed);
 const continued=parse(await(await post('/api/chat',{sessionId,message:'取消后继续'})).text());assert(continued.some(e=>e.event==='done'));assert(JSON.stringify(mock.requests.at(-1).payload.input).includes('SLOW'));
 // A new conversation gets a new ID, while the stopped one remains readable.
 await post('/api/reset',{sessionId});const events=parse(await(await post('/api/chat',{sessionId:randomUUID(),message:'再次你好'})).text());assert(events.some(e=>e.event==='done'));assert(!JSON.stringify(mock.requests.at(-1).payload.input).includes('SLOW'));
 const saved=await(await fetch(`${url}/api/sessions/${sessionId}`,{headers})).json();assert(saved.messages.some(message=>message.status==='stopped'&&message.content==='你好，'));
});
test('a second simultaneous request cannot interleave one session',async()=>{
 const sessionId=randomUUID(),runId=randomUUID(),controller=new AbortController();const pending=await post('/api/chat',{sessionId,requestId:runId,message:'SLOW'},{signal:controller.signal});
 const second=await post('/api/chat',{sessionId,message:'不能插队'});assert.equal(second.status,409);await post('/api/cancel',{sessionId,runId});controller.abort();await pending.body.cancel().catch(()=>{});
});
test('timeout ends the reply and aborts upstream',async()=>{
 await config('mock-local-key',1);const events=parse(await(await post('/api/chat',{sessionId:randomUUID(),message:'TIMEOUT'})).text());assert(events.some(e=>e.event==='error'&&e.data.message.includes('超时')));await config();
});
test('invalid input is rejected before model calls',async()=>{
 assert.equal((await post('/api/chat',{sessionId:'bad',message:'test'})).status,400);
 assert.equal((await post('/api/chat',{sessionId:randomUUID(),message:''})).status,400);
 assert.equal((await post('/api/chat',{sessionId:randomUUID(),message:'x'.repeat(12001)})).status,400);
});
test('launcher stops the recorded service even after invalid configuration changes',async()=>{
 const fixture=path.join(dir,'launcher');await mkdir(path.join(fixture,'.runtime'),{recursive:true});
 for(const file of ['launcher.mjs','config.mjs'])await copyFile(path.join(parent,'..',file),path.join(fixture,file));
 await writeFile(path.join(fixture,'config.env'),'PORT=65001\nAPI_PROTOCOL=invalid-value\n');
 const service=createNezukoServer({configPath,indexPath,maintenanceFile:path.join(fixture,'.runtime','maintenance.json')});await new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
 await writeFile(path.join(fixture,'.runtime','instance.json'),JSON.stringify({app:'nezuko-pi-local-v1',port:service.address().port}));
 const result=await promisify(execFile)(process.execPath,[path.join(fixture,'launcher.mjs'),'stop'],{windowsHide:true});
 assert(result.stdout.includes('服务已停止'));assert.equal(service.listening,false);await service.historyClosed;
});
