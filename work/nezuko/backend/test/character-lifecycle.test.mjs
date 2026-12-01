import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const characterSource=readFileSync(new URL('../../dist/character.js',import.meta.url),'utf8');
const motionSource=readFileSync(new URL('../../dist/motion-engine.js',import.meta.url),'utf8');

// Exercise the actual browser script with controlled scheduling and DOM surfaces.
// Counts come from EventTarget/RAF registrations, independently of getStats().
// persona is the portrait this browser showed last time (localStorage), which the script starts with. The first
// tests describe the demon portrait (the long hair and the arm mask), so that is the default here.
const sources={'#character-human':'data:image/png;base64,HUMAN','#character-human-closed':'data:image/png;base64,HUMAN_CLOSED','#character-demon':'data:image/png;base64,DEMON','#character-closed':'data:image/png;base64,DEMON_CLOSED'};
// reduced: the system asks for less motion. storage: this browser's localStorage (the rock-paper-scissors score lives there).
function fixture({imagesLoaded=true,persona='demon',reduced=false,storage=new Map()}={}){
  let now=1000,identifier=0,contexts=0,draws=0;
  const frames=new Map(),timers=new Map(),uploads=[];
  class Surface{
    constructor(){this.listeners=new Map();}
    addEventListener(type,callback,options={}){
      const handlers=this.listeners.get(type)||new Map();
      handlers.set(callback,options);this.listeners.set(type,handlers);
    }
    removeEventListener(type,callback){this.listeners.get(type)?.delete(callback);}
    dispatch(type,event={}){
      for(const [callback,options] of [...(this.listeners.get(type)||[])]){
        if(options?.once)this.removeEventListener(type,callback);
        callback({target:this,...event});
      }
    }
    count(type){return this.listeners.get(type)?.size||0;}
  }
  class Element extends Surface{
    constructor(){
      super();this.dataset={};this.style={setProperty(){}};this.children=[];this.attributes=new Map();
      this.open=false;this.complete=imagesLoaded;this.naturalWidth=imagesLoaded?1024:0;
      this.classList={contains:name=>(this.className||'').split(' ').includes(name),
        toggle:(name,force)=>{const names=new Set((this.className||'').split(' ').filter(Boolean)),on=force??!names.has(name);if(on)names.add(name);else names.delete(name);this.className=[...names].join(' ');return on;}};
    }
    append(child){this.children.push(child);child.parent=this;}
    remove(){if(this.parent)this.parent.children=this.parent.children.filter(child=>child!==this);}
    setAttribute(name,value){this.attributes.set(name,String(value));}
    getAttribute(name){return this.attributes.get(name)??null;}
    // Enough of Element.matches for the touch rules: tags and classes separated by commas ("button,.message,div.x").
    matches(selectors){return selectors.split(',').some(selector=>{const [tag,...classes]=selector.trim().split('.');return (!tag||tag.toUpperCase()===this.tagName)&&classes.every(name=>this.classList.contains(name));});}
    focus(){}
    getBoundingClientRect(){return {left:0,top:0,right:1024,bottom:1536,width:1024,height:1536};}
    showModal(){this.open=true;}
    close(){this.open=false;this.dispatch('close');}
  }
  const window=new Surface(),document=new Surface(),elements=new Map();
  document.documentElement=new Element();
  document.body=new Element();document.hidden=false;document.createElement=tag=>Object.assign(new Element(),{tagName:String(tag).toUpperCase()});
  document.querySelector=selector=>{if(!elements.has(selector))elements.set(selector,new Element());return elements.get(selector);};
  for(const [selector,src] of Object.entries(sources))document.querySelector(selector).src=src;
  const canvas=document.querySelector('#character-canvas');
  const gl=new Proxy({}, {get(_target,key){
    if(key===String(key).toUpperCase())return 1;
    if(key==='getShaderParameter'||key==='getProgramParameter')return ()=>true;
    if(key==='drawArrays')return ()=>draws++;
    if(key==='texImage2D')return (...args)=>uploads.push(args);
    return ()=>({});
  }});
  canvas.getContext=()=>{contexts++;return gl;};
  // 人物那边发给页面的事件（点在消息文字上的 nezuko:message-words）：记下是哪条消息。
  class CustomEvent{constructor(type,init={}){this.type=type;this.detail=init.detail;}}
  window.dispatchEvent=event=>{if(event.type==='nezuko:message-words')events.messageWords.push(event.detail?.message);window.dispatch(event.type,event);return true;};
  const context=vm.createContext({window,document,Element,CustomEvent,performance:{now:()=>now},
    localStorage:{getItem:key=>key==='nezuko-persona'?persona:storage.get(key)??null,setItem:(key,value)=>storage.set(key,String(value))},
    matchMedia:query=>({matches:reduced&&String(query).includes('reduced-motion')}),console:{warn(){}},
    requestAnimationFrame:callback=>{const id=++identifier;frames.set(id,callback);return id;},
    cancelAnimationFrame:id=>frames.delete(id),
    setTimeout:callback=>{const id=++identifier;timers.set(id,callback);return id;},
    clearTimeout:id=>timers.delete(id)});
  vm.runInContext(motionSource,context);window.NezukoMotion=context.NezukoMotion;
  // clicks: what each click that reached her touched ('cheekLeft', 'background'…); moves: whether each move was on the page.
  const events={typing:0,submit:0,reply:0,greet:0,clicks:[],moves:[],messageWords:[]};
  const OriginalEngine=window.NezukoMotion.MotionEngine;
  window.NezukoMotion.MotionEngine=class extends OriginalEngine{
    typing(...args){events.typing++;return super.typing(...args);}
    submit(...args){events.submit++;return super.submit(...args);}
    reply(...args){events.reply++;return super.reply(...args);}
    act(name,...args){if(name==='greet')events.greet++;return super.act(name,...args);}
    click(...args){const zone=super.click(...args);events.clicks.push(zone);return zone;}
    move(x,y,now,overUI,...args){events.moves.push(overUI);return super.move(x,y,now,overUI,...args);}
  };
  vm.runInContext(characterSource,context);
  const settle=async()=>{for(let n=0;n<16;n++)await Promise.resolve();};
  return {window,document,elements,canvas,frames,timers,events,settle,uploads,storage,
    api:window.NezukoCharacter,
    // The page's Math.random from now on (the rock-paper-scissors round and her words use it).
    random(value){vm.runInContext(`Math.random=()=>${Number(value)}`,context);},
    contexts:()=>contexts,draws:()=>draws,
    frame(){const next=frames.entries().next().value;assert.ok(next,'a render frame must be pending');frames.delete(next[0]);now+=16;next[1](now);},
    clickCrown(){const hotspot=document.querySelector('#character-hotspots').children[0];window.dispatch('click',{detail:0,composedPath:()=>[hotspot]});},
    loadImages(){for(const selector of Object.keys(sources)){const image=document.querySelector(selector);image.complete=true;image.naturalWidth=1024;image.dispatch('load');}},
    persona(value){window.dispatch('nezuko:persona',{detail:{persona:value}});},
    hidden(value){document.hidden=value;document.dispatch('visibilitychange');}
  };
}

test('The character starts active on load and setActive(false) releases WebGL work and input listeners',async()=>{
  const f=fixture();await f.settle();
  assert.equal(f.contexts(),1);assert.equal(f.frames.size,1);assert.equal(f.window.count('pointermove'),1);
  f.api.setActive(false);await f.settle();
  assert.equal(f.frames.size,0);
  for(const type of ['pointermove','pointerdown','pointerup','click'])assert.equal(f.window.count(type),0,type);
  f.api.setActive(true);await f.settle();
  assert.equal(f.contexts(),1,'paused GPU resources are reused');assert.equal(f.frames.size,1);assert.equal(f.window.count('pointermove'),1);
  f.frame();assert.equal(f.draws(),1);assert.equal(f.frames.size,1);
});

test('Repeated suspend and resume keep one render loop and deliver each chat interaction once',async()=>{
  const f=fixture();await f.settle();
  for(let round=0;round<30;round++){
    f.api.setActive(false);f.api.setActive(false);
    assert.equal(f.frames.size,0);assert.equal(f.window.count('pointermove'),0);
    f.window.dispatch('nezuko:send');f.window.dispatch('nezuko:typing');f.window.dispatch('nezuko:reply');
    f.api.setActive(true);f.api.setActive(true);await f.settle();
    assert.equal(f.frames.size,1);assert.equal(f.window.count('pointermove'),1);
    for(const type of ['nezuko:send','nezuko:typing','nezuko:reply']){assert.equal(f.window.count(type),1);f.window.dispatch(type);}
    f.frame();assert.equal(f.frames.size,1);
  }
  assert.equal(f.events.submit,30);assert.equal(f.events.typing,30);assert.equal(f.events.reply,30);
  assert.equal(f.contexts(),1,'the same paused GPU resources are reused');
  assert.equal(f.draws(),30);
});

test('Suspension clears particle DOM, timers, pointer listeners, and an open interaction guide',async()=>{
  const f=fixture();await f.settle();f.clickCrown();f.frame();
  assert.equal(f.timers.size,6);assert.equal(f.elements.get('#interaction-effects').children.length,6);
  f.elements.get('#interaction-guide').showModal();f.api.setActive(false);
  assert.equal(f.frames.size,0);assert.equal(f.timers.size,0);
  assert.equal(f.elements.get('#interaction-effects').children.length,0);
  assert.equal(f.elements.get('#interaction-guide').open,false);
  assert.equal(f.document.documentElement.count('pointerleave'),0);
  assert.equal(f.api.getStats().effectTimers,0);
  f.api.setActive(true);await f.settle();assert.equal(f.frames.size,1);
});

test('Hidden documents stop all character work and only an active character resumes',async()=>{
  const f=fixture();await f.settle();f.hidden(true);
  assert.equal(f.frames.size,0);assert.equal(f.window.count('pointermove'),0);
  f.api.setActive(false);f.hidden(false);await f.settle();assert.equal(f.frames.size,0);
  f.api.setActive(true);await f.settle();assert.equal(f.frames.size,1);
  f.hidden(true);f.hidden(false);f.hidden(false);await f.settle();
  assert.equal(f.frames.size,1);assert.equal(f.window.count('pointermove'),1);assert.equal(f.contexts(),1);
});

test('The hair sway mask holds the arms, sleeves, and body still but leaves the hair and the curls on the arms free',async()=>{
  const f=fixture();await f.settle();
  // Images upload as (target, level, format, format, type, image); the mask as raw luminance bytes.
  const masks=f.uploads.filter(args=>args.length===9);
  assert.equal(masks.length,1);
  const [,,,width,height,,,,data]=masks[0];
  assert.equal(width,128);assert.equal(height,192);assert.equal(data.length,width*height);
  // Row 0 is the top of the portrait; texels are 8 portrait pixels square.
  const at=(x,y)=>data[Math.floor(y/8)*width+Math.floor(x/8)];
  const still={leftUpperArm:[300,650],leftElbow:[300,1100],leftSleeveEdge:[150,1040],rightUpperArm:[800,700],rightForearm:[760,1150],rightSleeveEdge:[868,1000],obi:[512,900]};
  for(const [name,[x,y]] of Object.entries(still))assert.equal(at(x,y),255,name);
  const free={leftTips:[60,950],rightTips:[960,950],besideLeftCheek:[300,480],besideRightCheek:[740,480],leftCurl:[300,880],rightCurl:[760,900]};
  for(const [name,[x,y]] of Object.entries(free))assert.equal(at(x,y),0,name);
  f.api.setActive(false);f.canvas.dispatch('webglcontextlost',{preventDefault(){}});f.canvas.dispatch('webglcontextrestored');
  f.api.setActive(true);await f.settle();
  const again=f.uploads.filter(args=>args.length===9);
  assert.equal(again.length,2,'a restored context uploads the mask again');assert.equal(again[1][8],data,'without recomputing it');
});

test('Images finishing while suspended cannot initialize a hidden renderer or restart its RAF',async()=>{
  const f=fixture({imagesLoaded:false});f.api.setActive(false);f.loadImages();await f.settle();
  assert.equal(f.contexts(),0);assert.equal(f.frames.size,0);assert.equal(f.window.count('pointermove'),0);
  f.api.setActive(true);await f.settle();assert.equal(f.contexts(),1);assert.equal(f.frames.size,1);
  f.api.setActive(false);f.canvas.dispatch('webglcontextlost',{preventDefault(){}});
  f.canvas.dispatch('webglcontextrestored');await f.settle();assert.equal(f.contexts(),1);assert.equal(f.frames.size,0);
  f.api.setActive(true);await f.settle();assert.equal(f.contexts(),2);assert.equal(f.frames.size,1);
});

// Uploads: pictures as (target, level, internal, format, type, image); masks as raw luminance bytes (9 arguments).
const lastPortrait=f=>{const [open,closed,mask]=f.uploads.slice(-3);return {open:open[5].src,closed:closed[5].src,width:mask[3],height:mask[4],data:mask[8]};};
const hotspot=(f,name)=>f.document.querySelector('#character-hotspots').children.find(button=>button.dataset.zone===name);
const placed=(f,name)=>{const style=hotspot(f,name).style;return [style.left,style.top,style.width,style.height];};
const expected=zone=>[`${(zone.x-zone.rx)/1024*100}%`,`${(zone.y-zone.ry)/1536*100}%`,`${zone.rx*2/1024*100}%`,`${zone.ry*2/1536*100}%`];

test('Switching the portrait swaps its pictures, still mask, touch zones, fallback picture and alt text',async()=>{
  const f=fixture();await f.settle();
  const fallback=f.document.querySelector('#character-fallback'),zones=f.window.NezukoMotion.personaZones;
  assert.equal(fallback.src,sources['#character-demon']);assert.equal(fallback.alt,'身着粉色和服、戴着竹筒的祢豆子');
  assert.deepEqual(lastPortrait(f).open,sources['#character-demon']);assert.equal(lastPortrait(f).width,128,'the demon portrait uses the arm mask');
  for(const name of ['ribbon','hairLeft','hairRight','crown'])assert.deepEqual(placed(f,name),expected(zones.demon[name]),name);
  const armMask=lastPortrait(f).data,before=f.uploads.length;
  f.persona('human');
  // At once: the fallback picture and its alt text, the touch zones and their labels.
  assert.equal(fallback.src,sources['#character-human']);assert.equal(fallback.alt,'身着粉色和服、盘着发髻的祢豆子');
  for(const name of ['ribbon','hairLeft','hairRight','crown','cheekLeft','nose'])assert.deepEqual(placed(f,name),expected(zones.human[name]),name);
  assert.deepEqual(placed(f,'crown'),expected(zones.demon.crown),'the face zones are shared');
  assert.equal(hotspot(f,'hairLeft').children[0].textContent,'碎发');assert.equal(hotspot(f,'ribbon').children[0].textContent,'蝴蝶结');
  assert.equal(f.api.getStats().persona,'human');assert.equal(f.canvas.dataset.persona,'human');
  await f.settle();
  // Then the textures: the human pictures and the lock mask, uploaded into the same GPU context.
  assert.equal(f.uploads.length,before+3);assert.equal(f.contexts(),1);
  const human=lastPortrait(f);assert.equal(human.open,sources['#character-human']);assert.equal(human.closed,sources['#character-human-closed']);
  assert.equal(human.width,256);assert.equal(human.height,384);
  const at=(x,y)=>human.data[Math.floor(y/4)*256+Math.floor(x/4)];
  for(const [name,[x,y]] of Object.entries({leftLockTip:[396,522],rightLockTip:[670,494],leftLockMiddle:[362,490]}))assert(at(x,y)<80,`${name} is free: ${at(x,y)}`);
  for(const [name,[x,y]] of Object.entries({leftLockRoot:[350,370],rightLockRoot:[672,350],face:[512,400],leftCheek:[425,445],leftEar:[330,395],rightEar:[700,345],collar:[470,560],leftSleeve:[300,1100],rightSleeve:[760,1150],formerLongHair:[200,800],bow:[720,110]}))assert.equal(at(x,y),255,name);
  // Back to the demon portrait: its pictures again and the same arm mask, not recomputed. Unknown values are ignored.
  f.persona('demon');await f.settle();
  assert.equal(lastPortrait(f).open,sources['#character-demon']);assert.equal(lastPortrait(f).data,armMask);
  f.persona('ghost');assert.equal(fallback.src,sources['#character-demon']);assert.equal(f.api.getStats().persona,'demon');
  // A switch while suspended shows at once in the fallback; a restored context renders the current portrait.
  f.api.setActive(false);f.persona('human');assert.equal(fallback.src,sources['#character-human']);
  f.canvas.dispatch('webglcontextlost',{preventDefault(){}});f.canvas.dispatch('webglcontextrestored');await f.settle();
  assert.equal(f.frames.size,0,'a suspended character does not restart its loop');
  f.api.setActive(true);await f.settle();
  assert.equal(f.contexts(),2);assert.equal(lastPortrait(f).open,sources['#character-human']);assert.equal(lastPortrait(f).width,256);
});

test('A page remembered as human starts with the human portrait; a switch during loading prepares the newer one',async()=>{
  const f=fixture({persona:'human',imagesLoaded:false});
  assert.equal(f.document.querySelector('#character-fallback').src,sources['#character-human']);assert.equal(f.api.getStats().persona,'human');
  f.persona('demon');f.loadImages();await f.settle();
  assert.equal(f.contexts(),1);assert.equal(f.api.getStats().rendererInitializations,1);
  assert.equal(lastPortrait(f).open,sources['#character-demon'],'the renderer starts with the portrait chosen last');
  assert.equal(f.uploads.length,3,'the human pictures were never uploaded');
});

test('The status line speaks in sentences for the human portrait and in little sounds for the demon one',async()=>{
  const f=fixture({persona:'human'});await f.settle();
  const note=f.document.querySelector('#follow-note'),frames=count=>{for(let n=0;n<count;n++)f.frame();};
  frames(1);assert.equal(note.textContent,'我在这里，等你回来');
  f.clickCrown();frames(1);assert.equal(note.textContent,'嗯嗯…再摸摸头吧');
  f.persona('demon');frames(7);assert.equal(note.textContent,'嗯嗯～','the petting carries on in the demon voice');
  frames(120);assert.equal(note.textContent,'嗯…');
  f.clickCrown();frames(1);assert.equal(note.textContent,'嗯嗯～');
});

test('Each portrait has its own touch zones; a gust moves the short locks gently and never the sleeves of the human portrait',()=>{
  const f=fixture(),{MotionEngine,hitZone,personaZones}=f.window.NezukoMotion;
  assert.equal(hitZone(705,200,personaZones.demon),'ribbon');assert.equal(hitZone(705,200,personaZones.human),null,'the human ribbon sits higher, on the bun');
  assert.equal(hitZone(707,118,personaZones.human),'ribbon');
  assert.equal(hitZone(228,719,personaZones.demon),'hairLeft');assert.equal(hitZone(228,719,personaZones.human),null,'the human portrait has no long hair there');
  assert.equal(hitZone(371,484,personaZones.human),'hairLeft');assert.equal(hitZone(671,460,personaZones.human),'hairRight');
  assert.equal(hitZone(388,401,personaZones.human),'cheekLeft');assert.equal(hitZone(512,93,personaZones.human),'crown');
  const gust=persona=>{
    const engine=new MotionEngine(0,true,persona),zone=personaZones[persona].hairLeft;engine.click(zone.x,zone.y,0,'hairLeft');
    const notice=engine.drainEvents().find(event=>event.type==='notice')?.text;let hair=0,sleeve=0;
    for(let t=16;t<1600;t+=16){const pose=engine.step(t,16);hair=Math.max(hair,Math.abs(pose.hairL));sleeve=Math.max(sleeve,Math.abs(pose.sleeveL));}
    return {notice,hair,sleeve};
  };
  const demon=gust('demon'),human=gust('human');
  assert.equal(demon.notice,'呼～');assert.equal(human.notice,'风轻轻吹过来啦');
  assert(demon.hair>8&&demon.sleeve>1,JSON.stringify(demon));
  assert(human.hair>2&&human.hair<demon.hair*.5,JSON.stringify(human));assert.equal(human.sleeve,0,'the sleeves only follow the body');
});

const cue=(f,name)=>f.window.dispatch('nezuko:cue',{detail:{cue:name}});
const poseOf=f=>JSON.parse(f.canvas.dataset.pose);
const run=(f,ms)=>{for(let t=0;t<ms;t+=16)f.frame();};

test('Each cue from her words changes the pose in its own way and then lets go',()=>{
  const f=fixture(),{MotionEngine}=f.window.NezukoMotion;
  // Largest change of each pose value over two seconds after one cue, against a resting engine.
  const effect=name=>{
    const engine=new MotionEngine(0,true,'demon'),rest=engine.step(16,16),base={...rest},peak={};
    engine.cue(name,16);
    for(let t=32;t<2400;t+=16){const pose=engine.step(t,16);for(const key of ['tilt','headY','closed','blush','scale','wide','bodyY'])peak[key]=Math.max(peak[key]??0,Math.abs(pose[key]-base[key]));}
    const end=engine.step(4000,16);
    return {peak,mode:engine.pose.mode,events:engine.drainEvents(),settled:Math.abs(end.tilt)<.01&&end.closed<.1&&end.blush<.05&&Math.abs(end.scale-1)<.002};
  };
  const tilt=effect('tilt');assert(tilt.peak.tilt>.07&&tilt.peak.closed<.1,JSON.stringify(tilt));
  const nod=effect('nod');assert(nod.peak.headY>4,JSON.stringify(nod));
  const smile=effect('smile');assert(smile.peak.closed>.9&&smile.peak.blush>.15,JSON.stringify(smile));
  const blush=effect('blush');assert(blush.peak.blush>.8&&blush.peak.headY>2,JSON.stringify(blush));
  const lean=effect('lean');assert(lean.peak.scale>.03&&lean.peak.bodyY>4,JSON.stringify(lean));
  const drowsy=effect('drowsy');assert(drowsy.peak.closed>.8&&drowsy.peak.closed<.95&&drowsy.peak.headY>4,JSON.stringify(drowsy));
  const startle=effect('startle');assert(startle.peak.wide>.14,JSON.stringify(startle));
  const pat=effect('pat');assert(pat.peak.closed>.9&&pat.peak.blush>.4&&pat.events.filter(event=>event.type==='petals').length===1,JSON.stringify(pat));
  for(const [name,result] of Object.entries({tilt,nod,smile,blush,lean,drowsy,startle,pat}))assert(result.settled,`${name} lets go`);
  assert.equal(new MotionEngine(0,true).cue('dance',0),false,'unknown cues are ignored');
  const off=new MotionEngine(0,false);assert.equal(off.cue('tilt',0),false,'a paused engine takes no cues');
});

test('Cues from her words play one at a time about 1.2 s apart; your touch comes first; the portrait shows each in the pose',async()=>{
  const f=fixture();await f.settle();
  cue(f,'tilt');cue(f,'smile');cue(f,'nod');
  run(f,500);assert.equal(f.canvas.dataset.cue,'1:tilt');assert(poseOf(f).tilt>.04,f.canvas.dataset.pose);assert(poseOf(f).closed<.2);
  run(f,800);assert.equal(f.canvas.dataset.cue,'2:smile','the second waits for the first');
  run(f,200);assert(poseOf(f).closed>.9,f.canvas.dataset.pose);
  run(f,1200);assert.equal(f.canvas.dataset.cue,'3:nod');
  // A fifth cue while four wait is dropped.
  for(const name of ['tilt','blush','lean','drowsy','startle'])cue(f,name);
  run(f,6000);assert.equal(f.canvas.dataset.cue,'7:drowsy','four more played, the fifth was dropped');
  // Petting her head: a cue that arrives meanwhile waits until the petting and a short pause are over.
  f.clickCrown();cue(f,'tilt');run(f,1500);assert.equal(f.canvas.dataset.cue,'7:drowsy');assert.equal(f.canvas.dataset.state,'pet');
  run(f,1500);assert.equal(f.canvas.dataset.cue,'8:tilt');
  // Switched off, suspended: no cues.
  f.window.dispatch('nezuko:motion',{detail:{enabled:false}});cue(f,'nod');run(f,1500);assert.equal(f.canvas.dataset.cue,'8:tilt');
  f.window.dispatch('nezuko:motion',{detail:{enabled:true}});
  f.api.setActive(false);assert.equal(f.window.count('nezuko:cue'),0,'a suspended character does not listen');
  f.api.setActive(true);await f.settle();assert.equal(f.window.count('nezuko:cue'),1);
});

test('Asking to be patted makes her look at you and the head glow; a pat within 8 s makes her happier than usual',async()=>{
  for(const [persona,waiting,happier] of [['demon','嗯…（等摸头）','嗯嗯！（蹭蹭）'],['human','在等你摸摸头','嘿嘿…最喜欢被你摸头了']]){
    const f=fixture({persona});await f.settle();
    const crown=hotspot(f,'crown'),note=f.document.querySelector('#follow-note'),petals=()=>f.elements.get('#interaction-effects').children.length;
    cue(f,'invite');run(f,200);
    assert(crown.classList.contains('inviting'),persona);assert.equal(f.canvas.dataset.state,'invite');assert.equal(note.textContent,waiting);
    run(f,1500);assert(Math.abs(poseOf(f).head)<1,'she looks straight at you');
    f.clickCrown();run(f,32);
    assert.equal(note.textContent,happier);assert.equal(petals(),12,'twice the petals');assert(!crown.classList.contains('inviting'),'the glow goes once patted');
    run(f,600);assert(poseOf(f).closed>.9&&poseOf(f).blush>.8,f.canvas.dataset.pose);
    run(f,1400);assert.equal(f.canvas.dataset.state,'pet','a longer petting than usual (1.65 s)');
    // Without a pat the invitation ends after 8 s; a plain pat then is the usual one.
    run(f,3000);cue(f,'invite');run(f,8200);
    assert(!crown.classList.contains('inviting'));assert.notEqual(f.canvas.dataset.state,'invite');
    run(f,1300);const before=petals();f.clickCrown();run(f,32);assert.equal(petals()-before,6);assert.notEqual(note.textContent,happier);
    // Switching the motion off ends an invitation at once.
    run(f,3000);cue(f,'invite');run(f,100);assert(crown.classList.contains('inviting'));
    f.window.dispatch('nezuko:motion',{detail:{enabled:false}});assert(!crown.classList.contains('inviting'));
  }
});

test('The opening greeting of a new conversation makes the character nod and say hello, only while it is active',async()=>{
  const f=fixture();await f.settle();
  f.window.dispatch('nezuko:greet');assert.equal(f.events.greet,1);
  f.frame();assert.equal(f.elements.get('#follow-note').textContent,'嗯嗯！','the demon portrait greets with a little sound');
  f.api.setActive(false);assert.equal(f.window.count('nezuko:greet'),0,'a suspended character does not listen');f.window.dispatch('nezuko:greet');assert.equal(f.events.greet,1);
  f.api.setActive(true);await f.settle();assert.equal(f.window.count('nezuko:greet'),1);
});

// Elements from 'tag.class.class' specs, target first as in an event's composed path, which the document and window close.
const chain=(f,...specs)=>[...specs.map(spec=>{const [tag,...classes]=spec.split('.');const node=f.document.createElement(tag);node.className=classes.join(' ');return node;}),f.document,f.window];
const pointer=(f,type,x,y,path,more={})=>f.window.dispatch(type,{clientX:x,clientY:y,pointerId:1,pointerType:'mouse',detail:1,composedPath:()=>path,...more});
// One line of words as the browser lays it out: a character every `width` px from `left` (an emoji is one character of
// two code units), glyph boxes `height` px tall from `top`, in a paragraph with that line height. It answers the caret
// lookup (the nearest place between two characters, also beside the line, as the browser does) and a range's boxes; a
// range that splits an emoji gets none. lookups() counts the caret lookups.
function lay(f,{text,left=300,top=391,width=10,height=20,lineHeight='31.2px',api='caretPositionFromPoint'}){
  const paragraph=f.document.createElement('p');paragraph.lineHeight=lineHeight;
  const node={nodeType:3,data:text,length:text.length,parentElement:paragraph};
  const second=index=>(text.charCodeAt(index)&0xFC00)===0xDC00;
  const xAt=index=>left+width*[...text.slice(0,index)].length;
  let lookups=0;
  const caret=x=>{let best=0;for(let index=1;index<=text.length;index++)if(!second(index)&&Math.abs(xAt(index)-x)<Math.abs(xAt(best)-x))best=index;return best;};
  const boxes=(start,end)=>start>=end||second(start)||end<text.length&&second(end)?[]:[{left:xAt(start),right:xAt(end),top,bottom:top+height,width:xAt(end)-xAt(start),height}];
  delete f.document.caretPositionFromPoint;delete f.document.caretRangeFromPoint;
  if(api==='caretPositionFromPoint')f.document.caretPositionFromPoint=x=>{lookups++;return {offsetNode:node,offset:caret(x)};};
  if(api==='caretRangeFromPoint')f.document.caretRangeFromPoint=x=>{lookups++;return {startContainer:node,startOffset:caret(x)};};
  f.document.createRange=()=>({setStart(_node,offset){this.start=offset;},setEnd(_node,offset){this.end=offset;},getClientRects(){return boxes(this.start,this.end);}});
  f.window.getComputedStyle=element=>({lineHeight:element.lineHeight??'normal'});
  return {node,paragraph,lookups:()=>lookups};
}

test('A pointer is on the page over its controls and panels and over what a chat message shows; elsewhere in a message only its words are',()=>{
  const f=fixture(),place=(...specs)=>f.api.pointerPlace(chain(f,...specs));
  // What a message shows: its buttons and links, pictures and attachments, code blocks and inline code, tables, the
  // panels that fold, and the edit box.
  assert.equal(place('button.message-copy','div.message-actions','article.message.assistant','div.messages'),'page');
  assert.equal(place('span','button.message-regenerate','div.message-actions','article.message.assistant'),'page');
  assert.equal(place('img.message-image','a.message-image-link','div.message-attachments','article.message.user'),'page');
  assert.equal(place('span.message-file-name','a.message-file','div.message-attachments','article.message.user'),'page');
  assert.equal(place('a.web-citation','p','div.message-body','article.message.assistant'),'page');
  assert.equal(place('span','code','pre','div.markdown-code-block','div.message-body','article.message.assistant'),'page');
  assert.equal(place('div.markdown-code-block','div.message-body','article.message.assistant'),'page','the code block around its copy button');
  assert.equal(place('code','p','div.message-body','article.message.assistant'),'page','inline code');
  assert.equal(place('td','tr','tbody','table','div.markdown-table-scroll','div.message-body','article.message.assistant'),'page');
  assert.equal(place('summary','details.tool-panel','div.message-tools','article.message.assistant'),'page');
  assert.equal(place('p.message-edit-hint','div.message-edit','article.message.user.editing'),'page');
  assert.equal(place('textarea.message-edit-input','div.message-edit','article.message.user.editing'),'page');
  // Anywhere else in a message: the message (its outermost element), where only the words are the page.
  const words=chain(f,'p','div.message-body.markdown-body','article.message.assistant','div.messages');
  assert.equal(f.api.pointerPlace(words),words[2]);
  const empty=chain(f,'article.message.assistant.greeting','div.messages');
  assert.equal(f.api.pointerPlace(empty),empty[0],'the empty part of the row beside the bubble');
  const dots=chain(f,'i','span.typing','p.greeting-wait','article.message.assistant.greeting.pending');
  assert.equal(f.api.pointerPlace(dots),dots[3],'the waiting dots of the greeting');
  // Her, and the rest of the page as before.
  assert.equal(place('div.messages','section.conversation','section.workspace','main'),null,'between messages');
  assert.equal(place('canvas','div.character-mover','div.character-float','section.character-stage','main'),null,'a canvas outside a message is not content');
  assert.equal(place('button.character-hotspot','div.character-hit-layer','div.character-mover'),null);
  assert.equal(place('div.header-brand','header.topbar','div.app-shell'),null,'the top bar is not a control, so her head under it stays reachable');
  assert.equal(place('textarea','form.composer','div.composer-area'),'page');
  assert.equal(place('p.intro','div.welcome','section.workspace'),'page');
  assert.equal(place('span','nav','section.history-section','aside.rail'),'page');
  assert.equal(place('p','dialog'),'page');
  assert.equal(place('p','article.message.assistant','dialog'),'page','a message inside a panel of the page');
});

test('A point is on words when the characters beside the caret there hold it, grown to the height of their line',()=>{
  const f=fixture(),at=(x,y)=>f.api.onWords(x,y);
  // Characters 10 px wide from x 300 to 380, glyph boxes y 391–411, lines 31.2 px: the line runs y 385.4–416.6.
  const line=lay(f,{text:'ABCDEFGH'});
  assert.equal(at(325,400),true,'on a character');
  assert.equal(at(300,400),true,'at the start of the line');
  assert.equal(at(381,400),true,'within a pixel of its end');
  assert.equal(at(395,400),false,'beside the end of the line');
  assert.equal(at(325,387),true,'between two lines of the paragraph');
  assert.equal(at(325,384),false,'above the line');
  line.paragraph.lineHeight='normal';
  assert.equal(at(325,387),false,'a line as tall as its glyphs does not grow');
  // An emoji is two code units: the caret beside it takes both.
  lay(f,{text:'好😀好'});
  assert.equal(at(315,400),true,'on the emoji');assert.equal(at(318,400),true);
  // The caret on an element, or none at all: not on words.
  lay(f,{text:'ABCDEFGH'});
  f.document.caretPositionFromPoint=()=>({offsetNode:f.document.createElement('article'),offset:0});
  assert.equal(at(325,400),false);
  f.document.caretPositionFromPoint=()=>null;
  assert.equal(at(325,400),false);
  // Browsers with only caretRangeFromPoint.
  lay(f,{text:'ABCDEFGH',api:'caretRangeFromPoint'});
  assert.equal(at(325,400),true);assert.equal(at(395,400),false);
  // An event without a place, and a browser without a caret lookup: it cannot tell.
  assert.equal(at(undefined,undefined),null);assert.equal(at(NaN,400),null);
  lay(f,{text:'ABCDEFGH',api:'none'});
  assert.equal(at(325,400),null);
});

test('A click on the empty space of a chat message over her face reaches her; one on its words, its content, from a key, after a drag or ending a selection does not',async()=>{
  const f=fixture();await f.settle();f.frame();
  // Words at x 300–380 over the left half of her left cheek (388,401); beside them, the message's empty space.
  lay(f,{text:'ABCDEFGH'});
  const onWords=chain(f,'p','div.message-body','article.message.assistant','div.messages'),empty=onWords.slice(2),article=onWords[2];
  const note=f.document.querySelector('#follow-note'),clicks=f.events.clicks;
  const click=(x,y,path,{press=[x,y,path]}={})=>{pointer(f,'pointerdown',...press);pointer(f,'pointerup',x,y,path);pointer(f,'click',x,y,path);};
  click(395,401,empty);f.frame();
  assert.deepEqual(clicks,['cheekLeft'],'the empty space beside the words, over her cheek');assert.equal(note.textContent,'唔…');
  run(f,1500);
  assert.deepEqual(f.events.messageWords,[],'the empty space is hers, not the page');
  click(360,401,onWords);
  assert.equal(clicks.length,1,'on the words over her cheek');
  assert.deepEqual(f.events.messageWords,[article],'a click on its words tells the page which message (a touch screen opens its actions)');
  click(385,401,empty,{press:[378,401,onWords]});
  assert.equal(clicks.length,1,'pressed on the words and let go just beside them');
  click(395,401,chain(f,'button.message-copy','div.message-actions','article.message.assistant'));
  assert.equal(clicks.length,1,'a button of the message over her cheek');
  assert.equal(f.events.messageWords.length,2,'pressed on the words and let go beside them is on the words too; a button is not');
  pointer(f,'click',0,0,empty,{detail:0});
  assert.equal(clicks.length,1,'a click from a key inside a message');
  f.window.getSelection=()=>({isCollapsed:false,containsNode:node=>node===article});
  click(395,401,empty);
  assert.equal(clicks.length,1,'a click that ends a selection of its words (a short drag, a double click)');
  f.window.getSelection=()=>({isCollapsed:true,containsNode:()=>true});
  pointer(f,'pointerdown',395,401,empty);pointer(f,'pointermove',395,420,empty);pointer(f,'pointerup',395,420,empty);pointer(f,'click',395,420,empty);
  assert.equal(clicks.length,1,'a drag of more than 12 px');
  click(395,401,empty);
  assert.deepEqual(clicks,['cheekLeft','cheekLeft'],'the empty space again');
  f.window.dispatch('click',{composedPath:()=>empty});
  assert.equal(clicks.length,2,'a click without a place on a message (dispatched by a script)');
  // Without a caret lookup the browser cannot tell the words: the whole message is the page, as before.
  lay(f,{text:'ABCDEFGH',api:'none'});
  click(395,401,empty);
  assert.equal(clicks.length,2);
  click(395,401,chain(f,'div.messages','section.conversation'));
  assert.deepEqual(clicks,['cheekLeft','cheekLeft','cheekLeft'],'between messages, as before');
});

test('Moving over a chat message: its empty space is hers, its words and a held button are the page, and the words are looked up at most every 120 ms',async()=>{
  const f=fixture();await f.settle();f.frame();
  // Words at x 420–500, y 83–103, across her head (512,93); the rest of the row is the message's empty space.
  const line=lay(f,{text:'ABCDEFGH',left:420,top:83});
  const onWords=chain(f,'p','div.message-body','article.message.assistant','div.messages'),empty=onWords.slice(2);
  const move=(x,y,path)=>{pointer(f,'pointermove',x,y,path);return f.events.moves.at(-1);};
  assert.equal(move(600,93,empty),false,'the empty space is hers');
  // Stroking her head through the empty space pets her.
  for(const x of [530,545,560,575,590,605,590,575])move(x,93,empty);
  f.frame();assert.equal(f.document.querySelector('#follow-note').textContent,'嗯嗯～');
  run(f,2000);
  assert.equal(move(460,93,onWords),true,'the words are the page');
  // A move every frame for 480 ms asks where the words are at most once every 120 ms.
  const before=line.lookups();
  for(let n=0;n<30;n++){move(430+n*2,93,onWords);f.frame();}
  assert.ok(line.lookups()-before<=5,`${line.lookups()-before} lookups for 30 moves`);
  // Outside messages nothing is looked up.
  const outside=line.lookups();
  for(let n=0;n<10;n++){assert.equal(move(700,600+n,chain(f,'div.messages')),false);f.frame();}
  assert.equal(line.lookups(),outside);
  // While a button is held on a message all of it is the page (selecting words, dragging to scroll).
  run(f,130);
  pointer(f,'pointerdown',600,93,empty);assert.equal(f.events.moves.at(-1),true);
  assert.equal(move(620,93,empty),true);
  pointer(f,'pointerup',620,93,empty);run(f,130);
  assert.equal(move(600,93,empty),false,'let go, the empty space is hers again');
  // Without a caret lookup the whole message is the page, as before.
  lay(f,{text:'ABCDEFGH',left:420,top:83,api:'none'});run(f,130);
  assert.equal(move(600,93,empty),true);
});

test('On a special day her line stays under the portrait for about four seconds with a flurry of petals; with the motion off only the line',async()=>{
  const f=fixture({persona:'human'});await f.settle();
  const note=f.document.querySelector('#follow-note'),petals=()=>f.elements.get('#interaction-effects').children.length;
  f.window.dispatch('nezuko:special',{detail:{text:'今天是中秋节呢'}});f.frame();
  assert.equal(note.textContent,'今天是中秋节呢');assert.equal(petals(),12);assert.equal(f.canvas.dataset.special,'今天是中秋节呢');
  run(f,3800);assert.equal(note.textContent,'今天是中秋节呢','it stays longer than the line after a touch');
  run(f,800);assert.equal(note.textContent,'我在这里，等你回来');
  // A touch meanwhile answers at once, as always.
  f.window.dispatch('nezuko:special',{detail:{text:'今天是中秋节呢'}});f.frame();f.clickCrown();f.frame();
  assert.equal(note.textContent,'嗯嗯…再摸摸头吧');
  // With the motion off: the words, no petals. An empty line is ignored.
  run(f,3000);f.window.dispatch('nezuko:motion',{detail:{enabled:false}});assert.equal(petals(),0);
  f.window.dispatch('nezuko:special',{detail:{text:'嗯嗯！（中秋节）'}});f.frame();
  assert.equal(note.textContent,'嗯嗯！（中秋节）');assert.equal(petals(),0);assert.equal(f.canvas.dataset.special,'嗯嗯！（中秋节）');
  f.window.dispatch('nezuko:special',{detail:{}});assert.equal(f.canvas.dataset.special,'嗯嗯！（中秋节）');
  f.api.setActive(false);assert.equal(f.window.count('nezuko:special'),0,'a suspended character does not listen');
  f.api.setActive(true);await f.settle();assert.equal(f.window.count('nezuko:special'),1);
});

// Values made in the page's realm (the vm context) compared as plain data.
const plain=value=>JSON.parse(JSON.stringify(value));
test('Poking her cheeks or nose too often: a warning at the fourth poke within 6 s, a flick at the fifth, then she ignores pokes for a while; patting never counts',()=>{
  const f=fixture(),{MotionEngine,POKE_WINDOW,POKE_WARN,POKE_LIMIT,FLICK_REST}=f.window.NezukoMotion;
  assert.deepEqual([POKE_WINDOW,POKE_WARN,POKE_LIMIT,FLICK_REST],[6000,4,5,4000]);
  const notices=events=>plain(events.filter(event=>event.type==='notice').map(event=>event.text));
  for(const [persona,poked,warn,flick] of [['human','被你戳到啦','再戳就弹你额头啦！','（弹）哼！'],['demon','唔…','（鼓起脸）嗯！再戳…弹！','（弹）嗯！']]){
    const engine=new MotionEngine(0,true,persona);
    const touch=(t,name='cheekLeft')=>{engine.click(engine.zones[name].x,engine.zones[name].y,t,name);return engine.drainEvents();};
    // Three pokes, cheeks and nose alike: her usual lines.
    assert.deepEqual(notices(touch(0)),[poked]);touch(900,'nose');touch(1800,'cheekRight');
    // The fourth within 6 s: the usual poke, then the warning.
    assert.deepEqual(notices(touch(2700)),[poked,warn],persona);
    // The fifth: a flick. Her line, a flick event for the "咚", the flick state, and she leans in.
    const flicked=touch(3600,'nose');
    assert.equal(notices(flicked).at(-1),flick);assert.equal(flicked.filter(event=>event.type==='flick').length,1);
    let pose=engine.step(3900,16);assert.equal(pose.mode,'flick');
    for(let t=3916;t<4400;t+=16)pose=engine.step(t,16);
    assert(pose.scale>1.02,'she leans in: '+pose.scale);
    // For FLICK_REST she ignores pokes: no poke, no line, no count; nor a welcome back when a finger comes back to tap.
    for(const t of [4000,5000,6000,7500])assert.deepEqual(plain(touch(t)),[],`a poke at ${t} is ignored`);
    engine.move(512,340,6200,false);engine.leave(6300);engine.move(512,340,6700,false);
    assert.deepEqual(plain(engine.drainEvents()),[],'no welcome back while she sulks');
    assert.notEqual(engine.step(7520,16).mode,'cheek');
    // Then back to normal, and the count starts afresh; coming back is welcomed again.
    engine.leave(7300);engine.move(512,340,7650,false);assert.equal(notices(engine.drainEvents()).length,1,'welcome back after the rest');
    assert.deepEqual(notices(touch(7700)),[poked]);touch(8400);touch(9100);
    assert.equal(notices(touch(9800)).at(-1),warn,'a new count after the rest');
    // Slow, steady pokes: never five within 6 s, so no flick; the warning is not repeated at every poke.
    const slow=new MotionEngine(0,true,persona);let flicks=0,warnings=0;
    for(let t=20000;t<40000;t+=1600){slow.click(slow.zones.cheekLeft.x,slow.zones.cheekLeft.y,t,'cheekLeft');const events=slow.drainEvents();flicks+=events.filter(event=>event.type==='flick').length;warnings+=notices(events).filter(text=>text===warn).length;}
    assert.equal(flicks,0);assert(warnings>=1&&warnings<=3,String(warnings));
    // Patting her head, the ribbon: never counted. Three pokes between pats, then one more poke is only the warning.
    const petted=new MotionEngine(0,true,persona),tap=(t,name)=>{petted.click(petted.zones[name].x,petted.zones[name].y,t,name);return petted.drainEvents();};
    for(const [t,name] of [[0,'cheekLeft'],[500,'crown'],[1000,'cheekRight'],[1500,'crown'],[2000,'nose'],[2500,'crown'],[3000,'ribbon']])tap(t,name);
    const fourth=tap(3500,'cheekLeft');assert.equal(notices(fourth).at(-1),warn);assert.equal(fourth.filter(event=>event.type==='flick').length,0);
  }
  // With the motion off nothing counts.
  const off=new MotionEngine(0,false,'human');
  for(let t=0;t<3000;t+=300)off.click(off.zones.nose.x,off.zones.nose.y,t,'nose');
  assert.deepEqual(plain(off.drainEvents()),[]);assert.deepEqual(plain(off.pokes),[]);
});

test('A flick shows a "咚" in the middle of the screen and shakes the page a little, but not when the system asks for less motion',async()=>{
  for(const reduced of [false,true]){
    const f=fixture({persona:'human',reduced});await f.settle();
    if(reduced){assert.equal(f.canvas.dataset.state===undefined||f.canvas.dataset.state==='paused',true);f.window.dispatch('nezuko:motion',{detail:{enabled:true}});}
    const effects=f.elements.get('#interaction-effects'),body=f.document.body,note=f.document.querySelector('#follow-note');
    const hotspot=name=>f.document.querySelector('#character-hotspots').children.find(button=>button.dataset.zone===name);
    const tap=name=>f.window.dispatch('click',{detail:0,composedPath:()=>[hotspot(name)]});
    for(const name of ['cheekLeft','nose','cheekRight','cheekLeft']){tap(name);run(f,400);}
    tap('nose');run(f,112);
    const bang=effects.children.find(node=>node.className==='flick-bang');
    assert.equal(bang?.textContent,'咚');assert.equal(note.textContent,'（弹）哼！');assert.equal(f.canvas.dataset.state,'flick');
    assert.equal(body.classList.contains('flick-shake'),!reduced,reduced?'no shake with less motion':'the page shakes');
    // The effect ends by itself (its animation, or at the latest a timer); suspending the character clears it at once.
    f.api.setActive(false);assert.equal(effects.children.includes(bang),false);assert.equal(body.classList.contains('flick-shake'),false);
    assert.equal(f.api.getStats().effects,0);
  }
});

test('Rock, paper, scissors: she wins about seven rounds in ten, and each round shows her hand, her words and the score, kept in this browser',async()=>{
  const storage=new Map(),f=fixture({persona:'human',storage});await f.settle();
  const {rpsRound,MotionEngine}=f.window.NezukoMotion;
  assert.deepEqual(plain(rpsRound('rock',()=>0)),{yours:'rock',hers:'paper',result:'her'});
  assert.deepEqual(plain(rpsRound('paper',()=>.69)),{yours:'paper',hers:'scissors',result:'her'});
  assert.deepEqual(plain(rpsRound('scissors',()=>.7)),{yours:'scissors',hers:'scissors',result:'draw'});
  assert.deepEqual(plain(rpsRound('paper',()=>.8)),{yours:'paper',hers:'rock',result:'you'});
  assert.deepEqual(plain(rpsRound('scissors',()=>.99)),{yours:'scissors',hers:'paper',result:'you'});
  assert.equal(rpsRound('fist'),null);
  // With an even random source: about 70 % hers, 10 % draws, 20 % yours.
  let seed=7;const random=()=>(seed=seed*16807%2147483647)/2147483647,count={her:0,draw:0,you:0};
  for(let n=0;n<10000;n++)count[rpsRound(['rock','scissors','paper'][n%3],random).result]++;
  assert(Math.abs(count.her/1e4-.7)<.02&&Math.abs(count.draw/1e4-.1)<.02&&Math.abs(count.you/1e4-.2)<.02,JSON.stringify(count));
  // Her reaction: a nod as she throws, then a smile with her eyes closed (won), a start and a blush (lost), a tilt (draw).
  const reaction=result=>{const engine=new MotionEngine(0,true,'human');engine.step(16,16);engine.rps(result,16);const peak={closed:0,wide:0,blush:0,tilt:0,headY:0};for(let t=32;t<2600;t+=16){const pose=engine.step(t,16);for(const key of Object.keys(peak))peak[key]=Math.max(peak[key],Math.abs(pose[key]));}return peak;};
  const won=reaction('her'),lost=reaction('you'),draw=reaction('draw');
  assert(won.closed>.9&&won.headY>4,JSON.stringify(won));assert(lost.wide>.14&&lost.blush>.8,JSON.stringify(lost));assert(draw.tilt>.07&&draw.closed<.5,JSON.stringify(draw));
  const still=new MotionEngine(0,false,'human');still.rps('her',0);assert.deepEqual(plain(still.drainEvents()),[]);assert.equal(still.last.smile,-Infinity,'nothing while paused');
  // The panel: her hand and words, the score, and her line under the portrait.
  const el=selector=>f.document.querySelector(selector),click=selector=>el(selector).dispatch('click');
  assert.equal(el('#rps-panel').hidden,true);
  click('#rps-toggle');assert.equal(el('#rps-panel').hidden,false);assert.equal(el('#rps-toggle').getAttribute('aria-expanded'),'true');assert.equal(el('#rps-score').textContent,'你 0 胜，她 0 胜');
  const round=(hand,roll)=>{f.random(roll);click('#rps-'+hand);run(f,32);return [el('#rps-result').textContent,el('#rps-words').textContent,el('#rps-score').textContent,el('#follow-note').textContent];};
  assert.deepEqual(round('rock',.1),['你出石头，她出布——她赢了。','嘿嘿，我可是从来没输过哦','你 0 胜，她 1 胜','我出布，我赢啦']);
  assert.deepEqual(round('scissors',.95),['你出剪刀，她出布——你赢了。','怎么会……再来一次！','你 1 胜，她 1 胜','我出布……你赢了']);
  assert.deepEqual(round('paper',.75),['你出布，她出布——平手。','一样的！再来一次嘛','你 1 胜，她 1 胜，平手 1 次','我也出布，平手']);
  assert.deepEqual(JSON.parse(storage.get('nezuko-rps')),{you:1,her:1,draw:1});assert.deepEqual(plain(f.api.getStats().rps),{you:1,her:1,draw:1,open:true});
  // A press inside keeps it open; Esc folds it away; so does a press outside; the guide's link opens it and closes the guide.
  f.window.dispatch('pointerdown',{composedPath:()=>[el('#rps-rock'),el('#rps-panel')]});assert.equal(el('#rps-panel').hidden,false);
  f.window.dispatch('keydown',{key:'Escape'});assert.equal(el('#rps-panel').hidden,true);assert.equal(el('#rps-toggle').getAttribute('aria-expanded'),'false');
  click('#rps-toggle');f.window.dispatch('pointerdown',{composedPath:()=>[f.document.body]});assert.equal(el('#rps-panel').hidden,true);
  el('#interaction-guide').showModal();click('#rps-from-guide');assert.equal(el('#interaction-guide').open,false);assert.equal(el('#rps-panel').hidden,false);
  f.api.setActive(false);assert.equal(el('#rps-panel').hidden,true,'a suspended character folds it away');
  // The next page in this browser keeps the score; the demon Nezuko answers with little sounds.
  const again=fixture({persona:'demon',storage});await again.settle();
  again.document.querySelector('#rps-toggle').dispatch('click');assert.equal(again.document.querySelector('#rps-score').textContent,'你 1 胜，她 1 胜，平手 1 次');
  again.random(.2);again.document.querySelector('#rps-paper').dispatch('click');run(again,32);
  assert.deepEqual([again.document.querySelector('#rps-result').textContent,again.document.querySelector('#rps-words').textContent,again.document.querySelector('#follow-note').textContent],['你出布，她出剪刀——她赢了。','嗯嗯！（得意地挺起胸）','（剪刀）嗯嗯！赢！']);
});

// ---- Keeping you company while you focus ----
test('The focus timer is worked out from timestamps: what is left, a pause and a reload never depend on ticks',()=>{
  const f=fixture(),m=f.window.NezukoMotion,MIN=60000,T=1800000000000;
  assert.deepEqual([m.FOCUS_MIN,m.FOCUS_MAX,m.FOCUS_BREAK,m.FOCUS_KEEP,m.HUSH_GAP],[5,120,5,300000,5000]);
  // The minutes of a round: a whole number from 5 to 120, typed or picked.
  for(const [value,minutes] of [[25,25],['45',45],[' 5 ',5],[120,120],[4,null],[121,null],[25.5,null],['',null],['abc',null],['1e2',null],['-25',null],[null,null],[undefined,null],[NaN,null]])assert.equal(m.focusMinutes(value),minutes,JSON.stringify(value));
  const timer=m.focusStart(T,25,'focus','f_round-one');
  assert.deepEqual(plain(timer),{id:'f_round-one',kind:'focus',minutes:25,startedAt:T,pausedAt:null,pausedMs:0});
  // What is left comes from the start and the time of the look alone: a look an hour late (a tab in the background, a sleeping
  // computer) is as right as one every second.
  assert.equal(m.focusRemaining(timer,T),25*MIN);assert.equal(m.focusRemaining(timer,T+61000),25*MIN-61000);assert.equal(m.focusElapsed(timer,T+10*MIN),10*MIN);
  assert.equal(m.focusRemaining(timer,T+25*MIN-1),1);assert.equal(m.focusRemaining(timer,T+25*MIN),0);assert.equal(m.focusRemaining(timer,T+3*60*MIN),0,'never below zero, however late the look');
  assert.equal(m.focusRemaining(timer,T-5000),25*MIN,'a clock set back does not add time');
  // A pause keeps what is left, however long it lasts; resuming carries on from there.
  const paused=m.focusPause(timer,T+10*MIN);
  assert.equal(paused.pausedAt,T+10*MIN);assert.equal(timer.pausedAt,null,'the timer passed in is left as it was');
  assert.equal(m.focusRemaining(paused,T+10*MIN),15*MIN);assert.equal(m.focusRemaining(paused,T+50*MIN),15*MIN,'time stands still while paused');
  assert.equal(m.focusPause(paused,T+20*MIN),paused,'pausing twice changes nothing');
  const resumed=m.focusResume(paused,T+50*MIN);
  assert.deepEqual(plain(resumed),{...plain(timer),pausedMs:40*MIN});assert.equal(m.focusRemaining(resumed,T+50*MIN),15*MIN);assert.equal(m.focusRemaining(resumed,T+65*MIN),0);
  assert.equal(m.focusResume(resumed,T+60*MIN),resumed,'resuming a running round changes nothing');
  const twice=m.focusResume(m.focusPause(resumed,T+55*MIN),T+58*MIN);
  assert.equal(twice.pausedMs,43*MIN);assert.equal(m.focusRemaining(twice,T+58*MIN),10*MIN);
  assert.equal(m.focusPause(timer,T+25*MIN),timer,'a round that is over cannot be paused');
  // After a reload the stored round is the same round: running, paused or resumed.
  for(const state of [timer,paused,resumed,twice]){
    const restored=m.focusRestore(JSON.parse(JSON.stringify(state)),T+59*MIN);
    assert.deepEqual(plain(restored),plain(state));assert.equal(m.focusRemaining(restored,T+59*MIN),m.focusRemaining(state,T+59*MIN));
  }
  assert.equal(m.focusRemaining(m.focusRestore(JSON.parse(JSON.stringify(timer)),T+8*60*MIN),T+8*60*MIN),0,'a round that ended while the page was closed is over');
  for(const bad of [null,undefined,'text',42,[],{},{...timer,kind:'nap'},{...timer,minutes:3},{...timer,minutes:'25'},{...timer,startedAt:'now'},{...timer,startedAt:0},{...timer,startedAt:T+61000},{...timer,pausedMs:-1},{...timer,pausedMs:1.5},{...timer,pausedAt:T-1},{...timer,pausedAt:'x'},{...timer,pausedAt:undefined}])assert.equal(m.focusRestore(bad,T),null,JSON.stringify(bad));
  assert.notEqual(m.focusRestore({...timer,startedAt:T+30000},T),null,'half a minute of clock difference is tolerated');
  assert.equal(m.focusRestore({...timer,id:42},T).id,'','an odd id is dropped, the round is kept');
  // The break after a round is the same kind of timer.
  const rest=m.focusStart(T,m.FOCUS_BREAK,'break');
  assert.deepEqual(plain(rest),{id:'',kind:'break',minutes:5,startedAt:T,pausedAt:null,pausedMs:0});assert.equal(m.focusRemaining(rest,T+5*MIN),0);
  assert.deepEqual(plain(m.focusRestore(JSON.parse(JSON.stringify(rest)),T+MIN)),plain(rest));
  // The countdown shows whole seconds, rounded up: 25:00 at the start, 00:00 only when it is over.
  for(const [ms,text] of [[25*MIN,'25:00'],[25*MIN-1,'25:00'],[25*MIN-1000,'24:59'],[61000,'01:01'],[1000,'00:01'],[1,'00:01'],[0,'00:00'],[-500,'00:00'],[120*MIN,'120:00']])assert.equal(m.focusClock(ms),text,String(ms));
  // What the local service is told: the seconds really spent focusing, without the pauses, and whether the round ran to its end.
  assert.deepEqual(plain(m.focusRecord(timer,T+25*MIN+90000)),{id:'f_round-one',startedAt:T,minutes:25,focusedSeconds:1500,completed:true});
  assert.deepEqual(plain(m.focusRecord(twice,T+58*MIN)),{id:'f_round-one',startedAt:T,minutes:25,focusedSeconds:900,completed:false},'the pauses do not count');
  assert.deepEqual(plain(m.focusRecord(paused,T+40*MIN)),{id:'f_round-one',startedAt:T,minutes:25,focusedSeconds:600,completed:false});
  assert.deepEqual(plain(m.focusRecord(timer,T+4*MIN+59999)),{id:'f_round-one',startedAt:T,minutes:25,focusedSeconds:299,completed:false});
});

test('While she keeps you company she looks at you quietly: no following, no petting, pokes or flicks, only a whispered reminder now and then',()=>{
  const f=fixture(),{MotionEngine,HUSH_GAP}=f.window.NezukoMotion;
  const notices=events=>plain(events.filter(event=>event.type==='notice').map(event=>event.text));
  for(const [persona,start,hush,poked] of [['human','我陪着你，加油','嘘……先专心','被你戳到啦'],['demon','嗯！（坐好）','嘘…（摇头）','唔…']]){
    const engine=new MotionEngine(0,true,persona);let t=0,pose;
    const run=ms=>{for(const end=t+ms;t<end;t+=16)pose=engine.step(t,16);return pose;};
    const touch=name=>{engine.click(engine.zones[name].x,engine.zones[name].y,t,name);return engine.drainEvents();};
    engine.move(900,300,0,false);run(800);assert(pose.gazeLX>5,'before the round her eyes follow the pointer');
    // The round starts: her one line, once.
    engine.setFocus(true,t);
    assert.deepEqual(plain(engine.drainEvents()),[{type:'notice',text:start,ms:4200}]);
    engine.setFocus(true,t);assert.deepEqual(plain(engine.drainEvents()),[],'not again');
    run(1500);assert.equal(pose.mode,'focus');assert(Math.abs(pose.gazeLX)<.2&&Math.abs(pose.headX)<.6,'she looks straight at you: '+JSON.stringify(pose));
    // The pointer sweeps across her face and strokes her head: she keeps looking at you, no wind, no start, no petting.
    for(let x=200;x<=820;x+=62){t+=16;engine.move(x,340,t,false);}
    for(const x of [430,470,510,550,590,550,510,470,430,470,510]){t+=30;engine.move(x,93,t,false);}
    run(600);assert.equal(pose.mode,'focus');assert(Math.abs(pose.gazeLX)<.2,'she does not follow the pointer');
    assert.equal(engine.windL,0);assert.equal(engine.windR,0);assert.equal(engine.petUntil,0);
    assert.deepEqual(plain(engine.drainEvents()),[],'and says nothing about any of it');
    // A touch: her whisper, at most every HUSH_GAP. Cheeks, nose, head and ribbon alike; nothing is counted, so never a flick.
    assert.deepEqual(plain(touch('cheekLeft')),[{type:'notice',text:hush}]);
    for(const name of ['nose','cheekRight','cheekLeft','nose','cheekRight','crown','ribbon']){t+=400;assert.deepEqual(plain(touch(name)),[],name+' right after the whisper');}
    assert.deepEqual(plain(engine.pokes),[]);assert.equal(engine.restUntil,0);
    t+=HUSH_GAP;assert.deepEqual(notices(touch('crown')),[hush],'later she whispers again, for her head too');
    run(300);assert.equal(pose.mode,'focus');assert(pose.blush<.05,'no petting, no blush');
    // A click beside her still blooms, but she does not look at it.
    t+=100;engine.click(60,1400,t);assert.deepEqual(plain(engine.drainEvents()),[{type:'flower',x:60,y:1400}]);run(400);assert(Math.abs(pose.gazeLX)<.2);
    // Chatting goes on as usual, and she stays as she is: no look at the input, no nod, no line, no cues.
    engine.typing(512,900,t);engine.submit(t);engine.reply(t);assert.equal(engine.cue('tilt',t),false);
    run(500);assert.equal(pose.mode,'focus');assert.deepEqual(plain(engine.drainEvents()),[]);assert(Math.abs(pose.tilt)<.01&&Math.abs(pose.headY)<2,JSON.stringify(pose));
    // A slow breath and a blink now and then.
    let low=Infinity,high=-Infinity,blinks=0,shut=false;
    for(const end=t+20000;t<end;t+=16){pose=engine.step(t,16);low=Math.min(low,pose.scale);high=Math.max(high,pose.scale);if(pose.closed>.5&&!shut)blinks++;shut=pose.closed>.5;}
    assert(high-low>.006&&high-low<.01,'a slow breath: '+(high-low));assert(blinks>=2&&blinks<=4,'a blink now and then: '+blinks);
    // The round ends: she is as usual again.
    engine.setFocus(false,t);assert.deepEqual(plain(engine.drainEvents()),[]);
    t+=100;assert.deepEqual(notices(touch('cheekLeft')),[poked]);
    engine.move(900,300,t,false);run(900);assert.notEqual(pose.mode,'focus');assert(pose.gazeLX>5,'her eyes follow the pointer again');
    assert(Math.abs(pose.scale-1)<.001,'the breath has faded out');
  }
  // The round ran to its end: the line the page picked, a nod, then a smile, and a flurry of petals.
  const engine=new MotionEngine(0,true,'human');engine.setFocus(true,0);engine.drainEvents();engine.setFocus(false,1000);engine.focusDone('到点啦，辛苦了',1000);
  assert.deepEqual(plain(engine.drainEvents()),[{type:'notice',text:'到点啦，辛苦了',ms:5200},{type:'petals',x:512,y:94,count:12}]);
  const peak={headY:0,closed:0};for(let t=1016;t<3000;t+=16){const pose=engine.step(t,16);peak.headY=Math.max(peak.headY,pose.headY);peak.closed=Math.max(peak.closed,pose.closed);}
  assert(peak.headY>4&&peak.closed>.9,'she nods, then smiles: '+JSON.stringify(peak));
  // With the motion off: her words, nothing else; a touch does nothing, as always.
  const still=new MotionEngine(0,false,'demon');still.setFocus(true,0);
  assert.deepEqual(plain(still.drainEvents()),[{type:'notice',text:'嗯！（坐好）',ms:4200}]);
  still.click(388,401,100,'cheekLeft');assert.deepEqual(plain(still.drainEvents()),[]);
  still.setFocus(false,200);still.focusDone('嗯嗯！（拍拍你）休息…',200);assert.deepEqual(plain(still.drainEvents()),[{type:'notice',text:'嗯嗯！（拍拍你）休息…',ms:5200}]);
  // A round picked up again after a reload: no line. Switching the motion off and on keeps the round.
  const again=new MotionEngine(0,true,'human');again.setFocus(true,0,false);
  assert.deepEqual(plain(again.drainEvents()),[]);assert.equal(again.focusing,true);
  again.setEnabled(false,100);again.setEnabled(true,200);assert.equal(again.focusing,true);assert.equal(again.step(216,16).mode,'focus');
});

test('The page tells the character when a round of focus runs and when it is over, also while the character is suspended',async()=>{
  for(const [persona,start,quiet,hush,done] of [['human','我陪着你，加油','安静地陪着你','嘘……先专心','到点啦，辛苦了，起来活动一下吧'],['demon','嗯！（坐好）','……（陪着）','嘘…（摇头）','嗯嗯！（拍拍你）休息…']]){
    const f=fixture({persona});await f.settle();
    const note=f.document.querySelector('#follow-note'),effects=f.elements.get('#interaction-effects'),focus=detail=>f.window.dispatch('nezuko:focus',{detail});
    // A round starts: her line, then a status line that stays the same.
    focus({state:'on'});f.frame();
    assert.equal(note.textContent,start);assert.equal(f.canvas.dataset.focus,'on');assert.equal(f.api.getStats().focusing,true);
    run(f,4400);assert.equal(note.textContent,quiet);assert.equal(f.canvas.dataset.state,'focus');
    // Pokes on her cheek: the whisper once, no poke, no flick however many.
    const cheek=hotspot(f,'cheekLeft');f.window.dispatch('click',{detail:0,composedPath:()=>[cheek]});f.frame();
    assert.equal(note.textContent,hush);
    for(let n=0;n<6;n++){f.window.dispatch('click',{detail:0,composedPath:()=>[cheek]});run(f,300);}
    assert.equal(f.canvas.dataset.state,'focus');assert.equal(effects.children.some(node=>node.className==='flick-bang'),false);assert.equal(note.textContent,quiet);
    // Paused or ended early: she is as usual again, and says nothing.
    focus({state:'off'});run(f,300);
    assert.equal(f.canvas.dataset.focus,'');assert.notEqual(f.canvas.dataset.state,'focus');assert.notEqual(note.textContent,quiet);
    // Resumed, or picked up after a reload: quiet again, without her line.
    focus({state:'on',announce:false});run(f,200);
    assert.equal(note.textContent,quiet);assert.equal(f.canvas.dataset.focus,'on');
    // The round ran to its end: the line the page picked stays about five seconds, with petals; she nods and smiles.
    focus({state:'done',text:done});run(f,100);
    assert.equal(note.textContent,done);assert.equal(effects.children.length,12);assert.equal(f.canvas.dataset.focus,'');
    run(f,700);assert(poseOf(f).closed>.9,'she smiles: '+f.canvas.dataset.pose);
    run(f,4000);assert.equal(note.textContent,done);run(f,800);assert.notEqual(note.textContent,done);
    // A suspended character still hears it (a round ends while the page is hidden), and shows it when it is back.
    f.api.setActive(false);assert.equal(f.window.count('nezuko:focus'),1);
    focus({state:'on',announce:false});assert.equal(f.api.getStats().focusing,true);assert.equal(f.canvas.dataset.focus,'on');
    f.api.setActive(true);await f.settle();run(f,200);assert.equal(f.canvas.dataset.state,'focus');assert.equal(note.textContent,quiet);
    focus({state:'unknown'});assert.equal(f.api.getStats().focusing,true,'an unknown state changes nothing');
  }
});

test('Saying good night she looks at you quietly, then falls asleep: her eyes close, her head drops, a slow breath and no blinking; she wakes when you stay up',()=>{
  const f=fixture(),{MotionEngine}=f.window.NezukoMotion;
  const average=(engine,from,ms)=>{let sum=0,count=0,pose;for(let t=from;t<from+ms;t+=16){pose=engine.step(t,16);sum+=pose.headY;count++;}return {mean:sum/count,pose};};
  for(const persona of ['human','demon']){
    const engine=new MotionEngine(0,true,persona);let t=0,pose;
    const run=ms=>{for(const end=t+ms;t<end;t+=16)pose=engine.step(t,16);return pose;};
    const touch=name=>{engine.click(engine.zones[name].x,engine.zones[name].y,t,name);return plain(engine.drainEvents());};
    engine.move(900,300,0,false);run(800);assert(pose.gazeLX>5,'before it her eyes follow the pointer');
    // Saying it: she looks straight at you and says nothing of her own (the page gives her words).
    engine.setNight('awake',t);assert.deepEqual(plain(engine.drainEvents()),[]);
    run(1500);assert.equal(pose.mode,'night');assert(Math.abs(pose.gazeLX)<.2&&Math.abs(pose.headX)<.6,'she looks at you: '+JSON.stringify(pose));
    // The pointer sweeps across her face and strokes her head, a poke and a pat: nothing at all.
    for(let x=200;x<=820;x+=62){t+=16;engine.move(x,340,t,false);}
    for(const x of [430,470,510,550,590,550,510,470,430]){t+=30;engine.move(x,93,t,false);}
    assert.deepEqual(touch('cheekLeft'),[]);t+=300;assert.deepEqual(touch('crown'),[]);t+=300;assert.deepEqual(touch('nose'),[]);
    run(600);assert.equal(pose.mode,'night');assert(Math.abs(pose.gazeLX)<.2);
    assert.equal(engine.windL,0);assert.equal(engine.windR,0);assert.equal(engine.petUntil,0);assert.deepEqual(plain(engine.pokes),[]);
    // Chatting, typing and cues leave her as she is.
    engine.typing(512,900,t);engine.submit(t);engine.reply(t);assert.equal(engine.cue('nod',t),false);
    run(400);assert.equal(pose.mode,'night');assert.deepEqual(plain(engine.drainEvents()),[]);
    const awake=average(engine,t,8300);t+=8300;
    // Asleep: her eyes close over a couple of seconds and stay closed, her head is a little lower, she breathes slowly, no blink.
    engine.setNight('asleep',t);run(300);assert(pose.closed<.9,'her eyes close slowly: '+pose.closed);
    run(2700);assert.equal(pose.mode,'sleep');assert(pose.closed>.97,'asleep: '+pose.closed);
    const asleep=average(engine,t,8300);t+=8300;
    assert(asleep.mean>awake.mean+4,'her head drops a little: '+awake.mean+' → '+asleep.mean);
    let low=Infinity,high=-Infinity,open=0;
    for(const end=t+20000;t<end;t+=16){pose=engine.step(t,16);low=Math.min(low,pose.scale);high=Math.max(high,pose.scale);if(pose.closed<.9)open++;}
    assert.equal(open,0,'no blinking in her sleep');assert(high-low>.006,'a slow breath: '+(high-low));
    assert.deepEqual(touch('cheekRight'),[],'asleep, a touch does nothing');
    // You stay up: she wakes, opens her eyes and follows the pointer again; touches work again.
    engine.setNight('off',t);engine.move(900,300,t,false);run(1500);
    assert.notEqual(pose.mode,'sleep');assert.notEqual(pose.mode,'night');assert(pose.closed<.1,'awake: '+pose.closed);assert(pose.gazeLX>5);
    t+=100;assert(touch('cheekLeft').some(event=>event.type==='notice'),'she answers a poke again');
  }
  // With the motion off nothing moves, but sleeping is not a motion: her eyes are shut while she sleeps, open when she wakes.
  const still=new MotionEngine(0,false,'human');
  still.setNight('asleep',0);let pose=still.step(16,16);assert.equal(pose.mode,'sleep');assert.equal(pose.closed,1);
  still.setNight('off',100);pose=still.step(116,16);assert.equal(pose.mode,'paused');assert.equal(pose.closed,0);
  // Switching the motion off and on keeps her asleep; her eyes close again. An unknown state is off.
  const again=new MotionEngine(0,true,'demon');again.setNight('asleep',0);again.setEnabled(false,100);assert.equal(again.step(116,16).closed,1);
  again.setEnabled(true,200);for(let t=216;t<3500;t+=16)pose=again.step(t,16);assert.equal(pose.mode,'sleep');assert(pose.closed>.97);
  again.setNight('dreaming',3600);assert.equal(again.night,'off');
});

test('The page tells the character when she says good night, when she falls asleep and when you stay up, also while it is suspended',async()=>{
  for(const [persona,night,words,stay] of [['human','夜深了，我陪着你','晚安，今天辛苦啦。被子盖好，做个好梦。','诶？还不睡呀…那我再陪你一会儿'],['demon','嗯…（揉眼睛）','（揉揉眼睛）嗯…晚安。','唔？（揉揉眼睛）嗯…']]){
    const f=fixture({persona});await f.settle();
    const note=f.document.querySelector('#follow-note'),tell=detail=>f.window.dispatch('nezuko:night',{detail});
    // The dimmed page and its panel are the page: a click or a move there never reaches her.
    assert.equal(f.api.pointerPlace(chain(f,'section.goodnight')),'page');
    assert.equal(f.api.pointerPlace(chain(f,'p.goodnight-words','div.goodnight-panel','section.goodnight')),'page');
    tell({state:'awake'});run(f,300);
    assert.equal(f.canvas.dataset.night,'awake');assert.equal(f.canvas.dataset.state,'night');assert.equal(note.textContent,night);assert.equal(f.api.getStats().night,'awake');
    // Her words stay under the portrait for a while.
    tell({state:'awake',text:words});run(f,100);assert.equal(note.textContent,words);
    run(f,6000);assert.equal(note.textContent,words);run(f,700);assert.equal(note.textContent,night);
    // Asleep: her eyes shut, and the line says good night.
    tell({state:'asleep'});run(f,3000);
    assert.equal(f.canvas.dataset.night,'asleep');assert.equal(f.canvas.dataset.state,'sleep');assert.equal(note.textContent,'晚安……');assert(poseOf(f).closed>.95,f.canvas.dataset.pose);
    // You stay up: she wakes with a word, then she is as usual.
    tell({state:'off',text:stay});run(f,100);
    assert.equal(f.canvas.dataset.night,'');assert.equal(note.textContent,stay);
    run(f,3400);assert.notEqual(note.textContent,stay);assert.notEqual(f.canvas.dataset.state,'sleep');assert(poseOf(f).closed<.2);
    // A suspended character still hears it, and shows it when it is back.
    f.api.setActive(false);assert.equal(f.window.count('nezuko:night'),1);
    tell({state:'asleep'});assert.equal(f.api.getStats().night,'asleep');assert.equal(f.canvas.dataset.night,'asleep');
    f.api.setActive(true);await f.settle();run(f,3000);assert.equal(f.canvas.dataset.state,'sleep');assert.equal(note.textContent,'晚安……');
  }
  // When the system asks for less motion: nothing moves, but asleep her eyes are shut and the line says good night.
  const f=fixture({reduced:true});await f.settle();
  f.window.dispatch('nezuko:night',{detail:{state:'asleep'}});run(f,200);
  assert.equal(f.canvas.dataset.state,'sleep');assert.equal(poseOf(f).closed,1);assert.equal(f.document.querySelector('#follow-note').textContent,'晚安……');
  f.window.dispatch('nezuko:night',{detail:{state:'off'}});run(f,200);assert.equal(poseOf(f).closed,0);assert.equal(f.canvas.dataset.state,'paused');
});

test('Waiting for her first words she looks up with her head tilted and says so; after a while that the relay is slow; it ends with the turn',async()=>{
  for(const [persona,think,slow] of [['demon','嗯…（歪头想）','嗯…中转站…慢。还在想…'],['human','嗯……让我想想','中转站有点慢，我还在想']]){
    const f=fixture({persona});await f.settle();const note=f.document.querySelector('#follow-note'),gazeY=()=>Number(f.canvas.dataset.gaze.split(',')[1]);
    f.window.dispatch('nezuko:waiting',{detail:{on:true}});run(f,900);
    assert.equal(f.canvas.dataset.state,'think',persona);assert.equal(note.textContent,think,persona);
    assert(poseOf(f).tilt>.03,f.canvas.dataset.pose);assert(gazeY()<-3,'she looks up: '+f.canvas.dataset.gaze);
    f.window.dispatch('nezuko:slow');run(f,100);assert.equal(note.textContent,slow);
    run(f,7000);assert.equal(f.canvas.dataset.state,'slow');assert.equal(note.textContent,slow,'the status line stays on it until her words come');
    f.window.dispatch('nezuko:waiting',{detail:{on:false}});run(f,800);
    assert(!['think','slow'].includes(f.canvas.dataset.state),f.canvas.dataset.state);assert.notEqual(note.textContent,slow);
    // Keeping you company she stays as she is; a turn that ends while the character is suspended still ends her thinking.
    f.window.dispatch('nezuko:focus',{detail:{state:'on',announce:false}});f.window.dispatch('nezuko:waiting',{detail:{on:true}});run(f,900);
    assert.equal(f.canvas.dataset.state,'focus');assert(Math.abs(poseOf(f).tilt)<.03,f.canvas.dataset.pose);
    f.window.dispatch('nezuko:focus',{detail:{state:'off'}});
    f.api.setActive(false);assert.equal(f.window.count('nezuko:waiting'),1,'the waiting state is heard while suspended');
    f.window.dispatch('nezuko:waiting',{detail:{on:false}});f.api.setActive(true);await f.settle();run(f,900);
    assert(!['think','slow'].includes(f.canvas.dataset.state),f.canvas.dataset.state);
  }
});

// ---- 空闲时的小动作、页面摸头 ----
// The engine's local hour (hourNow) for a test: the instance inside character.js is made from the fixture's subclass.
const hourAt=(f,hour)=>{f.window.NezukoMotion.MotionEngine.prototype.hourNow=()=>hour;};
test('Left alone for a minute she does a little something with her own moves: by day a stretch or a look around, late at night a yawn; anything from you starts the wait again',async()=>{
  for(const [persona,stretch,look,yawn] of [['human','（伸了个懒腰）嗯——','（东张西望）你还在吗？','哈啊……有点困了'],['demon','嗯～（伸懒腰）','（东张西望）嗯？','呼啊…（揉眼睛）']]){
    const f=fixture({persona});await f.settle();hourAt(f,14);f.random(.2);
    const note=f.document.querySelector('#follow-note'),{AMBIENT_IDLE,AMBIENT_GAP}=f.window.NezukoMotion,count=()=>f.api.getStats().ambient.count,name=()=>f.api.getStats().ambient.name;
    run(f,AMBIENT_IDLE-500);assert.equal(count(),0,'not before a minute');
    // A stretch: she leans in, then smiles with her eyes closed.
    run(f,700);assert.equal(count(),1);assert.equal(name(),'stretch');assert.equal(note.textContent,stretch,persona);
    run(f,900);assert(poseOf(f).scale>1.01,f.canvas.dataset.pose);assert(poseOf(f).closed>.5,f.canvas.dataset.pose);
    // Not again for a while (AMBIENT_GAP); a key is you doing something, and the wait starts again.
    run(f,AMBIENT_GAP[0]-3000);assert.equal(count(),1,'at least AMBIENT_GAP apart');
    f.window.dispatch('keydown',{key:'a'});run(f,AMBIENT_IDLE-1000);assert.equal(count(),1,'a key starts the wait again');
    // A look around: her eyes go to one side, then the other.
    f.random(.8);run(f,1500);assert.equal(count(),2);assert.equal(name(),'look');assert.equal(note.textContent,look,persona);
    assert.equal(f.canvas.dataset.state,'search');const first=Number(f.canvas.dataset.gaze.split(',')[0]);
    run(f,1300);const second=Number(f.canvas.dataset.gaze.split(',')[0]);assert(first<-3&&second>3,f.canvas.dataset.gaze);
    // A move of the pointer stops it.
    f.window.dispatch('pointermove',{clientX:500,clientY:300,pointerType:'mouse',composedPath:()=>[]});f.window.dispatch('pointermove',{clientX:520,clientY:320,pointerType:'mouse',composedPath:()=>[]});run(f,120);
    assert.notEqual(f.canvas.dataset.state,'search');
    // Late at night: a yawn (the sleepy look), her line under the portrait.
    hourAt(f,23);const before=count();for(let t=0;t<AMBIENT_IDLE*2&&count()===before;t+=16)f.frame();
    assert.equal(name(),'yawn');run(f,120);assert.equal(note.textContent,yawn,persona);
  }
});
test('No little idle things while she keeps you company, says good night, thinks over your message, or with the motion off',async()=>{
  const {AMBIENT_IDLE}=fixture().window.NezukoMotion;
  const f=fixture();await f.settle();hourAt(f,14);const count=()=>f.api.getStats().ambient.count;
  f.window.dispatch('nezuko:focus',{detail:{state:'on',announce:false}});run(f,AMBIENT_IDLE*2);assert.equal(count(),0,'keeping you company');
  f.window.dispatch('nezuko:focus',{detail:{state:'off'}});
  f.window.dispatch('nezuko:night',{detail:{state:'awake'}});run(f,AMBIENT_IDLE*2);assert.equal(count(),0,'saying good night');
  f.window.dispatch('nezuko:night',{detail:{state:'off'}});
  f.window.dispatch('nezuko:waiting',{detail:{on:true}});run(f,AMBIENT_IDLE*2);assert.equal(count(),0,'thinking over your message');
  // Waiting is not you doing something: once it is over (no words came) she does one; her words coming in would start the wait again.
  f.window.dispatch('nezuko:waiting',{detail:{on:false}});run(f,200);assert.equal(count(),1,'and then as usual');
  f.window.dispatch('nezuko:reply');run(f,AMBIENT_IDLE-1000);assert.equal(count(),1,'her words start the wait again');
  const reduced=fixture({reduced:true});await reduced.settle();hourAt(reduced,14);run(reduced,AMBIENT_IDLE*2);assert.equal(reduced.api.getStats().ambient.count,0,'the motion is off');
});
test('The page pats her head (nezuko:pat, the quick reply 摸摸头) just like a click on her crown; when she asked for it, her happier pat',async()=>{
  for(const [persona,pet,invited,hush] of [['human','嗯嗯…再摸摸头吧','嘿嘿…最喜欢被你摸头了','嘘……先专心'],['demon','嗯嗯～','嗯嗯！（蹭蹭）','嘘…（摇头）']]){
    const f=fixture({persona});await f.settle();const note=f.document.querySelector('#follow-note');
    f.window.dispatch('nezuko:pat');run(f,120);
    assert.equal(f.canvas.dataset.state,'pet',persona);assert.equal(note.textContent,pet);
    run(f,2000);
    cue(f,'invite');run(f,1300);assert.equal(f.canvas.dataset.state,'invite');
    f.window.dispatch('nezuko:pat');run(f,120);assert.equal(f.canvas.dataset.state,'pet');assert.equal(note.textContent,invited);
    run(f,3000);
    // Keeping you company: only her whisper. Saying good night: nothing.
    f.window.dispatch('nezuko:focus',{detail:{state:'on',announce:false}});run(f,100);
    f.window.dispatch('nezuko:pat');run(f,120);assert.equal(f.canvas.dataset.state,'focus');assert.equal(note.textContent,hush);
    f.window.dispatch('nezuko:focus',{detail:{state:'off'}});f.window.dispatch('nezuko:night',{detail:{state:'awake'}});run(f,100);
    f.window.dispatch('nezuko:pat');run(f,120);assert.equal(f.canvas.dataset.state,'night');
    f.api.setActive(false);assert.equal(f.window.count('nezuko:pat'),0,'released with the other listeners');
  }
});
