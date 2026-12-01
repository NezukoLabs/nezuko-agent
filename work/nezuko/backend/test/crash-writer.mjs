import { HistoryStore } from './legacy-history-helper.mjs';
import { readConfig } from '../config.mjs';
const [dbPath,configPath,id]=process.argv.slice(2);
const store=new HistoryStore(dbPath),config=await readConfig(configPath);
const client=await store.client(id,config,{create:true,title:'进程中断前的问题'});
let scheduled=false;
await client.prompt('SLOW',{onText:()=>{if(!scheduled){scheduled=true;setTimeout(()=>process.exit(0),80);}}});
