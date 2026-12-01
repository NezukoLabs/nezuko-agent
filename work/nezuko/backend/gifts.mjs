// 特别的日子她送你一张画：你的生日、认识满 100 天、满半年、每满一年，还有她自己的生日（12 月 28 日，画一张和你一起庆祝的）。节日不送。
// 那天第一次用到时（服务开着过了午夜、启动服务、第一次打开页面）在后台用 drawing.mjs 的 drawPicture 画好，存进 data/uploads，记在 data/gifts.json：
// 一个日子只画一张，刷新、重启都不再画；画失败（审核没过、超时、断网）那天最多再试一次，再不行就算了，什么都不说。
// 画的是送你的画，不画她自己（画画模型画不像她）：月光下插着蜡烛的蛋糕、小屋、当季的花，记忆开着时挑一两样你喜欢的东西放进去；
// 人类时期像她亲手画的水彩或彩铅，鬼时期像小孩子的蜡笔画；画面里不写字；名字、生日这类个人信息不写进发给画画接口的描述。
// 这里放挑日子、写描述和 data/gifts.json 的读写；什么时候画、怎么给你看由 application.mjs 和页面负责。开关是 config.env 的 GIFTS（默认开）。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { isSensitive } from './memory.mjs';

// attempts：一个日子最多画几次（第一次加再试一次）；retryMs：失败以后隔多久才再试；keep：最多留多少个日子；likes：最多放几样你喜欢的东西，
// likeChars：每样最多几个字；greetingWaitMs：开场问候时还在画的话最多等多久（等不到这次问候就不提，欢迎页上出小卡片）；staleMs：记着“正在画”
// 却过了这么久（服务在画的时候停了）就当这一次没画成。
export const GIFT_LIMITS = Object.freeze({ attempts: 2, retryMs: 10 * 60 * 1000, keep: 100, likes: 2, likeChars: 12, greetingWaitMs: 8000, staleMs: 5 * 60 * 1000 });
const GIFT_ANNIVERSARIES = new Set(['days100', 'halfyear']);
export const GIFT_KINDS = Object.freeze(['birthday', 'her-birthday', 'anniversary']);
const pad = value => String(value).padStart(2, '0');
const chars = text => Array.from(String(text || ''));

// 今天要送画的那个日子（special-days.mjs 的 specialDaysOn 给的 days）：你的生日先，再是她的生日，再是认识满 100 天、满半年、每满一年；
// 认识满一个月和节日不送。没有就是 null。
export function giftOccasion(days = []) {
  const list = Array.isArray(days) ? days : [];
  if (list.some(day => day?.kind === 'birthday')) return { kind: 'birthday', id: 'birthday', label: '你的生日' };
  if (list.some(day => day?.kind === 'her-birthday')) return { kind: 'her-birthday', id: 'her-birthday', label: '她的生日' };
  const anniversary = list.find(day => day?.kind === 'anniversary' && (GIFT_ANNIVERSARIES.has(day.id) || /^year\d{1,3}$/.test(String(day.id))));
  return anniversary ? { kind: 'anniversary', id: anniversary.id, label: String(anniversary.label || '纪念日') } : null;
}
// 相册和回忆里写在画下面的那一句。
export function giftCaption(gift) {
  if (gift?.kind === 'birthday') return '送你的生日礼物';
  if (gift?.kind === 'her-birthday') return '她生日那天画给你的';
  return `${String(gift?.label || '纪念日').replace(/的日子$/, '')}的礼物`;
}
// 回忆里写的画了什么（短短一句）。
export function giftSubject(kind) {
  return kind === 'birthday' ? '月光下插着蜡烛的小蛋糕' : kind === 'her-birthday' ? '一起庆祝的小蛋糕和礼物' : '小木屋门口的两杯热茶';
}
// 开场问候的要求：告诉对方画了一张画送给对方，画显示在这句话下面。
export function giftGreetingRule(gift, persona = 'human') {
  return `今天你画了一张画送给对方（${giftCaption(gift)}，画的是${giftSubject(gift?.kind)}），这张画会显示在你这句话的下面。这次打招呼告诉对方你画了一张画送给对方，开心、有点害羞，一两句就好；不用细说画了什么，不提链接、文件，也不说画是怎么做出来的。${persona === 'demon' ? '用你鬼时期的样子：几个字加括号里的动作，比如（把画递过去）。' : ''}`;
}
// 当季的花：和背景的季节一样分（3–5 月樱花，6–8 月绣球花，9–10 月桂花，11 月红叶，12–2 月梅花）。
export function seasonFlower(month) {
  return month >= 3 && month <= 5 ? '樱花' : month >= 6 && month <= 8 ? '绣球花' : month >= 9 && month <= 10 ? '桂花' : month === 11 ? '红叶' : '梅花';
}
// 记忆里你喜欢的一两样东西（喜好习惯那一类里“喜欢……”的那几个字）：只要东西，不要人、名字、数字和像隐私的内容，最新的在前。
const PERSONAL = /人|朋友|同学|同事|老师|老板|爸|妈|爷|奶|哥|姐|弟|妹|男|女|他|她|我|你|名字|生日|电话|手机|地址|的|\d/;
export function giftLikes(items = []) {
  const out = [];
  for (const item of [...(Array.isArray(items) ? items : [])].sort((a, b) => (b?.updatedAt || 0) - (a?.updatedAt || 0))) {
    if (item?.category !== 'preference') continue;
    const match = String(item.content || '').match(/喜欢(?:吃|喝|看|养|种|玩|听)?([^，。、,.;；！!？?\s（）()“”"]{1,20})/u);
    const thing = match ? match[1].replace(/[了啊呀呢吧哦]+$/u, '') : '';
    if (!thing || chars(thing).length > GIFT_LIMITS.likeChars || PERSONAL.test(thing) || isSensitive(thing) || out.includes(thing)) continue;
    out.push(thing); if (out.length >= GIFT_LIMITS.likes) break;
  }
  return out;
}
// 发给画画接口的描述：画什么（按日子）、当季的花、你喜欢的东西、画风（按人设）；画面里没有人、没有字。不带名字、生日这类个人信息。
export function giftPrompt({ occasion, persona = 'human', month = 1, likes = [] } = {}) {
  const flower = seasonFlower(month), things = (Array.isArray(likes) ? likes : []).filter(Boolean).slice(0, GIFT_LIMITS.likes);
  const subject = occasion?.kind === 'birthday' ? `月光下的木桌上，放着一个插着蜡烛、烛光暖暖的小蛋糕，后面是一间窗户亮着暖灯的小木屋，桌边插着几枝${flower}`
    : occasion?.kind === 'her-birthday' ? `月光下的小木屋里，木桌上放着一个小蛋糕和两份系着丝带的小礼物，两只茶杯挨在一起，窗外开着${flower}，像是两个人在一起庆祝`
    : `月光下的小木屋门口，木廊上放着两只冒着热气的茶杯和一小盘点心，旁边开着${flower}，夜空里有几颗星星`;
  const style = persona === 'demon' ? '画风：像五六岁的小孩子用蜡笔在白纸上画的画：线条又粗又歪，形状简单、比例不准，颜色鲜艳、涂得不均匀还会涂出线，纸上留着不少白，有蜡笔的颗粒，天真可爱，不要画成精致的插画。' :'画风：柔和的水彩画，带一点彩铅的笔触，像是亲手画在画纸上的，温暖、安静，有手绘的纸张纹理。';
  return [`${subject}。`, things.length ? `画面里还放着：${things.join('、')}。` : '', style, '画面里没有人物，没有任何文字、字母、数字和签名。'].filter(Boolean).join('');
}

// ---- 存储：data/gifts.json ----
// {version:1, gifts:[{date, kind, occasion, label, persona, prompt, shape, ref, at, status, attempts, triedAt, error, greetedAt, seenAt, conversationId, messageId}]}
// date 是那一天（本机日期），一天一条；status：drawing（正在画）、done（画好了，ref 是 upload:<id>，at 是画好的时刻）、failed（没画成，error 是说明）；
// attempts 是画过几次，triedAt 是最近一次开始画的时刻；greetedAt 是开场问候把它送出去的时刻，seenAt 是在欢迎页的小卡片上看过的时刻；
// conversationId、messageId 是问候存进的那段对话和那条消息（相册里的“去看看”）。和 data 下别的 JSON 一样：进程内排成一队，先写临时文件再改名。
const DATE = /^\d{4}-\d{2}-\d{2}$/, REF = /^upload:[a-f0-9]{64}\.(png|jpg|webp)$/, NAME = /^[-a-zA-Z0-9_]{1,128}$/;
const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : null;
function readGift(raw) {
  if (!raw || typeof raw !== 'object' || !DATE.test(String(raw.date)) || !GIFT_KINDS.includes(raw.kind) || !['drawing', 'done', 'failed'].includes(raw.status)) return null;
  const ref = REF.test(String(raw.ref || '')) ? raw.ref : null;
  if (raw.status === 'done' && !ref) return null;
  return {
    date: raw.date, kind: raw.kind, occasion: NAME.test(String(raw.occasion || '')) ? raw.occasion : raw.kind, label: String(raw.label || '').slice(0, 40), persona: raw.persona === 'demon' ? 'demon' : 'human',
    prompt: String(raw.prompt || '').slice(0, 800), shape: ['square', 'portrait', 'landscape'].includes(raw.shape) ? raw.shape : 'square', ref, at: stamp(raw.at), status: raw.status,
    attempts: Number.isSafeInteger(raw.attempts) && raw.attempts > 0 ? Math.min(raw.attempts, 9) : 1, triedAt: stamp(raw.triedAt), error: String(raw.error || '').slice(0, 200),
    greetedAt: stamp(raw.greetedAt), seenAt: stamp(raw.seenAt), conversationId: NAME.test(String(raw.conversationId || '')) ? raw.conversationId : null, messageId: NAME.test(String(raw.messageId || '')) ? raw.messageId : null,
  };
}
export function createGiftStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { return []; }
    const gifts = [], dates = new Set();
    for (const item of (Array.isArray(data?.gifts) ? data.gifts : []).map(readGift)) if (item && !dates.has(item.date)) { dates.add(item.date); gifts.push(item); }
    return gifts;
  }
  async function save(gifts) {
    const body = { version: 1, gifts: [...gifts].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0).slice(-GIFT_LIMITS.keep) };
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try { await mkdir(path.dirname(file), { recursive: true }); await writeFile(temp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); await replaceFile(temp, file); }
    catch (error) { await rm(temp, { force: true }); throw error; }
  }
  return {
    file,
    // 全部（按日子先后）。
    list: () => serialize(file, async () => (await load()).map(item => ({ ...item }))),
    get: date => serialize(file, async () => { const item = (await load()).find(entry => entry.date === date); return item ? { ...item } : null; }),
    // 改那一天的（没有就新建一条）：patch 里给的字段盖上去；读不成合法的一条时不写，回 null。
    put: (date, patch) => serialize(file, async () => {
      const gifts = await load(), at = gifts.findIndex(entry => entry.date === date), item = readGift({ ...(at >= 0 ? gifts[at] : {}), ...patch, date });
      if (!item) return null;
      if (at >= 0) gifts[at] = item; else gifts.push(item);
      await save(gifts); return { ...item };
    }),
  };
}
// 一天的写法（本机日期）：yyyy-mm-dd。
export const giftDate = now => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
