import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,writeFile,readFile,rename,rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID,createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/pi-agent-core';
import { SqliteSessionRepo,createNodeSqliteFactory } from '@earendil-works/pi-session-backend-sqlite-node';
import { createPiSession } from '../pi-session.mjs';
import { readConfig } from '../config.mjs';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { migrateHistory } from '../migrate-history.mjs';
import { BackendRegistry } from '../backends/registry.mjs';
import { PiAdapter } from '../backends/pi.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { FakeBackend } from './fake-backend.mjs';

const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'tmp');await mkdir(root,{recursive:true});
async function fixture(t,{withFake=false}={}){
  const directory=await mkdtemp(path.join(root,'refactor-')),nativePath=path.join(directory,'data','history.sqlite'),appPath=path.join(directory,'data','app.sqlite'),configPath=path.join(directory,'config.env'),indexPath=path.join(directory,'index.html');
  await writeFile(indexPath,'<!doctype html><title>test</title>');const mock=createMockProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\n`);
  const f={directory,nativePath,appPath,configPath,indexPath,mock,app:null};
  f.start=async()=>{f.fake=withFake?new FakeBackend():null;const registry=new BackendRegistry([new PiAdapter(nativePath),...(f.fake?[f.fake]:[])]);f.app=createNezukoServer({configPath,indexPath,dbPath:nativePath,appDbPath:appPath,registry});await new Promise(resolve=>f.app.listen(0,'127.0.0.1',resolve));await f.app.ready;f.url=`http://127.0.0.1:${f.app.address().port}`;f.headers=(await signIn(f.app)).headers;};
  f.stop=async()=>{if(f.app?.listening){f.app.closeAllConnections();await new Promise(resolve=>f.app.close(resolve));await f.app.historyClosed;}};
  f.get=route=>fetch(f.url+route,{headers:f.headers});f.post=(route,data,options={})=>fetch(f.url+route,{method:'POST',headers:f.headers,body:JSON.stringify(data),...options});
  t.after(async()=>{await f.stop();mock.server.closeAllConnections();await new Promise(resolve=>mock.server.close(resolve));assert(path.resolve(directory).startsWith(path.resolve(root)+path.sep));await rm(directory,{recursive:true,force:true});});return f;
}
const parse=text=>text.split('\n\n').filter(frame=>frame.includes('data:')).map(frame=>({type:frame.match(/event: (.*)/)?.[1],data:JSON.parse(frame.split('\n').find(line=>line.startsWith('data:')).slice(5))}));
const hash=async file=>createHash('sha256').update(await readFile(file)).digest('hex');

test('legacy Pi public import is idempotent and leaves original native records intact',async t=>{
  const f=await fixture(t),repo=new SqliteSessionRepo({directory:path.dirname(f.nativePath),databasePath:f.nativePath,databaseFactory:createNodeSqliteFactory()}),session=await repo.create({},ctx),nativeId=session.metadata.id;
  await session.setName('旧版会话',ctx);const client=await createPiSession(await readConfig(f.configPath),session);await client.prompt('记住旧版代号：星光');await client.close();await repo.close(ctx);
  const before=await hash(f.nativePath),first=await migrateHistory({nativePath:f.nativePath,appPath:f.appPath}),second=await migrateHistory({nativePath:f.nativePath,appPath:f.appPath});assert(first.ok&&second.ok);assert.equal(first.conversationsAdded,1);assert.equal(second.conversationsAdded,0);assert.equal(second.messagesAdded,0);assert.equal(await hash(f.nativePath),before);
  await f.start();const view=await(await f.get(`/api/sessions/${nativeId}`)).json();assert.notEqual(view.conversation.id,nativeId);assert.equal(view.messages.length,2);assert.equal(f.app.application.store.mapping(view.conversation.id).nativeSessionId,nativeId);
  const result=parse(await(await f.post('/api/chat',{sessionId:view.conversation.id,message:'还记得旧版代号吗'})).text());assert(result.some(e=>e.type==='done'));assert(JSON.stringify(f.mock.requests.at(-1).payload.input).includes('星光'));
});
test('request retries retain stable IDs without duplicate model calls or messages',async t=>{
  const f=await fixture(t);await f.start();const id=randomUUID(),requestId='request_stable_12345678';const first=parse(await(await f.post('/api/chat',{sessionId:id,requestId,message:'同一条请求'})).text());const count=f.mock.requests.length;
  const second=parse(await(await f.post('/api/chat',{sessionId:id,requestId,message:'同一条请求'})).text());assert.equal(f.mock.requests.length,count);assert(second.find(e=>e.type==='done').data.replayed);assert.equal((await(await f.get(`/api/sessions/${id}`)).json()).messages.length,2);assert.equal(first.find(e=>e.type==='meta').data.runId,requestId);
});
test('native commit survives an application sync failure and repairs exactly once on restart',async t=>{
  const f=await fixture(t);await f.start();const id=randomUUID(),original=f.app.application.store.reconcile.bind(f.app.application.store);let fail=true;
  f.app.application.store.reconcile=(snapshot,options)=>{if(fail&&snapshot.entries.some(e=>e.role==='assistant'))throw new Error('Injected application transaction failure');return original(snapshot,options);};
  const response=parse(await(await f.post('/api/chat',{sessionId:id,requestId:'gap_test_request_123456',message:'原生已完成的回复'})).text());assert(!response.some(e=>e.type==='done'));
  fail=false;await f.stop();await f.start();const view=await(await f.get(`/api/sessions/${id}`)).json();assert.equal(view.messages.length,2);assert.equal(view.messages[1].status,'done');assert(view.messages[1].content.includes('本地协议测试'));
  await f.app.application.reconcile(id);assert.equal(f.app.application.store.view(id).messages.length,2);
});
test('application history remains readable when native database and model configuration are unavailable',async t=>{
  const f=await fixture(t);await f.start();const id=randomUUID();await(await f.post('/api/chat',{sessionId:id,message:'离线仍能阅读'})).text();await f.stop();
  const unavailable=f.nativePath+'.unavailable';await rename(f.nativePath,unavailable);await writeFile(f.configPath,'API_PROTOCOL=invalid\n');await f.start();
  const response=await f.get(`/api/sessions/${id}`);assert.equal(response.status,200);const view=await response.json();assert.equal(view.messages.length,2);assert.equal(view.execution.available,false);assert.equal((await(await f.get('/api/sessions')).json()).sessions.length,1);
  await f.stop();await rename(unavailable,f.nativePath);
});
test('portable cross-backend branch keeps source immutable and excludes native execution state',async t=>{
  const f=await fixture(t,{withFake:true});await f.start();const source=randomUUID();await(await f.post('/api/chat',{sessionId:source,message:'分支前的上下文'})).text();const original=await(await f.get(`/api/sessions/${source}`)).json();
  const response=await f.post('/api/branch',{sessionId:source,backendId:'test-python',throughMessageId:original.messages.at(-1).id});assert.equal(response.status,200);const branch=await response.json();assert.notEqual(branch.conversation.id,source);assert.equal(branch.conversation.sourceConversationId,source);assert.equal(branch.conversation.backendId,'test-python');assert.equal(branch.messages.length,2);
  const mapping=f.app.application.store.mapping(branch.conversation.id),seeds=f.fake.sessions.get(mapping.nativeSessionId).entries;assert(seeds.every(e=>['user','assistant'].includes(e.role)));assert(!JSON.stringify(seeds).includes('systemPrompt'));assert(!JSON.stringify(seeds).includes('checkpoint'));assert(!JSON.stringify(seeds).includes('toolCall'));
  assert(parse(await(await f.post('/api/chat',{sessionId:branch.conversation.id,backendId:'test-python',message:'从测试适配器继续'})).text()).some(e=>e.type==='done'));assert.equal(f.fake.runCalls,1);assert.equal((await(await f.get(`/api/sessions/${source}`)).json()).messages.length,original.messages.length);
  await f.app.application.reconcile(branch.conversation.id);assert.equal(f.app.application.store.view(branch.conversation.id).messages.length,4);
});
test('running conversation must settle before branching and production registry exposes only Pi',async t=>{
  const f=await fixture(t);await f.start();const backends=await(await f.get('/api/backends')).json();assert.deepEqual(backends.backends.map(b=>b.id),['pi']);
  const id=randomUUID(),runId=randomUUID(),controller=new AbortController();const stream=await f.post('/api/chat',{sessionId:id,requestId:runId,message:'SLOW'},{signal:controller.signal});assert.equal((await f.post('/api/branch',{sessionId:id,backendId:'pi'})).status,409);controller.abort();await stream.body.cancel().catch(()=>{});await f.post('/api/cancel',{sessionId:id,runId});assert.equal((await f.post('/api/branch',{sessionId:id,backendId:'pi'})).status,200);
});
test('process crash restores app partials and reconciles native checkpoints without API replay',async t=>{
  const f=await fixture(t),id=randomUUID();await promisify(execFile)(process.execPath,[fileURLToPath(new URL('./application-crash-writer.mjs',import.meta.url)),f.nativePath,f.appPath,f.configPath,id],{windowsHide:true,timeout:15000});
  const before=f.mock.requests.length;await f.start();const view=await(await f.get(`/api/sessions/${id}`)).json();assert.equal(f.mock.requests.length,before);assert.equal(view.messages.length,2);assert(view.messages[1].content.includes('你好'));assert(['stopped','interrupted'].includes(view.messages[1].status));assert.equal(view.busy,false);
});

test('split credentials are redacted from deltas, both databases, history and metadata',async t=>{
  const f=await fixture(t);await f.start();const id=randomUUID();
  const events=await(await f.post('/api/chat',{sessionId:id,message:'EXPOSE_KEY mock-local-key'})).text();assert(!events.includes('mock-local-key'));assert(events.includes('event: done'));
  const view=await(await f.get(`/api/sessions/${id}`)).json(),list=await(await f.get('/api/sessions')).json();assert(!JSON.stringify({view,list}).includes('mock-local-key'));assert(!view.messages[1].content.includes('mock-local-key'));
  assert(!JSON.stringify(f.mock.requests.at(-1).payload.input).includes('mock-local-key'));
  for(const file of [f.appPath,f.nativePath])for(const suffix of ['','-wal'])try{assert(!(await readFile(file+suffix)).includes(Buffer.from('mock-local-key')));}catch(error){if(error.code!=='ENOENT')throw error;}
});

test('cancelling while Pi accepts never drives the accepted operation',async t=>{
  const f=await fixture(t),repo=new SqliteSessionRepo({directory:path.dirname(f.nativePath),databasePath:f.nativePath,databaseFactory:createNodeSqliteFactory()}),session=await repo.create({},ctx);
  const client=await createPiSession(await readConfig(f.configPath),session),controller=new AbortController(),accept=client.lane.accept.bind(client.lane);
  client.lane.accept=async(...args)=>{controller.abort();await new Promise(resolve=>setTimeout(resolve,25));return accept(...args);};
  try{await assert.rejects(client.prompt('取消发生在接收时',{runId:randomUUID(),signal:controller.signal}),error=>error.name==='AbortError');assert.equal(f.mock.requests.length,0);assert.equal((await client.lane.inspectExecution(ctx)).current,null);}
  finally{await client.close();await repo.close(ctx);}
});

test('application cancel routes through an RPC-style adapter cancellation method',async t=>{
  const f=await fixture(t,{withFake:true});await f.start();let rejectRun,cancelCalls=0;
  f.fake.run=async({runId,onEvent})=>{onEvent({type:'started',nativeRunId:runId});onEvent({type:'text_delta',text:'rpc partial'});return new Promise((_resolve,reject)=>{rejectRun=reject;});};
  f.fake.cancel=async()=>{cancelCalls++;rejectRun?.(new DOMException('Cancelled','AbortError'));};
  const id=randomUUID(),runId=randomUUID(),response=await f.post('/api/chat',{sessionId:id,requestId:runId,backendId:'test-python',message:'等待远程取消'}),reader=response.body.getReader();let text='';while(!text.includes('event: delta'))text+=new TextDecoder().decode((await reader.read()).value);
  assert.equal((await f.post('/api/cancel',{sessionId:id,runId})).status,200);await reader.cancel();assert.equal(cancelCalls,1);const view=await(await f.get(`/api/sessions/${id}`)).json();assert.equal(view.busy,false);assert.equal(view.messages[1].status,'stopped');assert.equal(view.messages[1].content,'rpc partial');
});

test('checkpoint read failure disables execution without losing application history',async t=>{
  const f=await fixture(t);await f.start();const id=randomUUID();await(await f.post('/api/chat',{sessionId:id,message:'检查点不可用'})).text();const adapter=f.app.application.registry.get('pi'),original=adapter.nativeSnapshot.bind(adapter);
  adapter.nativeSnapshot=async()=>{throw new Error('Unavailable checkpoint');};await assert.rejects(f.app.application.reconcile(id));let view=await(await f.get(`/api/sessions/${id}`)).json();assert.equal(view.messages.length,2);assert.equal(view.execution.available,false);
  adapter.nativeSnapshot=original;await f.app.application.reconcile(id);view=await(await f.get(`/api/sessions/${id}`)).json();assert.equal(view.execution.available,true);
});
