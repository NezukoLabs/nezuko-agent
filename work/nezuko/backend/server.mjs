import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createReadStream, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createUploadStore, IMAGE_TYPES, MAX_UPLOAD_BYTES, sanitizeName, isUploadId, documentKindOf, mimeTypeOf } from './uploads.mjs';
import { createDocumentParser, planDocuments, frameForModel } from './documents.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { APP_ID,readConfig,readAccess,publicConfig,cleanError } from './config.mjs';
import { openAuth,maskPhone,cleanIp,isLoopback,readCookie,cookieName,sessionCookie,clearedCookie } from './auth.mjs';
import { createSettingsStore } from './settings.mjs';
import { ApplicationService, DRAWING_VIEW, parseDrawingKey } from './application.mjs';
import { createDefaultRegistry } from './backends/index.mjs';
import { createTools } from './tools/index.mjs';
import { reminderTools, REMINDER_LIMITS } from './reminders.mjs';
import { drawingTools } from './drawing.mjs';
import { createModelCatalog } from './models.mjs';
import { createUsageStore, balanceOf } from './usage.mjs';
import { createVoiceService, VOICE_LIMITS, LISTEN_LIMITS } from './voice.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const validId=value=>typeof value==='string'&&/^[-a-zA-Z0-9_]{16,128}$/.test(value);
// 谁能访问哪个地址。除了页面本身（/ 和后台 /admin）、精简的状态接口、登录接口和本机维护通道，/api/ 下的一律要登录，/api/admin/ 还要管理员身份；
// 不在 /api/ 下的其他地址都没有。新加的接口不用在这里登记，默认就要登录（test/auth-server.test.mjs 把这个文件里的接口挨个调一遍核对）。
export function accessOf(method,route){
  if(method==='GET'&&(route==='/'||route==='/admin'))return 'page';
  if(method==='GET'&&route==='/api/status')return 'public';
  if(method==='POST'&&route==='/api/auth/login')return 'public';
  if(route==='/api/shutdown')return 'maintenance';
  if(route.startsWith('/api/admin/'))return 'admin';
  if(route.startsWith('/api/'))return 'session';
  return null;
}
// 页面上显示的账号：号码打码。
const publicAccount=account=>({id:account.id,phone:maskPhone(account.phone),role:account.role});
async function readJson(req,limit){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>limit)throw new Error('BODY_TOO_LARGE');chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString('utf8')||'null');}
export function createNezukoServer({configPath=path.join(here,'config.env'),indexPath=path.join(here,'祢豆子Agent.html'),dbPath=path.join(path.dirname(configPath),'data','history.sqlite'),appDbPath=path.join(path.dirname(configPath),'data','app.sqlite'),uploadsDir=path.join(path.dirname(configPath),'data','uploads'),documentsDir=path.join(path.dirname(uploadsDir),'documents'),memoryPath=path.join(path.dirname(appDbPath),'memory.json'),diaryPath=path.join(path.dirname(appDbPath),'diary.json'),focusPath=path.join(path.dirname(appDbPath),'focus.json'),goodnightPath=path.join(path.dirname(appDbPath),'goodnight.json'),remindersPath=path.join(path.dirname(appDbPath),'reminders.json'),onboardingPath=path.join(path.dirname(appDbPath),'onboarding.json'),recentPath=path.join(path.dirname(appDbPath),'recent.json'),lifePath=path.join(path.dirname(appDbPath),'life.json'),momentsPath=path.join(path.dirname(appDbPath),'moments.json'),weekPath=path.join(path.dirname(appDbPath),'week.json'),giftsPath=path.join(path.dirname(appDbPath),'gifts.json'),usagePath=path.join(path.dirname(appDbPath),'usage.json'),voiceCacheDir=path.join(path.dirname(appDbPath),'voice-cache'),tools=[],registry=null,now=null,weather=null,voiceEndpoint='',drawingEndpoint='',authPath=path.join(path.dirname(appDbPath),'auth.sqlite'),authClock=null,maintenanceFile=null,reminderTickMs=REMINDER_LIMITS.tickMs}={}){
  // 长期记忆放在应用库旁边的 memory.json（桌面上是 data/memory.json），所有对话共用；小本子的日记放在旁边的 diary.json，陪你专注的记录放在 focus.json，
  // 道晚安的时刻放在 goodnight.json，提醒和待办放在 reminders.json，第一次见面的引导做过没有放在 onboarding.json，最近两天用的对话摘要放在 recent.json，
  // 她自己的小日子放在 life.json，我们的回忆放在 moments.json，用量和估算花费放在 usage.json（usage.mjs）。
  // 账号和登录设备在 auth.sqlite（auth.mjs）。
  // 给 Pi 的工具：提醒和待办的四个（reminders.mjs，跟着 REMINDERS 开关）、画画的 draw_picture（drawing.mjs，只在硅基流动上、跟着 IMAGES 开关），
  // 加上 tools 里传进来的（tools/index.mjs）。reminderTickMs 只有测试会换。
  // 用量（usage.mjs）：交给 Pi 执行后端（聊天、压缩摘要、后台的一次性请求）和应用服务（画画），日子按服务的时钟分。测试传进来自己的 registry 时不记。
  // now 只给测试在进程里指定“今天”，weather（{urls,fetch}）只给测试换成假的天气服务（见 application.mjs），authClock（返回毫秒）只给测试快进
  // 会话和邀请码的有效期；下面的启动入口都不传，也没有配置项或接口能改时间、天气服务的地址和登录的时钟。
  // 她的声音（voice.mjs）：念过的声音缓存在应用库旁边的 voice-cache 目录（桌面上是 data/voice-cache）。voiceEndpoint 只给测试把语音接口换成假的服务
  // （浏览器验收的模型是中转站的写法，没有语音接口），启动入口不传。drawingEndpoint 同样只给测试把特别的日子送的画用的画画接口换成假的服务。
  const usage=createUsageStore(usagePath,{now:()=>new Date(typeof now==='function'?now():Date.now()).getTime()});
  const voice=createVoiceService({cacheDir:voiceCacheDir,usage,endpoint:voiceEndpoint});
  registry??=createDefaultRegistry({nativeDbPath:dbPath,tools:[...reminderTools(),...drawingTools(),...(Array.isArray(tools)?tools:[])],usage});
  const service=new ApplicationService({appPath:appDbPath,registry,memoryPath,diaryPath,focusPath,goodnightPath,remindersPath,onboardingPath,recentPath,lifePath,momentsPath,weekPath,giftsPath,drawingEndpoint,now,weather});
  const auth=openAuth({dbPath:authPath,clock:authClock||(()=>Date.now())});
  // 本机维护通道的令牌：启动器和升级工具关服务用。每次启动重新生成，启动入口把它写进 .runtime/maintenance.json（只有这台机器上的人读得到），
  // 从不经过网络发出去；只有带着它才能调 /api/shutdown。不看请求是不是从本机来的：放在 Nginx 后面时，所有请求看起来都来自本机。
  const maintenanceToken=randomBytes(32).toString('hex');
  // 访问设置（config.env 的 ALLOWED_ORIGINS、TRUST_PROXY）启动时读一次。
  let access=null;const accessReady=readAccess(configPath).then(value=>{access=value;});
  // 开着的事件流按会话记着：后台踢掉设备、停用账号时马上断开；命令行工具踢掉的，由每 10 秒一次的心跳发现。
  const streams=new Map();
  function closeStreams(ids){for(const id of ids)for(const entry of [...(streams.get(id)||[])])entry.end();}
  const pruneTimer=setInterval(()=>{try{auth.prune();}catch{}},3600000);pruneTimer.unref();
  const toolLabels=new Map([...reminderTools(),...drawingTools(),...(Array.isArray(tools)?tools:[])].map(tool=>[tool.name,tool.label||tool.name]));service.toolLabels=toolLabels;
  // 画画（drawing.mjs）把画好的图存进上传文件，和对方上传的图片放在一起。
  const uploads=createUploadStore(uploadsDir);service.uploads=uploads;service.usage=usage;
  // 设置页的模型列表：按当前的接口地址和密钥问模型服务有哪些模型（models.mjs），密钥不出本机服务。
  const modelCatalog=createModelCatalog();
  // 页面里的设置：读写 config.env（API Key 只写不读）。
  const settings=createSettingsStore(configPath);
  // 文档在上传时解析，结果缓存在 data/documents；解析跑在受限的子进程里。
  const documents=createDocumentParser({cacheDir:documentsDir});
  let shuttingDown=false,resolveClosed,rejectClosed,resolveReady,rejectReady;
  const historyClosed=new Promise((resolve,reject)=>{resolveClosed=resolve;rejectClosed=reject;});
  const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});ready.catch(()=>{});
  const server=http.createServer((req,res)=>{handle(req,res).catch(error=>{
    if(res.destroyed||res.writableEnded)return;
    const message=error.status?cleanError(error):'应用历史暂时无法读写，请检查磁盘空间或重启服务。';
    if(res.headersSent)res.end(`event: error\ndata: ${JSON.stringify({message})}\n\n`);
    else{res.writeHead(error.status||500,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({error:message,...(error.code?{code:error.code}:{})}));}
  });});
  // 提醒：每 reminderTickMs（20 秒）看一次有没有到点的（application.mjs 的 checkReminders），服务启动时和打开开关时马上看一次；REMINDERS 关着时定时器停掉，
  // 用的是短的间隔定时器，不按到期时间设长的定时器。checkReminders() 和 reminderLoopRunning() 只给同一进程里的测试用。
  let reminderTimer=null;
  async function tickReminders(){
    if(shuttingDown)return [];
    let config;try{config=await readConfig(configPath);}catch{return [];}
    if(config.reminders===false){reminderLoop(false);return [];}
    service.rememberConfig(config);
    try{return await service.checkReminders(config);}catch{return [];}
  }
  function reminderLoop(on){
    if(on&&!reminderTimer&&!shuttingDown){reminderTimer=setInterval(()=>{void tickReminders();},reminderTickMs);reminderTimer.unref();void tickReminders();}
    if(!on&&reminderTimer){clearInterval(reminderTimer);reminderTimer=null;}
  }
  // 特别的日子送你一张画（gifts.mjs）：服务启动时、开着的时候每 giftCheckMs（10 分钟，过了午夜就是新的一天；没画成的隔一阵再试一次）、页面连上时
  // 各看一次，该画就在后台画。不是送画的日子、开关关着、不能画时什么都不做。
  const giftCheckMs=10*60*1000;
  const checkGift=()=>{if(shuttingDown)return;void readConfig(configPath).then(config=>service.giftToday({config}),()=>null).catch(()=>null);};
  const giftTimer=setInterval(checkGift,giftCheckMs);giftTimer.unref();
  server.once('listening',()=>{
    // 历史准备好以后，把我们的回忆认一遍：还没有 data/moments.json 时，这就是第一次补录（从历史、专注、晚安、日记和记忆里补上已经发生过的）。
    service.start().then(report=>{resolveReady(report);void readConfig(configPath).then(config=>service.refreshMoments({config,force:true}),()=>service.refreshMoments({force:true}));checkGift();},rejectReady);
    readConfig(configPath).then(config=>reminderLoop(config.reminders!==false),()=>reminderLoop(true));
    if(maintenanceFile)try{mkdirSync(path.dirname(maintenanceFile),{recursive:true});writeFileSync(maintenanceFile,JSON.stringify({app:APP_ID,pid:process.pid,port:server.address().port,token:maintenanceToken,createdAt:new Date().toISOString()},null,2)+'\n',{mode:0o600});}
    catch{console.error('无法写入 .runtime/maintenance.json，启动器和升级工具会关不掉这个服务。');}
  });
  // 记忆页的列表：开关取当前的 config.env（读不出来时按打开算）。
  async function memoryView(){let enabled=true;try{enabled=(await readConfig(configPath)).memory;}catch{}return service.memoryView({enabled});}
  // 小本子的日记：开关取当前的 config.env（读不出来时按打开算）。
  async function diaryView(){let enabled=true;try{enabled=(await readConfig(configPath)).diary;}catch{}return service.diaryView({enabled});}
  // viewer：开这个事件流的会话。会话被踢掉、过期或账号被停用时，事件流马上（后台操作）或在下一次心跳时（命令行工具）断开。
  async function watchResponse(req,res,id,{legacy=false,meta,viewer}={}){
    let unsubscribe=null,closed=false,heartbeat=null,lastText='';
    const entry={end:()=>{if(!res.writableEnded)res.end();close();}},sessionId=viewer.session.id;
    const set=streams.get(sessionId)||new Set();set.add(entry);streams.set(sessionId,set);
    const close=()=>{if(closed)return;closed=true;clearInterval(heartbeat);unsubscribe?.();set.delete(entry);if(!set.size&&streams.get(sessionId)===set)streams.delete(sessionId);};
    const send=(type,data)=>{
      if(closed||res.destroyed||res.writableEnded)return;
      if(res.writableLength>512*1024){res.destroy();close();return;}
      if(!res.headersSent){res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Connection':'keep-alive','X-Accel-Buffering':'no'});res.flushHeaders();heartbeat=setInterval(()=>{if(closed)return;let alive=true;try{alive=auth.sessionAlive(sessionId);}catch{}if(!alive){entry.end();return;}res.write(': keepalive\n\n');},10000);heartbeat.unref();}
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    res.on('close',close);
    if(legacy)send('meta',meta);
    const progress=text=>{if(typeof text!=='string'||text===lastText)return;if(text.startsWith(lastText))send('delta',{text:text.slice(lastText.length),runId:meta.runId});lastText=text;};
    const replayLegacy=()=>{
      const run=service.store.run(meta.runId);if(!run||!['done','truncated','stopped','error','interrupted'].includes(run.status))return false;
      const messages=service.store.view(run.conversationId).messages;
      const row=messages.findLast(message=>message.runId===run.id&&message.role==='assistant');progress(row?.content||'');
      send(run.status==='error'?'error':'done',{sessionId:run.conversationId,runId:run.id,status:run.status,text:lastText,truncated:run.status==='truncated',model:run.model,replayed:true,...(run.error?{message:run.error}:{})});res.end();close();return true;
    };
    if(legacy&&meta.replayed&&replayLegacy())return;
    try{
      unsubscribe=await service.subscribe(id,event=>{
        if(closed)return;
        const {type,...data}=event;
        if(legacy){
          if(data.runId!==meta.runId&&replayLegacy())return;
          if(type==='snapshot'){const row=data.messages.find(message=>message.id===meta.assistantMessageId)||[...data.messages].reverse().find(message=>message.role==='assistant'&&message.runId===meta.runId);if(row)progress(row.content);}
          if(type==='progress'&&data.runId===meta.runId)progress(data.text);
          if(type==='done'&&data.runId===meta.runId)send('done',{...data,text:lastText,truncated:data.status==='truncated',model:meta.model,replayed:meta.replayed||false});
          if(type==='error'&&data.runId===meta.runId)send('error',data);
        }else if(type!=='progress')send(type,data);
        if(type==='done'||type==='error'){res.end();close();}
      });
      if(closed||res.destroyed||res.writableEnded)unsubscribe();
    }catch(error){close();throw error;}
  }
  // 用 HTTPS 访问的请求：服务自己的 TLS，代理说是 https（X-Forwarded-Proto），或者 Host 是 ALLOWED_ORIGINS 里一个 https 地址的主机。
  // 只用来决定 cookie 加不加 Secure：谎称 https 的请求只会让自己的 cookie 在 http 下用不了。
  const secureRequest=req=>!!req.socket.encrypted||String(req.headers['x-forwarded-proto']||'').split(',')[0].trim().toLowerCase()==='https'||access.allowedOrigins.some(origin=>origin.startsWith('https:')&&new URL(origin).host===req.headers.host);
  // 访客的 IP：TRUST_PROXY=on 且请求是本机的代理转来的时候，取 X-Forwarded-For 的最后一项（代理自己加上的那一项），否则就是连过来的地址。
  function clientIp(req){
    const direct=cleanIp(req.socket.remoteAddress);
    if(!access.trustProxy||!isLoopback(direct))return direct;
    return String(req.headers['x-forwarded-for']||'').split(',').map(cleanIp).filter(Boolean).at(-1)||cleanIp(req.headers['x-real-ip'])||direct;
  }
  // cookie 里的会话 → {account, session, token, secure}；没有或已失效时返回 null（顺手清掉浏览器里失效的 cookie）。
  // 最近活动时间刚写过库时，cookie 的有效期也一起顺延 30 天。
  function viewerOf(req,res){
    const secure=secureRequest(req),token=readCookie(req.headers.cookie,cookieName(secure));
    if(!token)return null;
    const found=auth.authenticate(token,{ip:clientIp(req)});
    if(!found){res.setHeader('Set-Cookie',clearedCookie(secure));return null;}
    if(found.refreshed)res.setHeader('Set-Cookie',sessionCookie(token,secure));
    return {...found,token,secure};
  }
  // 后台页面的全部内容：白名单、登录设备、最近的登录记录，以及当前是哪个账号、哪台设备（页面据此标出“当前设备”）。
  const adminOverview=viewer=>({accounts:auth.listAccounts(),devices:auth.listDevices(),logins:auth.recentLogins(100),self:{accountId:viewer.account.id,sessionId:viewer.session.id},limits:{noteChars:auth.limits.noteChars,inviteDays:auth.inviteDays,sessionDays:auth.limits.sessionDays}});
  async function handle(req,res){
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');
    if(!access)await accessReady;
    const port=server.address()?.port,origins=new Set([`http://127.0.0.1:${port}`,`http://localhost:${port}`,...access.allowedOrigins]),hosts=new Set([...origins].map(origin=>new URL(origin).host));
    const json=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
    if(!hosts.has(req.headers.host))return json(403,{error:'仅允许本机或 config.env 里 ALLOWED_ORIGINS 写的地址访问。'});
    let url;try{url=new URL(req.url,`http://127.0.0.1:${port}`);}catch{return json(400,{error:'无效请求。'});}const route=url.pathname;
    const kind=accessOf(req.method,route);
    if(!kind)return json(404,{error:'未找到资源。'});
    // 跨站来的请求一律不收：带着别的 Origin，或者浏览器标明是别的网站（包括同一台电脑上别的端口）发来的。页面本身例外，从别处点链接进来也要能打开。
    if(kind!=='page'&&(req.headers.origin!==undefined&&!origins.has(req.headers.origin)||['cross-site','same-site'].includes(String(req.headers['sec-fetch-site']||''))))return json(403,{error:'请求来源无效，请刷新页面。'});
    if(kind==='page'){
      try{const html=await readFile(indexPath);res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});return res.end(html);}catch{return json(500,{error:'缺少祢豆子Agent.html，请保留完整应用文件夹。'});}
    }
    // 精简的状态：只说服务在不在，不带令牌、配置和账号。启动器靠它认出祢豆子的服务。
    if(kind==='public'&&route==='/api/status')return json(200,{app:APP_ID,ok:true});
    if(kind==='public'){
      // 登录：手机号加邀请码。成功后作废这个邀请码、建立会话、设置 cookie；这台设备原来的会话一并退出。失败的说明见 auth.mjs 的 login。
      if(!String(req.headers['content-type']||'').startsWith('application/json'))return json(415,{error:'仅接受 JSON 请求。'});
      let input;try{input=await readJson(req,4096);}catch{return json(400,{error:'登录信息的格式不正确。'});}
      const secure=secureRequest(req);
      try{
        const result=await auth.login({phone:input?.phone,code:input?.code,ip:clientIp(req),userAgent:req.headers['user-agent']});
        const previous=readCookie(req.headers.cookie,cookieName(secure)),old=previous?auth.authenticate(previous):null;
        if(old)closeStreams(auth.logout(old.session.id));
        res.setHeader('Set-Cookie',sessionCookie(result.token,secure));
        return json(200,{ok:true,account:publicAccount(result.account),sessionId:result.session.id,csrfToken:result.csrfToken});
      }catch(error){
        if(!error.status)throw error;
        if(error.retryAfter)res.setHeader('Retry-After',String(error.retryAfter));
        return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});
      }
    }
    if(kind==='maintenance'){
      const given=Buffer.from(String(req.headers['x-nezuko-maintenance']||'')),expected=Buffer.from(maintenanceToken);
      if(req.method!=='POST'||given.length!==expected.length||!timingSafeEqual(given,expected))return json(403,{error:'维护操作只能由这台机器上的启动器或升级工具来做。'});
      if(!String(req.headers['content-type']||'').startsWith('application/json'))return json(415,{error:'仅接受 JSON 请求。'});
      shuttingDown=true;service.stopping=true;for(const entry of service.active.values())void service.requestCancel(entry);json(200,{ok:true});setTimeout(()=>{server.close();server.closeAllConnections();},80).unref();return;
    }
    // 下面都要登录。防跨站请求伪造：X-Nezuko-Token 要等于这个会话的令牌（只发给已登录的页面）；只有三处不要：页面一打开拿令牌的 /api/auth/me，
    // <img> 取图片的 /api/uploads/… 和 <audio> 取她的声音的 /api/voice/audio/…（带不了自定义头，靠同源的 cookie，SameSite=Lax 让别的网站带不上它；
    // 声音的地址是一段 64 位的哈希，只读、猜不到）。
    const viewer=viewerOf(req,res);
    if(!viewer)return json(401,{error:'请先登录。',code:'AUTH_REQUIRED'});
    const tokenFree=req.method==='GET'&&(route==='/api/auth/me'||/^\/api\/uploads\/[a-f0-9]{64}\.[a-z0-9]{3,4}$/.test(route)||/^\/api\/voice\/audio\/[a-f0-9]{64}\.(mp3|wav|ogg)$/.test(route));
    if(!tokenFree&&!auth.checkCsrf(viewer.token,String(req.headers['x-nezuko-token']||'')))return json(403,{error:'请求来源无效，请刷新页面。',code:'TOKEN_REQUIRED'});
    if(kind==='admin'&&viewer.account.role!=='admin')return json(403,{error:'只有管理员能打开后台。',code:'ADMIN_REQUIRED'});
    // 当前登录的账号（号码打码）和这个会话的令牌。
    if(req.method==='GET'&&route==='/api/auth/me')return json(200,{account:publicAccount(viewer.account),sessionId:viewer.session.id,csrfToken:auth.csrfFor(viewer.token)});
    // 页面连上服务时要的状态：模型配置好了没有、历史、执行后端、同时生成的情况，以及当前账号。
    if(req.method==='GET'&&route==='/api/connection'){
      const extra={history:'sqlite',historyBackend:'application-sqlite',historyInitializing:!service.started,backends:registry.list(),storageVersion:2,account:publicAccount(viewer.account)};
      try{const config=await readConfig(configPath);service.rememberConfig(config);let onboarding=false;try{onboarding=(await service.onboardingState(config)).show;}catch{}checkGift();return json(200,{...publicConfig(config),drawing:service.drawingConfig(config).drawing===true,drawingSupported:service.drawingSupported(config),voiceSupported:voice.supported(config),voiceInputSupported:voice.listenSupported(config),callSupported:voice.supported(config)&&voice.listenSupported({...config,voiceInputModel:config.callInputModel}),...extra,onboarding,concurrency:service.concurrency(config.maxConcurrentRuns)});}
      catch(error){return json(200,{app:APP_ID,ready:false,missing:['config.env'],error:cleanError(error),...extra,concurrency:service.concurrency()});}
    }
    if(req.method==='GET'&&route==='/api/admin/overview')return json(200,adminOverview(viewer));
    const eventsMatch=route.match(/^\/api\/sessions\/([-a-zA-Z0-9_]{16,128})\/events$/);
    if(req.method==='GET'&&eventsMatch)return watchResponse(req,res,eventsMatch[1],{viewer});
    const uploadMatch=route.match(/^\/api\/uploads\/([a-f0-9]{64}\.[a-z0-9]{3,4})$/);
    if(req.method==='GET'&&uploadMatch){
      const file=await uploads.open(uploadMatch[1]);
      // 只有图片在页面里直接显示；文档和模型一律作为下载，并禁止当作网页执行。
      if(IMAGE_TYPES.has(file.mimeType)){res.writeHead(200,{'Content-Type':file.mimeType,'Content-Length':file.bytes.length,'Content-Disposition':'inline','Cache-Control':'private, max-age=86400'});return res.end(file.bytes);}
      res.writeHead(200,{'Content-Type':file.mimeType==='text/plain'?'text/plain; charset=utf-8':file.mimeType||'application/octet-stream','Content-Length':file.bytes.length,'Content-Disposition':`attachment; filename="${uploadMatch[1]}"`,'Content-Security-Policy':"default-src 'none'; sandbox",'Cache-Control':'private, max-age=86400'});return res.end(file.bytes);
    }
    // 她的声音（voice.mjs）：念过的从缓存的文件给，还在合成的边收边给。地址由 POST /api/voice/speak 给出。
    const audioMatch=route.match(/^\/api\/voice\/audio\/([a-f0-9]{64})\.(mp3|wav|ogg)$/);
    if(req.method==='GET'&&audioMatch){
      const found=await voice.open(audioMatch[1],audioMatch[2]);
      if(!found)return json(404,{error:'这段声音已经不在了。'});
      if(found.job){voice.pipe(found.job,res);return;}
      res.writeHead(200,{'Content-Type':found.type,'Content-Length':found.size,'Cache-Control':'private, max-age=86400'});
      const stream=createReadStream(found.file);stream.on('error',()=>res.destroy());stream.pipe(res);return;
    }
    // 设置里“声音”一栏：预置的音色和自己用录音做的音色（问模型服务）、声音缓存有多大。
    if(req.method==='GET'&&route==='/api/voice/voices'){
      let config;try{config=await readConfig(configPath);}catch(error){return json(200,{presets:[],custom:[],error:cleanError(error)});}
      return json(200,await voice.voices(config));
    }
    if(req.method==='GET'&&route==='/api/voice/cache')return json(200,await voice.cacheInfo());
    if(req.method==='GET'&&route==='/api/settings'){
      try{return json(200,await settings.read());}catch(error){return json(200,{settings:null,apiKeySet:false,error:cleanError(error)});}
    }
    // 设置页的模型列表：当前模型服务能用的对话模型和画画模型（几分钟内问过就用记下的）。没配好密钥或问不到时给空列表和说明，设置页照样能手填模型名。
    if(req.method==='GET'&&route==='/api/models'){
      let config;try{config=await readConfig(configPath);}catch(error){return json(200,{provider:null,chat:[],image:[],error:cleanError(error)});}
      return json(200,await modelCatalog.list(config,{refresh:url.searchParams.get('refresh')==='1'}));
    }
    // 设置的“用量”页：今天、最近 7 天、本月按用途的估算花费和本月按模型的用量（usage.mjs），以及余额那一块的说法（硅基流动查余额的接口
    // 停用了，见 usage.mjs 的 balanceOf；这里不发请求）。
    if(req.method==='GET'&&route==='/api/usage'){
      let config=null;try{config=await readConfig(configPath);}catch{}
      return json(200,{...await usage.report(),balance:balanceOf(config)});
    }
    // 记忆页的列表，以及页面等某一轮的记忆整理结束（最多一分钟）。
    if(req.method==='GET'&&(route==='/api/memory'||route==='/api/memory/wait')){
      if(route==='/api/memory/wait'){const runId=url.searchParams.get('runId')||'';if(!validId(runId))return json(400,{error:'无效运行标识。'});return json(200,await service.memoryResult(runId));}
      try{return json(200,await memoryView());}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 小本子的日记：已经写的、正在写的和没写成的日子。
    if(req.method==='GET'&&route==='/api/diary'){
      try{return json(200,await diaryView());}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 今天是不是特别的日子（生日、纪念日、节日）：页面据此在欢迎页和状态小字里提一句、多飘些花瓣。长期记忆关着时不从记忆里认生日。
    // 一并给出服务的时钟（now），页面的倒计时跟着它走。
    if(req.method==='GET'&&route==='/api/today'){
      let memory=true;try{memory=(await readConfig(configPath)).memory;}catch{}
      return json(200,await service.today({memory}));
    }
    // 我们的回忆：先把已有的记录认一遍，再回时间线（按发生的先后）和藏起来的，给小本子第四页用。
    if(req.method==='GET'&&route==='/api/moments'){
      let config=null;try{config=await readConfig(configPath);service.rememberConfig(config);}catch{}
      try{return json(200,await service.momentsView({config}));}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 她画的画：应用历史里画好的画，从新到旧一页一页给（limit 张，before 是上一页最后一张的位置），图片文件已经不在的不列。给小本子第五页用。
    if(req.method==='GET'&&route==='/api/drawings'){
      const limit=Number(url.searchParams.get('limit')||DRAWING_VIEW.page),before=url.searchParams.get('before')||'';
      if(!Number.isInteger(limit)||limit<1||limit>DRAWING_VIEW.maxPage||before&&!parseDrawingKey(before))return json(400,{error:'无效分页参数。'});
      return json(200,await service.drawingsView({limit,before}));
    }
    // 特别的日子送你的画：今天的那张（画好了才有），开关和能不能画；欢迎页的小卡片用。还没画的话这一次顺便在后台画。
    if(req.method==='GET'&&route==='/api/gift'){
      let config=null;try{config=await readConfig(configPath);}catch{return json(200,{enabled:false,supported:false,gift:null});}
      return json(200,await service.giftView({config}));
    }
    // 陪你专注：今天和最近 7 天的次数和时长，给小本子用。
    if(req.method==='GET'&&route==='/api/focus'){
      try{return json(200,await service.focusView());}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 天气：开关、所在城市、页面上那一小行天气，以及还没设城市时记忆里写着的城市。没设城市或关着时不发任何请求。
    if(req.method==='GET'&&route==='/api/weather'){
      let config;try{config=await readConfig(configPath);}catch{return json(200,{enabled:false,city:'',latitude:null,longitude:null,weather:null,failed:false,suggestion:''});}
      return json(200,await service.weatherView(config));
    }
    // 提醒和待办：开关、还没到的提醒、没做完的待办、最近的记录，以及刚提醒过、页面还没提示过的（unseen）。
    // 第一次见面的引导：要不要出现、记忆开没开、她已经知道了什么（名字、城市、生日的原文）。
    if(req.method==='GET'&&route==='/api/onboarding'){
      try{return json(200,await service.onboardingView(await readConfig(configPath)));}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    if(req.method==='GET'&&route==='/api/reminders'){
      let enabled=true;try{enabled=(await readConfig(configPath)).reminders;}catch{}
      try{return json(200,await service.remindersView({enabled}));}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    if(req.method==='GET'&&route==='/api/backends'){return json(200,{backends:registry.list()});}
    if(req.method==='GET'&&route.startsWith('/api/runs/')){const id=route.slice('/api/runs/'.length);if(!validId(id))return json(400,{error:'无效运行标识。'});const run=service.store.run(id);return run?json(200,{run}):json(404,{error:'运行不存在。'});}
    if(req.method==='GET'&&(route==='/api/sessions'||route.startsWith('/api/sessions/'))){
      if(route==='/api/sessions'){
        // 搜索：q 去掉首尾空白后非空才算搜索，否则仍是原来的分页列表。
        const query=(url.searchParams.get('q')||'').replace(/\s+/g,' ').trim();
        if(query){
          if(Array.from(query).length>64||/[\x00-\x1f\x7f]/.test(query))return json(400,{error:'搜索词无效，最多 64 个字。'});
          return json(200,service.search(query));
        }
        const limit=Number(url.searchParams.get('limit')||40);let before=null;
        if(!Number.isInteger(limit)||limit<1||limit>100)return json(400,{error:'无效分页参数。'});
        try{const raw=url.searchParams.get('cursor');if(raw){before=JSON.parse(raw);if(!Number.isSafeInteger(before.updatedAt)||!validId(before.id)||(before.revision!==undefined&&!Number.isSafeInteger(before.revision)))throw new Error();}}catch{return json(400,{error:'无效分页参数。'});}
        return json(200,service.list({limit,before}));
      }
      const id=route.slice('/api/sessions/'.length);if(!validId(id))return json(400,{error:'无效会话标识。'});
      if(!service.store.conversation(service.resolveId(id))&&!service.started)await ready;
      return json(200,await service.view(id));
    }
    if(req.method!=='POST')return json(404,{error:'未找到资源。'});
    if(route==='/api/uploads'){
      // 原始字节上传：类型看 Content-Type，文件名看 X-File-Name（URL 编码）。
      // 超限时不再收集，但把请求体读完再回 413，浏览器才能收到明确提示；离谱的大小直接断开。
      const declared=Number(req.headers['content-length']);
      if(Number.isFinite(declared)&&declared>MAX_UPLOAD_BYTES*8){req.destroy();return;}
      let over=Number.isFinite(declared)&&declared>MAX_UPLOAD_BYTES,size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>MAX_UPLOAD_BYTES*8){req.destroy();return;}if(over||size>MAX_UPLOAD_BYTES){over=true;continue;}chunks.push(chunk);}
      if(over){res.setHeader('Connection','close');return json(413,{error:`文件超过 ${MAX_UPLOAD_BYTES/1048576} MB 上限。`});}
      let name='';try{name=decodeURIComponent(String(req.headers['x-file-name']||''));}catch{name='';}
      let saved;
      try{saved=await uploads.save({bytes:Buffer.concat(chunks),mimeType:req.headers['content-type'],name});}
      catch(error){if(error.status)return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});throw error;}
      const {created,document:kind,...attachment}=saved;
      if(kind){
        // 上传时就解析：读不出文字（加密、扫描件、损坏、超时等）的文档不收，这次新存的文件删掉。
        const meta=await documents.parse({id:saved.id,input:uploads.pathOf(saved.id),kind});
        if(!meta.ok){if(created){try{await uploads.remove(saved.id);}catch{}}return json(422,{error:meta.message,code:meta.code});}
        attachment.document={kind,pages:meta.pages??null,chars:meta.chars,totalChars:meta.originalChars??meta.chars,truncated:Boolean(meta.truncated)};
      }
      return json(201,{attachment});
    }
    // 语音输入：页面录下的一段话（原始字节，类型看 Content-Type），只在内存里交给模型服务转成文字，回 {text, seconds}；录音不存盘。
    // 语音输入关着时回 409。超限时把请求体读完再回 413。打电话时说的一段（?for=call）用打电话的识别模型（CALL_INPUT_MODEL）。
    if(route==='/api/voice/listen'){
      const declared=Number(req.headers['content-length']),limit=LISTEN_LIMITS.maxBytes;
      if(Number.isFinite(declared)&&declared>limit*4){req.destroy();return;}
      let over=Number.isFinite(declared)&&declared>limit,size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>limit*4){req.destroy();return;}if(over||size>limit){over=true;continue;}chunks.push(chunk);}
      if(over){res.setHeader('Connection','close');return json(413,{error:'这段录音太长了，一次最多说 60 秒。'});}
      let config;try{config=await readConfig(configPath);}catch(error){return json(400,{error:cleanError(error)});}
      if(!config.voiceInput)return json(409,{error:'语音输入关着，在设置“她”这一页的“声音”里打开以后才能用。',code:'LISTEN_OFF'});
      const forCall=new URL(req.url,'http://local').searchParams.get('for')==='call';
      try{return json(200,await voice.listen(forCall?{...config,voiceInputModel:config.callInputModel}:config,{audio:Buffer.concat(chunks),type:req.headers['content-type']}));}
      catch(error){if(error.status)return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});throw error;}
    }
    // 用一段录音做一个音色：原始字节，类型看 Content-Type，音色的名字和录音里说的话在 X-Voice-Name、X-Voice-Text（URL 编码）。
    // 录音只在内存里交给模型服务，本机不存。超限时把请求体读完再回 413。
    if(route==='/api/voice/voices/add'){
      const declared=Number(req.headers['content-length']),limit=VOICE_LIMITS.voiceBytes;
      if(Number.isFinite(declared)&&declared>limit*4){req.destroy();return;}
      let over=Number.isFinite(declared)&&declared>limit,size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>limit*4){req.destroy();return;}if(over||size>limit){over=true;continue;}chunks.push(chunk);}
      if(over){res.setHeader('Connection','close');return json(413,{error:`录音超过 ${limit/1048576} MB 了，请用 30 秒以内的一段。`});}
      const header=name=>{try{return decodeURIComponent(String(req.headers[name]||''));}catch{return '';}};
      let config;try{config=await readConfig(configPath);}catch(error){return json(400,{error:cleanError(error)});}
      try{return json(201,{ok:true,...await voice.addVoice(config,{audio:Buffer.concat(chunks),type:req.headers['content-type'],name:header('x-voice-name'),text:header('x-voice-text')}),...await voice.voices(config)});}
      catch(error){if(error.status)return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});throw error;}
    }
    if(!String(req.headers['content-type']||'').startsWith('application/json'))return json(415,{error:'仅接受 JSON 请求。'});
    // 退出登录：这台设备，或者自己的所有设备。浏览器里的 cookie 一起清掉。
    if(route==='/api/auth/logout'||route==='/api/auth/logout-all'){
      const dropped=route==='/api/auth/logout'?auth.logout(viewer.session.id):auth.logoutAll(viewer.account.id);
      closeStreams(dropped);res.setHeader('Set-Cookie',clearedCookie(viewer.secure));return json(200,{ok:true,devices:dropped.length});
    }
    // 后台的操作：都只收 JSON，做完回最新的全部内容（生成邀请码时多一个 invite，邀请码的明文只在这一次回复里）。
    // 停用、删除账号和踢掉设备时，那些设备还开着的事件流马上断开；踢掉的是自己这台设备时，顺手清掉这台浏览器的 cookie。
    if(kind==='admin'){
      let input;try{input=await readJson(req,8192);}catch{return json(400,{error:'格式不正确。'});}
      try{
        let extra={},dropped=[];
        if(route==='/api/admin/accounts/add')auth.addAccount({phone:input?.phone,note:input?.note,role:'user'});
        else if(route==='/api/admin/accounts/note')auth.updateNote(input?.id,input?.note);
        else if(route==='/api/admin/accounts/role')auth.setRole(input?.id,input?.role);
        else if(route==='/api/admin/accounts/disable')dropped=auth.setDisabled(input?.id,input?.disabled===true);
        else if(route==='/api/admin/accounts/delete')dropped=auth.removeAccount(input?.id);
        else if(route==='/api/admin/accounts/invite'){const invite=await auth.issueInvite(input?.id,{by:viewer.account.id});extra={invite:{code:invite.code,phone:invite.phone,createdAt:invite.createdAt,expiresAt:invite.expiresAt}};}
        else if(route==='/api/admin/devices/kick')dropped=auth.kickDevice(input?.id);
        else if(route==='/api/admin/devices/kick-account')dropped=auth.kickAccount(input?.accountId);
        else return json(404,{error:'未找到接口。'});
        closeStreams(dropped);if(dropped.includes(viewer.session.id))res.setHeader('Set-Cookie',clearedCookie(viewer.secure));
        return json(200,{ok:true,...extra,...adminOverview(viewer)});
      }catch(error){if(error.status)return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});throw error;}
    }
    if(!['/api/chat','/api/runs','/api/reset','/api/cancel','/api/branch','/api/sessions/delete','/api/sessions/rename','/api/settings','/api/memory/add','/api/memory/update','/api/memory/delete','/api/memory/clear','/api/memory/restore','/api/memory/restore-backup','/api/greeting','/api/diary/fill','/api/diary/rewrite','/api/diary/delete','/api/diary/clear','/api/focus/record','/api/weather/places','/api/goodnight','/api/goodnight/story','/api/reminders/cancel','/api/reminders/done','/api/reminders/seen','/api/onboarding/name','/api/onboarding/birthday','/api/onboarding/finish','/api/onboarding/restart','/api/moments/add','/api/moments/delete','/api/moments/hide','/api/gift/seen','/api/voice/speak','/api/voice/voices/delete','/api/voice/cache/clear'].includes(route))return json(404,{error:'未找到接口。'});
    let input;try{const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>65536)throw new Error();chunks.push(chunk);}input=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return json(400,{error:'消息格式不正确，或内容过长。'});}
    // 保存设置：只接受 {changes:{键:值}}；校验失败直接回说明，不经过 cleanError 的改写。保存后下一条消息按新配置执行。
    // 换了所在城市或天气开关时，留着的天气结果和“刚才没要到”的记号都不再用。
    if(route==='/api/settings'){
      try{const result=await settings.save(input?.changes);const config=await readConfig(configPath);service.rememberConfig(config);if(!config.memory)service.stopMemoryTasks();if(!config.diary)service.stopDiaryTasks();if(result.saved.some(key=>key.startsWith('WEATHER')))service.weather.forget();if(result.saved.includes('REMINDERS'))reminderLoop(config.reminders!==false);return json(200,{...result,status:publicConfig(config)});}
      catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 记忆页的手动操作：新增、修改、删除和清空（清空要带 all:true），以及“她记住了”的撤销：修改回 previous（改之前的样子），删除回 removed，
    // restore 按快照放回一条（回 restored 和换掉之前的 previous）；restore-backup 换回定期整理前的一份备份。校验失败直接回说明；每次都返回最新的列表。
    if(route.startsWith('/api/memory/')){
      try{
        try{const config=await readConfig(configPath);service.redact.add(config.apiKey);}catch{}
        let extra={};
        if(route==='/api/memory/add')await service.memory.add(input);
        else if(route==='/api/memory/update')extra={previous:(await service.memory.revise(input?.id,input)).previous};
        else if(route==='/api/memory/delete')extra={removed:await service.memory.remove(input?.id)};
        else if(route==='/api/memory/restore'){const {item,previous}=await service.memory.restore(input?.item);extra={restored:item,previous};}
        else if(route==='/api/memory/restore-backup')extra={backup:await service.restoreMemoryBackup(input?.name)};
        else{if(input?.all!==true)return json(400,{error:'清空记忆需要确认。'});service.stopMemoryTasks();await service.memory.clear();await service.clearMemoryExtras();}
        return json(200,{ok:true,...extra,...await memoryView()});
      }catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 小本子的日记：补写（scope 为 yesterday 或 week）、重写一天、删掉一天、清空全部（要带 all:true）。都马上回最新的列表，写日记在后台一次一篇。
    if(route.startsWith('/api/diary/')){
      try{
        let config=null;try{config=await readConfig(configPath);service.rememberConfig(config);}catch{}
        if(route==='/api/diary/fill'){if(!['yesterday','week'].includes(input?.scope))return json(400,{error:'补写的范围不对。'});if(config)await service.fillDiary({config,scope:input.scope});}
        else if(route==='/api/diary/rewrite'){if(!config)return json(400,{error:'config.env 读不出来，现在写不了日记。'});await service.rewriteDiary({config,date:input?.date});}
        else if(route==='/api/diary/delete')await service.deleteDiary(input?.date);
        else{if(input?.all!==true)return json(400,{error:'清空日记需要确认。'});await service.clearDiary();}
        return json(200,{ok:true,...await diaryView()});
      }catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 陪你专注：页面在一轮专注到点或提前结束时交来一次 {id,startedAt,minutes,focusedSeconds,completed}。校验失败直接回说明；
    // 不足 5 分钟就提前结束的、已经记过的不记（recorded:false），照样回最新的统计。
    if(route==='/api/focus/record'){
      try{return json(200,{ok:true,...await service.recordFocus(input)});}
      catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 我们的回忆：手动记下一刻（{title, detail, date?}），或者从一条消息记进回忆（{title, detail, from:{conversationId, messageId}}，日子是那条消息的）、
    // 删掉一条（{id}）、藏起来或放回来（{id, hidden}）。校验失败直接回说明（同一条消息记过了回 409）；都回最新的时间线。
    if(route.startsWith('/api/moments/')){
      const valid=id=>typeof id==='string'&&/^mo[a-f0-9]{8}$/.test(id);
      try{
        if(route==='/api/moments/add')return json(200,{ok:true,...await service.addMoment({title:input?.title,detail:input?.detail,date:input?.date,from:input?.from})});
        if(!valid(input?.id))return json(400,{error:'回忆的标识不对。'});
        if(route==='/api/moments/delete')return json(200,{ok:true,...await service.deleteMoment(input.id)});
        return json(200,{ok:true,...await service.hideMoment(input.id,input?.hidden!==false)});
      }catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 欢迎页的小卡片看过了（{date}）：记下，卡片不再出现。
    if(route==='/api/gift/seen'){
      if(typeof input?.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(input.date))return json(400,{error:'日子不对。'});
      try{return json(200,await service.giftSeen({date:input.date}));}catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 小本子里取消提醒、把待办标成完成（{id}），以及页面已经提示过的提醒（{ids}）。校验失败直接回说明；都回最新的列表。
    if(route.startsWith('/api/reminders/')){
      const valid=id=>typeof id==='string'&&/^[rt][0-9a-f]{6}$/.test(id);
      try{
        if(route==='/api/reminders/seen'){if(!Array.isArray(input?.ids)||input.ids.length>100||!input.ids.every(valid))return json(400,{error:'提醒的标识不对。'});await service.markRemindersSeen(input.ids);}
        else{if(!valid(input?.id))return json(400,{error:'提醒的标识不对。'});await service.endReminder({id:input.id,action:route==='/api/reminders/done'?'done':'cancel'});}
        let enabled=true;try{enabled=(await readConfig(configPath)).reminders;}catch{}
        return json(200,{ok:true,...await service.remindersView({enabled})});
      }catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 第一次见面的引导：名字（{name}）、生日（{month,day,lunar}）记进长期记忆；结束（{skipped}）时回她说的最后一句 {status,line,source,persona}；
    // 设置里的“重新认识一下”（restart）让下次新对话再来一次。校验失败、记忆关着时直接回说明。
    if(route.startsWith('/api/onboarding/')){
      try{
        const config=await readConfig(configPath);
        if(route==='/api/onboarding/name')return json(200,{ok:true,...await service.onboardingName(input?.name,config)});
        if(route==='/api/onboarding/birthday')return json(200,{ok:true,...await service.onboardingBirthday({month:input?.month,day:input?.day,lunar:input?.lunar===true},config)});
        if(route==='/api/onboarding/finish')return json(200,{ok:true,...await service.finishOnboarding({skipped:input?.skipped===true},config)});
        await service.restartOnboarding();return json(200,{ok:true,...await service.onboardingView(config)});
      }catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 设置里搜索所在城市：{name} 交给 Open-Meteo 的地名搜索，回最多 5 个候选 {name,region,latitude,longitude}。选中哪个由页面用 /api/settings 保存。
    if(route==='/api/weather/places'){
      try{return json(200,{places:await service.searchPlaces(input?.name)});}
      catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    // 她的声音：念一段话（{text, persona, slow, voice?, preview?}，回声音的地址；声音关着时只有设置里的“试听”能念）、删掉一个用录音做的音色（{uri}）、
    // 清空声音缓存。校验失败、模型服务没有语音接口、合成出错时直接回说明（她的口吻由页面按说明换）。
    if(route==='/api/voice/speak'||route==='/api/voice/voices/delete'||route==='/api/voice/cache/clear'){
      try{
        if(route==='/api/voice/cache/clear')return json(200,{ok:true,...await voice.clearCache()});
        let config;try{config=await readConfig(configPath);}catch(error){return json(400,{error:cleanError(error)});}
        if(route==='/api/voice/voices/delete')return json(200,{ok:true,...await voice.removeVoice(config,input?.uri),...await voice.voices(config)});
        if(!config.voice&&input?.preview!==true)return json(409,{error:'她的声音关着，在设置“她”这一页的“声音”里打开以后才念。',code:'VOICE_OFF'});
        return json(200,await voice.speak(config,{text:input?.text,persona:input?.persona==='demon'?'demon':'human',voice:input?.voice??null,slow:input?.slow===true,hum:input?.hum===true}));
      }catch(error){if(error.status)return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});throw error;}
    }
    // 睡前的晚安和睡前故事：{text,persona,source:'model'|'local',kind,at}。模型没说成时回本地准备的句子；白天、关着、还在说上一句时回 409。
    // 页面断开连接时放弃生成。都不写进聊天历史，只记下道晚安的时刻。
    if(route==='/api/goodnight'||route==='/api/goodnight/story'){
      let config;try{config=await readConfig(configPath);service.rememberConfig(config);}catch{return json(400,{error:'config.env 读不出来，请检查文件格式。'});}
      const controller=new AbortController();res.on('close',()=>{if(!res.writableEnded)controller.abort();});
      try{return json(200,await service.goodnight({config,signal:controller.signal,story:route==='/api/goodnight/story'}));}
      catch(error){if(error.status)return json(error.status,{error:error.message});throw error;}
    }
    if(!input||!validId(input.sessionId))return json(400,{error:'会话标识无效，请新建对话。'});
    if(route==='/api/reset')return json(200,{ok:true});
    if(route==='/api/cancel'){if(!validId(input.runId))return json(400,{error:'停止任务需要明确的 runId，请刷新页面后重试。'});return json(200,await service.cancel(input.sessionId,input.runId));}
    if(shuttingDown)return json(503,{error:'服务正在关闭。'});
    // 开场问候：页面打开一段新的空对话时要一句。没有问候时回 greeting:null 和原因（关着、没配置好、刚打过招呼、生成失败等），页面照常显示欢迎页。
    // 页面断开连接时放弃生成。问候只暂存在服务里，发第一条消息时带上它的标识才写进历史。
    if(route==='/api/greeting'){
      let config;try{config=await readConfig(configPath);}catch{return json(200,{greeting:null,reason:'config'});}
      service.rememberConfig(config);
      const controller=new AbortController();res.on('close',()=>{if(!res.writableEnded)controller.abort();});
      return json(200,await service.greet({sessionId:input.sessionId,config,signal:controller.signal}));
    }
    // 改名和删除：校验失败直接用 json 返回；服务层带 status 的错误也原样返回，不经过 cleanError 的改写。
    if(route==='/api/sessions/rename'||route==='/api/sessions/delete'){
      try{
        if(route==='/api/sessions/rename'){
          const title=typeof input.title==='string'?input.title.trim():'';
          if(!title||Array.from(title).length>80||/[\x00-\x1f\x7f\u2028\u2029]/.test(title))return json(400,{error:'标题需要 1 到 80 个字，且不能换行。'});
          return json(200,{ok:true,session:await service.renameConversation(input.sessionId,title)});
        }
        const result=await service.deleteConversation(input.sessionId);let uploadsRemoved=0;
        // 只被这段对话引用过的上传文件尽力删除；删不掉不影响删除结果。
        for(const ref of result.uploadRefs){const id=ref.slice(7);if(!isUploadId(id))continue;try{if(await uploads.remove(id))uploadsRemoved++;}catch{}if(documentKindOf(id))await documents.forget(id).catch(()=>{});}
        return json(200,{ok:true,deleted:result.deleted,sessionId:result.conversationId,detachedBranches:result.detachedBranches.length,uploadsRemoved});
      }catch(error){
        if(error.status)return json(error.status,{error:error.message,...(error.code?{code:error.code}:{})});
        throw error;
      }
    }
    if(route==='/api/branch'){
      if(typeof input.backendId!=='string'||input.throughMessageId&&!validId(input.throughMessageId))return json(400,{error:'无效分支参数。'});
      let config;try{config=await readConfig(configPath);}catch{config={model:''};}
      return json(200,await service.branch({sourceConversationId:input.sessionId,throughMessageId:input.throughMessageId,backendId:input.backendId,config}));
    }
    if(typeof input.message!=='string'||input.message.length>12000||input.requestId&&!validId(input.requestId))return json(400,{error:'消息或请求标识无效，单条消息最多 12000 字符。'});
    // modelId：页面给大图片另传的一份给模型看的小图（app.js 的 smallImageOf），只能是图片。
    if(input.attachments!==undefined&&(!Array.isArray(input.attachments)||input.attachments.length>8||input.attachments.some(item=>!item||typeof item!=='object'||!isUploadId(item.id)||item.modelId!==undefined&&(!isUploadId(item.modelId)||!IMAGE_TYPES.has(mimeTypeOf(item.modelId))))))return json(400,{error:'附件列表无效，最多 8 个附件。'});
    const attachments=[];
    for(const item of input.attachments||[]){
      const info=await uploads.describe(item.id);let modelId=null;
      // 小图只给图片用；小图的文件不在了（比如被删了）就交原图，不报错。
      if(item.modelId&&item.modelId!==item.id&&IMAGE_TYPES.has(info.mimeType)){try{await uploads.describe(item.modelId);modelId=item.modelId;}catch{}}
      attachments.push({...info,name:sanitizeName(item.name,item.id.split('.').pop()),...(modelId?{modelId}:{})});
    }
    if(!input.message.trim()&&!attachments.length)return json(400,{error:'消息不能为空。'});
    if(input.searchEnabled!==undefined&&typeof input.searchEnabled!=='boolean')return json(400,{error:'联网开关必须为布尔值。'});
    if(input.thinking!==undefined&&typeof input.thinking!=='boolean')return json(400,{error:'深度思考开关必须为布尔值。'});
    // 新对话的第一条消息可以带上页面上显示的那句开场问候的标识，服务按标识取出问候、和这条消息一起写进历史。
    if(input.greeting!==undefined&&(!input.greeting||typeof input.greeting!=='object'||typeof input.greeting.id!=='string'||!/^g_[-a-zA-Z0-9]{8,80}$/.test(input.greeting.id)))return json(400,{error:'开场问候的标识无效。'});
    // 重新生成 / 编辑：replace.messageId 指向要替换的那一轮的用户消息，这一轮和之后的消息会被新的一轮取代。
    let replace=null;
    if(input.replace!==undefined){
      if(!input.replace||typeof input.replace!=='object'||!validId(input.sessionId)||typeof input.replace.messageId!=='string'||!/^[-a-zA-Z0-9_]{1,128}$/.test(input.replace.messageId))return json(400,{error:'要替换的消息标识无效。'});
      const target=service.replaceTarget(input.sessionId,input.replace.messageId,input.requestId);
      if(target.error)return json(target.status,{error:target.error});
      if(!target.replayed)replace={messageId:input.replace.messageId};
    }
    let config;try{config=await readConfig(configPath);}catch(error){return json(400,{error:cleanError(error)});}
    if(!config.ready)return json(503,{code:'CONFIG_REQUIRED',error:`请先在设置的“模型和服务”里（或 config.env 中）填写 ${config.missing.join('、')}，保存后重新检测。`});
    // Admission, progress subscriptions and explicit cancellation are separate.
    // Closing this response never aborts the service-owned run.
    try{
      // 图片作为图像内容交给模型；历史里只存路径引用，不存 base64。非图片附件只以文字告知模型，供以后的工具读取。
      // 有小图时交小图（消息里显示、点开、下载的还是原图）；图片块上带着文件名，几轮以后换成“这里发过一张图片《名字》”时用（pi-session.mjs 的 recentImagesOnly）。
      const text=input.message.trim()||'请查看附件。',images=[],notes=[],docs=[];
      for(const item of attachments){
        const kind=documentKindOf(item.id);
        if(IMAGE_TYPES.has(item.mimeType)){const file=await uploads.open(item.modelId||item.id);images.push({type:'image',data:file.bytes.toString('base64'),mimeType:file.mimeType,name:item.name});}
        // 文档：取上传时的解析结果（缓存丢了就再解析一次），正文只交给模型，历史里只存附件引用和概要。
        else if(kind){const meta=await documents.parse({id:item.id,input:uploads.pathOf(item.id),kind});if(!meta.ok)return json(422,{error:`${item.name}：${meta.message}`,code:meta.code});docs.push({...item,meta,text:await documents.text(item.id)});}
        else notes.push(`${item.name}（${item.mimeType}，已保存为附件，可供工具读取）`);
      }
      const planned=planDocuments(docs,{perDoc:config.documentMaxChars,total:config.documentTotalChars,contextWindow:config.contextWindow});
      const documentText=planned.map(item=>frameForModel(item.name,item.meta,item.body)).join('\n\n');
      const message=notes.length?`${text}\n\n附件：${notes.join('；')}`:text;
      // 引导型打断：Pi 不会把被打断的半截回答放进模型上下文，所以由这里把「你刚才说到……」和新要求一起交给模型；历史里只存你输入的原文，外加一个 steer 标记块。
      let modelMessage=message,steerBlock=null;
      if(input.steer&&typeof input.steer==='object'&&validId(input.steer.runId)){
        const stopped=service.stoppedReply(input.sessionId,input.steer.runId);
        if(stopped){
          const partial=stopped.content.length>800?'…'+stopped.content.slice(-800):stopped.content;
          modelMessage=(partial?`【打断】我在你上一条回答说到一半时打断了你。你刚才已经说了：\n「${partial}」\n下面是我的新要求，请在已说内容的基础上按新要求继续，不要从头重复已经说过的部分。\n`:'【打断】我在你上一条回答开始前打断了你，请按下面的新要求来做。\n')+message;
          steerBlock={type:'steer',runId:input.steer.runId,partial};
        }
      }
      // 先停下、再发（不是引导型打断，也不是重新生成或编辑）：停下的那条回复同样不进模型上下文，页面上却还看得见。不补上的话，说“继续”她会从头写，
      // 换个要求她会先把停下的那条重写一遍。所以这段对话最后一条是停下的回复时，把它说到的地方和这条消息一起交给模型；历史里照旧只存你输入的原文。
      if(!steerBlock&&!replace){
        const stopped=service.stoppedBefore(input.sessionId);
        if(stopped){
          const partial=stopped.content.length>800?'…'+stopped.content.slice(-800):stopped.content;
          modelMessage=(partial?`【停下】你上一条回答说到一半时被我停下了，你已经说了：\n「${partial}」\n下面是我接着发的消息：要你继续时，接着已经说过的往下说，不要从头重复；说的是别的事时，就按这条消息来。\n`:'【停下】你还没开始回答上一条消息就被我停下了，下面是我接着发的消息。\n')+message;
        }
      }
      if(documentText)modelMessage=`${modelMessage}\n\n${documentText}`;
      const sent=new Map(planned.map(item=>[item.id,item]));
      const content=[{type:'text',text:message},...(steerBlock?[steerBlock]:[]),...attachments.map(item=>{const doc=sent.get(item.id);return {type:'attachment',ref:`upload:${item.id}`,name:item.name,mimeType:item.mimeType,...(item.modelId?{modelRef:`upload:${item.modelId}`}:{}),...(doc?{kind:doc.meta.kind,...(Number.isSafeInteger(doc.meta.pages)?{pages:doc.meta.pages}:{}),chars:doc.sent,totalChars:doc.totalChars,truncated:doc.truncated}:{})};})];
      const meta=await service.startRun({conversationId:input.sessionId,backendId:input.backendId,requestId:input.requestId,message,modelMessage,content,images,config,searchEnabled:input.searchEnabled===true,thinking:input.thinking===true,call:input.call===true,replace,greetingId:input.greeting?.id||null});
      if(route==='/api/runs')return json(202,meta);
      if(res.destroyed||res.writableEnded)return;
      await watchResponse(req,res,meta.sessionId,{legacy:true,meta,viewer});
    }catch(error){
      if(!res.destroyed&&!res.writableEnded){const note=cleanError(error,config);if(res.headersSent)res.end(`event: error\ndata: ${JSON.stringify({message:note})}\n\n`);else json(error.status||500,{error:note,...(error.code?{code:error.code}:{})});}
    }
  }
  // 关服务时一并关掉账号库，删掉还是这一次写的维护令牌文件。server.auth、server.usage、server.voice 和 server.maintenanceToken 只给同一进程里的测试用。
  function forgetMaintenance(){if(!maintenanceFile)return;try{if(JSON.parse(readFileSync(maintenanceFile,'utf8')).token===maintenanceToken)unlinkSync(maintenanceFile);}catch{}}
  server.ready=ready;server.application=service;server.auth=auth;server.usage=usage;server.voice=voice;server.maintenanceToken=maintenanceToken;server.historyClosed=historyClosed;
  server.checkReminders=()=>tickReminders();server.reminderLoopRunning=()=>Boolean(reminderTimer);
  // 用量在应用服务关掉（这一轮的请求都结束）以后再写一次盘。
  server.once('close',()=>{clearInterval(pruneTimer);clearInterval(giftTimer);reminderLoop(false);forgetMaintenance();service.close().then(()=>usage.close().catch(()=>{})).then(()=>{auth.close();resolveClosed();},error=>{void usage.close().catch(()=>{});auth.close();rejectClosed(error);});});
  server.requestTimeout=30000;server.headersTimeout=15000;server.keepAliveTimeout=5000;return server;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const config=await readConfig(path.join(here,'config.env')),server=createNezukoServer({tools:await createTools(),maintenanceFile:path.join(here,'.runtime','maintenance.json')});
  server.on('error',error=>{console.error(error.code==='EADDRINUSE'?'端口已被占用，请检查 PORT 或使用启动脚本。':'本地服务启动失败。');void server.application.close();process.exitCode=1;});
  server.listen(config.port,'127.0.0.1',()=>{console.log(`NEZUKO_READY http://127.0.0.1:${config.port}`);void server.ready.then(report=>console.log(JSON.stringify({historyReady:true,reports:report.reports}))).catch(()=>console.error('应用历史初始化未完成，可查看已保存记录；请检查备份与日志。'));});
}
