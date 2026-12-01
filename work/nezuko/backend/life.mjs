// 她自己的小日子：每天一两件月下小屋里的小事（比如“院子里的绣球开了”“试着做了糖渍梅子，有点酸”），和季节、当天的天气、时间段、当前人设对得上：
// 人类时期是家里的日常，鬼时期像小孩子（在箱子里打盹、追了一只蝴蝶）。只写她自己的事，不写对方，轻松温暖，和最近 7 天的不重复。
// 每天第一次需要时（当天第一次开场问候或第一次聊天）用执行后端的一次性请求（adapter.complete）生成，按人设一天一份，之后一整天都用这一份；
// 存在 data/life.json（和 memory.json 一样：进程内排成一队，先写同目录的临时文件再改名），不进数据库。
// 聊天的系统提示里一行“你今天的小日子”，开场问候一天最多一次从这里说起，写那一天的日记时也带上；她在问候或回复里说过了就记下来，之后只在对方问起时再说。
// 这里放季节和时间段、提示词、对输出的整理、存储和“说过没有”的认法；什么时候生成、怎么用由 application.mjs 决定。开关是 config.env 的 HER_LIFE（默认开）。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { systemPromptFor, personaOf } from './persona.mjs';
import { isSensitive } from './memory.mjs';
import { weatherWord } from './weather.mjs';

// 生成请求的系统提示以这句开头；模拟模型靠它把这种请求和聊天请求分开，就像识别开场问候的请求那样。
export const LIFE_SYSTEM_PREFIX = '这一次是写你自己今天的小日子';
// items：每天最多几件；itemChars：每件最多多少字；keepDays：文件里最多留多少天；recentDays：生成时交给模型的最近几天；memoryChars：一起交给模型的记忆最多多少字；
// maxTokens、timeoutMs：输出上限和最多等多久（和开场问候一样，ZeoAPI 的首字常要十几秒）；retryMs：没写成以后多久内不再试；
// greetingWaitMs：开场问候时等它写好最多等多久（等不到这次问候就不带，写好的留给下一次）；greetingShare：每天第一次能用上它的开场问候，
// 有多大的机会就从这里说起（一天只掷一次，所以一天最多一次）。
export const LIFE_LIMITS = Object.freeze({ items: 2, itemChars: 30, keepDays: 30, recentDays: 7, memoryChars: 600, maxTokens: 400, timeoutMs: 25000, retryMs: 10 * 60 * 1000, greetingWaitMs: 8000, greetingShare: 0.4 });
const pad = value => String(value).padStart(2, '0');
const dayOf = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const chars = text => Array.from(String(text || ''));
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const dateText = day => { const [year, month, date] = day.split('-').map(Number), at = new Date(year, month - 1, date); return `${month}月${date}日 ${WEEKDAYS[at.getDay()]}`; };

// ---- 季节、时间段和天气 ----
// 季节按本机的月份（北半球）：3–5 月春天，6–8 月夏天，9–11 月秋天，12–2 月冬天；再分上中下旬，例如“10月上旬，秋天”。
export function seasonOf(now = new Date()) {
  const month = now.getMonth() + 1, day = now.getDate();
  const season = month >= 3 && month <= 5 ? '春天' : month >= 6 && month <= 8 ? '夏天' : month >= 9 && month <= 11 ? '秋天' : '冬天';
  return { season, text: `${month}月${day <= 10 ? '上旬' : day <= 20 ? '中旬' : '下旬'}，${season}` };
}
// 一天里的时候，按本机的钟点：凌晨（0–5 点）、早上（5–9）、上午（9–12）、中午（12–14）、下午（14–18）、傍晚（18–20）、晚上（20–24）。
const PARTS = [[5, 'dawn', '凌晨'], [9, 'morning', '早上'], [12, 'forenoon', '上午'], [14, 'noon', '中午'], [18, 'afternoon', '下午'], [20, 'dusk', '傍晚'], [24, 'evening', '晚上']];
export function partOfDay(now = new Date()) { const hour = now.getHours(), [, id, label] = PARTS.find(([end]) => hour < end); return { id, label, clock: `${pad(hour)}:${pad(now.getMinutes())}` }; }
// 交给模型的天气：今天的天气和最高最低温，例如“小雨，15℃ 到 19℃”。report 是 weather.mjs 查到的；没有就是空的。
export function lifeWeather(report) {
  if (!report?.today) return '';
  const word = weatherWord(report.today.code) || weatherWord(report.current?.code);
  return `${word ? word + '，' : ''}${Math.round(report.today.min)}℃ 到 ${Math.round(report.today.max)}℃`;
}

// ---- 提示词 ----
// now：生成的时刻（服务的时钟）；weather：lifeWeather 给的说法；recent：最近几天的小日子 [{date, items}]，要她换不一样的；
// memories：关于对方的记忆（diary.mjs 的 diaryMemories），只用来避免矛盾，没有就不带。
export function lifeRequest({ persona, now = new Date(), weather = '', recent = [], memories = '' } = {}) {
  const demon = personaOf(persona) === 'demon', season = seasonOf(now), part = partOfDay(now), date = dayOf(now);
  const earlier = (Array.isArray(recent) ? recent : []).filter(day => validDay(day?.date) && day.date < date && Array.isArray(day.items) && day.items.length).sort((a, b) => b.date.localeCompare(a.date)).slice(0, LIFE_LIMITS.recentDays);
  const rules = [
    '写小日子的要求：',
    '1. 写一到两件你今天在月下小屋里的小事，每件单独一行、一句话，不超过二十五个字；只输出这一两行，不加序号、标题、引号或任何说明，不用 Markdown。',
    '2. 只写你自己的事：你做了什么、看见了什么、有一点什么样的小心情。不写对方（和你说话的这个人）做了什么、说了什么、在想什么，不要出现“你”。',
    `3. 和现在对得上：现在是${season.text}，${part.label} ${part.clock}${weather ? `，今天的天气是${weather}` : ''}。写的事要合这个季节${weather ? '和天气' : ''}；只写今天到现在为止的事，还没到的时候不要写（比如早上就不写晚饭）。${part.id === 'dawn' ? '现在是凌晨，今天才刚开始，写一件夜里的小事就好。' : ''}`,
    demon
      ? '4. 你现在是鬼时期的祢豆子，像小孩子一样过日子：比如在箱子里打了个盹、追着一只蝴蝶跑、趴在窗边看月亮、把小石子排成一排。用小孩子也懂的简单的词。'
      : '4. 你现在是人类时期的祢豆子，写家里的日常：比如院子里的花开了、试着做了一样点心、晒了被子、和弟弟妹妹玩了一会儿、去溪边洗了衣服。',
    '5. 轻松、温暖的小事，不写沉重的事：不写生病、受伤、吵架、战斗、鬼、离别和死亡，也不写会让对方担心的事。',
    `6. 每天都不一样：${earlier.length ? '下面列着最近几天写过的，这次换一件不同的事，也换个地方或东西。' : '写一件具体的小事，不要写成泛泛的一句话。'}`,
    ...(memories ? ['7. 下面“关于对方的记忆”只是让你知道已经有的事实，写的事不要和它们矛盾；不要把对方写进你的小日子。'] : []),
  ].join('\n');
  const systemPrompt = [
    `${LIFE_SYSTEM_PREFIX}：你在月下小屋里过着你自己的日子，今天也有一两件小事。把它们写下来，以后和对方聊天时可以偶尔轻轻提一句。下面是你平时的样子和规矩，照着它们写。`,
    systemPromptFor(persona), rules,
  ].join('\n\n');
  const prompt = [
    ...(earlier.length ? ['<最近几天写过的小日子>（不要重复）', ...earlier.map(day => `- ${dateText(day.date)}：${day.items.join('；')}`), '</最近几天写过的小日子>'] : []),
    ...(memories ? ['<关于对方的记忆>（只用来避免矛盾，不要写进小日子）', memories, '</关于对方的记忆>'] : []),
    `请写${dateText(date)}（${season.text}，${part.label}）你今天的小日子。`,
  ].join('\n');
  return { systemPrompt, prompt };
}

// ---- 整理模型的输出 ----
// 每行一件（也认写在一行里、用分号隔开的）：去掉序号、项目符号、整句的引号、Markdown 记号和“小日子：”这类前缀，句末的句号和分号去掉。
// 写到对方（有“你”“对方”“用户”）、像敏感信息、太短（不到 4 个字）、像说明文字的不要；超过 itemChars 字时在句号或逗号处截断，截不出来就不要。最多 items 件，一样的只留一件。
const CLIP_MARKS = ['。', '！', '？', '，', ',', '、'];
export function cleanLife(raw, { redact = value => String(value ?? '') } = {}) {
  const text = redact(String(raw ?? '')).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '');
  const items = [], seen = new Set();
  for (let line of text.split(/\n+|[；;]/)) {
    line = line.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/`+/g, '').trim()
      .replace(/^(?:[-*+•·>#]+|\d{1,2}\s*[.、)）:：]|[一二三四五六七八九十]\s*[、.:：]|[（(]\d{1,2}[)）])\s*/u, '')
      .replace(/^(?:今天的小日子|我的小日子|小日子|今天|第[一二两三]件)\s*[:：]\s*/u, '').trim();
    if (/^[“"「『‘'][^“”"「」『』‘’']*[”"」』’']$/u.test(line)) line = line.slice(1, -1).trim();
    // 末尾偶尔夹带一小串别的文字系统的字符（快模型偶发，比如“掸去了露珠ાલ”），和开场问候一样去掉；中间还有的这一件不要。
    line = line.replace(/\s*[-–—]?\s*[^\p{Script=Han}\p{Script=Latin}\p{N}\p{P}\p{S}\s]+$/u, '').replace(/[。．.；;，,、\s]+$/u, '').trim();
    if (/[^\p{Script=Han}\p{Script=Latin}\p{N}\p{P}\p{S}\s]/u.test(line)) continue;
    if (chars(line).length > LIFE_LIMITS.itemChars) {
      const cut = chars(line).slice(0, LIFE_LIMITS.itemChars).join(''), end = Math.max(...CLIP_MARKS.map(mark => cut.lastIndexOf(mark)));
      line = end >= 6 ? cut.slice(0, end).trim() : '';
    }
    if (chars(line).length < 4 || /你|对方|用户/.test(line) || isSensitive(line) || /^(?:好的|以下|下面是|这是)/.test(line) || /[A-Za-z]{6,}/.test(line)) continue;
    const key = line.replace(/[\s，,。.！!？?…～~]/g, '');
    if (seen.has(key)) continue;
    seen.add(key); items.push(line);
    if (items.length >= LIFE_LIMITS.items) break;
  }
  return items;
}

// ---- 她说过没有 ----
// 一件小事里认得出的词：两个字的中文词，去掉带时间、代词和虚字的，再去掉“今天”“一下”这类到处都有的词。
const STOP = new Set(Array.from('的了是在有和要去就也都还很会能把被让给对跟与及等这那个一二两三四五六七八九十百年月日号周星期天今明昨后前上下午晚早点分半时候最近已经正刚才再又说想做过着吧呢吗啊呀哦嘛啦我你他她它们自己对方'));
const COMMON = new Set(['一下', '有点', '一点', '一起', '觉得', '好像', '一会', '会儿', '外面', '里面', '回来', '出去', '看见', '看到', '东西', '时间', '开心', '喜欢', '好多', '好久', '起来', '终于', '一直', '慢慢', '小小', '一样', '真的', '还是', '然后']);
const CJK = /[一-鿿]/;
export function lifeTerms(item) {
  const list = chars(item), terms = new Set();
  for (let i = 0; i < list.length - 1; i++) { const pair = list[i] + list[i + 1]; if (CJK.test(list[i]) && CJK.test(list[i + 1]) && !STOP.has(list[i]) && !STOP.has(list[i + 1]) && !COMMON.has(pair)) terms.add(pair); }
  return terms;
}
// 她的一句话（问候或回复）里有没有说到今天的小日子：任何一件里认得出的词出现了一个就算。宁可多算一次（之后只在对方问起时再说），也不让她一天里反复提。
export function mentionsLife(text, items = []) {
  const value = String(text || '');
  return (Array.isArray(items) ? items : []).some(item => [...lifeTerms(item)].some(term => value.includes(term)));
}

// ---- 给模型的几种说法 ----
const joined = items => items.map(item => item.replace(/[。.]+$/u, '')).join('；') + '。';
// 聊天（和开场问候的上下文）里的那一行。说过了以后换成“对方问起再说”。
export function lifeLine(day) {
  if (!day?.items?.length) return '';
  return day.sharedAt
    ? `你今天的小日子：${joined(day.items)}（这是你自己今天在月下小屋里的事，今天已经和对方说过了：对方问起再说，不用再主动提。）`
    : `你今天的小日子：${joined(day.items)}（这是你自己今天在月下小屋里的事。可以偶尔自然地提一句，不要每次都说，不要盖过对方的话题；对方问起你今天做了什么时，就照这个说。）`;
}
// 开场问候从这里说起时的那一条要求（只说一件）。
export const lifeGreetingRule = day => day?.items?.length
  ? `这次打招呼可以从你今天的一件小事说起：${day.items[0].replace(/[。.]+$/u, '')}。轻轻带一句就好，说完把话头交给对方（比如问问对方今天怎么样），不要讲成一段故事，也不要把对方写进这件事里。`
  : '';
// 写那一天的日记时带上的一句；那天没有就是空的。
export const lifeDiaryLine = day => day?.items?.length ? `这一天你自己在月下小屋里的小事：${joined(day.items)}` : '';

// ---- 存储：data/life.json ----
// {version:1, days:[{date, persona, items, createdAt, sharedAt, sharedVia, greetedAt}]}：一天一种人设最多一份，按日子排，最多留 keepDays 天。
// sharedAt 是她第一次说起的时刻（sharedVia 是 greeting 或 chat），greetedAt 是开场问候从这里说起的时刻；时刻都是绝对的毫秒数，没有就是 null。
// 文件读不出来时当作还没有（这只是她自己的小日子，丢了不影响聊天），下一次写的时候重新开始。
function readDay(raw) {
  if (!raw || typeof raw !== 'object' || !validDay(raw.date)) return null;
  const items = (Array.isArray(raw.items) ? raw.items : []).filter(item => typeof item === 'string' && item.trim()).map(item => chars(item.trim()).slice(0, LIFE_LIMITS.itemChars).join('')).slice(0, LIFE_LIMITS.items);
  if (!items.length) return null;
  const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  return { date: raw.date, persona: personaOf(raw.persona), items, createdAt: stamp(raw.createdAt) || 0, sharedAt: stamp(raw.sharedAt), sharedVia: ['greeting', 'chat'].includes(raw.sharedVia) ? raw.sharedVia : null, greetedAt: stamp(raw.greetedAt) };
}
export function createLifeStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { return []; }
    const days = new Map();
    for (const day of (Array.isArray(data?.days) ? data.days : []).map(readDay)) if (day) days.set(`${day.date}|${day.persona}`, day);
    return [...days.values()];
  }
  async function save(days) {
    const kept = [...new Set(days.map(day => day.date))].sort().slice(-LIFE_LIMITS.keepDays);
    const body = { version: 1, days: days.filter(day => kept.includes(day.date)).sort((a, b) => a.date.localeCompare(b.date) || a.persona.localeCompare(b.persona)) };
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try { await mkdir(path.dirname(file), { recursive: true }); await writeFile(temp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); await replaceFile(temp, file); }
    catch (error) { await rm(temp, { force: true }); throw error; }
  }
  const find = (days, date, persona) => days.find(day => day.date === date && day.persona === personaOf(persona)) || null;
  return {
    file,
    list: () => serialize(file, load),
    get: (date, persona) => serialize(file, async () => find(await load(), date, persona)),
    // 这一天之前 recentDays 天里（按日历，不含这一天）这种人设的，新的在前。
    recent: (date, persona, days = LIFE_LIMITS.recentDays) => serialize(file, async () => {
      const [year, month, day] = date.split('-').map(Number), from = dayOf(new Date(year, month - 1, day - days));
      return (await load()).filter(item => item.persona === personaOf(persona) && item.date < date && item.date >= from).sort((a, b) => b.date.localeCompare(a.date));
    }),
    // 写一份（同一天同一种人设的换掉）。
    put: entry => serialize(file, async () => {
      const day = readDay({ ...entry, sharedAt: null, sharedVia: null, greetedAt: null });
      if (!day) throw new Error('empty life');
      const days = (await load()).filter(item => !(item.date === day.date && item.persona === day.persona));
      await save([...days, day]); return { ...day, items: [...day.items] };
    }),
    // 说过了：只记第一次（已经记过的不改）。返回改好的这一份，找不到是 null。
    mark: (date, persona, { sharedAt = null, sharedVia = null, greetedAt = null } = {}) => serialize(file, async () => {
      const days = await load(), day = find(days, date, persona);
      if (!day) return null;
      let changed = false;
      if (sharedAt && !day.sharedAt) { day.sharedAt = sharedAt; day.sharedVia = ['greeting', 'chat'].includes(sharedVia) ? sharedVia : null; changed = true; }
      if (greetedAt && !day.greetedAt) { day.greetedAt = greetedAt; changed = true; }
      if (changed) await save(days);
      return { ...day, items: [...day.items] };
    }),
  };
}
