// 真实模型评测（run-eval.mjs）和测速（speed.mjs）共用的两件事：读中转站的配置，给每段评测对话另起一个独立的服务。
// 配置：把桌面的 config.env（或 --config / NEZUKO_EVAL_CONFIG 指定的文件）复制到系统临时目录里新建的文件夹，读完马上删掉副本。
// 密钥只留在内存里：不打印，不写进结果；结果里的文字都用 redactor() 再过一遍。
// 服务：仓库里的 ApplicationService 和 Pi 执行后端，数据库、记忆、日记、提醒都放在这段对话自己的目录里，用完整个删掉，不碰桌面数据。
import { mkdtemp, mkdir, copyFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { readConfig } from '../../config.mjs';
import { createRedactor } from '../../secrets.mjs';
import { ApplicationService } from '../../application.mjs';
import { createDefaultRegistry } from '../../backends/index.mjs';
import { reminderTools } from '../../reminders.mjs';
import { tokensOf, priceOf, costOf } from '../../usage.mjs';

export const DESKTOP_CONFIG = path.join(os.homedir(), 'Desktop', '祢豆子Agent', 'config.env');

export async function loadRelayConfig(source = process.env.NEZUKO_EVAL_CONFIG || DESKTOP_CONFIG) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-config-'));
  try {
    const copy = path.join(dir, 'config.env');
    try { await copyFile(source, copy); } catch { throw new Error(`读不到配置文件 ${source}，可以用 --config 指定。`); }
    const config = await readConfig(copy);
    if (!config.ready) throw new Error(`配置里缺少 ${config.missing.join('、')}，没法调用真实模型。`);
    return config;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
export const redactor = config => createRedactor([config.apiKey]);
// 评测里记一共花了多少（按 usage.mjs 的标价估，和设置的“用量”页一样）：交给 openService 的 usage，执行后端每个请求结束时记一次；
// 画画、语音也可以自己 record。total() 是 {requests, input, cached, output, images, bytes, seconds, cost}。
export function costMeter() {
  const sum = { requests: 0, input: 0, cached: 0, output: 0, images: 0, bytes: 0, seconds: 0, cost: 0 };
  return {
    record({ provider = '', model = '', usage = null, images = 0, bytes = 0, seconds = 0, billed = true } = {}) {
      const tokens = billed ? tokensOf(usage) || {} : {}, extra = billed ? { images, bytes, seconds } : {};
      sum.requests++; for (const key of ['input', 'cached', 'output']) sum[key] += tokens[key] || 0; for (const key of ['images', 'bytes', 'seconds']) sum[key] += extra[key] || 0;
      sum.cost += costOf(priceOf(provider, model), { ...tokens, ...extra });
    },
    total: () => ({ ...sum, cost: Math.round(sum.cost * 10000) / 10000 }),
  };
}

// 这一次评测用的配置：桌面的配置加上评测要的几项。天气关掉（不去查真实天气，每次的系统提示都一样）；同时生成的上限放宽，好几段对话一起跑。
// model 给了时换成它（不按场合自动切换），fingerprint 跟着变；effort 是这时每一轮写进请求的推理强度（不给就不写）。
export function evalConfig(base, { persona = 'human', model = null, effort = null, ...extra } = {}) {
  const config = { ...base, persona, weather: false, weatherCity: '', maxConcurrentRuns: 16, ...extra };
  if (model) Object.assign(config, { model, fingerprint: `${base.fingerprint}:${model}:${effort || ''}`, modelForced: true, forcedEffort: effort || null });
  return config;
}

const pad = value => String(value).padStart(2, '0');
const dayOf = time => { const date = new Date(time); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
// 一段评测对话的服务。at：服务的本机时间从哪一刻开始走（'2026-10-14T19:20'）；memories：事先放进 data/memory.json 的记忆
// [{category, content, daysAgo?, when?, followUpOn?}]，更新时间是那一刻往前 daysAgo 天（默认 3 天）；diary：事先写好的日记 [{date, text, persona?}]。
// 记忆整理（每轮结束后的后台请求）默认不做：评测看的是这一轮的回复，整理出来的记忆会让同一个场景每次的系统提示都不一样。
// recent：带上 data/recent.json（最近两天要用的上一段对话的摘要），只有最近两天的评测要。
// life：她自己的小日子（data/life.json），和应用一样默认开着：第一轮在后台写今天的，之后几轮的系统提示里就有；false 不要。
// 给了数组 [{date, persona, items, sharedAt?}] 时事先写进去（小日子的评测用，那一天就不再写）。
// moments：我们的回忆（data/moments.json），和应用一样默认开着（聊完一轮自己认一遍）；false 不要。给了 {moments:[{key, kind, at, title, detail,
// recalledAt?}], recall:{dayAt, key}} 时事先写进去（回忆的评测用），recall 按 key 对上那一条。
// week：最近一周的你（data/week.json），和应用一样默认开着；false 不要。chatTimes：事先写进应用库的几条以前的用户消息的时刻（毫秒）；
// focus：事先写进 data/focus.json 的专注记录；nights：事先写进 data/goodnight.json 的道晚安的时刻 [{at, story?}]（最近一周的评测用）。
export async function openService({ dir, at = null, memories = [], diary = [], extract = false, recent = false, life = true, moments = true, week = true, chatTimes = [], focus = [], nights = [], usage = null }) {
  await mkdir(dir, { recursive: true });
  const base = at ? new Date(at).getTime() : Date.now(), started = Date.now(), file = name => path.join(dir, name);
  let shift = 0;
  if (memories.length) {
    const items = memories.map(item => {
      const updatedAt = base - (item.daysAgo ?? 3) * 86400000;
      return { id: 'm' + randomBytes(4).toString('hex'), content: item.content, category: item.category || 'other', origin: 'auto', source: null, createdAt: updatedAt, updatedAt, ...(item.when ? { when: item.when } : {}), ...(item.followUpOn ? { followUpOn: item.followUpOn } : {}), ...(item.asked ? { askedAt: updatedAt } : {}) };
    });
    await writeFile(file('memory.json'), JSON.stringify({ version: 1, items }, null, 2) + '\n');
  }
  if (diary.length) await writeFile(file('diary.json'), JSON.stringify({ version: 1, entries: diary.map(entry => ({ date: entry.date, persona: entry.persona || 'human', text: entry.text, createdAt: base })), deleted: [], clearedBefore: '' }, null, 2) + '\n');
  if (Array.isArray(moments?.moments)) {
    const items = moments.moments.map(item => ({ id: 'mo' + randomBytes(4).toString('hex'), source: { type: 'history' }, hidden: false, createdAt: item.at, recalledAt: null, ...item }));
    const recall = moments.recall ? { dayAt: moments.recall.dayAt, id: items.find(item => item.key === moments.recall.key)?.id } : null;
    await writeFile(file('moments.json'), JSON.stringify({ version: 1, moments: items, removed: [], recall: recall?.id ? recall : null, backfilledAt: base }, null, 2) + '\n');
  }
  if (Array.isArray(life) && life.length) await writeFile(file('life.json'), JSON.stringify({ version: 1, days: life.map(day => ({ date: day.date, persona: day.persona || 'human', items: day.items, createdAt: base, sharedAt: day.sharedAt || null, sharedVia: day.sharedAt ? 'chat' : null, greetedAt: null })) }, null, 2) + '\n');
  if (focus.length) await writeFile(file('focus.json'), JSON.stringify({ version: 1, sessions: focus }, null, 2) + '\n');
  if (nights.length) await writeFile(file('goodnight.json'), JSON.stringify({ version: 1, nights: nights.map(night => ({ at: night.at, story: night.story === true })) }, null, 2) + '\n');
  // 没见过面的数据会出现第一次见面的引导；评测里当作已经跳过。
  await writeFile(file('onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const registry = createDefaultRegistry({ nativeDbPath: file('history.sqlite'), tools: reminderTools(), usage });
  const service = new ApplicationService({ appPath: file('app.sqlite'), registry, memoryPath: file('memory.json'), diaryPath: file('diary.json'), focusPath: file('focus.json'), goodnightPath: file('goodnight.json'), remindersPath: file('reminders.json'), onboardingPath: file('onboarding.json'), recentPath: recent ? file('recent.json') : null, lifePath: life === false ? null : file('life.json'), momentsPath: moments === false ? null : file('moments.json'), weekPath: week === false ? null : file('week.json'), now: () => base + shift + (Date.now() - started) });
  if (!extract) service.rememberTurn = () => {};
  await service.start();
  // 以前的用户消息：直接写进应用库（只有评测和测试这样做），它们的时刻就是给的那些。
  const seeded = chatTimes.filter(value => Number.isSafeInteger(value)).sort((a, b) => a - b);
  if (seeded.length) {
    const { conversation } = service.store.createConversation({ title: '以前的聊天', createdAt: seeded[0], updatedAt: seeded.at(-1) });
    seeded.forEach((value, index) => service.store.sql("INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,backend_id,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`m_seed_${index}_${randomBytes(4).toString('hex')}`, conversation.id, index + 1, 'user', JSON.stringify([{ type: 'text', text: '嗯' }]), '嗯', 'done', 'pi', '', value));
  }
  // advance(ms)：时间往后走 ms 毫秒——服务的时钟拨快，应用库里已有的消息和对话的时刻一起往前挪同样多（库里的时刻是真实时钟记的），
  // 像是真的过了这么久（时间感的评测用：昨晚说的晚安、三天前说的面试）。
  const advance = ms => { shift += ms; const sql = statement => service.store.sql(statement); sql('UPDATE messages SET created_at=created_at-?').run(ms); sql('UPDATE conversations SET created_at=created_at-?, updated_at=updated_at-?').run(ms, ms); sql('UPDATE conversation_versions SET created_at=created_at-?, updated_at=updated_at-?').run(ms, ms); };
  return { service, advance, today: dayOf(base), close: async () => { await service.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } };
}
