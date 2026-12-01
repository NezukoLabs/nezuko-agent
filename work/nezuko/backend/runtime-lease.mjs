import { openSync,readFileSync,writeFileSync,closeSync,unlinkSync,mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
export function acquireRuntimeLease(file){
  mkdirSync(path.dirname(file),{recursive:true});const instanceId=randomUUID();
  for(let attempt=0;attempt<3;attempt++){
    try{const fd=openSync(file,'wx');try{writeFileSync(fd,JSON.stringify({pid:process.pid,instanceId}));}finally{closeSync(fd);}return()=>{try{const saved=JSON.parse(readFileSync(file,'utf8'));if(saved.instanceId===instanceId)unlinkSync(file);}catch{}};}
    catch(error){if(error.code!=='EEXIST')throw error;let previous;try{previous=JSON.parse(readFileSync(file,'utf8'));}catch{throw new Error('应用历史锁无法确认，请先停止旧服务。');}
      let alive=true;try{process.kill(previous.pid,0);}catch(failure){if(failure.code==='ESRCH')alive=false;}
      if(alive)throw new Error('应用历史已被另一服务使用，请先停止旧服务。');
      try{unlinkSync(file);}catch(failure){if(failure.code!=='ENOENT')throw failure;}
    }
  }
  throw new Error('无法取得应用历史的独占运行锁。');
}
