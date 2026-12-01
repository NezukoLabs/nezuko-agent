import { ApplicationService } from '../application.mjs';
import { createDefaultRegistry } from '../backends/index.mjs';
import { readConfig } from '../config.mjs';
const [nativePath,appPath,configPath,id]=process.argv.slice(2);
const service=new ApplicationService({appPath,registry:createDefaultRegistry({nativeDbPath:nativePath})});
let scheduled=false;
await service.run({conversationId:id,requestId:'crash_request_123456789',message:'SLOW',config:await readConfig(configPath),onEvent:event=>{if(event.type==='delta'&&!scheduled){scheduled=true;setTimeout(()=>process.exit(0),120);}}});
