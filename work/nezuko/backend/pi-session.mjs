import { AgentHarness, BACKGROUND_CONTEXT as ctx,laneConfig,compact,createCompactionSummaryMessage,estimateTokens } from '@earendil-works/pi-agent-core';
import { createModels,createProvider,envApiKeyAuth,InMemoryCredentialStore,createAssistantMessageEventStream,isContextOverflow } from '@earendil-works/pi-ai';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { cleanError, modelMissing, effortRejected, thinkingSwitchRejected, visionRejected, rateLimited, providerBusy, PROVIDERS } from './config.mjs';
import { createRedactor } from './secrets.mjs';
import { randomUUID } from 'node:crypto';
import { disableNativeSearch } from './search.mjs';
import { systemPromptFor, personaOf, DEFAULT_PERSONA } from './persona.mjs';
import { markUnavailable, ROUTE_LIMITS } from './routing.mjs';
import { tokensOf } from './usage.mjs';

// 自动压缩的摘要由 before_compaction 钩子用 Pi 导出的 compact() 生成，附加这段中文要求；不开思考。
const SUMMARY_INSTRUCTIONS='请用中文撰写这份摘要。这是一段日常聊天，不一定是编程任务：小节标题可以保留，内容要写清用户提到的身份、偏好、事实、人名、数字、日期、约定，以及还没有完成的请求；没有内容的小节写“无”。不要编造对话里没有的信息。';
const SUMMARY_SYSTEM_PREFIX='You are a context summarization assistant';
const compactionOf=config=>({enabled:config.compaction!==false,reserveTokens:config.compactionReserveTokens||16384,keepRecentTokens:config.compactionKeepRecentTokens||20000});
// 真实 token 的估算：Pi 按每 4 个字符 1 个 token 估，中文会被低估约三倍（实测这个中转站自然中文约 0.6 到 0.75 个 token 一个字）。
// 这里在 Pi 的估算上给每个中日韩字符补足到约 1.2 个 token，和文档预算用同一个偏保守的估法。
const CJK=/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;
// 图片：Pi 每张按 4800 个字符（1200 token）估。2026-10-08 实测页面缩小后的照片（1632×1224）在快模型 Qwen3.6-35B-A3B 上约 2000 token
// （原图 4032×3024 是 11890），这里按每张 IMAGE_TOKENS 补上，上下文用量的估算和真的发出去的差不多。
export const IMAGE_TOKENS=2000;
const imagesIn=message=>Array.isArray(message?.content)?message.content.filter(block=>block?.type==='image').length:0;
export const realisticTokens=message=>estimateTokens(message)+Math.ceil((JSON.stringify(message?.content??'').match(CJK)||[]).length*0.95)+imagesIn(message)*(IMAGE_TOKENS-1200);
// 模型下一轮会读到的消息：最新的压缩摘要、它保留的尾部和之后的消息；出错和中止的回复不算，和 Pi 组装上下文的方式一致。
export function liveMessages(entries){
  const cutIndex=entries.findLastIndex(entry=>entry.type==='compaction'),cut=entries[cutIndex];
  const kept=entries.slice(cutIndex+1).filter(entry=>entry.type==='message'&&!(entry.message.role==='assistant'&&['error','aborted'].includes(entry.message.stopReason))).map(entry=>entry.message);
  return {cut,kept,messages:[...(cut?[createCompactionSummaryMessage(cut.summary,cut.tokensBefore,cut.timestamp),...(cut.retainedTail||[])]:[]),...kept]};
}
export const textOf=message=>typeof message?.content==='string'?message.content:(message?.content||[]).filter(part=>part.type==='text').map(part=>part.text).join('');
// 旧图不再每轮重发（IMAGE_HISTORY_TURNS，默认 IMAGE_LIMITS.turns）：最近 turns 条用户消息（包括这一条）里的图片照发，更早的用户消息里的图片
// 换成一句话。图片块上带着文件名（server.mjs 交给 Pi 时写上的 name；以前的图片没有，就只说“一张图片”）。看图模型按分辨率算 token，
// 不换的话以前发过的每一张图每一轮都要再算一遍。纯函数，没有要换的就原样返回同一个数组；上下文用量的估算（backends/pi.mjs）也先这样换过再算。
export const IMAGE_LIMITS=Object.freeze({turns:4});
export const goneImageText=name=>`（这里发过一张图片${name?`《${name}》`:''}，现在看不到了，需要的话请对方再发一次。）`;
export function recentImagesOnly(messages,turns=IMAGE_LIMITS.turns){
  if(!Array.isArray(messages))return messages;
  const users=[];messages.forEach((message,index)=>{if(message?.role==='user')users.push(index);});
  const keep=Number.isSafeInteger(turns)&&turns>0?turns:IMAGE_LIMITS.turns;if(users.length<=keep)return messages;
  const from=users[users.length-keep];let changed=false;
  const result=messages.map((message,index)=>{
    if(index>=from||message?.role!=='user'||!Array.isArray(message.content)||!message.content.some(block=>block?.type==='image'))return message;
    changed=true;return {...message,content:message.content.map(block=>block?.type==='image'?{type:'text',text:goneImageText(typeof block.name==='string'?block.name.slice(0,120):'')}:block)};
  });
  return changed?result:messages;
}
const emptyUsage=()=>({input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}});

// 硅基流动（Chat Completions）的写法：系统提示用 system 角色；输出上限写 max_tokens；思考开关是顶层的 enable_thinking，深度思考的档位换成 thinking_budget
// （THINKING_BUDGETS）；不写 store、reasoning_effort、strict 这些它不认的字段。流式回复的最后一块带用量（stream_options.include_usage，实测接受）。
const COMPLETIONS_COMPAT=Object.freeze({supportsStore:false,supportsDeveloperRole:false,supportsReasoningEffort:false,supportsUsageInStreaming:true,maxTokensField:'max_tokens',thinkingFormat:'qwen',thinkingTokenBudgetField:'thinking_budget',supportsStrictMode:false,supportsLongCacheRetention:false,requiresReasoningContentOnAssistantMessages:false});
// 深度思考各档最多想多少 token。实测硅基流动上有的模型思考和回答共用 max_tokens（Qwen3.6-35B-A3B），有的只限回答（Qwen3.5-122B、Kimi-K2.6），
// 所以开着深度思考时把这一档的预算加到输出上限上（各模型的 max_tokens 实测到 65536 都接受），回答总有 MAX_OUTPUT_TOKENS 那么多的地方。
export const THINKING_BUDGETS=Object.freeze({low:2048,medium:4096,high:8192});
const chatProtocol=config=>config?.protocol===PROVIDERS.siliconflow.protocol;
// 模型对象。供应方和协议跟着接口地址（config.mjs 的 providerOf）：中转站是 zeoapi + Responses，硅基流动是 siliconflow + Chat Completions。
// 系统提示保持 system 角色（不变成 developer）；off 档映射为 null，关着思考时不发任何推理字段。
const relayModel=(config,reasoning=false)=>({id:config.model,name:config.model,provider:config.provider||PROVIDERS.zeoapi.id,api:config.protocol||PROVIDERS.zeoapi.protocol,baseUrl:config.baseUrl,reasoning,input:['text','image'],contextWindow:config.contextWindow||131072,maxTokens:config.maxOutputTokens,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},compat:chatProtocol(config)?COMPLETIONS_COMPAT:{supportsDeveloperRole:false},thinkingLevelMap:{off:null}});
// 硅基流动报错的 JSON 是 {code, message, data}，OpenAI 的 SDK 只认 {error:{message}}，读不到时只说“400 status code (no body)”。
// 这里把它改成 SDK 认的样子（code 写在 message 前面），后面认“模型不存在”“不是视觉模型”“不支持这个参数”这些报错才有字可看。
async function completionsFetch(input,init){
  const response=await fetch(input,init);if(response.ok)return response;
  let text='';try{text=await response.text();}catch{}
  let body=null;try{body=JSON.parse(text);}catch{}
  const headers=new Headers(response.headers);headers.delete('content-length');headers.delete('content-encoding');
  if(body&&typeof body==='object'&&!body.error&&(body.message||body.code))text=JSON.stringify({error:{message:`${body.code??''} ${body.message??''}`.trim(),code:body.code??null}});
  return new Response(text,{status:response.status,statusText:response.statusText,headers});
}
// 这个进程里记下的两种模型脾气（只对硅基流动）：switchless 是回过“不支持 enable_thinking”的，以后不再给它写思考开关；
// textOnly 是回过“不是视觉模型”的（code 20041），以后请求里的图片由 Pi 换成一句“图片省略”的文字，对话照样能接着聊。
const switchless=new Set(),textOnly=new Set();
export function forgetModelQuirks(){switchless.clear();textOnly.clear();}
// 供应方包装：隐去密钥、把错误换成中文、套上应用的输出上限、处理联网载荷和历史里的思考。聊天、压缩摘要和后台的一次性请求都经过它。
// searchOf() 和 thinkingOf() 给出这一轮的联网对象和深度思考开关；background 的一次性请求（整理长期记忆、开场问候等）按摘要请求处理：不联网。
// 推理字段：深度思考打开的聊天照 Pi 的写法（档位加推理摘要）；压缩摘要不发；其余的（闲聊和后台请求）写 next.offEffort（按场合选模型时快模型的
// 推理强度，routing.mjs），没有就不发，和原来一样。
// 按场合换模型时（next.mainModel 是主模型）：中转站说找不到选中的模型、这时还没有任何输出，就记下它暂时不可用（routing.mjs 的 markUnavailable），
// 改用主模型把同一个请求重发一次；中转站不接受写的推理强度时，去掉推理强度重发一次。Pi 只看到重发的那一次，回复记的是实际回答的模型。
// 聊天时快模型卡住（stallOf() 毫秒里什么都没给，routing.mjs 的 ROUTE_LIMITS.stallMs）也一样：停掉这一次，快模型歇一会儿，改用主模型重发。
// 用量（usage.mjs，有 usage 时）：每个请求结束时记一次，算在实际回答的模型上；还没出字就被拒、换个写法重发的那几次不收费，不另外记。
// 用途：后台的一次性请求由调用的地方给（purpose，没给的记作“其他”）；压缩摘要按摘要提示认（Pi 自己的后备摘要也是这个开头）；
// 聊天看实际回答的是不是主模型（快模型被拒后改用主模型回答的，算主模型）。拿不到用量的（中途停止、出错）只记次数。
// imagesOf() 是这一轮最近几条用户消息里的图片照发（recentImagesOnly），更早的换成一句话。
function relayApi(next,{searchOf=()=>null,thinkingOf=()=>false,background=false,usage=null,purpose=null,imagesOf=()=>IMAGE_LIMITS.turns,stallOf=()=>ROUTE_LIMITS.stallMs}={}){
  const chat=chatProtocol(next),upstream=chat?openAICompletionsApi():openAIResponsesApi();
  // Keep credentials out of durable session options. Only sanitize provider
  // error text and apply this application's output cap at the provider seam.
  const wrap=method=>(selected,context,options)=>{
    // 压缩摘要请求不带联网工具（Chat Completions 一律没有联网），输出上限取 Pi 给的（按预留空间算）与应用上限中较小的一个。
    // 认摘要请求看系统提示的开头。Pi 0.86.1 交给供应方之前会把系统提示折成第一条 system 消息（normalizeContext），context.systemPrompt 是空的，所以两处都看。
    const leading=Array.isArray(context?.messages)&&context.messages[0]?.role==='system'?context.messages[0]:null;
    const systemText=typeof context?.systemPrompt==='string'&&context.systemPrompt?context.systemPrompt:typeof leading?.content==='string'?leading.content:textOf(leading);
    const compaction=!background&&systemText.startsWith(SUMMARY_SYSTEM_PREFIX),summary=background||compaction,search=summary||chat?null:searchOf(),activeThinking=thinkingOf();
    const purposeOf=model=>background?purpose||'other':compaction?'compaction':next.mainModel&&model!==next.mainModel?'chat-fast':'chat-main';
    // knob：Responses 是这次写的推理强度（null 不写）；Chat Completions 是要不要写思考开关（模型不认它时为 false）。
    const knobFor=id=>chat?!switchless.has(id):null;
    const firstKnob=chat?knobFor(selected.id):compaction||activeThinking&&!summary?null:next.offEffort||null;
    // 不是视觉模型的（textOnly）声明只收文字，Pi 会把请求里的图片换成占位文字。
    const targetFor=model=>chat&&textOnly.has(model.id)?{...model,input:['text']}:{...model,input:['text','image']};
    const budget=chat&&activeThinking&&!summary?THINKING_BUDGETS[options?.reasoning||options?.reasoningEffort]||THINKING_BUDGETS[next.thinkingLevel]||THINKING_BUDGETS.medium:0;
    const maxTokens=(summary&&options?.maxTokens?Math.min(options.maxTokens,next.maxOutputTokens):next.maxOutputTokens)+budget;
    // 历史里的思考：只有这一轮开着深度思考、且是同一个模型时才回放（Pi 会把它还原成推理项）。
    // 关着时不发推理项；换了模型时 Pi 会把旧思考改成普通文字，也在这里去掉，免得新模型把它当成自己说过的话。
    // Chat Completions 只回放这一轮里的（最后一条用户消息之后，工具调用前后的那几段），更早的思考不再发。
    const lastUser=Array.isArray(context?.messages)?context.messages.findLastIndex(message=>message?.role==='user'):-1;
    const keepThinking=(message,index)=>activeThinking&&!summary&&message.provider===selected.provider&&message.api===selected.api&&message.model===selected.id&&(!chat||index>lastUser);
    const request=Array.isArray(context?.messages)&&context.messages.some((message,index)=>message?.role==='assistant'&&Array.isArray(message.content)&&message.content.some(block=>block?.type==='thinking')&&!keepThinking(message,index))?{...context,messages:context.messages.map((message,index)=>message?.role==='assistant'&&Array.isArray(message.content)&&!keepThinking(message,index)?{...message,content:message.content.filter(block=>block?.type!=='thinking')}:message)}:context;
    const outgoing=Array.isArray(request?.messages)?(messages=>messages===request.messages?request:{...request,messages})(recentImagesOnly(request.messages,imagesOf())):request;
    const output=createAssistantMessageEventStream();
    void(async()=>{
      // settled：交给 Pi 的那次请求最后的用量（正常说完的 done，或者出了字以后才出错的 error）。
      const redact=createRedactor([next.apiKey]),pending=new Map(),emitted=new Map();let settled=null;
      const clean=event=>JSON.parse(JSON.stringify(event,(_key,item)=>typeof item==='string'?redact(item):item));
      const flush=(event,index,final=false)=>{
        let text=pending.get(index)||'',keep=0;
        text=redact(text);
        if(!final&&next.apiKey)for(let n=1;n<Math.min(next.apiKey.length,text.length+1);n++)if(text.endsWith(next.apiKey.slice(0,n)))keep=n;
        const safe=text.slice(0,text.length-keep);pending.set(index,text.slice(text.length-keep));
        if(safe){emitted.set(index,(emitted.get(index)||'')+safe);const part=clean(event.partial||event.message||event.error);if(part?.content?.[index]?.type==='text')part.content[index].text=emitted.get(index);output.push({type:'text_delta',contentIndex:index,delta:safe,partial:part});}
      };
      // 写进载荷的推理字段。Responses：没开深度思考的请求去掉 Pi 写的推理字段，有 effort 时只写推理强度。
      // Chat Completions：没开深度思考的请求（闲聊、后台请求、压缩摘要）写 enable_thinking:false，免得会思考的模型每句话都先想一大段；
      // 开着时用 Pi 写的 enable_thinking:true 和 thinking_budget。模型不认这个参数时（knob 为 false）两样都不写，按它自己的默认。
      const prepare=(payload,knob)=>{
        if(chat){const prepared={...payload},thinking=activeThinking&&!summary;if(!knob||!thinking){delete prepared.enable_thinking;delete prepared.thinking_budget;}if(knob&&!thinking)prepared.enable_thinking=false;return prepared;}
        const prepared=search?search.preparePayload(payload):disableNativeSearch(payload);if(prepared&&(summary||!activeThinking)){delete prepared.reasoning;if(prepared.include)prepared.include=prepared.include.filter(value=>value!=='reasoning.encrypted_content');if(knob)prepared.reasoning={effort:knob};}return prepared;
      };
      // 一次请求。收到第一样别的东西之前，先把开头的 start 事件留着：要是紧接着就是可以换个写法重发的错误（见上），这一次的事件一个都不交给 Pi。
      // 聊天交给快模型的这一次还看着它卡没卡住：stallOf() 毫秒里除了 start 什么都没来，就只停掉这一次请求（不碰 Pi 的停止信号），
      // 这一次后面的事件都不要，记下快模型歇一会儿，改用主模型重发。这时对方已经点了停止的，照常把停止交给 Pi。
      const attempt=async(target,knob)=>{
        const held=[];let started=false,stalled=false;
        const wait=Number(stallOf()),watch=!summary&&next.mainModel&&target.id!==next.mainModel&&wait>0?new AbortController():null;
        const timer=watch?setTimeout(()=>{if(!started){stalled=true;watch.abort();}},wait):null;
        const signal=watch?(options?.signal?AbortSignal.any([options.signal,watch.signal]):watch.signal):null;
        try{for await(const raw of upstream[method](target,outgoing,{...options,...(signal?{signal}:{}),maxTokens,maxRetries:0,cacheRetention:'none',...(chat?{thinkingBudgets:THINKING_BUDGETS,fetch:completionsFetch}:{}),onPayload:payload=>prepare(payload,knob),...(search?{fetch:search.fetch}:{} )})){
          if(stalled&&!options?.signal?.aborted)continue;
          // 硅基流动有时用 finish_reason "eos" 表示正常说完（OpenAI 没有这个值，Pi 当成出错）：内容已经齐了，改回正常结束。
          let event=raw;
          if(chat&&event.type==='error'&&String(event.error?.errorMessage||'')==='Provider finish_reason: eos'){const message={...event.error,stopReason:(event.error.content||[]).some(block=>block?.type==='toolCall')?'toolUse':'stop'};delete message.errorMessage;event={type:'done',reason:message.stopReason,message};}
          if(!started){
            if(event.type==='start'){held.push(event);continue;}
            if(event.type==='error'){
              const message=String(event.error?.errorMessage||'');
              if(next.mainModel&&target.id!==next.mainModel&&modelMissing(message)){markUnavailable(target.id);return {target:targetFor({...target,id:next.mainModel,name:next.mainModel}),knob:chat?knobFor(next.mainModel):null};}
              // 硅基流动的限流按模型算（最低一档的 Qwen 每分钟 4 万 token，Kimi 200 万）：快模型被限流时这一次改用主模型，歇一分钟再用它。
              // 快模型那边太忙（503）也一样。
              if(chat&&next.mainModel&&target.id!==next.mainModel&&(rateLimited(message)||providerBusy(message))){markUnavailable(target.id,Date.now(),ROUTE_LIMITS.limitedMs);return {target:targetFor({...target,id:next.mainModel,name:next.mainModel}),knob:knobFor(next.mainModel)};}
              if(chat&&knob&&thinkingSwitchRejected(message)){switchless.add(target.id);return {target,knob:false};}
              if(chat&&target.input.includes('image')&&visionRejected(message)){textOnly.add(target.id);return {target:targetFor(target),knob};}
              if(!chat&&knob&&effortRejected(message))return {target,knob:null};
            }
            started=true;for(const early of held)output.push(clean(early));
          }
          if(event.type==='text_delta'){pending.set(event.contentIndex,(pending.get(event.contentIndex)||'')+event.delta);flush(event,event.contentIndex);continue;}
          if(event.type==='text_end')flush(event,event.contentIndex,true);
          if(event.type==='done'||event.type==='error')for(const index of pending.keys())flush(event,index,true);
          // 上下文溢出的原文要留给 Pi 判断（它按英文原文识别溢出，再压缩并重试一次）；其余错误换成中文说明。页面上显示的溢出说明在抛出时再换。
          const safe=clean(event);if(safe.type==='error'&&safe.error.errorMessage&&!isContextOverflow(safe.error,target.contextWindow))safe.error.errorMessage=cleanError(new Error(safe.error.errorMessage),next);
          if(event.type==='done')settled={usage:event.message?.usage};else if(event.type==='error')settled={usage:event.error?.usage};
          output.push(safe);
        }}finally{clearTimeout(timer);}
        if(stalled&&!options?.signal?.aborted){markUnavailable(target.id,Date.now(),ROUTE_LIMITS.limitedMs);return {target:targetFor({...target,id:next.mainModel,name:next.mainModel}),knob:chat?knobFor(next.mainModel):null};}
        for(const early of started?[]:held)output.push(clean(early));
        return null;
      };
      let target=targetFor(selected);
      try{
        let retry=await attempt(target,firstKnob);
        // 最多再发三次：找不到快模型时换主模型一次，推理强度（或思考开关）不被接受时去掉一次，不是视觉模型时把图片换成文字一次。
        for(let round=0;retry&&round<3;round++){target=retry.target;retry=await attempt(retry.target,retry.knob);}
        output.end();
      }catch(error){output.push({type:'error',reason:'error',error:{role:'assistant',content:[],api:target.api,provider:target.provider,model:target.id,usage:emptyUsage(),stopReason:'error',errorMessage:(message=>isContextOverflow({stopReason:'error',errorMessage:message,usage:emptyUsage()},target.contextWindow)?message:cleanError(error,next))(createRedactor([next.apiKey])(String(error?.message||error||''))),timestamp:Date.now()}});output.end();}
      finally{try{usage?.record({purpose:purposeOf(target.id),provider:next.provider||PROVIDERS.zeoapi.id,model:target.id,usage:settled?.usage||null});}catch{}}
    })();return output;
  };
  return {...upstream,stream:wrap('stream'),streamSimple:wrap('streamSimple')};
}
const PROVIDER_LABELS=Object.freeze({zeoapi:'Zeo API',siliconflow:'SiliconFlow'});
const relayProvider=(api,catalog)=>{const id=catalog[0]?.provider||PROVIDERS.zeoapi.id;return createProvider({id,name:PROVIDER_LABELS[id]||id,models:catalog,auth:{apiKey:envApiKeyAuth('Local relay API key',['NEZUKO_API_KEY'])},api});};
// 后台的一次性文字请求（整理长期记忆、开场问候、日记……）：和聊天走同一个供应方包装，不打开会话、不联网、不开思考；输出上限取 maxTokens 与应用上限中较小的一个。
// model 和 effort 是按场合选的快模型和它的推理强度（routing.mjs 的 backgroundModel），不给时用主模型、不写推理强度；快模型找不到时退回主模型。
// 返回的 model 是实际回答的模型，usage 是这次的用量（{input, cached, output}，拿不到时是 null）。
// purpose 是这次请求的用途（usage.mjs 的 PURPOSES），usage 是记用量的地方（usage.mjs 的存储；评测和测试不传就不记）。
export async function completeOnce(config,{systemPrompt,prompt,maxTokens=1024,signal,model:chosen=null,effort=null,purpose=null,usage=null}={}){
  const relay={...config,model:chosen||config.model,mainModel:config.model,offEffort:effort||null};
  const credentials=new InMemoryCredentialStore(),models=createModels({credentials}),model=relayModel(relay);
  await credentials.modify(model.provider,async()=>({type:'api_key',key:config.apiKey}));
  models.setProvider(relayProvider(relayApi(relay,{background:true,usage,purpose}),model.id===config.model?[model]:[model,relayModel(config)]));
  const reply=await models.completeSimple(model,{systemPrompt,messages:[{role:'user',content:[{type:'text',text:String(prompt??'')}],timestamp:Date.now()}]},{maxTokens,signal,timeoutMs:config.timeoutMs,maxRetries:0,cacheRetention:'none',sessionId:randomUUID()});
  if(reply.stopReason==='error'||reply.stopReason==='aborted')throw new Error(reply.errorMessage||'模型没有完成这次请求。');
  return {text:textOf(reply),truncated:reply.stopReason==='length',model:reply.model||model.id,usage:tokensOf(reply.usage)};
}

// usage：记用量的地方（usage.mjs），这段对话的聊天和压缩摘要都记进去；不传就不记。stallOf：快模型多久不出字算卡住（毫秒，见 relayApi）。
export async function createPiSession(config,session,{recover=true,tools=[],usage=null,stallOf=()=>ROUTE_LIMITS.stallMs}={}) {
  const credentials=new InMemoryCredentialStore(),models=createModels({credentials});
  const savedModel=(await session.getValue(laneConfig('main'),ctx))?.value.model;
  let current=config,model,activeSearch=null,activeThinking=false,activeImageTurns=IMAGE_LIMITS.turns,activeContext='',activePersona=DEFAULT_PERSONA,activeSplit=false,activeReminders=true,activeWebSearch=true,activeDrawing=null,activeToolContext={},providerApi=null;
  // 注册给 Pi 的工具（提醒和待办的四个，加上 tools/index.mjs 里的）。哪几个给模型用，是 Pi 存在会话里的 activeToolNames：
  // 新会话从空的开始，每一轮开始前按这一轮的开关打开（prompt 的 tools），这一轮结束后再关回空的。这样会话里平时存的和以前的版本一样，
  // 回退到没有这些工具的版本时，Pi 也不会因为“配置的工具不存在”而拒绝回答。
  const registered=new Set((Array.isArray(tools)?tools:[]).map(tool=>tool.name));
  // 模型对象按运行切换 reasoning：只有打开深度思考的运行才声明支持推理，普通请求的载荷和原来一样。
  // 供应方的模型表里除了这一轮的模型，还有会话里原来存的模型和主模型（按场合换模型时，压缩摘要用主模型，快模型找不到时也退回主模型）。
  function registerProvider(){
    model={...model,reasoning:activeThinking};
    const others=[...new Set([savedModel?.provider===model.provider?savedModel.modelId:null,current.mainModel].filter(id=>id&&id!==model.id))];
    models.setProvider(relayProvider(providerApi,[model,...others.map(id=>({...model,id,name:id}))]));
  }
  // 压缩摘要用的模型：按场合换模型时是主模型，不跟着这一轮的快模型走。
  const summaryModel=()=>current.mainModel&&current.mainModel!==model.id?{...model,id:current.mainModel,name:current.mainModel,reasoning:false}:model;
  async function applyThinking(level){
    const on=Boolean(level)&&level!=='off';
    if(on!==activeThinking){activeThinking=on;registerProvider();}
    await lane.setThinkingLevel(on?level:'off',ctx);
  }
  async function configureProvider(next){
    current=next;model=relayModel(next,activeThinking);
    await credentials.modify(model.provider,async()=>({type:'api_key',key:next.apiKey}));
    providerApi=relayApi(next,{searchOf:()=>activeSearch,thinkingOf:()=>activeThinking,usage,imagesOf:()=>activeImageTurns,stallOf});registerProvider();
  }
  await configureProvider(config);
  // 系统提示是函数，Pi 在每次请求前重新求值：这一轮的人设（persona.mjs，分条回复开着时带上分条说话），加上这一轮应用交来的当前时间和长期记忆（prompt 的 systemContext）。
  // 压缩摘要请求用 Pi 自己的摘要提示，不经过这里，所以摘要里不带人设和记忆。
  // 模型服务有没有联网搜索、能不能画画（webSearch、drawing，见 prompt）决定功能规则的第 1 条和第 7 条怎么说。
  const systemPrompt=()=>{const base=systemPromptFor(activePersona,{split:activeSplit,reminders:activeReminders,search:activeWebSearch,drawing:activeDrawing});return activeContext?`${base}\n\n${activeContext}`:base;};
  // 工具拿到的 toolContext（Pi 每一轮求一次）：这一轮应用交来的，比如对话的标识和提醒服务（application.mjs 的 reminderService）。
  const {harness,open}=await AgentHarness.create({session,models,model,tools:Array.isArray(tools)?tools:[],activeToolNames:[],toolContext:()=>activeToolContext,systemPrompt,thinkingLevel:'off',
    streamOptions:{transport:'sse',timeoutMs:config.timeoutMs,maxRetries:0,cacheRetention:'none'},
    retry:{enabled:false,maxRetries:0,baseDelayMs:0},compaction:compactionOf(config)},ctx);
  // 自动压缩（超过阈值或上游报上下文溢出）时由这里生成中文摘要。阈值触发的摘要失败就放弃这次压缩，本轮照常回答；
  // 溢出触发的摘要失败交回 Pi 用它自己的提示再试一次，仍失败则本轮报错。
  // Pi 的压缩条目把保留的旧回复连同它们当时的用量一起留下；刚在回合末尾压缩过、还没有新回复时，下一轮会按这个过时的用量再压缩一次。
  // 这种情况按字数重新估算，没超过阈值就放弃这次压缩，省一次摘要请求。
  const staleThreshold=async()=>{
    const branch=await session.branch('main',ctx);if(!branch)return false;
    const {cut,kept,messages}=liveMessages(await branch.findEntries({order:'oldestFirst'},ctx));
    if(!cut||kept.some(message=>message.role==='assistant'))return false;
    return messages.reduce((sum,message)=>sum+realisticTokens(message),0)<=model.contextWindow-compactionOf(current).reserveTokens;
  };
  // “压缩后保留的最近内容”是按真实 token 配的，而 Pi 按自己的估算切分：每轮开始前按这段对话的中文比例把它换算成 Pi 的单位。
  // 不换算的话，中文对话会一次保留好几倍的内容，压缩腾不出空间。
  // 这一轮给模型用哪几个工具：names 里注册过的那些（没给 names 时是全部），和会话里存的一样就不写。
  async function applyTools(names){
    const wanted=(names===undefined?[...registered]:Array.isArray(names)?names:[]).filter(name=>registered.has(name)),current=await lane.getActiveTools(ctx);
    if(current.length!==wanted.length||current.some((name,index)=>name!==wanted[index]))await lane.setActiveTools(wanted,ctx);
  }
  async function applyCompaction(prompt){
    const base=compactionOf(current);let factor=1;
    try{
      const branch=await session.branch('main',ctx),{messages}=liveMessages(branch?await branch.findEntries({order:'oldestFirst'},ctx):[]);
      const all=[...messages,{role:'user',content:[{type:'text',text:String(prompt||'')}],timestamp:Date.now()}];
      const estimated=all.reduce((sum,message)=>sum+estimateTokens(message),0),real=all.reduce((sum,message)=>sum+realisticTokens(message),0);
      if(estimated>0)factor=Math.max(1,real/estimated);
    }catch{}
    await harness.setCompactionSettings({...base,keepRecentTokens:Math.max(1024,Math.floor(base.keepRecentTokens/factor))},ctx);
  }
  harness.hooks.on('before_compaction',async(event,context)=>{
    // 没有可以摘要的旧消息时，阈值压缩腾不出空间，不必白发一次摘要请求。
    if(event.reason==='threshold'&&!event.preparation?.messagesToSummarize?.length&&!event.preparation?.turnPrefixMessages?.length)return {decline:true};
    try{if(event.reason==='threshold'&&await staleThreshold())return {decline:true};}catch{}
    try{const result=await compact(event.preparation,models,summaryModel(),SUMMARY_INSTRUCTIONS,'off',undefined,undefined,context);if(result.ok)return {compaction:result.value};}catch{}
    return event.reason==='threshold'?{decline:true}:undefined;
  });
  const lane=await harness.lane('main',ctx);
  // Opening is effect-free. Settle an orphaned run through the official abort
  // path, preserving its committed stream prefix without calling a provider.
  if(recover)for(const operation of open){const recoveredLane=await harness.lane(operation.lane,ctx);await recoveredLane.abort(ctx);}
  await lane.setModel({provider:model.provider,modelId:model.id},ctx);
  return {
    session,harness,lane,recovered:open.length>0,
    async configure(next){
      if(next.fingerprint===current.fingerprint)return;
      await configureProvider(next);await lane.setModel({provider:model.provider,modelId:model.id},ctx);
      await harness.setStreamOptions({transport:'sse',timeoutMs:next.timeoutMs,maxRetries:0,cacheRetention:'none'},ctx);
      await harness.setCompactionSettings(compactionOf(next),ctx);
    },
    async snapshot(){const watch=await lane.watch(ctx);const snapshot=watch.snapshot;watch.unsubscribe();return snapshot;},
    async contextCharacters(){return (await lane.findEntries({type:'message',order:'oldestFirst'},ctx)).reduce((total,entry)=>total+textOf(entry.message).length,0);},
    async abort(runId){
      // Capture an operation identity before requesting cancellation. A delayed
      // caller must never abort whichever operation happens to own the lane next.
      const operationId=runId||(await lane.inspectExecution(ctx)).current?.id;
      return operationId?lane.requestAbort(operationId,ctx):undefined;
    },
    close(){return harness.close(ctx);},
    // tools：这一轮给模型用的工具名（没给时是注册过的全部）；toolContext：交给这一轮的工具；reminders：提醒和待办开着没有（人设第 5 条怎么说）；
    // webSearch：模型服务有没有联网搜索（第 1 条）；drawing：画画开着、关着，或者模型服务不能画（true、false、null，第 7 条）；
    // imageTurns：最近几条用户消息里的图片照发给模型（IMAGE_HISTORY_TURNS），更早的换成一句话。
    async prompt(message,{runId,images,signal,onText,onEvent,search,thinking='off',systemContext='',persona,split=false,tools:activeTools,toolContext={},reminders=true,webSearch=true,drawing=null,imageTurns=IMAGE_LIMITS.turns}={}){
      if(signal?.aborted)throw new DOMException('Request aborted','AbortError');
      const operationId=runId||randomUUID();
      activeImageTurns=Number.isSafeInteger(imageTurns)&&imageTurns>0?imageTurns:IMAGE_LIMITS.turns;
      activeSearch=search||null;activeContext=typeof systemContext==='string'?systemContext:'';activePersona=personaOf(persona);activeSplit=split===true;activeReminders=reminders!==false;activeWebSearch=webSearch!==false;activeDrawing=drawing===true||drawing===false?drawing:null;activeToolContext=toolContext&&typeof toolContext==='object'?toolContext:{};
      let lastAssistant=null,abortTask=Promise.resolve();
      // 回复文字走 onText；思考过程的开始、增量和结束报给应用，由它记在这一轮的回复上。
      const unsubscribe=harness.events.on('message_update',event=>{
        if(event.lane!=='main'||event.runId!==operationId)return;const inner=event.event;
        if(inner.type==='text_delta')onText?.(inner.delta);
        else if(inner.type==='thinking_start')onEvent?.({type:'thinking',phase:'start',at:Date.now()});
        else if(inner.type==='thinking_delta')onEvent?.({type:'thinking',phase:'delta',delta:String(inner.delta||'')});
        else if(inner.type==='thinking_end')onEvent?.({type:'thinking',phase:'end',text:String(inner.content||''),at:Date.now()});
      });
      const end=harness.events.on('message_end',event=>{if(event.lane!=='main'||event.runId!==operationId)return;if(event.message.role==='assistant')lastAssistant=event.message;onEvent?.({type:'message_committed',nativeRunId:event.runId,sourceEntryId:event.entryId,role:event.message.role});});
      // 工具执行的三个阶段都转成应用事件；参数和结果只取文字，refs 来自工具返回的 details.refs。
      const resultText=result=>(result?.content||[]).filter(part=>part?.type==='text').map(part=>part.text).join('\n');
      const resultRefs=result=>Array.isArray(result?.details?.refs)?result.details.refs.filter(ref=>typeof ref==='string').slice(0,8):[];
      const ownRun=event=>event.runId===operationId&&(event.lane===undefined||event.lane==='main');
      const toolStart=harness.events.on('tool_start',event=>{if(!ownRun(event))return;let args='';try{args=JSON.stringify(event.args??{});}catch{args='';}onEvent?.({type:'tool',tool:{id:event.toolCallId,name:event.toolName,status:'running',args,startedAt:Date.now()}});});
      const toolUpdate=harness.events.on('tool_update',event=>{if(!ownRun(event))return;onEvent?.({type:'tool',tool:{id:event.toolCallId,name:event.toolName,status:'running',progress:resultText(event.partialResult)}});});
      const toolEnd=harness.events.on('tool_end',event=>{if(!ownRun(event))return;const text=resultText(event.result);onEvent?.({type:'tool',tool:{id:event.toolCallId,name:event.toolName,status:event.isError?'error':'done',result:event.isError?'':text,error:event.isError?text||'工具执行失败':'',refs:resultRefs(event.result),endedAt:Date.now()}});});
      // 本轮里完成的每次压缩都报给应用：它记在这一轮的回复上，页面据此提示“较早的对话已压缩成摘要”。
      const compacted=harness.events.on('compaction_end',event=>{if(!ownRun(event)||event.status!=='completed')return;void(async()=>{let tokensBefore;try{tokensBefore=(await session.getEntry(event.entryId,ctx))?.tokensBefore;}catch{}onEvent?.({type:'compaction',compaction:{entryId:event.entryId,reason:event.reason,tokensBefore,at:event.endedAt}});})();});
      const abort=()=>{abortTask=lane.requestAbort(operationId,ctx);void abortTask.catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
      try{
        let result;
        {
          const existing=await lane.getResult(operationId,ctx);
          if(existing){result={ok:true,value:existing};
            // 回合末尾发生压缩时，结果的末端是压缩条目，回复在它前面。
            let entry=existing.tipId?await session.getEntry(existing.tipId,ctx):null;while(entry&&entry.type!=='message')entry=entry.parentId?await session.getEntry(entry.parentId,ctx):null;
            if(entry?.type==='message'&&entry.message.role==='assistant')lastAssistant=entry.message;}
          else{
            const executing=await lane.inspectExecution(ctx);
            if(executing.current&&executing.current.id!==operationId)throw new Error('当前原生会话仍有运行中的任务。');
            if(!executing.current){await applyThinking(thinking);await applyTools(activeTools);await applyCompaction(message);const accepted=await lane.accept({kind:'prompt',operationId,prompt:createRedactor([current.apiKey])(message),...(Array.isArray(images)&&images.length?{images}:{})},ctx);if(!accepted.ok)throw new Error(accepted.error.message);}
            onEvent?.({type:'started',nativeRunId:operationId});
            // Cancellation may arrive while accept is committing, before the
            // earlier requestAbort could see it. Drive Pi's durable cancellation
            // marker to settlement; this path cannot start a model request.
            if(signal?.aborted)await lane.requestAbort(operationId,ctx);
            const driven=await lane.drive({operationId,waitForRetry:true},ctx);if(!driven.ok)throw new Error(driven.error.message);if(driven.value.kind!=='settled')throw new Error('后端尚未完成本次执行。');result={ok:true,value:driven.value.outcome};
          }
        }
        if(!result.ok)throw new Error(result.error.message);
        if(signal?.aborted||result.value.status==='aborted')throw new DOMException('Request aborted','AbortError');
        if(result.value.status==='failed')throw new Error(cleanError(new Error(result.value.error?.message||lastAssistant?.errorMessage||'模型回复失败。'),current));
        if(!lastAssistant||lastAssistant.stopReason==='error')throw new Error(cleanError(new Error(lastAssistant?.errorMessage||'模型没有返回有效回复。'),current));
        const text=textOf(lastAssistant);if(!text)throw new Error(`模型没有返回可显示的文字，请检查 ${chatProtocol(current)?'Chat Completions':'Responses'} 接口兼容性。`);
        const completed={text,truncated:lastAssistant.stopReason==='length',nativeRunId:result.value.operationId,status:lastAssistant.stopReason==='length'?'truncated':'done'};onEvent?.({type:'completed',...completed});return completed;
      }finally{
        await abortTask;unsubscribe();end();toolStart();toolUpdate();toolEnd();compacted();signal?.removeEventListener('abort',abort);
        // 这一轮结束、会话空闲了：工具关回空的（见上面 registered 的说明）；还有运行没结束（不该有）时不动。
        try{if(!(await lane.inspectExecution(ctx)).current)await applyTools([]);}catch{}
        activeSearch=null;activeImageTurns=IMAGE_LIMITS.turns;activeContext='';activePersona=DEFAULT_PERSONA;activeSplit=false;activeReminders=true;activeWebSearch=true;activeDrawing=null;activeToolContext={};
      }
    }
  };
}
