import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { systemPromptFor } from '../persona.mjs';
import { diaryRequest } from '../diary.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { GOODNIGHT_SYSTEM_PREFIX, STORY_SYSTEM_PREFIX, GOODNIGHT_LIMITS, GOODNIGHT_LINES, BEDTIME_STORIES, isNight, nightOf, nightOn, createNightStore, lastNightNote, LAST_NIGHT_RULE, nightDiaryLine, goodnightRequest, storyRequest, cleanGoodnight, cleanStory, pickLine } from '../goodnight.mjs';
import { sleepNote, SLEEP_NOTE, URGE_LIMITS } from '../goodnight.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { GOODNIGHTS, STORIES } from './goodnight-mock.mjs';
import { DIARIES } from './diary-mock.mjs';

// 睡前的晚安：只在夜里（21:30 到次日 5:00）；按当前人设、时间、记忆、今天的日子和天气说一两句，还能讲一个睡前故事；不开思考、限制长度；
// 模型没说成时用本地准备的句子；不写进聊天历史，只记下道晚安的时刻（data/goodnight.json），第二天第一次问候可以问一句昨晚睡得好吗，
// 那一天的日记也带上。全部在 test/tmp 下的独立目录里，只用本地模拟模型和假的天气服务。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const at = (date, time = '23:10') => new Date(`${date}T${time}:00`);

test('night is from half past nine in the evening to five in the morning, and belongs to the evening it started on', () => {
  assert.deepEqual([['21:29', false], ['21:30', true], ['23:59', true], ['00:00', true], ['04:59', true], ['05:00', false], ['14:00', false]].map(([time]) => [time, isNight(at('2026-10-02', time))]), [['21:29', false], ['21:30', true], ['23:59', true], ['00:00', true], ['04:59', true], ['05:00', false], ['14:00', false]]);
  assert.equal(nightOf(at('2026-10-02', '23:40').getTime()), '2026-10-02');
  assert.equal(nightOf(at('2026-10-03', '01:20').getTime()), '2026-10-02', 'after midnight it is still last night');
  assert.equal(nightOf(at('2026-10-03', '05:00').getTime()), '2026-10-03');
});

test('the store keeps one good night per night (the last time, and whether a story was told) and starts again when it cannot be read', async t => {
  const directory = await mkdtemp(path.join(root, 'goodnight-store-')), file = path.join(directory, 'data', 'goodnight.json'), store = createNightStore(file);
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.deepEqual(await store.list(), [], 'no file yet');
  assert.equal(await store.told(at('2026-10-02').getTime()), null, 'no story before a good night');
  await store.add(at('2026-10-02', '23:10').getTime());
  assert.deepEqual(await store.told(at('2026-10-02', '23:12').getTime()), { at: at('2026-10-02', '23:10').getTime(), story: true });
  await store.add(at('2026-10-03', '00:40').getTime());
  await store.add(at('2026-10-03', '22:05').getTime());
  const nights = await store.list();
  assert.deepEqual(nights, [{ at: at('2026-10-03', '00:40').getTime(), story: true }, { at: at('2026-10-03', '22:05').getTime(), story: false }], 'the same night once, at its latest time, keeping its story');
  assert.deepEqual(nightOn(nights, '2026-10-02'), nights[0]); assert.equal(nightOn(nights, '2026-10-01'), null);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, 1); assert.deepEqual(saved.nights, nights);
  await writeFile(file, '{broken');
  await assert.rejects(store.list(), error => error.status === 500 && /已损坏/.test(error.message));
  await store.add(at('2026-10-04', '23:00').getTime());
  assert.deepEqual((await store.list()).map(night => nightOf(night.at)), ['2026-10-04'], 'a broken file starts again');
  for (let day = 1; day <= 95; day++) await store.add(new Date(2026, 0, day, 23, 0).getTime());
  assert.equal((await store.list()).length, GOODNIGHT_LIMITS.nights, 'only the latest nights are kept');
});

test('the next day\'s first greeting may ask how you slept, and that day\'s diary may mention it', () => {
  const nights = [{ at: at('2026-10-02', '23:40').getTime(), story: true }];
  assert.deepEqual(lastNightNote(nights, at('2026-10-03', '08:30')), { night: '2026-10-02', line: '昨晚 23:40，用户跟你道了晚安去睡了，你还给用户讲了一个睡前故事。' });
  assert.equal(lastNightNote(nights, at('2026-10-03', '04:59')), null, 'not before five');
  assert.equal(lastNightNote(nights, at('2026-10-03', '18:00')), null, 'not in the evening');
  assert.equal(lastNightNote(nights, at('2026-10-04', '08:30')), null, 'only the night before');
  assert.deepEqual(lastNightNote([{ at: at('2026-10-03', '01:20').getTime(), story: false }], at('2026-10-03', '09:00')), { night: '2026-10-02', line: '今天凌晨 01:20，用户跟你道了晚安去睡了。' });
  assert.match(LAST_NIGHT_RULE, /可以顺口问一句昨晚睡得好不好，只问这一句/);
  assert.equal(nightDiaryLine(nights, '2026-10-02'), '这天夜里 23:40，对方跟你道了晚安去睡了，睡前你讲了一个小故事。');
  assert.equal(nightDiaryLine(nights, '2026-10-03'), '');
  // 日记：道过晚安的日子多一条要求和一段；没有时和原来一字不差。
  const base = { persona: 'human', date: '2026-10-02', digest: '对方：你好', memories: '' };
  const night = diaryRequest({ ...base, night: nightDiaryLine(nights, '2026-10-02') });
  assert(night.systemPrompt.startsWith(diaryRequest(base).systemPrompt + '\n7. 这天夜里 23:40，对方跟你道了晚安去睡了，睡前你讲了一个小故事。这是真的发生过的事'));
  assert.match(night.prompt, /对方：你好\n<\/这一天的对话>\n<这天夜里>\n这天夜里 23:40，对方跟你道了晚安去睡了，睡前你讲了一个小故事。\n<\/这天夜里>\n请写这一天的日记。$/);
  assert.match(diaryRequest({ ...base, focus: { count: 1, minutes: 25 }, night: '这天夜里 23:40，对方跟你道了晚安去睡了。' }).systemPrompt, /\n7\. 这一天你还陪对方专注了[^\n]*\n8\. 这天夜里 23:40/);
  assert.equal(diaryRequest({ ...base, night: '' }).systemPrompt, diaryRequest(base).systemPrompt);
});

test('the good-night and story prompts follow the persona, and what the model says is tidied up', () => {
  for (const persona of ['human', 'demon']) {
    const { systemPrompt, prompt } = goodnightRequest({ persona, context: '当前本机时间：2026年10月2日 星期五 23:10（Asia/Shanghai，UTC+08:00）。' });
    assert(systemPrompt.startsWith(GOODNIGHT_SYSTEM_PREFIX + '：')); assert(systemPrompt.includes(systemPromptFor(persona))); assert(systemPrompt.includes('23:10'));
    assert.match(systemPrompt, /不超过五十个字/); assert.match(systemPrompt, /不要提问/); assert.match(systemPrompt, /记忆里没有的事一概不提/);
    assert.equal(prompt, '（夜深了，对方说要去睡了。）');
    const story = storyRequest({ persona, context: '' });
    assert(story.systemPrompt.startsWith(STORY_SYSTEM_PREFIX + '：')); assert(story.systemPrompt.includes(systemPromptFor(persona)));
    assert.match(story.systemPrompt, /150 到 300 个字/); assert.match(story.systemPrompt, /没有惊吓、争吵和悬念/); assert.equal(story.prompt, '（对方躺好了，等你讲一个睡前故事。）');
  }
  assert.match(goodnightRequest({ persona: 'demon' }).systemPrompt, /用你鬼时期的样子说：像刚学会说话的小孩子，加起来不超过二十个字，每句只有几个字，可以断断续续地说/);
  // 最近说过的晚安和讲过的故事（开头的 40 个字）：请她换个说法、换个故事；没有时提示里没有这一条。
  assert.match(goodnightRequest({ persona: 'human', recent: ['a', 'b', 'c', 'd'] }).systemPrompt, /\n最近几次说晚安说过：“b”、“c”、“d”。这次换个不一样的说法，也不要每次都提同一件事。$/);
  assert.doesNotMatch(goodnightRequest({ persona: 'human' }).systemPrompt, /最近几次说晚安/);
  assert(storyRequest({ persona: 'demon', recent: ['（掏出小纸条，轻轻念给你听）\n小兔子，困了。' + '它'.repeat(60)] }).systemPrompt.endsWith(`\n最近讲过的故事是这样开头的：“（掏出小纸条，轻轻念给你听）小兔子，困了。${'它'.repeat(19)}……”。这次讲一个不一样的故事，换一个主角。`));
  assert.doesNotMatch(storyRequest({ persona: 'human' }).systemPrompt, /最近讲过的故事/);
  assert.match(storyRequest({ persona: 'human' }).systemPrompt, /主角和地方自己想，每次都不一样/);
  assert.match(goodnightRequest({ persona: 'human' }).systemPrompt, /用你人类时期的样子说/);
  assert.match(storyRequest({ persona: 'demon' }).systemPrompt, /把故事写在小纸条上：先写一句“（掏出小纸条，轻轻念给你听）”，纸条上的故事用小孩子的话写/);
  assert.match(goodnightRequest({ persona: 'human', advice: '明天有小雨，出门要带伞' }).systemPrompt, /今天是什么日子，或者天气（明天有小雨，出门要带伞）。只挑一件/);
  assert.doesNotMatch(goodnightRequest({ persona: 'human' }).systemPrompt, /或者天气/);
  assert.equal(cleanGoodnight('祢豆子：“晚安，好好睡。”'), '晚安，好好睡。');
  assert.equal(cleanGoodnight('**晚安**，今天辛苦了。\n\n\n（帮你盖好被子）'), '晚安，今天辛苦了。\n（帮你盖好被子）');
  const long = cleanGoodnight('晚安，好好睡一觉吧。'.repeat(20));
  assert(Array.from(long).length <= GOODNIGHT_LIMITS.nightChars && long.endsWith('。'), long);
  assert.equal(cleanGoodnight('晚'.repeat(120)), '', 'no sentence end within the limit');
  assert.equal(cleanStory('睡前故事：从前有一只小猫。'), '', 'too short to be a story');
  const story = '从前，山里有一只小兔子。'.repeat(12);
  assert.equal(cleanStory('# 小兔子\n' + story), story, 'a title line is dropped');
  assert.equal(cleanStory('《小兔子》\n\n' + story), story);
  const clipped = cleanStory(story.repeat(3));
  assert(Array.from(clipped).length <= GOODNIGHT_LIMITS.storyChars && clipped.endsWith('。'), 'cut at the end of a sentence');
  assert.equal(cleanStory(BEDTIME_STORIES.demon[0]), BEDTIME_STORIES.demon[0], 'the little note keeps its lines');
  for (const persona of ['human', 'demon']) {
    for (const line of GOODNIGHT_LINES[persona]) assert.equal(cleanGoodnight(line), line);
    for (const text of BEDTIME_STORIES[persona]) { const size = Array.from(text.replace(/\s/g, '')).length; assert(size >= 130 && size <= 300, `${persona}: ${size}`); }
  }
  assert.equal(pickLine(['a', 'b', 'c'], () => 0.99), 'c'); assert.equal(pickLine(['a', 'b'], () => 0), 'a');
});

// 服务：可以拨的时钟（clock.value）、假的天气服务、本地模拟模型。
async function fixture(t, { extra = '', time = at('2026-10-02', '23:10'), key = 'mock-local-key' } = {}) {
  const directory = await mkdtemp(path.join(root, 'goodnight-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>goodnight test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=${key}\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nWEATHER_CITY=上海\nWEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n${extra}`);
  const clock = { value: time };
  // 假的天气服务：今天晴，明天有雨。
  const weatherFetch = async url => {
    const today = new Date(clock.value), day = offset => { const date = new Date(today); date.setDate(date.getDate() + offset); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };
    return new Response(JSON.stringify({ current: { time: day(0) + 'T23:00', temperature_2m: 18.2, weather_code: 0 }, daily: { time: [day(-1), day(0), day(1)], weather_code: [1, 0, 63], temperature_2m_max: [25, 26, 19], temperature_2m_min: [16, 17, 14], precipitation_probability_max: [0, 0, 90] } }), { headers: { 'content-type': 'application/json' } });
  };
  const f = { directory, mock, configPath, clock, nightFile: path.join(store, 'goodnight.json') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => clock.value, weather: { fetch: weatherFetch } });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body = {}, options = {}) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body), ...options }); return { status: response.status, body: await response.json() }; };
  f.goodnight = () => f.post('/api/goodnight'); f.story = () => f.post('/api/goodnight/story');
  f.nights = async () => JSON.parse(await readFile(f.nightFile, 'utf8')).nights;
  f.greet = async () => { f.app.application.lastGreetingAt = 0; return (await f.post('/api/greeting', { sessionId: randomUUID() })).body; };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('at night she says good night in the current persona, with the time, the memory and tomorrow\'s weather; nothing goes into the chat', async t => {
  const f = await fixture(t);
  assert.equal((await f.get('/api/connection')).body.goodnight, true, 'on by default');
  assert.equal((await f.post('/api/memory/add', { content: '名字叫小葵', category: 'identity' })).status, 200);
  const said = await f.goodnight();
  assert.equal(said.status, 200, JSON.stringify(said.body));
  assert.deepEqual(said.body, { text: GOODNIGHTS.human, persona: 'human', source: 'model', kind: 'goodnight', at: f.clock.value.getTime() });
  assert.equal(f.mock.goodnightRequests.length, 1); assert.equal(f.mock.requests.length, 0, 'not a chat request');
  const [request] = f.mock.goodnightRequests;
  assert.equal(request.kind, 'goodnight'); assert(request.system.startsWith(GOODNIGHT_SYSTEM_PREFIX + '：')); assert(request.system.includes(systemPromptFor('human')));
  assert.match(request.system, /当前本机时间：2026年10月2日 星期五 23:10/); assert.match(request.system, /- 个人信息：名字叫小葵/);
  assert.match(request.system, /用户所在的城市是上海。那里现在 18℃，晴；[^\n]*明天中雨，14℃ 到 19℃，降水概率 90%。/, 'tomorrow\'s weather at night');
  assert.match(request.system, /或者天气（明天有中雨，降水概率 90%，出门要带伞；明天要降温（最高 19℃，今天 26℃），要多穿一点）/);
  assert.equal(request.reasoning, undefined, 'thinking is off'); assert.equal((request.tools || []).length, 0, 'no tools');
  assert.equal(request.maxOutputTokens, GOODNIGHT_LIMITS.nightTokens); assert.equal(request.prompt, '（夜深了，对方说要去睡了。）');
  // 睡前故事：同样一次性请求，长一些。
  const story = await f.story();
  assert.deepEqual(story.body, { text: STORIES.human, persona: 'human', source: 'model', kind: 'story', at: f.clock.value.getTime() });
  const told = f.mock.goodnightRequests.at(-1);
  assert.equal(told.kind, 'story'); assert(told.system.startsWith(STORY_SYSTEM_PREFIX + '：')); assert.equal(told.maxOutputTokens, GOODNIGHT_LIMITS.storyTokens); assert.equal(told.reasoning, undefined);
  // 只记下了道晚安的时刻，聊天历史里什么都没有。
  assert.deepEqual(await f.nights(), [{ at: f.clock.value.getTime(), story: true }]);
  assert.equal((await f.get('/api/sessions')).body.sessions.length, 0);
  // 鬼时期：按她的样子说，故事写在小纸条上。
  assert.equal((await f.post('/api/settings', { changes: { PERSONA: 'demon' } })).status, 200);
  f.clock.value = at('2026-10-03', '00:30');
  assert.deepEqual((await f.goodnight()).body, { text: GOODNIGHTS.demon, persona: 'demon', source: 'model', kind: 'goodnight', at: f.clock.value.getTime() });
  assert(f.mock.goodnightRequests.at(-1).system.includes(systemPromptFor('demon')));
  assert.match(f.mock.goodnightRequests.at(-1).system, /用你鬼时期的样子说/);
  assert(f.mock.goodnightRequests.at(-1).system.includes(`最近几次说晚安说过：“${GOODNIGHTS.human}”。这次换个不一样的说法`), 'she is asked to say it differently from last time');
  assert.equal((await f.story()).body.text, STORIES.demon);
  assert.match(f.mock.goodnightRequests.at(-1).system, /把故事写在小纸条上/);
  assert.match(f.mock.goodnightRequests.at(-1).system, /最近讲过的故事是这样开头的：“从前，山脚下有一间小木屋/, 'and to tell a different story');
  assert.deepEqual(await f.nights(), [{ at: f.clock.value.getTime(), story: true }], 'the same night, at its last good night');
});

test('when the model fails, is too slow, says too much or is not set up, she says one of her own lines', async t => {
  const f = await fixture(t);
  f.mock.goodnight.mode = 'fail';
  let said = (await f.goodnight()).body;
  assert.equal(said.source, 'local'); assert(GOODNIGHT_LINES.human.includes(said.text), said.text);
  said = (await f.story()).body;
  assert.equal(said.source, 'local'); assert(BEDTIME_STORIES.human.includes(said.text));
  assert.deepEqual(await f.nights(), [{ at: f.clock.value.getTime(), story: true }], 'it still counts as good night');
  // 说了一大段、找不到句末的：不要。
  f.mock.goodnight.mode = 'ok'; f.mock.goodnight.text = '晚'.repeat(150);
  assert.equal((await f.goodnight()).body.source, 'local');
  f.mock.goodnight.text = '';
  // 迟迟不说：到时间就放弃，上游连接也断开。
  f.mock.goodnight.mode = 'hang'; f.app.application.nightTimeoutMs = 300;
  const started = Date.now();
  said = (await f.goodnight()).body;
  assert.equal(said.source, 'local'); assert(Date.now() - started < 5000);
  for (let n = 0; n < 80 && !f.mock.goodnightRequests.at(-1).closed; n++) await delay(25);
  assert.equal(f.mock.goodnightRequests.at(-1).closed, true, 'the upstream request was aborted');
  // 页面不等了：服务也放弃这次生成，之后照常。
  f.app.application.nightTimeoutMs = GOODNIGHT_LIMITS.nightTimeoutMs;
  const count = f.mock.goodnightRequests.length, controller = new AbortController();
  const abandoned = f.post('/api/goodnight', {}, { signal: controller.signal }).catch(error => error.name);
  for (let n = 0; n < 80 && f.mock.goodnightRequests.length === count; n++) await delay(25);
  controller.abort(); assert.equal(await abandoned, 'AbortError');
  for (let n = 0; n < 80 && (!f.mock.goodnightRequests.at(-1).closed || f.app.application.nightTask); n++) await delay(25);
  assert.equal(f.app.application.nightTask, null);
  f.mock.goodnight.mode = 'ok';
  assert.equal((await f.goodnight()).body.source, 'model');
  // 没配置好密钥：不发请求，直接用本地的句子。
  const g = await fixture(t, { key: '' });
  said = (await g.goodnight()).body;
  assert.equal(said.source, 'local'); assert.equal(g.mock.goodnightRequests.length, 0);
});

test('good night is refused in the daytime, when it is switched off, and while she is still saying the last one', async t => {
  const f = await fixture(t, { time: at('2026-10-02', '14:00') });
  let refused = await f.goodnight();
  assert.equal(refused.status, 409); assert.match(refused.body.error, /晚上 9 点半以后才说晚安/);
  f.clock.value = at('2026-10-02', '21:29'); assert.equal((await f.story()).status, 409);
  assert.equal(f.mock.goodnightRequests.length, 0);
  await assert.rejects(readFile(f.nightFile), error => error.code === 'ENOENT', 'nothing recorded');
  // 还在说上一句：第二句等一等。
  f.clock.value = at('2026-10-02', '21:30'); f.mock.goodnight.delayMs = 400;
  const [a, b] = await Promise.all([f.goodnight(), (async () => { await delay(100); return f.goodnight(); })()]);
  assert.equal(a.status, 200); assert.equal(b.status, 409); assert.match(b.body.error, /她还在想上一句/);
  f.mock.goodnight.delayMs = 0;
  // 关掉晚安：设置里的开关。
  const saved = await f.post('/api/settings', { changes: { GOODNIGHT: false } });
  assert.equal(saved.status, 200); assert.equal(saved.body.settings.GOODNIGHT, 'off'); assert.equal(saved.body.status.goodnight, false);
  assert.match(await readFile(f.configPath, 'utf8'), /^GOODNIGHT=off$/m);
  refused = await f.goodnight();
  assert.equal(refused.status, 409); assert.match(refused.body.error, /晚安关着/);
  assert.equal((await f.post('/api/settings', { changes: { GOODNIGHT: 'on' } })).body.status.goodnight, true);
  assert.equal((await f.goodnight()).status, 200);
});

test('the next day\'s first greeting asks how you slept, only once; that day\'s diary mentions the good night', async t => {
  const f = await fixture(t, { time: at('2026-10-02', '20:00') });
  // 那天晚上聊过一句（日记要有对话的日子才写），23:40 道了晚安。
  const id = randomUUID();
  assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '今天好累' })).status, 202);
  for (let n = 0; n < 600 && (await f.get('/api/sessions/' + id)).body.messages?.at(-1)?.status !== 'done'; n++) await delay(25);
  f.app.application.store.db.prepare('UPDATE messages SET created_at=? WHERE conversation_id=?').run(at('2026-10-02', '20:00').getTime(), id);
  f.clock.value = at('2026-10-02', '23:40'); assert.equal((await f.goodnight()).status, 200);
  // 第二天早上：第一次问候里有这件事和那条要求，下一次就没有了。
  f.clock.value = at('2026-10-03', '08:30');
  assert(await f.greet());
  let request = f.mock.greetingRequests.at(-1);
  assert.match(request.system, /\n昨晚 23:40，用户跟你道了晚安去睡了。\n/); assert(request.system.includes(LAST_NIGHT_RULE));
  f.clock.value = at('2026-10-03', '12:00'); await f.greet();
  request = f.mock.greetingRequests.at(-1);
  assert.doesNotMatch(request.system, /道了晚安/); assert(!request.system.includes(LAST_NIGHT_RULE));
  // 那一天的日记带上这天夜里道了晚安。
  const rewrite = await f.post('/api/diary/rewrite', { date: '2026-10-02' });
  assert.equal(rewrite.status, 200, JSON.stringify(rewrite.body));
  for (let n = 0; n < 600 && (await f.get('/api/diary')).body.pending.length; n++) await delay(25);
  const diary = f.mock.diaryRequests.at(-1);
  assert.match(diary.prompt, /<这天夜里>\n这天夜里 23:40，对方跟你道了晚安去睡了。\n<\/这天夜里>/); assert.match(diary.system, /\n7\. 这天夜里 23:40，对方跟你道了晚安去睡了。这是真的发生过的事/);
  assert.equal((await f.get('/api/diary')).body.entries[0].text, DIARIES.human);
});

test('the upgrade backup copies the good-night times with the other data files', async t => {
  const directory = await mkdtemp(path.join(root, 'goodnight-backup-')), target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  await writeFile(path.join(target, 'data', 'diary.json'), '{"version":1,"entries":[],"deleted":[],"clearedBefore":""}\n');
  await writeFile(path.join(target, 'data', 'goodnight.json'), '{"version":1,"nights":[{"at":1790000000000,"story":true}]}\n');
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['diary.json', 'goodnight.json']);
  assert.equal(await readFile(path.join(backupDir, 'goodnight.json'), 'utf8'), await readFile(path.join(target, 'data', 'goodnight.json'), 'utf8'));
  assert.equal(JSON.stringify(manifest).includes('1790000000000'), false, 'the manifest has names, sizes and hashes only');
});

// 夜里聊天时别条条都催睡觉（2026-10-12 凌晨实测：快模型几乎每条回复都说“早点睡”“快放下手机”）。
test('at night, once she has urged sleep in this conversation lately, the next turns ask her not to urge it again; in the daytime or without it there is no such line', async t => {
  assert.deepEqual(URGE_LIMITS, { replies: 8, withinMs: 3 * 60 * 60 * 1000 });
  const night = at('2026-10-12', '00:30'), day = at('2026-10-12', '14:00');
  for (const said of ['这么晚了，快去睡吧。', '早点休息哦。', '快把手机放下，乖乖去睡觉。', '（揉揉眼睛）晚安。', '别熬夜啦。', '吃完赶紧睡哦？', '要不你试着闭眼眯一会儿？']) assert.equal(sleepNote({ said: ['你好呀', said], now: night }), SLEEP_NOTE, said);
  assert.equal(sleepNote({ said: ['你好呀。', '今天辛苦啦，想吃点什么？'], now: night }), '', 'she has not urged it');
  assert.equal(sleepNote({ said: ['快去睡吧。'], now: day }), '', 'not at night');
  assert.match(SLEEP_NOTE, /说一次就够：这一轮别再催对方睡觉、休息/); assert.match(SLEEP_NOTE, /对方自己说起困了、睡不着、要去睡了，再顺着说/);
  // 接到聊天里：深夜的开场问候催过睡觉，回她的那一轮和下一轮系统提示里都有这一行；白天同样的问候不带。
  const f = await fixture(t, { time: night });
  const chatSystem = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  const reply = async (sessionId, message, greeting = null) => {
    assert.equal((await f.post('/api/runs', { sessionId, requestId: randomUUID(), message, ...(greeting ? { greeting: { id: greeting } } : {}) })).status, 202);
    for (let n = 0; n < 400; n++) { const view = (await f.get('/api/sessions/' + sessionId)).body; if (!view.busy && view.messages?.at(-1)?.role === 'assistant' && view.messages.at(-1).status === 'done') return view; await delay(25); }
    throw new Error('run did not settle');
  };
  f.mock.greeting.text = '这么晚了还不睡呀，快去休息吧。';
  const id = randomUUID(); f.app.application.lastGreetingAt = 0;
  const greeted = (await f.post('/api/greeting', { sessionId: id })).body.greeting;
  assert.equal(greeted.text, '这么晚了还不睡呀，快去休息吧。');
  await reply(id, '好无聊', greeted.id);
  assert(chatSystem().includes(SLEEP_NOTE), 'the turn after her nagging greeting');
  await reply(id, '你在干嘛');
  assert(chatSystem().includes(SLEEP_NOTE), 'still within a few hours of it');
  const plain = randomUUID(); await reply(plain, '在吗');
  assert(!chatSystem().includes(SLEEP_NOTE), 'a new conversation where she has not urged anything');
  f.clock.value = day; f.app.application.lastGreetingAt = 0;
  const daytime = randomUUID(), noon = (await f.post('/api/greeting', { sessionId: daytime })).body.greeting;
  await reply(daytime, '好无聊', noon.id);
  assert(!chatSystem().includes(SLEEP_NOTE), 'in the daytime it is fine to say rest');
});
