// 睡前的晚安和睡前故事：夜里（本机时间 21:30 到次日 5:00）立绘旁边出现“晚安”，点了以后页面暗下来，祢豆子按当前人设说一两句晚安，
// 还可以再讲一个很短的睡前故事。两者都走执行后端的一次性请求（adapter.complete：不开会话、不联网、不开思考），不写进聊天历史；
// 模型没说成时用这里准备的句子。服务记下每次道晚安的时刻（data/goodnight.json，和 memory.json、diary.json 一样：进程内排成一队，先写同目录的
// 临时文件再改名），不进数据库（应用库结构仍是版本 1）：第二天第一次开场问候可以问一句“昨晚睡得好吗”，写那一天的日记时也带上。
// 这里放时间的判断、存储、提示词、对输出的整理和本地准备的句子；什么时候生成、怎么用由 application.mjs 决定。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { systemPromptFor, personaOf } from './persona.mjs';

// 这两种请求的系统提示各以一句开头；模拟模型靠它们把晚安、睡前故事和聊天请求分开，就像识别开场问候的请求那样。
export const GOODNIGHT_SYSTEM_PREFIX = '这一次是睡前道晚安';
export const STORY_SYSTEM_PREFIX = '这一次是讲睡前故事';
// fromMinutes、toMinutes：夜里从几点几分到几点几分（一天里的第几分钟）；nightChars、storyChars：晚安和故事最多留多少字，storyMin：故事少于这么多字
// 就不算讲成了；nightTokens、storyTokens：输出上限；nightTimeoutMs、storyTimeoutMs：生成最多等多久（ZeoAPI 的首字常要 12–16 秒，和开场问候一样）；
// nights：文件里最多留多少次；askUntilHour：第二天到几点为止，开场问候还会问昨晚睡得好不好。
export const GOODNIGHT_LIMITS = Object.freeze({ fromMinutes: 21 * 60 + 30, toMinutes: 5 * 60, nightChars: 80, storyChars: 400, storyMin: 80, nightTokens: 500, storyTokens: 1500, nightTimeoutMs: 25000, storyTimeoutMs: 60000, nights: 90, askUntilHour: 18 });
const problem = (status, message) => Object.assign(new Error(message), { status });
const pad = value => String(value).padStart(2, '0');
const localDate = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
const clockOf = value => { const date = new Date(value); return `${pad(date.getHours())}:${pad(date.getMinutes())}`; };

// ---- 什么时候算夜里 ----
// 本机时间 21:30 到次日 5:00（含 21:30，不含 5:00）。
export function isNight(now = new Date()) { const minutes = now.getHours() * 60 + now.getMinutes(); return minutes >= GOODNIGHT_LIMITS.fromMinutes || minutes < GOODNIGHT_LIMITS.toMinutes; }
// 一次晚安算在哪一晚：凌晨 5 点以前的算前一天的晚上。返回那个晚上的日期（YYYY-MM-DD）。
export const nightOf = at => localDate(new Date(at).getTime() - GOODNIGHT_LIMITS.toMinutes * 60000);

// ---- 夜里聊天时别条条都催睡觉 ----
// 人设里写着“同一件事叮嘱一次就够了”，可快模型夜里常常条条都催（2026-10-12 凌晨实测：开场问候、接下来的几条回复几乎每条都说
// “早点睡”“快放下手机”“晚安”）。所以夜里聊天时看一眼这段对话里她最近说过的话（最近 URGE_LIMITS.replies 条、URGE_LIMITS.withinMs 以内，
// 开场问候也算）：有一句在催睡觉、休息，这一轮的系统提示里多一行 SLEEP_NOTE，请她这一轮别再催。不在夜里、没催过时是空的。不多发请求。
export const URGE_LIMITS = Object.freeze({ replies: 8, withinMs: 3 * 60 * 60 * 1000 });
export const SLEEP_URGE = /睡觉|早点睡|早些睡|早睡|赶紧睡|快睡|去睡|该睡|睡吧|好好睡|睡个好觉|眯一会|闭.{0,2}眼|躺下|休息|放下手机|别熬|熬夜|晚安|被窝|盖好被子/;
export const SLEEP_NOTE = '这段对话里你已经叮嘱过对方早点睡了，说一次就够：这一轮别再催对方睡觉、休息、躺下、闭眼、放下手机，也别说晚安；对方自己说起困了、睡不着、要去睡了，再顺着说。';
export function sleepNote({ said = [], now = new Date() } = {}) {
  return isNight(now) && said.some(text => SLEEP_URGE.test(String(text || ''))) ? SLEEP_NOTE : '';
}

// ---- 记录 ----
// goodnight.json：{version:1, nights:[{at, story}]}，at 是道晚安的时刻（毫秒），story 是那一次有没有再讲睡前故事；按时间排，最多留 nights 次。
function readNight(raw) { return raw && typeof raw === 'object' && Number.isSafeInteger(raw.at) && raw.at > 0 ? { at: raw.at, story: raw.story === true } : null; }
export function createNightStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw problem(500, '无法读取晚安的记录 data/goodnight.json。'); }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { throw problem(500, '晚安的记录 data/goodnight.json 已损坏，读不出来。'); }
    return (Array.isArray(data?.nights) ? data.nights : []).map(readNight).filter(Boolean).sort((a, b) => a.at - b.at);
  }
  async function save(nights) {
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify({ version: 1, nights: nights.slice(-GOODNIGHT_LIMITS.nights) }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await replaceFile(temp, file);
    } catch {
      await rm(temp, { force: true });
      throw problem(500, '无法写入晚安的记录 data/goodnight.json，请确认磁盘空间，以及文件没有被其他程序占用。');
    }
  }
  // 文件读不出来时从这一次重新开始记。
  const tolerant = async () => { try { return await load(); } catch { return []; } };
  return {
    file,
    list: () => serialize(file, load),
    // 记下一次晚安。同一晚再道一次，只留最后那一次的时刻（讲过故事的标记保留）。
    add: at => serialize(file, async () => {
      const nights = await tolerant(), same = nights.filter(night => nightOf(night.at) === nightOf(at));
      const next = { at, story: same.some(night => night.story) };
      await save([...nights.filter(night => !same.includes(night)), next].sort((a, b) => a.at - b.at)); return next;
    }),
    // 这一晚讲过睡前故事了。这一晚还没道过晚安时不记。
    told: at => serialize(file, async () => {
      const nights = await tolerant(), night = nights.findLast(item => nightOf(item.at) === nightOf(at));
      if (!night || night.story) return night || null;
      night.story = true; await save(nights); return night;
    }),
  };
}
// 某一晚（YYYY-MM-DD）的晚安，没有是 null。
export const nightOn = (nights, date) => (Array.isArray(nights) ? nights : []).findLast(night => nightOf(night.at) === date) || null;
// 第二天开场问候的上下文里的一句：昨晚道过晚安。只在第二天白天（5 点到 18 点）说；昨晚没道过晚安就是空的。
// 过了午夜才道的晚安说成“今天凌晨 1:20”。返回 {night:'那一晚的日期', line}，application.mjs 记着说过的是哪一晚，同一晚只在第一次问候里说。
export function lastNightNote(nights, now = new Date()) {
  const hour = now.getHours();
  if (hour < GOODNIGHT_LIMITS.toMinutes / 60 || hour >= GOODNIGHT_LIMITS.askUntilHour) return null;
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
  const night = nightOn(nights, localDate(yesterday));
  if (!night) return null;
  const when = localDate(night.at) === localDate(now) ? `今天凌晨 ${clockOf(night.at)}` : `昨晚 ${clockOf(night.at)}`;
  return { night: nightOf(night.at), line: `${when}，用户跟你道了晚安去睡了${night.story ? '，你还给用户讲了一个睡前故事' : ''}。` };
}
// 开场问候的要求里的一条：顺口问一句昨晚睡得好不好。
export const LAST_NIGHT_RULE = '上面写着昨晚对方跟你道过晚安。这次打招呼可以顺口问一句昨晚睡得好不好，只问这一句，别的照常。';
// 写那一天的日记时带上的一句；那一晚没道过晚安是空的。
export function nightDiaryLine(nights, date) { const night = nightOn(nights, date); return night ? `这天夜里 ${clockOf(night.at)}，对方跟你道了晚安去睡了${night.story ? '，睡前你讲了一个小故事' : ''}。` : ''; }

// ---- 提示词 ----
// context 是 buildSystemContext 给的本机时间（特别的日子、天气都在那几行里）和长期记忆；advice 是天气里值得提醒的一件事
// （weather.mjs 的 weatherAdvice，夜里看的是明天），没有就是空的。recent 是这个服务最近几次说过的晚安，和开场问候一样要她换个说法。
export function goodnightRequest({ persona, context = '', advice = '', recent = [] } = {}) {
  const demon = personaOf(persona) === 'demon', said = recent.filter(text => typeof text === 'string' && text).slice(-3);
  const rules = [
    '说晚安的要求：',
    '1. 只说一两句，加起来不超过五十个字；只输出你要说的话（和括号里的动作），不加引号、标题、名字或任何说明，不用 Markdown。',
    '2. 这是睡前的晚安：温柔、安静，让对方安心去睡。不要提问，不要让对方再回答什么，也不要说“有事再叫我”这类话。',
    `3. 可以顺口带上一件事：记忆里对方最近的一件事、今天是什么日子${advice ? `，或者天气（${advice}）` : ''}。只挑一件，没有合适的就只说晚安，不要念天气预报和数字。`,
    '4. 记忆里有对方的名字或想被叫的称呼，就照着叫；记忆里没有的事一概不提，不要编造对方今天做了什么。',
    demon
      ? '5. 用你鬼时期的样子说：像刚学会说话的小孩子，加起来不超过二十个字，每句只有几个字，可以断断续续地说，比如“晚…安。”“一起…睡觉。”；用括号写一个动作，比如（帮你盖好被子）（轻轻拍拍你），可以来一声“嗯嗯”。'
      : '5. 用你人类时期的样子说：好好说话，口语、温柔，像哄家里人睡觉。',
    ...(said.length ? [`最近几次说晚安说过：${said.map(text => `“${text}”`).join('、')}。这次换个不一样的说法，也不要每次都提同一件事。`] : []),
  ].join('\n');
  const systemPrompt = [
    `${GOODNIGHT_SYSTEM_PREFIX}：夜深了，对方在页面上点了“晚安”，准备去睡。你跟对方说晚安。下面是你平时的样子和规矩，还有现在的时间和你记得的事，照着它们说。`,
    systemPromptFor(persona), context, rules,
  ].filter(Boolean).join('\n\n');
  return { systemPrompt, prompt: '（夜深了，对方说要去睡了。）' };
}
// recent 是最近讲过的几个故事，要她讲个不一样的（只交开头的几十个字）。
export function storyRequest({ persona, context = '', recent = [] } = {}) {
  const demon = personaOf(persona) === 'demon', told = recent.filter(text => typeof text === 'string' && text).slice(-3).map(text => Array.from(text.replace(/\s+/g, '')).slice(0, 40).join(''));
  const rules = [
    '讲睡前故事的要求：',
    '1. 讲一个很短的故事，150 到 300 个字，要讲完整：有开头，有一点点经过，有一个安静的结尾。',
    '2. 温柔、安静、适合睡前：没有惊吓、争吵和悬念，越讲越慢、越讲越轻。主角和地方自己想，每次都不一样，比如海边的小螃蟹、雪地里的小熊、屋顶上的猫、一朵夜里慢慢开的花；一个故事里只讲一两样东西，不要把这些例子都放进去。',
    '3. 只输出故事本身：不加标题、引号和任何说明，不用 Markdown，不分小节，结尾不要提问；最后可以用一句很短的晚安收住。',
    '4. 故事是编的小故事，不要把它说成对方或你自己真的经历过的事；记忆里有对方的名字时，可以在最后那句晚安里叫一声。',
    demon
      ? '5. 你现在是鬼时期的祢豆子，只会说几个字，所以把故事写在小纸条上：先写一句“（掏出小纸条，轻轻念给你听）”，纸条上的故事用小孩子的话写，句子短短的，词很简单；念完可以加一个动作，比如（帮你盖好被子）。'
      : '5. 你现在是人类时期的祢豆子，像姐姐坐在床边轻声讲故事那样讲，口语、温柔。',
    ...(told.length ? [`最近讲过的故事是这样开头的：${told.map(text => `“${text}……”`).join('、')}。这次讲一个不一样的故事，换一个主角。`] : []),
  ].join('\n');
  const systemPrompt = [
    `${STORY_SYSTEM_PREFIX}：夜深了，对方躺下了，想听你讲一个睡前故事。下面是你平时的样子和规矩，还有现在的时间和你记得的事。`,
    systemPromptFor(persona), context, rules,
  ].filter(Boolean).join('\n\n');
  return { systemPrompt, prompt: '（对方躺好了，等你讲一个睡前故事。）' };
}

// ---- 整理输出 ----
const ENDINGS = ['。', '！', '？', '!', '?', '…', '～', '）'];
function tidy(raw, redact) {
  let text = redact(String(raw ?? '')).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  text = text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/^(?:灶门)?(?:祢豆子|晚安|睡前故事|故事)\s*[:：]\s*/u, '').replace(/^[#>*\-\s]+/u, '');
  if (/^[“"「『][^“”"「」『』]*[”"」』]$/u.test(text)) text = text.slice(1, -1).trim();
  return text;
}
// 超过 limit 字时在句末截断；找不到句末（或截完太短）就不要。
function clipAtSentence(text, limit, least) {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const cut = chars.slice(0, limit).join(''), end = Math.max(...ENDINGS.map(mark => cut.lastIndexOf(mark)));
  return end >= least ? cut.slice(0, end + 1).trim() : '';
}
// 晚安：去掉名字前缀、整句的引号和 Markdown 记号，空行合并；最多 nightChars 字。
export function cleanGoodnight(raw, { redact = value => String(value ?? '') } = {}) {
  return clipAtSentence(tidy(raw, redact).replace(/[ \t]*\n\s*/g, '\n').trim(), GOODNIGHT_LIMITS.nightChars, 4);
}
// 故事：同样整理，开头单独一行的标题（“# 小兔子”“《小兔子》”）去掉，段落之间留一个换行；最多 storyChars 字，少于 storyMin 字的不算讲成了。
export function cleanStory(raw, { redact = value => String(value ?? '') } = {}) {
  const untitled = String(raw ?? '').replace(/^\s*(?:#{1,6}[^\n]*|《[^》\n]{1,20}》|【[^】\n]{1,20}】)[ \t]*\n+/u, '');
  const text = clipAtSentence(tidy(untitled, redact).replace(/[ \t]*\n\s*/g, '\n').trim(), GOODNIGHT_LIMITS.storyChars, GOODNIGHT_LIMITS.storyMin);
  return Array.from(text).length >= GOODNIGHT_LIMITS.storyMin ? text : '';
}

// ---- 本地准备的句子 ----
// 模型没说成（没配置好、失败、超时、说得不成样子）时用的，按人设随机挑一句。
export const GOODNIGHT_LINES = Object.freeze({
  human: ['晚安，今天也辛苦了。盖好被子，好好睡一觉吧。', '夜深啦，快去睡吧。我在这里陪着你，晚安。', '晚安。什么都不用想了，闭上眼睛，做个好梦。', '今天就到这里吧，好好休息。晚安，明天见。'],
  demon: ['嗯嗯…晚安。（帮你盖好被子）', '（轻轻拍拍你）睡…觉。晚安。', '晚…安。（挥挥小手）', '（打了个小哈欠）一起…睡觉。嗯嗯。'],
});
export const BEDTIME_STORIES = Object.freeze({
  human: [
    '山里下了一夜的雪。小狐狸缩在树洞里，听见外面静悄悄的，只有雪落在树枝上，沙沙的，很轻。它把蓬松的尾巴盖在鼻子上，像盖了一床小被子。过了一会儿，妈妈回来了，带着一身凉凉的雪气，在它旁边躺下。小狐狸往妈妈身边挤了挤，暖和极了。外面的雪还在下，一片一片，落在山坡上，落在小路上，也落在树洞口。小狐狸打了个小小的哈欠，眼睛慢慢合上，梦里的山坡上开满了花。晚安。',
    '月亮今晚走得很慢。它路过一片竹林，竹叶上挂着露水，亮晶晶的；路过一条小河，河水把它的影子摇成一小片一小片。它又路过一扇窗，窗里的人刚刚躺下，被子拉到下巴，灯还亮着。月亮悄悄停了一会儿，把一点柔柔的光放在窗台上，小声说：不急，慢慢睡，明天的事明天再说。等那盏灯灭了，月亮才轻轻地往山那边走去，走得比来的时候还要慢。晚安，好好睡。',
  ],
  demon: [
    '（掏出小纸条，轻轻念给你听）\n小兔子，困了。\n它找到一片软软的草。\n月亮出来了，圆圆的，亮亮的。\n小兔子说：月亮，晚安。\n月亮没说话，只是照着它。\n风轻轻的。\n草香香的。\n小兔子的耳朵，慢慢垂下来。\n眼睛，也慢慢闭上了。\n它睡着了，睡得香香的。\n梦里，有好多好多胡萝卜。\n月亮还在，一直陪着它。\n（帮你盖好被子）嗯嗯，晚安。',
    '（掏出小纸条，轻轻念给你听）\n山里有一盏小灯。\n小灯不怕黑。\n小鸟飞累了，来灯下面睡。\n小松鼠抱着松果，也来了。\n小刺猬走得慢，最后才到。\n大家靠在一起，暖暖的。\n小灯小声说：睡吧，我在。\n大家都睡着了。\n小灯亮了一整夜，\n一直亮到天亮。\n小鸟醒了，小声说：谢谢你，小灯。\n（轻轻拍拍你）嗯嗯，晚安。',
  ],
});
export function pickLine(lines, random = Math.random) { return lines[Math.min(lines.length - 1, Math.floor(random() * lines.length))]; }
