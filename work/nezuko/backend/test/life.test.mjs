import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { LIFE_ITEMS } from './life-mock.mjs';
import { seasonOf, partOfDay, lifeWeather, lifeRequest, cleanLife, lifeTerms, mentionsLife, lifeLine, lifeGreetingRule, lifeDiaryLine, createLifeStore, LIFE_LIMITS, LIFE_SYSTEM_PREFIX } from '../life.mjs';
import { diaryRequest, localDateOf } from '../diary.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { readConfig } from '../config.mjs';
import { validateChanges } from '../settings.mjs';

// 她自己的小日子（life.mjs 接到 application.mjs）：季节、时间段和天气，生成请求，整理输出，她说过没有，data/life.json；
// 每天第一次需要时生成一次（问候等一会儿，聊天不等），之后一整天用同一份；系统提示、开场问候（一天最多一次从这里说起）和日记里怎么用；HER_LIFE 开关。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型和假的天气服务。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const at = (date, time = '20:30') => new Date(`${date}T${time}:00`);

test('the season follows the local month, the time of day the local hour, the weather is today\'s word and range', () => {
  assert.deepEqual(seasonOf(at('2026-10-04')), { season: '秋天', text: '10月上旬，秋天' });
  assert.equal(seasonOf(at('2026-03-15')).text, '3月中旬，春天'); assert.equal(seasonOf(at('2026-08-31')).text, '8月下旬，夏天');
  assert.equal(seasonOf(at('2026-12-01')).season, '冬天'); assert.equal(seasonOf(at('2027-02-28')).season, '冬天');
  assert.deepEqual(partOfDay(at('2026-10-04', '04:59')), { id: 'dawn', label: '凌晨', clock: '04:59' });
  assert.deepEqual(['05:00', '09:30', '12:00', '15:00', '18:30', '20:00', '23:59'].map(time => partOfDay(at('2026-10-04', time)).label), ['早上', '上午', '中午', '下午', '傍晚', '晚上', '晚上']);
  assert.equal(lifeWeather({ current: { temperature: 17.6, code: 61 }, today: { code: 63, max: 19.4, min: 15.2, rain: 85 } }), '中雨，15℃ 到 19℃');
  assert.equal(lifeWeather(null), ''); assert.equal(lifeWeather({ today: { code: 4, max: 20, min: 10 } }), '10℃ 到 20℃');
});

test('the request carries her persona, the season, the time of day, the weather, the last days written and the memories only to avoid contradictions', () => {
  const recent = [{ date: '2026-10-13', items: ['晒了被子', '院子里的桂花开了'] }, { date: '2026-10-11', items: ['去溪边洗了衣服'] }, { date: '2026-10-14', items: ['今天的不算'] }, { date: '2026-09-30', items: [] }];
  const { systemPrompt, prompt } = lifeRequest({ persona: 'human', now: at('2026-10-14', '08:20'), weather: '小雨，15℃ 到 19℃', recent, memories: '- 名字叫小葵' });
  assert(systemPrompt.startsWith(LIFE_SYSTEM_PREFIX)); assert.match(systemPrompt, /变成鬼之前的祢豆子/, 'her persona prompt');
  assert.match(systemPrompt, /现在是10月中旬，秋天，早上 08:20，今天的天气是小雨，15℃ 到 19℃。写的事要合这个季节和天气；只写今天到现在为止的事/);
  assert.match(systemPrompt, /人类时期的祢豆子，写家里的日常/); assert.doesNotMatch(systemPrompt, /在箱子里打了个盹/);
  assert.match(systemPrompt, /只写你自己的事[^\n]*不要出现“你”/); assert.match(systemPrompt, /不写沉重的事：不写生病、受伤、吵架、战斗、鬼、离别和死亡/);
  assert.match(systemPrompt, /下面列着最近几天写过的，这次换一件不同的事/); assert.match(systemPrompt, /不要和它们矛盾；不要把对方写进你的小日子/);
  assert.match(prompt, /^<最近几天写过的小日子>（不要重复）\n- 10月13日 星期二：晒了被子；院子里的桂花开了\n- 10月11日 星期日：去溪边洗了衣服\n<\/最近几天写过的小日子>/);
  assert.doesNotMatch(prompt, /今天的不算|9月30日/, 'only earlier days that have something');
  assert.match(prompt, /<关于对方的记忆>（只用来避免矛盾，不要写进小日子）\n- 名字叫小葵\n<\/关于对方的记忆>/);
  assert.match(prompt, /请写10月14日 星期三（10月中旬，秋天，早上）你今天的小日子。$/);
  const demon = lifeRequest({ persona: 'demon', now: at('2027-01-20', '02:10') });
  assert.match(demon.systemPrompt, /变成鬼之后的祢豆子/); assert.match(demon.systemPrompt, /鬼时期的祢豆子，像小孩子一样过日子：比如在箱子里打了个盹、追着一只蝴蝶跑/);
  assert.match(demon.systemPrompt, /现在是1月中旬，冬天，凌晨 02:10。写的事要合这个季节；/, 'no weather: nothing about it'); assert.match(demon.systemPrompt, /现在是凌晨，今天才刚开始，写一件夜里的小事就好/);
  assert.match(demon.systemPrompt, /写一件具体的小事/); assert.doesNotMatch(demon.prompt, /最近几天|关于对方的记忆/);
});

test('her lines are cleaned: numbering, quotes, prefixes and Markdown go; anything about the user, sensitive or not a little thing is dropped; long ones are cut; at most two', () => {
  assert.deepEqual(cleanLife('1. 院子里的绣球开了。\n2. “试着做了糖渍梅子，有点酸”'), ['院子里的绣球开了', '试着做了糖渍梅子，有点酸']);
  assert.deepEqual(cleanLife('- **小日子**：晒了一下午的被子\n- 和茂一起捡了松果'), ['晒了一下午的被子', '和茂一起捡了松果']);
  assert.deepEqual(cleanLife('今天的小日子：晒了被子；去溪边洗了衣服；还剪了窗花'), ['晒了被子', '去溪边洗了衣服'], 'semicolons split, at most two');
  assert.deepEqual(cleanLife('想让你也尝尝我做的点心\n给对方留了一块\n在箱子里打了个盹'), ['在箱子里打了个盹'], 'nothing about the user');
  assert.deepEqual(cleanLife('好的，以下是今天的小日子\n密码是abc123456789\n嗯\nHere is something nice\n追着一只白蝴蝶跑了好远'), ['追着一只白蝴蝶跑了好远']);
  const long = cleanLife('早上起来发现院子里的桂花全都开了，香味一直飘到了屋子里面，忍不住在树下站了好久好久');
  assert.equal(long.length, 1); assert(Array.from(long[0]).length <= LIFE_LIMITS.itemChars, long[0]); assert.equal(long[0], '早上起来发现院子里的桂花全都开了，香味一直飘到了屋子里面', 'cut at the last comma that fits');
  assert.deepEqual(cleanLife('晒了被子\n晒了被子。'), ['晒了被子'], 'the same thing once');
  assert.deepEqual(cleanLife('晴光照进窗棂，我替门前的小菊掸去了露珠ાલ\n在灶边ҡар煮了栗子粥'), ['晴光照进窗棂，我替门前的小菊掸去了露珠'], 'stray letters of another script at the end go; a line with them inside is dropped');
  assert.deepEqual(cleanLife(''), []); assert.deepEqual(cleanLife('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三'), [], 'too long with nowhere to cut');
  assert.deepEqual(cleanLife('院子里的绣球开了 sk-mock-local-key', { redact: text => text.replace('sk-mock-local-key', '[已隐藏密钥]') }), [], 'a hidden key counts as sensitive');
});

test('she has mentioned it when a word of one of the things is in what she said', () => {
  assert.deepEqual([...lifeTerms('院子里的绣球开了')], ['院子', '子里', '绣球', '球开']);
  assert.deepEqual([...lifeTerms('试着做了糖渍梅子，有点酸')], ['糖渍', '渍梅', '梅子']);
  const items = ['院子里的绣球开了', '试着做了糖渍梅子，有点酸'];
  assert.equal(mentionsLife('今天院子里的绣球开得好好看。', items), true);
  assert.equal(mentionsLife('我做的梅子有点酸呢', items), true);
  assert.equal(mentionsLife('你今天辛苦啦，要早点休息哦。', items), false);
  assert.equal(mentionsLife('有点累，一起休息一下吧', items), false, 'common words do not count');
  assert.equal(mentionsLife('随便说点什么', []), false);
});

test('the line for the chat, the greeting rule and the diary line', () => {
  const day = { date: '2026-10-14', persona: 'human', items: ['院子里的绣球开了', '试着做了糖渍梅子，有点酸'], sharedAt: null };
  assert.equal(lifeLine(day), '你今天的小日子：院子里的绣球开了；试着做了糖渍梅子，有点酸。（这是你自己今天在月下小屋里的事。可以偶尔自然地提一句，不要每次都说，不要盖过对方的话题；对方问起你今天做了什么时，就照这个说。）');
  assert.match(lifeLine({ ...day, sharedAt: 1 }), /今天已经和对方说过了：对方问起再说，不用再主动提。）$/);
  assert.equal(lifeLine(null), ''); assert.equal(lifeLine({ items: [] }), '');
  assert.equal(lifeGreetingRule(day), '这次打招呼可以从你今天的一件小事说起：院子里的绣球开了。轻轻带一句就好，说完把话头交给对方（比如问问对方今天怎么样），不要讲成一段故事，也不要把对方写进这件事里。');
  assert.equal(lifeDiaryLine(day), '这一天你自己在月下小屋里的小事：院子里的绣球开了；试着做了糖渍梅子，有点酸。'); assert.equal(lifeDiaryLine(null), '');
  const plain = diaryRequest({ persona: 'human', date: '2026-10-14', digest: '对方：晚上好' }), withLife = diaryRequest({ persona: 'human', date: '2026-10-14', digest: '对方：晚上好', life: lifeDiaryLine(day) });
  assert.doesNotMatch(plain.systemPrompt + plain.prompt, /自己的小事/, 'without it the diary prompt is as before');
  assert.match(withLife.systemPrompt, /7\. 这一天你自己在月下小屋里的小事：[^\n]*这是你自己这一天真的做过的小事，日记里可以顺带写半句，不写也可以；主要还是写你和对方之间的事/);
  assert.match(withLife.prompt, /<这一天你自己的小事>\n这一天你自己在月下小屋里的小事：院子里的绣球开了；试着做了糖渍梅子，有点酸。\n<\/这一天你自己的小事>/);
  const both = diaryRequest({ persona: 'demon', date: '2026-10-14', digest: '对方：晚上好', focus: { count: 1, minutes: 25 }, night: '这天夜里 23:10，对方跟你道了晚安去睡了。', life: lifeDiaryLine(day) });
  assert.match(both.systemPrompt, /\n7\. 这一天你还陪对方专注了[^\n]*\n8\. 这天夜里 23:10[^\n]*\n9\. 这一天你自己在月下小屋里的小事/, 'numbered after the others');
});

test('data/life.json keeps one day per persona, the recent ones, and who said it when; it is written atomically and a broken file reads as empty', async t => {
  const directory = await mkdtemp(path.join(root, 'life-store-')), file = path.join(directory, 'data', 'life.json');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  const store = createLifeStore(file);
  assert.equal(await store.get('2026-10-14', 'human'), null); assert.deepEqual(await store.list(), []);
  const day = await store.put({ date: '2026-10-14', persona: 'human', items: ['院子里的绣球开了', '  试着做了糖渍梅子，有点酸  ', '第三件不要'], createdAt: 5, sharedAt: 9 });
  assert.deepEqual(day, { date: '2026-10-14', persona: 'human', items: ['院子里的绣球开了', '试着做了糖渍梅子，有点酸'], createdAt: 5, sharedAt: null, sharedVia: null, greetedAt: null }, 'a new day has not been said yet');
  await store.put({ date: '2026-10-14', persona: 'demon', items: ['在箱子里打了个盹'], createdAt: 6 });
  assert.equal((await store.get('2026-10-14', 'demon')).items[0], '在箱子里打了个盹'); assert.equal((await store.get('2026-10-14', 'human')).items.length, 2, 'the personas are kept apart');
  for (const date of ['2026-10-06', '2026-10-07', '2026-10-10', '2026-10-12', '2026-10-13']) await store.put({ date, persona: 'human', items: [`${date}的小事`], createdAt: 1 });
  assert.deepEqual((await store.recent('2026-10-14', 'human')).map(item => item.date), ['2026-10-13', '2026-10-12', '2026-10-10', '2026-10-07'], 'the 7 days before, of this persona, newest first');
  assert.deepEqual(await store.recent('2026-10-14', 'demon'), []);
  const marked = await store.mark('2026-10-14', 'human', { sharedAt: 100, sharedVia: 'greeting', greetedAt: 100 });
  assert.equal(marked.sharedAt, 100); assert.equal(marked.sharedVia, 'greeting'); assert.equal(marked.greetedAt, 100);
  assert.equal((await store.mark('2026-10-14', 'human', { sharedAt: 200, sharedVia: 'chat' })).sharedAt, 100, 'only the first time counts');
  assert.equal(await store.mark('2026-10-01', 'human', { sharedAt: 1 }), null);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, 1); assert.deepEqual(saved.days.map(item => `${item.date}|${item.persona}`), ['2026-10-06|human', '2026-10-07|human', '2026-10-10|human', '2026-10-12|human', '2026-10-13|human', '2026-10-14|demon', '2026-10-14|human']);
  assert.deepEqual((await readdir(path.dirname(file))).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left');
  for (let n = 1; n <= LIFE_LIMITS.keepDays + 3; n++) await store.put({ date: `2027-01-${String(n).padStart(2, '0')}`, persona: 'human', items: ['一件小事'], createdAt: 1 });
  assert.equal(new Set((await store.list()).map(item => item.date)).size, LIFE_LIMITS.keepDays, 'only the last days are kept');
  await writeFile(file, '{broken');
  assert.deepEqual(await store.list(), [], 'a broken file reads as empty');
  await store.put({ date: '2026-10-15', persona: 'human', items: ['重新开始'], createdAt: 1 });
  assert.deepEqual((await store.list()).map(item => item.items[0]), ['重新开始']);
});

// ---- 接到服务里 ----
const pad = value => String(value).padStart(2, '0');
function forecast(date) {
  const dates = [-1, 0, 1].map(offset => { const day = new Date(`${date}T12:00:00`); day.setDate(day.getDate() + offset); return localDateOf(day); });
  return { current: { time: `${date}T08:00`, temperature_2m: 17.6, weather_code: 61 }, daily: { time: dates, weather_code: [1, 63, 3], temperature_2m_max: [27.2, 19.4, 22.1], temperature_2m_min: [18.1, 15.2, 14.9], precipitation_probability_max: [5, 85, 20] } };
}
async function fixture(t, { extra = '', at: start = '2026-10-14T20:30:00', city = false } = {}) {
  const directory = await mkdtemp(path.join(root, 'life-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>life test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\n${city ? 'WEATHER_CITY=上海\nWEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n' : ''}${extra}`);
  const f = { directory, store, mock, configPath, clock: new Date(start).getTime(), lifeFile: path.join(store, 'life.json') };
  const weatherFetch = async url => new Response(JSON.stringify(forecast(localDateOf(f.clock))), { status: 200, headers: { 'content-type': 'application/json' } });
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => f.clock, weather: { fetch: weatherFetch } });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.service = f.app.application; f.service.greetingIntervalMs = 0; f.service.random = () => 0.99;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(started.status, 202, JSON.stringify(started.body)); return f.settle(id, count); };
  f.greet = async () => { const id = randomUUID(), response = await f.post('/api/greeting', { sessionId: id }); return { id, ...response.body }; };
  f.chatSystem = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.greetingSystem = () => String(f.mock.greetingRequests.at(-1).payload.input[0].content);
  f.saved = async () => JSON.parse(await readFile(f.lifeFile, 'utf8')).days;
  f.waitLife = async count => { for (let n = 0; n < 400 && (f.mock.lifeRequests.length < count || !(await readFile(f.lifeFile, 'utf8').then(text => JSON.parse(text).days.length >= count, () => false))); n++) await delay(25); };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}
const lifeOf = request => { const system = String(request.payload.input[0].content), prompt = String(request.payload.input.at(-1).content?.[0]?.text ?? request.payload.input.at(-1).content); return { system, prompt }; };

test('the first greeting of the day writes her day once (season, weather, persona in the request), the chat of that day uses the same one, the next day gets a new one that is told the last', async t => {
  const f = await fixture(t, { city: true });
  const first = await f.greet();
  assert(first.greeting, JSON.stringify(first));
  assert.equal(f.mock.lifeRequests.length, 1, 'the greeting waited for one');
  const { system, prompt } = lifeOf(f.mock.lifeRequests[0]);
  assert(system.startsWith(LIFE_SYSTEM_PREFIX)); assert.match(system, /变成鬼之前的祢豆子/); assert.match(system, /现在是10月中旬，秋天，晚上 20:30，今天的天气是中雨，15℃ 到 19℃。/);
  assert.doesNotMatch(prompt, /最近几天写过的小日子/, 'nothing written before');
  assert.equal(f.mock.lifeRequests[0].payload.model, 'gpt-6-astra');
  assert.deepEqual((await f.saved()).map(day => [day.date, day.persona, day.items]), [['2026-10-14', 'human', LIFE_ITEMS.human]]);
  assert(f.greetingSystem().includes(`你今天的小日子：${LIFE_ITEMS.human.join('；')}。（这是你自己今天在月下小屋里的事。可以偶尔自然地提一句，不要每次都说，不要盖过对方的话题`), f.greetingSystem());
  assert.doesNotMatch(f.greetingSystem(), /你自己刚才在做的一件小事/, 'she is not asked to make up another thing of her own');
  await f.say(first.id, '晚上好', 2);
  assert.match(f.chatSystem(), /你今天的小日子：院子里的绣球开了；试着做了糖渍梅子，有点酸。（/);
  await f.say(first.id, '帮我写一个 Python 函数，判断回文', 4);
  assert.doesNotMatch(f.chatSystem(), /你今天的小日子：/, 'not while she is asked for serious help');
  assert((await f.greet()).greeting); await f.say(randomUUID(), '在吗', 2);
  assert.equal(f.mock.lifeRequests.length, 1, 'one a day');
  f.clock += 86400000;
  assert((await f.greet()).greeting);
  assert.equal(f.mock.lifeRequests.length, 2, 'a new day, a new one');
  assert.match(lifeOf(f.mock.lifeRequests[1]).prompt, /<最近几天写过的小日子>（不要重复）\n- 10月14日 星期三：院子里的绣球开了；试着做了糖渍梅子，有点酸\n/);
  assert.deepEqual((await f.saved()).map(day => day.date), ['2026-10-14', '2026-10-15']);
});

test('the chat does not wait for it: the first message of the day starts it in the background and the next one has it; a switch of persona gets its own', async t => {
  const f = await fixture(t), id = randomUUID();
  f.mock.life.delayMs = 300;
  await f.say(id, '晚上好', 2);
  assert.doesNotMatch(f.chatSystem(), /你今天的小日子：/, 'not yet');
  await f.waitLife(1);
  await f.say(id, '还在吗', 4);
  assert.match(f.chatSystem(), /你今天的小日子：院子里的绣球开了/);
  await writeFile(f.configPath, (await readFile(f.configPath, 'utf8')) + 'PERSONA=demon\n');
  await f.say(id, '我回来啦', 6);
  await f.waitLife(2);
  assert.equal(f.mock.lifeRequests.length, 2); assert.match(lifeOf(f.mock.lifeRequests[1]).system, /变成鬼之后的祢豆子/);
  await f.say(id, '嗯嗯', 8);
  assert.match(f.chatSystem(), /你今天的小日子：在箱子里打了个盹；追着一只白蝴蝶跑了好远。/);
  assert.deepEqual((await f.saved()).map(day => day.persona).sort(), ['demon', 'human']);
});

test('the greeting starts from her day at most once a day (one coin), says so in life.json, and then the chat line says it was told', async t => {
  const f = await fixture(t);
  f.service.random = () => 0;
  const first = await f.greet();
  assert.equal(f.mock.greetingRequests.at(-1).life, LIFE_ITEMS.human[0], 'asked to start from it');
  assert.match(f.greetingSystem(), /这次打招呼可以从你今天的一件小事说起：院子里的绣球开了。轻轻带一句就好，说完把话头交给对方/);
  assert.match(first.greeting.text, /院子里的绣球开了/);
  const [day] = await f.saved();
  assert.equal(day.sharedVia, 'greeting'); assert.equal(day.sharedAt, f.clock); assert.equal(day.greetedAt, f.clock);
  await f.say(first.id, '我也想看看', 2);
  assert.match(f.chatSystem(), /你今天的小日子：[^\n]*今天已经和对方说过了：对方问起再说，不用再主动提。）/);
  await f.greet();
  assert.equal(f.mock.greetingRequests.at(-1).life, '', 'not twice in a day');
  f.clock += 86400000; f.service.random = () => 0.99;
  await f.greet();
  assert.equal(f.mock.greetingRequests.at(-1).life, '', 'the coin said no today');
  f.service.random = () => 0; await f.greet();
  assert.equal(f.mock.greetingRequests.at(-1).life, '', 'today was decided already');
});

test('a reply that brings it up marks it told', async t => {
  const f = await fixture(t), id = randomUUID();
  // 模拟模型的聊天回复固定是“你好，这是本地协议测试回复。流式输出正常。”：这件小事里有“本地”，算她说到了。
  f.mock.life.text = '翻了翻本地的旧相册\n在溪边坐了一会儿';
  assert((await f.greet()).greeting);
  assert.equal((await f.saved())[0].sharedAt, null);
  await f.say(id, '晚上好', 2);
  for (let n = 0; n < 100 && !(await f.saved())[0].sharedAt; n++) await delay(20);
  const [day] = await f.saved();
  assert.equal(day.sharedVia, 'chat'); assert.equal(day.greetedAt, null);
  await f.say(id, '还在吗', 4);
  assert.match(f.chatSystem(), /今天已经和对方说过了/);
});

test('what the model writes is cleaned before it is kept; a failed or empty answer leaves the greeting as it was and is not asked again at once', async t => {
  const f = await fixture(t);
  f.mock.life.text = '好的，以下是今天的小日子：\n1. **晒了一下午的被子**。\n2. 想让你也闻闻太阳的味道\n3. “和弟弟妹妹玩了跳房子”';
  assert((await f.greet()).greeting);
  assert.deepEqual((await f.saved())[0].items, ['晒了一下午的被子', '和弟弟妹妹玩了跳房子']);
  const failing = await fixture(t);
  failing.mock.life.mode = 'fail';
  const greeted = await failing.greet();
  assert(greeted.greeting, 'the greeting comes without it'); assert.doesNotMatch(failing.greetingSystem(), /你今天的小日子：/);
  failing.mock.life.mode = 'ok'; await failing.greet(); await failing.say(randomUUID(), '晚上好', 2);
  assert.equal(failing.mock.lifeRequests.length, 1, 'not asked again within the retry time');
  const empty = await fixture(t);
  empty.mock.life.text = '你今天辛苦啦\n好的';
  await empty.greet();
  assert.doesNotMatch(empty.greetingSystem(), /你今天的小日子：/); await assert.rejects(readFile(empty.lifeFile, 'utf8'), { code: 'ENOENT' }, 'nothing kept');
});

test('with the fast model on, writing her day uses it like the other background requests', async t => {
  const f = await fixture(t, { extra: 'AUTO_SWITCH_MODEL=on\nFAST_MODEL=gpt-fast-mock\n' });
  await f.greet();
  assert.equal(f.mock.lifeRequests.length, 1);
  assert.equal(f.mock.lifeRequests[0].payload.model, 'gpt-fast-mock'); assert.equal(f.mock.lifeRequests[0].payload.reasoning?.effort, 'none');
});

test('HER_LIFE=off: nothing is written or asked and there is no line; switched on in Settings it comes back', async t => {
  const f = await fixture(t, { extra: 'HER_LIFE=off\n' }), id = randomUUID();
  assert.equal((await readConfig(f.configPath)).herLife, false); assert.equal((await f.get('/api/connection')).body.herLife, false);
  assert.equal((await f.get('/api/settings')).body.settings.HER_LIFE, 'off');
  f.service.random = () => 0;
  await f.greet(); await f.say(id, '晚上好', 2);
  assert.equal(f.mock.lifeRequests.length, 0);
  assert.doesNotMatch(f.greetingSystem(), /你今天的小日子：/); assert.doesNotMatch(f.chatSystem(), /你今天的小日子：/);
  assert.match(f.greetingSystem(), /你自己刚才在做的一件小事|现在是什么时候|看到对方来了的心情|关心对方今天过得怎么样/, 'the greeting picks its angle as before');
  const saved = await f.post('/api/settings', { changes: { HER_LIFE: true } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.settings.HER_LIFE, 'on'); assert.match(await readFile(f.configPath, 'utf8'), /^HER_LIFE=on$/m);
  assert.equal(saved.body.status.herLife, true);
  await f.greet();
  assert.equal(f.mock.lifeRequests.length, 1); assert.match(f.greetingSystem(), /你今天的小日子/);
  assert.deepEqual(validateChanges({ HER_LIFE: false }, null), { HER_LIFE: 'off' }); assert.throws(() => validateChanges({ HER_LIFE: 'maybe' }, null), /她自己的小日子只能是 on、off 之一/);
});

test('that day\'s diary is told what she did herself', async t => {
  const f = await fixture(t, { at: new Date().toISOString() }), id = randomUUID();
  f.clock = Date.now();
  await f.greet(); await f.say(id, '今天下班路上淋雨了', 2);
  const today = localDateOf(f.clock), tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(9, 0, 0, 0);
  f.clock = tomorrow.getTime();
  const filled = await f.post('/api/diary/fill', { scope: 'yesterday' });
  assert.equal(filled.status, 200, JSON.stringify(filled.body));
  for (let n = 0; n < 200 && !f.mock.diaryRequests.length; n++) await delay(25);
  const asked = JSON.stringify(f.mock.diaryRequests.at(-1).payload.input);
  assert(asked.includes(`这一天你自己在月下小屋里的小事：${LIFE_ITEMS.human.join('；')}。`), asked.slice(0, 400));
  assert.equal(today, localDateOf(Date.now()));
});

test('before an upgrade data/life.json is copied as it is, and the manifest names it without its content', async t => {
  const directory = await mkdtemp(path.join(root, 'life-backup-'));
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  const target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  const body = '{"version":1,"days":[{"date":"2026-10-14","persona":"human","items":["synthetic-life-item"],"createdAt":1,"sharedAt":null,"sharedVia":null,"greetedAt":null}]}\n';
  await writeFile(path.join(target, 'data', 'life.json'), body);
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['life.json']);
  assert.equal(await readFile(path.join(backupDir, 'life.json'), 'utf8'), body);
  assert.equal(JSON.stringify(manifest).includes('synthetic-life-item'), false);
});
