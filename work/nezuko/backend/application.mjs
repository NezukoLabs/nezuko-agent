import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { AppHistoryStore } from './app-history.mjs';
import { createRedactor } from './secrets.mjs';
import { acquireRuntimeLease } from './runtime-lease.mjs';
import { importNativeHistory } from './migration.mjs';
import { BackendUnavailable } from './backends/registry.mjs';
import { createMemoryStore, buildSystemContext, extractMemories, worthRemembering, memoryPromptLines, newestFirst, isSensitive, nextFollowUp, followUpOf, followUpLine, followUpGreetingRule, MEMORY_CATEGORIES, MEMORY_LIMITS } from './memory.mjs';
import { greetingRequest, greetingAngle, cleanGreeting, GREETING_LIMITS, RECENT_ANGLE } from './greeting.mjs';
import { specialDaysOn, birthdayFrom, specialDayLine, specialGreetingRule, publicSpecialDays, lunarDate, civilDate } from './special-days.mjs';
import { createDiaryStore, diaryRequest, cleanDiary, dayDigest, diaryMemories, dayRange, localDateOf, isDiaryDate, DIARY_LIMITS } from './diary.mjs';
import { createFocusStore, focusSummary, focusOn, focusDates, focusLine, FOCUS_LIMITS } from './focus.mjs';
import { createWeather, placeOf, weatherLine, weatherAdvice, weatherGreetingRule, publicWeather, cityFromMemories, WEATHER_LIMITS } from './weather.mjs';
import { createNightStore, isNight, lastNightNote, LAST_NIGHT_RULE, nightDiaryLine, goodnightRequest, storyRequest, cleanGoodnight, cleanStory, pickLine, GOODNIGHT_LINES, BEDTIME_STORIES, GOODNIGHT_LIMITS, sleepNote, URGE_LIMITS } from './goodnight.mjs';
import { personaOf, fastStyleNote } from './persona.mjs';
import { createReminderStore, reminderLines, reminderRequest, reminderFallback, cleanReminder, remindersView, todoGreetingRule, REMINDER_LIMITS } from './reminders.mjs';
import { createOnboardingStore, knownBasics, needsOnboarding, nameContent, birthdayContent, isNameMemory, isBirthdayMemory, nameOf, finishRequest, finishFallback, LATER_LINES, ONBOARDING_LIMITS } from './onboarding.mjs';
import { chooseRoute, routedConfig, backgroundModel, seriousTurn } from './routing.mjs';
import { createRecentStore, recentSection, recentDays, summaryRequest, cleanSummary, absenceLine, absenceGreetingRule, absenceChatNote, gapLine, RECENT_LIMITS } from './recent.mjs';
import { createArchiveStore, createTidyState, tidyRequest, parseTidy, planSize, backupMemory, listBackups, restoreBackup, TIDY_LIMITS } from './memory-tidy.mjs';
import { createLifeStore, lifeRequest, lifeWeather, cleanLife, lifeLine, lifeGreetingRule, lifeDiaryLine, mentionsLife, LIFE_LIMITS } from './life.mjs';
import { createMomentStore, detectMoments, goodNewsMoment, pickRecall, recallLine, recallGreetingRule, mentionsMoment, momentsView, MOMENT_LIMITS } from './moments.mjs';
import { createWeekStore, weekFacts, weekWorthAsking, weekRequest, cleanWeek, weekLine, weekGreetingRule, declinesWeek, mentionsWeek, weekOffer, WEEK_DECLINED_LINE, WEEK_LIMITS } from './week.mjs';
import { drawPicture, DRAWING_LIMITS } from './drawing.mjs';
import { createGiftStore, giftOccasion, giftPrompt, giftLikes, giftCaption, giftSubject, giftGreetingRule, GIFT_LIMITS } from './gifts.mjs';
import { PROVIDERS } from './config.mjs';

const finalStatuses=new Set(['done','stopped','error','interrupted','truncated']);
const problem=(status,message)=>Object.assign(new Error(message),{status});
// 小本子“她画的画”：一页几张（page，最多 maxPage），画的时候的描述最多几个字（promptChars）。
export const DRAWING_VIEW=Object.freeze({page:30,maxPage:60,promptChars:60});
// 一张画在列表里的位置：画好的时刻、那条回复、回复里的第几张。翻页时给上一页最后一张的位置，从它后面（更早的）接着给；和 drawings() 的顺序一致。
const drawingKey=item=>`${item.at}:${item.messageId}:${item.index}`;
export function parseDrawingKey(value){const match=/^(\d{1,16}):([-a-zA-Z0-9_]{1,128}):(\d{1,3})$/.exec(String(value||''));return match?{at:Number(match[1]),messageId:match[2],index:Number(match[3])}:null;}
const afterDrawing=(item,cursor)=>item.at<cursor.at||item.at===cursor.at&&(item.messageId<cursor.messageId||item.messageId===cursor.messageId&&item.index<cursor.index);
const clipText=(text,max)=>{const list=Array.from(String(text||'').replace(/\s+/g,' ').trim());return list.length>max?list.slice(0,max-1).join('')+'…':list.join('');};
// 打电话时这一轮的系统上下文多一行（页面的“打电话”）：对方的话是语音认成的字，她的话会念出来，所以像打电话一样说话；很长的内容写在聊天里。
export const CALL_NOTE='现在你们在打电话：对方的话是说出来、由语音识别转成的文字（可能有错字，意思对就行），你说的话会念给对方听。像打电话说话一样回答：每次只说一两句、一般不超过四十个字，口语，不分段，不用列表、标题、代码和链接，不用表情符号；需要很长的内容（步骤、清单、代码）时，先说一句“我写在聊天里给你”，再正常写。';

export class ApplicationService {
  // now：本机时间从哪里来。只有测试在进程里传它（把“今天”设成中秋这样的日子）；正式运行不传，一律用本机时间，外部改不了。
  // weather：查天气的地址和 fetch（{urls,fetch}），同样只有测试传，换成假的天气服务；正式运行固定用 Open-Meteo。
  constructor({appPath,registry,memoryPath=null,diaryPath=null,focusPath=null,goodnightPath=null,remindersPath=null,onboardingPath=null,recentPath=null,lifePath=null,momentsPath=null,weekPath=null,giftsPath=null,drawingEndpoint='',now=null,weather=null}){
    this.now=typeof now==='function'?()=>new Date(now()):()=>new Date();
    this.registry=registry;this.redact=createRedactor();this.store=new AppHistoryStore(appPath,{redact:this.redact});this.appPath=appPath;
    // 长期记忆（data/memory.json）和它的后台整理任务：按运行标识记着，整理按完成的顺序一次一个。
    this.memory=memoryPath?createMemoryStore(memoryPath,{redact:this.redact}):null;this.memoryTasks=new Map();this.memoryChain=Promise.resolve();
    // memoryDone：这次服务运行里整理过（或者看过、不用整理）的运行。重新生成时据此认出原话已经整理过，不再整理一次；只在内存里，最多记 memoryDoneMax 个。
    this.memoryDone=new Set();this.memoryDoneMax=500;
    // 定期整理（memory-tidy.mjs）：归档、整理的记录和备份都放在 memory.json 旁边；tidyTimer 是等安静下来再整理的定时器，tidyTask 是正在整理的那一次。
    const memoryDir=memoryPath?path.dirname(memoryPath):null;
    this.archive=memoryDir?createArchiveStore(path.join(memoryDir,'memory-archive.json')):null;this.tidyState=memoryDir?createTidyState(path.join(memoryDir,'memory-tidy.json')):null;this.backupDir=memoryDir?path.join(memoryDir,'memory-backups'):null;
    this.tidyTimer=null;this.tidyTask=null;this.tidyController=null;this.tidyFailedAt=0;this.tidyIdleMs=TIDY_LIMITS.idleMs;
    // 小本子的日记（data/diary.json）：一次只写一篇，按排队的顺序。diaryPending 是排着和正在写的日子，diaryFailed 是这次服务运行里
    // 没写成的日子（写成了就拿掉），diaryStop 在关掉日记、清空和停止服务时放弃排着的。
    this.diary=diaryPath?createDiaryStore(diaryPath):null;this.diaryChain=Promise.resolve();this.diaryPending=new Set();this.diaryFailed=new Set();this.diaryStop=new AbortController();
    // 陪你专注的记录（data/focus.json）：页面计时，到点或提前结束时交来一次；这里不调用模型。
    this.focus=focusPath?createFocusStore(focusPath):null;
    // 天气（weather.mjs）：按设置里的所在城市查，结果只留在内存里，跟着这个服务的时钟过期。weatherGreetedOn 是已经在问候里提醒过天气的那一天。
    this.weather=createWeather({...(weather?.fetch?{fetch:weather.fetch}:{}),...(weather?.urls?{urls:weather.urls}:{}),now:()=>this.now().getTime()});this.weatherGreetedOn='';
    // 睡前的晚安（goodnight.mjs）：每次道晚安的时刻记在 data/goodnight.json；nightAsked 是已经在问候里问过“昨晚睡得好吗”的那一晚，nightTask 是正在说的晚安或故事。
    // recentNights、recentStories 是最近几次模型说的晚安和讲的故事，下一次请她换个说法、换个故事。
    this.nights=goodnightPath?createNightStore(goodnightPath):null;this.nightAsked='';this.nightTask=null;this.recentNights=[];this.recentStories=[];
    this.nightTimeoutMs=GOODNIGHT_LIMITS.nightTimeoutMs;this.storyTimeoutMs=GOODNIGHT_LIMITS.storyTimeoutMs;
    // 提醒和待办（data/reminders.json，reminders.mjs）：reminderTask 是正在做的那一次到点检查；noteWrites 是正往哪段对话里写她的提醒（写完前那段对话先不开始新的一轮，
    // 也不删）；todoGreetingDay 是已经决定过今天的问候提不提待办的那一天；random 只有测试会换。reminderChannels 是送达方式，见下面“提醒和待办”一节。
    this.reminders=remindersPath?createReminderStore(remindersPath,{redact:this.redact}):null;this.reminderTask=null;this.noteWrites=new Map();this.todoGreetingDay='';this.random=Math.random;
    this.reminderTimeoutMs=REMINDER_LIMITS.timeoutMs;
    // 第一次见面的引导（onboarding.mjs，状态在 data/onboarding.json）：最后那句话最多等 onboardingTimeoutMs。
    this.onboarding=onboardingPath?createOnboardingStore(onboardingPath):null;this.onboardingTimeoutMs=ONBOARDING_LIMITS.timeoutMs;
    // 最近两天（recent.mjs）：上一段对话的摘要缓存在 data/recent.json；recentTasks 是正在写的摘要，recentTimers 是等对话停下来再写的定时器。
    // recentGreetingDay：已经掷过今天第一次问候要不要从“最近两天”说起的那一天。
    this.recent=recentPath?createRecentStore(recentPath):null;this.recentTasks=new Map();this.recentTimers=new Map();this.recentGreetingDay='';
    // 时间感（recent.mjs）：absenceSaidOn 是已经在开场问候里说过“好久不见”的那一天，那天的聊天不再带那一行；只在内存里。
    this.absenceSaidOn='';
    // 她自己的小日子（life.mjs）：每天每种人设一份，存在 data/life.json。lifeTasks 是正在写的（按“日子|人设”），lifeFailed 是没写成的时刻（retryMs 内不再试），
    // lifeGreetingDay 是已经掷过今天的问候要不要从小日子说起的那一天。
    this.life=lifePath?createLifeStore(lifePath):null;this.lifeTasks=new Map();this.lifeFailed=new Map();this.lifeGreetingDay='';
    // 我们的回忆（moments.mjs）：data/moments.json。momentsTask 是正在认的那一次，momentsCheckedAt 是上一次认完的时刻（不是 force 时一分钟内不再认），
    // momentGreetingDay 是已经掷过今天的问候要不要从回忆说起的那一天。
    this.moments=momentsPath?createMomentStore(momentsPath):null;this.momentsTask=null;this.momentsCheckedAt=0;this.momentGreetingDay='';
    // 她会察觉你最近的状态（week.mjs）：每天一份“最近一周的你”，存在 data/week.json。weekTasks 是正在整理的（按日子），weekFailed 是没整理成的时刻
    // （retryMs 内不再试），weekGreetingDay 是已经掷过今天的问候要不要顺口关心一句的那一天；weekAsked 是她刚在哪段对话里说起过（{conversationId, date}），
    // 对方在那段对话里的下一句要是“没有啦”这类话，就请她别再追问。
    this.week=weekPath?createWeekStore(weekPath):null;this.weekTasks=new Map();this.weekFailed=new Map();this.weekGreetingDay='';this.weekAsked=null;
    // 特别的日子送你一张画（gifts.mjs）：data/gifts.json，一天一张；giftTask 是正在画的那一次，giftStop 在停止服务时放弃。drawingEndpoint 只给测试把画画接口
    // 换成假的服务（浏览器验收的模型是中转站的写法，不能画），启动入口不传。
    this.gifts=giftsPath?createGiftStore(giftsPath):null;this.giftTask=null;this.giftStop=new AbortController();this.drawingEndpoint=String(drawingEndpoint||'');
    this.reminderChannels=[{name:'conversation',deliver:(item,delivery)=>this.remindInConversation(item,delivery)},{name:'page',deliver:async()=>({})}];
    this.active=new Map();this.syncing=new Map();this.started=false;this.startReport=null;this.releaseLease=null;this.starting=null;
    this.jobs=new Map();this.channels=new Map();this.repairs=new Map();this.repairTasks=new Set();this.revision=0;this.maxConcurrentRuns=3;this.stopping=false;this.deleting=new Map();
    this.contextConfig={window:131072,reserve:16384,enabled:true};
    // 开场问候：生成了、还没等到用户回复的问候（按标识），上次打招呼的时间，最近说过的几句，以及正在生成的那一次。
    // specialGreetedOn 是已经在问候里说过特别日子的那一天（YYYY-MM-DD），只在内存里。
    this.greetings=new Map();this.lastGreetingAt=0;this.recentGreetings=[];this.greetingTask=null;this.greetingStop=new AbortController();this.specialGreetedOn='';
    this.greetingIntervalMs=GREETING_LIMITS.intervalMs;this.greetingTimeoutMs=GREETING_LIMITS.timeoutMs;
  }
  // 视图里的上下文用量要按当前配置的窗口换算；服务读到配置时（状态接口、保存设置、每次运行）更新这里。
  // 长期记忆的开关也记在这里：回复进行中关掉记忆时，这一轮结束后不再整理。日记的开关同样：排着的日记写之前再看一眼。
  rememberConfig(config){if(Number.isSafeInteger(config?.contextWindow)){this.contextConfig={window:config.contextWindow,reserve:config.compactionReserveTokens||16384,enabled:config.compaction!==false};this.memoryEnabled=config.memory!==false;this.diaryEnabled=config.diary!==false;this.remindersEnabled=config.reminders!==false;}}
  start(){
    if(this.starting)return this.starting;
    this.starting=(async()=>{
      this.releaseLease=acquireRuntimeLease(this.appPath+'.lock');
      this.store.recoverInterruptedRuns();
      const reports=[];
      for(const descriptor of this.registry.list()){
        if(!descriptor.available)continue;
        try{reports.push(await importNativeHistory({store:this.store,registry:this.registry,backendId:descriptor.id}));}
        catch{reports.push({backendId:descriptor.id,failures:1,unavailable:true});for(const mapping of this.store.mappings({backendId:descriptor.id}))this.store.markMappingSyncError(mapping.id,'执行后端暂不可用，仍可阅读应用历史。');}
      }
      // Only the backend's official recovery settles interrupted execution.
      for(const mapping of this.store.mappings({needsSync:true})){
        if(!mapping.checkpointRef?.operationId)continue;
        try{
          const interruptedOperation=mapping.checkpointRef.operationId;
          await this.registry.get(mapping.backendId).recoverSession({nativeSessionId:mapping.nativeSessionId});await this.reconcile(mapping.conversationId);
          const interrupted=this.store.runsForConversation(mapping.conversationId).find(run=>run.nativeRunId===interruptedOperation);
          if(interrupted&&!['done','truncated'].includes(interrupted.status))this.store.finishRun(interrupted.id,{status:'interrupted',note:'服务中断，已恢复原生会话中保存的内容'});
        }catch{this.store.markMappingSyncError(mapping.id,'原生检查点恢复暂不可用，历史已保留。');}
      }
      this.started=true;this.startReport={reports};return this.startReport;
    })();return this.starting;
  }
  resolveId(id){return this.store.conversation(id)?.id||this.store.findNative('pi',id)?.conversationId||id;}
  list(options){return this.store.list(options);}
  concurrency(limit=this.maxConcurrentRuns){return {limit,active:this.active.size};}
  // 被明确停止（或出错、中断）的那条回复，供引导型打断引用；不属于该会话或仍在运行的一律不给。
  stoppedReply(conversationId,runId){
    const id=this.resolveId(conversationId),run=this.store.run(runId);
    if(!run||run.conversationId!==id||!['stopped','error','interrupted'].includes(run.status))return null;
    const row=this.store.view(id).messages.find(message=>message.runId===runId&&message.role==='assistant');
    return row?{content:String(row.content||'')}:null;
  }
  // 先停下、再发：这段对话的最后一条是被明确停止的回复时，给出它停下前说到的内容（出错、中断的不算）。
  stoppedBefore(conversationId){
    const id=this.resolveId(conversationId),last=this.store.conversation(id)?this.store.view(id).messages.at(-1):null;
    return last?.role==='assistant'&&last.status==='stopped'?{runId:last.runId,content:String(last.content||'')}:null;
  }
  // 重新生成 / 编辑的前置检查，给 HTTP 层直接回错误用（不经过 cleanError）。同一 requestId 已经有运行记录时说明替换已经做过，按重放处理。
  replaceTarget(conversationId,messageId,requestId){
    const id=this.resolveId(conversationId);
    if(requestId&&(this.jobs.has(requestId)||this.store.run(requestId)))return {replayed:true};
    if(!this.store.conversation(id))return {status:404,error:'这段对话不存在，可能已被删除。'};
    if(this.deleting.has(id))return {status:409,error:'这段对话正在删除，请稍后再试。'};
    if(this.active.has(id)||[...this.jobs.values()].some(job=>job.conversationId===id))return {status:409,error:'这段对话正在回复，请先停止或等待完成。'};
    if(!this.store.turnBoundary(id,messageId))return {status:404,error:'要替换的消息已不存在，请刷新后重试。'};
    if(typeof this.registry.get(this.store.conversation(id).backendId).navigateBefore!=='function')return {status:501,error:'当前执行后端不支持重新生成或编辑。'};
    return {ok:true};
  }
  // 先让 Pi 回到那条用户消息之前，再删应用库里这一轮及之后的记录。先原生后应用：导航失败时对话原样保留。
  async replaceTurn(conversationId,messageId,adapter){
    const boundary=this.store.turnBoundary(conversationId,messageId);
    if(!boundary)throw problem(409,'要替换的消息已不存在，请刷新后重试。');
    if(typeof adapter.navigateBefore!=='function')throw Object.assign(problem(501,'当前执行后端不支持重新生成或编辑。'),{code:'REPLACE_UNSUPPORTED'});
    const mapping=this.store.mapping(conversationId);
    if(mapping?.watermark)await adapter.navigateBefore({nativeSessionId:mapping.nativeSessionId,entryId:boundary.sourceEntryId,previousEntryId:boundary.previousEntryId});
    const pruned=this.store.pruneFrom(conversationId,boundary.seq);this.notifySnapshot(conversationId);return pruned;
  }
  async startRun(options){
    const refsOf=blocks=>(Array.isArray(blocks)?blocks:[]).filter(block=>block?.type==='attachment').map(block=>block.ref).join('\n');
    await this.start();if(this.stopping)throw problem(503,'服务正在停止，暂不接收新任务。');
    const conversationId=this.resolveId(options.conversationId),requestId=options.requestId||`r_${randomUUID()}`,searchEnabled=options.searchEnabled===true,thinking=options.thinking===true;
    this.redact.add(options.config.apiKey);const text=this.redact(options.message),backendId=options.backendId||this.store.conversation(conversationId)?.backendId||'pi',attachmentRefs=refsOf(options.content);
    const pending=this.jobs.get(requestId);
    if(pending){if(pending.conversationId!==conversationId||pending.text!==text||pending.backendId!==backendId||pending.searchEnabled!==searchEnabled||pending.thinking!==thinking||pending.attachmentRefs!==attachmentRefs)throw problem(409,'请求标识已用于另一条消息或联网设置。');return {...await pending.admitted,replayed:true};}
    const saved=this.store.run(requestId);
    if(saved){
      const data=this.store.view(saved.conversationId),user=data.messages.find(row=>row.runId===requestId&&row.role==='user'),assistant=data.messages.find(row=>row.runId===requestId&&row.role==='assistant');
      if(saved.conversationId!==conversationId||saved.backendId!==backendId||user?.content!==text||refsOf(user?.structuredContent)!==attachmentRefs||(assistant?.search?.enabled===true)!==searchEnabled||(assistant?.thinking?.enabled===true)!==thinking)throw problem(409,'请求标识已用于另一条消息或联网设置。');
      return {sessionId:conversationId,runId:requestId,backendId,model:saved.model,userMessageId:user.id,assistantMessageId:assistant?.id,status:saved.status,replayed:true};
    }
    let admit,rejectAdmission;
    const job={conversationId,text,backendId,searchEnabled,thinking,attachmentRefs,admitted:new Promise((resolve,reject)=>{admit=resolve;rejectAdmission=reject;})};
    this.jobs.set(requestId,job);
    // The service owns this promise. HTTP connections only observe it.
    job.finished=this.run({...options,conversationId,requestId,searchEnabled,thinking,signal:undefined,onEvent:event=>{if(event.type==='meta')admit({...event,status:'running'});}}).catch(error=>{rejectAdmission(error);throw error;}).finally(()=>this.jobs.delete(requestId));
    void job.finished.catch(()=>{});
    return job.admitted;
  }
  project(id,execution){
    const data=this.store.view(id),active=this.active.get(id);
    // 正在思考的运行：把实时的思考过程叠加到这一轮的回复上（结束后以存下的块为准）。
    if(active?.runId&&active.thinking){const message=data.messages.find(row=>row.id===active.assistantMessageId);if(message)message.thinking={enabled:true,text:active.thinking.text(),...(active.thinking.startedAt?{startedAt:active.thinking.startedAt}:{}),...(active.thinking.endedAt?{endedAt:active.thinking.endedAt}:{}),live:!active.thinking.endedAt};}
    if(active?.runId){const message=data.messages.find(row=>row.id===active.assistantMessageId);if(message&&typeof active.text==='string'){message.content=active.text;message.structuredContent=[{type:'text',text:active.text},...(message.structuredContent||[]).filter(block=>block.type!=='text')];}}
    const runId=active?.runId||data.messages.at(-1)?.runId||null,run=runId?this.store.run(runId):null,syncPending=!active&&data.busy;
    if(syncPending)for(const message of data.messages)if(['running','streaming','cancelling'].includes(message.status)){message.status='interrupted';message.note='执行已结束，应用历史正在等待对账；重新打开可重试。';}
    const usage=this.store.mapping(id)?.checkpointRef?.context,settings=this.contextConfig;
    // 这段对话还有一轮的长期记忆在后台整理：页面据此等它结束，再在那条回复下面显示记下了什么。
    const memoryPending=[...this.memoryTasks].findLast(([,entry])=>entry.conversationId===id)?.[0]||null;
    const context=Number.isSafeInteger(usage?.used)?{tokens:usage.used,window:settings.window,percent:Math.min(100,Math.round(usage.used/settings.window*100)),threshold:settings.window-settings.reserve,compactions:Number.isSafeInteger(usage.compactions)?usage.compactions:0,compaction:settings.enabled}:null;
    return {...data,context,busy:Boolean(active),syncPending,runId,runStatus:syncPending?'sync_pending':run?.status||'idle',revision:++this.revision,execution:execution||{available:true,backendId:data.conversation.backendId},...(memoryPending?{memoryPending}:{})};
  }
  async executionStatus(id){
    const conversation=this.store.conversation(id),mapping=this.store.mapping(id);if(!conversation)throw problem(404,'找不到这段对话。');
    try{return {...await this.registry.get(conversation.backendId).probeSession({nativeSessionId:mapping.nativeSessionId}),backendId:conversation.backendId};}
    catch{return {available:false,backendId:conversation.backendId,reason:'当前执行后端不可用，仍可阅读历史。'};}
  }
  async subscribe(id,listener){
    await this.start();id=this.resolveId(id);await this.repairOnRead(id);const execution=await this.executionStatus(id);
    let channel=this.channels.get(id);if(!channel){channel={listeners:new Set(),timer:null};this.channels.set(id,channel);}
    const entry={listener,execution};channel.listeners.add(entry);
    const unsubscribe=()=>this.dropSubscriber(id,channel,entry);
    // No await between registering and reading the current projection: this
    // synchronous boundary is the app-to-HTTP snapshot/event handoff.
    try{const view=this.project(id,execution);listener({type:'snapshot',...view});if(!view.busy)listener(this.terminalEvent(id,view));}
    catch(error){unsubscribe();throw error;}
    return unsubscribe;
  }
  terminalEvent(id,view,error){
    const run=view.runId?this.store.run(view.runId):null;
    return {type:error||view.syncPending||run?.status==='error'?'error':'done',sessionId:id,runId:view.runId,revision:view.revision,status:view.runStatus,...(error||run?.error||view.syncPending?{message:this.redact(error?.message||run?.error||'执行结果尚未完成历史同步，正在重试对账。')}:{})};
  }
  dropSubscriber(id,channel,entry){channel.listeners.delete(entry);if(!channel.listeners.size){clearTimeout(channel.timer);if(this.channels.get(id)===channel)this.channels.delete(id);}}
  notifySnapshot(id){
    const channel=this.channels.get(id);if(!channel)return;
    for(const entry of [...channel.listeners])try{entry.listener({type:'snapshot',...this.project(id,entry.execution)});}catch{this.dropSubscriber(id,channel,entry);}
  }
  updateLive(id,runId,text){
    const active=this.active.get(id);if(!active||active.runId!==runId||active.text===text)return;
    active.text=text;const channel=this.channels.get(id);if(!channel)return;
    for(const entry of [...channel.listeners])try{entry.listener({type:'progress',sessionId:id,runId,text,revision:++this.revision});}catch{this.dropSubscriber(id,channel,entry);}
    if(!channel.listeners.size)return;
    if(!channel.timer){channel.timer=setTimeout(()=>{channel.timer=null;this.notifySnapshot(id);},120);channel.timer.unref();}
  }
  // 没有新文字、只有思考过程时也要把快照推给页面；和实时文字共用 120 毫秒的节流。
  scheduleSnapshot(id){const channel=this.channels.get(id);if(!channel||!channel.listeners.size||channel.timer)return;channel.timer=setTimeout(()=>{channel.timer=null;this.notifySnapshot(id);},120);channel.timer.unref();}
  notifyTerminal(id,error){
    if(this.active.has(id)){this.notifySnapshot(id);return;}
    const channel=this.channels.get(id);if(!channel)return;clearTimeout(channel.timer);channel.timer=null;
    for(const entry of [...channel.listeners])try{const view=this.project(id,entry.execution);entry.listener({type:'snapshot',...view});entry.listener(this.terminalEvent(id,view,error));}catch{this.dropSubscriber(id,channel,entry);}
  }
  async repairOnRead(id){
    if(this.active.has(id)||this.deleting.has(id))return;const mapping=this.store.mapping(id);if(!mapping?.needsSync)return;
    try{await this.reconcile(id);}catch{}
    finally{if(!this.active.has(id))try{await this.registry.get(mapping.backendId).closeSession({nativeSessionId:mapping.nativeSessionId});}catch{}}
  }
  queueRepair(id,attempt=0){
    if(this.stopping||this.deleting.has(id)||this.repairs.has(id)||attempt>=3)return;
    const timer=setTimeout(()=>{const task=(async()=>{
      this.repairs.delete(id);if(this.stopping||this.active.has(id))return;
      const mapping=this.store.mapping(id);
      try{await this.reconcile(id);this.notifyTerminal(id);}
      catch{this.queueRepair(id,attempt+1);}
      finally{if(mapping&&!this.active.has(id))try{await this.registry.get(mapping.backendId).closeSession({nativeSessionId:mapping.nativeSessionId});}catch{}}
    })();this.repairTasks.add(task);void task.finally(()=>this.repairTasks.delete(task)).catch(()=>{});},[1000,2500,5000][attempt]);timer.unref();this.repairs.set(id,timer);
  }
  requestCancel(execution,reason){
    execution.controller.abort(reason);
    execution.cancelTask??=Promise.resolve().then(()=>execution.adapter.cancel({nativeSessionId:execution.mapping.nativeSessionId,runId:execution.nativeRunId||execution.runId})).catch(()=>{});
    return execution.cancelTask;
  }
  async view(id){
    id=this.resolveId(id);await this.repairOnRead(id);const execution=await this.executionStatus(id);return this.project(id,execution);
  }
  async reconcile(conversationId){
    if(this.deleting.has(conversationId))throw problem(409,'这段对话正在删除，请稍后再试。');
    if(this.syncing.has(conversationId))return this.syncing.get(conversationId);
    const job=(async()=>{
      const mapping=this.store.mapping(conversationId);if(!mapping)throw problem(404,'找不到后端会话映射。');
      try{const snapshot=await this.registry.get(mapping.backendId).readSnapshot({nativeSessionId:mapping.nativeSessionId,afterSeq:mapping.watermark?.entrySeq||0});return this.store.reconcile(snapshot,{conversationId});}
      catch(error){this.store.markMappingSyncError(mapping.id,'原生会话尚未同步，将在下次启动或继续前重试。');throw error;}
    })();this.syncing.set(conversationId,job);try{return await job;}finally{this.syncing.delete(conversationId);}
  }
  async run({conversationId,backendId,requestId,message,modelMessage,content,images,config,signal,onEvent,searchEnabled=false,thinking=false,call=false,replace=null,greetingId=null}){
    searchEnabled=searchEnabled===true;
    await this.start();conversationId=this.resolveId(conversationId);this.redact.add(config.apiKey);this.rememberConfig(config);
    if(this.stopping)throw problem(503,'服务正在停止，暂不接收新任务。');
    if(this.deleting.has(conversationId))throw problem(409,'这段对话正在删除，请稍后再试。');
    // 她的提醒正写进这段对话：等它写完再开始这一轮（写一句话，很快）。
    if(this.noteWrites.has(conversationId))await this.noteWrites.get(conversationId);
    let conversation=this.store.conversation(conversationId);
    const adapter=this.registry.get(conversation?.backendId||backendId||'pi');
    if(searchEnabled&&adapter.descriptor.capabilities.webSearch!==true)throw problem(400,'当前执行后端尚未接入联网搜索，请关闭联网后重试。');
    if(searchEnabled&&config.webSearch===false)throw problem(400,`现在接的${config.providerName||'模型服务'}没有联网搜索，请关闭联网后重试。`);
    thinking=thinking===true;if(thinking&&adapter.descriptor.capabilities.thinking!==true)throw problem(400,'当前执行后端不支持深度思考，请关闭后重试。');
    if(conversation&&backendId&&backendId!==conversation.backendId)throw problem(409,'请创建分支后再更换执行后端。');
    if(this.active.has(conversationId))throw problem(409,'本轮仍在回复，请先停止或等待完成。');
    this.maxConcurrentRuns=config.maxConcurrentRuns||3;
    if(this.active.size>=this.maxConcurrentRuns)throw Object.assign(problem(429,`同时生成已达到上限（${this.maxConcurrentRuns} 个），请等待现有任务完成或明确停止其中一项。`),{code:'CONCURRENCY_LIMIT'});
    // 这条消息交给哪个模型（routing.mjs）：闲聊走快模型，认真帮忙、深度思考、联网和带附件时走主模型。这一轮的配置 turn 换上选中的模型，
    // 记进运行记录、告诉页面、交给执行后端；记忆整理照旧用 config（主模型）。
    const attached=(Array.isArray(content)?content:[]).filter(block=>block?.type==='attachment').length+(Array.isArray(images)?images.length:0);
    const route=chooseRoute({text:message,attachments:attached,thinking,search:searchEnabled,config}),turn=routedConfig(config,route);
    if(!conversation)conversation=this.store.createConversation({id:conversationId,backendId:adapter.descriptor.id,backendVersion:adapter.descriptor.version,nativeSessionId:randomUUID(),model:turn.model,title:Array.from(message.replace(/\s+/g,' ').trim()).slice(0,42).join('')}).conversation;
    const mapping=this.store.mapping(conversationId),controller=new AbortController();let resolveFinished;
    const execution={controller,finished:new Promise(resolve=>{resolveFinished=resolve;}),adapter,mapping,runId:requestId,text:''};this.active.set(conversationId,execution);
    const abort=()=>{void this.requestCancel(execution,signal?.reason);};if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
    let runRecord=null,text='',checkpointAt=0,storageFailed=false,executed=false,watch=null,terminalError=null;
    const timeout=setTimeout(()=>{void this.requestCancel(execution,Object.assign(new Error('回复等待超时，请稍后重试。'),{code:'TIMEOUT'}));},config.timeoutMs);timeout.unref();
    try{
      const cleanMessage=this.redact(message);
      // Reconcile before execution; a missing checkpoint must never silently
      // create a replacement native session for an existing application thread.
      const existingView=this.store.view(conversationId);let opened=false;
      if(existingView.messages.length){
        if(conversation.sourceConversationId&&!mapping.watermark){const seeded=await adapter.createSession({nativeSessionId:mapping.nativeSessionId,title:conversation.title,seedMessages:existingView.messages});this.store.bindSourceEntries(conversationId,seeded.bindings||[],conversation.backendId);}
        const probe=await adapter.probeSession({nativeSessionId:mapping.nativeSessionId});if(!probe.available)throw new BackendUnavailable(probe.reason);await adapter.recoverSession({nativeSessionId:mapping.nativeSessionId});await this.reconcile(conversationId);
      }
      else{
        // 新对话：这段对话有还没写过的开场问候时，先把它作为种子写进原生会话，再写进应用库并绑定到那条原生条目，模型的上下文里也就有了这句问候。
        const opening=this.greetingFor(greetingId,conversationId);
        const seeded=await adapter.createSession({nativeSessionId:mapping.nativeSessionId,title:conversation.title,seedMessages:opening?[{id:opening.messageId,role:'assistant',content:opening.text,structuredContent:[{type:'text',text:opening.text}],createdAt:opening.createdAt}]:[]});
        const binding=opening&&(seeded?.bindings||[]).find(item=>item.messageId===opening.messageId);
        if(binding){this.store.addGreeting(conversationId,{messageId:opening.messageId,text:opening.text,persona:opening.persona,model:opening.model,createdAt:opening.createdAt,sourceEntryId:binding.sourceEntryId,sourceSeq:binding.sourceSeq,gift:opening.gift||null});opening.used=true;opened=true;
          if(opening.gift&&this.gifts)void this.gifts.put(opening.gift.date,{conversationId,messageId:opening.messageId}).catch(()=>{});}
      }
      const logicalId=requestId||`r_${randomUUID()}`;
      // 重新生成、编辑：替换之前先记下原来那条消息的原话和那一轮整理过记忆没有（这次服务运行里整理过，或者回复上记着记下了什么），
      // 原话没变、整理过的，这一轮说完不再整理（rememberTurn）。认不出来（比如服务重启过、那一次什么都没记下）就照常整理。
      let repeat=null;
      if(replace?.messageId&&!this.store.run(logicalId)){
        const old=this.store.view(conversationId).messages.find(row=>row.id===replace.messageId&&row.role==='user');
        if(old?.runId)repeat={text:String(old.content||''),extracted:this.memoryDone.has(old.runId)||this.store.memoryNote(old.runId).length>0};
        await this.replaceTurn(conversationId,replace.messageId,adapter);
      }
      // 时间感（recent.mjs）：这段对话里这一轮之前的最后一条消息（谁说的都算，开场问候和到点提醒那句也算；重新生成、编辑时是被替换那一轮之前的），
      // 和对方在所有对话里的最后一条消息。要在这一轮的消息写进库之前取。
      const previousAt=this.store.lastMessageAt(conversationId),lastSaid=this.store.lastUserMessage();
      // 夜里别条条都催睡觉（goodnight.mjs 的 sleepNote）：这段对话里这一轮之前她最近说过的几条（开场问候也算），同样在写进库之前取。
      const hers=this.store.view(conversationId).messages.filter(row=>row.role==='assistant'&&String(row.content||'').trim()).slice(-URGE_LIMITS.replies);
      const begun=this.store.beginRun({conversationId,runId:logicalId,clientRequestId:logicalId,backendId:conversation.backendId,model:turn.model,text:cleanMessage,content:Array.isArray(content)?content:undefined,searchEnabled,thinkingEnabled:thinking});runRecord=begun.run;execution.runId=runRecord.id;
      execution.assistantMessageId=begun.assistantMessage.id;
      onEvent?.({type:'meta',sessionId:conversationId,backendId:conversation.backendId,runId:runRecord.id,userMessageId:begun.userMessage.id,assistantMessageId:begun.assistantMessage.id,model:turn.model,route:route.route,protocol:config.protocol});
      if(begun.reused){
        if(!finalStatuses.has(runRecord.status))throw problem(409,'这条请求仍在执行，请等待或停止。');
        const saved=this.store.view(conversationId).messages.find(row=>row.runId===runRecord.id&&row.role==='assistant');
        if(['done','truncated'].includes(runRecord.status))return {text:saved?.content||'',truncated:runRecord.status==='truncated',replayed:true,runId:runRecord.id};
        throw problem(409,'这条请求已停止或失败；再次发送会创建新的运行。');
      }
      executed=true;
      if(adapter.watchSession){watch=await adapter.watchSession({nativeSessionId:mapping.nativeSessionId,config:turn,onSnapshot:snapshot=>{if(snapshot.nativeRunId===(execution.nativeRunId||runRecord.id)&&typeof snapshot.streamingText==='string')this.updateLive(conversationId,runRecord.id,snapshot.streamingText);}});}
      // 追加在系统提示后的内容：当前本机时间（特别的日子里补一句“今天是××”），设了所在城市时下面一行今天的天气，今天陪用户专注过的话再一行，
      // 以及长期记忆（按设置里的开关）。人设取这条消息发出时读到的 PERSONA，所以切换从下一条消息生效。
      // 提醒和待办开着时（REMINDERS），再加上现在有的提醒和待办、没提过的错过的提醒（reminders.mjs 的 reminderLines），这一轮的工具拿到这段对话的提醒服务。
      const now=this.now(),today=await this.specialDays({memory:config.memory!==false,now});
      const remindersOn=Boolean(this.reminders)&&config.reminders!==false;let reminderItems=[];if(remindersOn){try{reminderItems=await this.reminders.list();}catch{}}
      // 主动跟进（memory.mjs）：记忆开着、今天还没问够、离上一次问过了一阵时，近况安排里到了日子的一件写成“待跟进”，这一轮说完就算问过了。
      let followUp=null;if(config.memory!==false&&this.memory){try{followUp=nextFollowUp(await this.memory.list(),now,{gap:true});}catch{}}
      // 最近两天（recent.mjs）：放在“待跟进”后面，同一件事不提两遍；上一段对话的摘要还没写好时这一轮不等，在后台写。
      const recent=await this.recentNote({config,now,exclude:conversationId,followUp});
      // 她自己的小日子（life.mjs）：放在“最近两天”后面。今天这种人设的还没写好时这一轮不等，在后台写；对方在认真提问、请她帮忙的这一轮不带。
      const serious=seriousTurn({text:message,attachments:attached,thinking,search:searchEnabled}),life=await this.lifeToday({config,now});
      // 我们的回忆（moments.mjs）：某一条的周年那天，或者隔几天一次，放在小日子后面一行“可以提起的回忆”；认真提问、请她帮忙的这一轮不带。
      const recall=serious?null:await this.momentToRecall({now});
      // 她会察觉你最近的状态（week.mjs）：放在回忆后面一行“最近一周的你”；今天的还没整理好时这一轮不等，在后台整理。认真提问、请她帮忙的这一轮不带。
      // 她刚说起过、对方这一句是“没有啦”这类话时，这一轮换成请她别再追问的一行（weekNote）。
      const asked=this.weekAsked?.conversationId===conversationId?this.weekAsked:null;if(asked)this.weekAsked=null;
      const week=await this.weekToday({config,now}),weekNote=week?.text&&!serious?await this.weekNote({week,asked,message:cleanMessage,now}):{line:'',offered:false};
      // 时间感（recent.mjs）：紧接在当前时间下面。这段对话隔了 3 小时以上再接着聊时一行“上一条消息是在……”；对方好几天没来（最后一条消息在大前天或更早）、
      // 今天还没在开场问候里说过、这一轮也不是在回那句问候时，一行“好久不见”（开场问候关着或这次没打招呼时，那天第一轮聊天就是这一轮）。
      const gap=gapLine({previousAt:this.storedAt(previousAt,now),now}),lastAt=this.storedAt(lastSaid?.at,now);
      const absence=lastSaid&&!opened&&this.absenceSaidOn!==localDateOf(now)&&absenceLine({lastAt,now})?absenceChatNote(absenceLine({lastAt,now,summary:await this.summaryText(lastSaid.conversationId,config)}),{serious}):'';
      // 夜里她最近几小时里已经催过睡觉、休息：多一行，请她这一轮别再催。接在整段的最后（长期记忆后面，离对话最近），快模型更听得进去：
      // 2026-10-12 凌晨实测（快模型，开着长期记忆，每次一段问候加五轮闲聊）：催过之后又催，没有这一行时 63%，接在最后 18%。
      const sleep=sleepNote({said:hers.filter(row=>now.getTime()-this.storedAt(row.createdAt,now)<=URGE_LIMITS.withinMs).map(row=>row.content),now});
      // 打电话（页面的“打电话”，call）：这一轮对方的话是说出来、认成字的，她的话会念给对方听：放在最前面一行 CALL_NOTE。
      const systemContext=await buildSystemContext({store:this.memory,enabled:config.memory!==false,now,today:specialDayLine(today.days),notes:[call===true?CALL_NOTE:'',gap,absence,await this.weatherNote(config,now),focusLine(focusOn(await this.focusSessions(),localDateOf(now))),...(remindersOn?reminderLines(reminderItems,now.getTime()):[]),followUp?followUpLine(followUp):'',recent,serious?'':lifeLine(life),recall?recallLine(recall,now):'',weekNote.line,route.route==='fast'?fastStyleNote(config.persona):''],message:cleanMessage})+(sleep?`\n\n${sleep}`:'');
      // 画画开着（config.drawing，只有硅基流动）时，这一轮的工具拿到画画服务（drawing.mjs），停止这一轮时正在画的也一起停。
      const toolContext={conversationId,...(remindersOn?{reminders:this.reminderService(conversationId)}:{}),...(config.drawing===true&&this.uploads?{drawing:this.drawingService(config,controller.signal)}:{})};
      const result=await adapter.run({nativeSessionId:mapping.nativeSessionId,runId:runRecord.id,message:modelMessage?this.redact(modelMessage):cleanMessage,images:Array.isArray(images)?images:[],config:turn,searchEnabled,thinking,systemContext,persona:config.persona,toolContext,signal:controller.signal,onEvent:event=>{
        if(event.type==='search'){
          try{this.store.saveSearch(runRecord.id,event.search);this.notifySnapshot(conversationId);}
          catch(error){storageFailed=true;void this.requestCancel(execution);throw error;}
        }
        if(event.type==='tool'){
          try{this.store.saveToolCall(runRecord.id,{...event.tool,label:this.toolLabels?.get(event.tool.name)});this.notifySnapshot(conversationId);}
          catch(error){storageFailed=true;void this.requestCancel(execution);throw error;}
        }
        // 思考过程：按段累积（工具调用时可能有多段），结束一段就存一次；存不进去不影响本轮，对账时会从原生记录补上文字。
        if(event.type==='thinking'){
          const live=execution.thinking||(execution.thinking={segments:[],startedAt:null,endedAt:null,text(){return this.segments.map(item=>item.trim()).filter(Boolean).join('\n\n');}});
          if(event.phase==='start'){live.segments.push('');live.startedAt??=event.at;live.endedAt=null;}
          else if(event.phase==='delta'){if(!live.segments.length)live.segments.push('');live.segments[live.segments.length-1]+=event.delta;}
          else if(event.phase==='end'){if(!live.segments.length)live.segments.push('');if(event.text)live.segments[live.segments.length-1]=event.text;live.endedAt=event.at;try{this.store.saveThinking(runRecord.id,{text:live.text(),startedAt:live.startedAt,endedAt:live.endedAt});}catch{}}
          this.scheduleSnapshot(conversationId);
        }
        // 压缩标记写不进去不影响本轮，对账时会从原生记录补上。
        if(event.type==='compaction'){try{this.store.saveCompaction(runRecord.id,event.compaction);this.notifySnapshot(conversationId);}catch{}}
        if(event.type==='started'){execution.nativeRunId=event.nativeRunId;this.store.bindNativeRun(runRecord.id,event.nativeRunId);}
        if(event.type==='text_delta'){
          text+=event.text;
          this.updateLive(conversationId,runRecord.id,text);
          if(Date.now()-checkpointAt>=500){try{this.store.checkpointRun(runRecord.id,{text});checkpointAt=Date.now();}catch(error){storageFailed=true;void this.requestCancel(execution);throw error;}}
          onEvent?.({type:'delta',text:event.text,runId:runRecord.id});
        }
      }});
      if(storageFailed)throw new Error('应用历史保存失败');
      this.updateLive(conversationId,runRecord.id,result.text||text);
      await this.reconcile(conversationId);
      this.store.finishRun(runRecord.id,{status:result.truncated?'truncated':'done',note:result.truncated?'已达到本次输出长度上限，可以发送“继续”。':''});
      if(!result.truncated)this.rememberTurn({conversationId,runId:runRecord.id,config,adapter,repeat});
      this.scheduleSummary(conversationId,config);
      // 这一轮的系统提示里提过的错过的提醒：记下提过了，以后不再提。
      const missed=reminderItems.filter(item=>item.status==='missed'&&!item.noted).map(item=>item.id);
      if(missed.length)void this.reminders.mark(missed,'noted').catch(()=>{});
      // 这一轮请她问了的那件事：记下问过了。
      if(followUp)void this.memory.markAsked([followUp.id],this.now().getTime()).catch(()=>{});
      // 她在这一轮里说起了今天的小日子：记下说过了，之后系统提示里那一行改成“对方问起再说”。
      if(life&&!serious&&!life.sharedAt&&mentionsLife(result.text,life.items))void this.life.mark(life.date,life.persona,{sharedAt:this.now().getTime(),sharedVia:'chat'}).catch(()=>{});
      // 她在这一轮里提起了那条回忆：记下提过了，这一天系统提示里那一行改成“对方问起再说”。再把已有的记录认一遍（第一次见面、今天是生日或节日……），
      // 一分钟内不重复认。
      if(recall&&!recall.told&&mentionsMoment(result.text,recall.moment,{anniversary:recall.anniversary}))void this.moments.markRecalled(recall.moment.id,this.now().getTime()).catch(()=>{});
      // 她在这一轮里说起了“最近一周的你”：记下说过了（这一天那一行改成“不要再提”），对方在这段对话里的下一句要是“没有啦”，就请她别再追问。
      if(weekNote.offered&&mentionsWeek(result.text,week)){void this.week.mentioned(week.date,this.now().getTime()).catch(()=>{});this.weekAsked={conversationId,date:week.date};}
      void this.refreshMoments({config});
      return {...result,runId:runRecord.id,sessionId:conversationId};
    }catch(error){
      terminalError=error;
      if(runRecord&&executed&&!storageFailed){
        try{
          await this.reconcile(conversationId);
          const saved=this.store.run(runRecord.id);
          const timedOut=controller.signal.reason?.code==='TIMEOUT',note=timedOut?'回复等待超时，请稍后重试。':controller.signal.aborted?'已停止生成':this.redact(error.message);
          if(!['done','truncated'].includes(saved.status))this.store.finishRun(runRecord.id,{status:controller.signal.aborted&&!timedOut?'stopped':'error',...(text?{text}:{}),error:controller.signal.aborted&&!timedOut?'':note,note});
        }catch{this.store.markMappingSyncError(mapping.id,'执行结果尚未写入应用历史，将在下次启动或继续前重试。');}
      }
      if(storageFailed){this.store.markMappingSyncError(mapping.id,'应用历史保存失败，等待原生记录对账。');throw new Error('应用历史未能保存，请检查磁盘后重新打开对话。');}
      throw error;
    }finally{
      clearTimeout(timeout);signal?.removeEventListener('abort',abort);await execution.cancelTask;watch?.unsubscribe();
      try{await adapter.closeSession({nativeSessionId:mapping.nativeSessionId});}catch{}
      this.active.delete(conversationId);resolveFinished();
      // 定期整理在这一轮结束、不再算“正在回答”以后再安排（memory-tidy.mjs）。
      this.scheduleTidy(config);
      if(runRecord){const saved=this.store.run(runRecord.id);const settled=saved&&finalStatuses.has(saved.status);const error=settled?(saved.status==='error'?new Error(saved.error||terminalError?.message):null):terminalError||new Error('应用历史尚未完成同步，请重新打开对话重试对账。');this.notifyTerminal(conversationId,error);if(!settled)this.queueRepair(conversationId);}
    }
  }
  // 每轮正常回答完成后，在后台让模型从这一轮整理关于用户的长期记忆：不阻塞本轮，也不影响聊天，失败就放弃这一次。
  // 用户原文取应用库里的（不含文档正文和打断说明），附件只交文件名。整理按完成的顺序一次一个，后一次能看到前一次的结果。
  // repeat：重新生成、编辑时原来那条消息的原话和那一轮整理过没有（run 里替换之前记下的）。
  // 用哪个模型：“整理记忆用快模型”开着（MEMORY_FAST_MODEL）时和开场问候一样走 backgroundModel，快模型找不到、被限流时那一次由供应方包装改用主模型。
  rememberTurn({conversationId,runId,config,adapter,repeat=null}){
    if(!this.memory||config.memory===false||this.memoryEnabled===false||this.stopping||typeof adapter.complete!=='function')return;
    // 这是对话里的第一条用户消息、前面有开场问候时，把问候也交给整理请求，让它知道用户这句话在回答什么（比如问面试结果时回的“过了”）。
    // previous 是她紧挨着这句话之前说的那条（开场问候、上一条回复、到点提醒时说的话），用来认这句话是不是在回答她的问题。
    let user,reply,opening='',previous='';
    try{
      const rows=this.store.view(conversationId).messages;user=rows.find(row=>row.runId===runId&&row.role==='user');reply=rows.findLast(row=>row.runId===runId&&row.role==='assistant');
      const first=rows.findIndex(row=>row.role==='user');if(user&&rows[first]===user)opening=String(rows.slice(0,first).find(row=>row.greeting)?.content||'');
      const at=rows.indexOf(user);if(at>0&&rows[at-1].role==='assistant')previous=String(rows[at-1].content||'');
    }catch{return;}
    if(!user||reply?.status!=='done')return;
    const turn={user:String(user.content||''),reply:String(reply.content||''),attachments:(user.structuredContent||[]).filter(block=>block?.type==='attachment').map(block=>block.name||'附件'),...(opening?{greeting:opening}:{})};
    // 没有信息量的一轮（只有应答、笑、寒暄、表情）和重新生成时已经整理过的原话不发请求（memory.mjs 的 worthRemembering）。不建任务，
    // 页面等“她记住了”时马上拿到“没有改动”。
    if(!worthRemembering({user:turn.user,attachments:turn.attachments,previous,repeat}).extract){this.memoryHandled(runId);return;}
    const controller=new AbortController(),entry={conversationId,controller},limit=Math.min(config.timeoutMs||180000,90000);
    entry.task=this.memoryChain.then(async()=>{
      if(controller.signal.aborted||this.memoryEnabled===false)return [];
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(limit)]);
      const changes=await extractMemories({store:this.memory,turn,source:{conversationId,messageId:user.id,runId},now:this.now(),signal,complete:request=>adapter.complete({config,...(config.memoryFast===false?{}:backgroundModel(config)),...request,purpose:'memory'})});
      if(!signal.aborted)this.memoryHandled(runId);
      if(changes.length){try{this.store.saveMemoryNote(runId,changes);}catch{}this.notifySnapshot(conversationId);}
      // 我们的回忆：整理时模型标出来的好消息（moments.mjs 的 goodNewsMoment）记进去，日子是这一轮。
      const good=this.moments?changes.map(change=>change.moment?goodNewsMoment({...change,conversationId},this.now().getTime()):null).filter(Boolean):[];
      if(good.length){try{await this.moments.addMany(good,{now:this.now().getTime()});}catch{}}
      return changes;
    }).catch(()=>[]).finally(()=>{if(this.memoryTasks.get(runId)===entry)this.memoryTasks.delete(runId);});
    this.memoryChain=entry.task;this.memoryTasks.set(runId,entry);
  }
  // 记下这一轮整理过了（或者不用整理）：重新生成时不再整理同一句话。最多记 memoryDoneMax 个，先记的先忘。
  memoryHandled(runId){this.memoryDone.delete(runId);this.memoryDone.add(runId);for(const id of this.memoryDone){if(this.memoryDone.size<=this.memoryDoneMax)break;this.memoryDone.delete(id);}}
  // 关掉记忆、清空记忆或停止服务时，排队中和进行中的整理都放弃，不再写入。
  stopMemoryTasks(){for(const entry of this.memoryTasks.values())entry.controller.abort();this.tidyController?.abort();}
  // 页面等某一轮的记忆整理结束（最多 timeoutMs 毫秒），拿到这一轮记下的改动；没有在整理的直接回答。
  async memoryResult(runId,timeoutMs=60000){
    const entry=this.memoryTasks.get(runId);
    if(entry){let timer;await Promise.race([entry.task,new Promise(resolve=>{timer=setTimeout(resolve,timeoutMs);timer.unref?.();})]);clearTimeout(timer);}
    return {runId,pending:this.memoryTasks.has(runId),changes:this.store.memoryNote(runId)};
  }
  // 记忆页看到的内容：最近更新的在前；来源对话还在时带上标题，删掉了就标出来。prompt 是带进对话的字数和放不下的条数。
  // 有可以问的日子的近况安排多一个 followUp：due 今天可以问了，asked 问过了，later 还没到日子（memory.mjs 的 followUpOf）。
  async memoryView({enabled=true}={}){
    const items=this.memory?await this.memory.list():[],{used,omitted}=memoryPromptLines(items),now=this.now();
    const sourceOf=source=>{if(!source)return null;const conversation=this.store.conversation(source.conversationId);return {...source,exists:Boolean(conversation),title:conversation?.title||''};};
    // 定期整理：归档的（小本子里看，新的在前）、上一次整理的记录和整理前的备份（记忆页里可以恢复）。
    let archive=[],tidy=null,backups=[];
    if(this.archive){try{archive=(await this.archive.list()).map(item=>({id:item.id,content:item.content,category:item.category,when:item.when||null,archivedAt:Number(item.archivedAt)||0,reason:item.reason||''}));}catch{}}
    if(this.tidyState){try{const state=await this.tidyState.get();tidy=state.lastAt?state:null;}catch{}}
    if(this.backupDir){try{backups=await listBackups(this.backupDir);}catch{}}
    return {enabled,items:newestFirst(items).map(item=>({...item,source:sourceOf(item.source),...(item.followUpOn?{followUp:followUpOf(item,now)}:{})})),limits:{items:MEMORY_LIMITS.items,chars:MEMORY_LIMITS.chars,promptChars:MEMORY_LIMITS.promptChars},categories:Object.entries(MEMORY_CATEGORIES).map(([id,label])=>({id,label})),prompt:{chars:used,omitted},archive,tidy,backups};
  }
  // ---- 定期整理 ----
  // 每轮说完后重新计时：安静 tidyIdleMs 以后整理一次；记忆多到 soonItems 条时不等安静，排在这一轮的记忆整理后面就整理。一天最多一次（tidyMemories 里核对）。
  scheduleTidy(config){
    if(!this.memory||!this.archive||config.memory===false||this.stopping)return;
    clearTimeout(this.tidyTimer);
    this.tidyTimer=setTimeout(()=>{this.tidyTimer=null;void this.tidyMemories({config}).catch(()=>{});},this.tidyIdleMs);this.tidyTimer.unref?.();
    void this.memory.list().then(items=>{if(items.length>=TIDY_LIMITS.soonItems)void this.tidyMemories({config}).catch(()=>{});},()=>{});
  }
  // 整理一次：今天还没整理过、没有在回答、记忆不少于 minItems 条时（force 跳过这几条，只给测试和评测用），排在每轮的记忆整理后面，
  // 用设置里的模型（要求准确，不换快模型）请模型给出合并、更新、归档，核对后先备份再写进去，记下这一次的结果。失败了一小时内不再试。
  tidyMemories({config,force=false}={}){
    if(!this.memory||!this.archive||config.memory===false||this.memoryEnabled===false||this.stopping)return Promise.resolve({tidied:false,reason:'off'});
    if(this.tidyTask)return this.tidyTask;
    const controller=new AbortController();
    const task=this.memoryChain.then(async()=>{
      const now=this.now(),date=localDateOf(now),state=await this.tidyState.get();
      if(!force&&state.lastDate===date)return {tidied:false,reason:'today'};
      if(!force&&(this.active.size||Date.now()-this.tidyFailedAt<TIDY_LIMITS.retryMs))return {tidied:false,reason:'busy'};
      const items=await this.memory.list();
      if(!force&&items.length<TIDY_LIMITS.minItems)return {tidied:false,reason:'few'};
      let adapter;try{adapter=this.registry.get('pi');}catch{return {tidied:false,reason:'unavailable'};}
      if(typeof adapter.complete!=='function')return {tidied:false,reason:'unavailable'};
      this.redact.add(config.apiKey);
      let plan;
      try{
        const reply=await adapter.complete({config,...tidyRequest(items,now),maxTokens:TIDY_LIMITS.maxTokens,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(TIDY_LIMITS.timeoutMs)]),purpose:'memory-tidy'});
        plan=reply.truncated?{merge:[],update:[],archive:[]}:parseTidy(reply.text,items);
      }catch(error){this.tidyFailedAt=Date.now();return {tidied:false,reason:'failed',error:error.message};}
      if(controller.signal.aborted||this.stopping)return {tidied:false,reason:'stopped'};
      let backup='',done={merged:[],updated:[],archived:[]};
      if(planSize(plan)){backup=await backupMemory({dir:this.backupDir,memoryFile:this.memory.file,archiveFile:this.archive.file,at:Date.now()});done=await this.memory.tidy(plan,{archive:this.archive,at:Date.now(),maxShare:TIDY_LIMITS.maxShare});}
      const result={merged:done.merged.length,updated:done.updated.length,archived:done.archived.length,before:items.length,...(backup?{backup}:{})};
      await this.tidyState.put({lastDate:date,lastAt:now.getTime(),result});
      return {tidied:true,...done,result};
    }).finally(()=>{if(this.tidyTask===task){this.tidyTask=null;this.tidyController=null;}});
    this.memoryChain=task.catch(()=>{});this.tidyTask=task;this.tidyController=controller;
    return task;
  }
  // 记忆页的“恢复到这一份”：换回那一份备份（恢复之前先把现在的也备份一份）。正在整理时先停下。
  async restoreMemoryBackup(name){
    if(!this.memory||!this.archive)throw Object.assign(new Error('长期记忆没有打开。'),{status:409});
    this.stopMemoryTasks();await Promise.allSettled([this.tidyTask,...[...this.memoryTasks.values()].map(entry=>entry.task)]);
    return restoreBackup({dir:this.backupDir,name,store:this.memory,archive:this.archive,at:Date.now()});
  }
  // 清空全部记忆时，归档和整理前的备份一起清掉（清空后无法恢复）。
  async clearMemoryExtras(){
    if(this.archive)await this.archive.replace([]);
    if(this.backupDir)await rm(this.backupDir,{recursive:true,force:true});
  }
  // ---- 开场问候 ----
  // 打开一段新的空对话时祢豆子先说的一两句。只暂存在内存里：用户发出第一条消息时（run 的 greetingId）才连同这条消息写进历史，
  // 没回复就留着直到过期，重启服务就没了。同一段对话只生成一次；整个服务 greetingIntervalMs（3 小时）内只打一次招呼；
  // 关掉 GREETING、没配置好、正在停止或生成失败、超时都不打招呼，不影响聊天。
  publicGreeting(item){return {id:item.id,text:item.text,persona:item.persona,createdAt:item.createdAt,messageId:item.messageId,...(item.gift?{gift:{id:item.gift.ref.slice(7),caption:giftCaption(item.gift),kind:item.gift.kind,date:item.gift.date}}:{})};}
  forgetOldGreetings(now=Date.now()){
    for(const [id,item] of this.greetings)if(item.used||now-item.createdAt>GREETING_LIMITS.keepMs)this.greetings.delete(id);
    for(const id of [...this.greetings.keys()].slice(0,Math.max(0,this.greetings.size-GREETING_LIMITS.items)))this.greetings.delete(id);
  }
  // 发第一条消息时找这段对话还没写过的问候；标识不对、属于别的对话、已经写过或过期的一律不要。
  greetingFor(greetingId,conversationId){
    if(typeof greetingId!=='string'||!greetingId)return null;
    this.forgetOldGreetings();const item=this.greetings.get(greetingId);
    return item&&!item.used&&item.sessionId===conversationId?item:null;
  }
  async greet({sessionId,config,signal}){
    await this.start();
    if(config.greeting===false)return {greeting:null,reason:'off'};
    if(!config.ready)return {greeting:null,reason:'config'};
    if(this.stopping)return {greeting:null,reason:'stopping'};
    const id=this.resolveId(sessionId);this.forgetOldGreetings();
    if(this.store.conversation(id)&&this.store.view(id).messages.length)return {greeting:null,reason:'started'};
    const known=[...this.greetings.values()].find(item=>item.sessionId===id);
    if(known)return {greeting:this.publicGreeting(known)};
    if(this.greetingTask)return {greeting:null,reason:'busy'};
    if(Date.now()-this.lastGreetingAt<this.greetingIntervalMs)return {greeting:null,reason:'recent'};
    let adapter;try{adapter=this.registry.get('pi');}catch{return {greeting:null,reason:'unavailable'};}
    if(typeof adapter.complete!=='function')return {greeting:null,reason:'unavailable'};
    this.redact.add(config.apiKey);
    const task=(async()=>{
      // 按现在的人设、本机时间和记忆（开着时）写一句；不开思考、不联网，最多等 greetingTimeoutMs。
      let items=[];if(config.memory!==false&&this.memory){try{items=await this.memory.list();}catch{}}
      // 特别的日子（生日、纪念日、节日）：当天第一次成功的问候就说这件事，之后的问候照常。说过的那天只记在内存里，重启服务后会再说一次。
      const now=this.now(),today=await this.specialDays({memory:config.memory!==false,now});
      const special=today.days.length&&this.specialGreetedOn!==today.date?today.days:[];
      // 天气：设了所在城市时，上下文里有今天的天气（晚上 20 点以后还有明天的）；有值得提醒的（下雨、降温、很冷、很热）而且今天还没在问候里
      // 提醒过，就顺口说一句，不然这次不提天气。昨晚道过晚安时，第二天第一次问候可以问一句昨晚睡得好不好。两件事都是问候说成了才算说过。
      const report=await this.weatherReport(config),place=placeOf(config),date=localDateOf(now);
      const advice=report&&this.weatherGreetedOn!==date?weatherAdvice({report,now}):'',night=await this.lastNight(now);
      // 主动跟进（memory.mjs）：近况安排里有到了日子、还没问过的事，而且今天还没问够，这次问候优先问这一件（一次只问一件），说成了就算问过了。
      // 这时不另给说起的方向，也不提待办。
      const followUp=config.memory!==false&&!special.length?nextFollowUp(items,now):null;
      // 最近两天（recent.mjs）：和这次要问的那件事说的是同一件事的句子拿掉；上一段对话的摘要还没写好时最多等一会儿。
      // 她自己的小日子（life.mjs）：今天这种人设的还没有时当场写，同样最多等一会儿（两件一起等）；上下文里带上那一行。
      // 我们的回忆（moments.mjs）：今天可以提起的那一条（本地读，不等）。最近一周的你（week.mjs）：今天的还没有时当场整理，同样最多等一会儿。
      // 特别的日子送你的画（gifts.mjs）：今天画好了、还没在问候里送出去的，这次问候告诉对方画了一张画送给对方，画跟着这句问候显示；还在画就等一会儿，等不到这次就不提（欢迎页上有小卡片）。
      const [recent,life,recall,week,gift]=await Promise.all([this.recentNote({config,now,exclude:id,followUp,wait:RECENT_LIMITS.greetingWaitMs}),this.lifeToday({config,now,wait:LIFE_LIMITS.greetingWaitMs}),this.momentToRecall({now}),this.weekToday({config,now,wait:WEEK_LIMITS.greetingWaitMs}),this.giftToday({config,now,wait:GIFT_LIMITS.greetingWaitMs})]);
      const giving=gift&&!gift.greetedAt?gift:null;
      // 时间感（recent.mjs）：对方最后一条消息在大前天或更早时，上下文里一行“你们上次聊天是……，已经 N 天没聊了”（缓存里有那段对话的摘要就带上聊到的事），
      // 这次问候说一句好久不见；特别的日子和要问的事照旧优先，好久不见顺带一句。这时不从最近两天、小日子、回忆、最近一周说起（不掷今天的那一次），也不提待办。
      const lastSaid=this.store.lastUserMessage(),lastAt=this.storedAt(lastSaid?.at,now);
      const absence=lastSaid&&absenceLine({lastAt,now})?absenceLine({lastAt,now,summary:await this.summaryText(lastSaid.conversationId,config)}):'';
      // 最近两天：今天第一次打招呼、有这一段时掷一次，多半（greetingShare）就从那里说起（问问后来怎么样了）；之后的问候照常随机，偶尔才从那里说起。
      let recentFirst=false;
      if(recent&&!special.length&&!followUp&&!absence&&this.recentGreetingDay!==date){this.recentGreetingDay=date;recentFirst=this.random()<RECENT_LIMITS.greetingShare;}
      // 她自己的小日子：还没在问候里从这里说起过、这次也没有更要紧的事（特别的日子、要问的事、从最近两天说起）时，一天掷一次（greetingShare），
      // 就从小日子里的一件说起；所以一天最多一次。没掷中的日子照常随机挑方向，只是不再请她随口编一件“自己刚才在做的事”。
      let lifeFirst=false;
      if(life&&!life.greetedAt&&!special.length&&!followUp&&!absence&&!recentFirst&&this.lifeGreetingDay!==date){this.lifeGreetingDay=date;lifeFirst=this.random()<LIFE_LIMITS.greetingShare;}
      // 我们的回忆：今天有可以提起的一条、今天还没提过、这次也没有更要紧的事时，一天掷一次（greetingShare，比小日子低），掷中就从这条回忆说起；
      // 这条回忆只在这时放进问候的上下文，问候不会自己翻出来说。
      let momentFirst=false;
      if(recall&&!recall.told&&!special.length&&!followUp&&!absence&&!recentFirst&&!lifeFirst&&this.momentGreetingDay!==date){this.momentGreetingDay=date;momentFirst=this.random()<MOMENT_LIMITS.greetingShare;}
      // 最近一周的你：今天还能提（有内容、今天还没说起过、带过的轮数没到上限、对方这几天没说过“没有啦”）、这次也没有更要紧的事时，一天掷一次
      // （greetingShare），掷中就顺口关心一句；这一行只在这时放进问候的上下文。
      let weekFirst=false;
      if(week?.text&&!special.length&&!followUp&&!absence&&!recentFirst&&!lifeFirst&&!momentFirst&&this.weekGreetingDay!==date){
        let lastDeclined=null;try{lastDeclined=await this.week.lastDeclined();}catch{}
        if(weekOffer(week,{now,lastDeclined})){this.weekGreetingDay=date;weekFirst=this.random()<WEEK_LIMITS.greetingShare;}
      }
      const context=await buildSystemContext({store:this.memory,enabled:config.memory!==false,now,today:specialDayLine(today.days),notes:[absence,report?weatherLine({city:place.city,report,now}):'',night?.line||'',recent,lifeLine(life),momentFirst?recallLine(recall,now):'',weekFirst?weekLine(week):'']});
      // 待办：有没做完的待办、今天还没决定过时掷一次，大约一半的日子顺口提一件；一天最多一次。从小日子、回忆或最近一周说起的这一次、好久不见的这一次不提，留给下一次问候。
      let todoRule='';
      if(!followUp&&!absence&&!lifeFirst&&!momentFirst&&!weekFirst&&this.reminders&&config.reminders!==false&&this.todoGreetingDay!==date){
        let todos=[];try{todos=(await this.reminders.list()).filter(item=>item.kind==='todo'&&item.status==='pending');}catch{}
        if(todos.length){this.todoGreetingDay=date;if(this.random()<0.5)todoRule=todoGreetingRule(todos);}
      }
      const request=greetingRequest({persona:config.persona,context,recent:this.recentGreetings,angle:special.length||followUp||absence||lifeFirst||momentFirst||weekFirst?'':recentFirst?RECENT_ANGLE:greetingAngle({memory:items.length>0,recent:Boolean(recent),life:Boolean(life)}),special:specialGreetingRule(special,config.persona),extra:[giving?giftGreetingRule(giving,config.persona):'',followUp?followUpGreetingRule(followUp):'',absence?absenceGreetingRule({persona:config.persona,secondary:special.length>0||Boolean(followUp)}):'',lifeFirst?lifeGreetingRule(life):'',momentFirst?recallGreetingRule(recall):'',weekFirst?weekGreetingRule(week):'',report?weatherGreetingRule(advice):'',night?LAST_NIGHT_RULE:'',todoRule]});
      const stops=[AbortSignal.timeout(this.greetingTimeoutMs),this.greetingStop.signal,...(signal?[signal]:[])];
      const reply=await adapter.complete({config,...backgroundModel(config),...request,maxTokens:GREETING_LIMITS.maxTokens,signal:AbortSignal.any(stops),purpose:'greeting'});
      const text=reply.truncated?'':cleanGreeting(reply.text,{redact:this.redact});
      if(!text||this.stopping)return null;
      if(special.length)this.specialGreetedOn=today.date;
      if(absence)this.absenceSaidOn=date;
      if(advice)this.weatherGreetedOn=date;
      if(night)this.nightAsked=night.night;
      if(followUp)try{await this.memory.markAsked([followUp.id],now.getTime());}catch{}
      // 从小日子说起的问候说成了，或者问候里本来就说到了：记下说过了（从这里说起的还记下问候用过了）。
      if(life&&(lifeFirst||!life.sharedAt&&mentionsLife(text,life.items)))try{await this.life.mark(life.date,life.persona,{sharedAt:now.getTime(),sharedVia:'greeting',...(lifeFirst?{greetedAt:now.getTime()}:{})});}catch{}
      // 从回忆说起的问候说成了：记下这条提过了，这一天聊天时系统提示里那一行改成“对方问起再说”。
      if(momentFirst)try{await this.moments.markRecalled(recall.moment.id,now.getTime());}catch{}
      // 顺口关心了一句的问候说成了：记下说过了；对方回的第一句要是“没有啦”，就请她别再追问。
      if(weekFirst){try{await this.week.mentioned(week.date,now.getTime());}catch{}this.weekAsked={conversationId:id,date:week.date};}
      const item={id:`g_${randomUUID()}`,sessionId:id,text,persona:config.persona==='demon'?'demon':'human',model:reply.model||config.model,createdAt:Date.now(),used:false};item.messageId=`m_${item.id}`;
      if(giving){item.gift={date:giving.date,kind:giving.kind,label:giving.label,ref:giving.ref,prompt:giving.prompt,shape:giving.shape,at:giving.at};try{await this.gifts.put(giving.date,{greetedAt:now.getTime()});}catch{}}
      this.greetings.set(item.id,item);this.lastGreetingAt=item.createdAt;this.recentGreetings=[...this.recentGreetings,text].slice(-3);
      return item;
    })();
    this.greetingTask=task;
    try{const item=await task;return item?{greeting:this.publicGreeting(item)}:{greeting:null,reason:'empty'};}
    catch{return {greeting:null,reason:signal?.aborted?'aborted':'failed'};}
    finally{if(this.greetingTask===task)this.greetingTask=null;}
  }
  // ---- 最近两天 ----
  // 系统提示和开场问候里的“最近两天”（recent.mjs）：有昨天、前天的日记就用日记；一篇都没有时，用上一段对话的摘要（不是这一段、最后一条消息
  // 在前天以后的那段）。摘要按对话缓存在 data/recent.json：缓存写到的就是那段对话的最后一条消息时直接用；还没有、或者那段对话后来又聊了的，
  // 在后台重写，wait 毫秒内写好就这一次用上（开场问候等一会儿），不然这一次不带。RECENT_DAYS 关着时是空的。
  async recentNote({config,now=this.now(),exclude=null,followUp=null,wait=0}){
    if(config.recentDays===false)return '';
    const {yesterday,before}=recentDays(now);let diary=[];
    if(this.diary){try{diary=(await this.diary.read()).entries.filter(entry=>entry.date===yesterday||entry.date===before);}catch{}}
    let summary=null;
    if(!diary.length&&this.recent){try{summary=await this.lastSummary({config,now,exclude,wait});}catch{}}
    return recentSection({diary,summary,now,followUp:followUp?.content||''});
  }
  // 时间感用的消息时刻。正式运行时服务的时钟（this.now）就是本机时钟，用的就是库里记的时刻。测试和评测会把服务的时钟拨到别的日子，而应用库里
  // 一边发一边记的消息是真实时钟记的：时钟拨到以后时，这些消息要跟着往后推同样多（不然刚说过的话看起来像是几天前说的）；拨到以前时，
  // 库里事先写好的以前的消息本来就是按那时候的日子写的，照原样用。
  storedAt(at,now=this.now()){return Number.isFinite(at)&&at>0?at+Math.max(0,now.getTime()-Date.now()):null;}
  // 时间感的“好久不见”顺带上次聊到的事：那段对话缓存里的摘要（可能写到的不是最后一条，也照样用），不为它发请求。RECENT_DAYS 关着时不带。
  async summaryText(id,config){if(config.recentDays===false||!this.recent||!id)return '';try{return (await this.recent.get(id))?.text||'';}catch{return '';}}
  async lastSummary({config,now,exclude,wait}){
    const from=dayRange(recentDays(now).before)[0];
    const last=(this.store.list({limit:5}).sessions||[]).find(item=>item.id!==exclude&&item.updatedAt>=from&&!this.active.has(item.id));
    if(!last)return null;
    const cached=await this.cachedSummary(last.id);if(cached)return cached;
    const task=this.summaryFor(last.id,config);if(!wait)return null;
    let timer;const late=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),wait);timer.unref?.();});
    try{return await Promise.race([task,late]);}finally{clearTimeout(timer);}
  }
  // 这段对话里能拿来写摘要的消息（说完了的问答），和缓存里写到最后一条的摘要。
  summaryRows(id){return this.store.view(id).messages.filter(row=>['user','assistant'].includes(row.role)&&!['streaming','running','pending'].includes(row.status)&&String(row.content||'').trim());}
  async cachedSummary(id){const last=this.summaryRows(id).at(-1),cached=last?await this.recent.get(id):null;return cached&&cached.upTo===last.id?cached:null;}
  // 请模型写一段对话的摘要（不开会话、不联网，能用快模型就用），同一段对话同时只写一次；写好存进缓存。失败、超时、写得不成样子都放弃这一次。
  summaryFor(id,config){
    if(!this.recent)return Promise.resolve(null);
    if(this.recentTasks.has(id))return this.recentTasks.get(id);
    const task=(async()=>{
      const cached=await this.cachedSummary(id);if(cached)return cached;
      const adapter=this.nightWriter(config),rows=this.summaryRows(id),last=rows.at(-1);
      if(!adapter||!last||!rows.some(row=>row.role==='user'))return null;
      this.redact.add(config.apiKey);
      const title=this.store.conversation(id)?.title||'',date=localDateOf(last.createdAt||this.now().getTime());
      const reply=await adapter.complete({config,...backgroundModel(config),...summaryRequest({title,rows,date}),maxTokens:RECENT_LIMITS.maxTokens,signal:AbortSignal.any([AbortSignal.timeout(RECENT_LIMITS.timeoutMs),this.greetingStop.signal]),purpose:'recent'});
      const text=reply.truncated?'':cleanSummary(this.redact(reply.text));
      return text&&!this.stopping?this.recent.put(id,{upTo:last.id,date,title,text}):null;
    })().catch(()=>null).finally(()=>this.recentTasks.delete(id));
    this.recentTasks.set(id,task);return task;
  }
  // 一段对话停下来 idleMs 以后，在后台先把它的摘要写好，下次开新对话、打招呼时就能直接用上。
  scheduleSummary(id,config){
    if(!this.recent||config.recentDays===false)return;
    clearTimeout(this.recentTimers.get(id));
    const timer=setTimeout(()=>{this.recentTimers.delete(id);if(!this.stopping)void this.summaryFor(id,config);},RECENT_LIMITS.idleMs);timer.unref?.();this.recentTimers.set(id,timer);
  }
  // ---- 她自己的小日子 ----
  // 今天（服务的时钟、本机日期）这种人设的那一份（life.mjs）。还没有时在后台写一份，wait 毫秒内写好就这一次用上（开场问候等一会儿），不然这一次不带，
  // 写好的留给下一次。HER_LIFE 关着、没有存储时是 null，什么请求都不发；读不出来也是 null，不影响聊天。
  async lifeToday({config,now=this.now(),wait=0}){
    if(!this.life||config.herLife===false)return null;
    const date=localDateOf(now),persona=personaOf(config.persona);
    let day=null;try{day=await this.life.get(date,persona);}catch{}
    if(day)return day;
    const task=this.writeLife({config,now,date,persona});
    if(!task||!wait)return null;
    let timer;const late=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),wait);timer.unref?.();});
    try{return await Promise.race([task,late]);}finally{clearTimeout(timer);}
  }
  // 写一份：按当前人设、季节、今天的天气（设了城市才有）、现在是什么时候、最近 7 天写过的和记忆（开着时，只用来避免矛盾），请模型写一两件
  // （执行后端的一次性请求，不开会话、不联网，能用快模型就用）。同一天同一种人设同时只写一次；没写成、写得不成样子的 retryMs 内不再试。
  writeLife({config,now,date,persona}){
    const key=`${date}|${persona}`;
    if(this.lifeTasks.has(key))return this.lifeTasks.get(key);
    if(Date.now()-(this.lifeFailed.get(key)||0)<LIFE_LIMITS.retryMs)return null;
    const adapter=this.nightWriter(config);if(!adapter)return null;
    const task=(async()=>{
      this.redact.add(config.apiKey);
      const report=await this.weatherReport(config),recent=await this.life.recent(date,persona);
      let memories='';if(config.memory!==false&&this.memory){try{memories=diaryMemories(await this.memory.list(),LIFE_LIMITS.memoryChars);}catch{}}
      const request=lifeRequest({persona,now,weather:lifeWeather(report),recent,memories});
      const reply=await adapter.complete({config,...backgroundModel(config),...request,maxTokens:LIFE_LIMITS.maxTokens,signal:AbortSignal.any([AbortSignal.timeout(LIFE_LIMITS.timeoutMs),this.greetingStop.signal]),purpose:'life'});
      const items=reply.truncated?[]:cleanLife(reply.text,{redact:this.redact});
      if(!items.length||this.stopping)throw new Error('没写成');
      return this.life.put({date,persona,items,createdAt:this.now().getTime()});
    })().catch(()=>{this.lifeFailed.set(key,Date.now());return null;}).finally(()=>this.lifeTasks.delete(key));
    this.lifeTasks.set(key,task);return task;
  }
  // ---- 我们的回忆 ----
  // 从已有的记录里认一遍（moments.mjs 的 detectMoments），只加还没有的；还没有 data/moments.json 时，这一次就是补录。同一时间只认一次
  // （force 时等正在认的那一次完了再认一遍，免得漏掉刚记下的），不是 force 时一分钟内不重复认（服务启动、每轮聊完、记下专注、道晚安、
  // 第一次见面做完、翻开小本子时都会叫它）。长期记忆关着时（config 没给就看上一次读到的开关）不从记忆里认生日和好消息。都是本地的，不调用模型。
  refreshMoments({config=null,force=false}={}){
    if(!this.moments||this.stopping)return Promise.resolve([]);
    if(this.momentsTask)return force?this.momentsTask.then(()=>this.refreshMoments({config,force:true})):this.momentsTask;
    if(!force&&Date.now()-this.momentsCheckedAt<60000)return Promise.resolve([]);
    const task=(async()=>{
      const state=await this.moments.read(),now=this.now(),memoryOn=config?config.memory!==false:this.memoryEnabled!==false;
      let items=[];if(memoryOn&&this.memory){try{items=await this.memory.list();}catch{}}
      let nights=[];if(this.nights){try{nights=await this.nights.list();}catch{}}
      let diary=[];if(this.diary){try{diary=(await this.diary.read()).entries;}catch{}}
      let guide=null;if(this.onboarding){try{guide=await this.onboarding.read();}catch{}}
      const first=this.store.firstConversation();
      const found=detectMoments({firstAt:first?.at??null,firstTitle:first?.title||'',onboardingAt:guide?.status==='done'?guide.at:null,chatTimes:this.store.userMessageTimes(0,now.getTime()+1),focus:await this.focusSessions(),nights,birthday:birthdayFrom(items),diary,memories:items,now});
      return this.moments.addMany(found,{now:now.getTime(),backfill:state.missing});
    })().catch(()=>[]).finally(()=>{this.momentsCheckedAt=Date.now();if(this.momentsTask===task)this.momentsTask=null;});
    this.momentsTask=task;return task;
  }
  // 给页面的（GET /api/moments）：先认一遍，再给时间线（按发生的先后）和藏起来的。来自对话的那几条带上那段对话现在的标题、还在不在（时间线上写“来自《标题》”）。
  async momentsView({config=null}={}){
    if(!this.moments)return momentsView({moments:[]});
    await this.refreshMoments({config,force:true});
    return this.momentsPage();
  }
  async momentsPage(){return momentsView(await this.moments.read(),{conversationOf:id=>this.store.conversation(id)});}
  // 小本子里手动记下一刻、删掉一条、藏起来或放回来；都回最新的时间线。
  // 从一条消息“记进回忆”（from:{conversationId,messageId}）：这条消息要还在那段对话里、已经说完（存进了历史）；日子是它说出来的那天，
  // 来源记成这段对话和这条消息，同一条只记一次（再记回 409“这句已经记进回忆了”）。标题、细节的长短和敏感内容的规矩和手动记的一样。
  async addMoment(input){
    if(!this.moments)throw problem(503,'这个服务没有“我们的回忆”。');
    let from=null;
    if(input?.from!==undefined&&input.from!==null){
      const conversationId=input.from?.conversationId,messageId=input.from?.messageId,valid=value=>typeof value==='string'&&/^[-a-zA-Z0-9_]{1,128}$/.test(value);
      if(!valid(conversationId)||!valid(messageId))throw problem(400,'这条消息的标识不对。');
      const message=this.store.conversation(conversationId)?this.store.message(conversationId,messageId):null;
      if(!message)throw problem(404,'这条消息已经不在了，可能那段对话删掉了，或者这一轮重新生成过。');
      if(!['done','truncated'].includes(message.status)||!String(message.content||'').trim())throw problem(409,'这条消息还没说完，等说完了再记。');
      from={conversationId,messageId,at:message.createdAt};
    }
    await this.moments.add({title:this.redact(String(input?.title??'')),detail:this.redact(String(input?.detail??'')),...(from?{from}:{date:input?.date})},this.now().getTime());
    return this.momentsPage();
  }
  async deleteMoment(id){if(!this.moments)throw problem(503,'这个服务没有“我们的回忆”。');await this.moments.remove(id);return this.momentsPage();}
  async hideMoment(id,hidden){if(!this.moments)throw problem(503,'这个服务没有“我们的回忆”。');await this.moments.setHidden(id,hidden);return this.momentsPage();}
  // ---- 她画的画 ----
  // 小本子第五页（GET /api/drawings）：应用历史里画好的画（app-history.mjs 的 drawings），从新到旧，图片文件已经不在的不列；一页 limit 张，
  // before 是上一页最后一张的位置（drawingKey），没有下一页时 next 是 null。描述截短到 DRAWING_VIEW.promptChars 个字。只读，不调用模型。
  async drawingsView({limit=DRAWING_VIEW.page,before=''}={}){
    const present=[],gifts=new Map();
    if(this.gifts){try{for(const gift of await this.gifts.list())if(gift.status==='done')gifts.set(gift.ref.slice(7),gift);}catch{}}
    const drawn=this.store.drawings(),seen=new Set(drawn.map(item=>item.id));
    // 送的画（gifts.mjs）还没跟着问候存进历史的：没有那条消息，用 gift_日子 当它的位置。
    for(const gift of gifts.values())if(!seen.has(gift.ref.slice(7)))drawn.push({id:gift.ref.slice(7),conversationId:null,messageId:`gift_${gift.date.replace(/-/g,'')}`,title:'',at:gift.at||Date.parse(gift.date),index:0,prompt:gift.prompt,shape:gift.shape});
    drawn.sort((a,b)=>b.at-a.at||(a.messageId<b.messageId?1:a.messageId>b.messageId?-1:0)||b.index-a.index);
    for(const item of drawn){
      if(this.uploads){try{await this.uploads.describe(item.id);}catch{continue;}}
      present.push(item);
    }
    const cursor=parseDrawingKey(before),start=cursor?present.findIndex(item=>afterDrawing(item,cursor)):0;
    const page=start<0?[]:present.slice(start,start+limit),last=page.at(-1),more=start>=0&&start+limit<present.length;
    return {items:page.map(item=>({id:item.id,date:localDateOf(item.at),at:item.at,conversationId:item.conversationId,messageId:item.messageId,title:item.title,prompt:clipText(item.prompt,DRAWING_VIEW.promptChars),shape:item.shape,...(gifts.has(item.id)?{gift:{kind:gifts.get(item.id).kind,caption:giftCaption(gifts.get(item.id))}}:{})})),next:more&&last?drawingKey(last):null,total:present.length,limits:{...DRAWING_VIEW}};
  }
  // 今天可以提起的那一条（moments.mjs 的 pickRecall）：某一条的周年那天，或者隔几天挑一条；今天新挑的记下来，这一天都用它。没有是 null。
  async momentToRecall({now=this.now()}={}){
    if(!this.moments)return null;
    let state;try{state=await this.moments.read();}catch{return null;}
    const pick=pickRecall({moments:state.moments,recall:state.recall,now});
    if(pick?.fresh){try{await this.moments.setRecall({dayAt:new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime(),id:pick.moment.id});}catch{}}
    return pick;
  }
  // ---- 她会察觉你最近的状态 ----
  // 今天（服务的时钟、本机日期）的“最近一周的你”（week.mjs）。还没有时在后台整理一份，wait 毫秒内整理好就这一次用上（开场问候等一会儿），
  // 不然这一次不带，留给下一次。YOUR_WEEK 关着、没有存储时是 null，什么请求都不发；读不出来也是 null，不影响聊天。text 为空是这一天“没有”。
  async weekToday({config,now=this.now(),wait=0}){
    if(!this.week||config.yourWeek===false)return null;
    const date=localDateOf(now);
    let day=null;try{day=await this.week.get(date);}catch{}
    if(day)return day;
    const task=this.writeWeek({config,now,date});
    if(!task||!wait)return null;
    let timer;const late=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),wait);timer.unref?.();});
    try{return await Promise.race([task,late]);}finally{clearTimeout(timer);}
  }
  // 整理一份：先在本地把最近 7 天（不含今天）的消息时间、道晚安的时刻、专注、日记和记忆里的近况（记忆开着时）算成几条事实（weekFacts）；
  // 最近聊得太少、没什么可看的，不发请求，记一份空的。不然请模型写一小段（执行后端的一次性请求，不带人设、不开会话、不联网，能用快模型就用）。
  // 同一天同时只整理一次；没整理成的 retryMs 内不再试。
  writeWeek({config,now,date}){
    if(this.weekTasks.has(date))return this.weekTasks.get(date);
    if(Date.now()-(this.weekFailed.get(date)||0)<WEEK_LIMITS.retryMs)return null;
    const task=(async()=>{
      const from=new Date(now.getFullYear(),now.getMonth(),now.getDate()-WEEK_LIMITS.days).getTime(),to=new Date(now.getFullYear(),now.getMonth(),now.getDate()+1).getTime();
      let memories=[];if(config.memory!==false&&this.memory){try{memories=await this.memory.list();}catch{}}
      let nights=[];if(this.nights){try{nights=await this.nights.list();}catch{}}
      let diary=[];if(this.diary){try{diary=(await this.diary.read()).entries;}catch{}}
      const facts=weekFacts({now,chatTimes:this.store.userMessageTimes(from,to),focus:await this.focusSessions(),nights,diary,memories});
      if(!weekWorthAsking(facts))return this.week.put({date,text:'',facts:facts.lines,createdAt:this.now().getTime()});
      const adapter=this.nightWriter(config);if(!adapter)throw new Error('没有可用的模型');
      this.redact.add(config.apiKey);
      const reply=await adapter.complete({config,...backgroundModel(config),...weekRequest(facts),maxTokens:WEEK_LIMITS.maxTokens,signal:AbortSignal.any([AbortSignal.timeout(WEEK_LIMITS.timeoutMs),this.greetingStop.signal]),purpose:'week'});
      if(reply.truncated||this.stopping)throw new Error('没整理成');
      return this.week.put({date,text:cleanWeek(reply.text,{redact:this.redact}),facts:facts.lines,createdAt:this.now().getTime()});
    })().catch(()=>{this.weekFailed.set(date,Date.now());return null;}).finally(()=>this.weekTasks.delete(date));
    this.weekTasks.set(date,task);return task;
  }
  // 这一轮聊天的那一行：她刚说起过、对方这一句是“没有啦”这类话时，记下对方说没有，换成请她别再追问的一行（接下来几天也不提）；今天已经说起过的，
  // 那一行留着但请她别再提；不然今天还能提（weekOffer）时带上，并记下又带了一轮（offered：这一轮她说起了才算说过）。
  async weekNote({week,asked,message,now}){
    if(asked?.date===week.date&&declinesWeek(message)){try{await this.week.declined(week.date,now.getTime());}catch{}return {line:WEEK_DECLINED_LINE,offered:false};}
    if(week.mentionedAt)return {line:weekLine(week,{told:true}),offered:false};
    let lastDeclined=null;try{lastDeclined=await this.week.lastDeclined();}catch{}
    if(!weekOffer(week,{now,lastDeclined}))return {line:'',offered:false};
    try{await this.week.offered(week.date);}catch{}
    return {line:weekLine(week),offered:true};
  }
  // ---- 特别的日子 ----
  // 今天是不是特别的日子（special-days.mjs）：用户的生日从长期记忆里认，记忆关着时不算；纪念日从历史里最早那段对话算起。读不出来的部分跳过。
  async specialDays({memory=true,now=this.now()}={}){
    let items=[];if(memory&&this.memory){try{items=await this.memory.list();}catch{}}
    let since=null;try{since=this.store.firstConversationAt();}catch{}
    return specialDaysOn({now,birthday:birthdayFrom(items),since});
  }
  // 给页面的（GET /api/today）：{date,days:[{kind,id,label,short}],text,now,lunar}，页面据此在欢迎页和状态小字里提一句、多飘些花瓣。
  // now 是服务的时钟（毫秒）：页面里按时刻算的东西（陪你专注的倒计时）跟着它走，测试把服务的时钟挪到哪，页面就到哪。
  // lunar 是今天的农历 {month,day,leap}（special-days.mjs 的 lunarDate，带着对 ICU 的修正）：页面背景的月亮按初几画月相。
  async today({memory=true}={}){const now=this.now();let lunar=null;try{lunar=lunarDate(civilDate(now));}catch{}return {...publicSpecialDays(await this.specialDays({memory,now})),now:now.getTime(),lunar};}
  // ---- 陪你专注 ----
  // 记录在 focus.mjs。读不出来时当作没有记录：聊天、写日记都不受影响。
  async focusSessions(){if(!this.focus)return [];try{return await this.focus.list();}catch{return [];}}
  // 给页面的（GET /api/focus）：今天和最近 7 天的次数和分钟数、这几天每一天的，以及时长的上下限。
  async focusView(){return {...focusSummary(this.focus?await this.focus.list():[],this.now()),limits:{minMinutes:FOCUS_LIMITS.minMinutes,maxMinutes:FOCUS_LIMITS.maxMinutes,keepSeconds:FOCUS_LIMITS.keepSeconds}};}
  // 页面交来一次专注（POST /api/focus/record）：按服务的时钟核对后记下；提前结束且不足 5 分钟的、已经记过的不记，照样回最新的统计。
  async recordFocus(input){
    if(!this.focus)throw problem(503,'这个服务没有专注记录。');
    const result=await this.focus.add(input,this.now().getTime());
    // 我们的回忆：第一次陪你专注、累计到多少次多少小时，记下这一次就认一遍。
    if(result.recorded)void this.refreshMoments({force:true});
    return {recorded:result.recorded,...(result.reason?{reason:result.reason}:{}),...await this.focusView()};
  }
  // ---- 天气 ----
  // 所在城市现在的天气（weather.mjs）。没设城市、WEATHER 关着、要不到时都是 null，从不抛错；聊天和问候最多等 waitMs，等不到这一次就不带。
  async weatherReport(config,{waitMs=WEATHER_LIMITS.waitMs}={}){const place=placeOf(config);if(!place)return null;try{return await this.weather.current(place,{waitMs});}catch{return null;}}
  // 聊天的系统提示里，时间那一行下面的一行天气；没有天气时是空的。
  async weatherNote(config,now=this.now()){const report=await this.weatherReport(config);return report?weatherLine({city:placeOf(config).city,report,now}):'';}
  // 给页面的（GET /api/weather）：开关、设好的城市和经纬度、那一小行天气（页面打开时等得起，最多等到请求超时）、刚才有没有查成，
  // 以及还没设城市时长期记忆里写着的所在城市（只用来在设置里问一句要不要用它，不会自己拿去查）。
  async weatherView(config){
    const enabled=config.weather!==false,place=placeOf({...config,weather:true});
    const report=enabled&&place?await this.weatherReport(config,{waitMs:WEATHER_LIMITS.timeoutMs+1000}):null;
    let suggestion='';if(!place&&config.memory!==false&&this.memory){try{suggestion=cityFromMemories(await this.memory.list());}catch{}}
    return {enabled,city:place?.city||'',latitude:place?.latitude??null,longitude:place?.longitude??null,weather:publicWeather({city:place?.city,report}),failed:Boolean(enabled&&place&&!report),suggestion};
  }
  // 设置里搜索城市：把输入的名字交给地名搜索，回候选的地点。
  searchPlaces(name){return this.weather.search(name);}
  // ---- 睡前的晚安 ----
  // 夜里（21:30 到次日 5:00）页面上点“晚安”：先记下这一晚道过晚安，再按当前人设、时间、记忆、今天的日子和天气说一两句；
  // 还可以讲一个睡前故事。都走执行后端的一次性请求（不开会话、不联网、不开思考），不写进聊天历史；没配置好、失败、超时或说得不成样子时，
  // 用 goodnight.mjs 里准备的句子。同一时间只说一件，第二件回 409。
  nightWriter(config){
    if(!config?.ready||this.stopping)return null;
    let adapter;try{adapter=this.registry.get('pi');}catch{return null;}
    return typeof adapter.complete==='function'?adapter:null;
  }
  async lastNight(now=this.now()){
    if(!this.nights)return null;
    let nights=[];try{nights=await this.nights.list();}catch{return null;}
    const note=lastNightNote(nights,now);
    return note&&note.night!==this.nightAsked?note:null;
  }
  async goodnight({config,signal,story=false}){
    await this.start();
    if(config.goodnight===false)throw problem(409,'晚安关着，先在设置的“她”这一页打开。');
    if(this.stopping)throw problem(503,'服务正在停止，暂不接收新任务。');
    const now=this.now();if(!isNight(now))throw problem(409,'晚上 9 点半以后才说晚安哦。');
    if(this.nightTask)throw problem(409,'她还在想上一句，请稍候。');
    const persona=personaOf(config.persona);
    const task=(async()=>{
      // 先记下来：模型没说成也算道过晚安。记不下来（磁盘出错）不影响说晚安。
      if(this.nights){try{if(story)await this.nights.told(now.getTime());else await this.nights.add(now.getTime());}catch{}}
      // 我们的回忆：第一次道晚安，记下以后认一遍。
      if(!story)void this.refreshMoments({config,force:true});
      let text='';const adapter=this.nightWriter(config);
      if(adapter){
        try{
          this.redact.add(config.apiKey);
          const today=await this.specialDays({memory:config.memory!==false,now}),report=await this.weatherReport(config),place=placeOf(config);
          const context=await buildSystemContext({store:this.memory,enabled:config.memory!==false,now,today:specialDayLine(today.days),notes:[report?weatherLine({city:place.city,report,now}):'']});
          const request=story?storyRequest({persona,context,recent:this.recentStories}):goodnightRequest({persona,context,advice:report?weatherAdvice({report,now}):'',recent:this.recentNights});
          const stops=[AbortSignal.timeout(story?this.storyTimeoutMs:this.nightTimeoutMs),this.greetingStop.signal,...(signal?[signal]:[])];
          const reply=await adapter.complete({config,...backgroundModel(config),...request,maxTokens:story?GOODNIGHT_LIMITS.storyTokens:GOODNIGHT_LIMITS.nightTokens,signal:AbortSignal.any(stops),purpose:'goodnight'});
          text=reply.truncated?'':(story?cleanStory:cleanGoodnight)(reply.text,{redact:this.redact});
          if(isSensitive(text))text='';
        }catch{text='';}
        if(text){if(story)this.recentStories=[...this.recentStories,text].slice(-3);else this.recentNights=[...this.recentNights,text].slice(-3);}
      }
      return text?{text,persona,source:'model'}:{text:pickLine((story?BEDTIME_STORIES:GOODNIGHT_LINES)[persona]),persona,source:'local'};
    })();
    this.nightTask=task;
    try{return {...await task,kind:story?'story':'goodnight',at:now.getTime()};}
    finally{if(this.nightTask===task)this.nightTask=null;}
  }
  // ---- 第一次见面的引导 ----
  // onboarding.mjs 放判断、写法和提示词；这里管状态、记进记忆和最后那句话。城市由页面用天气那一栏的接口保存（/api/weather/places、/api/settings）。
  // 什么时候出现：设置里点了“重新认识一下”，或者还没做过也没跳过、而且名字、城市、生日一样都不知道（所有账号共用一份）。
  async onboardingState(config){
    let state=null;try{state=this.onboarding?await this.onboarding.read():null;}catch{}
    let items=[];if(this.memory){try{items=await this.memory.list();}catch{}}
    const known=knownBasics({items,config});
    return {state,known,show:Boolean(this.onboarding)&&needsOnboarding({state,known})};
  }
  async onboardingView(config){
    const {state,known,show}=await this.onboardingState(config);
    return {show,again:state?.status==='again',memory:config.memory!==false,persona:personaOf(config.persona),known};
  }
  // 名字和生日记进长期记忆的“个人信息”，来源方式 onboarding；已经有一条说名字（或生日）的就改那一条。长期记忆关着时不记，说明为什么。
  async onboardingName(value,config){
    if(config.memory===false||!this.memory)throw problem(409,'长期记忆关着，名字先不记。可以在设置的“记忆”页打开长期记忆。');
    const {name,content}=nameContent(this.redact(String(value??'')));
    const item=await this.memory.remember({content,category:'identity',replace:isNameMemory},'onboarding');
    return {name,item};
  }
  async onboardingBirthday(input,config){
    if(config.memory===false||!this.memory)throw problem(409,'长期记忆关着，生日先不记。可以在设置的“记忆”页打开长期记忆。');
    const {content}=birthdayContent(input||{});
    const item=await this.memory.remember({content,category:'identity',replace:isBirthdayMemory},'onboarding');
    return {birthday:content,item};
  }
  // 结束：skipped 是“以后再说”，她说一句准备好的话；做完了就按当前人设、本机时间和刚才知道的事请模型说一句（不开会话、不联网、不开思考），
  // 没配置好、失败、超时或说得不成样子时用准备好的话。之后这份数据不再出现引导（直到再点“重新认识一下”）。
  async finishOnboarding({skipped=false}={},config){
    if(!this.onboarding)throw problem(503,'这个服务没有第一次见面的引导。');
    const persona=personaOf(config.persona),now=this.now();
    await this.onboarding.write(skipped?'skipped':'done',now.getTime());
    if(skipped)return {status:'skipped',line:LATER_LINES[persona],source:'local',persona};
    // 我们的回忆：第一次见面的引导做完了，可能就是“第一次见面”那一刻。
    void this.refreshMoments({config,force:true});
    let items=[];if(this.memory&&config.memory!==false){try{items=await this.memory.list();}catch{}}
    const known=knownBasics({items,config}),told={name:nameOf(known.name),city:known.city,birthday:known.birthday};
    const adapter=this.nightWriter(config);
    if(adapter){
      try{
        this.redact.add(config.apiKey);
        const context=await buildSystemContext({store:this.memory,enabled:config.memory!==false,now});
        const reply=await adapter.complete({config,...backgroundModel(config),...finishRequest({persona,context,told}),maxTokens:ONBOARDING_LIMITS.maxTokens,signal:AbortSignal.any([AbortSignal.timeout(this.onboardingTimeoutMs),this.greetingStop.signal]),purpose:'onboarding'});
        const text=reply.truncated?'':cleanGreeting(reply.text,{redact:this.redact});
        if(text)return {status:'done',line:text,source:'model',persona};
      }catch{}
    }
    return {status:'done',line:finishFallback({persona,name:told.name}),source:'local',persona};
  }
  // 设置里的“重新认识一下”：下次新对话再来一次，不管她已经知道了什么。
  async restartOnboarding(){
    if(!this.onboarding)throw problem(503,'这个服务没有第一次见面的引导。');
    await this.onboarding.write('again',this.now().getTime());
  }
  // ---- 提醒和待办 ----
  // reminders.mjs 放存储、工具和说法；这里管到点检查和送达。server.mjs 每 20 秒调一次 checkReminders（REMINDERS 关着时不调），启动时和打开开关时马上调一次：
  // 过了点 12 小时以内的送达（晚了两分钟以上的，她会说明晚了），更早的（服务那时没开着）记为错过，下次聊天时轻轻提一句。同一时间只做一次检查，一条一条送。
  // 送达：先按当前人设生成她要说的那句话（adapter.complete，失败就用准备好的句子），再交给每一种送达方式（reminderChannels）：conversation 把这句话写进对话，
  // 它决定这一条算不算送到；page 什么都不用做，页面自己来问（GET /api/reminders 的 unseen）。以后加手机推送时，在 reminderChannels 里加一种。
  // 工具拿到的画画服务：一轮一个，最多画 DRAWING_LIMITS.perTurn 张；画好的存进上传文件（server.mjs 交来的 this.uploads）。
  // 用量（server.mjs 交来的 this.usage）：接口画出来一张就记一张（这时已经计费）；没画出来的（比如没过审核）只记次数，不算钱。
  drawingService(config,signal){
    let drawn=0;
    return {draw:async params=>{
      if(drawn>=DRAWING_LIMITS.perTurn)throw new Error(`这一轮已经画了 ${DRAWING_LIMITS.perTurn} 张了，先让对方看看这几张吧。`);
      drawn++;let generated=false;
      try{return await drawPicture(config,params,{uploads:this.uploads,signal,onGenerated:()=>{generated=true;}});}
      finally{try{this.usage?.record({purpose:'drawing',provider:config.provider,model:config.imageModel,images:generated?1:0,billed:generated});}catch{}}
    }};
  }
  // ---- 特别的日子送你一张画（gifts.mjs）----
  // 现在的模型服务能不能画（不看“画画”开关）、这时画画用的配置、能不能画（看开关）。只有硅基流动能画；测试换成假的画画服务时照样能画。
  drawingSupported(config){return Boolean(this.drawingEndpoint)||PROVIDERS[config?.provider]?.drawing===true;}
  drawingConfig(config){return this.drawingEndpoint?{...config,baseUrl:this.drawingEndpoint,drawing:config.images!==false,imageModel:config.imageModel||PROVIDERS.siliconflow.imageModel}:config;}
  giftsReady(config){return config?.gifts!==false&&this.drawingConfig(config).drawing===true&&Boolean(this.gifts&&this.uploads);}
  // 今天要送的那张画：今天是送画的日子（你的生日、认识满 100 天、半年、每满一年、她的生日）、开关开着、能画时，还没画就在后台画（一个日子一张，
  // 没画成的隔 retryMs 以后再试一次，最多 attempts 次，再不行就算了）。wait 毫秒内等正在画的那一次（开场问候等一会儿）。画好了回那一条，不然是 null。
  async giftToday({config,now=this.now(),wait=0}={}){
    if(!config||!this.giftsReady(config)||this.stopping)return null;
    let today;try{today=await this.specialDays({memory:config.memory!==false,now});}catch{return null;}
    const occasion=giftOccasion(today.days);if(!occasion)return null;
    let gift=null;try{gift=await this.gifts.get(today.date);}catch{return null;}
    if(gift?.status==='done')return await this.giftThere(gift)?gift:null;
    if(!this.giftTask){
      const at=now.getTime(),busy=gift?.status==='drawing'&&at-(gift.triedAt||0)<GIFT_LIMITS.staleMs;
      if(gift&&(busy||gift.attempts>=GIFT_LIMITS.attempts||at-(gift.triedAt||0)<GIFT_LIMITS.retryMs))return null;
      const task=this.drawGift({config,date:today.date,occasion,now,attempts:(gift?.attempts||0)+1});this.giftTask=task;
      void task.finally(()=>{if(this.giftTask===task)this.giftTask=null;});
    }
    if(!wait)return null;
    let timer;const late=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),wait);timer.unref?.();});
    try{return await Promise.race([this.giftTask.then(item=>item?.status==='done'&&item.date===today.date?item:null,()=>null),late]);}finally{clearTimeout(timer);}
  }
  // 画一张：描述按日子、季节、人设和记忆里你喜欢的东西写（gifts.mjs 的 giftPrompt，不带名字、生日），先记下“正在画”，画好了记下那张画、在“我们的回忆”里加一条；
  // 没画成记下原因，什么都不说。画画接口给回图片时算一张（用量记在“画画”里）。
  async drawGift({config,date,occasion,now,attempts}){
    const persona=config.persona==='demon'?'demon':'human',drawing=this.drawingConfig(config);
    let likes=[];if(config.memory!==false&&this.memory){try{likes=giftLikes(await this.memory.list());}catch{}}
    const prompt=giftPrompt({occasion,persona,month:now.getMonth()+1,likes});let generated=false;
    try{
      await this.gifts.put(date,{kind:occasion.kind,occasion:occasion.id,label:occasion.label,persona,prompt,shape:'square',status:'drawing',attempts,triedAt:this.now().getTime(),error:''});
      const picture=await drawPicture(drawing,{prompt,shape:'square'},{uploads:this.uploads,signal:this.giftStop.signal,onGenerated:()=>{generated=true;}});
      const gift=await this.gifts.put(date,{status:'done',ref:`upload:${picture.id}`,at:this.now().getTime(),error:''});
      if(gift&&this.moments)void this.moments.addMany([{key:`gift:${date}`,kind:'gift',at:gift.at,title:'画了一张画送你',detail:`${giftCaption(gift)}：${giftSubject(gift.kind)}`,source:{type:'gift'},image:gift.ref}],{now:this.now().getTime()}).catch(()=>{});
      return gift;
    }catch(error){
      try{return await this.gifts.put(date,{status:'failed',error:this.redact(String(error?.message||error||'')).slice(0,200)});}catch{return null;}
    }finally{try{this.usage?.record({purpose:'drawing',provider:drawing.provider,model:drawing.imageModel,images:generated?1:0,billed:generated});}catch{}}
  }
  // 画好的那张图片还在不在（上传文件被删了就当没有）。
  async giftThere(gift){if(!this.uploads||!gift?.ref)return false;try{await this.uploads.describe(gift.ref.slice(7));return true;}catch{return false;}}
  // 给页面的今天那张（GET /api/gift）：欢迎页的小卡片在开场问候没把它送出去（关着、没打成）、还没看过时出现。不触发画画以外的请求。
  async giftView({config}){
    const gift=await this.giftToday({config});
    return {enabled:config?.gifts!==false,supported:this.drawingSupported(config),gift:gift?{date:gift.date,kind:gift.kind,label:gift.label,caption:giftCaption(gift),id:gift.ref.slice(7),shape:gift.shape,at:gift.at,greeted:Boolean(gift.greetedAt),seen:Boolean(gift.seenAt),conversationId:gift.conversationId,messageId:gift.messageId}:null};
  }
  // 在欢迎页的小卡片上看过了：记下，卡片不再出现（相册和回忆里还在）。
  async giftSeen({date}){
    if(!this.gifts)throw problem(404,'没有这张画。');
    const gift=typeof date==='string'?await this.gifts.get(date):null;if(gift?.status!=='done')throw problem(404,'没有这张画。');
    if(!gift.seenAt)await this.gifts.put(date,{seenAt:this.now().getTime()});
    return {ok:true};
  }
  // 工具拿到的提醒服务：设在这段对话里，时间按服务的时钟。
  reminderService(conversationId){
    const now=()=>this.now().getTime();
    return {now,list:()=>this.reminders.list(),setReminder:params=>this.reminders.addReminder({...params,conversationId},now()),addTodo:params=>this.reminders.addTodo({...params,conversationId},now()),end:params=>this.reminders.end(params,now())};
  }
  async checkReminders(config){
    if(!this.reminders||config?.reminders===false||this.stopping)return [];
    if(this.reminderTask)return this.reminderTask;
    const task=(async()=>{
      await this.start();
      let items=[];try{items=await this.reminders.list();}catch{return [];}
      const now=this.now().getTime(),due=items.filter(item=>item.kind==='reminder'&&item.status==='pending'&&item.at<=now).sort((a,b)=>a.at-b.at),done=[];
      for(const item of due){
        if(this.stopping)break;
        if(now-item.at>REMINDER_LIMITS.lateMs){try{const missed=await this.reminders.miss(item.id,now);if(missed)done.push({...missed.item,outcome:'missed'});}catch{}continue;}
        try{const delivered=await this.deliverReminder(item,config,now);if(delivered)done.push(delivered);}catch{}
      }
      return done;
    })();
    this.reminderTask=task;
    try{return await task;}finally{if(this.reminderTask===task)this.reminderTask=null;}
  }
  // 设提醒的那段对话正在回复、正在接收新消息或正在删除时，这一次先不送，等下一次检查。
  reminderBusy(id){return Boolean(id)&&(this.active.has(id)||this.deleting.has(id)||[...this.jobs.values()].some(job=>job.conversationId===id));}
  async deliverReminder(item,config,now){
    if(this.reminderBusy(item.conversationId))return null;
    const late=now-item.at>REMINDER_LIMITS.noticeMs?now-item.at:0,persona=personaOf(config.persona);
    const {text,source,model}=await this.reminderText(item,config,now,late);
    const delivery={text,persona,late:late>0,model:source==='model'?model||config.model:'',now};
    let where=null;
    for(const channel of this.reminderChannels){const result=await channel.deliver(item,delivery);if(channel.name==='conversation')where=result;}
    if(!where)return null;
    const fired=await this.reminders.fire(item.id,{firedAt:now,late:late>0,messageId:where.messageId,deliveredTo:where.conversationId},now);
    return fired?{...fired.item,outcome:'fired',source}:null;
  }
  // 她要说的那句话：按当前人设、本机时间和记忆（开着时）请模型说一两句（不开会话、不联网、不开思考），最多等 reminderTimeoutMs；
  // 没配置好、失败、超时或说得不成样子就用 reminders.mjs 准备好的句子。
  async reminderText(item,config,now,late){
    const persona=personaOf(config.persona),adapter=this.nightWriter(config);
    if(adapter){
      try{
        this.redact.add(config.apiKey);
        const date=new Date(now),today=await this.specialDays({memory:config.memory!==false,now:date});
        const context=await buildSystemContext({store:this.memory,enabled:config.memory!==false,now:date,today:specialDayLine(today.days)});
        const request=reminderRequest({persona,context,item,now,late});
        const reply=await adapter.complete({config,...backgroundModel(config),...request,maxTokens:REMINDER_LIMITS.maxTokens,signal:AbortSignal.any([AbortSignal.timeout(this.reminderTimeoutMs),this.greetingStop.signal]),purpose:'reminder'});
        const text=reply.truncated?'':cleanReminder(reply.text,{redact:this.redact});
        if(text)return {text,source:'model',model:reply.model||config.model};
      }catch{}
    }
    return {text:reminderFallback({persona,item,late}),source:'local'};
  }
  // 写进对话：用执行后端的 appendMessage（Pi 的 lane.appendMessage）把这句话接在那段对话的末尾，再在应用库里接上一条绑定到那个原生条目的助手消息，
  // 模型下一轮的上下文里就有它，对账也不会再导入一次。那段对话没有了（删掉了）或者接不上时，另起一段新的对话（标题“提醒：……”），这句话是它的第一条消息。
  async remindInConversation(item,{text,persona,late,model,now}){
    const block={type:'reminder',reminderId:item.id,persona,late,at:item.at},messageId=`m_reminder_${item.id}_${now}`;
    const id=item.conversationId&&this.store.conversation(item.conversationId)?item.conversationId:null;
    if(id){
      const conversation=this.store.conversation(id),mapping=this.store.mapping(id);let adapter=null;try{adapter=this.registry.get(conversation.backendId);}catch{}
      if(mapping&&typeof adapter?.appendMessage==='function'){
        let release;const writing=new Promise(resolve=>{release=resolve;});this.noteWrites.set(id,writing);
        try{
          if(mapping.needsSync)await this.reconcile(id).catch(()=>{});
          const entry=await adapter.appendMessage({nativeSessionId:mapping.nativeSessionId,role:'assistant',text,createdAt:now});
          this.store.addAssistantNote(id,{messageId,text,block,model,createdAt:now,sourceEntryId:entry.sourceEntryId,sourceSeq:entry.sourceSeq});
          this.notifySnapshot(id);return {conversationId:id,messageId};
        }catch{}
        finally{if(!this.active.has(id))try{await adapter.closeSession({nativeSessionId:mapping.nativeSessionId});}catch{}this.noteWrites.delete(id);release();}
      }
    }
    let adapter;try{adapter=this.registry.get('pi');}catch{return null;}
    const title=Array.from('提醒：'+item.text).slice(0,42).join('');
    const created=this.store.createConversation({backendId:adapter.descriptor.id,backendVersion:adapter.descriptor.version,nativeSessionId:randomUUID(),model,title});
    const conversationId=created.conversation.id,nativeSessionId=created.mapping.nativeSessionId;
    try{
      const seeded=await adapter.createSession({nativeSessionId,title,seedMessages:[{id:messageId,role:'assistant',content:text,structuredContent:[{type:'text',text}],createdAt:now}]});
      const binding=(seeded?.bindings||[]).find(entry=>entry.messageId===messageId);
      if(!binding)throw new Error('seed not bound');
      this.store.addAssistantNote(conversationId,{messageId,text,block,model,createdAt:now,sourceEntryId:binding.sourceEntryId,sourceSeq:binding.sourceSeq});
    }catch{try{await adapter.deleteSession?.({nativeSessionId});}catch{}try{this.store.deleteConversation(conversationId);}catch{}return null;}
    finally{try{await adapter.closeSession({nativeSessionId});}catch{}}
    return {conversationId,messageId};
  }
  // 给页面的（GET /api/reminders）：开关、还没到的提醒、待办、最近的记录和页面还没提示过的。
  async remindersView({enabled=true}={}){const items=this.reminders?await this.reminders.list():[];return remindersView(items,{enabled,now:this.now().getTime()});}
  // 小本子里取消提醒、把待办标成完成。
  async endReminder(input){if(!this.reminders)throw problem(503,'这个服务没有提醒和待办。');await this.reminders.end(input,this.now().getTime());}
  // 页面已经提示过这几条。
  async markRemindersSeen(ids){if(this.reminders)await this.reminders.mark(ids,'seen');}
  // ---- 小本子的日记 ----
  // 有对话的每一天写一篇（diary.mjs），只陪用户专注、没聊天的日子也写一篇短的。写日记走执行后端的一次性请求（不开会话、不联网、不开思考），失败就放弃这一篇，不影响聊天。
  // 能不能写：有日记文件、DIARY 开着、配置好了、服务没在停止、执行后端能发一次性请求。能写时返回执行后端。
  diaryWriter(config){
    if(!this.diary||config?.diary===false||this.diaryEnabled===false||!config?.ready||this.stopping)return null;
    let adapter;try{adapter=this.registry.get('pi');}catch{return null;}
    return typeof adapter.complete==='function'?adapter:null;
  }
  // 今天之前 span 天里有对话（用户发过消息）或者陪用户专注过的日子，新的在前。日子按本机时间分。
  async diaryDays(span=DIARY_LIMITS.days){
    const [start]=dayRange(localDateOf(this.now())),from=new Date(start);from.setDate(from.getDate()-span);
    return [...new Set([...this.store.userMessageTimes(from.getTime(),start).map(localDateOf),...focusDates(await this.focusSessions(),from.getTime(),start)])].sort().reverse();
  }
  // 给页面的：已经写的（新的在前）、排着和正在写的、这次没写成的日子，以及今天是哪天。
  async diaryView({enabled=true}={}){
    const state=this.diary?await this.diary.read():{entries:[]};
    return {enabled,today:localDateOf(this.now()),entries:state.entries,pending:[...this.diaryPending].sort().reverse(),failed:[...this.diaryFailed].filter(date=>!this.diaryPending.has(date)).sort().reverse(),limits:{chars:DIARY_LIMITS.chars,days:DIARY_LIMITS.days}};
  }
  // 补写：scope 为 yesterday（打开页面后空闲时，只看昨天）或 week（打开小本子时，看最近 7 天）。只写有对话或专注、还没写、没删掉、
  // 不在清空那天之前的日子；新的先写。返回排上的日子。
  async fillDiary({config,scope='week'}={}){
    if(!this.diaryWriter(config))return [];
    const state=await this.diary.read(),done=new Set([...state.entries.map(entry=>entry.date),...state.deleted]);
    const days=(await this.diaryDays(scope==='yesterday'?1:DIARY_LIMITS.days)).filter(date=>!done.has(date)&&!this.diaryPending.has(date)&&(!state.clearedBefore||date>=state.clearedBefore));
    for(const date of days)this.queueDiary(date,config);
    return days;
  }
  // 让她重写一篇（也能把删掉的那天写回来）：写好之前旧的那篇留着，没写成也留着。今天的要等今天过完。
  async rewriteDiary({config,date}){
    if(!isDiaryDate(date))throw problem(400,'日期不对。');
    if(date>=localDateOf(this.now()))throw problem(400,'今天的日记要等今天过完才写。');
    if(!this.diaryWriter(config))throw problem(409,config?.diary===false?'小本子的日记关着，先在设置的“她”这一页打开。':'现在写不了日记，请先在设置的“模型和服务”里配置好模型。');
    const [from,to]=dayRange(date);
    if(!this.store.userMessageTimes(from,to).length&&!focusOn(await this.focusSessions(),date).count)throw problem(404,'这一天没有对话，也没有陪你专注过，写不了日记。');
    this.queueDiary(date,config);
  }
  queueDiary(date,config){
    if(this.diaryPending.has(date))return;
    this.diaryPending.add(date);this.diaryFailed.delete(date);const stop=this.diaryStop.signal;
    const task=this.diaryChain.then(async()=>{
      if(stop.aborted||!this.diaryWriter(config))return;
      const written=await this.writeDiary(date,config,stop).catch(()=>null);
      if(!written&&!stop.aborted)this.diaryFailed.add(date);
    }).finally(()=>this.diaryPending.delete(date));
    this.diaryChain=task.catch(()=>{});
  }
  // 写一篇：这一天的对话要点（最多 6000 字）、陪用户专注的次数和时长（有的话）、这天夜里几点道的晚安（有的话）和记忆（开着时）交给模型，整理输出；写之前再看一眼开关和
  // 有没有被放弃，才写进 diary.json。只专注、没聊天的日子只带专注的情况。输出像密码、证件号、手机号这类敏感信息时不要这一篇。
  async writeDiary(date,config,stop){
    const adapter=this.diaryWriter(config);if(!adapter)return null;
    const [from,to]=dayRange(date),rows=this.store.messagesBetween(from,to),talked=rows.some(row=>row.role==='user'),focus=focusOn(await this.focusSessions(),date);
    if(!talked&&!focus.count)return null;
    let items=[];if(config.memory!==false&&this.memory){try{items=await this.memory.list();}catch{}}
    // 这天夜里道过晚安的话也交给她，日记里可以提一句；读不出来就当没有。
    let nights=[];if(this.nights){try{nights=await this.nights.list();}catch{}}
    // 这一天她自己的小日子（HER_LIFE 开着、那天聊过天、有现在这种人设的一份时）：日记里可以顺带写一句。只专注、没聊天的日子只写专注，不带它。
    let life=null;if(this.life&&config.herLife!==false&&talked){try{life=await this.life.get(date,personaOf(config.persona));}catch{}}
    this.redact.add(config.apiKey);
    const request=diaryRequest({persona:config.persona,date,digest:talked?dayDigest(rows):'',memories:diaryMemories(items),focus:focus.count?focus:null,night:nightDiaryLine(nights,date),life:lifeDiaryLine(life)});
    const reply=await adapter.complete({config,...backgroundModel(config),...request,maxTokens:DIARY_LIMITS.maxTokens,signal:AbortSignal.any([stop,AbortSignal.timeout(DIARY_LIMITS.timeoutMs)]),purpose:'diary'});
    const text=reply.truncated?'':cleanDiary(reply.text,{redact:this.redact});
    if(!text||isSensitive(text)||stop.aborted||!this.diaryWriter(config))return null;
    return this.diary.put({date,persona:config.persona,text,createdAt:Date.now()});
  }
  async deleteDiary(date){if(!isDiaryDate(date))throw problem(400,'日期不对。');this.diaryFailed.delete(date);return this.diary.remove(date);}
  // 清空全部：放弃排着的，今天之前的日子不再自动补写。
  async clearDiary(){this.stopDiaryTasks();this.diaryFailed.clear();return this.diary.clear(localDateOf(this.now()));}
  stopDiaryTasks(){this.diaryStop.abort();this.diaryStop=new AbortController();}
  async cancel(id,expectedRunId){const entry=this.active.get(this.resolveId(id));if(!entry||expectedRunId&&entry.runId!==expectedRunId)return {ok:true,stopped:false,reason:'RUN_NOT_ACTIVE'};await this.requestCancel(entry);await entry.finished;return {ok:true,stopped:true,runId:entry.runId};}
  async branch({sourceConversationId,throughMessageId,backendId,config}){
    await this.start();sourceConversationId=this.resolveId(sourceConversationId);
    if(this.deleting.has(sourceConversationId))throw problem(409,'这段对话正在删除，请稍后再试。');
    if(this.active.has(sourceConversationId)||this.store.view(sourceConversationId).busy)throw problem(409,'请先停止当前运行，再创建分支。');
    const backend=this.registry.get(backendId);
    const result=this.store.branchConversation({sourceConversationId,throughMessageId,backendId,backendVersion:backend.descriptor.version,nativeSessionId:randomUUID(),model:config?.model||'',capabilities:backend.descriptor.capabilities});
    try{const seeded=await backend.createSession({nativeSessionId:result.mapping.nativeSessionId,title:result.conversation.title,seedMessages:result.messages});this.store.bindSourceEntries(result.conversation.id,seeded.bindings||[],backendId);await this.reconcile(result.conversation.id);}
    catch{this.store.markMappingSyncError(result.mapping.id,'分支历史已保存，目标后端初始化待重试。');}
    return this.view(result.conversation.id);
  }
  search(query){return this.store.searchConversations(query,{limit:50});}
  // 改名先写 Pi 的会话名（session.setName），再写应用库；对账每次都会把 Pi 的会话名抄回标题，只改应用库会被改回去。
  async renameConversation(id,title){
    await this.start();if(this.stopping)throw problem(503,'服务正在停止，暂不接收新任务。');
    id=this.resolveId(id);const conversation=this.store.conversation(id);
    if(!conversation)throw Object.assign(problem(404,'找不到这段对话。'),{code:'NOT_FOUND'});
    if(this.deleting.has(id))throw problem(409,'这段对话正在删除，请稍后再试。');
    title=this.redact(title);
    const mapping=this.store.mapping(id),adapter=this.registry.get(conversation.backendId);
    if(mapping&&typeof adapter.renameSession==='function'){
      try{await adapter.renameSession({nativeSessionId:mapping.nativeSessionId,title});}
      finally{if(!this.active.has(id)&&!this.syncing.has(id))try{await adapter.closeSession({nativeSessionId:mapping.nativeSessionId});}catch{}}
    }
    const write=()=>{try{return this.store.renameConversation(id,title);}catch(error){if(error.code==='NOT_FOUND')throw Object.assign(problem(404,'找不到这段对话。'),{code:'NOT_FOUND'});throw error;}};
    let saved=write();
    // 改名前已经读过旧会话名的对账可能晚于这次写入完成，把标题改回去；等它结束后再写一次。
    for(let round=0;round<3&&this.syncing.has(id);round++){await this.syncing.get(id).catch(()=>{});if(this.store.conversation(id)?.title!==title)saved=write();}
    this.notifySnapshot(id);return saved;
  }
  // 删除顺序：先等这段对话的对账结束并取消修复定时器，再让适配器关闭并删除原生会话，最后在一个事务里删应用库的记录。
  // 原生在前：中途失败时对话仍然可见，可以再删一次；反过来的话，下次启动导入会把它带回来。
  async deleteConversation(id){
    await this.start();if(this.stopping)throw problem(503,'服务正在停止，暂不接收新任务。');
    id=this.resolveId(id);const conversation=this.store.conversation(id);
    if(!conversation)return {deleted:false,conversationId:id,detachedBranches:[],uploadRefs:[]};
    if(this.deleting.has(id))throw problem(409,'这段对话正在删除，请稍后再试。');
    if(this.active.has(id)||[...this.jobs.values()].some(job=>job.conversationId===id))throw Object.assign(problem(409,'这段对话正在回复，请先停止或等待完成后再删除。'),{code:'RUN_ACTIVE'});
    const task=(async()=>{
      clearTimeout(this.repairs.get(id));this.repairs.delete(id);
      while(this.noteWrites.has(id))await this.noteWrites.get(id);
      while(this.syncing.has(id))await this.syncing.get(id).catch(()=>{});
      await Promise.allSettled([...this.repairTasks]);
      const mapping=this.store.mapping(id);
      if(mapping){
        const adapter=this.registry.get(conversation.backendId);
        if(typeof adapter.deleteSession!=='function')throw Object.assign(problem(501,'当前执行后端不支持删除对话。'),{code:'DELETE_UNSUPPORTED'});
        await adapter.deleteSession({nativeSessionId:mapping.nativeSessionId});
      }
      const result=this.store.deleteConversation(id),channel=this.channels.get(id);
      if(channel){clearTimeout(channel.timer);this.channels.delete(id);for(const entry of [...channel.listeners])try{entry.listener({type:'error',sessionId:id,runId:null,revision:++this.revision,status:'deleted',message:'这段对话已删除。'});}catch{}channel.listeners.clear();}
      return result;
    })();
    this.deleting.set(id,task);
    try{return await task;}finally{this.deleting.delete(id);}
  }
  async close(){if(this.closing)return this.closing;this.stopping=true;return this.closing=(async()=>{for(const timer of this.repairs.values())clearTimeout(timer);this.repairs.clear();for(const entry of this.active.values())void this.requestCancel(entry);await Promise.allSettled([...this.active.values()].map(entry=>entry.finished));await Promise.allSettled([...this.jobs.values()].map(job=>job.finished));this.stopMemoryTasks();await Promise.allSettled([...this.memoryTasks.values()].map(entry=>entry.task));this.stopDiaryTasks();await this.diaryChain;for(const timer of this.recentTimers.values())clearTimeout(timer);this.recentTimers.clear();clearTimeout(this.tidyTimer);this.tidyController?.abort();await Promise.allSettled([this.tidyTask]);this.greetingStop.abort();await Promise.allSettled([...this.recentTasks.values(),...this.lifeTasks.values(),...this.weekTasks.values()]);await Promise.allSettled([this.greetingTask,this.nightTask,this.reminderTask,this.momentsTask].filter(Boolean));await Promise.allSettled([...this.repairTasks]);await Promise.allSettled([...this.syncing.values()]);await Promise.allSettled([...this.deleting.values()]);if(this.starting)await this.starting.catch(()=>{});for(const channel of this.channels.values())clearTimeout(channel.timer);this.channels.clear();await this.registry.close();this.store.close();this.releaseLease?.();})();}
}
