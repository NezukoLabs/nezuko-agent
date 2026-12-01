import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// 背景的场景（dist/motion-engine.js 的纯函数，页面 app.js 的“场景”按它画）：季节按日子（月份交界）、白天黑夜、天气叠在季节上面、
// 特别的日子加倍的是当季的那一种、手机上更少、陪你专注时少一半慢一些、人物互动关着时不飘东西、总数的上限、月亮和月相、每一颗的样子。
const { scenePlan, sceneSeason, sceneFlora, sceneDaytime, sceneBits, sceneRandom, moonShape, moonMask, SCENE_WEATHERS, SCENE_COUNTS, SCENE_CAP, SCENE_CALM } = createRequire(import.meta.url)('../../dist/motion-engine.js');
const at = (date, time = '12:00') => new Date(`${date}T${time}:00`);
const plan = (date, time, options = {}) => scenePlan({ now: at(date, time), ...options });

test('the season goes by the month, with the edges on the first of the month at midnight', () => {
  const cases = [
    ['2026-01-01', 'winter', 'plum'], ['2026-02-28', 'winter', 'plum'], ['2028-02-29', 'winter', 'plum'],
    ['2026-03-01', 'spring', 'sakura'], ['2026-04-15', 'spring', 'sakura'], ['2026-05-31', 'spring', 'sakura'],
    ['2026-06-01', 'summer', 'dandelion'], ['2026-08-31', 'summer', 'dandelion'],
    ['2026-09-01', 'autumn', 'osmanthus'], ['2026-10-31', 'autumn', 'osmanthus'], ['2026-11-01', 'autumn', 'leaves'], ['2026-11-30', 'autumn', 'leaves'],
    ['2026-12-01', 'winter', 'plum'], ['2026-12-31', 'winter', 'plum'],
  ];
  for (const [date, season, flora] of cases) {
    assert.equal(sceneSeason(at(date)), season, date); assert.equal(sceneFlora(at(date), true), flora, date);
    assert.deepEqual([plan(date, '12:00').season, plan(date, '12:00').flora], [season, flora], date);
  }
  // 交界的那一分钟：前一天晚上 23:59 还是上一季，零点就换了。
  for (const [before, after, from, to] of [['2026-02-28', '2026-03-01', 'plum', 'sakura'], ['2026-05-31', '2026-06-01', 'sakura', 'firefly'], ['2026-08-31', '2026-09-01', 'firefly', 'osmanthus'], ['2026-10-31', '2026-11-01', 'osmanthus', 'leaves'], ['2026-11-30', '2026-12-01', 'leaves', 'plum']]) {
    assert.equal(plan(before, '23:59').flora, from, before); assert.equal(plan(after, '00:00').flora, to, after);
  }
  // 夏天白天是蒲公英，夜里才有萤火虫；别的季节白天晚上一样。
  assert.equal(sceneFlora(at('2026-07-10'), false), 'firefly'); assert.equal(plan('2026-07-10', '22:00').flora, 'firefly'); assert.equal(plan('2026-07-10', '10:00').flora, 'dandelion');
  for (const date of ['2026-04-10', '2026-10-10', '2026-11-10', '2026-01-10']) assert.equal(plan(date, '22:00').flora, plan(date, '10:00').flora, date);
});

test('day and night: by today\'s sunrise and sunset from the weather, or by the clock when there are none', () => {
  const sun = { rise: at('2026-10-09', '05:58').getTime(), set: at('2026-10-09', '17:35').getTime() };
  for (const [time, day] of [['05:57', false], ['05:58', true], ['12:00', true], ['17:34', true], ['17:35', false], ['23:00', false], ['02:00', false]]) assert.equal(sceneDaytime(at('2026-10-09', time), sun), day, time);
  // 昨天的日出日落，过了午夜照样认得。
  assert.equal(sceneDaytime(at('2026-10-10', '07:00'), sun), true); assert.equal(sceneDaytime(at('2026-10-10', '03:00'), sun), false);
  assert.equal(sceneDaytime(at('2026-10-10', '19:00'), sun), false);
  // 没有日出日落（没设城市、天气关着、读不懂）：按钟点估，夏天天亮得早、黑得晚，冬天反过来。
  for (const bad of [null, { rise: 5, set: 3 }, { rise: NaN, set: 1 }, { rise: 0, set: 2 * 86400000 }]) assert.equal(sceneDaytime(at('2026-10-09', '12:00'), bad), true, JSON.stringify(bad));
  assert.equal(sceneDaytime(at('2026-03-21', '06:30')), true); assert.equal(sceneDaytime(at('2026-03-21', '05:30')), false); assert.equal(sceneDaytime(at('2026-03-21', '18:30')), false);
  assert.equal(sceneDaytime(at('2026-06-21', '05:30')), true); assert.equal(sceneDaytime(at('2026-06-21', '18:45')), true);
  assert.equal(sceneDaytime(at('2026-12-21', '06:45')), false); assert.equal(sceneDaytime(at('2026-12-21', '17:15')), false); assert.equal(sceneDaytime(at('2026-12-21', '12:00')), true);
  assert.equal(plan('2026-10-09', '21:00').day, false); assert.equal(plan('2026-10-09', '10:00').day, true);
});

test('the weather lies over the season: rain and snow fall, rain thins the season out and puts the fireflies away; unknown weather is none', () => {
  const desk = { flora: SCENE_COUNTS.osmanthus[0] };
  assert.deepEqual(plan('2026-10-09', '21:00').bits, { flora: desk.flora, fall: 0 });
  assert.deepEqual(plan('2026-10-09', '21:00', { weather: 'clear' }).bits, { flora: desk.flora, fall: 0 });
  assert.deepEqual(plan('2026-10-09', '21:00', { weather: 'cloudy' }).bits, { flora: desk.flora, fall: 0 });
  assert.deepEqual(plan('2026-10-09', '21:00', { weather: 'fog' }).bits, { flora: desk.flora, fall: 0 });
  assert.deepEqual(plan('2026-10-09', '21:00', { weather: 'drizzle' }).bits, { flora: desk.flora, fall: SCENE_COUNTS.drizzle[0] });
  assert.deepEqual(plan('2026-10-09', '21:00', { weather: 'rain' }).bits, { flora: desk.flora / 2, fall: SCENE_COUNTS.rain[0] });
  assert.deepEqual(plan('2026-10-09', '21:00', { weather: 'storm' }).bits, { flora: Math.ceil(desk.flora / 4), fall: SCENE_COUNTS.storm[0] });
  assert.deepEqual(plan('2026-01-09', '21:00', { weather: 'snow' }).bits, { flora: SCENE_COUNTS.plum[0], fall: SCENE_COUNTS.snow[0] });
  assert(SCENE_COUNTS.drizzle[0] < SCENE_COUNTS.rain[0] && SCENE_COUNTS.rain[0] < SCENE_COUNTS.storm[0], 'light, steady and heavy rain');
  // 萤火虫：雨、雪里一只都没有，毛毛雨里少一半。
  for (const weather of ['rain', 'storm', 'snow']) assert.equal(plan('2026-07-10', '22:00', { weather }).bits.flora, 0, weather);
  assert.equal(plan('2026-07-10', '22:00', { weather: 'drizzle' }).bits.flora, SCENE_COUNTS.firefly[0] / 2);
  assert.equal(plan('2026-07-10', '22:00', { weather: 'clear' }).bits.flora, SCENE_COUNTS.firefly[0]);
  for (const weather of ['', 'hail', 'CLEAR', null, undefined, 61]) { const p = plan('2026-10-09', '21:00', { weather }); assert.equal(p.weather, '', String(weather)); assert.equal(p.bits.fall, 0); }
  assert.deepEqual(SCENE_WEATHERS, ['clear', 'cloudy', 'fog', 'drizzle', 'rain', 'storm', 'snow']);
});

test('the moon: brighter on a clear night, fainter by day, dimmer behind clouds and fog with a haze; heavy rain only darkens the page', () => {
  const night = plan('2026-10-09', '21:00'), day = plan('2026-10-09', '10:00'), clear = plan('2026-10-09', '21:00', { weather: 'clear' }), clearDay = plan('2026-10-09', '10:00', { weather: 'clear' });
  assert(clear.moon > night.moon && night.moon > day.moon, JSON.stringify([clear.moon, night.moon, day.moon]));
  assert.equal(clearDay.moon, day.moon, 'a clear day is just day'); assert.equal(day.glow, 0, 'no glow by day'); assert(clear.glow > night.glow);
  for (const weather of ['cloudy', 'fog']) { const p = plan('2026-10-09', '21:00', { weather }); assert(p.moon < night.moon && p.haze > 0 && p.shade === 0, weather); }
  assert(plan('2026-10-09', '21:00', { weather: 'fog' }).haze > plan('2026-10-09', '21:00', { weather: 'cloudy' }).haze, 'fog is thicker than clouds');
  const storm = plan('2026-10-09', '21:00', { weather: 'storm' });
  assert.equal(storm.shade, 1); assert(storm.moon < plan('2026-10-09', '21:00', { weather: 'rain' }).moon);
  assert.deepEqual(Object.keys(storm).sort(), ['bits', 'day', 'flora', 'glow', 'haze', 'mask', 'moon', 'season', 'shade', 'slow', 'weather'], 'a steady shade; nothing that flashes');
  for (const weather of SCENE_WEATHERS) { const p = plan('2026-10-09', '21:00', { weather }); assert(p.moon > 0 && p.moon <= 1.5 && p.haze >= 0 && p.haze <= 1 && p.shade >= 0 && p.shade <= 1, weather); }
});

test('a special day doubles the season\'s kind (not the rain); a phone has fewer; there are never more than the cap', () => {
  assert.equal(plan('2026-10-01', '21:00', { special: true }).bits.flora, SCENE_COUNTS.osmanthus[0] * 2);
  assert.equal(plan('2026-04-04', '10:00', { special: true }).bits.flora, SCENE_COUNTS.sakura[0] * 2);
  assert.equal(plan('2026-12-28', '21:00', { special: true }).bits.flora, SCENE_COUNTS.plum[0] * 2, 'her birthday in winter: twice the plum blossoms');
  assert.equal(plan('2026-07-10', '22:00', { special: true }).bits.flora, SCENE_COUNTS.firefly[0] * 2);
  assert.deepEqual(plan('2026-04-04', '10:00', { special: true, weather: 'rain' }).bits, { flora: SCENE_COUNTS.sakura[0], fall: SCENE_COUNTS.rain[0] }, 'doubled, then halved by the rain; the rain is not doubled');
  assert.deepEqual(plan('2026-10-09', '21:00', { phone: true, weather: 'rain' }).bits, { flora: SCENE_COUNTS.osmanthus[1] / 2, fall: SCENE_COUNTS.rain[1] });
  for (const [kind, [desk, phone]] of Object.entries(SCENE_COUNTS)) assert(phone < desk && phone > 0, kind);
  let most = [0, 0];
  for (const month of ['01', '04', '07', '10', '11']) for (const time of ['10:00', '22:00']) for (const weather of ['', ...SCENE_WEATHERS]) for (const special of [false, true]) for (const phone of [false, true]) for (const calm of [false, true]) {
    const p = plan(`2026-${month}-10`, time, { weather, special, phone, calm }), total = p.bits.flora + p.bits.fall;
    assert(total <= SCENE_CAP[phone ? 1 : 0], JSON.stringify({ month, time, weather, special, phone, calm, bits: p.bits }));
    most[phone ? 1 : 0] = Math.max(most[phone ? 1 : 0], total);
  }
  assert(most[0] <= 96 && most[1] <= 48 && most[1] <= most[0] / 2 + 4, JSON.stringify(most));
});

test('while you focus there are half as many, slower; with the character\'s motion off nothing drifts, the moon and the haze stay', () => {
  const usual = plan('2026-10-09', '21:00', { weather: 'rain' }), calm = plan('2026-10-09', '21:00', { weather: 'rain', calm: true });
  assert.deepEqual(calm.bits, { flora: Math.ceil(usual.bits.flora / 2), fall: Math.ceil(usual.bits.fall / 2) }); assert.equal(calm.slow, SCENE_CALM); assert.equal(usual.slow, 1);
  for (const kind of ['rain', 'osmanthus', 'firefly']) {
    const quick = sceneBits(kind, 4), slow = sceneBits(kind, 4, SCENE_CALM);
    quick.forEach((bit, index) => assert(Math.abs(slow[index].duration - bit.duration * SCENE_CALM) <= 1 && JSON.stringify(slow[index].frames) === JSON.stringify(bit.frames), 'slower, along the same way: ' + JSON.stringify([bit.duration, slow[index].duration])));
  }
  const still = plan('2026-10-09', '21:00', { weather: 'fog', moving: false });
  assert.deepEqual(still.bits, { flora: 0, fall: 0 }); assert.equal(still.haze, plan('2026-10-09', '21:00', { weather: 'fog' }).haze); assert.equal(still.moon, plan('2026-10-09', '21:00', { weather: 'fog' }).moon);
  assert.deepEqual(plan('2026-01-09', '21:00', { weather: 'snow', moving: false }).bits, { flora: 0, fall: 0 });
});

test('the moon\'s phase from the lunar day: new on the first, a waxing half on the eighth, full on the fifteenth, waning after', () => {
  assert.equal(moonShape(0), null); assert.equal(moonShape(31), null); assert.equal(moonShape(1.5), null); assert.equal(moonMask(null), '');
  const first = moonShape(1, 12), eighth = moonShape(8, 12), full = moonShape(15, 12), late = moonShape(23, 12);
  assert(first.lit < 0.02 && eighth.waxing && Math.abs(eighth.lit - 0.5) < 0.1 && full.lit > 0.97 && !late.waxing && late.lit < 0.6, JSON.stringify([first, eighth, full, late]));
  assert.equal(moonMask(full), '', 'full: no mask');
  const centre = mask => Number(/at ([\d.]+)%/.exec(mask)[1]);
  // 上弦月：亮的一边在右，影子的圆往左挪；残月亮在左。新月整个是暗的（还留一点轮廓）。
  const crescent = moonMask(moonShape(4, 12)), waning = moonMask(moonShape(26, 12)), gibbous = moonMask(moonShape(12, 12));
  assert(centre(crescent) < 50 && crescent.includes('rgba(0,0,0,0.28) 94%, #000 100%'), crescent);
  assert(centre(waning) > 50, waning);
  assert(centre(gibbous) > 50 && gibbous.includes('#000 94%, rgba(0,0,0,0.28) 100%'), gibbous);
  assert.match(moonMask(first), /at 50\.0% 50%, rgba\(0,0,0,0\.28\)/);
  // 一个月里亮的部分先变大再变小。
  const lit = Array.from({ length: 30 }, (_, index) => moonShape(index + 1, 12).lit), peak = lit.indexOf(Math.max(...lit));
  assert(peak >= 14 && peak <= 16, String(peak)); for (let index = 1; index <= peak; index++) assert(lit[index] >= lit[index - 1], 'waxing ' + index);
  assert.equal(plan('2026-10-09', '21:00', { lunarDay: 15 }).mask, ''); assert.notEqual(plan('2026-10-09', '21:00', { lunarDay: 4 }).mask, '');
});

test('each bit is one element with one animation that changes only transform and opacity: the same every time, spread across the page and through the loop', () => {
  assert.deepEqual(sceneBits('osmanthus', 14), sceneBits('osmanthus', 14)); assert.equal(sceneRandom(3, 7), sceneRandom(3, 7));
  assert.deepEqual(sceneBits('nothing', 5), []); assert.deepEqual(sceneBits('rain', 0), []);
  const move = (frame, axis) => Number(/translate3d\(([-\d.]+)px,([-\d.]+)(vh|px),/.exec(frame.transform)[axis]);
  for (const kind of Object.keys(SCENE_COUNTS)) {
    const bits = sceneBits(kind, SCENE_COUNTS[kind][0]);
    assert.equal(bits.length, SCENE_COUNTS[kind][0], kind);
    for (const bit of bits) {
      assert(bit.x >= -4 && bit.x <= 108 && bit.width > 0 && bit.height > 0 && bit.a > 0 && bit.a <= 1 && Number.isSafeInteger(bit.duration) && bit.duration > 0 && bit.delay <= 0 && bit.delay > -bit.duration - 1, kind + ' ' + JSON.stringify({ ...bit, frames: bit.frames.length }));
      // 只动 transform 和 opacity，路线从头到尾、按顺序。
      assert(bit.frames.length >= 3 && bit.frames.every(frame => Object.keys(frame).sort().join() === 'offset,opacity,transform' && frame.opacity >= 0 && frame.opacity <= 1), kind);
      assert(bit.frames[0].offset === 0 && bit.frames.at(-1).offset === 1 && bit.frames.every((frame, index) => !index || frame.offset > bit.frames[index - 1].offset), kind + ' offsets');
      if (['drizzle', 'rain', 'storm'].includes(kind)) {
        const lean = Number(/rotate\(([-\d.]+)deg\)/.exec(bit.frames[0].transform)[1]);
        assert(bit.height >= 16 && move(bit.frames.at(-1), 1) < 0 && move(bit.frames.at(-1), 2) === 108 && lean > 0 && bit.frames.every(frame => frame.transform.endsWith(`rotate(${lean}deg)`)), 'rain falls to the left, leaning that way: ' + JSON.stringify(bit.frames));
      } else if (kind === 'firefly') {
        assert(bit.y >= 40 && bit.y <= 92 && bit.frames[0].transform === bit.frames.at(-1).transform, 'a firefly goes round and comes back: ' + JSON.stringify(bit.frames.slice(0, 2)));
        const glows = bit.frames.map(frame => frame.opacity); assert(Math.min(...glows) < 0.1 && Math.max(...glows) > 0.6, 'and blinks');
      } else {
        // 落下来（蒲公英往上飘），开头和结尾是透明的（从页面外进来、出去时不会突然出现），一路左右摆。
        const ys = bit.frames.map(frame => move(frame, 2)), xs = bit.frames.map((frame, index) => move(frame, 1) - move(bit.frames.at(-1), 1) * index / (bit.frames.length - 1));
        assert(bit.frames[0].opacity === 0 && bit.frames.at(-1).opacity === 0 && bit.frames.slice(1, -1).every(frame => frame.opacity === bit.a), kind + ' fades in and out at the edges');
        assert(kind === 'dandelion' ? ys.every((y, index) => !index || y < ys[index - 1]) : ys.every((y, index) => !index || y > ys[index - 1]), kind + ' moves one way: ' + ys);
        assert(Math.max(...xs) - Math.min(...xs) > 10, kind + ' sways: ' + xs.map(Math.round));
        const spins = bit.frames.map(frame => Number((/ rotate\(([-\d.]+)deg\)/.exec(frame.transform) || [0, 0])[1]));
        if (['snow', 'dandelion'].includes(kind)) assert(spins.every(angle => angle === 0), kind + ' does not spin');
        else assert(Math.abs(spins.at(-1) - spins[0]) >= 360 && Math.abs(spins.at(-1) - spins[0]) % 360 === 0, kind + ' spins whole turns: ' + [spins[0], spins.at(-1)]);
        assert.equal(/rotateX/.test(bit.frames[5].transform), kind === 'leaves', kind + ': only leaves flip');
      }
    }
    // 横向散开：左、中、右三段都有。
    const thirds = [0, 1, 2].map(part => bits.filter(bit => bit.x >= part * 36 - 4 && bit.x < (part + 1) * 36 - 4).length);
    assert(thirds.every(n => n > 0), kind + ' ' + JSON.stringify(thirds));
    // 一打开就散在半路上：开始的时刻铺满整个来回。
    const starts = bits.map(bit => -bit.delay / bit.duration).sort((a, b) => a - b);
    assert(starts[0] < 0.25 && starts.at(-1) > 0.75, kind + ' ' + starts.map(value => value.toFixed(2)));
  }
  assert(sceneBits('storm', 5).every((bit, index) => bit.height > sceneBits('drizzle', 5)[index].height && bit.duration < sceneBits('drizzle', 5)[index].duration), 'heavy rain is longer and faster than drizzle');
});
