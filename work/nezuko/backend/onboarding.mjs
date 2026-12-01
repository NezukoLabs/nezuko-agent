// 第一次见面的引导：她还不认识你（长期记忆里没有名字和生日，也没设所在城市）、也没做过或跳过这个引导时，新对话的欢迎页上先出一张卡片：
// 她用当前的口吻（人类时期或鬼时期）做个自我介绍，再问你的名字、所在城市和生日。每一步都能跳过，“以后再说”直接结束。
// 名字和生日记进长期记忆的“个人信息”（来源方式 onboarding），城市用天气那里同一个城市搜索，存进设置；记忆关着时不问名字和生日。
// 一份数据只做一次（所有账号共用，记在 data/onboarding.json），设置里的“重新认识一下”可以再来一次。
// 这里放状态文件、什么时候出现、名字和生日记成什么样、最后那句话的提示词和准备好的话；页面在 app.js，接口在 server.mjs，流程在 application.mjs。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { systemPromptFor, personaOf } from './persona.mjs';
import { birthdayFrom, parseBirthday } from './special-days.mjs';

// 最后那句话的请求，系统提示以这句开头；模拟模型靠它认出这种请求。
export const ONBOARDING_SYSTEM_PREFIX = '这一次是第一次见面的最后一句';
// nameChars：名字最多几个字；timeoutMs、maxTokens：最后那句话最多等多久、最多多长；chars：那句话最多留多少字。
export const ONBOARDING_LIMITS = Object.freeze({ nameChars: 20, timeoutMs: 25000, maxTokens: 400, chars: 80 });
const problem = (status, message) => Object.assign(new Error(message), { status });

// 状态：{version:1, status, at}。status 是 done（做完了）、skipped（“以后再说”）或 again（设置里点了“重新认识一下”，下次新对话再来一次）；
// 没有这个文件就是还没做过，读不懂的也当没做过。
const STATUSES = ['done', 'skipped', 'again'];
export function createOnboardingStore(file) {
  async function read() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw problem(500, '无法读取 data/onboarding.json。'); }
    try { const data = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw); return STATUSES.includes(data?.status) ? { status: data.status, at: Number.isSafeInteger(data.at) ? data.at : null } : null; }
    catch { return null; }
  }
  return {
    file,
    read: () => serialize(file, read),
    write: (status, at = Date.now()) => serialize(file, async () => {
      if (!STATUSES.includes(status)) throw problem(400, '引导的状态不对。');
      const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(temp, JSON.stringify({ version: 1, status, at }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
        await replaceFile(temp, file);
      } catch { await rm(temp, { force: true }); throw problem(500, '无法写入 data/onboarding.json，请确认磁盘空间，以及文件没有被其他程序占用。'); }
      return { status, at };
    }),
  };
}

// 记忆里的名字和生日：“个人信息”里说名字、称呼的那条，和写着生日的那条（最近更新的优先）。
export const isNameMemory = content => /名字|叫我|称呼|昵称|小名|被叫|叫作|叫做/.test(String(content ?? ''));
export const isBirthdayMemory = content => /生日|出生|诞生/.test(String(content ?? ''));
const newest = (items, test) => [...items].filter(item => item?.category === 'identity' && typeof item.content === 'string' && test(item.content)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
export const nameMemory = (items = []) => newest(items, isNameMemory);
// 那条记忆里的名字：“名字叫小葵”是“小葵”，别的写法给原文。
export const nameOf = content => String(content ?? '').replace(/^(?:名字叫|名字是|叫我|希望被叫作|希望被叫做)/, '').trim();
// 她已经知道的：名字（那条记忆的原文）、所在城市（设置里的）、生日（那条记忆的原文）。
export function knownBasics({ items = [], config = {} } = {}) {
  const name = nameMemory(items), birthday = birthdayFrom(items);
  return { name: name ? name.content : '', city: String(config.weatherCity || ''), birthday: birthday ? birthday.text : '' };
}
// 什么时候出现：在设置里点了“重新认识一下”；或者还没做过（也没跳过），而且名字、城市、生日一样都不知道。
export const needsOnboarding = ({ state = null, known = {} } = {}) => state?.status === 'again' || !state && !known.name && !known.city && !known.birthday;

// 名字记成“名字叫小葵”：去掉换行和多余的空白，1 到 nameChars 个字。
export function nameContent(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:我叫|叫我|我是|名字叫)/, '').trim();
  if (!name) throw problem(400, '名字不能是空的。');
  if (Array.from(name).length > ONBOARDING_LIMITS.nameChars) throw problem(400, `名字最多 ${ONBOARDING_LIMITS.nameChars} 个字。`);
  return { name, content: `名字叫${name}` };
}
// 生日记成“生日是3月5日”或“生日是农历八月初三”（和整理记忆时的写法一样，特别的日子认得出来）。
const LUNAR_MONTHS = ['正月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '冬月', '腊月'];
const DIGITS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const lunarDay = day => day === 10 ? '初十' : day === 20 ? '二十' : day === 30 ? '三十' : day < 10 ? '初' + DIGITS[day] : (day < 20 ? '十' : '廿') + DIGITS[day % 10];
export function birthdayContent({ month, day, lunar = false } = {}) {
  month = Number(month); day = Number(day);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day) || day < 1) throw problem(400, '生日的月份或日子不对。');
  if (lunar) { if (day > 30) throw problem(400, '农历的日子最多到三十。'); }
  else if (day > new Date(2024, month, 0).getDate()) throw problem(400, `${month}月没有${day}日。`);
  const content = lunar ? `生日是农历${LUNAR_MONTHS[month - 1]}${lunarDay(day)}` : `生日是${month}月${day}日`;
  const parsed = parseBirthday(content);
  if (!parsed || parsed.month !== month || parsed.day !== day || parsed.calendar !== (lunar ? 'lunar' : 'solar')) throw problem(400, '这个生日记不下来，换个写法试试。');
  return { content, birthday: parsed };
}

// 最后那句话：按当前人设、本机时间，加上刚才知道的事，说一两句。
export function finishRequest({ persona, context = '', told = {} } = {}) {
  const facts = [told.name ? `名字（或者希望你这么叫）是“${told.name}”` : '', told.city ? `住在${told.city}` : '', told.birthday || ''].filter(Boolean);
  const rules = [
    '说最后一句的要求：',
    '1. 只说一两句，加起来不超过五十个字；只输出你要说的话（和括号里的动作），不加引号、名字前缀或任何说明，不用 Markdown。',
    '2. 说很高兴认识对方、以后会在这里陪着对方；知道名字就自然地叫一声。',
    '3. 不要把对方告诉你的事一条条复述，不要编造对方没说的事。',
  ].join('\n');
  const systemPrompt = [
    `${ONBOARDING_SYSTEM_PREFIX}：你和对方第一次见面，刚才向对方做了自我介绍，问了几件事，现在说最后一句。下面是你平时的样子和规矩，还有现在的时间。`,
    systemPromptFor(persona), context,
    facts.length ? `刚才对方告诉你：${facts.join('；')}。` : '刚才对方没有告诉你什么，只是来打了个招呼。',
    rules,
  ].filter(Boolean).join('\n\n');
  return { systemPrompt, prompt: '（第一次见面的问答结束了。）' };
}
// 准备好的话：模型没配置好、失败、超时或说得不成样子时用。
export function finishFallback({ persona, name = '' } = {}) {
  if (personaOf(persona) === 'demon') return name ? `（开心地拉住你的袖子）${name}…！嗯嗯！以后…一起！` : '（开心地拉住你的袖子）嗯嗯！以后…一起！';
  return name ? `${name}，很高兴认识你！以后我会一直在这里陪着你。` : '很高兴认识你！以后我会一直在这里陪着你。';
}
// “以后再说”时她说的话。
export const LATER_LINES = Object.freeze({ human: '好呀，那我们以后慢慢认识。', demon: '嗯嗯…！以后…慢慢来。' });
