import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMemoryStore, parseOperations, extractionRequest, resolveDate, dueFollowUps, nextFollowUp, followUpOf, followUpLine, followUpGreetingRule, FOLLOW_UP_LIMITS, MEMORY_EXTRACTION_PROMPT } from '../memory.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { GREETINGS, followUpGreeting } from './greeting-mock.mjs';

// 主动跟进：近况安排带上事情的日子（when）和可以问一句结果的日子（followUpOn），到了那天她在开场问候里先问，或者聊天时系统提示里多一行“待跟进”；
// 一次问一件、一天最多两件，聊天里离上一次问过不到 3 小时先不问，问过就记下（askedAt）。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型；服务的时钟由测试给。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const WED = new Date(2026, 9, 7, 15, 4); // 2026-10-07 星期三
const HOUR = 3600000;

test('dates the model gives become days on the local calendar: written out, relative to the day of the conversation, and none for what is not a day', () => {
  const cases = [
    ['2026-10-09', '2026-10-09'], ['2026/10/9', '2026-10-09'], ['2026年10月9日', '2026-10-09'], ['2026-02-30', null],
    ['10月9日', '2026-10-09'], ['10月9号', '2026-10-09'], ['十月九日', '2026-10-09'], ['9月1日', '2026-09-01'], ['1月3日', '2027-01-03'], ['2月30日', null],
    ['今天', '2026-10-07'], ['明天', '2026-10-08'], ['后天', '2026-10-09'], ['大后天', '2026-10-10'], ['昨天', '2026-10-06'], ['3天后', '2026-10-10'],
    ['周五', '2026-10-09'], ['星期三', '2026-10-07'], ['周一', '2026-10-12'], ['周日', '2026-10-11'], ['这周一', '2026-10-05'], ['本周五', '2026-10-09'],
    ['下周五', '2026-10-16'], ['下星期一', '2026-10-12'], ['下周', '2026-10-12'], ['下下周三', '2026-10-21'],
    ['月底', '2026-10-31'], ['这个月底', '2026-10-31'], ['下个月底', '2026-11-30'], ['月初', '2026-11-01'], ['下个月10号', '2026-11-10'], ['年底', '2026-12-31'],
    ['', null], ['周', null], ['某天', null], ['最近', null], [null, null], [20261009, null], ['2026-10-09T08:00', null],
  ];
  for (const [value, day] of cases) assert.equal(resolveDate(value, WED), day, String(value));
  const december = new Date(2026, 11, 20);
  for (const [value, day] of [['下个月10号', '2027-01-10'], ['下个月底', '2027-01-31'], ['1月3日', '2027-01-03'], ['月底', '2026-12-31'], ['周五', '2026-12-25']]) assert.equal(resolveDate(value, december), day, 'December ' + value);
});

test('the update parser keeps when and followUpOn only on events, turns relative dates into days and drops what is not a day', () => {
  const items = [{ id: 'm1a2b3c4d', content: '10月9日有面试', category: 'event', updatedAt: 2, createdAt: 1 }];
  const text = JSON.stringify({ operations: [
    { op: 'add', category: 'event', content: '周五有面试', when: '周五', followUpOn: '周六' },
    { op: 'add', category: 'event', content: '月底搬家', when: '月底', followUpOn: '下个月一号' },
    { op: 'add', category: 'event', content: '下周去体检', when: '下周', followUpOn: '2026-02-30' },
    { op: 'add', category: 'preference', content: '喜欢樱花', when: '周五', followUpOn: '周六' },
    { op: 'add', category: 'event', content: '倒过来的', when: '2026-10-10', followUpOn: '2026-10-09' },
    { op: 'add', category: 'event', content: '太远的', when: '2030-01-01', followUpOn: '2030-01-02' },
    { op: 'update', id: 'm1a2b3c4d', category: 'event', content: '面试改到下周一', when: '下周一', followUpOn: '下周二' },
  ] });
  assert.deepEqual(parseOperations(text, items, WED), [
    { op: 'add', content: '周五有面试', category: 'event', when: '2026-10-09', followUpOn: '2026-10-10' },
    { op: 'add', content: '月底搬家', category: 'event', when: '2026-10-31', followUpOn: '2026-11-01' },
    { op: 'add', content: '下周去体检', category: 'event', when: '2026-10-12' },
    { op: 'add', content: '喜欢樱花', category: 'preference' },
    { op: 'add', content: '倒过来的', category: 'event', when: '2026-10-10' },
    { op: 'add', content: '太远的', category: 'event' },
    { op: 'update', id: 'm1a2b3c4d', content: '面试改到下周一', category: 'event', when: '2026-10-12', followUpOn: '2026-10-13' },
  ]);
  // 没有日子的照旧，和以前一样。
  assert.deepEqual(parseOperations('{"operations":[{"op":"add","category":"event","content":"10月7日有考试"}]}', [], WED), [{ op: 'add', content: '10月7日有考试', category: 'event' }]);
  // 整理的提示说明这两项怎么写，只说事情和日子，不请她去问；已有的近况安排带着它的日子交给模型，免得按今天把“下周”重新换算一遍。
  assert.match(MEMORY_EXTRACTION_PROMPT, /"when"：那件事的日子/); assert.match(MEMORY_EXTRACTION_PROMPT, /"followUpOn"：可以问的那一天，一般是事情的第二天/); assert.match(MEMORY_EXTRACTION_PROMPT, /写成 YYYY-MM-DD/);
  assert.match(MEMORY_EXTRACTION_PROMPT, /已有记忆带着 when 时，那件事的日子以它为准/);
  const request = extractionRequest({ items: [{ id: 'm1a2b3c4d', content: '下周要搬家', category: 'event', when: '2026-10-12', followUpOn: '2026-10-19', updatedAt: 2, createdAt: 1 }, { id: 'm5e6f7a8b', content: '喜欢樱花', category: 'preference', updatedAt: 1, createdAt: 1 }], turn: { user: '还不错', reply: '那就好' }, now: new Date(2026, 9, 19, 9, 30) });
  assert.match(request, /<已有记忆>\n\{"id":"m1a2b3c4d","category":"event","content":"下周要搬家","when":"2026-10-12","followUpOn":"2026-10-19"\}\n\{"id":"m5e6f7a8b","category":"preference","content":"喜欢樱花"\}\n<\/已有记忆>/);
});

test('the store reads old memories as they were, keeps the days of an event, starts over when the day changes, and records when she asked', async t => {
  const directory = await mkdtemp(path.join(root, 'follow-store-')), file = path.join(directory, 'memory.json');
  t.after(() => rm(directory, { recursive: true, force: true }));
  // 以前的 memory.json：没有这几项，读出来和原来一样，不多出空的字段。
  const old = [{ id: 'm00000001', content: '名字叫小葵', category: 'identity', origin: 'manual', source: null, createdAt: 1, updatedAt: 1 }, { id: 'm00000002', content: '10月7日有期末考试', category: 'event', origin: 'auto', source: null, createdAt: 2, updatedAt: 2 }];
  await writeFile(file, JSON.stringify({ version: 1, items: [...old, { id: 'm00000003', content: '日子不对的', category: 'event', origin: 'auto', source: null, createdAt: 3, updatedAt: 3, when: '2026-02-30', followUpOn: '2026-10-08', askedAt: 'yes' }, { id: 'm00000004', content: '倒过来的', category: 'event', origin: 'auto', source: null, createdAt: 4, updatedAt: 4, when: '2026-10-10', followUpOn: '2026-10-09', askedAt: 5 }, { id: 'm00000005', content: '不是近况的', category: 'other', origin: 'auto', source: null, createdAt: 5, updatedAt: 5, when: '2026-10-10', followUpOn: '2026-10-11' }] }));
  const store = createMemoryStore(file);
  assert.deepEqual((await store.list()).slice(0, 2), old);
  assert.deepEqual((await store.list()).slice(2).map(({ id, when, followUpOn, askedAt }) => ({ id, when, followUpOn, askedAt })), [{ id: 'm00000003', when: undefined, followUpOn: '2026-10-08', askedAt: undefined }, { id: 'm00000004', when: '2026-10-10', followUpOn: undefined, askedAt: undefined }, { id: 'm00000005', when: undefined, followUpOn: undefined, askedAt: undefined }]);
  await store.clear();
  // 新增：日子留着。
  const at = WED.getTime();
  const [added] = await store.apply([{ op: 'add', category: 'event', content: '10月9日（星期五）有面试', when: '2026-10-09', followUpOn: '2026-10-10' }], { at });
  let item = (await store.list()).find(entry => entry.id === added.id);
  assert.deepEqual({ when: item.when, followUpOn: item.followUpOn, askedAt: item.askedAt }, { when: '2026-10-09', followUpOn: '2026-10-10', askedAt: undefined });
  // 还没到日子时补充了一点：日子不变，也还没问过。
  await store.apply([{ op: 'update', id: added.id, category: 'event', content: '10月9日（星期五）下午有面试' }], { at });
  item = (await store.list())[0]; assert.equal(item.followUpOn, '2026-10-10'); assert.equal(item.askedAt, undefined);
  // 问过了：记下时刻，不改更新时间；再记一次不变。
  const updatedAt = item.updatedAt;
  assert.equal(await store.markAsked([added.id], at + HOUR), 1); assert.equal(await store.markAsked([added.id], at + 2 * HOUR), 0);
  item = (await store.list())[0]; assert.equal(item.askedAt, at + HOUR); assert.equal(item.updatedAt, updatedAt);
  // 换了日子（改到下周一）：当还没问过。
  await store.apply([{ op: 'update', id: added.id, category: 'event', content: '面试改到10月12日（星期一）', when: '2026-10-12', followUpOn: '2026-10-13' }], { at });
  item = (await store.list())[0]; assert.deepEqual({ when: item.when, followUpOn: item.followUpOn, askedAt: item.askedAt }, { when: '2026-10-12', followUpOn: '2026-10-13', askedAt: undefined });
  // 到了该问的那天，对方自己说了结果：就不用再问了。
  const tuesday = new Date(2026, 9, 13, 10, 0).getTime();
  await store.apply([{ op: 'update', id: added.id, category: 'event', content: '10月12日的面试过了' }], { at: tuesday });
  item = (await store.list())[0]; assert.equal(item.askedAt, tuesday); assert.equal(item.followUpOn, '2026-10-13');
  // 在记忆页改内容：日子留着；改成别的分类：日子去掉。
  await store.update(added.id, { content: '10月12日的面试过了，下周入职' }); item = (await store.list())[0]; assert.equal(item.when, '2026-10-12');
  await store.update(added.id, { category: 'other' }); item = (await store.list())[0];
  assert.deepEqual({ when: item.when, followUpOn: item.followUpOn, askedAt: item.askedAt }, { when: undefined, followUpOn: undefined, askedAt: undefined });
  // 没有可以问的日子的，记不了问过。
  assert.equal(await store.markAsked([added.id], at), 0);
  const saved = JSON.parse(await readFile(file, 'utf8')); assert.equal(saved.version, 1); assert.equal('when' in saved.items[0], false);
});

test('which one to ask about: due and not asked yet, the oldest first, not after a week, two a day, and in chat not soon after the last one', () => {
  const event = (id, followUpOn, extra = {}) => ({ id, content: id + ' 的事', category: 'event', createdAt: 1, updatedAt: 1, followUpOn, ...extra });
  const today = new Date(2026, 9, 10, 9, 30), at = today.getTime();
  const items = [event('today', '2026-10-10'), event('yesterday', '2026-10-09'), event('tomorrow', '2026-10-11'), event('old', '2026-10-02'), event('week', '2026-10-03'), event('asked', '2026-10-08', { askedAt: at - 30 * HOUR }), { id: 'other', content: '喜欢樱花', category: 'preference', createdAt: 1, updatedAt: 1, followUpOn: '2026-10-09' }, { id: 'plain', content: '10月1日去爬山', category: 'event', createdAt: 1, updatedAt: 1 }];
  assert.deepEqual(dueFollowUps(items, today).map(item => item.id), ['week', 'yesterday', 'today'], 'oldest first, at most a week late');
  assert.deepEqual(Object.fromEntries(items.map(item => [item.id, followUpOf(item, today)])), { today: 'due', yesterday: 'due', tomorrow: 'later', old: null, week: 'due', asked: 'asked', other: null, plain: null });
  assert.equal(nextFollowUp(items, today).id, 'week');
  // 今天问过两件：今天不再问。
  const twice = items.map(item => item.id === 'week' || item.id === 'yesterday' ? { ...item, askedAt: at - 2 * HOUR } : item);
  assert.equal(nextFollowUp(twice, today), null); assert.equal(FOLLOW_UP_LIMITS.perDay, 2);
  // 问过一件，过了一个小时：问候里还能问下一件，聊天里先不问；过了三个小时就可以。
  const once = items.map(item => item.id === 'week' ? { ...item, askedAt: at - HOUR } : item);
  assert.equal(nextFollowUp(once, today).id, 'yesterday'); assert.equal(nextFollowUp(once, today, { gap: true }), null);
  assert.equal(nextFollowUp(once, new Date(at + 2 * HOUR + 1), { gap: true }).id, 'yesterday');
  // 第二天重新算。
  assert.equal(nextFollowUp(twice, new Date(2026, 9, 11, 8, 0)).id, 'today');
  assert.equal(followUpLine(items[0]), '待跟进：today 的事（今天可以自然地问一句）。问一次就好，对方不想多说就不追问。');
  assert.match(followUpGreetingRule(items[0]), /^这次打招呼先自然地问一句这件事后来怎么样了：today 的事。像朋友那样随口一问（比如“周五的面试怎么样啦？”），只问这一件/);
});

async function serve(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'follow-app-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>follow-up test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  // 她自己的小日子（HER_LIFE）关着：不然没有要问的事时，问候可能从小日子说起（这里掷硬币的结果固定），这里核对的是跟进。
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\nWEATHER=off\nHER_LIFE=off\n${extra}`);
  const f = { directory, mock, configPath, clock: { value: new Date(WED) } };
  f.app = createNezukoServer({ configPath, indexPath, now: () => f.clock.value, reminderTickMs: 3600000 });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.application = f.app.application; f.application.greetingIntervalMs = 0;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.view = async id => (await f.get('/api/sessions/' + id)).body;
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count) => { const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(response.status, 202, JSON.stringify(response.body)); const view = await f.settle(id, count); await f.get('/api/memory/wait?runId=' + encodeURIComponent(response.body.runId)); return { view, runId: response.body.runId }; };
  f.greet = async () => (await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting;
  f.system = () => String(mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.memory = async () => (await f.get('/api/memory')).body.items;
  f.add = (content, when, followUpOn) => f.application.memory.apply([{ op: 'add', category: 'event', content, when, followUpOn }], { at: f.clock.value.getTime() });
  f.at = (day, hour = 9, minute = 30) => { const [year, month, date] = day.split('-').map(Number); f.clock.value = new Date(year, month - 1, date, hour, minute); };
  t.after(async () => { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('“周五有面试” said on Wednesday becomes Friday and Saturday; the memory page shows the day and whether she can ask', async t => {
  const f = await serve(t, 'GREETING=off');
  await f.say(randomUUID(), 'EVENT:周五有面试 when=周五 follow=周六', 2);
  let [item] = await f.memory();
  assert.deepEqual({ content: item.content, category: item.category, when: item.when, followUpOn: item.followUpOn, followUp: item.followUp }, { content: '周五有面试', category: 'event', when: '2026-10-09', followUpOn: '2026-10-10', followUp: 'later' });
  f.at('2026-10-10'); [item] = await f.memory(); assert.equal(item.followUp, 'due');
  f.at('2026-10-18'); [item] = await f.memory(); assert.equal(item.followUp, null, 'more than a week late: not asked any more');
  // 记忆里只有那句话，日子不重复写进系统提示。
  assert.doesNotMatch(f.system(), /2026-10-09/);
});

test('the greeting asks first about the event that is due, one at a time and two a day; it is not asked again', async t => {
  const f = await serve(t, 'GREETING=on');
  await f.add('10月9日（星期五）有面试', '2026-10-09', '2026-10-10');
  await f.add('10月8日（星期四）去看牙医', '2026-10-08', '2026-10-09');
  await f.add('10月9日（星期五）晚上和朋友聚餐', '2026-10-09', '2026-10-10');
  await f.add('10月12日（星期一）搬家', '2026-10-12', '2026-10-13');
  await f.application.reminders.addTodo({ text: '买猫粮' }); f.application.random = () => 0;
  // 星期三：还没到日子，照常问候，可以提待办。
  let greeting = await f.greet(); let request = f.mock.greetingRequests.at(-1);
  assert.equal(greeting.text, GREETINGS.human); assert.equal(request.followUp, ''); assert.match(request.system, /对方的待办清单里有：“买猫粮”/);
  // 星期六早上：先问最早该问的那件（看牙医），不另给说起的方向，也不提待办。
  f.at('2026-10-10'); f.application.todoGreetingDay = '';
  greeting = await f.greet(); request = f.mock.greetingRequests.at(-1);
  assert.equal(request.followUp, '10月8日（星期四）去看牙医'); assert.equal(greeting.text, followUpGreeting('human', '10月8日（星期四）去看牙医'));
  assert.match(request.system, /这次打招呼先自然地问一句这件事后来怎么样了：10月8日（星期四）去看牙医。像朋友那样随口一问/);
  assert.doesNotMatch(request.system, /这次可以从“/); assert.doesNotMatch(request.system, /对方的待办清单里有/);
  let items = await f.memory(); const dentist = items.find(item => item.content.includes('牙医'));
  assert.equal(dentist.followUp, 'asked'); assert.equal(dentist.askedAt, f.clock.value.getTime());
  // 下一次问候问下一件；这一件不再问。
  greeting = await f.greet(); request = f.mock.greetingRequests.at(-1); assert.equal(request.followUp, '10月9日（星期五）有面试');
  // 今天已经问了两件：第三件（聚餐）今天不问，问候照常。
  greeting = await f.greet(); request = f.mock.greetingRequests.at(-1); assert.equal(request.followUp, ''); assert.equal(greeting.text, GREETINGS.human); assert.match(request.system, /这次可以从“/);
  // 第二天再问聚餐；搬家还没到日子。
  f.at('2026-10-11'); greeting = await f.greet(); assert.equal(f.mock.greetingRequests.at(-1).followUp, '10月9日（星期五）晚上和朋友聚餐');
  items = await f.memory(); assert.deepEqual(items.map(item => [item.content, item.followUp]).sort(), [['10月12日（星期一）搬家', 'later'], ['10月8日（星期四）去看牙医', 'asked'], ['10月9日（星期五）晚上和朋友聚餐', 'asked'], ['10月9日（星期五）有面试', 'asked']].sort());
  // 鬼时期也一样问，说法按鬼时期。
  await f.post('/api/settings', { changes: { PERSONA: 'demon' } });
  f.at('2026-10-13'); greeting = await f.greet(); assert.equal(greeting.text, followUpGreeting('demon', '10月12日（星期一）搬家')); assert.equal(f.mock.greetingRequests.at(-1).persona, 'demon');
  // 问候没说成（模型出错）：不算问过。
  await f.add('10月13日（星期二）考驾照', '2026-10-13', '2026-10-14'); f.at('2026-10-14');
  f.mock.greeting.mode = 'fail'; assert.equal(await f.greet(), null);
  assert.equal((await f.memory()).find(item => item.content.includes('驾照')).followUp, 'due');
  f.mock.greeting.mode = 'ok'; await f.greet(); assert.equal(f.mock.greetingRequests.at(-1).followUp, '10月13日（星期二）考驾照');
});

test('in chat the system prompt carries one 待跟进 line, once; not again soon after, two a day, and nothing with the memory off', async t => {
  const f = await serve(t, 'GREETING=off');
  await f.add('10月9日（星期五）有面试', '2026-10-09', '2026-10-10');
  const id = randomUUID();
  await f.say(id, '早上好', 2); assert.doesNotMatch(f.system(), /待跟进/, 'not yet on Wednesday');
  f.at('2026-10-10');
  await f.say(id, '今天休息', 4); assert.match(f.system(), /\n待跟进：10月9日（星期五）有面试（今天可以自然地问一句）。问一次就好，对方不想多说就不追问。/);
  assert.equal((await f.memory())[0].followUp, 'asked', 'asked once it was in a turn that finished');
  await f.say(id, '嗯嗯', 6); assert.doesNotMatch(f.system(), /待跟进/, 'only once');
  assert.match(f.system(), /- 近况安排：10月9日（星期五）有面试（\d{4}-\d{2}-\d{2}；已经问过后来怎么样了）/, 'the memory says it was asked, so she does not ask again later');
  // 另一件也到了日子：刚问过一件，先不问；三个小时以后可以。
  await f.add('10月8日（星期四）去看牙医', '2026-10-08', '2026-10-09');
  f.at('2026-10-10', 11, 0); await f.say(id, '中午吃什么', 8); assert.doesNotMatch(f.system(), /待跟进/);
  f.at('2026-10-10', 12, 31); await f.say(id, '下午呢', 10); assert.match(f.system(), /待跟进：10月8日（星期四）去看牙医/);
  // 一天两件：第三件今天不问，第二天再问。
  await f.add('10月9日（星期五）晚上聚餐', '2026-10-09', '2026-10-10');
  f.at('2026-10-10', 20, 0); await f.say(id, '晚上好', 12); assert.doesNotMatch(f.system(), /待跟进/);
  f.at('2026-10-11', 9, 0); await f.say(id, '早', 14); assert.match(f.system(), /待跟进：10月9日（星期五）晚上聚餐/);
  // 记忆关着：不跟进，也不记问过。
  await f.add('10月10日（星期六）去看展', '2026-10-10', '2026-10-11');
  await f.post('/api/settings', { changes: { MEMORY: 'off' } });
  f.at('2026-10-11', 15, 0); await f.say(id, '下午好', 16); assert.doesNotMatch(f.system(), /待跟进/);
  await f.post('/api/settings', { changes: { MEMORY: 'on' } });
  assert.equal((await f.memory()).find(item => item.content.includes('看展')).followUp, 'due');
});
