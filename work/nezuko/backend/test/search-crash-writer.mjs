import { ApplicationService } from '../application.mjs';
import { createDefaultRegistry } from '../backends/index.mjs';
import { readConfig } from '../config.mjs';
const [nativePath,appPath,configPath,id]=process.argv.slice(2);
const service=new ApplicationService({appPath,registry:createDefaultRegistry({nativeDbPath:nativePath})});
const save=service.store.saveSearch.bind(service.store);let pending=false;
service.store.saveSearch=(run,search)=>{save(run,search);if(search.status==='searching'&&!pending){pending=true;setTimeout(()=>process.exit(0),100);}};
await service.run({conversationId:id,requestId:'search_crash_request_12345678',message:'请联网核实 SEARCH_SLOW',searchEnabled:true,config:await readConfig(configPath)});
