import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createMockProvider } from './mock-provider.mjs';
import { createNezukoServer } from '../server.mjs';
const tmp=new URL('./tmp/official-preview/',import.meta.url);await mkdir(tmp,{recursive:true});
const mock=createMockProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));
const configPath=fileURLToPath(new URL('config.env',tmp));
await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\n`);
const app=createNezukoServer({configPath,indexPath:fileURLToPath(new URL('../../../../outputs/祢豆子Agent.html',import.meta.url))});
// 页面要登录：每次启动给预览用的管理员生成一个新的邀请码，和地址一起打印出来。
const admin=app.auth.findByPhone('13800138000')||app.auth.addAccount({phone:'13800138000',role:'admin',note:'预览'}),invite=await app.auth.issueInvite(admin.id);
app.listen(4320,'127.0.0.1',()=>console.log(`MOCK PREVIEW ONLY http://127.0.0.1:4320  登录：${admin.phone} / ${invite.code}`));
process.on('SIGINT',()=>{app.closeAllConnections();mock.server.closeAllConnections();app.close();mock.server.close();});
