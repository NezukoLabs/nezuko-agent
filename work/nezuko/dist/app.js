'use strict';

(() => {
  const $ = (selector) => document.querySelector(selector);
  const field = $('#prompt');
  const send = $('#send');
  const messages = $('#messages');
  const motionButton = $('#motion-toggle');
  const attachmentStrip = $('#attachment-strip'), fileInput = $('#file-input');
  const stopButton = $('#stop-run'), interruptHint = $('#interrupt-hint');
  const contextUsage = $('#context-usage');
  // 欢迎页的建议（见“欢迎页的建议”）：画着的那几个，和排着等下一次画的标记（各处状态变了都只排一次，脚本跑完以后才画）。
  const suggestionBox = $('#quick-prompts');
  let suggestionState = { key:'', items:[] }, suggestionsQueued = false;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let motionEnabled = !reducedMotion.matches;
  let sessionId = crypto.randomUUID();
  let connection = { ready:false, csrfToken:'', model:'gpt-6-astra' };
  let checking = null;
  let pollTimer = null;
  let responding = false;
  // 正在等第一个字的那一轮（见“等她的第一个字”）。
  let waiting = null;
  let chatCount = 0;
  let historyItems=[],historyCursor=null,historyInitialized=false,historyRequest=0,selectionVersion=0;
  let viewLoading=false,remoteBusy=false;
  let availableBackends=[{id:'pi',label:'Pi',available:true}],activeBackendId='pi',executionAllowed=true,currentBoundary=null;
  // Execution belongs to the service. This controller owns per-conversation
  // display state and exactly one current-view subscription.
  const conversations=new Map(), aliases=new Map();
  let viewSubscription=null,viewRead=null,historyRefreshTimer=null;
  let sharedMessages=[],connectionText='正在连接本地服务…',connectionState='',publishPending=false;
  const subscribers=new Set(),draftKey='nezuko-conversation-drafts';
  let drafts={};
  const searchSettingsKey='nezuko-search-settings';let searchSettings={};
  // 深度思考开关：和联网开关一样按会话记住，发送时冻结。
  const thinkingSettingsKey='nezuko-thinking-settings';let thinkingSettings={};
  // 待发送的附件：已经上传到本地服务、还没随消息发出的文件，按会话保存；只有引用，没有图片内容。
  const attachmentsKey='nezuko-conversation-attachments';let attachmentsBySession={},attachments=[],uploading=0;
  // 历史列表的搜索、改名和删除都由状态驱动；列表定时重画时保留正在编辑的那一行，输入内容和输入法不受影响。
  let historyEdit=null,historyEditRow=null,historyNotice='';
  // 正在编辑的已发消息：{id,value,busy,error}。
  let messageEdit=null;
  // 页内图片预览：{source:'message'|'drawing'|'pending'|'album',messageId,items:[{id,name}],index,originIndex,originId}。打开时复制那条消息（或待发送小条、小本子的相册）里的图片列表，
  // 之后的定时刷新、快照和消息重绘都不改它；切换、新建或删除对话时关闭。previewReturn 是等 close 事件时要把焦点还回去的那次预览。
  let imagePreview=null,previewReturn=null,previewPress=null;
  // 设置对话框：读取和保存 config.env 里的设置（API Key 只写不读）。
  let settingsState={loading:false,saving:false,error:'',values:null,apiKeySet:false,readOnly:null,limits:null,provider:null};
  // 设置里模型名的候选：模型服务现有的对话模型（{id, vision}）、画画模型和语音合成模型，见 loadModelList。
  const modelList={chat:[],image:[],speech:[],listen:[],loading:false,error:'',provider:''};
  // 记忆页：当前分页、列表、开关、正在修改的那一条和清空的二次确认；memoryWaits 是正在等后台整理结束的运行。
  let memoryState={page:'her',loaded:false,loading:false,busy:false,error:'',notice:'',noticeState:'',enabled:true,items:[],prompt:null,limits:null,editing:null,confirmClear:false,armed:false,clearToken:null,highlight:[],tidy:null,backups:[],restoring:null,restoreArmed:false,editAfterLoad:null},memoryEditRow=null;
  const memoryWaits=new Set();
  // 用量页（设置的第四页）：GET /api/usage 的结果；refreshing 是点了“刷新”正在重新读，usageRequest 让晚到的旧结果不盖住新的。
  let usageState={loaded:false,loading:false,refreshing:false,error:'',data:null},usageRequest=0;
  let searchQuery='',searchResults=null,searchLoading=false,searchTruncated=false,searchRequest=0,searchTimer=null,searchAbort=null;
  const validUploadId=value=>typeof value==='string'&&/^[a-f0-9]{64}\.(png|jpg|webp|gif|glb|pdf|docx|xlsx|pptx|txt)$/.test(value);
  // 文档附件的概要：类型、页数（Excel 是工作表数）、字数、是否截断。来自上传时的解析结果或消息里的附件块。
  const DOCUMENT_LABELS=Object.freeze({pdf:'PDF',docx:'Word',xlsx:'Excel',pptx:'PPT',text:'文本'});
  const cleanDocument=value=>value&&typeof value==='object'&&DOCUMENT_LABELS[value.kind]?{kind:value.kind,pages:Number.isSafeInteger(value.pages)?value.pages:null,chars:Math.max(0,Number(value.chars)||0),totalChars:Math.max(0,Number(value.totalChars)||Number(value.chars)||0),truncated:value.truncated===true}:null;
  // modelId：交给模型看的那份小图（大图片在页面里缩小后另传的，见 smallImageOf）；没有就交原图。
  const cleanAttachment=item=>{if(!item||!validUploadId(item.id))return null;const documentInfo=cleanDocument(item.document);return {id:item.id,name:String(item.name||item.id).slice(0,120),mimeType:String(item.mimeType||''),size:Number(item.size)||0,...(documentInfo?{document:documentInfo}:{}),...(validUploadId(item.modelId)&&item.modelId!==item.id?{modelId:item.modelId}:{})};};
  const activeStorageKey='nezuko-active-conversation';
  const validSessionId=value=>typeof value==='string'&&/^[-a-zA-Z0-9_]{16,96}$/.test(value);
  const readLocal=key=>{try{return localStorage.getItem(key);}catch{return null;}};
  const writeLocal=(key,value)=>{try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);}catch{}};
  // 祢豆子的状态：human（人类时期）或 demon（鬼时期），来自 config.env 的 PERSONA，立绘和说话方式都跟着它。启动时先用这台浏览器上次记下的值，读到本地服务的设置后以设置为准。
  const personaKey='nezuko-persona',personaState={saving:false,notice:'',state:''};let persona=readLocal(personaKey)==='demon'?'demon':'human',personaLoaded=false,personaReady=Promise.resolve();
  // 开场问候（见下面“开场问候”一节）：greeting 是当前这段空对话的问候 {sessionId,status:'pending'|'ready',id,text,persona,messageId,createdAt,controller}，
  // greetingNode 是它在消息区里的那条消息，greetingAsked 记着这次打开页面后要过问候的对话。
  // 这台浏览器记两个时间：greetingKey 是上次真的打了招呼（3 小时内不再要），greetingTriedKey 是上次去要（没要到的话 10 分钟后再试）。
  const greetingKey='nezuko-greeting-at',greetingTriedKey='nezuko-greeting-tried',GREETING_INTERVAL=3*60*60*1000,GREETING_RETRY=10*60*1000,GREETING_WAIT=30000,greetingAsked=new Set(),greetingSetting={saving:false,notice:'',state:''};
  let greeting=null,greetingNode=null;
  // 特别的日子（见下面“特别的日子”一节）：specialDay 是本地服务说的今天 {date,days,text}，平常的日子是 null；specialCelebrated 是人物已经说过的那一天。
  let specialDay=null,specialCelebrated='';
  // 小本子（见下面“小本子”一节）：当前分页、读取和操作的状态、日记（已经写的、正在写的、没写成的日子）、记忆，以及清空日记的二次确认。
  // moments 是第四页“我们的回忆”（见下面“我们的回忆”一节）：时间线、藏起来的、表单开没开、藏起来的展没展开、正在做的操作。
  // drawings 是第五页“她画的画”（见下面“她画的画”一节）：读到的那几页、下一页从哪里接着读（next）、一共几张、正在读，以及是第几次翻开小本子时读的（opened）。
  const notebookState={page:'diary',loading:false,busy:'',error:'',diary:{loaded:false,enabled:true,today:'',entries:[],pending:[],failed:[]},memory:{loaded:false,enabled:true,items:[],archive:[]},moments:{loaded:false,items:[],hidden:[],adding:false,showHidden:false,busy:''},drawings:{loaded:false,loading:false,items:[],next:null,total:0,error:'',opened:-1},opened:0,confirmClear:false,armed:false,clearToken:null};
  // “她记住了”的小提示（见下面那一节）：current 是正在显示的那条，queue 是排着的。
  const memoryToastState={current:null,queue:[],timer:null,busy:false,hover:false};
  const diarySetting={saving:false,notice:'',state:''};let diaryPollTimer=null,diaryIdleTimer=null,diaryIdleStarted=false;
  // 本地服务的时钟（GET /api/today 的 now）比这台浏览器的时钟快多少毫秒。平时它们是同一台电脑的同一个时钟，差不到 2 秒就按 0 算；
  // 测试把服务的时钟挪到别的时刻时，页面里按时刻算的东西（陪你专注的倒计时）跟着服务走。
  let clockSkew=0;const pageNow=()=>Date.now()+clockSkew;
  // 陪你专注（见下面“陪你专注”一节）：timer 是正在走的这一轮专注或休息（存在 localStorage 里，刷新后接着走），done 是刚到点的那一轮和她说的话，
  // summary 是本地服务给的今天和最近 7 天的次数和时长；focusUnsent 是还没交给本地服务的记录。
  // 计时用 motion-engine.js 里的纯函数（focusStart、focusRemaining……），那个脚本没加载时这个功能不出现。
  const focusMath=window.NezukoMotion||{},focusAvailable=typeof focusMath.focusStart==='function';
  const focusState={timer:null,done:null,open:false,sticky:false,message:'',messageState:'',summary:null,restored:false,back:null,asked:false};
  let focusUnsent=[],focusSending=false,focusEndTimer=null,focusTickTimer=null,titleTimer=null,titleBase='';
  // 她的声音（见下面“她的声音”一节）：current 是正在念的那一段话，follow 是正在跟着念的那一次回复，stoppedRun 是你让她停下的那一次（不再接着念）；
  // context、gain、analyser 是 Web Audio（调音量、读声音大小）；blocked 是自动念时浏览器不让放声音；log、errors 给验收看念了什么、哪里出了错；
  // settings 是设置里“声音”一栏的保存状态，voices 是能选的音色，cache 是声音缓存有多大，clone 是用录音做音色的状态。
  // 语音输入（见下面“语音输入”一节）：phase 是 idle、starting（在要麦克风）、recording、sending（在转成文字）；mode 是 hold（按住说）或 toggle（点一下开始、
  // 再点一下结束）；录音的几块只在内存里（chunks），转完就丢掉；heard 给验收看认出了什么，notice 是那一行她说的话。
  const micState={phase:'idle',mode:'',startedAt:0,elapsed:0,level:0,stream:null,recorder:null,chunks:[],source:null,analyser:null,samples:null,frame:0,timer:null,noteTimer:null,cancelled:false,press:null,maxMs:60000,notice:'',kind:'',heard:[],sent:0,settings:{saving:false,notice:'',state:''}};
  const voiceState={current:null,follow:null,stoppedRun:null,followed:new Set(),context:null,gain:null,analyser:null,samples:null,blocked:false,log:[],errors:[],settings:{saving:false,notice:'',state:''},voices:{presets:[],custom:[],error:'',loading:false,loaded:false},cache:null,clone:{busy:false,notice:'',state:''},serial:0};
  try{const saved=JSON.parse(readLocal(searchSettingsKey)||'{}');for(const [id,value] of Object.entries(saved))if(validSessionId(id)&&typeof value==='boolean')searchSettings[id]=value;}catch{}
  // 模型服务没有联网搜索（硅基流动，connection.webSearch 为 false）时一律不联网，开关是灰的；记下的选择留着，换回中转站后照旧。
  const searchEnabled=()=>connection.webSearch!==false&&searchSettings[sessionId]===true;
  function setSearchEnabled(value){searchSettings[sessionId]=value===true;writeLocal(searchSettingsKey,JSON.stringify(searchSettings));syncInput();}
  try{const saved=JSON.parse(readLocal(thinkingSettingsKey)||'{}');for(const [id,value] of Object.entries(saved))if(validSessionId(id)&&typeof value==='boolean')thinkingSettings[id]=value;}catch{}
  const thinkingEnabled=()=>thinkingSettings[sessionId]===true;
  function setThinkingEnabled(value){thinkingSettings[sessionId]=value===true;writeLocal(thinkingSettingsKey,JSON.stringify(thinkingSettings));syncInput();}
  try{const saved=JSON.parse(readLocal(draftKey)||'{}');if(saved&&typeof saved==='object')drafts=saved;}catch{}
  const savedSelection=readLocal(activeStorageKey),savedHome=readLocal('nezuko-home-session');
  if(validSessionId(savedSelection||savedHome))sessionId=savedSelection||savedHome;
  if(typeof drafts[sessionId]==='string')field.value=drafts[sessionId].slice(0,12000);
  try{const saved=JSON.parse(readLocal(attachmentsKey)||'{}');if(saved&&typeof saved==='object')for(const [id,list] of Object.entries(saved))if(validSessionId(id)&&Array.isArray(list))attachmentsBySession[id]=list.map(cleanAttachment).filter(Boolean).slice(0,8);}catch{}
  attachments=attachmentsBySession[sessionId]?attachmentsBySession[sessionId].map(item=>({...item})):[];
  function persistDraft(){
    delete drafts[sessionId];if(field.value)drafts[sessionId]=field.value.slice(0,12000);
    const keys=Object.keys(drafts);for(const key of keys.slice(0,Math.max(0,keys.length-30)))delete drafts[key];
    writeLocal(draftKey,JSON.stringify(drafts));if(!chatCount)writeLocal('nezuko-home-session',sessionId);
    delete attachmentsBySession[sessionId];if(attachments.length)attachmentsBySession[sessionId]=attachments.map(item=>({...item}));
    const attachmentKeys=Object.keys(attachmentsBySession);for(const key of attachmentKeys.slice(0,Math.max(0,attachmentKeys.length-30)))delete attachmentsBySession[key];
    writeLocal(attachmentsKey,JSON.stringify(attachmentsBySession));
  }
  const ATTACHMENT_TYPES=Object.freeze({'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','model/gltf-binary':'glb'});
  // 文档按扩展名认：浏览器给 .md 的类型常为空，给 .csv 的是 Excel 类型。真正的类型由本地服务看内容决定。
  const DOCUMENT_EXTENSIONS=Object.freeze({pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',txt:'text/plain',md:'text/plain',markdown:'text/plain',csv:'text/plain',json:'text/plain'});
  const MAX_ATTACHMENTS=8,MAX_ATTACHMENT_BYTES=20*1024*1024;
  function attachmentType(file){
    const declared=String(file.type||'').toLowerCase(),name=String(file.name||''),extension=(/\.([a-z0-9]+)$/i.exec(name)?.[1]||'').toLowerCase();
    if(ATTACHMENT_TYPES[declared])return declared;
    if(declared==='image/jpg')return 'image/jpeg';
    if(extension==='glb')return 'model/gltf-binary';
    if(DOCUMENT_EXTENSIONS[extension])return DOCUMENT_EXTENSIONS[extension];
    // 旧版和带宏的 Office 文件也交给本地服务，由它说明为什么不收。
    if(/^(doc|xls|ppt|docm|xlsm|pptm)$/.test(extension))return 'application/octet-stream';
    return '';
  }
  const formatChars=count=>count>=10000?(count/10000).toFixed(1).replace(/\.0$/,'')+' 万字':Number(count).toLocaleString('zh-CN')+' 字';
  function documentSummary(info){
    if(!info)return '';
    const parts=[];
    if(info.pages)parts.push(info.kind==='xlsx'?info.pages+' 个工作表':info.pages+' 页');
    parts.push(formatChars(info.totalChars||info.chars));
    return parts.join(' · ');
  }
  function attachmentsFromBlocks(blocks){return (Array.isArray(blocks)?blocks:[]).filter(block=>block?.type==='attachment'&&typeof block.ref==='string'&&block.ref.startsWith('upload:')).map(block=>cleanAttachment({id:block.ref.slice(7),name:block.name,mimeType:block.mimeType,...(typeof block.modelRef==='string'&&block.modelRef.startsWith('upload:')?{modelId:block.modelRef.slice(7)}:{}),...(block.kind?{document:{kind:block.kind,pages:block.pages,chars:block.totalChars??block.chars,totalChars:block.totalChars??block.chars}}:{})})).filter(Boolean);}
  // 消息里的附件块（页面先显示的那份，和本地服务存的一样）：小图记在 modelRef 里。
  const attachmentBlock=item=>({type:'attachment',ref:'upload:'+item.id,name:item.name,mimeType:item.mimeType,...(item.modelId?{modelRef:'upload:'+item.modelId}:{})});
  // 给模型看的小图：长边超过 MODEL_IMAGE.side、或者像素超过上限的图片，在页面里用 canvas 缩小一份，和原图一起传给本地服务。像素上限：JPEG 多半是照片，
  // 约 200 万（pixels）；PNG、WebP、GIF 多半是截图和画，里面常有小字，放宽到约 320 万（screenPixels）——2026-10-08 实测 2560×1600 的截图按 200 万缩小后
  // 12px 的字只剩 8px 左右、发虚，按 320 万只缩到长边 2048，字还有 9 到 10px，看得清；手机截图和 1920×1080 以下的截图两种都差不多不用缩。
  // 消息里显示的、点开的大图、下载的都还是原图，只有交给模型的是这份小图（看图模型按分辨率算 token，原图每一轮都要多花好几倍）。
  // 照片（JPEG）存成 JPEG；带透明的存成 PNG；不透明的 PNG、WebP、GIF 两种都编一次，PNG 不比 JPEG 大很多（pngRatio 倍以内）就用 PNG，截图里的小字更清楚。
  // 本来就不大的不另存；浏览器读不了这张图、缩不成时也不另存，交给模型的就是原图（和以前一样）。图片在浏览器里解码，本地服务不解码别人发来的图片。
  const MODEL_IMAGE=Object.freeze({side:2048,pixels:2000000,screenPixels:3200000,quality:0.86,pngRatio:1.5}),IMAGE_ATTACHMENTS=new Set(['image/png','image/jpeg','image/webp','image/gif']);
  async function smallImageOf(file,mimeType){
    if(!IMAGE_ATTACHMENTS.has(mimeType)||typeof createImageBitmap!=='function')return null;
    let bitmap;try{bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});}catch{return null;}
    try{
      const {width,height}=bitmap,budget=mimeType==='image/jpeg'?MODEL_IMAGE.pixels:MODEL_IMAGE.screenPixels,scale=Math.min(1,MODEL_IMAGE.side/Math.max(width,height),Math.sqrt(budget/(width*height)));
      if(!(scale<1))return null;
      const w=Math.max(1,Math.floor(width*scale)),h=Math.max(1,Math.floor(height*scale)),canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
      const context=canvas.getContext('2d');if(!context)return null;
      context.imageSmoothingEnabled=true;context.imageSmoothingQuality='high';context.drawImage(bitmap,0,0,w,h);
      const encode=(type,quality)=>new Promise(resolve=>{try{canvas.toBlob(resolve,type,quality);}catch{resolve(null);}});
      if(mimeType==='image/jpeg')return await encode('image/jpeg',MODEL_IMAGE.quality);
      const pixels=context.getImageData(0,0,w,h).data;let clear=false;for(let index=3;index<pixels.length;index+=4)if(pixels[index]<255){clear=true;break;}
      const png=await encode('image/png');if(clear)return png;
      const jpeg=await encode('image/jpeg',MODEL_IMAGE.quality);
      return png&&(!jpeg||png.size<=jpeg.size*MODEL_IMAGE.pngRatio)?png:jpeg;
    }catch{return null;}
    finally{bitmap.close?.();}
  }
  // 把小图传给本地服务，回它的标识；没传成回 null（这时就交原图）。
  async function uploadSmallImage(blob,name){
    try{
      const base=String(name||'图片').replace(/\.[a-z0-9]+$/i,''),ext=blob.type==='image/png'?'png':'jpg';
      const response=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':blob.type,'X-File-Name':encodeURIComponent(`${base}（给模型的小图）.${ext}`),'X-Nezuko-Token':connection.csrfToken},body:blob});
      if(!response.ok)return null;const data=await response.json().catch(()=>({}));
      return validUploadId(data?.attachment?.id)?data.attachment.id:null;
    }catch{return null;}
  }
  // 每个文件单独上传到本地服务；文件内容只到本地服务，页面里只保留引用。
  async function addFiles(files){
    const list=Array.from(files||[]).filter(Boolean);
    if(!list.length)return;
    if(!isLocalPage||!connection.csrfToken)throw new Error('请先启动本地服务，再上传文件。');
    const errors=[];
    for(const file of list){
      const mimeType=attachmentType(file),label=file.name||'文件';
      if(!mimeType){errors.push(label+'：只支持图片（PNG、JPEG、WebP、GIF）、GLB 模型，以及 PDF、Word、Excel、PowerPoint、TXT、Markdown、CSV、JSON 文档');continue;}
      if(file.size>MAX_ATTACHMENT_BYTES){errors.push(label+'：超过 '+MAX_ATTACHMENT_BYTES/1048576+' MB 上限');continue;}
      if(attachments.length>=MAX_ATTACHMENTS){errors.push('最多 '+MAX_ATTACHMENTS+' 个附件');break;}
      const target=sessionId;uploading++;syncInput();
      try{
        const response=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':mimeType,'X-File-Name':encodeURIComponent(file.name||''),'X-Nezuko-Token':connection.csrfToken},body:file});
        if(authLost(response))throw lostError();
        const data=await response.json().catch(()=>({}));
        if(!response.ok)throw new Error(data.error||('上传失败（'+response.status+'）'));
        const item=cleanAttachment(data.attachment);if(!item)throw new Error('上传结果无效');
        // 图片太大时再传一份给模型看的小图，附件上记下它（modelId）。
        if(IMAGE_ATTACHMENTS.has(item.mimeType)){const small=await smallImageOf(file,item.mimeType);const modelId=small?await uploadSmallImage(small,file.name):null;if(modelId&&modelId!==item.id)item.modelId=modelId;}
        const bucket=sessionId===target?attachments:(attachmentsBySession[target]=attachmentsBySession[target]||[]);
        if(!bucket.some(existing=>existing.id===item.id))bucket.push(item);
      }catch(error){errors.push(label+'：'+(error.message||'上传失败'));}
      finally{uploading--;syncInput();}
    }
    if(errors.length)throw new Error(errors.join('；'));
  }
  function removeAttachment(id){attachments=attachments.filter(item=>item.id!==id);syncInput();}
  // 图片和文件靠同源的登录 cookie 取（<img> 带不了自定义头），地址里不放令牌。
  function attachmentUrl(id){return '/api/uploads/'+encodeURIComponent(id);}
  function stateFor(id=sessionId){id=aliases.get(id)||id;let state=conversations.get(id);if(!state){state={id,data:null,runId:null,pending:null,revision:-1,epoch:0,lastUsed:Date.now()};conversations.set(id,state);}state.lastUsed=Date.now();return state;}
  function pruneStates(){for(const [id,state] of conversations)if(conversations.size>24&&id!==sessionId&&!state.pending&&!state.data?.busy){conversations.delete(id);for(const [alias,target] of aliases)if(target===id)aliases.delete(alias);}}
  function snapshot(){return {sessionId,runId:stateFor().runId,searchEnabled:searchEnabled(),thinkingEnabled:thinkingEnabled(),title:sessionTitle.textContent||'',messages:sharedMessages.map(row=>({...row})),replyBubbles:Array.from(messages.children).filter(node=>node.splitView).map(node=>({id:node.record?.id??null,...node.splitView})),draft:field.value,attachments:attachments.map(item=>({...item})),uploading,responding,remoteBusy,waiting:waiting?{runId:waiting.runId,slow:waiting.slow,line:waitLine()}:null,viewLoading,executionAllowed,executionReason:$('#execution-warning').textContent,connection:{ready:connection.ready,model:connection.model,baseUrl:connection.baseUrl,concurrency:connection.concurrency},statusText:connectionText,statusState:connectionState,historyItems:historyItems.map(item=>({...item})),historyCursor,historySearch:{query:searchQuery,loading:searchLoading,truncated:searchTruncated,results:searchResults?searchResults.map(item=>({...item})):null},historyEdit:historyEdit?{id:historyEdit.id,mode:historyEdit.mode,value:historyEdit.value,busy:historyEdit.busy,error:historyEdit.error,armed:historyEdit.armed}:null,historyNotice,messageEdit:messageEdit?{...messageEdit}:null,settings:{loading:settingsState.loading,saving:settingsState.saving,error:settingsState.error,apiKeySet:settingsState.apiKeySet,values:settingsState.values?{...settingsState.values}:null,page:memoryState.page,dirty:settingsDirtyKeys(),leave:leaveState.open?{armed:leaveState.armed,saving:leaveState.saving}:null,search:settingsSearch.value,found:settingsFound.hidden?null:settingsMatches.map(entry=>({name:entry.name,page:entry.page,section:entry.section})),revealed:revealedSetting},drawingSetting:{enabled:connection.images!==false,supported:drawingSupported(),saving:drawingSetting.saving,notice:drawingSetting.notice,state:drawingSetting.state},context:chatCount&&stateFor().data?.context?{...stateFor().data.context}:null,imagePreview:imagePreview?{source:imagePreview.source,messageId:imagePreview.messageId,index:imagePreview.index,count:imagePreview.items.length,id:imagePreview.items[imagePreview.index].id,name:imagePreview.items[imagePreview.index].name}:null,backendId:activeBackendId,memory:memorySnapshot(),usage:usageSnapshot(),voice:voiceSnapshot(),mic:micSnapshot(),call:callSnapshot(),persona,personaStatus:{saving:personaState.saving,notice:personaState.notice,state:personaState.state},greeting:greeting?{sessionId:greeting.sessionId,status:greeting.status,id:greeting.id||null,text:greeting.text||'',persona:greeting.persona||null,messageId:greeting.messageId||null}:null,greetingSetting:{enabled:connection.greeting===true,saving:greetingSetting.saving,notice:greetingSetting.notice,state:greetingSetting.state},chatSplitSetting:{enabled:connection.chatSplit!==false,saving:chatSplitSetting.saving,notice:chatSplitSetting.notice,state:chatSplitSetting.state},recentDaysSetting:{enabled:connection.recentDays!==false,saving:recentSetting.saving,notice:recentSetting.notice,state:recentSetting.state},herLifeSetting:{enabled:connection.herLife!==false,saving:lifeSetting.saving,notice:lifeSetting.notice,state:lifeSetting.state},yourWeekSetting:{enabled:connection.yourWeek!==false,saving:weekSetting.saving,notice:weekSetting.notice,state:weekSetting.state},quickRepliesSetting:{enabled:connection.quickReplies!==false,saving:quickSetting.saving,notice:quickSetting.notice,state:quickSetting.state},gift:{card:!giftCard.hidden,view:giftState.view?JSON.parse(JSON.stringify(giftState.view)):null},giftSetting:{enabled:connection.gifts!==false,supported:giftSupported(),saving:giftSetting.saving,notice:giftSetting.notice,state:giftSetting.state,unavailable:$('#gift-unavailable').hidden?'':$('#gift-unavailable-text').textContent},chatDetails:{enabled:connection.chatDetails===true,saving:detailsSetting.saving,notice:detailsSetting.notice,state:detailsSetting.state,statusQuiet:statusButton.classList.contains('quiet'),contextShown:!contextUsage.hidden},messageActions:actionsSnapshot(),suggestions:suggestionState.items.map(item=>({...item})),quickReplies:quickSnapshot(),onboarding:onboardingSnapshot(),reminders:remindersSnapshot(),remindersSetting:{enabled:connection.reminders!==false,saving:remindersSetting.saving,notice:remindersSetting.notice,state:remindersSetting.state},specialDay:specialDay?{date:specialDay.date,text:specialDay.text,days:specialDay.days.map(day=>({...day}))}:null,notebook:notebookSnapshot(),messageMoment:momentDraft?{...momentDraft}:null,momentToast:momentToast.hidden?'':$('#moment-toast-text').textContent,diarySetting:{enabled:connection.diary===true,saving:diarySetting.saving,notice:diarySetting.notice,state:diarySetting.state},focus:focusSnapshot(),weather:weatherSnapshot(),scene:sceneSnapshot(),goodnight:goodnightSnapshot(),goodnightSetting:{enabled:connection.goodnight===true,saving:goodnightSetting.saving,notice:goodnightSetting.notice,state:goodnightSetting.state},auth:{view:authState.view,account:authState.account?{...authState.account}:null,busy:authState.busy,logoutConfirm:authState.logoutConfirm},admin:adminSnapshot()};}
  function publish(){if(publishPending)return;publishPending=true;queueMicrotask(()=>{publishPending=false;syncQuickReplies();const state=snapshot();for(const listener of subscribers)try{listener(state);}catch{console.warn('前端展示更新失败');}});}
  const sessionTitle = $('#session-title');
  const nearLatest = () => messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  let following = true, scrollFrame = 0, scrollIntent = null, pointerScrolling = false, touchY = null;
  function setFollowing(value) {
    following = !!value;
    if (!following && scrollFrame) { cancelAnimationFrame(scrollFrame); scrollFrame = 0; }
  }
  function scrollLatest() {
    if (!following || scrollFrame) return;
    const id = sessionId, selection = selectionVersion;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (following && id === sessionId && selection === selectionVersion) messages.scrollTop = messages.scrollHeight;
    });
  }
  function userScroll(direction) {
    scrollIntent = direction;
    if (direction === 'up') setFollowing(false);
  }
  messages.addEventListener('wheel', event => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY) userScroll(event.deltaY < 0 ? 'up' : 'down');
  }, { passive:true });
  messages.addEventListener('touchstart', event => { touchY = event.touches[0]?.clientY ?? null; }, { passive:true });
  messages.addEventListener('touchmove', event => {
    const y = event.touches[0]?.clientY;
    if (typeof y === 'number' && touchY !== null && y !== touchY) userScroll(y > touchY ? 'up' : 'down');
    touchY = typeof y === 'number' ? y : null;
  }, { passive:true });
  messages.addEventListener('touchend', () => { touchY = null; }, { passive:true });
  messages.addEventListener('pointerdown', event => { pointerScrolling = event.target === messages; }, { passive:true });
  window.addEventListener('pointerup', () => { pointerScrolling = false; });
  window.addEventListener('pointercancel', () => { pointerScrolling = false; });
  messages.addEventListener('keydown', event => {
    if (['ArrowUp','PageUp','Home'].includes(event.key) || event.key === ' ' && event.shiftKey) userScroll('up');
    else if (['ArrowDown','PageDown','End'].includes(event.key) || event.key === ' ' && !event.shiftKey) userScroll('down');
  });
  messages.addEventListener('scroll', () => {
    if (!scrollIntent && !pointerScrolling) return;
    setFollowing(scrollIntent === 'up' ? false : nearLatest());
    scrollIntent = null;
  }, { passive:true });
  if (typeof MutationObserver === 'function') new MutationObserver(() => { if (following) scrollLatest(); }).observe(messages, { childList:true, characterData:true, subtree:true });
  function updateViewport() {
    document.documentElement.style.setProperty('--chat-height', `${Math.round(window.visualViewport?.height || innerHeight)}px`);
    if (following) scrollLatest();
  }
  window.addEventListener('resize', updateViewport);
  window.visualViewport?.addEventListener('resize', updateViewport);
  updateViewport();

  for (let index = 0; index < 12; index += 1) {
    const petal = document.createElement('span');
    petal.className = 'petal';
    petal.style.left = `${24 + (index * 29.3) % 80}%`;
    petal.style.top = '-20px';
    petal.style.animationDuration = `${17 + index * 1.4}s`;
    petal.style.animationDelay = `${-index * 3.7}s`;
    petal.style.width = `${3 + index % 4}px`;
    $('#petals').append(petal);
  }

  function syncMotion() {
    motionButton.setAttribute('aria-pressed', String(motionEnabled));
    document.body.classList.toggle('motion-paused', !motionEnabled);
    window.dispatchEvent(new CustomEvent('nezuko:motion', { detail: { enabled: motionEnabled } }));
  }
  motionButton.addEventListener('click', () => { motionEnabled = !motionEnabled; syncMotion(); });
  reducedMotion.addEventListener('change', (event) => { motionEnabled = !event.matches; syncMotion(); });
  syncMotion();

  function syncInput() {
    // 模型服务没有联网搜索时开关是灰的（aria-disabled，还能点），点一下打开设置“模型和服务”的服务商，那里写着哪个服务商能联网。
    const searchOff=connection.webSearch===false;$('#search-toggle').setAttribute('aria-pressed',String(searchEnabled()));$('#search-toggle').disabled=viewLoading;$('#search-toggle').setAttribute('aria-disabled',String(searchOff));$('#search-toggle').title=searchOff?'现在接的'+(connection.providerName||'模型服务')+'没有联网搜索；点一下看看怎么换':'开启后本轮允许按需联网；设置用于下一次发送';
    $('#thinking-toggle').setAttribute('aria-pressed',String(thinkingEnabled()));$('#thinking-toggle').disabled=viewLoading;
    $('#backend-selector').disabled=responding||remoteBusy||viewLoading||availableBackends.length<2;
    // 生成中：停止键单独显示；发送键保持箭头，有草稿或附件时可用（会打断当前回复并把新要求作为引导发出）。
    const pending = responding || remoteBusy, hasContent = !!field.value.trim() || !!attachments.length;
    send.disabled = viewLoading || uploading > 0 || !connection.ready || !executionAllowed || !hasContent;
    send.setAttribute('aria-label', '发送消息');
    send.title = pending ? '打断当前回复，让它按这条新要求接着做' : connection.ready ? '发送消息' : '请先连接本地服务并配置 API Key';
    send.querySelector('use').setAttribute('href', '#i-arrow');
    stopButton.hidden = !(pending && !viewLoading);
    const showHint = pending && hasContent && !viewLoading;
    interruptHint.hidden = !showHint; interruptHint.textContent = showHint ? '按 Enter 或点发送会打断当前回复，并让它按这条新要求接着做。' : '';
    field.style.height = 'auto';
    field.style.height = `${Math.min(132, Math.max(42, field.scrollHeight))}px`;
    syncTurnActions();renderContext(chatCount?stateFor().data?.context:null);
    if (following) scrollLatest();
    renderAttachments();persistDraft();publish();
  }
  field.addEventListener('input', () => { voiceStop('typing'); syncInput(); window.dispatchEvent(new Event('nezuko:typing')); });
  if(window.NezukoSearchUI)$('#search-toggle').innerHTML=window.NezukoSearchUI.globe+'<span>联网搜索</span>';
  $('#search-toggle').addEventListener('click',()=>{if(connection.webSearch===false){openSettings('provider');return;}setSearchEnabled(!searchEnabled());});
  $('#thinking-toggle').addEventListener('click',()=>setThinkingEnabled(!thinkingEnabled()));
  // 三条上传入口：选文件、把文件拖到页面上、在输入框里粘贴图片。失败只用状态文字提示，不弹窗。
  function report(action){Promise.resolve().then(action).catch(error=>statusText(error?.message||'操作暂未完成，请稍后重试。','error'));}
  $('#upload-button').addEventListener('click',()=>{if(!connection.csrfToken){openSettings('general');return;}fileInput.click?.();});
  fileInput.addEventListener('change',()=>{const files=Array.from(fileInput.files||[]);fileInput.value='';if(files.length)report(()=>addFiles(files));});
  // 拖拽只在带文件时接管，普通鼠标移动和樱花点击不受影响。
  let dragDepth=0;const composer=$('#chat-form');
  const dragging=event=>Array.from(event.dataTransfer?.types||[]).includes('Files');
  document.addEventListener('dragenter',event=>{if(!dragging(event))return;event.preventDefault();dragDepth++;composer.classList.add('drag-over');});
  document.addEventListener('dragover',event=>{if(!dragging(event))return;event.preventDefault();event.dataTransfer.dropEffect='copy';});
  document.addEventListener('dragleave',event=>{if(!dragging(event))return;dragDepth=Math.max(0,dragDepth-1);if(!dragDepth)composer.classList.remove('drag-over');});
  document.addEventListener('drop',event=>{if(!dragging(event))return;event.preventDefault();dragDepth=0;composer.classList.remove('drag-over');const files=Array.from(event.dataTransfer.files||[]);if(files.length)report(()=>addFiles(files));});
  field.addEventListener('paste',event=>{const files=Array.from(event.clipboardData?.files||[]);if(!files.length)return;event.preventDefault();report(()=>addFiles(files));});
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!send.disabled) $('#chat-form').requestSubmit();
    }
  });

  const formatSize=bytes=>bytes>=1048576?(bytes/1048576).toFixed(1)+' MB':bytes>=1024?Math.round(bytes/1024)+' KB':bytes+' B';
  let attachmentKey='';
  function renderAttachments(){
    const key=JSON.stringify([attachments.map(item=>item.id),uploading,connection.csrfToken||'']);
    if(key===attachmentKey)return;attachmentKey=key;
    attachmentStrip.replaceChildren();
    for(const item of attachments){
      const chip=document.createElement('div');chip.className='attachment-chip';chip.dataset.id=item.id;
      const isImage=String(item.mimeType).startsWith('image/'),documentInfo=item.document;
      // 令牌还没拿到时先显示占位，拿到后 key 变化会重画成真正的缩略图，避免一次必然 403 的请求。
      // 缩略图包在一个按钮里，点开是页内预览；× 移除是另一个按钮，互不影响。
      if(isImage&&connection.csrfToken){const open=document.createElement('button');open.type='button';open.className='attachment-preview';open.title='查看大图';open.setAttribute('aria-label','查看大图：'+item.name);open.setAttribute('aria-haspopup','dialog');const img=document.createElement('img');img.className='attachment-thumb';img.alt=item.name;img.src=attachmentUrl(item.id);open.append(img);open.addEventListener('click',()=>openAttachmentPreview(item.id));chip.append(open);chip.previewButton=open;}
      else{const icon=document.createElement('span');icon.className='attachment-icon'+(documentInfo?' document':'');icon.textContent=isImage?'图片':documentInfo?DOCUMENT_LABELS[documentInfo.kind]:'GLB';chip.append(icon);}
      const name=document.createElement('span');name.className='attachment-name';name.textContent=item.name;name.title=item.name+'（'+formatSize(item.size)+(documentInfo?'，'+documentSummary(documentInfo):'')+'）';
      if(documentInfo){const text=document.createElement('span');text.className='attachment-text';const meta=document.createElement('span');meta.className='attachment-meta';meta.textContent=documentSummary(documentInfo);text.append(name,meta);chip.append(text);}
      const remove=document.createElement('button');remove.type='button';remove.className='attachment-remove';remove.textContent='×';remove.setAttribute('aria-label','移除附件 '+item.name);
      remove.addEventListener('click',()=>removeAttachment(item.id));
      if(documentInfo)chip.append(remove);else chip.append(name,remove);attachmentStrip.append(chip);
    }
    if(uploading>0){const busy=document.createElement('div');busy.className='attachment-chip uploading';busy.textContent='上传中…（'+uploading+'）';attachmentStrip.append(busy);}
    attachmentStrip.hidden=!attachmentStrip.children.length;
  }
  // 消息里的附件：图片显示缩略图，点开在页内预览；GLB 显示为文件条。只用消息内容块里的引用，不碰文件内容。
  function renderMessageAttachments(box,record){
    const blocks=(record.structuredContent||[]).filter(block=>block?.type==='attachment');
    const key=JSON.stringify([blocks.map(block=>[block.ref,block.name,block.mimeType||'',block.kind||'',block.chars||0,block.truncated===true]),connection.csrfToken||'']);
    if(box.dataset.key===key)return;box.dataset.key=key;box.replaceChildren();box.previewLinks=[];
    for(const block of blocks){
      const id=String(block.ref||'').replace(/^upload:/,'');if(!validUploadId(id))continue;
      const link=document.createElement('a');link.href=attachmentUrl(id);link.target='_blank';link.rel='noopener';
      if(String(block.mimeType||'').startsWith('image/')){
        // 缩略图仍是指向原图的链接：普通左键（含按 Enter）在页内预览；按住 Ctrl、Shift、Alt、Cmd 或用中键时交给浏览器，照旧在新标签页打开。
        const img=document.createElement('img');img.className='message-image';img.alt=block.name||'图片';img.loading='lazy';img.src=link.href;link.className='message-image-link';link.dataset.id=id;link.title='查看大图';link.setAttribute('aria-haspopup','dialog');link.append(img);
        const messageId=record.id,at=box.previewLinks.push(link)-1;
        link.addEventListener('click',event=>{if(event.button||event.ctrlKey||event.shiftKey||event.altKey||event.metaKey)return;if(openImagePreview(messageId,at))event.preventDefault();});
      }
      else if(cleanDocument(block)){
        // 文档：显示类型、名字和概要，点开是下载；交给模型的内容被截断时写明只交了多少字。
        const info=cleanDocument(block);link.className='message-file message-document';link.download=block.name||id;link.removeAttribute('target');
        const kind=document.createElement('span');kind.className='message-file-kind';kind.textContent=DOCUMENT_LABELS[info.kind];
        const name=document.createElement('span');name.className='message-file-name';name.textContent=block.name||id;
        const meta=document.createElement('span');meta.className='message-file-meta';meta.textContent=documentSummary(info)+(info.truncated?' · 已截断':'');
        link.append(kind,name,meta);
        link.title=(block.name||id)+'：'+(info.truncated?'文档较长，这条消息只把前 '+formatChars(info.chars)+'交给了模型（原文约 '+formatChars(info.totalChars)+'）。':'全文已交给模型。')+'点击下载原文件。';
        if(info.truncated)link.classList.add('truncated');
      }
      else{link.className='message-file';link.textContent=block.name||id;link.download=block.name||id;link.removeAttribute('target');}
      box.append(link);
    }
    box.hidden=!box.children.length;
  }
  // ---- 页内图片预览 ----
  // 原生 <dialog> 加 showModal：预览期间页面其余部分不可操作；Esc 在全局按键处理里先清状态再关。内容只按 imagePreview 画，图片地址每次按当前令牌拼；
  // 关闭后在 close 事件里把焦点还给打开它的缩略图，那个元素被重绘替换了就按位置或上传 id 找新的。
  const previewDialog=$('#image-preview'),previewBar=$('#image-preview-bar'),previewStage=$('#image-preview-stage'),previewCount=$('#image-preview-count'),previewName=$('#image-preview-name'),previewPrev=$('#image-preview-prev'),previewNext=$('#image-preview-next');
  const previewImage=document.createElement('img');previewImage.className='image-preview-image';previewStage.append(previewImage);
  // 和 renderMessageAttachments 的筛选一致：第 n 张缩略图就是第 n 项，文档和 GLB 不算。
  const imageItems=blocks=>(Array.isArray(blocks)?blocks:[]).filter(block=>block?.type==='attachment'&&String(block.mimeType||'').startsWith('image/')).map(block=>({id:String(block.ref||'').replace(/^upload:/,''),name:String(block.name||'图片')})).filter(item=>validUploadId(item.id));
  function renderImagePreview(){
    const state=imagePreview;if(!state)return;
    const item=state.items[state.index],many=state.items.length>1,src=attachmentUrl(item.id);
    if(previewImage.dataset.src!==src){previewImage.dataset.src=src;previewImage.src=src;}
    previewImage.alt=item.name;previewName.textContent=item.name;previewName.title=item.name;
    previewCount.textContent=many?(state.index+1)+' / '+state.items.length:'';previewCount.hidden=!many;previewPrev.hidden=!many;previewNext.hidden=!many;
    // 她画的画（聊天里的、相册里的、送你的、回忆里的）：多一个“下载”，存成“祢豆子的画-日子.扩展名”。
    const download=$('#image-preview-download'),drawn=['drawing','album','gift','moment'].includes(state.source);download.hidden=!drawn;
    if(drawn){download.href=src;download.download='祢豆子的画-'+(item.date||isoDay(pageNow()))+'.'+item.id.split('.').pop();}
  }
  function openPreview(state){
    if(!connection.csrfToken||typeof previewDialog.showModal!=='function'||!state.items[state.index])return false;
    imagePreview=state;previewReturn=null;previewPress=null;renderImagePreview();
    if(!previewDialog.open)previewDialog.showModal();
    publish();return true;
  }
  const isoDay=at=>{const date=new Date(at);return date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');};
  // index 从 0 开始。
  function openImagePreview(messageId,index=0){
    const record=sharedMessages.find(row=>row.id===messageId),items=imageItems(record?.structuredContent),at=Number(index);
    if(!record||!Number.isInteger(at)||!items[at])return false;
    return openPreview({source:'message',messageId:record.id,items,index:at,originIndex:at,originId:items[at].id});
  }
  // 她画的画：只在这条回复里画的几张之间切换（drawnItems 的第 n 项就是工具区里的第 n 张）。
  function openDrawingPreview(messageId,index=0){
    const record=sharedMessages.find(row=>row.id===messageId),items=drawnItems(record),at=Number(index);
    if(!record||!Number.isInteger(at)||!items[at])return false;
    return openPreview({source:'drawing',messageId:record.id,items,index:at,originIndex:at,originId:items[at].id});
  }
  // 待发送小条里的图片只在待发送的图片之间切换。
  function openAttachmentPreview(id){
    const items=attachments.filter(item=>String(item.mimeType).startsWith('image/')).map(item=>({id:item.id,name:item.name})),at=items.findIndex(item=>item.id===id);
    if(at<0)return false;
    return openPreview({source:'pending',messageId:null,items,index:at,originIndex:at,originId:id});
  }
  // 循环切换：最后一张的下一张是第一张，按钮不会因为到头而失效、把焦点弄丢。
  function stepImagePreview(delta){
    const state=imagePreview,step=Math.trunc(Number(delta))||0,count=state?.items.length||0;
    if(!step||count<2)return false;
    state.index=((state.index+step)%count+count)%count;renderImagePreview();publish();return true;
  }
  // 切换、新建和删除对话时 restoreFocus 为 false：原来的缩略图已经不在，焦点交给新的页面。
  function closeImagePreview({restoreFocus=true}={}){
    const state=imagePreview;if(!state)return false;
    imagePreview=null;previewReturn=restoreFocus?state:null;
    if(previewDialog.open)previewDialog.close();
    publish();return true;
  }
  function previewOrigin(state){
    if(state.source==='pending')return Array.from(attachmentStrip.children).find(chip=>chip.dataset.id===state.originId)?.previewButton||field;
    // 小本子“她画的画”里的相册：回到那张小图（小本子还开着时），不然回到小本子的分页按钮。
    if(state.source==='gift')return giftCard.hidden?field:giftCard;
    if(state.source==='moment')return Array.from($('#moments-list').children).map(row=>row.querySelector?.('.moment-image')).find(thumb=>thumb?.dataset.id===state.originId)||$('#notebook-tab-moments');
    if(state.source==='album')return Array.from(drawingsList.children).flatMap(day=>Array.from(day.children[1]?.children||[])).map(card=>card.children[0]).find(thumb=>thumb?.dataset.id===state.originId)||$('#notebook-tab-drawings');
    const nodes=Array.from(messages.children),links=node=>node.querySelector(state.source==='drawing'?'.message-tools':'.message-attachments')?.previewLinks||[];
    const own=nodes.find(node=>node.dataset.messageId===state.messageId);
    return own&&links(own)[state.originIndex]||nodes.reverse().flatMap(links).find(link=>link.dataset.id===state.originId)||messages;
  }
  // closeImagePreview 和浏览器自己关对话框（例如手机的返回手势）都走到这里；关掉后又立刻打开了新的预览时什么都不做。
  previewDialog.addEventListener('close',()=>{
    if(previewDialog.open)return;
    const state=imagePreview||previewReturn;imagePreview=null;previewReturn=null;previewPress=null;
    if(state)previewOrigin(state).focus({preventScroll:true});
    publish();
  });
  $('#image-preview-close').addEventListener('click',()=>closeImagePreview());
  previewPrev.addEventListener('click',()=>stepImagePreview(-1));
  previewNext.addEventListener('click',()=>stepImagePreview(1));
  // 点图片和按钮以外的空白处关闭。按下和松开都要在空白处，从图片上拖出来或选文件名时不会误关。
  const previewBlank=node=>node===previewDialog||node===previewBar||node===previewStage;
  previewDialog.addEventListener('pointerdown',event=>{previewPress=event.target;},{passive:true});
  previewDialog.addEventListener('click',event=>{const pressed=previewPress;previewPress=null;if(imagePreview&&previewBlank(event.target)&&(!pressed||previewBlank(pressed)))closeImagePreview();});
  // ←/→ 切换。听在 window 上：点过图片后焦点可能落在对话框外的 body 上。带修饰键的交给浏览器（Alt+← 是后退）。
  window.addEventListener('keydown',event=>{
    if(!imagePreview||event.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||!['ArrowLeft','ArrowRight'].includes(event.key))return;
    event.preventDefault();stepImagePreview(event.key==='ArrowLeft'?-1:1);
  });
  // 工具面板：每次调用一个折叠区，显示参数、进度、结果、错误和文件；展开状态按调用 id 记住，失败的自动展开。
  // 提醒和待办的四个工具不用面板，只是一行小字：结果的第一行就是给人看的（“设好了提醒：10月4日 星期日（明天） 08:00，带伞，不重复。”）。
  const toolOpenState=new Map();
  const REMINDER_TOOLS=Object.freeze({set_reminder:['⏰','正在设提醒…'],add_todo:['📝','正在记待办…'],list_reminders:['📋','正在看提醒和待办…'],cancel_or_done:['✔','正在取消或完成…']});
  function reminderToolLine(tool){
    const [mark,running]=REMINDER_TOOLS[tool.name];
    if(tool.status==='running')return mark+' '+running;
    if(tool.status==='error')return mark+' 没办成：'+String(tool.error||'出了点问题').split('\n')[0].slice(0,100);
    return mark+' '+(tool.name==='list_reminders'?'看了一眼提醒和待办':String(tool.result||'办好了').split('\n')[0].slice(0,120));
  }
  // 画画（draw_picture）也不用面板：画着的时候一行“🎨 正在画…”，画好了就是那张画（点开是页内大图，和消息里的图片一样），没画成是一行说明。
  const DRAW_TOOL='draw_picture';
  const drawnItems=record=>(Array.isArray(record?.tools)?record.tools:[]).filter(tool=>tool.name===DRAW_TOOL&&tool.status==='done').flatMap(tool=>(Array.isArray(tool.refs)?tool.refs:[]).map(String).filter(ref=>ref.startsWith('upload:')&&validUploadId(ref.slice(7))).map(ref=>({id:ref.slice(7),name:'祢豆子画的画',...(Number(record.createdAt)>0?{date:isoDay(Number(record.createdAt))}:{})})));
  function renderDrawing(box,record,tool){
    const block=document.createElement('div');block.className='tool-drawing';block.dataset.status=tool.status;
    if(tool.status!=='done'){const line=document.createElement('p');line.className='tool-reminder';line.dataset.status=tool.status;line.dataset.tool=tool.name;line.textContent=tool.status==='error'?'🎨 没画成：'+String(tool.error||'出了点问题').split('\n')[0].slice(0,120):'🎨 正在画…';block.append(line);box.append(block);return;}
    for(const ref of Array.isArray(tool.refs)?tool.refs:[]){
      const id=String(ref).replace(/^upload:/,'');if(!String(ref).startsWith('upload:')||!validUploadId(id)||!connection.csrfToken)continue;
      const link=document.createElement('a');link.href=attachmentUrl(id);link.target='_blank';link.rel='noopener';link.className='message-image-link drawing-link';link.dataset.id=id;link.title='查看大图';link.setAttribute('aria-haspopup','dialog');
      const img=document.createElement('img');img.className='message-image drawing-image';img.alt='祢豆子画的画';img.loading='lazy';img.src=link.href;link.append(img);
      const messageId=record.id,at=box.previewLinks.push(link)-1;
      link.addEventListener('click',event=>{if(event.button||event.ctrlKey||event.shiftKey||event.altKey||event.metaKey)return;if(openDrawingPreview(messageId,at))event.preventDefault();});
      block.append(link);
    }
    box.append(block);
  }
  function renderTools(box,record){
    const tools=Array.isArray(record.tools)?record.tools:[];
    const key=JSON.stringify([tools,connection.csrfToken||'']);
    if(box.dataset.key===key)return;box.dataset.key=key;box.replaceChildren();box.previewLinks=[];
    for(const tool of tools){
      if(REMINDER_TOOLS[tool.name]){const line=document.createElement('p');line.className='tool-reminder';line.dataset.status=tool.status;line.dataset.tool=tool.name;line.textContent=reminderToolLine(tool);box.append(line);continue;}
      if(tool.name===DRAW_TOOL){renderDrawing(box,record,tool);continue;}
      const panel=document.createElement('details');panel.className='tool-panel';panel.dataset.id=tool.id;panel.dataset.status=tool.status;
      if(toolOpenState.get(tool.id)??tool.status==='error')panel.open=true;
      panel.addEventListener('toggle',()=>toolOpenState.set(tool.id,panel.open));
      const summary=document.createElement('summary');
      summary.textContent='工具 · '+(tool.label||tool.name)+' · '+({running:'执行中',done:'已完成',error:'失败'}[tool.status]||tool.status);
      const detail=document.createElement('div');detail.className='tool-detail';
      const addRow=(label,node)=>{const row=document.createElement('div');row.className='tool-row';const head=document.createElement('span');head.className='tool-row-label';head.textContent=label;row.append(head,node);detail.append(row);};
      const addText=(label,text,pre)=>{if(!text)return;const node=document.createElement(pre?'pre':'p');node.className='tool-row-body';node.textContent=text;addRow(label,node);};
      addText('参数',tool.args,true);addText('进度',tool.progress,false);addText('结果',tool.result,true);addText('错误',tool.error,false);
      if(Array.isArray(tool.refs)&&tool.refs.length){
        const list=document.createElement('div');list.className='tool-refs';
        for(const ref of tool.refs){
          const text=String(ref);
          if(text.startsWith('upload:')&&validUploadId(text.slice(7))){const link=document.createElement('a');link.className='message-file';link.href=attachmentUrl(text.slice(7));link.target='_blank';link.rel='noopener';link.textContent=text.slice(7);list.append(link);}
          else{const span=document.createElement('span');span.className='tool-ref';span.textContent=text;list.append(span);}
        }
        addRow('文件',list);
      }
      panel.append(summary,detail);box.append(panel);
    }
    box.hidden=!tools.length;
  }

  // ---- 分条回复 ----
  // 闲聊时她的一条回复显示成几个短气泡，像发微信一样。拆不拆由 motion-engine.js 的 replyParts 决定（纯函数：实时生成和打开历史都用它，结果一样）；
  // 认真帮忙的回复（代码、列表、标题、表格、长段落、写在小纸条上的）、开着联网搜索的回复、开场问候，以及设置里关掉“分条回复”（CHAT_SPLIT）时，都还是一整条。
  // 存储不变，还是一条消息：复制、重新生成、编辑和搜索都按整条来，人物跟着说的话做动作也照旧。这个页面看着生成的回复（第一次画它时还在生成）按段出现：
  // 下一段出来之前先显示“正在输入”的小点，模型吐字太快时按段落长短补 0.4 到 1.2 秒的停顿，整条回复合计最多补约 3 秒（replyStep）；
  // 打开历史、刷新以后看到的、已经说完的回复直接显示全部气泡。
  const replyMath=window.NezukoMotion||{},splitAvailable=typeof replyMath.replyParts==='function',LIVE_STATUS=new Set(['streaming','running','pending','cancelling']);
  function replyPartsOf(record){
    if(!splitAvailable||connection.chatSplit===false||record?.role!=='assistant'||record.greeting||record.search?.enabled)return null;
    return replyMath.replyParts(record.content,LIVE_STATUS.has(record.status));
  }
  function renderReply(node,record){
    let body=node.querySelector('.message-body');const parts=replyPartsOf(record),text=String(record.content??'');
    // 在一整条和几个气泡之间换了：换一个新的正文元素，里面的内容从头画。
    if(!!parts!==!!body.split){const fresh=document.createElement('div');fresh.className='message-body';node.insertBefore(fresh,body);body.remove();body=fresh;}
    clearTimeout(node.paceTimer);node.paceTimer=null;
    if(!parts){node.splitView=null;if(window.NezukoSearchUI)window.NezukoSearchUI.render(body,node,record);else if(body.textContent!==text)body.textContent=text;if(node.liveReply||voiceState.follow?.runId===record.runId)voiceFollow(node);return;}
    if(!body.split){body.split={bubbles:[],typing:null};body.classList.add('reply-split');}
    const now=Date.now();node.pace=node.liveReply?replyMath.replyStep(node.pace||replyMath.replyPace(now),parts,now):null;
    const shown=node.pace?node.pace.shown:parts.length,{bubbles}=body.split;
    // 还有没轮到的一段，或者还在生成、刚空了一行（下一段要来了）：最后放着“正在输入”的小点。
    const typing=shown<parts.length||LIVE_STATUS.has(record.status)&&/\n[ \t]*\n\s*$/.test(text);
    while(bubbles.length>shown)bubbles.pop().remove();
    for(let index=0;index<shown;index++){
      let bubble=bubbles[index];
      if(!bubble){bubble=document.createElement('div');bubble.className='reply-bubble';body.insertBefore(bubble,body.split.typing||null);bubbles.push(bubble);}
      const part=parts[index],status=index<parts.length-1?'done':record.status;
      if(bubble.part===part&&bubble.status===status)continue;
      bubble.part=part;bubble.status=status;
      if(window.NezukoMarkdownUI?.render)window.NezukoMarkdownUI.render(bubble,part,null,status);else bubble.textContent=part;
    }
    if(typing&&!body.split.typing){
      const box=document.createElement('div'),dots=document.createElement('span'),words=document.createElement('span');
      box.className='reply-bubble reply-typing';box.setAttribute('role','status');dots.className='typing';dots.setAttribute('aria-hidden','true');dots.append(document.createElement('i'),document.createElement('i'),document.createElement('i'));
      words.className='sr-only';words.textContent='正在输入…';box.append(dots,words);body.append(box);body.split.typing=box;
    }
    if(!typing&&body.split.typing){body.split.typing.remove();body.split.typing=null;}
    node.splitView={parts:parts.length,shown,typing};
    // 下一段要等一会儿：到时候再画一次（这时快照可能已经不来了）。
    if(node.pace&&node.pace.due!==null&&node.pace.due>now)node.paceTimer=setTimeout(()=>{node.paceTimer=null;if(node.record)renderReply(node,node.record);publish();},node.pace.due-now);
    if(node.liveReply||voiceState.follow?.runId===record.runId)voiceFollow(node);
  }
  function renderMessageBody(node,record){
    if(record.role==='assistant'){renderReply(node,record);return;}
    const body=node.querySelector('.message-body');
    if(window.NezukoSearchUI)window.NezukoSearchUI.render(body,node,record);else if(body.textContent!==String(record.content??''))body.textContent=String(record.content??'');
  }
  function appendMessage(role, content, autoScroll=true, saved=null) {
    const shouldFollow = role === 'user' || following;
    const message = document.createElement('article');
    const record=saved?{...saved}:{id:`local_${crypto.randomUUID()}`,role,content,status:role==='user'?'done':'streaming',note:'',runId:null};
    sharedMessages.push(record);message.record=record;message.dataset.messageId=record.id;
    // 第一次画的时候还在生成的回复，是这个页面看着生成的：分条回复时按段出现。
    message.liveReply=role==='assistant'&&LIVE_STATUS.has(record.status);
    message.className = `message ${role}`;
    const label = document.createElement('div');
    label.className = 'message-label';
    // 引导型打断的用户消息带 steer 块：标签显示“你 · 打断引导”，普通用户消息在对话布局里不显示标签。
    const steered = role === 'user' && (record.structuredContent || []).some(block => block?.type === 'steer');
    label.textContent = role === 'user' ? (steered ? '你 · 打断引导' : '你') : record.reminder ? '✿ 祢豆子 · 提醒' : '✿ 祢豆子';
    if (steered) message.classList.add('steered');
    const attachmentsBox = document.createElement('div');
    attachmentsBox.className = 'message-attachments'; attachmentsBox.hidden = true;
    renderMessageAttachments(attachmentsBox, record);
    const toolsBox = document.createElement('div');
    toolsBox.className = 'message-tools'; toolsBox.hidden = true;
    renderTools(toolsBox, record);
    const thinkingBox = document.createElement('div');
    thinkingBox.className = 'message-thinking'; thinkingBox.hidden = true;
    renderThinking(thinkingBox, record);
    const compactionBox = document.createElement('p');
    compactionBox.className = 'message-compaction'; compactionBox.hidden = true;
    renderCompaction(compactionBox, record);
    const body = document.createElement('div');
    body.className = 'message-body';
    body.textContent = content;
    // 这一轮记下、更新或忘掉的长期记忆：回复下面的一行小字，点一下打开记忆页并标出那几条。
    const memoryBox = document.createElement('button');
    memoryBox.type = 'button'; memoryBox.className = 'message-memory'; memoryBox.hidden = true;
    memoryBox.addEventListener('click', () => openMemory((memoryBox.record?.memory?.changes || []).filter(change => change.op !== 'delete').map(change => change.id)));
    renderMemoryNote(memoryBox, record);
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    const copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'message-copy';
    const copyLabel = '复制';
    copy.setAttribute('aria-label', role === 'user' ? '复制我的消息' : '复制这条回复');
    copy.title = role === 'user' ? '复制我的消息' : '复制这条回复（原文，带 Markdown 记号）';
    copy.innerHTML = '<svg aria-hidden="true"><use href="#i-copy"/></svg><span></span>';
    copy.querySelector('span').textContent = copyLabel;
    copy.addEventListener('click', async () => {
      try {
        const rawText = String(message.record?.content ?? '');
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(rawText);
        else {
          const temporary = document.createElement('textarea');
          const previousFocus = document.activeElement;
          temporary.value = rawText; temporary.style.cssText = 'position:fixed;left:-9999px;top:0;';
          document.body.append(temporary); temporary.select();
          const copied = document.execCommand('copy'); temporary.remove(); previousFocus?.focus({ preventScroll:true });
          if (!copied) throw new Error('Copy unavailable');
        }
        copy.querySelector('span').textContent = '已复制';
      } catch { copy.querySelector('span').textContent = '请选中文字复制'; }
      window.setTimeout(() => { if (copy.isConnected) copy.querySelector('span').textContent = copyLabel; }, 1800);
    });
    // 用户消息带“编辑”，回复带“重新生成”；是否显示由 syncTurnActions 按当前状态决定。
    const turn = document.createElement('button');
    turn.type = 'button'; turn.hidden = true;
    turn.className = 'message-copy ' + (role === 'user' ? 'message-edit-start' : 'message-regenerate');
    turn.title = role === 'user' ? '修改这条消息并重新发送' : '重新生成这条回复';
    turn.setAttribute('aria-label', turn.title);
    turn.innerHTML = role === 'user' ? '<svg aria-hidden="true"><use href="#i-edit"/></svg><span>编辑</span>' : '<svg aria-hidden="true"><use href="#i-reset"/></svg><span>重新生成</span>';
    turn.addEventListener('click', () => { if (role === 'user') beginMessageEdit(message.record.id); else regenerate(message.record.id).catch(reportTurnError); });
    const modelLabel = document.createElement('span');
    modelLabel.className = 'message-model'; modelLabel.hidden = true;
    // “记进回忆”：说完、存进了历史的消息才有（见“记进回忆”），由 syncMomentButtons 决定。
    const remember = document.createElement('button');
    remember.type = 'button'; remember.hidden = true; remember.className = 'message-copy message-moment'; remember.setAttribute('aria-expanded', 'false');
    remember.innerHTML = '<svg aria-hidden="true"><use href="#i-book"/></svg><span>记进回忆</span>'; remember.title = '把这一句记进小本子的“我们的回忆”';
    remember.addEventListener('click', () => { void beginMomentFromMessage(message.record?.id); });
    message.momentButton = remember;
    // 她的回复带 🔊：点一下念这一条，再点一下停（见“她的声音”）；声音关着、还在生成时不出现，由 syncVoiceButtons 决定。
    if (role === 'assistant') {
      const speak = document.createElement('button');
      speak.type = 'button'; speak.hidden = true; speak.className = 'message-copy message-speak'; speak.setAttribute('aria-pressed', 'false');
      speak.innerHTML = '<svg aria-hidden="true"><use href="#i-speak"/></svg><span>念给我听</span>'; speak.title = '念给我听（再点一下停）';
      speak.addEventListener('click', () => toggleSpeakMessage(message));
      actions.append(copy, speak, remember, turn, modelLabel); message.speakButton = speak;
    } else actions.append(copy, remember, turn, modelLabel);
    message.turnButton = turn;
    message.append(label, attachmentsBox, thinkingBox, toolsBox, compactionBox, body, memoryBox, actions);
    renderModelLabel(message, record);
    messages.append(message);
    syncLatestReply();
    if (autoScroll && shouldFollow) scrollLatest();
    return message;
  }
  // ---- 消息下面的操作 ----
  // 复制、念给我听、记进回忆、重新生成或编辑和模型名那一行平时收起来，不压在她身上（style.css 的“消息下面的操作”）。能悬停的指针：鼠标移到这条消息上、
  // 或者键盘焦点进到这一行时淡入，位置一直留着；最后一条回复的那一行一直在（淡一些），重新生成好找（latest-reply）。触屏：点一下消息的文字展开这一条
  // （actions-open），再点一下或点别处收起，一次只开一条。点在字上还是空白处由人物那边判断（character.js 发 nezuko:message-words），和点到她的规则是同一套：
  // 点空白处照旧是点到她，点链接、图片、代码不展开。“记下了：……”那行小字和出错时她说的那句不在这一行里，一直显示。
  const hoverPointer=window.matchMedia?.('(hover: hover) and (pointer: fine)')||{matches:false};
  let actionsOpen=null;
  function syncLatestReply(){
    let latest=null;for(let index=messages.children.length-1;index>=0;index--){const node=messages.children[index];if(node.classList.contains('assistant')){latest=node;break;}}
    for(const node of messages.children)if(node!==latest&&node.classList.contains('latest-reply'))node.classList.remove('latest-reply');
    if(latest&&!latest.classList.contains('latest-reply'))latest.classList.add('latest-reply');
    if(actionsOpen&&!Array.from(messages.children).includes(actionsOpen))actionsOpen=null;
  }
  function setMessageActions(node){
    if(actionsOpen&&actionsOpen!==node)actionsOpen.classList.remove('actions-open');
    actionsOpen=node||null;if(actionsOpen)actionsOpen.classList.add('actions-open');publish();return actionsOpen?.record?.id||null;
  }
  // 点在这条消息的文字上：触屏上展开或收起它的操作；能悬停的指针不管（选字照旧）。id 是给页面控制器测试用的（它没有真的指针）。
  function toggleMessageActions(target){
    const node=typeof target==='string'?Array.from(messages.children).find(item=>item.record?.id===target):target;
    if(!node||!Array.from(messages.children).includes(node)||node.classList.contains('editing'))return null;
    return setMessageActions(actionsOpen===node?null:node);
  }
  window.addEventListener('nezuko:message-words',event=>{if(!hoverPointer.matches)toggleMessageActions(event.detail?.message);});
  // 点在别处（不在展开的那条消息里）就收起。等这一下点完（click）再收：按下时就收起的话，那一行一消失下面的消息往上一跳，松手时手指下已经不是原来那条了。
  // 人物那边的 nezuko:message-words 在 window 上，比这里晚：点另一条消息的字时，先收起这条，再展开那条。
  document.addEventListener('click',event=>{if(actionsOpen&&!(typeof actionsOpen.contains==='function'&&actionsOpen.contains(event.target)))setMessageActions(null);});
  const actionsSnapshot=()=>({touch:!hoverPointer.matches,open:actionsOpen?.record?.id||null,latest:Array.from(messages.children).find(node=>node.classList.contains('latest-reply'))?.record?.id||null});

  const connectionDialog = $('#connection-settings');
  const statusButton = $('#api-status');
  const isLocalPage = ['http:','https:'].includes(location.protocol);
  function statusText(text, state='') { connectionText=text;connectionState=state;statusButton.textContent=text; statusButton.dataset.state=state;syncStatusQuiet();publish(); }
  // “聊天里显示模型名和上下文用量”关着时，配置就绪和正在回复只是一个很淡的小点（文字留给读屏和鼠标停在上面时的提示）；没配好、连不上、出错时照旧写字。
  function syncStatusQuiet(){
    const quiet=connection.chatDetails!==true&&['ready','streaming'].includes(connectionState);
    statusButton.classList.toggle('quiet',quiet);
    if(quiet){statusButton.setAttribute('aria-label',connectionText+'（点开设置“模型和服务”）');statusButton.title=connectionText;}else{statusButton.removeAttribute('aria-label');statusButton.removeAttribute('title');}
  }
  // 设置窗口有五页：她（人设、她会做的事、声音、天气和场景）、模型和服务（general：模型、服务商、上下文、更多设置）、记忆、用量、账号（见下面“设置的五页”）。
  // 只有“模型和服务”这一页要点“保存设置”，别的页点了就生效。target 是先显示的分页，也可以是一个地方（SETTINGS_PLACES，比如 provider、diary）：
  // 落到它所在的那一页，滚到眼前、轻轻亮一下。打开时从本地服务读一次当前配置填进表单（服务未连接时只显示连接说明）；窗口已经开着时
  // （比如点了窗口里的“去换服务商”）不再重读，“模型和服务”里没保存的改动不丢。
  function openSettings(target) {
    const place=Object.hasOwn(SETTINGS_PLACES,target)?SETTINGS_PLACES[target]:null,page=place?place[0]:settingsPageOf(target),fresh=!connectionDialog.open;
    memoryNotice('');if(page!=='memory')memoryState.highlight=[];
    setSettingsPage(page);if(fresh)connectionDialog.showModal();
    if((fresh||!settingsState.values)&&isLocalPage&&connection.csrfToken&&!settingsState.saving)void loadSettings().catch(()=>{});
    if(fresh){void loadWeather();void loadVoices();}
    if(place)revealSetting(place[1],{focus:true});
    return memoryState.page;
  }
  // 右上角的“设置”先看“她”这一页；还没连上模型（比如还没填 API Key）时先看“模型和服务”。页面底部的连接状态总是落到“模型和服务”。
  function showSettings() { openSettings(connection.ready?'her':'general'); }
  statusButton.addEventListener('click',()=>openSettings('general'));
  $('#open-settings').addEventListener('click',showSettings);
  $('#close-connection').addEventListener('click',()=>requestCloseSettings());
  // 点对话框外面变暗的空白处关闭，和“互动玩法”一样：点在遮罩上的事件落在 dialog 元素自己身上，按坐标分出框外和框里的边距。
  // 按下和松开都要在框外：在输入框里拖着选字、松开时滑到框外，不会误关。“模型和服务”里有没保存的改动时，先问一句（见“关窗口时的确认条”）。
  let settingsPress=false;
  const outsideSettings=event=>{if(event.target!==connectionDialog)return false;const r=connectionDialog.getBoundingClientRect();return event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom;};
  connectionDialog.addEventListener('pointerdown',event=>{settingsPress=outsideSettings(event);},{passive:true});
  connectionDialog.addEventListener('click',event=>{const pressed=settingsPress;settingsPress=false;if(pressed&&outsideSettings(event))requestCloseSettings();});
  $('#recheck-connection').addEventListener('click',()=>checkConnection());
  connectionDialog.addEventListener('close',()=>statusButton.focus({preventScroll:true}));

  async function checkConnection() {
    if(checking)return checking;
    clearTimeout(pollTimer);
    if(!isLocalPage){
      connection.ready=false;
      statusText('双击“启动祢豆子.cmd”连接模型','offline');
      $('#connection-instructions').textContent='当前通过 HTML 文件打开，尚未连接本地后端。请关闭此页，双击同一文件夹中的“启动祢豆子.cmd”；随后在 config.env 中填写 API_KEY 并保存。';
      $('#connection-result').textContent='当前为文件预览，无法调用模型。';
      applyClock();syncInput();return;
    }
    // 登录页和后台不连聊天这边：没登录时不读任何聊天数据。
    if(authState.view!=='chat')return;
    checking=(async()=>{
      try{
        const result=await fetch('/api/connection',{cache:'no-store',headers:{'X-Nezuko-Token':connection.csrfToken},signal:AbortSignal.timeout(5000)});
        if(authLost(result))return;
        // 令牌对不上（比如在别的窗口重新登录过）：重新拿一次，下一轮再连。
        if(result.status===403){const me=await whoAmI().catch(()=>undefined);if(me===null){sessionLost();return;}if(me)useToken(me.csrfToken);throw new Error('本地服务暂不可用');}
        if(!result.ok)throw new Error('本地服务暂不可用');
        const data=await result.json();
        if(data.app!=='nezuko-pi-local-v1')throw new Error('当前地址不是祢豆子本地服务');
        // 分条回复的开关在别的窗口里换过：当前这段对话按新的方式重画。
        const splitBefore=connection.chatSplit!==false;
        connection={...data,csrfToken:authState.token};if(data.account){authState.account=data.account;renderAccount();}if(!memoryState.loaded)memoryState.enabled=data.memory!==false;
        // “说话”按钮和连上同时出现，不等下面读完历史（不然连上了、工具区却还少一个按钮）。
        renderMic();renderCall();
        if((connection.chatSplit!==false)!==splitBefore&&chatCount&&stateFor().data)showConversation(stateFor().data);
        if(data.historyInitializing)historyInitialized=false;
        availableBackends=(data.backends||availableBackends).filter(backend=>backend.available);renderBackendOptions();
        if(data.history==='sqlite'&&!historyInitialized){
          historyInitialized=true;await refreshHistory();
          const saved=readLocal(activeStorageKey);if(validSessionId(saved)&&!chatCount&&!viewLoading)await openHistory(saved);
        }else if(data.history!=='sqlite')$('#history-empty').textContent='请重启本地服务，以启用历史记录';
        if(!personaLoaded){personaLoaded=true;personaReady=loadPersona();}
        renderGreetingSetting();renderChatSplitSetting();renderRecentSetting();renderLifeSetting();renderWeekSetting();renderQuickSetting();renderChatDetails();renderRemindersSetting();renderDiarySetting();renderGoodnightSetting();renderGoodnight();renderDrawingSetting();renderGiftSetting();void loadGift();renderVoiceSettings();renderMic();applySceneSetting(data.scene!==false);void loadSpecialDay();
        // 提醒：第一次连上时问一次（之前没提示过的提醒会提示“你有 N 条提醒”），之后每 15 秒问一次。
        reminderState.enabled=connection.reminders!==false;if(!reminderState.loaded)void loadReminders();scheduleReminderPoll();void flushFocusRecords();void loadWeather();
        if(!diaryIdleStarted){diaryIdleStarted=true;scheduleDiaryIdle();}
        const message=data.ready?`${data.model} · 配置就绪`:data.error||`待配置 ${data.missing.join('、')}`;
        if(!responding)statusText(message,data.ready?'ready':'setup');
        if(stateFor().data?.busy&&!viewSubscription&&!stateFor().pending)subscribeView(sessionId);
        $('#connection-result').textContent=data.ready?`当前模型 ${data.model} · 接口 ${data.baseUrl}。本地配置已完整，可以发送消息验证连接。`:`${message}。在下面填写并保存即可，也可以直接编辑 config.env。`;
        // 停在一段新的空对话上时：她还不认识你就出第一次见面的卡片，不然请祢豆子先打个招呼（要不要、什么时候要由 requestGreeting 判断）。
        if(!chatCount&&!viewLoading){if(connection.onboarding===true)void loadOnboarding();else void requestGreeting();}
      }catch(error){
        connection.ready=false;
        statusText('本地服务未连接 · 点击查看','offline');
        $('#connection-result').textContent='请双击“启动祢豆子.cmd”启动本地服务，再重新检测。';
        // 连不上本地服务：倒计时按这台浏览器的时钟接着走。
        applyClock();
      }finally{
        checking=null;syncInput();
        if(authState.view==='chat'&&(!connection.ready||connection.historyInitializing))pollTimer=setTimeout(()=>{if(!document.hidden)checkConnection();},3000);
      }
    })();
    return checking;
  }
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!connection.ready)checkConnection();});

  async function consumeEvents(response, onEvent) {
    if(!response.body)throw new Error('浏览器没有收到回复数据流。');
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
    function frames(){
      buffer=buffer.replace(/\r\n/g,'\n');let boundary;
      while((boundary=buffer.indexOf('\n\n'))!==-1){
        const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
        const lines=frame.split('\n');const type=lines.find(line=>line.startsWith('event:'))?.slice(6).trim()||'message';
        const data=lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        if(data)onEvent(type,JSON.parse(data));
      }
    }
    try{
      while(true){const {done,value}=await reader.read();if(done){buffer+=decoder.decode();frames();break;}buffer+=decoder.decode(value,{stream:true});frames();}
    }finally{reader.releaseLock();}
  }

  function selected(id,version){return sessionId===id&&selectionVersion===version;}
  function showConversation(data,follow=following){
    const count=data.messages.filter(row=>row.role==='user').length;
    chatCount=count;
    sessionTitle.textContent=data.conversation.title||'';sessionTitle.title=sessionTitle.textContent;sessionTitle.hidden=!count;
    $('#welcome').hidden=count>0;$('#conversation').hidden=!count;document.body.classList.toggle('in-conversation',count>0);
    renderSavedConversation(data,follow);
  }
  function storeSnapshot(id,data,{epoch,allowOlder=false}={}){
    const state=stateFor(id);
    if(epoch!==undefined&&state.epoch!==epoch)return false;
    if(data.conversation?.id!==state.id)return false;
    if(!Object.hasOwn(searchSettings,state.id)){searchSettings[state.id]=data.messages.findLast?.(row=>row.role==='assistant')?.search?.enabled===true;writeLocal(searchSettingsKey,JSON.stringify(searchSettings));}
    if(!Object.hasOwn(thinkingSettings,state.id)){thinkingSettings[state.id]=data.messages.findLast?.(row=>row.role==='assistant')?.thinking?.enabled===true;writeLocal(thinkingSettingsKey,JSON.stringify(thinkingSettings));}
    const revision=Number(data.revision);
    if(!allowOlder&&Number.isFinite(revision)&&revision<state.revision)return false;
    if(Number.isFinite(revision))state.revision=revision;
    if(data.memoryPending)watchMemory(state.id,data.memoryPending);
    state.data=data;state.runId=data.busy?(data.runId||data.messages.findLast?.(row=>['streaming','running','pending'].includes(row.status))?.runId||state.runId):null;
    if(state.id===sessionId){
      showConversation(data,following);
      // 正在回复时写这一轮的模型（按场合换模型时可能是快速模型），不然写设置里的模型。
      const live=data.busy?data.messages.findLast?.(row=>row.role==='assistant')?.model:'';
      if(connection.ready)statusText((live&&live!=='portable-history'?live:connection.model)+' · '+(data.busy?'正在回复':'配置就绪'),data.busy?'streaming':'ready');
    }
    pruneStates();return true;
  }
  // ---- 等她的第一个字 ----
  // 发出消息以后、第一个字出来以前，人物在“想一想”（nezuko:waiting：抬眼、歪头，状态小字按人设）；等了 SLOW_WAIT 还没有字，再轻轻说一句
  // 中转站有点慢（nezuko:slow）。等着的那条回复下面的小字也跟着说。第一个字到了、这一轮结束、停止、没发出去、换了对话都算等完了。
  const SLOW_WAIT=8000,WAIT_LINES=Object.freeze({human:{think:'嗯……让我想想',slow:'中转站有点慢，我还在想…'},demon:{think:'嗯…（歪头想）',slow:'嗯…中转站…慢。还在想…'}});
  function waitLine(){if(!waiting)return '';const lines=WAIT_LINES[persona]||WAIT_LINES.human;return waiting.slow?lines.slow:lines.think;}
  // 等着的那条回复（还没有字）下面的小字。
  function syncWaitNote(){
    for(const node of Array.from(messages.children)){
      const record=node.record,note=node.querySelector('.response-note');
      if(record?.role!=='assistant'||!['streaming','running','pending'].includes(record.status)||!note||note.classList.contains('response-error'))continue;
      const text=waiting&&record.runId===waiting.runId&&!String(record.content||'')?waitLine():'这段对话正在生成…';
      if(note.textContent!==text)note.textContent=text;note.classList.toggle('response-wait',text!=='这段对话正在生成…');
    }
  }
  function startWaiting(runId){
    if(waiting){clearTimeout(waiting.timer);waiting=null;}
    const entry={runId,slow:false,timer:null};waiting=entry;
    entry.timer=setTimeout(()=>{if(waiting!==entry)return;entry.slow=true;window.dispatchEvent(new Event('nezuko:slow'));syncWaitNote();publish();},SLOW_WAIT);
    window.dispatchEvent(new CustomEvent('nezuko:waiting',{detail:{on:true}}));syncWaitNote();publish();
  }
  function stopWaiting(runId=null){
    if(!waiting||runId&&waiting.runId!==runId)return;
    clearTimeout(waiting.timer);waiting=null;window.dispatchEvent(new CustomEvent('nezuko:waiting',{detail:{on:false}}));syncWaitNote();publish();
  }
  // 这条回复是哪个模型答的（按场合换模型时，闲聊和认真帮忙可能不是同一个）：操作按钮后面一行淡淡的小字。开场问候这类种子消息在 Pi 里记作 portable-history，不算。
  function renderModelLabel(node,record){
    const box=node.querySelector('.message-model');if(!box)return;
    const model=record?.role==='assistant'&&typeof record.model==='string'&&record.model!=='portable-history'?record.model.slice(0,128):'';
    if(box.textContent!==model)box.textContent=model;box.hidden=!model;
    if(model)box.title='这条回复由 '+model+' 回答';else box.removeAttribute('title');
  }
  // ---- 人物跟着她说的话做动作 ----
  // motion-engine.js 的 cuesFrom 从她的话里找出括号动作、“嗯嗯！”、讨摸头这些小动作（代码不算，每条回复同一种一次、最多 4 个），
  // 每找到一个发一次 nezuko:cue，人物那边一次做一个。这里只交给它当前显示的这段对话、这一次运行里新到的文字：
  // 打开或切换过来时已经有的文字、重新连接后补回的快照只记下位置，不触发；后台别的对话没有订阅，也就不会触发。
  // 人物动作关着或系统要求减少动画时不发。开场问候整句到达时也按它的文字来，只是不再点头（问候本来就会点头）。
  const cuesAllowed=()=>motionEnabled&&!reducedMotion.matches&&typeof window.NezukoMotion?.cuesFrom==='function';
  function sendCues(text,voice,skip=()=>false){
    if(!cuesAllowed())return;
    for(const cue of window.NezukoMotion.cuesFrom(text,voice)){if(!skip(cue))window.dispatchEvent(new CustomEvent('nezuko:cue',{detail:{cue:cue.name}}));}
  }
  // received：这个订阅已经收到过快照，这一帧是接着到的新文字。
  function cueReply(state,data,received){
    const runId=data.runId||data.messages.at(-1)?.runId;if(!runId)return;
    const text=data.messages.filter(row=>row.role==='assistant'&&row.runId===runId).map(row=>String(row.content||'')).join('');
    // 这个页面自己发出、从头看着的这次运行，第一帧也是新文字；打开、切换、刷新和重连后的第一帧只是补上已经说过的话。
    const live=received||(state.cueRun!==runId&&state.cueOwnRun===runId);
    if(state.cueRun!==runId){state.cueRun=runId;state.cueSeen=0;state.cueDone=new Set();}
    // 补上的话、人物动作关着时到的话：只记下位置，之后也不补做。
    if(!live||!cuesAllowed())state.cueSeen=Math.max(state.cueSeen,text.length);
    sendCues(text,persona,cue=>{if(cue.at<state.cueSeen||state.cueDone.has(cue.at))return true;state.cueDone.add(cue.at);return false;});
  }
  function detachView(){
    viewRead?.abort();viewRead=null;
    if(viewSubscription){const subscription=viewSubscription;viewSubscription=null;clearTimeout(subscription.timer);subscription.controller.abort();}
    responding=false;remoteBusy=false;
  }
  // own：这个页面刚发出这次运行、马上开始看的订阅（startRequest）；重连和切换过来时的订阅不是。
  function subscribeView(id,selection=selectionVersion,{attempt=0,own=false}={}){
    if(!selected(id,selection)||!connection.csrfToken)return;
    if(viewSubscription?.id===id&&viewSubscription.selection===selection)return;
    if(viewSubscription){clearTimeout(viewSubscription.timer);viewSubscription.controller.abort();}
    const controller=new AbortController(),state=stateFor(id),epoch=state.epoch;
    state.cueOwnRun=own?state.runId:null;
    const subscription={id,selection,controller,timer:null};viewSubscription=subscription;
    let terminal=false,received=false;
    void (async()=>{
      try{
        const response=await fetch('/api/sessions/'+encodeURIComponent(id)+'/events',{cache:'no-store',headers:{'X-Nezuko-Token':connection.csrfToken},signal:controller.signal});
        if(authLost(response))return;
        if(!response.ok){const issue=await response.json().catch(()=>({}));const error=new Error(issue.error||'订阅连接暂不可用');error.status=response.status;throw error;}
        await consumeEvents(response,(type,data)=>{
          if(viewSubscription!==subscription||!selected(id,selection)||state.epoch!==epoch)return;
          if(data.sessionId&&data.sessionId!==id)return;
          if(type==='snapshot'){
            const previousText=state.data?.messages.filter(row=>row.role==='assistant').map(row=>row.content).join('')||'';
            // The first frame is authoritative even after the Node service restarts.
            if(storeSnapshot(id,data,{epoch,allowOlder:!received})){viewLoading=false;syncInput();const text=data.messages.filter(row=>row.role==='assistant').map(row=>row.content).join(''),runId=data.runId||data.messages.at(-1)?.runId;if(text&&text!==previousText&&runId&&state.replyNotifiedRun!==runId){state.replyNotifiedRun=runId;window.dispatchEvent(new Event('nezuko:reply'));}cueReply(state,data,received);
              // 这一轮的回复有字了，或者这段对话已经不在回复：不用再等。
              if(!data.busy||runId&&data.messages.some(row=>row.role==='assistant'&&row.runId===runId&&String(row.content||'')))stopWaiting(data.busy?runId:null);}
            received=true;
          }
          if(type==='done'||type==='error'){
            if(data.runId&&state.runId&&data.runId!==state.runId)return;
            terminal=true;stopWaiting();
            // 回复出错：技术说明收在回复下面的“详细信息”里，状态栏只说一句（出错时用她的口吻）。
            if(type==='error'&&data.message)statusText('这条回复没有成功，原因在回复下面的“详细信息”里','error');
          }
        });
      }catch(error){
        if(controller.signal.aborted||viewSubscription!==subscription||!selected(id,selection))return;
        if(error.status===403)await checkConnection();
        if(selected(id,selection))statusText('查看连接已断开，后台继续执行 · 正在重连','offline');
      }finally{
        if(viewSubscription!==subscription)return;
        viewSubscription=null;
        if(controller.signal.aborted||!selected(id,selection)||state.epoch!==epoch)return;
        // 这一轮可能刚设了提醒、记了待办：小本子开着时跟着变。
        if(terminal||received&&!state.data?.busy){void refreshHistory();if(notebookDialog.open)void loadReminders();return;}
        if(attempt<5){
          const wait=Math.min(4000,400*2**attempt);
          // Only this display retry is retained; it never sends another model request.
          const retry={id,selection,controller,timer:null};viewSubscription=retry;
          retry.timer=setTimeout(()=>{if(viewSubscription!==retry)return;viewSubscription=null;subscribeView(id,selection,{attempt:attempt+1});},wait);
        }else{statusText('查看连接暂不可用，点击连接状态重新连接；后台任务仍保留','offline');}
      }
    })();
  }
  async function startRequest(state,pending){
    try{
      const response=await fetch('/api/runs',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify({sessionId:state.id,requestId:pending.requestId,backendId:pending.backendId,message:pending.input,searchEnabled:pending.searchEnabled,thinking:pending.thinking===true,attachments:(pending.attachments||[]).map(item=>({id:item.id,name:item.name,...(item.modelId?{modelId:item.modelId}:{})})),...(pending.steer?{steer:pending.steer}:{}),...(pending.call?{call:true}:{}),...(pending.replace?{replace:pending.replace}:{}),...(state.openingGreeting&&!pending.replace?{greeting:state.openingGreeting}:{})})});
      if(authLost(response))throw lostError();
      const data=await response.json();if(!response.ok){const error=new Error(data.error||('请求失败（'+response.status+'）'));error.status=response.status;throw error;}
      // 本地服务已经接收：开场问候（如果带了）随这条消息写进了历史，之后不用再带。
      state.openingGreeting=null;
      const previousId=state.id,id=data.sessionId||previousId;
      if(id!==previousId){
        aliases.set(previousId,id);conversations.delete(previousId);state.id=id;conversations.set(id,state);
        if(typeof drafts[previousId]==='string')drafts[id]=drafts[previousId];delete drafts[previousId];writeLocal(draftKey,JSON.stringify(drafts));
        if(attachmentsBySession[previousId])attachmentsBySession[id]=attachmentsBySession[previousId];delete attachmentsBySession[previousId];writeLocal(attachmentsKey,JSON.stringify(attachmentsBySession));
        if(Object.hasOwn(searchSettings,previousId))searchSettings[id]=searchSettings[previousId];delete searchSettings[previousId];writeLocal(searchSettingsKey,JSON.stringify(searchSettings));
        if(Object.hasOwn(thinkingSettings,previousId))thinkingSettings[id]=thinkingSettings[previousId];delete thinkingSettings[previousId];writeLocal(thinkingSettingsKey,JSON.stringify(thinkingSettings));
        if(sessionId===previousId){sessionId=id;writeLocal(activeStorageKey,id);}
      }
      state.runId=data.runId||pending.requestId;state.pending=null;
      state.data.conversation.id=id;state.data.conversation.backendId=data.backendId||pending.backendId;
      const local=state.data.messages.filter(row=>row.runId===pending.requestId);
      for(const row of local){row.id=row.role==='user'?data.userMessageId||row.id:data.assistantMessageId||row.id;row.runId=state.runId;row.turnId=state.runId;}
      // Keep the run busy until an authoritative snapshot supplies the terminal state.
      // 状态栏写这一轮实际交给的模型（按场合换模型时，闲聊用的是快速模型）。
      if(sessionId===id){writeLocal(activeStorageKey,id);writeLocal('nezuko-home-session',null);showConversation(state.data);syncInput();subscribeView(id,selectionVersion,{own:true});if(connection.ready)statusText((data.model||connection.model)+' · 正在回复','streaming');}
      if(state.cancelWhenAdmitted){state.cancelWhenAdmitted=false;void stopRun(state.id,state.runId);}
      void refreshHistory();return data;
    }catch(error){
      state.pending=null;state.cancelWhenAdmitted=false;stopWaiting(pending.requestId);
      const assistant=state.data.messages.find(row=>row.runId===pending.requestId&&row.role==='assistant');
      if(assistant){assistant.status='error';assistant.note=error.message||'执行接收状态未知，请重试以确认。';assistant.retryRequestId=error.status?null:pending.requestId;}
      state.data.busy=false;state.runId=null;
      if(sessionId===state.id){showConversation(state.data);syncInput();statusText(error.message||'连接失败，请重新检测','error');}
      if(error.status===403)void checkConnection();
      // 替换一轮没有被接收：页面上已经先行截断的对话要按服务端的真实内容恢复。
      if(pending.replace){const reason=error.message||'没有发出去，请稍后重试。';state.epoch++;state.revision=-1;if(sessionId===state.id)void openHistory(state.id,true).then(()=>{if(sessionId===state.id)statusText(reason,'error');});else state.data=null;}
      void refreshHistory();return null;
    }
  }
  // 等当前运行真正停下（快照里 busy 变 false）再继续；停不下来就放弃这次发送。
  function waitIdle(timeoutMs=15000){
    return new Promise(resolve=>{
      const idle=()=>!responding&&!remoteBusy&&!stateFor().pending;
      if(idle())return resolve(true);
      let timer=null;
      const check=()=>{if(idle()){subscribers.delete(check);clearTimeout(timer);resolve(true);}};
      subscribers.add(check);
      timer=setTimeout(()=>{subscribers.delete(check);resolve(idle());},timeoutMs);
    });
  }
  // say：打电话时认出来的一句话，直接当这一条发出去（输入框里的草稿和附件不动），带着 call。
  async function submitCurrent(event,existingRequestId=null,{say=null}={}){
    event?.preventDefault();
    // 发新消息：她正在念的马上停；这一下点击也顺便叫醒声音，等会儿她的回复才能自动念出来。
    voiceStop('send');voicePrime();
    let steerRunId=null;
    if(responding||remoteBusy){
      // 生成中：没有新内容就只是停止；有新内容就打断当前回复，并把它作为引导交给模型接着做。
      const stopOnly=say===null&&!field.value.trim()&&!attachments.length,interrupted=stateFor().runId;
      const stopped=await stopCurrent();
      if(stopOnly||stopped===false)return;
      statusText('已打断上一条回复，正在发送引导','streaming');
      if(!(await waitIdle())){statusText('上一条回复尚未停止，请稍后再发','error');return;}
      steerRunId=interrupted||null;
    }
    if(viewLoading)return;
    const input=(say??field.value).trim();
    // 只有附件、没有文字也能发；重试沿用那条消息内容块里的附件，不看小条。
    const sendAttachments=say!==null?[]:existingRequestId?attachmentsFromBlocks(stateFor().data?.messages.find(row=>row.runId===existingRequestId&&row.role==='user')?.structuredContent):attachments.map(item=>({...item}));
    if(!input&&!sendAttachments.length)return;
    if(uploading>0){statusText('附件仍在上传，请稍候','');return;}
    const text=input||'请查看附件。';
    if(!executionAllowed){openSettings('general');return;}
    if(!connection.ready){openSettings('general');await checkConnection();return;}
    const state=stateFor();if(state.pending||state.data?.busy)return;
    // 新对话的第一条消息：已经显示的开场问候随这条消息发出去，留在对话开头；还在生成的就不要了。
    if(!existingRequestId&&!state.data){const opening=claimGreeting();if(opening)state.openingGreeting=opening;}
    // A new user turn explicitly opts back into following the latest reply.
    setFollowing(true);
    const requestId=existingRequestId||('r_'+crypto.randomUUID());
    const runSearchEnabled=existingRequestId?state.data?.messages.find(row=>row.runId===existingRequestId&&row.role==='assistant')?.search?.enabled===true:searchEnabled();
    // 重发同一请求时沿用当时的深度思考设置，否则用这段对话当前的开关。
    const runThinking=existingRequestId?state.data?.messages.find(row=>row.runId===existingRequestId&&row.role==='assistant')?.thinking?.enabled===true:thinkingEnabled();
    state.epoch++;state.revision=-1;detachView();
    const previous=state.data?.messages||sharedMessages;
    const newMessages=existingRequestId?previous.filter(row=>row.runId!==existingRequestId):previous;
    const title=state.data?.conversation.title||text.replace(/\s+/g,' ');
    const attachmentBlocks=sendAttachments.map(attachmentBlock);
    state.data={conversation:{id:sessionId,title,backendId:activeBackendId},busy:true,execution:{available:true},context:state.data?.context||null,messages:[...newMessages,{id:'local_user_'+requestId,role:'user',content:text,structuredContent:[{type:'text',text},...(steerRunId?[{type:'steer',runId:steerRunId}]:[]),...attachmentBlocks],status:'done',runId:requestId,turnId:requestId},{id:'local_assistant_'+requestId,role:'assistant',content:'',status:'streaming',note:'',runId:requestId,turnId:requestId,retryInput:text}]};
    if(runSearchEnabled)state.data.messages.at(-1).search={enabled:true,status:'enabled',occurred:false,requests:0,sources:[],citations:[],calls:[]};
    if(runThinking)state.data.messages.at(-1).thinking={enabled:true,text:'',live:true};
    state.runId=requestId;state.pending={requestId,input:text,backendId:activeBackendId,searchEnabled:runSearchEnabled,thinking:runThinking,attachments:sendAttachments,steer:steerRunId?{runId:steerRunId}:null,...(say!==null?{call:true}:{})};
    if(say===null){field.value='';if(!existingRequestId)attachments=[];persistDraft();}writeLocal(activeStorageKey,sessionId);writeLocal('nezuko-home-session',null);
    showConversation(state.data);syncInput();window.scrollTo({top:0,behavior:'instant'});updateViewport();window.dispatchEvent(new Event('nezuko:send'));
    statusText(connection.model+' · 正在回复','streaming');startWaiting(requestId);
    return startRequest(state,state.pending);
  }
  $('#chat-form').addEventListener('submit',submitCurrent);
  stopButton.addEventListener('click',()=>{voiceStop('stop');void stopCurrent();});
  async function stopCurrent(){
    const state=stateFor();
    if(state.pending){state.cancelWhenAdmitted=true;statusText('正在接收任务，随后停止此轮','streaming');return;}
    return stopRun(sessionId,state.runId);
  }
  async function stopRun(id,runId){
    const state=stateFor(id),selection=selectionVersion,epoch=state.epoch;
    if(!runId||!isLocalPage||!connection.csrfToken)return false;
    try{
      const response=await fetch('/api/cancel',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify({sessionId:id,runId})});
      if(authLost(response))return false;
      const outcome=await response.json();if(!response.ok)throw new Error(outcome.error||'停止状态待确认');
      stopWaiting(runId);
      if(state.epoch!==epoch)return;
      const data=await historyRead('/api/sessions/'+encodeURIComponent(id));
      if(state.runId!==runId&&state.runId!==null)return;
      storeSnapshot(id,data,{epoch});
      if(selected(id,selection)&&data.busy)subscribeView(id,selection);
      void refreshHistory();return true;
    }catch{if(selected(id,selection))statusText('停止状态待确认，请检查连接','error');return false;}
  }
  function resetConversation(){
    voiceStop('switch');hangUp('new');void micCancel({quiet:true});closeImagePreview({restoreFocus:false});dropGreeting();stopWaiting();
    if(historyEdit&&!historyEdit.busy){historyEdit=null;historyEditRow=null;}
    persistDraft();selectionVersion++;detachView();viewLoading=false;
    if(scrollFrame){cancelAnimationFrame(scrollFrame);scrollFrame=0;}
    setFollowing(true);
    sessionId=crypto.randomUUID();attachments=[];window.dispatchEvent(new Event('nezuko:reset'));chatCount=0;
    activeBackendId=availableBackends[0]?.id||'pi';executionAllowed=true;currentBoundary=null;$('#execution-warning').hidden=true;renderBackendOptions();
    writeLocal(activeStorageKey,null);setDrawer(false);renderHistory();
    sessionTitle.hidden=true;sessionTitle.textContent='';sessionTitle.removeAttribute('title');messages.replaceChildren();syncLatestReply();sharedMessages=[];field.value='';
    $('#welcome').hidden=false;$('#conversation').hidden=true;document.body.classList.remove('in-conversation');syncInput();
    field.focus({preventScroll:true});if(connection.ready)statusText(connection.model+' · 配置就绪','ready');
    if(['finish','later'].includes(onboardingState.step))closeOnboarding();
    pruneStates();void refreshHistory();if(connection.onboarding===true||onboardingState.show)void loadOnboarding();else void requestGreeting();void loadSpecialDay();void loadWeather();
  }
  const narrowSidebar=matchMedia('(max-width:980px)');
  document.body.classList.toggle('sidebar-collapsed',readLocal('nezuko-sidebar-collapsed')==='true');
  function updateSidebar(){
    const expanded=narrowSidebar.matches?document.body.classList.contains('history-open'):!document.body.classList.contains('sidebar-collapsed');
    $('#history-toggle').setAttribute('aria-expanded',String(expanded));
    $('#history-toggle').setAttribute('aria-label',expanded?'收起历史列表':'展开历史列表');
    $('#history-sidebar').inert=narrowSidebar.matches&&!expanded;
    $('#history-backdrop').hidden=!narrowSidebar.matches||!expanded;
  }
  function setDrawer(open){document.body.classList.toggle('history-open',narrowSidebar.matches&&open);updateSidebar();}
  function toggleSidebar(){
    if(narrowSidebar.matches)setDrawer(!document.body.classList.contains('history-open'));
    else{document.body.classList.toggle('sidebar-collapsed');writeLocal('nezuko-sidebar-collapsed',String(document.body.classList.contains('sidebar-collapsed')));updateSidebar();}
  }
  $('#history-toggle').addEventListener('click',toggleSidebar);
  $('#sidebar-collapse').addEventListener('click',toggleSidebar);
  $('#history-backdrop').addEventListener('click',()=>setDrawer(false));
  window.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||event.isComposing)return;
    // 图片预览打开时 Esc 只关预览：先清状态再关对话框（不等浏览器异步的 close 事件），也不顺带取消侧栏改名或收起抽屉。
    if(imagePreview){event.preventDefault();closeImagePreview();return;}
    if(historyEdit){cancelHistoryEdit();return;}
    if(searchInput.value&&document.activeElement===searchInput){searchInput.value='';void applySearchInput(true);return;}
    if(document.body.classList.contains('history-open'))setDrawer(false);
  });
  narrowSidebar.addEventListener('change',()=>setDrawer(false));
  updateSidebar();

  // ---- 别让消息挡住她的脸 ----
  // 聊天时让她的脸露在外面。放得下时（窗口宽 1000 以上，聊天栏还有 420px）：聊天栏靠左（最宽 760），她的头站到聊天栏右边（隔 32px）到右边界之间的
  // 正中，月亮跟着她（body.chat-beside）；右边界是窗口右边，右边那列按钮（陪我专注、猜拳、晚安，宽屏时固定在窗口右边）和她的头在同一高度时是按钮
  // 左边 12px，按钮不压她能摸的地方。放不下时（手机、窄窗口，窗口高 560 以上）：消息区从她下巴下面开始、消息贴着下面，手机上她稍微小一点
  // （body.chat-below）。又窄又矮的窗口和欢迎页照旧。量的是她的立绘的框（不算呼吸时的上下动），1024×1536 的画里：头往左到 0.215 宽、往右到 0.252 宽
  // （右边多一点是蝴蝶结），额头在 17、头顶的中间在 93、下巴在 510，和 motion-engine.js 的触摸区域对得上。她的头顶会落在顶栏的按钮底下，点不到：
  // 往下挪到头顶的中间在顶栏下面（站到右边时 24px；消息放在下巴下面时只挪 10px，给聊天多留点地方；--she-drop，用 translate，不动别的位置）。
  // 进出对话、侧栏开关、窗口大小一变，在下一帧画之前重算。
  const CHAT_ROOM=Object.freeze({min:420,max:760,gap:32,left:.215,right:.252,brow:17/1536,crown:93/1536,chin:510/1536,headroom:{beside:24,below:10},side:12,wide:1000,tall:560});
  const shellMain=document.querySelector('main'),characterStage=document.querySelector('.character-stage'),characterBox=$('#character-float'),workspace=document.querySelector('.workspace'),sideActions=$('#side-actions');
  let chatPlace='';
  // 往下挪多少：头顶的中间挪到顶栏下面 headroom。
  function dropFor(place,top,size){const bar=document.querySelector('.topbar')?.getBoundingClientRect?.().bottom||0;return Math.max(0,Math.round(bar+CHAT_ROOM.headroom[place]-(top+size*CHAT_ROOM.crown)));}
  function placeChat(){
    const body=document.body,width=window.innerWidth,height=window.innerHeight;
    let place='';
    if(body.classList.contains('in-conversation')&&typeof shellMain?.getBoundingClientRect==='function'&&characterBox?.offsetWidth>0){
      const room=shellMain.getBoundingClientRect(),size=characterBox.offsetHeight,left=characterBox.offsetWidth*CHAT_ROOM.left,right=characterBox.offsetWidth*CHAT_ROOM.right;
      const top=characterStage.getBoundingClientRect().top+characterBox.offsetTop,drop=dropFor('beside',top,size);
      let limit=width;
      if(typeof getComputedStyle==='function'&&sideActions&&getComputedStyle(sideActions).position==='fixed'){
        const side=sideActions.getBoundingClientRect();
        if(side.height>0&&side.top<top+drop+size*CHAT_ROOM.chin&&side.bottom>top+drop+size*CHAT_ROOM.brow)limit=Math.min(limit,side.left-CHAT_ROOM.side);
      }
      const column=Math.min(CHAT_ROOM.max,Math.floor(limit-right-left-2*CHAT_ROOM.gap-room.left));
      if(width>=CHAT_ROOM.wide&&column>=CHAT_ROOM.min){
        place='beside';
        // 舞台比窗口往左多出一截，left 按舞台算。
        const centre=Math.round((room.left+column+CHAT_ROOM.gap+left+limit-right)/2);
        body.style.setProperty('--chat-col',column+'px');body.style.setProperty('--she-x',centre+'px');body.style.setProperty('--she-drop',drop+'px');
        body.style.setProperty('--she-left',Math.round(centre-characterStage.getBoundingClientRect().left)+'px');
      }else if(height>=CHAT_ROOM.tall)place='below';
    }
    if(place!==chatPlace){chatPlace=place;body.classList.toggle('chat-beside',place==='beside');body.classList.toggle('chat-below',place==='below');}
    if(place!=='below')return;
    // 消息放在下巴下面：她的框要等 chat-below 生效（手机上她变小）以后再量；消息区的上边在挪过以后的下巴下面 8px。
    const top=characterStage.getBoundingClientRect().top+characterBox.offsetTop,size=characterBox.offsetHeight,drop=dropFor('below',top,size);
    body.style.setProperty('--she-drop',drop+'px');
    body.style.setProperty('--chat-top',Math.max(0,Math.round(top+size*CHAT_ROOM.chin+drop+8-workspace.getBoundingClientRect().top))+'px');
  }
  if(typeof MutationObserver==='function')new MutationObserver(placeChat).observe(document.body,{attributes:true,attributeFilter:['class']});
  if(typeof ResizeObserver==='function'&&shellMain)new ResizeObserver(()=>placeChat()).observe(shellMain);
  window.addEventListener('resize',placeChat);
  placeChat();
  // 你动过页面（按下鼠标、点屏幕或按键）以后她挪地方才有半秒的动画：打开页面恢复上次的对话时她直接在旁边，不从中间滑过去。
  function chatGlide(){document.body.classList.add('chat-glide');window.removeEventListener('pointerdown',chatGlide,true);window.removeEventListener('keydown',chatGlide,true);}
  window.addEventListener('pointerdown',chatGlide,true);window.addEventListener('keydown',chatGlide,true);

  function historyDate(timestamp){
    const date=new Date(timestamp),today=new Date();today.setHours(0,0,0,0);
    if(date>=today)return '今天';
    const yesterday=new Date(today);yesterday.setDate(yesterday.getDate()-1);
    if(date>=yesterday)return '昨天';
    return `${date.getFullYear()}年${date.getMonth()+1}月${date.getDate()}日`;
  }
  // 侧栏里的操作（搜索、改名、删除）出错时，提示显示在侧栏内：窄屏下状态栏被抽屉遮住。
  const searchInput=$('#history-search'),searchClear=$('#history-search-clear');
  const ICON_EDIT='<svg aria-hidden="true"><use href="#i-edit"/></svg>',ICON_TRASH='<svg aria-hidden="true"><use href="#i-trash"/></svg>';
  function sidebarNotice(text=''){historyNotice=String(text||'');const node=$('#history-notice');node.textContent=historyNotice;node.hidden=!historyNotice;publish();}
  const foldAscii=value=>String(value).replace(/[A-Z]/g,letter=>letter.toLowerCase());
  const titleProblem=title=>!title?'标题不能为空。':Array.from(title).length>80?'标题最多 80 个字。':/[\x00-\x1f\x7f\u2028\u2029]/.test(title)?'标题不能包含换行。':'';
  const listedItems=()=>searchQuery?(searchResults||[]):historyItems;
  const findItem=id=>listedItems().find(item=>item.id===id)||historyItems.find(item=>item.id===id)||null;
  // signal：页面不再等的时候中止（比如说晚安时你先退出了）。
  async function historyWrite(route,body,retry=true,signal){
    let response;
    try{response=await fetch(route,{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify(body),signal});}
    catch(error){if(signal?.aborted)throw error;throw new Error('无法连接本地服务，请确认它仍在运行。');}
    if(authLost(response))throw lostError();
    // 令牌对不上：重新拿一次这个会话的令牌，再试一次。
    if(response.status===403&&retry){
      const me=await whoAmI().catch(()=>undefined);
      if(me===null){sessionLost();throw lostError();}
      if(me){useToken(me.csrfToken);return historyWrite(route,body,false,signal);}
    }
    const data=await response.json().catch(()=>({}));
    if(!response.ok){const error=new Error(data.error||('操作没有完成（'+response.status+'）'));error.status=response.status;error.code=data.code;throw error;}
    return data;
  }
  // 命中的那一段用 mark 包起来；只用 createElement 和文本节点。
  function markHit(node,text,enabled){
    text=String(text||'');const at=enabled&&searchQuery?foldAscii(text).indexOf(foldAscii(searchQuery)):-1;
    if(at<0){node.textContent=text;return;}
    const mark=document.createElement('mark');mark.className='history-hit';mark.textContent=text.slice(at,at+searchQuery.length);
    node.replaceChildren(text.slice(0,at),mark,text.slice(at+searchQuery.length));
  }
  function historyRow(item){
    const row=document.createElement('div');row.className='history-row';row.dataset.sessionId=item.id;
    const current=item.id===sessionId&&chatCount>0;if(current)row.dataset.current='true';
    const button=document.createElement('button');button.type='button';button.className='history-entry';button.dataset.sessionId=item.id;
    button.setAttribute('aria-label',`打开历史：${item.title}`);button.title=item.title;
    if(current)button.setAttribute('aria-current','page');
    const title=document.createElement('span');title.className='history-entry-title';markHit(title,item.title,item.match==='title'||item.match==='both');
    const preview=document.createElement('span');preview.className='history-entry-preview';
    if(item.snippet){preview.classList.add('history-snippet');markHit(preview,({user:'你：',assistant:'祢豆子：'}[item.snippetRole]||'')+item.snippet,true);}else preview.textContent=historyPreview(item);
    button.append(title,preview);button.addEventListener('click',()=>openHistory(item.id));
    const actions=document.createElement('div');actions.className='history-actions';
    const rename=document.createElement('button');rename.type='button';rename.className='history-action history-rename';rename.innerHTML=ICON_EDIT;rename.title='修改标题';rename.setAttribute('aria-label',`修改标题：${item.title}`);
    rename.addEventListener('click',()=>beginHistoryEdit(item.id,'rename'));
    const remove=document.createElement('button');remove.type='button';remove.className='history-action history-delete';remove.innerHTML=ICON_TRASH;remove.title='删除对话';remove.setAttribute('aria-label',`删除对话：${item.title}`);
    remove.addEventListener('click',()=>beginHistoryEdit(item.id,'confirm'));
    actions.append(rename,remove);row.append(button,actions);return row;
  }
  // 正在改名或等待确认删除的那一行。节点建好后一直复用，直到这次编辑结束。
  function historyEditNode(item){
    const edit=historyEdit,row=document.createElement('div');row.className='history-row editing';row.dataset.sessionId=item.id;row.dataset.mode=edit.mode;
    const make=(label,className,action)=>{const button=document.createElement('button');button.type='button';button.className='history-text-button '+className;button.textContent=label;button.addEventListener('click',action);return button;};
    const buttons=document.createElement('div');buttons.className='history-edit-buttons';let input=null,cancel,confirm;
    if(edit.mode==='rename'){
      input=document.createElement('input');input.type='text';input.className='history-rename-input';input.maxLength=80;input.value=edit.value;input.autocomplete='off';input.spellcheck=false;input.setAttribute('aria-label','新的标题');
      input.addEventListener('input',()=>{edit.value=input.value;if(edit.error){edit.error='';syncHistoryEdit();}});
      input.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();void commitHistoryRename();}});
      cancel=make('取消','history-rename-cancel',cancelHistoryEdit);confirm=make('保存','primary history-rename-save',()=>{void commitHistoryRename();});
      row.append(input);
    }else{
      const text=document.createElement('p');text.className='history-confirm-text';text.textContent=`删除「${item.title}」？删除后无法恢复。`;
      cancel=make('取消','history-confirm-cancel',cancelHistoryEdit);confirm=make('删除','danger history-confirm-delete',()=>{void commitHistoryDelete();});
      row.append(text);
    }
    const error=document.createElement('p');error.className='history-row-error';error.setAttribute('role','alert');error.hidden=true;
    // 删除确认：红色按钮放在左边，不落在刚才点过的垃圾桶位置上，并且要等一小会儿才能点，防止双击误删。
    if(edit.mode==='confirm')buttons.append(confirm,cancel);else buttons.append(cancel,confirm);row.append(buttons,error);row.parts={input,cancel,confirm,error};
    historyEditRow=row;syncHistoryEdit();return row;
  }
  function syncHistoryEdit(){
    const edit=historyEdit,parts=historyEditRow?.parts;if(!edit||!parts)return;
    if(parts.input)parts.input.disabled=edit.busy;
    parts.cancel.disabled=edit.busy;parts.confirm.disabled=edit.busy||edit.mode==='confirm'&&!edit.armed;
    parts.confirm.textContent=edit.mode==='rename'?(edit.busy?'保存中…':'保存'):(edit.busy?'删除中…':'删除');
    parts.error.textContent=edit.error||'';parts.error.hidden=!edit.error;if(edit.error)historyEditRow.scrollIntoView?.({block:'nearest'});publish();
  }
  function beginHistoryEdit(id,mode){
    if(historyEdit?.busy)return;
    const item=findItem(id);if(!item)return;
    const edit={id,mode,value:item.title||'',busy:false,error:'',armed:mode!=='confirm',item:{...item}};
    sidebarNotice('');historyEdit=edit;historyEditRow=null;renderHistory();
    if(mode==='confirm')setTimeout(()=>{if(historyEdit===edit){edit.armed=true;syncHistoryEdit();}},450);
    historyEditRow?.scrollIntoView?.({block:'nearest'});
    const parts=historyEditRow?.parts;
    if(mode==='rename'){parts?.input.focus({preventScroll:true});parts?.input.select?.();}else parts?.cancel.focus({preventScroll:true});
  }
  function cancelHistoryEdit(){if(!historyEdit||historyEdit.busy)return;historyEdit=null;historyEditRow=null;renderHistory();}
  async function commitHistoryRename(){
    const edit=historyEdit;if(!edit||edit.mode!=='rename'||edit.busy)return;
    const title=String(edit.value||'').trim(),issue=titleProblem(title);
    if(issue){edit.error=issue;syncHistoryEdit();return;}
    if(title===findItem(edit.id)?.title){historyEdit=null;historyEditRow=null;renderHistory();return;}
    edit.busy=true;edit.error='';syncHistoryEdit();
    try{await renameConversation(edit.id,title);if(historyEdit===edit){historyEdit=null;historyEditRow=null;renderHistory();}}
    catch(error){if(historyEdit===edit){edit.busy=false;edit.error=error.message||'标题没有改成，请稍后重试。';syncHistoryEdit();historyEditRow?.parts.input?.focus({preventScroll:true});}}
  }
  async function commitHistoryDelete(){
    const edit=historyEdit;if(!edit||edit.mode!=='confirm'||edit.busy||!edit.armed)return;
    edit.busy=true;edit.error='';syncHistoryEdit();
    try{await deleteConversation(edit.id);if(historyEdit===edit){historyEdit=null;historyEditRow=null;renderHistory();}}
    catch(error){if(historyEdit===edit){edit.busy=false;edit.error=error.message||'没有删除成功，请稍后重试。';syncHistoryEdit();}}
  }
  function renderHistory(){
    const list=$('#history-list'),items=listedItems();
    if(historyEdit&&!historyEdit.busy&&!items.some(item=>item.id===historyEdit.id)){historyEdit=null;historyEditRow=null;}
    const nodes=[];let group='';
    for(const item of items){
      const date=historyDate(item.updatedAt);
      if(date!==group){const heading=document.createElement('p');heading.className='history-date';heading.textContent=date;nodes.push(heading);group=date;}
      nodes.push(historyEdit?.id===item.id?(historyEditRow||historyEditNode(item)):historyRow(item));
    }
    if(searchQuery&&searchTruncated&&items.length){const more=document.createElement('p');more.className='history-date history-truncated';more.textContent='只显示最近更新的 50 段匹配对话，可以换更具体的词。';nodes.push(more);}
    // 正在编辑的那一行不离开文档：只替换它前后的节点，焦点、光标和输入法组合都保留。
    const keep=historyEditRow&&nodes.includes(historyEditRow)&&Array.from(list.children).includes(historyEditRow)?historyEditRow:null;
    if(keep){
      for(const child of Array.from(list.children))if(child!==keep)child.remove();
      const index=nodes.indexOf(keep);
      for(const node of nodes.slice(0,index))list.insertBefore(node,keep);
      for(const node of nodes.slice(index+1))list.append(node);
    }else list.replaceChildren(...nodes);
    $('#history-heading').textContent=searchQuery?'搜索结果':'最近对话';
    $('#history-empty').hidden=items.length>0;
    if(!items.length)$('#history-empty').textContent=searchQuery?(searchLoading?'正在搜索…':`没有找到包含「${searchQuery}」的对话`):connection.csrfToken?'还没有对话，开始聊点什么吧':'连接本地服务后查看历史';
    $('#history-more').hidden=!historyCursor||!!searchQuery;
    publish();
  }
  async function renameConversation(id,title){
    id=aliases.get(id)||id;title=String(title??'').trim();
    if(!validSessionId(id))throw new Error('会话标识无效。');
    const issue=titleProblem(title);if(issue)throw new Error(issue);
    if(!isLocalPage||!connection.csrfToken)throw new Error('请先连接本地服务，再修改标题。');
    const data=await historyWrite('/api/sessions/rename',{sessionId:id,title}),saved=data.session||{id,title};
    for(const list of [historyItems,searchResults||[]])for(const item of list)if(item.id===saved.id)item.title=saved.title;
    const state=conversations.get(saved.id);if(state?.data?.conversation)state.data.conversation.title=saved.title;
    if(saved.id===sessionId&&chatCount){sessionTitle.textContent=saved.title;sessionTitle.title=saved.title;}
    ++historyRequest;renderHistory();void refreshHistory(false,true);if(searchQuery)void runSearch();
    return saved;
  }
  // 删除后清掉这段对话在页面里的全部痕迹：内存状态、别名、草稿、待发附件、联网开关、当前和首页会话记录。
  function forgetConversation(id){
    const ids=new Set([id]);for(const [alias,target] of aliases)if(alias===id||target===id){ids.add(alias);ids.add(target);}
    if(ids.has(sessionId)){field.value='';attachments=[];resetConversation();}
    for(const key of ids){
      for(const row of conversations.get(key)?.data?.messages||[])for(const tool of row.tools||[])toolOpenState.delete(tool.id);
      conversations.delete(key);aliases.delete(key);delete drafts[key];delete attachmentsBySession[key];delete searchSettings[key];delete thinkingSettings[key];
      if(readLocal(activeStorageKey)===key)writeLocal(activeStorageKey,null);
      if(readLocal('nezuko-home-session')===key)writeLocal('nezuko-home-session',null);
    }
    writeLocal(draftKey,JSON.stringify(drafts));writeLocal(attachmentsKey,JSON.stringify(attachmentsBySession));writeLocal(searchSettingsKey,JSON.stringify(searchSettings));writeLocal(thinkingSettingsKey,JSON.stringify(thinkingSettings));
    historyItems=historyItems.filter(item=>!ids.has(item.id));if(searchResults)searchResults=searchResults.filter(item=>!ids.has(item.id));
    if(historyEdit&&ids.has(historyEdit.id)){historyEdit=null;historyEditRow=null;}
    ++historyRequest;renderHistory();void refreshHistory(false,true);
  }
  async function deleteConversation(id){
    id=aliases.get(id)||id;
    if(!validSessionId(id))throw new Error('会话标识无效。');
    if(!isLocalPage||!connection.csrfToken)throw new Error('请先连接本地服务，再删除对话。');
    if(conversations.get(id)?.pending)throw new Error('这段对话正在发送消息，请等它开始回复并停止后再删除。');
    const data=await historyWrite('/api/sessions/delete',{sessionId:id});
    forgetConversation(id);if(data.sessionId&&data.sessionId!==id)forgetConversation(data.sessionId);
    return data;
  }
  async function runSearch(){
    const query=searchQuery,request=++searchRequest;if(!query)return [];
    searchAbort?.abort();searchAbort=null;
    if(!isLocalPage||!connection.csrfToken){searchResults=searchResults||[];searchLoading=false;sidebarNotice('请先连接本地服务，再搜索历史。');renderHistory();return searchResults;}
    const controller=new AbortController();searchAbort=controller;
    searchLoading=true;renderHistory();
    try{
      const data=await historyRead('/api/sessions?q='+encodeURIComponent(query),true,controller.signal);
      if(request!==searchRequest)return searchResults||[];
      searchResults=Array.isArray(data.sessions)?data.sessions:[];searchTruncated=data.truncated===true;sidebarNotice('');
    }catch(error){
      if(request!==searchRequest)return searchResults||[];
      // 带 status 的是服务返回的说明；其余是连接问题，浏览器给的英文原文不直接显示。
      searchResults=searchResults||[];sidebarNotice(error.status?error.message:'搜索没有完成，请确认本地服务仍在运行。');
    }finally{if(request===searchRequest){searchLoading=false;searchAbort=null;renderHistory();}}
    return searchResults;
  }
  // 输入后 300 毫秒才查询；清空输入回到普通列表。immediate 用于回车、清除键和 NezukoApp.searchHistory。
  function applySearchInput(immediate=false){
    const raw=String(searchInput.value||''),query=raw.replace(/\s+/g,' ').trim();
    searchClear.hidden=!raw;clearTimeout(searchTimer);searchTimer=null;
    if(!query){searchQuery='';++searchRequest;searchAbort?.abort();searchAbort=null;searchResults=null;searchLoading=false;searchTruncated=false;sidebarNotice('');renderHistory();return Promise.resolve([]);}
    if(query===searchQuery&&searchResults!==null&&!immediate)return Promise.resolve(searchResults);
    searchQuery=query;
    if(immediate)return runSearch();
    searchLoading=true;renderHistory();
    return new Promise(resolve=>{searchTimer=setTimeout(()=>{searchTimer=null;resolve(runSearch());},300);});
  }
  async function searchHistory(query){
    const text=String(query??'').replace(/\s+/g,' ').trim();
    if(Array.from(text).length>64){sidebarNotice('搜索词最多 64 个字。');throw new Error('搜索词最多 64 个字。');}
    searchInput.value=text;return applySearchInput(true);
  }
  searchInput.addEventListener('input',event=>{if(!event?.isComposing)void applySearchInput();});
  searchInput.addEventListener('compositionend',()=>{void applySearchInput();});
  searchInput.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();void applySearchInput(true);}});
  searchClear.addEventListener('click',()=>{searchInput.value='';void applySearchInput(true);searchInput.focus({preventScroll:true});});
  const sidebarAction=action=>async(...args)=>{sidebarNotice('');try{return await action(...args);}catch(error){sidebarNotice(error?.message||'操作没有完成，请稍后重试。');throw error;}};
  async function historyRead(url,retry=true,signal){
    let response=await fetch(url,{cache:'no-store',headers:{'X-Nezuko-Token':connection.csrfToken},signal});
    if(authLost(response))throw lostError();
    if(response.status===403&&retry){
      const me=await whoAmI().catch(()=>undefined);
      if(me===null){sessionLost();throw lostError();}
      if(me){useToken(me.csrfToken);return historyRead(url,false,signal);}
    }
    const data=await response.json();if(!response.ok){const error=new Error(data.error||'无法读取历史记录');error.status=response.status;throw error;}return data;
  }
  function historyPreview(item){const labels={streaming:'正在回复…',running:'正在回复…',error:'回复失败 · ',failed:'回复失败 · ',interrupted:'服务中断 · ',stopped:'已停止 · ',done:'已完成 · ',truncated:'已完成 · '};const prefix=labels[item.status]||'';return ['streaming','running'].includes(item.status)?prefix:prefix+(item.preview||'').replace(/\s+/g,' ').trim()||'打开继续对话';}
  function scheduleHistoryRefresh(){clearTimeout(historyRefreshTimer);if(document.hidden||!isLocalPage||!connection.csrfToken)return;const busy=historyItems.some(item=>['streaming','running'].includes(item.status))||[...conversations.values()].some(state=>state.pending||state.data?.busy);historyRefreshTimer=setTimeout(()=>refreshHistory(false,true),busy?2000:12000);}
  async function refreshHistory(append=false,background=false){
    if(!isLocalPage||!connection.csrfToken)return;
    const request=++historyRequest;$('#history-more').disabled=true;
    try{
      const suffix=append&&historyCursor?`?cursor=${encodeURIComponent(JSON.stringify(historyCursor))}`:'';
      const data=await historyRead(`/api/sessions${suffix}`);
      if(request!==historyRequest)return;
      // 正在改名或确认删除的那一行如果不在第一页里，普通刷新也要保留已加载的后几页，否则输入到一半的内容会丢。
      const retainOlder=(background||!!historyEdit&&!searchQuery&&!data.sessions.some(item=>item.id===historyEdit.id))&&historyItems.length>data.sessions.length;
      historyItems=append?[...new Map([...historyItems,...data.sessions].map(item=>[item.id,item])).values()]:retainOlder?[...data.sessions,...historyItems.filter(item=>!data.sessions.some(fresh=>fresh.id===item.id))]:data.sessions;
      if(!retainOlder)historyCursor=data.nextCursor;renderHistory();
      for(const item of historyItems){const state=conversations.get(item.id);if(state?.data&&item.id!==sessionId&&!['streaming','running'].includes(item.status)&&!state.pending){state.data.busy=false;state.runId=null;}}pruneStates();
    }catch{
      if(request===historyRequest){$('#history-empty').hidden=false;$('#history-empty').textContent='历史暂时无法读取，请重启本地服务后重试。';statusText('历史暂时无法读取 · 点击检查连接','error');}
    }finally{if(request===historyRequest){$('#history-more').disabled=false;scheduleHistoryRefresh();}}
  }
  function renderSavedConversation(data,follow=true){
    const oldScroll=messages.scrollTop;sharedMessages=[];const inputs=new Map(),existing=new Map(Array.from(messages.children).map(node=>[node.dataset.messageId,node])),present=new Set();
    for(const [position,row] of data.messages.entries()){
      if(row.role==='user')inputs.set(row.turnId||row.runId,row.content);
      const record={...row,retryInput:inputs.get(row.turnId||row.runId)};let message=existing.get(row.id);
      if(message){message.record=record;sharedMessages.push(record);renderModelLabel(message,record);renderMessageAttachments(message.querySelector('.message-attachments'),record);renderTools(message.querySelector('.message-tools'),record);renderCompaction(message.querySelector('.message-compaction'),record);renderThinking(message.querySelector('.message-thinking'),record);renderMemoryNote(message.querySelector('.message-memory'),record);const steered=row.role==='user'&&(record.structuredContent||[]).some(block=>block?.type==='steer');message.classList.toggle('steered',steered);const label=message.querySelector('.message-label'),want=row.role==='user'?(steered?'你 · 打断引导':'你'):row.reminder?'✿ 祢豆子 · 提醒':'✿ 祢豆子';if(label.textContent!==want)label.textContent=want;}
      else message=appendMessage(row.role,row.content,false,record);
      message.classList.toggle('greeting',!!row.greeting);message.classList.toggle('reminder',!!row.reminder);
      // 同一轮里接着的第二条回复（先调了工具、再回答）不再重复名字。
      const previous=data.messages[position-1];message.classList.toggle('continued',row.role==='assistant'&&previous?.role==='assistant'&&!!row.runId&&previous.runId===row.runId);
      present.add(row.id);const index=sharedMessages.length-1;if(messages.children[index]!==message)messages.insertBefore(message,messages.children[index]||null);message.dataset.messageId=row.id;
      message.querySelector('.message-actions').hidden=!row.content;
      renderMessageBody(message,record);
      const noteKey=JSON.stringify([row.note||'',row.status,row.runId,record.retryInput,row.status==='error'?persona:'']);
      if(message.dataset.noteKey!==noteKey){message.querySelector('.response-note')?.remove();message.dataset.noteKey=noteKey;
      if(row.note||['streaming','running','error','stopped','interrupted'].includes(row.status)){
        const failed=row.status==='error',note=document.createElement(failed?'div':'p');note.className=`response-note${failed?' response-error':''}`;
        if(failed){const voice=errorVoice(row.note,persona),line=document.createElement('span');line.className='error-voice';line.textContent=voice.line;note.dataset.kind=voice.kind;note.append(line);errorNotes.add(note);}
        else note.textContent=['streaming','running'].includes(row.status)?'这段对话正在生成…':row.note||({stopped:'已停止生成',interrupted:'服务中断，已保存部分回复。'}[row.status]||'');
        message.append(note);
        if(['error','stopped','interrupted'].includes(row.status)&&inputs.has(row.turnId||row.runId)){
          const retry=document.createElement('button');retry.type='button';retry.className='retry-message';retry.textContent='重试这条消息';
          retry.addEventListener('click',()=>retryMessage(inputs.get(row.turnId||row.runId),row.runId));note.append(' ',retry);
        }
        // 技术细节（原来的说明）收进“详细信息”。
        if(failed){const details=document.createElement('details'),summary=document.createElement('summary'),detail=document.createElement('span');details.className='error-details';summary.textContent='详细信息';detail.className='error-detail';detail.textContent=row.note||'回复失败，请重试。';details.append(summary,detail);note.append(details);}
      }
    }
    }
    for(const [id,node] of existing)if(!present.has(id))node.remove();
    syncLatestReply();syncWaitNote();
    remoteBusy=!!data.busy;responding=!!data.busy;activeBackendId=data.conversation.backendId||'pi';executionAllowed=data.execution?.available!==false;currentBoundary=data.messages.at(-1)?.id||null;
    $('#execution-warning').hidden=executionAllowed;$('#execution-warning').textContent=executionAllowed?'':data.execution?.reason||'此后端暂不可用，仍可阅读历史。';renderBackendOptions();syncInput();
    if(follow)scrollLatest();else messages.scrollTop=oldScroll;
  }
  async function openHistory(id,force=false){
    if(!validSessionId(id))return;
    id=aliases.get(id)||id;
    if(id===sessionId&&chatCount&&!viewLoading&&!force){setDrawer(false);if(stateFor(id).data?.busy&&!stateFor(id).pending)subscribeView(id);return;}
    if(historyEdit&&!historyEdit.busy){historyEdit=null;historyEditRow=null;}
    // 换到另一段对话时关掉图片预览，没回复的开场问候也丢掉；重新读取同一段对话（比如替换一轮失败后恢复）不关。
    if(id!==sessionId){voiceStop('switch');hangUp('switch');void micCancel({quiet:true});closeImagePreview({restoreFocus:false});dropGreeting();stopWaiting();}
    persistDraft();const selection=++selectionVersion;detachView();viewLoading=true;setDrawer(false);
    if(scrollFrame){cancelAnimationFrame(scrollFrame);scrollFrame=0;}
    sessionId=id;const state=stateFor(id),epoch=state.epoch;
    setFollowing(true);scrollIntent=null;pointerScrolling=false;
    field.value=typeof drafts[id]==='string'?drafts[id]:'';attachments=attachmentsBySession[id]?attachmentsBySession[id].map(item=>({...item})):[];writeLocal(activeStorageKey,id);writeLocal('nezuko-home-session',null);
    if(state.data)showConversation(state.data);else{sharedMessages=[];messages.replaceChildren();syncLatestReply();chatCount=0;sessionTitle.textContent='';sessionTitle.hidden=true;$('#welcome').hidden=true;$('#conversation').hidden=false;document.body.classList.add('in-conversation');}
    syncInput();
    try{
      // A request is being admitted in the background. Its acknowledgment will
      // attach this view, without issuing a duplicate start or an early 404 read.
      if(state.pending){viewLoading=false;showConversation(state.data);syncInput();return;}
      const controller=new AbortController();viewRead=controller;
      const data=await historyRead('/api/sessions/'+encodeURIComponent(id),true,controller.signal);
      if(!selected(id,selection)||state.epoch!==epoch)return;
      const canonical=data.conversation.id;
      if(canonical!==id){aliases.set(id,canonical);conversations.delete(id);state.id=canonical;conversations.set(canonical,state);if(typeof drafts[id]==='string')drafts[canonical]=drafts[id];delete drafts[id];if(attachmentsBySession[id])attachmentsBySession[canonical]=attachmentsBySession[id];delete attachmentsBySession[id];writeLocal(attachmentsKey,JSON.stringify(attachmentsBySession));if(Object.hasOwn(searchSettings,id))searchSettings[canonical]=searchSettings[id];delete searchSettings[id];writeLocal(searchSettingsKey,JSON.stringify(searchSettings));if(Object.hasOwn(thinkingSettings,id))thinkingSettings[canonical]=thinkingSettings[id];delete thinkingSettings[id];writeLocal(thinkingSettingsKey,JSON.stringify(thinkingSettings));sessionId=canonical;writeLocal(activeStorageKey,canonical);}
      state.revision=-1;storeSnapshot(canonical,data,{epoch,allowOlder:true});renderHistory();window.dispatchEvent(new Event('nezuko:reset'));
      window.scrollTo({top:0,behavior:'instant'});updateViewport();
      if(data.busy)subscribeView(canonical,selection);
    }catch(error){
      if(!selected(id,selection))return;
      // 只有确认服务端曾经有过这段对话（在列表或搜索结果里，或本地已有服务端给的消息）才清理它的草稿和附件；否则只是一个还没发过消息的新对话。
      if(error.status===404){const known=historyItems.some(item=>item.id===id)||(searchResults||[]).some(item=>item.id===id)||(state.data?.messages||[]).some(row=>!String(row.id).startsWith('local_'));if(known)forgetConversation(id);else if(readLocal(activeStorageKey)===id)writeLocal(activeStorageKey,null);statusText('这段对话已不存在，可能已被删除。','error');return;}
      statusText(error.message||'无法打开这段历史','error');
    }finally{if(selection===selectionVersion){viewRead=null;viewLoading=false;syncInput();}void refreshHistory();}
  }
  $('#history-more').addEventListener('click',()=>refreshHistory(true));
  // ---- 设置 ----
  // “模型和服务”这一页的表单：这些项改完点“保存设置”才保存（collectSettingChanges 只交改过的）。别的页上的开关、选项各自点一下就只保存那一项。
  const SETTING_KEYS=['API_MODEL','API_MODEL_OPTIONS','THINKING_LEVEL','AUTO_SWITCH_MODEL','FAST_MODEL','MEMORY_FAST_MODEL','IMAGE_MODEL','API_BASE_URL','MODEL_CONTEXT_WINDOW','CONTEXT_COMPACTION','MAX_OUTPUT_TOKENS','REQUEST_TIMEOUT_SECONDS','MAX_CONCURRENT_RUNS','SEARCH_CONNECT_TIMEOUT_SECONDS','SEARCH_TIMEOUT_SECONDS','SEARCH_MAX_OUTPUT_TOKENS','DOCUMENT_MAX_CHARS','DOCUMENT_TOTAL_CHARS','IMAGE_HISTORY_TURNS','VOICE_MODEL','VOICE_INPUT_MODEL','CALL_INPUT_MODEL'];
  const settingInput=key=>$('#setting-'+key);
  const settingText=value=>Array.isArray(value)?value.join(', '):String(value??'');
  function settingsNotice(text,state=''){const box=$('#settings-result');box.textContent=text;box.dataset.state=state;publish();}
  // 服务商：选一个就填上它的接口地址（硅基流动、ZeoAPI）；地址改成别的就显示“其他”。服务商本身不存，按接口地址认（和本地服务的 providerOf 一样）。
  const PROVIDER_URLS=Object.freeze({siliconflow:'https://api.siliconflow.cn/v1',zeoapi:'https://www.zeoapi.com/v1'});
  const PROTOCOL_LABELS=Object.freeze({'openai-responses':'OpenAI Responses','openai-completions':'OpenAI Chat Completions'});
  function providerOfUrl(value){const host=(String(value||'').trim().match(/^https?:\/\/([^/:?#]+)/i)||[])[1]?.toLowerCase()||'';return ['api.siliconflow.cn','api.siliconflow.com'].includes(host)?'siliconflow':['www.zeoapi.com','zeoapi.com'].includes(host)?'zeoapi':'custom';}
  function syncProviderSelect(){const select=settingInput('PROVIDER');if(select)select.value=providerOfUrl(settingInput('API_BASE_URL').value);}
  settingInput('PROVIDER')?.addEventListener('change',event=>{const url=PROVIDER_URLS[event.target.value];if(url){settingInput('API_BASE_URL').value=url;settingsNotice('换服务商要同时填它的 API Key；模型会换成那边推荐的，可以保存后再改。');}else settingInput('API_BASE_URL').focus();});
  settingInput('API_BASE_URL').addEventListener('input',syncProviderSelect);
  // 填表单。keep：还没保存的改动（键和填着的值），这些格子不动——点常用模型马上切换时，同一页别的格子里正改着的不会被冲掉。
  function fillSettings(data,{keep=null}={}){
    settingsState.values={...data.settings};settingsState.apiKeySet=data.apiKeySet===true;settingsState.readOnly=data.readOnly||null;settingsState.limits=data.limits||null;settingsState.provider=data.provider||null;
    for(const key of SETTING_KEYS){const input=settingInput(key);if(!input)continue;if(!keep||!Object.hasOwn(keep,key))input.value=settingText(data.settings[key]);const limit=data.limits?.[key];if(limit&&typeof limit.min==='number'){input.min=String(limit.min);input.max=String(limit.max);}}
    syncProviderSelect();
    const keyInput=settingInput('API_KEY');if(!keep?.API_KEY)keyInput.value='';keyInput.placeholder=settingsState.apiKeySet?'已设置（留空表示不修改）':'尚未设置，请填写模型服务给你的密钥';
    if(data.readOnly){$('#setting-PORT').textContent=String(data.readOnly.PORT);$('#setting-API_PROTOCOL').textContent=PROTOCOL_LABELS[data.readOnly.API_PROTOCOL]||String(data.readOnly.API_PROTOCOL);}
    if(data.settings.IMAGES)connection.images=data.settings.IMAGES!=='off';if(data.provider?.id)connection.provider=data.provider.id;renderDrawingSetting();
    void loadModelList().catch(()=>{});
    if(data.settings.PERSONA)applyPersona(data.settings.PERSONA);
    if(data.settings.GREETING){connection.greeting=data.settings.GREETING!=='off';renderGreetingSetting();}
    if(data.settings.CHAT_SPLIT)applyChatSplit(data.settings.CHAT_SPLIT!=='off');
    if(data.settings.RECENT_DAYS){connection.recentDays=data.settings.RECENT_DAYS!=='off';renderRecentSetting();}
    if(data.settings.HER_LIFE){connection.herLife=data.settings.HER_LIFE!=='off';renderLifeSetting();}
    if(data.settings.YOUR_WEEK){connection.yourWeek=data.settings.YOUR_WEEK!=='off';renderWeekSetting();}
    if(data.settings.QUICK_REPLIES){connection.quickReplies=data.settings.QUICK_REPLIES!=='off';renderQuickSetting();}
    if(data.settings.GIFTS){connection.gifts=data.settings.GIFTS!=='off';renderGiftSetting();}
    if(data.settings.CHAT_DETAILS){connection.chatDetails=data.settings.CHAT_DETAILS==='on';renderChatDetails();}
    if(data.settings.REMINDERS){connection.reminders=reminderState.enabled=data.settings.REMINDERS!=='off';renderRemindersSetting();renderReminders();scheduleReminderPoll();}
    if(data.settings.DIARY){connection.diary=data.settings.DIARY!=='off';renderDiarySetting();}
    if(data.settings.GOODNIGHT){connection.goodnight=data.settings.GOODNIGHT!=='off';renderGoodnightSetting();renderGoodnight();}
    if(data.settings.WEATHER){connection.weather=weatherState.enabled=data.settings.WEATHER!=='off';weatherState.city=String(data.settings.WEATHER_CITY||'');renderWeather();}
    if(data.settings.SCENE){connection.scene=data.settings.SCENE!=='off';applySceneSetting(connection.scene);}
    applyVoiceSettings(data);
    renderModelChips();renderSettingsDirty();
  }
  // 常用模型：点一下就保存为当前模型；当前模型的那一枚按下且不可点。
  // 模型名输入框的候选：常用模型在前，后面接模型服务现有的模型（loadModelList），实测能看图的标“能看图”；画画用的模型另有一份候选。
  function renderModelChips(){
    const box=$('#model-chips'),list=$('#model-options-list'),values=settingsState.values;box.replaceChildren();list.replaceChildren();
    const options=values?[...new Set([...(values.API_MODEL_OPTIONS||[]),values.API_MODEL].filter(Boolean))]:[],vision=new Map(modelList.chat.map(item=>[item.id,item.vision]));
    const option=id=>{const node=document.createElement('option');node.value=id;if(vision.get(id))node.label='能看图';return node;};
    for(const model of options){
      const chip=document.createElement('button');chip.type='button';chip.className='model-chip';chip.textContent=model;
      const active=model===values.API_MODEL;chip.setAttribute('aria-pressed',String(active));chip.disabled=settingsState.saving||active;chip.title=active?'当前模型':'切换到 '+model;
      chip.addEventListener('click',()=>{void saveSettings({API_MODEL:model}).catch(()=>{});});
      box.append(chip);list.append(option(model));
    }
    for(const item of modelList.chat)if(!options.includes(item.id))list.append(option(item.id));
    const images=$('#image-model-options');if(images){images.replaceChildren();for(const id of modelList.image){const node=document.createElement('option');node.value=id;images.append(node);}}
    const speech=$('#speech-model-options');if(speech){speech.replaceChildren();for(const id of modelList.speech){const node=document.createElement('option');node.value=id;speech.append(node);}}
    const listen=$('#listen-model-options');if(listen){listen.replaceChildren();for(const id of modelList.listen){const node=document.createElement('option');node.value=id;listen.append(node);}}
    box.hidden=!options.length;$('#save-settings').disabled=settingsState.saving||!values;
  }
  // 模型服务现有的模型：设置读出来以后问一次本地服务（它带着密钥去问模型服务，几分钟内问过的就用记下的），点“刷新模型列表”重新问。
  // 问不到（还没填密钥、网络不通）时说明一句，模型名照样能手填。
  async function loadModelList({refresh=false}={}){
    if(!isLocalPage||!connection.csrfToken||modelList.loading)return modelList;
    modelList.loading=true;renderModelListStatus();
    try{
      const response=await fetch('/api/models'+(refresh?'?refresh=1':''),{cache:'no-store',headers:{'X-Nezuko-Token':connection.csrfToken}});
      if(authLost(response))throw lostError();
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||'模型列表暂时拿不到。');
      modelList.chat=(Array.isArray(data.chat)?data.chat:[]).filter(item=>typeof item?.id==='string').map(item=>({id:item.id,vision:item.vision===true}));
      modelList.image=(Array.isArray(data.image)?data.image:[]).filter(id=>typeof id==='string');
      modelList.speech=(Array.isArray(data.speech)?data.speech:[]).filter(id=>typeof id==='string');
      modelList.listen=(Array.isArray(data.listen)?data.listen:[]).filter(id=>typeof id==='string');
      modelList.error=typeof data.error==='string'?data.error:'';modelList.provider=typeof data.providerName==='string'?data.providerName:'';
    }catch(error){modelList.error=error.message||'模型列表暂时拿不到。';}
    finally{modelList.loading=false;renderModelChips();renderModelListStatus();publish();}
    return modelList;
  }
  function renderModelListStatus(){
    const status=$('#model-list-status');if(!status)return;
    status.textContent=modelList.loading?'正在问模型服务有哪些模型…':modelList.error||(modelList.chat.length?`${modelList.provider||'模型服务'}现有 ${modelList.chat.length} 个对话模型${modelList.image.length?`、${modelList.image.length} 个画画模型`:''}，点开模型名的输入框就能选；标着“能看图”的实测能看图。`:'点开模型名的输入框，可以从模型服务现有的模型里选。');
    status.dataset.state=modelList.error?'error':'';
  }
  $('#model-list-refresh')?.addEventListener('click',()=>{void loadModelList({refresh:true}).catch(()=>{});});
  async function loadSettings(){
    if(!isLocalPage||!connection.csrfToken)throw new Error('本地服务未连接，暂时不能读取设置。');
    settingsState.loading=true;settingsState.error='';publish();
    try{
      const response=await fetch('/api/settings',{cache:'no-store',headers:{'X-Nezuko-Token':connection.csrfToken}});
      if(authLost(response))throw lostError();
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||'设置暂时无法读取。');
      if(!data.settings){settingsState.error=data.error||'config.env 暂时无法读取。';settingsNotice(settingsState.error,'error');return data;}
      fillSettings(data);return data;
    }catch(error){settingsState.error=error.message||'设置暂时无法读取。';settingsNotice(settingsState.error,'error');throw error;}
    finally{settingsState.loading=false;publish();}
  }
  async function saveSettings(changes){
    if(!isLocalPage||!connection.csrfToken)throw new Error('本地服务未连接，暂时不能保存设置。');
    if(settingsState.saving)throw new Error('正在保存上一次的设置，请稍候。');
    // 这次不保存的那些改动（比如点常用模型时，别的格子里正改着的）保存以后还留在格子里。
    const pending=settingsState.values?collectSettingChanges():{},keep=Object.fromEntries(Object.entries(pending).filter(([key])=>!Object.hasOwn(changes,key)));
    settingsState.saving=true;settingsState.error='';renderModelChips();settingsNotice('正在保存…');
    try{
      const response=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify({changes})});
      if(authLost(response))throw lostError();
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||('保存失败（'+response.status+'）'));
      settingsState.saving=false;fillSettings(data,{keep:Object.keys(keep).length?keep:null});
      const onlyModel=Object.keys(changes).length===1&&changes.API_MODEL;
      settingsNotice(onlyModel?'已切换到 '+data.settings.API_MODEL+'，下一条消息生效。':'已保存，下一条消息按新设置执行。','ready');
      void checkConnection();return data;
    }catch(error){settingsState.error=error.message||'保存失败。';settingsNotice(settingsState.error,'error');throw error;}
    finally{settingsState.saving=false;renderModelChips();renderSettingsDirty();publish();}
  }
  // 表单只提交改过的项；API Key 只在填了新值时提交。
  function collectSettingChanges(){
    const values=settingsState.values||{},changes={};
    for(const key of SETTING_KEYS){
      const value=String(settingInput(key).value??'').trim();
      if(key==='API_MODEL_OPTIONS'){const list=value.split(',').map(item=>item.trim()).filter(Boolean);if(list.join(',')!==(values.API_MODEL_OPTIONS||[]).join(','))changes[key]=list;continue;}
      if(value!==settingText(values[key]).trim())changes[key]=value;
    }
    const secret=String(settingInput('API_KEY').value||'').trim();if(secret)changes.API_KEY=secret;
    return changes;
  }
  $('#settings-form').addEventListener('submit',event=>{event.preventDefault();if(!settingsState.values){settingsNotice(settingsState.error||'设置还没有读出来，请先重新检测。','error');return;}const changes=collectSettingChanges();if(!Object.keys(changes).length){settingsNotice('没有改动。');return;}void saveSettings(changes).catch(()=>{});});
  // 还没保存的改动：“模型和服务”表单里和读到的设置不一样的项（API Key 填了也算）。保存条上写着有几项，分页按钮上有一个小点，切到别的页也不丢。
  const settingsDirtyKeys=()=>settingsState.values?Object.keys(collectSettingChanges()):[];
  function renderSettingsDirty(){
    const count=settingsDirtyKeys().length,line=$('#settings-dirty'),tab=$('#settings-tab-general');
    line.hidden=!count;line.textContent=count?'有 '+count+' 项改动还没保存。':'';
    tab.dataset.dirty=count?'true':'';if(count)tab.title='这一页有改动还没保存';else tab.removeAttribute('title');
    publish();
  }
  $('#settings-form').addEventListener('input',renderSettingsDirty);
  $('#settings-form').addEventListener('change',renderSettingsDirty);
  // 关窗口前把表单换回读到的设置（不保存的改动就丢掉），下次打开从头读。
  function resetSettingsForm(){
    const values=settingsState.values;if(!values)return;
    for(const key of SETTING_KEYS){const input=settingInput(key);if(input)input.value=settingText(values[key]);}
    settingInput('API_KEY').value='';syncProviderSelect();renderSettingsDirty();
  }
  // ---- 关窗口时的确认条 ----
  // “模型和服务”里有没保存的改动时，点 ×、按 Esc、点窗口外面（或者窗口里要去别处的按钮）先不关，窗口上方出一条确认条：“有改动还没保存：保存 / 不保存 / 接着改”，
  // 和清空记忆、退出登录的确认条一个样子；“不保存”要等一小会儿才能点，免得连点两下误丢。保存成功、不保存才关窗口，再去做原来要做的事（then）；
  // 保存没成功就留在“模型和服务”，原因写在保存条上；接着改是回到那一页的第一处改动。
  const leaveState={open:false,armed:false,token:null,then:null,saving:false};
  function renderLeave(){
    const bar=$('#settings-leave'),count=leaveState.open?settingsDirtyKeys().length:0;bar.hidden=!leaveState.open;
    $('#settings-leave-text').textContent=leaveState.open?(count>1?'有 '+count+' 项改动还没保存：':'有改动还没保存：'):'';
    $('#settings-leave-save').disabled=leaveState.saving;$('#settings-leave-save').textContent=leaveState.saving?'正在保存…':'保存';
    $('#settings-leave-discard').disabled=leaveState.saving||!leaveState.armed;$('#settings-leave-stay').disabled=leaveState.saving;
    publish();
  }
  function requestCloseSettings(then=null){
    if(!connectionDialog.open){then?.();return true;}
    if(leaveState.open){leaveState.then=then||leaveState.then;$('#settings-leave-stay').focus({preventScroll:true});return false;}
    if(settingsState.saving||!settingsDirtyKeys().length){connectionDialog.close();then?.();return true;}
    const token={};Object.assign(leaveState,{open:true,armed:false,token,then,saving:false});renderLeave();$('#settings-leave-stay').focus({preventScroll:true});
    setTimeout(()=>{if(leaveState.open&&leaveState.token===token){leaveState.armed=true;renderLeave();}},450);
    return false;
  }
  function endLeave(){Object.assign(leaveState,{open:false,armed:false,token:null,then:null,saving:false});renderLeave();}
  async function leaveAndSave(){
    if(!leaveState.open||leaveState.saving)return false;
    const changes=collectSettingChanges();leaveState.saving=true;renderLeave();
    try{await saveSettings(changes);}
    catch{endLeave();setSettingsPage('general');$('#settings-result').scrollIntoView?.({block:'nearest'});return false;}
    const then=leaveState.then;endLeave();connectionDialog.close();then?.();return true;
  }
  function leaveWithoutSaving(){
    if(!leaveState.open||!leaveState.armed||leaveState.saving)return false;
    const then=leaveState.then;endLeave();connectionDialog.close();then?.();return true;
  }
  function stayInSettings(){
    if(!leaveState.open||leaveState.saving)return false;
    endLeave();setSettingsPage('general');
    const first=settingsDirtyKeys()[0];if(first)revealSetting('#setting-'+first,{focus:'any'});
    return true;
  }
  $('#settings-leave-save').addEventListener('click',()=>{void leaveAndSave();});
  $('#settings-leave-discard').addEventListener('click',()=>leaveWithoutSaving());
  $('#settings-leave-stay').addEventListener('click',()=>stayInSettings());
  // Esc：在搜索框里先清空搜索；确认条出着时就是“接着改”；有没保存的改动时出确认条（拦下浏览器关窗口），不然照常关。
  // 浏览器自己发的关窗口请求（cancel，比如手机的返回手势）也一样先问；拦不下来时（浏览器不让再拦）窗口照样关，没保存的就不要了。
  connectionDialog.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||event.isComposing||event.defaultPrevented)return;
    if(leaveState.open){event.preventDefault();stayInSettings();return;}
    if(!settingsState.saving&&settingsDirtyKeys().length){event.preventDefault();requestCloseSettings();}
  });
  connectionDialog.addEventListener('cancel',event=>{if(leaveState.open||!settingsState.saving&&settingsDirtyKeys().length){event.preventDefault?.();if(!leaveState.open)requestCloseSettings();}});
  connectionDialog.addEventListener('close',()=>{endLeave();resetSettingsForm();clearSettingsSearch();});
  // ---- 祢豆子的状态 ----
  // 设置“她”这一页“人设”一栏的两个选项。点一下就只保存 PERSONA 这一项（不动表单里其他还没保存的内容）：立绘马上换，
  // 说话方式从下一条消息开始换（本地服务每一轮按当时的 PERSONA 选人设）。
  // 页面用 nezuko:persona 事件告诉人物那边换哪一套立绘。启动时先按这台浏览器上次记下的值发一次，读到本地服务的设置后以设置为准。
  const PERSONA_LABELS=Object.freeze({human:'人类时期',demon:'鬼时期'});
  function renderPersona(){for(const value of Object.keys(PERSONA_LABELS)){const input=$('#setting-PERSONA-'+value);input.checked=value===persona;input.disabled=personaState.saving;}}
  function personaNotice(text,state=''){personaState.notice=String(text||'');personaState.state=state;const box=$('#persona-result');box.textContent=personaState.notice;box.dataset.state=state;publish();}
  function applyPersona(value,{announce=false}={}){scheduleSuggestions();if(value==='demon')hangUp('persona');
    const next=value==='demon'?'demon':'human';
    if(next!==persona)voiceStop('persona');
    if(next!==persona||announce){persona=next;writeLocal(personaKey,next);window.dispatchEvent(new CustomEvent('nezuko:persona',{detail:{persona:next}}));}
    for(const note of errorNotes){if(note.isConnected===false){errorNotes.delete(note);continue;}const line=note.querySelector('.error-voice');if(line&&note.dataset.kind)line.textContent=ERROR_VOICES[persona][note.dataset.kind]||line.textContent;}
    renderPersona();renderOnboarding();renderCall();publish();
  }
  async function setPersona(value){
    const next=value==='demon'?'demon':'human';
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能切换。');personaNotice(error.message,'error');renderPersona();throw error;}
    if(personaState.saving){renderPersona();throw new Error('正在保存上一次的切换，请稍候。');}
    personaState.saving=true;personaNotice('正在切换…');renderPersona();
    try{
      const data=await historyWrite('/api/settings',{changes:{PERSONA:next}});
      if(settingsState.values&&data.settings?.PERSONA)settingsState.values.PERSONA=data.settings.PERSONA;
      applyPersona(data.settings?.PERSONA||next);
      personaNotice('已换成'+PERSONA_LABELS[persona]+'的祢豆子，下一条消息起用她的说话方式。','ready');return data;
    }catch(error){personaNotice(error.message||'没有切换成功，请稍后重试。','error');throw error;}
    finally{personaState.saving=false;renderPersona();publish();}
  }
  for(const value of Object.keys(PERSONA_LABELS))$('#setting-PERSONA-'+value).addEventListener('change',()=>{if(value!==persona)void setPersona(value).catch(()=>{});else renderPersona();});
  // 连上本地服务后读一次设置，只取人设；表单等打开设置时再填。读不到就保留现在显示的状态。
  async function loadPersona(){try{const data=await historyRead('/api/settings');if(data.settings?.PERSONA)applyPersona(data.settings.PERSONA);}catch{}}
  // ---- 开场问候 ----
  // 打开一段新的空对话（进入页面落在欢迎页、点“新对话”）时，祢豆子先按当前人设、本机时间和记忆说一两句，由本地服务生成（POST /api/greeting）。
  // 问候先只在页面里：作为这段对话的第一条消息显示，生成时显示等待的小点，不挡输入框；发出第一条消息时带上它的标识，本地服务把它和这条消息
  // 一起写进历史，模型也看得到它。没回复就离开（换对话、新对话、刷新），问候直接丢掉。同一段对话只要一次；这台浏览器 3 小时内只打一次招呼
  // （本地服务也有同样的限制），没要到的 10 分钟内不再试，其余时候直接显示欢迎页；失败或超时也照常显示欢迎页。
  // 问候出来时人物做一次“欢迎回来”的点头（nezuko:greet）。
  const greetingShown=()=>!!greeting&&greeting.sessionId===sessionId&&!chatCount&&!stateFor().data;
  function greetingDue(){
    if(!isLocalPage||!connection.csrfToken||!connection.ready||connection.greeting!==true)return false;
    if(chatCount||viewLoading||responding||remoteBusy||greetingAsked.has(sessionId))return false;
    // 第一次见面的卡片出着（或者马上要出）时不打招呼。
    if(onboardingState.show||connection.onboarding===true)return false;
    const state=stateFor();if(state.data||state.pending)return false;
    const now=Date.now(),since=key=>{const at=Number(readLocal(key))||0;return at>0&&at<=now?now-at:Infinity;};
    return since(greetingKey)>=GREETING_INTERVAL&&since(greetingTriedKey)>=GREETING_RETRY;
  }
  function renderGreeting(){
    const shown=greetingShown();
    if(!chatCount&&!viewLoading&&!stateFor().data){$('#welcome').hidden=shown;$('#conversation').hidden=!shown;document.body.classList.toggle('in-conversation',shown);}
    if(!shown){if(greetingNode){const node=greetingNode;greetingNode=null;node.remove();sharedMessages=sharedMessages.filter(row=>row!==node.record);}publish();return;}
    const ready=greeting.status==='ready',text=ready?greeting.text:'';
    // 特别的日子送你的画：和画画工具画的一样当作这条消息里画好的一张（draw_picture），回这句问候以后本地服务也是这样存的。
    const record={id:ready?greeting.messageId:'local_greeting_'+greeting.sessionId,role:'assistant',content:text,status:ready?'done':'streaming',note:'',runId:null,greeting:{persona:greeting.persona||persona,at:greeting.createdAt||Date.now()},tools:ready&&greeting.gift?[{id:'gift_'+String(greeting.gift.date).replace(/-/g,''),name:'draw_picture',status:'done',refs:['upload:'+greeting.gift.id]}]:[]};
    if(!greetingNode){messages.replaceChildren();sharedMessages=[];greetingNode=appendMessage('assistant',text,true,record);greetingNode.classList.add('greeting');}
    const node=greetingNode,body=node.querySelector('.message-body');Object.assign(node.record,record);node.dataset.messageId=record.id;renderTools(node.querySelector('.message-tools'),node.record);if(greeting.gift)renderGiftCard();
    if(ready){
      if(node.waitBox){node.waitBox.remove();node.waitBox=null;}node.classList.remove('pending');
      if(window.NezukoSearchUI)window.NezukoSearchUI.render(body,node,node.record);else if(body.textContent!==text)body.textContent=text;
    }else if(!node.waitBox){
      // 等待状态：名字下面三个跳动的小点和一句说明，读屏软件读得到那句说明。
      const box=document.createElement('p'),dots=document.createElement('span'),words=document.createElement('span');
      box.className='greeting-wait';box.setAttribute('role','status');dots.className='typing';dots.setAttribute('aria-hidden','true');dots.append(document.createElement('i'),document.createElement('i'),document.createElement('i'));
      words.className='greeting-wait-text';words.textContent='在想怎么跟你打招呼…';box.append(dots,words);node.insertBefore(box,body);node.waitBox=box;node.classList.add('pending');
    }
    node.querySelector('.message-actions').hidden=!ready;
    if(following)scrollLatest();publish();
  }
  async function requestGreeting(){
    if(!greetingDue())return null;
    const target=sessionId,controller=new AbortController(),previous=readLocal(greetingTriedKey);
    greetingAsked.add(target);writeLocal(greetingTriedKey,String(Date.now()));
    greeting={sessionId:target,status:'pending',controller};renderGreeting();
    let item=null,reason='';
    try{
      const response=await fetch('/api/greeting',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify({sessionId:target}),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(GREETING_WAIT)])});
      if(authLost(response))throw lostError();
      const data=await response.json().catch(()=>({})),offered=response.ok?data.greeting:null;
      if(offered&&typeof offered.id==='string'&&typeof offered.text==='string'&&offered.text.trim())item=offered;else reason=String(data.reason||'');
    }catch{}
    // 等的时候换了对话、发了消息或点了新对话：这句问候已经不要了。
    if(greeting?.controller!==controller)return null;
    // 本地服务说问候关着、还没配置好或对话已经开始时，不算去要过；说刚打过招呼（比如在另一个窗口）时，算作打过招呼。
    if(!item&&['off','config','started'].includes(reason))writeLocal(greetingTriedKey,previous);
    if(!item&&reason==='recent')writeLocal(greetingKey,String(Date.now()));
    if(!item){greeting=null;renderGreeting();return null;}
    writeLocal(greetingKey,String(Date.now()));
    greeting={sessionId:target,status:'ready',id:item.id,text:String(item.text).slice(0,400),persona:item.persona==='demon'?'demon':'human',messageId:typeof item.messageId==='string'&&item.messageId?item.messageId:'m_'+item.id,createdAt:Number(item.createdAt)||Date.now(),controller,gift:item.gift&&validUploadId(item.gift.id)&&/\.(png|jpg|webp)$/.test(item.gift.id)?{id:item.gift.id,caption:String(item.gift.caption||'').slice(0,40),date:String(item.gift.date||'')}:null};
    renderGreeting();window.dispatchEvent(new Event('nezuko:greet'));sendCues(greeting.text,greeting.persona,cue=>cue.name==='nod');
    // 自动念出来开着时念这句问候；页面刚打开、还没被点过时浏览器多半不让放声音，这时就不念（🔊 照样能点）。
    voiceAuto('greeting',greeting.text,{messageId:greeting.messageId});
    return {id:greeting.id,text:greeting.text,persona:greeting.persona};
  }
  // 丢掉当前的问候：还在生成的就不再等它。
  function dropGreeting(){if(!greeting)return false;const current=greeting;greeting=null;current.controller?.abort();renderGreeting();return true;}
  // 发出第一条消息时：显示着的问候交给这段对话（那条消息留在原处），返回它的标识；还在生成的丢掉。
  function claimGreeting(){
    if(!greeting||greeting.sessionId!==sessionId)return null;
    if(greeting.status!=='ready'){dropGreeting();return null;}
    const claimed={id:greeting.id};greeting=null;greetingNode=null;publish();return claimed;
  }
  // 设置“她”这一页“她会做的事”里的“开场问候”开关：就是 config.env 里的 GREETING，点一下只保存这一项，不动表单里其他还没保存的内容。
  const greetingSwitch=$('#setting-GREETING');
  function renderGreetingSetting(){greetingSwitch.checked=connection.greeting===true;greetingSwitch.disabled=greetingSetting.saving||!connection.csrfToken;publish();}
  function greetingNotice(text,state=''){greetingSetting.notice=String(text||'');greetingSetting.state=state;const box=$('#greeting-result');box.textContent=greetingSetting.notice;box.dataset.state=state;publish();}
  async function setGreetingEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');greetingNotice(error.message,'error');renderGreetingSetting();throw error;}
    if(greetingSetting.saving){renderGreetingSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    greetingSetting.saving=true;greetingNotice('正在保存…');renderGreetingSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{GREETING:value===true?'on':'off'}});
      connection.greeting=data.settings?.GREETING!=='off';if(settingsState.values&&data.settings?.GREETING)settingsState.values.GREETING=data.settings.GREETING;
      greetingNotice(connection.greeting?'已打开开场问候：下次打开新的空对话时，祢豆子会先打个招呼。':'已关闭开场问候：新的对话直接显示欢迎页。','ready');return data;
    }catch(error){greetingNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{greetingSetting.saving=false;renderGreetingSetting();}
  }
  greetingSwitch.addEventListener('change',()=>{void setGreetingEnabled(greetingSwitch.checked===true).catch(()=>{});});
  // 设置“她”这一页“她会做的事”里的“分条回复”开关：就是 config.env 里的 CHAT_SPLIT，点一下只保存这一项。换了以后当前这段对话马上按新的方式重画；
  // 她的说话方式（闲聊时分成一到三小段）从下一条消息起跟着变。
  const chatSplitSwitch=$('#setting-CHAT_SPLIT'),chatSplitSetting={saving:false,notice:'',state:''};
  function renderChatSplitSetting(){chatSplitSwitch.checked=connection.chatSplit!==false;chatSplitSwitch.disabled=chatSplitSetting.saving||!connection.csrfToken;publish();}
  function chatSplitNotice(text,state=''){chatSplitSetting.notice=String(text||'');chatSplitSetting.state=state;const box=$('#chat-split-result');box.textContent=chatSplitSetting.notice;box.dataset.state=state;publish();}
  // 开关变了：已经画好的回复按新的方式重画。
  function applyChatSplit(value){const next=value!==false;if((connection.chatSplit!==false)===next)return;connection.chatSplit=next;renderChatSplitSetting();if(chatCount&&stateFor().data)showConversation(stateFor().data);}
  async function setChatSplitEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');chatSplitNotice(error.message,'error');renderChatSplitSetting();throw error;}
    if(chatSplitSetting.saving){renderChatSplitSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    chatSplitSetting.saving=true;chatSplitNotice('正在保存…');renderChatSplitSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{CHAT_SPLIT:value===true?'on':'off'}});
      if(settingsState.values&&data.settings?.CHAT_SPLIT)settingsState.values.CHAT_SPLIT=data.settings.CHAT_SPLIT;
      applyChatSplit(data.settings?.CHAT_SPLIT!=='off');
      chatSplitNotice(connection.chatSplit!==false?'已打开分条回复：闲聊时她会分成几条短消息发过来，从下一条消息起。':'已关闭分条回复：她的回复都是一整条。','ready');return data;
    }catch(error){chatSplitNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{chatSplitSetting.saving=false;renderChatSplitSetting();}
  }
  chatSplitSwitch.addEventListener('change',()=>{void setChatSplitEnabled(chatSplitSwitch.checked===true).catch(()=>{});});
  // 设置“她”这一页“她会做的事”里的“记得最近两天”开关：就是 config.env 里的 RECENT_DAYS，点一下只保存这一项，从下一条消息（和下一次开场问候）起生效。
  const recentSwitch=$('#setting-RECENT_DAYS'),recentSetting={saving:false,notice:'',state:''};
  function renderRecentSetting(){recentSwitch.checked=connection.recentDays!==false;recentSwitch.disabled=recentSetting.saving||!connection.csrfToken;publish();}
  function recentNotice(text,state=''){recentSetting.notice=String(text||'');recentSetting.state=state;const box=$('#recent-days-result');box.textContent=recentSetting.notice;box.dataset.state=state;publish();}
  async function setRecentDaysEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');recentNotice(error.message,'error');renderRecentSetting();throw error;}
    if(recentSetting.saving){renderRecentSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    recentSetting.saving=true;recentNotice('正在保存…');renderRecentSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{RECENT_DAYS:value===true?'on':'off'}});
      connection.recentDays=data.settings?.RECENT_DAYS!=='off';if(settingsState.values&&data.settings?.RECENT_DAYS)settingsState.values.RECENT_DAYS=data.settings.RECENT_DAYS;
      recentNotice(connection.recentDays?'已打开：她会记得最近两天聊过什么，从下一条消息起。':'已关闭：她只按长期记忆聊，不再带上最近两天。','ready');return data;
    }catch(error){recentNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{recentSetting.saving=false;renderRecentSetting();}
  }
  recentSwitch.addEventListener('change',()=>{void setRecentDaysEnabled(recentSwitch.checked===true).catch(()=>{});});
  // 设置“她”这一页“她会做的事”里的“她自己的小日子”开关：就是 config.env 里的 HER_LIFE，点一下只保存这一项，从下一条消息（和下一次开场问候）起生效。
  const lifeSwitch=$('#setting-HER_LIFE'),lifeSetting={saving:false,notice:'',state:''};
  function renderLifeSetting(){lifeSwitch.checked=connection.herLife!==false;lifeSwitch.disabled=lifeSetting.saving||!connection.csrfToken;publish();}
  function lifeNotice(text,state=''){lifeSetting.notice=String(text||'');lifeSetting.state=state;const box=$('#her-life-result');box.textContent=lifeSetting.notice;box.dataset.state=state;publish();}
  async function setHerLifeEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');lifeNotice(error.message,'error');renderLifeSetting();throw error;}
    if(lifeSetting.saving){renderLifeSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    lifeSetting.saving=true;lifeNotice('正在保存…');renderLifeSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{HER_LIFE:value===true?'on':'off'}});
      connection.herLife=data.settings?.HER_LIFE!=='off';if(settingsState.values&&data.settings?.HER_LIFE)settingsState.values.HER_LIFE=data.settings.HER_LIFE;
      lifeNotice(connection.herLife?'已打开：她每天会有一两件自己的小事，偶尔和你分享，从下一条消息起。':'已关闭：她不再写自己的小日子，也不会为它发请求。','ready');return data;
    }catch(error){lifeNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{lifeSetting.saving=false;renderLifeSetting();}
  }
  lifeSwitch.addEventListener('change',()=>{void setHerLifeEnabled(lifeSwitch.checked===true).catch(()=>{});});
  // 设置“她”这一页“她会做的事”里的“察觉你最近的状态”开关：就是 config.env 里的 YOUR_WEEK，点一下只保存这一项，从下一条消息（和下一次开场问候）起生效。
  const weekSwitch=$('#setting-YOUR_WEEK'),weekSetting={saving:false,notice:'',state:''};
  function renderWeekSetting(){weekSwitch.checked=connection.yourWeek!==false;weekSwitch.disabled=weekSetting.saving||!connection.csrfToken;publish();}
  function weekNotice(text,state=''){weekSetting.notice=String(text||'');weekSetting.state=state;const box=$('#your-week-result');box.textContent=weekSetting.notice;box.dataset.state=state;publish();}
  async function setYourWeekEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');weekNotice(error.message,'error');renderWeekSetting();throw error;}
    if(weekSetting.saving){renderWeekSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    weekSetting.saving=true;weekNotice('正在保存…');renderWeekSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{YOUR_WEEK:value===true?'on':'off'}});
      connection.yourWeek=data.settings?.YOUR_WEEK!=='off';if(settingsState.values&&data.settings?.YOUR_WEEK)settingsState.values.YOUR_WEEK=data.settings.YOUR_WEEK;
      weekNotice(connection.yourWeek?'已打开：她会留意你最近一周的样子，合适的时候温柔地问一句，从下一条消息起。':'已关闭：她不再整理你最近一周的状态，也不会为它发请求。','ready');return data;
    }catch(error){weekNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{weekSetting.saving=false;renderWeekSetting();}
  }
  weekSwitch.addEventListener('change',()=>{void setYourWeekEnabled(weekSwitch.checked===true).catch(()=>{});});
  // 设置里“她会做的事”的“画画”开关：就是 config.env 里的 IMAGES，点一下只保存这一项，从下一条消息起生效（画画用的模型在“模型和服务”）。
  // 现在接的模型服务不能画（不是硅基流动）时开关是灰的，下面写着为什么，旁边“去换服务商”跳到“模型和服务”的服务商。
  const drawingSwitch=$('#setting-IMAGES'),drawingSetting={saving:false,notice:'',state:''};
  const drawingSupported=()=>(settingsState.provider?.id||connection.provider)==='siliconflow';
  function renderDrawingSetting(){
    const supported=drawingSupported(),ready=isLocalPage&&!!connection.csrfToken;
    drawingSwitch.checked=connection.images!==false;drawingSwitch.disabled=drawingSetting.saving||!ready||!supported;
    $('#drawing-unavailable').hidden=supported||!ready;$('#drawing-unavailable-text').textContent=supported?'':'现在接的'+(settingsState.provider?.name||connection.providerName||'模型服务')+'不能画；换成硅基流动以后可以画。';
    publish();
  }
  function drawingNotice(text,state=''){drawingSetting.notice=String(text||'');drawingSetting.state=state;const box=$('#drawing-result');box.textContent=drawingSetting.notice;box.dataset.state=state;publish();}
  async function setDrawingEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');drawingNotice(error.message,'error');renderDrawingSetting();throw error;}
    if(drawingSetting.saving){renderDrawingSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    drawingSetting.saving=true;drawingNotice('正在保存…');renderDrawingSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{IMAGES:value===true?'on':'off'}});
      connection.images=data.settings?.IMAGES!=='off';if(settingsState.values&&data.settings?.IMAGES)settingsState.values.IMAGES=data.settings.IMAGES;renderGiftSetting();
      drawingNotice(connection.images?'已打开画画：你想看画时，她会画一张给你，从下一条消息起。':'已关闭画画：她不再画画，想看的样子会用话说给你听。','ready');return data;
    }catch(error){drawingNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{drawingSetting.saving=false;renderDrawingSetting();}
  }
  drawingSwitch.addEventListener('change',()=>{void setDrawingEnabled(drawingSwitch.checked===true).catch(()=>{});});
  $('#drawing-unavailable-jump').addEventListener('click',()=>openSettings('provider'));
  drawingSwitch.addEventListener('change',()=>queueMicrotask(()=>renderGiftSetting()));
  // ---- 特别的日子她送你的画 ----
  // 设置“她”这一页“她会做的事”里的“特别的日子送你一张画”：config.env 的 GIFTS（默认开），点一下只保存这一项。现在接的服务商不能画、或者“画画”关着时灰掉，
  // 下面写着为什么，旁边一个按钮跳到服务商或“画画”那一项。
  const giftSwitch=$('#setting-GIFTS'),giftSetting={saving:false,notice:'',state:''};
  const giftSupported=()=>connection.drawingSupported===true||drawingSupported();
  function renderGiftSetting(){
    const supported=giftSupported(),images=connection.images!==false,ready=isLocalPage&&!!connection.csrfToken,why=!ready?'':!supported?'provider':!images?'drawing':'';
    giftSwitch.checked=connection.gifts!==false;giftSwitch.disabled=giftSetting.saving||!ready||!!why;
    $('#gift-unavailable').hidden=!why;$('#gift-unavailable-text').textContent=why==='provider'?'现在接的'+(settingsState.provider?.name||connection.providerName||'模型服务')+'不能画；换成硅基流动以后可以送。':why==='drawing'?'“画画”关着，打开以后才能送。':'';
    $('#gift-unavailable-jump').textContent=why==='drawing'?'去打开':'去换服务商';$('#gift-unavailable-jump').dataset.place=why==='drawing'?'drawing':'provider';
    publish();
  }
  function giftNotice(text,state=''){giftSetting.notice=String(text||'');giftSetting.state=state;const box=$('#gift-result');box.textContent=giftSetting.notice;box.dataset.state=state;publish();}
  async function setGiftsEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');giftNotice(error.message,'error');renderGiftSetting();throw error;}
    if(giftSetting.saving){renderGiftSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    giftSetting.saving=true;giftNotice('正在保存…');renderGiftSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{GIFTS:value===true?'on':'off'}});
      connection.gifts=data.settings?.GIFTS!=='off';if(settingsState.values&&data.settings?.GIFTS)settingsState.values.GIFTS=data.settings.GIFTS;
      giftNotice(connection.gifts?'已打开：你的生日、我们的纪念日和她的生日，她会画一张画送你。':'已关闭：特别的日子不再送画。','ready');return data;
    }catch(error){giftNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{giftSetting.saving=false;renderGiftSetting();}
  }
  giftSwitch.addEventListener('change',()=>{void setGiftsEnabled(giftSwitch.checked===true).catch(()=>{});});
  $('#gift-unavailable-jump').addEventListener('click',event=>openSettings(event.currentTarget.dataset.place||'provider'));
  // 欢迎页的小卡片：今天她画了一张画送你（GET /api/gift，本地服务在那天第一次用到时在后台画好），开场问候没把它送出去（关着、没打成）、还没看过时
  // 出现在欢迎页上；点开是页内大图（能下载），看过以后记下（POST /api/gift/seen），卡片不再出现，小本子“她画的画”和“我们的回忆”里还在。
  // 今天是特别的日子、还没画好（刚在后台开始画）时，隔一会儿再问一次，最多几次。
  const giftCard=$('#gift-card'),giftState={view:null,loading:false,retries:0,timer:null};
  async function loadGift(){
    if(!isLocalPage||!connection.csrfToken)return null;
    if(giftState.loading)return giftState.view;giftState.loading=true;
    try{giftState.view=await historyRead('/api/gift');}catch{}finally{giftState.loading=false;}
    clearTimeout(giftState.timer);giftState.timer=null;
    if(!giftState.view?.gift&&giftState.view?.enabled&&giftState.view?.supported&&specialDay?.days?.length&&giftState.retries<6){giftState.retries++;giftState.timer=setTimeout(()=>{void loadGift();},15000);}
    renderGiftCard();return giftState.view;
  }
  const cardGift=()=>{const gift=giftState.view?.gift;return gift&&validUploadId(gift.id)&&!gift.greeted&&!gift.seen&&greeting?.gift?.id!==gift.id?gift:null;};
  function renderGiftCard(){
    const gift=cardGift();giftCard.hidden=!gift;
    if(gift){const image=$('#gift-card-image'),src=attachmentUrl(gift.id);if(image.dataset.src!==src){image.dataset.src=src;image.src=src;}$('#gift-card-caption').textContent=gift.caption||'';giftCard.setAttribute('aria-label','她给你画了一张画：'+(gift.caption||'')+'，点开看看');}
    publish();
  }
  async function openGift(){
    const gift=giftState.view?.gift;if(!gift||!validUploadId(gift.id))return false;
    const opened=openPreview({source:'gift',messageId:null,items:[{id:gift.id,name:(gift.caption||'她送你的画')+' · '+diaryDay(gift.date),date:gift.date}],index:0,originIndex:0,originId:gift.id});
    if(!gift.seen){gift.seen=true;try{await historyWrite('/api/gift/seen',{date:gift.date});}catch{}}
    renderGiftCard();return opened;
  }
  giftCard.addEventListener('click',()=>{void openGift();});
  // ---- 特别的日子 ----
  // 本地服务按本机日期算出今天是什么日子（GET /api/today：用户的生日、认识纪念日、她的生日、节日）。特别的日子里欢迎页多一行“今天是中秋节”，
  // 背景的花瓣多一倍，人物在状态小字里按当前人设说一句、飘一阵花瓣（同一天只一次）。连上本地服务和点“新对话”时各读一次，过了午夜也会换。
  // 开场问候怎么说这件事由本地服务决定，这里不管；问候关着时照样有这些装饰，不发任何模型请求。
  const specialLine=$('#special-day'),festivePetals=[];
  function cleanSpecialDay(data){
    const days=(Array.isArray(data?.days)?data.days:[]).filter(day=>day&&typeof day.label==='string'&&day.label).slice(0,6).map(day=>({kind:String(day.kind||''),id:String(day.id||''),label:day.label.slice(0,40),short:String(day.short||day.label).slice(0,24)}));
    return days.length&&typeof data.date==='string'?{date:data.date.slice(0,10),days,text:'今天是'+days.map(day=>day.label).join('，也是')}:null;
  }
  function renderSpecialDay(){scheduleSuggestions();
    const day=specialDay;specialLine.textContent=day?day.text:'';specialLine.hidden=!day;
    if(day&&!festivePetals.length)for(let index=0;index<12;index+=1){
      const petal=document.createElement('span');petal.className='petal festive';
      petal.style.left=`${18+(index*23.7)%84}%`;petal.style.top='-20px';
      petal.style.animationDuration=`${14+index*1.3}s`;petal.style.animationDelay=`${-index*2.9-1.3}s`;petal.style.width=`${4+index%3}px`;
      $('#petals').append(petal);festivePetals.push(petal);
    }
    if(!day)for(const petal of festivePetals.splice(0))petal.remove();
    // 场景开着时，特别的日子加倍的是当季的那一种（见“场景”）；上面这些花瓣在场景关着时才看得见。
    renderScene();
  }
  async function loadSpecialDay(){
    if(!isLocalPage||!connection.csrfToken)return specialDay;
    // 同一次读取里还有本地服务的时钟：页面里的倒计时跟着它走。读不出来就用这台浏览器的时钟。
    let data=null;try{data=await historyRead('/api/today');}catch{}
    applyClock(data?.now);
    if(!data)return specialDay;
    specialDay=cleanSpecialDay(data);sceneState.lunar=cleanLunar(data.lunar);
    renderSpecialDay();
    if(!specialDay||specialCelebrated===specialDay.date)return specialDay;
    // 等读到设置里的人设再说，免得刚打开页面时用了这台浏览器上次的人设。
    const day=specialDay;specialCelebrated=day.date;await personaReady.catch(()=>{});
    const text=persona==='demon'?'嗯嗯！（'+day.days.map(item=>item.short).join('、')+'）':day.text+'呢';
    window.dispatchEvent(new CustomEvent('nezuko:special',{detail:{text}}));
    return day;
  }
  // ---- 长期记忆 ----
  // 设置对话框的“记忆”页：查看、修改、删除、手动添加、一键清空（页内二次确认，不弹窗）和总开关。记忆在本地服务的 data/memory.json，页面只通过接口读写。
  // 回复下面的一行小字（“记下了：……”）来自那条回复的 memory 字段，点一下打开这一页并标出那几条。
  const MEMORY_LABELS=Object.freeze({identity:'个人信息',preference:'喜好习惯',event:'近况安排',relation:'身边的人',other:'其他'});
  const memoryList=$('#memory-list');
  function memorySnapshot(){const state=memoryState;return {page:state.page,loaded:state.loaded,loading:state.loading,busy:state.busy,error:state.error,notice:state.notice,enabled:state.enabled,count:state.items.length,items:state.items.map(item=>({...item,source:item.source?{...item.source}:null})),prompt:state.prompt?{...state.prompt}:null,editing:state.editing?{...state.editing}:null,confirmingClear:state.confirmClear,clearArmed:state.armed,highlight:[...state.highlight],tidy:state.tidy?{...state.tidy}:null,backups:state.backups.map(item=>({...item})),restoring:state.restoring,restoreArmed:state.restoreArmed,toast:memoryToastSnapshot()};}
  function memoryNotice(text,state=''){memoryState.notice=String(text||'');memoryState.noticeState=state;const box=$('#memory-status');box.textContent=memoryState.notice;box.dataset.state=state;publish();}
  // ---- 设置的五页 ----
  // 她（人设、她会做的事、声音、天气和场景）、模型和服务（general）、记忆、用量、账号：分页按钮、内容，和分页下面那一行说明（这一页点了就生效，
  // 还是要点“保存设置”）。memoryState.page 记着现在在哪一页。切换分页时窗口的位置和大小不变，各页在自己里面滚动；表单里没保存的改动留着。
  const SETTINGS_PAGES=Object.freeze([['her','#settings-tab-her','#settings-page-her'],['general','#settings-tab-general','#settings-page-general'],['memory','#settings-tab-memory','#memory-page'],['usage','#settings-tab-usage','#usage-page'],['account','#settings-tab-account','#account-page']]);
  const SETTINGS_PAGE_NAMES=Object.freeze({her:'她',general:'模型和服务',memory:'记忆',usage:'用量',account:'账号'});
  const SETTINGS_RULES=Object.freeze({her:['instant','这一页点了就生效，不用保存。'],general:['save','这一页改完要点“保存设置”才生效。'],memory:['instant','这一页点了就生效，不用保存。'],usage:['instant','这一页点了就生效，不用保存。'],account:['instant','这一页点了就生效；退出要再点一次确认。']});
  // 以前的名字也认：service、connection 是“模型和服务”。认不出来时，连上了模型就是“她”，还没连上是“模型和服务”。
  const settingsPageOf=name=>{name={service:'general',connection:'general'}[name]||name;return SETTINGS_PAGES.some(([page])=>page===name)?name:connection.ready?'her':'general';};
  // 从别处跳进设置时落到的地方：[分页, 那一项]。
  const SETTINGS_PLACES=Object.freeze({
    persona:['her','#setting-PERSONA-human'],onboarding:['her','#onboarding-restart'],greeting:['her','#setting-GREETING'],'chat-split':['her','#setting-CHAT_SPLIT'],'quick-replies':['her','#setting-QUICK_REPLIES'],
    reminders:['her','#setting-REMINDERS'],'recent-days':['her','#setting-RECENT_DAYS'],'her-life':['her','#setting-HER_LIFE'],'your-week':['her','#setting-YOUR_WEEK'],diary:['her','#setting-DIARY'],drawing:['her','#setting-IMAGES'],goodnight:['her','#setting-GOODNIGHT'],
    gifts:['her','#setting-GIFTS'],voice:['her','#setting-VOICE'],'voice-input':['her','#setting-VOICE_INPUT'],weather:['her','#setting-WEATHER'],city:['her','#weather-city-input'],scene:['her','#setting-SCENE'],
    model:['general','#setting-API_MODEL'],provider:['general','#setting-PROVIDER'],'api-key':['general','#setting-API_KEY'],'memory-switch':['memory','#memory-toggle'],'chat-details':['usage','#setting-CHAT_DETAILS'],
  });
  function setSettingsPage(page){
    page=settingsPageOf(page);memoryState.page=page;
    for(const [name,tab,panel] of SETTINGS_PAGES){const active=name===page;$(tab).setAttribute('aria-selected',String(active));$(tab).tabIndex=active?0:-1;$(panel).hidden=!active;}
    const rule=$('#settings-rule'),[kind,text]=SETTINGS_RULES[page];rule.dataset.kind=kind;rule.textContent=text;
    if(page==='memory'&&!memoryState.loading)void loadMemory().catch(()=>{});
    if(page==='usage'&&!usageState.loading)void loadUsage().catch(()=>{});
    publish();
  }
  for(const [name,tab] of SETTINGS_PAGES)$(tab).addEventListener('click',()=>setSettingsPage(name));
  // 分页按钮上：左右方向键切到旁边的一页（到头接着另一头），Home 和 End 到第一页和最后一页，焦点跟着到新的分页按钮。
  for(const [,tab] of SETTINGS_PAGES)$(tab).addEventListener('keydown',event=>{
    const count=SETTINGS_PAGES.length,at=Math.max(0,SETTINGS_PAGES.findIndex(([name])=>name===memoryState.page));
    const index=event.key==='Home'?0:event.key==='End'?count-1:event.key==='ArrowRight'?(at+1)%count:event.key==='ArrowLeft'?(at+count-1)%count:-1;
    if(index<0)return;event.preventDefault();setSettingsPage(SETTINGS_PAGES[index][0]);$(SETTINGS_PAGES[index][1]).focus();
  });
  // 跳到设置里的一项：打开它外面收起来的折叠（“更多设置”这类），滚到眼前，轻轻亮一下（系统要求减少动态效果时只是描一圈边，见 style.css）。
  // focus：true 时焦点落到开关、选项和按钮上（文字框不抢焦点，免得手机弹出键盘）；'any' 时文字框也算（“接着改”回到改着的那一格）。
  let revealedSetting='';
  // 滚到那一页的正中间：只滚那一页自己。scrollIntoView 会连 overflow:hidden 的窗口一起滚，标题、搜索框和分页就被顶出去了。
  function scrollSettingIntoView(row){
    const page=row.closest?.('.settings-page');
    if(!page||typeof row.getBoundingClientRect!=='function'){row.scrollIntoView?.({block:'center'});return;}
    const box=row.getBoundingClientRect(),frame=page.getBoundingClientRect();
    page.scrollTop=Math.max(0,page.scrollTop+box.top-frame.top-Math.max(0,(page.clientHeight-box.height)/2));connectionDialog.scrollTop=0;
  }
  function revealSetting(target,{focus=false}={}){
    const node=typeof target==='string'?$(target):target;if(!node)return false;
    const row=node.closest?.('[data-find]')||node;
    for(let box=row.parentElement;box&&box!==connectionDialog;box=box.parentElement)if(box.tagName==='DETAILS'&&!box.open)box.open=true;
    scrollSettingIntoView(row);
    row.classList.remove('settings-glow');void row.offsetWidth;row.classList.add('settings-glow');
    clearTimeout(row.foundTimer);row.foundTimer=setTimeout(()=>row.classList.remove('settings-glow'),1600);
    const control=node.matches?.('input,select,textarea,button')?node:node.querySelector?.('input,select,textarea,button')||null,typing=control?.matches?.('textarea,input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file])');
    if(control&&(focus==='any'||focus===true&&!typing))control.focus({preventScroll:true});
    revealedSetting=typeof target==='string'?target:control?.id?'#'+control.id:node.id?'#'+node.id:'';publish();return true;
  }
  // ---- 在设置里找 ----
  // 窗口最上面的搜索框：按每一项的名字、说明和几个关键词（index.html 里每一项的 data-find）在五页里找，五个分页的名字也算。下面列出找到的（最多 8 个，
  // 写着在哪一页哪一栏），点一个就跳过去；回车跳到第一个；Esc 清空。跳过去是落到那一页、滚到眼前、轻轻亮一下，焦点留在搜索框里。
  const settingsSearch=$('#settings-search'),settingsFound=$('#settings-found'),SETTINGS_FOUND_LIMIT=8;
  const findText=node=>String(node?.textContent||'').replace(/\s+/g,' ').trim();
  const findKey=text=>String(text||'').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,'');
  let settingsMatches=[];
  // 现在窗口里能找的每一项：{target, page, section, name, note, words}。藏起来的（比如没有备份时的“定期整理”）不算。
  function settingsEntries(){
    const entries=SETTINGS_PAGES.map(([page,tab])=>({target:$(tab),page,section:'',name:SETTINGS_PAGE_NAMES[page],note:'',words:'分页'}));
    for(const node of connectionDialog.querySelectorAll?.('[data-find]')||[]){
      if(node.hidden)continue;
      const panel=node.closest('.settings-page'),page=SETTINGS_PAGES.find(entry=>entry[2]==='#'+panel?.id)?.[0];if(!page)continue;
      const name=node.dataset.findName||findText(node.querySelector('b'))||findText(node.querySelector('span'))||findText(node);
      const more=node.closest('details.settings-more'),holder=more?more.querySelector('summary'):node.parentElement?.closest('.settings-section')?.querySelector('h3');
      entries.push({target:node,page,section:findText(holder),name,note:findText(node.querySelector('small')),words:node.dataset.find||''});
    }
    return entries;
  }
  // 纯函数：每一项的分数是名字里有 3 分、关键词里有 2 分、在哪一栏里有 1.5 分、说明里有 1 分，输入的几个词（空格隔开）都要在某处找得到，
  // 名字正好就是输入的再加 2 分；不分大小写，不看空白和标点。分数高的在前，一样时按窗口里的先后。
  function matchSettings(entries,query){
    const terms=String(query||'').split(/[\s,，、]+/).map(findKey).filter(Boolean);if(!terms.length)return [];
    const results=[];
    (Array.isArray(entries)?entries:[]).forEach((entry,order)=>{
      const name=findKey(entry.name),words=findKey(entry.words),section=findKey(entry.section),note=findKey(entry.note);let score=0;
      for(const term of terms){const best=name.includes(term)?3:words.includes(term)?2:section.includes(term)?1.5:note.includes(term)?1:0;if(!best)return;score+=best;}
      if(name===terms.join(''))score+=2;
      results.push({...entry,score,order});
    });
    return results.sort((a,b)=>b.score-a.score||a.order-b.order);
  }
  function renderSettingsFound(){
    const query=settingsSearch.value.trim();$('#settings-search-clear').hidden=!settingsSearch.value;
    if(!query){settingsMatches=[];settingsFound.hidden=true;settingsFound.replaceChildren();publish();return;}
    settingsMatches=matchSettings(settingsEntries(),query).slice(0,SETTINGS_FOUND_LIMIT);
    if(!settingsMatches.length){const empty=document.createElement('p');empty.className='settings-found-empty';empty.textContent='没找到“'+query+'”。换个说法试试，比如“音量”“天气”“API Key”。';settingsFound.replaceChildren(empty);}
    else settingsFound.replaceChildren(...settingsMatches.map(entry=>{
      const button=document.createElement('button'),name=document.createElement('b'),where=document.createElement('span');
      button.type='button';button.className='settings-found-item';name.textContent=entry.name;where.textContent=[SETTINGS_PAGE_NAMES[entry.page],entry.section].filter(Boolean).join(' › ');
      button.append(name,where);button.addEventListener('click',()=>jumpToSetting(entry));return button;
    }));
    settingsFound.hidden=false;publish();
  }
  // 跳到找到的一项。分页本身就是切到那一页。
  function jumpToSetting(entry){
    if(!entry)return false;
    settingsFound.hidden=true;setSettingsPage(entry.page);
    const tab=SETTINGS_PAGES.find(item=>$(item[1])===entry.target);if(tab){revealedSetting=tab[1];publish();return true;}
    return revealSetting(entry.target);
  }
  // 找一项（给验收和测试用）：返回找到的几项的名字、分页和在哪一栏；jump 为 true 时跳到第一个，和回车一样。
  function findSettings(query,{jump=false}={}){
    settingsSearch.value=String(query??'');renderSettingsFound();
    const found=settingsMatches.map(entry=>({name:entry.name,page:entry.page,section:entry.section,id:entry.target?.id||''}));
    if(jump&&settingsMatches.length)jumpToSetting(settingsMatches[0]);
    return found;
  }
  function clearSettingsSearch(){if(!settingsSearch.value&&settingsFound.hidden)return false;settingsSearch.value='';renderSettingsFound();return true;}
  settingsSearch.addEventListener('input',renderSettingsFound);
  settingsSearch.addEventListener('keydown',event=>{
    if(event.isComposing)return;
    if(event.key==='Enter'){event.preventDefault();if(!settingsMatches.length)renderSettingsFound();jumpToSetting(settingsMatches[0]);}
    else if(event.key==='Escape'&&settingsSearch.value){event.preventDefault();clearSettingsSearch();}
  });
  settingsSearch.addEventListener('focus',()=>{if(settingsSearch.value.trim())renderSettingsFound();});
  $('#settings-search-clear').addEventListener('click',()=>{clearSettingsSearch();settingsSearch.focus({preventScroll:true});});
  // 在搜索框和下面的列表以外按下时，列表收起来（搜的字留着）。
  connectionDialog.addEventListener('pointerdown',event=>{if(!settingsFound.hidden&&!event.target?.closest?.('.settings-find'))settingsFound.hidden=true;},{passive:true});
  // ---- 用量 ----
  // 设置的第四页：今天、最近 7 天和本月按用途的估算花费，本月按模型的用量，和余额那一块：硅基流动查余额的接口 2026-08-14 停用了、新的还没出来，
  // 这里写清楚查不了，给一个去它控制台的链接；别的服务商一直查不了。数字都来自 GET /api/usage（data/usage.json），页面不存；没有标价的只写 token 数。
  const usageMoney=value=>!(value>0)?'0':value<0.01?'<0.01':value.toFixed(2);
  const usageTokens=count=>count>=10000?(count/10000).toFixed(1).replace(/\.0$/,'')+' 万':String(Math.round(count||0));
  const shortModel=id=>String(id||'').split('/').pop();
  function usageSnapshot(){const state=usageState;return {loaded:state.loaded,loading:state.loading,refreshing:state.refreshing,error:state.error,data:state.data?JSON.parse(JSON.stringify(state.data)):null};}
  async function loadUsage({refresh=false}={}){
    if(!isLocalPage||!connection.csrfToken)throw new Error('本地服务未连接，暂时看不了用量。');
    const request=++usageRequest;usageState.loading=true;usageState.refreshing=refresh;usageState.error='';renderUsage();publish();
    try{const data=await historyRead('/api/usage');if(request===usageRequest){usageState.data=data;usageState.loaded=true;}return data;}
    catch(error){if(request===usageRequest)usageState.error=error.message||'用量暂时读不出来，请稍后再试。';throw error;}
    finally{if(request===usageRequest){usageState.loading=false;usageState.refreshing=false;renderUsage();publish();}}
  }
  // 一格：有标价时写钱数（画画再写几张），没有标价的写 token 数，这一段没有用量写“—”；免费的语音输入写“免费”和几秒。
  function usageCell(cell){
    if(!cell?.requests)return '—';
    const pictures=cell.images?` · ${cell.images} 张`:'';
    if(cell.priced&&cell.seconds&&!(cell.cost>0))return `免费 · ${cell.seconds} 秒`;
    if(cell.priced)return usageMoney(cell.cost)+pictures;
    return cell.tokens?usageTokens(cell.tokens)+' token'+pictures:cell.images?cell.images+' 张':cell.requests+' 次';
  }
  function renderUsage(){
    const data=usageState.data,balance=data?.balance,detail=$('#usage-balance-detail');detail.replaceChildren();
    if(!data)detail.textContent=usageState.loading?'正在读…':'';
    else if(balance?.provider==='siliconflow'&&balance.retired){
      const link=document.createElement('a');link.href='https://cloud.siliconflow.cn/';link.target='_blank';link.rel='noopener noreferrer';link.className='usage-console';link.textContent='硅基流动控制台';
      detail.append(`硅基流动从 ${balance.retired} 起停用了查余额的接口，新的还没出来，这里暂时显示不了余额。余额请到`,link,'里看。');
    }
    else detail.textContent='这个服务商查不了余额。';
    $('#usage-refresh').disabled=usageState.loading;$('#usage-refresh').textContent=usageState.refreshing?'正在刷新…':'刷新';
    const status=$('#usage-status');status.textContent=usageState.error;status.dataset.state=usageState.error?'error':'';
    const periods=['today','week','month'],used=cells=>periods.some(period=>cells[period]?.requests);
    const line=(label,cells,className='')=>{const tr=document.createElement('tr');if(className)tr.className=className;const head=document.createElement('th');head.scope='row';head.textContent=label;tr.append(head);for(const period of periods){const cell=document.createElement('td');cell.textContent=usageCell(cells[period]);tr.append(cell);}return tr;};
    const rows=$('#usage-cost-rows'),foot=$('#usage-cost-total'),shown=(data?.rows||[]).filter(used);rows.replaceChildren();foot.replaceChildren();
    for(const row of shown){rows.append(line(row.label,row));for(const part of row.parts||[])if(used(part))rows.append(line(part.label,part,'usage-part'));}
    if(shown.length)foot.append(line('合计',data.total,'usage-total'));
    $('#usage-costs').hidden=!shown.length;$('#usage-empty').hidden=!data||shown.length>0;
    const models=$('#usage-model-rows'),list=data?.models||[];models.replaceChildren();
    for(const item of list){
      const tr=document.createElement('tr'),name=document.createElement('th'),count=document.createElement('td'),amount=document.createElement('td'),cost=document.createElement('td');
      name.scope='row';name.textContent=shortModel(item.model);name.title=item.model;count.textContent=String(item.requests);
      amount.textContent=item.images?`画了 ${item.images} 张`:item.bytes?`念了 ${usageTokens(item.bytes)} 字节`:item.seconds?`听了 ${item.seconds} 秒`:`入 ${usageTokens(item.input+item.cached)} · 出 ${usageTokens(item.output)}`;cost.textContent=item.priced?(item.seconds&&!(item.cost>0)?'免费':usageMoney(item.cost)):'没有标价';
      tr.append(name,count,amount,cost);models.append(tr);
    }
    $('#usage-models').hidden=!list.length;$('#usage-models-empty').hidden=!data||list.length>0;
    const notes=$('#usage-notes');notes.replaceChildren();
    if(data){
      const add=text=>{const item=document.createElement('li');item.textContent=text;notes.append(item);};
      if(list.some(item=>item.priced))add(`按官网标价估算（硅基流动 ${data.priceDate} 的价格），以硅基流动账单为准。`);
      if(list.some(item=>item.priced&&(item.bytes||item.seconds)))add(`她说话按念的文字的 UTF-8 字节计费（一个汉字 3 字节，${data.speechPriceDate||'2026-10-09'} 的价格是每千字节 0.05 元），念过的再听不花钱、不记在这里；语音输入免费。`);
      if(data.notes?.upper)add('有缓存命中的 token 也按输入价算，这部分是按上限估的。');
      if(data.notes?.noUsage)add(`本月另有 ${data.notes.noUsage} 次请求没拿到用量（比如中途停止的），只记了次数，没算进花费。`);
      if(data.notes?.unpriced?.length)add(`${data.notes.unpriced.map(shortModel).join('、')} 没有标价，只记 token 数。`);
    }
  }
  $('#usage-refresh').addEventListener('click',()=>{void loadUsage({refresh:true}).catch(()=>{});});
  renderUsage();
  // 打开记忆页；highlight 是要标出的几条记忆的 id（从回复下面的小字点进来时）。
  function openMemory(highlight=[]){memoryState.highlight=(Array.isArray(highlight)?highlight:[]).filter(id=>typeof id==='string'&&id);openSettings('memory');}
  const cleanMemoryItem=item=>item&&typeof item.id==='string'&&typeof item.content==='string'?{id:item.id,content:item.content,category:MEMORY_LABELS[item.category]?item.category:'other',origin:['manual','onboarding'].includes(item.origin)?item.origin:'auto',source:item.source&&typeof item.source==='object'&&item.source.conversationId?{conversationId:String(item.source.conversationId),exists:item.source.exists===true,title:String(item.source.title||'')}:null,createdAt:Number(item.createdAt)||0,updatedAt:Number(item.updatedAt)||0,when:/^\d{4}-\d{2}-\d{2}$/.test(item.when)?item.when:null,followUp:['due','asked','later'].includes(item.followUp)?item.followUp:null}:null;
  function fillMemory(data){
    memoryState.loaded=true;memoryState.enabled=data.enabled!==false;memoryState.items=(Array.isArray(data.items)?data.items:[]).map(cleanMemoryItem).filter(Boolean);
    memoryState.prompt=data.prompt&&typeof data.prompt==='object'?{chars:Number(data.prompt.chars)||0,omitted:Number(data.prompt.omitted)||0}:null;memoryState.limits=data.limits||null;
    if(memoryState.editing&&!memoryState.items.some(item=>item.id===memoryState.editing.id)){memoryState.editing=null;memoryEditRow=null;}
    if(!memoryState.items.length){memoryState.confirmClear=false;memoryState.armed=false;}
    memoryState.tidy=cleanTidy(data.tidy);memoryState.backups=(Array.isArray(data.backups)?data.backups:[]).filter(item=>item&&/^\d{8}-\d{6}$/.test(item.name)).map(item=>({name:item.name,at:Number(item.at)||0,count:Number(item.count)||0}));
    if(memoryState.restoring&&!memoryState.backups.some(item=>item.name===memoryState.restoring)){memoryState.restoring=null;memoryState.restoreArmed=false;}
    // 从“她记住了”的“改一下”打开时：读到以后直接修改那一条。
    if(memoryState.editAfterLoad){const id=memoryState.editAfterLoad;memoryState.editAfterLoad=null;if(memoryState.items.some(item=>item.id===id))queueMicrotask(()=>beginMemoryEdit(id));}
    renderMemory();
  }
  // 上一次定期整理：哪天、合并、更新、归档了几条，整理前的备份叫什么。
  const cleanTidy=value=>value&&typeof value==='object'&&Number(value.lastAt)>0?{lastAt:Number(value.lastAt),merged:Number(value.result?.merged)||0,updated:Number(value.result?.updated)||0,archived:Number(value.result?.archived)||0}:null;
  async function loadMemory(){
    if(!isLocalPage||!connection.csrfToken){memoryState.error='连接本地服务后才能查看记忆。';renderMemory();throw new Error(memoryState.error);}
    memoryState.loading=true;memoryState.error='';renderMemory();
    try{
      const data=await historyRead('/api/memory');fillMemory(data);
      const marked=Array.from(memoryList.children).find(row=>memoryState.highlight.includes(row.dataset.id));marked?.scrollIntoView?.({block:'nearest'});
      return data;
    }catch(error){memoryState.error=error.status?error.message:'记忆暂时读不出来，请确认本地服务仍在运行。';memoryNotice(memoryState.error,'error');throw error;}
    finally{memoryState.loading=false;renderMemory();}
  }
  // 新增、修改、删除和清空都走这里：一次只做一件事，成功后按服务端返回的列表重画。inline 的错误显示在那一行里。
  async function changeMemory(route,body,done,{inline=false}={}){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改记忆。');memoryNotice(error.message,'error');throw error;}
    if(memoryState.busy)throw new Error('上一个操作还没完成，请稍候。');
    memoryState.busy=true;memoryState.error='';memoryNotice('');renderMemory();
    try{const data=await historyWrite(route,body);fillMemory(data);if(done)memoryNotice(done,'ready');return data;}
    catch(error){memoryState.error=error.message||'没有完成，请稍后重试。';if(!inline)memoryNotice(memoryState.error,'error');throw error;}
    finally{memoryState.busy=false;renderMemory();}
  }
  async function addMemory(content,category='other'){
    const text=String(content??'').trim();
    if(!text){memoryNotice('先写下要记住的内容。','error');throw new Error('先写下要记住的内容。');}
    return changeMemory('/api/memory/add',{content:text,category:MEMORY_LABELS[category]?category:'other'},'已添加。');
  }
  const updateMemory=(id,{content,category}={})=>changeMemory('/api/memory/update',{id,...(content!==undefined?{content:String(content)}:{}),...(category!==undefined?{category}:{})},'已保存。');
  async function deleteMemory(id){
    const at=memoryState.items.findIndex(item=>item.id===id);
    const data=await changeMemory('/api/memory/delete',{id},'已删除。');
    // 删掉后焦点落到原位置的下一条，列表空了就回到添加框。
    const rows=Array.from(memoryList.children),next=rows[Math.min(Math.max(at,0),rows.length-1)];
    (next?next.querySelector('.memory-delete'):$('#memory-add-input')).focus({preventScroll:true});
    return data;
  }
  const clearMemory=()=>changeMemory('/api/memory/clear',{all:true},'已清空全部记忆。');
  // 总开关就是 config.env 里的 MEMORY，经设置接口保存；只改这一项，不动“模型和服务”页里还没保存的内容。
  async function setMemoryEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');memoryNotice(error.message,'error');throw error;}
    if(memoryState.busy)throw new Error('上一个操作还没完成，请稍候。');
    memoryState.busy=true;memoryState.error='';memoryNotice('');renderMemory();
    try{
      const data=await historyWrite('/api/settings',{changes:{MEMORY:value===true?'on':'off'}});
      memoryState.enabled=data.settings?.MEMORY!=='off';connection.memory=memoryState.enabled;if(settingsState.values&&data.settings?.MEMORY)settingsState.values.MEMORY=data.settings.MEMORY;
      memoryNotice(memoryState.enabled?'已打开长期记忆：之后的对话会记下关于你的事，并在聊天时用上。':'已关闭长期记忆：不再记录新内容，已有的记忆也不会带进对话。','ready');
      return data;
    }catch(error){memoryState.error=error.message||'没有保存成功，请稍后重试。';memoryNotice(memoryState.error,'error');throw error;}
    finally{memoryState.busy=false;renderMemory();}
  }
  // 原地修改一条：节点建好后一直复用到这次修改结束，输入内容、光标和输入法组合都不受重画影响。
  function beginMemoryEdit(id){
    const item=memoryState.items.find(entry=>entry.id===id);if(!item||memoryState.busy)return false;
    memoryState.editing={id,value:item.content,category:item.category,error:''};memoryEditRow=null;memoryState.confirmClear=false;memoryState.armed=false;renderMemory();
    memoryEditRow?.parts.input.focus({preventScroll:true});return true;
  }
  function focusMemoryRow(id){Array.from(memoryList.children).find(row=>row.dataset.id===id)?.querySelector('.memory-edit')?.focus({preventScroll:true});}
  function cancelMemoryEdit(){const edit=memoryState.editing;if(!edit||memoryState.busy)return false;memoryState.editing=null;memoryEditRow=null;renderMemory();focusMemoryRow(edit.id);return true;}
  async function commitMemoryEdit(){
    const edit=memoryState.editing;if(!edit||memoryState.busy)return null;
    const content=String(edit.value??'').trim();if(!content){edit.error='记忆内容不能为空。';syncMemoryEdit();publish();return null;}
    try{const data=await changeMemory('/api/memory/update',{id:edit.id,content,category:edit.category},'已保存。',{inline:true});if(memoryState.editing===edit){memoryState.editing=null;memoryEditRow=null;renderMemory();focusMemoryRow(edit.id);}return data;}
    catch(error){if(memoryState.editing===edit){edit.error=error.message||'没有保存成功，请稍后重试。';syncMemoryEdit();publish();}return null;}
  }
  // 清空全部：先变成确认条，稍等片刻红色的“清空”才可点，防止双击误清；点取消或关掉对话框就放弃。
  // 设置窗口的高度是固定的，确认条出现在分页的滚动区里，滚到看得见的地方。
  function beginClearMemory(){
    if(memoryState.busy||!memoryState.items.length)return false;
    const token={};memoryState.confirmClear=true;memoryState.armed=false;memoryState.clearToken=token;renderMemory();$('#memory-clear-no').focus({preventScroll:true});$('#memory-clear-confirm').scrollIntoView?.({block:'nearest'});
    setTimeout(()=>{if(memoryState.confirmClear&&memoryState.clearToken===token){memoryState.armed=true;renderMemory();}},450);return true;
  }
  function cancelClearMemory(){if(!memoryState.confirmClear||memoryState.busy)return false;memoryState.confirmClear=false;memoryState.armed=false;renderMemory();$('#memory-clear').focus({preventScroll:true});return true;}
  async function confirmClearMemory(){
    if(!memoryState.confirmClear||!memoryState.armed||memoryState.busy)return null;
    try{return await clearMemory();}catch{return null;}
    finally{memoryState.confirmClear=false;memoryState.armed=false;renderMemory();$('#memory-add-input').focus({preventScroll:true});}
  }
  const memoryDate=value=>{const date=new Date(value);return value>0&&Number.isFinite(date.getTime())?(date.getFullYear()+'年'+(date.getMonth()+1)+'月'+date.getDate()+'日'):'';};
  function openMemorySource(id){if(!validSessionId(id))return;requestCloseSettings(()=>void openHistory(id));}
  function memoryRow(item){
    const row=document.createElement('li');row.className='memory-item'+(memoryState.highlight.includes(item.id)?' highlight':'');row.dataset.id=item.id;
    const main=document.createElement('div');main.className='memory-item-main';
    const category=document.createElement('span');category.className='memory-category';category.textContent=MEMORY_LABELS[item.category]||'其他';
    const text=document.createElement('p');text.className='memory-content';text.textContent=item.content;
    // 来源：来自哪段对话（还在的可以点开），对话删掉了就写明；页面里手动加的写“手动添加”。后面是最近更新的日期。
    const source=document.createElement('p');source.className='memory-source';const when=memoryDate(item.updatedAt),tail=when?' · '+when:'';
    if(item.source&&item.source.exists){const open=document.createElement('button');open.type='button';open.className='memory-source-link';open.textContent='《'+(item.source.title||'未命名的对话')+'》';open.title='打开这段对话';open.addEventListener('click',()=>openMemorySource(item.source.conversationId));source.append('来自 ',open,tail);}
    else source.textContent=(item.source?'来源对话已删除':item.origin==='manual'?'手动添加':item.origin==='onboarding'?'第一次见面时告诉她的':'来源不明')+tail;
    main.append(category,text,source);
    const actions=document.createElement('div');actions.className='memory-item-actions';
    const edit=document.createElement('button');edit.type='button';edit.className='memory-action memory-edit';edit.innerHTML=ICON_EDIT;edit.title='修改这条记忆';edit.setAttribute('aria-label','修改记忆：'+item.content);edit.disabled=memoryState.busy;edit.addEventListener('click',()=>beginMemoryEdit(item.id));
    const remove=document.createElement('button');remove.type='button';remove.className='memory-action memory-delete';remove.innerHTML=ICON_TRASH;remove.title='删除这条记忆';remove.setAttribute('aria-label','删除记忆：'+item.content);remove.disabled=memoryState.busy;remove.addEventListener('click',()=>{void deleteMemory(item.id).catch(()=>{});});
    actions.append(edit,remove);row.append(main,actions);return row;
  }
  function memoryEditNode(item){
    const edit=memoryState.editing,row=document.createElement('li');row.className='memory-item editing';row.dataset.id=item.id;
    const input=document.createElement('textarea');input.className='memory-input memory-edit-input';input.rows=2;input.maxLength=200;input.value=edit.value;input.setAttribute('aria-label','修改这条记忆');
    const category=document.createElement('select');category.className='memory-select memory-edit-category';category.setAttribute('aria-label','分类');
    for(const [value,label] of Object.entries(MEMORY_LABELS)){const option=document.createElement('option');option.value=value;option.textContent=label;category.append(option);}
    category.value=edit.category;
    const error=document.createElement('p');error.className='memory-edit-error';error.setAttribute('role','alert');error.hidden=true;
    const buttons=document.createElement('div');buttons.className='memory-edit-buttons';
    const cancel=document.createElement('button');cancel.type='button';cancel.className='history-text-button memory-edit-cancel';cancel.textContent='取消';
    const save=document.createElement('button');save.type='button';save.className='history-text-button primary memory-edit-save';save.textContent='保存';
    input.addEventListener('input',()=>{edit.value=input.value;if(edit.error)edit.error='';syncMemoryEdit();publish();});
    // Esc 只取消这次修改，不关对话框；Enter 保存，Shift+Enter 换行。
    input.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();cancelMemoryEdit();}else if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();void commitMemoryEdit();}});
    category.addEventListener('change',()=>{edit.category=category.value;publish();});
    cancel.addEventListener('click',()=>cancelMemoryEdit());save.addEventListener('click',()=>{void commitMemoryEdit();});
    buttons.append(cancel,save);row.append(input,category,error,buttons);row.parts={input,category,error,cancel,save};
    memoryEditRow=row;syncMemoryEdit();return row;
  }
  function syncMemoryEdit(){
    const edit=memoryState.editing,parts=memoryEditRow?.parts;if(!edit||!parts)return;
    const busy=memoryState.busy;parts.input.disabled=busy;parts.category.disabled=busy;parts.cancel.disabled=busy;parts.save.disabled=busy||!String(edit.value??'').trim();
    parts.save.textContent=busy?'保存中…':'保存';parts.error.textContent=edit.error||'';parts.error.hidden=!edit.error;
  }
  function renderMemoryList(){
    const state=memoryState,nodes=state.items.map(item=>state.editing?.id===item.id?(memoryEditRow||memoryEditNode(item)):memoryRow(item));
    // 正在修改的那一行不离开文档：只替换它前后的节点。
    const keep=memoryEditRow&&nodes.includes(memoryEditRow)&&Array.from(memoryList.children).includes(memoryEditRow)?memoryEditRow:null;
    if(keep){for(const child of Array.from(memoryList.children))if(child!==keep)child.remove();const index=nodes.indexOf(keep);for(const node of nodes.slice(0,index))memoryList.insertBefore(node,keep);for(const node of nodes.slice(index+1))memoryList.append(node);}
    else memoryList.replaceChildren(...nodes);
    memoryList.hidden=!nodes.length;syncMemoryEdit();
  }
  function renderMemory(){
    const state=memoryState,busy=state.busy||state.loading,count=state.items.length;
    const toggle=$('#memory-toggle');toggle.setAttribute('aria-checked',String(state.enabled));toggle.disabled=busy||!state.loaded;$('#memory-toggle-text').textContent=state.enabled?'已开启':'已关闭';
    $('#memory-page').classList.toggle('memory-off',!state.enabled);
    $('#memory-intro').textContent=state.enabled?'开着时，每轮对话结束后祢豆子会在后台记下关于你的事，所有对话共用，以后聊天时自然用上。也可以直接在聊天里说“记住……”或“忘掉……”。':'已关闭：不会记录新的内容，已有的记忆也不会带进对话。下面的记忆仍然可以查看、修改和删除。';
    for(const id of ['#memory-add-input','#memory-add-category','#memory-add-button'])$(id).disabled=busy||!state.loaded;
    $('#memory-count').textContent=state.loaded?'共 '+count+' 条':'';
    const empty=$('#memory-empty');empty.hidden=state.loaded&&count>0;
    empty.textContent=state.loaded?'还没有记忆。和祢豆子聊天时，她会记下关于你的事；也可以在上面手动添加。':state.loading?'正在读取记忆…':state.error||'打开这一页时会读取记忆。';
    const limit=state.limits?.promptChars||3000,omitted=state.prompt?.omitted||0,budget=$('#memory-budget');
    budget.textContent=state.loaded&&count?'每轮对话最多带约 '+limit+' 字的记忆'+(omitted?'；现在放不下全部（多出约 '+omitted+' 条），个人信息总会带上，其余的按和你那句话的相关程度、新近程度挑':'，放得下时全部带上')+'。':'';budget.hidden=!budget.textContent;
    renderMemoryTidy();
    const confirming=state.confirmClear;
    $('#memory-clear').hidden=confirming||!count;$('#memory-clear').disabled=busy;
    $('#memory-clear-confirm').hidden=!confirming;$('#memory-clear-text').textContent=confirming?'清空全部 '+count+' 条记忆？清空后无法恢复。':'';
    $('#memory-clear-yes').disabled=busy||!state.armed;$('#memory-clear-yes').textContent=busy&&confirming?'清空中…':'清空';$('#memory-clear-no').disabled=busy;
    renderMemoryList();publish();
  }
  // 定期整理：她每天最多整理一次（合并重复的、更新过时的、把过去了的近况安排归档）。这里写上一次整理了什么，下面列出整理前的备份，
  // 每份可以“恢复到这一份”：先变成确认条，稍等片刻才能点，恢复之前服务端会先把现在的记忆也备份一份。
  function backupTime(value){const date=new Date(value);return value>0&&Number.isFinite(date.getTime())?(date.getMonth()+1)+'月'+date.getDate()+'日 '+String(date.getHours()).padStart(2,'0')+':'+String(date.getMinutes()).padStart(2,'0'):'';}
  function renderMemoryTidy(){
    const state=memoryState,box=$('#memory-tidy'),tidy=state.tidy,list=$('#memory-backups');
    box.hidden=!state.loaded||(!tidy&&!state.backups.length);
    const done=tidy?[tidy.merged?'合并了 '+tidy.merged+' 条重复的':'',tidy.updated?'更新了 '+tidy.updated+' 条':'',tidy.archived?'把 '+tidy.archived+' 件过去的事收进了小本子的“已经过去的事”':''].filter(Boolean):[];
    $('#memory-tidy-text').textContent=tidy?'她每天最多整理一次记忆。上一次是 '+backupTime(tidy.lastAt)+'：'+(done.length?done.join('，'):'没有要改的')+'。'+(state.backups.length?'每次改动前都会备份，下面是最近的几份：':''):'她每天最多整理一次记忆（合并重复的、更新过时的、把过去了的近况安排归档），改动前都会备份：';
    list.replaceChildren(...state.backups.map(item=>{
      const row=document.createElement('li');row.className='memory-backup';row.dataset.name=item.name;
      const text=document.createElement('span');text.className='memory-backup-text';
      const confirming=state.restoring===item.name;
      text.textContent=confirming?'恢复到 '+backupTime(item.at)+' 那份（'+item.count+' 条）？现在的记忆会先备份一份。':backupTime(item.at)+' 整理前 · '+item.count+' 条';
      row.append(text);
      if(confirming){
        const yes=document.createElement('button');yes.type='button';yes.className='history-text-button primary memory-backup-yes';yes.textContent=state.busy?'恢复中…':'恢复';yes.disabled=state.busy||!state.restoreArmed;yes.addEventListener('click',()=>{void restoreMemoryBackup(item.name).catch(()=>{});});
        const no=document.createElement('button');no.type='button';no.className='history-text-button memory-backup-no';no.textContent='取消';no.disabled=state.busy;no.addEventListener('click',()=>cancelRestoreBackup());
        row.append(yes,no);
      }else{const go=document.createElement('button');go.type='button';go.className='history-text-button memory-backup-restore';go.textContent='恢复到这一份';go.disabled=state.busy;go.addEventListener('click',()=>beginRestoreBackup(item.name));row.append(go);}
      return row;
    }));
    list.hidden=!state.backups.length;
  }
  function beginRestoreBackup(name){
    if(memoryState.busy||!memoryState.backups.some(item=>item.name===name))return false;
    const token={};memoryState.restoring=name;memoryState.restoreArmed=false;memoryState.restoreToken=token;renderMemory();
    setTimeout(()=>{if(memoryState.restoring===name&&memoryState.restoreToken===token){memoryState.restoreArmed=true;renderMemory();}},450);return true;
  }
  function cancelRestoreBackup(){if(!memoryState.restoring||memoryState.busy)return false;memoryState.restoring=null;memoryState.restoreArmed=false;renderMemory();return true;}
  async function restoreMemoryBackup(name){
    if(memoryState.restoring!==name||!memoryState.restoreArmed||memoryState.busy)return null;
    try{const at=memoryState.backups.find(item=>item.name===name)?.at;return await changeMemory('/api/memory/restore-backup',{name},'已经恢复到 '+backupTime(at)+' 整理前的样子；恢复之前的记忆也备份了一份。');}
    finally{memoryState.restoring=null;memoryState.restoreArmed=false;renderMemory();}
  }
  $('#memory-toggle').addEventListener('click',()=>{void setMemoryEnabled(!memoryState.enabled).catch(()=>{});});
  $('#memory-add').addEventListener('submit',event=>{event.preventDefault();const input=$('#memory-add-input');void addMemory(input.value,$('#memory-add-category').value).then(()=>{input.value='';input.focus({preventScroll:true});},()=>{});});
  $('#memory-add-input').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();$('#memory-add').requestSubmit?.();}});
  $('#memory-clear').addEventListener('click',()=>beginClearMemory());
  $('#memory-clear-no').addEventListener('click',()=>cancelClearMemory());
  $('#memory-clear-yes').addEventListener('click',()=>{void confirmClearMemory();});
  // 关掉对话框时放弃清空确认和没保存的修改。
  connectionDialog.addEventListener('close',()=>{if(memoryState.busy)return;memoryState.confirmClear=false;memoryState.armed=false;if(memoryState.editing){memoryState.editing=null;memoryEditRow=null;}renderMemory();});
  // 回复下面的一行小字：这一轮记下、更新或忘掉了哪些记忆，每种最多列三条。
  function memoryNoteText(changes){
    const list=op=>changes.filter(change=>change.op===op).map(change=>change.content),join=items=>items.slice(0,3).join('；')+(items.length>3?' 等 '+items.length+' 条':'');
    const parts=[],added=list('add'),updated=list('update'),removed=list('delete');
    if(added.length)parts.push('记下了：'+join(added));if(updated.length)parts.push('更新了：'+join(updated));if(removed.length)parts.push('忘掉了：'+join(removed));
    return parts.join('　');
  }
  function renderMemoryNote(box,record){
    if(!box)return;box.record=record;
    const changes=record?.role==='assistant'&&Array.isArray(record.memory?.changes)?record.memory.changes.filter(change=>change&&typeof change.content==='string'&&['add','update','delete'].includes(change.op)):[];
    const text=changes.length?memoryNoteText(changes):'';box.hidden=!text;
    if(box.dataset.key===text)return;box.dataset.key=text;box.textContent=text;
    if(text){box.title='查看和管理记忆';box.setAttribute('aria-label',text+'。点一下打开记忆页');}else{box.removeAttribute('title');box.removeAttribute('aria-label');}
  }
  // 回复完成后，这一轮的记忆还在后台整理（视图里有 memoryPending）：等它结束（服务端最多等一分钟），有改动就重新读一次这段对话，
  // 回复下面就会出现那行小字；记忆页开着时一并刷新。每一轮只等一次。
  function watchMemory(id,runId){
    if(typeof runId!=='string'||!runId||memoryWaits.has(runId)||!isLocalPage||!connection.csrfToken)return;
    memoryWaits.add(runId);
    void (async()=>{
      try{
        const result=await historyRead('/api/memory/wait?runId='+encodeURIComponent(runId));
        if(!Array.isArray(result.changes)||!result.changes.length)return;
        showMemoryToasts(result.changes);
        if(connectionDialog.open&&memoryState.page==='memory'&&!memoryState.busy)void loadMemory().catch(()=>{});
        const state=conversations.get(aliases.get(id)||id);if(!state||state.pending)return;
        const epoch=state.epoch,data=await historyRead('/api/sessions/'+encodeURIComponent(state.id));
        if(!state.pending)storeSnapshot(state.id,data,{epoch});
      }catch{}finally{memoryWaits.delete(runId);}
    })();
  }
  // ---- “她记住了”的小提示 ----
  // 每轮的记忆整理新增或修改了记忆（watchMemory 等到的改动），输入框上方轻轻弹一句“她记住了：你喜欢草莓蛋糕”。一次一条，排着队（最多三条），
  // 8 秒后自己收起；鼠标停在上面、焦点在里面或者正在请求时不收。“不对，忘掉”：新记下的删掉，改过的改回改之前的样子（记忆小字里的 before）；
  // 忘掉以后按钮换成“撤销”，按服务端回的快照（removed / previous）放回去。“改一下”：打开设置的记忆页，直接修改这一条。忘掉了的改动没有就不弹。
  const memoryToast=$('#memory-toast'),MEMORY_TOAST_MS=8000,MEMORY_TOAST_QUEUE=3;
  // 记忆省略了主语：前面补上“你”或“你的”（“喜欢草莓蛋糕”→“你喜欢草莓蛋糕”，“名字叫小葵”→“你的名字叫小葵”）。
  const YOUR_WORDS=['名字','生日','家','老家','妈妈','爸爸','猫','狗','工作','公司','学校','专业','对象','男朋友','女朋友','老公','老婆','孩子','室友','同事','朋友'];
  function rememberedText(content){
    const text=String(content||'').trim();if(!text)return '';
    if(/^(对方|用户)/.test(text))return text.replace(/^(对方|用户)/,'你');
    if(/^(你|我|他|她|它)/.test(text))return text;
    return (YOUR_WORDS.some(word=>text.startsWith(word))?'你的':'你')+text;
  }
  // 从一轮的记忆改动里挑出要弹的：新增和修改，有标识和内容的；修改带着改之前的样子才能“忘掉”。
  function memoryToastItems(changes){
    return (Array.isArray(changes)?changes:[]).filter(change=>change&&['add','update'].includes(change.op)&&typeof change.id==='string'&&change.id&&typeof change.content==='string'&&change.content.trim())
      .map(change=>({id:change.id,op:change.op,content:change.content,category:MEMORY_LABELS[change.category]?change.category:'other',before:change.op==='update'&&change.before&&typeof change.before.content==='string'&&change.before.content.trim()?{content:change.before.content,category:MEMORY_LABELS[change.before.category]?change.before.category:null,when:/^\d{4}-\d{2}-\d{2}$/.test(change.before.when)?change.before.when:null,followUpOn:/^\d{4}-\d{2}-\d{2}$/.test(change.before.followUpOn)?change.before.followUpOn:null}:null,stage:'new',undo:null,error:''}));
  }
  function memoryToastText(item){
    if(!item)return '';
    if(item.error)return item.error;
    if(item.stage==='forgot')return item.op==='add'?'好，忘掉了：'+rememberedText(item.content):'好，改回原来的了：'+rememberedText(item.before?.content);
    if(item.stage==='restored')return '放回去了：'+rememberedText(item.content);
    return '她记住了：'+rememberedText(item.content);
  }
  function memoryToastSnapshot(){const item=memoryToastState.current;return item?{id:item.id,op:item.op,stage:item.stage,text:memoryToastText(item),busy:memoryToastState.busy,queued:memoryToastState.queue.length,canForget:item.stage==='new'&&(item.op==='add'||!!item.before),canUndo:item.stage==='forgot'&&!!item.undo}:null;}
  function showMemoryToasts(changes){
    const items=memoryToastItems(changes);if(!items.length)return 0;
    memoryToastState.queue.push(...items);memoryToastState.queue=memoryToastState.queue.slice(-MEMORY_TOAST_QUEUE);
    if(!memoryToastState.current)nextMemoryToast();else renderMemoryToast();
    return items.length;
  }
  function nextMemoryToast(){clearTimeout(memoryToastState.timer);memoryToastState.current=memoryToastState.queue.shift()||null;renderMemoryToast();armMemoryToast();}
  function armMemoryToast(){
    clearTimeout(memoryToastState.timer);if(!memoryToastState.current)return;
    memoryToastState.timer=setTimeout(()=>{if(memoryToastState.busy||memoryToastState.hover||memoryToast.contains?.(document.activeElement)){armMemoryToast();return;}nextMemoryToast();},MEMORY_TOAST_MS);
  }
  function closeMemoryToast(){if(!memoryToastState.current)return false;memoryToastState.queue=[];nextMemoryToast();return true;}
  // 小提示放在输入框（有快捷回复时是快捷回复）上面 10 像素。
  function placeMemoryToast(){if(memoryToast.hidden)return;const top=(quickBox.hidden?composer:quickBox).getBoundingClientRect().top;memoryToast.style.bottom=Math.max(12,Math.round(innerHeight-top)+10)+'px';}
  function renderMemoryToast(){
    const item=memoryToastState.current,busy=memoryToastState.busy;memoryToast.hidden=!item;
    if(item){
      placeMemoryToast();
      $('#memory-toast-text').textContent=memoryToastText(item);memoryToast.dataset.stage=item.stage;memoryToast.classList.toggle('error',!!item.error);
      const forget=$('#memory-toast-forget'),change=$('#memory-toast-edit'),undo=$('#memory-toast-undo');
      forget.hidden=item.stage!=='new'||(item.op==='update'&&!item.before);change.hidden=item.stage!=='new';undo.hidden=!(item.stage==='forgot'&&item.undo);
      forget.disabled=busy;change.disabled=busy;undo.disabled=busy;
    }
    publish();
  }
  async function forgetRemembered(){
    const item=memoryToastState.current;if(!item||item.stage!=='new'||memoryToastState.busy||(item.op==='update'&&!item.before))return null;
    if(!isLocalPage||!connection.csrfToken){item.error='本地服务未连接，暂时不能修改记忆。';renderMemoryToast();return null;}
    memoryToastState.busy=true;item.error='';renderMemoryToast();
    try{
      const data=item.op==='add'?await historyWrite('/api/memory/delete',{id:item.id}):await historyWrite('/api/memory/update',{id:item.id,content:item.before.content,...(item.before.category?{category:item.before.category}:{}),when:item.before.when,followUpOn:item.before.followUpOn});
      item.undo=(item.op==='add'?data.removed:data.previous)||null;item.stage='forgot';afterMemoryToastChange(data);return data;
    }catch(error){item.error=error.status===404?'这条记忆已经不在了。':(error.message||'没有忘掉，请稍后重试。');return null;}
    finally{memoryToastState.busy=false;renderMemoryToast();armMemoryToast();}
  }
  async function undoRemembered(){
    const item=memoryToastState.current;if(!item||item.stage!=='forgot'||!item.undo||memoryToastState.busy)return null;
    memoryToastState.busy=true;item.error='';renderMemoryToast();
    try{const data=await historyWrite('/api/memory/restore',{item:item.undo});item.stage='restored';afterMemoryToastChange(data);return data;}
    catch(error){item.error=error.message||'没有放回去，请稍后重试。';return null;}
    finally{memoryToastState.busy=false;renderMemoryToast();armMemoryToast();}
  }
  function editRemembered(){
    const item=memoryToastState.current;if(!item||item.stage!=='new'||memoryToastState.busy)return false;
    closeMemoryToast();memoryState.editAfterLoad=item.id;openMemory([item.id]);return true;
  }
  // 忘掉、撤销以后，开着的记忆页和小本子跟着刷新。
  function afterMemoryToastChange(data){if(connectionDialog.open&&memoryState.page==='memory'&&!memoryState.busy)fillMemory(data);if(notebookDialog?.open)void loadNotebookMemory().then(renderNotebook,()=>{});}
  $('#memory-toast-forget').addEventListener('click',()=>{void forgetRemembered();});
  $('#memory-toast-undo').addEventListener('click',()=>{void undoRemembered();});
  $('#memory-toast-edit').addEventListener('click',()=>editRemembered());
  $('#memory-toast-close').addEventListener('click',()=>closeMemoryToast());
  memoryToast.addEventListener('pointerenter',()=>{memoryToastState.hover=true;});
  memoryToast.addEventListener('pointerleave',()=>{memoryToastState.hover=false;});
  memoryToast.hidden=true;
  // ---- 快捷回复 ----
  // 她说完一条以后（分条回复全部出来以后），输入框上方给两三个一点就发的回复：按本地的规则从她这条话和现在的人设挑，不另外请求模型，
  // 第一条对上的规则说了算。点一下就把这句发出去；“摸摸头”直接摸她的头（nezuko:pat，和点她的头顶一样），人物的动作关着时才把这句发出去。
  // 正在回答、草稿里有字、最后一条不是她说完的话、点过以后（同一条话不再出），或者设置里关掉了“快捷回复”（config.env 的 QUICK_REPLIES）时不出现。
  const quickBox=$('#quick-replies'),quickUsed=new Set();quickBox.hidden=true;
  // 规则：tail 是她这条话的最后一段（问句多在最后；问句只认问号和“吗”，句末的“呢”常常不是在问），cues 是 motion-engine.js 的 cuesFrom 认出的动作（讨摸头是 invite）。
  const QUICK_RULES=Object.freeze([
    {kind:'invite',test:(text,cues)=>cues.includes('invite')||/讨摸|摸摸(我的?)?头|摸摸我/.test(text),human:['摸摸头','乖～','嘿嘿'],demon:['摸摸头','抱抱','嗯嗯！']},
    {kind:'night',test:text=>/晚安|早点(睡|休息)|快去睡|去睡吧|睡觉吧|该睡了/.test(text),human:['晚安','再聊一会儿','还睡不着'],demon:['晚安','一起睡','再玩一会儿']},
    {kind:'help',test:text=>/```|掏出小纸条|^\s*(\d+[.、]|[-*] )\S/m.test(text)||Array.from(text).length>160,human:['谢谢！','讲简单一点','举个例子'],demon:['谢谢！','讲简单一点','摸摸头']},
    {kind:'meal',test:(text,cues,tail)=>/吃(饭|东西|过|了|晚饭|午饭|早饭)|饿/.test(tail)&&/[？?]|吗/.test(tail),human:['吃过了','还没吃','等会儿吃'],demon:['吃过了','还没','一起吃']},
    {kind:'tired',test:(text,cues,tail)=>/累|辛苦|难受|困/.test(tail)&&/[？?]|吗/.test(tail),human:['还好','有点累','累坏了'],demon:['还好','有点累','抱抱']},
    {kind:'day',test:(text,cues,tail)=>/怎么样|过得|开心|心情/.test(tail)&&/[？?]|吗/.test(tail),human:['挺好的','还行','不太好'],demon:['挺好的','还行','不太好']},
    {kind:'question',test:(text,cues,tail)=>/[？?]|吗[。！～~…]*$/.test(tail),human:['嗯嗯','还好','有点累'],demon:['嗯嗯','还好','有点累']},
  ]);
  const QUICK_DEFAULT=Object.freeze({human:['嗯嗯','然后呢？','哈哈'],demon:['嗯嗯！','摸摸头','然后呢？']});
  // 纯函数（页面控制器测试直接调它）：她的这条话和人设 → {kind, items:[{label, pat}]}。
  function quickRepliesFor(text,who='human'){
    const value=String(text||'').trim(),tail=value.split(/\n+/).filter(Boolean).at(-1)||'',voice=who==='demon'?'demon':'human';
    const cues=typeof window.NezukoMotion?.cuesFrom==='function'?window.NezukoMotion.cuesFrom(value).map(cue=>cue.name):[];
    const rule=value?QUICK_RULES.find(entry=>entry.test(value,cues,tail)):null,labels=rule?rule[voice]:QUICK_DEFAULT[voice];
    return {kind:rule?.kind||'default',items:labels.map(label=>({label,pat:label==='摸摸头'}))};
  }
  let quickState={key:'',kind:'',items:[],messageId:''};
  function quickTarget(){
    if(connection.quickReplies===false||responding||remoteBusy||viewLoading||String(field.value||'').trim())return null;
    const node=messages.children[messages.children.length-1],record=node?.record,id=record?.id||node?.dataset?.messageId||'';
    if(!record||record.role!=='assistant'||record.status!=='done'||!String(record.content||'').trim()||node.splitView?.typing||quickUsed.has(id))return null;
    return {record,id};
  }
  function syncQuickReplies(){
    const target=quickTarget(),result=target?quickRepliesFor(target.record.content,persona):{kind:'',items:[]};
    const key=target?JSON.stringify([target.id,persona,result.items.map(item=>item.label)]):'';
    if(key===quickState.key)return;
    quickState={key,kind:result.kind,items:result.items,messageId:target?.id||''};
    quickBox.replaceChildren(...result.items.map(item=>{const button=document.createElement('button');button.type='button';button.className='quick-reply'+(item.pat?' quick-pat':'');button.textContent=item.label;button.addEventListener('click',()=>{void chooseQuickReply(item.label);});return button;}));
    quickBox.hidden=!result.items.length;placeMemoryToast();
  }
  function quickSnapshot(){return {kind:quickState.kind,items:quickState.items.map(item=>item.label),visible:!quickBox.hidden,messageId:quickState.messageId};}
  async function chooseQuickReply(label){
    const item=quickState.items.find(entry=>entry.label===label);if(!item)return false;
    if(quickState.messageId)quickUsed.add(quickState.messageId);
    if(item.pat&&motionEnabled&&!reducedMotion.matches){window.dispatchEvent(new CustomEvent('nezuko:pat'));syncQuickReplies();publish();return true;}
    field.value=item.label;syncInput();
    await submitCurrent();return true;
  }
  // 设置“用量”页的“聊天里显示模型名和上下文用量”：config.env 的 CHAT_DETAILS（默认关），点一下只保存这一项，马上生效。关着时每条回复下面的模型名
  // 只跟着操作那一行出现，输入框下面的连接状态平时只是一个很淡的小点，上下文用量到了 70% 以上才出现（style.css 的“聊天界面少一点工具感”）。
  const detailsSwitch=$('#setting-CHAT_DETAILS'),detailsSetting={saving:false,notice:'',state:''};
  function renderChatDetails(){
    const on=connection.chatDetails===true;document.body.classList.toggle('chat-details',on);scheduleSuggestions();
    detailsSwitch.checked=on;detailsSwitch.disabled=detailsSetting.saving||!connection.csrfToken;
    syncStatusQuiet();renderContext(chatCount?stateFor().data?.context:null);publish();
  }
  function detailsNotice(text,state=''){detailsSetting.notice=String(text||'');detailsSetting.state=state;const box=$('#chat-details-result');box.textContent=detailsSetting.notice;box.dataset.state=state;publish();}
  async function setChatDetailsEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');detailsNotice(error.message,'error');renderChatDetails();throw error;}
    if(detailsSetting.saving){renderChatDetails();throw new Error('正在保存上一次的改动，请稍候。');}
    detailsSetting.saving=true;detailsNotice('正在保存…');renderChatDetails();
    try{
      const data=await historyWrite('/api/settings',{changes:{CHAT_DETAILS:value===true?'on':'off'}});
      connection.chatDetails=data.settings?.CHAT_DETAILS==='on';if(settingsState.values&&data.settings?.CHAT_DETAILS)settingsState.values.CHAT_DETAILS=data.settings.CHAT_DETAILS;
      detailsNotice(connection.chatDetails?'已打开：每条回复下面一直写着是哪个模型答的，输入框下面写着上下文用了多少和连接状态。':'已关闭：模型名只在鼠标移到消息上时出现，输入框下面平时只有一个小点。','ready');return data;
    }catch(error){detailsNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{detailsSetting.saving=false;renderChatDetails();}
  }
  detailsSwitch.addEventListener('change',()=>{void setChatDetailsEnabled(detailsSwitch.checked===true).catch(()=>{});});
  // 设置“她”这一页“她会做的事”里的“快捷回复”开关：就是 config.env 里的 QUICK_REPLIES，点一下只保存这一项，马上生效。
  const quickSwitch=$('#setting-QUICK_REPLIES'),quickSetting={saving:false,notice:'',state:''};
  function renderQuickSetting(){quickSwitch.checked=connection.quickReplies!==false;quickSwitch.disabled=quickSetting.saving||!connection.csrfToken;publish();}
  function quickNotice(text,state=''){quickSetting.notice=String(text||'');quickSetting.state=state;const box=$('#quick-replies-result');box.textContent=quickSetting.notice;box.dataset.state=state;publish();}
  async function setQuickRepliesEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');quickNotice(error.message,'error');renderQuickSetting();throw error;}
    if(quickSetting.saving){renderQuickSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    quickSetting.saving=true;quickNotice('正在保存…');renderQuickSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{QUICK_REPLIES:value===true?'on':'off'}});
      connection.quickReplies=data.settings?.QUICK_REPLIES!=='off';if(settingsState.values&&data.settings?.QUICK_REPLIES)settingsState.values.QUICK_REPLIES=data.settings.QUICK_REPLIES;
      quickNotice(connection.quickReplies?'已打开：她说完以后，输入框上方会有几个一点就发的回复。':'已关闭：不再显示快捷回复。','ready');return data;
    }catch(error){quickNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{quickSetting.saving=false;renderQuickSetting();}
  }
  quickSwitch.addEventListener('change',()=>{void setQuickRepliesEnabled(quickSwitch.checked===true).catch(()=>{});});
  // ---- 出错时用她的口吻 ----
  // 回复失败（status 为 error）时，回复下面先是她说的一句话，原来的说明（本地服务和 config.mjs 的 cleanError 给的，分类和重试都不变）收进“详细信息”。
  // 按说明里的词认是哪一类，认不出的用笼统的那句；重试还是那个“重试这条消息”按钮，页面不会自己重发。
  const ERROR_KINDS=Object.freeze([['auth',/API Key|密钥/],['forbidden',/拒绝访问/],['quota',/额度|过于频繁/],['model',/找不到这个接口或模型/],['timeout',/超时/],['context',/上下文/],['network',/无法连接|连接失败|网络|本地服务|接收状态未知|断开/]]);
  const ERROR_VOICES=Object.freeze({
    human:{auth:'中转站说钥匙不对，不让我进门……去设置的“模型和服务”里看看 API Key 吧。',forbidden:'中转站不让我用这个模型……看看密钥能不能用它吧。',quota:'中转站说我们问得太勤了，或者额度不够了……歇一会儿再试试好吗？',model:'中转站说找不到这个模型……去设置的“模型和服务”里核对一下模型名和地址吧。',timeout:'中转站太慢了，这次没等到回答……点一下“重试这条消息”，我再试一次哦。',context:'这段对话太长了，我有点记不过来了……开一段新的对话好不好？',network:'网好像不太好，没连上……点一下“重试这条消息”，我再试一次哦。',other:'出了一点小问题，没能回答你……点一下“重试这条消息”，我再试一次哦。'},
    demon:{auth:'钥匙…不对。（摇摇头）去设置…看看。',forbidden:'不让…用。（歪头）看看钥匙…',quota:'问太快了…歇一会儿。（拉拉你的袖子）',model:'找不到…模型。（歪头）去设置…看看。',timeout:'等不到…（揉揉眼睛）再试一次？',context:'太长了…记不住。（摇摇头）新的对话？',network:'网…不好。（歪头）再试一次？',other:'嗯…出错了。（低下头）再试一次？'},
  });
  // 显示着的出错那几行：换人设时换成她现在的口吻。
  const errorNotes=new Set();
  function errorVoice(note,who='human'){const text=String(note||''),kind=(ERROR_KINDS.find(([,pattern])=>pattern.test(text))||['other'])[0];return {kind,line:ERROR_VOICES[who==='demon'?'demon':'human'][kind]};}
  // ---- 小本子 ----
  // 顶栏的“小本子”打开一个像日记本的对话框，四页：“她的日记”“她记得的事”“提醒和待办”和“我们的回忆”（见上面那一节）。日记来自 GET /api/diary：聊过天的每一天一篇，本地服务按 DIARY
  // 的开关一次写一篇。打开小本子时请它补写最近 7 天里缺的（POST /api/diary/fill {scope:'week'}），写的时候每 2 秒读一次，写好一篇显示一篇；
  // 打开页面 20 秒后、页面空闲时，请它补写昨天那篇（scope:'yesterday'，这台浏览器每天只问一次）。每篇可以删掉，也可以让她重写；日记关着时
  // 不写、不发请求，已经写的可以一键清空。记忆来自 GET /api/memory，按分类列出；记忆关着时说明原因，管理还是去设置的记忆页。
  const notebookDialog=$('#notebook'),diaryList=$('#diary-list'),notebookMemoryList=$('#notebook-memory-list');
  const diaryAskedKey='nezuko-diary-asked',DIARY_POLL=2000,DIARY_IDLE=20000,DIARY_PERSONA={human:'人类时期写的',demon:'鬼时期写的'};
  const WEEK=['星期日','星期一','星期二','星期三','星期四','星期五','星期六'];
  const diaryDay=date=>{const [year,month,day]=String(date).split('-').map(Number);return month+'月'+day+'日 '+WEEK[new Date(year,month-1,day).getDay()];};
  const pageDate=()=>{const date=new Date();return date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');};
  const dates=value=>(Array.isArray(value)?value:[]).filter(date=>typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date));
  const cleanDiaryView=data=>({loaded:true,enabled:data?.enabled!==false,today:typeof data?.today==='string'?data.today:'',entries:(Array.isArray(data?.entries)?data.entries:[]).filter(entry=>entry&&typeof entry.text==='string'&&dates([entry.date]).length).map(entry=>({date:entry.date,persona:entry.persona==='demon'?'demon':'human',text:entry.text,createdAt:Number(entry.createdAt)||0})),pending:dates(data?.pending),failed:dates(data?.failed)});
  function notebookSnapshot(){const state=notebookState;return {open:!!notebookDialog?.open,page:state.page,loading:state.loading,busy:state.busy,error:state.error,diary:{loaded:state.diary.loaded,enabled:state.diary.enabled,today:state.diary.today,entries:state.diary.entries.map(entry=>({...entry})),pending:[...state.diary.pending],failed:[...state.diary.failed]},memory:{loaded:state.memory.loaded,enabled:state.memory.enabled,count:state.memory.items.length,archive:state.memory.archive.map(item=>({...item}))},moments:{loaded:state.moments.loaded,count:state.moments.items.length,hidden:state.moments.hidden.length,adding:state.moments.adding,busy:state.moments.busy,items:state.moments.items.map(item=>({...item,...(item.from?{from:{...item.from}}:{})}))},drawings:{loaded:state.drawings.loaded,loading:state.drawings.loading,error:state.drawings.error,count:state.drawings.items.length,total:state.drawings.total,more:!!state.drawings.next,items:state.drawings.items.map(item=>({...item}))},confirmingClear:state.confirmClear,clearArmed:state.armed};}
  // 五页：她的日记、她记得的事、提醒和待办、我们的回忆、她画的画（翻到后三页时再问一次本地服务；她画的画每次翻开小本子读一次）。
  const NOTEBOOK_PAGES=Object.freeze(['diary','memory','reminders','moments','drawings']);
  function setNotebookPage(page){
    notebookState.page=NOTEBOOK_PAGES.includes(page)?page:'diary';renderNotebook();
    if(notebookState.page==='reminders')void loadReminders();
    if(notebookState.page==='moments'&&notebookDialog.open)void loadMoments().then(renderNotebook,()=>{});
    if(notebookState.page==='drawings'&&notebookDialog.open&&notebookState.drawings.opened!==notebookState.opened)void loadDrawings();
  }
  async function loadNotebookMemory(){
    const data=await historyRead('/api/memory');
    notebookState.memory={loaded:true,enabled:data.enabled!==false,items:(Array.isArray(data.items)?data.items:[]).map(cleanMemoryItem).filter(Boolean),archive:(Array.isArray(data.archive)?data.archive:[]).filter(item=>item&&typeof item.content==='string'&&item.content.trim()).map(item=>({id:String(item.id||''),content:item.content,when:/^\d{4}-\d{2}-\d{2}$/.test(item.when)?item.when:null,archivedAt:Number(item.archivedAt)||0}))};
  }
  // ---- 我们的回忆 ----
  // 小本子第四页：GET /api/moments 给的时间线，按发生的先后，每条有日子、种类、标题和一句话细节，可以“藏起来”或“删掉”；藏起来的收在下面，
  // 点“看看藏起来的 N 条”展开，可以放回来。“记下这一刻”在纸上展开一个小表单（这一刻是什么、一句话细节），记下后马上出现在时间线上。
  // 翻开小本子和翻到这一页时各读一次。没有回忆时纸上写一句温柔的提示（按她现在的样子说），本子的大小不变。
  const momentTitle=$('#moment-title'),momentDetail=$('#moment-detail');
  const MOMENTS_EMPTY=Object.freeze({human:'还没有回忆呢。我们一起走过的时刻，我会慢慢记在这里；你也可以点下面的“记下这一刻”。',demon:'还…空空的。（在小本子上画了一颗小星星）一起…慢慢写。'});
  // 来自一段对话的（好消息、从消息记进回忆的）带着那段对话（conversationId，从消息记的还有 messageId）和它现在的标题、还在不在（from）。
  const cleanMoment=item=>item&&typeof item.id==='string'&&typeof item.title==='string'&&item.title&&dates([item.date]).length?{id:item.id,kind:String(item.kind||''),label:String(item.label||''),date:item.date,title:item.title,detail:typeof item.detail==='string'?item.detail:'',hidden:item.hidden===true,...(validSessionId(item.conversationId)?{conversationId:item.conversationId,...(typeof item.messageId==='string'&&/^[-a-zA-Z0-9_]{1,128}$/.test(item.messageId)?{messageId:item.messageId}:{}),from:{title:String(item.from?.title||'').slice(0,120),exists:item.from?.exists!==false}}:{}),...(validUploadId(item.image)&&/\.(png|jpg|webp)$/.test(item.image)?{image:item.image}:{})}:null;
  const cleanMomentsView=data=>({items:(Array.isArray(data?.items)?data.items:[]).map(cleanMoment).filter(Boolean),hidden:(Array.isArray(data?.hidden)?data.hidden:[]).map(cleanMoment).filter(Boolean)});
  const momentDay=date=>{const [year,month,day]=String(date).split('-').map(Number);return year+'年'+month+'月'+day+'日';};
  // 已经记进回忆的消息（时间线和藏起来的里面，从消息记下的那几条，每次读到时间线都重新数）：再点“记进回忆”时直接提醒一句；删掉的那条可以再记。
  const rememberedMessages=new Set();
  function applyMomentsView(data){const view=cleanMomentsView(data);notebookState.moments={...notebookState.moments,loaded:true,...view};rememberedMessages.clear();for(const item of [...view.items,...view.hidden])if(item.messageId)rememberedMessages.add(item.messageId);return view;}
  async function loadMoments(){applyMomentsView(await historyRead('/api/moments'));}
  // 藏起来、放回来、删掉和记下一刻：一次只做一件，成功后按服务端返回的时间线重画；出错写在这一页上面那行字里。
  async function changeMoments(route,body){
    if(!isLocalPage||!connection.csrfToken)throw new Error('本地服务未连接。');
    if(notebookState.moments.busy)throw new Error('上一个操作还没完成，请稍候。');
    notebookState.moments.busy=route;notebookState.error='';renderNotebook();
    try{applyMomentsView(await historyWrite(route,body));return notebookSnapshot().moments;}
    catch(error){notebookState.error=error.message||'没有完成，请稍后重试。';throw error;}
    finally{notebookState.moments.busy='';renderNotebook();}
  }
  const hideMoment=(id,hidden=true)=>changeMoments('/api/moments/hide',{id,hidden:hidden!==false});
  const deleteMoment=id=>changeMoments('/api/moments/delete',{id});
  async function addMoment({title='',detail=''}={}){
    const result=await changeMoments('/api/moments/add',{title:String(title),detail:String(detail)});
    notebookState.moments.adding=false;momentTitle.value='';momentDetail.value='';renderNotebook();return result;
  }
  function openMomentForm(){notebookState.moments.adding=true;renderNotebook();momentTitle.focus({preventScroll:true});$('#moments-form').scrollIntoView?.({block:'nearest'});}
  function closeMomentForm(){notebookState.moments.adding=false;renderNotebook();}
  function momentRow(item){
    const row=document.createElement('li');row.className='moment-entry kind-'+item.kind;row.dataset.id=item.id;
    const head=document.createElement('p');head.className='moment-date';head.textContent=momentDay(item.date);
    if(item.label){const kind=document.createElement('span');kind.className='moment-kind';kind.textContent=item.label;head.append(kind);}
    const title=document.createElement('p');title.className='moment-title';title.textContent=item.title;
    row.append(head,title);
    if(item.detail){const detail=document.createElement('p');detail.className='moment-detail';detail.textContent=item.detail;row.append(detail);}
    // 她送你的画：一张小图，点开是页内大图（能下载）。
    if(item.image&&connection.csrfToken){const thumb=document.createElement('button'),img=document.createElement('img');thumb.type='button';thumb.className='moment-image';thumb.dataset.id=item.image;thumb.title='看大图';thumb.setAttribute('aria-haspopup','dialog');thumb.setAttribute('aria-label','看大图：'+item.title);img.alt=item.title;img.loading='lazy';img.src=attachmentUrl(item.image);thumb.append(img);thumb.addEventListener('click',()=>openPreview({source:'moment',messageId:null,items:[{id:item.image,name:item.title+' · '+momentDay(item.date),date:item.date}],index:0,originIndex:0,originId:item.image}));row.append(thumb);}
    // 来自哪段对话（和设置里记忆的来源一个写法）：还在的点一下打开那段对话，从消息记下的还会滚到那条消息；删掉了就写明。
    if(item.from){
      const source=document.createElement('p');source.className='moment-source';
      if(item.from.exists){const open=document.createElement('button');open.type='button';open.className='memory-source-link moment-source-link';open.textContent='《'+(item.from.title||'未命名的对话')+'》';open.title='打开这段对话';open.addEventListener('click',()=>{void openConversationAt(item.conversationId,item.messageId);});source.append('来自 ',open);}
      else source.textContent='来源对话已删除';
      row.append(source);
    }
    const actions=document.createElement('div');actions.className='moment-actions';
    const action=(label,className,run)=>{const button=document.createElement('button');button.type='button';button.className='notebook-link '+className;button.textContent=label;button.disabled=!!notebookState.moments.busy;button.addEventListener('click',()=>{void run().catch(()=>{});});actions.append(button);};
    action('藏起来','moment-hide',()=>hideMoment(item.id,true));
    action('删掉','moment-delete notebook-danger',()=>deleteMoment(item.id));
    row.append(actions);return row;
  }
  function renderMoments(){
    const state=notebookState,moments=state.moments,note=$('#moments-note'),list=$('#moments-list');
    note.dataset.state=state.page==='moments'&&state.error?'error':'';
    note.textContent=state.page==='moments'&&state.error?state.error:!moments.loaded?(state.loading?'正在翻开小本子…':''):!moments.items.length?MOMENTS_EMPTY[persona==='demon'?'demon':'human']:'';
    list.replaceChildren(...moments.items.map(momentRow));list.hidden=!moments.items.length;
    $('#moments-form').hidden=!moments.adding;$('#moment-save').disabled=!!moments.busy||!momentTitle.value.trim();$('#moment-cancel').disabled=!!moments.busy;
    $('#moments-add').hidden=moments.adding;$('#moments-add').disabled=!!moments.busy||!moments.loaded;
    const toggle=$('#moments-hidden-toggle'),open=moments.showHidden&&moments.hidden.length>0;
    toggle.hidden=!moments.hidden.length;toggle.textContent=(open?'收起':'看看')+'藏起来的 '+moments.hidden.length+' 条';toggle.setAttribute('aria-expanded',String(open));
    const hidden=$('#moments-hidden-list');hidden.hidden=!open;
    hidden.replaceChildren(...moments.hidden.map(item=>{const line=document.createElement('li');line.textContent=momentDay(item.date)+' · '+item.title+' ';const back=document.createElement('button');back.type='button';back.className='notebook-link moment-unhide';back.textContent='放回来';back.disabled=!!moments.busy;back.addEventListener('click',()=>{void hideMoment(item.id,false).catch(()=>{});});line.append(back);return line;}));
  }
  $('#moments-add').addEventListener('click',()=>openMomentForm());
  $('#moment-cancel').addEventListener('click',()=>closeMomentForm());
  $('#moment-save').addEventListener('click',()=>{void addMoment({title:momentTitle.value,detail:momentDetail.value}).catch(()=>{});});
  momentTitle.addEventListener('input',()=>{$('#moment-save').disabled=!!notebookState.moments.busy||!momentTitle.value.trim();});
  momentTitle.addEventListener('keydown',event=>{if(event.key!=='Enter'||event.isComposing)return;event.preventDefault();if(momentTitle.value.trim())void addMoment({title:momentTitle.value,detail:momentDetail.value}).catch(()=>{});});
  $('#moments-hidden-toggle').addEventListener('click',()=>{notebookState.moments.showHidden=!notebookState.moments.showHidden;renderNotebook();});
  // ---- 她画的画 ----
  // 小本子第五页：她在聊天里画过的画（GET /api/drawings：本地服务从应用历史里找画好的，从新到旧、一页 30 张，画失败的、图片文件已经不在的不列）。
  // 纸上按日子分组排小图（图片懒加载），每张下面写着她画的时候的描述，可以“去看看”（打开那段对话、滚到那条回复）和“下载”。点小图是页内大图，
  // 左右键在整本相册里切换（还没读到的那几页这时接着读进来）。一张都没有时纸上写一句她的话。每次翻开小本子、翻到这一页时读一次。不调用模型。
  const drawingsList=$('#drawings-list'),DRAWINGS_PAGE=30;
  const DRAWINGS_EMPTY=Object.freeze({human:'还没给你画过画呢……想看什么，跟我说呀。',demon:'还…没画过。（拿起小树枝，在地上画了个圈）想看…什么？'});
  // 送你的画（gift）还没跟着问候存进哪段对话时没有 conversationId（messageId 是 gift_日子），这时不显示“去看看”。
  const cleanDrawing=item=>item&&validUploadId(item.id)&&/\.(png|jpg|webp)$/.test(item.id)&&dates([item.date]).length&&(validSessionId(item.conversationId)||item.conversationId===null&&item.gift)&&typeof item.messageId==='string'&&/^[-a-zA-Z0-9_]{1,128}$/.test(item.messageId)?{id:item.id,date:item.date,at:Number(item.at)||0,conversationId:item.conversationId,messageId:item.messageId,title:String(item.title||'').slice(0,120),prompt:String(item.prompt||'').slice(0,80),shape:String(item.shape||''),...(item.gift&&typeof item.gift.caption==='string'?{gift:{kind:String(item.gift.kind||''),caption:item.gift.caption.slice(0,40)}}:{})}:null;
  // 大图上那一行：那天的日子和她画的时候的描述。
  const drawingName=item=>diaryDay(item.date)+' · '+(item.prompt||'祢豆子画的画');
  const albumItems=()=>notebookState.drawings.items.map(item=>({id:item.id,name:drawingName(item),date:item.date}));
  // 读第一页，或者（more）接着读下一页；同时只读一回。
  let drawingsRequest=null;
  function loadDrawings({more=false}={}){
    const state=notebookState.drawings;
    if(drawingsRequest)return drawingsRequest;
    if(more&&!state.next)return Promise.resolve(state);
    if(!isLocalPage||!connection.csrfToken){state.error='连接本地服务后才能看她画的画。';renderNotebook();return Promise.resolve(state);}
    const opened=notebookState.opened;state.loading=true;renderNotebook();
    drawingsRequest=(async()=>{
      try{
        const data=await historyRead('/api/drawings?limit='+DRAWINGS_PAGE+(more?'&before='+encodeURIComponent(state.next):''));
        const items=(Array.isArray(data?.items)?data.items:[]).map(cleanDrawing).filter(Boolean),seen=new Set(more?state.items.map(item=>item.messageId+'|'+item.id):[]);
        state.items=more?[...state.items,...items.filter(item=>!seen.has(item.messageId+'|'+item.id))]:items;
        state.next=typeof data?.next==='string'&&data.next?data.next:null;state.total=Number(data?.total)||state.items.length;state.loaded=true;state.error='';state.opened=opened;
      }catch(error){state.error=error.status?error.message:'她画的画暂时翻不开，请确认本地服务仍在运行。';}
      finally{state.loading=false;drawingsRequest=null;renderNotebook();}
      return state;
    })();
    return drawingsRequest;
  }
  async function loadAllDrawings(){for(let page=0;page<50&&notebookState.drawings.next&&!notebookState.drawings.error;page++)await loadDrawings({more:true});return notebookState.drawings;}
  function drawingCard(item,index){
    const card=document.createElement('li');card.className='drawing-card';card.dataset.id=item.id;card.dataset.messageId=item.messageId;
    const thumb=document.createElement('button');thumb.type='button';thumb.className='drawing-thumb';thumb.dataset.id=item.id;thumb.title='看大图';thumb.setAttribute('aria-haspopup','dialog');thumb.setAttribute('aria-label','看大图：'+drawingName(item));
    const img=document.createElement('img');img.alt='她画的画'+(item.prompt?'：'+item.prompt:'');img.loading='lazy';img.decoding='async';img.src=attachmentUrl(item.id);thumb.append(img);
    thumb.addEventListener('click',()=>openAlbumPreview(index));
    const words=document.createElement('p');words.className='drawing-words';words.textContent=item.prompt||'（没写画的是什么）';words.title=item.prompt||'';
    if(item.gift){const gift=document.createElement('p');gift.className='drawing-gift';gift.textContent=item.gift.caption;card.append(thumb,gift);}
    const actions=document.createElement('div');actions.className='drawing-actions';
    const open=document.createElement('button');open.type='button';open.className='notebook-link drawing-open';open.textContent='去看看';open.title='打开这段对话：'+(item.title||'未命名的对话');open.addEventListener('click',()=>{void openConversationAt(item.conversationId,item.messageId);});
    const download=document.createElement('a');download.className='notebook-link drawing-download';download.href=attachmentUrl(item.id);download.download='祢豆子的画-'+item.date+'.'+item.id.split('.').pop();download.textContent='下载';
    if(item.conversationId)actions.append(open);actions.append(download);if(!item.gift)card.append(thumb);card.append(words,actions);return card;
  }
  function renderDrawings(){
    const state=notebookState.drawings,note=$('#drawings-note'),onPage=notebookState.page==='drawings';
    note.dataset.state=onPage&&state.error?'error':'';
    note.textContent=onPage&&state.error?state.error:!state.loaded?(state.loading?'正在翻开小本子…':''):!state.items.length?DRAWINGS_EMPTY[persona==='demon'?'demon':'human']:'';
    const key=JSON.stringify([state.items.map(item=>item.messageId+'|'+item.id),connection.csrfToken||'']);
    if(drawingsList.dataset.key!==key){
      drawingsList.dataset.key=key;
      const days=[];
      state.items.forEach((item,index)=>{let day=days.at(-1);if(!day||day.date!==item.date){day={date:item.date,cards:[]};days.push(day);}day.cards.push(drawingCard(item,index));});
      drawingsList.replaceChildren(...days.map(day=>{
        const section=document.createElement('section');section.className='drawings-day';section.dataset.date=day.date;
        const head=document.createElement('h3');head.className='drawings-date';head.textContent=diaryDay(day.date);
        const grid=document.createElement('ul');grid.className='drawings-grid';grid.append(...day.cards);
        section.append(head,grid);return section;
      }));
    }
    drawingsList.hidden=!state.items.length;
    const more=$('#drawings-more');more.hidden=!state.next;more.disabled=state.loading;more.textContent=state.loading&&state.loaded?'正在往前翻…':'再往前翻翻';
  }
  // 整本相册的页内大图：从第 index 张开始；还有没读到的几页就接着读进来，读完换上整本，停在同一张上。
  function openAlbumPreview(index=0){
    const items=albumItems(),at=Number(index);
    if(!Number.isInteger(at)||!items[at])return false;
    const opened=openPreview({source:'album',messageId:null,items,index:at,originIndex:at,originId:items[at].id});
    if(opened&&notebookState.drawings.next)void loadAllDrawings().then(()=>{
      const state=imagePreview;if(state?.source!=='album')return;
      const current=state.items[state.index]?.id;state.items=albumItems();const found=state.items.findIndex(item=>item.id===current);if(found>=0)state.index=found;
      renderImagePreview();publish();
    });
    return opened;
  }
  $('#drawings-more').addEventListener('click',()=>{void loadDrawings({more:true});});
  // 从小本子“去看看”、时间线上“来自《……》”打开那段对话，再把那条消息滚到看得见的地方、轻轻亮一下。
  async function openConversationAt(conversationId,messageId=''){
    if(!validSessionId(conversationId))return false;
    closeNotebook();await openHistory(conversationId);
    return messageId?revealMessage(messageId):true;
  }
  function revealMessage(messageId){
    const node=Array.from(messages.children).find(item=>item.dataset.messageId===messageId);if(!node)return false;
    setFollowing(false);node.scrollIntoView?.({block:'center'});node.classList.add('revealed');clearTimeout(node.revealTimer);node.revealTimer=setTimeout(()=>node.classList.remove('revealed'),2400);
    publish();return true;
  }
  // ---- 记进回忆 ----
  // 说完、存进了历史的每一条消息（她的回复和你自己的话）下面那一排按钮里有“记进回忆”；开场问候在你回话之前还没存，所以没有。点了在这条消息下面展开一个
  // 小表单（和“编辑”“记下这一刻”一个样子）：“这一刻是什么”（最多 30 字，要写）和“细节”（最多 60 字，先替你填好这条消息的话，去掉括号里的动作、代码块和
  // Markdown 记号，截短，见 motion-engine.js 的 momentDetail）；按 Esc 或点“取消”就收起，什么都不改。记下时交给本地服务（POST /api/moments/add 带 from：
  // 这段对话和这条消息），日子是这条消息说出来的那天，来源是这段对话和这条消息，时间线上写“来自《标题》”，标签还是“记下的这一刻”；敏感内容照记忆的规矩不记。
  // 同一条已经记过的（第一次点时读一次时间线，之后记着），提醒一句“这句已经记进回忆了”。记好以后输入框上方轻轻弹一句“记进回忆了”，“去看看”打开小本子的
  // “我们的回忆”。不调用模型。
  const MOMENT_READY=new Set(['done','truncated']),MOMENT_TOAST_MS=6000,momentToast=$('#moment-toast');
  let momentDraft=null,momentsChecked=false,momentToastTimer=null,momentToastHover=false;
  const momentText=text=>typeof window.NezukoMotion?.momentDetail==='function'?window.NezukoMotion.momentDetail(text):Array.from(String(text||'').replace(/\s+/g,' ').trim()).slice(0,60).join('');
  const savedRow=messageId=>(stateFor().data?.messages||[]).find(row=>row.id===messageId)||null;
  function momentReady(node){const row=node?.record?savedRow(node.record.id):null;return !!row&&chatCount>0&&node!==greetingNode&&!String(row.id).startsWith('local_')&&MOMENT_READY.has(row.status)&&!!String(row.content||'').trim();}
  function syncMomentButtons(){
    let found=false;
    for(const node of Array.from(messages.children)){
      const button=node.momentButton;if(!button)continue;
      button.hidden=!momentReady(node);button.disabled=!!momentDraft?.busy;
      const open=!!momentDraft&&!button.hidden&&node.record?.id===momentDraft.messageId;button.setAttribute('aria-expanded',String(open));node.classList.toggle('remembering',open);
      if(!open){if(node.momentBox){node.momentBox.remove();node.momentBox=null;}continue;}
      found=true;if(!node.momentBox)buildMomentBox(node);
      const parts=node.momentBox.parts,draft=momentDraft;
      parts.title.disabled=draft.busy;parts.detail.disabled=draft.busy;parts.cancel.disabled=draft.busy;parts.save.disabled=draft.busy||!draft.title.trim();
      parts.save.textContent=draft.busy?'正在记…':'记下';parts.error.textContent=draft.error||'';parts.error.hidden=!draft.error;
    }
    // 那条消息不在眼前了（换了对话、重新生成了）：表单收起。
    if(momentDraft&&!found&&!momentDraft.busy)momentDraft=null;
  }
  function buildMomentBox(node){
    const draft=momentDraft,box=document.createElement('form'),head=document.createElement('p'),titleLabel=document.createElement('label'),title=document.createElement('input'),detailLabel=document.createElement('label'),detail=document.createElement('input'),error=document.createElement('p'),buttons=document.createElement('div'),cancel=document.createElement('button'),save=document.createElement('button');
    box.className='moment-inline';box.noValidate=true;box.setAttribute('aria-label','记进回忆');
    head.className='moment-inline-head';head.textContent='记进回忆';
    title.type='text';title.className='moment-inline-title';title.maxLength=30;title.autocomplete='off';title.placeholder='比如：她陪我等到了面试的结果';title.value=draft.title;
    detail.type='text';detail.className='moment-inline-detail';detail.maxLength=60;detail.autocomplete='off';detail.value=draft.detail;
    titleLabel.className='moment-inline-field';titleLabel.append('这一刻是什么',title);detailLabel.className='moment-inline-field';detailLabel.append('细节',detail);
    error.className='moment-inline-error';error.setAttribute('role','alert');error.hidden=true;
    buttons.className='moment-inline-buttons';cancel.type='button';cancel.className='message-edit-cancel moment-inline-cancel';cancel.textContent='取消';save.type='submit';save.className='message-edit-confirm moment-inline-save';save.textContent='记下';
    title.addEventListener('input',()=>{if(!momentDraft)return;momentDraft.title=title.value;momentDraft.error='';syncMomentButtons();publish();});
    detail.addEventListener('input',()=>{if(!momentDraft)return;momentDraft.detail=detail.value;momentDraft.error='';syncMomentButtons();publish();});
    box.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing){event.preventDefault();cancelMomentDraft();}});
    box.addEventListener('submit',event=>{event.preventDefault();void saveMomentDraft();});
    cancel.addEventListener('click',()=>cancelMomentDraft());
    buttons.append(cancel,save);box.append(head,titleLabel,detailLabel,error,buttons);box.parts={title,detail,error,cancel,save};
    node.append(box);node.momentBox=box;
  }
  async function beginMomentFromMessage(messageId){
    const node=Array.from(messages.children).find(item=>item.record?.id===messageId);
    if(!node||!momentReady(node)||momentDraft?.busy)return false;
    // 第一次点时读一次时间线，知道哪几句已经记过了（只读本机的记录）；之后点到记过的那句时再读一次，免得那条刚在别处删掉了还说记过。
    if(isLocalPage&&connection.csrfToken&&(!momentsChecked||rememberedMessages.has(messageId))){const first=!momentsChecked;momentsChecked=true;try{await loadMoments();}catch{if(first)momentsChecked=false;}}
    if(rememberedMessages.has(messageId)){if(momentDraft?.messageId===messageId)momentDraft=null;syncMomentButtons();showMomentToast('这句已经记进回忆了。');return false;}
    if(momentDraft?.messageId!==messageId)momentDraft={messageId,conversationId:stateFor().data?.conversation?.id||sessionId,title:'',detail:momentText(savedRow(messageId)?.content||''),busy:false,error:''};
    setFollowing(false);syncMomentButtons();
    node.momentBox?.parts.title.focus({preventScroll:true});node.momentBox?.scrollIntoView?.({block:'nearest'});publish();return true;
  }
  function cancelMomentDraft(){
    if(!momentDraft||momentDraft.busy)return false;
    const id=momentDraft.messageId;momentDraft=null;syncMomentButtons();
    Array.from(messages.children).find(item=>item.record?.id===id)?.momentButton?.focus({preventScroll:true});publish();return true;
  }
  async function saveMomentDraft(){
    const draft=momentDraft;if(!draft||draft.busy)return null;
    if(!draft.title.trim()){draft.error='先写一句这一刻是什么。';syncMomentButtons();publish();return null;}
    if(!isLocalPage||!connection.csrfToken){draft.error='本地服务未连接，暂时记不了。';syncMomentButtons();publish();return null;}
    draft.busy=true;draft.error='';syncMomentButtons();publish();
    try{
      const data=await historyWrite('/api/moments/add',{title:draft.title.trim(),detail:draft.detail.trim(),from:{conversationId:draft.conversationId,messageId:draft.messageId}});
      applyMomentsView(data);rememberedMessages.add(draft.messageId);if(notebookDialog.open)renderNotebook();
      if(momentDraft===draft)momentDraft=null;syncMomentButtons();showMomentToast('记进回忆了。');return data;
    }catch(error){
      if(error.status===409&&/已经记进回忆/.test(error.message||'')){rememberedMessages.add(draft.messageId);if(momentDraft===draft)momentDraft=null;syncMomentButtons();showMomentToast('这句已经记进回忆了。');return null;}
      draft.busy=false;draft.error=error.message||'没有记下，请稍后重试。';syncMomentButtons();publish();return null;
    }
  }
  // 输入框上方那一句（有快捷回复时在它上面，“她记住了”的小提示出着时在它上面），6 秒后自己收起；鼠标停在上面、焦点在里面时不收。
  function placeMomentToast(){if(momentToast.hidden)return;const anchor=(quickBox.hidden?composer:quickBox).getBoundingClientRect().top,above=memoryToast.hidden?anchor:Math.min(anchor,memoryToast.getBoundingClientRect().top);momentToast.style.bottom=Math.max(12,Math.round(innerHeight-above)+10)+'px';}
  function armMomentToast(){clearTimeout(momentToastTimer);momentToastTimer=setTimeout(()=>{if(momentToastHover||momentToast.contains?.(document.activeElement)){armMomentToast();return;}closeMomentToast();},MOMENT_TOAST_MS);}
  function showMomentToast(text){$('#moment-toast-text').textContent=String(text||'');momentToast.hidden=false;placeMomentToast();armMomentToast();publish();}
  function closeMomentToast(){clearTimeout(momentToastTimer);momentToastTimer=null;if(momentToast.hidden)return false;momentToast.hidden=true;publish();return true;}
  $('#moment-toast-open').addEventListener('click',()=>{closeMomentToast();void openNotebook('moments');});
  $('#moment-toast-close').addEventListener('click',()=>closeMomentToast());
  momentToast.addEventListener('pointerenter',()=>{momentToastHover=true;});momentToast.addEventListener('pointerleave',()=>{momentToastHover=false;});
  momentToast.hidden=true;
  // 焦点不在表单里时，Esc 也收起它（窗口、小本子、大图开着时让它们先收）。
  window.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing&&momentDraft&&!momentDraft.busy&&!connectionDialog.open&&!notebookDialog.open&&!previewDialog.open&&!interactionGuide.open)cancelMomentDraft();});
  async function openNotebook(page=notebookState.page){
    if(!notebookDialog.open)notebookState.opened++;
    setNotebookPage(page);if(!notebookDialog.open)notebookDialog.showModal();
    if(!isLocalPage||!connection.csrfToken){notebookState.error='连接本地服务后才能翻开小本子。';renderNotebook();return null;}
    notebookState.loading=true;notebookState.error='';renderNotebook();
    try{
      // 陪你专注的次数和时长一起读；读不出来不影响翻开小本子，只是没有那一行。翻开的就是“她画的画”时，那一页也一起读。
      const [diary]=await Promise.all([historyRead('/api/diary'),loadNotebookMemory(),loadFocusSummary().catch(()=>null),loadReminders(),loadMoments().catch(()=>null),notebookState.page==='drawings'?loadDrawings():null]);
      notebookState.diary=cleanDiaryView(diary);
      // 翻开时补写最近 7 天里缺的；日记关着或模型没配置好时不请求。
      if(notebookState.diary.enabled&&connection.ready)notebookState.diary=cleanDiaryView(await historyWrite('/api/diary/fill',{scope:'week'}));
    }catch(error){notebookState.error=error.status?error.message:'小本子暂时翻不开，请确认本地服务仍在运行。';}
    finally{notebookState.loading=false;renderNotebook();scheduleDiaryPoll();}
    return notebookSnapshot();
  }
  function closeNotebook(){if(notebookDialog.open)notebookDialog.close();}
  // 写着日记的时候每 2 秒读一次，写完（没有正在写的日子）或合上小本子就停。
  function scheduleDiaryPoll(){
    clearTimeout(diaryPollTimer);diaryPollTimer=null;
    if(!notebookDialog.open||!notebookState.diary.pending.length)return;
    diaryPollTimer=setTimeout(async()=>{
      diaryPollTimer=null;if(!notebookDialog.open)return;
      try{notebookState.diary=cleanDiaryView(await historyRead('/api/diary'));}catch{}
      renderNotebook();scheduleDiaryPoll();
    },DIARY_POLL);
  }
  // 重写、删掉和清空：一次只做一件，成功后按服务端返回的列表重画；出错写在小本子上面那行字里。
  async function changeDiary(route,body){
    if(!isLocalPage||!connection.csrfToken)throw new Error('本地服务未连接。');
    if(notebookState.busy)throw new Error('上一个操作还没完成，请稍候。');
    notebookState.busy=route;notebookState.error='';renderNotebook();
    try{notebookState.diary=cleanDiaryView(await historyWrite(route,body));return notebookSnapshot().diary;}
    catch(error){notebookState.error=error.message||'没有完成，请稍后重试。';throw error;}
    finally{notebookState.busy='';renderNotebook();scheduleDiaryPoll();}
  }
  const rewriteDiary=date=>changeDiary('/api/diary/rewrite',{date});
  const deleteDiary=date=>changeDiary('/api/diary/delete',{date});
  // 清空全部：先变成确认条，稍等片刻红色的“清空”才可点，和记忆页一样。
  function beginClearDiary(){
    if(notebookState.busy||!notebookState.diary.entries.length)return false;
    const token={};notebookState.confirmClear=true;notebookState.armed=false;notebookState.clearToken=token;renderNotebook();$('#diary-clear-no').focus({preventScroll:true});$('#diary-clear-confirm').scrollIntoView?.({block:'nearest'});
    setTimeout(()=>{if(notebookState.confirmClear&&notebookState.clearToken===token){notebookState.armed=true;renderNotebook();}},450);return true;
  }
  function cancelClearDiary(){if(!notebookState.confirmClear||notebookState.busy)return false;notebookState.confirmClear=false;notebookState.armed=false;renderNotebook();return true;}
  async function confirmClearDiary(){
    if(!notebookState.confirmClear||!notebookState.armed||notebookState.busy)return null;
    try{return await changeDiary('/api/diary/clear',{all:true});}catch{return null;}
    finally{notebookState.confirmClear=false;notebookState.armed=false;renderNotebook();}
  }
  function diaryRow(date,entry){
    const diary=notebookState.diary,pending=diary.pending.includes(date),failed=!pending&&diary.failed.includes(date);
    const row=document.createElement('li');row.className='diary-entry'+(pending?' pending':'')+(failed?' failed':'');row.dataset.date=date;
    const head=document.createElement('p');head.className='diary-date';head.textContent=diaryDay(date);
    if(entry){const who=document.createElement('span');who.className='diary-persona';who.textContent='（'+DIARY_PERSONA[entry.persona]+'）';head.append(who);}
    const text=document.createElement('p');text.className='diary-text';text.textContent=entry?entry.text:pending?'正在写…':'这一天的日记没写成。';
    row.append(head,text);
    if(entry&&(pending||failed)){const note=document.createElement('p');note.className='diary-busy';note.textContent=pending?'她正在重写这一篇…':'刚才重写没成功，这一篇还是原来的。';row.append(note);}
    const actions=document.createElement('div');actions.className='diary-actions';
    const action=(label,className,run)=>{const button=document.createElement('button');button.type='button';button.className='notebook-link '+className;button.textContent=label;button.disabled=!!notebookState.busy;button.addEventListener('click',()=>{void run().catch(()=>{});});actions.append(button);};
    if(!pending&&diary.enabled)action(entry?'让她重写':'再写一次','diary-rewrite',()=>rewriteDiary(date));
    if(entry&&!pending)action('删掉这一篇','diary-delete',()=>deleteDiary(date));
    if(actions.children.length)row.append(actions);
    return row;
  }
  function renderNotebook(){
    const state=notebookState,diary=state.diary,memory=state.memory;
    for(const name of NOTEBOOK_PAGES){const tab=$('#notebook-tab-'+name),active=state.page===name;tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;$('#notebook-'+name).hidden=!active;}
    // 日记那一页最上面一行：今天和最近 7 天陪你专注了几次、多久；这几天没有专注过就不显示。
    const focusNote=$('#notebook-focus'),focused=focusState.summary;
    focusNote.textContent=focused&&focused.recent.count?'陪你专注：'+(focused.today.count?'今天 '+focused.today.count+' 次，共 '+focusSpan(focused.today.minutes):'今天还没有')+'；最近 '+focused.recent.days+' 天 '+focused.recent.count+' 次，共 '+focusSpan(focused.recent.minutes)+'。':'';
    focusNote.hidden=!focusNote.textContent;
    const note=$('#diary-note');note.dataset.state=state.error?'error':'';
    note.textContent=state.error||(state.loading&&!diary.loaded?'正在翻开小本子…':!diary.enabled?'日记关着：她不会再写新的日记，也不会为日记发任何请求；已经写的还留在这里。':diary.pending.length?'她正在写日记…':!diary.entries.length&&!diary.failed.length?'还没有日记。聊过天的日子，第二天她会在这里写一篇；今天的要等今天过完。':'');
    const byDate=new Map(diary.entries.map(entry=>[entry.date,entry])),shown=[...new Set([...byDate.keys(),...diary.pending,...diary.failed])].sort().reverse();
    diaryList.replaceChildren(...shown.map(date=>diaryRow(date,byDate.get(date))));diaryList.hidden=!shown.length;
    $('#diary-open-settings').hidden=diary.enabled||!diary.loaded;
    $('#diary-clear').hidden=state.confirmClear||!diary.entries.length;$('#diary-clear').disabled=!!state.busy;
    $('#diary-clear-confirm').hidden=!state.confirmClear;$('#diary-clear-text').textContent=state.confirmClear?'清空全部 '+diary.entries.length+' 篇日记？清空后无法恢复，今天以前的日子也不会再补写。':'';
    $('#diary-clear-yes').disabled=!!state.busy||!state.armed;$('#diary-clear-no').disabled=!!state.busy;
    const memoryNote=$('#notebook-memory-note');
    memoryNote.textContent=!memory.loaded?(state.loading?'正在翻开小本子…':''):!memory.enabled?'长期记忆关着：她不会记下新的事，已经记住的也不会带进聊天，所以这一页先合上了。可以在设置的“记忆”页打开。':!memory.items.length?'她还没记住什么。聊天的时候，她会慢慢记下关于你的事。':'';
    const groups=[];
    if(memory.enabled)for(const [category,label] of Object.entries(MEMORY_LABELS)){
      const items=memory.items.filter(item=>item.category===category);if(!items.length)continue;
      const section=document.createElement('section');section.className='notebook-memory-group';
      const title=document.createElement('h3');title.textContent=label;const list=document.createElement('ul');
      for(const item of items){
        const line=document.createElement('li');line.textContent=item.content;
        // 近况安排：写上事情的日子；到了该问的日子、她还没问过的标“待跟进”，问过的标“问过了”。
        if(item.category==='event'&&item.when){const day=document.createElement('span');day.className='memory-day';day.textContent=diaryDay(item.when);line.append(day);}
        if(item.category==='event'&&(item.followUp==='due'||item.followUp==='asked')){const mark=document.createElement('span');mark.className='memory-follow '+item.followUp;mark.textContent=item.followUp==='due'?'待跟进':'问过了';line.append(mark);line.classList.toggle('follow-due',item.followUp==='due');}
        list.append(line);
      }
      section.append(title,list);groups.push(section);
    }
    notebookMemoryList.replaceChildren(...groups);notebookMemoryList.hidden=!groups.length;
    // 定期整理时归档的近况安排：已经过去、也问过后来怎么样了的事，不再带进聊天，留在这里。
    const archived=memory.enabled?memory.archive:[];
    $('#notebook-archive-list').replaceChildren(...archived.map(item=>{const line=document.createElement('li');line.textContent=item.content;if(item.when){const day=document.createElement('span');day.className='memory-day';day.textContent=diaryDay(item.when);line.append(day);}return line;}));
    $('#notebook-archive').hidden=!archived.length;
    renderMoments();renderDrawings();
    publish();
  }
  $('#open-notebook').addEventListener('click',()=>{void openNotebook();});
  $('#close-notebook').addEventListener('click',closeNotebook);
  $('#notebook-tab-diary').addEventListener('click',()=>setNotebookPage('diary'));
  $('#notebook-tab-memory').addEventListener('click',()=>setNotebookPage('memory'));
  $('#notebook-tab-reminders').addEventListener('click',()=>setNotebookPage('reminders'));
  $('#notebook-tab-moments').addEventListener('click',()=>setNotebookPage('moments'));
  $('#notebook-tab-drawings').addEventListener('click',()=>setNotebookPage('drawings'));
  // 分页按钮上：左右方向键在五页之间轮着换，Home 和 End 到第一页和最后一页，焦点跟着到新的分页按钮。
  for(const name of NOTEBOOK_PAGES)$('#notebook-tab-'+name).addEventListener('keydown',event=>{
    const at=NOTEBOOK_PAGES.indexOf(notebookState.page),count=NOTEBOOK_PAGES.length;
    const next=event.key==='Home'?NOTEBOOK_PAGES[0]:event.key==='End'?NOTEBOOK_PAGES[count-1]:event.key==='ArrowRight'?NOTEBOOK_PAGES[(at+1)%count]:event.key==='ArrowLeft'?NOTEBOOK_PAGES[(at+count-1)%count]:null;
    if(!next)return;event.preventDefault();setNotebookPage(next);$('#notebook-tab-'+next).focus();
  });
  // “互动玩法”里的“翻开小本子”：手机上正在对话时顶栏放不下小本子，从这里打开。
  const interactionGuide=$('#interaction-guide');
  $('#notebook-from-guide').addEventListener('click',()=>{if(interactionGuide.open)interactionGuide.close();void openNotebook('diary');});
  $('#notebook-manage-memory').addEventListener('click',()=>{closeNotebook();openMemory();});
  $('#diary-open-settings').addEventListener('click',()=>{closeNotebook();openSettings('diary');});
  $('#diary-clear').addEventListener('click',()=>beginClearDiary());
  $('#diary-clear-no').addEventListener('click',()=>cancelClearDiary());
  $('#diary-clear-yes').addEventListener('click',()=>{void confirmClearDiary();});
  // 点小本子外面变暗的空白处合上，和设置窗口一样：按下和松开都要在框外。
  let notebookPress=false;
  const outsideNotebook=event=>{if(event.target!==notebookDialog)return false;const r=notebookDialog.getBoundingClientRect();return event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom;};
  notebookDialog.addEventListener('pointerdown',event=>{notebookPress=outsideNotebook(event);},{passive:true});
  notebookDialog.addEventListener('click',event=>{const pressed=notebookPress;notebookPress=false;if(pressed&&outsideNotebook(event))closeNotebook();});
  notebookDialog.addEventListener('close',()=>{clearTimeout(diaryPollTimer);diaryPollTimer=null;notebookState.confirmClear=false;notebookState.armed=false;notebookState.moments.adding=false;notebookState.moments.showHidden=false;renderNotebook();$('#open-notebook').focus({preventScroll:true});});
  // 打开页面后空闲时补写昨天那篇：连上本地服务 20 秒后，页面没在回复、没在打开对话、没在等问候时问一次（忙就再等 20 秒）；
  // 这台浏览器每天只问一次，本地服务也只在昨天聊过天、还没写的时候才写。
  function scheduleDiaryIdle(){
    clearTimeout(diaryIdleTimer);
    diaryIdleTimer=setTimeout(()=>{
      diaryIdleTimer=null;
      if(!isLocalPage||!connection.csrfToken||!connection.ready||connection.diary!==true)return;
      if(responding||remoteBusy||viewLoading||greeting?.status==='pending'||document.hidden){scheduleDiaryIdle();return;}
      const today=pageDate();if(readLocal(diaryAskedKey)===today)return;
      writeLocal(diaryAskedKey,today);
      void historyWrite('/api/diary/fill',{scope:'yesterday'}).then(data=>{if(notebookDialog.open&&!notebookState.busy){notebookState.diary=cleanDiaryView(data);renderNotebook();scheduleDiaryPoll();}}).catch(()=>{});
    },DIARY_IDLE);
  }
  // 设置“她”这一页“她会做的事”里的“小本子的日记”开关：就是 config.env 里的 DIARY，点一下只保存这一项。关掉时本地服务放弃正在写的日记。
  const diarySwitch=$('#setting-DIARY');
  function renderDiarySetting(){diarySwitch.checked=connection.diary===true;diarySwitch.disabled=diarySetting.saving||!connection.csrfToken;publish();}
  function diaryNotice(text,state=''){diarySetting.notice=String(text||'');diarySetting.state=state;const box=$('#diary-result');box.textContent=diarySetting.notice;box.dataset.state=state;publish();}
  async function setDiaryEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');diaryNotice(error.message,'error');renderDiarySetting();throw error;}
    if(diarySetting.saving){renderDiarySetting();throw new Error('正在保存上一次的改动，请稍候。');}
    diarySetting.saving=true;diaryNotice('正在保存…');renderDiarySetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{DIARY:value===true?'on':'off'}});
      connection.diary=data.settings?.DIARY!=='off';if(settingsState.values&&data.settings?.DIARY)settingsState.values.DIARY=data.settings.DIARY;
      notebookState.diary.enabled=connection.diary;renderNotebook();
      diaryNotice(connection.diary?'已打开小本子的日记：聊过天的日子，第二天她会写一篇。':'已关闭小本子的日记：不再写新的日记，已经写的留在小本子里。','ready');return data;
    }catch(error){diaryNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{diarySetting.saving=false;renderDiarySetting();}
  }
  diarySwitch.addEventListener('change',()=>{void setDiaryEnabled(diarySwitch.checked===true).catch(()=>{});});
  // ---- 陪你专注 ----
  // 立绘旁边的“⏳ 陪我专注”打开一个小面板：选 25 分钟、45 分钟，或者自己定 5–120 分钟，然后开始。专注中她安静地陪着（用 nezuko:focus 告诉人物那边），
  // 面板上是倒计时，可以暂停、提前结束、收起；收起以后输入框下面那一行留一个小小的倒计时，点它再打开。聊天照常能用。
  // 到点时她提醒你休息：这里准备了几句话，按当前人设随机挑一句，不调用模型；人物点头、笑、撒花瓣。页面不在前台时发浏览器通知（第一次开始时征求权限，
  // 没有权限就只在页面里提醒），标题也闪着，直到你回来。之后可以“休息 5 分钟”（同样有倒计时，可以跳过）或者“再来一轮”。
  // 计时只记开始的时刻、定的时长和暂停了多久，剩余时间每次按时刻算（motion-engine.js 的 focus 系列函数），所以标签页在后台、电脑睡眠、刷新页面都不会走偏；
  // 这一轮存在这台浏览器的 localStorage（nezuko-focus）里，刷新后接着走。时刻用本地服务的时钟（pageNow）。
  // 每次专注交给本地服务记下（POST /api/focus/record），提前结束且不足 5 分钟的不记；没交成的留在 localStorage 里，下次连上再交。
  const focusKey='nezuko-focus',focusUnsentKey='nezuko-focus-unsent',focusMinutesKey='nezuko-focus-minutes',FOCUS_STALE=10*60*1000;
  const FOCUS_DONE=Object.freeze({
    human:['到点啦，辛苦了，起来活动一下吧','这一轮专注完成啦，喝口水、歇一会儿吧','好厉害，一直坚持到了最后。让眼睛休息一下吧','时间到啦，你很努力了，去伸个懒腰吧'],
    demon:['嗯嗯！（拍拍你）休息…','（举起小手）到…点了！','嗯！厉害！（递水）','（轻轻拉你的袖子）休息…嗯嗯！']
  });
  const focusPanel=$('#focus-panel'),focusToggle=$('#focus-toggle'),focusMini=$('#focus-mini');
  const focusPhase=()=>{const timer=focusState.timer;return timer?(timer.kind==='break'?'break':timer.pausedAt!==null?'paused':'running'):focusState.done?'done':'idle';};
  const focusLeft=()=>focusState.timer?focusMath.focusRemaining(focusState.timer,pageNow()):0;
  function focusSpan(minutes){return minutes<60?minutes+' 分钟':Math.floor(minutes/60)+' 小时'+(minutes%60?' '+minutes%60+' 分钟':'');}
  function focusSnapshot(){
    const timer=focusState.timer,left=timer?focusLeft():0;
    return {available:focusAvailable,phase:focusPhase(),open:focusState.open,minutes:timer?timer.minutes:focusState.done?focusState.done.minutes:null,remainingMs:left,clock:timer?focusMath.focusClock(left):'',message:focusState.message,done:focusState.done?{...focusState.done}:null,unsent:focusUnsent.length,summary:focusState.summary?{today:{...focusState.summary.today},recent:{...focusState.summary.recent}}:null,notification:typeof window.Notification==='function'?window.Notification.permission:'unsupported',clockSkew};
  }
  const tellFocus=(state,detail={})=>window.dispatchEvent(new CustomEvent('nezuko:focus',{detail:{state,...detail}}));
  function saveFocus(){writeLocal(focusKey,focusState.timer?JSON.stringify(focusState.timer):null);}
  function focusNotice(text,state=''){focusState.message=String(text||'');focusState.messageState=state;const box=$('#focus-message');box.textContent=focusState.message;box.dataset.state=state;}
  // 倒计时的字：面板里的大字，和输入框下面那一行的小字。只在变了的时候写。
  function renderFocusClock(){
    const phase=focusPhase(),clock=focusState.timer?focusMath.focusClock(focusLeft()):'';
    const face=$('#focus-clock');if(clock&&face.textContent!==clock)face.textContent=clock;
    const mini=phase==='running'?'专注中 '+clock:phase==='paused'?'已暂停 '+clock:phase==='break'?'休息中 '+clock:phase==='done'?'这一轮专注完成啦':'';
    if(focusMini.textContent!==mini)focusMini.textContent=mini;
    focusMini.hidden=!mini;
  }
  function renderFocus(){scheduleSuggestions();renderCall();
    const phase=focusPhase(),timer=focusState.timer,done=focusState.done;
    focusToggle.hidden=!focusAvailable;focusPanel.hidden=!focusState.open;focusToggle.setAttribute('aria-expanded',String(focusState.open));focusToggle.dataset.phase=phase;
    $('#focus-toggle-text').textContent=phase==='running'?'专注中':phase==='paused'?'已暂停':phase==='break'?'休息中':'陪我专注';
    $('#focus-title').textContent=phase==='break'?'休息一下':phase==='done'?'到点啦':phase==='idle'?'陪我专注':'专注中';
    $('#focus-setup').hidden=phase!=='idle';$('#focus-running').hidden=!timer;$('#focus-done').hidden=phase!=='done';
    if(timer){
      $('#focus-state').textContent=phase==='break'?'休息 '+timer.minutes+' 分钟，起来活动一下吧':phase==='paused'?'已暂停 · 这一轮 '+timer.minutes+' 分钟':'这一轮 '+timer.minutes+' 分钟 · 她在安静地陪着你';
      $('#focus-pause').hidden=phase==='break';$('#focus-pause').textContent=phase==='paused'?'继续':'暂停';
      $('#focus-end').hidden=phase==='break';$('#focus-skip').hidden=phase!=='break';
    }
    $('#focus-words').textContent=done?done.text:'';$('#focus-result').textContent=done?'专注了 '+done.minutes+' 分钟，已记进她的小本子。':'';
    renderFocusClock();publish();
  }
  // 到点的那一下单独定一个一次性的定时器：后台标签页里一个接一个的定时器会被浏览器拖慢到每分钟一次，单独的这一个不会。
  // 每秒走一次的字只在页面看得见时走；两个定时器都只是来“看一眼”，到没到点一律按时刻算。
  function scheduleFocus(){
    clearTimeout(focusEndTimer);clearTimeout(focusTickTimer);focusEndTimer=focusTickTimer=null;
    const timer=focusState.timer;if(!timer||timer.pausedAt!==null)return;
    const left=focusLeft();
    focusEndTimer=setTimeout(focusCheck,Math.max(0,left)+30);
    if(!document.hidden)focusTickTimer=setTimeout(focusTick,left%1000||1000);
  }
  function focusTick(){
    focusTickTimer=null;const timer=focusState.timer;if(!timer||timer.pausedAt!==null)return;
    const left=focusLeft();if(left<=0){focusCheck();return;}
    renderFocusClock();if(!document.hidden)focusTickTimer=setTimeout(focusTick,left%1000||1000);
  }
  // 看一眼：到点了就收尾，没到就把字和定时器对一对。连上本地服务、时钟变了、页面回到前台时都来看一眼。
  function focusCheck(){
    const timer=focusState.timer;if(!timer)return;
    if(timer.pausedAt===null&&focusLeft()<=0){if(timer.kind==='break')finishBreak();else completeFocus();return;}
    renderFocusClock();scheduleFocus();
  }
  // 页面不在前台：标签页被切走、窗口最小化，或者你正在别的程序里。
  const pageAway=()=>document.hidden||typeof document.hasFocus==='function'&&!document.hasFocus();
  function notifyFocus(title,body){
    const Notice=window.Notification;
    if(typeof Notice!=='function'||Notice.permission!=='granted')return false;
    try{const note=new Notice(title,{body,tag:'nezuko-focus'});note.onclick=()=>{try{window.focus();}catch{}note.close?.();};return true;}catch{return false;}
  }
  // 第一次开始专注时征求一次通知权限（浏览器要求在点击里问）。不给、不支持都照常专注，到点只在页面里提醒。
  function askNotification(){
    const Notice=window.Notification;
    if(focusState.asked||typeof Notice!=='function'||Notice.permission!=='default')return;
    focusState.asked=true;
    try{const asked=Notice.requestPermission();if(asked&&typeof asked.then==='function')asked.then(()=>publish(),()=>{});}catch{}
  }
  function flashTitle(text){
    stopTitleFlash();titleBase=document.title||'';let on=false;
    const step=()=>{on=!on;document.title=on?'【'+text+'】'+titleBase:titleBase;titleTimer=setTimeout(step,1000);};
    step();
  }
  function stopTitleFlash(){if(titleTimer===null)return;clearTimeout(titleTimer);titleTimer=null;document.title=titleBase;}
  // 提醒：页面在前台时直接做 then（人物的动作）。不在前台时先发浏览器通知（有权限的话），标题闪着，等你回来再做 then。
  function remindFocus({title,body,flash},then){
    if(!pageAway()){then();return;}
    focusState.back=then;notifyFocus(title,body);flashTitle(flash);
  }
  function focusBack(){
    if(pageAway())return;
    stopTitleFlash();const then=focusState.back;focusState.back=null;if(then)then();
  }
  const pickFocusLine=()=>{const lines=FOCUS_DONE[persona]||FOCUS_DONE.human;return lines[Math.min(lines.length-1,Math.floor(Math.random()*lines.length))];};
  // 一轮专注到点：交给本地服务记下，面板自己打开，她说一句鼓励的话，可以选休息或再来一轮。
  function completeFocus(){
    const timer=focusState.timer,text=pickFocusLine();
    clearTimeout(focusEndTimer);clearTimeout(focusTickTimer);focusEndTimer=focusTickTimer=null;
    queueFocusRecord(focusMath.focusRecord(timer,pageNow()));
    focusState.timer=null;focusState.done={minutes:timer.minutes,text};focusState.open=true;focusState.sticky=true;saveFocus();focusNotice('');
    // 不在前台时她先停下专注的样子，等你回来再点头、笑。
    if(pageAway())tellFocus('off');
    remindFocus({title:'祢豆子：到点啦，休息一下吧',body:text,flash:'到点啦，休息一下'},()=>tellFocus('done',{text}));
    renderFocus();
  }
  function finishBreak(){
    clearTimeout(focusEndTimer);clearTimeout(focusTickTimer);focusEndTimer=focusTickTimer=null;
    focusState.timer=null;focusState.open=true;focusState.sticky=true;saveFocus();focusNotice('休息好啦，要不要再来一轮？');
    remindFocus({title:'祢豆子：休息好啦',body:'要不要再来一轮？',flash:'休息好啦'},()=>{});
    renderFocus();
  }
  function startFocus(value){
    ensureFocusRestored();if(!focusAvailable)return false;
    const minutes=focusMath.focusMinutes(typeof value==='string'?value.trim():value);
    if(minutes===null){focusNotice('时长需要是 '+focusMath.FOCUS_MIN+' 到 '+focusMath.FOCUS_MAX+' 分钟之间的整数。','error');renderFocus();return false;}
    if(focusState.timer&&focusState.timer.kind==='focus')return false;
    askNotification();stopTitleFlash();voiceStop('focus');hangUp('focus');
    focusState.timer=focusMath.focusStart(pageNow(),minutes,'focus','f_'+crypto.randomUUID());focusState.done=null;focusState.back=null;focusState.sticky=false;
    writeLocal(focusMinutesKey,String(minutes));saveFocus();focusNotice('');
    tellFocus('on',{announce:true});renderFocus();scheduleFocus();return true;
  }
  // 暂停时她回到平常的样子，继续时再安静下来（不再说开始的那一句）。
  function pauseFocus(){
    const timer=focusState.timer;if(!timer||timer.kind!=='focus'||timer.pausedAt!==null)return false;
    const paused=focusMath.focusPause(timer,pageNow());if(paused===timer){focusCheck();return false;}
    focusState.timer=paused;saveFocus();tellFocus('off');renderFocus();scheduleFocus();return true;
  }
  function resumeFocus(){
    const timer=focusState.timer;if(!timer||timer.kind!=='focus'||timer.pausedAt===null)return false;
    focusState.timer=focusMath.focusResume(timer,pageNow());saveFocus();tellFocus('on',{announce:false});renderFocus();scheduleFocus();return true;
  }
  // 提前结束：专注满 5 分钟的照样记下，不足的不记。
  function endFocus(){
    const timer=focusState.timer;if(!timer||timer.kind!=='focus')return false;
    const record=focusMath.focusRecord(timer,pageNow());
    if(record.completed){focusCheck();return true;}
    const kept=record.focusedSeconds*1000>=focusMath.FOCUS_KEEP;if(kept)queueFocusRecord(record);
    focusState.timer=null;focusState.sticky=false;saveFocus();tellFocus('off');
    focusNotice(kept?'这次专注了 '+Math.round(record.focusedSeconds/60)+' 分钟，已记进她的小本子。':'这次不到 5 分钟，就不记了。');
    renderFocus();scheduleFocus();return true;
  }
  function startBreak(){
    if(focusState.timer)return false;
    focusState.timer=focusMath.focusStart(pageNow(),focusMath.FOCUS_BREAK,'break');focusState.done=null;focusState.sticky=false;saveFocus();focusNotice('');
    renderFocus();scheduleFocus();return true;
  }
  function skipBreak(){
    const timer=focusState.timer;if(!timer||timer.kind!=='break')return false;
    focusState.timer=null;saveFocus();focusNotice('');renderFocus();scheduleFocus();return true;
  }
  // 再来一轮：和刚才那一轮一样长。
  function againFocus(){return startFocus(focusState.done?focusState.done.minutes:focusMath.focusMinutes(readLocal(focusMinutesKey)||'')||25);}
  function openFocus(){ensureFocusRestored();if(!focusAvailable)return false;focusState.open=true;renderFocus();return true;}
  // 收起面板；到点的那一页收起就算看过了，回到可以再选时长的样子。
  function closeFocus(){
    if(!focusState.open)return false;
    focusState.open=false;focusState.sticky=false;if(focusState.done){focusState.done=null;focusNotice('');}
    renderFocus();return true;
  }
  // 刷新后接着走：读回存着的这一轮。页面关着的时候已经到点的，照样记下；刚到点不久（10 分钟内）的还会说一声。
  // 要等知道了本地服务的时钟再读（applyClock），不然按这台浏览器的时钟会算错。
  function ensureFocusRestored(){
    if(focusState.restored)return;focusState.restored=true;
    if(!focusAvailable)return;
    let saved=null;try{saved=JSON.parse(readLocal(focusKey)||'null');}catch{}
    const now=pageNow(),timer=focusMath.focusRestore(saved,now);
    if(!timer){if(readLocal(focusKey)!==null)writeLocal(focusKey,null);renderFocus();return;}
    focusState.timer=timer;
    if(timer.pausedAt===null&&focusMath.focusRemaining(timer,now)<=0){
      focusState.timer=null;saveFocus();
      if(timer.kind==='focus'){
        queueFocusRecord(focusMath.focusRecord(timer,now));
        if(now-(timer.startedAt+timer.pausedMs+timer.minutes*60000)<=FOCUS_STALE){const text=pickFocusLine();focusState.done={minutes:timer.minutes,text};focusState.open=true;focusState.sticky=true;tellFocus('done',{text});}
      }
    }else if(timer.kind==='focus'&&timer.pausedAt===null)tellFocus('on',{announce:false});
    renderFocus();scheduleFocus();
  }
  // 本地服务的时钟：和这台浏览器差不到 2 秒就当作一样。第一次知道以后读回存着的那一轮，之后每次都看一眼倒计时。
  function applyClock(serviceNow){
    if(Number.isFinite(serviceNow)){const skew=Math.round(serviceNow-Date.now());clockSkew=Math.abs(skew)<2000?0:skew;}
    if(focusState.restored)focusCheck();else ensureFocusRestored();
    // 晚安的入口也跟着这个时钟出现或消失。
    checkNight();
  }
  // 交给本地服务的记录排成一队，一条一条交。本地服务说格式或时间不对（400）的那一条丢掉；连不上或服务出错的留着，下次连上再交。
  const validFocusRecord=record=>!!record&&typeof record==='object'&&typeof record.id==='string'&&Number.isSafeInteger(record.startedAt)&&Number.isInteger(record.minutes)&&Number.isInteger(record.focusedSeconds)&&typeof record.completed==='boolean';
  try{const saved=JSON.parse(readLocal(focusUnsentKey)||'[]');if(Array.isArray(saved))focusUnsent=saved.filter(validFocusRecord).slice(-20);}catch{}
  function keepFocusUnsent(){writeLocal(focusUnsentKey,focusUnsent.length?JSON.stringify(focusUnsent):null);}
  function queueFocusRecord(record){focusUnsent=[...focusUnsent,record].slice(-20);keepFocusUnsent();void flushFocusRecords();}
  async function flushFocusRecords(){
    if(focusSending||!focusUnsent.length||!isLocalPage||!connection.csrfToken)return;
    focusSending=true;
    try{
      while(focusUnsent.length){
        const record=focusUnsent[0];let data=null;
        try{data=await historyWrite('/api/focus/record',record);}catch(error){if(error.status!==400)break;}
        focusUnsent=focusUnsent.filter(item=>item!==record);keepFocusUnsent();
        if(data)applyFocusSummary(data);
      }
    }finally{focusSending=false;publish();}
  }
  const focusTotal=value=>({count:Math.max(0,Math.floor(Number(value?.count)||0)),minutes:Math.max(0,Math.round(Number(value?.minutes)||0))});
  function applyFocusSummary(data){
    if(!data||typeof data!=='object'||!data.today||!data.recent)return;
    focusState.summary={today:focusTotal(data.today),recent:{days:Math.max(1,Math.floor(Number(data.recent.days)||7)),...focusTotal(data.recent)}};
    if(notebookDialog.open)renderNotebook();
  }
  async function loadFocusSummary(){applyFocusSummary(await historyRead('/api/focus'));return focusState.summary;}
  focusToggle.addEventListener('click',()=>{if(focusState.open)closeFocus();else openFocus();});
  $('#focus-close').addEventListener('click',()=>{closeFocus();focusToggle.focus({preventScroll:true});});
  focusMini.addEventListener('click',()=>{openFocus();});
  $('#focus-25').addEventListener('click',()=>{startFocus(25);});
  $('#focus-45').addEventListener('click',()=>{startFocus(45);});
  $('#focus-custom').addEventListener('submit',event=>{event.preventDefault();const input=$('#focus-minutes');if(startFocus(String(input.value||'')))input.value='';});
  $('#focus-pause').addEventListener('click',()=>{if(focusPhase()==='paused')resumeFocus();else pauseFocus();});
  $('#focus-end').addEventListener('click',()=>{endFocus();});
  $('#focus-skip').addEventListener('click',()=>{skipBreak();});
  $('#focus-break').addEventListener('click',()=>{startBreak();});
  $('#focus-again').addEventListener('click',()=>{againFocus();});
  // “互动玩法”里的“现在开始”：聊天盖住了她和按钮时从这里打开，和猜拳、小本子一样。
  $('#focus-from-guide').addEventListener('click',()=>{if(interactionGuide.open)interactionGuide.close();openFocus();});
  // 按 Esc、在面板和它的两个入口以外按下，面板就收起（倒计时照常走）。到点时自己打开的那一页要点过才收：你点回这个窗口的那一下不算。
  window.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing&&focusState.open&&!nightState.open&&!connectionDialog.open&&!notebookDialog.open&&!previewDialog.open&&!interactionGuide.open)closeFocus();});
  window.addEventListener('pointerdown',event=>{
    if(!focusState.open||focusState.sticky)return;
    const path=typeof event.composedPath==='function'?event.composedPath():[];
    if(!path.includes(focusPanel)&&!path.includes(focusToggle)&&!path.includes(focusMini))closeFocus();
  },{passive:true});
  // 回到前台：看一眼倒计时（后台时定时器会慢），做没做完的提醒，再和本地服务对一次时钟。别的窗口里开始、暂停或结束了专注时，这里跟着变。
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){clearTimeout(focusTickTimer);focusTickTimer=null;return;}
    focusCheck();focusBack();void loadSpecialDay();void loadWeather();if(reminderState.loaded)void loadReminders();
  });
  window.addEventListener('focus',focusBack);
  window.addEventListener('storage',event=>{
    if(event.key!==focusKey||!focusState.restored||!focusAvailable)return;
    let saved=null;try{saved=JSON.parse(event.newValue||'null');}catch{}
    const before=focusPhase();focusState.timer=focusMath.focusRestore(saved,pageNow());if(focusState.timer)focusState.done=null;
    const after=focusPhase();if(after!==before)tellFocus(after==='running'?'on':'off',{announce:false});
    renderFocus();scheduleFocus();
  });
  // ---- 天气 ----
  // 设置里“天气”一栏：开关就是 config.env 的 WEATHER，点一下只保存这一项；所在城市要先搜索（POST /api/weather/places：本地服务把输入的名字交给
  // Open-Meteo 的地名搜索），再从候选里点一个，名字和经纬度一起保存（/api/settings）。还没设城市、长期记忆里写着所在城市时，问一句要不要用它，
  // 点了才拿它去搜索，不会自己用。天气由本地服务去查（GET /api/weather，只发经纬度），欢迎页上“今天是××”那一行下面显示一小行；连上本地服务、
  // 点“新对话”、页面回到前台、打开设置和改了城市时各读一次。没设城市、关着或没查到时不显示，别的都不受影响。
  const weatherLine=$('#weather-line'),weatherSwitch=$('#setting-WEATHER'),weatherInput=$('#weather-city-input'),weatherPlaces=$('#weather-places');
  // readAt：上一次读到的时刻（这台浏览器的时钟），背景的场景隔一阵子再读一次（见“场景”）。
  const weatherState={loaded:false,enabled:true,city:'',latitude:null,longitude:null,weather:null,failed:false,suggestion:'',busy:'',places:null,notice:'',state:'',readAt:0};
  // 那一小行前面的记号，按现在的天气。
  const WEATHER_MARKS=[[/雪/,'❄'],[/雷/,'⚡'],[/雨/,'☂'],[/雾/,'≋'],[/晴/,'☀']];
  const weatherMark=word=>(WEATHER_MARKS.find(([pattern])=>pattern.test(String(word||'')))||[null,'☁'])[1];
  const coordinateOf=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
  // scene 是背景用的天气类别，sun 是今天的日出日落（毫秒），见“场景”。
  const SCENE_WEATHER_KINDS=new Set(['clear','cloudy','fog','drizzle','rain','storm','snow']);
  const cleanSun=sun=>{const rise=sun?.rise,set=sun?.set;return Number.isSafeInteger(rise)&&Number.isSafeInteger(set)&&set>rise?{rise,set}:null;};
  function cleanWeatherView(data){
    const degrees=value=>Number.isFinite(value)&&Math.abs(value)<80?Math.round(value):null;
    const weather=data?.weather&&typeof data.weather.text==='string'&&data.weather.text?{text:data.weather.text.slice(0,80),word:String(data.weather.current?.word||'').slice(0,12),scene:SCENE_WEATHER_KINDS.has(data.weather.scene)?data.weather.scene:'',sun:cleanSun(data.weather.sun),temperature:degrees(data.weather.current?.temperature),max:degrees(data.weather.today?.max),min:degrees(data.weather.today?.min)}:null;
    return {enabled:data?.enabled!==false,city:typeof data?.city==='string'?data.city.slice(0,40):'',latitude:coordinateOf(data?.latitude),longitude:coordinateOf(data?.longitude),weather,failed:data?.failed===true,suggestion:typeof data?.suggestion==='string'?data.suggestion.slice(0,12):''};
  }
  const cleanPlace=place=>place&&typeof place.name==='string'&&place.name&&coordinateOf(place.latitude)!==null&&coordinateOf(place.longitude)!==null?{name:place.name.slice(0,40),region:String(place.region||'').slice(0,80),latitude:place.latitude,longitude:place.longitude}:null;
  function weatherSnapshot(){const state=weatherState;return {loaded:state.loaded,enabled:state.enabled,city:state.city,latitude:state.latitude,longitude:state.longitude,text:state.weather?.text||'',word:state.weather?.word||'',failed:state.failed,suggestion:state.suggestion,busy:state.busy,places:state.places?state.places.map(place=>({...place})):null,notice:state.notice,noticeState:state.state,line:weatherLine.hidden?'':weatherLine.textContent};}
  function weatherNotice(text,state=''){weatherState.notice=String(text||'');weatherState.state=state;const box=$('#weather-result');box.textContent=weatherState.notice;box.dataset.state=state;publish();}
  function renderWeather(){scheduleSuggestions();
    const state=weatherState,text=state.enabled&&state.weather?state.weather.text:'';
    weatherLine.textContent=text?weatherMark(state.weather.word)+' '+text:'';weatherLine.hidden=!text;
    weatherSwitch.checked=state.enabled;weatherSwitch.disabled=!!state.busy||!connection.csrfToken;
    $('#weather-city-name').textContent=state.city||'还没有设置';
    $('#weather-city-clear').hidden=!state.city;$('#weather-city-clear').disabled=!!state.busy;
    const suggest=!state.city&&!!state.suggestion;$('#weather-suggestion').hidden=!suggest;
    $('#weather-suggestion-text').textContent=suggest?'记忆里写着你在'+state.suggestion+'，要不要用它？':'';$('#weather-suggestion-use').disabled=!!state.busy;
    $('#weather-city-search').disabled=!!state.busy||!connection.csrfToken;
    const rows=(state.places||[]).map(place=>{
      const row=document.createElement('li'),button=document.createElement('button'),name=document.createElement('b'),region=document.createElement('span');
      button.type='button';button.className='weather-place';name.textContent=place.name;region.textContent=place.region;button.append(name,region);
      button.disabled=!!state.busy;button.addEventListener('click',()=>{void chooseCity(place).catch(()=>{});});
      row.append(button);return row;
    });
    weatherPlaces.replaceChildren(...rows);weatherPlaces.hidden=!rows.length;
    renderScene();
  }
  async function loadWeather(){
    if(!isLocalPage||!connection.csrfToken)return weatherSnapshot();
    try{Object.assign(weatherState,cleanWeatherView(await historyRead('/api/weather')),{loaded:true,readAt:Date.now()});}catch{}
    renderWeather();return weatherSnapshot();
  }
  // 一次只做一件：搜索、保存城市、清除或开关。出错写在开关下面那行字里。
  async function weatherWrite(kind,run){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');weatherNotice(error.message,'error');throw error;}
    if(weatherState.busy)throw new Error('正在处理上一次的操作，请稍候。');
    weatherState.busy=kind;renderWeather();
    try{return await run();}
    catch(error){weatherNotice(error.message||'没有完成，请稍后重试。','error');throw error;}
    finally{weatherState.busy='';renderWeather();}
  }
  async function searchCity(name=weatherInput.value){
    const text=String(name??'').replace(/\s+/g,' ').trim();
    if(!text){weatherNotice('先输入城市的名字。','error');return null;}
    weatherInput.value=text;
    return weatherWrite('search',async()=>{
      weatherNotice('正在搜索…');
      const data=await historyWrite('/api/weather/places',{name:text});
      weatherState.places=(Array.isArray(data.places)?data.places:[]).map(cleanPlace).filter(Boolean).slice(0,5);
      weatherNotice(weatherState.places.length?'找到 '+weatherState.places.length+' 个地方，点一个设为所在城市。没有你要的，可以换个写法，或者写附近的大城市。':'没有找到“'+text+'”，换个写法试试，或者写附近的大城市。',weatherState.places.length?'':'error');
      return weatherState.places.map(place=>({...place}));
    });
  }
  const weatherDone=()=>weatherState.weather?weatherState.weather.text+'。':weatherState.enabled?'天气暂时没查到，过一会儿会再试。':'天气关着，打开后才会去查。';
  async function chooseCity(place){
    const chosen=cleanPlace(place);if(!chosen)throw new Error('这个地点不完整，请重新搜索。');
    await weatherWrite('save',async()=>{
      weatherNotice('正在保存…');
      const data=await historyWrite('/api/settings',{changes:{WEATHER_CITY:chosen.name,WEATHER_LATITUDE:chosen.latitude,WEATHER_LONGITUDE:chosen.longitude}});
      if(settingsState.values&&data.settings)for(const key of ['WEATHER_CITY','WEATHER_LATITUDE','WEATHER_LONGITUDE'])settingsState.values[key]=data.settings[key];
      weatherState.places=null;weatherState.city=String(data.settings?.WEATHER_CITY||chosen.name);weatherInput.value='';
    });
    await loadWeather();weatherNotice('所在城市设为'+weatherState.city+'。'+weatherDone(),'ready');return weatherSnapshot();
  }
  async function clearCity(){
    await weatherWrite('clear',async()=>{
      const data=await historyWrite('/api/settings',{changes:{WEATHER_CITY:''}});
      if(settingsState.values&&data.settings)for(const key of ['WEATHER_CITY','WEATHER_LATITUDE','WEATHER_LONGITUDE'])settingsState.values[key]=data.settings[key];
      Object.assign(weatherState,{city:'',latitude:null,longitude:null,weather:null,failed:false,places:null});
    });
    await loadWeather();weatherNotice('已清除所在城市，不再查天气。','ready');return weatherSnapshot();
  }
  async function setWeatherEnabled(value){
    await weatherWrite('switch',async()=>{
      const data=await historyWrite('/api/settings',{changes:{WEATHER:value===true?'on':'off'}});
      weatherState.enabled=data.settings?.WEATHER!=='off';connection.weather=weatherState.enabled;if(settingsState.values&&data.settings?.WEATHER)settingsState.values.WEATHER=data.settings.WEATHER;
    });
    await loadWeather();
    weatherNotice(!weatherState.enabled?'已关闭天气：不再查天气，聊天和问候里也不再带。':weatherState.city?'已打开天气。'+weatherDone():'已打开天气，设好所在城市以后才会去查。','ready');return weatherSnapshot();
  }
  // 用记忆里的城市：只是替你填好、搜一下，选哪个还是你来点。
  function useWeatherSuggestion(){if(!weatherState.suggestion)return Promise.resolve(null);weatherInput.value=weatherState.suggestion;return searchCity(weatherState.suggestion);}
  weatherSwitch.addEventListener('change',()=>{void setWeatherEnabled(weatherSwitch.checked===true).catch(()=>{});});
  $('#weather-city-search').addEventListener('click',()=>{void searchCity().catch(()=>{});});
  // 在搜索框里按回车是搜索，不是提交整张设置表单。
  weatherInput.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();void searchCity().catch(()=>{});}});
  $('#weather-city-clear').addEventListener('click',()=>{void clearCity().catch(()=>{});});
  $('#weather-suggestion-use').addEventListener('click',()=>{void useWeatherSuggestion().catch(()=>{});});
  // ---- 场景 ----
  // 背景（.ambient）跟着季节、天气和白天黑夜变：春天樱花；夏天白天几缕蒲公英、夜里几点萤火虫；九、十月桂花，十一月落叶；冬天梅花。设了所在城市、开着天气时，
  // 叠上轻重不同的雨丝或雪，阴天、雾天月亮暗一点、罩一层薄雾，大雨或雷雨只让画面暗一点（不做闪电），晴天的晚上月亮亮一点；白天月亮淡一些，不换成蓝天。
  // 月亮按今天的农历（GET /api/today 的 lunar）画月相。画什么由 motion-engine.js 的 scenePlan、sceneBits 算（纯函数）：日子和钟点按 pageNow（跟着本地服务的时钟），
  // 白天黑夜按天气给的日出日落（没有就按钟点估），天气是 GET /api/weather 的 weather.scene；特别的日子当季的那一种加倍，陪你专注时少一半、慢一些，手机上更少，
  // 总数有上限。飘的每一颗是一个元素、一个动画（element.animate），只动 transform 和 opacity；人物互动关着、系统要求减少动态效果时一个都不画（月亮和薄雾照样有），页面在后台时停下，
  // 说晚安时跟着暗下去。整层在 .ambient 里，pointer-events:none，不挡点背景开花、摸头和戳脸。设置里“天气”一栏的“场景跟着天气和季节”（config.env 的 SCENE）
  // 关掉时回到原来的 12 片樱花（#petals）；这台浏览器记着上次的开关（nezuko-scene），刚打开页面、还没连上本地服务时先按它画。
  // 不为它发任何请求：天气还是本地服务那份留 45 分钟的结果，设了城市、开着天气时每 20 分钟、过了午夜和回到前台时再读一次；每分钟看一眼钟点和日子。
  const ambient=$('.ambient'),sceneLayers={flora:$('#scene-flora'),fall:$('#scene-fall')},sceneSwitch=$('#setting-SCENE');
  const sceneMath=window.NezukoMotion||{},sceneAvailable=typeof sceneMath.scenePlan==='function',phoneScene=window.matchMedia('(max-width: 760px)');
  const sceneKey='nezuko-scene',SCENE_TICK=60000,SCENE_WEATHER_EVERY=20*60000;
  const sceneState={enabled:readLocal(sceneKey)!=='off',plan:null,calm:false,hush:false,lunar:null,day:'',timer:null,saving:false,notice:'',state:''};
  const sceneDay=()=>{const date=new Date(pageNow());return date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');};
  const cleanLunar=value=>value&&Number.isInteger(value.day)&&value.day>=1&&value.day<=30&&Number.isInteger(value.month)?{month:value.month,day:value.day,leap:value.leap===true}:null;
  function scenePlanNow(){
    const weather=weatherState.enabled&&weatherState.city?weatherState.weather:null;
    return sceneMath.scenePlan({now:new Date(pageNow()),weather:weather?.scene||'',sun:weather?.sun||null,special:!!specialDay,phone:phoneScene.matches,calm:sceneState.calm,moving:motionEnabled&&!reducedMotion.matches,lunarDay:sceneState.lunar?.day||0});
  }
  // 一颗：一个元素、一个动画（element.animate，只动 transform 和 opacity），左右摆和转都在它的路线里；样子（颜色、形状）在 CSS 里。
  // 浏览器没有 element.animate 时就不动（一开始是透明的，看不见）。
  function sceneBitNode(bit){
    const node=document.createElement('span');node.className='scene-bit scene-'+bit.kind+' v'+bit.variant;
    node.style.cssText='left:'+bit.x+'%;top:'+bit.y+'%;width:'+bit.width+'px;height:'+bit.height+'px';
    if(typeof node.animate==='function')node.animate(bit.frames,{duration:bit.duration,delay:bit.delay,iterations:Infinity});
    return node;
  }
  // 页面在后台时停下飘的那些（薄雾由 CSS 的 scene-paused 停），回到前台接着飘。
  function pauseScene(paused){for(const layer of Object.values(sceneLayers))for(const animation of layer.getAnimations?.({subtree:true})||[])if(paused)animation.pause();else if(animation.playState==='paused')animation.play();}
  // 一层飘的东西：种类、数量和快慢都没变时不动它（重画会让它们跳到别处）。
  function fillScene(layer,kind,count,slow){
    const key=count?kind+'|'+count+'|'+slow:'';
    if((layer.dataset.key||'')===key)return;layer.dataset.key=key;
    layer.replaceChildren(...(count?sceneMath.sceneBits(kind,count,slow):[]).map(sceneBitNode));
  }
  function renderScene(){
    const plan=sceneState.enabled&&sceneAvailable?scenePlanNow():null;sceneState.plan=plan;
    ambient.dataset.scene=plan?'on':'off';
    if(plan){
      Object.assign(ambient.dataset,{season:plan.season,flora:plan.flora,weather:plan.weather||'none',time:plan.day?'day':'night'});
      for(const [name,value] of [['--moon',plan.moon],['--glow',plan.glow],['--haze',plan.haze],['--shade',plan.shade],['--moon-mask',plan.mask||'none']])ambient.style.setProperty(name,String(value));
    }else for(const name of ['season','flora','weather','time'])delete ambient.dataset[name];
    fillScene(sceneLayers.flora,plan?.flora||'',plan?.bits.flora||0,plan?.slow||1);
    fillScene(sceneLayers.fall,plan?.weather||'',plan?.bits.fall||0,plan?.slow||1);
    const paused=!!plan&&document.hidden;
    ambient.classList.toggle('scene-hush',!!plan&&sceneState.hush);ambient.classList.toggle('scene-paused',paused);pauseScene(paused);
    publish();
  }
  function sceneSnapshot(){const plan=sceneState.plan;return {enabled:sceneState.enabled,on:!!plan,plan:plan?{...plan,bits:{...plan.bits}}:null,calm:sceneState.calm,hush:sceneState.hush,lunar:sceneState.lunar?{...sceneState.lunar}:null,counts:{flora:sceneLayers.flora.children.length,fall:sceneLayers.fall.children.length},saving:sceneState.saving,notice:sceneState.notice};}
  // 每分钟看一眼：白天黑夜、日子换了就重画；过了午夜再读一次今天是什么日子；设了城市、开着天气时，读过天气 20 分钟以后或者过了午夜再读一次
  // （本地服务那份结果留 45 分钟，不会因此多查天气）。页面在后台时不看，回到前台时马上看（这时天气由回到前台那一处去读）。
  function sceneTick({weather=true}={}){
    clearTimeout(sceneState.timer);sceneState.timer=null;
    if(document.hidden){renderScene();return;}
    sceneState.timer=setTimeout(sceneTick,SCENE_TICK);
    const day=sceneDay(),turned=!!sceneState.day&&sceneState.day!==day;sceneState.day=day;
    if(turned)void loadSpecialDay();
    if(weather&&weatherState.enabled&&weatherState.city&&(turned||Date.now()-weatherState.readAt>=SCENE_WEATHER_EVERY))void loadWeather();
    renderScene();
  }
  document.addEventListener('visibilitychange',()=>sceneTick({weather:false}));
  // 人物互动的开关和系统的“减少动态效果”（syncMotion 发 nezuko:motion）、窗口变窄变宽、陪你专注（少一些、慢一些）、说晚安（暗下去）。
  window.addEventListener('nezuko:motion',()=>renderScene());
  phoneScene.addEventListener?.('change',()=>renderScene());
  window.addEventListener('nezuko:focus',event=>{const calm=event.detail?.state==='on';if(calm!==sceneState.calm){sceneState.calm=calm;renderScene();}});
  window.addEventListener('nezuko:night',event=>{const hush=['awake','asleep'].includes(event.detail?.state);if(hush!==sceneState.hush){sceneState.hush=hush;renderScene();}});
  // 设置里“天气”一栏的“场景跟着天气和季节”开关：就是 config.env 里的 SCENE，点一下只保存这一项，背景马上跟着换。
  function renderSceneSetting(){sceneSwitch.checked=sceneState.enabled;sceneSwitch.disabled=sceneState.saving||!connection.csrfToken;publish();}
  function sceneNotice(text,state=''){sceneState.notice=String(text||'');sceneState.state=state;const box=$('#scene-result');box.textContent=sceneState.notice;box.dataset.state=state;publish();}
  function applySceneSetting(value){const on=value!==false,changed=on!==sceneState.enabled;sceneState.enabled=on;writeLocal(sceneKey,on?'on':'off');if(changed)renderScene();renderSceneSetting();}
  async function setSceneEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');sceneNotice(error.message,'error');renderSceneSetting();throw error;}
    if(sceneState.saving){renderSceneSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    sceneState.saving=true;sceneNotice('正在保存…');renderSceneSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{SCENE:value===true?'on':'off'}});
      connection.scene=data.settings?.SCENE!=='off';if(settingsState.values&&data.settings?.SCENE)settingsState.values.SCENE=data.settings.SCENE;
      applySceneSetting(connection.scene);
      sceneNotice(connection.scene?'已打开：背景跟着季节换，设了所在城市时还跟着天气。':'已关闭：背景回到原来的樱花。','ready');return data;
    }catch(error){sceneNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{sceneState.saving=false;renderSceneSetting();}
  }
  sceneSwitch.addEventListener('change',()=>{void setSceneEnabled(sceneSwitch.checked===true).catch(()=>{});});
  // ---- 第一次见面的引导 ----
  // 她还不认识你时（本地服务在 /api/connection 里说 onboarding：记忆里没有名字和生日、也没设所在城市，而且没做过也没跳过；或者在设置里点了
  // “重新认识一下”），新对话的欢迎页上出一张卡片：先用她现在的口吻做个自我介绍，再一步一步问名字、所在城市和生日。每一步都能跳过，“以后再说”直接结束。
  // 名字和生日交给本地服务记进长期记忆（POST /api/onboarding/name、/api/onboarding/birthday），城市用天气那一栏同一个搜索（/api/weather/places）
  // 和保存（/api/settings）；长期记忆关着时不问名字和生日，说一句为什么。最后 POST /api/onboarding/finish，她说一句（模型说的，没说成用准备好的话）。
  // 卡片出着的时候不要开场问候。做完或“以后再说”以后，这份数据（所有账号共用）就不再出现。
  const onboardingCard=$('#onboarding'),onboardingNameInput=$('#onboarding-name-input'),onboardingCityInput=$('#onboarding-city-input'),onboardingPlaces=$('#onboarding-places');
  const onboardingMonth=$('#onboarding-month'),onboardingDay=$('#onboarding-day'),onboardingLunar=$('#onboarding-lunar');
  const ONBOARDING_LINES=Object.freeze({
    human:{intro:'初次见面，我是灶门祢豆子。以后就在这间月下小屋里陪着你啦。想先多认识你一点，可以吗？',name:'你叫什么名字呀？或者，你希望我怎么叫你？',city:'你住在哪个城市呀？告诉我的话，我会留意那边的天气，下雨的时候提醒你带伞。',birthday:'你的生日是哪一天呢？我想记下来，到时候好好给你庆祝。',thinking:'嗯……'},
    demon:{intro:'（从箱子里探出脑袋）嗯…！祢豆子。（指指自己）认识…你？',name:'（歪头）名字…？叫你…什么？',city:'住…哪里？（指指窗外）下雨…提醒你！',birthday:'生日…？（掰手指）记下来…！',thinking:'（歪头想了想）……'},
  });
  const ONBOARDING_CONTROLS=Object.freeze(['#onboarding-next','#onboarding-skip','#onboarding-later','#onboarding-name-input','#onboarding-name-save','#onboarding-city-input','#onboarding-city-search','#onboarding-month','#onboarding-day','#onboarding-lunar','#onboarding-birthday-save']);
  const ONBOARDING_STEPS=Object.freeze({intro:'认识一下',name:'名字',city:'所在城市',birthday:'生日',finish:'',later:''});
  const onboardingState={show:false,again:false,memory:true,step:'',busy:'',note:'',noteState:'',places:null,line:'',told:{name:'',city:'',birthday:''}};
  // 日子的下拉框：1 到 12 月，1 到 31 日（农历最多三十）。
  for(let month=1;month<=12;month++){const option=document.createElement('option');option.value=String(month);option.textContent=month+'月';onboardingMonth.append(option);}
  function fillOnboardingDays(){
    const keep=Number(onboardingDay.value)||1,last=onboardingLunar.checked?30:new Date(2024,Number(onboardingMonth.value)||1,0).getDate();
    onboardingDay.replaceChildren(...Array.from({length:last},(_,index)=>{const option=document.createElement('option');option.value=String(index+1);option.textContent=(index+1)+'日';return option;}));
    onboardingDay.value=String(Math.min(keep,last));
  }
  fillOnboardingDays();
  const onboardingSteps=()=>onboardingState.memory?['intro','name','city','birthday']:['intro','city'];
  const onboardingLines=()=>ONBOARDING_LINES[persona==='demon'?'demon':'human'];
  function onboardingSnapshot(){const state=onboardingState;return {show:state.show,again:state.again,memory:state.memory,step:state.step,busy:state.busy,note:state.note,noteState:state.noteState,places:state.places?state.places.map(place=>({...place})):null,line:state.line,told:{...state.told}};}
  function onboardingNote(text,state=''){onboardingState.note=String(text||'');onboardingState.noteState=state;}
  function renderOnboarding(){
    const state=onboardingState,step=state.step,lines=onboardingLines(),asking=['name','city','birthday'].includes(step),ended=step==='finish'||step==='later';
    onboardingCard.hidden=!state.show||!step;
    onboardingCard.dataset.step=step;onboardingCard.dataset.persona=persona==='demon'?'demon':'human';
    $('#onboarding-step').textContent=asking?(onboardingSteps().indexOf(step))+' / '+(onboardingSteps().length-1)+' · '+ONBOARDING_STEPS[step]:'';
    $('#onboarding-says').textContent=ended?(state.line||lines.thinking):lines[step]||'';
    $('#onboarding-says').classList.toggle('thinking',ended&&!state.line);
    $('#onboarding-name').hidden=step!=='name';$('#onboarding-city').hidden=step!=='city';$('#onboarding-birthday').hidden=step!=='birthday';
    const rows=(step==='city'&&state.places||[]).map(place=>{
      const row=document.createElement('li'),button=document.createElement('button'),name=document.createElement('b'),region=document.createElement('span');
      button.type='button';button.className='weather-place onboarding-place';name.textContent=place.name;region.textContent=place.region;button.append(name,region);
      button.disabled=!!state.busy;button.addEventListener('click',()=>{void chooseOnboardingCity(place).catch(()=>{});});
      row.append(button);return row;
    });
    onboardingPlaces.replaceChildren(...rows);onboardingPlaces.hidden=!rows.length;
    const note=$('#onboarding-note');note.textContent=state.note;note.dataset.state=state.noteState;
    // 长期记忆关着时，那句说明旁边一个按钮跳到设置“记忆”页的总开关。
    $('#onboarding-memory').hidden=state.memory||!state.show||ended;
    const next=$('#onboarding-next');next.hidden=!(step==='intro'||ended&&state.line);next.textContent=step==='intro'?'好呀':'开始聊天';
    $('#onboarding-skip').hidden=!asking;$('#onboarding-later').hidden=ended;
    for(const id of ONBOARDING_CONTROLS)$(id).disabled=!!state.busy;
    publish();
  }
  // 连上本地服务、点“新对话”时：该出现就出现（先问一次具体的情况），出着的时候不要开场问候。
  async function loadOnboarding(){
    if(!isLocalPage||!connection.csrfToken||authState.view!=='chat')return onboardingSnapshot();
    try{
      const data=await historyRead('/api/onboarding');
      onboardingState.memory=data.memory!==false;onboardingState.again=data.again===true;
      if(data.show===true&&!onboardingState.show){Object.assign(onboardingState,{show:true,step:'intro',line:'',places:null,told:{name:'',city:'',birthday:''}});onboardingNote(onboardingState.memory?'':'长期记忆现在关着，名字和生日先不问；在设置的“记忆”页打开以后，可以在设置“她”这一页点“重新认识一下”再告诉她。');}
      if(data.show!==true&&onboardingState.show&&!['finish','later'].includes(onboardingState.step))onboardingState.show=false;
    }catch{}
    renderOnboarding();return onboardingSnapshot();
  }
  function onboardingFocus(){const target={name:onboardingNameInput,city:onboardingCityInput,birthday:onboardingMonth}[onboardingState.step]||$('#onboarding-next');if(target&&!onboardingCard.hidden)target.focus({preventScroll:true});}
  function nextOnboardingStep(){
    const steps=onboardingSteps(),at=steps.indexOf(onboardingState.step);
    if(at>=0&&at<steps.length-1){onboardingState.step=steps[at+1];onboardingState.places=null;if(onboardingState.memory)onboardingNote('');renderOnboarding();onboardingFocus();return onboardingSnapshot();}
    return finishOnboarding(false);
  }
  // 一次只做一件：保存名字、搜索或保存城市、保存生日、结束。出错写在卡片里那行小字上。
  async function onboardingWrite(kind,run){
    if(!isLocalPage||!connection.csrfToken){onboardingNote('本地服务未连接，请稍后再试。','error');renderOnboarding();throw new Error('本地服务未连接。');}
    if(onboardingState.busy)throw new Error('正在处理上一步，请稍候。');
    onboardingState.busy=kind;renderOnboarding();
    try{return await run();}
    catch(error){onboardingNote(error.message||'没有完成，请稍后重试。','error');throw error;}
    finally{onboardingState.busy='';renderOnboarding();}
  }
  async function saveOnboardingName(value=onboardingNameInput.value){
    const name=String(value??'').replace(/\s+/g,' ').trim();
    if(!name){onboardingNote('写一下名字，或者点“跳过这一步”。','error');renderOnboarding();return null;}
    await onboardingWrite('name',async()=>{const data=await historyWrite('/api/onboarding/name',{name});onboardingState.told.name=String(data.name||name);onboardingNameInput.value='';});
    if(memoryState.loaded)void loadMemory().catch(()=>{});
    return nextOnboardingStep();
  }
  async function searchOnboardingCity(value=onboardingCityInput.value){
    const text=String(value??'').replace(/\s+/g,' ').trim();
    if(!text){onboardingNote('写一下城市的名字，或者点“跳过这一步”。','error');renderOnboarding();return null;}
    onboardingCityInput.value=text;
    return onboardingWrite('search',async()=>{
      const data=await historyWrite('/api/weather/places',{name:text});
      onboardingState.places=(Array.isArray(data.places)?data.places:[]).map(cleanPlace).filter(Boolean).slice(0,5);
      onboardingNote(onboardingState.places.length?'点一个就记下。没有你要的，可以换个写法，或者写附近的大城市。':'没有找到“'+text+'”，换个写法试试，或者写附近的大城市。',onboardingState.places.length?'':'error');
      return onboardingState.places.map(place=>({...place}));
    });
  }
  async function chooseOnboardingCity(place){
    const chosen=cleanPlace(place);if(!chosen)throw new Error('这个地点不完整，请重新搜索。');
    await onboardingWrite('city',async()=>{
      const data=await historyWrite('/api/settings',{changes:{WEATHER_CITY:chosen.name,WEATHER_LATITUDE:chosen.latitude,WEATHER_LONGITUDE:chosen.longitude}});
      if(settingsState.values&&data.settings)for(const key of ['WEATHER_CITY','WEATHER_LATITUDE','WEATHER_LONGITUDE'])settingsState.values[key]=data.settings[key];
      weatherState.city=String(data.settings?.WEATHER_CITY||chosen.name);onboardingState.told.city=weatherState.city;onboardingCityInput.value='';
    });
    void loadWeather();
    return nextOnboardingStep();
  }
  async function saveOnboardingBirthday({month=onboardingMonth.value,day=onboardingDay.value,lunar=onboardingLunar.checked}={}){
    await onboardingWrite('birthday',async()=>{const data=await historyWrite('/api/onboarding/birthday',{month:Number(month),day:Number(day),lunar:lunar===true});onboardingState.told.birthday=String(data.birthday||'');});
    if(memoryState.loaded)void loadMemory().catch(()=>{});
    void loadSpecialDay();
    return nextOnboardingStep();
  }
  // 结束：skipped 是“以后再说”。她说最后一句（等的时候显示“嗯……”），之后这份数据不再出现引导。
  async function finishOnboarding(skipped=false){
    if(onboardingState.busy)throw new Error('正在处理上一步，请稍候。');
    onboardingState.step=skipped?'later':'finish';onboardingState.line='';onboardingState.places=null;onboardingNote('');renderOnboarding();
    try{
      await onboardingWrite('finish',async()=>{const data=await historyWrite('/api/onboarding/finish',{skipped:skipped===true});onboardingState.line=String(data.line||'').slice(0,120);});
    }catch{onboardingState.line=onboardingState.line||'';}
    connection.onboarding=false;onboardingState.again=false;
    if(!onboardingState.line){onboardingState.show=false;}
    renderOnboarding();onboardingFocus();return onboardingSnapshot();
  }
  function closeOnboarding(){if(!onboardingState.show)return false;onboardingState.show=false;onboardingState.step='';renderOnboarding();field.focus({preventScroll:true});return true;}
  $('#onboarding-next').addEventListener('click',()=>{if(onboardingState.step==='intro')void nextOnboardingStep();else closeOnboarding();});
  $('#onboarding-skip').addEventListener('click',()=>{void nextOnboardingStep();});
  $('#onboarding-later').addEventListener('click',()=>{void finishOnboarding(true).catch(()=>{});});
  $('#onboarding-memory').addEventListener('click',()=>openSettings('memory-switch'));
  $('#onboarding-name').addEventListener('submit',event=>{event.preventDefault();void saveOnboardingName().catch(()=>{});});
  $('#onboarding-city').addEventListener('submit',event=>{event.preventDefault();void searchOnboardingCity().catch(()=>{});});
  $('#onboarding-birthday').addEventListener('submit',event=>{event.preventDefault();void saveOnboardingBirthday().catch(()=>{});});
  onboardingMonth.addEventListener('change',fillOnboardingDays);onboardingLunar.addEventListener('change',fillOnboardingDays);
  // 设置“她”这一页“人设”一栏的“重新认识一下”：本地服务记下再来一次，关上设置，回到新对话，卡片从自我介绍开始。
  // “模型和服务”里有没保存的改动时先问一句（见“关窗口时的确认条”），保存或不保存以后再来。
  async function restartOnboarding(){
    if(connectionDialog.open&&!settingsState.saving&&settingsDirtyKeys().length){requestCloseSettings(()=>{void restartOnboarding().catch(()=>{});});return null;}
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');$('#onboarding-result').textContent=error.message;$('#onboarding-result').dataset.state='error';throw error;}
    const box=$('#onboarding-result');box.textContent='';box.dataset.state='';
    try{await historyWrite('/api/onboarding/restart',{});}
    catch(error){box.textContent=error.message||'没有成功，请稍后重试。';box.dataset.state='error';publish();throw error;}
    connection.onboarding=true;onboardingState.show=false;onboardingState.step='';
    connectionDialog.close();resetConversation();await loadOnboarding();onboardingFocus();return onboardingSnapshot();
  }
  $('#onboarding-restart').addEventListener('click',()=>{void restartOnboarding().catch(()=>{});});
  // ---- 睡前的晚安 ----
  // 本机时间 21:30 到次日 5:00（按本地服务的时钟），立绘旁边出现“🌙 晚安”；设置里的 GOODNIGHT 关着、没连上本地服务时不出现。点了以后页面慢慢暗下来
  // （一层遮罩，她脸那里留着一点光），本地服务按当前人设、时间、记忆、今天的日子和天气说一两句晚安（POST /api/goodnight；模型没说成时用它准备的句子），
  // 还可以“讲个睡前故事”（POST /api/goodnight/story，一晚一个）。说完过一会儿她闭上眼睛睡着，状态小字是“晚安……”。点“我还不睡”、点一下周围或按 Esc
  // 就退出，她醒过来说一句。晚安和故事都不进聊天记录；本地服务只记下几点道的晚安。人物那边用 nezuko:night：awake、asleep、off。
  const goodnightView=$('#goodnight'),goodnightPanel=$('#goodnight-panel'),goodnightToggle=$('#goodnight-toggle'),goodnightSwitch=$('#setting-GOODNIGHT');
  const NIGHT_FROM=21*60+30,NIGHT_TO=5*60,NIGHT_WAIT=40000,STORY_WAIT=75000,NIGHT_FADE=1400;
  // 连不上本地服务时她自己说的晚安，和退出时她醒过来说的一句。
  const NIGHT_WORDS=Object.freeze({human:'晚安，好好睡一觉吧。',demon:'嗯嗯…晚安。'});
  const NIGHT_STAY=Object.freeze({human:'诶？还不睡呀…那我再陪你一会儿',demon:'唔？（揉揉眼睛）嗯…'});
  // phase：saying（在想晚安）、said（说了）、telling（在想故事）、told（讲了）、asleep（睡着了）。
  const nightState={open:false,phase:'',text:'',story:'',source:'',told:false,note:'',controller:null,sleepTimer:null,fadeTimer:null,back:null};
  const goodnightSetting={saving:false,notice:'',state:''};let nightCheckTimer=null,nightShown=null,nightPress=false;
  const nightNow=()=>{const now=new Date(pageNow()),minutes=now.getHours()*60+now.getMinutes();return minutes>=NIGHT_FROM||minutes<NIGHT_TO;};
  const goodnightAvailable=()=>isLocalPage&&!!connection.csrfToken&&connection.goodnight===true&&nightNow();
  const tellNight=(state,detail={})=>window.dispatchEvent(new CustomEvent('nezuko:night',{detail:{state,...detail}}));
  function goodnightSnapshot(){const state=nightState;return {available:goodnightAvailable(),shown:!goodnightToggle.hidden,open:state.open,phase:state.phase,text:state.text,story:state.story,source:state.source,told:state.told,note:state.note};}
  function renderGoodnight(){scheduleSuggestions();renderCall();
    const state=nightState,phase=state.phase,waiting=phase==='saying'||phase==='telling',available=goodnightAvailable();nightShown=available;
    goodnightToggle.hidden=!(state.open||available);goodnightToggle.setAttribute('aria-expanded',String(state.open));$('#goodnight-from-guide').hidden=!available;
    goodnightView.dataset.phase=phase;
    $('#goodnight-wait').hidden=!waiting;$('#goodnight-wait-text').textContent=phase==='telling'?'她在想一个睡前故事…':phase==='saying'?'她在想怎么跟你说晚安…':'';
    const words=$('#goodnight-words');words.textContent=state.text;words.hidden=!state.text;
    const story=$('#goodnight-story');if(story.textContent!==state.story)story.textContent=state.story;story.hidden=!state.story;
    const note=$('#goodnight-note');note.textContent=state.note;note.hidden=!state.note;
    $('#goodnight-story-button').hidden=state.told||waiting;
    publish();
  }
  // 每半分钟看一眼现在是不是夜里，入口跟着出现或消失（和上一次画的时候不一样才重画）。
  function checkNight(){clearTimeout(nightCheckTimer);nightCheckTimer=setTimeout(checkNight,30000);scheduleSuggestions();if(goodnightAvailable()!==nightShown)renderGoodnight();}
  // 遮罩里留着光的地方：她的脸（立绘 1024×1536 里大约 (512, 360)）。
  function placeMoonlight(){
    const box=$('#character-canvas').getBoundingClientRect();if(!box.width||!box.height)return;
    goodnightView.style.setProperty('--moon-x',Math.round(box.left+box.width/2)+'px');goodnightView.style.setProperty('--moon-y',Math.round(box.top+box.height*360/1536)+'px');
  }
  // 请本地服务说晚安或讲故事。退出或换了一件事时返回 null；本地服务说不行（白天、关着、还在说上一句：4xx）时带着它的说明；
  // 连不上、出错或超时时是空的说明，由她自己说一句。
  async function askNight(kind){
    const controller=new AbortController();nightState.controller?.abort();nightState.controller=controller;
    let reply;
    try{
      const data=await historyWrite(kind==='story'?'/api/goodnight/story':'/api/goodnight',{},true,AbortSignal.any([controller.signal,AbortSignal.timeout(kind==='story'?STORY_WAIT:NIGHT_WAIT)]));
      reply=typeof data.text==='string'&&data.text.trim()?{text:data.text.trim().slice(0,kind==='story'?500:120),source:data.source==='model'?'model':'local'}:{error:''};
    }catch(error){reply={error:error?.status>=400&&error.status<500?String(error.message||''):''};}
    if(nightState.controller!==controller)return null;
    nightState.controller=null;return reply;
  }
  // 说完过一会儿睡着：按字数，3 到 8 秒；念出来了的（quick），念完 1.5 秒就睡着。
  function scheduleSleep(text,{quick=false}={}){
    clearTimeout(nightState.sleepTimer);
    nightState.sleepTimer=setTimeout(()=>{
      nightState.sleepTimer=null;if(!nightState.open||!['said','told'].includes(nightState.phase))return;
      nightState.phase='asleep';tellNight('asleep');renderGoodnight();
    },quick?1500:Math.min(8000,3000+Array.from(String(text||'')).length*40));
  }
  // 晚安和睡前故事：她的声音开着就念出来（慢一点，见“她的声音”），念完再睡着；不念时照旧按字数等一会儿。
  function nightSpeak(text){if(!voiceGoodnight(text,()=>{if(nightState.open)scheduleSleep(text,{quick:true});}))scheduleSleep(text);}
  async function openGoodnight(){
    if(nightState.open)return goodnightSnapshot();
    if(!goodnightAvailable())return null;
    hangUp('night');
    clearTimeout(nightState.fadeTimer);nightState.fadeTimer=null;clearTimeout(nightState.sleepTimer);nightState.sleepTimer=null;
    Object.assign(nightState,{open:true,phase:'saying',text:'',story:'',source:'',told:false,note:'',back:document.activeElement});
    placeMoonlight();goodnightView.hidden=false;goodnightView.classList.remove('shown');void goodnightView.offsetWidth;goodnightView.classList.add('shown');
    tellNight('awake');renderGoodnight();$('#goodnight-stay').focus({preventScroll:true});
    const reply=await askNight('goodnight');
    if(!reply||!nightState.open)return goodnightSnapshot();
    // 本地服务说现在不行：写出原因，不睡。连不上：她自己说一句晚安。
    if(!reply.text&&reply.error){nightState.phase='said';nightState.note=reply.error;renderGoodnight();return goodnightSnapshot();}
    nightState.text=reply.text||NIGHT_WORDS[persona]||NIGHT_WORDS.human;nightState.source=reply.text?reply.source:'page';nightState.phase='said';
    tellNight('awake',{text:nightState.text});renderGoodnight();nightSpeak(nightState.text);
    return goodnightSnapshot();
  }
  async function tellStory(){
    if(!nightState.open||nightState.told||nightState.phase==='saying'||nightState.phase==='telling')return null;
    clearTimeout(nightState.sleepTimer);nightState.sleepTimer=null;
    nightState.phase='telling';nightState.note='';tellNight('awake');renderGoodnight();
    const reply=await askNight('story');
    if(!reply||!nightState.open)return goodnightSnapshot();
    if(reply.text){nightState.story=reply.text;nightState.told=true;nightState.phase='told';renderGoodnight();$('#goodnight-story').scrollTop=0;nightSpeak(reply.text);}
    else{nightState.phase='said';nightState.note=reply.error||'故事没讲成……下次再讲给你听。';renderGoodnight();scheduleSleep(nightState.text);}
    return goodnightSnapshot();
  }
  // 我还不睡：遮罩慢慢退掉，她醒过来说一句；还在想的晚安或故事不要了。
  function closeGoodnight(){
    if(!nightState.open)return false;
    voiceStop('night');nightState.controller?.abort();nightState.controller=null;clearTimeout(nightState.sleepTimer);nightState.sleepTimer=null;
    nightState.open=false;nightState.phase='';goodnightView.classList.remove('shown');
    clearTimeout(nightState.fadeTimer);nightState.fadeTimer=setTimeout(()=>{nightState.fadeTimer=null;if(!nightState.open)goodnightView.hidden=true;},reducedMotion.matches?0:NIGHT_FADE);
    tellNight('off',{text:NIGHT_STAY[persona]||NIGHT_STAY.human});renderGoodnight();
    const back=nightState.back;nightState.back=null;
    (back&&back!==document.body&&document.contains(back)&&!back.closest('#goodnight')?back:goodnightToggle).focus({preventScroll:true});
    return true;
  }
  goodnightToggle.addEventListener('click',()=>{voicePrime();void openGoodnight();});
  // “互动玩法”里的“现在说晚安”：手机上正在对话时聊天盖住了她旁边的按钮，从这里打开，和陪你专注一样。
  $('#goodnight-from-guide').addEventListener('click',()=>{voicePrime();if(interactionGuide.open)interactionGuide.close();void openGoodnight();});
  $('#goodnight-story-button').addEventListener('click',()=>{voicePrime();void tellStory();});
  $('#goodnight-stay').addEventListener('click',()=>{closeGoodnight();});
  // 点一下周围（框外的遮罩）就退出：按下和松开都要在框外，在故事上拖着选字、松开时滑到框外不算。
  goodnightView.addEventListener('pointerdown',event=>{nightPress=!goodnightPanel.contains(event.target);},{passive:true});
  goodnightView.addEventListener('click',event=>{const pressed=nightPress;nightPress=false;if(pressed&&!goodnightPanel.contains(event.target))closeGoodnight();});
  window.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing&&nightState.open&&!connectionDialog.open&&!notebookDialog.open&&!previewDialog.open&&!interactionGuide.open)closeGoodnight();});
  window.addEventListener('resize',()=>{if(nightState.open)placeMoonlight();},{passive:true});
  // 设置“她”这一页“她会做的事”里的“晚安”开关：就是 config.env 里的 GOODNIGHT，点一下只保存这一项。
  function renderGoodnightSetting(){goodnightSwitch.checked=connection.goodnight===true;goodnightSwitch.disabled=goodnightSetting.saving||!connection.csrfToken;publish();}
  function goodnightNotice(text,state=''){goodnightSetting.notice=String(text||'');goodnightSetting.state=state;const box=$('#goodnight-result');box.textContent=goodnightSetting.notice;box.dataset.state=state;publish();}
  async function setGoodnightEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');goodnightNotice(error.message,'error');renderGoodnightSetting();throw error;}
    if(goodnightSetting.saving){renderGoodnightSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    goodnightSetting.saving=true;goodnightNotice('正在保存…');renderGoodnightSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{GOODNIGHT:value===true?'on':'off'}});
      connection.goodnight=data.settings?.GOODNIGHT!=='off';if(settingsState.values&&data.settings?.GOODNIGHT)settingsState.values.GOODNIGHT=data.settings.GOODNIGHT;
      goodnightNotice(connection.goodnight?'已打开晚安：晚上 9 点半到第二天早上 5 点，立绘旁边会出现“晚安”。':'已关闭晚安：立绘旁边不再出现“晚安”。','ready');return data;
    }catch(error){goodnightNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{goodnightSetting.saving=false;renderGoodnightSetting();renderGoodnight();}
  }
  goodnightSwitch.addEventListener('change',()=>{void setGoodnightEnabled(goodnightSwitch.checked===true).catch(()=>{});});
  // ---- 提醒和待办 ----
  // 她在聊天里用工具设的提醒和记的待办（本地服务的 data/reminders.json）。到点时本地服务在设提醒的那段对话里追加她的一句话；页面每 15 秒问一次
  // GET /api/reminders（页面在后台时浏览器会放慢，回到前台马上再问），看有没有刚提醒过、页面还没提示过的（unseen）：有的话弹一条提示、人物点一下头，
  // 有浏览器通知的权限时（陪你专注时征求过的）再发一条通知；正在看的就是那段对话时重新读一次，让那句话出现。刚打开页面时有之前没提示过的，提示“你有 N 条提醒”。
  // 提示过的告诉本地服务（POST /api/reminders/seen），别的窗口和下次打开就不再提示。小本子的“提醒和待办”一页列出快到的提醒、待办和最近的记录，
  // 可以取消提醒、把待办标成完成。设置“她”这一页“她会做的事”里的“提醒和待办”开关是 config.env 的 REMINDERS。
  const reminderToast=$('#reminder-toast'),REMINDER_POLL=15000;
  const reminderState={loaded:false,enabled:true,upcoming:[],todos:[],history:[],busy:'',error:'',toast:null,announced:new Set()};
  const remindersSetting={saving:false,notice:'',state:''};let reminderPollTimer=null;
  const cleanReminderItem=item=>item&&typeof item.id==='string'&&/^[rt][0-9a-f]{6}$/.test(item.id)&&typeof item.text==='string'?{id:item.id,kind:item.kind==='todo'?'todo':'reminder',text:item.text.slice(0,100),at:Number(item.at)||null,when:String(item.when||'').slice(0,40),repeat:String(item.repeat||'none'),repeatText:String(item.repeatText||'').slice(0,10),status:String(item.status||''),statusText:String(item.statusText||'').slice(0,10),firedAt:Number(item.firedAt)||null,endedAt:Number(item.endedAt)||null,late:item.late===true,conversationId:validSessionId(item.conversationId)?item.conversationId:null,messageId:typeof item.messageId==='string'?item.messageId.slice(0,160):null}:null;
  function remindersSnapshot(){const state=reminderState,copy=list=>list.map(item=>({...item}));return {loaded:state.loaded,enabled:state.enabled,upcoming:copy(state.upcoming),todos:copy(state.todos),history:copy(state.history),busy:state.busy,error:state.error,toast:state.toast?{...state.toast}:null,notification:typeof window.Notification==='function'?window.Notification.permission:'unsupported'};}
  function fillReminders(data){
    reminderState.loaded=true;reminderState.enabled=data?.enabled!==false;
    for(const key of ['upcoming','todos','history'])reminderState[key]=(Array.isArray(data?.[key])?data[key]:[]).map(cleanReminderItem).filter(Boolean);
    renderReminders();return (Array.isArray(data?.unseen)?data.unseen:[]).map(cleanReminderItem).filter(Boolean);
  }
  async function loadReminders(){
    if(!isLocalPage||!connection.csrfToken||authState.view!=='chat')return remindersSnapshot();
    const away=!reminderState.loaded;let data;
    try{data=await historyRead('/api/reminders');}catch{return remindersSnapshot();}
    const fresh=fillReminders(data).filter(item=>!reminderState.announced.has(item.id));
    if(fresh.length)await announceReminders(fresh,{away});
    return remindersSnapshot();
  }
  function scheduleReminderPoll(){
    if(!isLocalPage||!connection.csrfToken||connection.reminders===false||authState.view!=='chat'){clearTimeout(reminderPollTimer);reminderPollTimer=null;return;}
    if(reminderPollTimer)return;
    reminderPollTimer=setTimeout(()=>{reminderPollTimer=null;void loadReminders().finally(scheduleReminderPoll);},REMINDER_POLL);
  }
  // 弹一条提示：刚提醒的（页面开着）是“⏰ 带伞”，打开页面时才看到的是“你有 1 条提醒：带伞”“你有 3 条提醒”。“去看看”打开最近那条所在的对话。
  async function announceReminders(items,{away=false}={}){
    for(const item of items)reminderState.announced.add(item.id);
    const latest=items.at(-1),count=items.length;
    const text=away?(count>1?'你有 '+count+' 条提醒，最近一条：'+latest.text:'你有 1 条提醒：'+latest.text):(count>1?'到点啦（'+count+' 条）：'+latest.text:'到点啦：'+latest.text);
    reminderState.toast={text,conversationId:latest.conversationId,messageId:latest.messageId,ids:items.map(item=>item.id),away};renderReminderToast();
    // 她点一下头；页面开着时再发一条浏览器通知（有权限的话）。
    if(cuesAllowed())window.dispatchEvent(new CustomEvent('nezuko:cue',{detail:{cue:'nod'}}));
    if(!away)for(const item of items)notifyReminder(item);
    // 那句话写在正在看的这段对话里：重新读一次；不然刷新历史列表，那段对话排到最上面。
    const id=aliases.get(sessionId)||sessionId;
    if(items.some(item=>item.conversationId===id)&&chatCount&&!stateFor().pending&&!stateFor().data?.busy){
      try{const state=stateFor(id),epoch=state.epoch,data=await historyRead('/api/sessions/'+encodeURIComponent(id));storeSnapshot(id,data,{epoch});
        // 到点时她说的那句话在正在看的这段对话里：自动念出来开着就念（只念当前打开的这段对话）。
        const mine=items.filter(item=>item.conversationId===id).at(-1),row=!away&&mine?data.messages.find(message=>message.id===mine.messageId&&message.role==='assistant'):null;
        if(row&&sessionId===id)voiceAuto('reminder',row.content,{messageId:row.id});
      }catch{}
    }
    void refreshHistory();
    try{await historyWrite('/api/reminders/seen',{ids:items.map(item=>item.id)});}catch{}
  }
  function notifyReminder(item){
    const Notice=window.Notification;
    if(typeof Notice!=='function'||Notice.permission!=='granted')return false;
    try{const note=new Notice('祢豆子：到点啦',{body:item.text,tag:'nezuko-reminder-'+item.id});note.onclick=()=>{try{window.focus();}catch{}note.close?.();if(item.conversationId)void openHistory(item.conversationId);};return true;}catch{return false;}
  }
  function renderReminderToast(){
    const toast=reminderState.toast;reminderToast.hidden=!toast;
    // 放在顶栏下面，不挡住顶栏的按钮（顶栏的高度随宽度、有没有在对话里而不同，所以每次按它现在的位置放）。
    if(toast)reminderToast.style.top=Math.max(10,Math.round($('#nezuko-view .topbar').getBoundingClientRect().bottom)+10)+'px';
    $('#reminder-toast-text').textContent=toast?toast.text:'';$('#reminder-toast-open').hidden=!toast?.conversationId;
    publish();
  }
  function closeReminderToast(){if(!reminderState.toast)return false;reminderState.toast=null;renderReminderToast();return true;}
  $('#reminder-toast-close').addEventListener('click',()=>closeReminderToast());
  $('#reminder-toast-open').addEventListener('click',()=>{const id=reminderState.toast?.conversationId;closeReminderToast();if(id)void openHistory(id);});
  // 小本子的“提醒和待办”一页。
  const reminderList=(selector,items,row)=>{const list=$(selector);list.replaceChildren(...items.map(row));list.hidden=!items.length;};
  function reminderRow(item){
    const row=document.createElement('li');row.className='reminder-item '+item.kind+' status-'+item.status;row.dataset.id=item.id;
    const text=document.createElement('p');text.className='reminder-text';text.textContent=item.text;
    const meta=document.createElement('p');meta.className='reminder-meta';
    meta.textContent=item.kind==='todo'?(item.status==='pending'?'待办':item.statusText):[item.when,item.repeat!=='none'?item.repeatText:'',item.status==='pending'?'':item.statusText+(item.late?'（晚了一会儿）':'')].filter(Boolean).join(' · ');
    row.append(text,meta);
    const actions=document.createElement('div');actions.className='diary-actions reminder-actions';
    const action=(label,className,run)=>{const button=document.createElement('button');button.type='button';button.className='notebook-link '+className;button.textContent=label;button.disabled=!!reminderState.busy;button.addEventListener('click',()=>{void run().catch(()=>{});});actions.append(button);};
    if(item.status==='pending'&&item.kind==='reminder')action('取消这个提醒','reminder-cancel',()=>changeReminder('/api/reminders/cancel',item.id));
    if(item.status==='pending'&&item.kind==='todo'){action('做完了','reminder-done',()=>changeReminder('/api/reminders/done',item.id));action('不用做了','reminder-cancel',()=>changeReminder('/api/reminders/cancel',item.id));}
    if(item.status==='fired'&&item.conversationId)action('去看看','reminder-open',async()=>{closeNotebook();await openHistory(item.conversationId);});
    if(actions.children.length)row.append(actions);
    return row;
  }
  function renderReminders(){scheduleSuggestions();
    const state=reminderState;
    const note=$('#reminders-note');note.dataset.state=state.error?'error':'';
    note.textContent=state.error||(!state.loaded?'':!state.enabled?'提醒和待办关着：她不会帮你设提醒、记待办，到点也不会叫你；已经有的还留在这里。':!state.upcoming.length&&!state.todos.length&&!state.history.length?'还没有提醒和待办。聊天时跟她说“明早八点提醒我带伞”“记一下要买猫粮”，她就会记下来。':'');
    reminderList('#reminders-upcoming',state.upcoming,reminderRow);reminderList('#reminders-todos',state.todos,reminderRow);reminderList('#reminders-history',state.history,reminderRow);
    for(const [id,list] of [['#reminders-upcoming-title',state.upcoming],['#reminders-todos-title',state.todos],['#reminders-history-title',state.history]])$(id).hidden=!list.length;
    const Notice=window.Notification,permission=typeof Notice==='function'?Notice.permission:'unsupported';
    $('#reminders-notify').hidden=!(state.enabled&&permission==='default');
    $('#reminders-open-settings').hidden=state.enabled||!state.loaded;
    if(notebookDialog.open)publish();
  }
  async function changeReminder(route,id){
    if(!isLocalPage||!connection.csrfToken)throw new Error('本地服务未连接。');
    if(reminderState.busy)throw new Error('上一个操作还没完成，请稍候。');
    reminderState.busy=route;reminderState.error='';renderReminders();
    try{fillReminders(await historyWrite(route,{id}));return remindersSnapshot();}
    catch(error){reminderState.error=error.message||'没有完成，请稍后重试。';throw error;}
    finally{reminderState.busy='';renderReminders();publish();}
  }
  const cancelReminder=id=>changeReminder('/api/reminders/cancel',id),finishTodo=id=>changeReminder('/api/reminders/done',id);
  // 请浏览器给通知的权限（要在点击里问）：和陪你专注用的是同一个权限。
  $('#reminders-notify').addEventListener('click',()=>{const Notice=window.Notification;if(typeof Notice!=='function'||Notice.permission!=='default')return;try{const asked=Notice.requestPermission();if(asked&&typeof asked.then==='function')asked.then(()=>{renderReminders();publish();},()=>{});}catch{}});
  $('#reminders-open-settings').addEventListener('click',()=>{closeNotebook();openSettings('reminders');});
  // 设置“她”这一页“她会做的事”里的“提醒和待办”开关：就是 config.env 里的 REMINDERS，点一下只保存这一项。关掉后她不再有这些工具，到点也不再检查。
  const remindersSwitch=$('#setting-REMINDERS');
  function renderRemindersSetting(){remindersSwitch.checked=connection.reminders!==false;remindersSwitch.disabled=remindersSetting.saving||!connection.csrfToken;publish();}
  function remindersNotice(text,state=''){remindersSetting.notice=String(text||'');remindersSetting.state=state;const box=$('#reminders-result');box.textContent=remindersSetting.notice;box.dataset.state=state;publish();}
  async function setRemindersEnabled(value){
    if(!isLocalPage||!connection.csrfToken){const error=new Error('本地服务未连接，暂时不能修改设置。');remindersNotice(error.message,'error');renderRemindersSetting();throw error;}
    if(remindersSetting.saving){renderRemindersSetting();throw new Error('正在保存上一次的改动，请稍候。');}
    remindersSetting.saving=true;remindersNotice('正在保存…');renderRemindersSetting();
    try{
      const data=await historyWrite('/api/settings',{changes:{REMINDERS:value===true?'on':'off'}});
      connection.reminders=data.settings?.REMINDERS!=='off';if(settingsState.values&&data.settings?.REMINDERS)settingsState.values.REMINDERS=data.settings.REMINDERS;
      reminderState.enabled=connection.reminders;renderReminders();scheduleReminderPoll();
      remindersNotice(connection.reminders?'已打开提醒和待办：聊天时跟她说什么时候提醒你，到点她会在那段对话里叫你。':'已关闭提醒和待办：她不再帮你设提醒、记待办，到点也不会叫你。','ready');return data;
    }catch(error){remindersNotice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{remindersSetting.saving=false;renderRemindersSetting();}
  }
  remindersSwitch.addEventListener('change',()=>{void setRemindersEnabled(remindersSwitch.checked===true).catch(()=>{});});
  // ---- 她的声音 ----
  // 设置里“声音”一栏打开“她的声音”（config.env 的 VOICE，默认关）以后，她能把自己说的话念出来：每条回复的操作按钮那一行有 🔊，点一下念这一条，再点一下停；
  // “自动念出来”（VOICE_AUTO）是闲聊时（默认）或她说的每一句时，这个页面自己发出、从头看着生成的回复跟着念（分条回复按气泡出现的顺序，一段写完就先念），
  // 开场问候、到点时她在正在看的这段对话里说的那句话也念；晚安和睡前故事声音开着就念、慢一点（那是你自己点的晚安）。念什么、怎么分段由 motion-engine.js 的
  // speechPlan 决定：只念她说出口的话，认真帮忙的只念开头那句，鬼时期只念“嗯嗯！”这类声音。每一段交给本地服务（POST /api/voice/speak，它带着密钥去问
  // 硅基流动，念过的存在本机），拿回一个本机的地址用 <audio> 边收边放，念这一段时先要下一段；声音接到 Web Audio 上调音量、读声音的大小，带着她轻轻点头
  // （nezuko:voice）。同一时间只有一个声音：你开始打字、发新消息、开始录音、换对话、点“停止生成”、按 Esc、开始专注时马上停，停下的那次回复不再接着念。
  // 陪你专注时不自动念。浏览器还没允许放声音（页面打开后还没被点过）时，自动念的那次就不念、不报错，🔊 照样能点。出错时在那条回复下面用她的口吻说一句，
  // 详细信息收起来；晚安时写在晚安的小框里，试听时写在设置里。
  const VOICE_AUDIO=/^\/api\/voice\/audio\/[a-f0-9]{64}\.(mp3|wav|ogg)$/;
  const VOICE_PRESETS=Object.freeze([['claire','温柔女声'],['diana','欢快女声'],['anna','沉稳女声'],['bella','激情女声'],['alex','沉稳男声'],['benjamin','低沉男声'],['charles','磁性男声'],['david','欢快男声']]);
  const VOICE_SAMPLES=Object.freeze({human:'你好呀，我是祢豆子。今天也辛苦啦，要好好休息哦。',demon:'嗯嗯！'});
  const VOICE_LINES=Object.freeze({
    human:{other:'嗓子好像出了点问题……这次先不念了，详细信息在下面。',network:'网好像不太好，声音没传过来……等一会儿再点一下 🔊 吧。',busy:'一下子要念的太多了……等一会儿再点一下 🔊 吧。',key:'硅基流动说钥匙不对，我发不出声音……去设置的“模型和服务”里看看 API Key 吧。',quota:'硅基流动说额度不够了，我先不出声了……',unsupported:'现在接的服务商没法让我说话……换成硅基流动就可以了。',blocked:'浏览器还不让放声音……再点一下 🔊 试试。',empty:'这一条没有要念出来的话哦'},
    demon:{other:'嗯…（摸摸喉咙，摇摇头）',network:'网…不好。（歪头）',busy:'太多了…等一下。（摆摆手）',key:'钥匙…不对。（摇摇头）',quota:'嗯…没有了。（摇摇头）',unsupported:'嗯…说不了。（摇摇头）',blocked:'嗯？（指指 🔊）再点…一下。',empty:'嗯…（摇摇头）'},
  });
  function voiceLineKind(error){
    const text=String(error?.message||error||''),code=String(error?.code||'');
    if(code==='BLOCKED')return 'blocked';
    if(code==='VOICE_BUSY'||/太多了/.test(text))return 'busy';
    if(code==='VOICE_UNSUPPORTED'||/没有语音接口/.test(text))return 'unsupported';
    if(/API Key|密钥/.test(text))return 'key';
    if(/额度/.test(text))return 'quota';
    if(/无法连接|网络|Failed to fetch|NetworkError|本地服务/.test(text))return 'network';
    return 'other';
  }
  const voiceUsable=()=>isLocalPage&&!!connection.csrfToken&&connection.voice===true&&connection.voiceSupported===true;
  const voiceAutoMode=()=>['off','all'].includes(connection.voiceAuto)?connection.voiceAuto:'chat';
  const voiceFocusing=()=>!!focusState.timer&&focusState.timer.kind==='focus';
  const voiceAutoAllowed=()=>voiceUsable()&&voiceAutoMode()!=='off'&&!voiceFocusing()&&!nightState.open;
  const voiceVolume=()=>{const value=Number(connection.voiceVolume);return Math.max(0,Math.min(100,Number.isFinite(value)?value:80))/100;};
  // Web Audio：声音 → 音量 → 读声音大小 → 喇叭。第一次要用时建好；浏览器不支持时不建，<audio> 自己放（她不点头）。
  function voiceGraph(){
    if(voiceState.context)return voiceState.context;
    const Context=window.AudioContext||window.webkitAudioContext;if(typeof Context!=='function')return null;
    try{
      const context=new Context(),gain=context.createGain(),analyser=context.createAnalyser();analyser.fftSize=1024;gain.connect(analyser);analyser.connect(context.destination);
      Object.assign(voiceState,{context,gain,analyser,samples:new Float32Array(analyser.fftSize)});applyVoiceVolume();return context;
    }catch{return null;}
  }
  function applyVoiceVolume(value=voiceVolume()){if(voiceState.gain)voiceState.gain.gain.value=value;const current=voiceState.current;if(current?.audio&&!current.source)current.audio.volume=value;}
  // 浏览器只在你点了、按了键的那一下里允许开始放声音：发消息、点 🔊、说晚安、试听的时候顺便把声音叫醒。
  function voicePrime(){if(!voiceUsable()&&!connectionDialog.open)return;const context=voiceGraph();if(context?.state==='suspended')void context.resume().catch(()=>{});}
  // 她现在的声音有多大（0 到 1），给人物点头用。
  function voiceLevel(){
    const {analyser,samples}=voiceState;if(!analyser||!voiceState.current?.playing)return 0;
    analyser.getFloatTimeDomainData(samples);let sum=0;for(const value of samples)sum+=value*value;
    return Math.max(0,Math.min(1,(Math.sqrt(sum/samples.length)-0.008)/0.12));
  }
  function voiceSpeaking(on){window.dispatchEvent(new CustomEvent('nezuko:voice',{detail:on?{on:true,level:voiceLevel}:{on:false}}));}
  // 一段要念的话。kind：reply（跟着生成念）、message（点 🔊）、greeting、reminder、goodnight、preview（试听）；chunks：speechPlan 分好的一段一段；
  // auto：自动念的（浏览器不让放时不报错）；who：按哪种人设念（试听另一种人设时不是现在的）。
  function voiceUtterance(kind,{messageId=null,slow=false,voice=null,preview=false,auto=false,onEnd=null,who=persona}={}){
    return {id:++voiceState.serial,kind,messageId,slow,voice,preview,auto,onEnd,persona:who,chunks:[],index:0,finished:false,playing:false,pumping:false,started:false,audio:null,source:null,controller:new AbortController()};
  }
  function voiceStart(utterance){voiceStop('replaced',{keepFollow:utterance.kind==='reply'});voiceState.current=utterance;syncVoiceButtons();publish();return utterance;}
  function voiceAdd(utterance,chunk){if(voiceState.current!==utterance||!chunk?.text)return;utterance.chunks.push({text:chunk.text,hum:chunk.hum===true,request:null,url:''});void voicePump(utterance);}
  function voiceFinish(utterance){if(voiceState.current!==utterance||utterance.finished)return;utterance.finished=true;void voicePump(utterance);}
  // 要一段声音的地址：本地服务等到第一块声音才回（出错时能说清楚）；同一段只要一次。
  function voiceFetch(utterance,chunk){
    if(!chunk)return null;
    if(!chunk.request){
      const body={text:chunk.text,persona:utterance.persona,slow:utterance.slow,hum:chunk.hum,...(utterance.voice?{voice:utterance.voice}:{}),...(utterance.preview?{preview:true}:{})};
      chunk.request=historyWrite('/api/voice/speak',body,true,utterance.controller.signal).then(data=>{const url=String(data?.url||'');if(!VOICE_AUDIO.test(url))throw new Error('本地服务给的声音地址不对。');chunk.url=url;return url;});
      chunk.request.catch(()=>{});
    }
    return chunk.request;
  }
  // 第一段之前：浏览器还没允许放声音（这个页面还没被点过）时不念。
  async function voiceAllowed(){
    const context=voiceGraph();if(!context||context.state==='running')return true;
    try{await Promise.race([context.resume(),new Promise(resolve=>setTimeout(resolve,300))]);}catch{}
    return context.state==='running';
  }
  async function voicePump(utterance){
    if(voiceState.current!==utterance||utterance.playing||utterance.pumping)return;
    const chunk=utterance.chunks[utterance.index];
    if(!chunk){if(utterance.finished)voiceEnd(utterance);return;}
    utterance.pumping=true;
    try{
      if(!utterance.started&&!(await voiceAllowed()))throw Object.assign(new Error('浏览器还没允许放声音。'),{code:'BLOCKED'});
      const url=await voiceFetch(utterance,chunk);
      if(voiceState.current!==utterance)return;
      void voiceFetch(utterance,utterance.chunks[utterance.index+1]);
      await voicePlay(utterance,url);
    }catch(error){if(voiceState.current===utterance&&!utterance.controller.signal.aborted)voiceFailed(utterance,error);}
    finally{utterance.pumping=false;}
  }
  // 放一段：放完接着下一段（还没写完的等着）；放不出来时报错。
  function voicePlay(utterance,url){
    return new Promise((resolve,reject)=>{
      const audio=new Audio(),context=voiceGraph();audio.preload='auto';
      let source=null,settled=false;
      if(context?.state==='running'){try{source=context.createMediaElementSource(audio);source.connect(voiceState.gain);}catch{source=null;}}
      if(!source)audio.volume=voiceVolume();
      utterance.audio=audio;utterance.source=source;
      const release=()=>{try{source?.disconnect();}catch{}if(utterance.audio===audio){utterance.audio=null;utterance.source=null;}};
      const fail=error=>{release();if(!settled){settled=true;reject(error);}else if(voiceState.current===utterance){utterance.playing=false;voiceFailed(utterance,error);}};
      audio.addEventListener('ended',()=>{release();if(voiceState.current!==utterance)return;utterance.playing=false;utterance.index++;void voicePump(utterance);},{once:true});
      audio.addEventListener('error',()=>{if(voiceState.current===utterance)fail(new Error('声音没有放出来：'+(audio.error?.message||'读不了这段声音')));},{once:true});
      audio.src=url;
      audio.play().then(()=>{
        if(settled)return;settled=true;
        if(voiceState.current!==utterance){audio.pause();release();resolve();return;}
        utterance.playing=true;callVoice(utterance);
        if(!utterance.started){utterance.started=true;voiceSpeaking(true);clearVoiceError(utterance);}
        const chunk=utterance.chunks[utterance.index];
        voiceState.log.push({kind:utterance.kind,messageId:utterance.messageId,text:chunk?.text||'',slow:utterance.slow,hum:chunk?.hum===true,at:Date.now()});if(voiceState.log.length>60)voiceState.log.splice(0,20);
        syncVoiceButtons();publish();resolve();
      },error=>fail(error?.name==='NotAllowedError'?Object.assign(new Error('浏览器还没允许放声音。'),{code:'BLOCKED'}):error));
    });
  }
  // 停下：正在放的停掉，还没要到的不要了（本地服务那边已经开始合成的照样合成完、存进缓存）。keepFollow：跟着念的回复换成新的一段时，不算你让她停下。
  function voiceStop(reason='stop',{keepFollow=false}={}){
    if(!keepFollow&&voiceState.follow){voiceState.stoppedRun=voiceState.follow.runId;voiceState.follow=null;}
    const utterance=voiceState.current;if(!utterance)return false;
    voiceState.current=null;utterance.controller.abort();
    const audio=utterance.audio;if(audio){try{audio.pause();audio.removeAttribute('src');audio.load();}catch{}}
    try{utterance.source?.disconnect();}catch{}
    if(utterance.started)voiceSpeaking(false);
    syncVoiceButtons();publish();return reason;
  }
  function voiceEnd(utterance){
    if(voiceState.current!==utterance)return;
    voiceState.current=null;if(utterance.started)voiceSpeaking(false);
    if(voiceState.follow?.utterance===utterance)voiceState.follow=null;
    syncVoiceButtons();publish();try{utterance.onEnd?.();}catch{}
    callVoiceDone(utterance);
  }
  function voiceFailed(utterance,error){
    const kind=voiceLineKind(error),line=(VOICE_LINES[utterance.persona]||VOICE_LINES.human)[kind];
    voiceState.errors.push({kind,source:utterance.kind,messageId:utterance.messageId,message:String(error?.message||error||''),at:Date.now()});if(voiceState.errors.length>20)voiceState.errors.splice(0,5);
    const quiet=kind==='blocked'&&utterance.auto;if(quiet)voiceState.blocked=true;
    const onEnd=utterance.onEnd;utterance.onEnd=null;voiceStop('error');
    // 自动念的那次浏览器不让放声音：不念，也不说什么。
    if(!quiet){
      if(utterance.kind==='preview')voiceNotice(line+(kind==='other'?'（'+String(error?.message||'')+'）':''),'error');
      else if(utterance.kind==='goodnight')showGoodnightVoiceError(line,error);
      else showVoiceError(utterance.messageId,line,error);
    }
    try{onEnd?.();}catch{}
  }
  // 那条回复下面她说的一句话，原来的说明收在“详细信息”里（和回复出错一样）；下次念成了就收起来。
  function voiceErrorBox(line,error){
    const box=document.createElement('div'),words=document.createElement('span'),details=document.createElement('details'),summary=document.createElement('summary'),detail=document.createElement('span');
    box.className='voice-error';box.setAttribute('role','status');words.className='error-voice';words.textContent=line;
    details.className='error-details';summary.textContent='详细信息';detail.className='error-detail';detail.textContent=String(error?.message||error||'没有念出来。');
    details.append(summary,detail);box.append(words,details);return box;
  }
  function showVoiceError(messageId,line,error){
    const node=Array.from(messages.children).find(item=>item.record?.id===messageId);
    if(!node){statusText(line,'error');return;}
    node.querySelector('.voice-error')?.remove();node.append(voiceErrorBox(line,error));
  }
  function showGoodnightVoiceError(line,error){const box=$('#goodnight-voice');box.replaceChildren(voiceErrorBox(line,error));box.hidden=false;}
  function clearVoiceError(utterance){
    if(utterance.messageId)Array.from(messages.children).find(item=>item.record?.id===utterance.messageId)?.querySelector('.voice-error')?.remove();
    if(utterance.kind==='goodnight'){const box=$('#goodnight-voice');box.hidden=true;box.replaceChildren();}
  }
  // 点 🔊：念这一条（正在念这一条时就是停）。没有要念的话（比如鬼时期一声“嗯”都没有）时按钮上说一声。
  function toggleSpeakMessage(node){
    const record=node?.record;if(!record||record.role!=='assistant')return false;
    if(voiceState.current&&voiceState.current.messageId===record.id){voiceStop('button');return false;}
    voicePrime();
    const plan=window.NezukoMotion.speechPlan(String(record.content||''),persona,{done:true});
    if(!plan.chunks.length){
      voiceStop('button');const label=node.speakButton?.querySelector('span');
      if(label){label.textContent=(VOICE_LINES[persona]||VOICE_LINES.human).empty;setTimeout(()=>{if(label.isConnected)syncVoiceButtons(true);},1800);}
      return false;
    }
    const utterance=voiceStart(voiceUtterance('message',{messageId:record.id}));
    for(const chunk of plan.chunks)voiceAdd(utterance,chunk);
    voiceFinish(utterance);return true;
  }
  const speakMessage=id=>{const node=Array.from(messages.children).find(item=>item.record?.id===id);return node?toggleSpeakMessage(node):false;};
  // 🔊：声音开着、这条有字、已经说完时出现；正在念的那一条写“停下”。
  function syncVoiceButtons(force=false){
    const usable=voiceUsable(),current=voiceState.current?.messageId||null;
    for(const node of Array.from(messages.children)){
      const button=node.speakButton,record=node.record;if(!button)continue;
      const show=usable&&record?.role==='assistant'&&!!String(record.content||'').trim()&&!LIVE_STATUS.has(record.status);
      if(button.hidden!==!show)button.hidden=!show;
      const on=show&&current===record.id;
      if(force||button.getAttribute('aria-pressed')!==String(on)){button.setAttribute('aria-pressed',String(on));button.querySelector('span').textContent=on?'停下':'念给我听';button.title=on?'停下，不念了':'念给我听（再点一下停）';}
    }
  }
  // 跟着这个页面自己发出、从头看着生成的那一次回复念：一段一写完就交给声音（分条回复按气泡出现的顺序，看得见的才念）。
  function voiceFollow(node){
    const record=node?.record;if(!record||record.role!=='assistant'||!record.runId)return;
    const talk=callActive();
    let follow=voiceState.follow;
    if(follow?.runId!==record.runId){
      // 每一次回复只跟着念一回：念完、停下、跳过的不再从头念（重画对话时它的消息还记着是看着生成的）。
      if(!node.liveReply||!(talk||voiceAutoAllowed())||stateFor().cueOwnRun!==record.runId||voiceState.stoppedRun===record.runId||voiceState.followed.has(record.runId))return;
      voiceState.followed.add(record.runId);if(voiceState.followed.size>60)voiceState.followed.delete(voiceState.followed.values().next().value);
      follow=voiceState.follow={runId:record.runId,sent:0,utterance:null,skipped:false};
    }
    if(follow.skipped)return;
    const parts=node.splitView?replyPartsOf(record):null,live=LIVE_STATUS.has(record.status);
    const shown=parts?Math.min(node.splitView.shown,parts.length):0,text=talk||!parts?String(record.content||''):parts.slice(0,shown).join('\n\n');
    const done=talk?!live:!live&&(!parts||shown>=parts.length);
    const plan=window.NezukoMotion.speechPlan(text,persona,{done,talk});
    if(!follow.utterance){
      // 闲聊时：认真帮忙的回复不念。还没有能念的就等下一次。
      if(!talk&&voiceAutoMode()==='chat'&&plan.serious||!plan.chunks.some(chunk=>chunk.ready)){if(done||!talk&&plan.serious&&voiceAutoMode()==='chat')follow.skipped=true;return;}
      follow.utterance=voiceStart(voiceUtterance('reply',{messageId:record.id,auto:true}));
    }
    const utterance=follow.utterance;
    if(voiceState.current!==utterance){follow.skipped=true;return;}
    utterance.messageId=record.id;
    while(follow.sent<plan.chunks.length&&plan.chunks[follow.sent].ready){voiceAdd(utterance,plan.chunks[follow.sent]);follow.sent++;}
    if(done||plan.serious)voiceFinish(utterance);
  }
  // 自动念一整段：开场问候、到点时她说的那句话。
  function voiceAuto(kind,text,{messageId=null}={}){
    if(!voiceAutoAllowed())return false;
    const plan=window.NezukoMotion.speechPlan(String(text||''),persona,{done:true});
    if(!plan.chunks.length||voiceAutoMode()==='chat'&&plan.serious)return false;
    const utterance=voiceStart(voiceUtterance(kind,{messageId,auto:true}));
    for(const chunk of plan.chunks)voiceAdd(utterance,chunk);
    voiceFinish(utterance);return true;
  }
  // 晚安和睡前故事：声音开着就念（你自己点的晚安），慢一点；念完、念不成时 done()（她睡着）。不念时回 false。
  function voiceGoodnight(text,done){
    if(!voiceUsable())return false;
    const plan=window.NezukoMotion.speechPlan(String(text||''),persona,{done:true,whole:true});if(!plan.chunks.length)return false;
    const utterance=voiceStart(voiceUtterance('goodnight',{slow:true,onEnd:done}));
    for(const chunk of plan.chunks)voiceAdd(utterance,chunk);
    voiceFinish(utterance);return true;
  }
  // 按 Esc 马上停（别的 Esc 照样做它们的事）；正在录音时是取消这段录音。
  window.addEventListener('keydown',event=>{if(event.key!=='Escape'||event.isComposing)return;if(callActive()&&!document.querySelector('dialog[open]')){event.preventDefault();hangUp('escape');return;}voiceStop('escape');if(['starting','recording'].includes(micState.phase)){event.preventDefault();void micCancel();}},true);
  function voiceSnapshot(){
    const current=voiceState.current,follow=voiceState.follow;
    return {usable:voiceUsable(),enabled:connection.voice===true,supported:connection.voiceSupported===true,auto:voiceAutoMode(),volume:Math.round(voiceVolume()*100),blocked:voiceState.blocked,speaking:!!current?.playing,
      current:current?{kind:current.kind,messageId:current.messageId,chunks:current.chunks.map(chunk=>chunk.text),index:current.index,finished:current.finished,slow:current.slow,started:current.started}:null,
      follow:follow?{runId:follow.runId,sent:follow.sent,skipped:follow.skipped}:null,log:voiceState.log.map(item=>({...item})),errors:voiceState.errors.map(item=>({...item})),
      settings:{...voiceState.settings},voices:{presets:voiceState.voices.presets.map(item=>({...item})),custom:voiceState.voices.custom.map(item=>({...item})),error:voiceState.voices.error},cache:voiceState.cache?{...voiceState.cache}:null,clone:{...voiceState.clone}};
  }
  // 设置“她”这一页的“声音”一栏：她的声音的开关、自动念出来、两种人设的音色和试听、语速、音量、用录音做音色、清空声音缓存。点一下（拖完滑块）就只保存那一项，马上生效；
  // 语音合成和识别用的模型在“模型和服务”里，和别的模型名一样改完点“保存设置”。模型服务没有语音接口（不是硅基流动）时整栏变灰、写明原因，旁边“去换服务商”。
  const voiceSwitch=$('#setting-VOICE'),VOICE_FIELDS=['VOICE_AUTO','VOICE_HUMAN','VOICE_DEMON','VOICE_SPEED','VOICE_VOLUME','VOICE_MODEL'];
  const speedText=value=>{const number=Number(value);return (Number.isFinite(number)?number:1).toFixed(2).replace(/0$/,'')+'×';};
  function voiceNotice(text,state=''){voiceState.settings.notice=String(text||'');voiceState.settings.state=state;const box=$('#voice-result');box.textContent=voiceState.settings.notice;box.dataset.state=state;publish();}
  function cloneNotice(text,state=''){voiceState.clone.notice=String(text||'');voiceState.clone.state=state;const box=$('#voice-clone-result');box.textContent=voiceState.clone.notice;box.dataset.state=state;publish();}
  function fillVoiceChoices(key,value){
    const select=$('#setting-'+key);if(!select)return;
    const presets=voiceState.voices.presets.length?voiceState.voices.presets:VOICE_PRESETS.map(([id,label])=>({id,label}));
    const options=[...presets.map(item=>({value:item.id,label:`${item.label}（${item.id}）`})),...voiceState.voices.custom.map(item=>({value:item.uri,label:`我的音色：${item.name}`}))];
    if(value&&!options.some(item=>item.value===value))options.push({value,label:String(value).startsWith('speech:')?'用录音做的音色':String(value)});
    const list=JSON.stringify(options);
    if(select.dataset.options!==list){select.replaceChildren(...options.map(item=>{const option=document.createElement('option');option.value=item.value;option.textContent=item.label;return option;}));select.dataset.options=list;}
    if(document.activeElement!==select&&select.value!==value)select.value=value;
  }
  function renderVoiceSettings(){
    const supported=connection.voiceSupported===true,values=settingsState.values||{},saving=voiceState.settings.saving,ready=isLocalPage&&!!connection.csrfToken,off=saving||!ready||!supported;
    voiceSwitch.checked=connection.voice===true;voiceSwitch.disabled=off;
    const reason=$('#voice-unavailable');reason.hidden=supported||!ready;$('#voice-unavailable-text').textContent=supported?'':'现在接的'+(connection.providerName||'模型服务')+'没有语音接口，她的声音和语音输入都用不了；换成硅基流动以后就能用。';
    $('#voice-options').classList.toggle('voice-disabled',!supported);
    for(const key of VOICE_FIELDS){const input=$('#setting-'+key);if(input)input.disabled=off;}
    $('#setting-VOICE_AUTO').value=voiceAutoMode();
    fillVoiceChoices('VOICE_HUMAN',String(values.VOICE_HUMAN||'claire'));fillVoiceChoices('VOICE_DEMON',String(values.VOICE_DEMON||'diana'));
    const speed=$('#setting-VOICE_SPEED');if(document.activeElement!==speed&&values.VOICE_SPEED!==undefined)speed.value=String(values.VOICE_SPEED);$('#voice-speed-value').textContent=speedText(speed.value);
    const volume=$('#setting-VOICE_VOLUME');if(document.activeElement!==volume)volume.value=String(Math.round(voiceVolume()*100));$('#voice-volume-value').textContent=String(volume.value);
    for(const id of ['voice-try-human','voice-try-demon','voice-cache-clear'])$('#'+id).disabled=off;
    $('#voice-clone-upload').disabled=off||voiceState.clone.busy;
    // 语音输入：开关、说完直接发送和语音识别用的模型，模型服务没有语音识别接口时一样变灰。
    const listening=connection.voiceInputSupported===true,inputOff=saving||!ready||!listening;
    $('#voice-input-options').classList.toggle('voice-disabled',!listening);
    const inputSwitch=$('#setting-VOICE_INPUT'),sendSwitch=$('#setting-VOICE_INPUT_SEND');
    inputSwitch.checked=connection.voiceInput!==false;sendSwitch.checked=connection.voiceInputSend===true;
    inputSwitch.disabled=inputOff;sendSwitch.disabled=inputOff||connection.voiceInput===false;$('#setting-VOICE_INPUT_MODEL').disabled=inputOff;$('#setting-CALL_INPUT_MODEL').disabled=inputOff;
    renderVoiceCustom();renderVoiceCache();syncVoiceButtons();renderMic();publish();
  }
  // 设置读出来、保存好以后：开关、自动念、音量、语音输入跟着它（页面上马上生效）。
  function applyVoiceSettings(data){
    const settings=data?.settings||{};
    if(settings.VOICE)connection.voice=settings.VOICE==='on';
    if(settings.VOICE_AUTO)connection.voiceAuto=settings.VOICE_AUTO;
    if(Number.isFinite(Number(settings.VOICE_VOLUME)))connection.voiceVolume=Number(settings.VOICE_VOLUME);
    if(settings.VOICE_INPUT)connection.voiceInput=settings.VOICE_INPUT!=='off';
    if(settings.VOICE_INPUT_SEND)connection.voiceInputSend=settings.VOICE_INPUT_SEND==='on';
    applyVoiceVolume();if(!voiceUsable())voiceStop('off');if(connection.voiceInput===false)void micCancel({quiet:true});renderVoiceSettings();
  }
  async function saveVoiceSetting(changes,done,notice=voiceNotice){
    if(!isLocalPage||!connection.csrfToken){notice('本地服务未连接，暂时不能修改设置。','error');renderVoiceSettings();throw new Error('本地服务未连接，暂时不能修改设置。');}
    if(voiceState.settings.saving){renderVoiceSettings();throw new Error('正在保存上一次的改动，请稍候。');}
    voiceState.settings.saving=true;notice('正在保存…');renderVoiceSettings();
    try{
      const data=await historyWrite('/api/settings',{changes});
      if(settingsState.values&&data.settings)for(const key of Object.keys(changes))if(data.settings[key]!==undefined)settingsState.values[key]=data.settings[key];
      voiceState.settings.saving=false;applyVoiceSettings(data);notice(typeof done==='function'?done(data):done,'ready');return data;
    }catch(error){notice(error.message||'没有保存成功，请稍后重试。','error');throw error;}
    finally{voiceState.settings.saving=false;renderVoiceSettings();}
  }
  function voiceInputNotice(text,state=''){micState.settings.notice=String(text||'');micState.settings.state=state;const box=$('#voice-input-result');box.textContent=micState.settings.notice;box.dataset.state=state;publish();}
  async function setVoiceInputEnabled(value){
    const on=value===true;if(!on)void micCancel({quiet:true});
    return saveVoiceSetting({VOICE_INPUT:on?'on':'off'},on?'已打开语音输入：输入框下面多了“说话”，按住说话、松开结束。':'已关闭语音输入：输入框下面不再有“说话”。',voiceInputNotice);
  }
  async function setVoiceInputSend(value){
    return saveVoiceSetting({VOICE_INPUT_SEND:value===true?'on':'off'},value===true?'说完直接发送：认出来的字填好就发出去。':'说完不直接发送：认出来的字填进输入框，你看一眼再发。',voiceInputNotice);
  }
  $('#setting-VOICE_INPUT').addEventListener('change',event=>{void setVoiceInputEnabled(event.target.checked===true).catch(()=>{});});
  $('#setting-VOICE_INPUT_SEND').addEventListener('change',event=>{void setVoiceInputSend(event.target.checked===true).catch(()=>{});});
  async function setVoiceEnabled(value){
    const on=value===true;if(!on)voiceStop('off');
    return saveVoiceSetting({VOICE:on?'on':'off'},on?'已打开她的声音：每条回复下面多了 🔊，点一下念给你听；自动念出来按下面选的来。':'已关闭她的声音：不再念，🔊 也收起来了。');
  }
  async function setVoiceAuto(value){
    return saveVoiceSetting({VOICE_AUTO:value},data=>({off:'不自动念了：只在点 🔊 时念。',chat:'闲聊时自动念出来；认真帮忙的长回复不念。',all:'她说的每一句都自动念出来；认真帮忙的只念开头那句。'}[data.settings?.VOICE_AUTO]||'已保存。'));
  }
  voiceSwitch.addEventListener('change',()=>{void setVoiceEnabled(voiceSwitch.checked===true).catch(()=>{});});
  $('#voice-unavailable-jump').addEventListener('click',()=>openSettings('provider'));
  $('#setting-VOICE_AUTO').addEventListener('change',event=>{void setVoiceAuto(event.target.value).catch(()=>{});});
  for(const [key,label] of [['VOICE_HUMAN','人类时期'],['VOICE_DEMON','鬼时期']])$('#setting-'+key).addEventListener('change',event=>{voiceStop('settings');void saveVoiceSetting({[key]:event.target.value},label+'的音色换好了，下一次念的时候用。').catch(()=>{});});
  $('#setting-VOICE_SPEED').addEventListener('input',event=>{$('#voice-speed-value').textContent=speedText(event.target.value);});
  $('#setting-VOICE_SPEED').addEventListener('change',event=>{void saveVoiceSetting({VOICE_SPEED:String(Number(event.target.value))},'语速改成 '+speedText(event.target.value)+'，下一次念的时候用。').catch(()=>{});});
  $('#setting-VOICE_VOLUME').addEventListener('input',event=>{$('#voice-volume-value').textContent=event.target.value;applyVoiceVolume(Number(event.target.value)/100);});
  $('#setting-VOICE_VOLUME').addEventListener('change',event=>{void saveVoiceSetting({VOICE_VOLUME:Number(event.target.value)},'音量改成 '+event.target.value+'。').catch(()=>{});});
  // 试听：用选着的音色念一句（鬼时期是一声“嗯嗯！”）。声音关着也能试听。
  function previewVoice(who='human'){
    who=who==='demon'?'demon':'human';voicePrime();
    const voice=$('#setting-'+(who==='demon'?'VOICE_DEMON':'VOICE_HUMAN')).value||null;
    const plan=window.NezukoMotion.speechPlan(VOICE_SAMPLES[who],who,{done:true});
    const utterance=voiceStart(voiceUtterance('preview',{voice,preview:true,who}));
    for(const chunk of plan.chunks)voiceAdd(utterance,chunk);
    voiceFinish(utterance);voiceNotice('正在试听'+(who==='demon'?'鬼时期':'人类时期')+'的音色…');return true;
  }
  $('#voice-try-human').addEventListener('click',()=>previewVoice('human'));
  $('#voice-try-demon').addEventListener('click',()=>previewVoice('demon'));
  // 能选的音色：预置的 8 个和自己用录音做的（本地服务去问模型服务）。打开设置时读一次。
  async function loadVoices(){
    const state=voiceState.voices;
    if(!isLocalPage||!connection.csrfToken||connection.voiceSupported!==true||state.loading)return voiceSnapshot().voices;
    state.loading=true;
    try{
      const data=await historyRead('/api/voice/voices');
      state.presets=(Array.isArray(data.presets)?data.presets:[]).filter(item=>typeof item?.id==='string').map(item=>({id:item.id,label:String(item.label||item.id)}));
      state.custom=(Array.isArray(data.custom)?data.custom:[]).filter(item=>typeof item?.uri==='string').map(item=>({uri:item.uri,name:String(item.name||'我的音色')}));
      state.error=typeof data.error==='string'?data.error:'';state.loaded=true;
    }catch(error){state.error=error.message||'音色列表暂时拿不到。';}
    finally{state.loading=false;renderVoiceSettings();}
    await loadVoiceCache();
    return voiceSnapshot().voices;
  }
  async function loadVoiceCache(){
    if(!isLocalPage||!connection.csrfToken)return null;
    try{voiceState.cache=await historyRead('/api/voice/cache');}catch{voiceState.cache=null;}
    renderVoiceCache();return voiceState.cache;
  }
  function renderVoiceCache(){
    const info=voiceState.cache,box=$('#voice-cache-size');
    box.textContent=info?(info.files?`本机存着 ${info.files} 段念过的声音（${formatSize(info.bytes)}，最多 ${Math.round(info.limit/1048576)} MB，满了先删最久没听的），再听不花钱。`:'还没有存着念过的声音。'):'念过的声音存在本机，再听不花钱。';
  }
  async function clearVoiceCache(){
    try{
      const data=await historyWrite('/api/voice/cache/clear',{});
      voiceState.cache={files:data.files,bytes:data.bytes,limit:data.limit};renderVoiceCache();
      voiceNotice(data.removed?`清空了 ${data.removed} 段念过的声音（${formatSize(data.freed||0)}），再念时会重新合成。`:'声音缓存本来就是空的。','ready');return data;
    }catch(error){voiceNotice(error.message||'没有清空，请稍后再试。','error');throw error;}
  }
  $('#voice-cache-clear').addEventListener('click',()=>{void clearVoiceCache().catch(()=>{});});
  // 用录音做的音色：列出来，可以删掉（正在用它的那种人设换回默认的音色）。
  function renderVoiceCustom(){
    const list=$('#voice-custom-list'),key=JSON.stringify(voiceState.voices.custom);if(list.dataset.key===key)return;list.dataset.key=key;list.replaceChildren();
    for(const item of voiceState.voices.custom){
      const row=document.createElement('li'),name=document.createElement('span'),remove=document.createElement('button');
      name.textContent='我的音色：'+item.name;remove.type='button';remove.className='weather-link';remove.textContent='删掉';remove.setAttribute('aria-label','删掉音色 '+item.name);
      remove.addEventListener('click',()=>{void deleteVoice(item.uri).catch(()=>{});});row.append(name,remove);list.append(row);
    }
    list.hidden=!voiceState.voices.custom.length;
  }
  // 录音有几秒：用 Web Audio 解出来看（不放进 <audio>，页面的安全策略不让放 blob: 地址）；解不出来时不看，交给模型服务判断。
  async function recordingSeconds(file){
    const context=voiceGraph();if(!context)return null;
    try{return (await context.decodeAudioData(await file.arrayBuffer())).duration;}catch{return null;}
  }
  async function makeVoice({file=$('#voice-clone-file').files?.[0],text=$('#voice-clone-text').value,name=$('#voice-clone-name').value}={}){
    text=String(text||'').trim();name=String(name||'').trim();
    if(!file){cloneNotice('先选一段录音。','error');return null;}
    if(!text){cloneNotice('请一字不差地写上录音里说的话。','error');return null;}
    if(!/^[A-Za-z0-9_-]{1,32}$/.test(name)){cloneNotice('音色的名字只能用字母、数字、_ 和 -，比如 my-voice。','error');return null;}
    if(file.size>10*1048576){cloneNotice('录音超过 10 MB 了，请用 30 秒以内的一段。','error');return null;}
    const seconds=await recordingSeconds(file);
    if(seconds!==null&&seconds>30){cloneNotice(`这段录音有 ${Math.round(seconds)} 秒，请用 30 秒以内的一段（8 到 10 秒最好）。`,'error');return null;}
    voiceState.clone.busy=true;cloneNotice('正在做成音色…');renderVoiceSettings();
    try{
      const response=await fetch('/api/voice/voices/add',{method:'POST',headers:{'Content-Type':file.type||'audio/mpeg','X-Voice-Name':encodeURIComponent(name),'X-Voice-Text':encodeURIComponent(text),'X-Nezuko-Token':connection.csrfToken},body:file});
      if(authLost(response))throw lostError();
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||('没有做成（'+response.status+'）'));
      voiceState.voices.custom=(Array.isArray(data.custom)?data.custom:[]).map(item=>({uri:item.uri,name:String(item.name||'我的音色')}));
      $('#voice-clone-file').value='';cloneNotice(`做好了：在上面的音色里选“我的音色：${name}”就能用。`,'ready');return data;
    }catch(error){cloneNotice(error.message||'没有做成，请稍后再试。','error');throw error;}
    finally{voiceState.clone.busy=false;renderVoiceSettings();}
  }
  async function deleteVoice(uri){
    try{
      const data=await historyWrite('/api/voice/voices/delete',{uri});
      voiceState.voices.custom=(Array.isArray(data.custom)?data.custom:[]).map(item=>({uri:item.uri,name:String(item.name||'我的音色')}));
      const values=settingsState.values||{},back={};
      if(values.VOICE_HUMAN===uri)back.VOICE_HUMAN='claire';if(values.VOICE_DEMON===uri)back.VOICE_DEMON='diana';
      if(Object.keys(back).length)await saveVoiceSetting(back,'删掉了，用它的那种人设换回了默认的音色。');else cloneNotice('删掉了。','ready');
      renderVoiceSettings();return data;
    }catch(error){cloneNotice(error.message||'没有删掉，请稍后再试。','error');throw error;}
  }
  $('#voice-clone-upload').addEventListener('click',()=>{void makeVoice().catch(()=>{});});
  // ---- 语音输入 ----
  // 输入框下面工具区的“说话”（设置里“声音”一栏的“语音输入”，config.env 的 VOICE_INPUT，默认开）：按住说话、松开结束；点一下（键盘上的 Enter、空格也是）
  // 就开始、再点一下结束；按 Esc 取消；最长 60 秒，到了自动结束；不到半秒的不发。录音时输入框上方一行写着录了多久和声音多大，她看着你、做出在听的样子
  // （nezuko:listen），正在念的声音先停下。录好的一段只在内存里交给本地服务（POST /api/voice/listen，它交给硅基流动转成文字，不存盘），认出来的字插到输入框
  // 光标的位置，不直接发出去；“说完直接发送”（VOICE_INPUT_SEND）开着时直接发。没有麦克风、你没允许用麦克风、网断了、服务商不支持时，那一行用她的口吻说清楚，
  // 不弹浏览器的英文报错。页面不是在安全的地址上打开（比如以后用手机走局域网的 http）时浏览器不给用麦克风：按钮灰掉，点了说为什么。
  const micButton=$('#mic-button'),MIC_LIMITS=Object.freeze({maxMs:60000,minMs:500,holdMs:300,noteMs:7000});
  const MIC_LINES=Object.freeze({
    human:{offline:'本地服务没连上，现在听不了你说话……',provider:'现在接的服务商听不了声音……换成硅基流动就可以了。',insecure:'这个页面不是在安全的地址上打开的，浏览器不让我用麦克风……用本机地址或者 https 打开就好。',unsupported:'这个浏览器没法录音……换成新一点的 Chrome 或者 Edge 试试吧。',notFound:'我没找到麦克风……插好麦克风再试一次吧。',denied:'你还没让我用麦克风……在浏览器地址栏左边的小图标里允许一下就好。',busy:'麦克风好像被别的程序占着……关掉它再试试吧。',off:'语音输入关着……在设置“她”这一页的“声音”里打开就好。',short:'太短啦，我没听清……按住说完再松开哦。',long:'说得太长啦，一次最多 60 秒……分几次说吧。',empty:'我没听清你说了什么……再说一次好吗？',network:'网好像断了，没听到你说的话……等一会儿再试试吧。',busyServer:'一下子听不过来……等一会儿再说一次吧。',other:'耳朵好像出了点问题……详细信息在这里。',cancelled:'好，这段不要了。'},
    demon:{offline:'嗯…连不上。',provider:'嗯…听不了。（摇摇头）',insecure:'嗯…不安全，听不了。（摇摇头）',unsupported:'嗯…听不了。（摇摇头）',notFound:'嗯？（找了找）没有…麦克风。',denied:'嗯…不让听。（指指地址栏）',busy:'嗯…被占着。',off:'嗯…关着。',short:'唔？太短…了。',long:'太长…了。（摇摇头）',empty:'嗯？（歪头）没听清…',network:'网…断了。',busyServer:'嗯…等一下。',other:'嗯…耳朵…（摇摇头）',cancelled:'嗯。（点点头）'},
  });
  const micClock=ms=>{const seconds=Math.max(0,Math.floor(ms/1000));return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');};
  // 现在能不能录：不能时回原因（MIC_LINES 的键）。
  function micReason(){
    if(!isLocalPage||!connection.csrfToken)return 'offline';
    if(connection.voiceInputSupported!==true)return 'provider';
    if(window.isSecureContext===false)return 'insecure';
    if(!navigator.mediaDevices?.getUserMedia||typeof window.MediaRecorder!=='function')return 'unsupported';
    return '';
  }
  function micKind(error){
    const name=String(error?.name||''),code=String(error?.code||''),status=Number(error?.status)||0,text=String(error?.message||'');
    if(['NotFoundError','DevicesNotFoundError','OverconstrainedError'].includes(name))return 'notFound';
    if(['NotAllowedError','PermissionDeniedError','SecurityError'].includes(name))return 'denied';
    if(['NotReadableError','TrackStartError','AbortError'].includes(name))return 'busy';
    if(code==='LISTEN_OFF')return 'off';
    if(code==='VOICE_UNSUPPORTED')return 'provider';
    if(code==='LISTEN_BUSY'||status===429)return 'busyServer';
    if(status===413)return 'long';
    if(name==='TypeError'||/Failed to fetch|NetworkError|无法连接/.test(text))return 'network';
    return 'other';
  }
  // 输入框上方那一行：录音时是时长、声音大小和怎么结束；出了问题是她说的一句话（详细信息收起来），过一会儿自己收起。
  function micNotice(kind='',error=null){
    clearTimeout(micState.noteTimer);micState.noteTimer=null;micState.kind=kind;
    const line=kind?(MIC_LINES[persona]||MIC_LINES.human)[kind]||'':'',note=$('#mic-note');micState.notice=line;note.replaceChildren();
    if(line){
      note.append(line);
      // 服务商不支持、语音输入关着：旁边一个按钮跳到设置里对应的地方。
      if(kind==='provider'||kind==='off'){const go=document.createElement('button');go.type='button';go.className='weather-link mic-jump';go.textContent=kind==='off'?'去打开':'去换服务商';go.addEventListener('click',()=>openSettings(kind==='off'?'voice-input':'provider'));note.append(go);}
      if(error&&['other','network','busyServer'].includes(kind)&&error.message){const details=document.createElement('details'),summary=document.createElement('summary'),detail=document.createElement('span');details.className='error-details';summary.textContent='详细信息';detail.className='error-detail';detail.textContent=String(error.message);details.append(summary,detail);note.append(details);}
      micState.noteTimer=setTimeout(()=>{micState.noteTimer=null;micState.notice='';micState.kind='';$('#mic-note').replaceChildren();renderMic();},MIC_LIMITS.noteMs);
    }
    renderMic();
  }
  function renderMic(){
    micButton.hidden=!isLocalPage||connection.voiceInput===false;
    const phase=micState.phase,recording=phase==='starting'||phase==='recording',reason=micReason();
    micButton.setAttribute('aria-disabled',String(phase==='sending'||phase==='idle'&&!!reason));micButton.setAttribute('aria-pressed',String(recording));micButton.dataset.phase=phase;
    const label=phase==='sending'?'在听…':recording?(micState.mode==='hold'?'松开结束':'说完了'):'说话';$('#mic-label').textContent=label;micButton.setAttribute('aria-label',label);
    micButton.title=phase==='idle'&&reason?(MIC_LINES.human[reason]||''):recording?(micState.mode==='hold'?'松开结束，按 Esc 取消':'再点一下结束，按 Esc 取消'):'按住说话，松开结束；也可以点一下开始、再点一下结束';
    $('#mic-live').hidden=!recording;$('#mic-status').hidden=!recording&&!micState.notice;
    if(recording){$('#mic-time').textContent=micClock(micState.elapsed)+' / '+micClock(micState.maxMs);$('#mic-hint').textContent=micState.mode==='hold'?'松开结束 · Esc 取消':'再点一下“说完了”结束 · Esc 取消';}
    publish();
  }
  async function micStart(mode='toggle'){
    if(micState.phase!=='idle')return false;
    const reason=micReason();if(reason){micNotice(reason);return false;}
    voiceStop('record');micNotice('');
    Object.assign(micState,{phase:'starting',mode,cancelled:false,elapsed:0,level:0});renderMic();
    let stream;
    try{stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});}
    catch(error){micState.phase='idle';micNotice(micKind(error),error);return false;}
    if(micState.cancelled||micState.phase!=='starting'){stream.getTracks().forEach(track=>track.stop());if(micState.phase==='starting')micState.phase='idle';renderMic();return false;}
    const type=['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/mp4'].find(item=>window.MediaRecorder.isTypeSupported?.(item))||'';
    let recorder;
    try{recorder=new MediaRecorder(stream,type?{mimeType:type,audioBitsPerSecond:32000}:{});}
    catch(error){stream.getTracks().forEach(track=>track.stop());micState.phase='idle';micNotice('unsupported',error);return false;}
    Object.assign(micState,{stream,recorder,chunks:[],phase:'recording',startedAt:performance.now()});
    recorder.addEventListener('dataavailable',event=>{if(event.data?.size)micState.chunks.push(event.data);});
    try{recorder.start(250);}catch(error){micRelease();micState.phase='idle';micNotice('busy',error);return false;}
    // 声音的大小：接到 Web Audio 上读，不接喇叭。
    const context=voiceGraph();
    if(context){try{if(context.state==='suspended')void context.resume().catch(()=>{});const source=context.createMediaStreamSource(stream),analyser=context.createAnalyser();analyser.fftSize=1024;source.connect(analyser);Object.assign(micState,{source,analyser,samples:new Float32Array(analyser.fftSize)});}catch{}}
    micState.timer=setTimeout(()=>{void micStop();},micState.maxMs);
    window.dispatchEvent(new CustomEvent('nezuko:listen',{detail:{on:true}}));
    micTick();renderMic();return true;
  }
  function micTick(){
    if(micState.phase!=='recording')return;
    micState.elapsed=Math.min(micState.maxMs,performance.now()-micState.startedAt);
    const {analyser,samples}=micState;let level=0;
    if(analyser){analyser.getFloatTimeDomainData(samples);let sum=0;for(const value of samples)sum+=value*value;level=Math.max(0,Math.min(1,Math.sqrt(sum/samples.length)*4));}
    micState.level=level;$('#mic-level-bar').style.width=Math.round(level*100)+'%';
    const clock=micClock(micState.elapsed)+' / '+micClock(micState.maxMs),time=$('#mic-time');if(time.textContent!==clock)time.textContent=clock;
    micState.frame=requestAnimationFrame(micTick);
  }
  // 放开麦克风（浏览器上的录音标记也就没了）。
  function micRelease(){
    clearTimeout(micState.timer);micState.timer=null;cancelAnimationFrame(micState.frame);micState.frame=0;
    try{micState.source?.disconnect();}catch{}
    micState.stream?.getTracks().forEach(track=>{try{track.stop();}catch{}});
    Object.assign(micState,{stream:null,recorder:null,source:null,analyser:null,samples:null,level:0});$('#mic-level-bar').style.width='0%';
    window.dispatchEvent(new CustomEvent('nezuko:listen',{detail:{on:false}}));
  }
  // 停下录音机，拿到录好的这一段（只在内存里）。
  function micFinish(){
    const recorder=micState.recorder;
    return new Promise(resolve=>{
      const done=()=>{const blob=new Blob(micState.chunks,{type:(recorder?.mimeType||'audio/webm').split(';')[0]});micState.chunks=[];micRelease();resolve(blob);};
      if(!recorder||recorder.state==='inactive'){done();return;}
      recorder.addEventListener('stop',done,{once:true});
      try{recorder.stop();}catch{done();}
    });
  }
  // 说完了：转成文字，插到光标的位置（说完直接发送开着时就发）。
  async function micStop(){
    if(micState.phase!=='recording')return null;
    const elapsed=performance.now()-micState.startedAt;
    micState.phase='sending';renderMic();
    let blob=await micFinish();
    if(elapsed<MIC_LIMITS.minMs||!blob.size){blob=null;micState.phase='idle';micNotice('short');return null;}
    try{
      const response=await fetch('/api/voice/listen',{method:'POST',headers:{'Content-Type':blob.type||'audio/webm','X-Nezuko-Token':connection.csrfToken},body:blob});
      blob=null;
      if(authLost(response))throw lostError();
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw Object.assign(new Error(data.error||('没有转成文字（'+response.status+'）')),{status:response.status,code:data.code});
      const text=String(data.text||'').trim();
      micState.heard.push({text,seconds:Number(data.seconds)||0,at:Date.now()});if(micState.heard.length>20)micState.heard.shift();
      micState.phase='idle';
      if(!text){micNotice('empty');return '';}
      insertAtCursor(text);micNotice('');
      if(connection.voiceInputSend===true&&!send.disabled){micState.sent++;$('#chat-form').requestSubmit();}
      return text;
    }catch(error){micState.phase='idle';micNotice(micKind(error),error);return null;}
    finally{blob=null;micState.phase='idle';renderMic();}
  }
  // 取消：这段录音不要了。quiet：换对话、关掉语音输入时不说话。
  async function micCancel({quiet=false}={}){
    if(micState.phase==='starting'){micState.cancelled=true;micState.phase='idle';renderMic();return true;}
    if(micState.phase!=='recording')return false;
    micState.phase='sending';await micFinish();micState.phase='idle';
    if(quiet)renderMic();else micNotice('cancelled');
    return true;
  }
  // 认出来的字插到输入框光标的位置（选着一段字时替换它），光标放在插进去的字后面。
  function insertAtCursor(text){
    const value=field.value,start=Number.isInteger(field.selectionStart)?field.selectionStart:value.length,end=Number.isInteger(field.selectionEnd)?field.selectionEnd:start;
    const before=value.slice(0,start),after=value.slice(end),next=(before+text+after).slice(0,12000),caret=Math.min(next.length,before.length+text.length);
    field.value=next;field.focus({preventScroll:true});try{field.setSelectionRange(caret,caret);}catch{}
    syncInput();window.dispatchEvent(new Event('nezuko:typing'));
  }
  // 按住说：按下开始，按着超过 holdMs 再松开就结束；按一下就松开是“点一下开始”，再点一下结束。键盘的 Enter、空格（click 的 detail 是 0）也是点一下开始、再点一下结束。
  micButton.addEventListener('pointerdown',event=>{
    if(event.button!==0)return;
    event.preventDefault();
    if(micState.phase==='sending')return;
    if(micState.phase==='idle'&&micReason()){micNotice(micReason());return;}
    try{micButton.setPointerCapture(event.pointerId);}catch{}
    micState.press={id:event.pointerId,at:performance.now(),stops:micState.phase==='recording'};
    if(!micState.press.stops)void micStart('hold');
  });
  function micUp(event){
    const press=micState.press;if(!press||press.id!==event.pointerId)return;micState.press=null;
    if(press.stops){void micStop();return;}
    const held=performance.now()-press.at;
    if(micState.phase==='starting'){micState.mode='toggle';renderMic();return;}
    if(micState.phase==='recording'){if(held>=MIC_LIMITS.holdMs)void micStop();else{micState.mode='toggle';renderMic();}}
  }
  micButton.addEventListener('pointerup',micUp);
  micButton.addEventListener('pointercancel',micUp);
  micButton.addEventListener('click',event=>{
    if(event.detail!==0)return;
    if(micState.phase==='idle')void micStart('toggle');else if(micState.phase==='recording')void micStop();
  });
  micButton.addEventListener('contextmenu',event=>event.preventDefault());
  function micSnapshot(){
    return {phase:micState.phase,mode:micState.mode,elapsed:Math.round(micState.elapsed),level:+micState.level.toFixed(3),maxMs:micState.maxMs,notice:micState.notice,kind:micState.kind,reason:micReason(),heard:micState.heard.map(item=>({...item})),sent:micState.sent,
      enabled:connection.voiceInput!==false,send:connection.voiceInputSend===true,supported:connection.voiceInputSupported===true,button:{hidden:micButton.hidden,disabled:micButton.getAttribute('aria-disabled')==='true',pressed:micButton.getAttribute('aria-pressed')==='true',label:$('#mic-label').textContent},settings:{...micState.settings}};
  }
  // ---- 打电话 ----
  // 电脑上是工具区“说话”后面的“打电话”，手机上是输入框上方右边那排图标里的 📞，“互动玩法”里也有一条。不用按着：麦克风一直开着（和按住说话一样开
  // 回声消除、降噪），按声音大小判断你开始说和说完（motion-engine.js 的 callVad：超过阈值 150 毫秒算开始，安静 0.8 秒算说完，一段最长 30 秒，不到半秒的
  // 不算；她的声音在放时阈值调高 2.5 倍，免得外放时把她自己的声音当成你在说话）。说完的那一段（往前多带半秒）在内存里编成 16 kHz 的 WAV，交给本地服务
  // （POST /api/voice/listen?for=call，打电话用 CALL_INPUT_MODEL，默认 Qwen/Qwen3-ASR-1.7B），认出来的字当一条普通消息发进这段对话（带着 call，这一轮的
  // 系统上下文多一行“在打电话”），聊天记录和记忆照旧；她的回复全念出来（voiceFollow 的 talk：分条的按顺序，写在聊天里的列表、代码不念）。她说话时你开口，
  // 马上停下她的声音、听你说；你说完时她还在写，就打断她、带着你的话接着（和打字时一样）。外放时浏览器的回声消除会在她说话时把麦克风压低，你开口
  // 不一定听得见（2026-10-10 无头浏览器里实测：落在她两句之间的空隙才打断成功），所以她说话时通话栏有“打断她”，点一下马上停下来听你说。
  // 通话时输入框的位置换成通话栏：状态（在接通… / 在听… / 她在想… / 她在说… / 静音中）、通话时长、字幕（认出来的你说的话、她说的话）、静音、挂断；Esc 挂断。你说话时她看着你听（nezuko:listen），她说话时跟着
  // 声音点头（nezuko:voice）。能打的时候：硅基流动（能认字也能念）；本机或 https 打开；人类时期（鬼时期衔着竹筒说不了话：按钮灰掉，写“换成人类时期再打”）；
  // 语音输入和她的声音都开着（关着时点了说明，旁边能跳到设置里那一项）；专注中、说过晚安时不能打。换对话、新对话、离开聊天页（退出登录、登录失效）、
  // 换成鬼时期、开始专注、说晚安、关页面时挂断。录音只在内存里，转成字就丢，不存盘；用量照旧记在“她说话”和“语音输入”。每一轮记下你说完、认出来、
  // 发出去、她开口的时刻（snapshot().call.rounds），给验收量“你说完 → 她开口”。
  var callState=null;   // 页面脚本前面的函数（发消息、念回复、渲染专注和晚安）也会用到这里：这一段跑到之前它是 null，那些地方什么都不做。
  const callButtons=[$('#call-button'),$('#call-side')],callPanel=$('#call-panel'),CALL=Object.freeze({preMs:500,keepMs:1000,frame:2048,rate:16000,noteMs:7000,quietMs:1500,waitMs:12000,caption:140});
  const CALL_LINES=Object.freeze({offline:'本地服务没连上，现在打不了电话……',provider:'现在接的服务商听不了声音、也念不了……换成硅基流动就可以打电话了。',demon:'换成人类时期再打吧（鬼时期衔着竹筒，说不了话）。',insecure:'这个页面不是在安全的地址上打开的，浏览器不让我用麦克风……用本机地址或者 https 打开就好。',unsupported:'这个浏览器打不了电话……换个新一点的 Chrome 或 Edge 试试吧。',listenOff:'“语音输入”关着，我听不见你说话……打开以后再打给我吧。',voiceOff:'“她的声音”关着，我没法说给你听……打开以后再打给我吧。',focus:'正在专注呢，先专心，结束以后再打给我吧。',night:'已经说过晚安啦，明天再打给我吧。',notFound:'没有找到麦克风……接上麦克风再打一次吧。',denied:'浏览器没让我用麦克风……点地址栏旁边的小图标允许以后，再打一次吧。',busy:'麦克风好像被别的程序占着……关掉它再打一次吧。',heardNothing:'没听清，再说一遍好吗？',slow:'信号好像不太好，她还没开口……可以再说一遍。',network:'网好像不太好，刚才那句没传过来……再说一遍吧。',busyServer:'听写的那边有点忙，刚才那句没听到……再说一遍吧。',other:'刚才那句没听到……再说一遍吧。'});
  const CALL_STATES=Object.freeze({starting:'在接通…',listening:'在听…',hearing:'在听…',recognizing:'她在想…',thinking:'她在想…',speaking:'她在说…'});
  callState={phase:'idle',muted:false,startedAt:0,elapsed:0,stream:null,source:null,processor:null,sink:null,vad:null,frames:[],time:0,rate:48000,turn:null,you:'',her:'',run:null,sentAt:0,notice:'',kind:'',noteTimer:null,clock:null,rounds:[],level:0,sent:0,heard:0,dropped:0,pending:0,ended:''};
  function callActive(){return !!callState&&callState.phase!=='idle';}
  // 现在能不能打：不能时回原因（CALL_LINES 的键）。
  function callReason(){
    if(!isLocalPage||!connection.csrfToken)return 'offline';
    if(connection.callSupported!==true||connection.voiceSupported!==true)return 'provider';
    if(persona==='demon')return 'demon';
    if(window.isSecureContext===false)return 'insecure';
    if(!navigator.mediaDevices?.getUserMedia||!(window.AudioContext||window.webkitAudioContext))return 'unsupported';
    if(connection.voiceInput===false)return 'listenOff';
    if(connection.voice!==true)return 'voiceOff';
    if(voiceFocusing())return 'focus';
    if(nightState.open)return 'night';
    return '';
  }
  const callKind=error=>{const kind=micKind(error);return kind==='off'?'listenOff':kind==='long'?'other':kind;};
  // 输入框上方那一行：打不了、没听清、出了问题时她说的一句话（详细信息收起来），过一会儿自己收起；语音输入、她的声音关着和服务商不对时旁边一个按钮跳到设置里。
  function callNotice(kind='',error=null){
    if(!callState)return;
    clearTimeout(callState.noteTimer);callState.noteTimer=null;callState.kind=kind;
    const line=kind?CALL_LINES[kind]||CALL_LINES.other:'',note=$('#call-note');callState.notice=line;note.replaceChildren();note.hidden=!line;
    if(line){
      note.append(line);
      const jump={listenOff:['voice-input','去打开'],voiceOff:['voice','去打开'],provider:['provider','去换服务商']}[kind];
      if(jump){const go=document.createElement('button');go.type='button';go.className='weather-link call-jump';go.textContent=jump[1];go.addEventListener('click',()=>openSettings(jump[0]));note.append(go);}
      if(error?.message&&['other','network','busyServer'].includes(kind)){const details=document.createElement('details'),summary=document.createElement('summary'),detail=document.createElement('span');details.className='error-details';summary.textContent='详细信息';detail.className='error-detail';detail.textContent=String(error.message);details.append(summary,detail);note.append(details);}
      callState.noteTimer=setTimeout(()=>{callState.noteTimer=null;callState.notice='';callState.kind='';const box=$('#call-note');box.replaceChildren();box.hidden=true;publish();},CALL.noteMs);
    }
    publish();
  }
  function renderCall(){
    if(!callState)return;
    const calling=callActive(),reason=calling?'':callReason();
    for(const button of callButtons){
      if(!button)continue;
      button.hidden=!isLocalPage;button.setAttribute('aria-disabled',String(!!reason));button.setAttribute('aria-pressed',String(calling));
      button.title=calling?'正在打电话：点“挂断”或按 Esc 结束':reason?CALL_LINES[reason]:'和祢豆子打电话：你说完她就听懂，用声音回你，随时可以打断她';
    }
    $('#call-label').textContent=calling?'通话中':'打电话';for(const button of callButtons)button?.setAttribute('aria-label',calling?'通话中':'打电话');
    callPanel.hidden=!calling;document.body.classList.toggle('calling',calling);
    if(calling){
      callPanel.dataset.phase=callState.muted?'muted':callState.phase;
      $('#call-state').textContent=callState.muted?'静音中':CALL_STATES[callState.phase]||'在听…';
      const clock=micClock(callState.elapsed);if($('#call-time').textContent!==clock)$('#call-time').textContent=clock;
      $('#call-you').hidden=!callState.you;$('#call-you-text').textContent=callState.you;
      $('#call-her').hidden=!callState.her;$('#call-her-text').textContent=callState.her;
      const mute=$('#call-mute');mute.setAttribute('aria-pressed',String(callState.muted));mute.querySelector('span').textContent=callState.muted?'取消静音':'静音';
      $('#call-cut').hidden=callState.phase!=='speaking';
    }
    publish();
  }
  // 接通：要麦克风（第一次会问），声音接到 Web Audio 上一块一块地读（ScriptProcessor，每块约 43 毫秒；页面只许同源的脚本，用不了 AudioWorklet），不接喇叭。
  async function startCall(){
    if(!callState||callActive())return false;
    const reason=callReason();if(reason){callNotice(reason);renderCall();return false;}
    voiceStop('call');void micCancel({quiet:true});voicePrime();callNotice('');
    Object.assign(callState,{phase:'starting',muted:false,you:'',her:'',run:null,sentAt:0,turn:null,frames:[],time:0,rounds:[],sent:0,heard:0,dropped:0,pending:0,cut:0,ended:'',elapsed:0,startedAt:Date.now()});renderCall();
    let stream;
    try{stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}});}
    catch(error){if(callState.phase==='starting'){callState.phase='idle';callNotice(callKind(error),error);renderCall();}return false;}
    const release=()=>stream.getTracks().forEach(track=>{try{track.stop();}catch{}});
    if(callState.phase!=='starting'){release();return false;}
    const context=voiceGraph();
    try{
      if(!context)throw new Error('这个浏览器没有 Web Audio。');
      if(context.state==='suspended')await context.resume().catch(()=>{});
      if(callState.phase!=='starting'){release();return false;}
      const source=context.createMediaStreamSource(stream),processor=context.createScriptProcessor(CALL.frame,1,1),sink=context.createGain();sink.gain.value=0;
      source.connect(processor);processor.connect(sink);sink.connect(context.destination);
      processor.onaudioprocess=event=>callHear(event.inputBuffer.getChannelData(0));
      Object.assign(callState,{stream,source,processor,sink,rate:context.sampleRate,vad:window.NezukoMotion.callVad(),phase:'listening',startedAt:Date.now()});
    }catch(error){release();callState.phase='idle';callNotice('unsupported',error);renderCall();return false;}
    callState.clock=setInterval(callTick,250);
    renderCall();return true;
  }
  // 每一块声音：记下来（不在说话时只留最近 1 秒，说着的时候从开头往前半秒起都留着），算声音大小交给 callVad。
  function callHear(samples){
    if(!callActive()||!callState.vad)return;
    const at=callState.time,duration=samples.length/callState.rate*1000;callState.time+=duration;
    let sum=0;for(let index=0;index<samples.length;index++)sum+=samples[index]*samples[index];
    const level=Math.sqrt(sum/Math.max(1,samples.length));callState.level=level;
    callState.frames.push({at,data:new Float32Array(samples)});
    const keepFrom=callState.turn?callState.turn.start-CALL.preMs:at-CALL.keepMs;
    while(callState.frames.length>1&&callState.frames[0].at+duration<keepFrom)callState.frames.shift();
    if(callState.muted)return;
    const event=callState.vad.push(at,level,{speaking:!!voiceState.current?.playing});
    if(event?.type==='start')callBegan(event);
    else if(event?.type==='end')void callEnded(event,at+duration);
  }
  // 你开口了：她在说话就马上停下（这一条回复后面的不再念），她看着你听。
  function callBegan(turn){
    callState.turn={start:turn.start};
    if(voiceState.current)voiceStop('call');
    callState.phase='hearing';
    window.dispatchEvent(new CustomEvent('nezuko:listen',{detail:{on:true}}));
    renderCall();
  }
  // 说完了：不到半秒的不算；这一段编成 WAV 交给本地服务认字，认出来就发出去。
  async function callEnded(turn,heardAt){
    window.dispatchEvent(new CustomEvent('nezuko:listen',{detail:{on:false}}));
    callState.turn=null;
    const back=()=>{if(callState.phase==='hearing'||callState.phase==='recognizing')callState.phase=callState.pending?'recognizing':voiceState.current?'speaking':responding||remoteBusy?'thinking':'listening';};
    if(turn.short){callState.dropped++;back();renderCall();return;}
    const from=turn.start-CALL.preMs,wav=callWav(callState.frames.filter(frame=>frame.at+frame.data.length/callState.rate*1000>from),from);
    // 你说完的那一刻：安静开始的时候（判断出来要再等 0.8 秒）。
    const round={saidAt:Date.now()-Math.max(0,Math.round(heardAt-turn.end)),seconds:Math.round(turn.end-turn.start)/1000,heardAt:0,sentAt:0,voiceAt:0,text:''};
    callState.rounds.push(round);if(callState.rounds.length>40)callState.rounds.shift();
    callState.pending++;callState.phase='recognizing';renderCall();
    let text='';
    try{
      const response=await fetch('/api/voice/listen?for=call',{method:'POST',headers:{'Content-Type':'audio/wav','X-Nezuko-Token':connection.csrfToken},body:wav});
      if(authLost(response))return;
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw Object.assign(new Error(data.error||('没有转成文字（'+response.status+'）')),{status:response.status,code:data.code});
      text=String(data.text||'').trim();
    }catch(error){if(callActive()){callState.pending=Math.max(0,callState.pending-1);back();callNotice(callKind(error),error);renderCall();}return;}
    callState.pending=Math.max(0,callState.pending-1);
    if(!callActive())return;
    round.heardAt=Date.now();round.text=text;callState.heard++;
    if(!text){back();callNotice('heardNothing');renderCall();return;}
    callState.you=text;callState.her='';callNotice('');
    if(callState.phase!=='hearing')callState.phase='thinking';
    round.sentAt=Date.now();callState.sentAt=round.sentAt;callState.sent++;callState.run=null;renderCall();
    await submitCurrent(null,null,{say:text});
    if(callActive())callState.run=stateFor().runId||null;
  }
  // 一段声音编成 16 kHz、16 位、单声道的 WAV（按块取平均降采样），只在内存里。
  function callWav(pieces,from){
    const rate=callState.rate,total=pieces.reduce((sum,piece)=>sum+piece.data.length,0),input=new Float32Array(total);let offset=0;
    for(const piece of pieces){input.set(piece.data,offset);offset+=piece.data.length;}
    const skip=Math.max(0,Math.round((from-(pieces[0]?.at??from))/1000*rate)),ratio=rate/CALL.rate,count=Math.max(0,Math.floor((total-skip)/ratio));
    const buffer=new ArrayBuffer(44+count*2),view=new DataView(buffer),tag=(at,value)=>{for(let index=0;index<value.length;index++)view.setUint8(at+index,value.charCodeAt(index));};
    tag(0,'RIFF');view.setUint32(4,36+count*2,true);tag(8,'WAVE');tag(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
    view.setUint32(24,CALL.rate,true);view.setUint32(28,CALL.rate*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);tag(36,'data');view.setUint32(40,count*2,true);
    for(let index=0;index<count;index++){
      const first=skip+Math.floor(index*ratio),last=Math.min(total,Math.max(first+1,skip+Math.floor((index+1)*ratio)));let sum=0;
      for(let at=first;at<last;at++)sum+=input[at];
      const value=Math.max(-1,Math.min(1,sum/Math.max(1,last-first)));view.setInt16(44+index*2,value<0?value*0x8000:value*0x7fff,true);
    }
    return new Blob([buffer],{type:'audio/wav'});
  }
  // 每 250 毫秒：通话时长、她说完了没有（没有能念的回复时过一会儿回到“在听”，等了 12 秒还没开口也回到“在听”）、她说的话（字幕：念出来的那些，最多 140 个字）。
  function callTick(){
    if(!callActive())return;
    callState.elapsed=Date.now()-callState.startedAt;
    if(callState.phase==='speaking'&&!voiceState.current)callState.phase=callState.pending?'recognizing':'listening';
    if(callState.phase==='thinking'&&!voiceState.current&&!responding&&!remoteBusy&&!stateFor().pending&&Date.now()-callState.sentAt>CALL.quietMs)callState.phase='listening';
    // 等了 12 秒她还没开口（模型服务排队、卡住；2026-10-10 测速时见过一次 104 秒才报错）：说一声，接着听；她后来开口照样念。
    const round=callState.rounds.at(-1);
    if(callState.phase==='thinking'&&round?.sentAt&&!round.voiceAt&&!round.slow&&Date.now()-round.sentAt>CALL.waitMs){round.slow=true;callState.phase='listening';callNotice('slow');}
    const reply=callState.run?sharedMessages.find(row=>row.role==='assistant'&&row.runId===callState.run):null;
    if(reply){const said=window.NezukoMotion.speechText(String(reply.content||''),persona,{talk:true})||String(reply.content||'').replace(/\s+/g,' ').trim();callState.her=Array.from(said).slice(0,CALL.caption).join('');}
    renderCall();
  }
  // 她的声音放出来了（voicePlay）：这一轮记下“她开口”的时刻。
  function callVoice(utterance){
    if(!callActive()||utterance.kind!=='reply')return;
    const round=callState.rounds.at(-1);if(round&&round.sentAt&&!round.voiceAt)round.voiceAt=Date.now();
    if(!callState.turn&&['thinking','recognizing','listening'].includes(callState.phase))callState.phase='speaking';
    renderCall();
  }
  // 她念完了（voiceEnd）：回到“在听”。
  function callVoiceDone(utterance){
    if(!callActive()||utterance.kind!=='reply')return;
    if(callState.phase==='speaking')callState.phase=callState.pending?'recognizing':'listening';
    renderCall();
  }
  // 挂断：放开麦克风，停下她的声音。reason 记在快照里（button、escape、switch、new、leave、persona、focus、night、close）。
  function hangUp(reason='button'){
    if(!callActive())return false;
    const talking=!!callState.turn;
    clearInterval(callState.clock);
    try{if(callState.processor)callState.processor.onaudioprocess=null;callState.source?.disconnect();callState.processor?.disconnect();callState.sink?.disconnect();}catch{}
    callState.stream?.getTracks().forEach(track=>{try{track.stop();}catch{}});
    Object.assign(callState,{phase:'idle',stream:null,source:null,processor:null,sink:null,vad:null,frames:[],turn:null,muted:false,clock:null,level:0,pending:0,ended:reason});
    if(talking)window.dispatchEvent(new CustomEvent('nezuko:listen',{detail:{on:false}}));
    voiceStop('hangup');renderCall();return true;
  }
  // 静音：麦克风先不收声（这一段说到一半的不要了），再点一下接着听。
  function toggleCallMute(){
    if(!callActive())return false;
    callState.muted=!callState.muted;
    callState.stream?.getAudioTracks().forEach(track=>{track.enabled=!callState.muted;});
    if(callState.muted){callState.vad?.reset();if(callState.turn){callState.turn=null;window.dispatchEvent(new CustomEvent('nezuko:listen',{detail:{on:false}}));}if(callState.phase==='hearing')callState.phase='listening';}
    renderCall();return callState.muted;
  }
  for(const button of callButtons)button?.addEventListener('click',()=>{if(callActive())hangUp('button');else void startCall();});
  $('#call-hangup').addEventListener('click',()=>hangUp('button'));
  $('#call-mute').addEventListener('click',()=>toggleCallMute());
  // 打断她：停下她的声音（这一条后面的不再念），回到“在听”。
  function cutIn(){if(!callActive()||!voiceState.current)return false;voiceStop('call');callState.cut=(callState.cut||0)+1;if(callState.phase==='speaking')callState.phase='listening';renderCall();return true;}
  $('#call-cut').addEventListener('click',()=>cutIn());
  $('#call-from-guide')?.addEventListener('click',()=>{if(interactionGuide?.open)interactionGuide.close();void startCall();});
  window.addEventListener('pagehide',()=>hangUp('close'));
  function callSnapshot(){
    if(!callState)return null;
    const shown=callButtons.find(button=>button&&window.getComputedStyle?.(button)?.display!=='none')||callButtons[0];
    return {phase:callState.phase,muted:callState.muted,elapsed:Math.round(callState.elapsed),level:+callState.level.toFixed(4),you:callState.you,her:callState.her,notice:callState.notice,kind:callState.kind,reason:callReason(),ended:callState.ended,
      sent:callState.sent,heard:callState.heard,dropped:callState.dropped,pending:callState.pending,cut:callState.cut||0,rounds:callState.rounds.map(round=>({...round})),
      button:{id:shown?.id||'',hidden:!!shown?.hidden,disabled:shown?.getAttribute('aria-disabled')==='true',pressed:shown?.getAttribute('aria-pressed')==='true',title:shown?.title||''},
      panel:{hidden:callPanel.hidden,state:$('#call-state').textContent,time:$('#call-time').textContent}};
  }
  renderCall();
  // ---- 深度思考的思考过程 ----
  // 回复上方的折叠区：思考中展开，开始出答案后自动收起，显示用了几秒。自己点过的按自己的选择记住。文字一律用 textContent。
  const thinkingOpenState=new Map();
  function renderThinking(box,record){
    if(!box)return;const info=record?.role==='assistant'?record.thinking:null;
    if(!info||!info.enabled&&!info.text){box.hidden=true;box.replaceChildren();box.parts=null;box.dataset.key='';return;}
    const answering=!!String(record.content||'').trim(),finished=!['streaming','running','cancelling'].includes(record.status);
    const live=!finished&&!info.endedAt,seconds=info.startedAt&&info.endedAt?Math.max(1,Math.round((info.endedAt-info.startedAt)/1000)):null;
    // 模型给的思考摘要是 Markdown，常见的是“**小标题**”；这里按纯文本显示，去掉加粗符号。
    const text=String(info.text||'').replace(/\*\*([^*\n]+?)\*\*/g,'$1'),empty=!text.trim();
    const label=live||empty&&!finished?'正在深度思考…':empty?'已开启深度思考，这次没有收到思考过程':seconds?'已深度思考（用时 '+seconds+' 秒）':'深度思考过程';
    const remembered=thinkingOpenState.get(record.id),open=!empty&&(remembered??(live&&!answering));
    const key=JSON.stringify([text,label,open]);box.hidden=false;box.record=record;if(box.dataset.key===key)return;box.dataset.key=key;
    if(!box.parts){
      const toggle=document.createElement('button');toggle.type='button';toggle.className='thinking-summary';
      const icon=document.createElement('span');icon.className='thinking-chevron';icon.setAttribute('aria-hidden','true');icon.textContent='›';
      const words=document.createElement('span');words.className='thinking-label';toggle.append(icon,words);
      const content=document.createElement('div');content.className='thinking-text';
      toggle.addEventListener('click',()=>{const current=box.record;if(!current)return;const next=toggle.getAttribute('aria-expanded')!=='true';thinkingOpenState.set(current.id,next);box.dataset.key='';renderThinking(box,current);});
      box.replaceChildren(toggle,content);box.parts={toggle,words,content};
    }
    const {toggle,words,content}=box.parts;box.classList.toggle('live',live);
    words.textContent=label;toggle.disabled=empty;toggle.setAttribute('aria-expanded',String(open));
    if(content.textContent!==text)content.textContent=text;content.hidden=!open;
  }
  // ---- 长对话的上下文 ----
  const CONTEXT_SHOW_PERCENT=70;
  // 状态行旁显示模型下一轮大约会读到的上下文占窗口多少；接近自动压缩的阈值时变色。数字来自服务端对 Pi 原生记录的估算。
  // “聊天里显示模型名和上下文用量”关着时，用到 70%（CONTEXT_SHOW_PERCENT）以上才出现。
  function renderContext(context){
    const valid=context&&Number.isFinite(context.tokens)&&Number.isFinite(context.window)&&context.window>0;
    contextUsage.hidden=!valid||connection.chatDetails!==true&&Number(context.percent)<CONTEXT_SHOW_PERCENT;if(!valid){contextUsage.textContent='';contextUsage.removeAttribute('title');contextUsage.removeAttribute('aria-label');return;}
    const count=value=>Number(value).toLocaleString('zh-CN'),near=context.compaction&&Number.isFinite(context.threshold)&&context.tokens>=context.threshold*0.85;
    contextUsage.textContent='上下文 '+Math.max(0,Math.min(100,Math.round(context.percent)))+'%';contextUsage.dataset.level=context.tokens>=context.window*0.95?'full':near?'near':'normal';
    const detail='模型下一轮大约会读到 '+count(context.tokens)+' / '+count(context.window)+' tokens。'+(context.compaction?'超过 '+count(context.threshold)+' 时会把较早的对话整理成摘要交给模型':'自动压缩已关闭，上游报上下文过长时仍会压缩一次再重试')+(context.compactions?'；这段对话已压缩 '+context.compactions+' 次':'')+'。页面上的历史不受影响。';
    contextUsage.title=detail;contextUsage.setAttribute('aria-label',detail);
  }
  // 发生压缩的那一轮回复上方的一行说明。
  function renderCompaction(box,record){
    if(!box)return;const item=record?.role==='assistant'?record.compaction:null;box.hidden=!item;
    if(!item){box.textContent='';box.removeAttribute('title');return;}
    const text=(item.reason==='overflow'?'上下文超出了上限，已把较早的对话整理成摘要后重试':'对话较长，已把较早的对话整理成摘要交给模型')+(item.count>1?'（本轮 '+item.count+' 次）':'')+'；页面上的历史都还在。';
    if(box.textContent!==text)box.textContent=text;
    if(Number.isFinite(item.tokensBefore))box.title='压缩前约 '+Number(item.tokensBefore).toLocaleString('zh-CN')+' tokens';else box.removeAttribute('title');
  }
  // ---- 重新生成和编辑已发消息 ----
  // 两者都是“替换一轮”：带 replace.messageId 发一次新的运行，服务端让 Pi 回到那条用户消息之前，再删掉这一轮和之后的记录。
  const turnIdle=()=>!responding&&!remoteBusy&&!viewLoading&&!stateFor().pending&&!stateFor().data?.busy;
  function syncTurnActions(){
    // 对话开始生成（比如别的窗口发了消息）时收起编辑框；只是重新读取对话时保留，输入到一半的内容不丢。
    if(messageEdit&&!messageEdit.busy&&(responding||remoteBusy||stateFor().pending||stateFor().data?.busy))messageEdit=null;
    syncVoiceButtons();
    const idle=turnIdle(),lastAssistant=sharedMessages.findLast(row=>row.role==='assistant');let found=false;
    for(const node of Array.from(messages.children)){
      const row=node.record,button=node.turnButton;if(!row||!button)continue;
      const saved=!String(row.id).startsWith('local_');
      if(row.role==='user')button.hidden=!(idle&&saved&&!messageEdit);
      else button.hidden=!(idle&&saved&&!messageEdit&&row.id===lastAssistant?.id&&!!turnUser(row)&&!row.reminder);
      const editing=!!messageEdit&&row.id===messageEdit.id;
      if(!editing){if(node.editBox){node.editBox.remove();node.editBox=null;node.classList.remove('editing');}continue;}
      found=true;if(!node.editBox)buildMessageEdit(node);
      const parts=node.editBox.parts,edit=messageEdit;
      parts.input.disabled=edit.busy;parts.cancel.disabled=edit.busy;parts.confirm.disabled=edit.busy||!edit.value.trim()&&!attachmentsFromBlocks(row.structuredContent).length;
      parts.confirm.textContent=edit.busy?'正在发送…':'发送';parts.error.textContent=edit.error||'';parts.error.hidden=!edit.error;
    }
    if(messageEdit&&!found)messageEdit=null;
    syncMomentButtons();
  }
  function turnUser(row){const rows=stateFor().data?.messages||[];const at=rows.findIndex(item=>item.id===row.id);if(at<0)return null;if(row.role==='user')return rows[at];for(let index=at-1;index>=0;index--)if(rows[index].role==='user')return String(rows[index].id).startsWith('local_')?null:rows[index];return null;}
  function buildMessageEdit(node){
    const box=document.createElement('div'),input=document.createElement('textarea'),hint=document.createElement('p'),error=document.createElement('p'),buttons=document.createElement('div'),cancel=document.createElement('button'),confirm=document.createElement('button');
    box.className='message-edit';input.className='message-edit-input';input.rows=3;input.maxLength=12000;input.value=messageEdit.value;input.setAttribute('aria-label','编辑这条消息');
    const at=sharedMessages.findIndex(row=>row.id===messageEdit.id),later=sharedMessages.slice(at+1).filter(row=>row.role==='user').length;
    hint.className='message-edit-hint';hint.textContent=later?'发送后，这条消息之后的 '+later+' 轮对话会被新的回复取代，无法恢复。':'发送后会按修改后的内容重新生成这一轮回复。';
    error.className='message-edit-error';error.hidden=true;error.setAttribute('role','alert');
    buttons.className='message-edit-buttons';cancel.type='button';cancel.className='message-edit-cancel';cancel.textContent='取消';confirm.type='button';confirm.className='message-edit-confirm';confirm.textContent='发送';
    input.addEventListener('input',()=>{if(!messageEdit)return;messageEdit.value=input.value;messageEdit.error='';syncTurnActions();publish();});
    input.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();cancelMessageEdit();}else if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();void commitMessageEdit();}});
    cancel.addEventListener('click',cancelMessageEdit);confirm.addEventListener('click',()=>{void commitMessageEdit();});
    buttons.append(cancel,confirm);box.append(input,hint,error,buttons);box.parts={input,hint,error,cancel,confirm};
    node.append(box);node.editBox=box;node.classList.add('editing');
  }
  function beginMessageEdit(messageId){
    if(!turnIdle())return false;
    const row=(stateFor().data?.messages||[]).find(item=>item.id===messageId&&item.role==='user');if(!row||String(row.id).startsWith('local_'))return false;
    // 编辑时不再跟随最新回复，否则编辑框会被滚动顶出视野。
    setFollowing(false);messageEdit={id:row.id,value:String(row.content??''),busy:false,error:''};syncTurnActions();
    const node=Array.from(messages.children).find(item=>item.record?.id===row.id);node?.editBox?.parts.input.focus({preventScroll:true});node?.editBox?.scrollIntoView?.({block:'center'});publish();return true;
  }
  function cancelMessageEdit(){if(!messageEdit||messageEdit.busy)return;messageEdit=null;syncTurnActions();publish();}
  async function commitMessageEdit(){
    const edit=messageEdit;if(!edit||edit.busy)return null;
    edit.busy=true;edit.error='';syncTurnActions();publish();
    try{return await replaceTurn(edit.id,edit.value);}
    catch(error){if(messageEdit===edit){edit.busy=false;edit.error=error?.message||'没有发出去，请稍后重试。';syncTurnActions();publish();}return null;}
  }
  async function replaceTurn(messageId,text){
    if(!turnIdle())throw new Error('这段对话正在回复，请先停止或等待完成。');
    const state=stateFor(),rows=state.data?.messages||[],at=rows.findIndex(row=>row.id===messageId&&row.role==='user');
    if(at<0||String(messageId).startsWith('local_'))throw new Error('找不到这条消息，请刷新后重试。');
    const target=rows[at],clean=String(text??'').trim(),sendAttachments=attachmentsFromBlocks(target.structuredContent);
    if(!clean&&!sendAttachments.length)throw new Error('消息内容不能为空。');
    if(Array.from(clean).length>12000)throw new Error('消息最多 12000 个字。');
    if(!executionAllowed||!connection.ready){openSettings('general');throw new Error('尚未连接模型，请先完成连接设置。');}
    const input=clean||'请查看附件。',requestId='r_'+crypto.randomUUID();
    // 联网开关沿用被替换那一轮当时的设置；附件沿用原消息的；打断引导标记不带过来。
    const runSearchEnabled=rows.find(row=>row.role==='assistant'&&(row.turnId||row.runId)===(target.turnId||target.runId))?.search?.enabled===true;
    // 深度思考用这段对话当前的开关：想让它多想一想再重新生成，打开开关即可。
    const runThinking=thinkingEnabled();
    setFollowing(true);state.epoch++;state.revision=-1;detachView();messageEdit=null;
    const attachmentBlocks=sendAttachments.map(attachmentBlock);
    state.data={conversation:{...state.data.conversation},busy:true,execution:{available:true},context:state.data?.context||null,messages:[...rows.slice(0,at),{id:'local_user_'+requestId,role:'user',content:input,structuredContent:[{type:'text',text:input},...attachmentBlocks],status:'done',runId:requestId,turnId:requestId},{id:'local_assistant_'+requestId,role:'assistant',content:'',status:'streaming',note:'',runId:requestId,turnId:requestId,retryInput:input}]};
    if(runSearchEnabled)state.data.messages.at(-1).search={enabled:true,status:'enabled',occurred:false,requests:0,sources:[],citations:[],calls:[]};
    if(runThinking)state.data.messages.at(-1).thinking={enabled:true,text:'',live:true};
    state.runId=requestId;state.pending={requestId,input,backendId:activeBackendId,searchEnabled:runSearchEnabled,thinking:runThinking,attachments:sendAttachments,steer:null,replace:{messageId}};
    showConversation(state.data);syncInput();window.dispatchEvent(new Event('nezuko:send'));
    statusText(connection.model+' · 正在回复','streaming');
    return startRequest(state,state.pending);
  }
  // messageId 可以是那条回复，也可以是它对应的用户消息；内容不变，只重新生成回复。
  async function regenerate(messageId){
    const row=(stateFor().data?.messages||[]).find(item=>item.id===messageId);if(!row)throw new Error('找不到这条消息，请刷新后重试。');
    const user=turnUser(row);if(!user)throw new Error('找不到这条回复对应的用户消息，请刷新后重试。');
    return replaceTurn(user.id,user.content);
  }
  const editMessage=(messageId,text)=>replaceTurn(messageId,text);
  const reportTurnError=error=>{statusText(error?.message||'操作没有完成，请稍后重试。','error');return null;};
  async function retryMessage(input,originalRunId){
    if(responding||remoteBusy||viewLoading)return;
    const targetSession=sessionId,targetSelection=selectionVersion;
    try{if(originalRunId){const saved=await historyRead(`/api/runs/${encodeURIComponent(originalRunId)}`);if(sessionId!==targetSession||selectionVersion!==targetSelection)return;if(['done','truncated','running','streaming'].includes(saved.run.status)){await openHistory(targetSession,true);return;}}}catch{}
    await checkConnection();if(sessionId!==targetSession||selectionVersion!==targetSelection||responding||remoteBusy||viewLoading)return;
    if(connection.ready&&executionAllowed){const uncertain=stateFor().data?.messages.find(row=>row.runId===originalRunId&&row.retryRequestId)?.retryRequestId;if(!uncertain)attachments=attachmentsFromBlocks(stateFor().data?.messages.find(row=>row.runId===originalRunId&&row.role==='user')?.structuredContent);field.value=input;syncInput();await submitCurrent(null,uncertain||null);}else openSettings('general');
  }
  function renderBackendOptions(){
    const selector=$('#backend-selector');selector.replaceChildren();
    if(!availableBackends.some(backend=>backend.id===activeBackendId)){const option=document.createElement('option');option.value='';option.textContent='当前后端暂不可用';option.disabled=true;selector.append(option);}
    for(const backend of availableBackends){const option=document.createElement('option');option.value=backend.id;option.textContent=backend.label||backend.id;selector.append(option);}
    selector.value=availableBackends.some(backend=>backend.id===activeBackendId)?activeBackendId:'';
    selector.disabled=responding||remoteBusy||viewLoading||(availableBackends.length===1&&selector.value===activeBackendId);
    $('#backend-switch-note').hidden=availableBackends.length<2;
  }
  $('#backend-selector').addEventListener('change',async event=>{
    const backendId=event.target.value;if(!backendId||backendId===activeBackendId)return;
    if(responding||remoteBusy||viewLoading){renderBackendOptions();return;}
    if(!chatCount){activeBackendId=backendId;executionAllowed=true;return;}
    const source=sessionId,selection=selectionVersion;
    try{const response=await fetch('/api/branch',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify({sessionId:source,backendId,throughMessageId:currentBoundary})});if(authLost(response))return;const data=await response.json();if(!response.ok)throw new Error(data.error||'分支创建失败。');if(selection!==selectionVersion||source!==sessionId)return;requestCloseSettings(()=>void openHistory(data.conversation.id));}
    catch(error){statusText(error.message,'error');renderBackendOptions();}
  });
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&historyInitialized){refreshHistory();if(stateFor().data?.busy&&!viewSubscription)subscribeView(sessionId);}else clearTimeout(historyRefreshTimer);});

  $('#new-chat').addEventListener('click',resetConversation);
  $('#reset-chat').addEventListener('click',resetConversation);
  $('#focus-chat').addEventListener('click',()=>{field.focus({preventScroll:true});if(!document.body.classList.contains('in-conversation'))field.scrollIntoView({behavior:reducedMotion.matches?'auto':'smooth',block:'center'});});
  document.querySelectorAll('.brand-mark,.wordmark').forEach(link=>link.addEventListener('click',event=>{event.preventDefault();resetConversation();}));
  // ---- 欢迎页的建议 ----
  // 输入框下面那几个一点就说的话，跟着时间和状态换，用你对她说话的口吻，不调用模型（以前是写死的“写一段故事 / 整理想法 / 计划明天”）。
  // 纯函数 welcomeSuggestionsFor 按早上、中午、下午、晚上、夜里、深夜，今天的天气（下雨、下雪、很热、很冷），特别的日子，今天到点的提醒和没做完的待办，
  // 能不能画画，晚上 9 点半以后的晚安，在不在专注，人设挑三个；有天气、特别的日子、提醒、晚安这类“现在的事”时最多四个（手机上只显示三个）。
  // 同样的状态出同样的几个：同一个时段的两种说法、画画和专注谁在前，按日子轮换，不是每次刷新都随机；刚点过的那个下次不排第一
  // （这台浏览器记着，nezuko-suggestion-last）。每一个 {id, label, text, kind}：kind 是 send（填进输入框直接发出去）、fill（只填进去，光标放在最后，
  // 不发）、focus（直接开始专注 25 分钟）、goodnight（打开晚安）。
  const SUGGESTION_SLOTS=Object.freeze({
    human:{morning:[['morning','早安～','早安～'],['plan','今天做什么呢','今天要做什么来着？']],noon:[['lunch','吃过午饭啦','吃过午饭啦～']],afternoon:[['sleepy','有点困','下午好困啊…'],['chat','陪我聊聊天','陪我聊聊天吧']],
      evening:[['tired','今天好累','今天好累啊'],['chat','陪我聊聊天','陪我聊聊天吧']],night:[['tired','今天好累','今天好累啊'],['story','睡前故事','给我讲个睡前故事吧']],late:[['story','睡前故事','给我讲个睡前故事吧'],['sleepless','睡不着','睡不着…']]},
    demon:{morning:[['morning','早上好呀','早上好呀～'],['play','今天去哪玩','今天想去哪儿玩呀？']],noon:[['nap','一起午睡','要不要一起午睡？']],afternoon:[['play','陪我玩','陪我玩一会儿吧'],['chat','陪我待会儿','陪我待一会儿吧']],
      evening:[['back','我回来啦','我回来啦～'],['tired','今天好累','今天好累啊']],night:[['tired','今天好累','今天好累啊'],['story','睡前故事','给我写个睡前故事吧']],late:[['story','睡前故事','给我写个睡前故事吧'],['sleepless','睡不着','睡不着…']]},
  });
  const suggestionSlot=minutes=>minutes<5*60||minutes>=23*60?'late':minutes<11*60?'morning':minutes<14*60?'noon':minutes<18*60?'afternoon':minutes<21*60+30?'evening':'night';
  function welcomeSuggestionsFor({at=Date.now(),persona:who='human',weather=null,special=[],reminders={today:0,todos:0},drawing=false,focusing=false,goodnight=false,last=''}={}){
    const date=new Date(at),minutes=date.getHours()*60+date.getMinutes(),day=Math.floor(Date.UTC(date.getFullYear(),date.getMonth(),date.getDate())/86400000),slot=suggestionSlot(minutes);
    const item=(id,label,text,kind='send')=>({id,label,text,kind}),now=[],later=[];
    // 现在的事：特别的日子、天气、晚安、今天的提醒（或者没做完的待办）。
    const first=special?.[0];
    if(first)now.push(first.kind==='birthday'?item('special','我生日啦','今天是我的生日！'):first.kind==='her-birthday'?item('special','生日快乐','祢豆子，生日快乐！'):first.kind==='anniversary'?item('special','纪念日',`今天我们${first.short||first.label}啦`):item('special',`${first.short||first.label}快乐`,`今天是${first.short||first.label}呢`));
    const scene=weather?.scene||'',hot=weather?.temperature>=33||weather?.max>=35,cold=weather?.temperature<=3||weather?.min<=0;
    if(['drizzle','rain','storm'].includes(scene))now.push(item('rain','在下雨呢','外面在下雨'));else if(scene==='snow')now.push(item('snow','下雪了','下雪了！'));else if(hot)now.push(item('hot','好热','今天好热啊'));else if(cold)now.push(item('cold','好冷','今天好冷啊'));
    if(goodnight)now.push(item('goodnight','晚安','','goodnight'));
    // 时段的两种说法按日子轮换先后；画画（只填进去）和专注谁在前也按日子换。深夜和夜里不约专注。
    const words=(SUGGESTION_SLOTS[who==='demon'?'demon':'human'][slot]||[]).map(([id,label,text])=>item(id,label,text));if(words.length>1&&day%2)words.reverse();
    if(reminders?.today>0)now.push(item('reminders','今天的提醒','今天有什么要提醒我的吗？'));else if(reminders?.todos>0)later.push(item('todos','我的待办','我还有哪些待办没做完？'));
    const tools=[...(drawing?[item('draw','给我画一张','给我画一张','fill')]:[]),...(!focusing&&!['late','night'].includes(slot)?[item('focus','专注 25 分钟','','focus')]:[])];if(tools.length>1&&day%3===1)tools.reverse();
    const list=[...now.slice(0,2),words[0],...now.slice(2),...later,words[1],...tools,item('chat',who==='demon'?'陪我待会儿':'陪我聊聊天',who==='demon'?'陪我待一会儿吧':'陪我聊聊天吧')].filter(Boolean);
    const seen=new Set(),unique=list.filter(entry=>!seen.has(entry.id)&&seen.add(entry.id));
    const picked=unique.slice(0,now.length?4:3);
    if(picked.length>1&&picked[0].id===last)picked.push(picked.shift());
    return picked;
  }
  const SUGGESTION_ICONS=Object.freeze({special:'#i-spark',rain:'#i-spark',snow:'#i-spark',hot:'#i-spark',cold:'#i-spark',goodnight:'#i-moon',story:'#i-book',draw:'#i-feather',focus:'#i-check',reminders:'#i-check',todos:'#i-check',plan:'#i-idea'});
  // 状态变了：排到这一轮脚本跑完以后画一次（几处一起变时只画一次）。
  function scheduleSuggestions(){if(suggestionsQueued)return;suggestionsQueued=true;queueMicrotask(()=>{suggestionsQueued=false;renderSuggestions();});}
  // 现在的状态（页面已经读到的）：钟点跟着本地服务，天气、特别的日子、提醒和待办、能不能画画、专注和晚安。
  function suggestionInput(){
    const at=pageNow(),today=new Date(at).toDateString(),weather=weatherState.enabled&&weatherState.weather?{scene:weatherState.weather.scene,temperature:weatherState.weather.temperature,max:weatherState.weather.max,min:weatherState.weather.min}:null;
    const remindersToday=reminderState.enabled?reminderState.upcoming.filter(entry=>entry.kind!=='todo'&&Number.isFinite(entry.at)&&entry.at>at&&new Date(entry.at).toDateString()===today).length:0;
    return {at,persona,weather,special:specialDay?.days||[],reminders:{today:remindersToday,todos:reminderState.enabled?reminderState.todos.length:0},drawing:connection.drawing===true,focusing:!!focusState.timer,goodnight:goodnightAvailable(),last:readLocal('nezuko-suggestion-last')||''};
  }
  function renderSuggestions(){
    const items=welcomeSuggestionsFor(suggestionInput()),key=JSON.stringify(items);
    if(key===suggestionState.key)return;
    suggestionState={key,items};
    suggestionBox.replaceChildren(...items.map(entry=>{
      const button=document.createElement('button'),label=document.createElement('span');button.type='button';button.className='suggestion';button.dataset.suggestion=entry.id;button.dataset.kind=entry.kind;
      button.innerHTML='<svg aria-hidden="true"><use href="'+(SUGGESTION_ICONS[entry.id]||'#i-chat')+'"/></svg>';label.textContent=entry.label;button.append(label);
      if(entry.kind==='fill')button.title='填进输入框，接着写想看什么';else if(entry.kind==='focus')button.title='马上开始陪你专注 25 分钟';else if(entry.kind==='goodnight')button.title='跟祢豆子说晚安';
      button.addEventListener('click',()=>{void chooseSuggestion(entry.id);});return button;
    }));
    publish();
  }
  async function chooseSuggestion(id){
    const entry=suggestionState.items.find(item=>item.id===id);if(!entry||responding)return false;
    writeLocal('nezuko-suggestion-last',entry.id);
    if(entry.kind==='focus'){const started=startFocus(25);renderSuggestions();return started;}
    if(entry.kind==='goodnight'){renderSuggestions();await openGoodnight();return true;}
    field.value=entry.text;syncInput();
    if(entry.kind==='fill'){field.focus();const end=field.value.length;field.setSelectionRange?.(end,end);renderSuggestions();return true;}
    renderSuggestions();
    if(connection.ready)await submitCurrent();else openSettings('general');
    return true;
  }
  // ---- 登录 ----
  // 页面打开时先问本地服务现在是谁登录着（GET /api/auth/me）：没登录就只显示登录视图（一张卡片，背景是她的立绘），不读任何聊天数据；
  // 登录着就拿到这个会话的令牌（请求头 X-Nezuko-Token 用），再照常连接。地址是 /admin 时显示后台视图（见下面“后台”一节）。
  // 登录以后任何请求回 401（30 天没来、被踢下线、账号被停用、在别处退出）都回到登录视图；页面上还留着之前读到的东西，所以再登录成功后整页重新载入。
  // 设置里“账号”一栏显示当前登录的号码（打码）和身份，可以退出这台设备或所有设备（页内二次确认）；管理员在那里还有“后台管理”的入口。
  const loginView=$('#login-view'),loginForm=$('#login-form'),appView=$('#nezuko-view'),adminView=$('#admin-view');
  const adminPage=location.pathname==='/admin',authNoticeKey='nezuko-auth-notice';
  const authState={view:'',account:null,token:'',lost:false,busy:false,logoutConfirm:null,logoutArmed:false,logoutMark:null,logoutBusy:false};
  const ROLE_LABELS=Object.freeze({admin:'管理员',user:'普通账号'});
  const readSession=key=>{try{return sessionStorage.getItem(key);}catch{return null;}};
  const writeSession=(key,value)=>{try{if(value===null)sessionStorage.removeItem(key);else sessionStorage.setItem(key,value);}catch{}};
  const lostError=()=>Object.assign(new Error('登录已失效，请重新登录。'),{status:401});
  function useToken(token){authState.token=String(token||'');connection.csrfToken=authState.token;}
  // 服务回了 401：会话没了，回到登录视图。返回 true 时调用方不用再看这个回复。
  function authLost(response){if(response?.status!==401)return false;sessionLost();return true;}
  // 现在是谁登录着：{account,sessionId,csrfToken}；没登录是 null；连不上时抛出原因。
  async function whoAmI(){
    let response;
    try{response=await fetch('/api/auth/me',{cache:'no-store'});}catch{throw new Error('连不上服务，请确认它在运行，稍后再试。');}
    if(response.status===401)return null;
    const data=await response.json().catch(()=>({}));
    if(!response.ok||!data.account||typeof data.csrfToken!=='string')throw new Error(data.error||'服务暂时不可用，请稍后再试。');
    return data;
  }
  // 三个视图只显示一个。只有聊天页上她才动、才接受触碰；登录页和后台里点哪里她都不理。
  function showView(name){
    if(name!=='chat')hangUp('leave');
    authState.view=name;loginView.hidden=name!=='login';appView.hidden=name!=='chat';adminView.hidden=name!=='admin';
    window.NezukoCharacter?.setActive?.(name==='chat');
    publish();
  }
  function loginNotice(text,state=''){const box=$('#login-result');box.textContent=String(text||'');box.dataset.state=state;}
  function showLogin(note='',state='info'){
    // 背景里是她的立绘：用页面里已经有的那一张（按这台浏览器上次的状态，人类时期或鬼时期）。
    const portrait=$('#login-portrait'),source=$(persona==='demon'?'#character-demon':'#character-human'),image=source?.getAttribute('src');
    if(image&&portrait.getAttribute('src')!==image)portrait.setAttribute('src',image);
    showView('login');loginNotice(note,note?state:'');
    if(!loginView.contains?.(document.activeElement))$(authState.lost||!$('#login-phone').value?'#login-phone':'#login-code').focus({preventScroll:true});
  }
  function enter(me){
    authState.account=me.account;useToken(me.csrfToken);renderAccount();
    if(adminPage){showView('admin');void loadAdmin();return;}
    showView('chat');updateViewport();checkConnection();
  }
  async function startApp(){
    if(!isLocalPage){showView('chat');checkConnection();return;}
    const note=readSession(authNoticeKey);writeSession(authNoticeKey,null);
    let me;
    try{me=await whoAmI();}
    catch(error){
      // 连不上服务：先停在登录页说明原因，3 秒后再问一次。
      showLogin(error.message,'error');setTimeout(()=>{if(authState.view==='login'&&!authState.busy)void startApp();},3000);return;
    }
    if(!me){showLogin(note||'');return;}
    enter(me);
  }
  // 会话没了：停下和服务的往来（订阅、定时刷新），关掉打开着的对话框，回到登录视图。
  function sessionLost(){
    if(!isLocalPage||authState.view==='login')return;
    authState.lost=true;authState.account=null;useToken('');connection.ready=false;
    clearTimeout(pollTimer);clearTimeout(historyRefreshTimer);detachView();
    for(const dialog of [connectionDialog,notebookDialog,previewDialog,interactionGuide,inviteDialog])if(dialog?.open)dialog.close();
    showLogin('登录已失效（可能在别处退出了，或者被管理员停用、踢下线），请重新登录。');
  }
  async function submitLogin(){
    if(authState.busy)return false;
    const phoneInput=$('#login-phone'),codeInput=$('#login-code'),phone=phoneInput.value.trim(),code=codeInput.value.trim();
    if(!phone){loginNotice('先填手机号。','error');phoneInput.focus({preventScroll:true});return false;}
    if(!code){loginNotice('再填管理员给你的邀请码。','error');codeInput.focus({preventScroll:true});return false;}
    authState.busy=true;$('#login-submit').disabled=true;$('#login-submit').textContent='正在登录…';loginNotice('');publish();
    try{
      let response;
      try{response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,code})});}
      catch{throw new Error('连不上服务，请确认它在运行，稍后再试。');}
      const data=await response.json().catch(()=>({}));
      if(!response.ok||!data.account||typeof data.csrfToken!=='string')throw new Error(data.error||'登录没有成功（'+response.status+'），请稍后再试。');
      codeInput.value='';
      // 这一页之前读过聊天（是会话没了才回到登录页的）：整页重新载入，从头开始。
      if(authState.lost){loginNotice('登录成功，正在重新打开…','ready');location.reload();return true;}
      loginNotice('');enter(data);return true;
    }catch(error){loginNotice(error.message,'error');codeInput.focus({preventScroll:true});codeInput.select?.();return false;}
    finally{authState.busy=false;$('#login-submit').disabled=false;$('#login-submit').textContent='登录';publish();}
  }
  loginForm.addEventListener('submit',event=>{event.preventDefault();void submitLogin();});
  // 设置里“账号”一栏：当前登录的号码和身份；退出这台设备或所有设备都要再点一次确认（红色按钮等一小会儿才能点）。
  function logoutText(kind){
    const admin=authState.account?.role==='admin'?'你是管理员，退出前可以先在后台给自己生成一个邀请码。':'';
    return kind==='all'?'退出你在所有设备上的登录？每台设备都要用新的邀请码才能再登录。'+admin:'退出这台设备的登录？之后要用新的邀请码才能再登录。'+admin;
  }
  function renderAccount(){
    const account=authState.account,confirm=authState.logoutConfirm;
    $('#account-current').textContent=account?'当前登录：'+account.phone:'还没有登录';
    $('#account-role').textContent=account?ROLE_LABELS[account.role]||'':'';
    $('#open-admin').hidden=account?.role!=='admin';
    for(const id of ['#logout','#logout-all']){$(id).hidden=!!confirm;$(id).disabled=authState.logoutBusy||!account;}
    $('#logout-confirm').hidden=!confirm;$('#logout-confirm-text').textContent=confirm?logoutText(confirm):'';
    $('#logout-yes').disabled=authState.logoutBusy||!authState.logoutArmed;$('#logout-yes').textContent=authState.logoutBusy?'正在退出…':confirm==='all'?'全部退出':'退出';
    $('#logout-no').disabled=authState.logoutBusy;
    publish();
  }
  function accountNotice(text,state=''){const box=$('#account-result');box.textContent=String(text||'');box.dataset.state=state;}
  function beginLogout(all=false){
    if(authState.logoutBusy||!authState.account)return false;
    const mark={};authState.logoutConfirm=all?'all':'one';authState.logoutArmed=false;authState.logoutMark=mark;accountNotice('');renderAccount();$('#logout-no').focus({preventScroll:true});$('#logout-confirm').scrollIntoView?.({block:'nearest'});
    setTimeout(()=>{if(authState.logoutMark===mark){authState.logoutArmed=true;renderAccount();}},450);return true;
  }
  function cancelLogout(){
    if(!authState.logoutConfirm||authState.logoutBusy)return false;
    const kind=authState.logoutConfirm;authState.logoutConfirm=null;authState.logoutArmed=false;authState.logoutMark=null;renderAccount();$(kind==='all'?'#logout-all':'#logout').focus({preventScroll:true});return true;
  }
  async function confirmLogout(){
    if(!authState.logoutConfirm||!authState.logoutArmed||authState.logoutBusy)return false;
    const all=authState.logoutConfirm==='all';authState.logoutBusy=true;renderAccount();
    try{
      let response;
      try{response=await fetch(all?'/api/auth/logout-all':'/api/auth/logout',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:'{}'});}
      catch{throw new Error('连不上服务，没有退出成功，请稍后再试。');}
      // 已经不在登录状态（401）也算退出了。退出以后整页重新载入，回到登录页。
      if(!response.ok&&response.status!==401){const data=await response.json().catch(()=>({}));throw new Error(data.error||'没有退出成功，请稍后再试。');}
      writeSession(authNoticeKey,all?'已退出所有设备上的登录。':'已退出登录。');location.reload();return true;
    }catch(error){authState.logoutBusy=false;accountNotice(error.message,'error');renderAccount();return false;}
  }
  $('#logout').addEventListener('click',()=>beginLogout(false));
  $('#logout-all').addEventListener('click',()=>beginLogout(true));
  $('#logout-no').addEventListener('click',()=>cancelLogout());
  $('#logout-yes').addEventListener('click',()=>{void confirmLogout();});
  connectionDialog.addEventListener('close',()=>{if(authState.logoutBusy)return;authState.logoutConfirm=null;authState.logoutArmed=false;authState.logoutMark=null;renderAccount();});
  // ---- 后台 ----
  // /admin 是同一个页面，这里显示后台视图：管理员管理白名单、邀请码和登录设备，看最近的登录记录。内容都来自 GET /api/admin/overview，
  // 每个操作做完服务都回最新的全部内容，按它重画。删除、停用、取消管理员和踢下线都在那一行里二次确认（红色按钮等一小会儿才能点），不用浏览器的弹窗。
  // 邀请码的明文只在生成那一次的回复里：显示在一个对话框里，可以复制它，或者复制一段带登录地址、手机号和邀请码的话发给对方；关掉就清掉，之后查不到。
  // 普通账号打开 /admin 只看到一句“只有管理员能进”。删掉、停用或踢掉自己以后马上回到登录页；取消了自己的管理员身份就进不了后台了。
  const adminState={loaded:false,loading:false,busy:'',denied:false,accounts:[],devices:[],logins:[],self:{accountId:'',sessionId:''},limits:{noteChars:40,inviteDays:7,sessionDays:30},editing:null,confirm:null,invite:null,copied:''};
  const inviteDialog=$('#admin-invite'),adminAccounts=$('#admin-accounts'),adminDevices=$('#admin-devices'),adminLogins=$('#admin-logins');
  let adminEditRow=null,invitePress=false;
  const LOGIN_OUTCOMES=Object.freeze({success:'成功',failure:'失败',locked:'被锁定'});
  const LOGIN_REASONS=Object.freeze({unlisted:'号码不在白名单',disabled:'账号已停用',code:'邀请码不对或已失效',ip:'同一个 IP 试错太多',phone:'这个号码试错太多'});
  const CONFIRM_LABELS=Object.freeze({delete:'删除',disable:'停用',demote:'取消管理员',kick:'踢下线','kick-all':'全部踢下线'});
  const two=value=>String(value).padStart(2,'0');
  function adminTime(value,seconds=false){
    const date=new Date(Number(value));if(!(Number(value)>0)||!Number.isFinite(date.getTime()))return '';
    return (date.getFullYear()!==new Date().getFullYear()?date.getFullYear()+'年':'')+(date.getMonth()+1)+'月'+date.getDate()+'日 '+two(date.getHours())+':'+two(date.getMinutes())+(seconds?':'+two(date.getSeconds()):'');
  }
  function adminSnapshot(){const state=adminState;return {loaded:state.loaded,loading:state.loading,busy:state.busy,denied:state.denied,count:state.accounts.length,accounts:state.accounts.map(account=>({...account,invite:account.invite?{...account.invite}:null})),devices:state.devices.map(device=>({...device})),logins:state.logins.map(row=>({...row})),self:{...state.self},editing:state.editing?{...state.editing}:null,confirm:state.confirm?{kind:state.confirm.kind,id:state.confirm.id,armed:state.confirm.armed}:null,invite:state.invite?{...state.invite,open:!!inviteDialog?.open}:null,copied:state.copied};}
  function adminNotice(section,text='',state=''){const box=$(section==='devices'?'#admin-devices-result':'#admin-accounts-result');box.textContent=String(text||'');box.dataset.state=state;publish();}
  function inviteNotice(text='',state=''){const box=$('#admin-invite-result');box.textContent=String(text||'');box.dataset.state=state;}
  async function adminRequest(route,body){
    const options=body===undefined?{cache:'no-store',headers:{'X-Nezuko-Token':connection.csrfToken}}:{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':connection.csrfToken},body:JSON.stringify(body)};
    let response;try{response=await fetch(route,options);}catch{throw new Error('连不上服务，请确认它在运行，稍后再试。');}
    if(authLost(response))throw lostError();
    const data=await response.json().catch(()=>({}));
    if(response.status===403&&data.code==='ADMIN_REQUIRED'){adminState.denied=true;renderAdmin();}
    if(!response.ok){const error=new Error(data.error||'没有完成（'+response.status+'），请稍后再试。');error.status=response.status;error.code=data.code;throw error;}
    return data;
  }
  function fillAdmin(data){
    const state=adminState;state.loaded=true;state.denied=false;
    state.accounts=Array.isArray(data.accounts)?data.accounts:[];state.devices=Array.isArray(data.devices)?data.devices:[];state.logins=Array.isArray(data.logins)?data.logins:[];
    state.self={accountId:String(data.self?.accountId||''),sessionId:String(data.self?.sessionId||'')};
    if(data.limits)state.limits={...state.limits,...data.limits};
    // 正在改备注或确认的那一项已经不在了（比如刚被删掉）：放弃。
    if(state.editing&&!state.accounts.some(account=>account.id===state.editing.id)){state.editing=null;adminEditRow=null;}
    const confirm=state.confirm;
    if(confirm&&!(confirm.kind==='kick'?state.devices:state.accounts).some(item=>item.id===confirm.id)&&!(confirm.kind==='kick-all'&&state.devices.some(item=>item.accountId===confirm.id)))state.confirm=null;
    renderAdmin();
  }
  async function loadAdmin(){
    if(adminState.loading)return null;
    adminState.loading=true;renderAdmin();
    try{fillAdmin(await adminRequest('/api/admin/overview'));return adminSnapshot();}
    catch(error){if(error.status!==401&&!adminState.denied)adminNotice('accounts',error.message,'error');return null;}
    finally{adminState.loading=false;renderAdmin();}
  }
  // 一次只做一件事；section 是说明写在哪一块（accounts 或 devices）。成功返回服务的回复，失败把原因写出来、返回 null。
  async function adminAction(kind,route,body,{section='accounts',done=''}={}){
    if(adminState.busy)return null;
    adminState.busy=kind;adminNotice('accounts');adminNotice('devices');renderAdmin();
    try{const data=await adminRequest(route,body);adminState.confirm=null;adminState.busy='';fillAdmin(data);if(done)adminNotice(section,done,'ready');return data;}
    catch(error){if(error.status!==401)adminNotice(section,error.message,'error');return null;}
    finally{adminState.busy='';renderAdmin();}
  }
  // 做完以后自己是不是就没了：删掉、停用自己，或者把自己这台（或自己所有的设备）踢下线，马上回到登录页；取消了自己的管理员身份就进不了后台了。
  function afterSelfChange(kind,id){
    const self=adminState.self;
    if(['delete','disable','kick-all'].includes(kind)&&id===self.accountId||kind==='kick'&&id===self.sessionId){sessionLost();return true;}
    if(kind==='demote'&&id===self.accountId){adminState.denied=true;renderAdmin();return true;}
    return false;
  }
  async function addAccount(phone,note=''){
    const text=String(phone??'').trim();
    if(!text){adminNotice('accounts','先填手机号。','error');$('#admin-add-phone').focus({preventScroll:true});return null;}
    return adminAction('add','/api/admin/accounts/add',{phone:text,note:String(note??'')},{done:'已加进白名单。下一步点它那一行的「生成邀请码」。'});
  }
  async function generateInvite(id){
    const data=await adminAction('invite','/api/admin/accounts/invite',{id});
    if(!data?.invite)return null;
    showInvite({...data.invite,accountId:id});return {...adminState.invite};
  }
  const setAdminRole=(id,role)=>role==='user'?beginConfirm('demote',id):adminAction('role','/api/admin/accounts/role',{id,role:'admin'},{done:'已设为管理员。'});
  const setAdminDisabled=(id,disabled)=>disabled?beginConfirm('disable',id):adminAction('enable','/api/admin/accounts/disable',{id,disabled:false},{done:'已启用。要登录的话，再给它生成一个邀请码。'});
  // 列表重画时，原来有焦点的按钮（按 data-focus 认）画好以后把焦点还给它；正在改的那条备注一直用同一个输入框，不离开文档。
  function placeRows(list,nodes,keep){
    if(keep&&nodes.includes(keep)&&keep.parentNode===list){
      for(const child of Array.from(list.children))if(child!==keep)child.remove();
      const index=nodes.indexOf(keep);for(const node of nodes.slice(0,index))list.insertBefore(node,keep);for(const node of nodes.slice(index+1))list.append(node);
    }else list.replaceChildren(...nodes);
  }
  function renderAdmin(){
    const state=adminState,account=authState.account,busy=!!state.busy;
    $('#admin-whoami').textContent=account?'当前登录：'+account.phone+'（'+(ROLE_LABELS[account.role]||'')+'）':'';
    $('#admin-denied').hidden=!state.denied;$('#admin-main').hidden=state.denied;
    $('#admin-count').textContent=state.loaded?'白名单里有 '+state.accounts.length+' 个手机号。':state.loading?'正在读取…':'';
    for(const id of ['#admin-add-phone','#admin-add-note','#admin-add-button'])$(id).disabled=busy||!state.loaded;
    $('#admin-add-button').textContent=state.busy==='add'?'正在加…':'加进白名单';
    const focus=document.activeElement?.dataset?.focus||'';
    const rows=state.accounts.map(accountRow);
    placeRows(adminAccounts,rows.length||!state.loaded?rows:[emptyLine('li','白名单里还没有号码。')],adminEditRow);
    adminDevices.replaceChildren(...deviceGroups());
    adminLogins.replaceChildren(...(state.logins.length?state.logins.map(loginRow):state.loaded?[emptyLine('li','还没有登录记录。')]:[]));
    syncNoteEdit();
    if(focus&&document.activeElement?.dataset?.focus!==focus)adminView.querySelector('[data-focus="'+focus+'"]')?.focus({preventScroll:true});
    publish();
  }
  const emptyLine=(tag,text)=>{const node=document.createElement(tag);node.className='admin-empty';node.textContent=text;return node;};
  const badge=(text,kind)=>{const node=document.createElement('span');node.className='admin-badge admin-badge-'+kind;node.textContent=text;return node;};
  function actionButton(text,focus,run,{disabled=false,primary=false,danger=false,label='',title=''}={}){
    const button=document.createElement('button');button.type='button';button.className='history-text-button admin-action'+(primary?' primary':'')+(danger?' admin-danger':'');
    button.textContent=text;button.dataset.focus=focus;button.disabled=disabled;if(label)button.setAttribute('aria-label',label);if(title)button.title=title;
    button.addEventListener('click',run);return button;
  }
  function accountRow(account){
    const state=adminState;
    if(state.editing?.id===account.id)return adminEditRow||noteEditRow(account);
    const self=account.id===state.self.accountId,busy=!!state.busy;
    const row=document.createElement('li');row.className='admin-account'+(account.disabled?' disabled':'');row.dataset.id=account.id;
    const main=document.createElement('div');main.className='admin-account-main';
    const title=document.createElement('p');title.className='admin-account-title';
    const phone=document.createElement('b');phone.className='admin-account-phone';phone.textContent=account.phone;
    title.append(phone,badge(ROLE_LABELS[account.role]||account.role,'role-'+account.role),badge(account.disabled?'已停用':'正常',account.disabled?'off':'on'));
    if(self)title.append(badge('你自己','self'));
    const note=document.createElement('p');note.className='admin-account-note';note.textContent=account.note?'备注：'+account.note:'没有备注';
    const meta=document.createElement('p');meta.className='admin-account-meta';
    const parts=[account.devices?account.devices+' 台设备在线':'没有设备在线',account.lastLoginAt?'最近登录 '+adminTime(account.lastLoginAt):'还没登录过'];
    if(account.invite)parts.push('有一个邀请码还没用，'+adminTime(account.invite.expiresAt)+' 前有效');
    meta.textContent=parts.join(' · ');
    main.append(title,note,meta);row.append(main);
    const confirm=state.confirm&&state.confirm.id===account.id&&['delete','disable','demote'].includes(state.confirm.kind)?state.confirm:null;
    if(confirm){row.append(confirmBox(confirm));return row;}
    const actions=document.createElement('div');actions.className='admin-actions';
    actions.append(
      actionButton('生成邀请码','invite:'+account.id,()=>{void generateInvite(account.id);},{disabled:busy||account.disabled,primary:true,label:'给 '+account.phone+' 生成邀请码',title:account.disabled?'停用的号码不能生成邀请码，先启用':''}),
      actionButton('改备注','note:'+account.id,()=>beginNoteEdit(account.id),{disabled:busy,label:'改 '+account.phone+' 的备注'}),
      account.role==='admin'?actionButton('取消管理员','role:'+account.id,()=>beginConfirm('demote',account.id),{disabled:busy,label:'取消 '+account.phone+' 的管理员身份'}):actionButton('设为管理员','role:'+account.id,()=>{void setAdminRole(account.id,'admin');},{disabled:busy,label:'把 '+account.phone+' 设为管理员'}),
      account.disabled?actionButton('启用','disable:'+account.id,()=>{void setAdminDisabled(account.id,false);},{disabled:busy,label:'启用 '+account.phone}):actionButton('停用','disable:'+account.id,()=>beginConfirm('disable',account.id),{disabled:busy,label:'停用 '+account.phone}),
      actionButton('删除','delete:'+account.id,()=>beginConfirm('delete',account.id),{disabled:busy,danger:true,label:'删除 '+account.phone}));
    row.append(actions);return row;
  }
  function confirmText({kind,id}){
    const state=adminState,account=state.accounts.find(item=>item.id===id),device=state.devices.find(item=>item.id===id),self=id===state.self.accountId;
    if(kind==='delete')return self?'删除你自己的号码 '+account.phone+'？删除后你会马上退出，以后要登录，得请别的管理员重新把你加进白名单。':'删除 '+account.phone+'？它的设备会马上下线，没用掉的邀请码一起作废；以后要登录，得重新加进白名单。';
    if(kind==='disable')return self?'停用你自己的号码 '+account.phone+'？停用后你会马上退出，要请别的管理员来启用。':'停用 '+account.phone+'？它的所有设备会马上下线，没用掉的邀请码一起作废；以后可以再启用。';
    if(kind==='demote')return self?'取消你自己的管理员身份？取消后你还能聊天，但马上就进不了后台了。':'取消 '+account.phone+' 的管理员身份？它还能登录聊天，只是进不了后台。';
    if(kind==='kick')return id===state.self.sessionId?'把你现在用的这台设备踢下线？你会马上退出，要用新的邀请码才能再登录。':'把这台设备（'+(device?.device||'未知设备')+'）踢下线？它要用新的邀请码才能再登录。';
    const count=state.devices.filter(item=>item.accountId===id).length,phone=state.devices.find(item=>item.accountId===id)?.phone||account?.phone||'';
    return self?'把你自己的 '+count+' 台设备都踢下线？包括现在这台，你会马上退出。':'把 '+phone+' 的 '+count+' 台设备都踢下线？之后每台都要用新的邀请码才能再登录。';
  }
  function confirmBox(confirm){
    const box=document.createElement('div');box.className='admin-confirm';box.setAttribute('role','group');box.setAttribute('aria-label','确认'+CONFIRM_LABELS[confirm.kind]);
    const text=document.createElement('p');text.className='admin-confirm-text';text.textContent=confirmText(confirm);
    const buttons=document.createElement('div');buttons.className='admin-confirm-buttons';
    const yes=document.createElement('button');yes.type='button';yes.className='history-text-button danger admin-confirm-yes';yes.dataset.focus='confirm-yes';yes.textContent=adminState.busy?'正在处理…':CONFIRM_LABELS[confirm.kind];yes.disabled=!!adminState.busy||!confirm.armed;yes.addEventListener('click',()=>{void runConfirm();});
    const no=document.createElement('button');no.type='button';no.className='history-text-button admin-confirm-no';no.dataset.focus='confirm-no';no.textContent='取消';no.disabled=!!adminState.busy;no.addEventListener('click',()=>cancelConfirm());
    buttons.append(yes,no);box.append(text,buttons);return box;
  }
  // 二次确认：kind 是 delete、disable、demote（账号）、kick（一台设备）或 kick-all（一个账号的全部设备）。先变成确认条，稍等片刻红色按钮才能点。
  function beginConfirm(kind,id){
    if(adminState.busy||!CONFIRM_LABELS[kind])return false;
    const mark={};adminState.confirm={kind,id,armed:false,mark};if(adminState.editing){adminState.editing=null;adminEditRow=null;}
    renderAdmin();adminView.querySelector('[data-focus="confirm-no"]')?.focus({preventScroll:true});
    setTimeout(()=>{if(adminState.confirm?.mark===mark){adminState.confirm.armed=true;renderAdmin();}},450);return true;
  }
  const confirmOrigin=({kind,id})=>({delete:'delete:',disable:'disable:',demote:'role:',kick:'kick:','kick-all':'kick-all:'}[kind]||'')+id;
  function cancelConfirm(){
    const confirm=adminState.confirm;if(!confirm||adminState.busy)return false;
    adminState.confirm=null;renderAdmin();adminView.querySelector('[data-focus="'+confirmOrigin(confirm)+'"]')?.focus({preventScroll:true});return true;
  }
  async function runConfirm(){
    const confirm=adminState.confirm;if(!confirm||!confirm.armed||adminState.busy)return null;
    const {kind,id}=confirm;
    const plan={delete:['/api/admin/accounts/delete',{id},'accounts','已删除。'],disable:['/api/admin/accounts/disable',{id,disabled:true},'accounts','已停用，它的设备都已下线。'],demote:['/api/admin/accounts/role',{id,role:'user'},'accounts','已取消管理员身份。'],kick:['/api/admin/devices/kick',{id},'devices','已踢下线。'],'kick-all':['/api/admin/devices/kick-account',{accountId:id},'devices','这个号码的设备都已踢下线。']}[kind];
    const data=await adminAction(kind,plan[0],plan[1],{section:plan[2],done:plan[3]});
    // 没做成（比如最后一个管理员）：收起确认条，原因写在上面。
    if(!data){if(adminState.confirm===confirm){adminState.confirm=null;renderAdmin();}return null;}
    afterSelfChange(kind,id);return adminSnapshot();
  }
  // 改备注：原地一个输入框，Enter 保存，Esc 取消。
  function beginNoteEdit(id){
    const account=adminState.accounts.find(item=>item.id===id);if(!account||adminState.busy)return false;
    adminState.confirm=null;adminState.editing={id,value:account.note,error:''};adminEditRow=null;renderAdmin();
    adminEditRow?.parts.input.focus({preventScroll:true});adminEditRow?.parts.input.select?.();return true;
  }
  function noteEditRow(account){
    const edit=adminState.editing,row=document.createElement('li');row.className='admin-account editing';row.dataset.id=account.id;
    const label=document.createElement('label');label.className='admin-note-edit';
    const caption=document.createElement('span');caption.textContent=account.phone+' 的备注';
    const input=document.createElement('input');input.type='text';input.className='admin-note-input';input.maxLength=adminState.limits.noteChars;input.value=edit.value;input.autocomplete='off';input.placeholder='比如：我的平板';input.dataset.focus='note-input:'+account.id;
    label.append(caption,input);
    const error=document.createElement('p');error.className='admin-note-error';error.setAttribute('role','alert');error.hidden=true;
    const buttons=document.createElement('div');buttons.className='admin-actions';
    const save=actionButton('保存','note-save:'+account.id,()=>{void commitNoteEdit();},{primary:true});
    const cancel=actionButton('取消','note-cancel:'+account.id,()=>cancelNoteEdit());
    input.addEventListener('input',()=>{edit.value=input.value;if(edit.error){edit.error='';syncNoteEdit();}publish();});
    input.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();void commitNoteEdit();}else if(event.key==='Escape'&&!event.isComposing){event.preventDefault();cancelNoteEdit();}});
    buttons.append(save,cancel);row.append(label,error,buttons);row.parts={input,error,save,cancel};
    adminEditRow=row;syncNoteEdit();return row;
  }
  function syncNoteEdit(){
    const edit=adminState.editing,parts=adminEditRow?.parts;if(!edit||!parts)return;
    const busy=!!adminState.busy;parts.input.disabled=busy;parts.save.disabled=busy;parts.cancel.disabled=busy;parts.save.textContent=adminState.busy==='note'?'保存中…':'保存';
    parts.error.textContent=edit.error||'';parts.error.hidden=!edit.error;
  }
  function cancelNoteEdit(){
    const edit=adminState.editing;if(!edit||adminState.busy)return false;
    adminState.editing=null;adminEditRow=null;renderAdmin();adminView.querySelector('[data-focus="note:'+edit.id+'"]')?.focus({preventScroll:true});return true;
  }
  async function commitNoteEdit(){
    const edit=adminState.editing;if(!edit||adminState.busy)return null;
    const note=String(edit.value??'').replace(/\s+/g,' ').trim();
    if(Array.from(note).length>adminState.limits.noteChars){edit.error='备注最多 '+adminState.limits.noteChars+' 个字。';syncNoteEdit();return null;}
    adminState.busy='note';syncNoteEdit();adminNotice('accounts');
    try{
      const data=await adminRequest('/api/admin/accounts/note',{id:edit.id,note});
      adminState.editing=null;adminEditRow=null;adminState.busy='';fillAdmin(data);adminNotice('accounts','备注已保存。','ready');
      adminView.querySelector('[data-focus="note:'+edit.id+'"]')?.focus({preventScroll:true});return adminSnapshot();
    }catch(error){if(adminState.editing===edit)edit.error=error.message;return null;}
    finally{adminState.busy='';renderAdmin();}
  }
  function deviceGroups(){
    const state=adminState,groups=new Map();
    for(const device of state.devices){if(!groups.has(device.accountId))groups.set(device.accountId,[]);groups.get(device.accountId).push(device);}
    if(!groups.size)return state.loaded?[emptyLine('p','现在没有设备登录着。')]:[];
    return [...groups.entries()].map(([accountId,list])=>{
      const first=list[0],self=accountId===state.self.accountId;
      const group=document.createElement('section');group.className='admin-device-group';group.dataset.account=accountId;group.setAttribute('aria-label',first.phone+' 的设备');
      const head=document.createElement('div');head.className='admin-device-head';
      const who=document.createElement('p');who.className='admin-device-who';
      const phone=document.createElement('b');phone.textContent=first.phone;who.append(phone);
      if(first.note){const note=document.createElement('span');note.className='admin-device-note';note.textContent=first.note;who.append(note);}
      if(self)who.append(badge('你自己','self'));
      const count=document.createElement('span');count.className='admin-device-count';count.textContent=list.length+' 台';who.append(count);
      head.append(who);
      const confirm=state.confirm?.kind==='kick-all'&&state.confirm.id===accountId?state.confirm:null;
      head.append(confirm?confirmBox(confirm):actionButton('全部踢下线','kick-all:'+accountId,()=>beginConfirm('kick-all',accountId),{disabled:!!state.busy,danger:true,label:'把 '+first.phone+' 的设备全部踢下线'}));
      const items=document.createElement('ul');items.className='admin-device-list';
      for(const device of list)items.append(deviceRow(device));
      group.append(head,items);return group;
    });
  }
  function deviceRow(device){
    const state=adminState,current=device.id===state.self.sessionId;
    const row=document.createElement('li');row.className='admin-device'+(current?' current':'');row.dataset.id=device.id;
    const main=document.createElement('div');main.className='admin-device-main';
    const name=document.createElement('p');name.className='admin-device-name';name.textContent=device.device||'未知设备';if(current)name.append(badge('当前设备','current'));
    const meta=document.createElement('p');meta.className='admin-device-meta';meta.textContent=['首次登录 '+adminTime(device.createdAt),'最近活动 '+adminTime(device.lastSeenAt),device.ip?'IP '+device.ip:'IP 不明'].join(' · ');
    main.append(name,meta);row.append(main);
    const confirm=state.confirm?.kind==='kick'&&state.confirm.id===device.id?state.confirm:null;
    row.append(confirm?confirmBox(confirm):actionButton('踢下线','kick:'+device.id,()=>beginConfirm('kick',device.id),{disabled:!!state.busy,danger:true,label:'把这台设备踢下线：'+(device.device||'未知设备')+(current?'（当前设备）':'')}));
    return row;
  }
  function loginRow(row){
    const item=document.createElement('li');item.className='admin-log-row';item.dataset.outcome=row.outcome;
    const cell=(className,text)=>{const node=document.createElement('span');node.className=className;node.textContent=text;return node;};
    const reason=LOGIN_REASONS[row.reason]||'',detail=row.outcome==='success'?row.device:reason;
    item.append(cell('admin-log-time',adminTime(row.at,true)),cell('admin-log-phone',row.phone+(row.note?'（'+row.note+'）':'')),cell('admin-log-ip',row.ip||'IP 不明'),cell('admin-log-outcome',(LOGIN_OUTCOMES[row.outcome]||row.outcome)+(detail?' · '+detail:'')));
    return item;
  }
  // 邀请码对话框：明文只在这里，关掉就清掉。
  function showInvite(invite){
    adminState.invite={code:String(invite.code||''),phone:String(invite.phone||''),expiresAt:Number(invite.expiresAt)||0,accountId:String(invite.accountId||'')};adminState.copied='';
    $('#admin-invite-phone').textContent='手机号：'+adminState.invite.phone;
    $('#admin-invite-code').textContent=adminState.invite.code;
    $('#admin-invite-expiry').textContent=adminTime(adminState.invite.expiresAt)+' 前有效（'+adminState.limits.inviteDays+' 天），只能用一次。';
    inviteNotice('');
    if(typeof inviteDialog.showModal==='function'&&!inviteDialog.open)inviteDialog.showModal();
    $('#admin-copy-code').focus({preventScroll:true});publish();
  }
  function inviteMessage(invite){
    return ['邀请你来「月下小屋」，和祢豆子聊聊天。','登录地址：'+location.origin+'/','手机号：'+invite.phone,'邀请码：'+invite.code,'邀请码 '+adminState.limits.inviteDays+' 天内有效（'+adminTime(invite.expiresAt)+' 前），只能用一次。'].join('\n');
  }
  // 复制：先用剪贴板接口；用不了（比如不是 HTTPS 的网址）时在对话框里放一个看不见的输入框选中复制。
  async function copyText(text){
    try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);return true;}}catch{}
    try{
      const area=document.createElement('textarea');area.value=text;area.setAttribute('readonly','');area.style.cssText='position:fixed;left:-9999px;top:0;';
      (inviteDialog.open?inviteDialog:document.body).append(area);area.select();const copied=document.execCommand('copy');area.remove();return copied;
    }catch{return false;}
  }
  async function copyInvite(kind='code'){
    const invite=adminState.invite;if(!invite)return false;
    const copied=await copyText(kind==='message'?inviteMessage(invite):invite.code);
    adminState.copied=copied?kind:'';
    inviteNotice(copied?(kind==='message'?'已复制，发给对方就行。':'已复制邀请码。'):'复制没成功，请手动选中上面的邀请码复制。',copied?'ready':'error');
    publish();return copied;
  }
  $('#admin-copy-code').addEventListener('click',()=>{void copyInvite('code');});
  $('#admin-copy-message').addEventListener('click',()=>{void copyInvite('message');});
  $('#admin-invite-close').addEventListener('click',()=>inviteDialog.close());
  inviteDialog.addEventListener('close',()=>{
    const accountId=adminState.invite?.accountId;adminState.invite=null;adminState.copied='';
    for(const id of ['#admin-invite-code','#admin-invite-phone','#admin-invite-expiry'])$(id).textContent='';inviteNotice('');
    if(accountId)adminView.querySelector('[data-focus="invite:'+accountId+'"]')?.focus({preventScroll:true});publish();
  });
  // 点对话框外面变暗的地方关掉：和设置窗口一样，按下和松开都要在框外。
  const outsideInvite=event=>{if(event.target!==inviteDialog)return false;const r=inviteDialog.getBoundingClientRect();return event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom;};
  inviteDialog.addEventListener('pointerdown',event=>{invitePress=outsideInvite(event);},{passive:true});
  inviteDialog.addEventListener('click',event=>{const pressed=invitePress;invitePress=false;if(pressed&&outsideInvite(event))inviteDialog.close();});
  $('#admin-add').addEventListener('submit',event=>{
    event.preventDefault();const phone=$('#admin-add-phone'),note=$('#admin-add-note');
    void addAccount(phone.value,note.value).then(data=>{if(!data)return;phone.value='';note.value='';phone.focus({preventScroll:true});});
  });
  // 后台里的 Esc：先收起正在改的备注，再收起确认条（邀请码对话框自己会关）。
  adminView.addEventListener('keydown',event=>{if(event.key!=='Escape'||event.isComposing||inviteDialog.open)return;if(adminState.editing){event.preventDefault();cancelNoteEdit();}else if(adminState.confirm){event.preventDefault();cancelConfirm();}});
  window.NezukoApp=Object.freeze({snapshot,setSearchEnabled,setThinkingEnabled,loadSettings,saveSettings,addFiles,removeAttachment,attachmentUrl,subscribe(listener){subscribers.add(listener);listener(snapshot());return()=>subscribers.delete(listener);},setDraft(text){field.value=String(text).slice(0,12000);syncInput();window.dispatchEvent(new Event('nezuko:typing'));},send:()=>submitCurrent(),stop:stopCurrent,newConversation:resetConversation,openConversation:openHistory,loadHistory:refreshHistory,retry:retryMessage,regenerate,editMessage,beginMessageEdit,cancelMessageEdit,checkConnection,deleteConversation:sidebarAction(deleteConversation),renameConversation:sidebarAction(renameConversation),searchHistory,openImagePreview,openAttachmentPreview,openDrawingPreview,loadModelList,stepImagePreview,closeImagePreview:()=>closeImagePreview(),openSettings,setSettingsPage,requestCloseSettings,saveAndCloseSettings:leaveAndSave,closeWithoutSaving:leaveWithoutSaving,keepEditingSettings:stayInSettings,findSettings,matchSettings,setDrawingEnabled,openMemory,loadMemory,loadUsage,addMemory,updateMemory,deleteMemory,clearMemory,beginClearMemory,cancelClearMemory,confirmClearMemory,setMemoryEnabled,beginMemoryEdit,cancelMemoryEdit,saveMemoryEdit:commitMemoryEdit,showMemoryToasts,forgetRemembered,undoRemembered,editRemembered,closeMemoryToast,beginRestoreBackup,cancelRestoreBackup,restoreMemoryBackup,setPersona,greet:requestGreeting,dismissGreeting:dropGreeting,setGreetingEnabled,setChatSplitEnabled,setRecentDaysEnabled,setHerLifeEnabled,setYourWeekEnabled,setQuickRepliesEnabled,quickRepliesFor,chooseQuickReply,setChatDetailsEnabled,setGiftsEnabled,loadGift,openGift,toggleMessageActions,welcomeSuggestionsFor,chooseSuggestion,startCall,hangUp,toggleCallMute,cutIn,renderSuggestions,errorVoice,loadReminders,cancelReminder,finishTodo,setRemindersEnabled,closeReminderToast,loadOnboarding,nextOnboardingStep,saveOnboardingName,searchOnboardingCity,chooseOnboardingCity,saveOnboardingBirthday,finishOnboarding,closeOnboarding,restartOnboarding,openNotebook,closeNotebook,setNotebookPage,loadMoments,addMoment,deleteMoment,hideMoment,openMomentForm,closeMomentForm,loadDrawings,openAlbumPreview,openConversationAt,beginMomentFromMessage,saveMomentDraft,cancelMomentDraft,closeMomentToast,setMomentDraft(fields={}){if(!momentDraft||momentDraft.busy)return null;for(const name of ['title','detail'])if(typeof fields[name]==='string')momentDraft[name]=fields[name];momentDraft.error='';const box=Array.from(messages.children).find(node=>node.record?.id===momentDraft.messageId)?.momentBox;if(box){box.parts.title.value=momentDraft.title;box.parts.detail.value=momentDraft.detail;}syncMomentButtons();publish();return {...momentDraft};},rewriteDiary,deleteDiary,beginClearDiary,cancelClearDiary,confirmClearDiary,setDiaryEnabled,openFocus,closeFocus,startFocus,pauseFocus,resumeFocus,endFocus,startBreak,skipBreak,againFocus,loadFocusSummary,syncClock:loadSpecialDay,loadWeather,searchCity,chooseCity,clearCity,setWeatherEnabled,useWeatherSuggestion,setSceneEnabled,renderScene,openGoodnight,tellStory,closeGoodnight,setGoodnightEnabled,speakMessage,stopVoice:()=>voiceStop('api'),setVoiceEnabled,setVoiceAuto,previewVoice,loadVoices,clearVoiceCache,makeVoice,deleteVoice,voiceLevel,
    startListening:mode=>micStart(mode==='hold'?'hold':'toggle'),stopListening:micStop,cancelListening:()=>micCancel(),setVoiceInputEnabled,setVoiceInputSend,
    // 只给验收用：把一段录音最长多久改短（1 到 60 秒），不用真的等 60 秒。
    setMicMax(ms){micState.maxMs=Math.max(1000,Math.min(MIC_LIMITS.maxMs,Number(ms)||MIC_LIMITS.maxMs));return micState.maxMs;},whoAmI,login:submitLogin,beginLogout,cancelLogout,confirmLogout,loadAdmin,addAccount,generateInvite,copyInvite,beginNoteEdit,cancelNoteEdit,commitNoteEdit,setRole:setAdminRole,setDisabled:setAdminDisabled,beginConfirm,cancelConfirm,runConfirm});
  applyPersona(persona,{announce:true});renderMemory();renderGreetingSetting();renderChatSplitSetting();renderRecentSetting();renderLifeSetting();renderWeekSetting();renderQuickSetting();renderRemindersSetting();renderReminders();renderDiarySetting();renderNotebook();renderFocus();renderWeather();renderSceneSetting();sceneTick({weather:false});renderGoodnightSetting();renderDrawingSetting();renderGiftSetting();setSettingsPage('her');checkNight();syncInput();renderAccount();void startApp();
})();
