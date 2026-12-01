// 命令行管理网页版的登录账号：在运行后台的这台机器上直接改 data/auth.sqlite，服务开着、关着都可以（开着的服务下一个请求就按新数据办）。
// 第一个管理员就是在这里加的：node accounts.mjs add-admin 13812345678，再 node accounts.mjs invite 13812345678，把邀请码交给自己去登录。
// 之后加人、生成邀请码、踢设备一般在网页的后台做；这里留着给没有管理员能登录时救急。规则和网页后台一样（见 auth.mjs），最后一个管理员停用不了。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAuth } from './auth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const USAGE = `用法（在应用文件夹里运行，服务开着、关着都可以）：
  node accounts.mjs add-admin <手机号> [--note 备注]   添加管理员（号码已经在白名单里时，把它设为管理员）
  node accounts.mjs add <手机号> [--note 备注]         添加普通账号
  node accounts.mjs invite <手机号>                    生成邀请码并打印出来：7 天内有效，用一次就作废，之前没用掉的同时作废
  node accounts.mjs list                               列出白名单里的账号
  node accounts.mjs disable <手机号>                   停用，同时踢掉这个号码的所有设备
  node accounts.mjs enable <手机号>                    重新启用（要登录的话再生成一个邀请码）
  node accounts.mjs kick <手机号>                      踢掉这个号码的所有设备（之后要用新的邀请码登录）
可选：--data <文件夹>   账号数据所在的 data 文件夹，默认是应用文件夹里的 data`;
const pad = value => String(value).padStart(2, '0');
const when = ms => { const date = new Date(ms); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`; };
const failure = message => Object.assign(new Error(message), { status: 400 });

// argv：命令和参数（不含 node 和脚本名）。print 收每一行输出。返回退出码。clock 只给测试用。
export async function runAccounts(argv, { dataDir = path.join(here, 'data'), print = console.log, clock } = {}) {
  const words = [], options = {};
  for (let index = 0; index < argv.length; index++) {
    const word = String(argv[index]);
    if (!word.startsWith('--')) { words.push(word); continue; }
    if (!['--note', '--data'].includes(word) || argv[index + 1] === undefined) throw failure(`不认识的选项：${word}\n${USAGE}`);
    options[word.slice(2)] = String(argv[++index]);
  }
  const [command, phone, extra] = words;
  const needsPhone = ['add-admin', 'add', 'invite', 'disable', 'enable', 'kick'].includes(command);
  if (!command || !needsPhone && command !== 'list' || needsPhone && !phone || extra !== undefined || command === 'list' && phone !== undefined) { print(USAGE); return command ? 1 : 0; }
  const auth = openAuth({ dbPath: path.join(options.data ? path.resolve(options.data) : dataDir, 'auth.sqlite'), ...(clock ? { clock } : {}) });
  try {
    const find = () => { const account = auth.findByPhone(phone); if (!account) throw failure(`白名单里没有这个号码：${phone}`); return account; };
    if (command === 'add-admin' || command === 'add') {
      const existing = auth.findByPhone(phone), role = command === 'add-admin' ? 'admin' : 'user';
      if (existing && role === 'admin' && existing.role !== 'admin') {
        auth.setRole(existing.id, 'admin');
        print(`已把 ${existing.phone} 设为管理员。${existing.disabled ? '它现在是停用的，先 node accounts.mjs enable ' + existing.phone + ' 再登录。' : ''}`);
        return 0;
      }
      if (existing && existing.role === role) { print(`${existing.phone} 已经在白名单里了（${role === 'admin' ? '管理员' : '普通账号'}）。`); return 0; }
      const account = auth.addAccount({ phone, note: options.note || '', role });
      print(`已添加${role === 'admin' ? '管理员' : '普通账号'}：${account.phone}${account.note ? '（' + account.note + '）' : ''}。`);
      print(`下一步：node accounts.mjs invite ${account.phone}，把手机号和邀请码交给${role === 'admin' ? '自己' : '对方'}去登录。`);
      return 0;
    }
    if (command === 'invite') {
      const account = find(), invite = await auth.issueInvite(account.id, { by: 'cli' });
      print(`已为 ${account.phone} 生成邀请码：${invite.code}`);
      print(`有效期到 ${when(invite.expiresAt)}（${auth.inviteDays} 天），只能用一次；这个号码之前没用掉的邀请码已经作废。`);
      return 0;
    }
    if (command === 'list') {
      const accounts = auth.listAccounts();
      if (!accounts.length) { print('白名单里还没有号码。先运行 node accounts.mjs add-admin <手机号>。'); return 0; }
      print(`白名单里有 ${accounts.length} 个手机号：`);
      for (const account of accounts) {
        const parts = [account.phone, account.role === 'admin' ? '管理员' : '普通账号', account.disabled ? '已停用' : '正常', `${account.devices} 台设备`, account.lastLoginAt ? '最近登录 ' + when(account.lastLoginAt) : '还没登录过'];
        if (account.invite) parts.push(`有邀请码没用，${when(account.invite.expiresAt)} 前有效`);
        if (account.note) parts.push('备注：' + account.note);
        print('  ' + parts.join('  '));
      }
      return 0;
    }
    if (command === 'disable') { const account = find(), dropped = auth.setDisabled(account.id, true); print(`已停用 ${account.phone}，踢掉了 ${dropped.length} 台设备。`); return 0; }
    if (command === 'enable') { const account = find(); auth.setDisabled(account.id, false); print(`已启用 ${account.phone}。要登录的话，再运行 node accounts.mjs invite ${account.phone}。`); return 0; }
    const account = find(), dropped = auth.kickAccount(account.id);
    print(`已踢掉 ${account.phone} 的 ${dropped.length} 台设备，之后要用新的邀请码登录。`);
    return 0;
  } finally { auth.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAccounts(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error(error.status ? error.message : '没有完成：' + String(error?.message || error));
    process.exitCode = 1;
  });
}
