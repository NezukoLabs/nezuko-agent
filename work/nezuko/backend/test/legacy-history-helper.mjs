import { BACKGROUND_CONTEXT as ctx,value } from '@earendil-works/pi-agent-core';
import { SqliteSessionRepo,createNodeSqliteFactory } from '@earendil-works/pi-session-backend-sqlite-node';
import path from 'node:path';
import { createPiSession,textOf } from '../pi-session.mjs';

const summaryKey=value('nezuko-ui','summary');
const statusOf=message=>message.stopReason==='error'?'error':message.stopReason==='aborted'?'stopped':message.stopReason==='length'?'truncated':'done';
const noteOf=message=>message.stopReason==='error'?message.errorMessage||'回复失败。':message.stopReason==='aborted'?'已停止生成':message.stopReason==='length'?'已达到本次输出长度上限，可以发送“继续”。':'';

// This module is a UI projection over Pi's public Session API. It owns no SQL,
// transcript tables, stream journal, migration or recovery implementation.
export class HistoryStore {
  constructor(file){
    this.repo=new SqliteSessionRepo({directory:path.dirname(file),databasePath:file,databaseFactory:createNodeSqliteFactory()});
    this.metadata=new Map();this.clients=new Map();this.catalog=new Map();
    this.ready=this.initialize();
  }
  async initialize(){
    for(const metadata of await this.repo.list(undefined,ctx)){
      this.metadata.set(metadata.id,metadata);
      const session=await this.repo.open(metadata,ctx);
      try{await this.refreshSummary(session);}finally{await session.close(ctx);}
    }
  }
  async refreshSummary(session,override=null){
    let ui=(await session.getValue(summaryKey,ctx))?.value||{};
    const last=await session.findEntry({type:'message',order:'desc'},ctx);
    if(override){ui={...ui,...override,entryId:last?.id,updatedAt:Date.now()};await session.setValue(summaryKey,ui,ctx);}
    const metadata=session.metadata;
    const latestStatus=last?.message.role==='assistant'?statusOf(last.message):'interrupted';
    const result={id:metadata.id,title:await session.getName(ctx)||'新的对话',createdAt:metadata.createdAt,
      updatedAt:Math.max(ui.updatedAt||0,last?.timestamp||0,metadata.createdAt),model:ui.model||last?.message.model||'',
      preview:(last?textOf(last.message):ui.preview||'').slice(0,120),status:ui.entryId===last?.id?ui.status||latestStatus:latestStatus};
    this.catalog.set(result.id,result);return result;
  }
  async client(id,config,{create=false,title=''}={}){
    await this.ready;
    if(this.clients.has(id))return this.clients.get(id);
    const metadata=this.metadata.get(id);if(!metadata&&!create)return null;
    const opening=(async()=>{
      const session=metadata?await this.repo.open(metadata,ctx):await this.repo.create({id},ctx);
      this.metadata.set(id,session.metadata);
      try{
        if(!metadata){await session.setName(Array.from(title.replace(/\s+/g,' ').trim()).slice(0,42).join('')||'新的对话',ctx);await session.setValue(summaryKey,{model:config.model,updatedAt:Date.now(),preview:title.slice(0,120)},ctx);}
        const client=await createPiSession(config,session);
        if(client.recovered)await this.refreshSummary(session,{status:'interrupted',note:'服务中断，已恢复官方会话中保存的内容',model:config.model});
        else await this.refreshSummary(session);
        return client;
      }catch(error){await session.close(ctx);throw error;}
    })();
    this.clients.set(id,opening);
    try{return await opening;}catch(error){this.clients.delete(id);throw error;}
  }
  async list({limit=40,before=null}={}){
    await this.ready;
    let rows=[...this.catalog.values()].sort((a,b)=>b.updatedAt-a.updatedAt||(a.id<b.id?1:a.id>b.id?-1:0));
    if(before)rows=rows.filter(row=>row.updatedAt<before.updatedAt||(row.updatedAt===before.updatedAt&&row.id<before.id));
    const hasMore=rows.length>limit;rows=rows.slice(0,limit);const last=rows.at(-1);
    return {sessions:rows,nextCursor:hasMore?{updatedAt:last.updatedAt,id:last.id}:null};
  }
  async view(client){
    const snapshot=await client.snapshot(),ui=(await client.session.getValue(summaryKey,ctx))?.value||{};
    const messages=[];let turnId='';
    for(const entry of snapshot.transcript){
      if(entry.type!=='message'||!['user','assistant'].includes(entry.message.role))continue;
      if(entry.message.role==='user')turnId=entry.id;
      const row={id:entry.id,turnId,role:entry.message.role,content:textOf(entry.message),status:entry.message.role==='user'?'done':statusOf(entry.message),note:entry.message.role==='user'?'':noteOf(entry.message),model:entry.message.model||ui.model||'',createdAt:entry.timestamp};
      if(ui.entryId===entry.id&&entry.message.role==='assistant'){row.status=ui.status||row.status;row.note=ui.note||row.note;}
      messages.push(row);
    }
    if(snapshot.operation){const message=snapshot.operation.streamingMessage;messages.push({id:`pending-${snapshot.operation.id}`,turnId,role:'assistant',content:message?textOf(message):'',status:'streaming',note:'这段对话正在生成…',model:message?.model||ui.model||'',createdAt:snapshot.operation.startedAt});}
    const summary=await this.refreshSummary(client.session);
    return {conversation:summary,messages,busy:Boolean(snapshot.operation)};
  }
  async touch(client,override){return this.refreshSummary(client.session,override);}
  async close(){await this.ready;for(const opening of this.clients.values()){try{await(await opening).close();}catch{}}await this.repo.close(ctx);this.clients.clear();}
}
