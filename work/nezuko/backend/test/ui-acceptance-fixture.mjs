import http from 'node:http';
import { mkdir, mkdtemp, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createNezukoServer } from '../server.mjs';
import { isMemoryRequest, answerMemory } from './memory-mock.mjs';
import { isGreetingRequest, answerGreeting, personaIn, GREETINGS } from './greeting-mock.mjs';
import { isDiaryRequest, answerDiary } from './diary-mock.mjs';
import { goodnightKind, answerGoodnight } from './goodnight-mock.mjs';
import { isReminderRequest, answerReminder, reminderScript, streamToolCall, toolAnswer } from './reminder-mock.mjs';
import { isOnboardingRequest, answerOnboarding } from './onboarding-mock.mjs';
import { isRecentRequest, answerRecent } from './recent-mock.mjs';
import { isLifeRequest, answerLife } from './life-mock.mjs';
import { isWeekRequest, answerWeek } from './week-mock.mjs';
import { browserSession, putSessionCookie } from './auth-helper.mjs';
import { seedDrawings } from './drawing-seed.mjs';
import { createDrawingMock } from './drawing-mock.mjs';
export { REMINDER_LINES } from './reminder-mock.mjs';
export { ONBOARDING_LINES } from './onboarding-mock.mjs';

// Browser acceptance fixture only. Its configuration, model, and both SQLite
// databases live under test/tmp; it never opens the desktop config or history.
// Start: node test/ui-acceptance-fixture.mjs [--port 4327]
// GET /__test/stats: request and persistence counts, without transcript text.
// Long-term memory updates are answered by memory-mock.mjs and counted apart from chat requests
// (stats().memory); fixture.memoryPrompts() returns their full prompts to in-process callers only.
// Opening greetings are off by default (GREETING=off), because the older acceptance scripts expect the plain
// welcome page; pass configExtra 'GREETING=on' to test them. Greeting requests are answered by greeting-mock.mjs
// and counted apart as well (stats().greeting); fixture.greetingPrompts() returns their prompts in process.
// Each chat request records the persona of its system prompt and whether a greeting is in its context;
// a prompt with PERSONA_PROBE gets a reply in that persona's way of talking.
// A prompt with CUE_PROBE gets a slow reply (a piece every 0.45 s at least) with cues for the character: （歪头）, 嗯嗯！,
// a （脸红） inside inline code that must not count, and finally 摸摸头嘛 (asking to be patted).
// Chat bubbles: SPLIT_PROBE gets a chatty reply in three short paragraphs (SPLIT_REPLY), slowly (a piece every 0.45 s at least,
// each blank line a piece of its own); SPLIT_FAST_PROBE the same reply at the usual speed; SPLIT_CODE_PROBE a reply with a code
// block between blank lines (SPLIT_CODE), which must stay one message.
// “Today”: the service's local time comes from this fixture (createNezukoServer's now, passed in process only). By default it is
// an ordinary day, 2026-09-16, at the real time of day, so that no suite meets a birthday or a festival whatever day it runs;
// control {today:'2026-09-25T20:00'} moves the clock to that moment (it keeps running from there), {today:null} back to the default.
// Each chat request records the "今天是…" line of its system prompt (today); each greeting the special days it was asked to mention.
// The page's countdowns (keeping you company while you focus) follow this clock too: GET /api/today carries it, so moving it with
// control {today} and letting the page look again (NezukoApp.syncClock()) fast-forwards a round. Each chat request records the
// "今天你已经陪用户专注了 N 次，共 M 分钟" line of its system prompt (focus), which is there only when a round was recorded today.
// Diary requests (her notebook) are answered by diary-mock.mjs and counted apart too (stats().diary); fixture.diaryPrompts()
// returns their prompts in process. The page asks for yesterday's entry only when yesterday had a conversation: with the
// default "today" above no conversation made during a run is in the past, so the older suites never send one.
// Good night: the button is off by default (GOODNIGHT=off), because at night (the default "today" keeps the real time of
// day) it would appear in the older suites; pass configExtra 'GOODNIGHT=on' to test it. Good-night and bedtime-story requests
// are answered by goodnight-mock.mjs and counted apart (stats().goodnight, each with its kind); fixture.goodnightPrompts()
// returns their prompts in process.
// Weather: the service asks a fake weather service run by this fixture (createNezukoServer's weather urls, in process only),
// never Open-Meteo. No city is set unless configExtra sets one, so the older suites send no weather request. The fake answers
// the place search for 上海 and 杭州 (nothing for other names) and a forecast for control {weather}: 'rain' (the default; a
// colder rainy day), 'clear', 'cloudy', 'fog', 'drizzle', 'storm' (a thunderstorm), 'snow' or 'fail' (503); every forecast
// has the sun rise at 06:00 and set at 17:40 on the fixture's clock (the page's scene tells day from night by them).
// stats().weather lists each request's path and query, to check that only the coordinates are sent. Each chat request
// records the weather line of its system prompt (weather).
// Choosing the model by occasion (routing.mjs) is off by default (AUTO_SWITCH_MODEL=off), because the older suites check that every
// request asks the configured model; pass configExtra 'AUTO_SWITCH_MODEL=on' (and a FAST_MODEL) to test it. Each chat request records
// the model it asked (model) and the reasoning effort it sent (effort). A prompt with WAIT_PROBE gets its first words only after
// control {waitMs} (9.5 s by default), so the page shows her thinking and then that the relay is slow.
// Signing in: the page and every API need a login. By default (signedIn true) the fixture adds an admin, 13800138000, logs it in
// once and keeps that session: fixture.signIn(cdp) puts its cookie into the browser before a suite opens the page (cookies do not
// tell ports apart, so sign in again before using another fixture in the same browser), and fixture.headers ({cookie,
// 'x-nezuko-token'}) lets the suite call the API from Node through the proxy. signedIn false starts with no account at all, for the
// login suite. fixture.authStore() is the service's account store (auth.mjs), in process: add numbers, generate invites.
// Reminders and todos (on by default): the tool scripts of reminder-mock.mjs answer REMIND_PROBE (set_reminder; in=minutes after the
// time in the system prompt, default 30, or at=ISO, text=, repeat=), TODO_PROBE (add_todo, text=), DONE_PROBE (cancel_or_done, id= or
// text=, action=) and LIST_PROBE (list_reminders) with a call of that tool when the request offers it, then, with the tool's result,
// “收到：” and its first line. Their records have kind REMINDER_TOOL and REMINDER_ANSWER, the tool's name, and the function tools offered
// (tools). The service looks for due reminders every 0.4 s here (reminderTickMs), on "today"'s clock above: move it past a reminder
// with control {today} and her line comes within half a second. That line is asked of the model like a greeting and answered by
// reminder-mock.mjs (REMINDER_LINES by persona), counted apart (stats().reminder); control {reminderMode, reminderDelayMs} as for
// greetings. fixture.reminders() lists data/reminders.json, in process.
// The last two days (recent.mjs): each chat request records the 最近两天 section of its system prompt (recentDays); summary requests for it
// are answered by recent-mock.mjs and counted apart (stats().recentCount). A suite puts yesterday's diary entry in data/diary.json (dir).
// Following up (memory.mjs): fixture.memoryStore() is the service's memory store, in process, so a suite can put in an event with its
// days (apply([{op:'add', category:'event', content, when, followUpOn}])). Each chat request records the 待跟进 line of its system
// prompt (followUp); each greeting the event it was asked to ask about (followUp), and then the mock greets with followUpGreeting().
// The first meeting (onboarding.mjs): every fixture starts with data/onboarding.json saying it was skipped, because the older suites
// expect the plain welcome page; pass onboarding: true to start from a data folder she has never seen, where the guide shows. Her last
// line is asked of the model like a greeting and answered by onboarding-mock.mjs (ONBOARDING_LINES by persona, with the name she was
// told), counted apart (stats().onboarding); control {onboardingMode, onboardingDelayMs} as for greetings.
// The login clock (session expiry, invites, lockouts) is the real clock moved ahead by control {authAdvanceMinutes}; it is separate
// from "today" above, so the older suites can move the day without their session running out.
// Her own little days (life.mjs, on by default): the request that writes a day is answered by life-mock.mjs (LIFE_ITEMS by persona) and
// counted apart (stats().lifeCount, each with the season, weather and recent days it was asked with); fixture.lifePrompts() returns their
// prompts in process; control {lifeMode, lifeDelayMs} as for greetings. Each chat request records the 你今天的小日子 line of its system
// prompt (life). Control {random} fixes the service's coins (whether today's greeting starts from her day, a moment, the last two days or
// a todo) to that number in [0, 1); null puts back Math.random.
// Our moments (moments.mjs): each chat request records the 可以提起的回忆 line of its system prompt (recall), there on a moment's anniversary
// or every few days. data/moments.json is written by the service itself from what it finds (no model request).
// How your week has been (week.mjs, on by default): the request that sums up the last 7 days is answered by week-mock.mjs (WEEK_TEXT) and
// counted apart (stats().weekCount, each with the facts, diary and recent events it was asked with); control {weekMode, weekDelayMs} as for
// greetings. Each chat request records the 最近一周的你 line of its system prompt, or the one asking her not to follow up (week). The option
// chatTimes writes that many earlier user messages (their times) into the app database before the page opens, so that the week has nights.
// Her voice: the mock model is a relay (Responses), which has no speech service, so by default her voice is unavailable here, as on a
// relay. voice: true gives the service a fake speech service on the same mock (createNezukoServer's voiceEndpoint, in process only):
// POST /v1/audio/speech answers a WAV tone as long as the text (about 0.12 s a character, 0.4 to 4 s; its loudness pulses four times a
// second, like syllables), after control {speechDelayMs} (120 ms by default), in two pieces; control {speechFail} makes it answer that
// error status instead. stats().speech lists each request (input, voice, speed, model) and fixture.speechTexts() the texts in order.
// GET /v1/audio/voice/list answers no voices of her own. POST /v1/audio/transcriptions (voice input) answers control {listenText} (by default
// with SenseVoice's marks: <|zh|><|HAPPY|>今天天气真好。😊) after control {listenDelayMs} (150 ms), or control {listenFail} as an error status;
// stats().listen lists each request (model, file type, bytes), never the recording itself. control {speechQuiet} makes the speech very quiet
// (the call suite: Chrome's echo cancellation turns the microphone down while a loud tone plays from the same page).
// Drawing: the mock model is a relay, which cannot draw, so by default nothing is drawn here. drawing: true gives the service a fake drawing
// service (drawing-mock.mjs; createNezukoServer's drawingEndpoint, in process only), as SiliconFlow would: the picture she gives on a special day
// (gifts.mjs) is drawn by it. control {drawingMode: 'ok'|'fail'|'moderation', drawingDelayMs}; stats().drawing lists each request's prompt and size.
// POST /__test/control: {ignoreAuthFailure, failNext, delayMs, greetingMode, greetingDelayMs, diaryMode, diaryDelayMs, diaryText, goodnightMode,
// goodnightDelayMs, reminderMode, reminderDelayMs, onboardingMode, onboardingDelayMs, lifeMode, lifeDelayMs, weekMode, weekDelayMs, random, weather, today, authAdvanceMinutes,
// waitMs, speechDelayMs, speechFail, listenText, listenDelayMs, listenFail}; test token required.
// diaryText (up to 200 characters, empty for the default) is what the mock diary writer writes instead of DIARIES.
// POST /__test/restart: restart the application at the same browser URL and DBs.
// POST /__test/close: graceful fixture shutdown, preserving isolated QA evidence.
const here = path.dirname(fileURLToPath(import.meta.url));
export const SPLIT_REPLY = '好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。\n\n（摸摸你的头）早点休息哦。';
export const SPLIT_CODE = '好的，写好了。\n\n```js\nconsole.log("嗯嗯");\n```\n\n试试看吧。';
const SPLIT_PIECES = ['好呀，', '我在呢。', '\n\n', '今天也辛苦啦，', '要好好吃饭。', '\n\n', '（摸摸你的头）', '早点休息哦。'];
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
});
const closeHttp = server => new Promise(resolve => {
  if (!server?.listening) return resolve();
  server.close(resolve); server.closeAllConnections();
});
const json = (response, status, data) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
};
async function readJson(request, maxBytes = 8192) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > maxBytes) throw new Error('FIXTURE_BODY_TOO_LARGE');
  }
  return text ? JSON.parse(text) : {};
}
// A WAV tone standing in for her voice: 16 kHz mono, 440 Hz, its loudness pulsing four times a second.
export function toneWav(seconds, { volume = 0.5 } = {}) {
  const rate = 16000, count = Math.round(seconds * rate), data = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const t = i / rate, edge = Math.min(1, t / 0.02, (seconds - t) / 0.02), pulse = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * t) * volume * edge * pulse * 32767), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8); head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
function userText(input) {
  const message = Array.isArray(input) ? [...input].reverse().find(item => item.role === 'user') : input;
  if (typeof message === 'string') return message;
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).map(part => part.text || '').join('\n');
}

export async function createUiAcceptanceFixture({
  port = 0,
  indexPath = path.resolve(here, '../../../../outputs/祢豆子Agent.html'),
  // 追加到测试 config.env 的行，例如 MODEL_CONTEXT_WINDOW=8000，用来在验收里触发上下文压缩。
  configExtra = '',
  // 自动建一个管理员并登录（见上面 Signing in）；登录验收传 false，从没有账号开始。
  signedIn = true,
  // 第一次见面的引导：默认当作已经跳过（原有的验收按没有引导的欢迎页写）；传 true 从她从没见过的数据开始。
  onboarding = false,
  // 事先写进应用库的几条以前的用户消息的时刻（毫秒），最近一周的你要用；默认没有。
  chatTimes = [],
  // 她的声音：true 时给服务一个假的语音合成（见上面 Her voice）；默认没有，和接中转站一样。
  voice = false,
  // 她画过的画：事先写进应用库和上传文件的几段画画的对话（写法见 drawing-seed.mjs 的 seedDrawings），“她画的画”的验收用；默认没有。
  drawings = [],
  // 特别的日子送的画：true 时给服务一个假的画画服务（见上面 Drawing）；默认没有，和接中转站一样不能画。
  drawing = false,
} = {}) {
  indexPath = path.resolve(indexPath);
  await access(indexPath);
  const tmpRoot = path.join(here, 'tmp');
  await mkdir(tmpRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tmpRoot, 'ui-acceptance-'));
  const configPath = path.join(dir, 'config.env');
  const token = randomUUID();
  const counters = { api: {}, upstream: [], memory: [], greeting: [], diary: [], goodnight: [], reminder: [], onboarding: [], recent: [], life: [], week: [], weather: [], speech: [], listen: [], restarts: 0 };
  const control = { ignoreAuthFailure: false, failNext: 0, delayMs: 65, greetingMode: 'ok', greetingDelayMs: 300, diaryMode: 'ok', diaryDelayMs: 400, diaryText: '', goodnightMode: 'ok', goodnightDelayMs: 300, reminderMode: 'ok', reminderDelayMs: 200, onboardingMode: 'ok', onboardingDelayMs: 300, lifeMode: 'ok', lifeDelayMs: 200, weekMode: 'ok', weekDelayMs: 200, random: null, weather: 'rain', today: null, authAdvanceMinutes: 0, waitMs: 9500, speechDelayMs: 120, speechFail: 0, listenText: '<|zh|><|HAPPY|>今天天气真好。😊', listenDelayMs: 150, listenFail: 0, replies: [], speechQuiet: false };
  const authClock = () => Date.now() + control.authAdvanceMinutes * 60000;
  const failedOnce = new Set();
  let app = null, restarting = false, closed = false, clockOffset = 0;
  // The service's clock: the real clock shifted to control.today, or to the ordinary day 2026-09-16 at the real time of day.
  const setToday = value => {
    const real = new Date(), target = value ? new Date(/T/.test(value) ? value : value + 'T12:00:00') : new Date(real);
    if (!value) target.setFullYear(2026, 8, 16);
    control.today = value || null; clockOffset = target.getTime() - real.getTime();
  };
  setToday(null);
  const now = () => new Date(Date.now() + clockOffset);

  // 假的天气服务：地名搜索认得上海和杭州；天气按 control.weather 回下雨（比昨天冷了不少）、晴天，或者 503。“今天”跟着上面的时钟。
  const PLACES = {
    上海: [{ name: '上海', latitude: 31.22222, longitude: 121.45806, country: '中国', admin1: '上海' }, { name: '上海村', latitude: 24.12346, longitude: 117.98765, country: '中国', admin1: '福建省', admin2: '漳州市' }],
    杭州: [{ name: '杭州', latitude: 30.29361, longitude: 120.16142, country: '中国', admin1: '浙江省' }],
  };
  const FORECASTS = { rain: { temperature: 17.6, code: 61, days: [[1, 27.2, 18.1, 5], [63, 19.4, 15.2, 85], [3, 22.1, 14.9, 20]] }, clear: { temperature: 24.3, code: 0, days: [[1, 25, 16, 0], [0, 26.4, 17.2, 0], [1, 27.1, 18, 10]] },
    cloudy: { temperature: 19.2, code: 3, days: [[2, 23, 16, 10], [3, 21.4, 16.2, 15], [2, 22, 15, 10]] }, fog: { temperature: 13.1, code: 45, days: [[3, 18, 11, 10], [45, 17.2, 11.6, 10], [2, 19, 12, 5]] },
    drizzle: { temperature: 16.4, code: 53, days: [[3, 21, 15, 20], [53, 18.3, 14.7, 70], [61, 18, 14, 80]] }, storm: { temperature: 24.8, code: 95, days: [[2, 31, 24, 30], [95, 29.6, 23.9, 95], [80, 28, 23, 70]] },
    snow: { temperature: -1.6, code: 73, days: [[3, 3, -3, 20], [73, 1.2, -4.1, 90], [71, 0, -5, 60]] } };
  const weatherService = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    counters.weather.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
    if (url.pathname === '/v1/search') return json(response, 200, { results: PLACES[url.searchParams.get('name')] || [] });
    if (url.pathname !== '/v1/forecast') return json(response, 404, { error: 'FIXTURE_ROUTE' });
    if (control.weather === 'fail') return json(response, 503, { error: 'FIXTURE_WEATHER_DOWN' });
    const scene = FORECASTS[control.weather] || FORECASTS.rain, at = now();
    const day = offset => { const date = new Date(at); date.setDate(date.getDate() + offset); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };
    const days = [day(-1), day(0), day(1)];
    return json(response, 200, { utc_offset_seconds: -at.getTimezoneOffset() * 60, current: { time: `${day(0)}T${String(at.getHours()).padStart(2, '0')}:00`, temperature_2m: scene.temperature, weather_code: scene.code }, daily: { time: days, weather_code: scene.days.map(item => item[0]), temperature_2m_max: scene.days.map(item => item[1]), temperature_2m_min: scene.days.map(item => item[2]), precipitation_probability_max: scene.days.map(item => item[3]), sunrise: days.map(date => `${date}T06:00`), sunset: days.map(date => `${date}T17:40`) } });
  });
  await listen(weatherService);
  const weatherUrls = { forecast: `http://127.0.0.1:${weatherService.address().port}/v1/forecast`, geocoding: `http://127.0.0.1:${weatherService.address().port}/v1/search` };

  const provider = http.createServer((request, response) => {
    void (async () => {
      // 假的语音合成（voice: true 时服务才会来问）：按文字长短回一段 WAV 的声音，分两块给。
      if (request.method === 'GET' && request.url === '/v1/audio/voice/list') return json(response, 200, { result: [] });
      if (request.method === 'POST' && request.url === '/v1/audio/transcriptions') {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const form = await new Request('http://fixture/listen', { method: 'POST', headers: { 'content-type': request.headers['content-type'] }, body: Buffer.concat(chunks) }).formData(), file = form.get('file');
        const record = { id: counters.listen.length + 1, model: String(form.get('model') || ''), fileType: file?.type || '', bytes: file ? (await file.arrayBuffer()).byteLength : 0, authorization: request.headers.authorization === 'Bearer mock-local-key', at: Date.now() };
        counters.listen.push(record);
        if (control.listenFail) return json(response, control.listenFail, { code: 50505, message: 'Model service overloaded. Please try again later.', data: null });
        await new Promise(resolve => setTimeout(resolve, control.listenDelayMs));
        return json(response, 200, { text: control.listenText, language: 'Chinese', usage: { type: 'duration', seconds: Math.max(1, Math.round(record.bytes / 4000)) } });
      }
      if (request.method === 'POST' && request.url === '/v1/audio/speech') {
        let payload; try { payload = await readJson(request, 20000); } catch { return json(response, 400, { code: 20015, message: 'FIXTURE_JSON' }); }
        const record = { id: counters.speech.length + 1, input: String(payload.input || ''), voice: String(payload.voice || ''), speed: payload.speed, model: String(payload.model || ''), stream: payload.stream === true, authorization: request.headers.authorization === 'Bearer mock-local-key', at: Date.now() };
        counters.speech.push(record);
        if (control.speechFail) return json(response, control.speechFail, { code: 50505, message: 'Model service overloaded. Please try again later.', data: null });
        const wav = toneWav(Math.min(4, Math.max(0.4, Array.from(record.input.replace(/^.*<\|endofprompt\|>/, '')).length * 0.12)), { volume: control.speechQuiet ? 0.004 : 0.5 });
        await new Promise(resolve => setTimeout(resolve, control.speechDelayMs));
        response.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-cache' });
        const split = Math.min(wav.length, 44 + 16000); response.write(wav.subarray(0, split));
        await new Promise(resolve => setTimeout(resolve, 60)); return response.end(wav.subarray(split));
      }
      if (request.method !== 'POST' || request.url !== '/v1/responses') return json(response, 404, { error: 'FIXTURE_ROUTE' });
      let payload;
      try { payload = await readJson(request, 2_000_000); }
      catch { return json(response, 400, { error: 'FIXTURE_JSON' }); }
      // 长期记忆的整理请求：先于摘要和关键词识别，另外记数，不算进 upstream。
      if (isMemoryRequest(payload)) { const record = { id: counters.memory.length + 1 }; counters.memory.push(record); return answerMemory(response, payload, record); }
      // 开场问候的请求：同样先于摘要和关键词识别，另外记数。
      if (isGreetingRequest(payload)) { const record = { id: counters.greeting.length + 1 }; counters.greeting.push(record); return answerGreeting(response, payload, record, { mode: control.greetingMode, delayMs: control.greetingDelayMs }); }
      // 写日记的请求：同样先于摘要和关键词识别，另外记数。
      if (isDiaryRequest(payload)) { const record = { id: counters.diary.length + 1 }; counters.diary.push(record); return answerDiary(response, payload, record, { mode: control.diaryMode, delayMs: control.diaryDelayMs, text: control.diaryText }); }
      // 睡前的晚安和睡前故事：同样先于摘要和关键词识别，另外记数。
      if (goodnightKind(payload)) { const record = { id: counters.goodnight.length + 1 }; counters.goodnight.push(record); return answerGoodnight(response, payload, record, { mode: control.goodnightMode, delayMs: control.goodnightDelayMs }); }
      // 到点时她说的那句话：同样先于摘要和关键词识别，另外记数。
      if (isReminderRequest(payload)) { const record = { id: counters.reminder.length + 1 }; counters.reminder.push(record); return answerReminder(response, payload, record, { mode: control.reminderMode, delayMs: control.reminderDelayMs }); }
      // 第一次见面最后那句话：同样先于摘要和关键词识别，另外记数。
      if (isOnboardingRequest(payload)) { const record = { id: counters.onboarding.length + 1 }; counters.onboarding.push(record); return answerOnboarding(response, payload, record, { mode: control.onboardingMode, delayMs: control.onboardingDelayMs }); }
      // 最近两天要用的上一段对话的摘要：同样先于摘要和关键词识别，另外记数。
      if (isRecentRequest(payload)) { const record = { id: counters.recent.length + 1 }; counters.recent.push(record); return answerRecent(response, payload, record, {}); }
      // 她自己的小日子：同样先于摘要和关键词识别，另外记数。
      if (isLifeRequest(payload)) { const record = { id: counters.life.length + 1 }; counters.life.push(record); return answerLife(response, payload, record, { mode: control.lifeMode, delayMs: control.lifeDelayMs }); }
      if (isWeekRequest(payload)) { const record = { id: counters.week.length + 1 }; counters.week.push(record); return answerWeek(response, payload, record, { mode: control.weekMode, delayMs: control.weekDelayMs }); }
      const prompt = userText(payload.input);
      // Pi 的压缩摘要请求：第一条是摘要系统提示，必须先于关键词识别（被摘要的对话里也有关键词）。
      const summary = typeof payload.input?.[0]?.content === 'string' && payload.input[0].content.startsWith('You are a context summarization assistant');
      // 提醒的工具剧本：这一轮（最后一条用户消息之后）还没有工具结果、请求里也给了这个工具时，先回工具调用；有了结果就回“收到：”加它的第一行。
      const input = Array.isArray(payload.input) ? payload.input : [], lastUser = input.map(item => item?.role).lastIndexOf('user');
      const toolOutput = input.slice(lastUser + 1).reverse().find(item => item?.type === 'function_call_output');
      const offered = (payload.tools || []).filter(tool => tool.type === 'function').map(tool => tool.name);
      const script = summary ? null : reminderScript(prompt, typeof input[0]?.content === 'string' ? input[0].content : '');
      const scripted = script && (toolOutput || offered.includes(script.name)) ? (toolOutput ? 'REMINDER_ANSWER' : 'REMINDER_TOOL') : null;
      const kind = summary ? 'SUMMARY' : scripted ? scripted : /LONG/.test(prompt) ? 'LONG' : /SLOW/.test(prompt) ? 'SLOW' : /FAIL_ONCE/.test(prompt) ? 'FAIL_ONCE' : /FAIL_AUTH/.test(prompt) ? 'FAIL_AUTH' : /BROKEN_STREAM/.test(prompt) ? 'BROKEN_STREAM' : /PERSONA_PROBE/.test(prompt) ? 'PERSONA' : /CUE_PROBE/.test(prompt) ? 'CUE' : /SPLIT_PROBE/.test(prompt) ? 'SPLIT' : /SPLIT_FAST_PROBE/.test(prompt) ? 'SPLIT_FAST' : /SPLIT_CODE_PROBE/.test(prompt) ? 'SPLIT_CODE' : /WAIT_PROBE/.test(prompt) ? 'WAIT' : 'NORMAL';
      // 这一轮系统提示里的人设、时间那一行后面的“今天是……”（特别的日子才有），以及上下文里有没有一句开场问候（助手消息，内容是模拟的问候）。
      const system = typeof payload.input?.[0]?.content === 'string' ? payload.input[0].content : '';
      const persona = summary ? null : personaIn(system), today = summary ? '' : system.match(/今天是[^。\n]*。/)?.[0] || '';
      // 系统提示里“今天你已经陪用户专注了 N 次，共 M 分钟”那一行的开头（今天有专注记录才有）。
      const focus = summary ? '' : system.match(/今天你已经陪用户专注了 \d+ 次，共 \d+ 分钟/)?.[0] || '';
      // 系统提示里天气的那一行（设了所在城市、查到了天气才有）。
      const weather = summary ? '' : system.match(/用户所在的城市是[^\n]*/)?.[0] || '';
      const greetingInContext = (payload.input || []).some(item => item?.role === 'assistant' && Object.values(GREETINGS).some(text => JSON.stringify(item.content ?? '').includes(text)));
      // 系统提示里“待跟进：……”那一行（主动跟进，有到了日子的近况安排时才有）。
      const followUp = summary ? '' : system.match(/待跟进：[^\n]*/)?.[0] || '';
      // 系统提示里“最近两天”那一段（有昨天、前天的日记或上一段对话的摘要时才有）。
      const recentDays = summary || !system.includes('最近两天（') ? '' : system.slice(system.indexOf('最近两天（')).split('\n\n')[0];
      // 系统提示里“你今天的小日子：……”那一行（她今天的小日子写好了、这一轮不是认真提问时才有）。
      const life = summary ? '' : system.match(/你今天的小日子：[^\n]*/)?.[0] || '';
      // 系统提示里“可以提起的回忆：……”那一行（我们的回忆：某一条的周年那天，或者隔几天一次才有）。
      const recall = summary ? '' : system.match(/可以提起的回忆：[^\n]*/)?.[0] || '';
      // 系统提示里“最近一周的你：……”那一行，或者对方刚说“没有啦”时请她别再追问的那一行（最近一周的你整理好了、这一轮不是认真提问时才有）。
      const week = summary ? '' : system.match(/最近一周的你：[^\n]*|关于最近一周的状态，[^\n]*/)?.[0] || '';
      // 交给模型的图片（data URL 里 base64 的长度）和几轮以前的图片换成的那句话里的名字（pi-session.mjs 的 recentImagesOnly），给小图的验收看。
      const sentInput = JSON.stringify(payload.input ?? ''), images = [...sentInput.matchAll(/data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)/g)].map(match => match[1].length), gone = [...sentInput.matchAll(/这里发过一张图片(《[^》]*》)?/g)].map(match => match[1] || '');
      const record = { id: counters.upstream.length + 1, kind, images, gone, model: String(payload.model || ''), effort: payload.reasoning?.effort ?? null, persona, today, focus, weather, followUp, recentDays, life, recall, week, greetingInContext, closed: false, completed: false, chunks: 0, hasImage: JSON.stringify(payload.input).includes('input_image'), steered: /^【打断】/.test(prompt), call: system.includes('现在你们在打电话'), tools: offered, ...(scripted ? { tool: script.name } : {}) };
      counters.upstream.push(record);
      if (kind === 'REMINDER_TOOL') { record.args = script.args; response.on('close', () => { record.closed = true; }); streamToolCall(response, script, record.id); record.completed = true; return; }
      const failOnce = kind === 'FAIL_ONCE' && !failedOnce.has(prompt);
      if (failOnce) failedOnce.add(prompt);
      const forcedFailure = control.failNext > 0;
      if (forcedFailure) control.failNext--;
      if (forcedFailure || failOnce || (kind === 'FAIL_AUTH' && !control.ignoreAuthFailure)) {
        record.closed = true;
        return json(response, 401, { error: { message: 'Invalid API key mock-local-key', type: 'invalid_request_error', code: 'invalid_api_key' } });
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); response.flushHeaders();
      const responseId = `resp_uiacc_${record.id}`, messageId = `msg_uiacc_${record.id}`;
      let sequence = 0, text = '', index = 0;
      const emit = (type, extra) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
      emit('response.created', { response: { id: responseId, object: 'response', status: 'in_progress', output: [] } });
      // 深度思考：请求带 reasoning 字段时先回一段推理摘要（输出位置 0），正文放在位置 1。提示里有 DEEP_PAUSE 时思考阶段拖长到 1.5 秒。
      const reasoning = kind !== 'SUMMARY' && payload.reasoning?.summary ? { id: `rs_uiacc_${record.id}`, type: 'reasoning', summary: [{ type: 'summary_text', text: '先想一想：这是本地验收的思考过程。' }], encrypted_content: `ENC_UIACC_${record.id}` } : null;
      if (reasoning) {
        record.reasoning = true;
        emit('response.output_item.added', { output_index: 0, item: { id: reasoning.id, type: 'reasoning', summary: [] } });
        emit('response.reasoning_summary_text.delta', { item_id: reasoning.id, output_index: 0, summary_index: 0, delta: '先想一想：' });
        await new Promise(resolve => setTimeout(resolve, /DEEP_PAUSE/.test(prompt) ? 1500 : 150));
        emit('response.reasoning_summary_text.delta', { item_id: reasoning.id, output_index: 0, summary_index: 0, delta: '这是本地验收的思考过程。' });
        emit('response.reasoning_summary_part.done', { item_id: reasoning.id, output_index: 0, summary_index: 0, part: reasoning.summary[0] });
        emit('response.output_item.done', { output_index: 0, item: reasoning });
      }
      const at = reasoning ? 1 : 0;
      emit('response.output_item.added', { output_index: at, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
      emit('response.content_part.added', { item_id: messageId, output_index: at, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      // control.replies 里有写好的回复时，普通的聊天请求（NORMAL）按顺序用它，每 12 个字一块吐出来（布局验收用来聊一段长短混着的对话）。
      const chunks = kind === 'SUMMARY' ? ['【摘要】', '之前的对话已经整理成这段摘要。'] : kind === 'LONG'
        ? Array.from({ length: 96 }, (_, i) => `${i % 3 === 0 ? '\n\n' : '\n'}第 ${i + 1} 段：这是独立的本地验收长回复。切换会话或刷新页面时，会话、草稿和生成状态应保持，向上阅读时不应被新文字拉回底部。`)
        : kind === 'PERSONA' ? (persona === 'demon' ? ['（歪头）', '嗯嗯！', '鬼时期的祢豆子在这里。'] : ['我是人类时期的祢豆子，', '今天也辛苦啦。'])
        : kind === 'CUE' ? ['（歪头）', '嗯嗯！', '今天也', '辛苦啦。', '这个写法是 `（脸红）`，', '不算数。', '那…', '摸摸头嘛。']
        : kind === 'SPLIT' || kind === 'SPLIT_FAST' ? SPLIT_PIECES
        : kind === 'SPLIT_CODE' ? ['好的，', '写好了。', '\n\n', '```js\n', 'console.log("嗯嗯");\n', '```', '\n\n', '试试看吧。']
        : kind === 'REMINDER_ANSWER' ? [toolAnswer(toolOutput.output)]
        : kind === 'NORMAL' && control.replies.length ? Array.from(control.replies.shift()).reduce((list, char, i) => { if (i % 12 === 0) list.push(''); list[list.length - 1] += char; return list; }, [])
        : ['你好，', '这是本地验收测试回复。', ' 同一会话仅发送一次请求。'];
      // WAIT_PROBE：第一个字等 control.waitMs 才开始吐。
      let interval = null;
      const stream = () => { interval = setInterval(() => {
        if (kind === 'SLOW' && index >= 1) return;
        const delta = chunks[index++]; text += delta; record.chunks++;
        emit('response.output_text.delta', { item_id: messageId, output_index: at, content_index: 0, delta });
        if (index < chunks.length) return;
        clearInterval(interval);
        if (kind === 'BROKEN_STREAM') return response.end();
        const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        emit('response.output_text.done', { item_id: messageId, output_index: at, content_index: 0, text });
        emit('response.output_item.done', { output_index: at, item });
        emit('response.completed', { response: { id: responseId, object: 'response', status: 'completed', output: [...(reasoning ? [reasoning] : []), item], usage: { input_tokens: 20, output_tokens: kind === 'LONG' ? 1800 : 30, total_tokens: kind !== 'SUMMARY' && /USAGE=(\d+)/.test(prompt) ? Number(prompt.match(/USAGE=(\d+)/)[1]) : kind === 'LONG' ? 1820 : 50, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
        record.completed = true; response.end();
      }, kind === 'LONG' && prompt.includes('LONG_SLOW') ? Math.max(control.delayMs, 160) : kind === 'CUE' || kind === 'SPLIT' ? Math.max(control.delayMs, 450) : control.delayMs); };
      const waitTimer = kind === 'WAIT' ? setTimeout(stream, control.waitMs) : null;
      if (!waitTimer) stream();
      response.on('close', () => { record.closed = true; clearTimeout(waitTimer); clearInterval(interval); });
    })().catch(() => { if (!response.headersSent) json(response, 500, { error: 'FIXTURE_PROVIDER_FAILURE' }); else response.end(); });
  });
  await listen(provider);
  if (!onboarding) { await mkdir(path.join(dir, 'data'), { recursive: true }); await writeFile(path.join(dir, 'data', 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 })); }
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${provider.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=120\nGREETING=off\nGOODNIGHT=off\nAUTO_SWITCH_MODEL=off\n${voice ? 'VOICE_MODEL=FunAudioLLM/CosyVoice2-0.5B\nVOICE_INPUT_MODEL=FunAudioLLM/SenseVoiceSmall\n' : ''}${configExtra ? String(configExtra).replace(/\r?\n?$/, '\n') : ''}`);
  // control.random：服务掷的几枚硬币（今天的问候从不从她的小日子、最近两天说起，提不提待办）固定成这个数；null 用 Math.random。
  const applyRandom = () => { if (app) app.application.random = control.random === null ? Math.random : () => control.random; };
  const painter = drawing ? await createDrawingMock() : null;
  async function startApp() {
    app = createNezukoServer({ configPath, indexPath, now, weather: { urls: weatherUrls }, authClock, reminderTickMs: 400, ...(voice ? { voiceEndpoint: `http://127.0.0.1:${provider.address().port}/v1` } : {}), ...(painter ? { drawingEndpoint: painter.endpoint } : {}) });
    applyRandom();
    await listen(app); await app.ready;
  }
  async function stopApp() {
    if (!app) return;
    await closeHttp(app); await app.historyClosed;
  }
  await startApp();
  // 以前的用户消息（chatTimes）：直接写进应用库（只有验收这样做），它们的时刻就是给的那些。
  const seeded = (Array.isArray(chatTimes) ? chatTimes : []).filter(value => Number.isSafeInteger(value)).sort((a, b) => a - b);
  if (seeded.length) {
    const store = app.application.store, { conversation } = store.createConversation({ title: '以前的聊天', createdAt: seeded[0], updatedAt: seeded.at(-1) });
    seeded.forEach((value, index) => store.sql("INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,backend_id,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`m_seed_${index}_${randomUUID().slice(0, 8)}`, conversation.id, index + 1, 'user', JSON.stringify([{ type: 'text', text: '嗯' }]), '嗯', 'done', 'pi', '', value));
  }
  // 她画过的画（drawings）：直接写进测试目录的应用库和上传文件（只有验收这样做），不经过模型。drawn 是 seedDrawings 返回的那几张。
  const drawn = Array.isArray(drawings) && drawings.length ? await seedDrawings(app, drawings) : [];
  // 自动登录的管理员会话（直接对服务登录一次）；它存在测试目录的 data/auth.sqlite 里，服务重启以后照样有效。
  const session = signedIn ? await browserSession(app) : null;
  function stats() {
    const db = app.application.store.db;
    const conversations = db.prepare('SELECT id, backend_id AS backendId, status FROM conversations ORDER BY created_at,id').all();
    const messages = db.prepare('SELECT id,conversation_id AS conversationId,run_id AS runId,role,status,LENGTH(text) AS contentLength FROM messages ORDER BY conversation_id,seq').all();
    const runs = db.prepare('SELECT id,conversation_id AS conversationId,status FROM runs ORDER BY started_at,id').all();
    return { testOnly: true, drawing: painter ? painter.requests.map(({ prompt, size, model }) => ({ prompt, size, model })) : [], api: { ...counters.api }, upstreamCount: counters.upstream.length, upstream: counters.upstream.map(record => ({ ...record })), memoryCount: counters.memory.length, memory: counters.memory.map(({ prompt, system, said, tools, ...record }) => ({ ...record, promptChars: String(prompt || '').length })), greetingCount: counters.greeting.length, greeting: counters.greeting.map(({ prompt, system, tools, ...record }) => ({ ...record, systemChars: String(system || '').length })), diaryCount: counters.diary.length, diary: counters.diary.map(({ prompt, system, tools, ...record }) => ({ ...record, promptChars: String(prompt || '').length })), goodnightCount: counters.goodnight.length, goodnight: counters.goodnight.map(({ prompt, system, tools, ...record }) => ({ ...record, systemChars: String(system || '').length })), reminderCount: counters.reminder.length, reminder: counters.reminder.map(({ prompt, system, tools, reasoning, ...record }) => ({ ...record, systemChars: String(system || '').length })), onboardingCount: counters.onboarding.length, onboarding: counters.onboarding.map(({ system, tools, reasoning, ...record }) => ({ ...record, systemChars: String(system || '').length })), recentCount: counters.recent.length, weekCount: counters.week.length, week: counters.week.map(({ prompt, system, tools, reasoning, ...record }) => ({ ...record, facts: [...(record.facts || [])], diary: [...(record.diary || [])], recent: [...(record.recent || [])] })), lifeCount: counters.life.length, life: counters.life.map(({ prompt, system, tools, reasoning, ...record }) => ({ ...record, recent: (record.recent || []).map(day => ({ ...day })) })), weather: counters.weather.map(item => ({ path: item.path, query: { ...item.query } })), speechCount: counters.speech.length, speech: counters.speech.map(record => ({ ...record })), listenCount: counters.listen.length, listen: counters.listen.map(record => ({ ...record })), restarts: counters.restarts, conversations, messages, runs, totals: { conversations: conversations.length, messages: messages.length, runs: runs.length } };
  }
  const proxy = http.createServer((request, response) => {
    void (async () => {
      const host = `127.0.0.1:${proxy.address().port}`;
      if (![host, `localhost:${proxy.address().port}`].includes(request.headers.host)) return json(response, 403, { error: 'FIXTURE_LOCAL_ONLY' });
      const route = new URL(request.url, `http://${host}`).pathname;
      if (route.startsWith('/__test/')) {
        if (request.method === 'GET' && route === '/__test/stats') return json(response, restarting ? 503 : 200, restarting ? { restarting: true } : stats());
        if (request.method !== 'POST' || request.headers['x-ui-acceptance-fixture'] !== token) return json(response, 403, { error: 'FIXTURE_TOKEN_REQUIRED' });
        const input = await readJson(request);
        if (route === '/__test/control') {
          if (typeof input.ignoreAuthFailure === 'boolean') control.ignoreAuthFailure = input.ignoreAuthFailure;
          if (Number.isInteger(input.failNext) && input.failNext >= 0 && input.failNext <= 20) control.failNext = input.failNext;
          if (Number.isInteger(input.delayMs) && input.delayMs >= 20 && input.delayMs <= 1000) control.delayMs = input.delayMs;
          if (['ok', 'fail', 'hang'].includes(input.greetingMode)) control.greetingMode = input.greetingMode;
          if (Number.isInteger(input.greetingDelayMs) && input.greetingDelayMs >= 0 && input.greetingDelayMs <= 20000) control.greetingDelayMs = input.greetingDelayMs;
          if (['ok', 'fail', 'hang'].includes(input.diaryMode)) control.diaryMode = input.diaryMode;
          if (Number.isInteger(input.diaryDelayMs) && input.diaryDelayMs >= 0 && input.diaryDelayMs <= 20000) control.diaryDelayMs = input.diaryDelayMs;
          if (typeof input.diaryText === 'string' && input.diaryText.length <= 200) control.diaryText = input.diaryText;
          if (['ok', 'fail', 'hang'].includes(input.goodnightMode)) control.goodnightMode = input.goodnightMode;
          if (Number.isInteger(input.goodnightDelayMs) && input.goodnightDelayMs >= 0 && input.goodnightDelayMs <= 20000) control.goodnightDelayMs = input.goodnightDelayMs;
          if (['ok', 'fail', 'hang'].includes(input.reminderMode)) control.reminderMode = input.reminderMode;
          if (Number.isInteger(input.reminderDelayMs) && input.reminderDelayMs >= 0 && input.reminderDelayMs <= 20000) control.reminderDelayMs = input.reminderDelayMs;
          if (['ok', 'fail', 'hang'].includes(input.onboardingMode)) control.onboardingMode = input.onboardingMode;
          if (Number.isInteger(input.onboardingDelayMs) && input.onboardingDelayMs >= 0 && input.onboardingDelayMs <= 20000) control.onboardingDelayMs = input.onboardingDelayMs;
          if (['ok', 'fail', 'hang'].includes(input.lifeMode)) control.lifeMode = input.lifeMode;
          if (Number.isInteger(input.lifeDelayMs) && input.lifeDelayMs >= 0 && input.lifeDelayMs <= 20000) control.lifeDelayMs = input.lifeDelayMs;
          if (['ok', 'fail', 'hang'].includes(input.weekMode)) control.weekMode = input.weekMode;
          if (Number.isInteger(input.weekDelayMs) && input.weekDelayMs >= 0 && input.weekDelayMs <= 20000) control.weekDelayMs = input.weekDelayMs;
          if (input.random === null || typeof input.random === 'number' && input.random >= 0 && input.random < 1) { control.random = input.random; applyRandom(); }
          if (['rain', 'clear', 'cloudy', 'fog', 'drizzle', 'storm', 'snow', 'fail'].includes(input.weather)) control.weather = input.weather;
          if (input.today === null || typeof input.today === 'string' && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(input.today)) setToday(input.today);
          if (Number.isInteger(input.authAdvanceMinutes) && input.authAdvanceMinutes >= 0 && input.authAdvanceMinutes <= 400 * 1440) control.authAdvanceMinutes = input.authAdvanceMinutes;
          if (Number.isInteger(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 20000) control.waitMs = input.waitMs;
          if (Number.isInteger(input.speechDelayMs) && input.speechDelayMs >= 0 && input.speechDelayMs <= 20000) control.speechDelayMs = input.speechDelayMs;
          if (Number.isInteger(input.speechFail) && (input.speechFail === 0 || input.speechFail >= 400 && input.speechFail <= 599)) control.speechFail = input.speechFail;
          if (typeof input.listenText === 'string' && input.listenText.length <= 200) control.listenText = input.listenText;
          if (Number.isInteger(input.listenDelayMs) && input.listenDelayMs >= 0 && input.listenDelayMs <= 20000) control.listenDelayMs = input.listenDelayMs;
          if (Number.isInteger(input.listenFail) && (input.listenFail === 0 || input.listenFail >= 400 && input.listenFail <= 599)) control.listenFail = input.listenFail;
          if (typeof input.speechQuiet === 'boolean') control.speechQuiet = input.speechQuiet;
          if (Array.isArray(input.replies) && input.replies.length <= 50 && input.replies.every(item => typeof item === 'string' && item.length > 0 && item.length <= 4000)) control.replies = [...input.replies];
          if (painter && ['ok', 'fail', 'moderation'].includes(input.drawingMode)) painter.control.mode = input.drawingMode;
          if (painter && Number.isInteger(input.drawingDelayMs) && input.drawingDelayMs >= 0 && input.drawingDelayMs <= 20000) painter.control.delayMs = input.drawingDelayMs;
          return json(response, 200, { ...control, now: now().toString() });
        }
        if (route === '/__test/restart') {
          if (restarting) return json(response, 409, { restarting: true });
          restarting = true;
          try { await stopApp(); await startApp(); counters.restarts++; return json(response, 200, { restarted: true, restarts: counters.restarts }); }
          finally { restarting = false; }
        }
        if (route === '/__test/close') { json(response, 200, { closing: true }); setTimeout(() => { void close(); }, 20); return; }
        return json(response, 404, { error: 'FIXTURE_ROUTE' });
      }
      if (restarting) return json(response, 503, { error: '本地测试服务正在重启。' });
      const key = `${request.method} ${route}`; counters.api[key] = (counters.api[key] || 0) + 1;
      const upstreamHost = `127.0.0.1:${app.address().port}`;
      const headers = { ...request.headers, host: upstreamHost };
      if (headers.origin === `http://${host}` || headers.origin === `http://localhost:${proxy.address().port}`) headers.origin = `http://${upstreamHost}`;
      const forwarded = http.request({ hostname: '127.0.0.1', port: app.address().port, path: request.url, method: request.method, headers }, incoming => {
        response.writeHead(incoming.statusCode, incoming.headers); incoming.pipe(response);
      });
      forwarded.on('error', () => { if (!response.headersSent) json(response, 502, { error: 'FIXTURE_PROXY_UNAVAILABLE' }); else response.end(); });
      request.on('aborted', () => forwarded.destroy());
      response.on('close', () => { if (!response.writableEnded) forwarded.destroy(); });
      request.pipe(forwarded);
    })().catch(() => { if (!response.headersSent) json(response, 500, { error: 'FIXTURE_FAILURE' }); else response.end(); });
  });
  await listen(proxy, port);
  const url = `http://127.0.0.1:${proxy.address().port}`;
  async function close() {
    if (closed) return;
    closed = true;
    await closeHttp(proxy); await stopApp(); await closeHttp(provider); await closeHttp(weatherService); await painter?.close();
  }
  const manifest = { testOnly: true, url, token, dir, indexPath, pid: process.pid };
  await writeFile(path.join(dir, 'fixture.json'), JSON.stringify(manifest, null, 2));
  const memoryPrompts = () => counters.memory.map(record => ({ said: record.said, prompt: record.prompt, system: record.system }));
  const greetingPrompts = () => counters.greeting.map(record => ({ persona: record.persona, special: record.special, prompt: record.prompt, system: record.system }));
  const diaryPrompts = () => counters.diary.map(record => ({ persona: record.persona, date: record.date, prompt: record.prompt, system: record.system }));
  const goodnightPrompts = () => counters.goodnight.map(record => ({ kind: record.kind, persona: record.persona, prompt: record.prompt, system: record.system, maxOutputTokens: record.maxOutputTokens, reasoning: record.reasoning }));
  const signIn = (cdp, options) => { if (!session) throw new Error('FIXTURE_NOT_SIGNED_IN'); return putSessionCookie(cdp, url, session, options); };
  const headers = session ? { cookie: session.cookie, 'x-nezuko-token': session.token } : {};
  const reminderPrompts = () => counters.reminder.map(record => ({ persona: record.persona, late: record.late, prompt: record.prompt, system: record.system }));
  const reminders = () => app.application.reminders.list();
  const weekPrompts = () => counters.week.map(record => ({ facts: record.facts, diary: record.diary, recent: record.recent, prompt: record.prompt, system: record.system }));
  const lifePrompts = () => counters.life.map(record => ({ persona: record.persona, season: record.season, weather: record.weather, recent: record.recent, prompt: record.prompt, system: record.system }));
  const speechTexts = () => counters.speech.map(record => record.input);
  return { ...manifest, drawn, stats, memoryPrompts, greetingPrompts, diaryPrompts, goodnightPrompts, reminderPrompts, lifePrompts, weekPrompts, speechTexts, reminders, close, session, headers, signIn, authStore: () => app.auth, memoryStore: () => app.application.memory };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portIndex = process.argv.indexOf('--port');
  const port = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('FIXTURE_INVALID_PORT');
  const fixture = await createUiAcceptanceFixture({ port });
  console.log(JSON.stringify({ fixture: 'ui-acceptance', ...fixture, stats: undefined, close: undefined }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void fixture.close(); });
}
