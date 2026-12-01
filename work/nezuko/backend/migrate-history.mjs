import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppHistoryStore } from './app-history.mjs';
import { createDefaultRegistry } from './backends/index.mjs';
import { importNativeHistory } from './migration.mjs';
import { acquireRuntimeLease } from './runtime-lease.mjs';
import { createRedactor } from './secrets.mjs';

export async function migrateHistory({nativePath,appPath}){
  if(path.resolve(nativePath)===path.resolve(appPath))throw new Error('数据库路径必须分离');
  const release=acquireRuntimeLease(appPath+'.lock');
  const store=new AppHistoryStore(appPath,{redact:createRedactor()}),registry=createDefaultRegistry({nativeDbPath:nativePath});
  try{const report=await importNativeHistory({store,registry});return {ok:report.failures===0,...report,applicationConversations:store.sql('SELECT COUNT(*) AS n FROM conversations').get().n,applicationMessages:store.sql('SELECT COUNT(*) AS n FROM messages').get().n};}
  finally{await registry.close();store.close();release();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);const nativePath=args[args.indexOf('--native')+1],appPath=args[args.indexOf('--app')+1];
  if(!args.includes('--native')||!args.includes('--app')){console.error(JSON.stringify({ok:false,code:'EXPLICIT_DATABASE_PATHS_REQUIRED'}));process.exitCode=1;}
  else migrateHistory({nativePath:path.resolve(nativePath),appPath:path.resolve(appPath)}).then(report=>{console.log(JSON.stringify(report));if(!report.ok)process.exitCode=1;}).catch(()=>{console.error(JSON.stringify({ok:false,code:'MIGRATION_FAILED_NO_CONTENT_LOGGED'}));process.exitCode=1;});
}
