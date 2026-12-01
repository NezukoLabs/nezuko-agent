import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseWhen, whenText, nextAt, createReminderStore, reminderTools, reminderLines, reminderRequest, reminderFallback, cleanReminder, remindersView, listText, REMINDER_LIMITS, REMINDER_TOOL_NAMES, REMINDER_SYSTEM_PREFIX, REPEATS } from '../reminders.mjs';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { laterIso, reminderScript, REMINDER_LINES } from './reminder-mock.mjs';

// 提醒和待办（reminders.mjs）：时间的解析和换算、存储、四个工具的参数校验和结果、给模型和页面的说法；
// 和服务连起来以后：聊天里的工具调用、到点在对话里说一句并进模型的上下文、服务没开着时的补发和错过、重复、对话删掉了、开关、开场问候里的待办和页面的接口。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, 'tmp'); await mkdir(root, { recursive: true });
const local = (...parts) => new Date(...parts).getTime();
const NOW = local(2026, 9, 3, 15, 4);  // 2026-10-03 星期六 15:04，本机时间
const zone = () => { const offset = -new Date(NOW).getTimezoneOffset(), pad = value => String(value).padStart(2, '0'); return `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`; };
async function store(t) {
  const dir = await mkdtemp(path.join(root, 'reminders-')), file = path.join(dir, 'reminders.json');
  t.after(async () => { assert(path.resolve(dir).startsWith(path.resolve(root) + path.sep)); await rm(dir, { recursive: true, force: true }); });
  return createReminderStore(file, { redact: value => String(value).replaceAll('sk-secret-123456', '[已隐藏密钥]') });
}
// 工具在 toolContext.reminders 里拿到的服务：和 application.mjs 给的一样，时钟是 clock.now，对话是 c_tools_fixture。
function service(reminders, clock) {
  return { now: () => clock.now, list: () => reminders.list(), setReminder: params => reminders.addReminder({ ...params, conversationId: 'c_tools_fixture' }, clock.now), addTodo: params => reminders.addTodo({ ...params, conversationId: 'c_tools_fixture' }, clock.now), end: params => reminders.end(params, clock.now) };
}
const run = (tool, params, context) => tool.execute('call_1', params, () => {}, context, {}, {});

test('a time with the local zone, without a zone, or with another zone becomes an absolute time; impossible dates do not', () => {
  assert.equal(parseWhen(`2026-10-04T08:00:00${zone()}`, NOW), local(2026, 9, 4, 8, 0));
  assert.equal(parseWhen('2026-10-04T08:00', NOW), local(2026, 9, 4, 8, 0), 'no zone: the local time');
  assert.equal(parseWhen('2026-10-04 08:00:30', NOW), local(2026, 9, 4, 8, 0, 30), 'a space and seconds');
  assert.equal(parseWhen('2026-10-04T00:00:00Z', NOW), Date.UTC(2026, 9, 4, 0, 0), 'Z is UTC');
  const other = -new Date(NOW).getTimezoneOffset() === 60 ? '+02:00' : '+01:00', hours = Number(other.slice(1, 3));
  assert.equal(parseWhen(`2026-10-04T08:00:00${other}`, NOW), Date.UTC(2026, 9, 4, 8 - hours, 0), 'another zone: the absolute time it says');
  assert.equal(parseWhen(`2026-10-04T08:00:00${zone().replace(':', '')}`, NOW), local(2026, 9, 4, 8, 0), '+0800 like +08:00');
  for (const bad of ['', '明天八点', '2026-02-30T08:00:00+08:00', '2026-13-01T08:00', '2026-10-04T25:00', '2026-10-04', '2026/10/04 08:00', null, 1759536000000]) assert.equal(parseWhen(bad, NOW), null, String(bad));
});

test('across a change of summer time a daily reminder keeps its hour, and a time in winter written with the summer zone is read as that hour', () => {
  // Germany (where the service will move): summer time ends on 2026-10-25. Run in a child process with TZ=Europe/Berlin.
  const script = `process.env.TZ='Europe/Berlin';const {parseWhen,nextAt,whenText}=await import(${JSON.stringify(new URL('../reminders.mjs', import.meta.url).href)});
    const now=new Date(2026,9,3,15,4).getTime(),at=new Date(2026,9,24,8,0).getTime(),next=nextAt(at,'daily',at),winter=parseWhen('2026-11-02T08:00:00+02:00',now),utc=parseWhen('2026-11-02T07:00:00Z',now);
    console.log(JSON.stringify({offsetNow:new Date(now).getTimezoneOffset(),nextHour:new Date(next).getHours(),nextDate:new Date(next).getDate(),gap:(next-at)/3600000,winterHour:new Date(winter).getHours(),winterUtc:new Date(winter).getUTCHours(),utcHour:new Date(utc).getHours(),text:whenText(next,at)}));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, TZ: 'Europe/Berlin' } });
  assert.equal(child.status, 0, child.stderr);
  const seen = JSON.parse(child.stdout);
  assert.equal(seen.offsetNow, -120, 'the child runs in German summer time');
  assert.deepEqual([seen.nextDate, seen.nextHour, seen.gap], [25, 8, 25], 'the next morning at 8 again, 25 hours later');
  assert.deepEqual([seen.winterHour, seen.winterUtc], [8, 7], 'the model copied the summer zone from the prompt: still 8 in the morning');
  assert.equal(seen.utcHour, 8, 'an explicit UTC time is taken as it is');
  assert.equal(seen.text, '10月25日 星期日（明天） 08:00');
});

test('the next time of a repeating reminder: every day, workdays only, the same weekday', () => {
  const friday = local(2026, 9, 9, 8, 0);  // 2026-10-09 星期五 08:00
  assert.equal(nextAt(friday, 'daily'), local(2026, 9, 10, 8, 0));
  assert.equal(nextAt(friday, 'weekdays'), local(2026, 9, 12, 8, 0), 'Friday to Monday');
  assert.equal(nextAt(friday, 'weekly'), local(2026, 9, 16, 8, 0));
  assert.equal(nextAt(friday, 'none'), null); assert.equal(nextAt(friday, 'monthly'), null);
  assert.equal(nextAt(friday, 'daily', local(2026, 9, 13, 9, 0)), local(2026, 9, 14, 8, 0), 'after a long pause: the first one later than now');
  assert.deepEqual(Object.keys(REPEATS), ['none', 'daily', 'weekdays', 'weekly']);
  assert.equal(whenText(local(2026, 9, 4, 8, 0), NOW), '10月4日 星期日（明天） 08:00');
  assert.equal(whenText(local(2026, 9, 3, 15, 34), NOW), '10月3日 星期六（今天） 15:34');
  assert.equal(whenText(local(2027, 0, 5, 9, 30), NOW), '2027年1月5日 星期二 09:30');
});

test('setting a reminder checks the time, the words and the limits; the same one twice is one', async t => {
  const reminders = await store(t);
  const { item, existed } = await reminders.addReminder({ at: `2026-10-04T08:00:00${zone()}`, text: '  带伞\n', conversationId: 'c_one' }, NOW);
  assert.equal(existed, false); assert.match(item.id, /^r[0-9a-f]{6}$/);
  assert.deepEqual({ ...item, id: 'x' }, { id: 'x', kind: 'reminder', text: '带伞', at: local(2026, 9, 4, 8, 0), repeat: 'none', conversationId: 'c_one', status: 'pending', createdAt: NOW, firedAt: null, endedAt: null, late: false, messageId: null, deliveredTo: null, seen: false, noted: false });
  assert.equal((await reminders.addReminder({ at: '2026-10-04T08:00', text: '带伞。' }, NOW)).existed, true, 'the model calling twice sets one');
  const refuse = async (input, pattern) => assert.rejects(reminders.addReminder(input, NOW), error => error.status >= 400 && pattern.test(error.message));
  await refuse({ at: '2026-10-03T15:00', text: '晚了' }, /已经过去了.*现在是 10月3日 星期六（今天） 15:04/);
  await refuse({ at: '2026-10-03T15:04', text: '就是现在' }, /已经过去了/);
  await refuse({ at: '2027-10-04T08:00', text: '太远' }, /最远只能设到一年以后/);
  await refuse({ at: '明天早上八点', text: '带伞' }, /时间的格式不对/);
  await refuse({ at: '2026-10-04T08:00', text: '   ' }, /不能是空的/);
  await refuse({ at: '2026-10-04T08:00', text: '字'.repeat(101) }, /最多 100 个字/);
  await refuse({ at: '2026-10-04T08:00', text: '带伞', repeat: 'monthly' }, /重复方式只能是/);
  assert.equal((await reminders.addReminder({ at: '2026-10-04T09:00', text: '字'.repeat(100) }, NOW)).item.text.length, 100, '100 characters are fine');
  assert.equal((await reminders.addReminder({ at: '2026-10-05T09:00', text: '密钥 sk-secret-123456 别忘了换' }, NOW)).item.text, '密钥 [已隐藏密钥] 别忘了换', 'keys are hidden');
  // A workday reminder set for a Saturday starts on Monday.
  assert.equal((await reminders.addReminder({ at: '2026-10-10T07:30', text: '打卡', repeat: 'weekdays' }, NOW)).item.at, local(2026, 9, 12, 7, 30));
  for (let n = (await reminders.list()).filter(entry => entry.status === 'pending').length; n < REMINDER_LIMITS.active; n++) await reminders.addReminder({ at: local(2026, 10, 1 + (n % 28), 9, n % 60), text: '第' + n + '件' }, NOW);
  await refuse({ at: '2026-12-01T09:00', text: '第五十一件' }, /同时有效的提醒最多 50 条/);
  assert.equal(REMINDER_LIMITS.active, 50); assert.equal(REMINDER_LIMITS.chars, 100);
});

test('todos, cancelling and finishing by id or by a word; a word that fits two asks for the id', async t => {
  const reminders = await store(t);
  const cat = (await reminders.addTodo({ text: '买猫粮', conversationId: 'c_one' }, NOW)).item;
  assert.match(cat.id, /^t[0-9a-f]{6}$/); assert.equal(cat.at, null); assert.equal(cat.kind, 'todo');
  assert.equal((await reminders.addTodo({ text: '买 猫粮。' }, NOW)).existed, true);
  const rent = (await reminders.addTodo({ text: '交房租' }, NOW)).item, rain = (await reminders.addReminder({ at: '2026-10-04T08:00', text: '带伞' }, NOW)).item;
  assert.deepEqual(await reminders.end({ text: '猫粮' }, NOW + 1000).then(({ item }) => [item.id, item.status, item.endedAt]), [cat.id, 'done', NOW + 1000], 'a todo is done');
  assert.equal((await reminders.end({ id: cat.id }, NOW)).already, true);
  assert.equal((await reminders.end({ id: rain.id.toUpperCase() }, NOW)).item.status, 'cancelled', 'a reminder is cancelled; ids ignore case');
  assert.equal((await reminders.end({ id: rent.id, action: 'cancel' }, NOW)).item.status, 'cancelled', 'a todo that is not needed any more');
  await reminders.addTodo({ text: '买牛奶' }, NOW); await reminders.addTodo({ text: '买面包' }, NOW);
  await assert.rejects(reminders.end({ text: '买' }, NOW), error => error.status === 409 && /有 2 条都对得上：t[0-9a-f]{6} 买牛奶；t[0-9a-f]{6} 买面包/.test(error.message));
  await assert.rejects(reminders.end({ text: '洗车' }, NOW), error => error.status === 404 && /没有找到内容里有“洗车”/.test(error.message));
  await assert.rejects(reminders.end({ id: 'r000000' }, NOW), error => error.status === 404 && /list_reminders/.test(error.message));
  await assert.rejects(reminders.end({}, NOW), error => error.status === 400);
});

test('firing, missing and repeating: a fired daily reminder makes the next one; seen and noted are kept', async t => {
  const reminders = await store(t);
  const daily = (await reminders.addReminder({ at: '2026-10-04T08:00', text: '吃药', repeat: 'daily', conversationId: 'c_one' }, NOW)).item;
  const fired = await reminders.fire(daily.id, { firedAt: local(2026, 9, 4, 8, 0, 20), messageId: 'm_reminder_1', deliveredTo: 'c_one' }, local(2026, 9, 4, 8, 0, 20));
  assert.deepEqual([fired.item.status, fired.item.firedAt, fired.item.seen, fired.item.messageId], ['fired', local(2026, 9, 4, 8, 0, 20), false, 'm_reminder_1']);
  assert.equal(fired.next.at, local(2026, 9, 5, 8, 0)); assert.equal(fired.next.status, 'pending'); assert.equal(fired.next.text, '吃药'); assert.equal(fired.next.repeat, 'daily');
  assert.equal(await reminders.fire(daily.id, { firedAt: NOW }, NOW), null, 'fired once');
  // Three days later: missed, and the next one is the day after.
  const missed = await reminders.miss(fired.next.id, local(2026, 9, 8, 9, 0));
  assert.equal(missed.item.status, 'missed'); assert.equal(missed.next.at, local(2026, 9, 9, 8, 0));
  assert.equal(await reminders.mark([daily.id, 'r999999'], 'seen'), 1); assert.equal(await reminders.mark([daily.id], 'seen'), 0);
  assert.equal(await reminders.mark([missed.item.id], 'noted'), 1);
  const items = await reminders.list();
  assert.deepEqual(items.map(item => [item.status, item.seen, item.noted]), [['fired', true, false], ['missed', false, true], ['pending', false, false]]);
  // The file is plain JSON, version 1, readable again.
  const saved = JSON.parse(await readFile(reminders.file, 'utf8')); assert.equal(saved.version, 1); assert.equal(saved.items.length, 3);
});

test('a broken or missing file, unreadable lines and old ended records', async t => {
  const reminders = await store(t);
  assert.deepEqual(await reminders.list(), [], 'no file yet');
  await writeFile(reminders.file, '{broken');
  await assert.rejects(reminders.list(), error => error.status === 500 && /已损坏/.test(error.message));
  await writeFile(reminders.file, JSON.stringify({ version: 1, items: [{ id: 'r123abc', kind: 'reminder', text: '好的', at: NOW + 60000, status: 'pending', createdAt: NOW }, { id: 'bad', kind: 'reminder', text: 'x', at: 1 }, { id: 'r123abd', kind: 'reminder', text: '没有时间' }, { id: 't123abe', kind: 'todo', text: '待办', status: 'fired' }, { id: 'r123abc', kind: 'reminder', text: '重复的', at: NOW }] }));
  assert.deepEqual((await reminders.list()).map(item => [item.id, item.status]), [['r123abc', 'pending'], ['t123abe', 'pending']]);
  // Ended records beyond the limit are dropped, oldest first; pending ones stay.
  const many = Array.from({ length: REMINDER_LIMITS.keep + 5 }, (_, n) => ({ id: 'r' + String(n).padStart(6, '0'), kind: 'reminder', text: '旧的' + n, at: NOW - 86400000 + n, status: 'fired', firedAt: NOW - 86400000 + n, createdAt: NOW - 90000000 }));
  await writeFile(reminders.file, JSON.stringify({ version: 1, items: many }));
  await reminders.addTodo({ text: '新的' }, NOW);
  const kept = await reminders.list();
  assert.equal(kept.length, REMINDER_LIMITS.keep + 1); assert(!kept.some(item => item.text === '旧的0')); assert(kept.some(item => item.text === '新的'));
});

test('the four tools: their parameters, what the model gets back, and a clear refusal when reminders are off', async t => {
  const reminders = await store(t), clock = { now: NOW }, context = { reminders: service(reminders, clock) };
  const tools = reminderTools(), byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  assert.deepEqual(tools.map(tool => tool.name), REMINDER_TOOL_NAMES);
  assert.deepEqual(tools.map(tool => tool.label), ['设提醒', '记待办', '看提醒和待办', '取消或完成']);
  for (const tool of tools) { assert.equal(tool.feature, 'reminders'); assert.equal(tool.replay, 'safe'); assert(tool.description.length > 20); assert.equal(tool.parameters.type, 'object'); }
  assert.deepEqual(Object.keys(byName.set_reminder.parameters.properties), ['at', 'text', 'repeat']);
  assert.deepEqual(byName.set_reminder.parameters.required, ['at', 'text']);
  assert.deepEqual(byName.set_reminder.parameters.properties.repeat.enum, ['none', 'daily', 'weekdays', 'weekly'], 'a plain string enum, which every provider accepts');
  assert.deepEqual(byName.add_todo.parameters.required, ['text']);
  assert.deepEqual(Object.keys(byName.cancel_or_done.parameters.properties), ['id', 'text', 'action']);
  assert.deepEqual(byName.list_reminders.parameters.properties, {});
  const set = await run(byName.set_reminder, { at: `2026-10-04T08:00:00${zone()}`, text: '带伞' }, context);
  const [line, note] = set.content[0].text.split('\n');
  assert.equal(line, '设好了提醒：10月4日 星期日（明天） 08:00，带伞，不重复。');
  assert.match(note, /^（id r[0-9a-f]{6}。到点时会在这段对话里提醒对方。/);
  assert.deepEqual({ ...set.details.reminder, id: 'x' }, { id: 'x', at: local(2026, 9, 4, 8, 0), text: '带伞', repeat: 'none' });
  assert.equal((await reminders.list())[0].conversationId, 'c_tools_fixture', 'set in the conversation of this turn');
  assert.match((await run(byName.set_reminder, { at: '2026-10-04T08:00', text: '带伞' }, context)).content[0].text, /^这个提醒已经设过了/);
  assert.match((await run(byName.set_reminder, { at: '2026-10-06T22:00', text: '早点睡', repeat: 'daily' }, context)).content[0].text, /每天。/);
  await assert.rejects(run(byName.set_reminder, { at: '2026-10-01T08:00', text: '过去了' }, context), /已经过去了/);
  const todo = await run(byName.add_todo, { text: '买猫粮' }, context);
  assert.match(todo.content[0].text, /^记进了待办：买猫粮。\n（id t[0-9a-f]{6}。/);
  const listed = (await run(byName.list_reminders, {}, context)).content[0].text;
  assert.match(listed, /^还没到的提醒 2 条：r[0-9a-f]{6} 10月4日 星期日（明天） 08:00 带伞（不重复）；r[0-9a-f]{6} 10月6日 星期二 22:00 早点睡（每天）。\n没做完的待办 1 条：t[0-9a-f]{6} 买猫粮。/);
  assert.equal((await run(byName.cancel_or_done, { text: '猫粮' }, context)).content[0].text.split('\n')[0], '标成完成了：待办“买猫粮”。');
  assert.equal((await run(byName.cancel_or_done, { text: '带伞' }, context)).content[0].text.split('\n')[0], '取消了：提醒“10月4日 星期日（明天） 08:00 带伞”。');
  await assert.rejects(run(byName.cancel_or_done, { text: '洗车' }, context), /没有找到/);
  for (const tool of tools) await assert.rejects(run(tool, { at: '2026-10-04T08:00', text: '带伞' }, {}), /提醒功能现在关着/);
  assert.equal((await reminders.list()).filter(item => item.status === 'pending').length, 1, 'only the daily one is left');
});

test('what the model is told each turn, what she says when it is time, and what the page gets', async t => {
  const reminders = await store(t);
  assert.deepEqual(reminderLines([], NOW), [], 'nothing when there is nothing');
  const rain = (await reminders.addReminder({ at: '2026-10-04T08:00', text: '带伞' }, NOW)).item, cat = (await reminders.addTodo({ text: '买猫粮' }, NOW)).item;
  const old = (await reminders.addReminder({ at: '2026-10-03T16:00', text: '取快递' }, NOW)).item; await reminders.miss(old.id, local(2026, 9, 4, 9, 0));
  const [line, missed] = reminderLines(await reminders.list(), local(2026, 9, 3, 20, 0));
  assert.equal(line, `对方的提醒和待办（用工具设、取消或完成；对方说起时再用，平时不要主动提）：还没到的提醒 1 条：${rain.id} 10月4日 星期日（明天） 08:00 带伞（不重复）。没做完的待办 1 条：${cat.id} 买猫粮。`);
  assert.match(missed, /^前一阵本地服务没开着，这些提醒到点时没能提醒对方：10月3日 星期六（今天） 16:00 取快递。这一次回复里顺带轻轻提一句/);
  await reminders.mark([old.id], 'noted');
  assert.equal(reminderLines(await reminders.list(), NOW).length, 1, 'mentioned once');
  // Her line when it is time.
  for (const persona of ['human', 'demon']) {
    const on = reminderRequest({ persona, context: '当前本机时间：……', item: rain, now: local(2026, 9, 4, 8, 0) });
    assert(on.systemPrompt.startsWith(REMINDER_SYSTEM_PREFIX + '：')); assert(on.systemPrompt.includes('“带伞”')); assert(!on.systemPrompt.includes('你晚了'));
    assert(on.systemPrompt.includes(persona === 'demon' ? '变成鬼之后的祢豆子' : '变成鬼之前的祢豆子')); assert.equal(on.prompt, '（到点了：带伞）');
    const late = reminderRequest({ persona, item: rain, now: local(2026, 9, 4, 9, 30), late: 90 * 60000 });
    assert(late.systemPrompt.includes('你晚了：本来该在 08:00 提醒的') && late.systemPrompt.includes('“刚才 08:00 该提醒你带伞的……”'));
  }
  assert.equal(reminderFallback({ persona: 'human', item: rain }), '到点啦，提醒你：带伞。别忘了哦。');
  assert.equal(reminderFallback({ persona: 'human', item: rain, late: 3600000 }), '刚才 08:00 该提醒你带伞的……我晚了一会儿，别忘了哦。');
  assert.equal(reminderFallback({ persona: 'demon', item: rain }), '（拉拉你的袖子）到点了…带伞！嗯嗯！');
  assert.equal(cleanReminder('祢豆子：“到点啦，带伞哦。”'), '到点啦，带伞哦。');
  assert.equal(cleanReminder('**到点啦**\n\n带伞哦。'), '到点啦\n带伞哦。');
  assert.equal(cleanReminder('好'.repeat(130)), '', 'too long without an end');
  // The page.
  const fired = await reminders.addReminder({ at: '2026-10-03T15:10', text: '喝水', conversationId: 'c_one' }, NOW);
  await reminders.fire(fired.item.id, { firedAt: local(2026, 9, 3, 15, 10), messageId: 'm_reminder_2', deliveredTo: 'c_two' }, local(2026, 9, 3, 15, 10));
  const view = remindersView(await reminders.list(), { enabled: true, now: local(2026, 9, 3, 15, 11) });
  assert.deepEqual(view.upcoming.map(item => [item.text, item.when, item.repeatText]), [['带伞', '10月4日 星期日（明天） 08:00', '不重复']]);
  assert.deepEqual(view.todos.map(item => [item.text, item.when, item.statusText]), [['买猫粮', '', '待提醒']]);
  assert.deepEqual(view.history.map(item => [item.text, item.statusText]), [['取快递', '错过了'], ['喝水', '已提醒']], 'newest first: the miss was noticed the next morning');
  assert.deepEqual(view.unseen.map(item => [item.text, item.conversationId, item.messageId]), [['喝水', 'c_two', 'm_reminder_2']], 'it went into c_two');
  assert.deepEqual(view.limits, { chars: 100, active: 50, todos: 50 });
  assert.match(listText([], NOW).join(''), /还没到的提醒：没有。没做完的待办：没有。/);
});

test('the mock model sets a reminder half an hour after the local time in its system prompt, with the same zone', () => {
  assert.equal(laterIso('当前本机时间：2026年9月16日 星期三 15:04（Asia/Shanghai，UTC+08:00）。说到今天……', 30), '2026-09-16T15:34:00+08:00');
  assert.equal(laterIso('当前本机时间：2026年12月31日 星期四 23:50（Europe/Berlin，UTC+01:00）。', 30), '2027-01-01T00:20:00+01:00');
  assert.deepEqual(reminderScript('REMIND_PROBE text=喝水 in=5 repeat=daily', '当前本机时间：2026年9月16日 星期三 15:04（Asia/Shanghai，UTC+08:00）'), { name: 'set_reminder', args: { at: '2026-09-16T15:09:00+08:00', text: '喝水', repeat: 'daily' } });
  assert.deepEqual(reminderScript('DONE_PROBE text=猫粮', ''), { name: 'cancel_or_done', args: { text: '猫粮' } });
  assert.equal(reminderScript('随便聊聊', ''), null);
});

// ---- 和服务连起来 ----
// 服务的时钟是 f.clock.value（从 2026-10-03 15:04 开始），检查用 f.tick() 手动触发（定时检查设成一小时一次，只有启动时那一次会自己跑）。
async function serve(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'reminders-app-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>reminders test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nWEATHER=off\n${extra}`);
  const f = { directory, mock, configPath, clock: { value: new Date(NOW) } };
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath, now: () => f.clock.value, reminderTickMs: 3600000 });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  await f.start();
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.view = async id => (await f.get('/api/sessions/' + id)).body;
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count) => { const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(response.status, 202, JSON.stringify(response.body)); return { view: await f.settle(id, count), runId: response.body.runId }; };
  f.answers = () => mock.requests.filter(request => !request.summary);
  f.system = (request = f.answers().at(-1)) => String(request.payload.input[0].content);
  f.reminders = async () => (await f.get('/api/reminders')).body;
  f.store = () => f.app.application.reminders;
  f.tick = () => f.app.checkReminders();
  f.advance = minutes => { f.clock.value = new Date(f.clock.value.getTime() + minutes * 60000); };
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}
const inContext = (request, text) => request.payload.input.some(item => item.role === 'assistant' && JSON.stringify(item.content).includes(text));

test('she sets a reminder with a tool call; the model gets the result and confirms; next turns know about it', async t => {
  const f = await serve(t), id = randomUUID();
  const { view } = await f.say(id, 'REMIND_PROBE 半小时后提醒我带伞', 3);
  const [ask, answer] = f.answers().slice(-2);
  assert.deepEqual(ask.payload.tools.filter(tool => tool.type === 'function').map(tool => tool.name), REMINDER_TOOL_NAMES, 'the four tools are offered');
  assert.deepEqual(JSON.parse(ask.toolCall ? JSON.stringify(ask.toolCall.args) : '{}'), { at: `2026-10-03T15:34:00${zone()}`, text: '带伞' }, 'the model turned 半小时后 into a time from the local time in its prompt');
  const output = answer.payload.input.find(item => item.type === 'function_call_output');
  assert.match(String(output?.output), /^设好了提醒：10月3日 星期六（今天） 15:34，带伞，不重复。\n（id r[0-9a-f]{6}。/);
  assert.deepEqual(view.messages.map(row => [row.role, row.status]), [['user', 'done'], ['assistant', 'done'], ['assistant', 'done']]);
  const call = view.messages[1].tools?.[0];
  assert.deepEqual([call?.name, call?.label, call?.status], ['set_reminder', '设提醒', 'done']);
  assert.equal(view.messages[2].content, '收到：设好了提醒：10月3日 星期六（今天） 15:34，带伞，不重复。');
  const list = await f.reminders();
  assert.equal(list.enabled, true);
  assert.deepEqual(list.upcoming.map(item => [item.text, item.at, item.conversationId, item.repeat, item.when]), [['带伞', local(2026, 9, 3, 15, 34), id, 'none', '10月3日 星期六（今天） 15:34']]);
  // The next turn's system prompt lists it (with its id), and rule 5 says what she can do.
  await f.say(id, '好的', 5);
  const system = f.system();
  assert(system.includes(`对方的提醒和待办（用工具设、取消或完成；对方说起时再用，平时不要主动提）：还没到的提醒 1 条：${list.upcoming[0].id} 10月3日 星期六（今天） 15:34 带伞（不重复）。`), system.slice(-400));
  assert(system.includes('5. 你可以用工具帮对方设提醒、记待办（set_reminder、add_todo、list_reminders、cancel_or_done）；除此以外，这个应用里你没有读写文件、执行命令这类工具，不要说自己做了这些事。'));
  // A todo, and finishing it by its words.
  await f.say(id, 'TODO_PROBE text=买猫粮 记一下', 8);
  assert.equal((await f.reminders()).todos[0].text, '买猫粮');
  await f.say(id, 'DONE_PROBE text=猫粮 猫粮买好了', 11);
  assert.equal((await f.reminders()).todos.length, 0); assert.equal((await f.reminders()).history[0].status, 'done');
});

test('when it is time she says it in that conversation; the line is in the model context and stays after a restart; the page sees it once', async t => {
  const f = await serve(t), id = randomUUID();
  await f.say(id, 'REMIND_PROBE 半小时后提醒我带伞', 3);
  assert.deepEqual(await f.tick(), [], 'not yet');
  f.advance(31);
  const delivered = await f.tick();
  assert.equal(delivered.length, 1);
  let view = await f.view(id); const note = view.messages.at(-1);
  assert.deepEqual([note.role, note.content, note.status, note.reminder?.late, note.runId], ['assistant', REMINDER_LINES.human, 'done', false, null]);
  assert.equal(view.messages.length, 4);
  assert.equal(f.mock.reminderRequests.length, 1);
  const asked = f.mock.reminderRequests[0];
  assert(String(asked.system).startsWith(REMINDER_SYSTEM_PREFIX + '：')); assert.equal(asked.prompt, '（到点了：带伞）'); assert.equal(asked.late, false); assert.equal(asked.reasoning, undefined, 'no reasoning for her line');
  let list = await f.reminders();
  assert.deepEqual(list.upcoming, []);
  assert.deepEqual(list.unseen.map(item => [item.text, item.conversationId, item.messageId, item.status]), [['带伞', id, note.id, 'fired']]);
  assert.equal(list.history[0].firedAt, f.clock.value.getTime());
  // Her line is part of the conversation for the model too, right before the next message.
  await f.say(id, '谢谢提醒', 6);
  const input = f.answers().at(-1).payload.input, at = input.findIndex(item => item.role === 'assistant' && JSON.stringify(item.content).includes(REMINDER_LINES.human));
  assert(at > 0, 'her reminder is in the model context'); assert.equal(input.slice(at + 1).find(item => item.role)?.role, 'user', 'and the next user message follows it');
  // After a restart it is still there once (bound to its Pi entry, not imported again).
  await f.stop(); await f.start();
  view = await f.view(id);
  assert.equal(view.messages.filter(row => row.content === REMINDER_LINES.human).length, 1); assert.equal(view.messages.length, 6);
  // The page saw it: it is not shown again.
  const seen = await f.post('/api/reminders/seen', { ids: [list.unseen[0].id] });
  assert.equal(seen.status, 200); assert.deepEqual(seen.body.unseen, []);
  assert.equal((await f.post('/api/reminders/seen', { ids: 'nope' })).status, 400);
  // The page does not get a reminder twice, and nothing fires again.
  f.advance(60); assert.deepEqual(await f.tick(), []);
});

test('the service was not running: within 12 hours the reminder comes late and says so; older ones are missed and mentioned once', async t => {
  const f = await serve(t), id = randomUUID();
  await f.say(id, '你好', 2);
  await f.store().addReminder({ at: '2026-10-03T15:30', text: '给妈妈打电话', conversationId: id }, NOW - 60000);
  await f.store().addReminder({ at: '2026-10-04T03:00', text: '收衣服', conversationId: id }, NOW);
  await f.stop();
  f.clock.value = new Date(local(2026, 9, 4, 4, 0));  // the next morning, 12.5 hours after the first and 1 hour after the second
  await f.start();
  let list;
  for (let n = 0; n < 200; n++) { list = await f.reminders(); if (list.history.length === 2) break; await delay(25); }
  assert.deepEqual(list.history.map(item => [item.text, item.status, item.late]), [['收衣服', 'fired', true], ['给妈妈打电话', 'missed', false]], 'checked as soon as the service started');
  assert.equal(f.mock.reminderRequests.length, 1); assert.equal(f.mock.reminderRequests[0].late, true, 'she is asked to say she is late');
  assert(String(f.mock.reminderRequests[0].system).includes('本来该在 03:00 提醒的'));
  const view = await f.view(id);
  assert.deepEqual(view.messages.slice(2).map(row => [row.content, row.reminder?.late]), [[REMINDER_LINES.human, true]], 'only the late one is said in the conversation');
  await f.say(id, '早上好', 5);
  assert.match(f.system(), /前一阵本地服务没开着，这些提醒到点时没能提醒对方：10月3日 星期六（昨天） 15:30 给妈妈打电话。这一次回复里顺带轻轻提一句/);
  await f.say(id, '还在吗', 7);
  assert.doesNotMatch(f.system(), /没能提醒对方/, 'mentioned once');
});

test('a daily reminder comes back the next day; when the model fails she says a prepared line; a deleted conversation gets a new one', async t => {
  const f = await serve(t, 'PERSONA=demon\n'), id = randomUUID();
  await f.say(id, 'REMIND_PROBE text=吃药 in=5 repeat=daily', 3);
  f.mock.reminder.mode = 'fail';
  f.advance(6); await f.tick();
  let view = await f.view(id);
  assert.equal(view.messages.at(-1).content, '（拉拉你的袖子）到点了…吃药！嗯嗯！', 'the prepared line of the demon Nezuko');
  let list = await f.reminders();
  assert.deepEqual(list.upcoming.map(item => [item.text, item.at, item.repeat]), [['吃药', local(2026, 9, 4, 15, 9), 'daily']]);
  // The conversation is deleted before the next one: she starts a new conversation with it.
  f.mock.reminder.mode = 'ok';
  assert.equal((await f.post('/api/sessions/delete', { sessionId: id })).status, 200);
  f.advance(24 * 60); await f.tick();
  list = await f.reminders();
  const fired = list.history[0];
  assert.equal(fired.status, 'fired'); assert.notEqual(fired.conversationId, id);
  view = await f.view(fired.conversationId);
  assert.equal(view.conversation.title, '提醒：吃药');
  assert.deepEqual(view.messages.map(row => [row.role, row.content, row.reminder ? 'reminder' : '']), [['assistant', REMINDER_LINES.demon, 'reminder']]);
  await f.say(fired.conversationId, '吃过了', 3);
  assert(inContext(f.answers().at(-1), REMINDER_LINES.demon), 'answering there, she knows what she said');
  assert.equal(list.upcoming[0].at, local(2026, 9, 5, 15, 9), 'and the next one is set');
});

test('a conversation that is still answering waits for its turn to end', async t => {
  const f = await serve(t), id = randomUUID();
  await f.say(id, 'REMIND_PROBE text=喝水 in=5', 3);
  f.advance(6);
  f.app.application.active.set(id, { finished: Promise.resolve() });
  assert.deepEqual(await f.tick(), [], 'busy: not now');
  f.app.application.active.delete(id);
  assert.equal((await f.tick()).length, 1);
  assert.equal((await f.view(id)).messages.at(-1).content, REMINDER_LINES.human);
});

test('with REMINDERS=off the model gets no tools, nothing is checked, and she says she cannot; switching it on brings both back', async t => {
  const f = await serve(t, 'REMINDERS=off\n'), id = randomUUID();
  const { view } = await f.say(id, 'REMIND_PROBE 半小时后提醒我带伞', 2);
  assert.deepEqual(f.answers().at(-1).payload.tools?.filter(tool => tool.type === 'function') || [], [], 'no function tools offered');
  assert.equal(view.messages.length, 2, 'no tool call, just a reply');
  assert(f.system().includes('5. 提醒和待办现在关着，你没法帮对方设提醒、记待办（可以请对方在设置里打开“提醒和待办”）；这个应用里你也没有读写文件、执行命令这类工具，不要说自己做了这些事。'));
  assert.equal((await f.reminders()).enabled, false);
  await f.store().addReminder({ at: '2026-10-03T15:10', text: '喝水', conversationId: id }, NOW);
  f.advance(10); assert.deepEqual(await f.tick(), [], 'nothing is checked while it is off');
  assert.equal((await f.reminders()).upcoming.length, 1);
  assert.equal(f.app.reminderLoopRunning(), false, 'the timer is stopped');
  const saved = await f.post('/api/settings', { changes: { REMINDERS: 'on' } });
  assert.equal(saved.status, 200); assert.equal(saved.body.settings.REMINDERS, 'on'); assert.equal(saved.body.status.reminders, true);
  assert.equal(f.app.reminderLoopRunning(), true, 'the timer runs again');
  for (let n = 0; n < 200 && (await f.reminders()).upcoming.length; n++) await delay(25);
  assert.equal((await f.reminders()).history[0].status, 'fired', 'switching on checks at once');
  await f.say(id, 'REMIND_PROBE text=带伞 in=20', 6);
  assert.deepEqual(f.answers().slice(-2)[0].payload.tools.filter(tool => tool.type === 'function').map(tool => tool.name), REMINDER_TOOL_NAMES);
});

test('a todo comes up in the opening greeting now and then, at most once a day', async t => {
  const f = await serve(t, 'GREETING=on\n');
  const greet = async () => { f.app.application.lastGreetingAt = 0; f.app.application.recentGreetings = []; return f.post('/api/greeting', { sessionId: randomUUID() }); };
  assert.equal((await greet()).status, 200); assert.doesNotMatch(String(f.mock.greetingRequests.at(-1).payload.input[0].content), /待办清单/, 'no todos, nothing');
  await f.store().addTodo({ text: '买猫粮' }, NOW);
  f.app.application.random = () => 0;
  await greet();
  assert.match(String(f.mock.greetingRequests.at(-1).payload.input[0].content), /对方的待办清单里有：“买猫粮”。这次打招呼可以顺口提一句其中一件/);
  await greet();
  assert.doesNotMatch(String(f.mock.greetingRequests.at(-1).payload.input[0].content), /待办清单/, 'once a day');
  f.advance(24 * 60); f.app.application.random = () => 0.9;
  await greet();
  assert.doesNotMatch(String(f.mock.greetingRequests.at(-1).payload.input[0].content), /待办清单/, 'not every day');
  f.app.application.random = () => 0;
  await greet();
  assert.doesNotMatch(String(f.mock.greetingRequests.at(-1).payload.input[0].content), /待办清单/, 'decided once for the day');
});

test('the page cancels a reminder and finishes a todo; wrong ids are refused', async t => {
  const f = await serve(t);
  const rain = (await f.store().addReminder({ at: '2026-10-04T08:00', text: '带伞' }, NOW)).item, cat = (await f.store().addTodo({ text: '买猫粮' }, NOW)).item;
  let result = await f.post('/api/reminders/cancel', { id: rain.id });
  assert.equal(result.status, 200); assert.equal(result.body.ok, true); assert.deepEqual(result.body.upcoming, []); assert.equal(result.body.history[0].status, 'cancelled');
  result = await f.post('/api/reminders/done', { id: cat.id });
  assert.deepEqual(result.body.todos, []); assert.equal(result.body.history.find(item => item.id === cat.id)?.statusText, '已完成');
  assert.equal((await f.post('/api/reminders/done', { id: 'r000000' })).status, 404);
  assert.equal((await f.post('/api/reminders/cancel', {})).status, 400);
  assert.equal((await f.post('/api/reminders/cancel', { id: '../x' })).status, 400);
});
