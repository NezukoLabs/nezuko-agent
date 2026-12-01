import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseRoute, backgroundModel, routedConfig, markUnavailable, isUnavailable, forgetUnavailable, FAST_EFFORT, ROUTE_LIMITS } from '../routing.mjs';

// 按场合选模型（routing.mjs）：闲聊走快模型并带推理强度；深度思考、联网、附件、代码、长消息和认真提问走主模型；关掉、没设快模型、快模型暂时不可用、
// 评测里指定了模型时都走主模型。后台的一次性请求能用快模型就用；这一轮交给执行后端的配置换上选中的模型。
const config = { model: 'gpt-main', fastModel: 'gpt-fast', modelRouting: true, fingerprint: 'base' };
const route = (text, extra = {}) => chooseRoute({ text, config, ...extra });
const FAST = { route: 'fast', model: 'gpt-fast', effort: FAST_EFFORT, reason: 'chat' };

test('plain chat goes to the fast model with its reasoning effort', () => {
  for (const text of ['今天下班路上下雨了', '早上好', '嗯', '哈哈', '你喜欢吃什么呀', '你是 AI 吗', '好无聊啊', '和最好的朋友吵架了', '我是不是真的很笨', '你陪我聊一会儿好不好', '刚打完游戏', '你说是不是我的问题'])
    assert.deepEqual(route(text), FAST, text);
});

test('serious help, code, long messages, attachments, deep thinking and web search go to the main model without an effort', () => {
  for (const text of ['帮我写一个 Python 函数，判断回文', '为什么天空是蓝色的', '这道题怎么做', '帮我把这段话改得礼貌一点', '帮我算算一个月能存多少', '下周考试，帮我排个复习计划', '你觉得我该怎么办', '这句英语有没有语法错误：He don\'t like apples.', '什么是闭包'])
    assert.deepEqual(route(text), { route: 'main', model: 'gpt-main', effort: null, reason: 'question' }, text);
  for (const text of ['for (var i = 0; i < 3; i++) {\n  setTimeout(() => console.log(i), 0);\n}', '看看这个：`nums[i]`', '运行时报错 Traceback (most recent call last)', 'x = foo(1);'])
    assert.equal(route(text).reason, 'code', text);
  assert.equal(route('今'.repeat(ROUTE_LIMITS.longChars + 1)).reason, 'long');
  assert.equal(route('今'.repeat(ROUTE_LIMITS.longChars)).route, 'fast', 'exactly at the limit is still chat');
  assert.deepEqual(route('早上好', { thinking: true }), { route: 'main', model: 'gpt-main', effort: null, reason: 'thinking' });
  assert.equal(route('早上好', { search: true }).reason, 'search');
  assert.equal(route('早上好', { attachments: 1 }).reason, 'attachments');
});

test('switched off, no fast model, the same model, or a model the evaluation fixed: always the main one', () => {
  assert.equal(chooseRoute({ text: '早上好', config: { ...config, modelRouting: false } }).reason, 'off');
  assert.equal(chooseRoute({ text: '早上好', config: { ...config, modelForced: true } }).reason, 'off');
  assert.equal(chooseRoute({ text: '早上好', config: { ...config, fastModel: '' } }).reason, 'same');
  assert.deepEqual(chooseRoute({ text: '早上好', config: { ...config, fastModel: 'gpt-main' } }), { route: 'main', model: 'gpt-main', effort: null, reason: 'same' });
});

test('a fast model the relay could not find is left out for a while, then tried again', t => {
  t.after(forgetUnavailable);
  const now = 1_000_000;
  markUnavailable('gpt-fast', now);
  assert(isUnavailable('gpt-fast', now + 1000));
  assert.deepEqual(chooseRoute({ text: '早上好', config, now: now + 1000 }), { route: 'main', model: 'gpt-main', effort: null, reason: 'unavailable' });
  assert.deepEqual(backgroundModel(config, now + 1000), {}, 'background requests leave it out too');
  assert.equal(chooseRoute({ text: '早上好', config, now: now + ROUTE_LIMITS.unavailableMs + 1 }).route, 'fast');
  assert(!isUnavailable('gpt-fast', now + ROUTE_LIMITS.unavailableMs + 1));
});

test('background one-off requests use the fast model while it can be used', () => {
  assert.deepEqual(backgroundModel(config), { model: 'gpt-fast', effort: FAST_EFFORT });
  assert.deepEqual(backgroundModel({ ...config, modelRouting: false }), {});
  assert.deepEqual(backgroundModel({ ...config, fastModel: 'gpt-main' }), {});
});

test('the configuration of a turn carries the chosen model, the main one to fall back to and the effort', () => {
  const fast = routedConfig(config, route('早上好'));
  assert.equal(fast.model, 'gpt-fast'); assert.equal(fast.mainModel, 'gpt-main'); assert.equal(fast.offEffort, FAST_EFFORT);
  assert.notEqual(fast.fingerprint, config.fingerprint, 'the Pi session switches its model when the fingerprint changes');
  const main = routedConfig(config, route('帮我写一个函数'));
  assert.equal(main.model, 'gpt-main'); assert.equal(main.mainModel, 'gpt-main'); assert.equal(main.offEffort, null); assert.equal(main.fingerprint, config.fingerprint);
  assert.equal(config.model, 'gpt-main', 'the configuration itself is left as it was');
});
