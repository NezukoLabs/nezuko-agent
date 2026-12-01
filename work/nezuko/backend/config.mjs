import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';

export const APP_ID = 'nezuko-pi-local-v1';
// 模型名：字母或数字开头，1 到 128 个字符，只含字母、数字和 . _ : / @ + -。
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
// 模型服务按接口地址认（providerOf）：硅基流动（api.siliconflow.cn、api.siliconflow.com）走 Chat Completions（openai-completions），
// 它的模型能看图，还能用它的生图接口画画（drawing.mjs），但没有联网搜索；其余地址照旧当成 Responses 中转站（ZeoAPI 这类，openai-responses），
// 原生联网搜索只有这一种有。id 也是 Pi 记在会话和每条回复上的供应方标识：中转站沿用原来的 zeoapi，已有的对话不受影响。
// name 是报错和页面上对它的称呼；model、fastModel、imageModel 是 config.env 没写时的主模型、快模型和画画用的模型。
// 硅基流动的三个默认按 2026-10-08 的实测定（架构说明的“接入硅基流动”）：Kimi-K2.6 能看图、会用工具、说话最自然，限流也最宽（每分钟 200 万 token）；
// Qwen3.6-35B-A3B 也能看图、会用工具，闲聊一两秒说完；Z-Image-Turbo 五秒左右画一张，动漫画风也好。contextWindow 是 MODEL_CONTEXT_WINDOW 没写时的上下文窗口：
// 硅基流动按模型限每分钟的 token 数（最低一档的 Qwen 是 4 万），窗口小一些，每次请求不至于太大，也省钱。
export const SILICONFLOW_HOSTS = Object.freeze(['api.siliconflow.cn', 'api.siliconflow.com']);
// voice：有没有语音接口（她的声音和语音输入，voice.mjs）；speechModel 是 VOICE_MODEL 没写时语音合成用的模型，listenModel 是 VOICE_INPUT_MODEL 没写时
// 语音识别用的模型。只有硅基流动有：2026-10-09 实测它的语音合成只剩 FunAudioLLM/CosyVoice2-0.5B（有 8 个预置音色）和 fnlp/MOSS-TTSD-v0.5（两人对话用，
// 没有预置音色），默认用前一个；语音识别有 6 个，都免费，同一段录音 SenseVoiceSmall 最快（0.8 秒），“嗯嗯”也认对了。callModel 是打电话时语音识别
// 默认用的模型（CALL_INPUT_MODEL 没写时）：2026-10-10 两轮各 20 句实测，SenseVoiceSmall 排队时 P90 9 秒（最慢 18 秒），Qwen/Qwen3-ASR-1.7B 两轮 P90 都在
// 0.3 秒、认得最准（38/40），打电话等不起，用它；按住说话照旧用 listenModel。
export const PROVIDERS = Object.freeze({
  zeoapi: Object.freeze({ id: 'zeoapi', name: '中转站', protocol: 'openai-responses', search: true, drawing: false, voice: false, model: 'gpt-6-astra', fastModel: 'gpt-6-astra', imageModel: '', speechModel: '', listenModel: '', callModel: '', contextWindow: 131072 }),
  siliconflow: Object.freeze({ id: 'siliconflow', name: '硅基流动', protocol: 'openai-completions', search: false, drawing: true, voice: true, model: 'Pro/moonshotai/Kimi-K2.6', fastModel: 'Qwen/Qwen3.6-35B-A3B', imageModel: 'Tongyi-MAI/Z-Image-Turbo', speechModel: 'FunAudioLLM/CosyVoice2-0.5B', listenModel: 'FunAudioLLM/SenseVoiceSmall', callModel: 'Qwen/Qwen3-ASR-1.7B', contextWindow: 65536 }),
});
// 音色：语音合成的预置音色名（小写字母开头，比如 claire），或者用录音做的音色（硅基流动给的 speech:名字:… 地址）。
export const VOICE_ID = /^(?:[a-z][a-z0-9_-]{0,31}|speech:[A-Za-z0-9._:-]{3,200})$/;
const hostnameOf = value => { try { return new URL(String(value)).hostname.toLowerCase(); } catch { return ''; } };
export const providerOf = baseUrl => SILICONFLOW_HOSTS.includes(hostnameOf(baseUrl)) ? PROVIDERS.siliconflow : PROVIDERS.zeoapi;
export const DEFAULTS = Object.freeze({
  API_BASE_URL:'https://www.zeoapi.com/v1', API_PROTOCOL:'openai-responses',
  API_MODEL:'gpt-6-astra', API_KEY:'', PORT:'4319',
  MAX_OUTPUT_TOKENS:'8192', REQUEST_TIMEOUT_SECONDS:'180', MAX_CONCURRENT_RUNS:'3',
  SEARCH_TIMEOUT_SECONDS:'60', SEARCH_CONNECT_TIMEOUT_SECONDS:'30', SEARCH_MAX_OUTPUT_TOKENS:'2048', SEARCH_CONTEXT_CHARS:'16000',
  MODEL_CONTEXT_WINDOW:'131072', CONTEXT_COMPACTION:'on', COMPACTION_RESERVE_TOKENS:'16384', COMPACTION_KEEP_RECENT_TOKENS:'20000',
  DOCUMENT_MAX_CHARS:'60000', DOCUMENT_TOTAL_CHARS:'120000', THINKING_LEVEL:'medium', API_MODEL_OPTIONS:'', MEMORY:'on', PERSONA:'human', GREETING:'on', DIARY:'on',
  WEATHER:'on', WEATHER_CITY:'', WEATHER_LATITUDE:'', WEATHER_LONGITUDE:'', SCENE:'on', GOODNIGHT:'on', CHAT_SPLIT:'on', REMINDERS:'on', ALLOWED_ORIGINS:'', TRUST_PROXY:'off',
  FAST_MODEL:'gpt-6-astra', AUTO_SWITCH_MODEL:'on', MEMORY_FAST_MODEL:'on', RECENT_DAYS:'on', QUICK_REPLIES:'on', CHAT_DETAILS:'off', HER_LIFE:'on', YOUR_WEEK:'on', IMAGES:'on', IMAGE_MODEL:'', IMAGE_HISTORY_TURNS:'4', GIFTS:'on',
  VOICE:'off', VOICE_AUTO:'chat', VOICE_MODEL:'', VOICE_HUMAN:'claire', VOICE_DEMON:'diana', VOICE_SPEED:'1', VOICE_VOLUME:'80',
  VOICE_INPUT:'on', VOICE_INPUT_SEND:'off', VOICE_INPUT_MODEL:'', CALL_INPUT_MODEL:''
});
const numberInRange=(value,fallback,min,max)=>{const n=Number(value);return Number.isInteger(n)&&n>=min&&n<=max?n:fallback;};
// 带小数的数（语速）：在范围里就取到两位小数，不然用默认。
const decimalInRange=(value,fallback,min,max)=>{const text=String(value??'').trim(),n=Number(text);return /^\d+(\.\d+)?$/.test(text)&&n>=min&&n<=max?Math.round(n*100)/100:fallback;};
// 除了本机地址（127.0.0.1 和 localhost 加端口）以外，还允许从哪些地址访问：逗号分隔的 http(s)://主机[:端口]，不带路径，最多 16 个。
// 以后放到服务器上、前面有 Nginx 时，写上对外的网址（比如 https://nezuko.example.com）；请求的 Host 和 Origin 都按它认。写错的那一项跳过。
export function allowedOrigins(value){
  const list=[];
  for(const item of String(value??'').split(',').map(text=>text.trim()).filter(Boolean).slice(0,16)){
    let url;try{url=new URL(item);}catch{continue;}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||!['','/'].includes(url.pathname))continue;
    list.push(url.origin);
  }
  return [...new Set(list)];
}
// TRUST_PROXY=on：服务前面是同一台机器上的反向代理（Nginx），访客的 IP 取 X-Forwarded-For 的最后一项（限速和登录记录用）。只有写 on 才算。
const trustProxyOf=value=>String(value??'off').trim().toLowerCase()==='on';
// 服务启动时读一次的访问设置（认哪些地址、信不信代理头）。和 readConfig 不同，这里从不报错：config.env 读不出来时按默认，只认本机、不信代理头。
// 改了这两项要重启服务。
export async function readAccess(file){
  let values={...DEFAULTS};
  try{values={...values,...parseEnv((await readFile(file,'utf8')).replace(/^\ufeff/,''))};}catch{}
  return {allowedOrigins:allowedOrigins(values.ALLOWED_ORIGINS),trustProxy:trustProxyOf(values.TRUST_PROXY)};
}
export async function readConfig(file) {
  // own 是 config.env 里真写了的；没写的按 DEFAULTS。主模型、快模型、画画的模型和协议没写时按模型服务定，所以要分得清写没写。
  let own={};
  try {own=parseEnv((await readFile(file,'utf8')).replace(/^\uFEFF/,''));}
  catch(error){if(error.code!=='ENOENT')throw new Error('无法读取 config.env，请检查文件格式。');}
  const values={...DEFAULTS,...own};
  let url;
  try{url=new URL(String(values.API_BASE_URL).trim());}catch{throw new Error('API_BASE_URL 不是有效地址。');}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('API_BASE_URL 需为不含密钥、查询参数的 HTTP(S) 地址。');
  const baseUrl=url.href.replace(/\/+$/,'');
  if(/\/responses$/.test(baseUrl))throw new Error('API_BASE_URL 请填到 /v1，不要包含 /responses。');
  if(/\/chat\/completions$/.test(baseUrl))throw new Error('API_BASE_URL 请填到 /v1，不要包含 /chat/completions。');
  // 模型服务按接口地址认（providerOf）；经过自己的代理接硅基流动时，可以写 API_PROVIDER=siliconflow 指定（测试的本地模拟服务也这样用）。
  // 协议跟着模型服务走：API_PROTOCOL 可以不写；写了就要和它对得上，免得改了地址却忘了改它。
  const forced=String(own.API_PROVIDER??'').trim().toLowerCase();
  if(forced&&!Object.hasOwn(PROVIDERS,forced))throw new Error('API_PROVIDER 只能写 siliconflow 或 zeoapi，或者删掉这一行（按接口地址认）。');
  const provider=forced?PROVIDERS[forced]:providerOf(baseUrl),protocol=provider.protocol,declared=String(own.API_PROTOCOL??'').trim();
  if(declared&&declared!==protocol)throw new Error(provider.id==='siliconflow'?'硅基流动走 Chat Completions：请把 config.env 里的 API_PROTOCOL 改成 openai-completions，或者删掉这一行。':'API_PROTOCOL 请填写 openai-responses，或者删掉这一行（只有硅基流动的地址走 openai-completions）。');
  const model=String(own.API_MODEL??provider.model).trim();
  const apiKey=String(values.API_KEY||'').trim();
  const missing=[];
  // 上下文窗口和压缩设置：预留给摘要请求和回复的空间最多占窗口一半；保留的近期消息最多占剩余空间一半，否则压缩腾不出位置。
  const contextWindow=numberInRange(own.MODEL_CONTEXT_WINDOW??provider.contextWindow,provider.contextWindow,8000,2000000);
  const compactionReserveTokens=Math.min(numberInRange(values.COMPACTION_RESERVE_TOKENS,16384,1024,200000),Math.floor(contextWindow/2));
  const compactionKeepRecentTokens=Math.min(numberInRange(values.COMPACTION_KEEP_RECENT_TOKENS,20000,1024,200000),Math.floor((contextWindow-compactionReserveTokens)/2));
  const compaction=String(values.CONTEXT_COMPACTION??'on').trim().toLowerCase()!=='off';
  // 长期记忆的总开关：只有写 off 才关；关掉后既不整理新记忆，也不把记忆带进对话。不进配置指纹，因为它不改 Pi 会话的配置。
  const memory=String(values.MEMORY??'on').trim().toLowerCase()!=='off';
  // 祢豆子的状态：human（人类时期，盘发系蝴蝶结，正常说话）或 demon（鬼时期，披发衔竹筒，只会说几个字），没写或写错按默认的人类时期。
  // 页面按它显示立绘，每一轮聊天按它选人设（persona.mjs）。每轮开始时读取，不进配置指纹，不改 Pi 会话的配置。
  // 规则和 persona.mjs 的 personaOf 相同；这里不导入它，因为启动器（launcher.mjs）只带着这个文件也要能停止服务。
  const persona=['human','demon'].includes(String(values.PERSONA??'').trim().toLowerCase())?String(values.PERSONA).trim().toLowerCase():'human';
  // 开场问候的开关：只有写 off 才关。打开时，新的空对话里祢豆子先说一两句（greeting.mjs）。不进配置指纹。
  const greeting=String(values.GREETING??'on').trim().toLowerCase()!=='off';
  // 小本子的日记开关：只有写 off 才关。打开时，有对话的每一天祢豆子会写一篇短短的日记（diary.mjs）；关掉后不再写、不发请求，已有的日记保留。不进配置指纹。
  const diary=String(values.DIARY??'on').trim().toLowerCase()!=='off';
  // 天气的开关：只有写 off 才关。所在城市是一个名字加它的经纬度（在设置里搜索后选一个，三项一起保存）：设了才会去查天气（weather.mjs），
  // 没设、或者经纬度读不成数字时不发任何请求。不进配置指纹。
  const weather=String(values.WEATHER??'on').trim().toLowerCase()!=='off';
  const weatherCity=Array.from(String(values.WEATHER_CITY??'').trim()).slice(0,40).join('');
  const coordinate=(value,limit)=>{const text=String(value??'').trim(),number=Number(text);return text&&Number.isFinite(number)&&Math.abs(number)<=limit?number:null;};
  const weatherLatitude=coordinate(values.WEATHER_LATITUDE,90),weatherLongitude=coordinate(values.WEATHER_LONGITUDE,180);
  // 场景跟着天气和季节（页面背景，app.js 的“场景”）：只有写 off 才关。打开时背景按季节换飘的东西，设了城市、开着天气时还跟着天气；关掉后回到原来的樱花。
  // 只给页面看，不发请求，不进配置指纹。
  const scene=String(values.SCENE??'on').trim().toLowerCase()!=='off';
  // 晚安入口的开关：只有写 off 才关。打开时，夜里（21:30 到次日 5:00）立绘旁边出现“晚安”（goodnight.mjs）。不进配置指纹。
  const goodnight=String(values.GOODNIGHT??'on').trim().toLowerCase()!=='off';
  // 分条回复的开关：只有写 off 才关。打开时，闲聊的系统提示请她把回复分成一到三小段（persona.mjs），页面按空行显示成几个气泡。不进配置指纹。
  const chatSplit=String(values.CHAT_SPLIT??'on').trim().toLowerCase()!=='off';
  // 提醒和待办的开关：只有写 off 才关。打开时，聊天里给模型 set_reminder 等四个工具（reminders.mjs），服务每 20 秒看一次有没有到点的；
  // 关掉后不给工具，也不再检查，已有的提醒和待办留着。不进配置指纹。
  const reminders=String(values.REMINDERS??'on').trim().toLowerCase()!=='off';
  // 按场合自动换模型（routing.mjs）：AUTO_SWITCH_MODEL 只有写 off 才关。打开时闲聊交给 FAST_MODEL（快模型，写错或没写时按默认），认真帮忙、深度思考、
  // 联网和带附件时交给 API_MODEL（主模型）；开场问候、晚安、日记这些后台的一次性请求也用快模型。都不进配置指纹：每一轮按选中的模型另算。
  const fastModel=MODEL_ID.test(String(own.FAST_MODEL??'').trim())?String(own.FAST_MODEL).trim():provider.fastModel;
  const modelRouting=String(values.AUTO_SWITCH_MODEL??'on').trim().toLowerCase()!=='off';
  // 每轮整理长期记忆用不用快模型（MEMORY_FAST_MODEL）：只有写 off 才关。2026-10-08 的记忆整理评测里快模型 Qwen3.6-35B-A3B 和主模型 Kimi-K2.6 一样准
  // （日子换算还更准），快一倍多，花费约三分之一。开着时和开场问候一样走 routing.mjs 的 backgroundModel：按场合自动换模型关着、没设快模型、
  // 快模型暂时不可用时还是主模型。每天一次的定期整理不受它影响，照旧用主模型。不进配置指纹。
  const memoryFast=String(values.MEMORY_FAST_MODEL??'on').trim().toLowerCase()!=='off';
  // 画画（drawing.mjs）：IMAGES 只有写 off 才关；IMAGE_MODEL 是画画用的模型，写错或没写时按模型服务的默认。只有硅基流动有生图接口，
  // 所以 drawing（这一轮给不给模型画画的工具）还要看模型服务。不进配置指纹：工具每一轮按开关给。
  const images=String(values.IMAGES??'on').trim().toLowerCase()!=='off';
  const imageModel=MODEL_ID.test(String(own.IMAGE_MODEL??'').trim())?String(own.IMAGE_MODEL).trim():provider.imageModel;
  const drawing=images&&provider.drawing&&Boolean(imageModel);
  // 特别的日子送你一张画（gifts.mjs）：只有写 off 才关。还要能画（drawing）才画。不进配置指纹。
  const gifts=String(values.GIFTS??'on').trim().toLowerCase()!=='off';
  // 她记得最近两天的开关：只有写 off 才关。打开时，系统提示和开场问候里带一小段“最近两天”（recent.mjs：昨天、前天的日记，没有日记时用上一段对话的摘要）。不进配置指纹。
  const recentDays=String(values.RECENT_DAYS??'on').trim().toLowerCase()!=='off';
  // 快捷回复的开关（页面上她说完以后输入框上方那几个一点就发的回复）：只有写 off 才关。只给页面看，不进配置指纹。
  const quickReplies=String(values.QUICK_REPLIES??'on').trim().toLowerCase()!=='off';
  // 聊天里显示模型名和上下文用量（设置“用量”页的开关）：只有写 on 才开。关着时每条回复下面的模型名只跟着操作那一行出现，输入框下面那行平时只留
  // 专注倒计时和一个很淡的连接小点（没配好、连不上、上下文到了 70% 以上时照旧写字）。只给页面看，不进配置指纹。
  const chatDetails=String(values.CHAT_DETAILS??'off').trim().toLowerCase()==='on';
  // 她自己的小日子的开关：只有写 off 才关。打开时，她每天有一两件月下小屋里的小事（life.mjs），聊天的系统提示里带一行，开场问候偶尔从这里说起，日记里也可以写到；
  // 关掉后不生成、不发请求，系统提示里也没有这一行。不进配置指纹。
  const herLife=String(values.HER_LIFE??'on').trim().toLowerCase()!=='off';
  // 察觉你最近的状态的开关：只有写 off 才关。打开时，每天第一次用到时把最近 7 天的记录整理成一小段“最近一周的你”（week.mjs），聊天的系统提示里带一行，
  // 开场问候偶尔顺口关心一句；关掉后不整理、不发请求，系统提示里也没有这一行。不进配置指纹。
  const yourWeek=String(values.YOUR_WEEK??'on').trim().toLowerCase()!=='off';
  // 她的声音（voice.mjs）：VOICE 只有写 on 才开，默认关。开着时 VOICE_AUTO 决定哪些话自动念出来：off（不自动念，点 🔊 才念）、chat（闲聊时，默认）、
  // all（她说的每一句；认真帮忙的长回复只念开头那句她自己的话）。VOICE_MODEL 是语音合成用的模型，写错或没写时按模型服务的默认；VOICE_HUMAN、VOICE_DEMON
  // 是两种人设各自的音色（VOICE_ID），写错时用默认的 claire（温柔女声）、diana（欢快女声）。VOICE_SPEED 是语速（0.5 到 2，默认 1），
  // VOICE_VOLUME 是音量（0 到 100，默认 80，在页面上调，不重新合成）。voiceSupported：模型服务有没有语音接口（只有硅基流动有）。都不进配置指纹。
  const voice=String(values.VOICE??'off').trim().toLowerCase()==='on';
  const voiceAuto=['off','chat','all'].includes(String(values.VOICE_AUTO??'').trim().toLowerCase())?String(values.VOICE_AUTO).trim().toLowerCase():'chat';
  const voiceModel=MODEL_ID.test(String(own.VOICE_MODEL??'').trim())?String(own.VOICE_MODEL).trim():provider.speechModel;
  const voiceOf=(value,fallback)=>VOICE_ID.test(String(value??'').trim())?String(value).trim():fallback;
  const voiceHuman=voiceOf(values.VOICE_HUMAN,DEFAULTS.VOICE_HUMAN),voiceDemon=voiceOf(values.VOICE_DEMON,DEFAULTS.VOICE_DEMON);
  const voiceSpeed=decimalInRange(values.VOICE_SPEED,1,0.5,2),voiceVolume=numberInRange(values.VOICE_VOLUME,80,0,100);
  // 语音输入（按住说话，voice.mjs 的 listen）：VOICE_INPUT 只有写 off 才关（关着时输入框下面没有麦克风）；VOICE_INPUT_SEND 只有写 on 才开（认出来的字
  // 填进输入框以后直接发出去，默认只填进去）；VOICE_INPUT_MODEL 是语音识别用的模型，写错或没写时按模型服务的默认。和她的声音一样只有硅基流动有。不进配置指纹。
  const voiceInput=String(values.VOICE_INPUT??'on').trim().toLowerCase()!=='off';
  const voiceInputSend=String(values.VOICE_INPUT_SEND??'off').trim().toLowerCase()==='on';
  const voiceInputModel=MODEL_ID.test(String(own.VOICE_INPUT_MODEL??'').trim())?String(own.VOICE_INPUT_MODEL).trim():provider.listenModel;
  // 打电话（页面的“打电话”）：CALL_INPUT_MODEL 是打电话时语音识别用的模型，写错或没写时按模型服务的默认（硅基流动 Qwen/Qwen3-ASR-1.7B）。不进配置指纹。
  const callInputModel=MODEL_ID.test(String(own.CALL_INPUT_MODEL??'').trim())?String(own.CALL_INPUT_MODEL).trim():provider.callModel||voiceInputModel;
  if(!apiKey||/^(your_api_key|sk-xxx|请填写)/i.test(apiKey))missing.push('API_KEY');
  if(!model)missing.push('API_MODEL');
  return {
    baseUrl,protocol,provider:provider.id,providerName:provider.name,providerForced:Boolean(forced),webSearch:provider.search,images,imageModel,drawing,model,apiKey,missing,ready:!missing.length,
    port:numberInRange(values.PORT,4319,1024,65535),
    maxOutputTokens:numberInRange(values.MAX_OUTPUT_TOKENS,8192,64,32768),
    timeoutMs:numberInRange(values.REQUEST_TIMEOUT_SECONDS,180,1,600)*1000,
    maxConcurrentRuns:numberInRange(values.MAX_CONCURRENT_RUNS,3,1,16),
    // 最近几条用户消息里的图片照发给模型（IMAGE_HISTORY_TURNS，1 到 20，默认 4，用户发一条算一条），更早的换成一句“这里发过一张图片……”
    // （pi-session.mjs 的 recentImagesOnly）。每一轮按它，不进配置指纹。
    imageTurns:numberInRange(values.IMAGE_HISTORY_TURNS,4,1,20),
    searchTimeoutMs:numberInRange(values.SEARCH_TIMEOUT_SECONDS,60,1,180)*1000,
    searchConnectTimeoutMs:numberInRange(values.SEARCH_CONNECT_TIMEOUT_SECONDS,30,1,180)*1000,
    searchMaxOutputTokens:numberInRange(values.SEARCH_MAX_OUTPUT_TOKENS,2048,64,8192),
    searchContextChars:numberInRange(values.SEARCH_CONTEXT_CHARS,16000,16000,64000),
    contextWindow,compaction,compactionReserveTokens,compactionKeepRecentTokens,memory,memoryFast,persona,greeting,diary,weather,weatherCity,weatherLatitude,weatherLongitude,scene,goodnight,chatSplit,reminders,fastModel,modelRouting,recentDays,quickReplies,chatDetails,herLife,yourWeek,gifts,
    voice,voiceAuto,voiceModel,voiceHuman,voiceDemon,voiceSpeed,voiceVolume,voiceSupported:provider.voice===true,voiceInput,voiceInputSend,voiceInputModel,callInputModel,
    allowedOrigins:allowedOrigins(values.ALLOWED_ORIGINS),trustProxy:trustProxyOf(values.TRUST_PROXY),
    // 一条消息里交给模型的文档正文：每份最多 DOCUMENT_MAX_CHARS 字，合计最多 DOCUMENT_TOTAL_CHARS 字。
    // 深度思考打开时交给 Pi 的思考档位；关着时每一轮都设为 off。
    // 设置里记住的常用模型，逗号分隔，最多 12 个，无效的名字跳过。
    modelOptions:[...new Set(String(values.API_MODEL_OPTIONS||'').split(',').map(item=>item.trim()).filter(item=>MODEL_ID.test(item)))].slice(0,12),
    thinkingLevel:['low','medium','high'].includes(String(values.THINKING_LEVEL).trim().toLowerCase())?String(values.THINKING_LEVEL).trim().toLowerCase():'medium',
    documentMaxChars:numberInRange(values.DOCUMENT_MAX_CHARS,60000,1000,400000),documentTotalChars:numberInRange(values.DOCUMENT_TOTAL_CHARS,120000,1000,800000),
    fingerprint:createHash('sha256').update(JSON.stringify([baseUrl,protocol,model,apiKey,values.MAX_OUTPUT_TOKENS,contextWindow,compaction,compactionReserveTokens,compactionKeepRecentTokens])).digest('hex')
  };
}
export function publicConfig(config) {
  return {app:APP_ID,ready:config.ready,missing:config.missing,model:config.model,protocol:config.protocol,provider:config.provider||PROVIDERS.zeoapi.id,providerName:config.providerName||PROVIDERS.zeoapi.name,webSearch:config.webSearch!==false,images:config.images!==false,drawing:config.drawing===true,gifts:config.gifts!==false,imageModel:config.imageModel||'',baseUrl:config.baseUrl,contextWindow:config.contextWindow,compaction:config.compaction,memory:config.memory!==false,greeting:config.greeting!==false,diary:config.diary!==false,weather:config.weather!==false,scene:config.scene!==false,goodnight:config.goodnight!==false,chatSplit:config.chatSplit!==false,chatDetails:config.chatDetails===true,reminders:config.reminders!==false,modelOptions:config.modelOptions||[],fastModel:config.fastModel||'',modelRouting:config.modelRouting!==false,recentDays:config.recentDays!==false,quickReplies:config.quickReplies!==false,herLife:config.herLife!==false,yourWeek:config.yourWeek!==false,
    voice:config.voice===true,voiceAuto:config.voiceAuto||'chat',voiceVolume:Number.isInteger(config.voiceVolume)?config.voiceVolume:80,voiceSupported:config.voiceSupported===true,
    voiceInput:config.voiceInput!==false,voiceInputSend:config.voiceInputSend===true,voiceInputSupported:config.voiceSupported===true&&MODEL_ID.test(String(config.voiceInputModel||'')),callSupported:config.voiceSupported===true&&MODEL_ID.test(String(config.callInputModel||''))};
}
// 中转站说找不到这个模型（和 cleanError 认“找不到这个接口或模型”用同一个写法）；按场合换模型时，快模型找不到就改用主模型重发（pi-session.mjs）。
export const modelMissing=text=>/\b404\b|model[ _]?not[ _]?found|no available channel for model|model.{0,30}(not found|does not exist|unavailable)/i.test(String(text??''));
// 中转站不接受这次写的推理强度（比如某个模型不支持 none）：去掉推理强度重发一次。
export const effortRejected=text=>/reasoning\.effort|unsupported value: '[a-z]+' is not supported/i.test(String(text??''));
// 硅基流动不接受这次写的思考开关（enable_thinking，有的模型不认这个参数）：去掉它重发一次，这个模型以后也不再写（pi-session.mjs）。
// 实测常见的模型都会忽略不认的思考参数，这只是保险。
export const thinkingSwitchRejected=text=>/enable_thinking|thinking_budget/i.test(String(text??''))&&/not support|unsupported|invalid|not allowed|unknown|unrecognized|extra|value error/i.test(String(text??''));
// 被限流了（429，硅基流动按模型限每分钟的请求数和 token 数）：快模型被限流时改用主模型重发（pi-session.mjs）。余额不足是 403，不算。
export const rateLimited=text=>/\b429\b|rate.?limit/i.test(String(text??''));
// 模型服务这会儿太忙（503；硅基流动回“50508 System is too busy now”，2026-10-12 实测快模型遇到过）：快模型这样时也改用主模型重发（pi-session.mjs）。
export const providerBusy=text=>/\b503\b|\b50508\b|too busy|overloaded/i.test(String(text??''));
// 硅基流动说这个模型不是视觉模型（code 20041 “The model is not a VLM”）：把请求里的图片换成文字重发一次（pi-session.mjs）。
export const visionRejected=text=>/\b20041\b|not a VLM|vision language model/i.test(String(text??''));
// 报错里对模型服务的称呼跟着接口地址：硅基流动，其余（包括读不出配置时）叫“中转站”，和原来一样。页面按“API Key”“拒绝访问”“额度”“找不到这个接口或模型”这些字认是哪一种错。
export function cleanError(error,config={}) {
  let text=String(error?.message||error||'未知错误');
  if(config.apiKey)text=text.split(config.apiKey).join('[已隐藏密钥]');
  const who=config.providerName||PROVIDERS.zeoapi.name,silicon=config.provider===PROVIDERS.siliconflow.id;
  // 状态码按完整的数字匹配：中转站错误里常带一长串请求编号，里面恰好出现 401、404 之类的数字不能算数。
  if(/\b401\b|invalid.{0,12}(api.?key|token)|(api.?key|token) is invalid|unauthorized/i.test(text))return `${who}未接受 API Key，请在设置的“模型和服务”里重新填写（或检查 config.env 中的密钥）。`;
  // 硅基流动余额不够时回的是 403，和没权限分开说。
  if(silicon&&/balance|余额/i.test(text))return `${who}额度不足或请求过于频繁，请检查余额和限额后重试。`;
  if(/\b403\b|forbidden/i.test(text))return silicon?'硅基流动拒绝访问：这个模型可能要先在硅基流动完成实名认证，或者这个账号还不能用它。':'中转站拒绝访问，请确认该密钥有此模型的权限。';
  if(/\b429\b|rate.?limit|quota|insufficient/i.test(text))return `${who}额度不足或请求过于频繁，请检查余额和限额后重试。`;
  if(modelMissing(text))return `${who}找不到这个接口或模型，请在设置的“模型和服务”里核对接口地址和模型名。`;
  // 放在“找不到模型”后面：中转站找不到模型时也有回 503 的（“No available channel for model”）。
  if(providerBusy(text))return `${who}这会儿太忙了，请稍后重试。`;
  if(visionRejected(text))return `这个模型看不了图片，请在设置的“模型和服务”里换一个能看图的模型再发。`;
  if(/timeout|timed out|超时/i.test(text))return '回复等待超时，请稍后重试。';
  if(/context_length_exceeded|maximum context|context window|too many tokens|prompt.{0,20}too long|上下文.{0,12}(超|过长)/i.test(text))return '本轮上下文超过当前模型或渠道支持的范围，自动压缩较早的对话后仍然放不下。请新建对话，或把 config.env 里的 MODEL_CONTEXT_WINDOW 改成模型实际的上下文长度。';
  if(/fetch failed|ECONN|ENOTFOUND|network/i.test(text))return `无法连接模型接口，请检查网络与${silicon?'硅基流动的':'中转站'}地址。`;
  return text.replace(/Bearer\s+\S+/gi,'Bearer [已隐藏密钥]').replace(/sk-[A-Za-z0-9_-]+/g,'[已隐藏密钥]').slice(0,360);
}
