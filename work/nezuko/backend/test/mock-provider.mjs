import http from 'node:http';
import { isMemoryRequest, answerMemory } from './memory-mock.mjs';
import { isGreetingRequest, answerGreeting } from './greeting-mock.mjs';
import { isDiaryRequest, answerDiary } from './diary-mock.mjs';
import { goodnightKind, answerGoodnight } from './goodnight-mock.mjs';
import { isReminderRequest, answerReminder, reminderScript, streamToolCall, toolAnswer } from './reminder-mock.mjs';
import { isOnboardingRequest, answerOnboarding } from './onboarding-mock.mjs';
import { isRecentRequest, answerRecent } from './recent-mock.mjs';
import { isLifeRequest, answerLife } from './life-mock.mjs';
import { isWeekRequest, answerWeek } from './week-mock.mjs';
// 本地模拟的 Responses 接口。按用户消息里的关键词决定剧本：
// FAIL_AUTH 401；TIMEOUT 挂起；EXPOSE_KEY 回吐密钥片段；SLOW 只吐一段；BROKEN_STREAM 中途断流；
// INCOMPLETE 以 max_output_tokens 结束；TOOL_PROBE 先发起一次 echo_probe 工具调用，收到工具结果后再回答；ASK_BACK 回一句问对方的话（以问号结尾）。
// 提醒的工具剧本（reminder-mock.mjs）：REMIND_PROBE、TODO_PROBE、DONE_PROBE、LIST_PROBE 先发起对应的工具调用（这一轮的请求里有这个工具时；没有就照常回答），
// 收到工具结果后回“收到：”加结果的第一行。“收到工具结果”只看最后一条用户消息之后的，前几轮留在上下文里的不算。
// 到点时她说的那句话按 reminder-mock.mjs 的剧本回答，记在 reminderRequests 里，不算进 requests；reminder 是它的控制项，和 greeting 一样。
// 第一次见面最后那句话按 onboarding-mock.mjs 的剧本回答，记在 onboardingRequests 里，也不算进 requests；onboarding 是它的控制项。
// 最近两天要用的上一段对话的摘要按 recent-mock.mjs 的剧本回答，记在 recentRequests 里，也不算进 requests；recent 是它的控制项。
// 她自己的小日子按 life-mock.mjs 的剧本回答，记在 lifeRequests 里，也不算进 requests；life 是它的控制项。
// “最近一周的你”的整理请求按 week-mock.mjs 的剧本回答，记在 weekRequests 里，也不算进 requests；week 是它的控制项。
// 上下文压缩：Pi 的摘要请求（第一条是摘要系统提示）先于关键词识别，回一段“【摘要】”；被摘要的对话里有 SUMMARY_FAIL 时回 500。
// USAGE=数字 让回复报告这个用量总数；OVERFLOW_ONCE 第一次回上下文溢出错误，OVERFLOW_ALWAYS 每次都回。
// 深度思考：请求里带 reasoning 字段时，先回一段推理摘要（输出位置 0），正文放在位置 1。
// 长期记忆的整理请求按 memory-mock.mjs 的剧本回答，记在 memoryRequests 里，不算进 requests。
// 开场问候的请求按 greeting-mock.mjs 的剧本回答，记在 greetingRequests 里，也不算进 requests；greeting 是它的控制项（mode、delayMs、text），测试可以直接改。
// 写日记的请求按 diary-mock.mjs 的剧本回答，记在 diaryRequests 里，也不算进 requests；diary 是它的控制项，和 greeting 一样。
// 睡前的晚安和睡前故事按 goodnight-mock.mjs 的剧本回答，记在 goodnightRequests 里（record.kind 分开两种），也不算进 requests；goodnight 是它的控制项。
// 中转站的两种拒绝（按场合换模型用，relay 是控制项）：relay.missing 里的模型回 404“模型不存在”，relay.rejectEffort 里的推理强度回 400“不支持这个值”；
// relay.stall 里的模型卡住：回了响应头以后什么都不发，直到客户端断开。
// 被拒绝和卡住的请求记在 rejected 里（{model, effort, reason}），不算进 requests，也不交给后面的剧本。
export function createMockProvider(){
  const requests=[],memoryRequests=[],greetingRequests=[],diaryRequests=[],goodnightRequests=[],reminderRequests=[],onboardingRequests=[],greeting={mode:'ok',delayMs:0,text:''},diary={mode:'ok',delayMs:0,text:''},goodnight={mode:'ok',delayMs:0,text:''},reminder={mode:'ok',delayMs:0,text:''},onboarding={mode:'ok',delayMs:0,text:''},recentRequests=[],recent={mode:'ok',delayMs:0,text:''},lifeRequests=[],life={mode:'ok',delayMs:0,text:''},weekRequests=[],week={mode:'ok',delayMs:0,text:''},overflowed=new Set();
  const relay={missing:new Set(),rejectEffort:new Set(),stall:new Set()},rejected=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    let payload;try{payload=JSON.parse(raw);}catch{res.writeHead(400);return res.end();}
    if(relay.missing.has(payload.model)){rejected.push({model:payload.model,effort:payload.reasoning?.effort??null,reason:'missing'});res.writeHead(404,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:{message:`The model \`${payload.model}\` does not exist or you do not have access to it.`,type:'invalid_request_error',code:'model_not_found'}}));}
    if(relay.stall.has(payload.model)){rejected.push({model:payload.model,effort:payload.reasoning?.effort??null,reason:'stall'});res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();return;}
    if(payload.reasoning?.effort&&relay.rejectEffort.has(payload.reasoning.effort)){rejected.push({model:payload.model,effort:payload.reasoning.effort,reason:'effort'});res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:{message:`Unsupported value: '${payload.reasoning.effort}' is not supported with the '${payload.model}' model.`,type:'invalid_request_error',param:'reasoning.effort',code:'unsupported_value'}}));}
    if(isMemoryRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};memoryRequests.push(record);return answerMemory(res,payload,record);}
    if(isGreetingRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};greetingRequests.push(record);return answerGreeting(res,payload,record,greeting);}
    if(isDiaryRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};diaryRequests.push(record);return answerDiary(res,payload,record,diary);}
    if(goodnightKind(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};goodnightRequests.push(record);return answerGoodnight(res,payload,record,goodnight);}
    if(isReminderRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};reminderRequests.push(record);return answerReminder(res,payload,record,reminder);}
    if(isOnboardingRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};onboardingRequests.push(record);return answerOnboarding(res,payload,record,onboarding);}
    if(isRecentRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};recentRequests.push(record);return answerRecent(res,payload,record,recent);}
    if(isLifeRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};lifeRequests.push(record);return answerLife(res,payload,record,life);}
    if(isWeekRequest(payload)){const record={url:req.url,authorization:req.headers.authorization,payload};weekRequests.push(record);return answerWeek(res,payload,record,week);}
    const record={url:req.url,authorization:req.headers.authorization,payload,closed:false};requests.push(record);
    const input=Array.isArray(payload.input)?payload.input:[];
    const lastUser=input.map(item=>item?.role).lastIndexOf('user'),userItem=input[lastUser];
    const serialized=JSON.stringify(Array.isArray(payload.input)?userItem||payload.input:payload.input);
    const toolOutput=input.slice(lastUser+1).reverse().find(item=>item&&item.type==='function_call_output');
    const summary=typeof input[0]?.content==='string'&&input[0].content.startsWith('You are a context summarization assistant');record.summary=summary;
    const kw=summary?'':serialized;
    if(summary&&JSON.stringify(input).includes('SUMMARY_FAIL')){res.writeHead(500,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:{message:'mock summary failure',type:'server_error'}}));}
    if(kw.includes('OVERFLOW_ALWAYS')||kw.includes('OVERFLOW_ONCE')&&!overflowed.has(kw)){overflowed.add(kw);record.overflow=true;res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:{message:'Your input exceeds the context window of this model. Please adjust your input and try again.',type:'invalid_request_error',code:'context_length_exceeded'}}));}
    if(kw.includes('FAIL_AUTH')){res.writeHead(401,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:{message:'Invalid API key mock-local-key',type:'invalid_request_error',code:'invalid_api_key'}}));}
    // 提醒的工具剧本：这一轮还没有工具结果、请求里也给了这个工具时，先回工具调用。
    const userText=typeof userItem?.content==='string'?userItem.content:(userItem?.content||[]).map(part=>part?.text||'').join('');
    const script=summary?null:reminderScript(userText,typeof input[0]?.content==='string'?input[0].content:'');record.script=script?.name||null;
    if(script&&!toolOutput&&(payload.tools||[]).some(tool=>tool.name===script.name)){record.toolCall=script;return streamToolCall(res,script,requests.length);}
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});res.flushHeaders();
    let sequence=0;const emit=(type,extra)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,sequence_number:sequence++,...extra})}\n\n`);
    const id=`resp_mock_${requests.length}`,messageId=`msg_mock_${requests.length}`;
    emit('response.created',{response:{id,object:'response',status:'in_progress',output:[]}});
    if(kw.includes('TOOL_PROBE')&&!toolOutput){
      // 一次工具调用：参数分两段流出，再给完整项，最后 completed。
      const call={id:`fc_mock_${requests.length}`,call_id:`call_mock_${requests.length}`,type:'function_call',name:'echo_probe',arguments:''};
      emit('response.output_item.added',{output_index:0,item:call});
      emit('response.function_call_arguments.delta',{item_id:call.id,output_index:0,delta:'{"text":'});
      emit('response.function_call_arguments.delta',{item_id:call.id,output_index:0,delta:'"探针"}'});
      emit('response.function_call_arguments.done',{item_id:call.id,output_index:0,arguments:'{"text":"探针"}'});
      const done={...call,arguments:'{"text":"探针"}',status:'completed'};
      emit('response.output_item.done',{output_index:0,item:done});
      emit('response.completed',{response:{id,object:'response',status:'completed',output:[done],usage:{input_tokens:20,output_tokens:8,total_tokens:28}}});
      return res.end();
    }
    const reasoning=!summary&&payload.reasoning?.summary?{id:`rs_mock_${requests.length}`,type:'reasoning',summary:[{type:'summary_text',text:'先想一想：用户的问题需要仔细分析。'}],encrypted_content:`ENC_MOCK_${requests.length}`}:null;
    if(reasoning){record.reasoning=payload.reasoning;emit('response.output_item.added',{output_index:0,item:{id:reasoning.id,type:'reasoning',summary:[]}});for(const delta of ['先想一想：','用户的问题需要仔细分析。'])emit('response.reasoning_summary_text.delta',{item_id:reasoning.id,output_index:0,summary_index:0,delta});emit('response.reasoning_summary_part.done',{item_id:reasoning.id,output_index:0,summary_index:0,part:reasoning.summary[0]});emit('response.output_item.done',{output_index:0,item:reasoning});}
    const at=reasoning?1:0;
    emit('response.output_item.added',{output_index:at,item:{id:messageId,type:'message',role:'assistant',status:'in_progress',content:[]}});
    emit('response.content_part.added',{item_id:messageId,output_index:at,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
    if(kw.includes('TIMEOUT')){const timer=setTimeout(()=>res.end(),4000);res.on('close',()=>{record.closed=true;clearTimeout(timer);});return;}
    const chunks=summary?['【摘要】','用户之前聊过的内容已经整理成这段摘要。']:toolOutput&&script?[toolAnswer(toolOutput.output)]:toolOutput?['工具返回：',String(toolOutput.output||'').slice(0,80)]:kw.includes('EXPOSE_KEY')?['凭据：mock-','local-','key。']:kw.includes('ASK_BACK')?['你今天的','面试怎么样了？']:['你好，','这是本地协议测试回复。',' 流式输出正常。'];let text='',index=0;
    const timer=setInterval(()=>{
      if(kw.includes('SLOW')&&index>=1)return;
      const delta=chunks[index++];text+=delta;
      emit('response.output_text.delta',{item_id:messageId,output_index:at,content_index:0,delta});
      if(index<chunks.length)return;
      clearInterval(timer);
      if(kw.includes('BROKEN_STREAM'))return res.end();
      const item={id:messageId,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
      emit('response.output_text.done',{item_id:messageId,output_index:at,content_index:0,text});
      emit('response.output_item.done',{output_index:at,item});
      const incomplete=kw.includes('INCOMPLETE');
      const outputTokens=incomplete?(payload.max_output_tokens||8192):10,forced=Number(kw.match(/USAGE=(\d+)/)?.[1]||0);
      emit(incomplete?'response.incomplete':'response.completed',{response:{id,object:'response',status:incomplete?'incomplete':'completed',output:[...(reasoning?[reasoning]:[]),item],incomplete_details:incomplete?{reason:'max_output_tokens'}:null,usage:{input_tokens:forced?Math.max(1,forced-outputTokens):20,output_tokens:outputTokens,total_tokens:forced||20+outputTokens}}});
      res.end();
    },45);
    res.on('close',()=>{record.closed=true;clearInterval(timer);});
  });
  return {server,requests,memoryRequests,greetingRequests,greeting,diaryRequests,diary,goodnightRequests,goodnight,reminderRequests,reminder,onboardingRequests,onboarding,recentRequests,recent,lifeRequests,life,weekRequests,week,relay,rejected};
}
