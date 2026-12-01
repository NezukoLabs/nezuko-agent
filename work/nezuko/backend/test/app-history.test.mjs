import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppHistoryStore } from '../app-history.mjs';

function fixture(t, options) {
  const directory = mkdtempSync(path.join(tmpdir(),'nezuko-app-store-'));
  const file = path.join(directory,'app.sqlite');
  let store = new AppHistoryStore(file,options);
  t.after(() => { try { store.close(); } catch {} rmSync(directory,{recursive:true,force:true}); });
  return { file, get store() { return store; }, reopen() { store.close(); store = new AppHistoryStore(file,options); return store; } };
}
function snapshot(overrides = {}) {
  return {backendId:'pi',backendVersion:'0.86.1',nativeSessionId:'native-one',title:'历史会话',createdAt:100,updatedAt:200,model:'test-model',checkpointRef:'entry-a',watermark:{entryId:'entry-a',sequence:2},entries:[
    {sourceEntryId:'entry-u',sourceSeq:1,nativeRunId:'native-run',role:'user',content:[{type:'text',text:'记住樱花'}],status:'done',createdAt:100,model:'test-model'},
    {sourceEntryId:'entry-a',sourceSeq:2,nativeRunId:'native-run',role:'assistant',content:[{type:'text',text:'好的'}],status:'done',createdAt:200,model:'test-model'},
  ],runs:[{nativeRunId:'native-run',status:'done',startedAt:100,endedAt:200,userSourceEntryIds:['entry-u'],assistantSourceEntryId:'entry-a'}],...overrides};
}
test('idempotent native import retains separate identities, source uniqueness and durable mappings',t=>{
  const f = fixture(t), first = f.store.reconcile(snapshot()), second = f.store.reconcile(snapshot());
  assert.equal(first.imported,2); assert.equal(second.imported,0); assert.equal(first.conversationId,second.conversationId);
  assert.notEqual(first.conversationId,'native-one'); assert.equal(f.store.view(first.conversationId).messages.length,2);
  assert.equal(f.store.mapping(first.conversationId).nativeSessionId,'native-one');
  assert.deepEqual(f.store.mapping(first.conversationId).watermark,{entryId:'entry-a',sequence:2});
  assert.equal(f.store.sql('SELECT COUNT(*) AS n FROM conversation_versions').get().n,2);
  assert.equal(f.reopen().view(first.conversationId).messages[1].content,'好的');
});
test('native commit replay binds stable app placeholders and repeated replay cannot duplicate messages',t=>{
  const {store} = fixture(t), {conversation} = store.createConversation({nativeSessionId:'native-one'});
  const started = store.beginRun({conversationId:conversation.id,runId:'app-run',text:'记住樱花',model:'test-model'});
  store.checkpointRun('app-run',{text:'好'});
  const normalized = snapshot(); normalized.entries.forEach(entry=>entry.nativeRunId='app-run'); normalized.runs[0].nativeRunId='app-run';
  store.reconcile(normalized); store.reconcile(normalized);
  const view = store.view(conversation.id);
  assert.equal(view.messages.length,2); assert.equal(view.messages[0].id,started.userMessage.id); assert.equal(view.messages[1].id,started.assistantMessage.id);
  assert.equal(view.messages[1].content,'好的'); assert.equal(store.run('app-run').status,'done'); assert.equal(view.busy,false);
});
test('writer lock is enforced across connections and idempotency never reuses a different request',t=>{
  const f = fixture(t), {conversation} = f.store.createConversation({});
  const run = f.store.beginRun({conversationId:conversation.id,runId:'one',clientRequestId:'request-one',text:'第一条'});
  assert.equal(f.store.beginRun({conversationId:conversation.id,runId:'one',text:'第一条'}).reused,true);
  assert.equal(f.store.beginRun({conversationId:conversation.id,runId:'different',clientRequestId:'request-one',text:'第一条'}).run.id,run.run.id);
  assert.throws(()=>f.store.beginRun({conversationId:conversation.id,runId:'one',text:'另一条'}),{code:'CONFLICT'});
  const other = new AppHistoryStore(f.file);
  try { assert.throws(()=>other.beginRun({conversationId:conversation.id,runId:'two',text:'第二条'}),{code:'CONFLICT'}); }
  finally { other.close(); }
  f.store.finishRun('one',{text:'回复',status:'stopped'});
  assert.equal(f.store.beginRun({conversationId:conversation.id,runId:'two',text:'第二条'}).reused,false);
});
test('restart recovers partial text without backend access and old history survives new conversations',t=>{
  const f = fixture(t), {conversation} = f.store.createConversation({});
  f.store.beginRun({conversationId:conversation.id,runId:'crashed',text:'继续'});
  f.store.checkpointRun('crashed',{text:'已经收到的部分'});
  const store = f.reopen(); assert.equal(store.recoverInterruptedRuns(),1); assert.equal(store.recoverInterruptedRuns(),0);
  assert.equal(store.view(conversation.id).messages[1].content,'已经收到的部分'); assert.equal(store.view(conversation.id).messages[1].status,'interrupted');
  store.createConversation({}); assert.equal(store.view(conversation.id).messages.length,2);
  assert.equal(store.beginRun({conversationId:conversation.id,runId:'continued',text:'请接着说'}).reused,false);
});
test('snapshot-stable SQL keyset pagination neither loses nor duplicates changed conversations',t=>{
  const {store} = fixture(t); const ids = [];
  for(let n=0;n<47;n++) ids.push(store.createConversation({title:`会话${n}`,createdAt:n+1,updatedAt:n+1}).conversation.id);
  const first=store.list({limit:20});
  // A not-yet-returned row moves ahead of page one, while a new row is created.
  store.beginRun({conversationId:ids[0],runId:'move',text:'更新'}); store.finishRun('move',{text:'新回复'}); store.createConversation({title:'新插入'});
  const second=store.list({limit:20,before:first.nextCursor}),third=store.list({limit:20,before:second.nextCursor});
  const rows=[...first.sessions,...second.sessions,...third.sessions]; assert.equal(rows.length,47); assert.equal(new Set(rows.map(row=>row.id)).size,47);
  assert.deepEqual(new Set(rows.map(row=>row.id)),new Set(ids)); assert.equal(third.nextCursor,null);
});
test('portable branches exclude executable/private content, preserve source and bind target seeds once',t=>{
  const {store} = fixture(t), imported = store.reconcile(snapshot({entries:[
    ...snapshot().entries,
    {sourceEntryId:'system',role:'system',content:[{type:'text',text:'private system'}]},
    {sourceEntryId:'tool',role:'tool',content:[{type:'text',text:'private tool state'}]},
    {sourceEntryId:'later',role:'assistant',nativeRunId:'later',status:'interrupted',content:[{type:'text',text:'unfinished'}],createdAt:201},
  ]}));
  const original = store.view(imported.conversationId);
  const branch = store.branchConversation({sourceConversationId:imported.conversationId,backendId:'test-python',nativeSessionId:'python-native'});
  assert.notEqual(branch.conversation.id,original.conversation.id); assert.equal(branch.messages.length,2);
  assert.equal(branch.conversation.sourceConversationId,original.conversation.id); assert.equal(branch.conversation.branchMessageId,original.messages.at(-1).id);
  assert.equal(store.mapping(branch.conversation.id).watermark,null); assert.equal(store.mapping(branch.conversation.id).checkpointRef,null);
  assert.equal(JSON.stringify(branch.messages).includes('private'),false); assert.equal(JSON.stringify(branch.messages).includes('unfinished'),false);
  assert.deepEqual(store.view(imported.conversationId),original);
  const pairs=branch.messages.map((message,n)=>({messageId:message.id,sourceEntryId:`seed-${n}`,sourceSeq:n}));
  store.bindSourceEntries(branch.conversation.id,pairs); store.bindSourceEntries(branch.conversation.id,pairs);
  const targetSnapshot=snapshot({backendId:'test-python',nativeSessionId:'python-native',entries:branch.messages.map((message,n)=>({sourceEntryId:`seed-${n}`,nativeRunId:'seed-run',role:message.role,content:message.structuredContent,status:'done',createdAt:message.createdAt})),runs:[]});
  store.reconcile(targetSnapshot); assert.equal(store.view(branch.conversation.id).messages.length,2);
});
test('branch is blocked while running; completed boundary excludes later messages and untrusted state',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({});
  const first=store.beginRun({conversationId:conversation.id,runId:'r1',content:[{type:'text',text:'hello'},{type:'system',text:'bad'},{type:'toolCall',name:'bad'},{type:'attachment',url:'https://example.test/file?api_key=secret',name:'file',mimeType:'image/png'}]});
  assert.throws(()=>store.branchConversation({sourceConversationId:conversation.id,backendId:'test-python'}),{code:'CONFLICT'});
  store.finishRun('r1',{text:'done'}); store.beginRun({conversationId:conversation.id,runId:'r2',text:'later'});store.finishRun('r2',{text:'later answer'});
  const branch=store.branchConversation({sourceConversationId:conversation.id,throughMessageId:first.userMessage.id,backendId:'test-python',capabilities:{text:true,summary:true,attachments:['image/*']}});
  assert.equal(branch.messages.length,1); assert.deepEqual(branch.messages[0].structuredContent,[{type:'text',text:'hello'},{type:'attachment',ref:'https://example.test/file',name:'file',mimeType:'image/png'}]);
});
test('redactor protects transcript, catalog, errors, references and SQLite pages',t=>{
  const key='test-very-secret-api-key',f=fixture(t,{redact:value=>value.replaceAll(key,'[redacted]')});
  const {conversation}=f.store.createConversation({title:key}); f.store.beginRun({conversationId:conversation.id,runId:'secret-test',text:`message ${key}`,model:key});
  f.store.finishRun('secret-test',{text:key,error:key,note:key,status:'error'}); f.store.markMappingSyncError(f.store.mapping(conversation.id).id,key);
  assert.equal(JSON.stringify(f.store.view(conversation.id)).includes(key),false); assert.equal(JSON.stringify(f.store.list()).includes(key),false);
  for(const suffix of ['', '-wal']) if(existsSync(f.file+suffix)) assert.equal(readFileSync(f.file+suffix).includes(Buffer.from(key)),false);
});
test('stale stream checkpoint cannot overwrite terminal reply and native unavailability leaves app readable',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'});store.reconcile(snapshot());
  store.checkpointRun('native-run',{text:'stale'}); const stale=snapshot({runs:[]});stale.entries[1].status='streaming';stale.entries[1].content=[{type:'text',text:'stale'}];store.reconcile(stale);
  store.markMappingSyncError(store.mapping(conversation.id).id,'native unavailable');
  assert.equal(store.view(conversation.id).messages[1].content,'好的'); assert.equal(store.view(conversation.id).messages[1].status,'done');
  assert.equal(store.mappings({needsSync:true}).length,1);
});
test('failed reconciliation rolls back import rows and watermark, ready for replay',t=>{
  const {store}=fixture(t),broken=snapshot();broken.entries.push({sourceEntryId:'\u0000',role:'assistant',text:'bad'});
  assert.throws(()=>store.reconcile(broken)); assert.equal(store.list().sessions.length,0); assert.equal(store.mappings().length,0);
  const repaired=store.reconcile(snapshot()); assert.equal(repaired.imported,2); assert.equal(store.mappings().length,1);
});
test('different native run IDs bind to app placeholders and active-run/native-session lookup stays isolated',t=>{
  const {store}=fixture(t),{conversation,mapping}=store.createConversation({nativeSessionId:'native-one'});
  const begun=store.beginRun({conversationId:conversation.id,runId:'app-different',text:'记住樱花'});
  assert.equal(store.findNative('pi','native-one').id,mapping.id); assert.equal(store.findNative('pi','missing'),null);
  assert.deepEqual(store.activeRuns().map(run=>run.id),['app-different']);
  assert.equal(store.bindNativeRun('app-different','native-run').nativeRunId,'native-run');
  assert.equal(store.bindNativeRun('app-different','native-run').id,'app-different');
  assert.throws(()=>store.bindNativeRun('app-different','some-other-native'),{code:'CONFLICT'});
  store.reconcile(snapshot());
  assert.equal(store.activeRuns().length,0); assert.equal(store.runsForConversation(conversation.id).length,1);
  assert.equal(store.view(conversation.id).messages[1].id,begun.assistantMessage.id);
  store.beginRun({conversationId:conversation.id,runId:'another-app-run',text:'新消息'});
  assert.throws(()=>store.bindNativeRun('another-app-run','native-run'),{code:'CONFLICT'});
});
test('recovered placeholder binds native source ID without regressing partial content, then completes once',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'});
  store.checkpointRun('native-run',{text:'更多已保存的部分'}); store.recoverInterruptedRuns();
  const partial=snapshot({runs:[],incomplete:true}); partial.entries[1].status='streaming';partial.entries[1].content=[{type:'text',text:'更早的部分'}];
  store.reconcile(partial);const saved=store.view(conversation.id).messages[1];
  assert.equal(saved.content,'更多已保存的部分');assert.equal(saved.status,'interrupted');
  assert.equal(store.sql('SELECT source_entry_id FROM messages WHERE id=?').get(saved.id).source_entry_id,'entry-a');
  store.reconcile(snapshot());const completed=store.view(conversation.id);assert.equal(completed.messages.length,2);assert.equal(completed.messages[1].id,saved.id);assert.equal(completed.messages[1].content,'好的');
});
test('target capabilities permit only declared MIME attachment references and normalized public fields',t=>{
  const {store}=fixture(t),data=snapshot();data.entries[0].content=[
    {type:'text',text:'看一下'}, {type:'summary',text:'允许的摘要',privateCheckpoint:'never-copy'},
    {type:'attachment',ref:'asset:one',mimeType:'image/png',name:'one',authorization:'never-copy',checkpoint:{private:true}},
    {type:'attachment',ref:'asset:two',mimeType:'application/pdf',name:'two'},
    {type:'attachment',ref:'asset:untyped',name:'unknown'},
    {type:'toolCall',name:'private-tool',arguments:'never-copy'},
  ];
  const {conversationId}=store.reconcile(data);
  const pi=store.branchConversation({sourceConversationId:conversationId,backendId:'pi',capabilities:{text:true,summary:true,attachments:[]}});
  assert.deepEqual(pi.messages[0].structuredContent,[{type:'text',text:'看一下'},{type:'summary',text:'允许的摘要'}]);
  const fake=store.branchConversation({sourceConversationId:conversationId,backendId:'test-image',capabilities:{text:true,summary:false,attachments:['image/*']}});
  assert.deepEqual(fake.messages[0].structuredContent,[{type:'text',text:'看一下'},{type:'attachment',ref:'asset:one',mimeType:'image/png',name:'one'}]);
  assert.equal(JSON.stringify(fake.messages).includes('never-copy'),false);assert.equal(store.view(conversationId).messages.length,2);
});
function stoppedSnapshot() {
  const data=snapshot(); data.entries[1].status='stopped'; data.entries[1].note='原生执行已停止'; data.runs[0].status='stopped'; return data;
}
test('unchanged native final replay preserves later application timeout status, note and error',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'}); store.reconcile(stoppedSnapshot());
  store.finishRun('native-run',{status:'error',note:'请求超时，请稍后重试',error:'application timeout',endedAt:250});
  const data=stoppedSnapshot();data.entries=[];data.updatedAt=300;
  store.reconcile(data); store.reconcile(stoppedSnapshot());
  const run=store.run('native-run'),message=store.view(conversation.id).messages[1];
  assert.equal(run.status,'error');assert.equal(run.error,'application timeout');assert.equal(run.endedAt,250);
  assert.equal(run.nativeStatus,'stopped');assert.equal(run.nativeEndedAt,200);
  assert.equal(message.status,'error');assert.equal(message.note,'请求超时，请稍后重试');
  assert.equal(store.sql('SELECT native_status FROM messages WHERE id=?').get(message.id).native_status,'stopped');
});
test('future delta snapshots include old native runs without changing app-owned prior errors',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'}); store.reconcile(stoppedSnapshot());
  store.finishRun('native-run',{status:'error',note:'超时说明',error:'timeout'});
  store.beginRun({conversationId:conversation.id,runId:'second-native-run',text:'第二轮'});
  const delta=stoppedSnapshot();delta.updatedAt=400;delta.entries=[
    {sourceEntryId:'entry-u2',sourceSeq:3,nativeRunId:'second-native-run',role:'user',text:'第二轮',status:'done',createdAt:300},
    {sourceEntryId:'entry-a2',sourceSeq:4,nativeRunId:'second-native-run',role:'assistant',text:'新的回复',status:'done',createdAt:400},
  ];delta.runs.push({nativeRunId:'second-native-run',status:'done',startedAt:300,endedAt:400});delta.watermark={sequence:4,entryId:'entry-a2'};
  store.reconcile(delta);store.reconcile({...delta,entries:[]});
  const view=store.view(conversation.id);assert.equal(view.messages.length,4);assert.equal(view.messages[1].status,'error');assert.equal(view.messages[1].note,'超时说明');
  assert.equal(store.run('native-run').status,'error');assert.equal(store.run('second-native-run').status,'done');assert.equal(view.messages[3].content,'新的回复');
});
test('native-first terminal replay repairs interrupted app run even when only terminal run metadata is new',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'});store.checkpointRun('native-run',{text:'好的'});
  const partial=snapshot({runs:[],incomplete:true});partial.entries[1].status='streaming';store.reconcile(partial);store.recoverInterruptedRuns();
  const final=stoppedSnapshot();final.entries=[];store.reconcile(final);
  assert.equal(store.run('native-run').status,'stopped');assert.equal(store.view(conversation.id).messages[1].status,'stopped');
  store.reconcile(stoppedSnapshot());store.reconcile(stoppedSnapshot());
  const view=store.view(conversation.id);assert.equal(view.messages.length,2);assert.equal(view.messages[1].note,'原生执行已停止');assert.equal(view.messages[1].content,'好的');
});
test('changed native terminal status/version replaces app override and marks the newly observed source',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'});store.reconcile(stoppedSnapshot());store.finishRun('native-run',{status:'error',note:'旧超时',error:'old timeout'});
  const revised=snapshot();revised.entries[1].content=[{type:'text',text:'更新后的完整回复'}];revised.entries[1].note='';revised.runs[0].endedAt=300;revised.updatedAt=300;
  store.reconcile(revised);
  const run=store.run('native-run'),message=store.view(conversation.id).messages[1];assert.equal(run.status,'done');assert.equal(run.nativeStatus,'done');assert.equal(run.nativeEndedAt,300);assert.equal(run.error,'');
  assert.equal(message.status,'done');assert.equal(message.note,'');assert.equal(message.content,'更新后的完整回复');
});
test('bound branch seeds retain original source backend/model and app note during first target snapshot',t=>{
  const {store}=fixture(t),source=snapshot();source.entries.forEach(entry=>entry.model='original-model');
  const {conversationId}=store.reconcile(source);
  const branch=store.branchConversation({sourceConversationId:conversationId,backendId:'test-python',nativeSessionId:'python-seed',model:'target-model'});
  store.bindSourceEntries(branch.conversation.id,branch.messages.map((message,n)=>({messageId:message.id,sourceEntryId:`seed-entry-${n}`,sourceSeq:n+1})));
  const seeded=snapshot({backendId:'test-python',nativeSessionId:'python-seed',model:'target-model',runs:[],entries:branch.messages.map((message,n)=>({
    sourceEntryId:`seed-entry-${n}`,sourceSeq:n+1,nativeRunId:'seed-run',role:message.role,content:message.structuredContent,status:'done',note:'target-specific seed note',model:'target-seed-model',createdAt:message.createdAt,
  }))});
  store.reconcile(seeded);store.reconcile(seeded);
  const copied=store.view(branch.conversation.id).messages;
  assert.equal(copied.length,2);
  for(const message of copied) {assert.equal(message.backendId,'pi');assert.equal(message.model,'original-model');assert.equal(message.note,'');}
  assert.equal(store.sql('SELECT native_status FROM messages WHERE id=?').get(copied[1].id).native_status,'done');
});
test('unchanged observed native final preserves later application process-interruption label',t=>{
  const {store}=fixture(t),{conversation}=store.createConversation({nativeSessionId:'native-one'});
  store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'});store.reconcile(stoppedSnapshot());
  store.finishRun('native-run',{status:'interrupted',note:'应用因进程退出中断',endedAt:300});
  store.reconcile({...stoppedSnapshot(),entries:[]});store.reconcile(stoppedSnapshot());
  const run=store.run('native-run'),message=store.view(conversation.id).messages[1];
  assert.equal(run.status,'interrupted');assert.equal(run.nativeStatus,'stopped');assert.equal(run.endedAt,300);
  assert.equal(message.status,'interrupted');assert.equal(message.note,'应用因进程退出中断');
});
test('finalization annotates only the last assistant and never replaces finalized native message text',t=>{
  const {store}=fixture(t),data=snapshot();data.entries[1].content=[{type:'text',text:'中间回复'}];data.entries.push({sourceEntryId:'entry-final',sourceSeq:3,nativeRunId:'native-run',role:'assistant',status:'done',content:[{type:'text',text:'最后的原生回复'}],createdAt:210,model:'test-model'});
  data.runs[0].assistantSourceEntryId='entry-final';data.runs[0].endedAt=210;data.updatedAt=210;
  const {conversation}=store.createConversation({nativeSessionId:'native-one'});store.beginRun({conversationId:conversation.id,runId:'native-run',text:'记住樱花'});store.reconcile(data);
  store.finishRun('native-run',{status:'error',text:'中间回复最后的原生回复',note:'应用附加说明',error:'app error'});
  const messages=store.view(conversation.id).messages;
  assert.equal(messages.length,3);assert.equal(messages[1].content,'中间回复');assert.equal(messages[1].status,'done');assert.equal(messages[1].note,'');
  assert.equal(messages[2].content,'最后的原生回复');assert.equal(messages[2].status,'error');assert.equal(messages[2].note,'应用附加说明');
  store.beginRun({conversationId:conversation.id,runId:'placeholder-run',text:'新一轮'});store.checkpointRun('placeholder-run',{text:'部分'});store.finishRun('placeholder-run',{text:'完整占位回复',status:'done'});
  assert.equal(store.view(conversation.id).messages.at(-1).content,'完整占位回复');
});
