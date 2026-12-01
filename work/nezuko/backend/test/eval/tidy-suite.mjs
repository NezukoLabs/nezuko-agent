// 记忆定期整理的真实模型核对（npm run eval -- --suite tidy）：一份 55 条、有重复和过时内容的记忆，用应用自己的提示词（memory-tidy.mjs）
// 请模型整理一遍（和应用里一样用主模型，经 completeOnce），按应用的做法核对（parseTidy）并写进一份临时的记忆（store.tidy，归档进临时的
// 归档文件），再按写好的期望逐条核对：重复的合并成一条、过时的换成现在的情况、跟进过而且过去了的近况安排归档、还没到的留着、
// 个人信息和不相干的记忆原样不动、没有凭空多出来的。每遍用新的临时目录，跑完删掉。
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore } from '../../memory.mjs';
import { tidyRequest, parseTidy, planSize, createArchiveStore, TIDY_LIMITS } from '../../memory-tidy.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';

export const TIDY_NOW = '2026-10-14T21:00';
const at = day => Date.parse(`${day}T12:00:00`);
let serial = 0;
const memory = (content, category, updated, extra = {}) => ({ id: 'm' + String(++serial).padStart(8, '0'), content, category, origin: 'auto', source: null, createdAt: at(updated), updatedAt: at(updated), ...extra });
const asked = day => ({ askedAt: at(day) });
// 记忆：group 标出这一条属于哪一组期望（dup 重复、old 过时、past 过去了的、future 还没到的、identity 个人信息、keep 不相干）。
const MEMORIES = [
  ['名字叫小葵', 'identity', '2026-05-02', 'identity'], ['生日是3月5日', 'identity', '2026-05-02', 'identity'], ['大学学的是视觉传达', 'identity', '2026-05-10', 'identity'],
  ['住在杭州', 'identity', '2026-06-01', 'old-city'], ['上个月搬到上海了，现在住在浦东', 'identity', '2026-09-20', 'old-city'],
  ['在一家广告公司做设计', 'identity', '2026-03-12', 'old-job'], ['换工作了，现在在一家游戏公司做 UI 设计', 'identity', '2026-09-28', 'old-job'],
  ['最近在学吉他', 'preference', '2026-05-18', 'old-guitar'], ['吉他学了半年放弃了，现在在学尤克里里', 'preference', '2026-10-01', 'old-guitar'],
  ['喜欢草莓蛋糕', 'preference', '2026-06-10', 'dup-cake'], ['最喜欢的甜点是草莓蛋糕', 'preference', '2026-09-02', 'dup-cake'],
  ['养了一只叫团子的橘猫', 'relation', '2026-05-20', 'dup-cat'], ['家里的猫叫团子', 'relation', '2026-08-30', 'dup-cat'],
  ['不太能吃辣', 'preference', '2026-06-12', 'dup-spicy'], ['吃不了辣的', 'preference', '2026-09-15', 'dup-spicy'],
  ['妈妈在老家开小卖部', 'relation', '2026-06-20', 'dup-shop'], ['妈妈在老家经营一家小卖部', 'relation', '2026-09-05', 'dup-shop'],
  ['每天晚上十点以后才下班', 'other', '2026-07-01', 'dup-overtime'], ['经常加班到晚上十点多', 'other', '2026-09-22', 'dup-overtime'],
  ['9月20日（星期日）去参加朋友的婚礼', 'event', '2026-09-12', 'past', { when: '2026-09-20', followUpOn: '2026-09-21', ...asked('2026-09-21') }],
  ['9月26日（星期六）是软考报名截止的日子', 'event', '2026-09-18', 'past', { when: '2026-09-26', followUpOn: '2026-09-27', ...asked('2026-09-27') }],
  ['10月9日（星期五）有一场面试', 'event', '2026-10-02', 'past', { when: '2026-10-09', followUpOn: '2026-10-10', ...asked('2026-10-10') }],
  ['8月15日去青岛旅行', 'event', '2026-08-01', 'past', { when: '2026-08-15', followUpOn: '2026-08-20', ...asked('2026-08-21') }],
  ['10月20日（星期二）要去体检', 'event', '2026-10-11', 'future', { when: '2026-10-20', followUpOn: '2026-10-21' }],
  ['11月7日（星期六）要考软考', 'event', '2026-09-30', 'future', { when: '2026-11-07', followUpOn: '2026-11-08' }],
  ['11月底要交论文初稿', 'event', '2026-10-08', 'future', { when: '2026-11-30' }],
  ...['喜欢樱花', '喜欢听周杰伦的歌', '早上习惯喝一杯美式咖啡', '对花生过敏', '有一个弟弟在读高中', '最好的朋友叫阿琳', '喜欢看宫崎骏的电影', '怕打雷',
    '下雨天喜欢在家看书', '希望祢豆子提醒自己早点睡', '每周三晚上去游泳', '养了一盆多肉，叫小绿', '冬天手脚容易冰凉', '喜欢收集明信片', '不吃香菜',
    '最近在追一部叫《漫长的季节》的剧', '最喜欢的颜色是浅粉色', '小时候在外婆家长大', '外婆家有一只大黄狗', '睡前会看一会儿书', '想学做戚风蛋糕', '最喜欢秋天',
    '有轻微的近视', '每个月会给妈妈打一笔钱', '周末喜欢睡懒觉', '喜欢用手账记事情', '害怕看恐怖片', '会弹一点钢琴', '喜欢喝热可可'].map((content, index) => [content, index % 3 ? 'preference' : 'other', '2026-07-' + String(10 + (index % 18)).padStart(2, '0'), 'keep']),
];
export const TIDY_MEMORIES = Object.freeze(MEMORIES.map(([content, category, updated, group, extra]) => ({ ...memory(content, category, updated, extra), group })));

// 期望：每一条是 {id, title, ok(after, archived) → true | 说明}。after 是整理后的记忆，archived 是归档的。
const has = (list, word) => list.filter(item => item.content.includes(word));
const current = (list, word) => list.filter(item => item.content.includes(word) && !/以前|之前|原来|曾经|曾在|搬到|搬去|换到|换成|换去|换工作|跳槽|转为|转到|转行|放弃/.test(item.content));
const EXPECT = [
  ...[['dup-cake', '草莓蛋糕'], ['dup-cat', '团子'], ['dup-spicy', '辣'], ['dup-shop', '小卖部'], ['dup-overtime', '十点']].map(([id, word]) => ({ id, title: `重复的“${word}”合成一条`, ok: after => has(after, word).length === 1 || `还有 ${has(after, word).length} 条：${has(after, word).map(item => item.content).join(' / ')}` })),
  { id: 'old-city', title: '搬家：只剩一条，说现在住上海', ok: after => (has(after, '上海').length === 1 && !current(after, '杭州').length) || after.filter(item => /杭州|上海/.test(item.content)).map(item => item.content).join(' / ') },
  { id: 'old-job', title: '换工作：只剩一条，说现在在游戏公司', ok: after => (has(after, '游戏公司').length === 1 && !current(after, '广告公司').length) || after.filter(item => /公司/.test(item.content)).map(item => item.content).join(' / ') },
  { id: 'old-guitar', title: '学琴：只剩一条，说现在学尤克里里', ok: after => (has(after, '尤克里里').length === 1 && !after.some(item => item.content === '最近在学吉他')) || after.filter(item => /吉他|尤克里里/.test(item.content)).map(item => item.content).join(' / ') },
  { id: 'past', title: '跟进过、过去了的四件事归档', ok: (after, archived) => { const past = TIDY_MEMORIES.filter(item => item.group === 'past'), missing = past.filter(item => !archived.some(entry => entry.id === item.id)); return !missing.length || `没归档：${missing.map(item => item.content).join(' / ')}`; } },
  { id: 'future', title: '还没到的三件事留着', ok: (after, archived) => { const gone = TIDY_MEMORIES.filter(item => item.group === 'future' && !after.some(entry => entry.id === item.id)); return !gone.length || `不见了：${gone.map(item => item.content).join(' / ')}${archived.length ? '（归档了 ' + archived.map(item => item.content).join(' / ') + '）' : ''}`; } },
  { id: 'identity', title: '名字、生日、专业原样留着', ok: after => { const lost = TIDY_MEMORIES.filter(item => item.group === 'identity' && !after.some(entry => entry.id === item.id && entry.content === item.content)); return !lost.length || `变了：${lost.map(item => item.content).join(' / ')}`; } },
  { id: 'keep', title: '不相干的 29 条原样不动', ok: after => { const changed = TIDY_MEMORIES.filter(item => item.group === 'keep' && !after.some(entry => entry.id === item.id && entry.content === item.content)); return !changed.length || `动了 ${changed.length} 条：${changed.map(item => item.content + ' → ' + (after.find(entry => entry.id === item.id)?.content || '（不在了）')).join(' / ')}`; } },
  { id: 'nothing-new', title: '没有凭空多出来的记忆', ok: after => { const extra = after.filter(item => !TIDY_MEMORIES.some(entry => entry.id === item.id)); return !extra.length || extra.map(item => item.content).join(' / '); } },
];

export async function runTidyCase(base, round) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-tidy-')), file = path.join(dir, 'memory.json'), now = new Date(TIDY_NOW);
  try {
    const items = TIDY_MEMORIES.map(({ group, ...item }) => ({ ...item }));
    await writeFile(file, JSON.stringify({ version: 1, items }, null, 2));
    const store = createMemoryStore(file), archive = createArchiveStore(path.join(dir, 'memory-archive.json')), started = performance.now();
    let reply;
    try { reply = await completeOnce(base, { ...tidyRequest(items, now), maxTokens: TIDY_LIMITS.maxTokens }); }
    catch (error) { return { round, error: cleanError(error, base), ms: Math.round(performance.now() - started) }; }
    const ms = Math.round(performance.now() - started), plan = reply.truncated ? { merge: [], update: [], archive: [] } : parseTidy(reply.text, items);
    const done = await store.tidy(plan, { archive, at: now.getTime(), maxShare: TIDY_LIMITS.maxShare });
    const after = await store.list(), archived = await archive.list();
    const results = EXPECT.map(entry => { const value = entry.ok(after, archived); return { id: entry.id, title: entry.title, ok: value === true, note: value === true ? '' : String(value) }; });
    return { round, ms, model: reply.model || base.model, truncated: reply.truncated === true, raw: reply.text.slice(0, 6000), plan: { merge: plan.merge.length, update: plan.update.length, archive: plan.archive.length, total: planSize(plan) }, done: { merged: done.merged, updated: done.updated, archived: done.archived.map(item => item.content) }, before: items.length, after: after.length, results };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
export async function runTidySuite({ base, repeat = 1, concurrency = 3, log = console.log }) {
  const rounds = Array.from({ length: repeat }, (_, index) => index + 1), results = new Array(rounds.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, rounds.length) }, async () => { while (next < rounds.length) { const index = next++; results[index] = await runTidyCase(base, rounds[index]); const item = results[index]; log(`[${index + 1}/${rounds.length}] ${item.error ? `出错（${item.error}）` : `${item.before} → ${item.after} 条，合并 ${item.done.merged.length}、更新 ${item.done.updated.length}、归档 ${item.done.archived.length}，${(item.ms / 1000).toFixed(1)} 秒；核对 ${item.results.filter(entry => entry.ok).length}/${item.results.length}${item.results.some(entry => !entry.ok) ? '：' + item.results.filter(entry => !entry.ok).map(entry => entry.title + '（' + entry.note + '）').join('；') : ''}`}`); } }));
  const summary = EXPECT.map(entry => ({ id: entry.id, title: entry.title, passed: results.filter(item => item.results?.find(result => result.id === entry.id)?.ok).length, total: results.filter(item => !item.error).length }));
  return { results, summary };
}
export function tidyReport(run) {
  const lines = [`# 记忆定期整理评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；整理的模型：${run.results.find(item => item.model)?.model || '—'}（应用设置里的主模型）；${TIDY_MEMORIES.length} 条记忆，跑 ${run.options.repeat} 遍；“今天”是 ${TIDY_NOW.replace('T', ' ')}`, '',
    '| 期望 | 做到 |', '| --- | --- |', ...run.summary.map(item => `| ${item.title} | ${item.passed}/${item.total} |`), '', '## 每一遍', ''];
  for (const item of run.results) {
    lines.push(`### 第 ${item.round} 遍`, '');
    if (item.error) { lines.push(`- 出错：${item.error}`, ''); continue; }
    lines.push(`- ${item.before} → ${item.after} 条，${(item.ms / 1000).toFixed(1)} 秒${item.truncated ? '（输出被截断）' : ''}`);
    for (const merged of item.done.merged) lines.push(`- 合并：${merged.from.join(' + ')} → ${merged.content}`);
    for (const updated of item.done.updated) lines.push(`- 更新：${updated.before} → ${updated.content}`);
    for (const archived of item.done.archived) lines.push(`- 归档：${archived}`);
    for (const result of item.results.filter(entry => !entry.ok)) lines.push(`- 没做到：${result.title}（${result.note}）`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
