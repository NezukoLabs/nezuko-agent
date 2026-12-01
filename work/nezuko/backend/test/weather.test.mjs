import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig, publicConfig } from '../config.mjs';
import { validateChanges, settingsView } from '../settings.mjs';
import { localDateOf } from '../diary.mjs';
import { WEATHER_CODES, WEATHER_LIMITS, WEATHER_URLS, SCENE_WEATHER, weatherWord, sceneWeather, createWeather, placeOf, readForecast, readPlaces, rankPlaces, searchNames, weatherLine, weatherText, weatherAdvice, weatherGreetingRule, publicWeather, cityFromMemories } from '../weather.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 天气：天气代码的中文说法、只把经纬度发给天气服务、缓存 45 分钟、8 秒超时、失败不报错也不反复重试、没设城市不发请求；
// 设置里所在城市和经纬度一起保存；聊天的系统提示、开场问候和页面里的天气。天气服务一律是假的 fetch，不连 Open-Meteo；
// 服务全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MINUTE = 60000;
const at = (date, time = '08:00') => new Date(`${date}T${time}:00`);
const SHANGHAI = { city: '上海', latitude: 31.2304, longitude: 121.4737 };
// Open-Meteo 的回答（past_days=1、forecast_days=2）：daily 里是昨天、今天、明天。days 每项是 [天气代码, 最高, 最低, 降水概率]。
// 日出日落按上海当地的时间写（utc_offset_seconds 是东八区）。
function forecast({ date = '2026-10-02', time = '08:00', temperature = 17.6, code = 61, days = [[1, 27.2, 18.1, 5], [63, 19.4, 15.2, 85], [3, 22.1, 14.9, 20]] } = {}) {
  const dates = [-1, 0, 1].map(offset => { const day = at(date, '12:00'); day.setDate(day.getDate() + offset); return localDateOf(day); });
  return { latitude: 31.23, longitude: 121.47, timezone: 'Asia/Shanghai', utc_offset_seconds: 28800, current: { time: `${date}T${time}`, interval: 900, temperature_2m: temperature, weather_code: code }, daily: { time: dates, weather_code: days.map(day => day[0]), temperature_2m_max: days.map(day => day[1]), temperature_2m_min: days.map(day => day[2]), precipitation_probability_max: days.map(day => day[3]), sunrise: dates.map(day => `${day}T05:52`), sunset: dates.map(day => `${day}T17:41`) } };
}
// 那一天上海的日出日落（绝对的毫秒数）。
const sunOf = date => ({ rise: new Date(`${date}T05:52:00+08:00`).getTime(), set: new Date(`${date}T17:41:00+08:00`).getTime() });
const CALM = [[1, 24, 16, 0], [1, 25, 16, 10], [2, 26, 17, 10]];
const GEOCODING = { results: [
  { name: '上海', latitude: 31.22222, longitude: 121.45806, country: '中国', admin1: '上海' },
  { name: '上海', latitude: 31.22222, longitude: 121.45806, country: '中国', admin1: '上海' },
  { name: '上海村', latitude: 24.123456, longitude: 117.987654, country: '中国', admin1: '福建省', admin2: '漳州市' },
  { name: '坏地方', latitude: 91, longitude: 0, country: '中国' },
] };
// 假的 fetch：记下每个地址和选项；answer(url) 回 {status, body}、'hang'（一直不回，直到超时中止）或 'reject'（连不上）。
function fakeFetch(answer) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url: new URL(String(url)), options });
    const reply = await answer(new URL(String(url)), options);
    if (reply === 'hang') return new Promise((resolve, reject) => options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    if (reply === 'reject') throw new TypeError('fetch failed');
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status || 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

test('weather codes become Chinese words from one table; an unknown code has none', () => {
  const codes = [0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99];
  assert.deepEqual(Object.keys(WEATHER_CODES).map(Number), codes, 'every WMO code Open-Meteo uses');
  for (const code of codes) assert.match(weatherWord(code), /^[一-龥]{1,9}$/, String(code));
  assert.deepEqual([0, 2, 3, 45, 61, 63, 65, 71, 80, 95].map(weatherWord), ['晴', '多云', '阴', '雾', '小雨', '中雨', '大雨', '小雪', '小阵雨', '雷阵雨']);
  for (const unknown of [4, 42, 100, -1, null, undefined]) assert.equal(weatherWord(unknown), '', String(unknown));
});

test('the page\'s scene sorts every weather code into clear, cloudy, fog, drizzle, rain, heavy rain or thunder, and snow; sunrise and sunset come with the forecast', () => {
  const expected = { clear: [0, 1], cloudy: [2, 3], fog: [45, 48], drizzle: [51, 53, 55, 56, 57], rain: [61, 63, 66, 80, 81], storm: [65, 67, 82, 95, 96, 99], snow: [71, 73, 75, 77, 85, 86] };
  assert.deepEqual(Object.keys(SCENE_WEATHER), Object.keys(expected)); assert.deepEqual(Object.values(SCENE_WEATHER), ['晴', '多云', '雾', '毛毛雨', '雨', '大雨或雷雨', '雪']);
  for (const [kind, codes] of Object.entries(expected)) for (const code of codes) assert.equal(sceneWeather(code), kind, String(code));
  assert.deepEqual(Object.values(expected).flat().sort((a, b) => a - b), Object.keys(WEATHER_CODES).map(Number), 'every code has a kind');
  for (const unknown of [4, 42, 100, -1, 61.5, '61', null, undefined]) assert.equal(sceneWeather(unknown), '', String(unknown));
  // 页面拿到的类别：现在的天气代码优先，没有就用今天的。
  assert.equal(publicWeather({ city: '上海', report: readForecast(forecast({ code: 0 })) }).scene, 'clear');
  const noCurrent = forecast(); delete noCurrent.current.weather_code;
  assert.equal(publicWeather({ city: '上海', report: readForecast(noCurrent) }).scene, 'rain', 'today is 63, steady rain');
  // 日出日落：按那个地点自己的时差换成绝对的时刻；没写时差时按这台电脑的时区；缺了、读不懂、日落不在日出以后都是 null。
  assert.deepEqual(readForecast(forecast()).sun, sunOf('2026-10-02'));
  const london = forecast(); london.utc_offset_seconds = 3600; london.daily.sunrise = london.daily.time.map(day => `${day}T07:10`); london.daily.sunset = london.daily.time.map(day => `${day}T18:30`);
  assert.deepEqual(readForecast(london).sun, { rise: Date.UTC(2026, 9, 2, 6, 10), set: Date.UTC(2026, 9, 2, 17, 30) }, 'a city in another time zone');
  const local = forecast(); delete local.utc_offset_seconds;
  assert.deepEqual(readForecast(local).sun, { rise: at('2026-10-02', '05:52').getTime(), set: at('2026-10-02', '17:41').getTime() });
  for (const [label, change] of [['missing', data => { delete data.daily.sunrise; }], ['not a time', data => { data.daily.sunset[1] = '17:41'; }], ['sunset first', data => { data.daily.sunset[1] = '2026-10-02T05:00'; }]]) {
    const data = forecast(); change(data); const report = readForecast(data);
    assert.equal(report.sun, null, label); assert.equal(publicWeather({ city: '上海', report }).sun, null, label); assert.equal(report.today.max, 19.4, label + ': the rest is read as before');
  }
});

test('no city, a bad one or WEATHER=off: nothing is looked up', async () => {
  const directory = await mkdtemp(path.join(root, 'weather-config-')), file = path.join(directory, 'config.env');
  try {
    const read = async text => { await writeFile(file, text); return readConfig(file); };
    const plain = await read('API_KEY=mock-local-key\n');
    assert.equal(plain.weather, true, 'on by default'); assert.equal(plain.weatherCity, ''); assert.equal(plain.weatherLatitude, null);
    assert.equal(plain.goodnight, true, 'the good-night button too');
    assert.equal(placeOf(plain), null);
    const set = await read('WEATHER_CITY=上海\nWEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n');
    assert.deepEqual(placeOf(set), SHANGHAI);
    assert.equal(placeOf(await read('WEATHER=off\nWEATHER_CITY=上海\nWEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n')), null);
    assert.equal(placeOf(await read('WEATHER_CITY=上海\nWEATHER_LATITUDE=91\nWEATHER_LONGITUDE=121.4737\n')), null);
    assert.equal(placeOf(await read('WEATHER_CITY=上海\nWEATHER_LATITUDE=\nWEATHER_LONGITUDE=121.4737\n')), null);
    assert.equal(placeOf(await read('WEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n')), null, 'coordinates without a name');
  } finally { await rm(directory, { recursive: true, force: true }); }
  const { fetch, calls } = fakeFetch(() => ({ body: forecast() })), weather = createWeather({ fetch });
  assert.equal(await weather.current(null), null);
  assert.equal(calls.length, 0);
});

test('only the coordinates go to the weather service, and the answer is kept for 45 minutes and no longer than the local day', async () => {
  let clock = at('2026-10-02', '08:00').getTime();
  const { fetch, calls } = fakeFetch(url => ({ body: forecast({ date: localDateOf(clock), code: Number(url.searchParams.get('latitude')) > 30 ? 61 : 0 }) }));
  const weather = createWeather({ fetch, now: () => clock });
  const report = await weather.current(SHANGHAI);
  assert.deepEqual(report.current, { temperature: 17.6, code: 61 }); assert.deepEqual(report.today, { code: 63, max: 19.4, min: 15.2, rain: 85 });
  assert.deepEqual(report.yesterday, { code: 1, max: 27.2, min: 18.1, rain: 5 }); assert.deepEqual(report.tomorrow, { code: 3, max: 22.1, min: 14.9, rain: 20 });
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url.origin + url.pathname, WEATHER_URLS.forecast); assert.equal(WEATHER_URLS.forecast, 'https://api.open-meteo.com/v1/forecast');
  assert.deepEqual([...url.searchParams.keys()], ['latitude', 'longitude', 'current', 'daily', 'timezone', 'past_days', 'forecast_days'], 'the place and fixed parameters, nothing else');
  assert.equal(url.searchParams.get('latitude'), '31.2304'); assert.equal(url.searchParams.get('longitude'), '121.4737');
  // 日出日落（给页面的背景分白天和晚上）在同一个请求里要，不多发请求。
  assert.equal(url.searchParams.get('current'), 'temperature_2m,weather_code'); assert.equal(url.searchParams.get('daily'), 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset');
  assert.deepEqual(report.sun, sunOf('2026-10-02'), 'today\'s sunrise and sunset, by the place\'s own clock');
  assert.deepEqual(Object.keys(options.headers), ['accept'], 'no other headers'); assert.equal(options.redirect, 'error'); assert.equal(options.method, undefined); assert.equal(options.body, undefined);
  assert(options.signal instanceof AbortSignal);
  // 45 分钟内用留着的；过了就再要一次。
  clock += 44 * MINUTE; assert.deepEqual(await weather.current(SHANGHAI), report); assert.equal(calls.length, 1);
  clock += 2 * MINUTE; await weather.current(SHANGHAI); assert.equal(calls.length, 2);
  // 过了本机的午夜：哪怕没到 45 分钟，也再要一次（“今天”换了）。
  clock = at('2026-10-02', '23:50').getTime(); await weather.current(SHANGHAI); assert.equal(calls.length, 3);
  clock += 20 * MINUTE; assert.equal(localDateOf(clock), '2026-10-03');
  assert.equal((await weather.current(SHANGHAI)).today.code, 63); assert.equal(calls.length, 4);
  // 别的地点另算；同时问同一个地点只发一次。
  const other = { city: '厦门', latitude: 24.4798, longitude: 118.0894 };
  const [a, b] = await Promise.all([weather.current(other), weather.current(other)]);
  assert.deepEqual(a, b); assert.equal(a.current.code, 0); assert.equal(calls.length, 5);
  // 换了城市或开关以后，留着的都不用。
  weather.forget(); await weather.current(SHANGHAI); assert.equal(calls.length, 6);
});

test('a slow weather service is given up, a failure is never thrown, and it is not asked again for ten minutes', async () => {
  assert.equal(WEATHER_LIMITS.timeoutMs, 8000); assert.equal(WEATHER_LIMITS.retryMs, 10 * MINUTE);
  assert(WEATHER_LIMITS.cacheMs >= 30 * MINUTE && WEATHER_LIMITS.cacheMs <= 60 * MINUTE, 'kept 30 to 60 minutes');
  let clock = at('2026-10-02').getTime(), mode = 'hang';
  const { fetch, calls } = fakeFetch(() => mode === 'ok' ? { body: forecast() } : mode);
  const weather = createWeather({ fetch, now: () => clock, timeoutMs: 120 });
  // 聊天等不起：最多等 waitMs，这一次就没有天气；请求还在后台等到超时。
  const started = Date.now();
  assert.equal(await weather.current(SHANGHAI, { waitMs: 30 }), null); assert(Date.now() - started < 1000);
  for (let n = 0; n < 80 && !calls[0].options.signal.aborted; n++) await delay(10);
  assert.equal(calls[0].options.signal.aborted, true, 'the request was aborted at its timeout');
  await delay(20);
  // 失败过：10 分钟内不再问。
  mode = 'ok';
  assert.equal(await weather.current(SHANGHAI), null); clock += 9 * MINUTE; assert.equal(await weather.current(SHANGHAI), null);
  assert.equal(calls.length, 1);
  clock += 2 * MINUTE; assert.equal((await weather.current(SHANGHAI)).today.max, 19.4); assert.equal(calls.length, 2);
  // 各种失败都只是“这一次没有天气”。
  for (const [label, answer] of [['refused', 'reject'], ['server error', { status: 500, body: { error: true } }], ['not JSON', { body: '<html>' }], ['no current temperature', { body: { ...forecast(), current: { time: '2026-10-02T08:00' } } }], ['no daily', { body: { current: forecast().current } }], ['today missing', { body: { ...forecast(), current: { ...forecast().current, time: '2026-12-25T08:00' } } }]]) {
    const failing = createWeather({ fetch: fakeFetch(() => answer).fetch, now: () => clock });
    assert.equal(await failing.current(SHANGHAI), null, label);
  }
  const throwing = createWeather({ fetch: () => { throw new Error('boom'); }, now: () => clock });
  assert.equal(await throwing.current(SHANGHAI), null, 'a fetch that throws at once');
});

test('the answers are read carefully: forecasts, and places from the place search', () => {
  const report = readForecast(forecast({ temperature: -3.4, code: 71 }), 42);
  assert.equal(report.fetchedAt, 42); assert.deepEqual(report.current, { temperature: -3.4, code: 71 });
  const noRain = forecast(); noRain.daily.precipitation_probability_max = [null, null, null];
  assert.equal(readForecast(noRain).today.rain, null, 'a missing chance of rain is null, not 0');
  const lastDay = forecast(); lastDay.daily.time = lastDay.daily.time.slice(0, 2); lastDay.daily.weather_code = lastDay.daily.weather_code.slice(0, 2);
  assert.equal(readForecast(lastDay).tomorrow, null);
  assert.equal(readForecast(null), null); assert.equal(readForecast({}), null);
  assert.deepEqual(readPlaces(GEOCODING), [
    { name: '上海', region: '中国', latitude: 31.2222, longitude: 121.4581 },
    { name: '上海村', region: '福建省 · 漳州市 · 中国', latitude: 24.1235, longitude: 117.9877 },
  ], 'the same place once, coordinates to four decimals, an impossible place left out');
  assert.equal(readPlaces({ results: Array.from({ length: 9 }, (_, n) => ({ name: '城' + n, latitude: n, longitude: n })) }).length, WEATHER_LIMITS.candidates);
  assert.deepEqual(readPlaces({}), []); assert.deepEqual(readPlaces({ results: [{ name: 'x'.repeat(41), latitude: 1, longitude: 1 }] }), []);
});

test('searching sends the name you typed (and, for a bare Chinese name, the same with 市) to the place search, and says clearly what went wrong', async () => {
  let mode = 'ok';
  const { fetch, calls } = fakeFetch(() => mode === 'ok' ? { body: GEOCODING } : mode), weather = createWeather({ fetch });
  assert.equal((await weather.search('  上海 ')).length, 2, 'the same place from both answers once');
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://geocoding-api.open-meteo.com/v1/search');
  assert.deepEqual(calls.map(call => Object.fromEntries(call.url.searchParams)).sort((a, b) => a.name.localeCompare(b.name)), [{ name: '上海', language: 'zh', count: '10' }, { name: '上海市', language: 'zh', count: '10' }]);
  for (const [name, pattern] of [['', /先输入城市的名字/], ['   ', /先输入城市的名字/], ['城'.repeat(41), /最多 40 个字/]]) await assert.rejects(weather.search(name), error => error.status === 400 && pattern.test(error.message));
  assert.equal(calls.length, 2, 'refused names never left the service');
  mode = 'reject';
  await assert.rejects(weather.search('上海'), error => error.status === 502 && /连不上地名搜索/.test(error.message));
  // 一种写法没要到不要紧：另一种的结果照样给。
  const half = fakeFetch(url => url.searchParams.get('name').endsWith('市') ? 'reject' : { body: GEOCODING });
  assert.equal((await createWeather({ fetch: half.fetch }).search('上海')).length, 2);
  // 只有带“市”的中文名的城市（东莞市），只写“东莞”也找得到，而且排在同名的村子前面。
  const dongguan = fakeFetch(url => ({ body: { results: url.searchParams.get('name') === '东莞市'
    ? [{ id: 1812545, name: '东莞市', feature_code: 'PPLA2', population: 9644871, latitude: 23.01797, longitude: 113.74866, country: '中国', admin1: '广东', admin2: '东莞市' }]
    : [{ id: 1915095, name: '东莞', feature_code: 'PPL', latitude: 20.30008, longitude: 109.99004, country: '中国', admin1: '广东', admin2: '湛江市' }, { id: 8395737, name: '东莞', feature_code: 'PPL', latitude: 31.10658, longitude: 118.50228, country: '中国', admin1: '安徽', admin2: '芜湖市' }] } }));
  assert.deepEqual((await createWeather({ fetch: dongguan.fetch }).search('东莞')).map(place => `${place.name}（${place.region}）`), ['东莞市（广东 · 中国）', '东莞（广东 · 湛江市 · 中国）', '东莞（安徽 · 芜湖市 · 中国）']);
  // 已经写了“市”“县”这些字，或者写的是拼音：只搜这一种写法。
  for (const [typed, sent] of [['东莞市', ['东莞市']], ['长兴县', ['长兴县']], ['浦东新区', ['浦东新区']], ['Dongguan', ['Dongguan']], ['杭州', ['杭州', '杭州市']], ['温州', ['温州', '温州市']]]) assert.deepEqual(searchNames(typed), sent, typed);
});

test('cities come before villages: the capital, provincial capitals, prefecture and county towns, then by population', () => {
  const item = (name, feature_code, population) => ({ name, feature_code, population });
  assert.deepEqual(rankPlaces([item('村子', 'PPL'), item('县城', 'PPLA3', 500000), item('大村', 'PPL', 9000), item('地级市', 'PPLA2', 2000000), item('另一个地级市', 'PPLA2', 9000000), item('首都', 'PPLC', 20000000), item('省会', 'PPLA', 1000000), item('机场', 'AIRP')]).map(place => place.name), ['首都', '省会', '另一个地级市', '地级市', '县城', '大村', '村子', '机场']);
  assert.deepEqual(rankPlaces([item('甲', 'PPL'), item('乙', 'PPL'), item('丙', 'PPL')]).map(place => place.name), ['甲', '乙', '丙'], 'the same rank keeps the order of the answer');
  assert.deepEqual(rankPlaces(null), []);
});

test('what the model and the page are told: today, tomorrow after 8 pm, and only what is worth saying in a greeting', () => {
  const report = readForecast(forecast());
  assert.equal(weatherLine({ city: '上海', report, now: at('2026-10-02', '08:00') }), '用户所在的城市是上海。那里现在 18℃，小雨；今天最高 19℃、最低 15℃，降水概率 85%。用户问起天气时照这些答；没问时不必提起。');
  assert.equal(weatherLine({ city: '上海', report, now: at('2026-10-02', '20:00') }), '用户所在的城市是上海。那里现在 18℃，小雨；今天最高 19℃、最低 15℃，降水概率 85%。明天阴，15℃ 到 22℃，降水概率 20%。用户问起天气时照这些答；没问时不必提起。');
  assert.equal(weatherLine({ city: '上海', report: null }), ''); assert.equal(weatherLine({ city: '', report }), '');
  assert.equal(weatherText({ city: '上海', report }), '上海 · 小雨 18℃ · 15–19℃ · 降水 85%');
  assert.deepEqual(publicWeather({ city: '上海', report }), { text: '上海 · 小雨 18℃ · 15–19℃ · 降水 85%', current: { temperature: 18, word: '小雨' }, today: { word: '中雨', max: 19, min: 15, rain: 85 }, tomorrow: { word: '阴', max: 22, min: 15, rain: 20 }, fetchedAt: report.fetchedAt, scene: 'rain', sun: sunOf('2026-10-02') });
  assert.equal(publicWeather({ city: '上海', report: null }), null);
  // 值得提醒的：雨、降温、冰冻、高温；白天看今天，晚上看明天。
  const advice = (days, time = '08:00') => weatherAdvice({ report: readForecast(forecast({ days })), now: at('2026-10-02', time) });
  assert.equal(advice([[1, 27.2, 18.1, 5], [63, 19.4, 15.2, 85], [3, 22.1, 14.9, 20]]), '今天有中雨，降水概率 85%，出门要带伞；今天比昨天冷了不少（最高 19℃，昨天 27℃），要多穿一点');
  assert.equal(advice(CALM), '', 'an ordinary day');
  assert.equal(advice([[1, 24, 16, 0], [61, 24, 17, 20], [1, 24, 16, 0]]), '', 'a little rain that will probably not come');
  assert.equal(advice([[1, 24, 16, 0], [3, 24, 17, 70], [1, 24, 16, 0]]), '今天可能下雨，降水概率 70%，出门要带伞');
  assert.equal(advice([[1, 3, -4, 0], [71, 2, -6, 60], [1, 3, -4, 0]]), '今天有小雪，路上滑，出门要穿暖和；今天很冷（最低 -6℃），要穿暖和');
  assert.equal(advice([[1, 36, 27, 0], [1, 37, 28, 0], [1, 36, 27, 0]]), '今天很热（最高 37℃），要多喝水、别晒着');
  assert.equal(advice([[1, 9, 2, 0], [1, 9, 1, 0], [1, 9, 2, 0]]), '', 'a cold day, but not freezing and not colder than yesterday: not every day');
  assert.equal(advice([[1, 24, 16, 0], [1, 25, 16, 10], [61, 17, 13, 90]], '21:00'), '明天有小雨，降水概率 90%，出门要带伞；明天要降温（最高 17℃，今天 25℃），要多穿一点');
  assert.equal(advice([[1, 24, 16, 0], [65, 25, 16, 90], [1, 26, 17, 0]], '21:00'), '', 'in the evening today\'s rain is over');
  assert.match(weatherGreetingRule('今天有中雨，出门要带伞'), /^今天的天气有一件值得提醒的事：今天有中雨，出门要带伞。打招呼时顺口带上这一句提醒，像家里人随口说的那样，不要说成天气预报，也不要念数字。$/);
  assert.equal(weatherGreetingRule(''), '上面有今天的天气，但这次打招呼不要提天气。');
});

test('a city written in the memory is only found for a suggestion, from what you said about yourself', () => {
  const item = (content, updatedAt = 1, category = 'identity') => ({ category, content, updatedAt });
  assert.equal(cityFromMemories([item('住在杭州，在西湖区上班')]), '杭州');
  assert.equal(cityFromMemories([item('在深圳工作，是程序员')]), '深圳');
  assert.equal(cityFromMemories([item('所在城市是成都')]), '成都');
  assert.equal(cityFromMemories([item('家住广东省广州市天河区')]), '广州');
  assert.equal(cityFromMemories([item('住在上海', 1), item('现在住在北京', 5)]), '北京', 'the newest first');
  assert.equal(cityFromMemories([item('住在学校宿舍')]), '');
  assert.equal(cityFromMemories([item('喜欢去上海玩', 1, 'preference')]), '', 'only what you said about yourself');
  assert.equal(cityFromMemories([item('名字叫小葵')]), ''); assert.equal(cityFromMemories([]), ''); assert.equal(cityFromMemories(null), '');
});

test('the city is saved with its coordinates and cleared with them; the switches are settings', () => {
  const place = { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.22222, WEATHER_LONGITUDE: '121.45806' };
  assert.deepEqual(validateChanges(place, null), { WEATHER_CITY: '上海', WEATHER_LATITUDE: '31.2222', WEATHER_LONGITUDE: '121.4581' });
  assert.deepEqual(validateChanges({ WEATHER_CITY: '' }, null), { WEATHER_CITY: '', WEATHER_LATITUDE: '', WEATHER_LONGITUDE: '' });
  assert.deepEqual(validateChanges({ WEATHER_CITY: 'Saint-Étienne', WEATHER_LATITUDE: '45.4339', WEATHER_LONGITUDE: '4.39' }, null).WEATHER_CITY, 'Saint-Étienne');
  for (const [changes, pattern] of [
    [{ WEATHER_CITY: '上海' }, /要和它的经纬度一起保存/],
    [{ WEATHER_LATITUDE: '31.2' }, /要和它的经纬度一起保存/],
    [{ ...place, WEATHER_LATITUDE: '91' }, /所在城市的纬度不对/],
    [{ ...place, WEATHER_LONGITUDE: '1e2' }, /所在城市的经度不对/],
    [{ ...place, WEATHER_CITY: '上海#1' }, /所在城市的名字/],
    [{ ...place, WEATHER_CITY: '城'.repeat(41) }, /最多 40 个字/],
    [{ ...place, WEATHER_CITY: '上\n海' }, /不能包含换行/],
    [{ WEATHER: 'maybe' }, /天气只能是 on、off 之一/],
    [{ GOODNIGHT: 'sometimes' }, /晚安只能是 on、off 之一/],
    [{ SCENE: 'spring' }, /场景跟着天气和季节只能是 on、off 之一/],
  ]) assert.throws(() => validateChanges(changes, null), error => error.status === 400 && pattern.test(error.message), JSON.stringify(changes));
  assert.deepEqual(validateChanges({ WEATHER: false, GOODNIGHT: true, SCENE: false }, null), { WEATHER: 'off', GOODNIGHT: 'on', SCENE: 'off' }, 'booleans are accepted like MEMORY');
});

test('the page\'s scene follows SCENE (on unless written off); saving it keeps the weather that was looked up', async t => {
  const directory = await mkdtemp(path.join(root, 'weather-scene-')), file = path.join(directory, 'config.env');
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [text, scene] of [['', true], ['SCENE=on\n', true], ['SCENE=off\n', false], ['SCENE= OFF \n', false], ['SCENE=sometimes\n', true]]) {
    await writeFile(file, 'API_KEY=mock-local-key\n' + text); const config = await readConfig(file);
    assert.equal(config.scene, scene, JSON.stringify(text)); assert.equal(publicConfig(config).scene, scene);
    assert.equal(settingsView(config).settings.SCENE, scene ? 'on' : 'off');
  }
  const f = await fixture(t);
  assert.equal((await f.get('/api/weather')).body.weather.scene, 'rain'); const looked = f.forecasts();
  const saved = await f.post('/api/settings', { changes: { SCENE: 'off' } });
  assert.equal(saved.status, 200); assert.deepEqual(saved.body.saved, ['SCENE']); assert.equal(saved.body.status.scene, false); assert.equal(saved.body.settings.SCENE, 'off');
  assert.match(await readFile(f.configPath, 'utf8'), /^SCENE=off$/m);
  assert.equal((await f.get('/api/weather')).body.weather.scene, 'rain'); assert.equal(f.forecasts(), looked, 'the kept weather is used, nothing is looked up again');
  assert.equal((await f.get('/api/connection')).body.scene, false);
});

// 服务：一个可以拨的时钟（clock.value）、假的天气服务（weather.mode：ok、calm、fail）和本地模拟模型。
async function fixture(t, { extra = 'WEATHER_CITY=上海\nWEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n', time = at('2026-10-02', '08:00') } = {}) {
  const directory = await mkdtemp(path.join(root, 'weather-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>weather test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\n${extra}`);
  const clock = { value: time }, weather = { mode: 'ok' };
  const service = fakeFetch(url => {
    if (url.pathname.endsWith('/search')) return { body: GEOCODING };
    if (weather.mode === 'fail') return { status: 503, body: { error: true } };
    return { body: forecast({ date: localDateOf(clock.value), ...(weather.mode === 'calm' ? { code: 1, days: CALM } : {}) }) };
  });
  const f = { directory, mock, configPath, clock, weather, calls: service.calls };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => clock.value, weather: { fetch: service.fetch } });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.say = async message => {
    const id = randomUUID(); assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message })).status, 202);
    for (let n = 0; n < 600; n++) { const view = (await f.get('/api/sessions/' + id)).body; if (!view.busy && view.messages?.length === 2 && view.messages[1].status === 'done') return view; await delay(25); }
    throw new Error('the run did not settle');
  };
  f.system = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.greet = async () => { f.app.application.lastGreetingAt = 0; return (await f.post('/api/greeting', { sessionId: randomUUID() })).body; };
  f.forecasts = () => f.calls.filter(call => call.url.pathname.endsWith('/forecast')).length;
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}
const TODAY = '用户所在的城市是上海。那里现在 18℃，小雨；今天最高 19℃、最低 15℃，降水概率 85%。';

test('the system prompt carries today\'s weather under the time line, and tomorrow\'s after 8 pm', async t => {
  const f = await fixture(t);
  await f.say('今天天气怎么样？');
  const system = f.system(), lines = system.split('\n');
  const time = lines.findIndex(line => line.startsWith('当前本机时间：'));
  assert(time >= 0); assert.equal(lines[time + 1], TODAY + '用户问起天气时照这些答；没问时不必提起。', 'the line right under the time');
  assert.doesNotMatch(system, /降水概率 85%。明天/, 'no tomorrow in the morning');
  f.clock.value = at('2026-10-02', '08:40'); await f.say('那要带伞吗');
  assert(f.system().includes(TODAY)); assert.equal(f.forecasts(), 1, 'the same answer within 45 minutes');
  f.clock.value = at('2026-10-02', '20:30');
  await f.say('明天呢？');
  assert.match(f.system(), /降水概率 85%。明天阴，15℃ 到 22℃，降水概率 20%。用户问起天气时/);
  assert.equal(f.forecasts(), 2);
  // 天气服务出错：这一轮照常，只是没有那一行。
  f.clock.value = at('2026-10-02', '21:30'); f.weather.mode = 'fail';
  assert.equal((await f.say('还在吗')).messages[1].status, 'done');
  assert.doesNotMatch(f.system(), /用户所在的城市/);
  // 关掉天气：不再请求，也不带。
  f.weather.mode = 'ok'; f.clock.value = at('2026-10-02', '23:00');
  assert.equal((await f.post('/api/settings', { changes: { WEATHER: 'off' } })).status, 200);
  const before = f.calls.length; await f.say('晚上好');
  assert.doesNotMatch(f.system(), /用户所在的城市/); assert.equal(f.calls.length, before);
});

test('the greeting has the weather in its context, and mentions it only when it is worth it, once a day', async t => {
  const f = await fixture(t);
  assert.equal((await f.greet()).greeting.persona, 'human');
  let request = f.mock.greetingRequests.at(-1);
  assert(request.system.includes(TODAY), 'today\'s weather is in the context');
  assert.match(request.system, /今天的天气有一件值得提醒的事：今天有中雨，降水概率 85%，出门要带伞；今天比昨天冷了不少（最高 19℃，昨天 27℃），要多穿一点。打招呼时顺口带上这一句提醒/);
  // 同一天的下一次问候：天气还在上下文里，但不再提。
  f.clock.value = at('2026-10-02', '12:00'); await f.greet();
  request = f.mock.greetingRequests.at(-1);
  assert(request.system.includes(TODAY)); assert.match(request.system, /上面有今天的天气，但这次打招呼不要提天气。/); assert.doesNotMatch(request.system, /值得提醒的事/);
  // 第二天是平常的天气：也不提。
  f.clock.value = at('2026-10-03', '08:00'); f.weather.mode = 'calm'; await f.greet();
  request = f.mock.greetingRequests.at(-1);
  assert.match(request.system, /那里现在 \d+℃，晴间多云/); assert.match(request.system, /这次打招呼不要提天气/);
  // 问候没说成：提醒不算说过，下一次再说。
  f.clock.value = at('2026-10-04', '08:00'); f.weather.mode = 'ok'; f.mock.greeting.mode = 'fail';
  assert.equal((await f.greet()).greeting, null);
  f.mock.greeting.mode = 'ok'; await f.greet();
  assert.match(f.mock.greetingRequests.at(-1).system, /值得提醒的事：今天有中雨/);
});

test('the page gets the city, a short weather line and, before a city is set, the city written in the memory', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.get('/api/weather')).body, { enabled: true, city: '上海', latitude: 31.2304, longitude: 121.4737, weather: { text: '上海 · 小雨 18℃ · 15–19℃ · 降水 85%', current: { temperature: 18, word: '小雨' }, today: { word: '中雨', max: 19, min: 15, rain: 85 }, tomorrow: { word: '阴', max: 22, min: 15, rain: 20 }, fetchedAt: f.clock.value.getTime(), scene: 'rain', sun: sunOf('2026-10-02') }, failed: false, suggestion: '' });
  // 搜索城市，选一个保存：名字和经纬度一起写进 config.env，换了地点就重新查。
  const found = await f.post('/api/weather/places', { name: '上海' });
  assert.equal(found.status, 200); assert.deepEqual(found.body.places.map(place => place.name), ['上海', '上海村']);
  assert.equal((await f.post('/api/weather/places', { name: '' })).status, 400);
  const [place] = found.body.places;
  const saved = await f.post('/api/settings', { changes: { WEATHER_CITY: place.name, WEATHER_LATITUDE: place.latitude, WEATHER_LONGITUDE: place.longitude } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.deepEqual(saved.body.saved.sort(), ['WEATHER_CITY', 'WEATHER_LATITUDE', 'WEATHER_LONGITUDE']);
  assert.match(await readFile(f.configPath, 'utf8'), /^WEATHER_CITY=上海\nWEATHER_LATITUDE=31\.2222\nWEATHER_LONGITUDE=121\.4581$/m);
  assert.equal(saved.body.settings.WEATHER_LATITUDE, 31.2222);
  const view = (await f.get('/api/weather')).body;
  assert.equal(view.latitude, 31.2222); assert.equal(f.calls.at(-1).url.searchParams.get('latitude'), '31.2222');
  // 清掉城市：经纬度一起清掉，不再查天气；记忆里写着城市时提一句，但不会自己去查。
  assert.equal((await f.post('/api/settings', { changes: { WEATHER_CITY: '' } })).status, 200);
  assert.match(await readFile(f.configPath, 'utf8'), /^WEATHER_CITY=\nWEATHER_LATITUDE=\nWEATHER_LONGITUDE=$/m);
  assert.equal((await f.post('/api/memory/add', { content: '住在杭州，在西湖区上班', category: 'identity' })).status, 200);
  const calls = f.calls.length;
  assert.deepEqual((await f.get('/api/weather')).body, { enabled: true, city: '', latitude: null, longitude: null, weather: null, failed: false, suggestion: '杭州' });
  await f.say('你好'); assert.doesNotMatch(f.system(), /用户所在的城市/);
  assert.equal(f.calls.length, calls, 'nothing was looked up for the remembered city');
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'off' } })).status, 200);
  assert.equal((await f.get('/api/weather')).body.suggestion, '', 'no suggestion from a memory that is off');
});

test('a weather service that is down only leaves the page without its weather line', async t => {
  const f = await fixture(t); f.weather.mode = 'fail';
  const view = (await f.get('/api/weather')).body;
  assert.equal(view.weather, null); assert.equal(view.failed, true); assert.equal(view.city, '上海');
  await f.say('你好'); assert.equal(f.forecasts(), 1, 'not asked again right away');
  const off = await fixture(t, { extra: 'WEATHER=off\nWEATHER_CITY=上海\nWEATHER_LATITUDE=31.2304\nWEATHER_LONGITUDE=121.4737\n' });
  assert.deepEqual((await off.get('/api/weather')).body, { enabled: false, city: '上海', latitude: 31.2304, longitude: 121.4737, weather: null, failed: false, suggestion: '' });
  assert.equal(off.calls.length, 0);
});
