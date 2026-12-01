import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/pi-agent-core';
import { PiAdapter } from '../backends/pi.mjs';
import { createMockProvider } from './mock-provider.mjs';

const tmpRoot=path.join(path.dirname(fileURLToPath(import.meta.url)),'tmp');await mkdir(tmpRoot,{recursive:true});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate){for(let n=0;n<200;n++){if(predicate())return;await delay(10);}assert.fail('Expected Pi watch state did not arrive');}
async function fixture(t){
  const directory=await mkdtemp(path.join(tmpRoot,'watch-')),mock=createMockProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));
  const adapter=new PiAdapter(path.join(directory,'history.sqlite')),nativeSessionId=randomUUID();
  const config={apiKey:'mock-local-key',model:'gpt-6-astra',baseUrl:`http://127.0.0.1:${mock.server.address().port}/v1`,maxOutputTokens:8192,timeoutMs:5000,fingerprint:'synthetic-watch-config'};
  await adapter.createSession({nativeSessionId,title:'隔离的 Pi watch 测试'});
  t.after(async()=>{const slot=await adapter.slot(nativeSessionId);const current=slot.client&&(await slot.client.lane.inspectExecution(ctx)).current;if(current)await slot.client.lane.abort(ctx);await adapter.close();mock.server.closeAllConnections();await new Promise(resolve=>mock.server.close(resolve));assert(path.resolve(directory).startsWith(path.resolve(tmpRoot)+path.sep));await rm(directory,{recursive:true,force:true});});
  return {adapter,nativeSessionId,config,mock};
}

test('official watch snapshot and reducer bridge initial capture, resnapshot and later frames without duplicates',async t=>{
  const f=await fixture(t),seen=[],runId=randomUUID();
  const watch=await f.adapter.watchSession({...f,onSnapshot:snapshot=>seen.push(snapshot)});
  assert.equal(watch.snapshot.operationStatus,'idle');assert.equal(watch.snapshot.messages.length,0);
  const task=f.adapter.run({...f,runId,message:'测试快照边界'});
  await until(()=>seen.some(snapshot=>snapshot.nativeRunId===runId&&snapshot.streamingText));
  const snapshot=await watch.resnapshot();assert.equal(snapshot.nativeRunId,runId);assert(snapshot.streamingText.startsWith('你好，'));
  const result=await task;await until(()=>watch.snapshot.operationStatus==='done');
  assert.equal(watch.snapshot.streamingText,result.text);assert.equal(watch.snapshot.messages.length,2);
  assert.equal(new Set(watch.snapshot.messages.map(message=>message.sourceEntryId)).size,2);
  assert.equal(watch.snapshot.messages[1].content,result.text);assert.equal(f.mock.requests.length,1);
  let prefix='';for(const snapshot of seen.filter(item=>item.nativeRunId===runId)){assert(snapshot.streamingText.startsWith(prefix),'message_end must not erase the already displayed reply');prefix=snapshot.streamingText;}
  assert.deepEqual(Object.keys(watch.snapshot).sort(),['backendId','nativeSessionId','nativeRunId','isRunning','operationStatus','streamingText','startedAt','endedAt','error','messages'].sort());
  assert(!JSON.stringify(seen).includes('mock-local-key'));assert(!JSON.stringify(seen).includes('systemPrompt'));assert(!JSON.stringify(seen).includes('checkpoint'));
  watch.unsubscribe();assert.equal((await f.adapter.slot(f.nativeSessionId)).watches.size,0);
});

test('unsubscribing and rewatching a running lane keeps its one model stream alive',async t=>{
  const f=await fixture(t),runId=randomUUID();let updates=0;
  const watch=await f.adapter.watchSession({...f,onSnapshot:()=>updates++});
  const task=f.adapter.run({...f,runId,message:'SLOW watch detach'});const rejected=assert.rejects(task,error=>error.name==='AbortError');
  await until(()=>watch.snapshot.streamingText==='你好，');watch.unsubscribe();const priorUpdates=updates;
  await delay(60);assert.equal(updates,priorUpdates);assert.equal(f.mock.requests.length,1);assert.equal(f.mock.requests[0].closed,false);
  const second=await f.adapter.watchSession({...f});assert.equal(second.snapshot.nativeRunId,runId);assert.equal(second.snapshot.streamingText,'你好，');assert.equal(f.mock.requests.length,1);
  const canceled=await f.adapter.cancel({...f,runId});assert.equal(canceled.ok,true);await rejected;
  await until(()=>second.snapshot.operationStatus==='stopped');assert.equal(second.snapshot.streamingText,'你好，');await until(()=>f.mock.requests[0].closed);
  second.unsubscribe();assert.equal((await f.adapter.slot(f.nativeSessionId)).watches.size,0);
});

test('a delayed stop for a settled operation cannot cancel the next operation',async t=>{
  const f=await fixture(t),oldRunId=randomUUID(),runId=randomUUID();
  await f.adapter.run({...f,runId:oldRunId,message:'先完成一次'});
  const watch=await f.adapter.watchSession({...f});const task=f.adapter.run({...f,runId,message:'SLOW second run'});const rejected=assert.rejects(task,error=>error.name==='AbortError');
  await until(()=>watch.snapshot.nativeRunId===runId&&watch.snapshot.streamingText==='你好，');
  const stale=await f.adapter.cancel({...f,runId:oldRunId});assert.equal(stale.ok,false);assert.equal(stale.error._tag,'OperationMismatch');
  await delay(50);assert.equal(f.mock.requests[1].closed,false);assert.equal((await(await f.adapter.slot(f.nativeSessionId)).client.lane.inspectExecution(ctx)).current.id,runId);
  await f.adapter.cancel({...f,runId});await rejected;watch.unsubscribe();
});

test('cancellation during admission settles through targeted abort without a model request',async t=>{
  const f=await fixture(t);await f.adapter.openSession(f);const {client}=await f.adapter.slot(f.nativeSessionId),controller=new AbortController(),runId=randomUUID();
  const accept=client.lane.accept.bind(client.lane);client.lane.accept=async(...args)=>{controller.abort();await delay(20);return accept(...args);};
  await assert.rejects(f.adapter.run({...f,runId,message:'接收时停止',signal:controller.signal}),error=>error.name==='AbortError');
  assert.equal(f.mock.requests.length,0);assert.equal((await client.lane.inspectExecution(ctx)).current,null);assert.equal((await client.lane.getResult(runId,ctx)).status,'aborted');
});
