import { AgentHarness,BACKGROUND_CONTEXT as ctx,value,laneState,operationMeta,operationResult,operationState,insertEntry,setValue,branchTip,reduceLaneSnapshot,estimateContextTokens } from '@earendil-works/pi-agent-core';
import { createModels } from '@earendil-works/pi-ai';
import { SqliteSessionRepo,createNodeSqliteFactory } from '@earendil-works/pi-session-backend-sqlite-node';
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { createPiSession,completeOnce,textOf,liveMessages,realisticTokens,recentImagesOnly,IMAGE_LIMITS } from '../pi-session.mjs';
import { BackendUnavailable } from './registry.mjs';
import { cleanError, PROVIDERS } from '../config.mjs';
import { createZeoSearch } from '../search.mjs';
import { ROUTE_LIMITS } from '../routing.mjs';

const version='0.86.1',summaryKey=value('nezuko-ui','summary');
const phase=status=>({completed:'done',aborted:'stopped',failed:'error',declined:'error'}[status]||'interrupted');
const messageStatus=message=>message.stopReason==='error'?'error':message.stopReason==='aborted'?'stopped':message.stopReason==='length'?'truncated':'done';
const blankModel={id:'offline-reader',name:'offline-reader',provider:'offline',api:'openai-responses',baseUrl:'http://127.0.0.1',reasoning:false,input:['text'],contextWindow:131072,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const usage=()=>({input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}});

// Lane snapshots are an ephemeral display projection. Keep Pi configuration,
// tools, queues and checkpoints inside this adapter; application history remains
// the only UI history store. Return fresh objects so consumers cannot mutate the
// official reducer's snapshot.
// 一条回复里的思考文字（可能有多段），供对账补齐页面上的思考过程。
const thinkingOf=message=>(Array.isArray(message?.content)?message.content:[]).filter(block=>block?.type==='thinking'&&!block.redacted&&typeof block.thinking==='string'&&block.thinking.trim()).map(block=>block.thinking.trim()).join('\n\n');
const displaySnapshot=(nativeSessionId,snapshot)=>{
  const operation=snapshot.operation,result=snapshot.lastResult,nativeRunId=operation?.id||result?.operationId||null;
  const fromTipId=operation?.fromTipId??result?.fromTipId??null;
  const fromIndex=fromTipId?snapshot.transcript.findIndex(entry=>entry.id===fromTipId):-1;
  const turnEntries=snapshot.transcript.slice(fromIndex+1);
  // 压缩条目会替换整个展示记录；本轮的回复这时只在它保留的尾部里（最后一条用户消息之后），否则正在显示的回复会被清空。
  const turnMessages=turnEntries.flatMap(entry=>entry.type==='compaction'?(entry.retainedTail||[]).slice((entry.retainedTail||[]).findLastIndex(message=>message.role==='user')+1):entry.type==='message'?[entry.message]:[]);
  const latestAssistant=turnMessages.findLast(message=>message.role==='assistant');
  return {
    backendId:'pi',nativeSessionId,nativeRunId,isRunning:Boolean(operation),
    operationStatus:operation?(operation.status==='aborting'?'stopping':'running'):result?phase(result.status):'idle',
    streamingText:operation?.streamingMessage?textOf(operation.streamingMessage):latestAssistant?textOf(latestAssistant):'',
    startedAt:operation?.startedAt??result?.startedAt??null,endedAt:operation?null:result?.endedAt??null,
    error:!operation&&result?.status==='failed'?result.error?.message||'':'',
    messages:snapshot.transcript.filter(entry=>entry.type==='message'&&['user','assistant'].includes(entry.message.role)).map(entry=>({sourceEntryId:entry.id,role:entry.message.role,content:textOf(entry.message),status:entry.message.role==='user'?'done':messageStatus(entry.message)})),
  };
};

export class PiAdapter {
  descriptor={id:'pi',label:'Pi',version,available:true,capabilities:{text:true,summary:true,attachments:[],webSearch:true,thinking:true}};
  // usage：记用量的地方（usage.mjs），聊天、压缩摘要和后台的一次性请求都记进去；不传就不记（评测另起的服务就不传）。
  // stallMs：聊天时快模型多久不出字算卡住、改用主模型重发（routing.mjs 的 ROUTE_LIMITS.stallMs），只有测试会改短。
  constructor(file,{tools=[],usage=null}={}){this.file=file;this.tools=Array.isArray(tools)?tools:[];this.usage=usage||null;this.imageTurns=IMAGE_LIMITS.turns;this.stallMs=ROUTE_LIMITS.stallMs;this.repo=new SqliteSessionRepo({directory:path.dirname(file),databasePath:file,databaseFactory:createNodeSqliteFactory()});this.metadata=new Map();this.slots=new Map();this.unavailable=new Set();this.indexed=false;}
  async listNativeSessions(){
    try{const rows=await this.repo.list(undefined,ctx);this.metadata=new Map(rows.map(row=>[row.id,row]));this.indexed=true;return rows.map(row=>({nativeSessionId:row.id,createdAt:row.createdAt}));}
    catch{throw new BackendUnavailable('Pi 原生会话库暂不可用，已保存的应用历史仍可阅读。');}
  }
  async slot(id,{create=false,title=''}={}){
    if(this.slots.has(id))return this.slots.get(id);
    if(!this.indexed)await this.listNativeSessions();
    const metadata=this.metadata.get(id);if(!metadata&&!create)throw new BackendUnavailable('Pi 原生会话或检查点不可用；可以阅读历史，暂时无法继续执行。');
    const opening=(async()=>{
      const session=metadata?await this.repo.open(metadata,ctx):await this.repo.create({id},ctx);this.metadata.set(id,session.metadata);
      if(!metadata)await session.setName(title||'新的对话',ctx);
      return {session,client:null,opening:null,watches:new Set()};
    })();this.slots.set(id,opening);
    try{return await opening;}catch{this.slots.delete(id);throw new BackendUnavailable();}
  }
  async createSession({nativeSessionId,title,seedMessages=[]}){
    const slot=await this.slot(nativeSessionId,{create:true,title}),session=slot.session;
    let branch=await session.branch('main',ctx);if(!branch)branch=await session.createBranch('main',null,ctx);
    const bindings=[];
    for(const item of seedMessages){
      if(!['user','assistant'].includes(item.role))continue;
      const blocks=(item.structuredContent||[]).filter(block=>['text','summary'].includes(block.type)&&typeof block.text==='string');
      const text=blocks.length?blocks.map(block=>block.type==='summary'?`此前对话摘要：${block.text}`:block.text).join('\n'):typeof item.content==='string'?item.content:'';
      if(!text)continue;
      const sourceEntryId='seed_'+createHash('sha256').update(nativeSessionId+'\0'+item.id).digest('hex').slice(0,40);
      await session.mutate(async(mutator)=>{
        if((await mutator.getEntries([sourceEntryId],ctx)).has(sourceEntryId))return;
        const parentId=(await mutator.getValue(branchTip('main'),ctx))?.value??null;
        const message=item.role==='user'?{role:'user',content:[{type:'text',text}],timestamp:item.createdAt||Date.now()}:{role:'assistant',content:[{type:'text',text}],api:'openai-responses',provider:'zeoapi',model:'portable-history',usage:usage(),stopReason:'stop',timestamp:item.createdAt||Date.now()};
        await mutator.commit([insertEntry({id:sourceEntryId,parentId,type:'message',message}),setValue(branchTip('main'),sourceEntryId)],ctx);
      },ctx);
      const stored=await session.getEntry(sourceEntryId,ctx);bindings.push({messageId:item.id,sourceEntryId,sourceSeq:stored.seq});
    }
    return {nativeSessionId,bindings};
  }
  async openSession({nativeSessionId,config}){
    const slot=await this.slot(nativeSessionId);
    if(slot.opening)await slot.opening;
    if(!slot.client){slot.opening=createPiSession(config,slot.session,{recover:false,tools:this.tools,usage:this.usage,stallOf:()=>this.stallMs}).then(client=>{slot.client=client;});try{await slot.opening;}finally{slot.opening=null;}}
    else await slot.client.configure(config);
  }
  async watchSession({nativeSessionId,config,onSnapshot}){
    await this.openSession({nativeSessionId,config});const slot=await this.slot(nativeSessionId),handle=await slot.client.lane.watch(ctx);
    let current=handle.snapshot,closed=false,refresh=null,projected=displaySnapshot(nativeSessionId,current);
    const publish=settledText=>{projected=displaySnapshot(nativeSessionId,current);if(typeof settledText==='string')projected.streamingText=settledText;if(!closed)onSnapshot?.(projected);return projected;};
    const resnapshot=()=>{
      if(closed)return Promise.reject(new Error('会话展示订阅已关闭。'));
      if(refresh)return refresh;
      refresh=(async()=>{current=await handle.resnapshot(ctx);return publish();})().finally(()=>{refresh=null;});return refresh;
    };
    const watch={get snapshot(){return projected;},resnapshot,unsubscribe(){if(closed)return;closed=true;handle.unsubscribe();slot.watches.delete(watch);}};
    slot.watches.add(watch);
    try{
      // Pi installed its buffered listener and captured this snapshot on the
      // same serialized Session line. start() drains only subsequent events.
      publish();
      handle.start(async event=>{
        if(closed)return;
        // Pi emits message_end before entry_added. The official reducer clears
        // streamingMessage on the first event; show the public terminal message
        // during that one-frame handoff, rather than flashing an empty reply.
        const settledText=event.type==='message_end'&&event.message.role==='assistant'&&event.runId===current.operation?.id?textOf(event.message):undefined;
        if(reduceLaneSnapshot(current,event)==='rebase')await resnapshot();else publish(settledText);
      });
      return watch;
    }catch(error){watch.unsubscribe();throw error;}
  }
  async recoverSession({nativeSessionId}){
    try{await this.recoverNative(nativeSessionId);this.unavailable.delete(nativeSessionId);}
    catch(error){this.unavailable.add(nativeSessionId);throw error;}
  }
  async recoverNative(nativeSessionId){
    const slot=await this.slot(nativeSessionId);
    // No configuration/key read and no provider registration. Only Pi's own
    // abort/recovery path may settle an orphaned operation.
    let harness=slot.client?.harness;
    if(!harness){const attached=await AgentHarness.create({session:slot.session,models:createModels(),model:blankModel,tools:[],systemPrompt:''},ctx);harness=attached.harness;}
    const lanes=await harness.lanes(ctx);for(const info of lanes)if(info.operation){const lane=await harness.lane(info.name,ctx);await lane.abort(ctx);}
    if(!slot.client){await harness.close(ctx);this.slots.delete(nativeSessionId);}
  }
  async readSnapshot({nativeSessionId,afterSeq=0}){
    try{const snapshot=await this.nativeSnapshot({nativeSessionId,afterSeq});this.unavailable.delete(nativeSessionId);return snapshot;}
    catch(error){this.unavailable.add(nativeSessionId);throw error;}
  }
  async nativeSnapshot({nativeSessionId,afterSeq=0}){
    const slot=await this.slot(nativeSessionId),session=slot.session;
    const branch=await session.branch('main',ctx),transcript=branch?await branch.findEntries({order:'oldestFirst'},ctx):[];
    const [metaValues,resultValues,uiStored,storedLane,savedTitle,searchValues]=await Promise.all([session.scanValues(operationMeta(''),ctx),session.scanValues(operationResult(''),ctx),session.getValue(summaryKey,ctx),session.getValue(laneState('main'),ctx),session.getName(ctx),session.scanValues(value('nezuko-search',''),ctx)]);
    const resultMap=new Map(resultValues.map(row=>[row.value.operationId,row.value]));
    const entryMap=new Map(transcript.map(entry=>[entry.id,entry]));
    // 一轮的回复条目：从结果末端往前跳过压缩条目，遇到的第一条消息是回复才算。
    const answerAt=tipId=>{for(let index=transcript.findIndex(entry=>entry.id===tipId);index>=0;index--){const entry=transcript[index];if(entry.type==='message')return entry.message.role==='assistant'?entry.id:undefined;}return undefined;};
    const runs=metaValues.filter(row=>row.value.lane==='main').map(row=>{
      const meta=row.value,result=resultMap.get(meta.operationId);return {nativeRunId:meta.operationId,status:result?phase(result.status):'interrupted',startedAt:meta.startedAt,endedAt:result?.endedAt,error:result?.error?.message||'',userSourceEntryIds:meta.intent.promptEntryIds||[],assistantSourceEntryId:result?.tipId?answerAt(result.tipId):undefined,sourceTipId:meta.sourceTipId};
    });
    // Pi removes live operation metadata on settlement. Its public immutable
    // result keeps the operation ID and ancestry boundary for reconciliation.
    for(const row of resultValues){const result=row.value;if(result.kind!=='run'||runs.some(run=>run.nativeRunId===result.operationId)||result.tipId&&!entryMap.has(result.tipId))continue;
      const start=entryMap.get(result.fromTipId)?.seq??0,end=entryMap.get(result.tipId)?.seq??start;
      runs.push({nativeRunId:result.operationId,status:phase(result.status),startedAt:result.startedAt,endedAt:result.endedAt,error:result.error?.message||'',userSourceEntryIds:transcript.filter(entry=>entry.seq>start&&entry.seq<=end&&entry.message?.role==='user').map(entry=>entry.id),assistantSourceEntryId:result.tipId?answerAt(result.tipId):undefined,sourceTipId:result.fromTipId});
    }
    runs.sort((a,b)=>a.startedAt-b.startedAt);
    const runForEntry=new Map();
    for(const run of runs){
      for(const id of run.userSourceEntryIds)runForEntry.set(id,run.nativeRunId);
      const start=Math.min(...run.userSourceEntryIds.map(id=>entryMap.get(id)?.seq??Infinity));
      const result=resultMap.get(run.nativeRunId),end=entryMap.get(result?.tipId)?.seq??Infinity;
      for(const entry of transcript)if(entry.seq>=start&&entry.seq<=end)runForEntry.set(entry.id,run.nativeRunId);
    }
    const ui=uiStored?.value||{};
    // 上下文溢出后 Pi 会压缩并重试一次：失败的那次回复留在原生记录里，但已被同一运行里后面的回复取代，不投影到应用历史。
    const superseded=new Set(),answered=new Set();
    for(let index=transcript.length-1;index>=0;index--){const entry=transcript[index],run=runForEntry.get(entry.id);if(entry.type!=='message'||entry.message.role!=='assistant'||!run)continue;if(entry.message.stopReason==='error'&&answered.has(run))superseded.add(entry.id);answered.add(run);}
    const entries=transcript.filter(entry=>entry.type==='message'&&['user','assistant'].includes(entry.message.role)&&entry.seq>afterSeq&&!superseded.has(entry.id)).map(entry=>{
      const message=entry.message,status=message.role==='user'?'done':messageStatus(message);
      const thought=message.role==='assistant'?thinkingOf(message):'';
      return {sourceEntryId:entry.id,sourceSeq:entry.seq,nativeRunId:runForEntry.get(entry.id),role:message.role,content:[{type:'text',text:textOf(message)},...(thought?[{type:'thinking',text:thought}]:[])],status:ui.entryId===entry.id?ui.status||status:status,note:ui.entryId===entry.id?ui.note||'':message.errorMessage?cleanError(new Error(message.errorMessage)):'',model:message.model||ui.model||'',createdAt:entry.timestamp};
    });
    let checkpointRef={lane:'main',tipId:transcript.at(-1)?.id??null,operationId:storedLane?.value.currentOperationId??null};
    // 模型下一轮大约会看到多少 token：最新的压缩摘要、它保留的尾部和之后的消息，按 Pi 自己判断压缩的方法估算。
    // 压缩之后还没有新回复时，尾部里的旧用量已经过时，只按字数估算。字段名避开 token 等词，因为检查点会过滤这类键。
    // 有新回复时以中转站报告的用量为准，之后的消息按含中文的估算补上；压缩后还没有新回复时全部按估算。
    // 几轮以前的图片不再发给模型（pi-session.mjs 的 recentImagesOnly），估算时也先换成那一句话，和真正发出去的一样。
    const live=liveMessages(transcript),sent=recentImagesOnly(live.messages,this.imageTurns),realistic=list=>list.reduce((sum,message)=>sum+realisticTokens(message),0);
    try{const estimate=live.kept.some(message=>message.role==='assistant')?estimateContextTokens(sent):null;checkpointRef.context={used:estimate&&Number.isInteger(estimate.lastUsageIndex)&&estimate.lastUsageIndex>=0?estimate.usageTokens+realistic(sent.slice(estimate.lastUsageIndex+1)):realistic(sent),compactions:transcript.filter(entry=>entry.type==='compaction').length};}catch{}
    const compactions=transcript.filter(entry=>entry.type==='compaction'&&runForEntry.get(entry.id)).map(entry=>({nativeRunId:runForEntry.get(entry.id),entryId:entry.id,tokensBefore:entry.tokensBefore,at:entry.timestamp}));
    if(storedLane?.value.currentOperationId){
      let watch,harness;
      if(slot.client)watch=await slot.client.lane.watch(ctx);
      else{const attached=await AgentHarness.create({session,models:createModels(),model:blankModel,tools:[],systemPrompt:''},ctx);harness=attached.harness;const lanes=await harness.lanes(ctx);if(lanes.some(info=>info.name==='main'))watch=await(await harness.lane('main',ctx)).watch(ctx);}
      const pending=watch?.snapshot.operation;watch?.unsubscribe();
      if(pending?.streamingMessage){const op=(await session.getValue(operationState(pending.id),ctx))?.value;const sourceEntryId=op?.responseEntryId;if(sourceEntryId)entries.push({sourceEntryId,nativeRunId:pending.id,sourceSeq:null,role:'assistant',content:[{type:'text',text:textOf(pending.streamingMessage)}],status:'interrupted',note:'执行尚未结束，已保留原生检查点中的内容',model:pending.streamingMessage.model,createdAt:pending.startedAt});}
      if(harness){await harness.close(ctx);this.slots.delete(nativeSessionId);}
    }
    const createdAt=session.metadata.createdAt,updatedAt=Math.max(createdAt,ui.updatedAt||0,...transcript.map(entry=>entry.timestamp),...resultValues.map(row=>row.value.endedAt||0));
    const title=savedTitle||ui.title||entries.find(entry=>entry.role==='user')?.content[0]?.text.slice(0,42)||'新的对话';
    return {backendId:'pi',backendVersion:version,nativeSessionId,title,createdAt,updatedAt,model:ui.model||entries.at(-1)?.model||'',entries,runs,searches:searchValues.map(row=>row.value),compactions,checkpointRef,watermark:{entrySeq:Math.max(0,...transcript.map(entry=>entry.seq)),resultSeq:Math.max(0,...resultValues.map(row=>row.seq))},incomplete:Boolean(checkpointRef.operationId)};
  }
  // 这一轮给模型用的工具：带 feature 的工具（提醒和待办的四个是 'reminders'）跟着 config 里同名的开关，其余的都给。
  // 另外标了 optIn 的（画画的 draw_picture，feature 'drawing'）只在那个开关明确为 true 时给。
  activeTools(config){return this.tools.filter(tool=>!tool.feature||(tool.optIn?config?.[tool.feature]===true:config?.[tool.feature]!==false)).map(tool=>tool.name);}
  async run({nativeSessionId,runId,message,images=[],config,signal,onEvent,searchEnabled=false,thinking=false,systemContext='',persona,toolContext={}}){
    await this.openSession({nativeSessionId,config});const slot=await this.slot(nativeSessionId);
    // 原生联网搜索只有 Responses 中转站有（config.webSearch）；硅基流动的请求里从不带它。
    const search=createZeoSearch({config,enabled:searchEnabled&&config.webSearch!==false,query:message,signal,onUpdate:async state=>{
      await slot.session.setValue(value('nezuko-search',runId),{nativeRunId:runId,search:state},ctx);
      onEvent?.({type:'search',runId,search:state});
    }});
    // 能画画的模型服务（硅基流动）上，第 7 条按“画画”开关说；不能画的不提画画。
    const drawing=config.provider===PROVIDERS.siliconflow.id?config.drawing===true:null;
    // 几条用户消息里的图片照发给模型（IMAGE_HISTORY_TURNS）；记下来，上下文用量的估算也按它。
    this.imageTurns=Number.isSafeInteger(config.imageTurns)&&config.imageTurns>0?config.imageTurns:IMAGE_LIMITS.turns;
    try{const result=await slot.client.prompt(message,{runId,images,signal,onEvent,search,thinking:thinking?config.thinkingLevel||'medium':'off',systemContext,persona,split:config.chatSplit!==false,reminders:config.reminders!==false,webSearch:config.webSearch!==false,drawing,imageTurns:this.imageTurns,tools:this.activeTools(config),toolContext,onText:text=>onEvent?.({type:'text_delta',text})});await search.settle();return result;}
    catch(error){const state=await search.settle(error);const issue=['failed','answer_incomplete'].includes(state?.status)&&state.error?new Error(state.error):error;onEvent?.({type:signal?.aborted?'stopped':'failed',nativeRunId:runId,error:signal?.aborted?'已停止生成':issue.message});throw issue;}
  }
  // 后台的一次性文字请求（整理长期记忆、开场问候、日记……）：和聊天走同一个供应方，不打开任何会话，也不写原生记录。
  // model 和 effort 是按场合选的快模型和推理强度（不给时用主模型）；purpose 是这次的用途，记用量用（usage.mjs）；返回的 model 是实际回答的模型。
  async complete({config,systemPrompt,prompt,maxTokens,signal,model,effort,purpose}){return completeOnce(config,{systemPrompt,prompt,maxTokens,signal,model,effort,purpose,usage:this.usage});}
  async cancel({nativeSessionId,runId}){const slot=this.slots.get(nativeSessionId);if(slot)return(await slot).client?.abort(runId);}
  async probeSession({nativeSessionId}){try{await access(this.file);if(!this.indexed)await this.listNativeSessions();if(this.unavailable.has(nativeSessionId))return {available:false,reason:'Pi 原生检查点暂不可用，仍可阅读历史；修复后重启服务以重试。'};return {available:this.metadata.has(nativeSessionId),reason:this.metadata.has(nativeSessionId)?'':'Pi 原生会话不存在，暂时无法继续执行。'};}catch{return {available:false,reason:'Pi 原生库暂不可用，仍可阅读应用历史。'};}}
  // 会话名是 Pi 会话里的一个标量值，不写对话条目，运行中也可以改。打开的槽位由调用方决定何时关闭。
  // 重新生成 / 编辑：用 Pi 的 lane.navigateTree 把分支末端移回那条用户消息之前（不做分支摘要，不调用模型）。
  // 旧的那一轮留在原生库里成为被放弃的分支，当前路径上不再出现。末端已经在目标位置时不再导航（Pi 会把它当成错误）。
  async navigateBefore({nativeSessionId,entryId,previousEntryId}){
    const slot=await this.slot(nativeSessionId);let harness=slot.client?.harness,own=false;
    try{
      if(!harness){const attached=await AgentHarness.create({session:slot.session,models:createModels(),model:blankModel,tools:[],systemPrompt:''},ctx);harness=attached.harness;own=true;}
      const lane=await harness.lane('main',ctx);let target=previousEntryId??null;
      if(entryId){const entry=await slot.session.getEntry(entryId,ctx);if(entry)target=entry.parentId??null;}
      if(await lane.getTipId(ctx)===target)return {moved:false,targetId:target};
      const result=await lane.navigateTree(target,{summarize:false},ctx);
      // navigateTree 在失败、被拒绝或中止时也可能返回 ok:true，所以要看 navigation.status。
      if(!result.ok||result.value?.navigation?.status!=='completed')throw new Error('navigation not completed');
      return {moved:true,targetId:target};
    }catch{throw new BackendUnavailable('Pi 原生会话暂时无法回到这条消息之前，对话没有改动，请稍后重试。');}
    finally{if(own){try{await harness.close(ctx);}catch{}this.slots.delete(nativeSessionId);}}
  }
  // 往已有会话的末尾追加一条消息（到点提醒时她说的那句话）：用 Pi 的 lane.appendMessage，会话空闲时马上写在 main 分支的末端，模型下一轮的上下文里就有它。
  // 会话正在运行时 Pi 会把它排到这一轮结束再写，所以应用只在空闲时调用。返回原生条目的标识和序号，供应用库绑定（和开场问候的种子消息一样，模型标为 portable-history）。
  // 没打开的会话临时接一个 harness，写完就关掉，和 navigateBefore 一样。
  async appendMessage({nativeSessionId,role='assistant',text,createdAt=Date.now()}){
    const slot=await this.slot(nativeSessionId);let harness=slot.client?.harness,own=false;
    try{
      if(!harness){const attached=await AgentHarness.create({session:slot.session,models:createModels(),model:blankModel,tools:[],systemPrompt:''},ctx);harness=attached.harness;own=true;}
      const lane=await harness.lane('main',ctx),content=[{type:'text',text:String(text??'')}];
      const message=role==='user'?{role:'user',content,timestamp:createdAt}:{role:'assistant',content,api:'openai-responses',provider:'zeoapi',model:'portable-history',usage:usage(),stopReason:'stop',timestamp:createdAt};
      const sourceEntryId=await lane.appendMessage(message,ctx),stored=await slot.session.getEntry(sourceEntryId,ctx);
      return {sourceEntryId,sourceSeq:Number.isSafeInteger(stored?.seq)?stored.seq:null};
    }catch{throw new BackendUnavailable('Pi 原生会话暂时无法追加消息。');}
    finally{if(own){try{await harness.close(ctx);}catch{}this.slots.delete(nativeSessionId);}}
  }
  async renameSession({nativeSessionId,title}){
    try{const slot=await this.slot(nativeSessionId);await slot.session.setName(title,ctx);return {title:await slot.session.getName(ctx)};}
    catch{throw new BackendUnavailable('Pi 原生会话暂不可用，暂时无法修改标题；已保存的历史不受影响。');}
  }
  // 删除必须走这个适配器自己的 SqliteSessionRepo：先关掉槽位（否则 Pi 报 Session is already open），再删，最后清缓存。
  // 原生会话本来就不存在（上次删到一半）算成功；其他任何失败都保留缓存并报不可用，对话不会被删掉一半后消失。
  async deleteSession({nativeSessionId}){
    // 关不掉就保留槽位并报不可用：下次删除会再关一次；丢掉槽位的话这段对话在重启前既不能继续也不能删。
    try{await this.closeSession({nativeSessionId});}catch{throw new BackendUnavailable('Pi 原生会话暂时无法关闭，对话已保留，请稍后重试。');}
    const metadata=this.metadata.get(nativeSessionId)||{id:nativeSessionId,createdAt:0,storageVersion:1,path:this.file};
    let deleted=true;
    try{await access(this.file);await this.repo.delete(metadata,ctx);}
    catch(error){
      if(!String(error?.message||'').startsWith('Unknown SQLite session'))throw new BackendUnavailable('Pi 原生会话暂时无法删除，对话已保留，请稍后重试。');
      deleted=false;
    }
    this.metadata.delete(nativeSessionId);this.slots.delete(nativeSessionId);this.unavailable.delete(nativeSessionId);
    return {deleted};
  }
  async closeSession({nativeSessionId}){const promise=this.slots.get(nativeSessionId);if(!promise)return;const slot=await promise;for(const watch of slot.watches)watch.unsubscribe();if(slot.opening)await slot.opening;if(slot.client)await slot.client.close();else await slot.session.close(ctx);this.slots.delete(nativeSessionId);}
  async close(){for(const id of this.slots.keys())await this.closeSession({nativeSessionId:id});await this.repo.close(ctx);}
}
