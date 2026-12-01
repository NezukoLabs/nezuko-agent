'use strict';
(() => {
  const {MotionEngine,personaZones,rpsRound}=window.NezukoMotion;
  const canvas=document.querySelector('#character-canvas');
  // The picture shown when WebGL is unavailable. Its picture and alt text follow the current portrait and are
  // copied from the hidden source images below, which the packager inlines; no image path is written here.
  const image=document.querySelector('#character-fallback');
  const mover=document.querySelector('#character-mover');
  const effects=document.querySelector('#interaction-effects');
  const note=document.querySelector('#follow-note');
  const WIDTH=1024,HEIGHT=1536;
  // Two portraits of the same pose: before she became a demon (hair in a bun, ribbon on it, two short locks
  // beside the face) and after (long loose hair, the bamboo muzzle). Their faces, eyes and bodies line up to the
  // pixel, so the eyes, cheeks, head and sleeves share one set of coordinates; the ribbon and the hair do not.
  // ribbon: the ribbon sway's area (centre x,y and radii) and the point it turns around; hairLeft/hairRight: the
  // two hair sway areas; wave: [frequency, left phase, right phase] of the sway along the hair (the long demon hair
  // waves; the short locks move as one, so their sine stays at 1); mask(): where the sway may move the picture.
  const portraits={
    human:{open:document.querySelector('#character-human'),closed:document.querySelector('#character-human-closed'),alt:'身着粉色和服、盘着发髻的祢豆子',
      ribbon:[722,112,80,100],pivot:[667,92],hairLeft:[380,470,130,200],hairRight:[665,450,130,200],wave:[0,Math.PI/2,Math.PI/2],mask:()=>lockMask()},
    demon:{open:document.querySelector('#character-demon'),closed:document.querySelector('#character-closed'),alt:'身着粉色和服、戴着竹筒的祢豆子',
      ribbon:[705,143,99,121],pivot:[653,175],hairLeft:[200,760,270,560],hairRight:[855,745,270,560],wave:[.008,1,0],mask:()=>armMask()}
  };
  // app.js tells this file which portrait to show (nezuko:persona) as soon as it starts, and again once it has
  // read the settings. Until then use the one this browser showed last time, so a page load does not flash the
  // other portrait first.
  let persona='human';try{if(localStorage.getItem('nezuko-persona')==='demon')persona='demon';}catch{}
  const engine=new MotionEngine(performance.now(),!matchMedia('(prefers-reduced-motion: reduce)').matches,persona);
  let renderer=null,frameId=0,lastTime=0,lastUIUpdate=0,noticeUntil=0;
  // While she reads her words aloud: app.js's function telling how loud she is now (see nezuko:voice below), else null.
  let voiceLevel=null;
  let currentClient=null,activeTouch=null,dragDistance=0,downPoint=null,pressedPage=false;
  let contextFailed=false,active=true;
  let listenersAttached=false,rendererAttempted=false,switchToken=0;
  let rendererInitializations=0,frameCount=0;
  const interactionListeners=[];
  const liveEffects=new Set();
  const effectCleanups=new Map();
  // The shell owns the selected view. Only presentation work is suspended here;
  // no chat request, shared message state, or model cancellation lives in this file.
  const runnable=()=>active&&!document.hidden;
  const listen=(target,type,handler,options)=>interactionListeners.push({target,type,handler,options});
  const labels={crown:['摸摸头','头顶'],cheekLeft:['轻戳左脸颊','脸颊'],cheekRight:['轻戳右脸颊','脸颊'],nose:['轻碰鼻尖','鼻尖'],ribbon:['轻碰蝴蝶结','蝴蝶结'],hairLeft:['拂过左侧头发','发梢'],hairRight:['拂过右侧头发','发梢']};
  const humanLabels={hairLeft:'碎发',hairRight:'碎发'};
  const hotspots=Object.keys(personaZones[persona]).map(name=>{
    const button=document.createElement('button');button.className='character-hotspot';button.dataset.zone=name;
    button.type='button';button.setAttribute('aria-label',labels[name][0]);button.title=labels[name][0];
    const label=document.createElement('span');button.append(label);button.label=label;
    document.querySelector('#character-hotspots').append(button);return button;
  });
  // The touch buttons sit over the current portrait's zones.
  function placeHotspots(){
    for(const button of hotspots){
      const name=button.dataset.zone,zone=engine.zones[name];
      button.style.left=`${(zone.x-zone.rx)/WIDTH*100}%`;button.style.top=`${(zone.y-zone.ry)/HEIGHT*100}%`;
      button.style.width=`${zone.rx*2/WIDTH*100}%`;button.style.height=`${zone.ry*2/HEIGHT*100}%`;
      button.label.textContent=persona==='human'&&humanLabels[name]||labels[name][1];
    }
  }

  // CSS only translates/scales the portrait. Turning happens in its shader, so
  // getBoundingClientRect stays a valid coordinate map at every breakpoint.
  function bounds(){return canvas.getBoundingClientRect();}
  function toSource(clientX,clientY){const r=bounds();return {x:(clientX-r.left)/r.width*WIDTH,y:(clientY-r.top)/r.height*HEIGHT,scale:r.width/WIDTH};}
  function toClient(x,y){const r=bounds();return {x:r.left+x/WIDTH*r.width,y:r.top+y/HEIGHT*r.height};}
  // She lies under the page, and a click lands on her wherever it is not on the page. The page is its controls and
  // panels (PAGE) and, inside a chat message (MESSAGE), only what the message shows: its words (onWords) and its
  // CONTENT, the pictures, code, tables, folding panels and the edit box. A message row is as wide as the chat, so its
  // empty space (beside short lines, around the bubble) often lies over her face; there a click reaches her.
  const PAGE='button,a,input,textarea,select,form,.rail,.welcome,.composer-area,dialog,.rps-panel,.focus-panel,.goodnight',MESSAGE='.message,.typing';
  const CONTENT='img,video,pre,code,table,summary,.markdown-code-block,.markdown-table-scroll,.message-edit';
  // Where a pointer event is, from its composed path: 'page', or a message (its outermost element) where only the words
  // are the page, or null on her.
  function pointerPlace(path){
    let message=null,content=false;
    for(const node of path){
      if(!(node instanceof Element)||node.classList.contains('character-hotspot'))continue;
      if(node.matches(PAGE))return 'page';
      if(node.matches(MESSAGE))message=node;
      else if(!message&&node.matches(CONTENT))content=true;
    }
    return message&&content?'page':message;
  }
  // Whether (x,y) is on words: the caret the browser finds there, and the boxes of the characters on either side of it,
  // grown up and down to the height of their line (a click between two lines of a paragraph is on it). null when the
  // browser cannot tell (no caret lookup, or an event without a place): then a whole message stays the page, as it was.
  function onWords(x,y){
    if(!Number.isFinite(x)||!Number.isFinite(y))return null;
    const caret=document.caretPositionFromPoint?document.caretPositionFromPoint(x,y):document.caretRangeFromPoint?document.caretRangeFromPoint(x,y):undefined;
    if(caret===undefined||!document.createRange)return null;
    const node=caret?.offsetNode??caret?.startContainer,at=caret?.offset??caret?.startOffset;
    if(node?.nodeType!==3||!node.parentElement)return false;
    // A character outside the Basic Multilingual Plane (an emoji) is two code units: keep it whole.
    const second=index=>(node.data.charCodeAt(index)&0xFC00)===0xDC00;
    let start=Math.max(0,at-1),end=Math.min(node.length,at+1);
    if(start>0&&second(start))start--;
    if(end<node.length&&second(end))end++;
    const range=document.createRange();range.setStart(node,start);range.setEnd(node,end);
    const lineHeight=parseFloat(window.getComputedStyle?.(node.parentElement)?.lineHeight);
    for(const box of range.getClientRects()){
      const grow=lineHeight>box.height?(lineHeight-box.height)/2:0;
      if(box.width&&box.height&&x>=box.left-1&&x<=box.right+1&&y>=box.top-grow&&y<=box.bottom+grow)return true;
    }
    return false;
  }
  // Each answer makes the browser lay out the page, so a move asks at most every 120 ms and keeps the last answer in
  // between; a press and a click always ask. Not knowing counts as words.
  let lastWords={at:-Infinity,on:true};
  function wordsAt(x,y,fresh){
    const now=performance.now();
    if(fresh||now-lastWords.at>=120)lastWords={at:now,on:onWords(x,y)!==false};
    return lastWords.on;
  }
  // Words of this message are selected: the click ends a selection, or picked a word with a double click.
  function selecting(message){const selection=window.getSelection?.();return Boolean(selection&&!selection.isCollapsed&&selection.containsNode?.(message,true));}
  function dialogOpen(){return document.querySelector('#interaction-guide').open;}
  function pointerMove(event){
    const now=performance.now(),p=toSource(event.clientX,event.clientY);
    if(!Number.isFinite(p.x))return;
    currentClient={x:event.clientX,y:event.clientY};
    if(downPoint)dragDistance=Math.max(dragDistance,Math.hypot(event.clientX-downPoint.x,event.clientY-downPoint.y));
    // While a button is held on a message (selecting words, or dragging to scroll), all of it is the page.
    const place=pointerPlace(event.composedPath());
    const page=place==='page'||Boolean(place)&&(Boolean(downPoint)||wordsAt(event.clientX,event.clientY,false));
    engine.move(p.x,p.y,now,page||dialogOpen(),p.scale);
  }
  listen(window,'pointermove',pointerMove,{passive:true});
  listen(window,'pointerdown',event=>{
    // Pressed on the page or on a message's words: if the click that follows lands on a message, it is not for her,
    // even when let go beside the words.
    const place=pointerPlace(event.composedPath());
    pressedPage=place==='page'||Boolean(place)&&wordsAt(event.clientX,event.clientY,true);
    downPoint={x:event.clientX,y:event.clientY};dragDistance=0;engine.activity(performance.now());
    if(event.pointerType==='touch')activeTouch=event.pointerId;
    pointerMove(event);
  },{passive:true});
  listen(window,'pointerup',event=>{
    if(event.pointerId===activeTouch){activeTouch=null;engine.leave(performance.now());currentClient=null;}
    downPoint=null;
  },{passive:true});
  listen(window,'pointercancel',()=>{downPoint=null;activeTouch=null;currentClient=null;engine.leave(performance.now());},{passive:true});
  listen(document.documentElement,'pointerleave',()=>{currentClient=null;engine.leave(performance.now());});
  listen(window,'blur',()=>{currentClient=null;engine.leave(performance.now());});
  listen(window,'click',event=>{
    if(dialogOpen()||(event.detail>0&&dragDistance>12))return;
    // On a message she gets only a pointer's click on its empty space: not one from a key, not one pressed on the page
    // or on words, not one that ends a selection of words, and not one on words.
    const place=pointerPlace(event.composedPath());
    // A pointer's click on a message's words (not one ending a selection) is the page's: app.js shows that message's actions
    // there on a touch screen (nezuko:message-words). Its empty space stays hers.
    if(place==='page')return;
    if(place){
      if(event.detail===0||selecting(place))return;
      if(pressedPage||wordsAt(event.clientX,event.clientY,true)){window.dispatchEvent(new CustomEvent('nezuko:message-words',{detail:{message:place}}));return;}
    }
    const hotspot=event.composedPath().find(node=>node instanceof Element&&node.classList.contains('character-hotspot'));
    const zone=hotspot?.dataset.zone;
    let p;
    if(zone&&event.detail===0)p=engine.zones[zone];
    else p=toSource(event.clientX,event.clientY);
    engine.click(p.x,p.y,performance.now(),zone||null);
  });
  listen(window,'nezuko:motion',event=>{
    engine.setEnabled(Boolean(event.detail.enabled),performance.now());
    clearEffects();showInvite(false);
    noticeUntil=0;
    mover.style.transform='translate3d(0,0,0) scale(1)';
  });
  listen(window,'nezuko:typing',()=>{
    const r=document.querySelector('#prompt').getBoundingClientRect();
    const p=toSource(r.left+r.width*.5,r.top+r.height*.5);
    engine.typing(p.x,p.y,performance.now());
  });
  listen(window,'nezuko:send',()=>engine.submit(performance.now()));
  listen(window,'nezuko:reply',()=>engine.reply(performance.now()));
  listen(window,'nezuko:reset',()=>engine.reset(performance.now()));
  // The opening greeting of a new conversation appeared: the same little nod as when you come back to the page.
  listen(window,'nezuko:greet',()=>engine.act('greet',performance.now()));
  // The page pats her head (the quick reply "摸摸头"), like a click on her crown.
  listen(window,'nezuko:pat',()=>engine.pat(performance.now()));
  // A key or the wheel is you doing something too: she does not do her idle little things while you read or type (see AMBIENT_IDLE).
  listen(window,'keydown',()=>engine.activity(performance.now()));
  listen(window,'wheel',()=>engine.activity(performance.now()),{passive:true});
  // A little action from her own words (app.js reads them with NezukoMotion.cuesFrom); the engine plays them in turn.
  listen(window,'nezuko:cue',event=>engine.cue(event.detail?.cue,performance.now()));
  // A special day (app.js, once a day): her line under the portrait for a while and a flurry of petals.
  // canvas.dataset.special keeps the line she said, for the acceptance checks.
  listen(window,'nezuko:special',event=>{const text=String(event.detail?.text||'').slice(0,60);if(!text)return;canvas.dataset.special=text;engine.celebrate(text);});

  const guide=document.querySelector('#interaction-guide');
  const help=document.querySelector('#interaction-help');
  listen(help,'click',()=>{if(!guide.open)guide.showModal();});
  listen(document.querySelector('#close-guide'),'click',()=>guide.close());
  listen(guide,'click',event=>{if(event.target===guide){const r=guide.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)guide.close();}});
  listen(guide,'close',()=>help.focus({preventScroll:true}));
  listen(document.querySelector('#show-hotspots'),'change',event=>document.body.classList.toggle('show-hotspots',event.target.checked));

  // ---- Rock, paper, scissors ----
  // The little ✊ button beside her opens a small panel with three hands. Each round is decided at once in this page
  // (rpsRound: about seven rounds in ten are hers); nothing goes to the local service, the model or the chat. Her hand and
  // her words show in the panel, her hand and the result under the portrait in her way of talking, and she nods as she
  // throws, then smiles, starts or tilts her head. The score is kept in this browser (localStorage).
  const rpsToggle=document.querySelector('#rps-toggle'),rpsPanel=document.querySelector('#rps-panel');
  const rpsResult=document.querySelector('#rps-result'),rpsWords=document.querySelector('#rps-words'),rpsScore=document.querySelector('#rps-score');
  const RPS_KEY='nezuko-rps',HANDS={rock:'石头',scissors:'剪刀',paper:'布'},VERDICTS={her:'她赢了',you:'你赢了',draw:'平手'};
  const rpsLines={
    human:{her:['嘿嘿，我可是从来没输过哦','又是我赢啦，要再来一局吗？','和弟弟妹妹猜拳的时候，我也总是赢的哦'],you:['诶？！我居然输了……','怎么会……再来一次！'],draw:['一样的！再来一次嘛'],
      note:{her:hand=>`我出${hand}，我赢啦`,you:hand=>`我出${hand}……你赢了`,draw:hand=>`我也出${hand}，平手`}},
    demon:{her:['嗯嗯！（得意地挺起胸）','（叉腰）嗯嗯！'],you:['唔！？（呆住）','（瞪大眼睛）唔…'],draw:['嗯？（歪头）'],
      note:{her:hand=>`（${hand}）嗯嗯！赢！`,you:hand=>`（${hand}）唔…输了`,draw:hand=>`（${hand}）嗯？一样`}}
  };
  const rpsScoreState={you:0,her:0,draw:0};
  try{const saved=JSON.parse(localStorage.getItem(RPS_KEY)||'{}');for(const key of Object.keys(rpsScoreState))if(Number.isSafeInteger(saved?.[key])&&saved[key]>=0)rpsScoreState[key]=saved[key];}catch{}
  function renderRpsScore(){rpsScore.textContent=`你 ${rpsScoreState.you} 胜，她 ${rpsScoreState.her} 胜`+(rpsScoreState.draw?`，平手 ${rpsScoreState.draw} 次`:'');}
  function showRps(open){rpsPanel.hidden=!open;rpsToggle.setAttribute('aria-expanded',String(open));if(open)renderRpsScore();}
  function playRps(hand){
    const round=rpsRound(hand);if(!round)return null;
    rpsScoreState[round.result]++;try{localStorage.setItem(RPS_KEY,JSON.stringify(rpsScoreState));}catch{}
    const lines=rpsLines[persona],words=lines[round.result],hers=HANDS[round.hers];
    rpsResult.textContent=`你出${HANDS[round.yours]}，她出${hers}——${VERDICTS[round.result]}。`;
    rpsWords.textContent=words[Math.min(words.length-1,Math.floor(Math.random()*words.length))];renderRpsScore();
    engine.notice(lines.note[round.result](hers),2600);engine.rps(round.result,performance.now());
    return round;
  }
  listen(rpsToggle,'click',()=>showRps(rpsPanel.hidden));
  // The same panel from the interaction guide: while chatting the conversation lies over her and her button.
  listen(document.querySelector('#rps-from-guide'),'click',()=>{guide.close();showRps(true);});
  listen(document.querySelector('#rps-close'),'click',()=>{showRps(false);rpsToggle.focus({preventScroll:true});});
  for(const hand of Object.keys(HANDS))listen(document.querySelector('#rps-'+hand),'click',()=>playRps(hand));
  // It folds away with Esc, and with a press anywhere outside the panel and its button.
  listen(window,'keydown',event=>{if(event.key==='Escape'&&!rpsPanel.hidden){showRps(false);rpsToggle.focus({preventScroll:true});}});
  listen(window,'pointerdown',event=>{if(!rpsPanel.hidden){const path=event.composedPath?.()||[];if(!path.includes(rpsPanel)&&!path.includes(rpsToggle))showRps(false);}},{passive:true});
  renderRpsScore();showRps(false);

  function clearEffects(){
    for(const cleanup of effectCleanups.values())cleanup();
    effectCleanups.clear();liveEffects.clear();
  }
  // Her flick on your forehead: a "咚" in the middle of the screen and a little shake of the page (the portrait and the chat),
  // unless the system asks for less motion. Both go with the effects: by themselves, or at once when she is suspended.
  function flickEffect(){
    const bang=document.createElement('span');bang.className='flick-bang';bang.textContent='咚';
    effects.append(bang);liveEffects.add(bang);
    const shake=!matchMedia('(prefers-reduced-motion: reduce)').matches;
    if(shake)document.body.classList.toggle('flick-shake',true);
    const cleanup=()=>{
      clearTimeout(timer);bang.removeEventListener('animationend',cleanup);bang.remove();
      if(shake)document.body.classList.toggle('flick-shake',false);
      liveEffects.delete(bang);effectCleanups.delete(bang);
    };
    bang.addEventListener('animationend',cleanup,{once:true});
    const timer=setTimeout(cleanup,1000);effectCleanups.set(bang,cleanup);
  }

  function particle(kind,x,y,index=0){
    if(liveEffects.size>=28)return;
    const element=document.createElement('span');
    const p=toClient(x,y);
    element.className=kind==='flower'?'touch-flower':'touch-petal';
    element.textContent=kind==='flower'?'✿':index%2?'✧':'✿';
    element.style.left=`${p.x}px`;element.style.top=`${p.y}px`;
    element.style.setProperty('--dx',`${Math.cos(index*1.7)*45}px`);
    element.style.setProperty('--dy',`${-25-Math.sin(index*.7)*25}px`);
    element.style.setProperty('--turn',`${index%2?50:-50}deg`);
    effects.append(element);liveEffects.add(element);
    const cleanup=()=>{
      clearTimeout(timer);element.removeEventListener('animationend',cleanup);
      element.remove();liveEffects.delete(element);effectCleanups.delete(element);
    };
    element.addEventListener('animationend',cleanup,{once:true});
    // A CSS animation may be disabled by an OS preference; also bound its lifetime.
    const timer=setTimeout(cleanup,1800);effectCleanups.set(element,cleanup);
  }
  function processEvents(now){
    for(const event of engine.drainEvents()){
      if(event.type==='notice'){note.textContent=event.text;noticeUntil=now+(event.ms||1600);}
      else if(event.type==='flower')particle('flower',event.x,event.y);
      else if(event.type==='flick')flickEffect();
      else if(event.type==='petals'){const count=event.count||6;for(let n=0;n<count;n++)particle('petal',event.x+(n-(count-1)/2)*(count>6?11:17),event.y+15,n);}
    }
  }
  // The status line under the portrait: whole sentences for the human Nezuko, little sounds for the demon one.
  // focus: while she keeps you company the line stays the same, so that it does not draw your eye. night: saying good night;
  // sleep: asleep after it, the same few words for both.
  const modeNames={
    human:{idle:'我在这里，等你回来',follow:'摸摸头，或轻点脸颊',curious:'嗯？你在看我吗',attention:'和你安静地对视一会儿',search:'你去哪里啦？',point:'看见啦，就在那里',typing:'慢慢写，我在认真看',reply:'写好了，抬头看看我吧',greet:'你回来啦，欢迎',surprise:'哇，好快！',cheek:'被你戳到啦',nose:'诶？鼻尖有点痒',pet:'嗯嗯…再摸摸头吧',invite:'在等你摸摸头',happy:'嘿嘿，好开心',flick:'（弹）哼！',focus:'安静地陪着你',night:'夜深了，我陪着你',sleep:'晚安……',think:'嗯……让我想想',slow:'中转站有点慢，我还在想',speak:'我在说给你听呢',listen:'我在听，你慢慢说',paused:'人物互动已暂停'},
    demon:{idle:'嗯…',follow:'嗯？',curious:'嗯？（歪头）',attention:'……嗯。',search:'嗯？嗯？',point:'嗯！',typing:'嗯…（盯）',reply:'嗯嗯！',greet:'嗯嗯！',surprise:'唔！',cheek:'唔…',nose:'嗯？！',pet:'嗯嗯～',invite:'嗯…（等摸头）',happy:'嗯嗯～',flick:'（弹）嗯！',focus:'……（陪着）',night:'嗯…（揉眼睛）',sleep:'晚安……',think:'嗯…（歪头想）',slow:'嗯…中转站…慢。还在想…',speak:'嗯嗯！（说给你听）',listen:'嗯…（竖起耳朵听）',paused:'人物互动已暂停'}
  };
  // While she asks you to pat her head, the head's touch zone glows.
  const crownHotspot=hotspots.find(button=>button.dataset.zone==='crown');
  function showInvite(on){if(crownHotspot.classList.contains('inviting')!==on)crownHotspot.classList.toggle('inviting',on);}

  // The human portrait has no long hair: only the two short locks beside the face may sway. Their outlines are
  // traced in portrait pixels. Inside a lock and within 6px of it the picture is free, fading to still 14px out,
  // so a lock can move into the empty space around it; from the root (against the ear and the cheek) down to the
  // tip the freedom grows, so only the hanging part swings. The face, ears, collar and sleeves never move.
  const LOCKS=[
    {root:400,tip:525,outline:[[333,350],[335,380],[337,400],[338,420],[340,440],[340,460],[344,480],[348,490],[357,500],[383,510],[390,520],[398,534],[403,534],[401,510],[395,500],[390,490],[386,480],[379,460],[375,440],[372,420],[369,400],[367,380],[367,350]]},
    {root:385,tip:495,outline:[[655,330],[658,360],[661,380],[664,400],[667,420],[666,440],[662,460],[654,480],[647,490],[644,500],[672,504],[680,490],[686,480],[690,470],[694,460],[697,445],[692,420],[689,400],[688,380],[687,360],[687,330]]}
  ];
  let lockMaskCache=null;
  // Same meaning as armMask(): 255 holds the picture still, 0 lets the sway move it. 4px texels, because the
  // locks are only about 40px wide; only the texels around the two locks need a distance.
  function lockMask(){
    if(lockMaskCache)return lockMaskCache;
    const width=256,height=384,data=new Uint8Array(width*height).fill(255);
    for(const lock of LOCKS){
      let x0=1e9,x1=-1e9,y0=1e9,y1=-1e9;
      for(const [x,y] of lock.outline){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
      const c0=Math.max(0,Math.floor((x0-18)*width/WIDTH)),c1=Math.min(width-1,Math.ceil((x1+18)*width/WIDTH)),r0=Math.max(0,Math.floor((y0-18)*height/HEIGHT)),r1=Math.min(height-1,Math.ceil((y1+18)*height/HEIGHT));
      for(let row=r0;row<=r1;row++)for(let col=c0;col<=c1;col++){
        const x=(col+.5)*WIDTH/width,y=(row+.5)*HEIGHT/height,free=(1-ease(6,14,signedDistance(lock.outline,x,y)))*ease(lock.root,lock.tip,y);
        const value=Math.round((1-free)*255),at=row*width+col;if(value<data[at])data[at]=value;
      }
    }
    return lockMaskCache={width,height,data};
  }

  // The portrait is one flat layer, so the hair sway needs to know where the arms are.
  // Outlines are traced in portrait pixels: ARM_OUTLINE runs around both haori sleeves and
  // the body between them; the two curls lying on the arms are cut back out so they still sway.
  const ARM_OUTLINE=[[0,1536],[10,1460],[25,1390],[40,1325],[65,1250],[100,1175],[125,1125],[145,1060],[163,1000],[185,910],[200,800],[212,720],[225,640],[245,600],[330,585],[512,580],[700,585],[785,600],[810,640],[827,700],[840,790],[855,860],[868,950],[880,1050],[895,1120],[905,1180],[930,1250],[960,1320],[990,1400],[1010,1480],[1024,1536]];
  const ARM_CURLS=[
    [[205,880],[215,800],[245,735],[300,715],[350,730],[385,790],[398,880],[396,960],[380,1000],[330,1005],[270,990],[225,960]],
    [[672,900],[690,820],[730,760],[790,745],[830,790],[848,870],[852,950],[845,1010],[815,1025],[760,1012],[720,1030],[690,1055],[668,1040]]
  ];
  let armMaskCache=null;
  // The per-edge loop avoids global lookups such as Math, which are slow under node:vm (the lifecycle tests).
  const ease=(a,b,x)=>{const t=(x-a)/(b-a),c=t<0?0:t>1?1:t;return c*c*(3-2*c);};
  function signedDistance(outline,x,y){
    let nearest=1e12,inside=false;
    for(let i=0,j=outline.length-1;i<outline.length;j=i++){
      const a=outline[j],b=outline[i],ex=b[0]-a[0],ey=b[1]-a[1],wx=x-a[0],wy=y-a[1];
      const s=(wx*ex+wy*ey)/(ex*ex+ey*ey),t=s<0?0:s>1?1:s,dx=wx-ex*t,dy=wy-ey*t;
      if(dx*dx+dy*dy<nearest)nearest=dx*dx+dy*dy;
      if((a[1]>y)!==(b[1]>y)&&wx<wy*ex/ey)inside=!inside;
    }
    return (inside?-1:1)*Math.sqrt(nearest);
  }
  // 255 where the hair sway must not move the picture (arms, sleeves, body), 0 on free hair.
  // The arm edge grows 5px to keep its outline still, then fades over 64px of hair: that is
  // wide enough that a full ±28px sway never samples the sleeve or folds the hair beside it.
  function armMask(){
    if(armMaskCache)return armMaskCache;
    const width=128,height=192,data=new Uint8Array(width*height);
    for(let row=0;row<height;row++)for(let col=0;col<width;col++){
      const x=(col+.5)*WIDTH/width,y=(row+.5)*HEIGHT/height;
      let arm=1-ease(5,69,signedDistance(ARM_OUTLINE,x,y));
      for(const curl of ARM_CURLS)arm*=1-ease(0,48,-signedDistance(curl,x,y));
      data[row*width+col]=Math.round(arm*255);
    }
    return armMaskCache={width,height,data};
  }

  function makeRenderer(){
    const gl=canvas.getContext('webgl',{alpha:true,premultipliedAlpha:false,antialias:false});
    if(!gl)throw new Error('WebGL unavailable');
    const vertex=`attribute vec2 a_position; varying vec2 v_uv;void main(){v_uv=a_position*.5+.5;gl_Position=vec4(a_position,0.,1.);}`;
    const fragment=`precision highp float;
      varying vec2 v_uv;
      uniform sampler2D u_image;uniform sampler2D u_closed;uniform sampler2D u_still;
      uniform vec2 u_head;uniform float u_tilt;uniform vec4 u_gaze;
      uniform vec2 u_hair;uniform vec2 u_sleeves;uniform float u_ribbon;
      uniform float u_close;uniform float u_wide;uniform float u_blush;uniform float u_poke;uniform float u_pokeSide;
      uniform vec4 u_closedEyes;
      uniform vec4 u_ribbonArea;uniform vec2 u_ribbonPivot;uniform vec4 u_hairLeft;uniform vec4 u_hairRight;uniform vec3 u_hairWave;
      const vec2 size=vec2(1024.,1536.);
      float region(vec2 p,vec2 c,vec2 r){return 1.-smoothstep(.38,1.,length((p-c)/r));}
      mat2 rotation(float a){float s=sin(a),c=cos(a);return mat2(c,s,-s,c);}
      vec2 eyeWarp(vec2 p,vec2 c,vec2 gaze){
        float m=region(p,c,vec2(53.,40.));
        vec2 d=p-c;
        return c+d/(1.+u_wide*m)-gaze*m*(1.-u_close);
      }
      vec4 sampleImage(sampler2D tex,vec2 p){return texture2D(tex,vec2(p.x/size.x,1.-p.y/size.y));}
      void main(){
        vec2 p=vec2(v_uv.x,1.-v_uv.y)*size;
        float headMask=(1.-smoothstep(440.,690.,p.y))*(1.-smoothstep(350.,535.,abs(p.x-512.)));
        p=vec2(512.,495.)+rotation(-u_tilt*headMask)*(p-vec2(512.,495.))-u_head*headMask;
        float ribbonMask=region(p,u_ribbonArea.xy,u_ribbonArea.zw);
        p=u_ribbonPivot+rotation(-u_ribbon*ribbonMask)*(p-u_ribbonPivot);
        float hair=1.-sampleImage(u_still,p).r;
        p.x-=u_hair.x*hair*region(p,u_hairLeft.xy,u_hairLeft.zw)*sin(p.y*u_hairWave.x+u_hairWave.y);
        p.x-=u_hair.y*hair*region(p,u_hairRight.xy,u_hairRight.zw)*sin(p.y*u_hairWave.x+u_hairWave.z);
        p.x-=u_sleeves.x*region(p,vec2(230.,1160.),vec2(260.,380.));
        p.x-=u_sleeves.y*region(p,vec2(819.,1130.),vec2(260.,380.));
        vec2 cheek=u_pokeSide<0.?vec2(388.,401.):vec2(635.,379.);
        p.x-=u_poke*5.*region(p,cheek,vec2(60.,55.));
        p.y-=abs(u_poke)*2.*region(p,cheek,vec2(60.,55.));
        vec2 facePoint=p;
        vec2 leftEye=vec2(435.,351.),rightEye=vec2(589.,330.);
        p=eyeWarp(p,leftEye,u_gaze.xy);p=eyeWarp(p,rightEye,u_gaze.zw);
        vec4 color=sampleImage(u_image,p);
        float leftMask=1.-smoothstep(.82,1.,length((facePoint-leftEye)/vec2(84.,75.)));
        float rightMask=1.-smoothstep(.82,1.,length((facePoint-rightEye)/vec2(84.,75.)));
        vec2 closedPoint=facePoint;
        closedPoint+=(u_closedEyes.xy-leftEye)*leftMask+(u_closedEyes.zw-rightEye)*rightMask;
        vec4 shut=sampleImage(u_closed,closedPoint);
        shut.a=color.a;
        color=mix(color,shut,clamp((leftMask+rightMask)*u_close,0.,1.));
        float cheeks=exp(-dot((facePoint-vec2(397.,395.))/vec2(40.,24.),(facePoint-vec2(397.,395.))/vec2(40.,24.)))
                    +exp(-dot((facePoint-vec2(629.,374.))/vec2(40.,24.),(facePoint-vec2(629.,374.))/vec2(40.,24.)));
        color.rgb=mix(color.rgb,vec3(.98,.35,.48),cheeks*u_blush*.3*color.a);
        gl_FragColor=color;
      }`;
    function compile(type,text){const shader=gl.createShader(type);gl.shaderSource(shader,text);gl.compileShader(shader);if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(shader));return shader;}
    const program=gl.createProgram();gl.attachShader(program,compile(gl.VERTEX_SHADER,vertex));gl.attachShader(program,compile(gl.FRAGMENT_SHADER,fragment));gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(program));gl.useProgram(program);
    const buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);
    const position=gl.getAttribLocation(program,'a_position');gl.enableVertexAttribArray(position);gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);
    // Units 0-2 hold the open-eye picture, the closed-eye picture and the still mask. Switching the portrait
    // uploads the other portrait's three into the same textures and sets its ribbon and hair shapes.
    const units=[gl.createTexture(),gl.createTexture(),gl.createTexture()];
    function texture(img,index,name){gl.activeTexture(gl.TEXTURE0+index);gl.bindTexture(gl.TEXTURE_2D,units[index]);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);if(img.data)gl.texImage2D(gl.TEXTURE_2D,0,gl.LUMINANCE,img.width,img.height,0,gl.LUMINANCE,gl.UNSIGNED_BYTE,img.data);else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,img);gl.uniform1i(gl.getUniformLocation(program,name),index);}
    const shape=Object.fromEntries(['ribbonArea','ribbonPivot','hairLeft','hairRight','hairWave'].map(name=>[name,gl.getUniformLocation(program,'u_'+name)]));
    function use(portrait){
      texture(portrait.open,0,'u_image');texture(portrait.closed,1,'u_closed');texture(portrait.mask(),2,'u_still');
      gl.uniform4f(shape.ribbonArea,...portrait.ribbon);gl.uniform2f(shape.ribbonPivot,...portrait.pivot);
      gl.uniform4f(shape.hairLeft,...portrait.hairLeft);gl.uniform4f(shape.hairRight,...portrait.hairRight);gl.uniform3f(shape.hairWave,...portrait.wave);
    }
    use(portraits[persona]);
    canvas.width=WIDTH;canvas.height=HEIGHT;gl.viewport(0,0,WIDTH,HEIGHT);
    // The expression texture preserves the base pose; these are its eye centers (the same in both portraits).
    gl.uniform4f(gl.getUniformLocation(program,'u_closedEyes'),435,351,589,330);
    const locations=Object.fromEntries(['head','tilt','gaze','hair','sleeves','ribbon','close','wide','blush','poke','pokeSide'].map(name=>[name,gl.getUniformLocation(program,'u_'+name)]));
    canvas.dataset.renderer='webgl';canvas.style.opacity='1';image.style.opacity='0';
    return {use,draw(pose){
      gl.uniform2f(locations.head,pose.headX,pose.headY);gl.uniform1f(locations.tilt,pose.tilt);
      gl.uniform4f(locations.gaze,pose.gazeLX,pose.gazeLY,pose.gazeRX,pose.gazeRY);
      gl.uniform2f(locations.hair,pose.hairL,pose.hairR);gl.uniform2f(locations.sleeves,pose.sleeveL,pose.sleeveR);
      gl.uniform1f(locations.ribbon,pose.ribbon);gl.uniform1f(locations.close,pose.closed);gl.uniform1f(locations.wide,pose.wide);gl.uniform1f(locations.blush,pose.blush);gl.uniform1f(locations.poke,pose.poke);gl.uniform1f(locations.pokeSide,pose.pokeSide);
      gl.drawArrays(gl.TRIANGLES,0,6);
    }};
  }
  function frame(now){
    frameId=0;
    if(!runnable())return;
    frameCount++;
    const dt=lastTime?Math.min(50,now-lastTime):16;lastTime=now;
    if(currentClient&&engine.pointer.active){const p=toSource(currentClient.x,currentClient.y);engine.pointer.x=p.x;engine.pointer.y=p.y;}
    if(voiceLevel){let level=0;try{level=voiceLevel();}catch{}engine.voice(level);}
    const pose=engine.step(now,dt);
    mover.style.transform=`translate3d(${pose.bodyX.toFixed(2)}px,${pose.bodyY.toFixed(2)}px,0) scale(${pose.scale.toFixed(4)})`;
    if(renderer)renderer.draw(pose);
    processEvents(now);
    showInvite(now<engine.inviteUntil);
    if(now-lastUIUpdate>90){
      canvas.dataset.state=pose.mode;canvas.dataset.gaze=`${pose.gazeLX.toFixed(2)},${pose.gazeLY.toFixed(2)}`;
      // cue: how many cues she has played and the latest one ("3:tilt"), for the acceptance checks.
      canvas.dataset.cue=engine.cueCount?`${engine.cueCount}:${engine.cueName}`:'';
      canvas.dataset.pose=JSON.stringify({head:+pose.headX.toFixed(2),headY:+pose.headY.toFixed(2),tilt:+pose.tilt.toFixed(3),closed:+pose.closed.toFixed(2),blush:+pose.blush.toFixed(2),wide:+pose.wide.toFixed(3),scale:+pose.scale.toFixed(4),ribbon:+pose.ribbon.toFixed(3),hair:+Math.max(Math.abs(pose.hairL),Math.abs(pose.hairR)).toFixed(2),sleeve:+Math.max(Math.abs(pose.sleeveL),Math.abs(pose.sleeveR)).toFixed(2)});
      if(now>noticeUntil)note.textContent=contextFailed?'当前浏览器仅显示人物跟随':modeNames[persona][pose.mode];
      lastUIUpdate=now;
    }
    scheduleFrame();
  }
  function scheduleFrame(){if(runnable()&&!frameId)frameId=requestAnimationFrame(frame);}
  function useFallback(){
    contextFailed=true;canvas.style.opacity='0';image.style.opacity='1';canvas.dataset.renderer='fallback';
  }
  const loaded=img=>img.complete&&img.naturalWidth?Promise.resolve():new Promise((resolve,reject)=>{
    const cleanup=()=>{img.removeEventListener('load',onLoad);img.removeEventListener('error',onError);};
    const onLoad=()=>{cleanup();resolve();},onError=()=>{cleanup();reject(new Error('Character image unavailable'));};
    img.addEventListener('load',onLoad,{once:true});img.addEventListener('error',onError,{once:true});
  });
  // Both pictures of a portrait loaded: true, or false when one of them cannot load. Asked once per portrait.
  const ready=new Map();
  function portraitReady(name){
    if(!ready.has(name))ready.set(name,Promise.all([loaded(portraits[name].open),loaded(portraits[name].closed)]).then(()=>true,()=>false));
    return ready.get(name);
  }
  async function ensureRenderer(){
    const name=persona,ok=await portraitReady(name);
    // A view switch can happen while images load. Do not initialize a hidden GPU
    // context or revive a cancelled animation loop when that promise resolves.
    if(!runnable())return;
    // The portrait was switched while its pictures loaded: prepare the new one instead.
    if(name!==persona)return ensureRenderer();
    if(!rendererAttempted){
      rendererAttempted=true;
      if(!ok){useFallback();note.textContent='人物图片未能加载';}
      else try{renderer=makeRenderer();rendererInitializations++;contextFailed=false;}
      catch(error){console.warn('人物动画已使用兼容模式：',error);useFallback();}
    }
    scheduleFrame();
  }
  // Show the other portrait: its touch zones, sway strength and status lines at once, its fallback picture and
  // alt text at once, and its textures as soon as its pictures have loaded. A later switch wins over a slower one.
  function usePortrait(name){
    if(!portraits[name]||name===persona&&canvas.dataset.persona===name)return;
    persona=name;const portrait=portraits[name];
    engine.setPersona(name);placeHotspots();noticeUntil=0;canvas.dataset.persona=name;
    if(image.src!==portrait.open.src)image.src=portrait.open.src;
    image.alt=portrait.alt;
    if(!renderer)return;
    const token=++switchToken;
    void portraitReady(name).then(ok=>{if(ok&&token===switchToken&&renderer&&persona===name)renderer.use(portrait);});
  }
  function suspend(){
    if(frameId)cancelAnimationFrame(frameId);frameId=0;lastTime=0;
    if(listenersAttached){
      for(const {target,type,handler,options} of interactionListeners)target.removeEventListener(type,handler,options);
      listenersAttached=false;
    }
    clearEffects();noticeUntil=0;currentClient=null;downPoint=null;activeTouch=null;dragDistance=0;pressedPage=false;
    engine.leave(performance.now());engine.previous=null;engine.reset(performance.now());engine.drainEvents();showInvite(false);
    if(guide.open)guide.close();
    showRps(false);
  }
  function syncLifecycle(){
    canvas.dataset.active=String(runnable());
    if(!runnable()){suspend();return;}
    if(!listenersAttached){
      for(const {target,type,handler,options} of interactionListeners)target.addEventListener(type,handler,options);
      listenersAttached=true;
      // Motion preferences can change while the character listeners are detached.
      const motionButton=document.querySelector('#motion-toggle');
      const enabled=motionButton?.getAttribute('aria-pressed');
      if(enabled!==null&&enabled!==undefined&&engine.enabled!==(enabled==='true'))engine.setEnabled(enabled==='true',performance.now());
      lastTime=0;engine.nextBlink=performance.now()+3500;
    }
    void ensureRenderer();
  }
  window.NezukoCharacter=Object.freeze({
    setActive(value){active=Boolean(value);syncLifecycle();},
    getStats(){return {active,visible:!document.hidden,animationFramePending:Boolean(frameId),interactionListeners:listenersAttached?interactionListeners.length:0,effects:liveEffects.size,effectTimers:effectCleanups.size,rendererInitializations,frameCount,persona,focusing:engine.focusing,night:engine.night,speaking:engine.speaking,voiceEnv:+engine.voiceEnv.toFixed(3),ambient:{count:engine.ambientCount,name:engine.ambientName},rps:{...rpsScoreState,open:!rpsPanel.hidden}};},
    // What a pointer touches, for the tests: pointerPlace(path) and onWords(x,y).
    pointerPlace,onWords
  });
  canvas.addEventListener('webglcontextlost',event=>{event.preventDefault();renderer=null;useFallback();});
  canvas.addEventListener('webglcontextrestored',()=>{rendererAttempted=false;if(runnable())void ensureRenderer();});
  document.addEventListener('visibilitychange',syncLifecycle);
  // The portrait setting is not an interaction: it keeps listening while the character is suspended, so a
  // hidden page that switches portraits shows the right one when it comes back.
  window.addEventListener('nezuko:persona',event=>usePortrait(event.detail?.persona));
  // Keeping you company while you focus: app.js runs the timer and tells this file with nezuko:focus. state 'on': a round runs
  // (announce false when the page picks a running round up again after a reload, so she does not say her line twice); 'off': it
  // was paused or ended early; 'done': it ran to the end, and she nods, smiles and says the line app.js picked (text), with
  // petals. Like the portrait setting this keeps listening while the character is suspended, because a round ends while the
  // page is hidden. canvas.dataset.focus tells the acceptance checks whether she is keeping you company.
  window.addEventListener('nezuko:focus',event=>{
    const detail=event.detail||{},now=performance.now();
    if(detail.state==='on')engine.setFocus(true,now,detail.announce!==false);
    else if(detail.state==='off'||detail.state==='done')engine.setFocus(false,now);
    if(detail.state==='done')engine.focusDone(String(detail.text||'').slice(0,60),now);
    canvas.dataset.focus=engine.focusing?'on':'';
  });
  // Saying good night: app.js runs the dimmed page and tells this file with nezuko:night. state 'awake': she says it or tells a
  // story; 'asleep': she has said it and falls asleep (the status line becomes "晚安……"); 'off': you are not going to sleep yet.
  // text: her words, shown under the portrait for a while (the good night itself, or what she says waking up). This keeps
  // listening while the character is suspended too. canvas.dataset.night tells the acceptance checks: 'awake', 'asleep' or ''.
  window.addEventListener('nezuko:night',event=>{
    const detail=event.detail||{};
    engine.setNight(detail.state,performance.now());
    const text=String(detail.text||'').slice(0,80);if(text)engine.notice(text,engine.night==='off'?3200:6500);
    canvas.dataset.night=engine.night==='off'?'':engine.night;
  });
  // Waiting for her first words: app.js sends nezuko:waiting {on:true} when you send, {on:false} when her words come in or the turn
  // ends, and nezuko:slow when the relay has kept her waiting about 8 s. She looks up and tilts her head to think (canvas.dataset.state
  // 'think', then 'slow'), and the status line says so. Like the states above this keeps listening while the character is suspended,
  // so a turn that ends while the page is hidden does not leave her thinking.
  window.addEventListener('nezuko:waiting',event=>engine.think(event.detail?.on===true,performance.now()));
  window.addEventListener('nezuko:slow',()=>engine.slowNow());
  // Her voice: app.js sends nezuko:voice {on:true, level} when she starts reading her words aloud and {on:false} when she stops. level is
  // a function of app.js (how loud she is right now, 0 to 1, from Web Audio), asked every frame while she speaks; she nods a little on
  // each syllable and the status line says she is speaking (canvas.dataset.state 'speak'). canvas.dataset.voice tells the acceptance
  // checks: 'on' or ''. This keeps listening while the character is suspended too, so a voice that ends meanwhile does not leave her speaking.
  window.addEventListener('nezuko:voice',event=>{
    const on=event.detail?.on===true;voiceLevel=on&&typeof event.detail.level==='function'?event.detail.level:null;
    engine.speak(on,performance.now());if(!on)engine.voice(0);canvas.dataset.voice=on?'on':'';
  });
  // Listening to you talk into the microphone: app.js sends nezuko:listen {on} while it records. She looks at you, leaning in a little
  // (canvas.dataset.state 'listen'); canvas.dataset.listen is 'on' or '' for the acceptance checks. Keeps listening while suspended too.
  window.addEventListener('nezuko:listen',event=>{const on=event.detail?.on===true;engine.listen(on,performance.now());canvas.dataset.listen=on?'on':'';});
  usePortrait(persona);
  syncLifecycle();
})();
