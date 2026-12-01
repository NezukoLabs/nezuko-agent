// 天气：按设置里“所在城市”的经纬度，向免费的 Open-Meteo 要现在和昨天、今天、明天的天气（还有今天的日出日落），给聊天的系统提示、开场问候、睡前的晚安和页面用。
// 查天气时只把经纬度发给 Open-Meteo；在设置里搜索城市时，把输入的城市名发给它的地名搜索。除此以外什么都不带：没有密钥、没有对话、没有记忆。
// 没设城市或 WEATHER 关着时不发任何请求。每个地点的结果留 45 分钟（过了本机的午夜也重新要）；要不到时这一次就没有天气，10 分钟内不再试，
// 聊天、问候都照常。结果只在内存里，重启服务后重新要。这里放请求、缓存、天气代码的中文说法，以及给模型、给页面的几种说法；
// 什么时候用由 application.mjs 决定。

// 正式运行固定用这两个地址。只有测试在进程里换成假的天气服务（createNezukoServer 的 weatherUrls）；config.env 和设置接口里都改不了。
export const WEATHER_URLS = Object.freeze({ forecast: 'https://api.open-meteo.com/v1/forecast', geocoding: 'https://geocoding-api.open-meteo.com/v1/search' });
// timeoutMs：一次请求最多等多久；cacheMs：结果留多久；retryMs：失败后多久不再试；waitMs：聊天和问候最多等天气多久（等不到这一次就不带）；
// candidates：搜索城市最多给几个候选；cityChars：城市名最多多少字。
export const WEATHER_LIMITS = Object.freeze({ timeoutMs: 8000, cacheMs: 45 * 60000, retryMs: 10 * 60000, waitMs: 2500, candidates: 5, cityChars: 40 });
const problem = (status, message) => Object.assign(new Error(message), { status });
const pad = value => String(value).padStart(2, '0');
const localDate = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };

// ---- 天气代码 ----
// Open-Meteo 用 WMO 天气代码（4677 表里的这些）。不认识的代码没有说法。
export const WEATHER_CODES = Object.freeze({
  0: '晴', 1: '晴间多云', 2: '多云', 3: '阴',
  45: '雾', 48: '冻雾',
  51: '毛毛雨', 53: '毛毛雨', 55: '较大的毛毛雨', 56: '冻毛毛雨', 57: '较大的冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '较强的冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '米雪',
  80: '小阵雨', 81: '阵雨', 82: '强阵雨', 85: '小阵雪', 86: '大阵雪',
  95: '雷阵雨', 96: '雷阵雨伴有小冰雹', 99: '雷阵雨伴有大冰雹',
});
export const weatherWord = code => WEATHER_CODES[code] || '';
// 会淋到的天气（毛毛雨、雨、阵雨、雷阵雨），和下雪的天气。
const isRain = code => code >= 51 && code <= 67 || code >= 80 && code <= 82 || code >= 95 && code <= 99;
const isSnow = code => code >= 71 && code <= 77 || code === 85 || code === 86;
// 页面背景（场景）用的天气类别：晴（0 晴、1 晴间多云）、多云（2 多云、3 阴）、雾、毛毛雨（含冻毛毛雨）、雨（小雨、中雨、小冻雨、阵雨）、
// 大雨或雷雨（大雨、较强的冻雨、强阵雨、雷阵雨）、雪（雪、米雪、阵雪）。不认识的代码没有类别，页面就只按季节画。
export const SCENE_WEATHER = Object.freeze({ clear: '晴', cloudy: '多云', fog: '雾', drizzle: '毛毛雨', rain: '雨', storm: '大雨或雷雨', snow: '雪' });
export function sceneWeather(code) {
  if (!Number.isInteger(code) || !WEATHER_CODES[code]) return '';
  if (code <= 1) return 'clear';
  if (code <= 3) return 'cloudy';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 57) return 'drizzle';
  if (code === 65 || code === 67 || code === 82 || code >= 95) return 'storm';
  if (isRain(code)) return 'rain';
  return isSnow(code) ? 'snow' : '';
}

// ---- 设置里的地点 ----
const coordinate = value => Math.round(value * 10000) / 10000;
// 有效配置里的所在城市：{city, latitude, longitude}。天气关着、没设城市或经纬度不对时是 null，这时不发任何请求。
export function placeOf(config) {
  if (!config || config.weather === false) return null;
  const city = String(config.weatherCity || '').trim(), latitude = config.weatherLatitude, longitude = config.weatherLongitude;
  if (!city || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { city, latitude, longitude };
}

// ---- 读 Open-Meteo 的回答 ----
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
// 日出、日落：Open-Meteo 按那个地点当地的时间写（“2026-10-09T06:02”，timezone=auto），回答里的 utc_offset_seconds 是当地和 UTC 差几秒；
// 换成绝对的毫秒数，页面按自己的钟比就行，城市和这台电脑不在一个时区也不会错。没有时差时按这台电脑的时区读。读不懂是 null。
function instantOf(text, offset) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(text ?? ''));
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const at = offset === null ? new Date(year, month - 1, day, hour, minute).getTime() : Date.UTC(year, month - 1, day, hour, minute) - offset * 1000;
  return Number.isFinite(at) ? at : null;
}
// 天气：{fetchedAt, current:{temperature, code}, today:{code, max, min, rain}, yesterday, tomorrow, sun:{rise, set}}，昨天、明天和日出日落没有时是 null。
// “今天”是回答里 current.time 的那一天（那个地点当地的日期）。缺了现在的温度，或者今天的最高、最低温，就当作没要到。
export function readForecast(data, fetchedAt = Date.now()) {
  const days = Array.isArray(data?.daily?.time) ? data.daily.time : [], at = days.indexOf(String(data?.current?.time || '').slice(0, 10));
  const day = index => {
    if (index < 0 || index >= days.length) return null;
    const max = number(data.daily.temperature_2m_max?.[index]), min = number(data.daily.temperature_2m_min?.[index]);
    return max === null || min === null ? null : { code: number(data.daily.weather_code?.[index]), max, min, rain: number(data.daily.precipitation_probability_max?.[index]) };
  };
  const current = { temperature: number(data?.current?.temperature_2m), code: number(data?.current?.weather_code) }, today = day(at);
  if (current.temperature === null || !today) return null;
  const offset = number(data?.utc_offset_seconds), rise = instantOf(data.daily.sunrise?.[at], offset), set = instantOf(data.daily.sunset?.[at], offset);
  return { fetchedAt, current, today, yesterday: day(at - 1), tomorrow: day(at + 1), sun: rise !== null && set !== null && set > rise ? { rise, set } : null };
}
// 城市排在村镇前面：首都、省会、地级市、县级、乡镇（GeoNames 的 PPLC、PPLA、PPLA2、PPLA3、PPLA4），其余在后；同一级人口多的在前，
// 再按原来的顺序。地名搜索自己的排序常把同名的小村子放在城市前面。
const PLACE_RANK = Object.freeze({ PPLC: 0, PPLA: 1, PPLA2: 2, PPLA3: 3, PPLA4: 4 });
export function rankPlaces(results) {
  const rank = item => PLACE_RANK[item?.feature_code] ?? 5, people = item => Number(item?.population) || 0;
  return (Array.isArray(results) ? results : []).map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || people(b.item) - people(a.item) || a.index - b.index).map(entry => entry.item);
}
// 只写了中文的城市名、后面没有“市”“县”“区”这些字时，也搜一下加上“市”的写法：地名库里不少城市只有“东莞市”“佛山市”“厦门市”这样的中文名，
// 只写“东莞”只会找到同名的村子。
export const searchNames = text => /\p{Script=Han}$/u.test(text) && !/[市县縣区區省镇鎮乡鄉村旗盟]$/u.test(text) ? [text, text + '市'] : [text];
// 地名搜索的候选：名字、所在的省市和国家（用来分辨重名的地方）、经纬度（保留四位小数，约 10 米）。
export function readPlaces(data) {
  const seen = new Set(), places = [];
  for (const item of Array.isArray(data?.results) ? data.results : []) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '', latitude = number(item?.latitude), longitude = number(item?.longitude);
    if (!name || Array.from(name).length > WEATHER_LIMITS.cityChars || latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) continue;
    const parts = [item.admin1, item.admin2, item.country].filter(part => typeof part === 'string' && part && part !== name);
    const place = { name, region: parts.filter((part, index) => parts.indexOf(part) === index).join(' · '), latitude: coordinate(latitude), longitude: coordinate(longitude) };
    const key = `${place.name}|${place.latitude}|${place.longitude}`;
    if (seen.has(key)) continue;
    seen.add(key); places.push(place);
    if (places.length >= WEATHER_LIMITS.candidates) break;
  }
  return places;
}

// ---- 请求和缓存 ----
// fetch、now、urls 和 timeoutMs 只有测试会换。current(place) 给这个地点的天气或 null，从不抛错；search(name) 给候选的地点，出错时抛出带说明的错误。
export function createWeather({ fetch = globalThis.fetch, now = () => Date.now(), urls = WEATHER_URLS, timeoutMs = WEATHER_LIMITS.timeoutMs } = {}) {
  const cache = new Map();
  async function getJson(url) {
    const response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error('weather service answered ' + response.status);
    return response.json();
  }
  return {
    // 这个地点现在的天气。留着的还新鲜就直接给；不然去要一次（同一个地点同时只要一次），最多等 waitMs：等不到这一次就没有，要到了留着下次用。
    // 刚失败过（retryMs 内）不再要。place 是 placeOf 给的，null 时不发请求。
    async current(place, { waitMs = WEATHER_LIMITS.waitMs } = {}) {
      if (!place) return null;
      const key = `${coordinate(place.latitude)},${coordinate(place.longitude)}`, at = now(), entry = cache.get(key);
      if (entry?.report && at - entry.at < WEATHER_LIMITS.cacheMs && entry.date === localDate(at)) return entry.report;
      if (entry?.failed && at - entry.at < WEATHER_LIMITS.retryMs) return null;
      let pending = entry?.pending;
      if (!pending) {
        // 昨天（past_days=1）用来看今天是不是比昨天冷了很多；日出日落（sunrise、sunset）给页面的背景分白天和晚上，同一个请求里顺便要，不多发请求。
        // 这几个参数都是固定的，地点之外不带别的。
        const url = `${urls.forecast}?latitude=${coordinate(place.latitude)}&longitude=${coordinate(place.longitude)}&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&timezone=auto&past_days=1&forecast_days=2`;
        pending = getJson(url).then(data => readForecast(data, now())).catch(() => null).then(report => {
          const done = now();
          cache.set(key, report ? { at: done, date: localDate(done), report } : { at: done, failed: true });
          return report;
        });
        cache.set(key, { pending });
      }
      if (!(waitMs > 0)) return null;
      let timer; const waited = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); timer.unref?.(); });
      try { return await Promise.race([pending, waited]); } finally { clearTimeout(timer); }
    },
    // 按名字搜索地点（设置里的“所在城市”）。名字是用户输入的，会发给地名搜索（中文名还有加上“市”的写法，见 searchNames）；
    // 每种写法要 10 个，合起来按 rankPlaces 排，留前 candidates 个。一种写法没要到不要紧，都没要到才算连不上。
    async search(name) {
      const text = String(name ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!text) throw problem(400, '先输入城市的名字。');
      if (Array.from(text).length > WEATHER_LIMITS.cityChars) throw problem(400, `城市的名字最多 ${WEATHER_LIMITS.cityChars} 个字。`);
      const answers = await Promise.allSettled(searchNames(text).map(query => getJson(`${urls.geocoding}?name=${encodeURIComponent(query)}&language=zh&count=10`)));
      if (!answers.some(answer => answer.status === 'fulfilled')) throw problem(502, '现在连不上地名搜索（Open-Meteo），请检查网络后再试。');
      return readPlaces({ results: rankPlaces(answers.flatMap(answer => answer.status === 'fulfilled' && Array.isArray(answer.value?.results) ? answer.value.results : [])) });
    },
    // 换了城市或关掉天气以后，留着的结果不再用。
    forget() { cache.clear(); },
  };
}

// ---- 给模型和页面的说法 ----
const degree = value => `${Math.round(value)}℃`;
const chance = day => day?.rain === null || day?.rain === undefined ? '' : `，降水概率 ${Math.round(day.rain)}%`;
// 每轮聊天的系统提示里，接在时间那一行下面的一行：所在城市，现在多少度、什么天气，今天的最高最低温和降水概率；晚上 20 点以后带上明天的。
export function weatherLine({ city, report, now = new Date() } = {}) {
  if (!city || !report) return '';
  const word = weatherWord(report.current.code) || weatherWord(report.today.code);
  const tomorrow = now.getHours() >= 20 && report.tomorrow ? `明天${weatherWord(report.tomorrow.code) || '的天气'}，${degree(report.tomorrow.min)} 到 ${degree(report.tomorrow.max)}${chance(report.tomorrow)}。` : '';
  return `用户所在的城市是${city}。那里现在 ${degree(report.current.temperature)}${word ? '，' + word : ''}；今天最高 ${degree(report.today.max)}、最低 ${degree(report.today.min)}${chance(report.today)}。${tomorrow}用户问起天气时照这些答；没问时不必提起。`;
}
// 页面上那一小行：“上海 · 多云 23℃ · 18–26℃ · 降水 20%”。
export function weatherText({ city, report } = {}) {
  if (!city || !report) return '';
  const word = weatherWord(report.current.code) || weatherWord(report.today.code);
  return [city, `${word ? word + ' ' : ''}${degree(report.current.temperature)}`, `${Math.round(report.today.min)}–${degree(report.today.max)}`, ...(report.today.rain === null ? [] : [`降水 ${Math.round(report.today.rain)}%`])].join(' · ');
}
// 给页面的（GET /api/weather）：那一小行字，以及现在、今天、明天的温度（取整）和中文说法。没有天气时是 null。
// 页面背景用的两项：scene 是天气类别（sceneWeather：按现在的天气代码，没有就用今天的；认不出是空的），sun 是今天的日出日落（绝对的毫秒数，没有是 null）。
export function publicWeather({ city, report } = {}) {
  if (!city || !report) return null;
  const day = value => value ? { word: weatherWord(value.code), max: Math.round(value.max), min: Math.round(value.min), rain: value.rain === null ? null : Math.round(value.rain) } : null;
  return { text: weatherText({ city, report }), current: { temperature: Math.round(report.current.temperature), word: weatherWord(report.current.code) || weatherWord(report.today.code) }, today: day(report.today), tomorrow: day(report.tomorrow), fetchedAt: report.fetchedAt, scene: sceneWeather(report.current.code) || sceneWeather(report.today.code), sun: report.sun ? { rise: report.sun.rise, set: report.sun.set } : null };
}
// 值得在问候里顺口提一句的天气，没有就是空的。白天看今天，晚上 20 点以后看明天：要下雨或下雪，比前一天冷了不少，冷到 0℃ 以下，很热。
// 雨：那一天的天气是雨、降水概率也有 40% 以上（没有概率时只看天气），或者降水概率到了 60%；雪：那一天的天气是雪；
// 降温：最高温比前一天低 6℃ 以上；冷：最低不高于 0℃；热：最高不低于 35℃。平常的冷热不算，免得她天天念叨。
export function weatherAdvice({ report, now = new Date() } = {}) {
  if (!report) return '';
  const evening = now.getHours() >= 20, day = evening ? report.tomorrow : report.today, before = evening ? report.today : report.yesterday, when = evening ? '明天' : '今天';
  if (!day) return '';
  const notes = [], likely = day.rain === null || day.rain >= 40;
  if (isSnow(day.code)) notes.push(`${when}有${weatherWord(day.code)}，路上滑，出门要穿暖和`);
  else if (isRain(day.code) && likely) notes.push(`${when}有${weatherWord(day.code)}${chance(day)}，出门要带伞`);
  else if (day.rain !== null && day.rain >= 60) notes.push(`${when}可能下雨${chance(day)}，出门要带伞`);
  if (before && day.max <= before.max - 6) notes.push(`${when}${evening ? '要降温' : '比昨天冷了不少'}（最高 ${degree(day.max)}，${evening ? '今天' : '昨天'} ${degree(before.max)}），要多穿一点`);
  else if (day.min <= 0) notes.push(`${when}很冷（最低 ${degree(day.min)}），要穿暖和`);
  if (day.max >= 35) notes.push(`${when}很热（最高 ${degree(day.max)}），要多喝水、别晒着`);
  return notes.join('；');
}
// 开场问候的要求里关于天气的一条：有值得提醒的就顺口带一句，没有（或者今天已经提过）就不提，免得每次打招呼都说天气。
export const weatherGreetingRule = advice => advice
  ? `今天的天气有一件值得提醒的事：${advice}。打招呼时顺口带上这一句提醒，像家里人随口说的那样，不要说成天气预报，也不要念数字。`
  : '上面有今天的天气，但这次打招呼不要提天气。';

// ---- 记忆里写着的所在城市 ----
// 长期记忆“个人信息”一类里像“住在上海”“在杭州工作”“所在城市是成都”这样的说法，最近更新的优先。只用来在设置里提示一句“要不要用记忆里的上海”，
// 不会自己拿去查天气。认不出来是空的。
const PLACE = '([\\u4e00-\\u9fa5]{2,12})';
const CITY_PATTERNS = [new RegExp(`(?:所在(?:的)?城市|现居地|居住地)(?:是|为|在|：|:)?${PLACE}`), new RegExp(`(?:住在|家在|家住|定居在|定居|生活在|人在|现在在|目前在|现居)${PLACE}`), new RegExp(`在${PLACE}(?:工作|上班|上学|读书|念书|读大学|生活|定居)`)];
const NOT_A_CITY = /学校|宿舍|家里|家中|公司|单位|附近|旁边|这里|那里|这边|那边|国外|海外|乡下|老家|城里|市区|郊区|隔壁|一起|楼|村|山里/;
// “广东省深圳市南山区”是深圳，“上海市浦东新区”是上海；后面跟着的“工作”“上班”这些不算在名字里。
function cityName(text) {
  let name = text.replace(/(?:工作|上班|上学|读书|念书|读大学|生活|定居).*$/, '').replace(/^中国/, '').replace(/^[一-龥]{2,3}省/, '');
  const at = name.search(/[市县]/);
  if (at >= 2) name = name.slice(0, at);
  return name.length >= 2 && name.length <= 8 && !NOT_A_CITY.test(name) ? name : '';
}
export function cityFromMemories(items = []) {
  const candidates = (Array.isArray(items) ? items : []).filter(item => item?.category === 'identity' && typeof item.content === 'string');
  for (const item of candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    for (const clause of item.content.replace(/\s+/g, '').split(/[，。,.；;、！!？?（）()]/)) {
      for (const pattern of CITY_PATTERNS) { const name = cityName(clause.match(pattern)?.[1] || ''); if (name) return name; }
    }
  }
  return '';
}
