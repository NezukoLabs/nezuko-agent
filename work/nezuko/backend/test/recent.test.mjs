import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recentSection, recentDays, withoutFollowUp, followUpTerms, summaryRequest, cleanSummary, createRecentStore, RECENT_LIMITS, RECENT_SYSTEM_PREFIX } from '../recent.mjs';

// 她记得最近两天（recent.mjs）：有日记用昨天和前天的日记，没有日记用上一段对话的摘要；和“待跟进”同一件事的句子拿掉；每天和整段都有字数上限。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const now = new Date('2026-10-14T20:30:00');

test('the two days are yesterday and the day before on the local calendar', () => {
  assert.deepEqual(recentDays(now), { today: '2026-10-14', yesterday: '2026-10-13', before: '2026-10-12' });
  assert.deepEqual(recentDays(new Date('2026-03-01T00:10:00')), { today: '2026-03-01', yesterday: '2026-02-28', before: '2026-02-27' });
});

test('with diary entries it uses yesterday\'s and the day before\'s, newest first, and nothing older or from today', () => {
  const diary = [{ date: '2026-10-14', text: '今天的还没过完。' }, { date: '2026-10-13', text: '小葵下班淋了雨，换好衣服煮了泡面。' }, { date: '2026-10-12', text: '一起修好了一个报错。' }, { date: '2026-10-10', text: '更早的事。' }];
  const section = recentSection({ diary, now });
  assert.match(section, /^最近两天（你们之间发生过的事，可以在合适的时候自然地提起一句/);
  assert.match(section, /不要每次都说/); assert.match(section, /已经写在“待跟进”里的事，这里不再提/);
  assert.deepEqual(section.split('\n').slice(1), ['- 昨天（10月13日 星期二）的日记：小葵下班淋了雨，换好衣服煮了泡面。', '- 前天（10月12日 星期一）的日记：一起修好了一个报错。']);
  assert.doesNotMatch(section, /更早的事|今天的还没过完/);
  assert.equal(recentSection({ diary: [{ date: '2026-10-12', text: '只有前天的。' }], now }).split('\n')[1], '- 前天（10月12日 星期一）的日记：只有前天的。');
});

test('without a diary it uses the summary of the last conversation when it was today, yesterday or the day before', () => {
  const summary = { date: '2026-10-13', title: '下班路上淋了雨', text: '对方下班淋了雨，换了衣服在煮泡面，说最近加班很累。' };
  assert.equal(recentSection({ summary, now }).split('\n')[1], '- 昨天（10月13日 星期二）聊过的一段：对方下班淋了雨，换了衣服在煮泡面，说最近加班很累。');
  // 对话的标题不写进去：多半就是对方的第一句话，写成《还可以》时模型会当成一件事来问“后来还顺利吗”。
  assert.doesNotMatch(recentSection({ summary: { ...summary, title: '还可以', text: '对方说昨晚睡得还可以，心情不错。' }, now }), /《|》/);
  assert.match(recentSection({ summary: { ...summary, date: '2026-10-14' }, now }), /- 今天早些时候（10月14日 星期三）聊过/);
  assert.equal(recentSection({ summary: { ...summary, date: '2026-10-11' }, now }), '', 'three days ago is not recent');
  assert.equal(recentSection({ diary: [{ date: '2026-10-12', text: '前天的日记。' }], summary, now }).includes('聊过'), false, 'a diary entry wins over the summary');
  assert.equal(recentSection({ now }), '', 'nothing at all: no section');
});

test('a sentence about the thing to follow up is left out, so the same thing is not brought up twice', () => {
  assert.deepEqual([...followUpTerms('10月13日（星期二）有面试')], ['面试']);
  assert.deepEqual([...followUpTerms('下周要搬家')], ['搬家']);
  assert.equal(withoutFollowUp('小葵说明天有面试，有点紧张。我陪她练了自我介绍。晚上一起看了电影。', '10月14日（星期三）有面试'), '我陪她练了自我介绍。晚上一起看了电影。', 'only the sentence that names it');
  const diary = [{ date: '2026-10-13', text: '小葵明天要面试，有点紧张。' }, { date: '2026-10-12', text: '一起修好了一个报错。' }];
  const section = recentSection({ diary, now, followUp: '10月14日（星期三）有面试' });
  assert.deepEqual(section.split('\n').slice(1), ['- 前天（10月12日 星期一）的日记：一起修好了一个报错。'], 'the day that was only about the interview drops out');
  assert.equal(recentSection({ diary: [diary[0]], now, followUp: '10月14日（星期三）有面试' }), '', 'nothing left: no section');
  assert.equal(withoutFollowUp('一起修好了一个报错。', ''), '一起修好了一个报错。');
});

test('each day is clipped and the whole section stays within about 500 characters', () => {
  const long = '今天聊了很多很多事情。'.repeat(60);
  const section = recentSection({ diary: [{ date: '2026-10-13', text: long }, { date: '2026-10-12', text: long }], now });
  const lines = section.split('\n').slice(1);
  assert.equal(lines.length, 2); assert(lines.every(line => line.endsWith('…')));
  assert(Array.from(lines.join('')).length <= RECENT_LIMITS.chars, Array.from(lines.join('')).length);
  assert(lines.every(line => Array.from(line).length <= RECENT_LIMITS.itemChars + 40));
});

test('the summary request keeps the latest part of the conversation, more of the user than of her, and stays neutral', () => {
  const rows = [...Array.from({ length: 40 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `第${index}句` + '话'.repeat(150) }))];
  const { systemPrompt, prompt } = summaryRequest({ title: '一段长对话', rows, date: '2026-10-13' });
  assert(systemPrompt.startsWith(RECENT_SYSTEM_PREFIX)); assert.doesNotMatch(systemPrompt, /灶门|月下小屋|小纸条/, 'no persona');
  assert.match(prompt, /^<对话>（10月13日 星期二，《一段长对话》）/); assert.match(prompt, /第39句/); assert.doesNotMatch(prompt, /第0句/, 'the oldest part does not fit');
  assert(Array.from(prompt).length < RECENT_LIMITS.inputChars + 200);
  assert.match(summaryRequest({ rows: [] }).prompt, /（没有内容）/);
});

test('her summary is cleaned up: prefixes, quotes and line breaks go, a long one is cut at a sentence end, sensitive ones are dropped', () => {
  assert.equal(cleanSummary('摘要：**对方**下班淋了雨。\n换了衣服。'), '对方下班淋了雨。换了衣服。');
  assert.equal(cleanSummary('“对方说想辞职。”'), '对方说想辞职。');
  const long = cleanSummary('对方聊了很多事情。'.repeat(30));
  assert(Array.from(long).length <= RECENT_LIMITS.summaryChars && long.endsWith('。'), long);
  assert.equal(cleanSummary('对方的手机号是13812345678。'), '');
  assert.equal(cleanSummary(''), '');
});

test('summaries are kept per conversation in data/recent.json, newest kept first, and can be forgotten', async t => {
  const directory = await mkdtemp(path.join(root, 'recent-')), file = path.join(directory, 'data', 'recent.json');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  const store = createRecentStore(file);
  assert.equal(await store.get('c_one'), null);
  await store.put('c_one', { upTo: 'm_1', date: '2026-10-13', title: '淋雨', text: '对方淋了雨。', at: 1 });
  assert.deepEqual(await store.get('c_one'), { upTo: 'm_1', date: '2026-10-13', title: '淋雨', text: '对方淋了雨。', at: 1 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).version, 1);
  for (let n = 0; n < RECENT_LIMITS.keep + 3; n++) await store.put(`c_${n}`, { upTo: `m_${n}`, date: '2026-10-13', title: '', text: `第${n}段。`, at: 10 + n });
  assert.equal(await store.get('c_one'), null, 'the oldest go first');
  assert.equal((await store.get(`c_${RECENT_LIMITS.keep + 2}`)).text, `第${RECENT_LIMITS.keep + 2}段。`);
  assert.equal(await store.forget(`c_${RECENT_LIMITS.keep + 2}`), true); assert.equal(await store.get(`c_${RECENT_LIMITS.keep + 2}`), null);
});
