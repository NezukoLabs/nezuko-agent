import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,rm,readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { BACKGROUND_CONTEXT as ctx,value } from '@earendil-works/pi-agent-core';
import { SqliteSessionRepo,createNodeSqliteFactory } from '@earendil-works/pi-session-backend-sqlite-node';
import { AppHistoryStore } from '../app-history.mjs';
import { createDefaultRegistry } from '../backends/index.mjs';
import { importNativeHistory } from '../migration.mjs';
import { createNezukoServer } from '../server.mjs';
import { signIn, connection } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
const testRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'tmp');await mkdir(testRoot,{recursive:true});const dir=await mkdtemp(path.join(testRoot,'official-history-'));
const dbPath=path.join(dir,'history.sqlite'),configPath=path.join(dir,'config.env'),indexPath=path.join(dir,'index.html');await writeFile(indexPath,'<!doctype html><title>history test</title>');
const mock=createMockProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\n`);
let app,url,headers;
async function start(){app=createNezukoServer({configPath,indexPath,dbPath});await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));await app.ready;url=`http://127.0.0.1:${app.address().port}`;headers=(await signIn(app)).headers;const status=await connection(url,headers);assert.equal(status.historyBackend,'application-sqlite');}
async function stop(){app.closeAllConnections();await new Promise(resolve=>app.close(resolve));await app.historyClosed;}
async function send(sessionId,message){return(await fetch(url+'/api/chat',{method:'POST',headers,body:JSON.stringify({sessionId,message})})).text();}
const get=route=>fetch(url+route,{headers}).then(response=>response.json());
await start();
test.after(async()=>{if(app.listening)await stop();mock.server.closeAllConnections();await new Promise(resolve=>mock.server.close(resolve));assert(path.resolve(dir).startsWith(testRoot+path.sep));await rm(dir,{recursive:true,force:true});});
test('official entries are committed before done, reopen and resume with previous context',async()=>{
 const id=randomUUID();assert((await send(id,'记住我的代号：樱花二号')).includes('event: done'));
 let saved=await get(`/api/sessions/${id}`);assert.equal(saved.messages.length,2);assert.equal(saved.messages[1].status,'done');assert.equal(saved.busy,false);
 assert((await get('/api/sessions')).sessions.some(item=>item.id===id));
 await stop();await start();saved=await get(`/api/sessions/${id}`);assert(saved.messages[0].content.includes('樱花二号'));
 await send(id,'还记得我的代号吗');assert(JSON.stringify(mock.requests.at(-1).payload.input).includes('樱花二号'));assert.equal((await get(`/api/sessions/${id}`)).messages.length,4);
 const db=new DatabaseSync(dbPath);const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(x=>x.name);assert(tables.includes('sessions')&&tables.includes('entries'));assert(!tables.includes('conversations')&&!tables.includes('messages'));db.close();
});
test('official failed messages remain visible and the session can continue after restart',async()=>{
 const id=randomUUID();await send(id,'FAIL_AUTH');const saved=await get(`/api/sessions/${id}`);assert.equal(saved.messages[1].status,'error');assert(saved.messages[1].note.includes('API Key'));
 await stop();await start();assert((await send(id,'正常重试')).includes('event: done'));
});
test('official cancellation persists partial output across restarts',async()=>{
 const id=randomUUID(),runId=randomUUID(),controller=new AbortController();const response=await fetch(url+'/api/chat',{method:'POST',headers,body:JSON.stringify({sessionId:id,requestId:runId,message:'SLOW'}),signal:controller.signal});const reader=response.body.getReader();let text='';while(!text.includes('event: delta'))text+=new TextDecoder().decode((await reader.read()).value);
 assert.equal((await fetch(url+'/api/cancel',{method:'POST',headers,body:JSON.stringify({sessionId:id,runId})})).status,200);controller.abort();await reader.cancel().catch(()=>{});
 await stop();await start();const saved=await get(`/api/sessions/${id}`);assert.equal(saved.busy,false);assert.equal(saved.messages[1].status,'stopped');assert.equal(saved.messages[1].content,'你好，');assert((await send(id,'取消后继续')).includes('event: done'));
});
test('official durable frames recover after process exit without another model call',async()=>{
 await stop();const id=randomUUID();await promisify(execFile)(process.execPath,[fileURLToPath(new URL('./crash-writer.mjs',import.meta.url)),dbPath,configPath,id],{windowsHide:true,timeout:15000});
 const count=mock.requests.length;await start();const saved=await get(`/api/sessions/${id}`);assert.equal(mock.requests.length,count);assert.equal(saved.messages[1].status,'interrupted');assert.equal(saved.messages[1].content,'你好，');
 assert((await send(id,'接着说')).includes('event: done'));assert(JSON.stringify(mock.requests.at(-1).payload.input).includes('SLOW'));
});
test('private history needs a login and the page token, and no API key reaches the official database',async()=>{
 assert.equal((await fetch(url+'/api/sessions')).status,401);assert.equal((await fetch(url+'/api/sessions',{headers:{Cookie:headers.Cookie}})).status,403);const list=await get('/api/sessions'),item=await get(`/api/sessions/${list.sessions[0].id}`);assert(!JSON.stringify(item).includes('mock-local-key'));assert(!JSON.stringify(item).includes('context_json'));assert.equal((await fetch(url+'/data/history.sqlite')).status,404);
 for(const suffix of ['', '-wal']){try{assert(!(await readFile(dbPath+suffix)).includes(Buffer.from('mock-local-key')));}catch(error){if(error.code!=='ENOENT')throw error;}}
});
test('reopened history uses the newly configured model while retaining old messages',async()=>{
 const id=randomUUID();await send(id,'保留这句话');await stop();const original=await readFile(configPath,'utf8');await writeFile(configPath,original.replace('API_MODEL=gpt-6-astra','API_MODEL=test-new-model'));
 await start();assert((await send(id,'用新模型继续')).includes('event: done'));assert.equal(mock.requests.at(-1).payload.model,'test-new-model');assert(JSON.stringify(mock.requests.at(-1).payload.input).includes('保留这句话'));await writeFile(configPath,original);
});
test('sidebar titles and paging use official values and names, with no custom tables',async()=>{
 const file=path.join(dir,'catalog.sqlite'),repo=new SqliteSessionRepo({directory:dir,databasePath:file,databaseFactory:createNodeSqliteFactory()});
 for(let n=0;n<47;n++){const session=await repo.create({id:randomUUID()},ctx);await session.setName(n===0?"quoted ' title; DROP TABLE entries;":`会话 ${n}`,ctx);await session.setValue(value('nezuko-ui','summary'),{updatedAt:Date.now(),model:'test-model'},ctx);await session.close(ctx);}await repo.close(ctx);
 const registry=createDefaultRegistry({nativeDbPath:file}),store=new AppHistoryStore(path.join(dir,'catalog-app.sqlite'));await importNativeHistory({store,registry});const first=store.list({limit:20}),second=store.list({limit:20,before:first.nextCursor}),third=store.list({limit:20,before:second.nextCursor});
 const rows=[...first.sessions,...second.sessions,...third.sessions];assert.equal(rows.length,47);assert.equal(new Set(rows.map(x=>x.id)).size,47);assert(rows.some(x=>x.title.includes('DROP TABLE')));assert.equal(third.nextCursor,null);store.close();await registry.close();
});
