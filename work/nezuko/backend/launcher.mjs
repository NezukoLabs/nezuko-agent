import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, copyFileSync, openSync, closeSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ID, readConfig } from './config.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
const configFile=path.join(root,'config.env');
const action=process.argv[2]||'start',noOpen=process.argv.includes('--no-open');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function recordedPort(){try{const record=JSON.parse(readFileSync(path.join(root,'.runtime','instance.json'),'utf8'));return record.app===APP_ID&&Number.isInteger(record.port)&&record.port>0&&record.port<65536?record.port:null;}catch{return null;}}
async function status(url){try{const res=await fetch(`${url}/api/status`,{signal:AbortSignal.timeout(800)});return await res.json();}catch{return null;}}
function open(program,args){const child=spawn(program,args,{cwd:root,detached:true,stdio:'ignore',windowsHide:program!=='notepad.exe'});child.on('error',()=>console.error('无法打开窗口，请手动打开。'));child.unref();}
// 停止服务的凭据：有登录以后的服务用它启动时写在 .runtime/maintenance.json 里的维护令牌（只有这台机器上读得到）；
// 登录功能以前的旧版服务还在 /api/status 里给令牌。
function stopCredential(current,port){
  if(typeof current.csrfToken==='string'&&current.csrfToken)return {'X-Nezuko-Token':current.csrfToken};
  try{const record=JSON.parse(readFileSync(path.join(root,'.runtime','maintenance.json'),'utf8'));if(record.app===APP_ID&&record.port===port&&/^[a-f0-9]{64}$/.test(record.token))return {'X-Nezuko-Maintenance':record.token};}catch{}
  throw new Error('找不到这个服务的维护令牌（.runtime/maintenance.json），没法停止它；可以在任务管理器里结束 node.exe。');
}
try{
  if(!existsSync(configFile))copyFileSync(path.join(root,'config.env.example'),configFile);
  if(action==='config'){open('notepad.exe',[configFile]);}
  else if(action==='stop'){
    let port=recordedPort();
    if(!port){try{port=(await readConfig(configFile)).port;}catch{port=4319;}}
    const url=`http://127.0.0.1:${port}`,current=await status(url);
    if(!current)console.log('祢豆子服务已经停止。');
    else{
      if(current.app!==APP_ID)throw new Error(`端口 ${port} 不是祢豆子服务，未执行停止操作。`);
      const result=await fetch(`${url}/api/shutdown`,{method:'POST',headers:{'Content-Type':'application/json',...stopCredential(current,port)},body:'{}',signal:AbortSignal.timeout(3000)});
      if(!result.ok)throw new Error('服务未接受停止请求。');
      let stopped=false;for(let n=0;n<30;n++){await sleep(100);if(!(await status(url))){stopped=true;break;}}
      if(!stopped)throw new Error('服务仍未退出，请稍后再次停止。');
      console.log('祢豆子服务已停止。');
    }
  }
  else{
    const config=await readConfig(configFile),url=`http://127.0.0.1:${config.port}`;
    let current=await status(url);
    if(current&&current.app!==APP_ID)throw new Error(`端口 ${config.port} 已被其他程序使用，请在 config.env 中修改 PORT。`);
    if(action==='start'){
      const [major,minor]=process.versions.node.split('.').map(Number);
      if(major<22||(major===22&&minor<19))throw new Error('需要 Node.js 22.19 或更新版本。');
      if(!current){
        const previousPort=recordedPort();
        if(previousPort&&previousPort!==config.port&&(await status(`http://127.0.0.1:${previousPort}`))?.app===APP_ID)throw new Error(`原端口 ${previousPort} 的服务仍在运行，请先双击“停止祢豆子.cmd”，再启动。`);
        if(!existsSync(path.join(root,'node_modules','@earendil-works','pi-agent-core')))throw new Error('缺少后端依赖，请恢复完整应用文件夹。');
        const runtime=path.join(root,'.runtime');mkdirSync(runtime,{recursive:true});
        const log=openSync(path.join(runtime,'server.log'),'a');
        let spawnError;
        const child=spawn(process.execPath,[path.join(root,'server.mjs')],{cwd:root,detached:true,stdio:['ignore',log,log],windowsHide:true});child.on('error',error=>{spawnError=error;});child.unref();closeSync(log);
        writeFileSync(path.join(runtime,'instance.json'),JSON.stringify({app:APP_ID,pid:child.pid,port:config.port,startedAt:new Date().toISOString()},null,2));
        for(let n=0;n<60;n++){await sleep(200);if(spawnError)throw new Error('无法启动 Node.js 后台服务。');current=await status(url);if(current?.app===APP_ID)break;}
        if(current?.app!==APP_ID)throw new Error('服务未能启动，请查看 .runtime/server.log。');
      }
      console.log(`祢豆子已启动：${url}`);
      if(!config.ready)console.log('请双击“配置接口.cmd”，填写 API_KEY 并保存。');
      if(!noOpen)open('rundll32.exe',['url.dll,FileProtocolHandler',url]);
    }else throw new Error('未知启动参数。');
  }
}catch(error){console.error(error.message);process.exitCode=1;}
