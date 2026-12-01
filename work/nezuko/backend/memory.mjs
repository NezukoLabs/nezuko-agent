// 长期记忆：所有对话共用一份，只保存在本机的 data/memory.json，不进两个数据库（应用库结构仍是版本 1）。
// 读写在进程内排成一队；写入先写同目录的临时文件再改名，不会留下半截的文件。
// 每条记忆：id、内容、分类、来源方式（auto 由对话整理，manual 在记忆页手动添加，onboarding 是第一次见面时告诉她的）、来源（对话、消息、运行的标识）、创建和更新时间。
// 近况安排（event）还可以有：事情的日子 when、之后可以问一句结果的日子 followUpOn（都是本地日历的 YYYY-MM-DD）和问过的时刻 askedAt，
// 见下面“主动跟进”；没有这些的记忆（包括以前的 memory.json）照旧。
// 删除对话不删记忆：记忆是关于用户的，来源只记标识；对话删掉后记忆页显示“来源对话已删除”。
// 每轮整理出新增或修改时，页面弹一句“她记住了”，可以忘掉、改一下，还能撤销（revise、restore）；定期整理（memory-tidy.mjs）合并、更新、
// 归档后照样写在这里（tidy）。记忆多到每轮放不下时，按和这句话的相关程度挑（selectMemories）。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';

export const MEMORY_CATEGORIES = Object.freeze({ identity: '个人信息', preference: '喜好习惯', event: '近况安排', relation: '身边的人', other: '其他' });
// items 最多保存的条数；chars 每条最多的字数；promptChars 每轮带进对话的记忆最多多少字；
// extractChars 整理时交给模型的已有记忆最多多少字；operations 一次整理最多新增和修改几条（删除只限已有的记忆，不另设上限）。
export const MEMORY_LIMITS = Object.freeze({ items: 200, chars: 200, promptChars: 3000, extractChars: 8000, operations: 12 });
// 记忆整理请求的系统提示以这句开头；模拟模型靠它把整理请求和聊天请求分开，就像识别压缩摘要请求那样。
export const MEMORY_SYSTEM_PREFIX = '你负责整理祢豆子对用户的长期记忆';
const problem = (status, message) => Object.assign(new Error(message), { status });
const count = text => Array.from(text).length;
const clip = (text, max) => { const chars = Array.from(String(text ?? '')); return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join(''); };
const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : Date.now();
const pad = value => String(value).padStart(2, '0');
// 本地日历上的一天，写成 YYYY-MM-DD；不存在的日子（2月30日）不算。
const dayOf = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const dateAt = (year, month, day) => { const date = new Date(year, month - 1, day); return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null; };
const validDay = value => { const match = typeof value === 'string' ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null; return match && dateAt(Number(match[1]), Number(match[2]), Number(match[3])) ? value : null; };
// 最近更新的在前；同一毫秒里写的，按文件里的顺序，后写的在前。
export const newestFirst = items => items.map((item, index) => ({ item, index })).sort((a, b) => b.item.updatedAt - a.item.updatedAt || b.item.createdAt - a.item.createdAt || b.index - a.index).map(entry => entry.item);

// 敏感信息整条不记：后面跟着值的密码、口令、验证码；密钥和令牌；证件号、卡号、账号；看起来像密钥的长串（24 位以上连续的字母数字，
// 同时有字母和数字）；18 位身份证号；15 到 19 位的卡号；手机号。隐去密钥工具换上的“[已隐藏密钥]”也算。
// 只说到“密码”这个词（比如“在学密码学”“总忘记密码”）不算，带连字符的项目名、网址路径也不算长串。
const SENSITIVE = [
  /(密码|口令|暗号|验证码|校验码|动态码|安全码|支付码|(?<![a-z])pin\s*码?|password|passwd|passcode|cvv|cvc)\s*(是|为|叫|改成|改为|设成|设为|换成|:|：|=)/i,
  /(密钥|秘钥|私钥|令牌|api\s*key|access\s*key|secret|token)\s*(是|为|:|：|=)/i,
  /(身份证|证件|护照|通行证|驾驶证|驾照|社保|医保|银行卡|信用卡|储蓄卡|卡号|账号|帐号)\D{0,6}[A-Za-z0-9]{6,}/,
  /(?<![A-Za-z0-9])(sk|pk|rk|ghp|gho|github_pat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{8,}/,
  /(?<![A-Za-z0-9])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{24,}/,
  /(?<!\d)\d{17}[\dXx](?![\dXx])/,
  /(?<!\d)\d(?:[ -]?\d){14,18}(?!\d)/,
  /(?<!\d)1[3-9]\d{9}(?!\d)/,
  /\[已隐藏密钥\]/,
];
export const isSensitive = text => SENSITIVE.some(pattern => pattern.test(String(text ?? '')));

const readSource = value => {
  if (!value || typeof value !== 'object') return null;
  const source = Object.fromEntries(['conversationId', 'messageId', 'runId'].filter(key => typeof value[key] === 'string' && /^[-a-zA-Z0-9_]{1,128}$/.test(value[key])).map(key => [key, value[key]]));
  return source.conversationId ? source : null;
};
function readItem(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !/^m[a-z0-9]{6,32}$/.test(raw.id)) return null;
  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!content) return null;
  const createdAt = stamp(raw.createdAt), category = MEMORY_CATEGORIES[raw.category] ? raw.category : 'other';
  return { id: raw.id, content: Array.from(content).slice(0, MEMORY_LIMITS.chars).join(''), category, origin: ['manual', 'onboarding'].includes(raw.origin) ? raw.origin : 'auto', source: readSource(raw.source), createdAt, updatedAt: Number.isSafeInteger(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : createdAt, ...(category === 'event' ? eventDates(raw) : {}) };
}
// 近况安排的日子：只留合法的；followUpOn 早于 when 的不要；问过的时刻只跟着 followUpOn。没有的字段不写，以前的记忆原样不变。
function eventDates(raw) {
  const when = validDay(raw.when), followUpOn = validDay(raw.followUpOn), keep = followUpOn && !(when && followUpOn < when) ? followUpOn : null;
  const askedAt = keep && Number.isSafeInteger(raw.askedAt) && raw.askedAt > 0 ? raw.askedAt : null;
  return { ...(when ? { when } : {}), ...(keep ? { followUpOn: keep } : {}), ...(askedAt ? { askedAt } : {}) };
}
const copy = item => ({ ...item, source: item.source ? { ...item.source } : null });
// 去重时忽略空白和标点：“喜欢樱花。”和“喜欢樱花”算同一条。
const plain = text => String(text).replace(/[\s，。,.!！?？、；;：:“”"'‘’（）()]/g, '').toLowerCase();

export function createMemoryStore(file, { redact = value => String(value ?? '') } = {}) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw problem(500, '无法读取记忆文件 data/memory.json。'); }
    let data;
    try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); }
    catch { throw problem(500, '记忆文件 data/memory.json 已损坏，读不出来。可以在记忆页清空后重新开始。'); }
    const items = [], ids = new Set();
    for (const item of (Array.isArray(data?.items) ? data.items : []).map(readItem)) if (item && !ids.has(item.id)) { ids.add(item.id); items.push(item); }
    return items;
  }
  async function save(items) {
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify({ version: 1, items }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await replaceFile(temp, file);
    } catch {
      await rm(temp, { force: true });
      throw problem(500, '无法写入记忆文件 data/memory.json，请确认磁盘空间，以及文件没有被其他程序占用。');
    }
  }
  // 写入前的整理：隐去密钥，去掉换行和控制字符，再检查长度和敏感信息。
  function prepare(value) {
    const text = redact(String(value ?? '')).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return { error: '记忆内容不能为空。' };
    if (count(text) > MEMORY_LIMITS.chars) return { error: `每条记忆最多 ${MEMORY_LIMITS.chars} 个字。` };
    if (isSensitive(text)) return { error: '这条内容像是密码、密钥、证件号、卡号或手机号，为了安全不保存。' };
    return { text };
  }
  const categoryOf = value => {
    if (value === undefined || value === null || value === '') return 'other';
    if (typeof value !== 'string' || !MEMORY_CATEGORIES[value]) throw problem(400, '记忆的分类不正确。');
    return value;
  };
  const newId = items => { let id; do id = 'm' + randomBytes(4).toString('hex'); while (items.some(item => item.id === id)); return id; };
  const find = (items, id) => {
    const item = typeof id === 'string' ? items.find(entry => entry.id === id) : null;
    if (!item) throw problem(404, '这条记忆已经不在了，可能刚被删除，请刷新记忆页。');
    return item;
  };
  const store = {
    file,
    list: () => serialize(file, async () => (await load()).map(copy)),
    // 记忆页手动添加。
    add: input => serialize(file, async () => {
      const items = await load(), prepared = prepare(input?.content), category = categoryOf(input?.category);
      if (prepared.error) throw problem(400, prepared.error);
      if (items.some(item => plain(item.content) === plain(prepared.text))) throw problem(409, '已经有一条一样的记忆了。');
      if (items.length >= MEMORY_LIMITS.items) throw problem(409, `记忆已经有 ${MEMORY_LIMITS.items} 条，先删掉一些再添加。`);
      const now = Date.now(), item = { id: newId(items), content: prepared.text, category, origin: 'manual', source: null, createdAt: now, updatedAt: now };
      items.push(item); await save(items); return copy(item);
    }),
    // 记忆页修改内容或分类；来源和来源方式不变。返回改好的这条和改之前的样子（previous，撤销时放回去）。
    // 给了 when 或 followUpOn（“她记住了”里忘掉一次修改，放回原来的日子）时日子也换掉，null 是不要；没给就留着原来的。
    revise: (id, input) => serialize(file, async () => {
      const items = await load(), item = find(items, id), previous = copy(item);
      const prepared = input?.content === undefined ? { text: item.content } : prepare(input.content), category = input?.category === undefined ? item.category : categoryOf(input.category);
      if (prepared.error) throw problem(400, prepared.error);
      if (items.some(entry => entry !== item && plain(entry.content) === plain(prepared.text))) throw problem(409, '已经有一条一样的记忆了。');
      const newDates = category === 'event' && (input?.when !== undefined || input?.followUpOn !== undefined);
      const dates = newDates ? eventDates({ when: input.when, followUpOn: input.followUpOn, askedAt: input.followUpOn === item.followUpOn ? item.askedAt : null }) : null;
      const sameDates = !dates || DATE_KEYS.every(key => dates[key] === item[key]);
      if (prepared.text !== item.content || category !== item.category || !sameDates) {
        if (category !== 'event' || dates) for (const key of DATE_KEYS) delete item[key];
        Object.assign(item, { content: prepared.text, category, updatedAt: Date.now(), ...(dates || {}) });
        await save(items);
      }
      return { item: copy(item), previous };
    }),
    // 撤销：按一条记忆的快照放回去。同一个 id 还在就换成快照的样子，不在就加回来；时间、来源照快照，内容照样核对长度和敏感信息，
    // 和别的记忆一样就不放。返回放回去的这条和换掉之前的样子（原来没有就是 null）。
    restore: snapshot => serialize(file, async () => {
      const items = await load(), item = readItem(snapshot);
      if (!item) throw problem(400, '要放回去的记忆不完整。');
      const prepared = prepare(item.content); if (prepared.error) throw problem(400, prepared.error);
      item.content = prepared.text;
      const at = items.findIndex(entry => entry.id === item.id), previous = at >= 0 ? copy(items[at]) : null;
      if (items.some((entry, index) => index !== at && plain(entry.content) === plain(item.content))) throw problem(409, '已经有一条一样的记忆了。');
      if (at < 0 && items.length >= MEMORY_LIMITS.items) throw problem(409, `记忆已经有 ${MEMORY_LIMITS.items} 条，先删掉一些再添加。`);
      if (at >= 0) items[at] = item; else items.push(item);
      await save(items); return { item: copy(item), previous };
    }),
    // 从整理前的备份恢复（memory-tidy.mjs）：换成备份里的全部记忆，读不出来的条目跳过。
    replaceAll: list => serialize(file, async () => {
      const items = [], ids = new Set();
      for (const item of (Array.isArray(list) ? list : []).map(readItem)) if (item && !ids.has(item.id) && items.length < MEMORY_LIMITS.items) { ids.add(item.id); items.push(item); }
      await save(items); return items.length;
    }),
    update: async (id, input) => (await store.revise(id, input)).item,
    remove: id => serialize(file, async () => {
      const items = await load(), item = find(items, id);
      await save(items.filter(entry => entry !== item)); return copy(item);
    }),
    // 清空全部。记忆文件读不出来时也照样清空，用户已经确认过。
    clear: () => serialize(file, async () => {
      let cleared = 0; try { cleared = (await load()).length; } catch {}
      await save([]); return { cleared };
    }),
    // 应用一次整理的结果：再核对一遍当前的记忆（整理期间用户可能刚改过），重复的、敏感的、超长的、找不到的都跳过。
    // 返回实际发生的改动，供这一轮回复下面的那行小字使用。at 是这一轮对话的时间（服务的时钟），用来判断近况安排是不是已经到了该问的日子。
    // 模型标了好消息（moment）的新增和修改，改动里也带上它，application.mjs 据此记进“我们的回忆”。
    apply: (operations, { source = null, at = Date.now() } = {}) => serialize(file, async () => {
      const items = await load(), changes = [], now = Date.now(), origin = readSource(source);
      for (const operation of operations) {
        if (operation.op === 'delete') {
          const at = items.findIndex(item => item.id === operation.id); if (at < 0) continue;
          const [removed] = items.splice(at, 1); changes.push({ op: 'delete', id: removed.id, content: removed.content, category: removed.category });
          continue;
        }
        const prepared = prepare(operation.content), category = MEMORY_CATEGORIES[operation.category] ? operation.category : 'other';
        if (prepared.error) continue;
        if (operation.op === 'update') {
          const item = items.find(entry => entry.id === operation.id);
          // 近况安排的日子：这次给了就换上，没给就留着原来的；改成别的分类时去掉。
          const dates = item && category === 'event' ? eventDates({ when: operation.when || item.when, followUpOn: operation.followUpOn || item.followUpOn }) : {};
          if (!item || item.content === prepared.text && item.category === category && dates.when === item.when && dates.followUpOn === item.followUpOn) continue;
          if (items.some(entry => entry !== item && plain(entry.content) === plain(prepared.text))) continue;
          // 问过没有：可以问的日子换了，就当还没问过；没换、而且已经到了那天，说明对方又说起了这件事（比如自己说了结果），就不用再问了。
          const askedAt = !dates.followUpOn || dates.followUpOn !== item.followUpOn ? null : item.askedAt || (dates.followUpOn <= localDate(at) ? at : null);
          // 改之前的样子：页面上“她记住了”的“不对，忘掉”按它改回去。
          const before = { content: item.content, category: item.category, ...(item.when ? { when: item.when } : {}), ...(item.followUpOn ? { followUpOn: item.followUpOn } : {}) };
          for (const key of DATE_KEYS) delete item[key];
          Object.assign(item, { content: prepared.text, category, updatedAt: now, ...(origin ? { source: origin } : {}), ...dates, ...(askedAt ? { askedAt } : {}) });
          changes.push({ op: 'update', id: item.id, content: item.content, category, before, ...(operation.moment ? { moment: operation.moment } : {}) });
        } else if (operation.op === 'add') {
          if (items.length >= MEMORY_LIMITS.items || items.some(entry => plain(entry.content) === plain(prepared.text))) continue;
          const item = { id: newId(items), content: prepared.text, category, origin: 'auto', source: origin, createdAt: now, updatedAt: now, ...(category === 'event' ? eventDates(operation) : {}) };
          items.push(item); changes.push({ op: 'add', id: item.id, content: item.content, category, ...(operation.moment ? { moment: operation.moment } : {}) });
        }
      }
      if (changes.length) await save(items);
      return changes;
    }),
    // 第一次见面时告诉她的（名字、生日）：同一类的个人信息已经有一条（replace 认得出来的，比如说名字的那条）就改那一条，没有就新增；
    // 和别的记忆一字不差时就是那一条。来源方式记为 origin（onboarding）。
    remember: ({ content, category = 'identity', replace = null }, origin = 'onboarding') => serialize(file, async () => {
      const items = await load(), prepared = prepare(content), kind = categoryOf(category);
      if (prepared.error) throw problem(400, prepared.error);
      const existing = typeof replace === 'function' ? newestFirst(items).find(item => item.category === kind && replace(item.content)) : null;
      const same = items.find(item => plain(item.content) === plain(prepared.text));
      if (same && (!existing || same === existing)) return copy(same);
      const now = Date.now();
      if (existing) { for (const key of DATE_KEYS) delete existing[key]; Object.assign(existing, { content: prepared.text, origin, updatedAt: now }); }
      else {
        if (items.length >= MEMORY_LIMITS.items) throw problem(409, `记忆已经有 ${MEMORY_LIMITS.items} 条，先删掉一些再添加。`);
        items.push({ id: newId(items), content: prepared.text, category: kind, origin, source: null, createdAt: now, updatedAt: now });
      }
      if (same && existing && same !== existing) items.splice(items.indexOf(same), 1);
      await save(items);
      return copy(existing || items.at(-1));
    }),
    // 主动跟进：问过了（开场问候里问了，或者聊天的系统提示里请她问了），记下时刻；不改更新时间，记忆的先后不变。
    markAsked: (ids, at = Date.now()) => serialize(file, async () => {
      const items = await load(), wanted = new Set(Array.isArray(ids) ? ids : []); let changed = 0;
      for (const item of items) if (wanted.has(item.id) && item.followUpOn && !item.askedAt) { item.askedAt = at; changed++; }
      if (changed) await save(items);
      return changed;
    }),
    // 定期整理（memory-tidy.mjs 的 parseTidy 核对过的 plan）：再核对一遍当前的记忆（整理期间可能刚记下或改过），找不到的、内容不合格的、
    // 和别的记忆重复的跳过。合并的留下最近更新的那条（来源和 id 不变，创建时间取最早的），改成合并后的内容，其余删掉；更新的改内容和分类；
    // 归档的只限近况安排，从记忆里拿走，先交给 archive（归档文件的 add）存好再写 memory.json。一次拿走的超过 maxShare 就什么都不做。
    // 返回实际做了的：{merged:[{id,content,from}], updated:[{id,content,before}], archived:[记忆]}。
    tidy: (plan, { archive = null, at = Date.now(), maxShare = 0.6 } = {}) => serialize(file, async () => {
      const items = await load(), byId = new Map(items.map(item => [item.id, item])), gone = new Set(), done = { merged: [], updated: [], archived: [] };
      const clash = (text, own) => items.some(item => !own.includes(item) && !gone.has(item.id) && plain(item.content) === plain(text));
      for (const entry of plan?.merge || []) {
        const group = (entry.ids || []).map(id => byId.get(id)).filter(item => item && !gone.has(item.id)), prepared = prepare(entry.content);
        if (group.length < 2 || prepared.error || clash(prepared.text, group)) continue;
        const [keep, ...rest] = newestFirst(group), category = MEMORY_CATEGORIES[entry.category] ? entry.category : keep.category;
        const dated = category === 'event' ? newestFirst(group).find(item => item.when || item.followUpOn) : null, dates = dated ? eventDates(dated) : {}, from = group.map(item => item.content);
        for (const key of DATE_KEYS) delete keep[key];
        Object.assign(keep, { content: prepared.text, category, createdAt: Math.min(...group.map(item => item.createdAt)), updatedAt: at, ...dates });
        for (const item of rest) gone.add(item.id);
        done.merged.push({ id: keep.id, content: keep.content, from });
      }
      for (const entry of plan?.update || []) {
        const item = byId.get(entry.id), prepared = prepare(entry.content);
        if (!item || gone.has(item.id) || prepared.error || clash(prepared.text, [item])) continue;
        const category = MEMORY_CATEGORIES[entry.category] ? entry.category : item.category;
        if (prepared.text === item.content && category === item.category) continue;
        const before = item.content;
        if (category !== 'event') for (const key of DATE_KEYS) delete item[key];
        Object.assign(item, { content: prepared.text, category, updatedAt: at });
        done.updated.push({ id: item.id, content: item.content, before });
      }
      const archived = (plan?.archive || []).map(entry => ({ item: byId.get(entry.id), reason: String(entry.reason || '').slice(0, 60) })).filter(({ item }) => item && !gone.has(item.id) && item.category === 'event');
      if (gone.size + archived.length > Math.max(2, Math.floor(items.length * maxShare))) return { merged: [], updated: [], archived: [] };
      if (!done.merged.length && !done.updated.length && !archived.length) return done;
      if (archived.length && archive) await archive.add(archived.map(({ item, reason }) => ({ ...copy(item), archivedAt: at, ...(reason ? { reason } : {}) })));
      for (const { item } of archived) { gone.add(item.id); done.archived.push(copy(item)); }
      await save(items.filter(item => !gone.has(item.id)));
      return done;
    }),
  };
  return store;
}
const DATE_KEYS = ['when', 'followUpOn', 'askedAt'];

// ---- 每轮交给模型的时间和记忆 ----
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const localDate = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
// 本机的日期、星期、时间和时区，例如“2026年9月29日 星期二 15:04（Asia/Shanghai，UTC+08:00）”。
export function localTime(now = new Date()) {
  const offset = -now.getTimezoneOffset(), zone = `UTC${offset >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  let name = ''; try { name = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch {}
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${WEEKDAYS[now.getDay()]} ${pad(now.getHours())}:${pad(now.getMinutes())}（${name ? name + '，' : ''}${zone}）`;
}
// ---- 挑相关的记忆 ----
// 关键词：两个字的中文词（去掉含时间、数字、代词和虚字的）和英文、数字混着的单词。“喜欢”“什么”这类到处都有的词先整个去掉，
// 免得和前后的字拼出不相干的词。
const TERM_STOP = new Set(Array.from('的了是在有和要去就也都还很会能把被让给对跟与及等这那个一二两三四五六七八九十百千年月日号周星期天今明昨后前上下午晚早点分半时候最近已经正刚才再又说想做过着吧呢吗啊呀哦嘛啦我你他她它们自己'));
const TERM_COMMON = new RegExp(['为什么', '喜欢', '什么', '怎么', '没有', '可以', '觉得', '知道', '因为', '所以', '但是', '还是', '就是', '不是', '有点', '真的', '应该', '需要', '一起', '东西', '事情', '感觉', '开心', '不过', '然后', '如果', '其实', '不要', '不用', '不会', '好像', '比较'].join('|'), 'g');
const CJK = /[\u4e00-\u9fff]/;
export function termsOf(text) {
  const value = String(text ?? '').toLowerCase().replace(TERM_COMMON, ' '), terms = new Set();
  for (const word of value.match(/[a-z0-9][a-z0-9+#._-]+/g) || []) if (/[a-z]/.test(word)) terms.add(word);
  const chars = Array.from(value);
  for (let i = 0; i < chars.length - 1; i++) { const pair = chars[i] + chars[i + 1]; if (CJK.test(chars[i]) && CJK.test(chars[i + 1]) && !TERM_STOP.has(chars[i]) && !TERM_STOP.has(chars[i + 1])) terms.add(pair); }
  return terms;
}
// 一条记忆和这句话有多相关：重合的关键词（最多算 5 个，每个 3 分）加上新近程度（今天更新的 1 分，30 天前的 0.5 分，越久越少）。
export function relevanceOf(item, terms, now = Date.now()) {
  let overlap = 0; for (const term of termsOf(item.content)) if (terms.has(term)) overlap++;
  return Math.min(overlap, 5) * 3 + 1 / (1 + Math.max(0, now - item.updatedAt) / (30 * 86400000));
}
// 带进对话的记忆，最多 limit 字。放得下时全都带上，最近更新的在前（和原来一样）；放不下时按相关程度挑：个人信息（identity）总是带上，
// 其余的按 relevanceOf 从高到低放，放到字数用完为止（同分时新的先放），挑出来的仍按最近更新的在前排列。没有这句话（开场问候、记忆页）
// 时只看新近程度。已经问过后来怎么样的近况安排（主动跟进的 askedAt）在日期后面注明，免得她过几天又问一遍。纯函数，记忆页用同一个结果显示用量。
export function selectMemories(items, { message = '', limit = MEMORY_LIMITS.promptChars, now = Date.now() } = {}) {
  const entries = newestFirst(items).map(item => { const line = `- ${MEMORY_CATEGORIES[item.category] || '其他'}：${item.content}（${localDate(item.updatedAt)}${item.askedAt ? '；已经问过后来怎么样了' : ''}）`; return { item, line, size: count(line) }; });
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= limit) return { lines: entries.map(entry => entry.line), used: total, omitted: 0, picked: false };
  const terms = termsOf(message), chosen = new Set(); let used = 0;
  const take = entry => { if (used + entry.size <= limit) { chosen.add(entry); used += entry.size; } };
  for (const entry of entries) if (entry.item.category === 'identity') take(entry);
  entries.filter(entry => entry.item.category !== 'identity').map((entry, index) => ({ entry, index, score: relevanceOf(entry.item, terms, now) })).sort((a, b) => b.score - a.score || a.index - b.index).forEach(({ entry }) => take(entry));
  return { lines: entries.filter(entry => chosen.has(entry)).map(entry => entry.line), used, omitted: entries.length - chosen.size, picked: true };
}
export const memoryPromptLines = (items, limit = MEMORY_LIMITS.promptChars, { message = '', now = Date.now() } = {}) => selectMemories(items, { message, limit, now });
const MEMORY_RULES = '用户让你记住或忘掉什么时，这轮回答结束后会自动更新长期记忆，直接答应就好。密码、验证码、密钥、证件号、银行卡号、手机号这类敏感信息不会被记住，用户要你记这些时，说明为了安全不会记。';
// 每轮追加在系统提示后面的内容：当前本机时间，以及长期记忆（打开时）或记忆已关闭的说明。记忆读不出来时只给时间。
// today 是特别的日子里接在时间那一行后面的一句（special-days.mjs 的 specialDayLine，例如“今天是中秋节。”），平常的日子是空的。
// notes 是接在时间那一行下面的几行，每行一件现在的事（比如今天陪用户专注了几次）；没有时和原来一字不差。
// message 是用户这一句话：记忆多到放不下时，按和它的相关程度挑（selectMemories）。
export async function buildSystemContext({ store, enabled = true, now = new Date(), today = '', notes = [], message = '' } = {}) {
  const parts = [[`当前本机时间：${localTime(now)}。说到今天、明天、星期几、几点、还有多久这类时间时，以这个时间为准。${today}`, ...notes.filter(Boolean)].join('\n')];
  if (!enabled) return [...parts, '长期记忆已关闭：你不知道其他对话里的事，这段对话也不会被记住。用户要你记住什么时，告诉用户可以在“设置”的“记忆”页打开长期记忆。'].join('\n\n');
  let items = null; try { items = store ? await store.list() : null; } catch {}
  if (!items) return parts.join('\n\n');
  if (!items.length) return [...parts, '长期记忆：还没有关于用户的记忆。' + MEMORY_RULES].join('\n\n');
  const { lines, omitted } = selectMemories(items, { message, now: now.getTime() });
  return [...parts, [
    '关于用户的长期记忆（所有对话共用，是从之前的对话里整理的，最近更新的在前；可能已经过时，和用户现在说的不一致时，以用户现在说的为准）：',
    ...lines, ...(omitted ? [`（记忆比较多，这一轮按和这句话的相关程度挑了一部分，还有 ${omitted} 条没有列出。）`] : []),
    '自然地用上这些记忆，像老朋友那样记得就好：不要逐条复述，不要说“根据记忆”“我的记录显示”之类的话，和当前话题无关的不必提起。' + MEMORY_RULES,
  ].join('\n')].join('\n\n');
}

// ---- 主动跟进 ----
// 近况安排里到了 followUpOn 那天、还没问过的事，她会主动问一句后来怎么样了：开场问候优先问（一次只问一件），聊天时系统提示里多一行“待跟进”。
// 一天最多问 perDay 件（开场问候和聊天合起来，按 askedAt 算）；聊天里离上一次问不到 gapMs 时先不问，免得刚问完一件又问一件；
// 该问的日子过去 staleDays 天还没问到的就不问了，那时候再问显得奇怪。
export const FOLLOW_UP_LIMITS = Object.freeze({ perDay: 2, gapMs: 3 * 60 * 60 * 1000, staleDays: 7 });
const daysAfter = (now, days) => dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
// 到了该问的日子、还没问过、也还没过去太久的，最早该问的在前。
export function dueFollowUps(items, now = new Date()) {
  const today = dayOf(now), oldest = daysAfter(now, -FOLLOW_UP_LIMITS.staleDays);
  return items.filter(item => item.category === 'event' && item.followUpOn && !item.askedAt && item.followUpOn <= today && item.followUpOn >= oldest)
    .sort((a, b) => a.followUpOn.localeCompare(b.followUpOn) || a.createdAt - b.createdAt);
}
// 今天还能问的那一件；今天已经问够了，或者（gap，聊天时）刚问过不久，就是 null。
export function nextFollowUp(items, now = new Date(), { gap = false } = {}) {
  const asked = items.map(item => item.askedAt).filter(Boolean), today = dayOf(now), at = now.getTime();
  if (asked.filter(time => localDate(time) === today).length >= FOLLOW_UP_LIMITS.perDay) return null;
  if (gap && asked.some(time => at >= time && at - time < FOLLOW_UP_LIMITS.gapMs)) return null;
  return dueFollowUps(items, now)[0] || null;
}
// 给页面的：due 今天可以问了，asked 问过了，later 还没到日子；没有 followUpOn、或者过去太久没问到的是 null。
export function followUpOf(item, now = new Date()) {
  if (item.category !== 'event' || !item.followUpOn) return null;
  if (item.askedAt) return 'asked';
  if (item.followUpOn > dayOf(now)) return 'later';
  return item.followUpOn >= daysAfter(now, -FOLLOW_UP_LIMITS.staleDays) ? 'due' : null;
}
// 聊天的系统提示里那一行，和开场问候里那一条。
export const followUpLine = item => `待跟进：${item.content}（今天可以自然地问一句）。问一次就好，对方不想多说就不追问。`;
export const followUpGreetingRule = item => `这次打招呼先自然地问一句这件事后来怎么样了：${item.content}。像朋友那样随口一问（比如“周五的面试怎么样啦？”），只问这一件，不追问细节，不说“我记得”“根据记录”这类话。`;

// 整理时模型给的日子：最好是 YYYY-MM-DD；也认“10月9日”“周五”“下周”“月底”这类说法，按 now（这一轮对话的时间）换算成本地日历上的一天。认不出的是 null。
// “周五”是今天或之后最近的那个周五，“这周五”是这一周（周一开始）的，“下周五”是下一周的，“下周”是下周一；没写年份的日子已经过去两个月以上的算明年的；
// “月初”过了这个月 5 号算下个月 1 号。
const NUMBER = '[0-9０-９一二两三四五六七八九十]{1,4}';
const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function numberOf(text) {
  const value = String(text).replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (/^\d{1,4}$/.test(value)) return Number(value);
  const match = value.match(/^([一二两三四五六七八九])?(十)?([一二三四五六七八九])?$/);
  if (!value || !match) return null;
  if (!match[2]) return match[1] && !match[3] ? CN_DIGITS[match[1]] : null;
  return (match[1] ? CN_DIGITS[match[1]] : 1) * 10 + (match[3] ? CN_DIGITS[match[3]] : 0);
}
const WEEK = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
export function resolveDate(value, now = new Date()) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/g, '').replace(/^(?:在|于)/, '');
  if (!text || text.length > 24) return null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()), shift = days => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
  let match;
  if ((match = text.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?$/))) { const date = dateAt(Number(match[1]), Number(match[2]), Number(match[3])); return date ? dayOf(date) : null; }
  if ((match = text.match(new RegExp(`^(${NUMBER})(?:月|[-/.])(${NUMBER})[日号]?$`)))) {
    const month = numberOf(match[1]), day = numberOf(match[2]); if (!month || !day) return null;
    let date = dateAt(today.getFullYear(), month, day); if (!date) return null;
    if (date < shift(-60)) date = dateAt(today.getFullYear() + 1, month, day);
    return date ? dayOf(date) : null;
  }
  const relative = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3, 昨天: -1, 昨日: -1, 前天: -2 };
  if (Object.hasOwn(relative, text)) return dayOf(shift(relative[text]));
  if ((match = text.match(new RegExp(`^(${NUMBER})天(?:后|以后|之后)$`)))) { const days = numberOf(match[1]); return days && days <= 366 ? dayOf(shift(days)) : null; }
  const monday = shift(-((today.getDay() + 6) % 7)), fromMonday = days => dayOf(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + days));
  if ((match = text.match(/^(这|本|下|下下)?个?(?:周|星期|礼拜)([一二三四五六日天])?$/))) {
    const [, which = '', name] = match, weeks = which === '下' ? 7 : which === '下下' ? 14 : 0;
    if (!name) return weeks ? fromMonday(weeks) : null;
    if (!which) return dayOf(shift((WEEK[name] - today.getDay() + 7) % 7));
    return fromMonday(weeks + (WEEK[name] + 6) % 7);
  }
  if ((match = text.match(/^(这个|本|下个|下)?月(底|末|初)$/))) {
    const next = (match[1] || '').startsWith('下') || match[2] === '初' && today.getDate() > 5 ? 1 : 0;
    return dayOf(match[2] === '初' ? new Date(today.getFullYear(), today.getMonth() + next, 1) : new Date(today.getFullYear(), today.getMonth() + next + 1, 0));
  }
  if ((match = text.match(new RegExp(`^(?:下个|下)月(${NUMBER})[日号]$`)))) {
    const day = numberOf(match[1]), first = new Date(today.getFullYear(), today.getMonth() + 1, 1), date = day ? dateAt(first.getFullYear(), first.getMonth() + 1, day) : null;
    return date ? dayOf(date) : null;
  }
  if ((match = text.match(/^(今|明)?年(底|末)$/))) return dayOf(new Date(today.getFullYear() + (match[1] === '明' ? 1 : 0), 11, 31));
  return null;
}

// ---- 这一轮值不值得整理 ----
// 每轮的整理都要发一次请求（带着一千多字的整理说明、最多 8000 字的已有记忆和这一轮的原话），所以先在本地筛一下：没带附件、去掉表情和标点后
// 不超过 SMALL_TALK.chars 个字、整句都是应答、笑、寒暄、道谢这类话（“嗯”“好的”“哈哈哈”“晚安”“谢谢”“ok”“👍”）的，不整理。
// 宁可少跳过，也不漏记：说了“记住”“记一下”“忘掉”“别记”“删掉”这类话的一定整理；她紧挨着的上一条（开场问候、上一条回复、到点提醒时说的话）
// 在问对方事情时，对方的回答一定整理（“过了！”“还没呢”，连一个“嗯”都可能正是要记下的结果，好消息还会进“我们的回忆”）；不在下面这些词里的一律整理。
// 重新生成：对方的原话没变、这句话已经整理过（repeat.extracted）时不再整理。纯函数，返回 {extract, reason}：reason 是 small-talk（闲话）、
// regenerated（重新生成、整理过了）、attachments（带了附件）、asked（请她记住或忘掉）、answer（回答她的问题）、content（其余）。
export const SMALL_TALK = Object.freeze({ chars: 12, tail: 60 });
const SMALL_WORDS = ['嗯', '恩', '哦', '噢', '喔', '欧', '好的', '好滴', '好哒', '好嘞', '好叻', '好吧', '好叭', '好呀', '好啊', '好哦', '好', '行吧', '行', '可以', '收到', '了解', '明白了', '明白', '知道了', '晓得了', '懂了', '对的', '对', '是的', '是啊', '是呀', '没错', '嗯呢', '嗯哼', '嗯呐',
  '哈', '嘿', '呵', '嘻', '哼', '噗', '笑死', 'hh', 'h', '233', 'lol', 'xd', 'ok', 'okay', 'k',
  '晚安', '早安', '早上好', '早', '午安', '中午好', '下午好', '晚上好', '你好', '您好', '哈喽', '哈罗', 'hello', 'hi', '嗨', '拜拜', '再见', '拜', '886', '88', '安安', '安', '在吗', '在的', '在呢', '在',
  '谢谢你', '谢谢', '谢啦', '谢了', '多谢', '感谢', '3q', 'thx', 'thanks', 'thankyou', '辛苦了', '辛苦啦',
  '呜呜', '呜', '嘤', '哇哦', '哇', '呀', '诶', '欸', '嗷呜', '嗷', '啊', '呃', '额', '唔', '耶', '嘛', '啦', '呐', '哒', '滴', '了', '的', '呢', '吧', '哟', '喽', '咯'];
const SMALL = new RegExp(`^(?:${[...SMALL_WORDS].sort((a, b) => b.length - a.length).join('|')}|23+)+$`, 'iu');
// 请她记住或忘掉什么的说法。
const MEMORY_ASK = /记住|记一下|记下|记着|记得|别忘|忘掉|忘了吧|忘记吧|别记|不要记|不用记|不许记|删掉|删了|删除/;
// 表情、标点、符号、空白和“[捂脸]”这类方括号里的小表情：先去掉，再看剩下的字。
const DECORATION = /\[[^\]\s]{1,4}\]|[\p{Extended_Pictographic}\p{P}\p{S}\p{Z}\s\u200d\ufe0f]/gu;
// 她在问对方事情：最后一小段里有问号；或者最后一句里有“吗、要不要、是不是、有没有、怎么样、几点、多少……”这类问话的词，或者以“呢、么、嘛、没、不”
// 结尾（不写问号的问句；“么”“嘛”只看句末，免得“什么”“干嘛去了”里的字也算）。认得宽一点，宁可多整理。
const ASKING_WORDS = /吗|要不要|是不是|好不好|有没有|能不能|会不会|可不可以|怎么样|怎样|几点|几个|多少|哪里|哪儿|哪个|什么时候|为什么|为啥|谁/u;
export function asksSomething(text) {
  const tail = Array.from(String(text ?? '').trim()).slice(-SMALL_TALK.tail).join('');
  if (/[?？]/.test(tail)) return true;
  const last = tail.split(/[。！!～~…\n]+/).map(part => part.trim()).filter(Boolean).at(-1) || '';
  return ASKING_WORDS.test(last) || /(呢|么|嘛|没|没有|不)[）)\s]*$/u.test(last);
}
export function worthRemembering({ user = '', attachments = [], previous = '', repeat = null } = {}) {
  const text = String(user ?? '').trim();
  if (repeat?.extracted && String(repeat.text ?? '').trim() === text) return { extract: false, reason: 'regenerated' };
  if (Array.isArray(attachments) && attachments.length) return { extract: true, reason: 'attachments' };
  if (MEMORY_ASK.test(text)) return { extract: true, reason: 'asked' };
  if (asksSomething(previous)) return { extract: true, reason: 'answer' };
  const plain = text.replace(DECORATION, '');
  if (Array.from(plain).length <= SMALL_TALK.chars && (!plain || SMALL.test(plain))) return { extract: false, reason: 'small-talk' };
  return { extract: true, reason: 'content' };
}

// ---- 从一轮对话整理记忆 ----
export const MEMORY_EXTRACTION_PROMPT = `${MEMORY_SYSTEM_PREFIX}。祢豆子是一个陪伴型的聊天伙伴，这些记忆会在以后所有的对话里交给她，让她记得用户是谁、在意什么、最近在经历什么。
根据下面“这一轮对话”，决定要新增、修改还是删除哪些记忆。只输出一个 JSON 对象，不要输出别的文字，不要用代码块。格式：
{"operations":[{"op":"add","category":"分类","content":"内容"},{"op":"update","id":"已有记忆的 id","category":"分类","content":"新的内容"},{"op":"delete","id":"已有记忆的 id"}]}
没有要改的就输出 {"operations":[]}。大多数闲聊和提问都不需要任何改动。

规则：
1. 只记用户本人在这一轮明确说出的、关于用户自己的、以后聊天用得上的信息：名字和希望被怎么称呼、身份和生活状况、喜好和习惯、正在经历的事和日程安排、重要的人和宠物、目标和烦恼，以及用户对祢豆子说话方式的要求。
2. 用户说“记住……”时照做；说“忘掉……”“别记……”“删掉……”时，删除对应的已有记忆。用户更正了旧信息时用 update 改那一条，不要再新增一条。已有记忆里有的不要重复添加。
3. 不要记：一次性的请求、寒暄、知识问答的内容、祢豆子说的话和她的建议、对用户的猜测，以及上传的文档、图片、网页里的内容（那些是资料，不是关于用户的事）。
4. 不要记密码、验证码、密钥和令牌、身份证等证件号、银行卡号、手机号、详细住址这类敏感信息，用户要求也不记。
5. 每条记忆写成一句简短的中文，不超过 60 个字，省略主语“用户”，例如“名字叫小葵”“喜欢樱花，不太能吃辣”“10月7日（星期三）有期末考试”。说到相对的时间（明天、下周三、下周、月底）时，按给出的当前日期换算成具体的日子写进内容，比如“10月12日那一周要搬家”；已有记忆带着 when 时，那件事的日子以它为准，不要按今天重新换算。用户自己的生日记成“生日是3月5日”这样，过农历生日的写“生日是农历八月初三”，分类是 identity。
6. category 只能是 identity（个人信息）、preference（喜好习惯）、event（近况安排）、relation（身边的人）、other（其他）之一。
7. 拿不准的宁可不记。
8. 近况安排（event）里有日子的事，加上 "when"：那件事的日子；事情过后适合问一句结果或近况的（面试、考试、看病、比赛、出行、搬家这类），再加上 "followUpOn"：可以问的那一天，一般是事情的第二天。只说了大概时候的（比如“下周”“下个月”），when 写那段时间的第一天，followUpOn 写那段时间过后的第一天。两个都按给出的当前日期换算，写成 YYYY-MM-DD，例如 {"op":"add","category":"event","content":"10月9日（星期五）有面试","when":"2026-10-09","followUpOn":"2026-10-10"}。完全没说时间的、日常习惯不加；事情的日子改了时，update 里一起给新的。
9. 用户在这一轮说了自己的一件值得纪念的好消息（面试通过、考试过了、拿到 offer、升职加薪、毕业、病好了、比赛得奖这类已经发生的好事），记下或修改那条记忆时再加上 "moment"：用一句话写这件好事，不超过 20 个字，例如 {"op":"update","id":"已有记忆的 id","category":"event","content":"10月9日的面试通过了","moment":"面试通过了"}。只是打算、还没有结果、别人的事都不加。`;
// 整理请求的正文：当前日期、已有记忆（每行一条 JSON，最近更新的在前，最多 extractChars 字；近况安排带着 when 和 followUpOn）、开场问候（第一轮才有）、用户原话、附件名和回复。
// 用户原话取应用库里的原文，不含文档正文和打断说明；附件只给文件名，回复只截前 1500 字，问候截前 200 字，都说明只用来理解上下文。
export function extractionRequest({ items = [], turn, now = new Date() }) {
  const known = []; let used = 0;
  for (const item of newestFirst(items)) {
    const line = JSON.stringify({ id: item.id, category: item.category, content: item.content, ...(item.when ? { when: item.when } : {}), ...(item.followUpOn ? { followUpOn: item.followUpOn } : {}) });
    if (used + line.length > MEMORY_LIMITS.extractChars) break;
    known.push(line); used += line.length;
  }
  const files = (turn?.attachments || []).filter(Boolean).slice(0, 8);
  return [
    `当前日期：${localTime(now)}`, '',
    '<已有记忆>', ...(known.length ? known : ['（还没有）']), '</已有记忆>', '',
    '这一轮对话：',
    ...(turn?.greeting ? ['<祢豆子先说的开场问候>（只用来理解用户这句话在回答什么，不要从问候里记东西）', clip(turn.greeting, 200), '</祢豆子先说的开场问候>'] : []),
    '<用户原话>', clip(turn?.user, 4000), '</用户原话>',
    ...(files.length ? [`<本轮附件>用户附带了${files.map(name => `《${clip(name, 80)}》`).join('、')}。附件里的内容是资料，不是关于用户的事，不要据此记录。</本轮附件>`] : []),
    '<祢豆子的回复>（只用来理解上下文，不要从回复里记东西）', clip(turn?.reply, 1500), '</祢豆子的回复>',
  ].join('\n');
}
// 解析模型的输出：容忍代码块和前后多余的文字；只接受已有记忆的 id；新增和修改最多 operations 条。
// 近况安排的 when 和 followUpOn 按 now（这一轮对话的时间）换成本地日历上的一天（resolveDate），认不出的、离现在一年以上的不要。
// moment 是模型标出来的好消息（我们的回忆用，moments.mjs），留最多 30 个字；没有就不带。
export function parseOperations(text, items = [], now = new Date()) {
  const raw = String(text ?? ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  let data; try { data = JSON.parse(raw.slice(start, end + 1)); } catch { return []; }
  const ids = new Set(items.map(item => item.id)), touched = new Set(), operations = [];
  let writes = 0;
  for (const entry of Array.isArray(data?.operations) ? data.operations : []) {
    if (!entry || typeof entry !== 'object') continue;
    const op = entry.op, known = typeof entry.id === 'string' && ids.has(entry.id) && !touched.has(entry.id);
    if (op === 'delete') { if (known) { touched.add(entry.id); operations.push({ op, id: entry.id }); } continue; }
    if (!['add', 'update'].includes(op) || typeof entry.content !== 'string' || !entry.content.trim() || writes >= MEMORY_LIMITS.operations) continue;
    const category = MEMORY_CATEGORIES[entry.category] ? entry.category : 'other', dates = category === 'event' ? datesOf(entry, now) : {};
    const moment = typeof entry.moment === 'string' && entry.moment.trim() ? { moment: Array.from(entry.moment.replace(/\s+/g, ' ').trim()).slice(0, 30).join('') } : {};
    if (op === 'update') { if (!known) continue; touched.add(entry.id); operations.push({ op, id: entry.id, content: entry.content, category, ...dates, ...moment }); }
    else operations.push({ op, content: entry.content, category, ...dates, ...moment });
    writes++;
  }
  return operations;
}
function datesOf(entry, now) {
  const near = day => day && day >= daysAfter(now, -366) && day <= daysAfter(now, 366) ? day : null;
  return eventDates({ when: near(resolveDate(entry.when, now)), followUpOn: near(resolveDate(entry.followUpOn, now)) });
}
// 整理一轮：读已有记忆 → 请模型输出改动 → 校验 → 写入。返回实际发生的改动；没有改动时返回空数组。
// complete 是执行后端的一次性文字请求；signal 中止时（服务停止、关掉记忆、清空记忆）不再写入。
export async function extractMemories({ store, complete, turn, source, now = new Date(), signal }) {
  const items = await store.list();
  const { text } = await complete({ systemPrompt: MEMORY_EXTRACTION_PROMPT, prompt: extractionRequest({ items, turn, now }), maxTokens: 1024, signal });
  const operations = parseOperations(text, items, now);
  if (!operations.length || signal?.aborted) return [];
  return store.apply(operations, { source, at: now.getTime() });
}
