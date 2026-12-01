import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { birthdayFrom } from '../special-days.mjs';
import { nameContent, birthdayContent, needsOnboarding, knownBasics, nameOf, finishRequest, finishFallback, LATER_LINES, ONBOARDING_SYSTEM_PREFIX } from '../onboarding.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { ONBOARDING_LINES } from './onboarding-mock.mjs';

// 第一次见面的引导：她还不认识你（记忆里没有名字和生日、也没设所在城市）、也没做过或跳过时出现，一份数据只一次，“重新认识一下”再来；
// 名字和生日记进长期记忆的个人信息（来源方式 onboarding），最后一句按当前人设说，模型没说成时用准备好的话。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function serve(t, extra = '', { key = 'mock-local-key' } = {}) {
  const directory = await mkdtemp(path.join(root, 'onboarding-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>onboarding test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=${key}\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nWEATHER=off\n${extra}`);
  const f = { directory, mock, configPath, statePath: path.join(directory, 'data', 'onboarding.json') };
  f.app = createNezukoServer({ configPath, indexPath, reminderTickMs: 3600000 });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.shows = async () => (await f.get('/api/connection')).body.onboarding;
  f.view = async () => (await f.get('/api/onboarding')).body;
  f.memory = async () => (await f.get('/api/memory')).body.items;
  t.after(async () => { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('what she writes down: a name in a few words, a birthday by the solar or lunar calendar that the special days understand, and when the guide shows', () => {
  assert.deepEqual(nameContent(' 小葵 '), { name: '小葵', content: '名字叫小葵' });
  assert.deepEqual(nameContent('我叫 小葵'), { name: '小葵', content: '名字叫小葵' }); assert.equal(nameContent('叫我阿葵').content, '名字叫阿葵');
  for (const bad of ['', '   ', '我叫', 'a'.repeat(21)]) assert.throws(() => nameContent(bad), error => error.status === 400, JSON.stringify(bad));
  const cases = [[{ month: 3, day: 5 }, '生日是3月5日', 'solar'], [{ month: 2, day: 29 }, '生日是2月29日', 'solar'], [{ month: 8, day: 3, lunar: true }, '生日是农历八月初三', 'lunar'], [{ month: 1, day: 1, lunar: true }, '生日是农历正月初一', 'lunar'], [{ month: 11, day: 21, lunar: true }, '生日是农历冬月廿一', 'lunar'], [{ month: 12, day: 30, lunar: true }, '生日是农历腊月三十', 'lunar'], [{ month: 12, day: 20, lunar: true }, '生日是农历腊月二十', 'lunar']];
  for (const [input, content, calendar] of cases) {
    const result = birthdayContent(input);
    assert.equal(result.content, content); assert.deepEqual({ calendar: result.birthday.calendar, month: result.birthday.month, day: result.birthday.day }, { calendar, month: input.month, day: input.day });
    assert.equal(birthdayFrom([{ category: 'identity', content, updatedAt: 1 }])?.calendar, calendar, 'the special days read it back');
  }
  for (const [input, message] of [[{ month: 2, day: 30 }, /2月没有30日/], [{ month: 4, day: 31 }, /4月没有31日/], [{ month: 13, day: 1 }, /月份或日子不对/], [{ month: 0, day: 1 }, /月份或日子不对/], [{ month: 6, day: 31, lunar: true }, /农历的日子最多到三十/], [{ month: 'x', day: 1 }, /月份或日子不对/]]) assert.throws(() => birthdayContent(input), error => error.status === 400 && message.test(error.message), JSON.stringify(input));
  // 出现：一样都不知道，也没做过；做过、跳过以后不出现；“重新认识一下”以后不管知道什么都出现。
  const none = knownBasics({ items: [], config: {} });
  assert.equal(needsOnboarding({ state: null, known: none }), true);
  for (const known of [{ ...none, name: '名字叫小葵' }, { ...none, city: '上海' }, { ...none, birthday: '生日是3月5日' }]) assert.equal(needsOnboarding({ state: null, known }), false, JSON.stringify(known));
  for (const status of ['done', 'skipped']) assert.equal(needsOnboarding({ state: { status }, known: none }), false, status);
  assert.equal(needsOnboarding({ state: { status: 'again' }, known: { name: '名字叫小葵', city: '上海', birthday: '生日是3月5日' } }), true);
  assert.deepEqual(knownBasics({ items: [{ category: 'identity', content: '大家都叫我葵葵', updatedAt: 1 }, { category: 'identity', content: '生日是农历八月初三', updatedAt: 2 }, { category: 'preference', content: '名字里有个葵字的花最喜欢', updatedAt: 3 }], config: { weatherCity: '杭州' } }), { name: '大家都叫我葵葵', city: '杭州', birthday: '生日是农历八月初三' });
  assert.equal(nameOf('名字叫小葵'), '小葵'); assert.equal(nameOf('大家都叫我葵葵'), '大家都叫我葵葵');
  // 最后一句的提示：人设、刚才知道的事和要求；什么都没说时也说得出来。
  const request = finishRequest({ persona: 'demon', context: '当前本机时间：……', told: { name: '小葵', city: '上海', birthday: '生日是3月5日' } });
  assert(request.systemPrompt.startsWith(ONBOARDING_SYSTEM_PREFIX + '：')); assert.match(request.systemPrompt, /变成鬼之后的祢豆子/);
  assert.match(request.systemPrompt, /刚才对方告诉你：名字（或者希望你这么叫）是“小葵”；住在上海；生日是3月5日。/); assert.match(request.systemPrompt, /不超过五十个字/);
  assert.match(finishRequest({ persona: 'human', told: {} }).systemPrompt, /刚才对方没有告诉你什么，只是来打了个招呼。/);
  assert.equal(finishFallback({ persona: 'human', name: '小葵' }), '小葵，很高兴认识你！以后我会一直在这里陪着你。'); assert.equal(finishFallback({ persona: 'demon' }), '（开心地拉住你的袖子）嗯嗯！以后…一起！');
});

test('the guide shows for someone she does not know yet, once for all accounts, and again after 重新认识一下', async t => {
  const f = await serve(t);
  assert.equal(await f.shows(), true, 'a fresh data folder');
  assert.deepEqual(await f.view(), { show: true, again: false, memory: true, persona: 'human', known: { name: '', city: '', birthday: '' } });
  // “以后再说”：记下跳过了，不再出现。
  let finished = await f.post('/api/onboarding/finish', { skipped: true });
  assert.equal(finished.status, 200); assert.deepEqual({ status: finished.body.status, line: finished.body.line, source: finished.body.source }, { status: 'skipped', line: LATER_LINES.human, source: 'local' });
  assert.equal(f.mock.onboardingRequests.length, 0, 'no model request for 以后再说');
  assert.equal(await f.shows(), false); assert.equal(JSON.parse(await readFile(f.statePath, 'utf8')).status, 'skipped');
  // 设置里的“重新认识一下”：她已经知道了名字也照样再来一次。
  assert.equal((await f.post('/api/memory/add', { content: '名字叫小葵', category: 'identity' })).status, 200);
  const again = await f.post('/api/onboarding/restart', {});
  assert.equal(again.status, 200); assert.equal(again.body.show, true); assert.equal(again.body.again, true); assert.equal(again.body.known.name, '名字叫小葵');
  assert.equal(await f.shows(), true);
  finished = await f.post('/api/onboarding/finish', {}); assert.equal(finished.body.status, 'done'); assert.equal(await f.shows(), false);
  // 状态文件坏了：当还没做过；但她已经知道名字了，所以也不出现。
  await writeFile(f.statePath, '{broken'); assert.equal(await f.shows(), false);
  await rm(f.statePath); assert.equal(await f.shows(), false, 'she knows the name');
  // 设了所在城市、记忆里有生日的，也算认识。
  const items = await f.memory(); for (const item of items) await f.post('/api/memory/delete', { id: item.id });
  assert.equal(await f.shows(), true);
  await f.post('/api/settings', { changes: { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.22, WEATHER_LONGITUDE: 121.46 } }); assert.equal(await f.shows(), false);
  await f.post('/api/settings', { changes: { WEATHER_CITY: '' } }); assert.equal(await f.shows(), true);
  await f.post('/api/memory/add', { content: '生日是农历八月初三', category: 'identity' }); assert.equal(await f.shows(), false);
});

test('name and birthday go into the memory as personal facts from the first meeting, one of each, replaced when told again; the memory off keeps them out', async t => {
  const f = await serve(t);
  let saved = await f.post('/api/onboarding/name', { name: '小葵' });
  assert.equal(saved.status, 200); assert.equal(saved.body.name, '小葵');
  let items = await f.memory();
  assert.deepEqual(items.map(({ content, category, origin, source }) => ({ content, category, origin, source })), [{ content: '名字叫小葵', category: 'identity', origin: 'onboarding', source: null }]);
  saved = await f.post('/api/onboarding/name', { name: '叫我阿葵' }); assert.equal(saved.body.name, '阿葵');
  items = await f.memory(); assert.deepEqual(items.map(item => item.content), ['名字叫阿葵'], 'the name is replaced, not added twice');
  for (const [name, message] of [['', /名字不能是空的/], ['a'.repeat(21), /最多 20 个字/], ['13912345678', /为了安全不保存/]]) {
    const refused = await f.post('/api/onboarding/name', { name }); assert.equal(refused.status, 400, name); assert.match(refused.body.error, message);
  }
  saved = await f.post('/api/onboarding/birthday', { month: 3, day: 5 });
  assert.equal(saved.status, 200); assert.equal(saved.body.birthday, '生日是3月5日');
  saved = await f.post('/api/onboarding/birthday', { month: 8, day: 3, lunar: true }); assert.equal(saved.body.birthday, '生日是农历八月初三');
  items = await f.memory(); assert.deepEqual(items.map(item => [item.content, item.origin]).sort(), [['名字叫阿葵', 'onboarding'], ['生日是农历八月初三', 'onboarding']]);
  for (const [input, message] of [[{ month: 2, day: 30 }, /2月没有30日/], [{ month: 13, day: 1 }, /月份或日子不对/], [{ month: 6, day: 31, lunar: true }, /最多到三十/], [{}, /月份或日子不对/]]) {
    const refused = await f.post('/api/onboarding/birthday', input); assert.equal(refused.status, 400, JSON.stringify(input)); assert.match(refused.body.error, message);
  }
  // 记忆页里也看得出来：来源方式是第一次见面。读回来照旧。
  assert.equal(JSON.parse(await readFile(path.join(f.directory, 'data', 'memory.json'), 'utf8')).items.every(item => item.origin === 'onboarding'), true);
  // 记忆关着：不记，说明为什么；引导还会出现，只是不问名字和生日（页面看 memory:false）。
  await f.post('/api/settings', { changes: { MEMORY: 'off' } });
  for (const [route, body] of [['/api/onboarding/name', { name: '小葵' }], ['/api/onboarding/birthday', { month: 3, day: 5 }]]) {
    const refused = await f.post(route, body); assert.equal(refused.status, 409); assert.match(refused.body.error, /长期记忆关着/);
  }
  assert.equal((await f.view()).memory, false);
});

test('the last line is hers, in the current persona, with what she was told; a prepared line when the model cannot answer', async t => {
  const f = await serve(t);
  await f.post('/api/onboarding/name', { name: '小葵' });
  await f.post('/api/settings', { changes: { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.22, WEATHER_LONGITUDE: 121.46 } });
  await f.post('/api/onboarding/birthday', { month: 3, day: 5 });
  let finished = await f.post('/api/onboarding/finish', {});
  assert.equal(finished.status, 200); assert.deepEqual({ status: finished.body.status, line: finished.body.line, source: finished.body.source, persona: finished.body.persona }, { status: 'done', line: ONBOARDING_LINES.human('小葵'), source: 'model', persona: 'human' });
  const [request] = f.mock.onboardingRequests;
  assert.equal(request.persona, 'human'); assert.equal(request.name, '小葵'); assert.equal(request.told, '刚才对方告诉你：名字（或者希望你这么叫）是“小葵”；住在上海；生日是3月5日。');
  assert.match(request.system, /当前本机时间：/); assert.equal(request.reasoning, undefined, 'thinking is off'); assert.equal((request.tools || []).length, 0, 'no tools, no web search'); assert.equal(request.maxOutputTokens, 400);
  assert.equal(f.mock.requests.length, 0, 'it is not a chat request');
  // 鬼时期：说法按鬼时期。
  await f.post('/api/settings', { changes: { PERSONA: 'demon' } }); await f.post('/api/onboarding/restart', {});
  finished = await f.post('/api/onboarding/finish', {}); assert.equal(finished.body.line, ONBOARDING_LINES.demon('小葵')); assert.equal(finished.body.persona, 'demon');
  // 模型出错：用准备好的话。
  f.mock.onboarding.mode = 'fail'; await f.post('/api/onboarding/restart', {});
  finished = await f.post('/api/onboarding/finish', {}); assert.deepEqual({ line: finished.body.line, source: finished.body.source }, { line: finishFallback({ persona: 'demon', name: '小葵' }), source: 'local' });
  assert.equal(await f.shows(), false, 'finished even when the model failed');
});

test('without an API key the last line is the prepared one; an upgrade backup copies data/onboarding.json and data/reminders.json', async t => {
  const f = await serve(t, '', { key: '' });
  await f.post('/api/onboarding/name', { name: '小葵' });
  const finished = await f.post('/api/onboarding/finish', {});
  assert.deepEqual({ line: finished.body.line, source: finished.body.source }, { line: finishFallback({ persona: 'human', name: '小葵' }), source: 'local' }); assert.equal(f.mock.onboardingRequests.length, 0);
  const target = await mkdtemp(path.join(root, 'onboarding-upgrade-')), backup = target + '-backup';
  t.after(async () => { await rm(target, { recursive: true, force: true }); await rm(backup, { recursive: true, force: true }); });
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES (1);'); database.close();
  const state = JSON.stringify({ version: 1, status: 'done', at: 1 }), reminders = JSON.stringify({ version: 1, items: [] });
  await writeFile(path.join(target, 'data', 'onboarding.json'), state); await writeFile(path.join(target, 'data', 'reminders.json'), reminders);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); await once(child, 'exit');
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: child.pid, port }));
  const manifest = await backupDatabases(target, backup);
  assert.deepEqual(manifest.files.map(entry => entry.name).sort(), ['onboarding.json', 'reminders.json']);
  assert.equal(await readFile(path.join(backup, 'onboarding.json'), 'utf8'), state); assert.equal(await readFile(path.join(backup, 'reminders.json'), 'utf8'), reminders);
});
