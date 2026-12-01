import { mkdir,mkdtemp,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockProvider } from './mock-provider.mjs';
import { createNezukoServer } from '../server.mjs';
const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'tmp');await mkdir(root,{recursive:true});
const directory=await mkdtemp(path.join(root,'ui-')),configPath=path.join(directory,'config.env');
const mock=createMockProvider();await new Promise(resolve=>mock.server.listen(0,'127.0.0.1',resolve));
await writeFile(configPath,`API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\n`);
const app=createNezukoServer({configPath,indexPath:fileURLToPath(new URL('../../../../outputs/祢豆子Agent.html',import.meta.url))});
await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));await app.ready;
// 页面要登录：打印一个管理员的手机号和邀请码，打开页面后用它登录。
const admin=app.auth.addAccount({phone:'13800138000',role:'admin',note:'预览'}),invite=await app.auth.issueInvite(admin.id);
console.log(JSON.stringify({url:`http://127.0.0.1:${app.address().port}`,fixture:directory,login:{phone:admin.phone,code:invite.code}}));
async function stop(){app.closeAllConnections();await new Promise(resolve=>app.close(resolve));await app.historyClosed;mock.server.closeAllConnections();await new Promise(resolve=>mock.server.close(resolve));}
process.once('SIGINT',()=>{void stop();});
