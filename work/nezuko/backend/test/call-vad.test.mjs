// 打电话时判断你开始说和说完（dist/motion-engine.js 的 callVad、callSegments）：输入一串声音大小（每 20 毫秒一帧），输出一段一段。
// 开始：超过阈值连着 150 毫秒；说完：安静 0.8 秒；一段最长 30 秒；不到半秒的不算；她说话时阈值调高 2.5 倍。另外 speechPlan 的 talk（打电话时她说的全念）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { callVad, callSegments, CALL_VAD, speechPlan } = createRequire(import.meta.url)('../../dist/motion-engine.js');
const LOUD = 0.1, SOFT = 0.001, FRAME = 20;
// 一串声音：[[毫秒, 大小], …] 展开成每 20 毫秒一帧。
const levels = (...parts) => parts.flatMap(([ms, level]) => Array(Math.round(ms / FRAME)).fill(level));

test('the defaults: start after 150 ms of voice, finished after 0.8 s of quiet, at most 30 s, at least half a second, a raised threshold while she speaks', () => {
  assert.deepEqual({ ...CALL_VAD }, { threshold: 0.02, startMs: 150, endMs: 800, maxMs: 30000, minMs: 500, raise: 2.5 });
  assert.equal(Object.isFrozen(CALL_VAD), true);
});

test('silence and short noises are not a turn; one utterance is one turn from where the voice began to where the quiet began', () => {
  assert.deepEqual(callSegments(levels([3000, SOFT])), []);
  assert.deepEqual(callSegments(levels([500, SOFT], [100, LOUD], [1000, SOFT])), [], 'a click under 150 ms does not even start');
  assert.deepEqual(callSegments(levels([500, SOFT], [300, LOUD], [1000, SOFT])), [], 'a cough under half a second is dropped');
  assert.deepEqual(callSegments(levels([500, SOFT], [1500, LOUD], [1000, SOFT])), [{ start: 500, end: 2000, cut: false }]);
  // 还没安静够 0.8 秒：还没说完，不算一段。
  assert.deepEqual(callSegments(levels([500, SOFT], [1500, LOUD], [700, SOFT])), []);
});

test('a pause under 0.8 s stays in the turn; a longer one ends it, and the next words are the next turn', () => {
  assert.deepEqual(callSegments(levels([1000, LOUD], [600, SOFT], [1000, LOUD], [1000, SOFT])), [{ start: 0, end: 2600, cut: false }]);
  assert.deepEqual(callSegments(levels([1000, LOUD], [900, SOFT], [1000, LOUD], [1000, SOFT])), [{ start: 0, end: 1000, cut: false }, { start: 1900, end: 2900, cut: false }]);
});

test('a turn is cut at 30 s, and talking on starts the next one', () => {
  const turns = callSegments(levels([31000, LOUD], [1000, SOFT]));
  assert.equal(turns.length, 2); assert.deepEqual(turns[0], { start: 0, end: 30000, cut: true });
  assert.equal(turns[1].cut, false); assert.equal(turns[1].start, 30020); assert.equal(turns[1].end, 31000);
});

test('live, one frame at a time: it says when you began (once 150 ms are heard) and when you finished (0.8 s after the quiet began)', () => {
  const vad = callVad(), events = [];
  levels([400, SOFT], [1200, LOUD], [1200, SOFT]).forEach((level, index) => { const event = vad.push(index * FRAME, level); if (event) events.push({ at: index * FRAME, ...event }); });
  assert.deepEqual(events, [{ at: 560, type: 'start', start: 400 }, { at: 2400, type: 'end', start: 400, end: 1600, cut: false, short: false }]);
  assert.equal(vad.talking, false);
  // 说到一半挂断或静音：这一段不要了。
  vad.push(0, LOUD); vad.push(200, LOUD); assert.equal(vad.talking, true); vad.reset(); assert.equal(vad.talking, false);
});

test('while her voice plays the threshold is raised: her own voice through the speaker does not start a turn, your louder voice does', () => {
  const vad = callVad(), echo = 0.03, you = 0.08;
  let started = null;
  for (let at = 0; at <= 1000; at += FRAME) started ||= vad.push(at, echo, { speaking: true });
  assert.equal(started, null, 'at 0.03 her echo stays under 0.02 × 2.5');
  for (let at = 1000; at <= 1400; at += FRAME) started ||= vad.push(at, you, { speaking: true });
  assert.deepEqual(started, { type: 'start', start: 1000 });
  // 她不说话时同样的 0.03 就算你开口了。
  assert.deepEqual(callSegments(levels([1000, echo], [1000, SOFT])), [{ start: 0, end: 1000, cut: false }]);
  assert.deepEqual(callSegments(levels([1000, 0.03], [1000, SOFT]), { threshold: 0.05 }), [], 'the threshold can be set');
});

test('on the phone everything she says is read, also a long paragraph; real help that she writes in the chat is not', () => {
  const long = '今天我们一起把房间收拾了一遍，先把桌子上的书摆整齐，再把衣服叠好放进柜子里，最后把地板擦得干干净净，忙了整整一个下午，累是累了点，但是看着干干净净的房间，心里特别舒服。你那边呢，今天过得怎么样？有没有什么开心的事情想跟我说说呀？我在这里认真听着呢，慢慢说就好，不着急。';
  assert.equal(speechPlan(long, 'human', { done: true }).serious, true, 'in a chat a paragraph this long is read only in part');
  const talk = speechPlan(long, 'human', { done: true, talk: true });
  assert.equal(talk.serious, false); assert.equal(talk.chunks.map(chunk => chunk.text).join(''), long);
  const help = speechPlan('好呀，我写在聊天里给你。\n\n1. 会议材料\n2. 雨伞\n3. 充电器', 'human', { done: true, talk: true });
  assert.deepEqual(help.chunks.map(chunk => chunk.text), ['好呀，我写在聊天里给你。']);
  // 还在写的时候：和平时一样，下一句开始了才念上一句。
  assert.deepEqual(speechPlan('嗯嗯，我在听。你说', 'human', { talk: true }).chunks.map(chunk => [chunk.text, chunk.ready]), [['嗯嗯，我在听。', true], ['你说', false]]);
});
