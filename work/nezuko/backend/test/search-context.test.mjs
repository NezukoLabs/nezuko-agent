import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createSearchProvider } from './search-provider.mjs';

const tmpRoot=path.join(path.dirname(fileURLToPath(import.meta.url)),'tmp');
await mkdir(tmpRoot,{recursive:true});

async function fixture(t){
  const dir=await mkdtemp(path.join(tmpRoot,'search-context-'));
  const configPath=path.join(dir,'config.env'),indexPath=path.join(dir,'index.html');
  const provider=createSearchProvider();
  await new Promise(resolve=>provider.server.listen(0,'127.0.0.1',resolve));
  await writeFile(indexPath,'<!doctype html><title>context fixture</title>');
  await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${provider.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=fixture-model\nSEARCH_TIMEOUT_SECONDS=5\nREQUEST_TIMEOUT_SECONDS=20\n`);
  const f={dir,provider,app:null};
  f.start=async()=>{
    f.app=createNezukoServer({configPath,indexPath});
    await new Promise(resolve=>f.app.listen(0,'127.0.0.1',resolve));
    await f.app.ready;
    f.url=`http://127.0.0.1:${f.app.address().port}`;
    const session=await signIn(f.app);
    f.headers=session.headers;
  };
  f.stop=async()=>{
    if(!f.app?.listening)return;
    f.app.closeAllConnections();
    await new Promise(resolve=>f.app.close(resolve));
    await f.app.historyClosed;
  };
  f.view=id=>fetch(`${f.url}/api/sessions/${id}`,{headers:f.headers}).then(response=>response.json());
  f.send=async(sessionId,message,searchEnabled=false)=>{
    const requestId=randomUUID();
    const response=await fetch(f.url+'/api/runs',{method:'POST',headers:f.headers,body:JSON.stringify({sessionId,requestId,message,searchEnabled})});
    const admitted=await response.json();
    assert.equal(response.status,202,JSON.stringify(admitted));
    return {sessionId,runId:admitted.runId,requestId,message,searchEnabled};
  };
  f.wait=async run=>{
    for(let i=0;i<200;i++){
      const view=await f.view(run.sessionId);
      const assistant=view.messages?.findLast(message=>message.runId===run.runId&&message.role==='assistant');
      if(assistant&&['done','truncated','error','stopped'].includes(assistant.status)&&!view.busy)return {view,assistant};
      await delay(25);
    }
    assert.fail(`Run ${run.runId} did not settle`);
  };
  f.turn=async(sessionId,message,searchEnabled=false)=>{
    const run=await f.send(sessionId,message,searchEnabled);
    const settled=await f.wait(run);
    assert.equal(settled.assistant.status,'done',JSON.stringify({message,assistant:settled.assistant}));
    return {...run,...settled};
  };
  f.request=message=>{
    const rows=provider.requests.filter(record=>record.prompt===message);
    assert.equal(rows.length,1,`Expected exactly one model request for ${message}; got ${rows.length}`);
    return rows[0];
  };
  t.after(async()=>{
    await f.stop();
    provider.server.closeAllConnections();
    await new Promise(resolve=>provider.server.close(resolve));
    assert(path.resolve(dir).startsWith(path.resolve(tmpRoot)+path.sep));
    await rm(dir,{recursive:true,force:true});
  });
  await f.start();
  return f;
}

function actualInput(record){
  assert(Array.isArray(record.payload.input),'Pi Responses request must contain an input array');
  return JSON.stringify(record.payload.input);
}

function assertContainsInOrder(record,...tokens){
  const input=actualInput(record);let previous=-1;
  for(const token of tokens){const index=input.indexOf(token);assert(index>=0,`Actual Responses input omitted ${token}`);assert(index>previous,`Actual Responses input reordered ${token}`);previous=index;}
}

test('Pi sends the prior name to Responses with search off and with search on',async t=>{
  const f=await fixture(t);
  for(const enabled of [false,true]){
    const id=randomUUID();
    await f.turn(id,'我叫小林',false);
    await f.turn(id,'我叫什么名字？',enabled);
    const request=f.provider.requests.at(-1);
    assert.equal(request.prompt,'我叫什么名字？');
    // The provider never answers this question from memory. Inspect the exact
    // payload that Pi and the transport hook actually sent over HTTP.
    assertContainsInOrder(request,'我叫小林','我叫什么名字？');
    assert.equal(request.search,enabled);
  }
});

test('search-on without a web_search call retains ordinary multi-turn context',async t=>{
  const f=await fixture(t),id=randomUUID();
  await f.turn(id,'我的姓名是小林',false);
  await f.turn(id,'回答请使用简体中文',false);
  const run=await f.turn(id,'姓名是什么？ NO_SEARCH',true);
  const request=f.request('姓名是什么？ NO_SEARCH');
  assertContainsInOrder(request,'我的姓名是小林','回答请使用简体中文','姓名是什么？ NO_SEARCH');
  assert.equal(request.payload.tool_choice,'auto');
  assert.equal(run.assistant.search.status,'not_used');
  assert.equal(run.assistant.search.occurred,false);
});

test('search mode cannot erase earlier constraints and task facts on a later turn without reference keywords',async t=>{
  const f=await fixture(t),id=randomUUID();
  const turns=['项目代号蓝鲸七七','预算上限三万元','发布日期定在十月八日','输出格式采用表格','列出执行安排 NO_SEARCH'];
  for(let i=0;i<turns.length-1;i++)await f.turn(id,turns[i],false);
  await f.turn(id,turns.at(-1),true);
  assertContainsInOrder(f.request(turns.at(-1)),...turns);
  const view=await f.view(id);assert.equal(view.messages.length,turns.length*2);
});

test('concurrent sessions keep model input, web setting and sources separate',async t=>{
  const f=await fixture(t),a=randomUUID(),b=randomUUID();
  await Promise.all([f.turn(a,'A 的口令是青松九号',false),f.turn(b,'B 的口令是赤月四号',false)]);
  const [aTurn,bTurn]=await Promise.all([
    f.turn(a,'列出 A 的口令 NO_SEARCH',true),
    f.turn(b,'请联网核实 B 的口令',true),
  ]);
  const aInput=actualInput(f.request('列出 A 的口令 NO_SEARCH'));
  const bInput=actualInput(f.request('请联网核实 B 的口令'));
  assert(aInput.includes('青松九号'));assert(!aInput.includes('赤月四号'));
  assert(bInput.includes('赤月四号'));assert(!bInput.includes('青松九号'));
  assert.equal(aTurn.assistant.search.status,'not_used');
  assert.equal(aTurn.assistant.search.sources.length,0);
  assert.equal(bTurn.assistant.search.status,'completed');
  assert.equal(bTurn.assistant.search.sources.length,2);
  assert.equal(f.provider.requests.length,4);
});

test('restarting Node restores Pi context and app history before the next search-enabled request',async t=>{
  const f=await fixture(t),id=randomUUID();
  await f.turn(id,'我的名字是小林',false);
  await f.turn(id,'固定要求是使用三句话作答',true);
  const before=await f.view(id),ids=before.messages.map(message=>message.id);
  const mapping=f.app.application.store.mapping(id);
  const native=await f.app.application.registry.get('pi').readSnapshot({nativeSessionId:mapping.nativeSessionId});
  assert.equal(native.entries.filter(entry=>entry.role==='user').length,2);
  await f.stop();await f.start();
  const restored=await f.view(id);
  assert.deepEqual(restored.messages.map(message=>message.id),ids);
  await f.turn(id,'姓名和格式是什么？ NO_SEARCH',true);
  assertContainsInOrder(f.request('姓名和格式是什么？ NO_SEARCH'),'我的名字是小林','固定要求是使用三句话作答','姓名和格式是什么？ NO_SEARCH');
  assert.equal((await f.view(id)).messages.length,6);
  assert.equal(f.provider.requests.length,3);
});
