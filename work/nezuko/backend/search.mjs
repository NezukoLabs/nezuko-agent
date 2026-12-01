import { createHash } from 'node:crypto';
import { createRedactor } from './secrets.mjs';

// Application-owned contracts: no Pi, Session, Lane, provider credentials or
// executable tool/checkpoint state crosses this module's public data boundary.
const statuses=new Set(['enabled','searching','answering','completed','not_used','failed','answer_incomplete','stopped','interrupted']);
const clipped=(value,max=500)=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').slice(0,max);
export function safeSourceUrl(value,redact=x=>x){
  if(typeof value!=='string'||value.length>4096||redact(value)!==value)return null;
  try{const decoded=decodeURIComponent(value);if(redact(decoded)!==decoded)return null;const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return null;
    for(const key of [...url.searchParams.keys()])if(/^(api[-_]?key|key|token|access_token|authorization|secret|password)$/i.test(key))url.searchParams.delete(key);
    url.hash='';return url.href;
  }catch{return null;}
}
export function normalizeSearch(value,redact=x=>x){
  if(!value||value.enabled!==true)return null;
  const sources=[],byUrl=new Map(),idMap=new Map();
  for(const source of (Array.isArray(value.sources)?value.sources:[]).slice(0,64)){
    const url=safeSourceUrl(source?.url,redact);if(!url)continue;
    const id='s_'+createHash('sha256').update(url).digest('hex').slice(0,24);if(source.id)idMap.set(source.id,id);
    if(byUrl.has(url))continue;byUrl.set(url,id);
    sources.push({id,url,title:clipped(redact(source.title||new URL(url).hostname),300),domain:new URL(url).hostname,kind:'search_summary',origin:source.origin==='citation'?'citation':'search'});
  }
  const ids=new Set(sources.map(source=>source.id)),citations=[],seen=new Set();
  for(const citation of (Array.isArray(value.citations)?value.citations:[]).slice(0,160)){
    const sourceId=idMap.get(citation.sourceId)||citation.sourceId;if(!ids.has(sourceId))continue;
    const valid=Number.isInteger(citation.start)&&Number.isInteger(citation.end)&&citation.start>=0&&citation.end>=citation.start&&citation.end<=1000000;
    const row={sourceId,start:valid?citation.start:null,end:valid?citation.end:null};const key=JSON.stringify(row);if(seen.has(key))continue;seen.add(key);citations.push(row);
  }
  return {version:1,enabled:true,required:value.required===true,occurred:value.occurred===true,status:statuses.has(value.status)?value.status:'enabled',requests:Math.min(1,Math.max(0,Number(value.requests)||0)),
    calls:(Array.isArray(value.calls)?value.calls:[]).slice(0,32).map(call=>({id:clipped(redact(call.id),100),status:['in_progress','searching','completed','failed'].includes(call.status)?call.status:'in_progress',queries:[...new Set((Array.isArray(call.queries)?call.queries:[]).filter(q=>typeof q==='string').map(q=>clipped(redact(q))))].slice(0,12)})),
    sources,citations,error:clipped(redact(value.error),360)};
}
export function requiresSearch(text){
  if(/(?:不要|无需|不必|别)(?:再|进行)?(?:联网|上网|搜索|检索)|(?:do not|don't|without)\s+(?:search|browse)/i.test(text))return false;
  return /(?:请|帮我|务必|必须|麻烦|能否|能不能).{0,12}(?:联网|上网|搜索|检索|查证|核实|查一下|查一查)|^(?:联网|上网|搜索|检索|查证|查一下)|(?:联网|上网).{0,12}(?:核实|核验|查询|查证|查一下|搜索)|(?:搜索一下|检索一下|搜一下|查一查)|(?:search|look up|browse|verify).{0,15}(?:online|web|internet)/i.test(text);
}
export function searchFailure(error,status=0){
  const text=String(error?.message||error||'');
  if(/context_length_exceeded|maximum context|context window|too many tokens|input.{0,30}(token|long)|上下文.{0,10}(超限|过长)/i.test(text))return '当前会话上下文超过模型支持的长度，请新建对话或缩短输入后重试。';
  if(status===401||/invalid.{0,12}(key|token)|unauthoriz/i.test(text))return '联网请求鉴权失败，请检查本地密钥及渠道权限。';
  if(status===403)return '当前密钥或渠道没有联网搜索权限。';
  if(status===429)return '联网请求达到渠道限额或余额不足，请稍后重试。';
  if(/unsupported parameter/i.test(text))return '当前渠道拒绝联网请求参数；请核对渠道兼容性，不会自动降级为已联网回答。';
  if(/not support|unsupported|not available|unavailable|web_search|model.*not found/i.test(text))return '当前模型或渠道不支持原生联网搜索，请关闭联网重试或调整本地模型配置。';
  return text||'联网请求失败，请稍后重试。';
}
export function disableNativeSearch(payload){
  const next={...payload,tools:(payload.tools||[]).filter(tool=>!['web_search','web_search_preview'].includes(tool.type))};
  delete next.max_tool_calls;if(!next.tools.length)next.tool_choice='none';
  if(next.include)next.include=next.include.filter(value=>value!=='web_search_call.action.sources');return next;
}
/** One native Responses request, captured through the SDK's public fetch hook.
 * No extra model call, retries, hidden thoughts or independently replayed search.
 * The one exception: a response that ended by calling the application's function tools (say set_reminder) is a step, not
 * the answer. Pi runs the tool and sends its result in the next request of the same run, which may follow (up to
 * MAX_STEPS requests in all). Sources and search calls add up over the run; the answer's text and citations are those
 * of the last response.
 * preparePayload/fetch can be used by any backend that speaks Responses. */
const MAX_STEPS=6;
export function createZeoSearch({config,enabled=false,query='',signal,onUpdate,fetchImpl=globalThis.fetch}){
  enabled=enabled===true;
  const redact=createRedactor([config.apiKey]);
  let state={version:1,enabled:!!enabled,required:enabled&&requiresSearch(query),occurred:false,status:'enabled',requests:0,calls:[],sources:[],citations:[],error:''};
  let last='',tail=Promise.resolve(),finished=false,rawText='',rawCitations=[],sourceMap=new Map(),callMap=new Map(),lastFailure=null;
  // toolStep: the last response called function tools and the run goes on; stepEnded: this request's stream has its terminal event.
  let toolStep=false,stepEnded=false;
  const snapshot=()=>normalizeSearch(state,redact);
  const emit=()=>{if(!enabled)return Promise.resolve();const view=snapshot(),json=JSON.stringify(view);if(json===last)return tail;last=json;tail=tail.then(()=>onUpdate?.(view));return tail;};
  function source(url,title,origin){url=safeSourceUrl(url,redact);if(!url)return null;let row=sourceMap.get(url);
    if(!row&&sourceMap.size<64){row={id:'s_'+createHash('sha256').update(url).digest('hex').slice(0,24),url,title:clipped(redact(title||new URL(url).hostname),300),origin};sourceMap.set(url,row);}
    if(row&&title&&row.title===new URL(url).hostname)row.title=clipped(redact(title),300);state.sources=[...sourceMap.values()];return row?.id;
  }
  function annotation(value){if(value?.type!=='url_citation')return;const a=value.url_citation||value,id=source(a.url,a.title,'citation');if(id&&rawCitations.length<160)rawCitations.push({sourceId:id,start:a.start_index,end:a.end_index});}
  function item(value){
    if(value?.type==='web_search_call'){
      state.occurred=true;const id=clipped(value.id||'search',100);let call=callMap.get(id);
      if(!call&&callMap.size<32){call={id,status:'in_progress',queries:[]};callMap.set(id,call);}if(!call)return;
      call.status=value.status||call.status;const action=value.action||{};
      for(const q of [action.query,...(Array.isArray(action.queries)?action.queries:[])])if(typeof q==='string')call.queries.push(clipped(redact(q)));
      call.queries=[...new Set(call.queries)].slice(0,12);state.calls=[...callMap.values()];
      for(const found of Array.isArray(action.sources)?action.sources:[])source(typeof found==='string'?found:found?.url,found?.title,'search');
      if(call.status==='failed'){state.status='failed';state.error='原生搜索未成功完成。';}
      else if(!finished)state.status=[...callMap.values()].every(entry=>entry.status==='completed')?'answering':'searching';
    }
    if(value?.type==='message')for(const part of value.content||[])for(const a of part.annotations||[])annotation(a);
  }
  async function event(value){
    if(finished||stepEnded)return;
    const type=value.type||'';
    if(type.startsWith('response.web_search_call.'))item({type:'web_search_call',id:value.item_id||value.id,status:type.split('.').at(-1),action:value.action});
    if(type==='response.output_item.added'||type==='response.output_item.done')item(value.item);
    if(type==='response.output_text.annotation.added')annotation(value.annotation);
    if(type==='response.output_text.delta'){rawText+=value.delta||'';if(state.occurred&&state.status!=='failed')state.status='answering';}
    if(type==='response.output_text.done'&&typeof value.text==='string'&&!rawText)rawText=value.text;
    if(type==='response.completed'||type==='response.incomplete'){
      const output=value.response?.output||[];for(const entry of output)item(entry);
      if(state.calls.some(call=>call.status!=='completed'))throw new Error('原生搜索没有完整结束，不能标记为联网成功。');
      if(state.status==='failed')throw new Error(state.error);
      // 只调了函数工具：Pi 执行工具后会带着结果再请求一次，回答在那一次里。
      if(type==='response.completed'&&output.some(entry=>entry?.type==='function_call')){toolStep=true;stepEnded=true;await emit();return;}
      const parts=output.filter(entry=>entry.type==='message').flatMap(entry=>entry.content||[]).filter(part=>part.type==='output_text');
      const text=parts.map(part=>part.text||'').join('');if(text)rawText=text;
      if(parts.length>1){let offset=0;const mapped=[];
        for(const part of parts){for(const annotation of part.annotations||[])if(annotation.type==='url_citation'){const a=annotation.url_citation||annotation,id=source(a.url,a.title,'citation');if(id)mapped.push({sourceId:id,start:Number.isInteger(a.start_index)?offset+a.start_index:null,end:Number.isInteger(a.end_index)?offset+a.end_index:null});}offset+=(part.text||'').length;}
        rawCitations=mapped.length?mapped:rawCitations.map(c=>({...c,start:null,end:null}));
      }
      const cleanText=redact(rawText);state.citations=rawCitations.map(c=>cleanText===rawText&&Number.isInteger(c.start)&&Number.isInteger(c.end)&&c.start>=0&&c.end<=cleanText.length?c:{...c,start:null,end:null});
      if(state.required&&!state.occurred)throw new Error('接口没有返回真实搜索调用，无法确认已联网；请检查当前模型和渠道。');
      if(type==='response.incomplete'){
        const reason=clipped(redact(value.response?.incomplete_details?.reason||''),100);
        state.status='answer_incomplete';
        state.error=reason==='max_output_tokens'?'回答达到本轮输出上限，已保留部分内容和来源。':'本轮回答未完成，已保留已收到的内容和来源。';
      }else if(!rawText.trim()){
        state.status='answer_incomplete';
        state.error=state.sources.length?'已取得来源，但接口没有返回可显示的回答。':'接口没有返回可显示的回答。';
      }else state.status=state.occurred?'completed':'not_used';
      finished=true;
    }
    if(type==='response.failed'||type==='error')throw new Error(searchFailure(value.response?.error||value.error||value.message));
    await emit();
  }
  const hasSearchEvidence=()=>state.sources.length>0||state.calls.some(call=>call.status==='completed');
  async function fail(error,aborted=false){
    if(finished)return;
    lastFailure=error;
    const timedOut=error?.code==='SEARCH_CONNECT_TIMEOUT'||error?.code==='SEARCH_IDLE_TIMEOUT'||error?.code==='SEARCH_TOTAL_TIMEOUT'||error?.code==='TIMEOUT';
    state.status=aborted?'stopped':hasSearchEvidence()?'answer_incomplete':'failed';
    const saved=[state.sources.length?'部分来源':'',rawText?'部分回复':''].filter(Boolean);
    const detail=saved.length?`已保留${saved.join('和')}。`:'检索已结束，但回答未完成。';
    const partialTimeout=`${error?.code==='SEARCH_TOTAL_TIMEOUT'?'本轮请求达到总时限':error?.code==='SEARCH_IDLE_TIMEOUT'?'本轮请求长时间没有有效进展':'本轮请求超时'}，${detail}`;
    state.error=aborted?'已停止联网请求':timedOut&&hasSearchEvidence()?partialTimeout:redact(searchFailure(error));
    await emit();
  }
  return {
    get state(){return snapshot();},initialize:emit,
    preparePayload(payload){
      const next=disableNativeSearch(payload);if(!enabled)return next;
      // 用户明确要求联网核实时，这一轮的第一次请求必须调用工具；这一轮已经有工具结果（比如先设了个提醒）以后不再强制，
      // 不然模型每次都得再调一个工具，停不下来。
      const input=Array.isArray(next.input)?next.input:[],lastUser=input.map(item=>item?.role).lastIndexOf('user');
      const answered=input.slice(lastUser+1).some(item=>item?.type==='function_call_output');
      next.tools=[...next.tools,{type:'web_search'}];next.tool_choice=state.required&&!answered?'required':'auto';next.include=[...new Set([...(next.include||[]),'web_search_call.action.sources'])];
      next.store=false;next.stream=true;next.max_output_tokens=Math.min(config.maxOutputTokens||8192,config.searchMaxOutputTokens||2048);
      // Pi has already assembled the normal conversation context. Searching is
      // an option on this same Responses call, not a reason to replace input.
      // SEARCH_CONTEXT_CHARS remains accepted by config for older installs but
      // no longer truncates the answer's conversation context.
      return next;
    },
    async fetch(input,init){
      if(!enabled)return fetchImpl(input,init);
      if(state.requests>=1&&!toolStep||state.requests>=MAX_STEPS)throw new Error('本轮联网请求次数已达上限，不会自动重试付费请求。');
      // 接着上一步（工具的结果）的请求：这一次的回答重新收集。
      if(toolStep){toolStep=false;rawText='';rawCitations=[];}stepEnded=false;
      const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
      if(url.href.replace(/\/+$/,'')!==config.baseUrl.replace(/\/+$/,'')+'/responses')throw new Error('联网请求地址与当前配置不一致。');
      state.requests++;await emit();
      const timeoutController=new AbortController(),signals=[init?.signal,signal,timeoutController.signal].filter(Boolean),combined=AbortSignal.any(signals);
      const connectMs=config.searchConnectTimeoutMs||30000,idleMs=config.searchTimeoutMs||60000,totalMs=config.timeoutMs||180000;
      let connectTimer,idleTimer,totalTimer,reader,buffer='',bytes=0,firstResponse=false,lastSequence=-1;
      const decoder=new TextDecoder(),encoder=new TextEncoder();
      const timeout=(code,message)=>{if(!combined.aborted&&!finished&&!stepEnded)timeoutController.abort(Object.assign(new Error(message),{code}));};
      const cleanup=()=>{clearTimeout(connectTimer);clearTimeout(idleTimer);clearTimeout(totalTimer);};
      const idle=()=>{clearTimeout(idleTimer);idleTimer=setTimeout(()=>timeout('SEARCH_IDLE_TIMEOUT','联网请求长时间没有有效进展，已超时。'),idleMs);};
      const progress=()=>{if(!firstResponse){firstResponse=true;clearTimeout(connectTimer);}idle();};
      // Some test transports and proxies do not reject a pending read when the
      // fetch signal aborts. Race the signal so each deadline remains finite.
      const abortable=promise=>new Promise((resolve,reject)=>{
        if(combined.aborted){reject(combined.reason);return;}
        const abort=()=>reject(combined.reason);combined.addEventListener('abort',abort,{once:true});
        Promise.resolve(promise).then(resolve,reject).finally(()=>combined.removeEventListener('abort',abort));
      });
      const stopReader=reason=>{if(reader)void reader.cancel(reason).catch(()=>{});};
      const reportFailure=async error=>{
        cleanup();
        const externalReason=signal?.aborted?signal.reason:init?.signal?.aborted?init.signal.reason:null;
        const issue=timeoutController.signal.aborted?timeoutController.signal.reason:externalReason?.code==='TIMEOUT'?externalReason:error;
        const stopped=!!externalReason&&!timeoutController.signal.aborted&&externalReason?.code!=='TIMEOUT';
        await fail(issue,stopped);return new Error(state.error||redact(searchFailure(issue)));
      };
      // Return only complete SSE frames. After the authoritative terminal
      // frame, close this Response immediately and cancel the upstream reader;
      // the Pi SDK still receives the final output, sources, and citations.
      async function frames(){
        buffer=buffer.replace(/\r\n/g,'\n');let boundary,out='';
        while((boundary=buffer.indexOf('\n\n'))>=0){
          const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
          const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
          if(!data||data==='[DONE]')continue;
          let parsed;try{parsed=JSON.parse(data);}catch{throw new Error('联网流返回了无效数据。');}
          if(Number.isInteger(parsed.sequence_number)){
            if(parsed.sequence_number<=lastSequence)continue;
            lastSequence=parsed.sequence_number;
          }
          const before=JSON.stringify(snapshot()),length=rawText.length;
          await event(parsed);
          const meaningful=!firstResponse&&typeof parsed.type==='string'&&parsed.type.startsWith('response.')||before!==JSON.stringify(snapshot())||rawText.length>length;
          if(meaningful&&!finished&&!stepEnded)progress();
          out+=frame+'\n\n';
          if(finished||stepEnded){buffer='';break;}
        }
        if(buffer.length>2_000_000)throw new Error('联网响应单帧过大，已停止接收。');
        return out;
      }
      connectTimer=setTimeout(()=>timeout('SEARCH_CONNECT_TIMEOUT','联网请求等待首个响应超时，请稍后重试。'),connectMs);
      totalTimer=setTimeout(()=>timeout('SEARCH_TOTAL_TIMEOUT','本轮请求达到总时限，已停止等待。'),totalMs);
      try{
        const response=await abortable(fetchImpl(input,{...init,signal:combined}));
        if(!response.ok){let data;try{data=await abortable(response.json());}catch{}throw new Error(searchFailure(data?.error||`HTTP ${response.status}`,response.status));}
        if(!response.body)throw new Error('联网接口没有返回响应流。');reader=response.body.getReader();
        const body=new ReadableStream({
          async pull(controller){try{
            while(!finished&&!stepEnded){
              const chunk=await abortable(reader.read());
              if(chunk.done){buffer+=decoder.decode();const remaining=await frames();if(remaining)controller.enqueue(encoder.encode(remaining));if(!finished&&!stepEnded)throw new Error('联网响应意外断流，未收到完整结束事件。');break;}
              bytes+=chunk.value.byteLength;if(bytes>8_000_000)throw new Error('联网响应超过本轮接收上限。');
              buffer+=decoder.decode(chunk.value,{stream:true});const complete=await frames();if(complete){controller.enqueue(encoder.encode(complete));break;}
            }
            if(finished||stepEnded){cleanup();stopReader('Response terminal event received');controller.close();}
          }catch(error){stopReader(error);controller.error(await reportFailure(error));}},
          async cancel(reason){cleanup();stopReader(reason);if(!finished&&!stepEnded&&!lastFailure)await fail(reason||new Error('联网连接已停止'),!!signal?.aborted);}
        });
        const headers=new Headers(response.headers);headers.delete('content-length');headers.delete('content-encoding');return new Response(body,{status:response.status,statusText:response.statusText,headers});
      }catch(error){stopReader(error);throw await reportFailure(error);}
    },
    async settle(error){if(enabled&&error&&!finished&&!lastFailure)await fail(error,signal?.aborted&&signal.reason?.code!=='TIMEOUT');await tail;return snapshot();}
  };
}
