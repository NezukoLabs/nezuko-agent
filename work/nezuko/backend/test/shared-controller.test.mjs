import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';

const source = readFileSync(new URL('../../dist/app.js', import.meta.url), 'utf8');
const motionSource = readFileSync(new URL('../../dist/motion-engine.js', import.meta.url), 'utf8');
const conversationId = 'c_controller_fixture_0001';
const json = data => ({ ok: true, status: 200, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function savedView(id, turns = [], busy = false) {
  return {
    conversation: { id, title: turns[0]?.input || '测试会话', backendId: 'pi' },
    busy, runId: busy ? turns.at(-1)?.runId || `run_${turns.length-1}` : null, revision: 1, execution: { available: true },
    messages: turns.flatMap((turn, index) => [
      { id: `user_${index}`, role: 'user', content: turn.input, status: 'done', runId: turn.runId || `run_${index}`, turnId: turn.runId || `run_${index}` },
      { id: `assistant_${index}`, role: 'assistant', content: turn.output, status: turn.status || 'done', note: '', runId: turn.runId || `run_${index}`, turnId: turn.runId || `run_${index}` }
    ])
  };
}

// Run the actual controller with browser-only facilities replaced, not its logic.
// HTTP reads and SSE streams remain independently controllable to expose races.
// motion: also load motion-engine.js, as the page does (its cuesFrom reads the cues in her words).
// reducedMotion: the system asks for less motion (prefers-reduced-motion matches).
// clock: {now: milliseconds}. With it the page's Date.now() and new Date() read this clock, and a test moves it to fast-forward.
// auth: {loggedIn, role, expired}. Signed in as an admin by default; loggedIn false makes /api/auth/me answer 401 (the login view),
// expired true makes every other request answer 401 (the session ended while the page was open). POST /api/auth/login takes ABCD2345.
function fixture({ storage = new Map(), saved = new Map(), settings = {}, status = {}, motion = false, reducedMotion = false, clock = null, auth = { loggedIn: true, role: 'admin', expired: false } } = {}) {
  class Surface {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, callback) { const callbacks = this.listeners.get(type) || new Set(); callbacks.add(callback); this.listeners.set(type, callbacks); }
    removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
    dispatchEvent(event) { for (const callback of this.listeners.get(event.type) || []) callback(event); return true; }
  }
  class Element extends Surface {
    constructor() {
      super(); this.children = []; this.dataset = {}; this.attributes = new Map(); this.style = { setProperty() {} };
      this.className = ''; this.value = ''; this._text = ''; this.hidden = false; this.disabled = false;
      this.scrollTop = 0; this.scrollHeight = 100; this.clientHeight = 100; this.open = false;
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); },
        toggle: (name, force) => { const enabled = force ?? !this.classList.contains(name); this.classList[enabled ? 'add' : 'remove'](name); return enabled; }
      };
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent || '').join(''); }
    set innerHTML(value) { this._text = ''; this.children = []; this.html = value; }
    get innerHTML() { return this.html || ''; }
    append(...items) { for (const item of items) { const child = typeof item === 'string' ? Object.assign(new Element(), { textContent: item }) : item; child.parent = this; this.children.push(child); } }
    insertBefore(child,before) { child.remove();child.parent=this;const index=this.children.indexOf(before);if(index<0)this.children.push(child);else this.children.splice(index,0,child); }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    querySelector(selector) {
      const match = node => selector[0] === '.' ? node.classList.contains(selector.slice(1)) : node.tagName === selector;
      const find = node => { for (const child of node.children) { if (match(child)) return child; const found = find(child); if (found) return found; } };
      const existing = find(this); if (existing) return existing;
      // Static HTML's SVG use and labels are outside the fixture's concern.
      const node = new Element(); node.tagName = selector; if (selector.startsWith('.')) node.className = selector.slice(1);
      this.append(node); return node;
    }
    focus() {} scrollIntoView() {} select() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent({ type: 'close' }); }
  }
  class SimpleEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } preventDefault() {} }
  const window = new Surface(), document = new Surface(), elements = new Map();
  // 页面发给人物那边的事件（nezuko:persona 等）都记下来，包括脚本启动时发的。
  const windowEvents = [], dispatchWindow = window.dispatchEvent.bind(window); window.dispatchEvent = event => { windowEvents.push(event); return dispatchWindow(event); };
  document.body = new Element(); document.documentElement = new Element();
  document.createElement = tag => Object.assign(new Element(), { tagName: tag });
  document.querySelector = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  document.querySelectorAll = () => []; document.hidden = false;
  window.scrollTo = () => {}; window.matchMedia = query => Object.assign(new Surface(), { matches: reducedMotion && String(query).includes('reduced-motion') });
  const timers = new Map(), frames = new Map(); let identifier = 0;
  const setTimer = (callback, delay = 0) => { const id = ++identifier; timers.set(id, { callback, delay }); return id; };
  window.setTimeout = setTimer;
  const memoryStore = { items: [], posts: [], failures: [], waits: new Map(), serial: 0, archive: [], tidy: null, backups: [], backupItems: {} };
  // 开场问候：responses 里按顺序放每次的回答（body 是接口返回的内容，hold 让测试决定何时回答，network 模拟连不上），没有就回“关着”；issued 记着发出去的问候。
  const greetingStore = { responses: [], posts: [], issued: new Map() };
  // 特别的日子：GET /api/today 回 todayStore.value（默认是平常的一天），reads 记着读了几次。
  const todayStore = { value: { date: '2026-09-16', days: [], text: '' }, reads: 0 };
  // 小本子的日记：GET /api/diary 回 enabled、today、entries、pending、failed；POST 补写时把 fillPending 里的日子放进 pending，重写放进那一天，
  // 删掉和清空改 entries。posts 记下每次 POST，reads 记着读了几次，failures 里放一次失败。
  const diaryStore = { enabled: true, today: '2026-09-30', entries: [], pending: [], failed: [], fillPending: [], posts: [], reads: 0, failures: [] };
  // 陪你专注：POST /api/focus/record 记下一次（和真实服务一样，提前结束且不足 5 分钟的、已经记过的不记），GET /api/focus 回今天和最近 7 天的统计：
  // sessions 里的都算今天的，earlier 是前几天的。posts 记下每次交来的，failures 里放一次失败（network 是连不上），reads 记着读了几次。
  const focusStore = { sessions: [], earlier: [], posts: [], failures: [], reads: 0 };
  // 天气：GET /api/weather 回 weatherStore.view（默认开着、还没设城市），reads 记着读了几次；POST /api/weather/places 回 places，searches 记下搜过的名字，
  // failures 里放一次失败。设置里保存 WEATHER 和所在城市时，和真实服务一样改 view。
  const weatherStore = { view: { enabled: true, city: '', latitude: null, longitude: null, weather: null, failed: false, suggestion: '' }, places: [], searches: [], failures: [], reads: 0 };
  // 晚安：POST /api/goodnight 和 /api/goodnight/story 按顺序回 responses 里的（hold 让测试决定何时回答，network 是连不上，status 和 error 是拒绝，
  // text 和 source 是说的话），没有就回模型说的一句；posts 记下每次请求的地址和 signal。
  const nightStore = { responses: [], posts: [] };
  // 提醒和待办：GET /api/reminders 回 reminderStore.view（upcoming、todos、history、unseen；enabled 跟着设置里的 REMINDERS）；POST cancel 和 done 和真实服务一样把那一条挪进 history，
  // seen 把那几条从 unseen 里拿掉。posts 记下每次 POST，reads 记着读了几次，failures 里放一次失败。
  const reminderStore = { view: { enabled: true, upcoming: [], todos: [], history: [], unseen: [] }, posts: [], failures: [], reads: 0 };
  // 我们的回忆（小本子第四页）：GET /api/moments 的时间线和藏起来的；posts 记着提交过的改动，failures 里排着下一次的失败。
  const momentStore = { view: { items: [], hidden: [] }, posts: [], failures: [], reads: 0 };
  // 她画的画（小本子第五页）：GET /api/drawings 从 drawingStore.items 里一页一页地回（和真实服务一样，next 是这一页最后一张的位置），
  // reads 记着每次问的地址，failures 里放一次失败。
  const drawingStore = { items: [], reads: [], failures: [] };
  // 特别的日子她送你的画：GET /api/gift 回 giftStore.view（默认今天没有），POST /api/gift/seen 记在 seen 里、把那张标成看过。
  const giftStore = { view: { enabled: true, supported: false, gift: null }, seen: [], reads: 0 };
  // 第一次见面的引导：GET /api/onboarding 回 onboardingStore.view（show 跟着 done：做完、“以后再说”以后不再出现，restart 又出现），
  // POST name、birthday 记下来回 {name}、{birthday}，finish 回 {status,line,source}（line 是 lines 里按人设、做完还是跳过的那句）。
  // posts 记下每次 POST，failures 里放一次失败；hold 让测试决定 finish 什么时候回答。
  const onboardingStore = { view: { show: true, again: false, memory: true, persona: 'human', known: { name: '', city: '', birthday: '' } }, done: false, posts: [], failures: [], hold: null, reads: 0,
    lines: { done: '小葵，很高兴认识你！以后我会一直在这里陪着你。', skipped: '好呀，那我们以后慢慢认识。' } };
  const modelsStore = { view: { provider: 'zeoapi', providerName: '中转站', chat: [], image: [] }, reads: [] };
  // 用量页：GET /api/usage 回 usageStore.view（默认是一份空的汇总），reads 记着每次问的地址（带不带 refresh=1），failures 里放一次失败。
  const usageStore = { view: usageView({ empty: true }), reads: [], failures: [] };
  const settingsPosts = [], settingsFailures = [], settingsStore = { apiKeySet: true, settings: { API_MODEL: 'gpt-6-astra', API_MODEL_OPTIONS: ['gpt-6-astra', 'deep-model'], THINKING_LEVEL: 'medium', API_BASE_URL: 'https://relay.example/v1', MODEL_CONTEXT_WINDOW: 131072, CONTEXT_COMPACTION: 'on', MAX_OUTPUT_TOKENS: 8192, REQUEST_TIMEOUT_SECONDS: 180, MAX_CONCURRENT_RUNS: 3, SEARCH_CONNECT_TIMEOUT_SECONDS: 30, SEARCH_TIMEOUT_SECONDS: 60, SEARCH_MAX_OUTPUT_TOKENS: 2048, DOCUMENT_MAX_CHARS: 60000, DOCUMENT_TOTAL_CHARS: 120000, PERSONA: 'human', ...settings } };
  const calls = [], pipes = [], delayedReads = new Map(), delayedStarts = [], delayedCancels=[], failures=[], sidebarFailures=[], delayedSearches=[], missing=new Set(); let revision=Math.max(1,...[...saved.values()].map(view=>view.revision||1));
  const update=(id,view,{terminal=false}={})=>{view.revision=++revision;saved.set(id,view);for(const pipe of pipes.filter(pipe=>pipe.id===id&&!pipe.ended)){pipe.push('snapshot',view);if(terminal){pipe.push('done',{sessionId:id,runId:view.messages.at(-1)?.runId,revision:view.revision});pipe.close();}}};
  function postpone(id) { const value = deferred(); const queue = delayedReads.get(id) || []; queue.push(value); delayedReads.set(id, queue); return value; }
  async function fetch(url, options = {}) {
    const path = String(url); calls.push({ path, options });
    const unauthorized = { ok: false, status: 401, json: async () => ({ error: '请先登录。', code: 'AUTH_REQUIRED' }) };
    if (path === '/api/auth/login') { const body = JSON.parse(options.body); if (body.code !== 'ABCD2345') return { ok: false, status: 401, json: async () => ({ error: '手机号或邀请码不对。', code: 'LOGIN_FAILED' }) }; auth.loggedIn = true; auth.expired = false; return json({ ok: true, account: { id: 'a'.repeat(16), phone: '138****8000', role: auth.role }, sessionId: 'b'.repeat(16), csrfToken: 'test-token' }); }
    if (path === '/api/auth/me') return auth.loggedIn && !auth.expired ? json({ account: { id: 'a'.repeat(16), phone: '138****8000', role: auth.role }, sessionId: 'b'.repeat(16), csrfToken: 'test-token' }) : unauthorized;
    if (auth.expired || !auth.loggedIn) return unauthorized;
    if (path === '/api/greeting') {
      const body = JSON.parse(options.body), next = greetingStore.responses.shift() || { body: { greeting: null, reason: 'off' } }; greetingStore.posts.push({ ...body, signal: options.signal });
      if (next.hold) await next.hold.promise;
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (next.network) throw new TypeError('Failed to fetch');
      if (next.body?.greeting) greetingStore.issued.set(next.body.greeting.id, { sessionId: body.sessionId, ...next.body.greeting });
      return json(next.body);
    }
    if (path === '/api/today') { todayStore.reads++; if (todayStore.network) throw new TypeError('Failed to fetch'); return json(JSON.parse(JSON.stringify(todayStore.value))); }
    if (path === '/api/weather') { weatherStore.reads++; return json(JSON.parse(JSON.stringify(weatherStore.view))); }
    if (path === '/api/weather/places') {
      weatherStore.searches.push(JSON.parse(options.body).name);
      const failure = weatherStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
      return json({ places: JSON.parse(JSON.stringify(weatherStore.places)) });
    }
    if (path === '/api/goodnight' || path === '/api/goodnight/story') {
      const next = nightStore.responses.shift() || {}, story = path.endsWith('/story'); nightStore.posts.push({ path, signal: options.signal });
      if (next.hold) await next.hold.promise;
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (next.network) throw new TypeError('Failed to fetch');
      if (next.status) return { ok: false, status: next.status, json: async () => ({ error: next.error }) };
      return json({ text: next.text || (story ? '从前，有一只爱数星星的小猫，数着数着就睡着了。晚安。' : '晚安，今天辛苦啦。'), persona: settingsStore.settings.PERSONA, source: next.source || 'model', kind: story ? 'story' : 'goodnight', at: Date.now() });
    }
    if (path === '/api/focus' || path === '/api/focus/record') {
      let result = {};
      if (options.method === 'POST') {
        const body = JSON.parse(options.body); focusStore.posts.push(body);
        const failure = focusStore.failures.shift(); if (failure?.network) throw new TypeError('Failed to fetch'); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        const reason = !body.completed && body.focusedSeconds < 300 ? 'short' : focusStore.sessions.some(item => item.id === body.id) ? 'duplicate' : '';
        if (!reason) focusStore.sessions.push(body);
        result = { ok: true, recorded: !reason, ...(reason ? { reason } : {}) };
      } else focusStore.reads++;
      const total = list => ({ count: list.length, minutes: Math.round(list.reduce((sum, item) => sum + item.focusedSeconds, 0) / 60) });
      return json({ ...result, today: { date: '2026-09-30', ...total(focusStore.sessions) }, recent: { days: 7, ...total([...focusStore.earlier, ...focusStore.sessions]) }, days: [], limits: { minMinutes: 5, maxMinutes: 120, keepSeconds: 300 } });
    }
    if (path === '/api/diary' || path.startsWith('/api/diary/')) {
      if (options.method === 'POST') {
        const body = JSON.parse(options.body); diaryStore.posts.push({ path, body });
        const failure = diaryStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        if (path === '/api/diary/fill' && diaryStore.enabled) diaryStore.pending = [...new Set([...diaryStore.pending, ...diaryStore.fillPending])];
        if (path === '/api/diary/rewrite') diaryStore.pending = [...new Set([...diaryStore.pending, body.date])];
        if (path === '/api/diary/delete') diaryStore.entries = diaryStore.entries.filter(entry => entry.date !== body.date);
        if (path === '/api/diary/clear') diaryStore.entries = [];
      } else diaryStore.reads++;
      const { enabled, today, entries, pending, failed } = diaryStore;
      return json(JSON.parse(JSON.stringify({ ok: true, enabled, today, entries, pending, failed })));
    }
    if (path === '/api/onboarding' || path.startsWith('/api/onboarding/')) {
      const store = onboardingStore;
      if (options.method === 'POST') {
        const body = JSON.parse(options.body); store.posts.push({ path, body });
        if (path === '/api/onboarding/finish' && store.hold) await store.hold.promise;
        const failure = store.failures.shift(); if (failure?.network) throw new TypeError('Failed to fetch'); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        if (path === '/api/onboarding/name') return json({ ok: true, name: String(body.name).replace(/^(我叫|叫我)/, '') });
        if (path === '/api/onboarding/birthday') return json({ ok: true, birthday: body.lunar ? '生日是农历' + body.month + '月' + body.day : '生日是' + body.month + '月' + body.day + '日' });
        if (path === '/api/onboarding/finish') { store.done = true; const status = body.skipped ? 'skipped' : 'done'; return json({ ok: true, status, line: store.lines[status], source: 'model', persona: settingsStore.settings.PERSONA }); }
        if (path === '/api/onboarding/restart') { store.done = false; store.view.again = true; }
      } else store.reads++;
      return json(JSON.parse(JSON.stringify({ ...store.view, show: store.view.show && !store.done, memory: settingsStore.settings.MEMORY !== 'off', persona: settingsStore.settings.PERSONA })));
    }
    if (path === '/api/reminders' || path.startsWith('/api/reminders/')) {
      const view = reminderStore.view;
      if (options.method === 'POST') {
        const body = JSON.parse(options.body); reminderStore.posts.push({ path, body });
        const failure = reminderStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        if (path === '/api/reminders/seen') view.unseen = view.unseen.filter(item => !body.ids.includes(item.id));
        if (path === '/api/reminders/cancel' || path === '/api/reminders/done') {
          const item = [...view.upcoming, ...view.todos].find(entry => entry.id === body.id); if (!item) return { ok: false, status: 404, json: async () => ({ error: '没有这条提醒或待办，可能已经结束了。' }) };
          const status = path.endsWith('/done') && item.kind === 'todo' ? 'done' : 'cancelled';
          view.upcoming = view.upcoming.filter(entry => entry !== item); view.todos = view.todos.filter(entry => entry !== item);
          view.history.unshift({ ...item, status, statusText: status === 'done' ? '已完成' : '已取消', endedAt: Date.now() });
        }
        return json(JSON.parse(JSON.stringify({ ok: true, ...view, enabled: settingsStore.settings.REMINDERS !== 'off' })));
      }
      reminderStore.reads++; return json(JSON.parse(JSON.stringify({ ...view, enabled: settingsStore.settings.REMINDERS !== 'off' })));
    }
    if (path === '/api/moments' || path.startsWith('/api/moments/')) {
      const view = momentStore.view;
      if (options.method === 'POST') {
        const body = JSON.parse(options.body); momentStore.posts.push({ path, body });
        const failure = momentStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        const all = [...view.items, ...view.hidden];
        // 从一条消息记的（from）：和真实服务一样，同一条只记一次，带着那段对话、那条消息和对话现在的标题。
        if (path === '/api/moments/add' && body.from && all.some(entry => entry.messageId === body.from.messageId)) return { ok: false, status: 409, json: async () => ({ error: '这句已经记进回忆了。' }) };
        if (path === '/api/moments/add') all.push({ id: 'mo' + String(all.length + 10).padStart(8, '0'), kind: 'manual', label: '记下的这一刻', date: '2026-10-07', title: body.title, detail: body.detail, hidden: false, ...(body.from ? { conversationId: body.from.conversationId, messageId: body.from.messageId, from: { title: saved.get(body.from.conversationId)?.conversation.title || '', exists: true } } : {}) });
        if (path === '/api/moments/hide') { const item = all.find(entry => entry.id === body.id); if (item) item.hidden = body.hidden === true; }
        const kept = path === '/api/moments/delete' ? all.filter(entry => entry.id !== body.id) : all;
        view.items = kept.filter(entry => !entry.hidden); view.hidden = kept.filter(entry => entry.hidden);
        return json(JSON.parse(JSON.stringify({ ok: true, ...view })));
      }
      momentStore.reads++; return json(JSON.parse(JSON.stringify(view)));
    }
    if (path === '/api/gift') { giftStore.reads++; return json(JSON.parse(JSON.stringify(giftStore.view))); }
    if (path === '/api/gift/seen') { const body = JSON.parse(options.body); giftStore.seen.push(body.date); if (giftStore.view.gift?.date === body.date) giftStore.view.gift.seen = true; return json({ ok: true }); }
    if (path.startsWith('/api/drawings')) {
      drawingStore.reads.push(path); const failure = drawingStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
      const query = new URLSearchParams(path.split('?')[1] || ''), limit = Number(query.get('limit') || 30), key = item => `${item.at}:${item.messageId}:${item.index || 0}`;
      const start = query.get('before') ? drawingStore.items.findIndex(item => key(item) === query.get('before')) + 1 : 0, items = drawingStore.items.slice(start, start + limit);
      return json(JSON.parse(JSON.stringify({ items, next: start + limit < drawingStore.items.length ? key(items.at(-1)) : null, total: drawingStore.items.length, limits: { page: 30, maxPage: 60 } })));
    }
    // 页面连上服务时读的状态（登录以后才有，以前在 /api/status 里）；令牌来自上面的 /api/auth/me。
    if (path === '/api/connection') return json({ ...status, app: 'nezuko-pi-local-v1', ready: true, history: 'sqlite', historyInitializing: false, model: 'mock-local-model', baseUrl: 'http://localhost/mock', backends: [{ id: 'pi', available: true, label: 'Pi' }], account: { id: 'a'.repeat(16), phone: '138****8000', role: auth.role } });
    // 历史管理的三个接口必须排在下面几条 /api/sessions 分支之前，否则会被列表和读取分支吞掉。
    if (path === '/api/sessions/delete' || path === '/api/sessions/rename' || path.startsWith('/api/sessions?q=')) {
      if (path.startsWith('/api/sessions?q=')) { const gate = delayedSearches.shift(); if (gate) await gate.promise; }
      const failure = sidebarFailures.shift(); if (failure?.network) throw new TypeError('Failed to fetch'); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error, ...(failure.code ? { code: failure.code } : {}) }) };
      if (path.startsWith('/api/sessions?q=')) {
        const query = decodeURIComponent(path.slice('/api/sessions?q='.length));
        const sessions = [...saved.values()].flatMap(view => { const hit = view.messages.findLast(row => String(row.content).includes(query)), inTitle = String(view.conversation.title).includes(query); return hit || inTitle ? [{ id: view.conversation.id, title: view.conversation.title, preview: '已保存', status: 'done', updatedAt: Date.now(), match: hit && inTitle ? 'both' : hit ? 'message' : 'title', snippet: hit ? String(hit.content) : '', snippetRole: hit ? hit.role : null, messageId: hit ? hit.id : null }] : []; });
        return json({ query, sessions, truncated: false, nextCursor: null });
      }
      const body = JSON.parse(options.body), view = saved.get(body.sessionId);
      if (path === '/api/sessions/rename') {
        if (!view) return { ok: false, status: 404, json: async () => ({ error: '找不到这段对话。' }) };
        view.conversation = { ...view.conversation, title: body.title }; view.revision = ++revision;
        return json({ ok: true, session: { id: body.sessionId, title: body.title, preview: '已保存', status: 'done', updatedAt: Date.now() } });
      }
      if (view?.busy) return { ok: false, status: 409, json: async () => ({ error: '这段对话正在回复，请先停止或等待完成后再删除。', code: 'RUN_ACTIVE' }) };
      const deleted = saved.delete(body.sessionId); for (const pipe of pipes.filter(pipe => pipe.id === body.sessionId)) pipe.close();
      return json({ ok: true, deleted, sessionId: body.sessionId, detachedBranches: 0, uploadsRemoved: 0 });
    }
    if (path === '/api/sessions' || path.startsWith('/api/sessions?')) return json({ sessions: [...saved.values()].map(view => ({ id: view.conversation.id, title: view.conversation.title, preview: '已保存', updatedAt: Date.now() })), nextCursor: null });
    if (path.startsWith('/api/sessions/')&&path.endsWith('/events')) {
      const id=decodeURIComponent(path.slice('/api/sessions/'.length,-'/events'.length));let controller;
      const stream=new ReadableStream({start(value){controller=value;}});
      const pipe={id,ended:false,push(type,data){if(!this.ended)controller.enqueue(new TextEncoder().encode('event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n'));},close(){if(!this.ended){this.ended=true;controller.close();}}};
      options.signal?.addEventListener('abort',()=>{if(!pipe.ended){pipe.ended=true;controller.error(new DOMException('Aborted','AbortError'));}},{once:true});
      pipes.push(pipe);pipe.push('snapshot',saved.get(id)||savedView(id));return {ok:true,status:200,body:stream};
    }
    if (path.startsWith('/api/sessions/')) {
      const id = decodeURIComponent(path.slice('/api/sessions/'.length));
      if (missing.has(id)) return { ok: false, status: 404, json: async () => ({ error: '找不到这段对话。' }) };
      const paused = delayedReads.get(id)?.shift();
      return json(paused ? await paused.promise : saved.get(id) || savedView(id));
    }
    if(path.startsWith('/api/runs/')){
      const runId=decodeURIComponent(path.slice('/api/runs/'.length));const row=[...saved.values()].flatMap(view=>view.messages).find(row=>row.runId===runId&&row.role==='assistant');
      return row?json({run:{id:runId,status:row.status}}):{ok:false,status:404,json:async()=>({error:'未找到运行'})};
    }
    if (path === '/api/cancel') {
      const {sessionId,runId}=JSON.parse(options.body),view=saved.get(sessionId);
      if(view?.busy&&view.runId===runId){const next=JSON.parse(JSON.stringify(view));next.busy=false;next.runId=null;next.messages.at(-1).status='stopped';next.messages.at(-1).note='已停止生成';update(sessionId,next,{terminal:true});}
      const deferred=delayedCancels.shift();if(deferred)await deferred.promise;return json({ok:true});
    }
    if (path === '/api/runs') {
      const body=JSON.parse(options.body),failure=failures.shift();if(failure)throw failure;
      const deferred=delayedStarts.shift();if(deferred)await deferred.promise;
      let view=saved.get(body.sessionId)||savedView(body.sessionId);
      // 新对话带着开场问候的标识：和真实服务一样，问候成为这段对话的第一条消息。
      const opening=body.greeting&&!view.messages.length?greetingStore.issued.get(body.greeting.id):null;
      if(opening&&opening.sessionId===body.sessionId)view={...view,messages:[{id:opening.messageId,role:'assistant',content:opening.text,status:'done',note:'',runId:null,turnId:opening.messageId,greeting:{persona:opening.persona,at:opening.createdAt}}]};
      // 替换一轮：从那条用户消息起截断，再接上新的一轮；新消息用新的标识，和真实服务一致。
      if(body.replace&&!view.messages.some(row=>row.runId===body.requestId)){const at=view.messages.findIndex(row=>row.id===body.replace.messageId&&row.role==='user');if(at<0)return {ok:false,status:404,json:async()=>({error:'要替换的消息已不存在，请刷新后重试。'})};view={...view,messages:view.messages.slice(0,at)};}
      let rows=view.messages.filter(row=>row.runId===body.requestId);const mark=body.replace?'_'+body.requestId.slice(-8):'';
      if(!rows.length){const count=view.messages.length;rows=[{id:'user_'+count+mark,role:'user',content:body.message,structuredContent:[{type:'text',text:body.message},...(body.steer?[{type:'steer',runId:body.steer.runId,partial:''}]:[]),...(body.attachments||[]).map(item=>({type:'attachment',ref:'upload:'+item.id,name:item.name,mimeType:'image/png'}))],status:'done',runId:body.requestId,turnId:body.requestId},{id:'assistant_'+count+mark,role:'assistant',content:'',status:'streaming',runId:body.requestId,turnId:body.requestId}];view={...view,conversation:{...view.conversation,title:view.messages.length?view.conversation.title:body.message},messages:[...view.messages,...rows],runId:body.requestId,busy:true};view.revision=++revision;saved.set(body.sessionId,view);}
      return json({sessionId:body.sessionId,backendId:'pi',runId:body.requestId,userMessageId:rows[0].id,assistantMessageId:rows[1].id,status:'running'});
    }
    if (path === '/api/uploads') { const file = options.body; if (!options.headers?.['X-Nezuko-Token']) return { ok: false, status: 403, json: async () => ({ error: '请求来源无效' }) }; if (/.pdf$/.test(file.name)) return { ok: true, status: 201, json: async () => ({ attachment: { id: 'b'.repeat(64) + '.pdf', name: file.name, mimeType: 'application/pdf', size: file.size, sha256: 'b'.repeat(64), document: { kind: 'pdf', pages: 3, chars: 12000, totalChars: 12000, truncated: false } } }) }; return { ok: true, status: 201, json: async () => ({ attachment: { id: 'a'.repeat(64) + '.png', name: file.name, mimeType: file.type, size: file.size, sha256: 'a'.repeat(64) } }) }; }
    // 记忆：GET 返回列表（还有归档、上一次整理和备份）；POST 新增、修改（回 previous）、删除（回 removed）、放回（restore）、恢复备份、清空，
    // failures 里放一次失败；wait 由测试决定何时回答。
    if (path === '/api/memory' || path.startsWith('/api/memory/')) {
      if (path.startsWith('/api/memory/wait?')) { const runId = decodeURIComponent(path.slice(path.indexOf('runId=') + 6)); if (!memoryStore.waits.has(runId)) memoryStore.waits.set(runId, deferred()); return json(await memoryStore.waits.get(runId).promise); }
      if (options.method === 'POST') {
        const body = JSON.parse(options.body); memoryStore.posts.push({ path, body });
        const failure = memoryStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        if (path === '/api/memory/add') memoryStore.items.unshift({ id: 'm' + String(++memoryStore.serial).padStart(8, '9'), content: body.content, category: body.category, origin: 'manual', source: null, createdAt: Date.now(), updatedAt: Date.now() });
        let extra = {};
        if (path === '/api/memory/update') { const item = memoryStore.items.find(entry => entry.id === body.id); if (!item) return { ok: false, status: 404, json: async () => ({ error: '这条记忆已经不在了，可能刚被删除，请刷新记忆页。' }) }; extra = { previous: { ...item } }; Object.assign(item, body.content === undefined ? {} : { content: body.content }, body.category === undefined ? {} : { category: body.category }, body.when === undefined ? {} : { when: body.when }, body.followUpOn === undefined ? {} : { followUpOn: body.followUpOn }, { updatedAt: Date.now() }); }
        if (path === '/api/memory/delete') { extra = { removed: memoryStore.items.find(entry => entry.id === body.id) || null }; memoryStore.items = memoryStore.items.filter(entry => entry.id !== body.id); }
        if (path === '/api/memory/restore') { const at = memoryStore.items.findIndex(entry => entry.id === body.item?.id); extra = { restored: { ...body.item }, previous: at >= 0 ? { ...memoryStore.items[at] } : null }; if (at >= 0) memoryStore.items[at] = { ...body.item }; else memoryStore.items.unshift({ ...body.item }); }
        if (path === '/api/memory/restore-backup') { const items = memoryStore.backupItems[body.name]; if (!items) return { ok: false, status: 404, json: async () => ({ error: '没有这一份备份。' }) }; memoryStore.items = items.map(item => ({ ...item })); extra = { backup: '20991231-235959' }; }
        if (path === '/api/memory/clear') memoryStore.items = [];
        return json({ ok: true, ...extra, enabled: settingsStore.settings.MEMORY !== 'off', items: memoryStore.items.map(item => ({ ...item, source: item.source ? { ...item.source } : null })), limits: { items: 200, chars: 200, promptChars: 3000 }, prompt: { chars: 120, omitted: 0 }, categories: [], archive: memoryStore.archive.map(item => ({ ...item })), tidy: memoryStore.tidy, backups: memoryStore.backups.map(item => ({ ...item })) });
      }
      return json({ ok: true, enabled: settingsStore.settings.MEMORY !== 'off', items: memoryStore.items.map(item => ({ ...item, source: item.source ? { ...item.source } : null })), limits: { items: 200, chars: 200, promptChars: 3000 }, prompt: { chars: 120, omitted: 0 }, categories: [], archive: memoryStore.archive.map(item => ({ ...item })), tidy: memoryStore.tidy, backups: memoryStore.backups.map(item => ({ ...item })) });
    }
    // 设置：GET 返回当前值（不含密钥），POST 按改动更新；MAX_OUTPUT_TOKENS 为 10 时模拟校验失败。
    if (path === '/api/settings') {
      if (options.method === 'POST') {
        const { changes } = JSON.parse(options.body); settingsPosts.push(changes);
        const failure = settingsFailures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) };
        if (changes.MAX_OUTPUT_TOKENS === '10') return { ok: false, status: 400, json: async () => ({ error: '单次回复上限需要是 64 到 32768 之间的整数。' }) };
        const { API_KEY, ...rest } = changes; if (API_KEY) settingsStore.apiKeySet = true;
        if (rest.API_MODEL && !rest.API_MODEL_OPTIONS) rest.API_MODEL_OPTIONS = [...new Set([...settingsStore.settings.API_MODEL_OPTIONS, settingsStore.settings.API_MODEL, rest.API_MODEL])];
        for (const [key, value] of Object.entries(rest)) settingsStore.settings[key] = /^\d+$/.test(String(value)) ? Number(value) : value;
        if ('WEATHER' in rest) weatherStore.view.enabled = rest.WEATHER !== 'off';
        if ('WEATHER_CITY' in rest) Object.assign(weatherStore.view, { city: rest.WEATHER_CITY, latitude: rest.WEATHER_CITY ? rest.WEATHER_LATITUDE : null, longitude: rest.WEATHER_CITY ? rest.WEATHER_LONGITUDE : null, weather: null, failed: false });
      }
      return json({ settings: { ...settingsStore.settings }, apiKeySet: settingsStore.apiKeySet, readOnly: { PORT: 4319, API_PROTOCOL: settingsStore.protocol || 'openai-responses' }, ...(settingsStore.provider ? { provider: settingsStore.provider } : {}), limits: { MAX_OUTPUT_TOKENS: { min: 64, max: 32768 } } });
    }
    if (path.startsWith('/api/usage')) { usageStore.reads.push(path); const failure = usageStore.failures.shift(); if (failure) return { ok: false, status: failure.status, json: async () => ({ error: failure.error }) }; return json(JSON.parse(JSON.stringify(usageStore.view))); }
    // 设置页的模型列表：GET /api/models 回 modelsStore.view，reads 记着每次问的地址（带不带 refresh=1）。
    if (path.startsWith('/api/models')) { modelsStore.reads.push(path); return json(modelsStore.view); }
    throw new Error(`Unexpected test request: ${path}`);
  }
  const warnings = [];
  const PageDate = clock ? class extends Date { constructor(...args) { if (args.length) super(...args); else super(clock.now); } static now() { return clock.now; } } : null;
  const context = vm.createContext({ window, document, Element, location: { protocol: 'http:' }, innerHeight: 900, ...(PageDate ? { Date: PageDate } : {}),
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
    crypto: { randomUUID }, matchMedia: window.matchMedia, navigator: {}, console: { warn: value => warnings.push(value) },
    CustomEvent: SimpleEvent, Event: SimpleEvent, TextDecoder, AbortController, AbortSignal, queueMicrotask, fetch,
    requestAnimationFrame: callback => { const id = ++identifier; frames.set(id, callback); return id; },
    cancelAnimationFrame: id => frames.delete(id), setTimeout: setTimer, clearTimeout: id => timers.delete(id)
  });
  if (motion) { vm.runInContext(motionSource, context, { filename: 'dist/motion-engine.js' }); window.NezukoMotion = context.NezukoMotion; }
  vm.runInContext(source, context, { filename: 'dist/app.js' });
  const settle = async () => { for (let round = 0; round < 30; round++) await Promise.resolve(); };
  return { api: window.NezukoApp, calls, pipes, saved, storage, timers, warnings, settle, postpone,update,window,document,failures,auth,
    element: selector => elements.get(selector),
    flushFrames() { for(let round=0;round<20&&frames.size;round++){const pending=[...frames.values()];frames.clear();for(const callback of pending)callback();}assert.equal(frames.size,0,'animation frames should settle'); },
    delayStart(){const value=deferred();delayedStarts.push(value);return value;},
    delayCancel(){const value=deferred();delayedCancels.push(value);return value;},
    delaySearch(){const value=deferred();delayedSearches.push(value);return value;},sidebarFailures,missing,settingsPosts,settingsStore,settingsFailures,modelsStore,usageStore,memoryStore,windowEvents,greetingStore,todayStore,diaryStore,focusStore,weatherStore,nightStore,reminderStore,momentStore,drawingStore,giftStore,onboardingStore,
    close(){for(const pipe of pipes)pipe.close();},
    async timer(delay) { const entry = [...timers].find(([, value]) => value.delay === delay); assert.ok(entry, `expected a ${delay}ms timer`); timers.delete(entry[0]); entry[1].callback(); await settle(); },
    chats: () => calls.filter(call => call.path === '/api/runs').length
  };
}

test('Shared snapshots coalesce changes, unsubscribe cleanly, and restore per-session drafts', async () => {
  const f = fixture(); await f.settle();
  const snapshots = []; const unsubscribe = f.api.subscribe(snapshot => snapshots.push(snapshot));
  f.api.setDraft('第一版'); f.api.setDraft('保留这份草稿'); await f.settle();
  assert.equal(snapshots.length, 2); assert.equal(snapshots.at(-1).draft, '保留这份草稿');
  const id = f.api.snapshot().sessionId;
  unsubscribe(); f.api.setDraft('更新后的草稿'); await f.settle(); assert.equal(snapshots.length, 2);
  const restarted = fixture({ storage: f.storage }); await restarted.settle();
  assert.equal(restarted.api.snapshot().sessionId, id); assert.equal(restarted.api.snapshot().draft, '更新后的草稿');
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0);
});


// 用量页的一份汇总（和 usage.mjs 的 usageReport 一样的样子）。empty：什么都还没有；balance：换掉余额那一块。
function usageView({ empty = false, balance } = {}) {
  const cell = (requests = 0, cost = 0, extra = {}) => ({ requests, noUsage: 0, tokens: requests * 1000, images: 0, cost, priced: true, upper: false, ...extra }), none = cell();
  const row = (id, label, today = none, week = none, month = none, parts) => ({ id, label, today, week, month, ...(parts ? { parts } : {}) });
  const rows = empty ? [row('chat-main', '聊天（主模型）'), row('chat-fast', '聊天（快模型）'), row('chores', '她的后台小事', none, none, none, [{ id: 'greeting', label: '开场问候', today: none, week: none, month: none }])] : [
    row('chat-main', '聊天（主模型）', cell(2, 0.05), cell(5, 0.12), cell(9, 0.31)), row('chat-fast', '聊天（快模型）', none, cell(3, 0.004), cell(3, 0.004)), row('compaction', '压缩摘要'),
    row('chores', '她的后台小事', cell(1, 0.002), cell(4, 0.006), cell(4, 0.006), [{ id: 'greeting', label: '开场问候', today: cell(1, 0.002), week: cell(2, 0.003), month: cell(2, 0.003) }, { id: 'diary', label: '日记', today: none, week: cell(2, 0.003), month: cell(2, 0.003) }, { id: 'week', label: '最近一周', today: none, week: none, month: none }]),
    row('drawing', '画画', cell(1, 0.1, { images: 1, tokens: 0 }), cell(1, 0.1, { images: 1, tokens: 0 }), cell(1, 0.1, { images: 1, tokens: 0 })), row('other', '其他', none, none, cell(2, 0, { priced: false, tokens: 320 }))];
  return { today: '2026-10-08', weekStart: '2026-10-02', month: '2026-10', priceDate: '2026-10-08', rows,
    total: empty ? { today: none, week: none, month: none } : { today: cell(4, 0.152), week: cell(13, 0.23), month: cell(19, 0.42) },
    models: empty ? [] : [{ model: 'Pro/moonshotai/Kimi-K2.6', requests: 9, input: 11500, cached: 500, output: 800, images: 0, cost: 0.31, priced: true, upper: true }, { model: 'Tongyi-MAI/Z-Image-Turbo', requests: 1, input: 0, cached: 0, output: 0, images: 1, cost: 0.1, priced: true, upper: false }, { model: 'gpt-6-astra', requests: 2, input: 300, cached: 0, output: 20, images: 0, cost: 0, priced: false, upper: false }],
    notes: empty ? { upper: false, noUsage: 0, unpriced: [] } : { upper: true, noUsage: 2, unpriced: ['gpt-6-astra'] },
    balance: balance || { supported: false, provider: 'siliconflow', retired: '2026-08-14' } };
}

function advance(f,id,text,{terminal=false,status='done'}={}){
  const view=JSON.parse(JSON.stringify(f.saved.get(id)));view.messages.at(-1).content=text;view.messages.at(-1).status=terminal?status:'streaming';view.busy=!terminal;view.runId=terminal?null:view.messages.at(-1).runId;f.update(id,view,{terminal});
}

test('Switching conversations keeps independent runs, drafts, and renderer state; returning uses full snapshots',async()=>{
  const f=fixture();await f.settle();const displays=[[],[]];const off=displays.map(rows=>f.api.subscribe(value=>rows.push(value)));
  f.api.setDraft('A 问题');await f.api.send();await f.settle();const a=f.api.snapshot().sessionId,runA=f.api.snapshot().runId;
  advance(f,a,'A 第一段');await f.settle();f.api.setDraft('A 草稿');
  f.api.newConversation();const b=f.api.snapshot().sessionId;f.api.setDraft('B 问题');await f.api.send();await f.settle();
  advance(f,b,'B 独立输出');await f.settle();f.api.setDraft('B 草稿');advance(f,a,'A 离开期间已生成完整部分');await f.settle();
  assert.equal(f.api.snapshot().sessionId,b);assert.equal(f.api.snapshot().messages[1].content,'B 独立输出');
  assert.equal(f.calls.filter(call=>call.path==='/api/cancel').length,0);assert.equal(f.chats(),2);
  assert.equal(f.pipes.filter(pipe=>!pipe.ended).length,1);
  await f.api.openConversation(a);await f.settle();assert.equal(f.api.snapshot().draft,'A 草稿');assert.equal(f.api.snapshot().runId,runA);
  assert.equal(f.api.snapshot().messages[1].content,'A 离开期间已生成完整部分');
  advance(f,a,'A 离开期间已生成完整部分＋后续增量');await f.settle();
  assert.equal(f.api.snapshot().messages[1].content,'A 离开期间已生成完整部分＋后续增量');
  assert.equal(displays[0].at(-1).messages[1].content,displays[1].at(-1).messages[1].content);
  await f.api.stop();await f.settle();assert.equal(f.api.snapshot().messages[1].status,'stopped');assert.equal(f.saved.get(b).busy,true);
  const cancel=JSON.parse(f.calls.find(call=>call.path==='/api/cancel').options.body);assert.deepEqual(cancel,{sessionId:a,runId:runA});
  await f.api.openConversation(b);await f.settle();assert.equal(f.api.snapshot().draft,'B 草稿');assert.equal(f.api.snapshot().responding,true);
  off.forEach(remove=>remove());f.close();
});

test('Background completion never changes the selected conversation and new chats retain live tasks',async()=>{
  const f=fixture();await f.settle();f.api.setDraft('后台问题');await f.api.send();await f.settle();const a=f.api.snapshot().sessionId;
  f.api.newConversation();const b=f.api.snapshot().sessionId;f.api.setDraft('新会话草稿');
  advance(f,a,'后台最终结果',{terminal:true});await f.settle();
  assert.equal(f.api.snapshot().sessionId,b);assert.equal(f.api.snapshot().messages.length,0);assert.equal(f.api.snapshot().draft,'新会话草稿');
  assert.equal(f.calls.filter(call=>call.path==='/api/cancel').length,0);
  await f.api.openConversation(a);await f.settle();assert.equal(f.api.snapshot().messages[1].content,'后台最终结果');assert.equal(f.api.snapshot().responding,false);assert.equal(f.chats(),1);f.close();
});

test('Refresh restores a live run and draft without another model start',async()=>{
  const f=fixture();await f.settle();f.api.setDraft('刷新测试');await f.api.send();await f.settle();const id=f.api.snapshot().sessionId;
  advance(f,id,'刷新之前');await f.settle();f.api.setDraft('保留草稿');f.close();
  const restarted=fixture({storage:f.storage,saved:f.saved});await restarted.settle();
  assert.equal(restarted.api.snapshot().sessionId,id);assert.equal(restarted.api.snapshot().messages[1].content,'刷新之前');assert.equal(restarted.api.snapshot().draft,'保留草稿');assert.equal(restarted.chats(),0);
  advance(restarted,id,'刷新之前和之后');await restarted.settle();assert.equal(restarted.api.snapshot().messages[1].content,'刷新之前和之后');
  await restarted.api.stop();await restarted.settle();assert.equal(restarted.api.snapshot().responding,false);restarted.close();
});

test('An interrupted subscription reconnects to an authoritative snapshot without appending duplicates',async()=>{
  const f=fixture();await f.settle();f.api.setDraft('断线重连');await f.api.send();await f.settle();const id=f.api.snapshot().sessionId;
  advance(f,id,'第一段');await f.settle();f.pipes[0].close();await f.settle();advance(f,id,'第一段＋断线期间');
  await f.timer(400);assert.equal(f.api.snapshot().messages[1].content,'第一段＋断线期间');assert.equal(f.api.snapshot().messages.length,2);assert.equal(f.chats(),1);
  const authoritative=f.saved.get(id);f.pipes.at(-1).push('snapshot',authoritative);await f.settle();assert.equal(f.api.snapshot().messages[1].content,'第一段＋断线期间');
  f.pipes.at(-1).push('snapshot',{...authoritative,revision:0,messages:[]});await f.settle();assert.equal(f.api.snapshot().messages.length,2);
  advance(f,id,'最终完整内容',{terminal:true});await f.settle();assert.equal(f.api.snapshot().responding,false);f.close();
});

test('Rapid selection races do not duplicate subscriptions or cancel runs',async()=>{
  const b='c_fixture_other_0000002',f=fixture({saved:new Map([[b,savedView(b,[{input:'B 旧问题',output:'B 旧回复'}])]])});await f.settle();
  f.api.setDraft('A 问题');await f.api.send();await f.settle();const a=f.api.snapshot().sessionId;
  const late=f.postpone(b),opening=f.api.openConversation(b);await f.settle();await f.api.openConversation(a);await f.settle();
  late.resolve(savedView(b,[{input:'B 迟到结果',output:'不能覆盖 A'}]));await opening;await f.settle();
  assert.equal(f.api.snapshot().sessionId,a);assert.equal(f.api.snapshot().messages[0].content,'A 问题');
  for(let i=0;i<5;i++){await f.api.openConversation(a);await f.api.checkConnection();}
  assert.equal(f.pipes.filter(pipe=>!pipe.ended).length,1);assert.equal(f.chats(),1);assert.equal(f.calls.filter(call=>call.path==='/api/cancel').length,0);f.close();
});

test('A slow start acknowledgment belongs to its original conversation after selecting a new one',async()=>{
  const f=fixture();await f.settle();const gate=f.delayStart();f.api.setDraft('A 慢启动');const a=f.api.snapshot().sessionId,starting=f.api.send();await f.settle();
  f.api.newConversation();const b=f.api.snapshot().sessionId;f.api.setDraft('B 草稿');gate.resolve();await starting;await f.settle();
  assert.equal(f.api.snapshot().sessionId,b);assert.equal(f.api.snapshot().draft,'B 草稿');assert.equal(f.api.snapshot().messages.length,0);assert.equal(f.saved.get(a).busy,true);assert.equal(f.pipes.length,0);
  await f.api.openConversation(a);await f.settle();assert.equal(f.api.snapshot().messages[0].content,'A 慢启动');assert.equal(f.api.snapshot().responding,true);assert.equal(f.chats(),1);f.close();
});

test('Unknown admission retries the stable request ID; a saved failed run retries as a new turn',async()=>{
  const f=fixture();await f.settle();f.failures.push(new TypeError('Failed to fetch'));f.api.setDraft('不确定接收');await f.api.send();await f.settle();
  const request=JSON.parse(f.calls.find(call=>call.path==='/api/runs').options.body);assert.equal(f.api.snapshot().messages[1].status,'error');
  await f.api.retry('不确定接收',request.requestId);await f.settle();const requests=f.calls.filter(call=>call.path==='/api/runs').map(call=>JSON.parse(call.options.body));
  assert.equal(requests.length,2);assert.equal(requests[0].requestId,requests[1].requestId);assert.equal(f.api.snapshot().messages.length,2);
  const id=f.api.snapshot().sessionId;advance(f,id,'失败之前的部分',{terminal:true,status:'error'});await f.settle();
  await f.api.retry('不确定接收',request.requestId);await f.settle();assert.equal(f.api.snapshot().messages.length,4);
  assert.notEqual(JSON.parse(f.calls.filter(call=>call.path==='/api/runs').at(-1).options.body).requestId,request.requestId);f.close();
});


test('An explicit stop during admission targets that run even after navigating away',async()=>{
  const f=fixture();await f.settle();const gate=f.delayStart();f.api.setDraft('马上停止');const a=f.api.snapshot().sessionId,starting=f.api.send();await f.settle();
  await f.api.stop();f.api.newConversation();const b=f.api.snapshot().sessionId;gate.resolve();await starting;await f.settle();
  assert.equal(f.saved.get(a).busy,false);assert.equal(f.saved.get(a).messages[1].status,'stopped');assert.equal(f.api.snapshot().sessionId,b);
  assert.equal(f.calls.filter(call=>call.path==='/api/cancel').length,1);f.close();
});

test('A delayed stop response cannot overwrite or stop the next run',async()=>{
  const f=fixture();await f.settle();f.api.setDraft('第一轮');await f.api.send();await f.settle();const id=f.api.snapshot().sessionId,oldRun=f.api.snapshot().runId;
  const gate=f.delayCancel(),stopping=f.api.stop();await f.settle();assert.equal(f.api.snapshot().responding,false);
  f.api.setDraft('第二轮');await f.api.send();await f.settle();const newRun=f.api.snapshot().runId;advance(f,id,'第二轮持续回复');await f.settle();
  gate.resolve();await stopping;await f.settle();assert.notEqual(newRun,oldRun);assert.equal(f.api.snapshot().runId,newRun);assert.equal(f.api.snapshot().messages[3].content,'第二轮持续回复');assert.equal(f.api.snapshot().responding,true);f.close();
});

test('search preference is per conversation and frozen before admission',async()=>{
  const f=fixture();await f.settle();const a=f.api.snapshot().sessionId;assert.equal(f.api.snapshot().searchEnabled,false);
  f.api.setSearchEnabled(true);const gate=f.delayStart();f.api.setDraft('联网 A');const sending=f.api.send();await f.settle();f.api.setSearchEnabled(false);
  const request=JSON.parse(f.calls.find(call=>call.path==='/api/runs').options.body);assert.equal(request.searchEnabled,true);
  f.api.newConversation();const b=f.api.snapshot().sessionId;assert.equal(f.api.snapshot().searchEnabled,false);f.api.setSearchEnabled(true);gate.resolve();await sending;await f.settle();
  await f.api.openConversation(a);await f.settle();assert.equal(f.api.snapshot().searchEnabled,false);await f.api.stop();
  f.api.newConversation();assert.equal(f.api.snapshot().searchEnabled,false);
  const stored=JSON.parse(f.storage.get('nezuko-search-settings'));assert.equal(stored[a],false);assert.equal(stored[b],true);f.close();
});

test('unknown search admission retry retains the original flag despite editing the next-turn switch',async()=>{
  const f=fixture();await f.settle();f.api.setSearchEnabled(true);f.failures.push(new TypeError('Failed to fetch'));f.api.setDraft('请联网核实');await f.api.send();await f.settle();
  const first=JSON.parse(f.calls.find(call=>call.path==='/api/runs').options.body);f.api.setSearchEnabled(false);await f.api.retry('请联网核实',first.requestId);await f.settle();
  const second=JSON.parse(f.calls.filter(call=>call.path==='/api/runs').at(-1).options.body);assert.equal(second.requestId,first.requestId);assert.equal(second.searchEnabled,true);assert.equal(f.api.snapshot().searchEnabled,false);f.close();
});

test('Nezuko stream follows only until a user scrolls away, then resumes on bottom or a new turn',async()=>{
  const id='c_scroll_fixture_000001',f=fixture({saved:new Map([[id,savedView(id,[{input:'长回复',output:'第一段'}],true)]])});
  await f.settle();await f.api.openConversation(id);await f.settle();f.flushFrames();
  const messages=f.element('#messages');messages.scrollHeight=1000;messages.clientHeight=200;messages.scrollTop=800;
  f.api.setDraft('保留的草稿'); // This queues an automatic scroll while still following.
  messages.dispatchEvent({type:'wheel',deltaY:-120,deltaX:0});messages.scrollTop=500;messages.dispatchEvent({type:'scroll'});
  f.flushFrames();assert.equal(messages.scrollTop,500,'an earlier queued frame must not undo manual wheel-up');
  messages.scrollHeight=1300;advance(f,id,'第一段\n第二段仍在流式生成');await f.settle();f.flushFrames();
  assert.equal(messages.scrollTop,500,'new streamed content must not yank an earlier reading position to bottom');

  messages.scrollTop=1060;messages.dispatchEvent({type:'wheel',deltaY:120,deltaX:0});messages.dispatchEvent({type:'scroll'});
  messages.scrollHeight=1600;advance(f,id,'第一段\n第二段\n第三段');await f.settle();f.flushFrames();
  assert.equal(messages.scrollTop,1600,'manual return near bottom re-enables following');
  messages.dispatchEvent({type:'wheel',deltaY:-120,deltaX:0});messages.scrollTop=700;messages.dispatchEvent({type:'scroll'});
  advance(f,id,'第一段\n第二段\n第三段\n完成',{terminal:true});await f.settle();f.flushFrames();
  assert.equal(messages.scrollTop,700,'completion must not reset a deliberate reading position');
  f.api.setDraft('下一轮');await f.api.send();await f.settle();f.flushFrames();
  assert.equal(messages.scrollTop,messages.scrollHeight,'sending a new turn opts back into following');
  assert.equal(f.chats(),1);assert.equal(f.calls.filter(call=>call.path==='/api/cancel').length,0);f.close();
});

test('Attachments upload through the local service, travel with the message, survive a refresh, and are cleared after sending', async () => {
  const f = fixture(); await f.settle();
  await f.api.addFiles([{ name: '参考图.png', type: 'image/png', size: 1234 }]); await f.settle();
  assert.equal(f.api.snapshot().attachments.length, 1); assert.equal(f.api.snapshot().attachments[0].name, '参考图.png'); assert.equal(f.api.snapshot().uploading, 0);
  assert.equal(f.element('#send').disabled, false, 'an attachment alone enables sending');
  assert.equal(f.element('#attachment-strip').hidden, false);
  assert.equal(f.element('#attachment-strip').children[0].dataset.id, 'a'.repeat(64) + '.png');
  const upload = f.calls.find(call => call.path === '/api/uploads');
  assert.equal(upload.options.headers['X-Nezuko-Token'], 'test-token'); assert.equal(upload.options.headers['Content-Type'], 'image/png');
  const reopened = fixture({ storage: f.storage }); await reopened.settle();
  assert.equal(reopened.api.snapshot().attachments.length, 1, 'pending attachments survive a refresh');
  assert.equal(reopened.element('#attachment-strip').hidden, false);
  assert.doesNotMatch([...f.storage.values()].join('\n'), /base64|data:image/, 'local storage keeps references only');
  await assert.rejects(f.api.addFiles([{ name: 'program.exe', type: 'application/x-msdownload', size: 10 }]), /只支持/);
  await assert.rejects(f.api.addFiles([{ name: 'big.png', type: 'image/png', size: 21 * 1024 * 1024 }]), /上限/);
  assert.equal(f.api.snapshot().attachments.length, 1, 'rejected files are not added');
  await f.api.send(); await f.settle();
  const body = JSON.parse(f.calls.find(call => call.path === '/api/runs').options.body);
  assert.deepEqual(body.attachments, [{ id: 'a'.repeat(64) + '.png', name: '参考图.png' }]); assert.equal(body.message, '请查看附件。');
  assert.equal(f.api.snapshot().attachments.length, 0, 'sent attachments leave the strip');
  assert.equal(f.element('#attachment-strip').hidden, true);
  const user = f.api.snapshot().messages[0];
  assert.equal(user.content, '请查看附件。');
  assert.equal(user.structuredContent.find(block => block.type === 'attachment').ref, 'upload:' + 'a'.repeat(64) + '.png');
  assert.match(f.api.attachmentUrl(body.attachments[0].id), /^\/api\/uploads\/a{64}\.png$/);
  f.api.newConversation(); await f.settle();
  assert.equal(f.api.snapshot().attachments.length, 0, 'a new conversation starts without pending attachments');
  await f.api.addFiles([{ name: 'again.png', type: 'image/png', size: 10 }]); await f.settle();
  f.api.removeAttachment('a'.repeat(64) + '.png'); await f.settle();
  assert.equal(f.api.snapshot().attachments.length, 0, 'removal clears the pending attachment');
  assert.equal(f.element('#attachment-strip').hidden, true);
  f.close();
});

test('Retrying a saved failed run or an uncertain admission resends the original attachments', async () => {
  const f = fixture(); await f.settle();
  await f.api.addFiles([{ name: '参考图.png', type: 'image/png', size: 10 }]); f.api.setDraft('这张图是什么'); await f.api.send(); await f.settle();
  const id = f.api.snapshot().sessionId, first = JSON.parse(f.calls.find(call => call.path === '/api/runs').options.body);
  assert.equal(first.message, '这张图是什么'); assert.equal(first.attachments.length, 1);
  advance(f, id, '失败之前的部分', { terminal: true, status: 'error' }); await f.settle();
  await f.api.retry('这张图是什么', first.requestId); await f.settle();
  const requests = f.calls.filter(call => call.path === '/api/runs').map(call => JSON.parse(call.options.body));
  assert.equal(requests.length, 2); assert.notEqual(requests[1].requestId, first.requestId);
  assert.deepEqual(requests[1].attachments, first.attachments, 'a new-turn retry carries the saved message attachments');
  assert.equal(f.api.snapshot().attachments.length, 0);
  f.close();
  const g = fixture(); await g.settle(); g.failures.push(new TypeError('Failed to fetch'));
  await g.api.addFiles([{ name: 'x.png', type: 'image/png', size: 10 }]); await g.api.send(); await g.settle();
  const unsure = JSON.parse(g.calls.find(call => call.path === '/api/runs').options.body);
  assert.equal(g.api.snapshot().messages[1].status, 'error');
  await g.api.retry('请查看附件。', unsure.requestId); await g.settle();
  const again = g.calls.filter(call => call.path === '/api/runs').map(call => JSON.parse(call.options.body));
  assert.equal(again.length, 2); assert.equal(again[1].requestId, unsure.requestId); assert.deepEqual(again[1].attachments, unsure.attachments);
  g.close();
});

test('Sending while a reply is streaming stops that run first, then sends the new message', async () => {
  const f = fixture(); await f.settle(); f.api.setDraft('第一轮'); await f.api.send(); await f.settle(); const id = f.api.snapshot().sessionId, firstRun = f.api.snapshot().runId;
  advance(f, id, '第一轮的部分回复'); await f.settle();
  assert.equal(f.element('#stop-run').hidden, false, 'a labelled stop button appears while streaming');
  assert.equal(f.element('#send').disabled, true, 'nothing to send yet');
  assert.equal(f.element('#send').getAttribute('aria-label'), '发送消息', 'the send button never turns into a stop button');
  assert.equal(f.element('#interrupt-hint').hidden, true);
  assert.equal(JSON.parse(f.calls.find(call => call.path === '/api/runs').options.body).steer, undefined, 'an ordinary send carries no steer field');
  f.api.setDraft('第二轮'); await f.settle();
  assert.equal(f.element('#send').disabled, false, 'typing during streaming keeps send available');
  assert.equal(f.element('#interrupt-hint').hidden, false); assert.match(f.element('#interrupt-hint').textContent, /打断当前回复/);
  await f.api.send(); await f.settle();
  const cancel = JSON.parse(f.calls.find(call => call.path === '/api/cancel').options.body); assert.equal(cancel.runId, firstRun); assert.equal(cancel.sessionId, id);
  assert.equal(f.chats(), 2, 'the new message went out after the stop');
  const messages = f.api.snapshot().messages; assert.equal(messages.length, 4); assert.equal(messages[1].status, 'stopped'); assert.equal(messages[2].content, '第二轮');
  const second = JSON.parse(f.calls.filter(call => call.path === '/api/runs').at(-1).options.body);
  assert.deepEqual(second.steer, { runId: firstRun }, 'the interrupted run is named so the service can quote what was already said');
  assert.ok(messages[2].structuredContent.some(block => block.type === 'steer'), 'the guiding message carries a steer marker for the page label');
  const guiding = f.element('#messages').children[2];
  assert.ok(guiding.classList.contains('steered')); assert.equal(guiding.children[0].textContent, '你 · 打断引导');
  assert.equal(f.element('#messages').children[0].children[0].textContent, '你', 'ordinary user messages keep the plain label');
  assert.ok(!f.element('#messages').children[0].classList.contains('steered'));
  assert.equal(f.element('#stop-run').hidden, false, 'the new run is streaming now');
  assert.equal(f.element('#interrupt-hint').hidden, true, 'the hint goes away once the draft is sent');
  f.api.setDraft(''); await f.settle(); assert.equal(f.element('#send').disabled, true, 'an empty draft while streaming leaves only the stop button');
  f.api.newConversation(); await f.settle(); assert.equal(f.element('#stop-run').hidden, true, 'a new conversation shows no stop button for the background run');
  await f.api.openConversation(id); await f.settle(); assert.equal(f.element('#stop-run').hidden, false, 'returning shows the stop button for the still-running reply');
  await f.api.stop(); await f.settle(); assert.equal(f.element('#stop-run').hidden, true); assert.equal(f.api.snapshot().messages[3].status, 'stopped');
  assert.equal(f.calls.filter(call => call.path === '/api/cancel').length, 2); assert.equal(f.chats(), 2);
  f.close();
});

test('Tool calls recorded on a reply render as a panel with args, progress, result and file references', async () => {
  const id = 'c_tools_fixture_000001', view = savedView(id, [{ input: '请调用工具', output: '工具返回：收到：探针' }]);
  view.messages[1].tools = [{ id: 'call_1', name: 'echo_probe', label: '回声探针', status: 'done', args: '{"text":"探针"}', progress: '处理中 1/2', result: '收到：探针', refs: ['upload:' + 'b'.repeat(64) + '.png', 'C:\\jobs\\demo\\report.md'] }, { id: 'call_2', name: 'broken', status: 'error', error: '工具执行失败' }];
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const reply = f.element('#messages').children[1];
  const toolsBox = reply.children.find(node => node.className === 'message-tools');
  assert.ok(toolsBox && !toolsBox.hidden, 'the reply shows a tools box');
  const userBox = f.element('#messages').children[0].children.find(node => node.className === 'message-tools');
  assert.equal(userBox.hidden, true, 'messages without tools show no panel');
  const panel = toolsBox.children[0]; assert.equal(panel.dataset.status, 'done'); assert.equal(panel.open, false, 'a finished call starts collapsed');
  assert.equal(panel.children[0].textContent, '工具 · 回声探针 · 已完成');
  const rows = panel.children[1].children.map(row => [row.children[0].textContent, row.children[1].textContent]);
  assert.deepEqual(rows.slice(0, 3), [['参数', '{"text":"探针"}'], ['进度', '处理中 1/2'], ['结果', '收到：探针']]);
  const files = panel.children[1].children.find(row => row.children[0].textContent === '文件').children[1];
  assert.equal(files.children[0].href, '/api/uploads/' + 'b'.repeat(64) + '.png');
  assert.equal(files.children[1].textContent, 'C:\\jobs\\demo\\report.md');
  const failed = toolsBox.children[1]; assert.equal(failed.dataset.status, 'error'); assert.equal(failed.open, true, 'a failed call opens by itself');
  assert.equal(failed.children[0].textContent, '工具 · broken · 失败');
  assert.equal(f.api.snapshot().messages[1].tools.length, 2, 'tool data travels in the snapshot');
  f.close();
});

// ---- F1：历史列表的删除、改名和搜索 ----
const find = (node, className) => { for (const child of node.children) { if (child.classList.contains(className)) return child; const inner = find(child, className); if (inner) return inner; } return null; };
const rowOf = (f, id) => f.element('#history-list').children.find(node => node.classList.contains('history-row') && node.dataset.sessionId === id);
const click = node => node.dispatchEvent({ type: 'click' });
const posts = (f, route) => f.calls.filter(call => call.path === route);
function historyFixture(extra = {}) {
  const a = 'c_history_fixture_0001', b = 'c_history_fixture_0002';
  const f = fixture({ saved: new Map([[a, savedView(a, [{ input: '樱花笔记', output: '春天适合看樱花' }])], [b, savedView(b, [{ input: '旅行计划', output: '先订车票，再看樱花' }])]]), ...extra });
  return { f, a, b };
}

test('Deleting the open conversation clears every trace of it on the page and returns to a new conversation', async () => {
  const { f, a, b } = historyFixture(); await f.settle(); await f.api.openConversation(a); await f.settle();
  f.api.setSearchEnabled(true); await f.api.addFiles([{ name: '图.png', type: 'image/png', size: 10 }]); f.api.setDraft('A 的草稿'); await f.settle();
  for (const key of ['nezuko-conversation-drafts', 'nezuko-conversation-attachments', 'nezuko-search-settings', 'nezuko-active-conversation']) assert.ok(String(f.storage.get(key)).includes(a), key + ' holds the conversation before the delete');
  const result = await f.api.deleteConversation(a); await f.settle();
  assert.equal(result.deleted, true);
  const request = posts(f, '/api/sessions/delete')[0]; assert.equal(request.options.method, 'POST'); assert.equal(request.options.headers['X-Nezuko-Token'], 'test-token'); assert.deepEqual(JSON.parse(request.options.body), { sessionId: a });
  const after = f.api.snapshot();
  assert.notEqual(after.sessionId, a); assert.equal(after.messages.length, 0); assert.equal(after.draft, ''); assert.equal(after.attachments.length, 0); assert.equal(after.searchEnabled, false); assert.equal(after.title, '');
  assert.equal(f.element('#welcome').hidden, false); assert.equal(f.element('#conversation').hidden, true);
  assert.deepEqual(after.historyItems.map(item => item.id), [b]); assert.equal(rowOf(f, a), undefined); assert.ok(rowOf(f, b));
  for (const key of ['nezuko-conversation-drafts', 'nezuko-conversation-attachments', 'nezuko-search-settings', 'nezuko-active-conversation', 'nezuko-home-session']) assert.ok(!String(f.storage.get(key) ?? '').includes(a), key + ' no longer mentions the deleted conversation');
  await f.api.loadHistory(false, true); await f.settle(); assert.deepEqual(f.api.snapshot().historyItems.map(item => item.id), [b], 'a background refresh does not bring it back');
  const reloaded = fixture({ storage: f.storage, saved: f.saved }); await reloaded.settle();
  assert.notEqual(reloaded.api.snapshot().sessionId, a); assert.equal(reloaded.api.snapshot().messages.length, 0); assert.equal(reloaded.calls.filter(call => call.path.startsWith('/api/sessions/' + a)).length, 0, 'a reload does not try to open the deleted conversation');
  assert.equal(f.warnings.length, 0); f.close(); reloaded.close();
});

test('Deleting another conversation keeps the open one; a refused delete is reported inside the sidebar', async () => {
  const { f, a, b } = historyFixture(); await f.settle(); await f.api.openConversation(a); await f.settle(); f.api.setDraft('还在写');
  const statusBefore = f.api.snapshot().statusText;
  f.sidebarFailures.push({ status: 409, error: '这段对话正在回复，请先停止或等待完成后再删除。', code: 'RUN_ACTIVE' });
  await assert.rejects(f.api.deleteConversation(b), /正在回复/); await f.settle();
  assert.equal(f.element('#history-notice').hidden, false); assert.match(f.element('#history-notice').textContent, /正在回复/); assert.match(f.api.snapshot().historyNotice, /正在回复/);
  assert.equal(f.api.snapshot().statusText, statusBefore, 'the status line is not used for sidebar errors');
  assert.ok(rowOf(f, b), 'the conversation stays in the list'); assert.ok(f.saved.has(b));
  await f.api.deleteConversation(b); await f.settle();
  assert.equal(f.element('#history-notice').hidden, true, 'the next successful action clears the notice');
  assert.equal(f.api.snapshot().sessionId, a); assert.equal(f.api.snapshot().draft, '还在写'); assert.equal(f.api.snapshot().messages.length, 2);
  assert.deepEqual(f.api.snapshot().historyItems.map(item => item.id), [a]); assert.equal(rowOf(f, a).dataset.current, 'true');
  assert.equal((await f.api.deleteConversation(b)).deleted, false, 'deleting again is harmless');
  f.close();
});

test('The inline delete confirmation takes two steps, survives a list rebuild and shows a failure in its own row', async () => {
  const { f, a, b } = historyFixture(); await f.settle();
  click(find(rowOf(f, b), 'history-delete'));
  let row = rowOf(f, b); assert.equal(row.dataset.mode, 'confirm'); assert.match(find(row, 'history-confirm-text').textContent, /删除「旅行计划」？删除后无法恢复。/);
  assert.equal(posts(f, '/api/sessions/delete').length, 0, 'the first click only asks'); assert.equal(JSON.stringify(f.api.snapshot().historyEdit), JSON.stringify({ id: b, mode: 'confirm', value: '旅行计划', busy: false, error: '', armed: false }));
  await f.api.loadHistory(false, true); await f.settle();
  assert.equal(rowOf(f, b), row, 'the periodic rebuild keeps the very same row'); assert.equal(f.element('#history-list').children.filter(node => node.dataset.sessionId === b).length, 1);
  click(find(row, 'history-confirm-cancel')); assert.equal(rowOf(f, b).dataset.mode, undefined); assert.equal(f.api.snapshot().historyEdit, null); assert.equal(posts(f, '/api/sessions/delete').length, 0);
  click(find(rowOf(f, b), 'history-delete')); row = rowOf(f, b);
  assert.equal(find(row, 'history-confirm-delete').disabled, true, 'the red button is not armed yet, so a double click on the bin cannot delete'); click(find(row, 'history-confirm-delete')); await f.settle(); assert.equal(posts(f, '/api/sessions/delete').length, 0);
  assert.equal(row.children.at(-2).children[0], find(row, 'history-confirm-delete'), 'the red button is on the left, away from where the bin was');
  await f.timer(450); await f.timer(450); assert.equal(find(row, 'history-confirm-delete').disabled, false, 'armed after the delay (the first timer belonged to the cancelled confirmation)');
  f.sidebarFailures.push({ status: 503, error: 'Pi 原生会话暂时无法删除，对话已保留，请稍后重试。' });
  click(find(row, 'history-confirm-delete')); assert.equal(find(row, 'history-confirm-delete').disabled, true, 'buttons are disabled while the request runs'); await f.settle();
  assert.equal(rowOf(f, b), row); assert.equal(find(row, 'history-row-error').hidden, false); assert.match(find(row, 'history-row-error').textContent, /暂时无法删除/); assert.equal(find(row, 'history-confirm-delete').disabled, false);
  f.sidebarFailures.push({ network: true }); click(find(row, 'history-confirm-delete')); await f.settle();
  assert.equal(find(row, 'history-row-error').textContent, '无法连接本地服务，请确认它仍在运行。', 'a connection problem is explained in Chinese, not with the browser text');
  click(find(row, 'history-confirm-delete')); await f.settle();
  assert.equal(rowOf(f, b), undefined); assert.equal(posts(f, '/api/sessions/delete').length, 3); assert.ok(rowOf(f, a)); assert.equal(f.api.snapshot().historyEdit, null);
  // Escape leaves the confirmation before it closes anything else.
  click(find(rowOf(f, a), 'history-delete')); f.window.dispatchEvent({ type: 'keydown', key: 'Escape' }); assert.equal(f.api.snapshot().historyEdit, null); assert.equal(rowOf(f, a).dataset.mode, undefined);
  f.close();
});

test('Inline rename keeps the typed text through a list rebuild, validates, saves and updates the open title', async () => {
  const { f, a, b } = historyFixture(); await f.settle(); await f.api.openConversation(a); await f.settle();
  click(find(rowOf(f, a), 'history-rename'));
  const row = rowOf(f, a), input = find(row, 'history-rename-input'); assert.equal(row.dataset.mode, 'rename'); assert.equal(input.value, '樱花笔记');
  input.value = '  春天的樱花  '; input.dispatchEvent({ type: 'input' }); assert.equal(f.api.snapshot().historyEdit.value, '  春天的樱花  ');
  await f.api.loadHistory(false, true); await f.settle();
  assert.equal(rowOf(f, a), row, 'the row being edited is not rebuilt'); assert.equal(find(row, 'history-rename-input'), input); assert.equal(input.value, '  春天的樱花  ');
  input.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} }); await f.settle();
  const request = posts(f, '/api/sessions/rename')[0]; assert.deepEqual(JSON.parse(request.options.body), { sessionId: a, title: '春天的樱花' }); assert.equal(request.options.headers['X-Nezuko-Token'], 'test-token');
  assert.equal(find(rowOf(f, a), 'history-entry-title').textContent, '春天的樱花'); assert.equal(f.api.snapshot().title, '春天的樱花'); assert.equal(f.element('#session-title').textContent, '春天的樱花'); assert.equal(f.api.snapshot().historyEdit, null);
  assert.deepEqual(f.api.snapshot().historyItems.map(item => item.id), [a, b], 'the order does not change');
  // An empty title never reaches the server; the message appears in the row.
  click(find(rowOf(f, b), 'history-rename')); let editing = rowOf(f, b); find(editing, 'history-rename-input').value = '   '; find(editing, 'history-rename-input').dispatchEvent({ type: 'input' });
  click(find(editing, 'history-rename-save')); await f.settle();
  assert.equal(posts(f, '/api/sessions/rename').length, 1); assert.match(find(editing, 'history-row-error').textContent, /标题不能为空/);
  find(editing, 'history-rename-input').value = '字'.repeat(81); find(editing, 'history-rename-input').dispatchEvent({ type: 'input' }); assert.equal(find(editing, 'history-row-error').hidden, true, 'typing clears the message');
  click(find(editing, 'history-rename-save')); await f.settle(); assert.match(find(editing, 'history-row-error').textContent, /最多 80 个字/); assert.equal(posts(f, '/api/sessions/rename').length, 1);
  // A server refusal stays in the row and the text is kept.
  find(editing, 'history-rename-input').value = '新的旅行计划'; find(editing, 'history-rename-input').dispatchEvent({ type: 'input' });
  f.sidebarFailures.push({ status: 503, error: 'Pi 原生会话暂不可用，暂时无法修改标题。' }); click(find(editing, 'history-rename-save')); await f.settle();
  assert.equal(rowOf(f, b), editing); assert.match(find(editing, 'history-row-error').textContent, /暂时无法修改标题/); assert.equal(find(editing, 'history-rename-input').value, '新的旅行计划'); assert.equal(find(editing, 'history-rename-input').disabled, false);
  f.window.dispatchEvent({ type: 'keydown', key: 'Escape' }); assert.equal(f.api.snapshot().historyEdit, null); assert.equal(find(rowOf(f, b), 'history-entry-title').textContent, '旅行计划');
  // The API method validates the same way and reports inside the sidebar.
  await assert.rejects(f.api.renameConversation(b, 'a\nb'), /不能包含换行/); assert.match(f.element('#history-notice').textContent, /不能包含换行/);
  assert.equal((await f.api.renameConversation(b, ' 改好的名字 ')).title, '改好的名字'); assert.equal(f.element('#history-notice').hidden, true);
  assert.equal(f.saved.get(b).conversation.title, '改好的名字'); assert.equal(f.api.snapshot().title, '春天的樱花', 'renaming another conversation leaves the open title alone');
  // Going to another conversation, or starting a new one, ends an inline edit.
  click(find(rowOf(f, a), 'history-rename')); assert.equal(f.api.snapshot().historyEdit.id, a); await f.api.openConversation(b); await f.settle(); assert.equal(f.api.snapshot().historyEdit, null); assert.equal(rowOf(f, a).dataset.mode, undefined);
  click(find(rowOf(f, a), 'history-delete')); f.api.newConversation(); await f.settle(); assert.equal(f.api.snapshot().historyEdit, null);
  f.close();
});

test('History search replaces the list with matches and snippets, ignores stale answers and clearing restores the list', async () => {
  const { f, a, b } = historyFixture(); await f.settle();
  const results = await f.api.searchHistory('樱花'); await f.settle();
  assert.deepEqual(results.map(item => [item.id, item.match]), [[a, 'both'], [b, 'message']]);
  assert.equal(posts(f, '/api/sessions?q=' + encodeURIComponent('樱花')).length, 1);
  assert.equal(f.element('#history-search').value, '樱花'); assert.equal(f.element('#history-search-clear').hidden, false); assert.equal(f.element('#history-heading').textContent, '搜索结果'); assert.equal(f.element('#history-more').hidden, true);
  assert.equal(find(rowOf(f, b), 'history-entry-preview').textContent, '祢豆子：先订车票，再看樱花'); assert.equal(find(find(rowOf(f, b), 'history-entry-preview'), 'history-hit').textContent, '樱花');
  assert.equal(find(find(rowOf(f, a), 'history-entry-title'), 'history-hit').textContent, '樱花'); assert.equal(find(find(rowOf(f, b), 'history-entry-title'), 'history-hit'), null);
  assert.deepEqual(f.api.snapshot().historySearch.results.map(item => item.id), [a, b]); assert.equal(f.api.snapshot().historySearch.query, '樱花');
  await f.api.loadHistory(false, true); await f.settle(); assert.equal(f.element('#history-list').children.filter(node => node.classList.contains('history-row')).length, 2, 'the periodic refresh keeps showing the results');
  // Typing waits 300 ms; an older answer that arrives late is dropped.
  const slow = f.delaySearch(); f.element('#history-search').value = '车票'; f.element('#history-search').dispatchEvent({ type: 'input' }); assert.equal(posts(f, '/api/sessions?q=' + encodeURIComponent('车票')).length, 0);
  await f.timer(300); assert.equal(posts(f, '/api/sessions?q=' + encodeURIComponent('车票')).length, 1);
  f.element('#history-search').value = '不存在'; f.element('#history-search').dispatchEvent({ type: 'input' }); await f.timer(300); await f.settle();
  assert.equal(f.api.snapshot().historySearch.results.length, 0); assert.equal(f.element('#history-empty').hidden, false); assert.match(f.element('#history-empty').textContent, /没有找到包含「不存在」的对话/);
  slow.resolve(); await f.settle(); assert.equal(f.api.snapshot().historySearch.results.length, 0, 'the late answer for the older query is ignored'); assert.equal(f.api.snapshot().historySearch.query, '不存在');
  // Rename and delete work on results; a failed search is reported inside the sidebar.
  await f.api.searchHistory('樱花'); await f.settle(); await f.api.deleteConversation(b); await f.settle(); assert.deepEqual(f.api.snapshot().historySearch.results.map(item => item.id), [a]);
  f.sidebarFailures.push({ status: 500, error: '应用历史暂时无法读写，请检查磁盘空间或重启服务。' }); await f.api.searchHistory('笔记'); await f.settle(); assert.match(f.element('#history-notice').textContent, /暂时无法读写/);
  f.sidebarFailures.push({ network: true }); await f.api.searchHistory('樱花'); await f.settle(); assert.equal(f.element('#history-notice').textContent, '搜索没有完成，请确认本地服务仍在运行。'); assert.equal(f.api.snapshot().historySearch.loading, false);
  await assert.rejects(f.api.searchHistory('长'.repeat(65)), /最多 64 个字/);
  await f.api.searchHistory(''); await f.settle();
  assert.equal(f.api.snapshot().historySearch.results, null); assert.equal(f.element('#history-heading').textContent, '最近对话'); assert.equal(f.element('#history-search-clear').hidden, true); assert.equal(f.element('#history-notice').hidden, true);
  assert.deepEqual(f.element('#history-list').children.filter(node => node.classList.contains('history-row')).map(node => node.dataset.sessionId), [a]);
  f.close();
});

test('Opening a conversation that was deleted elsewhere drops it from this page', async () => {
  const { f, a, b } = historyFixture(); await f.settle();
  f.saved.delete(b); f.missing.add(b);
  await f.api.openConversation(b); await f.settle();
  assert.notEqual(f.api.snapshot().sessionId, b); assert.equal(rowOf(f, b), undefined); assert.match(f.api.snapshot().statusText, /已不存在/); assert.equal(f.storage.get('nezuko-active-conversation') ?? null, null);
  f.close();
});

// ---- 重新生成和编辑已发消息 ----
// 页面代码跑在独立的 vm 环境里，它创建的数组和对象要先转成本环境的值才能做严格比较。
const shot = f => JSON.parse(JSON.stringify(f.api.snapshot()));
const messageNode = (f, id) => f.element('#messages').children.find(node => node.dataset.messageId === id);
const runBodies = f => f.calls.filter(call => call.path === '/api/runs').map(call => JSON.parse(call.options.body));
const key = (name, extra = {}) => ({ type: 'keydown', key: name, preventDefault() {}, ...extra });
function turnsFixture(turns = [{ input: '第一问', output: '第一答' }, { input: '第二问', output: '第二答' }, { input: '第三问', output: '第三答' }]) {
  const id = 'c_turns_fixture_0001', f = fixture({ saved: new Map([[id, savedView(id, turns)]]) });
  return { f, id };
}

test('Regenerate is offered on the last reply only and replaces that turn with a new request', async () => {
  const { f, id } = turnsFixture(); await f.settle(); await f.api.openConversation(id); await f.settle();
  assert.deepEqual(['assistant_0', 'assistant_1', 'assistant_2'].map(row => messageNode(f, row).turnButton.hidden), [true, true, false]);
  assert.deepEqual(['user_0', 'user_1', 'user_2'].map(row => messageNode(f, row).turnButton.hidden), [false, false, false]);
  assert.match(messageNode(f, 'assistant_2').turnButton.className, /message-regenerate/); assert.match(messageNode(f, 'user_0').turnButton.className, /message-edit-start/);
  messageNode(f, 'assistant_2').turnButton.dispatchEvent({ type: 'click' }); await f.settle();
  const [body] = runBodies(f);
  assert.equal(body.message, '第三问'); assert.deepEqual(body.replace, { messageId: 'user_2' }); assert.equal(body.sessionId, id); assert.match(body.requestId, /^r_/); assert.equal(body.steer, undefined);
  let state = shot(f);
  assert.deepEqual(state.messages.map(row => row.content), ['第一问', '第一答', '第二问', '第二答', '第三问', '']); assert.equal(state.responding, true);
  assert.equal(messageNode(f, 'user_2'), undefined, 'the replaced rows leave the page'); assert.equal(messageNode(f, 'assistant_2'), undefined);
  assert.ok(f.element('#messages').children.every(node => node.turnButton.hidden), 'no turn action is offered while the reply is generating');
  await assert.rejects(f.api.regenerate(state.messages[3].id), /正在回复/);
  advance(f, id, '新的第三答', { terminal: true }); await f.settle();
  state = shot(f); assert.deepEqual(state.messages.map(row => row.content), ['第一问', '第一答', '第二问', '第二答', '第三问', '新的第三答']);
  assert.equal(messageNode(f, state.messages[5].id).turnButton.hidden, false); assert.equal(messageNode(f, 'assistant_1').turnButton.hidden, true);
  assert.equal(f.chats(), 1); assert.equal(f.warnings.length, 0); f.close();
});

test('Editing a sent message happens inside its bubble and discards the later turns on send', async () => {
  const { f, id } = turnsFixture(); await f.settle(); await f.api.openConversation(id); await f.settle();
  messageNode(f, 'user_1').turnButton.dispatchEvent({ type: 'click' }); await f.settle();
  const node = messageNode(f, 'user_1'), parts = node.editBox.parts;
  assert.deepEqual(shot(f).messageEdit, { id: 'user_1', value: '第二问', busy: false, error: '' });
  assert.ok(node.classList.contains('editing')); assert.equal(parts.input.value, '第二问'); assert.match(parts.hint.textContent, /之后的 1 轮对话会被新的回复取代/);
  assert.ok(f.element('#messages').children.every(item => item.turnButton.hidden), 'other turn actions hide while one message is being edited');
  // 对话重新渲染（比如收到一次快照）时，输入到一半的内容和编辑框都保留。
  parts.input.value = '改过的第二问'; parts.input.dispatchEvent({ type: 'input' }); await f.settle();
  f.update(id, JSON.parse(JSON.stringify(f.saved.get(id)))); await f.api.openConversation(id, true); await f.settle();
  assert.equal(messageNode(f, 'user_1').editBox, node.editBox); assert.equal(shot(f).messageEdit.value, '改过的第二问');
  // 空内容不能发，错误显示在编辑框里。
  parts.input.value = '   '; parts.input.dispatchEvent({ type: 'input' }); await f.settle(); assert.equal(parts.confirm.disabled, true);
  parts.input.dispatchEvent(key('Enter')); await f.settle(); assert.equal(f.chats(), 0); assert.match(parts.error.textContent, /不能为空/); assert.equal(parts.error.hidden, false);
  parts.input.value = '改过的第二问'; parts.input.dispatchEvent({ type: 'input' }); await f.settle(); assert.equal(parts.error.hidden, true);
  parts.input.dispatchEvent(key('Enter', { shiftKey: true })); parts.input.dispatchEvent(key('Enter', { isComposing: true })); await f.settle(); assert.equal(f.chats(), 0, 'Shift+Enter and composition do not send');
  parts.input.dispatchEvent(key('Enter')); await f.settle();
  const [body] = runBodies(f); assert.equal(body.message, '改过的第二问'); assert.deepEqual(body.replace, { messageId: 'user_1' });
  const state = shot(f); assert.equal(state.messageEdit, null);
  assert.deepEqual(state.messages.map(row => row.content), ['第一问', '第一答', '改过的第二问', '']);
  assert.equal(messageNode(f, 'user_2'), undefined); assert.equal(messageNode(f, 'user_1'), undefined);
  advance(f, id, '新的第二答', { terminal: true }); await f.settle();
  assert.deepEqual(shot(f).messages.map(row => row.content), ['第一问', '第一答', '改过的第二问', '新的第二答']);
  // 取消：Esc 或取消按钮，什么都不发。
  assert.equal(f.api.beginMessageEdit('user_0'), true); await f.settle(); messageNode(f, 'user_0').editBox.parts.input.dispatchEvent(key('Escape')); await f.settle();
  assert.equal(shot(f).messageEdit, null); assert.equal(messageNode(f, 'user_0').editBox, null); assert.ok(!messageNode(f, 'user_0').classList.contains('editing')); assert.equal(messageNode(f, 'user_0').turnButton.hidden, false);
  assert.equal(f.chats(), 1); assert.equal(f.warnings.length, 0); f.close();
});

test('A refused replace restores the conversation from the service and reports the reason', async () => {
  const { f, id } = turnsFixture(); await f.settle(); await f.api.openConversation(id); await f.settle();
  f.failures.push(Object.assign(new Error('Pi 原生会话暂时无法回到这条消息之前，对话没有改动，请稍后重试。'), { status: 503 }));
  const result = await f.api.editMessage('user_0', '换一个问题'); await f.settle();
  assert.equal(result, null);
  const state = shot(f);
  assert.deepEqual(state.messages.map(row => row.id), ['user_0', 'assistant_0', 'user_1', 'assistant_1', 'user_2', 'assistant_2'], 'nothing is lost on the page');
  assert.equal(state.responding, false); assert.equal(state.statusState, 'error'); assert.match(state.statusText, /对话没有改动/);
  assert.equal(messageNode(f, 'assistant_2').turnButton.hidden, false);
  await f.api.regenerate('user_2'); await f.settle(); assert.deepEqual(runBodies(f).at(-1).replace, { messageId: 'user_2' }, 'the user message id works for regenerate as well');
  f.close();
});

test('A replaced turn keeps the original attachments and search setting, and drops the steer mark', async () => {
  const id = 'c_turns_fixture_0002', view = savedView(id, [{ input: '看这张图', output: '是一只猫' }]);
  view.messages[0].structuredContent = [{ type: 'text', text: '看这张图' }, { type: 'steer', runId: 'run_before', partial: '半截' }, { type: 'attachment', ref: 'upload:' + 'b'.repeat(64) + '.png', name: '猫.png', mimeType: 'image/png' }];
  view.messages[1].search = { enabled: true, status: 'done', occurred: false, requests: 0, sources: [], citations: [], calls: [] };
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  await f.api.addFiles([{ name: '草稿里的图.png', type: 'image/png', size: 10 }]); f.api.setDraft('还没发的草稿'); await f.settle();
  await f.api.editMessage('user_0', '这张图里是什么动物'); await f.settle();
  const [body] = runBodies(f);
  assert.deepEqual(body.attachments, [{ id: 'b'.repeat(64) + '.png', name: '猫.png' }]); assert.equal(body.searchEnabled, true); assert.equal(body.steer, undefined);
  const state = shot(f);
  assert.equal(state.draft, '还没发的草稿', 'the composer draft is not touched'); assert.equal(state.attachments.length, 1);
  assert.ok(!state.messages[0].structuredContent.some(block => block.type === 'steer'));
  f.close();
});

test('Turn actions are unavailable for unsaved rows and unknown messages', async () => {
  const f = fixture(); await f.settle(); const gate = f.delayStart();
  f.api.setDraft('还在接收'); const sending = f.api.send(); await f.settle();
  const local = shot(f).messages[0]; assert.match(local.id, /^local_/);
  assert.equal(f.api.beginMessageEdit(local.id), false); assert.equal(messageNode(f, local.id).turnButton.hidden, true);
  await assert.rejects(f.api.editMessage(local.id, '改'), /正在回复/);
  gate.resolve(); await sending; await f.settle(); advance(f, shot(f).sessionId, '好了', { terminal: true }); await f.settle();
  await assert.rejects(f.api.editMessage('user_missing', '改'), /找不到这条消息/); await assert.rejects(f.api.regenerate('assistant_missing'), /找不到这条消息/);
  assert.equal(f.api.beginMessageEdit('assistant_0'), false, 'only user messages can be edited');
  assert.equal(f.chats(), 1); f.close();
});

// ---- 长对话的上下文 ----
test('Context usage shows next to the status line and a compaction note marks the reply where it happened', async () => {
  const id = 'c_context_fixture_0001', view = savedView(id, [{ input: '第一问', output: '第一答' }, { input: '第二问', output: '第二答' }]);
  view.context = { tokens: 30000, window: 131072, percent: 23, threshold: 114688, compactions: 1, compaction: true };
  view.messages[3].compaction = { reason: 'threshold', tokensBefore: 115000, at: 1, count: 1 };
  // “聊天里显示模型名和上下文用量”打开着：一直显示（关着时的样子见下面“技术信息收起来”那一项）。
  const f = fixture({ saved: new Map([[id, view]]), status: { chatDetails: true } }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const usage = f.element('#context-usage');
  assert.equal(usage.hidden, false); assert.equal(usage.textContent, '上下文 23%'); assert.equal(usage.dataset.level, 'normal');
  assert.match(usage.title, /30,000 \/ 131,072 tokens/); assert.match(usage.title, /已压缩 1 次/); assert.equal(usage.getAttribute('aria-label'), usage.title);
  assert.deepEqual(JSON.parse(JSON.stringify(f.api.snapshot().context)), view.context);
  const note = f.element('#messages').children.find(node => node.dataset.messageId === 'assistant_1').querySelector('.message-compaction');
  assert.equal(note.hidden, false); assert.match(note.textContent, /已把较早的对话整理成摘要/); assert.match(note.title, /115,000/);
  assert.equal(f.element('#messages').children.find(node => node.dataset.messageId === 'assistant_0').querySelector('.message-compaction').hidden, true);
  // 接近阈值变色；溢出重试的说明不同。
  const next = JSON.parse(JSON.stringify(f.saved.get(id))); next.context = { ...next.context, tokens: 100000, percent: 76 }; next.messages[3].compaction = { reason: 'overflow', count: 2 };
  f.update(id, next); await f.api.openConversation(id, true); await f.settle();
  assert.equal(usage.dataset.level, 'near'); assert.equal(usage.textContent, '上下文 76%'); assert.match(note.textContent, /超出了上限.*（本轮 2 次）/);
  // 发送时沿用已有的用量，直到新快照到来。
  f.api.setDraft('第三问'); await f.api.send(); await f.settle(); assert.equal(usage.textContent, '上下文 76%');
  f.api.newConversation(); await f.settle();
  assert.equal(usage.hidden, true); assert.equal(f.api.snapshot().context, null);
  f.close();
});

// ---- 文档附件 ----
test('Documents are picked by extension, shown with a summary, sent by reference, and a cut document is marked in the message', async () => {
  const f = fixture(); await f.settle();
  await f.api.addFiles([{ name: '季度报告.pdf', type: '', size: 2048 }]); await f.settle();
  const [item] = f.api.snapshot().attachments;
  assert.deepEqual(JSON.parse(JSON.stringify(item)), { id: 'b'.repeat(64) + '.pdf', name: '季度报告.pdf', mimeType: 'application/pdf', size: 2048, document: { kind: 'pdf', pages: 3, chars: 12000, totalChars: 12000, truncated: false } });
  assert.equal(f.calls.find(call => call.path === '/api/uploads').options.headers['Content-Type'], 'application/pdf', 'the type comes from the extension when the browser gives none');
  const chip = f.element('#attachment-strip').children[0];
  assert.equal(chip.querySelector('.attachment-icon').textContent, 'PDF'); assert.equal(chip.querySelector('.attachment-meta').textContent, '3 页 · 1.2 万字');
  assert.match(chip.querySelector('.attachment-name').title, /季度报告\.pdf（2 KB，3 页 · 1\.2 万字）/);
  // 旧版 Office 交给本地服务说明原因；不认识的类型在页面上就拒绝。
  const types = [['旧表.xls', ''], ['笔记.md', ''], ['数据.csv', 'application/vnd.ms-excel'], ['演示.pptx', '']].map(([name, type]) => { const call = { name, type, size: 10 }; return call; });
  await f.api.addFiles(types); await f.settle();
  assert.deepEqual(f.calls.filter(call => call.path === '/api/uploads').slice(1).map(call => call.options.headers['Content-Type']), ['application/octet-stream', 'text/plain', 'text/plain', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']);
  for (const id of f.api.snapshot().attachments.map(entry => entry.id).filter(id => id.endsWith('.png'))) f.api.removeAttachment(id);
  f.api.setDraft('总结一下'); await f.api.send(); await f.settle();
  const body = JSON.parse(f.calls.find(call => call.path === '/api/runs').options.body);
  assert.deepEqual(body.attachments, [{ id: 'b'.repeat(64) + '.pdf', name: '季度报告.pdf' }], 'only the reference travels; the text is added by the local service');
  // 服务端写回的附件块带概要；截断时消息里写明只交了多少字。
  const id = f.api.snapshot().sessionId, view = JSON.parse(JSON.stringify(f.saved.get(id)));
  view.messages[0].structuredContent = [{ type: 'text', text: '总结一下' }, { type: 'attachment', ref: 'upload:' + 'b'.repeat(64) + '.pdf', name: '季度报告.pdf', mimeType: 'application/pdf', kind: 'pdf', pages: 3, chars: 6000, totalChars: 12000, truncated: true }];
  view.messages[1].content = '好的'; view.messages[1].status = 'done'; view.busy = false; view.runId = null; f.update(id, view, { terminal: true }); await f.settle();
  const link = f.element('#messages').children[0].querySelector('.message-attachments').children[0];
  assert.match(link.className, /message-document/); assert.match(link.className, /truncated/); assert.equal(link.download, '季度报告.pdf');
  assert.equal(link.querySelector('.message-file-kind').textContent, 'PDF'); assert.equal(link.querySelector('.message-file-meta').textContent, '3 页 · 1.2 万字 · 已截断');
  assert.match(link.title, /只把前 6,000 字交给了模型（原文约 1\.2 万字）/);
  f.close();
});

// ---- 深度思考 ----
test('The thinking switch is per conversation and frozen at send; the thinking panel opens while thinking and folds when the answer starts', async () => {
  const f = fixture(); await f.settle();
  assert.equal(f.api.snapshot().thinkingEnabled, false); assert.equal(f.element('#thinking-toggle').getAttribute('aria-pressed'), 'false');
  f.api.setThinkingEnabled(true); await f.settle();
  const id = f.api.snapshot().sessionId;
  assert.equal(f.api.snapshot().thinkingEnabled, true); assert.equal(f.element('#thinking-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(JSON.parse(f.storage.get('nezuko-thinking-settings'))[id], true);
  f.api.setDraft('想一想再回答'); await f.api.send(); await f.settle();
  assert.equal(JSON.parse(f.calls.find(call => call.path === '/api/runs').options.body).thinking, true);
  const node = () => f.element('#messages').children[1], panel = () => node().querySelector('.message-thinking');
  const label = () => panel().querySelector('.thinking-label').textContent, body = () => panel().querySelector('.thinking-text');
  // 服务端先写进一个空的思考块：显示“正在深度思考…”，没有内容可展开。
  const view = JSON.parse(JSON.stringify(f.saved.get(id))); view.messages[1].thinking = { enabled: true, text: '' }; f.update(id, view); await f.settle();
  assert.equal(panel().hidden, false); assert.equal(label(), '正在深度思考…'); assert.equal(panel().querySelector('.thinking-summary').disabled, true);
  // 思考文字到了、答案还没开始：展开显示。
  view.messages[1].thinking = { enabled: true, text: '先分析问题。', startedAt: 1000 }; f.update(id, view); await f.settle();
  assert.equal(body().hidden, false); assert.equal(body().textContent, '先分析问题。'); assert.equal(panel().querySelector('.thinking-summary').getAttribute('aria-expanded'), 'true');
  // 答案开始：自动收起，显示用时。
  view.messages[1].thinking = { enabled: true, text: '先分析问题。然后回答。', startedAt: 1000, endedAt: 4200 }; view.messages[1].content = '答案开始'; f.update(id, view); await f.settle();
  assert.equal(body().hidden, true); assert.equal(label(), '已深度思考（用时 3 秒）');
  advance(f, id, '完整的答案', { terminal: true }); await f.settle();
  assert.equal(label(), '已深度思考（用时 3 秒）'); assert.equal(body().hidden, true);
  // 手动展开后，之后的重绘保持展开。
  panel().querySelector('.thinking-summary').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(body().hidden, false); assert.equal(body().textContent, '先分析问题。然后回答。');
  await f.api.openConversation(id, true); await f.settle(); assert.equal(body().hidden, false, 'the reader choice survives a rebuild');
  // 关掉开关：下一次发送不带思考。
  f.api.setThinkingEnabled(false); f.api.setDraft('普通问题'); await f.api.send(); await f.settle();
  assert.equal(JSON.parse(f.calls.filter(call => call.path === '/api/runs').at(-1).options.body).thinking, false);
  // 开过思考、却没收到思考过程的回复会说明这一点。
  const later = JSON.parse(JSON.stringify(f.saved.get(id))); later.messages[3].thinking = { enabled: true, text: '' }; later.messages[3].content = '没有思考过程的答案'; later.messages[3].status = 'done'; later.busy = false; later.runId = null; f.update(id, later, { terminal: true }); await f.settle();
  assert.equal(f.element('#messages').children[3].querySelector('.thinking-label').textContent, '已开启深度思考，这次没有收到思考过程');
  // 新对话的开关是关的；删除对话时清掉它的设置。
  f.api.newConversation(); await f.settle(); assert.equal(f.api.snapshot().thinkingEnabled, false);
  f.api.setThinkingEnabled(true); await f.settle(); const other = f.api.snapshot().sessionId;
  await f.api.openConversation(id); await f.settle(); assert.equal(f.api.snapshot().thinkingEnabled, false, 'each conversation keeps its own switch');
  await f.api.deleteConversation(id); await f.settle();
  assert.equal(JSON.parse(f.storage.get('nezuko-thinking-settings'))[id], undefined); assert.equal(JSON.parse(f.storage.get('nezuko-thinking-settings'))[other], true);
  f.close();
});

// ---- 设置 ----
test('The settings dialog loads the current values, never shows the key, switches models with one click and saves only what changed', async () => {
  const f = fixture(); await f.settle();
  const input = key => f.element('#setting-' + key), result = () => f.element('#settings-result');
  f.element('#open-settings').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#connection-settings').open, true, 'the top bar button opens the dialog');
  assert.equal(input('API_MODEL').value, 'gpt-6-astra'); assert.equal(input('API_MODEL_OPTIONS').value, 'gpt-6-astra, deep-model'); assert.equal(input('MAX_OUTPUT_TOKENS').value, '8192'); assert.equal(input('MAX_OUTPUT_TOKENS').min, '64');
  assert.equal(input('API_KEY').value, ''); assert.match(input('API_KEY').placeholder, /已设置/);
  assert.equal(f.element('#setting-PORT').textContent, '4319'); assert.equal(f.element('#setting-API_PROTOCOL').textContent, 'OpenAI Responses');
  const chips = () => f.element('#model-chips').children;
  assert.deepEqual(chips().map(chip => [chip.textContent, chip.getAttribute('aria-pressed'), chip.disabled]), [['gpt-6-astra', 'true', true], ['deep-model', 'false', false]]);
  assert.equal(JSON.parse(JSON.stringify(f.api.snapshot().settings)).values.API_MODEL, 'gpt-6-astra');
  // 常用模型点一下就切换。
  chips()[1].dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { API_MODEL: 'deep-model' });
  assert.equal(result().textContent, '已切换到 deep-model，下一条消息生效。'); assert.equal(result().dataset.state, 'ready');
  assert.deepEqual(chips().map(chip => chip.getAttribute('aria-pressed')), ['false', 'true']); assert.equal(input('API_MODEL').value, 'deep-model');
  // 表单只提交改过的项，密钥填了才提交，保存后清空。
  input('MAX_OUTPUT_TOKENS').value = '4096'; input('API_KEY').value = '  sk-new-relay-key  ';
  f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { MAX_OUTPUT_TOKENS: '4096', API_KEY: 'sk-new-relay-key' });
  assert.equal(input('API_KEY').value, ''); assert.equal(result().textContent, '已保存，下一条消息按新设置执行。');
  assert.doesNotMatch(JSON.stringify(f.api.snapshot()), /sk-new-relay-key/, 'the key is not kept in page state');
  // 服务拒绝时显示原因，表单保持原值。
  input('MAX_OUTPUT_TOKENS').value = '10';
  f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.equal(result().textContent, '单次回复上限需要是 64 到 32768 之间的整数。'); assert.equal(result().dataset.state, 'error'); assert.equal(f.api.snapshot().settings.error, '单次回复上限需要是 64 到 32768 之间的整数。');
  // 没有改动时不提交。
  input('MAX_OUTPUT_TOKENS').value = '4096'; const posts = f.settingsPosts.length;
  f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.equal(f.settingsPosts.length, posts); assert.equal(result().textContent, '没有改动。');
  await assert.rejects(f.api.saveSettings({ MAX_OUTPUT_TOKENS: '10' }), /64 到 32768/);
  f.close();
});

test('A click on the dim space outside the settings dialog closes it, like the interaction guide; one inside it, or a drag out of a field, does not', async () => {
  const f = fixture(); await f.settle();
  const dialog = f.element('#connection-settings'), field = f.element('#setting-API_MODEL');
  // The box on screen. A click on the dim space around it lands on the dialog element itself, like one on its padding.
  dialog.getBoundingClientRect = () => ({ left: 100, top: 50, right: 600, bottom: 650, width: 500, height: 600 });
  const press = (target, x, y) => dialog.dispatchEvent({ type: 'pointerdown', target, clientX: x, clientY: y });
  const click = (target, x, y) => dialog.dispatchEvent({ type: 'click', target, clientX: x, clientY: y, detail: 1 });
  const open = async () => { f.element('#open-settings').dispatchEvent({ type: 'click' }); await f.settle(); assert.equal(dialog.open, true); };
  await open();
  press(dialog, 110, 60); click(dialog, 110, 60);
  assert.equal(dialog.open, true, 'the padding inside the box');
  press(field, 300, 300); click(dialog, 40, 300);
  assert.equal(dialog.open, true, 'pressed in a field and let go outside, as when selecting its text');
  press(dialog, 40, 300); click(dialog, 300, 300);
  assert.equal(dialog.open, true, 'pressed outside and let go inside');
  click(dialog, 40, 300);
  assert.equal(dialog.open, true, 'a click without a press outside');
  for (const [x, y] of [[40, 300], [700, 300], [300, 20], [300, 700]]) {
    press(dialog, x, y); click(dialog, x, y);
    assert.equal(dialog.open, false, `outside at ${x},${y}`);
    await open();
  }
  f.close();
});

// ---- 设置的五页、保存规则、关窗口的确认条、搜索和从别处跳进来 ----
const armedAll = async f => { while ([...f.timers.values()].some(timer => timer.delay === 450)) await f.timer(450); };
test('Settings has five pages; only 模型和服务 waits for 保存设置, its unsaved edits survive page switches and a quick model switch, and closing with them asks first', async () => {
  const f = fixture(); await f.settle();
  const shot = () => f.api.snapshot().settings, input = key => f.element('#setting-' + key), dialog = f.element('#connection-settings');
  const typed = (key, value) => { input(key).value = value; f.element('#settings-form').dispatchEvent({ type: 'input' }); };
  // 右上角的“设置”（连上了模型）先看“她”这一页；分页下面一行说这一页点了就生效。
  click(f.element('#open-settings')); await f.settle();
  assert.equal(dialog.open, true); assert.equal(shot().page, 'her'); assert.equal(f.element('#settings-page-her').hidden, false); assert.equal(f.element('#settings-page-general').hidden, true);
  assert.equal(f.element('#settings-rule').dataset.kind, 'instant'); assert.equal(f.element('#settings-rule').textContent, '这一页点了就生效，不用保存。');
  // 她这一页的开关点一下就只保存那一项，没有要点“保存设置”的改动。
  const greeting = input('GREETING'); greeting.checked = false; greeting.dispatchEvent({ type: 'change' }); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { GREETING: 'off' }); assert.deepEqual(plain(shot().dirty), []);
  // 模型和服务：改两项还没保存——分页按钮上一个小点，保存条写着几项；切到别的页再回来，改动还在。
  click(f.element('#settings-tab-general')); await f.settle();
  assert.equal(f.element('#settings-rule').dataset.kind, 'save'); assert.equal(f.element('#settings-rule').textContent, '这一页改完要点“保存设置”才生效。');
  typed('MAX_OUTPUT_TOKENS', '4096'); typed('API_KEY', 'sk-unsaved-key-1234'); await f.settle();
  assert.deepEqual(plain(shot().dirty), ['MAX_OUTPUT_TOKENS', 'API_KEY']);
  assert.equal(f.element('#settings-tab-general').dataset.dirty, 'true'); assert.equal(f.element('#settings-dirty').hidden, false); assert.equal(f.element('#settings-dirty').textContent, '有 2 项改动还没保存。');
  for (const tab of ['#settings-tab-memory', '#settings-tab-usage', '#settings-tab-account', '#settings-tab-her', '#settings-tab-general']) { click(f.element(tab)); await f.settle(); }
  assert.equal(input('MAX_OUTPUT_TOKENS').value, '4096'); assert.equal(input('API_KEY').value, 'sk-unsaved-key-1234'); assert.deepEqual(plain(shot().dirty), ['MAX_OUTPUT_TOKENS', 'API_KEY']);
  // 常用模型点一下马上切换、只交这一项；别的格子里没保存的照样留着。
  click(f.element('#model-chips').children[1]); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { API_MODEL: 'deep-model' });
  assert.equal(input('API_MODEL').value, 'deep-model'); assert.equal(input('MAX_OUTPUT_TOKENS').value, '4096'); assert.equal(input('API_KEY').value, 'sk-unsaved-key-1234'); assert.deepEqual(plain(shot().dirty), ['MAX_OUTPUT_TOKENS', 'API_KEY']);
  // 点 ×：先不关，标题下面出确认条；“不保存”要等一小会儿才能点。
  click(f.element('#settings-tab-her')); await f.settle();
  click(f.element('#close-connection')); await f.settle();
  assert.equal(dialog.open, true); assert.equal(f.element('#settings-leave').hidden, false); assert.equal(f.element('#settings-leave-text').textContent, '有 2 项改动还没保存：');
  assert.deepEqual(plain(shot().leave), { armed: false, saving: false }); assert.equal(f.element('#settings-leave-discard').disabled, true);
  // 接着改：确认条收起，回到“模型和服务”，第一处改动亮一下。
  click(f.element('#settings-leave-stay')); await f.settle();
  assert.equal(f.element('#settings-leave').hidden, true); assert.equal(shot().leave, null); assert.equal(shot().page, 'general'); assert.equal(shot().revealed, '#setting-MAX_OUTPUT_TOKENS'); assert.equal(dialog.open, true);
  // 点窗口外面也一样先问。
  dialog.getBoundingClientRect = () => ({ left: 100, top: 50, right: 600, bottom: 650, width: 500, height: 600 });
  dialog.dispatchEvent({ type: 'pointerdown', target: dialog, clientX: 40, clientY: 300 }); dialog.dispatchEvent({ type: 'click', target: dialog, clientX: 40, clientY: 300, detail: 1 }); await f.settle();
  assert.equal(dialog.open, true); assert.equal(f.element('#settings-leave').hidden, false);
  // Esc：确认条出着时就是“接着改”；有改动时拦下浏览器关窗口、出确认条；浏览器自己发的关窗口请求（cancel）也先问。
  let prevented = false; const escape = () => { prevented = false; dialog.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() { prevented = true; } }); };
  escape(); await f.settle(); assert.equal(prevented, true); assert.equal(f.element('#settings-leave').hidden, true, 'Esc on the bar keeps editing');
  escape(); await f.settle(); assert.equal(prevented, true); assert.equal(f.element('#settings-leave').hidden, false, 'Esc with unsaved changes asks first');
  click(f.element('#settings-leave-stay')); await f.settle();
  prevented = false; dialog.dispatchEvent({ type: 'cancel', preventDefault() { prevented = true; } }); await f.settle();
  assert.equal(prevented, true); assert.equal(f.element('#settings-leave').hidden, false); assert.equal(dialog.open, true);
  // 不保存：确认条亮起来以后才能点；关上窗口，表单回到读到的设置，什么都没交。
  const posts = f.settingsPosts.length;
  click(f.element('#settings-leave-discard')); await f.settle(); assert.equal(dialog.open, true, 'not armed yet');
  await armedAll(f); assert.equal(f.element('#settings-leave-discard').disabled, false);
  click(f.element('#settings-leave-discard')); await f.settle();
  assert.equal(dialog.open, false); assert.equal(f.settingsPosts.length, posts, 'nothing saved');
  assert.equal(input('MAX_OUTPUT_TOKENS').value, '8192'); assert.equal(input('API_KEY').value, ''); assert.deepEqual(plain(shot().dirty), []); assert.equal(f.element('#settings-tab-general').dataset.dirty, '');
  // 保存：交改过的那几项；被拒绝时留在“模型和服务”，原因写在保存条上；成功了才关窗口。
  click(f.element('#open-settings')); await f.settle(); click(f.element('#settings-tab-general')); await f.settle();
  typed('MAX_OUTPUT_TOKENS', '10'); click(f.element('#close-connection')); await f.settle();
  click(f.element('#settings-leave-save')); await f.settle();
  assert.equal(dialog.open, true, 'a refused save keeps the window open'); assert.equal(shot().page, 'general'); assert.equal(f.element('#settings-leave').hidden, true);
  assert.equal(f.element('#settings-result').textContent, '单次回复上限需要是 64 到 32768 之间的整数。');
  typed('MAX_OUTPUT_TOKENS', '4096'); click(f.element('#close-connection')); await f.settle();
  click(f.element('#settings-leave-save')); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { MAX_OUTPUT_TOKENS: '4096' }); assert.equal(dialog.open, false); assert.equal(input('MAX_OUTPUT_TOKENS').value, '4096');
  // 没有改动时照常关。
  click(f.element('#open-settings')); await f.settle(); click(f.element('#close-connection')); await f.settle();
  assert.equal(dialog.open, false); assert.equal(f.element('#settings-leave').hidden, true);
  // 要去别处的按钮（重新认识一下）也先问：不保存以后再去做那件事。
  click(f.element('#open-settings')); await f.settle(); typed('REQUEST_TIMEOUT_SECONDS', '99');
  assert.equal(await f.api.restartOnboarding(), null); await f.settle();
  assert.equal(dialog.open, true); assert.equal(f.element('#settings-leave').hidden, false);
  assert.equal(f.onboardingStore.posts.some(post => post.path === '/api/onboarding/restart'), false, 'not restarted yet');
  await armedAll(f); click(f.element('#settings-leave-discard')); for (let round = 0; round < 4; round++) await f.settle();
  assert.equal(dialog.open, false); assert.equal(f.onboardingStore.posts.at(-1).path, '/api/onboarding/restart'); assert.equal(input('REQUEST_TIMEOUT_SECONDS').value, '180');
  assert.equal(f.warnings.length, 0); f.close();
});

test('The search box at the top finds a setting by its name, a keyword or its note in all five pages; Enter jumps to the first, Esc clears it', async () => {
  const f = fixture(); await f.settle();
  // 纯函数：名字里有 > 关键词里有 > 在哪一栏 > 说明里有；几个词都要找得到；不分大小写，不看空白和标点。
  const entries = [
    { name: '开场问候', words: '打招呼 GREETING', section: '她会做的事', note: '打开新对话时她先跟你打个招呼，3 小时内最多一次。', page: 'her' },
    { name: '她说话的音量', words: '声音大小 VOICE_VOLUME', section: '声音', note: '', page: 'her' },
    { name: 'API Key', words: '密钥 key API_KEY', section: '模型服务', note: '只保存在本机的 config.env。', page: 'general' },
    { name: '晚安', words: '睡前故事 GOODNIGHT', section: '她会做的事', note: '晚上 9 点半到早上 5 点，立绘旁边有“晚安”。', page: 'her' },
    { name: '记忆', words: '分页', section: '', note: '', page: 'memory' },
    { name: '整理记忆用快模型', words: '快模型 MEMORY_FAST_MODEL', section: '模型', note: '', page: 'general' },
  ];
  const names = query => plain(f.api.matchSettings(entries, query).map(entry => entry.name));
  assert.deepEqual(names('音量'), ['她说话的音量']);
  assert.deepEqual(names('api key'), ['API Key']); assert.deepEqual(names('API-KEY'), ['API Key']); assert.deepEqual(names('密钥'), ['API Key']);
  assert.deepEqual(names('打招呼'), ['开场问候']); assert.deepEqual(names('greeting'), ['开场问候']);
  assert.deepEqual(names('记忆'), ['记忆', '整理记忆用快模型'], 'the page itself first');
  assert.deepEqual(names('睡前'), ['晚安']); assert.deepEqual(names('早上'), ['晚安'], 'its note counts too');
  assert.deepEqual(names('她会做的事 晚安'), ['晚安'], 'every word has to be found');
  assert.deepEqual(names('没有这一项'), []); assert.deepEqual(names('  '), []);
  // 页面上：五个分页的名字也能找到；回车跳到第一个（切到那一页），搜的字留着，列表收起；Esc 清空，不关窗口。
  f.api.openSettings('her'); await f.settle();
  const search = f.element('#settings-search'), dialog = f.element('#connection-settings');
  search.value = '用量'; search.dispatchEvent({ type: 'input' }); await f.settle();
  assert.deepEqual(plain(f.api.snapshot().settings.found).map(item => [item.name, item.page]), [['用量', 'usage']]); assert.equal(f.element('#settings-found').hidden, false);
  assert.equal(f.element('#settings-search-clear').hidden, false);
  let prevented = false; search.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() { prevented = true; } }); await f.settle();
  assert.equal(prevented, true); assert.equal(f.api.snapshot().settings.page, 'usage'); assert.equal(f.element('#settings-found').hidden, true); assert.equal(search.value, '用量', 'the words stay');
  prevented = false; search.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() { prevented = true; } }); await f.settle();
  assert.equal(prevented, true, 'Esc clears the search instead of closing the window'); assert.equal(search.value, ''); assert.equal(dialog.open, true); assert.equal(f.element('#settings-search-clear').hidden, true);
  // findSettings（验收用）：和在框里打字一样；没找到时说一句。
  assert.deepEqual(plain(f.api.findSettings('账号', { jump: true })).map(item => item.page), ['account']); assert.equal(f.api.snapshot().settings.page, 'account');
  assert.deepEqual(plain(f.api.findSettings('没有这一项')), []); assert.match(f.element('#settings-found').children[0].textContent, /^没找到“没有这一项”/);
  // 关窗口时搜索框清空。
  dialog.close(); await f.settle(); assert.equal(search.value, ''); assert.equal(f.element('#settings-found').hidden, true);
  assert.equal(f.warnings.length, 0); f.close();
});

test('Every way into Settings lands on its new page and place: the status line on 模型和服务, the notebook and the greyed-out notes on their switch or on the provider', async () => {
  const f = fixture({ status: { provider: 'zeoapi', providerName: '中转站', voiceSupported: false, voiceInputSupported: false } }); await f.settle();
  const shot = () => f.api.snapshot().settings, dialog = f.element('#connection-settings');
  // 页面底部的连接状态：模型和服务。
  click(f.element('#api-status')); await f.settle();
  assert.equal(dialog.open, true); assert.equal(shot().page, 'general'); assert.equal(f.element('#settings-page-general').hidden, false);
  dialog.close(); await f.settle();
  // 小本子里的“去设置里打开提醒和待办”：她 → 那个开关。
  click(f.element('#reminders-open-settings')); await f.settle();
  assert.equal(dialog.open, true); assert.equal(shot().page, 'her'); assert.equal(shot().revealed, '#setting-REMINDERS');
  dialog.close(); await f.settle();
  // 声音一栏灰着：说为什么，“去换服务商”跳到模型和服务的服务商；窗口开着时跳过去不重读设置。
  assert.equal(f.api.openSettings('voice'), 'her'); await f.settle(); assert.equal(shot().revealed, '#setting-VOICE');
  assert.equal(f.element('#voice-unavailable').hidden, false); assert.match(f.element('#voice-unavailable-text').textContent, /^现在接的中转站没有语音接口/);
  const reads = f.calls.filter(call => call.path === '/api/settings' && !call.options.method).length;
  click(f.element('#voice-unavailable-jump')); await f.settle();
  assert.equal(shot().page, 'general'); assert.equal(shot().revealed, '#setting-PROVIDER'); assert.equal(dialog.open, true);
  assert.equal(f.calls.filter(call => call.path === '/api/settings' && !call.options.method).length, reads, 'jumping inside the window does not read the settings again');
  dialog.close(); await f.settle();
  // “说话”灰着（服务商听不了）时点它：她说为什么，旁边“去换服务商”。
  f.element('#mic-button').dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, preventDefault() {} }); await f.settle();
  const jump = f.element('#mic-note').children.find(child => /mic-jump/.test(child.className));
  assert.ok(jump, 'a button to the provider'); assert.equal(jump.textContent, '去换服务商');
  click(jump); await f.settle(); assert.equal(dialog.open, true); assert.equal(shot().page, 'general'); assert.equal(shot().revealed, '#setting-PROVIDER');
  dialog.close(); await f.settle();
  // 每一个地方的名字：落到哪一页、哪一项。
  for (const [place, page, target] of [['persona', 'her', '#setting-PERSONA-human'], ['onboarding', 'her', '#onboarding-restart'], ['greeting', 'her', '#setting-GREETING'], ['diary', 'her', '#setting-DIARY'], ['goodnight', 'her', '#setting-GOODNIGHT'], ['drawing', 'her', '#setting-IMAGES'], ['weather', 'her', '#setting-WEATHER'], ['city', 'her', '#weather-city-input'], ['scene', 'her', '#setting-SCENE'], ['voice-input', 'her', '#setting-VOICE_INPUT'], ['model', 'general', '#setting-API_MODEL'], ['api-key', 'general', '#setting-API_KEY'], ['memory-switch', 'memory', '#memory-toggle']]) {
    assert.equal(f.api.openSettings(place), page, place); await f.settle(); assert.equal(shot().revealed, target, place);
  }
  const panels = { her: '#settings-page-her', general: '#settings-page-general', memory: '#memory-page', usage: '#usage-page', account: '#account-page' };
  for (const page of Object.keys(panels)) { assert.equal(f.api.openSettings(page), page); await f.settle(); assert.deepEqual(Object.entries(panels).filter(([, id]) => !f.element(id).hidden).map(([name]) => name), [page]); }
  assert.equal(f.api.openSettings('connection'), 'general', 'the old name of the connection page still works');
  assert.equal(f.warnings.length, 0); f.close();
});

test('The thinking panel shows Markdown bold summaries as plain text', async () => {
  const id = 'c_thinking_bold_0001', view = savedView(id, [{ input: '问题', output: '答案' }]);
  view.messages[1].thinking = { enabled: true, text: '**Clarifying decimal comparison**\n\n比较两个小数。', startedAt: 1000, endedAt: 3000 };
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const panel = f.element('#messages').children[1].querySelector('.message-thinking');
  panel.querySelector('.thinking-summary').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(panel.querySelector('.thinking-text').textContent, 'Clarifying decimal comparison\n\n比较两个小数。');
  f.close();
});

// ---- 页内图片预览 ----
const uploadId = (letter, extension = 'png') => letter.repeat(64) + '.' + extension;
const pressClick = (node, extra = {}) => { const event = { type: 'click', button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra }; node.dispatchEvent(event); return event; };
const pressKey = (f, name, extra = {}) => { const event = { type: 'keydown', key: name, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra }; f.window.dispatchEvent(event); return event; };
const thumbnails = (f, messageId) => messageNode(f, messageId).querySelector('.message-attachments').children.filter(link => link.className === 'message-image-link');
function previewFixture() {
  // 第一条消息三张图中间夹一份文档；第二条消息再发了其中第二张（上传按内容去重，同一个 id）。第二轮还在生成，预览期间能收到快照。
  const id = 'c_preview_fixture_0001', other = 'c_preview_fixture_0002';
  const view = savedView(id, [{ input: '看这几张图', output: '三张都收到了' }, { input: '再看一张', output: '第二轮回复', status: 'streaming' }], true);
  view.messages[0].structuredContent = [{ type: 'text', text: '看这几张图' }, { type: 'attachment', ref: 'upload:' + uploadId('c'), name: '第一张.png', mimeType: 'image/png' }, { type: 'attachment', ref: 'upload:' + uploadId('b', 'pdf'), name: '说明.pdf', mimeType: 'application/pdf', kind: 'pdf', pages: 1, chars: 10, totalChars: 10, truncated: false }, { type: 'attachment', ref: 'upload:' + uploadId('d', 'webp'), name: '第二张.webp', mimeType: 'image/webp' }, { type: 'attachment', ref: 'upload:' + uploadId('e', 'jpg'), name: '第三张.jpg', mimeType: 'image/jpeg' }];
  view.messages[2].structuredContent = [{ type: 'text', text: '再看一张' }, { type: 'attachment', ref: 'upload:' + uploadId('d', 'webp'), name: '单张.webp', mimeType: 'image/webp' }];
  const f = fixture({ saved: new Map([[id, view], [other, savedView(other, [{ input: '别的对话', output: '别的回复' }])]]) });
  return { f, id, other };
}

test('A message image opens an in-page preview; modifier and middle clicks stay with the browser; arrows and buttons switch images within that message', async () => {
  const { f, id } = previewFixture(); await f.settle(); await f.api.openConversation(id); await f.settle();
  const dialog = f.element('#image-preview'), image = f.element('#image-preview-stage').children[0], links = thumbnails(f, 'user_0');
  assert.deepEqual(links.map(link => [link.dataset.id, link.target, link.getAttribute('aria-haspopup')]), [[uploadId('c'), '_blank', 'dialog'], [uploadId('d', 'webp'), '_blank', 'dialog'], [uploadId('e', 'jpg'), '_blank', 'dialog']], 'only the images get preview thumbnails');
  assert.equal(links[1].href, '/api/uploads/' + uploadId('d', 'webp'), 'the thumbnail still links to the original for the browser default');
  for (const extra of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { altKey: true }, { button: 1 }]) {
    const event = pressClick(links[1], extra);
    assert.equal(event.defaultPrevented, false, JSON.stringify(extra) + ' is left to the browser'); assert.equal(shot(f).imagePreview, null); assert.equal(dialog.open, false);
  }
  const event = pressClick(links[1]); await f.settle();
  assert.equal(event.defaultPrevented, true, 'a plain click does not navigate'); assert.equal(dialog.open, true);
  assert.deepEqual(shot(f).imagePreview, { source: 'message', messageId: 'user_0', index: 1, count: 3, id: uploadId('d', 'webp'), name: '第二张.webp' });
  const shown = () => [f.element('#image-preview-count').textContent, f.element('#image-preview-name').textContent, image.src, image.alt];
  assert.deepEqual(shown(), ['2 / 3', '第二张.webp', '/api/uploads/' + uploadId('d', 'webp'), '第二张.webp']);
  assert.deepEqual(['#image-preview-count', '#image-preview-prev', '#image-preview-next'].map(selector => f.element(selector).hidden), [false, false, false]);
  // ←/→ 循环切换；带 Alt 的方向键是浏览器后退，不拦截。
  assert.equal(pressKey(f, 'ArrowRight').defaultPrevented, true); assert.deepEqual(shown().slice(0, 2), ['3 / 3', '第三张.jpg']);
  pressKey(f, 'ArrowRight'); assert.deepEqual(shown().slice(0, 2), ['1 / 3', '第一张.png'], 'after the last image comes the first');
  pressKey(f, 'ArrowLeft'); assert.equal(shot(f).imagePreview.index, 2);
  assert.equal(pressKey(f, 'ArrowLeft', { altKey: true }).defaultPrevented, false); assert.equal(shot(f).imagePreview.index, 2);
  click(f.element('#image-preview-prev')); assert.equal(shot(f).imagePreview.index, 1);
  click(f.element('#image-preview-next')); click(f.element('#image-preview-next')); assert.equal(shot(f).imagePreview.index, 0);
  // 只在同一条消息里切换：另一条消息只有一张图，没有计数和切换按钮。
  assert.equal(f.api.openImagePreview('user_1', 0), true); await f.settle();
  assert.deepEqual(shot(f).imagePreview, { source: 'message', messageId: 'user_1', index: 0, count: 1, id: uploadId('d', 'webp'), name: '单张.webp' });
  assert.deepEqual(['#image-preview-count', '#image-preview-prev', '#image-preview-next'].map(selector => f.element(selector).hidden), [true, true, true]);
  assert.equal(f.api.stepImagePreview(1), false); pressKey(f, 'ArrowRight'); assert.equal(shot(f).imagePreview.index, 0);
  for (const [messageId, index] of [['user_0', 3], ['user_0', -1], ['user_0', 1.5], ['assistant_0', 0], ['missing', 0]]) assert.equal(f.api.openImagePreview(messageId, index), false, messageId + ' #' + index);
  assert.equal(shot(f).imagePreview.messageId, 'user_1', 'a refused request leaves the open preview alone');
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});

test('The preview survives list refreshes, snapshots and rebuilt thumbnails; Esc, the close button and blank clicks close it and return focus to the thumbnail', async () => {
  const { f, id } = previewFixture(); await f.settle(); await f.api.openConversation(id); await f.settle();
  const dialog = f.element('#image-preview'), image = f.element('#image-preview-stage').children[0], stage = f.element('#image-preview-stage');
  const focused = [], watch = links => links.forEach((link, index) => { link.focus = () => focused.push([link, index]); });
  pressClick(thumbnails(f, 'user_0')[1]); await f.settle();
  // 生成中的快照、消息重绘和历史列表刷新都不关预览、不换图。
  advance(f, id, '第二轮回复，还在继续生成'); await f.settle(); await f.api.loadHistory(false, true); await f.settle();
  assert.equal(shot(f).messages[3].content, '第二轮回复，还在继续生成');
  assert.equal(dialog.open, true); assert.equal(shot(f).imagePreview.index, 1); assert.equal(f.element('#image-preview-count').textContent, '2 / 3');
  // 服务端给文档补了概要，这条消息的缩略图整组重建；预览照旧。
  const before = thumbnails(f, 'user_0'), next = JSON.parse(JSON.stringify(f.saved.get(id)));
  next.messages[0].structuredContent[2].chars = 20; next.messages[0].structuredContent[2].totalChars = 20; f.update(id, next); await f.settle();
  const rebuilt = thumbnails(f, 'user_0'); assert.notEqual(rebuilt[1], before[1], 'the thumbnails were rebuilt'); watch(before); watch(rebuilt);
  assert.equal(dialog.open, true); assert.equal(image.src, '/api/uploads/' + uploadId('d', 'webp'));
  // 点图片本身不关；从图片上按下、到空白处松开也不关。
  dialog.dispatchEvent({ type: 'click', target: image }); assert.equal(dialog.open, true);
  dialog.dispatchEvent({ type: 'pointerdown', target: image }); dialog.dispatchEvent({ type: 'click', target: dialog }); assert.equal(dialog.open, true, 'a press that started on the image is not a blank click');
  // 切到第三张后在空白处点一下：关闭，焦点回到打开它的那张（重建后的同一位置）。
  pressKey(f, 'ArrowRight'); dialog.dispatchEvent({ type: 'pointerdown', target: stage }); dialog.dispatchEvent({ type: 'click', target: stage }); await f.settle();
  assert.equal(dialog.open, false); assert.equal(shot(f).imagePreview, null);
  assert.deepEqual(focused.map(([link, index]) => [rebuilt.includes(link), index]), [[true, 1]]);
  // 关闭按钮。
  assert.equal(f.api.openImagePreview('user_0', 2), true); click(f.element('#image-preview-close')); await f.settle();
  assert.equal(dialog.open, false); assert.equal(shot(f).imagePreview, null); assert.equal(focused.at(-1)[1], 2);
  // Esc：页面先清状态再关对话框，不等浏览器异步的 close 事件；预览开着时也不去取消侧栏里的改名。
  click(find(rowOf(f, id), 'history-rename')); assert.equal(shot(f).historyEdit.mode, 'rename');
  assert.equal(f.api.openImagePreview('user_0', 0), true);
  assert.equal(pressKey(f, 'Escape').defaultPrevented, true, 'the browser does not handle this Escape a second time');
  assert.equal(dialog.open, false); assert.equal(shot(f).imagePreview, null, 'the state is cleared at once'); assert.equal(focused.at(-1)[1], 0);
  assert.equal(shot(f).historyEdit?.mode, 'rename', 'Escape belongs to the preview while it is open');
  pressKey(f, 'Escape'); assert.equal(shot(f).historyEdit, null, 'after the preview closes, Escape cancels the rename as before');
  // 浏览器自己关掉对话框（例如手机的返回手势）时，close 事件清掉状态并还回焦点。
  assert.equal(f.api.openImagePreview('user_0', 2), true); dialog.close(); await f.settle();
  assert.equal(shot(f).imagePreview, null); assert.equal(focused.at(-1)[1], 2); assert.equal(focused.length, 4);
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});

test('Switching, starting or deleting a conversation closes the preview without pulling focus back', async () => {
  const { f, id, other } = previewFixture(); await f.settle(); await f.api.openConversation(id); await f.settle();
  const dialog = f.element('#image-preview'), focused = [], watch = () => thumbnails(f, 'user_0').forEach(link => { link.focus = () => focused.push(link); });
  watch(); assert.equal(f.api.openImagePreview('user_0', 1), true); await f.api.openConversation(other); await f.settle();
  assert.equal(dialog.open, false); assert.equal(shot(f).imagePreview, null); assert.equal(shot(f).sessionId, other);
  await f.api.openConversation(id); await f.settle(); watch();
  assert.equal(f.api.openImagePreview('user_0', 0), true); await f.api.openConversation(id, true); await f.settle();
  assert.equal(dialog.open, true, 'reloading the same conversation keeps the preview'); assert.equal(shot(f).imagePreview.messageId, 'user_0');
  f.api.newConversation(); await f.settle(); assert.equal(dialog.open, false); assert.equal(shot(f).imagePreview, null);
  await f.api.openConversation(id); await f.settle(); watch(); advance(f, id, '完成', { terminal: true }); await f.settle();
  assert.equal(f.api.openImagePreview('user_0', 2), true); await f.api.deleteConversation(id); await f.settle();
  assert.equal(dialog.open, false); assert.equal(shot(f).imagePreview, null); assert.notEqual(shot(f).sessionId, id);
  assert.equal(focused.length, 0, 'no thumbnail of a conversation that was left gets the focus');
  assert.equal(f.api.closeImagePreview(), false); assert.equal(f.warnings.length, 0); f.close();
});

test('Pending image thumbnails open the same preview among the pending images; the remove button still only removes', async () => {
  const home = 'c_pending_preview_0001', pending = [{ id: uploadId('c'), name: '待发一.png', mimeType: 'image/png', size: 10 }, { id: uploadId('b', 'pdf'), name: '资料.pdf', mimeType: 'application/pdf', size: 10, document: { kind: 'pdf', pages: 1, chars: 10, totalChars: 10, truncated: false } }, { id: uploadId('d', 'webp'), name: '待发二.webp', mimeType: 'image/webp', size: 10 }];
  const f = fixture({ storage: new Map([['nezuko-home-session', home], ['nezuko-conversation-attachments', JSON.stringify({ [home]: pending })]]) }); await f.settle();
  assert.equal(shot(f).sessionId, home); assert.equal(shot(f).attachments.length, 3);
  const dialog = f.element('#image-preview'), chips = () => f.element('#attachment-strip').children, button = chips()[2].children[0];
  assert.equal(button.className, 'attachment-preview'); assert.equal(button.getAttribute('aria-label'), '查看大图：待发二.webp'); assert.equal(button.getAttribute('aria-haspopup'), 'dialog'); assert.equal(button.children[0].className, 'attachment-thumb');
  assert.equal(chips()[1].children[0].className, 'attachment-icon document', 'documents keep their plain icon');
  let focused = 0; button.focus = () => { focused++; };
  click(button); await f.settle();
  assert.deepEqual(shot(f).imagePreview, { source: 'pending', messageId: null, index: 1, count: 2, id: uploadId('d', 'webp'), name: '待发二.webp' });
  assert.equal(f.element('#image-preview-count').textContent, '2 / 2'); assert.equal(f.element('#image-preview-stage').children[0].src, '/api/uploads/' + uploadId('d', 'webp'));
  pressKey(f, 'ArrowRight'); assert.equal(shot(f).imagePreview.name, '待发一.png');
  click(f.element('#image-preview-close')); assert.equal(dialog.open, false); assert.equal(focused, 1, 'focus returns to the thumbnail that opened it');
  click(find(chips()[0], 'attachment-remove')); await f.settle();
  assert.equal(shot(f).imagePreview, null, 'the remove button does not open the preview'); assert.deepEqual(shot(f).attachments.map(item => item.name), ['资料.pdf', '待发二.webp']);
  assert.equal(f.api.openAttachmentPreview(uploadId('b', 'pdf')), false); assert.equal(f.api.openAttachmentPreview(uploadId('c')), false);
  assert.equal(f.api.openAttachmentPreview(uploadId('d', 'webp')), true); assert.equal(shot(f).imagePreview.count, 1);
  f.api.closeImagePreview(); assert.equal(dialog.open, false);
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});
// ---- 长期记忆 ----
const memoryItem = (id, content, extra = {}) => ({ id, content, category: 'other', origin: 'auto', source: null, createdAt: Date.parse('2026-09-28T10:00:00'), updatedAt: Date.parse('2026-09-29T09:30:00'), ...extra });
test('The memory page lists memories with their sources, adds, edits, deletes, clears after an inline two-step confirmation, and saves the switch', async () => {
  const f = fixture(); await f.settle();
  f.memoryStore.items.push(
    memoryItem('m00000001', '喜欢樱花', { category: 'preference', source: { conversationId, exists: true, title: '聊樱花' } }),
    memoryItem('m00000002', '养了一只猫', { category: 'relation', source: { conversationId: 'c_deleted_conversation_01', exists: false, title: '' } }),
    memoryItem('m00000003', '周末常去图书馆', { category: 'event', origin: 'manual' }));
  f.api.openMemory(); await f.settle();
  assert.equal(f.element('#connection-settings').open, true, 'the settings dialog opens on the memory page');
  assert.equal(f.element('#memory-page').hidden, false); assert.equal(f.element('#settings-page-general').hidden, true);
  assert.equal(f.element('#settings-tab-memory').getAttribute('aria-selected'), 'true'); assert.equal(f.element('#settings-tab-general').getAttribute('aria-selected'), 'false');
  const rows = () => f.element('#memory-list').children;
  assert.deepEqual(rows().map(row => row.dataset.id), ['m00000001', 'm00000002', 'm00000003']);
  const source = row => row.querySelector('.memory-source').textContent;
  assert.match(source(rows()[0]), /^来自 《聊樱花》 · 2026年9月29日$/); assert.match(source(rows()[1]), /^来源对话已删除 · 2026年9月29日$/); assert.match(source(rows()[2]), /^手动添加 · /);
  assert.equal(rows()[0].querySelector('.memory-category').textContent, '喜好习惯');
  assert.equal(f.element('#memory-count').textContent, '共 3 条'); assert.equal(f.element('#memory-empty').hidden, true);
  const snapshot = f.api.snapshot().memory;
  assert.equal(snapshot.page, 'memory'); assert.equal(snapshot.count, 3); assert.equal(snapshot.enabled, true); assert.equal(snapshot.items[0].source.title, '聊樱花');
  snapshot.items[0].content = '改不动'; assert.equal(f.api.snapshot().memory.items[0].content, '喜欢樱花', 'the snapshot is a read-only copy');
  // 手动添加：去掉首尾空白，成功后清空输入框；空的不提交。
  f.element('#memory-add-input').value = '  喜欢热可可  '; f.element('#memory-add-category').value = 'preference';
  f.element('#memory-add').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.memoryStore.posts.at(-1))), { path: '/api/memory/add', body: { content: '喜欢热可可', category: 'preference' } });
  assert.equal(f.element('#memory-add-input').value, ''); assert.equal(f.element('#memory-status').textContent, '已添加。'); assert.equal(f.api.snapshot().memory.count, 4);
  const posts = f.memoryStore.posts.length;
  f.element('#memory-add').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.equal(f.memoryStore.posts.length, posts); assert.equal(f.element('#memory-status').textContent, '先写下要记住的内容。');
  // 原地修改：重新读取列表时正在修改的那一行和输入内容保留；保存只提交这一条。
  assert.equal(f.api.beginMemoryEdit('m00000001'), true);
  const editing = rows().find(row => row.dataset.id === 'm00000001'), input = editing.querySelector('.memory-edit-input');
  assert.match(editing.className, /editing/); assert.equal(input.value, '喜欢樱花'); assert.equal(f.api.snapshot().memory.editing.id, 'm00000001');
  input.value = '喜欢樱花和紫藤'; input.dispatchEvent({ type: 'input' });
  await f.api.loadMemory(); await f.settle();
  assert.equal(rows().find(row => row.dataset.id === 'm00000001'), editing, 'the row being edited survives a list rebuild'); assert.equal(input.value, '喜欢樱花和紫藤');
  editing.querySelector('.memory-edit-save').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.memoryStore.posts.at(-1))), { path: '/api/memory/update', body: { id: 'm00000001', content: '喜欢樱花和紫藤', category: 'preference' } });
  assert.equal(f.api.snapshot().memory.editing, null); assert.equal(rows().find(row => row.dataset.id === 'm00000001').querySelector('.memory-content').textContent, '喜欢樱花和紫藤');
  // Esc 只取消修改；服务拒绝时原因显示在那一行里，修改框保留。
  f.api.beginMemoryEdit('m00000002'); const escape = rows().find(row => row.dataset.id === 'm00000002').querySelector('.memory-edit-input');
  let prevented = false; escape.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() { prevented = true; } }); await f.settle();
  assert.equal(prevented, true, 'Escape is taken by the edit box, so the dialog stays open'); assert.equal(f.api.snapshot().memory.editing, null);
  f.api.beginMemoryEdit('m00000002'); const refusedRow = rows().find(row => row.dataset.id === 'm00000002');
  refusedRow.querySelector('.memory-edit-input').value = '密码是 12345'; refusedRow.querySelector('.memory-edit-input').dispatchEvent({ type: 'input' });
  f.memoryStore.failures.push({ status: 400, error: '这条内容像是密码、密钥、证件号、卡号或手机号，为了安全不保存。' });
  refusedRow.querySelector('.memory-edit-save').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(refusedRow.querySelector('.memory-edit-error').hidden, false); assert.match(refusedRow.querySelector('.memory-edit-error').textContent, /为了安全不保存/);
  assert.equal(f.api.snapshot().memory.editing.id, 'm00000002', 'the edit box stays open after a refusal');
  assert.equal(f.api.cancelMemoryEdit(), true);
  // 删除一条。
  rows().find(row => row.dataset.id === 'm00000003').querySelector('.memory-delete').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.memoryStore.posts.at(-1))), { path: '/api/memory/delete', body: { id: 'm00000003' } });
  assert.equal(f.element('#memory-status').textContent, '已删除。'); assert.equal(f.api.snapshot().memory.count, 3);
  // 清空：先变成确认条，稍等才可点；取消回到原样；确认后清空。
  f.element('#memory-clear').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#memory-clear-confirm').hidden, false); assert.equal(f.element('#memory-clear').hidden, true); assert.match(f.element('#memory-clear-text').textContent, /清空全部 3 条记忆？清空后无法恢复/);
  assert.equal(f.element('#memory-clear-yes').disabled, true, 'not armed yet');
  f.element('#memory-clear-yes').dispatchEvent({ type: 'click' }); await f.settle();
  assert.notEqual(f.memoryStore.posts.at(-1).path, '/api/memory/clear', 'a click before arming does nothing');
  f.element('#memory-clear-no').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#memory-clear-confirm').hidden, true); assert.equal(f.element('#memory-clear').hidden, false);
  f.element('#memory-clear').dispatchEvent({ type: 'click' }); await f.timer(450);
  assert.equal(f.element('#memory-clear-yes').disabled, true, 'the timer of the cancelled confirmation cannot arm the new one'); await f.timer(450);
  assert.equal(f.element('#memory-clear-yes').disabled, false); assert.equal(f.api.snapshot().memory.confirmingClear, true);
  f.element('#memory-clear-yes').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.memoryStore.posts.at(-1))), { path: '/api/memory/clear', body: { all: true } });
  assert.equal(f.api.snapshot().memory.count, 0); assert.equal(f.element('#memory-empty').hidden, false); assert.equal(f.element('#memory-clear-confirm').hidden, true); assert.equal(f.element('#memory-clear').hidden, true);
  // 总开关存成 config.env 的 MEMORY，经设置接口保存，不动其他设置。
  f.element('#memory-toggle').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { MEMORY: 'off' });
  assert.equal(f.element('#memory-toggle').getAttribute('aria-checked'), 'false'); assert.equal(f.element('#memory-toggle-text').textContent, '已关闭');
  assert.match(f.element('#memory-status').textContent, /已关闭长期记忆/); assert.match(f.element('#memory-intro').textContent, /已关闭/); assert.equal(f.api.snapshot().memory.enabled, false);
  await f.api.setMemoryEnabled(true); assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { MEMORY: 'on' }); assert.equal(f.api.snapshot().memory.enabled, true);
  // 分页按钮：点“模型和服务”回到设置表单；方向键切换。
  f.element('#settings-tab-general').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#memory-page').hidden, true); assert.equal(f.element('#settings-page-general').hidden, false); assert.equal(f.api.snapshot().memory.page, 'general');
  f.element('#settings-tab-general').dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} }); await f.settle();
  assert.equal(f.api.snapshot().memory.page, 'memory');
  f.element('#open-settings').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.api.snapshot().memory.page, 'her', 'the settings button opens 她 once the model is connected'); assert.equal(f.element('#settings-page-her').hidden, false); assert.equal(f.element('#memory-page').hidden, true);
  assert.equal(f.warnings.length, 0); f.close();
});

test('A reply that changed the memory shows a note under it that opens the memory page; a pending update is awaited once and then shown', async () => {
  const done = savedView(conversationId, [{ input: '记住：喜欢樱花', output: '好的，记住啦。' }, { input: '忘掉紫藤，另外我改喝焙茶了', output: '好的。' }]);
  done.messages[1].memory = { changes: [{ op: 'add', id: 'm00000001', content: '喜欢樱花', category: 'preference' }], at: 1 };
  done.messages[3].memory = { changes: [{ op: 'delete', id: 'm00000009', content: '喜欢紫藤' }, { op: 'update', id: 'm00000002', content: '爱喝焙茶' }], at: 2 };
  const f = fixture({ saved: new Map([[conversationId, done]]) }); await f.settle();
  f.memoryStore.items.push(memoryItem('m00000001', '喜欢樱花', { category: 'preference' }), memoryItem('m00000002', '爱喝焙茶'));
  await f.api.openConversation(conversationId); await f.settle();
  const first = messageNode(f, 'assistant_0').querySelector('.message-memory'), second = messageNode(f, 'assistant_1').querySelector('.message-memory');
  assert.equal(first.hidden, false); assert.equal(first.textContent, '记下了：喜欢樱花'); assert.equal(first.tagName, 'button');
  assert.equal(second.textContent, '更新了：爱喝焙茶　忘掉了：喜欢紫藤');
  assert.equal(messageNode(f, 'user_0').querySelector('.message-memory').hidden, true, 'user messages never show a note');
  assert.equal(f.api.snapshot().messages[1].memory.changes[0].content, '喜欢樱花');
  second.dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#connection-settings').open, true); assert.equal(f.api.snapshot().memory.page, 'memory');
  assert.deepEqual([...f.api.snapshot().memory.highlight], ['m00000002'], 'the forgotten memory is not marked, the updated one is');
  assert.match(f.element('#memory-list').children.find(row => row.dataset.id === 'm00000002').className, /highlight/);
  assert.doesNotMatch(f.element('#memory-list').children.find(row => row.dataset.id === 'm00000001').className, /highlight/);
  f.element('#connection-settings').close(); await f.settle();
  // 后台还在整理：视图带 memoryPending，页面只等一次；整理完有改动时重新读这段对话，小字出现。
  const other = 'c_controller_pending_0001', pending = savedView(other, [{ input: '我下周三考试', output: '加油！', runId: 'run_pending_0001' }]);
  pending.memoryPending = 'run_pending_0001'; f.saved.set(other, pending);
  await f.api.openConversation(other); await f.settle();
  const waits = () => f.calls.filter(call => call.path.startsWith('/api/memory/wait?')).map(call => call.path);
  assert.deepEqual(waits(), ['/api/memory/wait?runId=run_pending_0001']);
  f.update(other, JSON.parse(JSON.stringify(pending))); await f.settle();
  assert.equal(waits().length, 1, 'a second snapshot with the same pending run does not wait again');
  const finished = JSON.parse(JSON.stringify(pending)); delete finished.memoryPending; finished.revision = 999;
  finished.messages[1].memory = { changes: [{ op: 'add', id: 'm00000003', content: '10月7日（星期三）有考试', category: 'event' }], at: 3 };
  f.saved.set(other, finished);
  const reads = f.calls.filter(call => call.path === '/api/sessions/' + other).length;
  f.memoryStore.waits.get('run_pending_0001').resolve({ runId: 'run_pending_0001', pending: false, changes: finished.messages[1].memory.changes });
  await f.settle(); await f.settle();
  assert.equal(f.calls.filter(call => call.path === '/api/sessions/' + other).length, reads + 1, 'the conversation is read once more');
  assert.equal(messageNode(f, 'assistant_0').querySelector('.message-memory').textContent, '记下了：10月7日（星期三）有考试');
  // 没有改动的整理不再读一次。
  const quiet = savedView('c_controller_quiet_00001', [{ input: '你好', output: '你好呀', runId: 'run_quiet_00000001' }]); quiet.memoryPending = 'run_quiet_00000001'; f.saved.set('c_controller_quiet_00001', quiet);
  await f.api.openConversation('c_controller_quiet_00001'); await f.settle();
  const quietReads = f.calls.filter(call => call.path === '/api/sessions/c_controller_quiet_00001').length;
  f.memoryStore.waits.get('run_quiet_00000001').resolve({ runId: 'run_quiet_00000001', pending: false, changes: [] }); await f.settle(); await f.settle();
  assert.equal(f.calls.filter(call => call.path === '/api/sessions/c_controller_quiet_00001').length, quietReads);
  assert.equal(f.warnings.length, 0); f.close();
});

const personaEvents = f => f.windowEvents.filter(event => event.type === 'nezuko:persona').map(event => event.detail.persona);
test('The persona comes from the local settings, is remembered for the next load, and one click saves only that setting and tells the portrait', async () => {
  const f = fixture({ settings: { PERSONA: 'demon' } }); await f.settle();
  const option = value => f.element('#setting-PERSONA-' + value), result = () => f.element('#persona-result');
  assert.deepEqual(personaEvents(f), ['human', 'demon'], 'the page starts with the default and then follows the saved setting');
  assert.equal(f.api.snapshot().persona, 'demon'); assert.equal(f.storage.get('nezuko-persona'), 'demon');
  assert.equal(option('demon').checked, true); assert.equal(option('human').checked, false);
  assert.equal(f.calls.filter(call => call.path === '/api/settings' && !call.options.method).length, 1, 'the settings are read once when the page connects');
  // 下次打开页面先用这台浏览器记下的值，不会先按默认的状态显示一下。
  const again = fixture({ storage: f.storage, settings: { PERSONA: 'demon' } }); await again.settle();
  assert.deepEqual(personaEvents(again), ['demon']); again.close();
  // 点“人类时期”：只保存这一项，马上告诉人物那边，提示下一条消息生效。
  option('human').dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().personaStatus.saving, true); assert.equal(option('demon').disabled, true); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { PERSONA: 'human' });
  assert.equal(f.api.snapshot().persona, 'human'); assert.deepEqual(personaEvents(f), ['human', 'demon', 'human']); assert.equal(f.storage.get('nezuko-persona'), 'human');
  assert.equal(result().textContent, '已换成人类时期的祢豆子，下一条消息起用她的说话方式。'); assert.equal(result().dataset.state, 'ready');
  assert.equal(option('human').checked, true); assert.equal(option('demon').disabled, false);
  // 保存失败：选项回到原来的状态，也不通知人物。
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  option('demon').checked = true; option('demon').dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(f.api.snapshot().persona, 'human'); assert.equal(option('demon').checked, false); assert.equal(option('human').checked, true);
  assert.equal(result().dataset.state, 'error'); assert.match(result().textContent, /无法写入 config.env/); assert.deepEqual(personaEvents(f), ['human', 'demon', 'human']);
  // 打开设置时读到的值（比如在 config.env 里改过）也会同步过来；表单提交不带人设。
  f.settingsStore.settings.PERSONA = 'demon'; await f.api.loadSettings(); await f.settle();
  assert.equal(f.api.snapshot().persona, 'demon'); assert.deepEqual(personaEvents(f).at(-1), 'demon');
  f.element('#setting-MAX_OUTPUT_TOKENS').value = '4096'; f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { MAX_OUTPUT_TOKENS: '4096' });
  // 控制器接口也能切换。
  await f.api.setPersona('human'); assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { PERSONA: 'human' });
  assert.equal(f.api.snapshot().persona, 'human'); assert.equal(f.warnings.length, 0); f.close();
});
// ---- 开场问候 ----
const greetingReply = (n, text = '你来啦，今天也辛苦了。', persona = 'human') => { const id = `g_00000000-0000-4000-8000-00000000000${n}`; return { body: { greeting: { id, text, persona, createdAt: 1000 + n, messageId: 'm_' + id } } }; };
const plain = value => JSON.parse(JSON.stringify(value));
const greetEvents = f => f.windowEvents.filter(event => event.type === 'nezuko:greet').length;
test('A new empty conversation opens with a greeting: a waiting bubble first, then her words as the first message, and the character nods', async () => {
  const f = fixture({ status: { greeting: true } }), hold = deferred(), reply = greetingReply(1); reply.hold = hold; f.greetingStore.responses.push(reply);
  await f.settle();
  const id = f.api.snapshot().sessionId, greetingId = reply.body.greeting.id;
  assert.equal(f.greetingStore.posts.length, 1, 'asked once when the page landed on the welcome page'); assert.equal(f.greetingStore.posts[0].sessionId, id);
  let s = f.api.snapshot();
  assert.equal(s.greeting.status, 'pending'); assert.equal(s.messages.length, 1); assert.equal(s.messages[0].status, 'streaming');
  assert.equal(f.element('#welcome').hidden, true); assert.equal(f.element('#conversation').hidden, false); assert.equal(f.document.body.classList.contains('in-conversation'), true);
  const node = f.element('#messages').children[0];
  assert.match(node.className, /\bgreeting\b/); assert.match(node.className, /\bpending\b/); assert.equal(node.waitBox.textContent, '在想怎么跟你打招呼…');
  // 等的时候输入框照常可用。
  f.api.setDraft('我来啦'); await f.settle(); assert.equal(f.element('#send').disabled, false);
  hold.resolve(); await f.settle();
  s = f.api.snapshot();
  assert.equal(s.greeting.status, 'ready'); assert.equal(s.greeting.text, '你来啦，今天也辛苦了。'); assert.equal(s.greeting.persona, 'human');
  assert.deepEqual(plain(s.messages.map(row => [row.id, row.role, row.content, row.status])), [['m_' + greetingId, 'assistant', '你来啦，今天也辛苦了。', 'done']]);
  assert.equal(f.element('#messages').children[0], node, 'the same message now holds her words'); assert.equal(node.waitBox, null); assert.doesNotMatch(node.className, /\bpending\b/);
  assert.equal(greetEvents(f), 1, 'the character nods once');
  assert(Number(f.storage.get('nezuko-greeting-at')) > 0, 'this browser remembers when it was greeted');
  assert.equal(f.chats(), 0, 'nothing is saved before you reply');
  // 回复：问候随第一条消息发出去，留在对话开头。
  await f.api.send(); await f.settle();
  const sent = JSON.parse(f.calls.filter(call => call.path === '/api/runs').at(-1).options.body);
  assert.deepEqual(sent.greeting, { id: greetingId }); assert.equal(sent.message, '我来啦');
  s = f.api.snapshot();
  assert.equal(s.greeting, null); assert.deepEqual(plain(s.messages.map(row => row.role)), ['assistant', 'user', 'assistant']); assert.equal(s.messages[0].id, 'm_' + greetingId);
  assert.equal(f.element('#messages').children[0], node, 'the greeting stays where it was');
  // 本地服务的快照（问候已写进历史）接上以后，问候仍是第一条，还是同一条消息。
  const saved = f.saved.get(id); assert.equal(saved.messages[0].id, 'm_' + greetingId);
  f.update(id, { ...saved, busy: false, runId: null, messages: saved.messages.map(row => ({ ...row, status: 'done', content: row.content || '收到。' })) }, { terminal: true }); await f.settle();
  assert.deepEqual(plain(f.api.snapshot().messages.map(row => [row.role, row.content])), [['assistant', '你来啦，今天也辛苦了。'], ['user', '我来啦'], ['assistant', '收到。']]);
  assert.equal(f.element('#messages').children[0], node);
  // 下一条消息不再带问候。
  f.api.setDraft('第二句'); await f.api.send(); await f.settle();
  assert.equal(JSON.parse(f.calls.filter(call => call.path === '/api/runs').at(-1).options.body).greeting, undefined);
  assert.equal(f.greetingStore.posts.length, 1); assert.equal(greetEvents(f), 1); assert.equal(f.warnings.length, 0); f.close();
});

test('The greeting comes once per empty conversation and once every three hours; a refresh or a quick new conversation shows the welcome page', async () => {
  const f = fixture({ status: { greeting: true } }); f.greetingStore.responses.push(greetingReply(1)); await f.settle();
  assert.equal(f.api.snapshot().greeting.status, 'ready'); assert.equal(f.greetingStore.posts.length, 1);
  // 同一段空对话不再要：重新检测连接、直接调接口都不会。
  await f.api.checkConnection(); await f.settle(); assert.equal(await f.api.greet(), null); assert.equal(f.greetingStore.posts.length, 1);
  // 点“新对话”：刚打过招呼，直接显示欢迎页；没回复的问候丢掉，也没有保存任何东西。
  f.api.newConversation(); await f.settle();
  assert.equal(f.greetingStore.posts.length, 1); assert.equal(f.api.snapshot().greeting, null); assert.equal(f.api.snapshot().messages.length, 0);
  assert.equal(f.element('#welcome').hidden, false); assert.equal(f.element('#conversation').hidden, true); assert.equal(f.chats(), 0);
  // 刷新页面：这台浏览器记着时间，也不再打招呼。
  const again = fixture({ storage: f.storage, status: { greeting: true } }); again.greetingStore.responses.push(greetingReply(2)); await again.settle();
  assert.equal(again.greetingStore.posts.length, 0); assert.equal(again.api.snapshot().greeting, null); assert.notEqual(again.element('#welcome')?.hidden, true, 'the welcome page is as it was'); again.close();
  // 过了 3 小时：再打开页面又会打招呼。
  for (const key of ['nezuko-greeting-at', 'nezuko-greeting-tried']) f.storage.set(key, String(Date.now() - 3 * 60 * 60 * 1000 - 1000));
  const later = fixture({ storage: f.storage, status: { greeting: true } }); later.greetingStore.responses.push(greetingReply(3)); await later.settle();
  assert.equal(later.greetingStore.posts.length, 1); assert.equal(later.api.snapshot().greeting.status, 'ready'); later.close();
  // 开场问候关着（状态里 greeting 为 false）：不问。
  const off = fixture({ status: { greeting: false } }); await off.settle();
  assert.equal(off.greetingStore.posts.length, 0); assert.notEqual(off.element('#welcome')?.hidden, true); off.close();
  assert.equal(f.warnings.length, 0); f.close();
});

test('A greeting that fails, is switched off, or is still coming when you move on leaves the welcome page and the chat alone', async () => {
  // 失败：照常显示欢迎页；不算打过招呼，但 10 分钟内不再去要，过了再试。
  const f = fixture({ status: { greeting: true } }); f.greetingStore.responses.push({ body: { greeting: null, reason: 'failed' } }); await f.settle();
  assert.equal(f.api.snapshot().greeting, null); assert.equal(f.api.snapshot().messages.length, 0);
  assert.equal(f.element('#welcome').hidden, false); assert.equal(f.element('#conversation').hidden, true); assert.equal(f.element('#messages').children.length, 0);
  assert.equal(f.storage.has('nezuko-greeting-at'), false); assert(Number(f.storage.get('nezuko-greeting-tried')) > 0); assert.equal(greetEvents(f), 0);
  f.api.newConversation(); await f.settle(); assert.equal(f.greetingStore.posts.length, 1, 'no retry right away');
  f.storage.set('nezuko-greeting-tried', String(Date.now() - 10 * 60 * 1000 - 1000)); f.greetingStore.responses.push(greetingReply(6));
  f.api.newConversation(); await f.settle();
  assert.equal(f.greetingStore.posts.length, 2, 'ten minutes later a new conversation asks again'); assert.equal(f.api.snapshot().greeting.status, 'ready'); assert(Number(f.storage.get('nezuko-greeting-at')) > 0); f.close();
  // 连不上本地服务：也是欢迎页。
  const lost = fixture({ status: { greeting: true } }); lost.greetingStore.responses.push({ network: true }); await lost.settle();
  assert.equal(lost.api.snapshot().greeting, null); assert.equal(lost.element('#welcome').hidden, false); assert.equal(lost.warnings.length, 0); lost.close();
  // 本地服务说关着：不算打过招呼。
  const off = fixture({ status: { greeting: true } }); off.greetingStore.responses.push({ body: { greeting: null, reason: 'off' } }); await off.settle();
  assert.equal(off.storage.has('nezuko-greeting-at'), false); assert.equal(off.storage.has('nezuko-greeting-tried'), false, 'asking a service that has it off is not an attempt'); off.close();
  // 还在生成时就发出第一条消息：问候不要了，这条消息照常发，不带问候；晚到的回答也不理。
  const busy = fixture({ status: { greeting: true } }), hold = deferred(), slow = greetingReply(4); slow.hold = hold; busy.greetingStore.responses.push(slow); await busy.settle();
  assert.equal(busy.api.snapshot().greeting.status, 'pending');
  busy.api.setDraft('不用等了'); await busy.api.send(); await busy.settle();
  assert.equal(busy.greetingStore.posts[0].signal.aborted, true, 'the page stopped waiting for it');
  assert.equal(JSON.parse(busy.calls.filter(call => call.path === '/api/runs').at(-1).options.body).greeting, undefined);
  assert.deepEqual(plain(busy.api.snapshot().messages.map(row => row.role)), ['user', 'assistant']); assert.equal(busy.api.snapshot().greeting, null);
  hold.resolve(); await busy.settle();
  assert.deepEqual(plain(busy.api.snapshot().messages.map(row => row.role)), ['user', 'assistant'], 'a late answer is ignored'); assert.equal(greetEvents(busy), 0); busy.close();
  // 还在生成时打开一段历史对话：问候丢掉，显示那段对话。
  const history = savedView('c_greeting_history_0001', [{ input: '以前聊过', output: '记得' }]);
  const moving = fixture({ status: { greeting: true }, saved: new Map([['c_greeting_history_0001', history]]) }), wait = deferred(), pending = greetingReply(5); pending.hold = wait; moving.greetingStore.responses.push(pending); await moving.settle();
  assert.equal(moving.api.snapshot().greeting.status, 'pending');
  await moving.api.openConversation('c_greeting_history_0001'); await moving.settle();
  assert.equal(moving.greetingStore.posts[0].signal.aborted, true); assert.equal(moving.api.snapshot().greeting, null);
  assert.deepEqual(plain(moving.api.snapshot().messages.map(row => row.content)), ['以前聊过', '记得']);
  wait.resolve(); await moving.settle(); assert.deepEqual(plain(moving.api.snapshot().messages.map(row => row.content)), ['以前聊过', '记得']);
  assert.equal(greetEvents(moving), 0); assert.equal(moving.warnings.length, 0); moving.close();
});

test('The greeting switch in Settings saves only GREETING, follows the local settings and rolls back when saving fails', async () => {
  const f = fixture({ status: { greeting: true }, settings: { GREETING: 'on' } }); await f.settle();
  const toggle = f.element('#setting-GREETING'), result = () => f.element('#greeting-result'), asked = f.greetingStore.posts.length;
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().greetingSetting.enabled, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' });
  assert.equal(f.api.snapshot().greetingSetting.saving, true); assert.equal(toggle.disabled, true); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { GREETING: 'off' });
  assert.equal(f.api.snapshot().greetingSetting.enabled, false); assert.equal(toggle.checked, false); assert.equal(toggle.disabled, false);
  assert.equal(result().textContent, '已关闭开场问候：新的对话直接显示欢迎页。'); assert.equal(result().dataset.state, 'ready');
  // 关着时点“新对话”不会问。
  f.storage.delete('nezuko-greeting-at'); f.storage.delete('nezuko-greeting-tried'); f.api.newConversation(); await f.settle(); assert.equal(f.greetingStore.posts.length, asked);
  // 保存失败：开关回到原来的样子。
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(result().dataset.state, 'error'); assert.match(result().textContent, /无法写入 config.env/);
  // 打开设置时读到的值也会同步过来；控制器接口也能改。
  f.settingsStore.settings.GREETING = 'on'; await f.api.loadSettings(); await f.settle(); assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().greetingSetting.enabled, true);
  await f.api.setGreetingEnabled(false); assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { GREETING: 'off' }); assert.equal(f.api.snapshot().greetingSetting.enabled, false);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 人物跟着她说的话做动作 ----
const cueEvents = f => f.windowEvents.filter(event => event.type === 'nezuko:cue').map(event => event.detail.cue);
test('Only new words in the conversation on screen become cues; opening, switching back, a reconnect and background runs add none', async () => {
  const f = fixture({ motion: true }); await f.settle();
  f.api.setDraft('第一问'); await f.api.send(); await f.settle(); const a = f.api.snapshot().sessionId;
  advance(f, a, '（歪头）'); await f.settle();
  advance(f, a, '（歪头）嗯嗯'); await f.settle();
  assert.deepEqual(cueEvents(f), ['tilt'], 'cues follow the words as they arrive; 嗯嗯 waits for its ！');
  advance(f, a, '（歪头）嗯嗯！早…上好。`（笑）`', { terminal: true }); await f.settle();
  assert.deepEqual(cueEvents(f), ['tilt', 'nod'], 'each cue once, none from code');
  // B on screen: its words play. Then A on screen: opening it plays nothing, and B going on in the background neither.
  f.api.newConversation(); f.api.setDraft('第二问'); await f.api.send(); await f.settle(); const b = f.api.snapshot().sessionId;
  advance(f, b, '哈哈'); await f.settle(); assert.deepEqual(cueEvents(f), ['tilt', 'nod', 'smile']);
  await f.api.openConversation(a); await f.settle();
  assert.deepEqual(cueEvents(f).length, 3, 'opening a saved conversation adds nothing');
  advance(f, b, '哈哈（点头）'); await f.settle();
  assert.deepEqual(cueEvents(f).length, 3, 'a conversation in the background adds nothing');
  // Back to B while it still runs: what it said meanwhile stays still, what it says next plays.
  await f.api.openConversation(b); await f.settle();
  assert.deepEqual(cueEvents(f).length, 3, 'switching back adds nothing for the words said meanwhile');
  advance(f, b, '哈哈（点头）（打哈欠）'); await f.settle();
  assert.deepEqual(cueEvents(f).slice(3), ['drowsy']);
  // The view connection drops; the snapshot that catches up after the reconnect adds nothing.
  f.pipes.filter(pipe => pipe.id === b && !pipe.ended).at(-1).close(); await f.settle();
  advance(f, b, '哈哈（点头）（打哈欠）（歪头）'); await f.timer(400);
  assert.equal(f.api.snapshot().messages.at(-1).content, '哈哈（点头）（打哈欠）（歪头）'); assert.deepEqual(cueEvents(f).slice(3), ['drowsy']);
  advance(f, b, '哈哈（点头）（打哈欠）（歪头）', { terminal: true }); await f.settle();
  // A new reply in the conversation on screen plays from its first words.
  f.api.setDraft('第三问'); await f.api.send(); await f.settle();
  advance(f, b, '（脸红）'); await f.settle(); assert.deepEqual(cueEvents(f).slice(4), ['blush']);
  // With the character's motion switched off nothing plays, and nothing is made up for when it comes back on.
  f.element('#motion-toggle').dispatchEvent({ type: 'click' });
  advance(f, b, '（脸红）（歪头）'); await f.settle(); assert.deepEqual(cueEvents(f).slice(4), ['blush']);
  f.element('#motion-toggle').dispatchEvent({ type: 'click' });
  advance(f, b, '（脸红）（歪头）嘿嘿'); await f.settle(); assert.deepEqual(cueEvents(f).slice(4), ['blush', 'smile']);
  assert.equal(f.calls.filter(call => call.path === '/api/cancel').length, 0); assert.equal(f.warnings.length, 0); f.close();
});

test('A reply sent and left before the service took it plays nothing for what it said meanwhile once you come back', async () => {
  const f = fixture({ motion: true }); await f.settle();
  const gate = f.delayStart(); f.api.setDraft('发出去就走开'); const sending = f.api.send(); await f.settle(); const a = f.api.snapshot().sessionId;
  f.api.newConversation(); gate.resolve(); await sending; await f.settle();
  advance(f, a, '（歪头）嗯嗯！'); await f.settle();
  await f.api.openConversation(a); await f.settle();
  assert.deepEqual(cueEvents(f), [], 'coming back only catches up');
  advance(f, a, '（歪头）嗯嗯！（脸红）', { terminal: true }); await f.settle();
  assert.deepEqual(cueEvents(f), ['blush'], 'what she says after that plays');
  assert.equal(f.chats(), 1); f.close();
});

test('The opening greeting plays its cues except the nod, which the greeting already does; less motion plays none', async () => {
  const f = fixture({ motion: true, status: { greeting: true } }); f.greetingStore.responses.push(greetingReply(1, '（歪头）嗯嗯！你来啦。', 'demon')); await f.settle();
  assert.equal(greetEvents(f), 1); assert.deepEqual(cueEvents(f), ['tilt']);
  f.close();
  // The system asks for less motion: even with the motion switched on by hand, her words play nothing.
  const quiet = fixture({ motion: true, reducedMotion: true }); await quiet.settle();
  quiet.element('#motion-toggle').dispatchEvent({ type: 'click' }); assert.equal(quiet.element('#motion-toggle').getAttribute('aria-pressed'), 'true');
  quiet.api.setDraft('问一句'); await quiet.api.send(); await quiet.settle(); const id = quiet.api.snapshot().sessionId;
  advance(quiet, id, '（歪头）嗯嗯！', { terminal: true }); await quiet.settle();
  assert.deepEqual(cueEvents(quiet), []); quiet.close();
  // Without the motion engine on the page (it failed to load), the chat goes on without cues.
  const bare = fixture(); await bare.settle();
  bare.api.setDraft('问一句'); await bare.api.send(); await bare.settle();
  advance(bare, bare.api.snapshot().sessionId, '（歪头）', { terminal: true }); await bare.settle();
  assert.deepEqual(cueEvents(bare), []); assert.equal(bare.api.snapshot().messages.at(-1).content, '（歪头）'); bare.close();
});

// ---- 分条回复 ----
const bubbles = f => plain(f.api.snapshot().replyBubbles);
// 某条回复的正文：气泡里的字（最后的“正在输入”不算），不是气泡时是 null。
const bubbleTexts = (f, id) => {
  const node = f.element('#messages').children.find(child => child.record?.id === id), body = node?.children.find(child => child.className.split(/\s+/).includes('message-body'));
  return body?.split ? body.children.filter(child => child.className === 'reply-bubble').map(child => child.textContent) : null;
};
const bodyText = (f, id) => f.element('#messages').children.find(child => child.record?.id === id)?.children.find(child => child.className.split(/\s+/).includes('message-body'))?.textContent;
test('A chatty reply streams in as bubbles: typing dots before the next one, a short pause when the model is too fast, and all at once from the history', async () => {
  const clock = { now: Date.UTC(2026, 8, 30, 4) }, f = fixture({ motion: true, clock }); await f.settle();
  f.api.setDraft('陪我聊聊'); await f.api.send(); await f.settle(); const id = f.api.snapshot().sessionId, reply = () => f.api.snapshot().messages.at(-1);
  advance(f, id, '好呀，我在呢。'); await f.settle();
  assert.deepEqual(bubbles(f), [], 'one paragraph so far is one message, as before'); assert.equal(bodyText(f, reply().id), '好呀，我在呢。');
  advance(f, id, '好呀，我在呢。\n\n'); await f.settle();
  assert.deepEqual(bubbles(f), [{ id: reply().id, parts: 1, shown: 1, typing: true }], 'a blank line: she is typing the next one');
  // The second part comes 2 s later, slower than she would type it: it shows at once and the dots go.
  clock.now += 2000; advance(f, id, '好呀，我在呢。\n\n今天也辛苦啦。'); await f.settle();
  assert.deepEqual(bubbles(f), [{ id: reply().id, parts: 2, shown: 2, typing: false }]);
  assert.deepEqual(bubbleTexts(f, reply().id), ['好呀，我在呢。', '今天也辛苦啦。']);
  // The third comes right after it and the reply ends: it waits as long as she would take to type it (0.52 s), with the dots.
  advance(f, id, '好呀，我在呢。\n\n今天也辛苦啦。\n\n早点休息哦。', { terminal: true }); await f.settle();
  assert.equal(reply().status, 'done'); assert.equal(reply().content, '好呀，我在呢。\n\n今天也辛苦啦。\n\n早点休息哦。', 'still one message with the whole text');
  assert.deepEqual(bubbles(f), [{ id: reply().id, parts: 3, shown: 2, typing: true }]);
  // The pause timer was set for 520 ms. Run it while the clock is 1 ms short: nothing yet, it looks again 1 ms later.
  clock.now += 519; await f.timer(520);
  assert.deepEqual(bubbles(f), [{ id: reply().id, parts: 3, shown: 2, typing: true }]);
  clock.now += 1; await f.timer(1);
  assert.deepEqual(bubbles(f), [{ id: reply().id, parts: 3, shown: 3, typing: false }]);
  assert.deepEqual(bubbleTexts(f, reply().id), ['好呀，我在呢。', '今天也辛苦啦。', '早点休息哦。']);
  // Reloaded: the saved reply shows all its bubbles at once, with no waiting.
  f.close(); const again = fixture({ storage: f.storage, saved: f.saved, motion: true, clock }); await again.settle();
  assert.equal(again.api.snapshot().sessionId, id);
  assert.deepEqual(bubbles(again), [{ id: reply().id, parts: 3, shown: 3, typing: false }]);
  assert.deepEqual(bubbleTexts(again, reply().id), ['好呀，我在呢。', '今天也辛苦啦。', '早点休息哦。']);
  assert.equal(f.warnings.length + again.warnings.length, 0); again.close();
});

test('Real help, web search and the greeting stay one message; with 分条回复 off in Settings every reply is one message', async () => {
  const id = 'c_split_fixture_00000001', chat = '嗯嗯！\n\n一起…玩？', code = '好的，写好了。\n\n```js\nconsole.log(1)\n```\n\n试试看吧。', searched = '查到了。\n\n明天有雨。';
  const view = savedView(id, [{ input: '陪我玩', output: chat }, { input: '写段代码', output: code }, { input: '查天气', output: searched }]);
  view.messages[5].search = { enabled: true, status: 'completed', occurred: true, requests: 1, sources: [], citations: [], calls: [] };
  view.messages.unshift({ id: 'greeting_0', role: 'assistant', content: '早呀。\n\n今天也要加油。', status: 'done', note: '', runId: null, turnId: 'greeting_0', greeting: { persona: 'human', at: 1 } });
  const f = fixture({ motion: true, saved: new Map([[id, view]]) }); await f.settle();
  await f.api.openConversation(id); await f.settle();
  assert.deepEqual(bubbles(f), [{ id: 'assistant_0', parts: 2, shown: 2, typing: false }], 'only the chat is split, all at once');
  assert.equal(bodyText(f, 'assistant_1'), code); assert.equal(bodyText(f, 'assistant_2'), searched); assert.equal(bodyText(f, 'greeting_0'), '早呀。\n\n今天也要加油。');
  const toggle = f.element('#setting-CHAT_SPLIT'), result = () => f.element('#chat-split-result');
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().chatSplitSetting.enabled, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().chatSplitSetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { CHAT_SPLIT: 'off' }); assert.equal(result().dataset.state, 'ready');
  assert.deepEqual(bubbles(f), [], 'redrawn at once as one message'); assert.equal(bodyText(f, 'assistant_0'), chat);
  // Saving fails: the switch goes back and the reply stays as it is.
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(result().dataset.state, 'error'); assert.deepEqual(bubbles(f), []);
  await f.api.setChatSplitEnabled(true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { CHAT_SPLIT: 'on' }); assert.deepEqual(bubbleTexts(f, 'assistant_0'), ['嗯嗯！', '一起…玩？']);
  // What Settings reads is followed too.
  f.settingsStore.settings.CHAT_SPLIT = 'off'; await f.api.loadSettings(); await f.settle();
  assert.equal(toggle.checked, false); assert.deepEqual(bubbles(f), []);
  assert.equal(f.warnings.length, 0); f.close();
  // Without the motion engine on the page (it failed to load), replies are one message as before.
  const bare = fixture({ saved: new Map([[id, view]]) }); await bare.settle(); await bare.api.openConversation(id); await bare.settle();
  assert.deepEqual(bubbles(bare), []); assert.equal(bodyText(bare, 'assistant_0'), chat); bare.close();
});

// ---- 提醒和待办 ----
// 和 /api/reminders 回的一样：提醒（r 开头）有时间，待办（t 开头）没有。
const reminderItem = (id, text, extra = {}) => { const todo = id[0] === 't'; return { id, kind: todo ? 'todo' : 'reminder', text, at: todo ? null : Date.UTC(2026, 9, 7, 7, 34), when: todo ? '' : '10月7日 星期三（今天） 15:34', repeat: 'none', repeatText: todo ? '' : '不重复', status: 'pending', statusText: '待提醒', firedAt: null, endedAt: null, late: false, conversationId: null, messageId: null, ...extra }; };
const firedItem = (id, text, extra = {}) => reminderItem(id, text, { status: 'fired', statusText: '已提醒', firedAt: 1, ...extra });
const toastOf = f => ({ hidden: f.element('#reminder-toast').hidden, text: f.element('#reminder-toast-text').textContent, open: !f.element('#reminder-toast-open').hidden });
const nods = f => f.windowEvents.filter(event => event.type === 'nezuko:cue' && event.detail.cue === 'nod').length;
const reminderRows = (f, selector) => plain(f.element(selector).children.map(row => [row.dataset.id, row.className, row.children[0].textContent, row.children[1].textContent, (row.children[2]?.children || []).map(button => button.textContent)]));

test('A reminder that comes while the page is open pops up, she nods, a notification goes out with permission, and the conversation it was set in shows her words; ones from before say how many', async () => {
  const id = 'c_reminder_fixture_0001', view = savedView(id, [{ input: '半小时后提醒我喝水', output: '设好啦，半小时后提醒你喝水。' }]);
  const notes = []; class Notice { static permission = 'granted'; constructor(title, options) { notes.push({ title, ...options }); } close() {} }
  const f = fixture({ motion: true, saved: new Map([[id, view]]) }); f.window.Notification = Notice;
  f.reminderStore.view.unseen = [firedItem('r0000a1', '带伞', { conversationId: 'c_reminder_other_0001' }), firedItem('r0000a2', '给妈妈打电话', { firedAt: 2, conversationId: 'c_reminder_other_0002' })];
  await f.settle();
  // 打开页面时：之前到点、还没提示过的，提示“你有 N 条提醒”，她点一下头；那时你不在，不再补发通知。提示过的告诉本地服务。
  assert.deepEqual(toastOf(f), { hidden: false, text: '你有 2 条提醒，最近一条：给妈妈打电话', open: true });
  assert.equal(nods(f), 1); assert.deepEqual(notes, []);
  assert.deepEqual(plain(f.reminderStore.posts), [{ path: '/api/reminders/seen', body: { ids: ['r0000a1', 'r0000a2'] } }]);
  f.element('#reminder-toast-close').dispatchEvent({ type: 'click' }); assert.equal(toastOf(f).hidden, true);
  // 正看着设提醒的那段对话时到点：本地服务在那段对话里追加了她的话；下一次询问时提示“到点啦：喝水”、发一条通知，那段对话重新读一次。
  await f.api.openConversation(id); await f.settle();
  const fired = JSON.parse(JSON.stringify(f.saved.get(id)));
  fired.messages.push({ id: 'm_reminder_r0000a3_1', role: 'assistant', content: '到点啦，记得喝水哦。', status: 'done', note: '', runId: null, turnId: 'm_reminder_r0000a3_1', reminder: { id: 'r0000a3', at: 1, late: false, persona: 'human' } });
  f.update(id, fired); f.reminderStore.view.unseen = [firedItem('r0000a3', '喝水', { firedAt: 3, conversationId: id, messageId: 'm_reminder_r0000a3_1' })];
  assert.equal(f.api.snapshot().messages.length, 2, 'nothing pushes it to the page by itself');
  await f.timer(15000);
  assert.deepEqual(toastOf(f), { hidden: false, text: '到点啦：喝水', open: true });
  assert.deepEqual(notes, [{ title: '祢豆子：到点啦', body: '喝水', tag: 'nezuko-reminder-r0000a3' }]); assert.equal(nods(f), 2);
  const last = f.api.snapshot().messages.at(-1); assert.equal(last.content, '到点啦，记得喝水哦。'); assert.equal(last.reminder.id, 'r0000a3');
  const node = messageNode(f, 'm_reminder_r0000a3_1');
  assert.equal(node.querySelector('.message-label').textContent, '✿ 祢豆子 · 提醒'); assert.equal(node.classList.contains('reminder'), true);
  assert.equal(node.turnButton.hidden, true, 'her reminder is not a reply to regenerate'); assert.equal(messageNode(f, 'assistant_0').turnButton.hidden, true);
  assert.deepEqual(plain(f.reminderStore.posts.at(-1)), { path: '/api/reminders/seen', body: { ids: ['r0000a3'] } });
  // “去看看”：已经在这段对话里，就留在这里，提示收起来。再问一次没有新的，不再提示。
  f.element('#reminder-toast-open').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(toastOf(f).hidden, true); assert.equal(f.api.snapshot().sessionId, id);
  await f.timer(15000); assert.equal(toastOf(f).hidden, true); assert.equal(notes.length, 1); assert.equal(f.reminderStore.posts.length, 2);
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
  // 别的对话里的提醒：提示上的“去看看”打开那段对话。没有通知的权限时只在页面里提示；少一些动效时她不点头。
  const other = 'c_reminder_fixture_0002', quiet = fixture({ motion: true, reducedMotion: true, saved: new Map([[other, savedView(other, [{ input: '明早八点提醒我带伞', output: '好。' }])]]) });
  const asked = []; quiet.window.Notification = class { static permission = 'default'; constructor(title) { asked.push(title); } };
  await quiet.settle(); quiet.reminderStore.view.unseen = [firedItem('r0000a4', '带伞', { conversationId: other })];
  await quiet.timer(15000);
  assert.deepEqual(toastOf(quiet), { hidden: false, text: '到点啦：带伞', open: true }); assert.deepEqual(asked, []); assert.equal(nods(quiet), 0);
  quiet.element('#reminder-toast-open').dispatchEvent({ type: 'click' }); await quiet.settle();
  assert.equal(quiet.api.snapshot().sessionId, other); assert.equal(toastOf(quiet).hidden, true); assert.equal(quiet.warnings.length, 0); quiet.close();
});

test('The notebook lists the coming reminders, the todos and what happened; a reminder can be cancelled and a todo finished, and a refusal is shown', async () => {
  const f = fixture(); f.window.Notification = class { static permission = 'default'; static asked = 0; static requestPermission() { this.asked++; this.permission = 'granted'; return Promise.resolve('granted'); } };
  Object.assign(f.reminderStore.view, {
    upcoming: [reminderItem('r0000b1', '交报告', { when: '10月16日 星期五 15:00' }), reminderItem('r0000b2', '早点睡', { when: '10月7日 星期三（今天） 22:00', repeat: 'daily', repeatText: '每天' })],
    todos: [reminderItem('t0000b3', '买猫粮')],
    history: [firedItem('r0000b4', '喝水', { conversationId: 'c_reminder_fixture_0003' }), reminderItem('r0000b5', '带伞', { status: 'missed', statusText: '错过了', endedAt: 4, when: '10月6日 星期二（昨天） 08:00' }), firedItem('r0000b6', '看锅', { late: true, when: '10月7日 星期三（今天） 15:06', conversationId: 'c_reminder_fixture_0003' })],
  });
  await f.settle(); await f.api.openNotebook(); await f.settle();
  // 第三页：用键盘从第二页翻过去，Home 回到第一页，End 到最后一页（第五页“她画的画”），再往左两页回到这里。
  f.api.setNotebookPage('memory'); f.element('#notebook-tab-memory').dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} }); await f.settle();
  assert.equal(f.api.snapshot().notebook.page, 'reminders');
  f.element('#notebook-tab-reminders').dispatchEvent({ type: 'keydown', key: 'Home', preventDefault() {} }); assert.equal(f.api.snapshot().notebook.page, 'diary');
  f.element('#notebook-tab-diary').dispatchEvent({ type: 'keydown', key: 'End', preventDefault() {} }); await f.settle(); assert.equal(f.api.snapshot().notebook.page, 'drawings');
  f.element('#notebook-tab-drawings').dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault() {} }); await f.settle(); assert.equal(f.api.snapshot().notebook.page, 'moments');
  f.element('#notebook-tab-moments').dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault() {} }); await f.settle(); assert.equal(f.api.snapshot().notebook.page, 'reminders');
  assert.equal(f.element('#notebook-reminders').hidden, false); assert.equal(f.element('#notebook-diary').hidden, true); assert.equal(f.element('#notebook-tab-reminders').getAttribute('aria-selected'), 'true');
  assert.deepEqual(reminderRows(f, '#reminders-upcoming'), [['r0000b1', 'reminder-item reminder status-pending', '交报告', '10月16日 星期五 15:00', ['取消这个提醒']], ['r0000b2', 'reminder-item reminder status-pending', '早点睡', '10月7日 星期三（今天） 22:00 · 每天', ['取消这个提醒']]]);
  assert.deepEqual(reminderRows(f, '#reminders-todos'), [['t0000b3', 'reminder-item todo status-pending', '买猫粮', '待办', ['做完了', '不用做了']]]);
  assert.deepEqual(reminderRows(f, '#reminders-history'), [['r0000b4', 'reminder-item reminder status-fired', '喝水', '10月7日 星期三（今天） 15:34 · 已提醒', ['去看看']], ['r0000b5', 'reminder-item reminder status-missed', '带伞', '10月6日 星期二（昨天） 08:00 · 错过了', []], ['r0000b6', 'reminder-item reminder status-fired', '看锅', '10月7日 星期三（今天） 15:06 · 已提醒（晚了一会儿）', ['去看看']]]);
  for (const title of ['#reminders-upcoming-title', '#reminders-todos-title', '#reminders-history-title']) assert.equal(f.element(title).hidden, false, title);
  assert.equal(f.element('#reminders-note').textContent, ''); assert.equal(f.element('#reminders-open-settings').hidden, true);
  // 还没允许通知：可以在这里允许（和陪你专注是同一个权限）。
  assert.equal(f.element('#reminders-notify').hidden, false);
  f.element('#reminders-notify').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.window.Notification.asked, 1); assert.equal(f.element('#reminders-notify').hidden, true);
  // 取消一个提醒：挪进下面的记录里。
  f.element('#reminders-upcoming').children[0].children[2].children[0].dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.reminderStore.posts.at(-1)), { path: '/api/reminders/cancel', body: { id: 'r0000b1' } });
  assert.deepEqual(reminderRows(f, '#reminders-upcoming').map(row => row[2]), ['早点睡']);
  assert.deepEqual(reminderRows(f, '#reminders-history')[0].slice(1, 5), ['reminder-item reminder status-cancelled', '交报告', '10月16日 星期五 15:00 · 已取消', []]);
  // 待办做完了：待办那一栏空了就不显示。
  f.element('#reminders-todos').children[0].children[2].children[0].dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.reminderStore.posts.at(-1)), { path: '/api/reminders/done', body: { id: 't0000b3' } });
  assert.equal(f.element('#reminders-todos').hidden, true); assert.equal(f.element('#reminders-todos-title').hidden, true);
  assert.deepEqual(reminderRows(f, '#reminders-history')[0].slice(1, 4), ['reminder-item todo status-done', '买猫粮', '已完成']);
  // 本地服务拒绝：说明原因，列表不变。
  f.reminderStore.failures.push({ status: 500, error: '无法写入提醒和待办 data/reminders.json，请确认磁盘空间，以及文件没有被其他程序占用。' });
  await assert.rejects(f.api.cancelReminder('r0000b2'), /无法写入提醒和待办/);
  assert.equal(f.element('#reminders-note').textContent, '无法写入提醒和待办 data/reminders.json，请确认磁盘空间，以及文件没有被其他程序占用。'); assert.equal(f.element('#reminders-note').dataset.state, 'error');
  assert.deepEqual(reminderRows(f, '#reminders-upcoming').map(row => row[2]), ['早点睡']);
  // “去看看”：合上小本子，打开提醒的那段对话。
  f.element('#reminders-history').children.find(row => row.dataset.id === 'r0000b4').children[2].children[0].dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#notebook').open, false); assert.equal(f.api.snapshot().sessionId, 'c_reminder_fixture_0003');
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
  // 什么都还没有：说怎么跟她说。
  const empty = fixture(); await empty.settle(); await empty.api.openNotebook(); empty.api.setNotebookPage('reminders'); await empty.settle();
  assert.equal(empty.element('#reminders-note').textContent, '还没有提醒和待办。聊天时跟她说“明早八点提醒我带伞”“记一下要买猫粮”，她就会记下来。');
  assert.equal(empty.element('#reminders-upcoming').hidden, true); assert.equal(empty.element('#reminders-history-title').hidden, true); empty.close();
});

test('The reminders switch in Settings saves only REMINDERS; while it is off the page stops asking and the notebook says why', async () => {
  const f = fixture({ settings: { REMINDERS: 'on' } }); await f.settle();
  const toggle = f.element('#setting-REMINDERS'), result = () => f.element('#reminders-result'), polling = () => [...f.timers.values()].some(timer => timer.delay === 15000);
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().remindersSetting.enabled, true); assert.equal(polling(), true); assert.equal(f.reminderStore.reads, 1);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().remindersSetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { REMINDERS: 'off' }); assert.equal(toggle.checked, false); assert.equal(polling(), false, 'no more asking');
  assert.equal(result().textContent, '已关闭提醒和待办：她不再帮你设提醒、记待办，到点也不会叫你。'); assert.equal(result().dataset.state, 'ready');
  await f.api.openNotebook(); f.api.setNotebookPage('reminders'); await f.settle();
  assert.equal(f.element('#reminders-note').textContent, '提醒和待办关着：她不会帮你设提醒、记待办，到点也不会叫你；已经有的还留在这里。');
  assert.equal(f.element('#reminders-open-settings').hidden, false);
  f.element('#reminders-open-settings').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#notebook').open, false); assert.equal(f.element('#connection-settings').open, true);
  // 保存失败：开关回到原来的样子。
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(result().dataset.state, 'error'); assert.match(result().textContent, /无法写入 config.env/); assert.equal(polling(), false);
  await f.api.setRemindersEnabled(true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { REMINDERS: 'on' }); assert.equal(toggle.checked, true); assert.equal(polling(), true);
  assert.equal(result().textContent, '已打开提醒和待办：聊天时跟她说什么时候提醒你，到点她会在那段对话里叫你。');
  // 设置页读到的值也跟着。
  f.settingsStore.settings.REMINDERS = 'off'; await f.api.loadSettings(); await f.settle(); assert.equal(toggle.checked, false); assert.equal(polling(), false);
  assert.equal(f.warnings.length, 0); f.close();
  // 本地服务那边关着：一打开页面就不问。
  const off = fixture({ status: { reminders: false }, settings: { REMINDERS: 'off' } }); await off.settle();
  assert.equal(off.element('#setting-REMINDERS').checked, false); assert.equal([...off.timers.values()].some(timer => timer.delay === 15000), false); off.close();
});

test('Setting a reminder in a reply is one small line, not a tool panel; the answer after it does not repeat her name', async () => {
  const id = 'c_reminder_fixture_0004', view = savedView(id, [{ input: '半小时后提醒我喝水，顺便看看我有哪些提醒', output: '' }]);
  view.messages[1].tools = [
    { id: 'call_1', name: 'set_reminder', label: '设提醒', status: 'done', args: '{"at":"2026-10-07T15:34:00+08:00","text":"喝水"}', result: '设好了提醒：10月7日 星期三（今天） 15:34，喝水，不重复。\n（id r0000c1。到点时会在这段对话里提醒对方。用你自己的口吻简短确认时间和事情就好，不用提 id。）' },
    { id: 'call_2', name: 'list_reminders', label: '看提醒和待办', status: 'done', args: '{}', result: '还没到的提醒 1 条：r0000c1 10月7日 星期三（今天） 15:34 喝水（不重复）。\n没做完的待办：没有。' },
    { id: 'call_3', name: 'cancel_or_done', label: '取消或完成', status: 'error', args: '{"text":"带伞"}', error: '没有找到内容里有“带伞”的提醒或待办。' },
    { id: 'call_4', name: 'add_todo', label: '记待办', status: 'running', args: '{"text":"买猫粮"}' },
  ];
  view.messages.push({ id: 'assistant_0b', role: 'assistant', content: '设好啦，半小时后提醒你喝水。', status: 'done', note: '', runId: 'run_0', turnId: 'run_0' });
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const tools = messageNode(f, 'assistant_0').querySelector('.message-tools');
  assert.deepEqual(plain(tools.children.map(line => [line.tagName, line.className, line.dataset.tool, line.dataset.status, line.textContent])), [
    ['p', 'tool-reminder', 'set_reminder', 'done', '⏰ 设好了提醒：10月7日 星期三（今天） 15:34，喝水，不重复。'],
    ['p', 'tool-reminder', 'list_reminders', 'done', '📋 看了一眼提醒和待办'],
    ['p', 'tool-reminder', 'cancel_or_done', 'error', '✔ 没办成：没有找到内容里有“带伞”的提醒或待办。'],
    ['p', 'tool-reminder', 'add_todo', 'running', '📝 正在记待办…'],
  ]);
  assert.equal(messageNode(f, 'assistant_0').classList.contains('continued'), false);
  assert.equal(messageNode(f, 'assistant_0b').classList.contains('continued'), true, 'the answer of the same turn goes on under the same name');
  assert.equal(messageNode(f, 'assistant_0b').turnButton.hidden, false, 'the answer can still be regenerated');
  assert.equal(f.warnings.length, 0); f.close();
});

test('Her drawing is the picture itself above the answer and opens in the page; drawing and failed drawings are one small line', async () => {
  const id = 'c_drawing_fixture_0001', view = savedView(id, [{ input: '给我画一张月下的小木屋', output: '' }]);
  view.messages[1].tools = [
    { id: 'call_1', name: 'draw_picture', label: '画画', status: 'done', args: '{"prompt":"月下的小木屋"}', result: '画好了，这张画已经显示给对方了。', refs: ['upload:' + uploadId('a')] },
    { id: 'call_2', name: 'draw_picture', label: '画画', status: 'running', args: '{"prompt":"樱花"}' },
    { id: 'call_3', name: 'draw_picture', label: '画画', status: 'error', args: '{"prompt":"x"}', error: '这张画没能画出来：内容没通过硅基流动的审核，换个说法或者换个画面试试。' },
    { id: 'call_4', name: 'draw_picture', label: '画画', status: 'done', refs: ['upload:' + uploadId('b', 'jpg'), 'C:\\not\\an\\upload.png'] },
  ];
  view.messages.push({ id: 'assistant_0b', role: 'assistant', content: '画好啦，你看看喜不喜欢。', status: 'done', note: '', runId: 'run_0', turnId: 'run_0' });
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const tools = messageNode(f, 'assistant_0').querySelector('.message-tools');
  assert.deepEqual(plain(tools.children.map(block => [block.className, block.dataset.status, block.textContent])), [
    ['tool-drawing', 'done', ''], ['tool-drawing', 'running', '🎨 正在画…'], ['tool-drawing', 'error', '🎨 没画成：这张画没能画出来：内容没通过硅基流动的审核，换个说法或者换个画面试试。'], ['tool-drawing', 'done', ''],
  ], 'no tool panel: the picture, or one line');
  const links = tools.previewLinks;
  assert.deepEqual(plain(links.map(link => [link.className, link.dataset.id, link.href, link.children[0].alt])), [
    ['message-image-link drawing-link', uploadId('a'), '/api/uploads/' + uploadId('a'), '祢豆子画的画'], ['message-image-link drawing-link', uploadId('b', 'jpg'), '/api/uploads/' + uploadId('b', 'jpg'), '祢豆子画的画'],
  ], 'only uploads become pictures');
  assert.equal(pressClick(links[1], { ctrlKey: true }).defaultPrevented, false, 'Ctrl-click is left to the browser');
  const event = pressClick(links[1]); await f.settle();
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(shot(f).imagePreview, { source: 'drawing', messageId: 'assistant_0', index: 1, count: 2, id: uploadId('b', 'jpg'), name: '祢豆子画的画' });
  assert.equal(f.api.stepImagePreview(1), true); assert.equal(shot(f).imagePreview.id, uploadId('a'), 'steps between this answer\'s drawings');
  assert.equal(f.api.openDrawingPreview('assistant_0', 2), false); assert.equal(f.api.openDrawingPreview('user_0', 0), false);
  f.element('#image-preview').close(); await f.settle(); assert.equal(shot(f).imagePreview, null);
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});

test('On SiliconFlow the settings show the provider and Chat Completions, the model fields offer the live list, and web search is greyed out', async () => {
  const f = fixture({ status: { provider: 'siliconflow', providerName: '硅基流动', webSearch: false, drawing: true }, settings: { API_BASE_URL: 'https://api.siliconflow.cn/v1', API_MODEL: 'Pro/moonshotai/Kimi-K2.6', API_MODEL_OPTIONS: ['Pro/moonshotai/Kimi-K2.6'], IMAGES: 'on', IMAGE_MODEL: 'Tongyi-MAI/Z-Image-Turbo' } });
  f.settingsStore.protocol = 'openai-completions'; f.settingsStore.provider = { id: 'siliconflow', name: '硅基流动', webSearch: false, drawing: true };
  f.modelsStore.view = { provider: 'siliconflow', providerName: '硅基流动', chat: [{ id: 'Qwen/Qwen3.6-35B-A3B', vision: true }, { id: 'zai-org/GLM-5.3', vision: false }, { id: 'Pro/moonshotai/Kimi-K2.6', vision: true }], image: ['Tongyi-MAI/Z-Image-Turbo', 'Qwen/Qwen-Image'] };
  await f.settle(); await f.api.loadSettings(); await f.settle();
  const toggle = f.element('#search-toggle');
  assert.equal(toggle.disabled, false); assert.equal(toggle.getAttribute('aria-disabled'), 'true'); assert.equal(toggle.title, '现在接的硅基流动没有联网搜索；点一下看看怎么换');
  f.api.setSearchEnabled(true); assert.equal(f.api.snapshot().searchEnabled, false, 'never sent with search on');
  assert.equal(f.element('#setting-API_PROTOCOL').textContent, 'OpenAI Chat Completions');
  assert.equal(f.element('#setting-PROVIDER').value, 'siliconflow');
  assert.deepEqual([f.element('#setting-IMAGES').checked, f.element('#setting-IMAGE_MODEL').value], [true, 'Tongyi-MAI/Z-Image-Turbo']);
  assert.equal(f.element('#setting-IMAGES').disabled, false); assert.equal(f.element('#drawing-unavailable').hidden, true, 'SiliconFlow can draw');
  assert.deepEqual(f.modelsStore.reads, ['/api/models'], 'the live list is asked for once the settings are read');
  assert.deepEqual(plain(f.element('#model-options-list').children.map(option => [option.value, option.label ?? null])), [['Pro/moonshotai/Kimi-K2.6', '能看图'], ['Qwen/Qwen3.6-35B-A3B', '能看图'], ['zai-org/GLM-5.3', null]], 'remembered first, then the rest; the tested vision models are marked');
  assert.deepEqual(plain(f.element('#image-model-options').children.map(option => option.value)), ['Tongyi-MAI/Z-Image-Turbo', 'Qwen/Qwen-Image']);
  assert.match(f.element('#model-list-status').textContent, /^硅基流动现有 3 个对话模型、2 个画画模型/);
  click(f.element('#model-list-refresh')); await f.settle(); assert.equal(f.modelsStore.reads.at(-1), '/api/models?refresh=1');
  // 选服务商就填上它的地址；地址改成别的就显示“其他”。保存时只交改过的项，密钥框填了才交。
  const provider = f.element('#setting-PROVIDER'), address = f.element('#setting-API_BASE_URL');
  provider.value = 'zeoapi'; provider.dispatchEvent({ type: 'change', target: provider });
  assert.equal(address.value, 'https://www.zeoapi.com/v1'); assert.match(f.element('#settings-result').textContent, /换服务商要同时填它的 API Key/);
  address.value = 'https://my-proxy.example/v1'; address.dispatchEvent({ type: 'input' }); assert.equal(provider.value, 'custom');
  provider.value = 'siliconflow'; provider.dispatchEvent({ type: 'change', target: provider }); assert.equal(address.value, 'https://api.siliconflow.cn/v1');
  f.element('#setting-API_KEY').value = 'sk-new-silicon-key';
  // “画画”在“她”这一页，点一下只保存这一项，不带着表单里还没保存的密钥；失败时回到原来的样子。
  const drawing = f.element('#setting-IMAGES'); drawing.checked = false; drawing.dispatchEvent({ type: 'change' }); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { IMAGES: 'off' }); assert.equal(f.api.snapshot().drawingSetting.enabled, false); assert.match(f.element('#drawing-result').textContent, /已关闭画画/);
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  drawing.checked = true; drawing.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(drawing.checked, false, 'rolled back'); assert.equal(f.element('#drawing-result').dataset.state, 'error');
  assert.equal(f.element('#setting-API_KEY').value, 'sk-new-silicon-key', 'the unsaved key stays in its box');
  f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { API_KEY: 'sk-new-silicon-key' }, 'the unchanged address is not sent');
  // 灰着的“联网搜索”点一下：打开设置“模型和服务”，落到服务商那一项（那里写着哪个服务商能联网），开关照旧不开。
  f.element('#connection-settings').close(); await f.settle();
  click(toggle); await f.settle();
  assert.equal(f.element('#connection-settings').open, true); assert.equal(f.api.snapshot().settings.page, 'general'); assert.equal(f.api.snapshot().settings.revealed, '#setting-PROVIDER'); assert.equal(f.api.snapshot().searchEnabled, false);
  // 中转站上：没有画画的说明，模型列表问不到时说明一句。
  const relay = fixture(); relay.modelsStore.view = { provider: 'zeoapi', providerName: '中转站', chat: [], image: [], error: '中转站找不到这个接口或模型，请在设置的“模型和服务”里核对接口地址和模型名。' };
  relay.settingsStore.provider = { id: 'zeoapi', name: '中转站', webSearch: true, drawing: false };
  await relay.settle(); await relay.api.loadSettings(); await relay.settle();
  assert.equal(relay.element('#search-toggle').disabled, false); assert.equal(relay.element('#search-toggle').getAttribute('aria-disabled'), 'false'); assert.equal(relay.element('#setting-PROVIDER').value, 'custom', 'relay.example is not one of the presets');
  // 中转站不能画：开关是灰的，下面写着为什么，“去换服务商”跳到“模型和服务”的服务商。
  assert.equal(relay.element('#setting-IMAGES').disabled, true); assert.equal(relay.element('#drawing-unavailable').hidden, false);
  assert.equal(relay.element('#drawing-unavailable-text').textContent, '现在接的中转站不能画；换成硅基流动以后可以画。');
  relay.api.openSettings('her'); await relay.settle(); click(relay.element('#drawing-unavailable-jump')); await relay.settle();
  assert.equal(relay.api.snapshot().settings.page, 'general'); assert.equal(relay.api.snapshot().settings.revealed, '#setting-PROVIDER');
  assert.equal(relay.element('#model-list-status').textContent, '中转站找不到这个接口或模型，请在设置的“模型和服务”里核对接口地址和模型名。'); assert.equal(relay.element('#model-list-status').dataset.state, 'error');
  assert.equal(f.warnings.length + relay.warnings.length, 0); f.close(); relay.close();
});

// ---- 第一次见面的引导 ----
const guideOf = f => { const card = f.element('#onboarding'), shown = id => !f.element(id).hidden; return { hidden: card.hidden, step: card.dataset.step, label: f.element('#onboarding-step').textContent, says: f.element('#onboarding-says').textContent, note: f.element('#onboarding-note').textContent, noteState: f.element('#onboarding-note').dataset.state, forms: ['#onboarding-name', '#onboarding-city', '#onboarding-birthday'].filter(shown).map(id => id.slice(12)), next: shown('#onboarding-next') ? f.element('#onboarding-next').textContent : null, skip: shown('#onboarding-skip'), later: shown('#onboarding-later') }; };
const submit = (f, id) => f.element(id).dispatchEvent({ type: 'submit', preventDefault() {} });
const tap = (f, id) => f.element(id).dispatchEvent({ type: 'click' });
const HUMAN_INTRO = '初次见面，我是灶门祢豆子。以后就在这间月下小屋里陪着你啦。想先多认识你一点，可以吗？';

test('Someone she does not know yet gets her introduction on the welcome page instead of a greeting, then name, city and birthday, and her last line', async () => {
  const f = fixture({ status: { onboarding: true, greeting: true } }); await f.settle();
  f.weatherStore.places = [{ name: '上海', region: '中国 · 上海', latitude: 31.22222, longitude: 121.45806 }];
  assert.deepEqual(guideOf(f), { hidden: false, step: 'intro', label: '', says: HUMAN_INTRO, note: '', noteState: '', forms: [], next: '好呀', skip: false, later: true });
  assert.equal(f.greetingStore.posts.length, 0, 'no greeting while she introduces herself'); assert.equal(f.onboardingStore.reads, 1);
  // 名字：空的不交，写了就记下。
  tap(f, '#onboarding-next'); await f.settle();
  assert.deepEqual(guideOf(f), { hidden: false, step: 'name', label: '1 / 3 · 名字', says: '你叫什么名字呀？或者，你希望我怎么叫你？', note: '', noteState: '', forms: ['name'], next: null, skip: true, later: true });
  submit(f, '#onboarding-name'); await f.settle();
  assert.equal(guideOf(f).note, '写一下名字，或者点“跳过这一步”。'); assert.equal(guideOf(f).noteState, 'error'); assert.equal(f.onboardingStore.posts.length, 0);
  f.element('#onboarding-name-input').value = '小葵'; submit(f, '#onboarding-name'); await f.settle();
  assert.deepEqual(plain(f.onboardingStore.posts.at(-1)), { path: '/api/onboarding/name', body: { name: '小葵' } });
  assert.equal(f.api.snapshot().onboarding.told.name, '小葵'); assert.equal(f.element('#onboarding-name-input').value, '');
  // 城市：用天气那一栏同一个搜索，点一个就存进设置。
  assert.deepEqual(guideOf(f).forms, ['city']); assert.equal(guideOf(f).label, '2 / 3 · 所在城市');
  f.element('#onboarding-city-input').value = '上海'; submit(f, '#onboarding-city'); await f.settle();
  assert.deepEqual(f.weatherStore.searches, ['上海']); assert.equal(f.element('#onboarding-places').hidden, false);
  assert.equal(guideOf(f).note, '点一个就记下。没有你要的，可以换个写法，或者写附近的大城市。');
  f.element('#onboarding-places').children[0].children[0].dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.22222, WEATHER_LONGITUDE: 121.45806 });
  assert.equal(f.api.snapshot().weather.city, '上海'); assert.equal(f.api.snapshot().onboarding.told.city, '上海');
  // 生日：月、日和农历。
  assert.deepEqual(guideOf(f).forms, ['birthday']); assert.equal(guideOf(f).label, '3 / 3 · 生日');
  f.element('#onboarding-month').value = '8'; f.element('#onboarding-lunar').checked = true; f.element('#onboarding-lunar').dispatchEvent({ type: 'change' });
  assert.equal(f.element('#onboarding-day').children.length, 30, 'the lunar months have thirty days at most');
  f.element('#onboarding-day').value = '3'; submit(f, '#onboarding-birthday'); await f.settle();
  assert.deepEqual(plain(f.onboardingStore.posts.at(-2)), { path: '/api/onboarding/birthday', body: { month: 8, day: 3, lunar: true } });
  // 最后一句：她说完以后是“开始聊天”。
  assert.deepEqual(plain(f.onboardingStore.posts.at(-1)), { path: '/api/onboarding/finish', body: { skipped: false } });
  assert.deepEqual(guideOf(f), { hidden: false, step: 'finish', label: '', says: '小葵，很高兴认识你！以后我会一直在这里陪着你。', note: '', noteState: '', forms: [], next: '开始聊天', skip: false, later: false });
  tap(f, '#onboarding-next'); await f.settle();
  assert.equal(guideOf(f).hidden, true); assert.equal(f.api.snapshot().onboarding.show, false);
  // 下一段新对话：不再出现，照常打招呼。
  f.api.newConversation(); await f.settle();
  assert.equal(guideOf(f).hidden, true); assert.equal(f.greetingStore.posts.length, 1, 'the greeting comes back');
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});

test('Every step can be skipped, 以后再说 ends at once, with the memory off she asks only the city, and the demon introduces herself her way', async () => {
  // 每一步都跳过：照样说最后一句（算做完了）。
  const f = fixture({ status: { onboarding: true } }); await f.settle();
  tap(f, '#onboarding-next'); await f.settle();
  for (const step of ['name', 'city', 'birthday']) { assert.equal(guideOf(f).step, step); tap(f, '#onboarding-skip'); await f.settle(); }
  assert.deepEqual(plain(f.onboardingStore.posts), [{ path: '/api/onboarding/finish', body: { skipped: false } }]); assert.equal(guideOf(f).step, 'finish');
  f.close();
  // “以后再说”：在哪一步都直接结束，她说一句。还在等她说的时候是“嗯……”。
  const later = fixture({ status: { onboarding: true } }); await later.settle();
  tap(later, '#onboarding-next'); await later.settle();
  const hold = deferred(); later.onboardingStore.hold = hold;
  tap(later, '#onboarding-later'); await later.settle();
  assert.deepEqual(guideOf(later), { hidden: false, step: 'later', label: '', says: '嗯……', note: '', noteState: '', forms: [], next: null, skip: false, later: false });
  hold.resolve(); await later.settle();
  assert.deepEqual(plain(later.onboardingStore.posts), [{ path: '/api/onboarding/finish', body: { skipped: true } }]);
  assert.equal(guideOf(later).says, '好呀，那我们以后慢慢认识。'); assert.equal(guideOf(later).next, '开始聊天');
  // 点“新对话”：说完的卡片收起来。
  later.api.newConversation(); await later.settle(); assert.equal(guideOf(later).hidden, true); later.close();
  // 长期记忆关着：说一句为什么，只问城市。
  const off = fixture({ status: { onboarding: true }, settings: { MEMORY: 'off' } }); await off.settle();
  assert.equal(guideOf(off).note, '长期记忆现在关着，名字和生日先不问；在设置的“记忆”页打开以后，可以在设置“她”这一页点“重新认识一下”再告诉她。');
  // 旁边的“去打开长期记忆”跳到设置“记忆”页的总开关。
  assert.equal(off.element('#onboarding-memory').hidden, false); tap(off, '#onboarding-memory'); await off.settle();
  assert.equal(off.element('#connection-settings').open, true); assert.equal(off.api.snapshot().settings.page, 'memory'); assert.equal(off.api.snapshot().settings.revealed, '#memory-toggle');
  off.element('#connection-settings').close(); await off.settle();
  tap(off, '#onboarding-next'); await off.settle();
  assert.equal(guideOf(off).step, 'city'); assert.equal(guideOf(off).label, '1 / 1 · 所在城市');
  tap(off, '#onboarding-skip'); await off.settle(); assert.equal(guideOf(off).step, 'finish'); off.close();
  // 鬼时期：自我介绍和问题都是她的说法；中途换人设，说法跟着换。
  const demon = fixture({ status: { onboarding: true }, settings: { PERSONA: 'demon' } }); await demon.settle();
  assert.equal(guideOf(demon).says, '（从箱子里探出脑袋）嗯…！祢豆子。（指指自己）认识…你？');
  tap(demon, '#onboarding-next'); await demon.settle(); assert.equal(guideOf(demon).says, '（歪头）名字…？叫你…什么？');
  await demon.api.setPersona('human'); await demon.settle(); assert.equal(guideOf(demon).says, '你叫什么名字呀？或者，你希望我怎么叫你？');
  assert.equal(demon.warnings.length, 0); demon.close();
});

test('A refusal keeps her on the same step with the reason; a message sent meanwhile hides the card until the next new conversation', async () => {
  const f = fixture({ status: { onboarding: true } }); await f.settle();
  tap(f, '#onboarding-next'); await f.settle();
  f.onboardingStore.failures.push({ status: 400, error: '这条内容像是密码、密钥、证件号、卡号或手机号，为了安全不保存。' });
  f.element('#onboarding-name-input').value = '13912345678'; submit(f, '#onboarding-name'); await f.settle();
  assert.equal(guideOf(f).step, 'name'); assert.equal(guideOf(f).note, '这条内容像是密码、密钥、证件号、卡号或手机号，为了安全不保存。'); assert.equal(guideOf(f).noteState, 'error');
  // 不理卡片、直接发消息：进了对话，卡片跟欢迎页一起不见；回到新对话时还在名字那一步。
  f.api.setDraft('先聊点别的'); await f.api.send(); await f.settle();
  assert.equal(f.element('#welcome').hidden, true);
  f.api.newConversation(); await f.settle();
  assert.equal(f.element('#welcome').hidden, false); assert.equal(guideOf(f).hidden, false); assert.equal(guideOf(f).step, 'name');
  assert.equal(f.greetingStore.posts.length, 0); assert.equal(f.warnings.length, 0); f.close();
});

test('重新认识一下 in Settings starts her introduction again on a new conversation; a failure is said in Settings', async () => {
  const f = fixture({ status: { onboarding: false } }); await f.settle();
  assert.equal(guideOf(f).hidden, true); assert.equal(f.onboardingStore.reads, 0, 'not asked when the service says no');
  f.api.openSettings(); await f.settle(); assert.equal(f.element('#connection-settings').open, true);
  f.onboardingStore.failures.push({ status: 500, error: '无法写入 data/onboarding.json，请确认磁盘空间，以及文件没有被其他程序占用。' });
  tap(f, '#onboarding-restart'); await f.settle();
  assert.equal(f.element('#onboarding-result').textContent, '无法写入 data/onboarding.json，请确认磁盘空间，以及文件没有被其他程序占用。'); assert.equal(f.element('#onboarding-result').dataset.state, 'error');
  assert.equal(f.element('#connection-settings').open, true);
  tap(f, '#onboarding-restart'); await f.settle();
  assert.deepEqual(plain(f.onboardingStore.posts.map(post => post.path)), ['/api/onboarding/restart', '/api/onboarding/restart']);
  assert.equal(f.element('#connection-settings').open, false); assert.equal(f.element('#welcome').hidden, false);
  assert.equal(guideOf(f).step, 'intro'); assert.equal(guideOf(f).hidden, false); assert.equal(f.api.snapshot().onboarding.again, true);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 特别的日子 ----
const specialEvents = f => f.windowEvents.filter(event => event.type === 'nezuko:special').map(event => event.detail.text);
const festive = f => f.element('#petals').children.filter(node => node.className === 'petal festive').length;
test('A special day adds a line to the welcome page, twice the petals and one line from her; an ordinary day adds nothing', async () => {
  const f = fixture(); f.todayStore.value = { date: '2026-09-25', days: [{ kind: 'festival', id: 'midautumn', label: '中秋节', short: '中秋节' }], text: '今天是中秋节' }; await f.settle();
  const line = f.element('#special-day'), petals = f.element('#petals');
  assert.equal(f.todayStore.reads, 1, 'read once when the page connects');
  assert.equal(line.textContent, '今天是中秋节'); assert.equal(line.hidden, false);
  assert.equal(petals.children.length, 24); assert.equal(festive(f), 12);
  assert.deepEqual(specialEvents(f), ['今天是中秋节呢'], 'the human Nezuko says it once in a sentence');
  assert.deepEqual(plain(f.api.snapshot().specialDay), { date: '2026-09-25', text: '今天是中秋节', days: [{ kind: 'festival', id: 'midautumn', label: '中秋节', short: '中秋节' }] });
  // 重新检测连接、点“新对话”都会再读一次；同一天人物只说一次，花瓣也不会越加越多。
  await f.api.checkConnection(); f.api.newConversation(); await f.settle();
  assert.equal(f.todayStore.reads, 3); assert.equal(petals.children.length, 24); assert.deepEqual(specialEvents(f), ['今天是中秋节呢']);
  // 过了午夜是平常的日子：那一行和多的花瓣都收起来；到了下一个特别的日子，她再说一次。
  f.todayStore.value = { date: '2026-09-26', days: [], text: '' }; f.api.newConversation(); await f.settle();
  assert.equal(line.hidden, true); assert.equal(line.textContent, ''); assert.equal(petals.children.length, 12); assert.equal(f.api.snapshot().specialDay, null);
  f.todayStore.value = { date: '2026-10-01', days: [{ kind: 'festival', id: 'national', label: '国庆节', short: '国庆节' }], text: '今天是国庆节' }; f.api.newConversation(); await f.settle();
  assert.equal(line.textContent, '今天是国庆节'); assert.equal(festive(f), 12); assert.deepEqual(specialEvents(f), ['今天是中秋节呢', '今天是国庆节呢']);
  assert.equal(f.greetingStore.posts.length, 0, 'the decoration never asks for a greeting'); assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
  // 鬼时期：等读到设置里的人设再说，短声音加括号。几个日子一起时那一行全写上。
  const demon = fixture({ settings: { PERSONA: 'demon' } });
  demon.todayStore.value = { date: '2026-09-25', days: [{ kind: 'birthday', id: 'birthday', label: '你的生日', short: '你的生日' }, { kind: 'festival', id: 'midautumn', label: '中秋节', short: '中秋节' }], text: '今天是你的生日，也是中秋节' };
  await demon.settle();
  assert.deepEqual(specialEvents(demon), ['嗯嗯！（你的生日、中秋节）']); assert.equal(demon.element('#special-day').textContent, '今天是你的生日，也是中秋节'); demon.close();
  // 平常的日子，或者本地服务读不出来：什么都没有。
  const ordinary = fixture(); await ordinary.settle();
  assert.equal(ordinary.element('#special-day').hidden, true); assert.equal(ordinary.element('#petals').children.length, 12); assert.deepEqual(specialEvents(ordinary), []); assert.equal(ordinary.api.snapshot().specialDay, null); ordinary.close();
  const broken = fixture(); broken.todayStore.value = { date: '2026-09-25', days: [{ kind: 'festival', id: 'midautumn' }] }; await broken.settle();
  assert.equal(broken.element('#special-day').hidden, true, 'a day without a label is ignored'); assert.deepEqual(specialEvents(broken), []); assert.equal(broken.warnings.length, 0); broken.close();
});

// ---- 小本子 ----
const diaryEntry = (date, text, persona = 'human') => ({ date, persona, text, createdAt: 1000 });
// 日记那一页的每一行：[日期, 类名, 日期那一行的字, 正文, 按钮上的字]。
const diaryRows = f => plain(f.element('#diary-list').children.map(row => [row.dataset.date, row.className, row.children[0].textContent, row.children[1].textContent, (row.children.find(child => child.className === 'diary-actions')?.children || []).map(button => button.textContent)]));
const diaryButton = (f, date, label) => f.element('#diary-list').children.find(row => row.dataset.date === date).children.find(child => child.className === 'diary-actions').children.find(button => button.textContent === label);
test('The notebook opens on her diary, asks for the missing days of the last week, shows each entry as she writes it, and lists her memories by kind', async () => {
  const f = fixture({ status: { diary: true } }); await f.settle();
  f.diaryStore.entries = [diaryEntry('2026-09-28', '今天一起写了一首小诗。')]; f.diaryStore.fillPending = ['2026-09-29'];
  f.memoryStore.items = [memoryItem('m00000001', '名字叫小葵', { category: 'identity' }), memoryItem('m00000002', '喜欢樱花', { category: 'preference' }), memoryItem('m00000003', '10月7日有期末考试', { category: 'event' }), memoryItem('m00000004', '最近在学吉他', { category: 'preference' })];
  await f.api.openNotebook(); await f.settle();
  assert.equal(f.element('#notebook').open, true); assert.equal(f.api.snapshot().notebook.open, true);
  assert.deepEqual(plain(f.diaryStore.posts), [{ path: '/api/diary/fill', body: { scope: 'week' } }], 'opening asks for the last week');
  assert.deepEqual(diaryRows(f), [['2026-09-29', 'diary-entry pending', '9月29日 星期二', '正在写…', []], ['2026-09-28', 'diary-entry', '9月28日 星期一（人类时期写的）', '今天一起写了一首小诗。', ['让她重写', '删掉这一篇']]]);
  assert.equal(f.element('#diary-note').textContent, '她正在写日记…');
  // 每 2 秒读一次，写好一篇显示一篇；都写好了就不再读。
  f.diaryStore.pending = []; f.diaryStore.entries.unshift(diaryEntry('2026-09-29', '今天，你说面试过了。嗯嗯！（画了一个笑脸）', 'demon'));
  await f.timer(2000);
  assert.deepEqual(diaryRows(f).map(row => row.slice(2, 4)), [['9月29日 星期二（鬼时期写的）', '今天，你说面试过了。嗯嗯！（画了一个笑脸）'], ['9月28日 星期一（人类时期写的）', '今天一起写了一首小诗。']]);
  assert.equal(f.element('#diary-note').textContent, ''); assert.equal([...f.timers.values()].some(timer => timer.delay === 2000), false, 'no more polling once she is done');
  assert.equal(f.element('#diary-clear').hidden, false); assert.equal(f.element('#diary-open-settings').hidden, true);
  // 她记得的事：按分类，个人信息在前。
  f.api.setNotebookPage('memory'); await f.settle();
  assert.equal(f.element('#notebook-diary').hidden, true); assert.equal(f.element('#notebook-memory').hidden, false); assert.equal(f.element('#notebook-tab-memory').getAttribute('aria-selected'), 'true');
  assert.deepEqual(plain(f.element('#notebook-memory-list').children.map(group => [group.children[0].textContent, group.children[1].children.map(line => line.textContent)])), [['个人信息', ['名字叫小葵']], ['喜好习惯', ['喜欢樱花', '最近在学吉他']], ['近况安排', ['10月7日有期末考试']]]);
  assert.equal(f.element('#notebook-memory-note').textContent, '');
  // 去设置里管理记忆：合上小本子，打开记忆页。
  f.element('#notebook-manage-memory').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#notebook').open, false); assert.equal(f.element('#connection-settings').open, true); assert.equal(f.api.snapshot().memory.page, 'memory');
  // 合上以后不再读；再翻开又补一次。
  assert.equal([...f.timers.values()].some(timer => timer.delay === 2000), false);
  await f.api.openNotebook(); await f.settle(); assert.equal(f.diaryStore.posts.filter(post => post.path === '/api/diary/fill').length, 2);
  // “互动玩法”里的“翻开小本子”（手机上正在对话时顶栏放不下入口）：关上引导，翻开日记那一页。
  f.api.closeNotebook(); f.api.setNotebookPage('memory'); f.element('#interaction-guide').showModal();
  f.element('#notebook-from-guide').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#interaction-guide').open, false); assert.equal(f.element('#notebook').open, true); assert.equal(f.api.snapshot().notebook.page, 'diary');
  assert.equal(f.chats(), 0, 'nothing goes into the chat'); assert.equal(f.warnings.length, 0); f.close();
});

test('Her notebook writes the day beside a coming event, and 待跟进 when she can ask about it or 问过了 once she has', async () => {
  const f = fixture(); await f.settle();
  f.memoryStore.items = [
    memoryItem('m00000001', '10月9日（星期五）有面试', { category: 'event', when: '2026-10-09', followUpOn: '2026-10-10', followUp: 'due' }),
    memoryItem('m00000002', '10月8日（星期四）去看牙医', { category: 'event', when: '2026-10-08', followUpOn: '2026-10-09', followUp: 'asked', askedAt: 1 }),
    memoryItem('m00000003', '10月12日（星期一）搬家', { category: 'event', when: '2026-10-12', followUpOn: '2026-10-13', followUp: 'later' }),
    memoryItem('m00000004', '最近在学吉他', { category: 'event' }),
    memoryItem('m00000005', '喜欢樱花', { category: 'preference', when: '2026-10-09', followUp: 'due' }),
  ];
  await f.api.openNotebook(); f.api.setNotebookPage('memory'); await f.settle();
  const groups = plain(f.element('#notebook-memory-list').children.map(group => [group.children[0].textContent, group.children[1].children.map(line => [line.children.map(part => [part.className, part.textContent]), line.classList.contains('follow-due')])]));
  assert.deepEqual(groups, [
    ['喜好习惯', [[[], false]]],
    ['近况安排', [
      [[['memory-day', '10月9日 星期五'], ['memory-follow due', '待跟进']], true],
      [[['memory-day', '10月8日 星期四'], ['memory-follow asked', '问过了']], false],
      [[['memory-day', '10月12日 星期一']], false],
      [[], false],
    ]],
  ]);
  const event = f.element('#notebook-memory-list').children[1].children[1].children;
  assert.deepEqual(event.map(line => line.textContent), ['10月9日（星期五）有面试10月9日 星期五待跟进', '10月8日（星期四）去看牙医10月8日 星期四问过了', '10月12日（星期一）搬家10月12日 星期一', '最近在学吉他']);
  assert.equal(f.element('#notebook-memory-list').children[0].children[1].children[0].textContent, '喜欢樱花', 'only events carry a day');
  assert.equal(f.warnings.length, 0); f.close();
});

test('With the memory or the diary off the notebook says why and asks her to write nothing; the diary can still be cleared, in two steps', async () => {
  const f = fixture({ status: { diary: false }, settings: { MEMORY: 'off' } }); await f.settle();
  f.diaryStore.enabled = false; f.diaryStore.entries = [diaryEntry('2026-09-29', '甲'), diaryEntry('2026-09-27', '乙')]; f.diaryStore.fillPending = ['2026-09-28'];
  f.memoryStore.items = [memoryItem('m00000001', '名字叫小葵', { category: 'identity' })];
  await f.api.openNotebook(); await f.settle();
  assert.equal(f.diaryStore.posts.length, 0, 'no request to write while the diary is off');
  assert.equal(f.element('#diary-note').textContent, '日记关着：她不会再写新的日记，也不会为日记发任何请求；已经写的还留在这里。');
  assert.deepEqual(diaryRows(f).map(row => [row[0], row[4]]), [['2026-09-29', ['删掉这一篇']], ['2026-09-27', ['删掉这一篇']]], 'no rewriting while it is off');
  assert.equal(f.element('#diary-open-settings').hidden, false);
  f.api.setNotebookPage('memory'); await f.settle();
  assert.match(f.element('#notebook-memory-note').textContent, /^长期记忆关着/); assert.equal(f.element('#notebook-memory-list').children.length, 0);
  // 清空：先是确认条，稍等片刻“清空”才可点。
  f.api.setNotebookPage('diary'); assert.equal(f.api.beginClearDiary(), true);
  assert.equal(f.element('#diary-clear-confirm').hidden, false); assert.equal(f.element('#diary-clear-text').textContent, '清空全部 2 篇日记？清空后无法恢复，今天以前的日子也不会再补写。');
  assert.equal(f.element('#diary-clear-yes').disabled, true); assert.equal(await f.api.confirmClearDiary(), null, 'not yet armed');
  await f.timer(450); assert.equal(f.element('#diary-clear-yes').disabled, false);
  f.element('#diary-clear-yes').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.diaryStore.posts), [{ path: '/api/diary/clear', body: { all: true } }]);
  assert.deepEqual(diaryRows(f), []); assert.equal(f.element('#diary-clear-confirm').hidden, true);
  // 去设置里打开日记：合上小本子，打开设置“她”这一页，落到“小本子的日记”那个开关。
  f.element('#diary-open-settings').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#notebook').open, false); assert.equal(f.element('#connection-settings').open, true); assert.equal(f.api.snapshot().memory.page, 'her'); assert.equal(f.api.snapshot().settings.revealed, '#setting-DIARY');
  assert.equal(f.warnings.length, 0); f.close();
});

test('An entry can be deleted or rewritten; a day she could not write can be tried again; a refusal is shown on the notebook', async () => {
  const f = fixture({ status: { diary: true } }); await f.settle();
  f.diaryStore.entries = [diaryEntry('2026-09-29', '甲'), diaryEntry('2026-09-27', '乙')]; f.diaryStore.failed = ['2026-09-28'];
  await f.api.openNotebook(); await f.settle();
  assert.deepEqual(diaryRows(f).map(row => [row[0], row[1], row[3], row[4]]), [['2026-09-29', 'diary-entry', '甲', ['让她重写', '删掉这一篇']], ['2026-09-28', 'diary-entry failed', '这一天的日记没写成。', ['再写一次']], ['2026-09-27', 'diary-entry', '乙', ['让她重写', '删掉这一篇']]]);
  diaryButton(f, '2026-09-28', '再写一次').dispatchEvent({ type: 'click' }); await f.settle();
  f.diaryStore.failed = [];
  diaryButton(f, '2026-09-29', '让她重写').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.diaryStore.posts.slice(1)), [{ path: '/api/diary/rewrite', body: { date: '2026-09-28' } }, { path: '/api/diary/rewrite', body: { date: '2026-09-29' } }]);
  const rows = diaryRows(f), rewriting = f.element('#diary-list').children[0];
  assert.deepEqual(rows.map(row => [row[0], row[1], row[3]]), [['2026-09-29', 'diary-entry pending', '甲'], ['2026-09-28', 'diary-entry pending', '正在写…'], ['2026-09-27', 'diary-entry', '乙']]);
  assert.equal(rewriting.children[2].textContent, '她正在重写这一篇…', 'the old entry stays while she rewrites');
  diaryButton(f, '2026-09-27', '删掉这一篇').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.diaryStore.posts.at(-1)), { path: '/api/diary/delete', body: { date: '2026-09-27' } }); assert.deepEqual(diaryRows(f).map(row => row[0]), ['2026-09-29', '2026-09-28']);
  // 本地服务不让写：说明写在小本子上面那一行。
  f.diaryStore.pending = []; await f.timer(2000);
  f.diaryStore.failures.push({ status: 409, error: '小本子的日记关着，先在设置里打开。' });
  await f.api.rewriteDiary('2026-09-29').catch(() => {}); await f.settle();
  assert.equal(f.element('#diary-note').textContent, '小本子的日记关着，先在设置里打开。'); assert.equal(f.element('#diary-note').dataset.state, 'error');
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});

test('After the page has been idle for a while it asks her to write yesterday, once a day in this browser, later if busy, never with the diary off', async () => {
  const f = fixture({ status: { diary: true } }); await f.settle();
  assert.equal(f.diaryStore.posts.length, 0);
  await f.timer(20000);
  assert.deepEqual(plain(f.diaryStore.posts), [{ path: '/api/diary/fill', body: { scope: 'yesterday' } }]);
  const today = new Date(), date = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  assert.equal(f.storage.get('nezuko-diary-asked'), date);
  // The next page in this browser on the same day does not ask again.
  const again = fixture({ storage: f.storage, status: { diary: true } }); await again.settle(); await again.timer(20000);
  assert.equal(again.diaryStore.posts.length, 0); again.close();
  // While a reply is being written it waits and tries again later.
  const busy = fixture({ status: { diary: true } }); await busy.settle();
  busy.api.setDraft('问一句'); await busy.api.send(); await busy.settle();
  await busy.timer(20000); assert.equal(busy.diaryStore.posts.length, 0); assert.ok([...busy.timers.values()].some(timer => timer.delay === 20000), 'it tries again later');
  const id = busy.api.snapshot().sessionId; advance(busy, id, '好的。', { terminal: true }); await busy.settle();
  await busy.timer(20000); assert.equal(busy.diaryStore.posts.length, 1); busy.close();
  // The diary off: it never asks.
  const off = fixture({ status: { diary: false } }); await off.settle(); await off.timer(20000);
  assert.equal(off.diaryStore.posts.length, 0); assert.equal(off.storage.has('nezuko-diary-asked'), false); off.close();
  assert.equal(f.warnings.length, 0); f.close();
});

test('The diary switch in Settings saves only DIARY, follows the local settings and rolls back when saving fails', async () => {
  const f = fixture({ status: { diary: true }, settings: { DIARY: 'on' } }); await f.settle();
  const toggle = f.element('#setting-DIARY'), result = () => f.element('#diary-result');
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().diarySetting.enabled, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().diarySetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { DIARY: 'off' }); assert.equal(f.api.snapshot().diarySetting.enabled, false); assert.equal(toggle.checked, false);
  assert.equal(result().textContent, '已关闭小本子的日记：不再写新的日记，已经写的留在小本子里。'); assert.equal(result().dataset.state, 'ready');
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(result().dataset.state, 'error'); assert.match(result().textContent, /无法写入 config.env/);
  f.settingsStore.settings.DIARY = 'on'; await f.api.loadSettings(); await f.settle(); assert.equal(toggle.checked, true);
  await f.api.setDiaryEnabled(false); assert.deepEqual(plain(f.settingsPosts.at(-1)), { DIARY: 'off' }); assert.equal(f.api.snapshot().notebook.diary.enabled, false);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 陪你专注 ----
// 这几项都加载 motion-engine.js（计时的纯函数在那里），并给页面一个可以拨的时钟：拨 clock.now 就是快进。
const MINUTE = 60000, FOCUS_START = Date.UTC(2026, 8, 30, 6, 0, 0);
const focusEvents = f => plain(f.windowEvents.filter(event => event.type === 'nezuko:focus').map(event => event.detail));
const focusView = f => { const { phase, open, minutes, clock, message, unsent } = f.api.snapshot().focus; return { phase, open, minutes, clock, message, unsent }; };
const focusPage = options => { const f = fixture({ motion: true, ...options }); f.el = selector => f.document.querySelector(selector); f.click = selector => f.el(selector).dispatchEvent({ type: 'click' }); return f; };
const FOCUS_LINES = { human: ['到点啦，辛苦了，起来活动一下吧', '这一轮专注完成啦，喝口水、歇一会儿吧', '好厉害，一直坚持到了最后。让眼睛休息一下吧', '时间到啦，你很努力了，去伸个懒腰吧'], demon: ['嗯嗯！（拍拍你）休息…', '（举起小手）到…点了！', '嗯！厉害！（递水）', '（轻轻拉你的袖子）休息…嗯嗯！'] };

test('A round of focus starts from the panel with 25, 45 or your own minutes; the countdown follows the clock, pauses and resumes, and carries on after a reload', async () => {
  const clock = { now: FOCUS_START }, storage = new Map(), f = focusPage({ clock, storage }); await f.settle();
  assert.equal(f.el('#focus-toggle').hidden, false); assert.equal(f.el('#focus-panel').hidden, true); assert.equal(f.el('#focus-mini').hidden, true);
  assert.deepEqual(focusView(f), { phase: 'idle', open: false, minutes: null, clock: '', message: '', unsent: 0 });
  // 点开是选时长的那一页。
  f.click('#focus-toggle');
  assert.equal(f.el('#focus-panel').hidden, false); assert.equal(f.el('#focus-toggle').getAttribute('aria-expanded'), 'true'); assert.equal(f.el('#focus-title').textContent, '陪我专注');
  assert.equal(f.el('#focus-setup').hidden, false); assert.equal(f.el('#focus-running').hidden, true); assert.equal(f.el('#focus-done').hidden, true);
  // 自己定的时长只收 5 到 120 的整数。
  for (const bad of ['4', '121', '12.5', 'abc', '']) {
    f.el('#focus-minutes').value = bad; f.el('#focus-custom').dispatchEvent({ type: 'submit', preventDefault() {} });
    assert.equal(f.api.snapshot().focus.phase, 'idle', bad); assert.equal(f.el('#focus-message').textContent, '时长需要是 5 到 120 分钟之间的整数。'); assert.equal(f.el('#focus-message').dataset.state, 'error');
  }
  assert.deepEqual(focusEvents(f), []); assert.equal(storage.has('nezuko-focus'), false);
  // 25 分钟：倒计时开始，人物那边收到一次“开始”，这一轮存进 localStorage。
  f.click('#focus-25');
  assert.deepEqual(focusView(f), { phase: 'running', open: true, minutes: 25, clock: '25:00', message: '', unsent: 0 });
  assert.equal(f.el('#focus-clock').textContent, '25:00'); assert.equal(f.el('#focus-mini').textContent, '专注中 25:00'); assert.equal(f.el('#focus-mini').hidden, false);
  assert.equal(f.el('#focus-toggle-text').textContent, '专注中'); assert.equal(f.el('#focus-toggle').dataset.phase, 'running'); assert.equal(f.el('#focus-title').textContent, '专注中');
  assert.equal(f.el('#focus-setup').hidden, true); assert.equal(f.el('#focus-running').hidden, false); assert.equal(f.el('#focus-state').textContent, '这一轮 25 分钟 · 她在安静地陪着你');
  assert.equal(f.el('#focus-pause').textContent, '暂停'); assert.equal(f.el('#focus-pause').hidden, false); assert.equal(f.el('#focus-end').hidden, false); assert.equal(f.el('#focus-skip').hidden, true);
  assert.deepEqual(focusEvents(f), [{ state: 'on', announce: true }]);
  const stored = JSON.parse(storage.get('nezuko-focus'));
  assert.match(stored.id, /^f_[-0-9a-f]{36}$/); assert.deepEqual({ ...stored, id: '' }, { id: '', kind: 'focus', minutes: 25, startedAt: FOCUS_START, pausedAt: null, pausedMs: 0 }); assert.equal(storage.get('nezuko-focus-minutes'), '25');
  assert.equal(f.api.startFocus(45), false, 'one round at a time'); assert.equal(f.api.snapshot().focus.minutes, 25);
  // 每秒走一次字；字是按时刻算的，不是数出来的：隔了很久才看一眼（后台标签页、电脑睡眠）也是对的。
  clock.now += 61000; await f.timer(1000);
  assert.equal(f.el('#focus-clock').textContent, '23:59'); assert.equal(f.el('#focus-mini').textContent, '专注中 23:59');
  clock.now += 10 * MINUTE; await f.api.syncClock(); await f.settle();
  assert.equal(f.el('#focus-clock').textContent, '13:59'); assert.equal(f.api.snapshot().focus.remainingMs, 13 * MINUTE + 59000);
  // 收起面板：倒计时照常走，输入框下面那一行还看得到；点那一行再打开。按 Esc、点面板外面也收起。
  f.click('#focus-close'); assert.equal(f.el('#focus-panel').hidden, true); assert.equal(f.api.snapshot().focus.phase, 'running'); assert.equal(f.el('#focus-mini').hidden, false);
  f.click('#focus-mini'); assert.equal(f.el('#focus-panel').hidden, false);
  f.window.dispatchEvent({ type: 'pointerdown', composedPath: () => [f.el('#focus-pause'), f.el('#focus-panel')] }); assert.equal(f.api.snapshot().focus.open, true, 'a press inside keeps it open');
  f.window.dispatchEvent({ type: 'pointerdown', composedPath: () => [f.document.body] }); assert.equal(f.api.snapshot().focus.open, false);
  f.click('#focus-toggle'); f.window.dispatchEvent({ type: 'keydown', key: 'Escape' }); assert.equal(f.api.snapshot().focus.open, false); f.click('#focus-toggle');
  // 暂停：时间停住，她回到平常的样子；继续：接着走，不再说开始的那一句。
  f.click('#focus-pause');
  assert.deepEqual(focusView(f), { phase: 'paused', open: true, minutes: 25, clock: '13:59', message: '', unsent: 0 });
  assert.equal(f.el('#focus-pause').textContent, '继续'); assert.equal(f.el('#focus-mini').textContent, '已暂停 13:59'); assert.equal(f.el('#focus-toggle-text').textContent, '已暂停'); assert.equal(f.el('#focus-state').textContent, '已暂停 · 这一轮 25 分钟');
  assert.deepEqual(focusEvents(f).at(-1), { state: 'off' });
  clock.now += 30 * MINUTE; await f.api.syncClock(); await f.settle();
  assert.equal(f.api.snapshot().focus.phase, 'paused'); assert.equal(f.el('#focus-clock').textContent, '13:59', 'time stands still while paused');
  f.click('#focus-pause');
  assert.equal(f.api.snapshot().focus.phase, 'running'); assert.equal(f.el('#focus-clock').textContent, '13:59'); assert.deepEqual(focusEvents(f).at(-1), { state: 'on', announce: false });
  assert.equal(JSON.parse(storage.get('nezuko-focus')).pausedMs, 30 * MINUTE);
  assert.equal(f.focusStore.posts.length, 0); assert.equal(f.warnings.length, 0); f.close();
  // 刷新页面：读到本地服务的时钟以后接着走，不再说开始的那一句，也不多记一次。
  clock.now += 3 * MINUTE;
  const again = focusPage({ clock, storage });
  assert.equal(again.api.snapshot().focus.phase, 'idle', 'not before the clock is known'); await again.settle();
  assert.deepEqual(focusView(again), { phase: 'running', open: false, minutes: 25, clock: '10:59', message: '', unsent: 0 });
  assert.equal(again.el('#focus-mini').textContent, '专注中 10:59'); assert.deepEqual(focusEvents(again), [{ state: 'on', announce: false }]); assert.equal(again.focusStore.posts.length, 0);
  // 提前结束：专注满 5 分钟的照样记下真正专注的时间（不算暂停的那半小时）。
  again.click('#focus-toggle'); again.click('#focus-end'); await again.settle();
  assert.deepEqual(focusView(again), { phase: 'idle', open: true, minutes: null, clock: '', message: '这次专注了 14 分钟，已记进她的小本子。', unsent: 0 });
  assert.deepEqual(plain(again.focusStore.posts), [{ id: stored.id, startedAt: FOCUS_START, minutes: 25, focusedSeconds: 841, completed: false }]);
  assert.equal(storage.has('nezuko-focus'), false); assert.deepEqual(focusEvents(again).at(-1), { state: 'off' }); assert.equal(again.el('#focus-mini').hidden, true); assert.equal(again.el('#focus-toggle-text').textContent, '陪我专注');
  // 自己定 10 分钟，不到 5 分钟就结束：不记。
  again.el('#focus-minutes').value = ' 10 '; again.el('#focus-custom').dispatchEvent({ type: 'submit', preventDefault() {} });
  assert.equal(again.api.snapshot().focus.minutes, 10); assert.equal(again.el('#focus-minutes').value, ''); assert.equal(again.el('#focus-clock').textContent, '10:00');
  clock.now += 4 * MINUTE + 59000; again.click('#focus-end'); await again.settle();
  assert.equal(again.api.snapshot().focus.message, '这次不到 5 分钟，就不记了。'); assert.equal(again.focusStore.posts.length, 1, 'nothing is sent for it');
  again.click('#focus-45'); assert.equal(again.api.snapshot().focus.clock, '45:00'); assert.equal(storage.get('nezuko-focus-minutes'), '45');
  assert.equal(again.chats(), 0, 'none of this goes into the chat'); assert.equal(again.warnings.length, 0); again.close();
  // motion-engine.js 没加载时这个功能不出现。
  const bare = fixture(); await bare.settle();
  assert.equal(bare.element('#focus-toggle').hidden, true); assert.equal(bare.api.startFocus(25), false); assert.equal(bare.api.snapshot().focus.available, false); bare.close();
});

test('When the round is over she says so: in the page when you are there, with a notification and a flashing title when you are not; then a break or another round', async () => {
  const clock = { now: FOCUS_START }, storage = new Map(), f = focusPage({ clock, storage }); await f.settle();
  // 假的浏览器通知：记下征求权限的次数和发出的通知。
  const notes = []; class Notice { static permission = 'default'; static asked = 0; static requestPermission() { Notice.asked++; return Promise.resolve('granted'); } constructor(title, options) { notes.push({ title, ...options }); } close() {} }
  f.window.Notification = Notice; f.document.title = '祢豆子 · 月下小屋'; f.document.hasFocus = () => true;
  assert.equal(f.api.snapshot().focus.notification, 'default');
  f.api.openFocus(); f.api.startFocus(25);
  assert.equal(Notice.asked, 1, 'the first round asks for notifications');
  // 到点，你在页面前：面板上是她的话，人物那边收到“到点”和这句话；不发通知，标题不动。
  clock.now += 25 * MINUTE; await f.timer(25 * MINUTE + 30);
  let view = f.api.snapshot().focus;
  assert.equal(view.phase, 'done'); assert.equal(view.open, true); assert.equal(view.minutes, 25); assert(FOCUS_LINES.human.includes(view.done.text), view.done.text);
  assert.equal(f.el('#focus-words').textContent, view.done.text); assert.equal(f.el('#focus-result').textContent, '专注了 25 分钟，已记进她的小本子。'); assert.equal(f.el('#focus-title').textContent, '到点啦');
  assert.equal(f.el('#focus-done').hidden, false); assert.equal(f.el('#focus-running').hidden, true); assert.equal(f.el('#focus-mini').textContent, '这一轮专注完成啦'); assert.equal(f.el('#focus-toggle-text').textContent, '陪我专注');
  assert.deepEqual(focusEvents(f), [{ state: 'on', announce: true }, { state: 'done', text: view.done.text }]);
  assert.deepEqual(plain(f.focusStore.posts.map(({ id, ...rest }) => rest)), [{ startedAt: FOCUS_START, minutes: 25, focusedSeconds: 1500, completed: true }]);
  assert.deepEqual(notes, []); assert.equal(f.document.title, '祢豆子 · 月下小屋'); assert.equal(storage.has('nezuko-focus'), false);
  // 到点的那一页要点过才收：点面板外面（比如点回这个窗口的那一下）不收。
  f.window.dispatchEvent({ type: 'pointerdown', composedPath: () => [f.document.body] }); assert.equal(f.api.snapshot().focus.open, true);
  // 休息 5 分钟：小倒计时，可以跳过。
  f.click('#focus-break');
  assert.deepEqual(focusView(f), { phase: 'break', open: true, minutes: 5, clock: '05:00', message: '', unsent: 0 });
  assert.equal(f.el('#focus-title').textContent, '休息一下'); assert.equal(f.el('#focus-mini').textContent, '休息中 05:00'); assert.equal(f.el('#focus-toggle-text').textContent, '休息中');
  assert.equal(f.el('#focus-skip').hidden, false); assert.equal(f.el('#focus-pause').hidden, true); assert.equal(f.el('#focus-end').hidden, true);
  assert.equal(JSON.parse(storage.get('nezuko-focus')).kind, 'break'); assert.equal(focusEvents(f).length, 2, 'she is as usual during the break');
  clock.now += 2 * MINUTE; await f.timer(1000); assert.equal(f.el('#focus-clock').textContent, '03:00');
  f.click('#focus-skip');
  assert.deepEqual(focusView(f), { phase: 'idle', open: true, minutes: null, clock: '', message: '', unsent: 0 }); assert.equal(f.el('#focus-setup').hidden, false); assert.equal(storage.has('nezuko-focus'), false);
  // 休息走完：回到选时长的那一页，问要不要再来一轮。休息不记录。
  assert.equal(f.api.startBreak(), true); clock.now += 5 * MINUTE; await f.timer(5 * MINUTE + 30);
  assert.deepEqual(focusView(f), { phase: 'idle', open: true, minutes: null, clock: '', message: '休息好啦，要不要再来一轮？', unsent: 0 }); assert.equal(f.focusStore.posts.length, 1);
  // 你不在页面前（窗口没有焦点），有通知权限：发一条通知，标题闪着；她先停下专注的样子，等你回来再点头、笑。
  Notice.permission = 'granted'; f.document.hasFocus = () => false;
  f.click('#focus-45'); assert.equal(Notice.asked, 1, 'asked only once');
  clock.now += 45 * MINUTE; await f.timer(45 * MINUTE + 30);
  view = f.api.snapshot().focus; assert.equal(view.phase, 'done'); assert.equal(view.minutes, 45);
  assert.deepEqual(notes, [{ title: '祢豆子：到点啦，休息一下吧', body: view.done.text, tag: 'nezuko-focus' }]);
  assert.deepEqual(focusEvents(f).slice(2), [{ state: 'on', announce: true }, { state: 'off' }]);
  assert.equal(f.document.title, '【到点啦，休息一下】祢豆子 · 月下小屋');
  await f.timer(1000); assert.equal(f.document.title, '祢豆子 · 月下小屋'); await f.timer(1000); assert.equal(f.document.title, '【到点啦，休息一下】祢豆子 · 月下小屋');
  f.document.hasFocus = () => true; f.window.dispatchEvent({ type: 'focus' });
  assert.equal(f.document.title, '祢豆子 · 月下小屋'); assert.deepEqual(focusEvents(f).at(-1), { state: 'done', text: view.done.text });
  assert.equal([...f.timers.values()].some(timer => timer.delay === 1000), false, 'the title stops flashing');
  // 再来一轮：和刚才一样长。没有通知权限时只在页面里提醒，标题照样闪；切回这个标签页时停。
  Notice.permission = 'denied'; f.click('#focus-again');
  assert.deepEqual(focusView(f), { phase: 'running', open: true, minutes: 45, clock: '45:00', message: '', unsent: 0 });
  f.document.hidden = true; f.document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal([...f.timers.values()].some(timer => timer.delay === 1000), false, 'a hidden page does not tick every second');
  clock.now += 45 * MINUTE; await f.timer(45 * MINUTE + 30);
  assert.equal(f.api.snapshot().focus.phase, 'done'); assert.equal(notes.length, 1, 'no notification without permission'); assert.equal(f.document.title, '【到点啦，休息一下】祢豆子 · 月下小屋');
  f.document.hidden = false; f.document.dispatchEvent({ type: 'visibilitychange' }); await f.settle();
  assert.equal(f.document.title, '祢豆子 · 月下小屋'); assert.equal(focusEvents(f).at(-1).state, 'done');
  // 收起到点的那一页：回到可以再选时长的样子。
  f.click('#focus-close'); assert.deepEqual(focusView(f), { phase: 'idle', open: false, minutes: null, clock: '', message: '', unsent: 0 }); assert.equal(f.el('#focus-mini').hidden, true);
  assert.equal(f.focusStore.posts.length, 3); assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
  // 鬼时期：到点说的是鬼时期的话。浏览器不支持通知时照常专注。
  const demon = focusPage({ clock, settings: { PERSONA: 'demon' } }); await demon.settle();
  assert.equal(demon.api.snapshot().focus.notification, 'unsupported');
  demon.api.startFocus(5); clock.now += 5 * MINUTE; await demon.timer(5 * MINUTE + 30);
  assert(FOCUS_LINES.demon.includes(demon.api.snapshot().focus.done.text), demon.api.snapshot().focus.done.text); assert.equal(demon.warnings.length, 0); demon.close();
  // 页面关着的时候到点了：再打开时照样记下；刚到点不久的还会说一声，隔了很久的只记不说。
  for (const [late, told] of [[3 * MINUTE, true], [3 * 60 * MINUTE, false]]) {
    const kept = new Map(), first = focusPage({ clock, storage: kept }); await first.settle(); first.api.startFocus(25); const started = clock.now; first.close();
    clock.now += 25 * MINUTE + late;
    const next = focusPage({ clock, storage: kept }); await next.settle();
    assert.deepEqual(plain(next.focusStore.posts.map(({ id, ...rest }) => rest)), [{ startedAt: started, minutes: 25, focusedSeconds: 1500, completed: true }], String(late));
    assert.equal(next.api.snapshot().focus.phase, told ? 'done' : 'idle'); assert.equal(next.api.snapshot().focus.open, told); assert.equal(kept.has('nezuko-focus'), false);
    assert.deepEqual(focusEvents(next).map(event => event.state), told ? ['done'] : []); next.close();
  }
});

test('Each round goes to the local service once; one that could not be sent waits for the next connection; the notebook shows today and the last seven days', async () => {
  const clock = { now: FOCUS_START }, storage = new Map(), f = focusPage({ clock, storage, status: { diary: true } }); await f.settle();
  const round = async minutes => { f.api.closeFocus(); assert.equal(f.api.startFocus(minutes), true); clock.now += minutes * MINUTE; await f.timer(minutes * MINUTE + 30); };
  // 还没专注过：小本子里没有那一行。
  await f.api.openNotebook(); await f.settle();
  assert.equal(f.focusStore.reads, 1); assert.equal(f.el('#notebook-focus').hidden, true); assert.equal(f.el('#notebook-focus').textContent, ''); f.api.closeNotebook();
  await round(25);
  assert.equal(f.focusStore.posts.length, 1); assert.equal(f.api.snapshot().focus.unsent, 0); assert.equal(storage.has('nezuko-focus-unsent'), false);
  assert.deepEqual(plain(f.api.snapshot().focus.summary), { today: { count: 1, minutes: 25 }, recent: { days: 7, count: 1, minutes: 25 } });
  // 交的时候连不上本地服务：留在这台浏览器里，下次连上再交，只记一次。
  f.focusStore.failures.push({ network: true }); await round(45);
  assert.equal(f.api.snapshot().focus.unsent, 1); assert.equal(f.focusStore.sessions.length, 1);
  const waiting = JSON.parse(storage.get('nezuko-focus-unsent')); assert.equal(waiting.length, 1); assert.deepEqual({ ...waiting[0], id: '' }, { id: '', startedAt: FOCUS_START + 25 * MINUTE, minutes: 45, focusedSeconds: 2700, completed: true });
  await f.api.checkConnection(); await f.settle();
  assert.equal(f.api.snapshot().focus.unsent, 0); assert.equal(storage.has('nezuko-focus-unsent'), false); assert.equal(f.focusStore.sessions.length, 2); assert.equal(f.focusStore.posts.length, 3);
  // 本地服务出错（500）的也留着，排在前面；下一次交的时候它被说成记录不对（400），就丢掉，不会卡住排在后面的那一条。
  f.focusStore.failures.push({ status: 500, error: '无法写入专注记录 data/focus.json。' }); await round(5);
  assert.equal(f.api.snapshot().focus.unsent, 1); assert.equal(f.focusStore.sessions.length, 2);
  f.focusStore.failures.push({ status: 400, error: '专注的时长和开始的时间对不上。' }); await round(10);
  assert.equal(f.api.snapshot().focus.unsent, 0, 'the refused one is dropped and the one behind it is sent'); assert.equal(storage.has('nezuko-focus-unsent'), false);
  assert.deepEqual(f.focusStore.sessions.map(item => item.minutes), [25, 45, 10]); assert.deepEqual(f.focusStore.posts.map(item => item.minutes), [25, 45, 45, 5, 5, 10]);
  // 小本子的日记那一页最上面：今天几次、多久，最近 7 天几次、多久。前几天专注过而今天没有时也写明。
  f.focusStore.earlier = [{ focusedSeconds: 3 * 3600 }, { focusedSeconds: 1500 }];
  f.api.closeFocus(); await f.api.openNotebook(); await f.settle();
  assert.equal(f.el('#notebook-focus').hidden, false); assert.equal(f.el('#notebook-focus').textContent, '陪你专注：今天 3 次，共 1 小时 20 分钟；最近 7 天 5 次，共 4 小时 45 分钟。');
  f.api.closeNotebook(); f.focusStore.sessions = []; f.focusStore.earlier = [{ focusedSeconds: 3600 }];
  await f.api.openNotebook(); await f.settle(); assert.equal(f.el('#notebook-focus').textContent, '陪你专注：今天还没有；最近 7 天 1 次，共 1 小时。');
  // 翻着小本子的时候记下一次：那一行跟着变。
  f.focusStore.earlier = []; await round(30);
  assert.equal(f.el('#notebook-focus').textContent, '陪你专注：今天 1 次，共 30 分钟；最近 7 天 1 次，共 30 分钟。');
  assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
  // 上一个页面没交出去的，下一个页面连上本地服务时补交。
  const kept = new Map([['nezuko-focus-unsent', JSON.stringify([{ id: 'f_left-behind-0001', startedAt: FOCUS_START, minutes: 25, focusedSeconds: 1500, completed: true }, { broken: true }])]]);
  const next = focusPage({ clock, storage: kept }); await next.settle();
  assert.deepEqual(plain(next.focusStore.posts), [{ id: 'f_left-behind-0001', startedAt: FOCUS_START, minutes: 25, focusedSeconds: 1500, completed: true }]); assert.equal(kept.has('nezuko-focus-unsent'), false); next.close();
});

test('The countdown follows the clock of the local service; a stored round waits for that clock before it is picked up', async () => {
  // 本地服务的时钟比这台浏览器慢 14 天（浏览器验收的测试服务就是这样）：页面跟着服务走。
  const DAY = 24 * 60 * MINUTE, clock = { now: FOCUS_START }, storage = new Map(), service = () => clock.now - 14 * DAY;
  const f = focusPage({ clock, storage }); f.todayStore.value = { date: '2026-09-16', days: [], text: '', now: service() }; await f.settle();
  assert.equal(f.api.snapshot().focus.clockSkew, -14 * DAY);
  f.api.startFocus(25);
  assert.equal(JSON.parse(storage.get('nezuko-focus')).startedAt, service(), 'the round starts at the service time');
  // 测试把服务的时钟往后拨 25 分钟：页面下一次对时钟时发现到点了。
  f.todayStore.value.now = service() + 25 * MINUTE + 1000; await f.api.syncClock(); await f.settle();
  assert.equal(f.api.snapshot().focus.phase, 'done'); assert.equal(f.focusStore.posts[0].startedAt, service()); assert.equal(f.focusStore.posts[0].completed, true);
  f.close();
  // 刷新：存着的那一轮要等知道了服务的时钟才读，不会按浏览器自己的时钟算成早就到点了。
  const kept = new Map([['nezuko-focus', JSON.stringify({ id: 'f_waiting-for-clock', kind: 'focus', minutes: 25, startedAt: service() - 10 * MINUTE, pausedAt: null, pausedMs: 0 })]]);
  const next = focusPage({ clock, storage: kept }); next.todayStore.value = { date: '2026-09-16', days: [], text: '', now: service() };
  assert.equal(next.api.snapshot().focus.phase, 'idle'); await next.settle();
  assert.deepEqual(focusView(next), { phase: 'running', open: false, minutes: 25, clock: '15:00', message: '', unsent: 0 }); assert.equal(next.focusStore.posts.length, 0); next.close();
  // 同一台电脑的同一个时钟：差不到 2 秒按 0 算。
  const same = focusPage({ clock }); same.todayStore.value = { date: '2026-09-30', days: [], text: '', now: clock.now - 1500 }; await same.settle();
  assert.equal(same.api.snapshot().focus.clockSkew, 0); same.close();
  // 读不到服务的时钟（/api/today 连不上）：按这台浏览器的时钟接着走。
  const alone = new Map([['nezuko-focus', JSON.stringify({ id: 'f_local-clock-only', kind: 'focus', minutes: 25, startedAt: clock.now - 5 * MINUTE, pausedAt: null, pausedMs: 0 })]]);
  const offline = focusPage({ clock, storage: alone }); offline.todayStore.network = true; await offline.settle();
  assert.equal(offline.api.snapshot().focus.clockSkew, 0); assert.equal(offline.api.snapshot().focus.clock, '20:00'); assert.equal(offline.warnings.length, 0); offline.close();
  // 别的窗口里开始、暂停或结束了专注：这个窗口跟着变（localStorage 的 storage 事件），不重复说开始的那一句。
  const other = focusPage({ clock }); await other.settle();
  const running = { id: 'f_from-another-tab', kind: 'focus', minutes: 45, startedAt: clock.now - MINUTE, pausedAt: null, pausedMs: 0 };
  other.window.dispatchEvent({ type: 'storage', key: 'nezuko-focus', newValue: JSON.stringify(running) });
  assert.equal(other.api.snapshot().focus.phase, 'running'); assert.equal(other.api.snapshot().focus.clock, '44:00'); assert.deepEqual(focusEvents(other), [{ state: 'on', announce: false }]);
  other.window.dispatchEvent({ type: 'storage', key: 'nezuko-focus', newValue: JSON.stringify({ ...running, pausedAt: clock.now }) });
  assert.equal(other.api.snapshot().focus.phase, 'paused'); assert.deepEqual(focusEvents(other).at(-1), { state: 'off', announce: false });
  other.window.dispatchEvent({ type: 'storage', key: 'nezuko-focus', newValue: null });
  assert.equal(other.api.snapshot().focus.phase, 'idle'); assert.equal(other.focusStore.posts.length, 0, 'the window that ran it records it');
  other.window.dispatchEvent({ type: 'storage', key: 'something-else', newValue: 'x' }); assert.equal(other.api.snapshot().focus.phase, 'idle'); assert.equal(other.warnings.length, 0); other.close();
});

// ---- 天气 ----
const RAINY = { enabled: true, city: '上海', latitude: 31.2304, longitude: 121.4737, weather: { text: '上海 · 小雨 18℃ · 15–19℃ · 降水 85%', current: { temperature: 18, word: '小雨' }, today: { word: '中雨', max: 19, min: 15, rain: 85 }, tomorrow: { word: '阴', max: 22, min: 15, rain: 20 }, fetchedAt: 1 }, failed: false, suggestion: '' };
const weatherPage = options => { const f = fixture(options); f.el = selector => f.document.querySelector(selector); f.click = selector => f.el(selector).dispatchEvent({ type: 'click' }); return f; };

test('With a city set, a small weather line sits under the welcome; without one, switched off or not found, there is none', async () => {
  const f = weatherPage(); f.weatherStore.view = JSON.parse(JSON.stringify(RAINY)); await f.settle();
  assert.equal(f.weatherStore.reads, 1, 'read once when the page connects');
  assert.equal(f.el('#weather-line').hidden, false); assert.equal(f.el('#weather-line').textContent, '☂ 上海 · 小雨 18℃ · 15–19℃ · 降水 85%');
  const shown = f.api.snapshot().weather;
  assert.equal(shown.line, '☂ 上海 · 小雨 18℃ · 15–19℃ · 降水 85%'); assert.equal(shown.city, '上海'); assert.equal(shown.enabled, true);
  // 每次点“新对话”再读一次；按现在的天气换前面的记号。
  for (const [word, mark] of [['晴', '☀'], ['多云', '☁'], ['雷阵雨', '⚡'], ['小雪', '❄'], ['雾', '≋']]) {
    f.weatherStore.view.weather = { ...RAINY.weather, text: `上海 · ${word} 18℃ · 15–19℃`, current: { temperature: 18, word } };
    f.api.newConversation(); await f.settle(); assert.equal(f.el('#weather-line').textContent, `${mark} 上海 · ${word} 18℃ · 15–19℃`, word);
  }
  // 关着、没查到、没设城市：没有那一行。
  for (const view of [{ ...RAINY, enabled: false, weather: null }, { ...RAINY, weather: null, failed: true }, { ...RAINY, city: '', latitude: null, longitude: null, weather: null }]) {
    f.weatherStore.view = view; f.api.newConversation(); await f.settle();
    assert.equal(f.el('#weather-line').hidden, true, JSON.stringify(view)); assert.equal(f.api.snapshot().weather.line, '');
  }
  // 读不出来（比如旧的本地服务）也不碍事。
  const old = weatherPage(); old.weatherStore.view = null; await old.settle();
  assert.equal(old.el('#weather-line').hidden, true); assert.equal(old.warnings.length, 0);
  assert.equal(f.warnings.length, 0); f.close(); old.close();
});

test('In Settings a city is searched, picked and saved with its coordinates; the city in the memory is only offered; clearing and the switch save one thing each', async () => {
  const f = weatherPage(); f.weatherStore.view.suggestion = '杭州'; await f.settle();
  f.api.openSettings(); await f.settle();
  assert.equal(f.el('#weather-city-name').textContent, '还没有设置'); assert.equal(f.el('#weather-city-clear').hidden, true);
  assert.equal(f.el('#weather-suggestion').hidden, false); assert.equal(f.el('#weather-suggestion-text').textContent, '记忆里写着你在杭州，要不要用它？');
  assert.equal(f.weatherStore.searches.length, 0, 'nothing is searched by itself'); assert.equal(f.settingsPosts.length, 0, 'nothing is saved by itself');
  // 用记忆里的城市：替你填好、搜一下；选哪个还是你来点。
  f.weatherStore.places = [{ name: '杭州', region: '浙江省 · 中国', latitude: 30.2937, longitude: 120.1614 }, { name: '杭州湾', region: '浙江省 · 中国', latitude: 30.3, longitude: 121.1 }];
  f.click('#weather-suggestion-use'); await f.settle();
  assert.deepEqual(f.weatherStore.searches, ['杭州']); assert.equal(f.el('#weather-city-input').value, '杭州');
  const list = f.el('#weather-places'); assert.equal(list.hidden, false); assert.equal(list.children.length, 2);
  assert.equal(list.children[0].children[0].textContent, '杭州浙江省 · 中国'); assert.equal(f.el('#weather-result').textContent, '找到 2 个地方，点一个设为所在城市。没有你要的，可以换个写法，或者写附近的大城市。');
  assert.equal(f.settingsPosts.length, 0);
  // 点一个：名字和经纬度一起保存，再读一次天气。
  f.weatherStore.places = []; const reads = f.weatherStore.reads;
  list.children[0].children[0].dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { WEATHER_CITY: '杭州', WEATHER_LATITUDE: 30.2937, WEATHER_LONGITUDE: 120.1614 });
  assert.equal(f.weatherStore.reads, reads + 1); assert.equal(f.el('#weather-city-name').textContent, '杭州'); assert.equal(list.hidden, true);
  assert.equal(f.el('#weather-result').textContent, '所在城市设为杭州。天气暂时没查到，过一会儿会再试。'); assert.equal(f.el('#weather-result').dataset.state, 'ready');
  assert.equal(f.el('#weather-suggestion').hidden, true, 'no suggestion once a city is set'); assert.equal(f.el('#weather-city-clear').hidden, false);
  // 在搜索框里按回车是搜索，不提交整张设置表单；搜不到时说清楚。
  const input = f.el('#weather-city-input'); let prevented = false;
  input.value = '  火星  '; input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, preventDefault() { prevented = true; } }); await f.settle();
  assert.equal(prevented, true); assert.equal(f.weatherStore.searches.at(-1), '火星'); assert.equal(input.value, '火星');
  assert.equal(f.el('#weather-result').textContent, '没有找到“火星”，换个写法试试，或者写附近的大城市。'); assert.equal(f.el('#weather-result').dataset.state, 'error');
  input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, preventDefault() {} }); await f.settle(); assert.equal(f.weatherStore.searches.length, 2, 'not while composing');
  input.value = '   '; f.click('#weather-city-search'); await f.settle();
  assert.equal(f.weatherStore.searches.length, 2); assert.equal(f.el('#weather-result').textContent, '先输入城市的名字。');
  f.weatherStore.failures.push({ status: 502, error: '现在连不上地名搜索（Open-Meteo），请检查网络后再试。' });
  input.value = '上海'; f.click('#weather-city-search'); await f.settle();
  assert.equal(f.el('#weather-result').textContent, '现在连不上地名搜索（Open-Meteo），请检查网络后再试。'); assert.equal(f.el('#weather-result').dataset.state, 'error');
  assert.equal(f.api.snapshot().weather.busy, '');
  // 查到了天气：设置里和欢迎页都看得到。
  f.weatherStore.places = [{ name: '上海', region: '中国', latitude: 31.2222, longitude: 121.4581 }];
  await f.api.searchCity('上海'); f.weatherStore.view.weather = RAINY.weather;
  const saving = f.api.chooseCity(f.api.snapshot().weather.places[0]); f.weatherStore.view.weather = RAINY.weather; await saving; await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.2222, WEATHER_LONGITUDE: 121.4581 });
  // 关掉天气：只保存 WEATHER；那一行不见了。
  const toggle = f.el('#setting-WEATHER'); assert.equal(toggle.checked, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { WEATHER: 'off' }); assert.equal(toggle.checked, false); assert.equal(f.el('#weather-line').hidden, true);
  assert.equal(f.el('#weather-result').textContent, '已关闭天气：不再查天气，聊天和问候里也不再带。');
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false, 'rolled back'); assert.match(f.el('#weather-result').textContent, /无法写入 config.env/);
  // 清除所在城市：只发 WEATHER_CITY 为空。
  await f.api.clearCity();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { WEATHER_CITY: '' }); assert.equal(f.el('#weather-city-name').textContent, '还没有设置');
  assert.equal(f.el('#weather-result').textContent, '已清除所在城市，不再查天气。');
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 睡前的晚安 ----
const NIGHT = new Date(2026, 9, 2, 23, 0).getTime();
const nightEvents = f => plain(f.windowEvents.filter(event => event.type === 'nezuko:night').map(event => event.detail));
const nightPage = options => weatherPage({ motion: true, status: { goodnight: true }, ...options });
const sleepDelay = text => Math.min(8000, 3000 + Array.from(text).length * 40);

test('The good-night button is there from half past nine at night to five in the morning, and not in the daytime, switched off or without the local service', async () => {
  const clock = { now: new Date(2026, 9, 2, 14, 0).getTime() }, f = nightPage({ clock }); await f.settle();
  const toggle = f.el('#goodnight-toggle');
  assert.equal(toggle.hidden, true, 'not in the daytime'); assert.equal(f.api.snapshot().goodnight.available, false);
  for (const [time, shown] of [[new Date(2026, 9, 2, 21, 29), false], [new Date(2026, 9, 2, 21, 30), true], [new Date(2026, 9, 3, 0, 30), true], [new Date(2026, 9, 3, 4, 59), true], [new Date(2026, 9, 3, 5, 0), false]]) {
    clock.now = time.getTime(); await f.timer(30000);
    assert.equal(toggle.hidden, !shown, time.toString()); assert.equal(f.api.snapshot().goodnight.shown, shown);
  }
  assert.equal(await f.api.openGoodnight(), null, 'not in the daytime'); assert.equal(f.nightStore.posts.length, 0);
  // 关着的晚安、旧的本地服务（状态里没有这一项）：夜里也不出现。
  for (const status of [{ goodnight: false }, {}]) {
    const g = weatherPage({ motion: true, clock: { now: NIGHT }, status }); await g.settle();
    assert.equal(g.el('#goodnight-toggle').hidden, true, JSON.stringify(status)); g.close();
  }
  assert.equal(f.warnings.length, 0); f.close();
});

test('Saying good night dims the page slowly, she says it and falls asleep; she can tell a bedtime story; staying up wakes her', async () => {
  const clock = { now: NIGHT }, f = nightPage({ clock }); await f.settle();
  const view = f.el('#goodnight'), toggle = f.el('#goodnight-toggle'), words = '晚安，今天辛苦啦。被子盖好，做个好梦。';
  assert.equal(toggle.hidden, false);
  const hold = deferred(); f.nightStore.responses.push({ hold, text: words });
  const opening = f.api.openGoodnight(); await f.settle();
  // 先暗下来，她在想怎么说。
  assert.equal(view.hidden, false); assert.equal(view.classList.contains('shown'), true); assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(f.api.snapshot().goodnight.phase, 'saying'); assert.equal(f.el('#goodnight-wait').hidden, false); assert.equal(f.el('#goodnight-wait-text').textContent, '她在想怎么跟你说晚安…');
  assert.equal(f.el('#goodnight-words').hidden, true); assert.equal(f.el('#goodnight-story-button').hidden, true);
  assert.deepEqual(nightEvents(f), [{ state: 'awake' }]); assert.deepEqual(f.nightStore.posts.map(post => post.path), ['/api/goodnight']);
  assert.equal(await f.api.openGoodnight().then(snapshot => snapshot.phase), 'saying', 'one at a time'); assert.equal(f.nightStore.posts.length, 1);
  // 她说了：话在框里，也在立绘下面；过一会儿睡着。
  hold.resolve(); await opening; await f.settle();
  assert.equal(f.el('#goodnight-wait').hidden, true); assert.equal(f.el('#goodnight-words').textContent, words); assert.equal(f.el('#goodnight-words').hidden, false);
  assert.equal(f.el('#goodnight-story-button').hidden, false); assert.equal(f.api.snapshot().goodnight.source, 'model');
  assert.deepEqual(nightEvents(f).at(-1), { state: 'awake', text: words });
  await f.timer(sleepDelay(words));
  assert.equal(f.api.snapshot().goodnight.phase, 'asleep'); assert.deepEqual(nightEvents(f).at(-1), { state: 'asleep' });
  // 讲个睡前故事：她醒过来讲，讲完又睡着；一晚一个。
  const story = '从前，山脚下有一间小木屋，屋里住着一只爱数星星的小猫。它数着数着，就睡着了。晚安。';
  const storyHold = deferred(); f.nightStore.responses.push({ hold: storyHold, text: story });
  const telling = f.api.tellStory(); await f.settle();
  assert.equal(f.el('#goodnight-wait-text').textContent, '她在想一个睡前故事…'); assert.deepEqual(nightEvents(f).at(-1), { state: 'awake' });
  assert.equal(f.el('#goodnight-story-button').hidden, true, 'no second story while she thinks of one');
  storyHold.resolve(); await telling; await f.settle();
  assert.equal(f.el('#goodnight-story').textContent, story); assert.equal(f.el('#goodnight-story').hidden, false); assert.equal(f.el('#goodnight-story-button').hidden, true);
  assert.equal(f.el('#goodnight-words').textContent, words, 'her good night stays above the story');
  assert.equal(await f.api.tellStory(), null, 'one story a night'); assert.deepEqual(f.nightStore.posts.map(post => post.path), ['/api/goodnight', '/api/goodnight/story']);
  await f.timer(sleepDelay(story)); assert.equal(f.api.snapshot().goodnight.phase, 'asleep');
  // 我还不睡：遮罩慢慢退掉，她醒过来说一句。
  f.click('#goodnight-stay');
  assert.equal(f.api.snapshot().goodnight.open, false); assert.equal(view.classList.contains('shown'), false); assert.equal(view.hidden, false, 'it fades out first');
  assert.deepEqual(nightEvents(f).at(-1), { state: 'off', text: '诶？还不睡呀…那我再陪你一会儿' });
  await f.timer(1400); assert.equal(view.hidden, true); assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(f.chats(), 0, 'nothing went into the chat');
  // 再说一次晚安：又是新的一晚的样子，可以再讲故事。点一下周围就退出；在框里按下、拖到框外不算。
  await f.api.openGoodnight(); await f.settle();
  assert.equal(f.el('#goodnight-story').hidden, true); assert.equal(f.el('#goodnight-story-button').hidden, false);
  const panel = f.el('#goodnight-panel'); panel.contains = node => node === panel;
  view.dispatchEvent({ type: 'pointerdown', target: panel }); view.dispatchEvent({ type: 'click', target: view });
  assert.equal(f.api.snapshot().goodnight.open, true, 'pressed inside the panel');
  view.dispatchEvent({ type: 'pointerdown', target: view }); view.dispatchEvent({ type: 'click', target: view });
  assert.equal(f.api.snapshot().goodnight.open, false);
  // Esc 也退出。
  await f.api.openGoodnight(); await f.settle();
  f.window.dispatchEvent({ type: 'keydown', key: 'Escape' }); assert.equal(f.api.snapshot().goodnight.open, false);
  assert.equal(f.warnings.length, 0); f.close();
});

test('When she cannot say it: a refusal says why and she stays awake; without the local service she says her own line; leaving while she thinks drops it', async () => {
  const clock = { now: NIGHT }, f = nightPage({ clock, settings: { PERSONA: 'demon' } }); await f.settle();
  // 本地服务说不行：写出原因，不睡。
  f.nightStore.responses.push({ status: 409, error: '晚安关着，先在设置里打开。' });
  await f.api.openGoodnight(); await f.settle();
  assert.equal(f.el('#goodnight-note').textContent, '晚安关着，先在设置里打开。'); assert.equal(f.el('#goodnight-note').hidden, false); assert.equal(f.el('#goodnight-words').hidden, true);
  assert.equal([...f.timers.values()].some(timer => timer.delay >= 3000 && timer.delay <= 8000), false, 'she does not fall asleep');
  f.api.closeGoodnight(); await f.timer(1400);
  assert.deepEqual(nightEvents(f).at(-1), { state: 'off', text: '唔？（揉揉眼睛）嗯…' }, 'in the demon way');
  // 连不上本地服务：她自己说一句，照样睡着。
  f.nightStore.responses.push({ network: true });
  await f.api.openGoodnight(); await f.settle();
  assert.equal(f.el('#goodnight-words').textContent, '嗯嗯…晚安。'); assert.equal(f.api.snapshot().goodnight.source, 'page');
  await f.timer(sleepDelay('嗯嗯…晚安。')); assert.equal(f.api.snapshot().goodnight.phase, 'asleep');
  // 故事没讲成：说一声，按钮还在，她又睡着。
  f.nightStore.responses.push({ status: 500, error: '' });
  await f.api.tellStory(); await f.settle();
  assert.equal(f.el('#goodnight-note').textContent, '故事没讲成……下次再讲给你听。'); assert.equal(f.el('#goodnight-story-button').hidden, false); assert.equal(f.api.snapshot().goodnight.told, false);
  await f.timer(sleepDelay('嗯嗯…晚安。')); assert.equal(f.api.snapshot().goodnight.phase, 'asleep');
  f.api.closeGoodnight(); await f.timer(1400);
  // 还在想的时候就退出：这次请求放弃，回来的话也不再显示。
  const hold = deferred(); f.nightStore.responses.push({ hold, text: '来不及说的晚安。' });
  const opening = f.api.openGoodnight(); await f.settle();
  f.click('#goodnight-stay'); assert.equal(f.nightStore.posts.at(-1).signal.aborted, true, 'the request is given up');
  hold.resolve(); await opening; await f.settle();
  assert.equal(f.el('#goodnight-words').textContent, ''); assert.equal(f.api.snapshot().goodnight.open, false);
  assert.equal(nightEvents(f).filter(event => event.text === '来不及说的晚安。').length, 0);
  assert.equal(f.warnings.length, 0); f.close();
});

test('The good-night switch in Settings saves only GOODNIGHT; the button follows it and it rolls back when saving fails', async () => {
  const f = nightPage({ clock: { now: NIGHT } }); await f.settle();
  const toggle = f.el('#setting-GOODNIGHT'), result = () => f.el('#goodnight-result');
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().goodnightSetting.enabled, true); assert.equal(f.el('#goodnight-toggle').hidden, false);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().goodnightSetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { GOODNIGHT: 'off' }); assert.equal(f.el('#goodnight-toggle').hidden, true);
  assert.equal(result().textContent, '已关闭晚安：立绘旁边不再出现“晚安”。'); assert.equal(result().dataset.state, 'ready');
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(result().dataset.state, 'error'); assert.equal(f.el('#goodnight-toggle').hidden, true);
  await f.api.setGoodnightEnabled(true);
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { GOODNIGHT: 'on' }); assert.equal(f.el('#goodnight-toggle').hidden, false);
  assert.equal(result().textContent, '已打开晚安：晚上 9 点半到第二天早上 5 点，立绘旁边会出现“晚安”。');
  // 设置里读到的值也跟着。
  f.settingsStore.settings.GOODNIGHT = 'off'; await f.api.loadSettings(); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(f.el('#goodnight-toggle').hidden, true);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 场景 ----
const SCENE_NIGHT = new Date(2026, 9, 9, 21, 0).getTime();
const rainyScene = (scene = 'rain') => ({ ...JSON.parse(JSON.stringify(RAINY)), weather: { ...JSON.parse(JSON.stringify(RAINY.weather)), scene, sun: { rise: new Date(2026, 9, 9, 6, 0).getTime(), set: new Date(2026, 9, 9, 17, 40).getTime() } } });
const scenePage = (options = {}) => weatherPage({ motion: true, clock: { now: SCENE_NIGHT }, ...options });
const sceneOf = f => { const ambient = f.el('.ambient'), scene = plain(f.api.snapshot().scene); return { on: ambient.dataset.scene, season: ambient.dataset.season, flora: ambient.dataset.flora, weather: ambient.dataset.weather, time: ambient.dataset.time, counts: scene.counts, plan: scene.plan, hush: ambient.classList.contains('scene-hush'), paused: ambient.classList.contains('scene-paused') }; };

test('The scene behind the page follows the season, the weather and the time of day; focusing calms it, good night hushes it, motion off stops it', async () => {
  const f = scenePage(); f.weatherStore.view = rainyScene(); await f.settle();
  let now = sceneOf(f);
  assert.deepEqual([now.on, now.season, now.flora, now.weather, now.time], ['on', 'autumn', 'osmanthus', 'rain', 'night']);
  assert.deepEqual(now.counts, { flora: 7, fall: 44 }, 'osmanthus thinned out by the rain, and the rain');
  const bit = f.el('#scene-fall').children[0];
  assert.equal(bit.className, 'scene-bit scene-rain v0'); assert.match(bit.style.cssText, /^left:[-\d.]+%;top:0%;width:[\d.]+px;height:\d+px$/);
  // 没设城市（或者关着天气）时只有季节：没有雨，白天黑夜按钟点。
  f.weatherStore.view = { enabled: true, city: '', latitude: null, longitude: null, weather: null, failed: false, suggestion: '' }; await f.api.loadWeather();
  now = sceneOf(f); assert.deepEqual([now.weather, now.time, now.counts.fall, now.counts.flora], ['none', 'night', 0, 14]);
  f.weatherStore.view = rainyScene('snow'); f.weatherStore.view.enabled = false; await f.api.loadWeather();
  assert.equal(sceneOf(f).weather, 'none', 'the weather switched off');
  f.weatherStore.view = rainyScene('clear'); await f.api.loadWeather();
  now = sceneOf(f); assert.equal(now.weather, 'clear'); assert(now.plan.moon > 1.15 && now.plan.glow === 1, JSON.stringify(now.plan));
  // 特别的日子：当季的那一种加倍。
  f.todayStore.value = { date: '2026-10-09', days: [{ kind: 'festival', id: 'x', label: '纪念日', short: '纪念日' }], text: '今天是纪念日' }; await f.api.syncClock(); await f.settle();
  assert.deepEqual(sceneOf(f).counts, { flora: 28, fall: 0 });
  f.todayStore.value = { date: '2026-10-09', days: [], text: '', lunar: { month: 8, day: 29, leap: false } }; await f.api.syncClock(); await f.settle();
  assert.equal(sceneOf(f).counts.flora, 14); assert.deepEqual(plain(f.api.snapshot().scene.lunar), { month: 8, day: 29, leap: false }); assert.match(sceneOf(f).plan.mask, /^radial-gradient/);
  // 陪你专注：少一半、慢一些；结束了恢复。
  f.window.dispatchEvent({ type: 'nezuko:focus', detail: { state: 'on' } });
  now = sceneOf(f); assert.equal(now.counts.flora, 7); assert.equal(now.plan.slow > 1, true);
  f.window.dispatchEvent({ type: 'nezuko:focus', detail: { state: 'done', text: '到点啦' } }); assert.equal(sceneOf(f).counts.flora, 14);
  // 说晚安：跟着暗下去，醒过来就回来。
  f.window.dispatchEvent({ type: 'nezuko:night', detail: { state: 'awake' } }); assert.equal(sceneOf(f).hush, true);
  f.window.dispatchEvent({ type: 'nezuko:night', detail: { state: 'asleep' } }); assert.equal(sceneOf(f).hush, true);
  f.window.dispatchEvent({ type: 'nezuko:night', detail: { state: 'off', text: '诶？' } }); assert.equal(sceneOf(f).hush, false);
  // 关掉人物互动：什么都不飘，月亮和天气照旧；打开又回来。
  f.el('#motion-toggle').dispatchEvent({ type: 'click' });
  now = sceneOf(f); assert.deepEqual(now.counts, { flora: 0, fall: 0 }); assert.equal(now.weather, 'clear'); assert.equal(now.on, 'on');
  f.el('#motion-toggle').dispatchEvent({ type: 'click' }); assert.equal(sceneOf(f).counts.flora, 14);
  // 页面在后台：停下来，不再每分钟看；回到前台接着走。
  f.document.hidden = true; f.document.dispatchEvent({ type: 'visibilitychange' }); await f.settle();
  assert.equal(sceneOf(f).paused, true); assert.equal([...f.timers.values()].some(timer => timer.delay === 60000), false, 'no ticking while hidden');
  f.document.hidden = false; f.document.dispatchEvent({ type: 'visibilitychange' }); await f.settle();
  assert.equal(sceneOf(f).paused, false); assert.equal([...f.timers.values()].some(timer => timer.delay === 60000), true);
  assert.equal(f.warnings.length, 0); f.close();
});

test('The scene looks again every minute: day turns to night by the sunset, the weather is read again after 20 minutes and after midnight, never more', async () => {
  const clock = { now: new Date(2026, 9, 9, 17, 30).getTime() }, f = scenePage({ clock }); f.weatherStore.view = rainyScene('cloudy'); await f.settle();
  assert.equal(sceneOf(f).time, 'day'); const reads = f.weatherStore.reads, days = f.todayStore.reads;
  clock.now = new Date(2026, 9, 9, 17, 41).getTime(); await f.timer(60000);
  assert.equal(sceneOf(f).time, 'night', 'after the sunset'); assert.equal(f.weatherStore.reads, reads, 'read 11 minutes ago: not again');
  clock.now = new Date(2026, 9, 9, 17, 51).getTime(); await f.timer(60000);
  assert.equal(f.weatherStore.reads, reads + 1, '20 minutes after the last read');
  clock.now = new Date(2026, 9, 10, 0, 1).getTime(); await f.timer(60000);
  assert.equal(f.weatherStore.reads, reads + 2, 'after midnight'); assert.equal(f.todayStore.reads, days + 1, 'and what day it is');
  // 没设城市：不为它读天气。
  f.weatherStore.view = { enabled: true, city: '', latitude: null, longitude: null, weather: null, failed: false, suggestion: '' }; await f.api.loadWeather();
  const quiet = f.weatherStore.reads; clock.now += 3 * 60 * 60000; await f.timer(60000);
  assert.equal(f.weatherStore.reads, quiet); assert.equal(f.warnings.length, 0); f.close();
});

test('The switch "场景跟着天气和季节" saves only SCENE; off brings back the twelve cherry petals at once; the page remembers it for next time', async () => {
  const f = scenePage({ status: { scene: true } }); f.weatherStore.view = rainyScene(); await f.settle();
  const toggle = f.el('#setting-SCENE'), result = () => f.el('#scene-result');
  assert.equal(toggle.checked, true); assert.equal(sceneOf(f).on, 'on');
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().scene.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { SCENE: 'off' });
  let now = sceneOf(f); assert.equal(now.on, 'off'); assert.deepEqual(now.counts, { flora: 0, fall: 0 }); assert.equal(now.season, undefined);
  assert.equal(result().textContent, '已关闭：背景回到原来的樱花。'); assert.equal(result().dataset.state, 'ready'); assert.equal(f.storage.get('nezuko-scene'), 'off');
  // 保存失败：开关退回去，背景不变。
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(result().dataset.state, 'error'); assert.equal(sceneOf(f).on, 'off');
  await f.api.setSceneEnabled(true);
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { SCENE: 'on' }); assert.equal(sceneOf(f).on, 'on'); assert.equal(sceneOf(f).counts.fall, 44);
  assert.equal(result().textContent, '已打开：背景跟着季节换，设了所在城市时还跟着天气。');
  // 设置里读到的值也跟着；下次打开页面，还没连上就按上次记下的画。
  f.settingsStore.settings.SCENE = 'off'; await f.api.loadSettings(); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(sceneOf(f).on, 'off');
  const again = scenePage({ storage: f.storage, status: { scene: true } });
  assert.equal(again.el('.ambient').dataset.scene, 'off', 'before it connects: as last time');
  await again.settle(); assert.equal(again.el('.ambient').dataset.scene, 'on', 'then as the local service says'); again.close();
  // 没有 motion-engine.js 的页面（场景算不了）：一直是原来的样子。
  const plainPage = weatherPage({ status: { scene: true } }); await plainPage.settle(); assert.equal(plainPage.el('.ambient').dataset.scene, 'off'); plainPage.close();
  assert.equal(f.warnings.length, 0); f.close();
});

test('Before signing in only the login view shows, and no chat data is read', async () => {
  const f = fixture({ auth: { loggedIn: false, role: 'admin', expired: false } }); await f.settle();
  assert.equal(f.api.snapshot().auth.view, 'login');
  assert.equal(f.element('#login-view').hidden, false); assert.equal(f.element('#nezuko-view').hidden, true); assert.equal(f.element('#admin-view').hidden, true);
  assert.deepEqual([...new Set(f.calls.map(call => call.path))], ['/api/auth/me'], 'only who is signed in was asked');
  assert.equal(f.api.snapshot().connection.ready, false); assert.equal(f.chats(), 0); assert.equal(f.warnings.length, 0); f.close();
});

test('A wrong invite stays on the login view with the reason; the right one enters the chat and connects', async () => {
  const f = fixture({ auth: { loggedIn: false, role: 'user', expired: false } }); await f.settle();
  assert.equal(await f.api.login(), false); assert.equal(f.element('#login-result').textContent, '先填手机号。');
  f.element('#login-phone').value = '138 0013 8000'; f.element('#login-code').value = 'WRONG234';
  assert.equal(await f.api.login(), false); await f.settle();
  assert.equal(f.element('#login-result').textContent, '手机号或邀请码不对。'); assert.equal(f.element('#login-result').dataset.state, 'error'); assert.equal(f.api.snapshot().auth.view, 'login');
  f.element('#login-code').value = 'ABCD2345';
  assert.equal(await f.api.login(), true); await f.settle();
  const login = f.calls.filter(call => call.path === '/api/auth/login').at(-1);
  assert.deepEqual(JSON.parse(login.options.body), { phone: '138 0013 8000', code: 'ABCD2345' });
  assert.equal(f.api.snapshot().auth.view, 'chat'); assert.equal(f.element('#nezuko-view').hidden, false); assert.equal(f.element('#login-view').hidden, true);
  assert.equal(f.element('#login-code').value, '', 'the used code is cleared');
  assert.equal(f.api.snapshot().connection.ready, true); assert.equal(f.calls.filter(call => call.path === '/api/connection').at(-1).options.headers['X-Nezuko-Token'], 'test-token');
  assert.equal(f.element('#account-current').textContent, '当前登录：138****8000'); assert.equal(f.element('#account-role').textContent, '普通账号');
  assert.equal(f.element('#open-admin').hidden, true, 'only admins see the way to the admin page');
  assert.equal(f.warnings.length, 0); f.close();
});

test('When the session ends while the page is open, the next request takes it back to the login view', async () => {
  const f = fixture(); await f.settle();
  assert.equal(f.api.snapshot().auth.view, 'chat'); assert.equal(f.element('#open-admin').hidden, false);
  f.auth.expired = true; await f.api.loadHistory(); await f.settle();
  assert.equal(f.api.snapshot().auth.view, 'login'); assert.equal(f.element('#nezuko-view').hidden, true);
  assert.match(f.element('#login-result').textContent, /登录已失效/); assert.equal(f.api.snapshot().auth.account, null);
  const before = f.calls.length; await f.api.checkConnection(); await f.settle();
  assert.equal(f.calls.length, before, 'the chat side no longer talks to the service');
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 回得更快：等第一个字时她在想，每条回复写着是哪个模型答的 ----
const waitEvents = f => f.windowEvents.filter(event => event.type === 'nezuko:waiting').map(event => event.detail.on);
const pendingNote = f => f.element('#messages').children.at(-1).children.find(node => String(node.className).startsWith('response-note'));

test('Waiting for her first words she thinks it over; after 8 s she says the relay is slow; the words end it once', async () => {
  const f = fixture(); await f.settle();
  f.api.setDraft('今天好累'); await f.api.send(); await f.settle();
  const id = f.api.snapshot().sessionId, runId = f.api.snapshot().runId;
  assert.deepEqual(waitEvents(f), [true], 'nezuko:waiting on as the message goes out');
  assert.deepEqual(JSON.parse(JSON.stringify(f.api.snapshot().waiting)), { runId, slow: false, line: '嗯……让我想想' });
  assert.equal(pendingNote(f).textContent, '嗯……让我想想'); assert.ok(pendingNote(f).classList.contains('response-wait'));
  await f.timer(8000);
  assert.equal(f.windowEvents.filter(event => event.type === 'nezuko:slow').length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(f.api.snapshot().waiting)), { runId, slow: true, line: '中转站有点慢，我还在想…' });
  assert.equal(pendingNote(f).textContent, '中转站有点慢，我还在想…');
  advance(f, id, '辛苦啦'); await f.settle();
  assert.equal(f.api.snapshot().waiting, null); assert.deepEqual(waitEvents(f), [true, false], 'her first words end the wait');
  advance(f, id, '辛苦啦，早点休息', { terminal: true }); await f.settle();
  assert.deepEqual(waitEvents(f), [true, false], 'once'); assert.ok(!f.api.snapshot().messages.some(row => row.status === 'streaming'));
  assert.equal(f.warnings.length, 0); f.close();
});

test('The wait also ends when the message is not taken, when she is stopped and when you go to another conversation; the demon Nezuko has her own lines', async () => {
  const f = fixture({ settings: { PERSONA: 'demon' } }); await f.settle();
  f.failures.push(Object.assign(new Error('没有发出去，请稍后重试。'), { status: 503 }));
  f.api.setDraft('在吗'); await f.api.send(); await f.settle();
  assert.equal(f.api.snapshot().waiting, null); assert.deepEqual(waitEvents(f), [true, false], 'not taken');
  f.api.newConversation(); await f.settle();
  f.api.setDraft('在吗'); await f.api.send(); await f.settle();
  assert.equal(f.api.snapshot().waiting.line, '嗯…（歪头想）');
  await f.timer(8000); assert.equal(f.api.snapshot().waiting.line, '嗯…中转站…慢。还在想…');
  await f.api.stop(); await f.settle();
  assert.equal(f.api.snapshot().waiting, null); assert.deepEqual(waitEvents(f), [true, false, true, false], 'stopped');
  f.api.setDraft('再来一次'); await f.api.send(); await f.settle(); assert.ok(f.api.snapshot().waiting);
  f.api.newConversation(); await f.settle();
  assert.equal(f.api.snapshot().waiting, null); assert.deepEqual(waitEvents(f).slice(-2), [true, false], 'another conversation');
  assert.equal(f.warnings.length, 0); f.close();
});

test('Each reply shows in small text which model answered it; a seeded greeting or a reply without a model shows none', async () => {
  const id = 'c_controller_models_0001', view = savedView(id, [{ input: '早上好', output: '早呀。' }, { input: '帮我写个函数', output: '写好了。' }, { input: '旧消息', output: '以前的回复。' }]);
  view.messages[1].model = 'fast-model'; view.messages[3].model = 'main-model'; view.messages.unshift({ id: 'm_greeting', role: 'assistant', content: '你来啦。', status: 'done', note: '', runId: null, turnId: 'm_greeting', model: 'portable-history', greeting: { persona: 'human', at: 1 } });
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle();
  await f.api.openConversation(id); await f.settle();
  const label = messageId => messageNode(f, messageId).children.find(node => node.className === 'message-actions').children.find(node => node.className === 'message-model');
  assert.equal(label('assistant_0').textContent, 'fast-model'); assert.equal(label('assistant_0').hidden, false); assert.equal(label('assistant_0').title, '这条回复由 fast-model 回答');
  assert.equal(label('assistant_1').textContent, 'main-model');
  assert.equal(label('m_greeting').hidden, true, 'a seeded greeting has no model of its own');
  assert.equal(label('assistant_2').hidden, true, 'older replies saved without a model');
  assert.equal(messageNode(f, 'user_0').children.find(node => node.className === 'message-actions').children.find(node => node.className === 'message-model').hidden, true, 'not on your own messages');
  assert.equal(f.warnings.length, 0); f.close();
});

test('The settings form fills and saves the fast model, the automatic switch and 整理记忆用快模型', async () => {
  const f = fixture({ settings: { FAST_MODEL: 'fast-model', AUTO_SWITCH_MODEL: 'on', MEMORY_FAST_MODEL: 'on' } }); await f.settle();
  await f.api.loadSettings(); await f.settle();
  assert.equal(f.element('#setting-FAST_MODEL').value, 'fast-model'); assert.equal(f.element('#setting-AUTO_SWITCH_MODEL').value, 'on'); assert.equal(f.element('#setting-MEMORY_FAST_MODEL').value, 'on');
  f.element('#setting-AUTO_SWITCH_MODEL').value = 'off'; f.element('#setting-FAST_MODEL').value = 'deep-model';
  f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { AUTO_SWITCH_MODEL: 'off', FAST_MODEL: 'deep-model' });
  assert.equal(f.element('#setting-AUTO_SWITCH_MODEL').value, 'off'); assert.equal(f.element('#setting-FAST_MODEL').value, 'deep-model');
  f.element('#setting-MEMORY_FAST_MODEL').value = 'off';
  f.element('#settings-form').dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(f.settingsPosts.at(-1))), { MEMORY_FAST_MODEL: 'off' }, 'only the changed switch is saved');
  assert.equal(f.element('#setting-MEMORY_FAST_MODEL').value, 'off');
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 她记得最近两天 ----
test('The 记得最近两天 switch in Settings saves RECENT_DAYS alone, goes back when saving fails, and follows what Settings reads', async () => {
  const f = fixture({ status: { recentDays: true } }); await f.settle();
  const toggle = f.element('#setting-RECENT_DAYS'), result = () => f.element('#recent-days-result');
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().recentDaysSetting.enabled, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().recentDaysSetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { RECENT_DAYS: 'off' }); assert.equal(result().dataset.state, 'ready');
  assert.equal(result().textContent, '已关闭：她只按长期记忆聊，不再带上最近两天。'); assert.equal(f.api.snapshot().recentDaysSetting.enabled, false);
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false, 'back to how it was'); assert.equal(result().dataset.state, 'error');
  await f.api.setRecentDaysEnabled(true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { RECENT_DAYS: 'on' }); assert.equal(toggle.checked, true);
  f.settingsStore.settings.RECENT_DAYS = 'off'; await f.api.loadSettings(); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(f.api.snapshot().recentDaysSetting.enabled, false);
  assert.equal(f.warnings.length, 0); f.close();
});

test('The notebook\'s fourth page shows our moments oldest first; one can be hidden and put back, deleted or written by hand; empty, it says so in her words', async () => {
  const f = fixture(); await f.settle();
  f.momentStore.view.items = [
    { id: 'mo00000001', kind: 'first-meet', label: '第一次见面', date: '2026-09-20', title: '第一次见面', detail: '我们的第一段对话：《下班路上淋了雨》', hidden: false },
    { id: 'mo00000002', kind: 'focus', label: '陪你专注', date: '2026-09-22', title: '第一次陪你专注', detail: '', hidden: false },
  ];
  await f.api.openNotebook('moments'); await f.settle();
  const book = () => f.api.snapshot().notebook, list = () => f.element('#moments-list').children;
  const button = (row, name) => list()[row].children.at(-1).children.find(node => node.className.includes(name));
  assert.equal(book().page, 'moments'); assert.equal(book().moments.count, 2); assert.equal(f.element('#notebook-moments').hidden, false); assert.equal(f.element('#notebook-diary').hidden, true);
  assert.deepEqual(list().map(row => row.dataset.id), ['mo00000001', 'mo00000002']);
  assert.equal(list()[0].className, 'moment-entry kind-first-meet'); assert.equal(list()[0].textContent, '2026年9月20日第一次见面第一次见面我们的第一段对话：《下班路上淋了雨》藏起来删掉');
  assert.equal(list()[1].textContent, '2026年9月22日陪你专注第一次陪你专注藏起来删掉', 'no detail line when there is none');
  assert.equal(f.element('#moments-note').textContent, ''); assert.equal(f.element('#moments-hidden-toggle').hidden, true);
  // 藏起来：收在下面，展开以后可以放回来。
  button(1, 'moment-hide').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.momentStore.posts.at(-1)), { path: '/api/moments/hide', body: { id: 'mo00000002', hidden: true } });
  assert.equal(book().moments.count, 1); assert.equal(book().moments.hidden, 1);
  const toggle = f.element('#moments-hidden-toggle'); assert.equal(toggle.hidden, false); assert.equal(toggle.textContent, '看看藏起来的 1 条'); assert.equal(f.element('#moments-hidden-list').hidden, true);
  toggle.dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#moments-hidden-list').hidden, false); assert.equal(toggle.textContent, '收起藏起来的 1 条'); assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  f.element('#moments-hidden-list').children[0].children.find(node => node.className.includes('moment-unhide')).dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.momentStore.posts.at(-1).body), { id: 'mo00000002', hidden: false }); assert.equal(book().moments.count, 2); assert.equal(toggle.hidden, true);
  // 删掉一条。
  button(0, 'moment-delete').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.momentStore.posts.at(-1)), { path: '/api/moments/delete', body: { id: 'mo00000001' } }); assert.deepEqual(list().map(row => row.dataset.id), ['mo00000002']);
  // 记下这一刻：表单展开，写了标题才能记，记下后收起、清空。
  f.element('#moments-add').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#moments-form').hidden, false); assert.equal(f.element('#moments-add').hidden, true); assert.equal(f.element('#moment-save').disabled, true, 'nothing written yet');
  f.element('#moment-title').value = '一起看了流星雨'; f.element('#moment-title').dispatchEvent({ type: 'input' }); assert.equal(f.element('#moment-save').disabled, false);
  f.element('#moment-detail').value = '许了一个愿';
  f.element('#moment-save').dispatchEvent({ type: 'click' }); await f.settle();
  assert.deepEqual(plain(f.momentStore.posts.at(-1)), { path: '/api/moments/add', body: { title: '一起看了流星雨', detail: '许了一个愿' } });
  assert.equal(f.element('#moments-form').hidden, true); assert.equal(f.element('#moment-title').value, ''); assert.equal(list().at(-1).textContent.includes('一起看了流星雨许了一个愿'), true);
  // 被拒绝时写在这一页上面那行字里。
  f.momentStore.failures.push({ status: 400, error: '先写一句这一刻是什么。' });
  await f.api.addMoment({ title: ' ' }).catch(() => {}); await f.settle();
  assert.equal(f.element('#moments-note').textContent, '先写一句这一刻是什么。'); assert.equal(f.element('#moments-note').dataset.state, 'error');
  assert.equal(f.warnings.length, 0); f.close();
  // 没有回忆：纸上按她现在的样子写一句。
  const human = fixture(); await human.settle(); await human.api.openNotebook('moments'); await human.settle();
  assert.equal(human.element('#moments-note').textContent, '还没有回忆呢。我们一起走过的时刻，我会慢慢记在这里；你也可以点下面的“记下这一刻”。'); assert.equal(human.element('#moments-list').hidden, true); human.close();
  const demon = fixture({ settings: { PERSONA: 'demon' } }); await demon.settle(); await demon.api.openNotebook('moments'); await demon.settle();
  assert.equal(demon.element('#moments-note').textContent, '还…空空的。（在小本子上画了一颗小星星）一起…慢慢写。'); demon.close();
});

// ---- 她画的画（小本子第五页） ----
const drawingHex = n => n.toString(16).padStart(64, '0');
test('The notebook\'s fifth page shows her drawings by day, newest first, a page at a time; a thumbnail opens a preview that moves through the whole album; 去看看 opens that reply; empty, it says so in her words', async () => {
  const id = 'c_controller_drawings_0001', view = savedView(id, [{ input: '画一只猫吧', output: '画好啦。' }, { input: '再画一张夜里的', output: '这张是夜里的小木屋。' }]);
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle();
  // 32 张：10 月 5 日、4 日各一张，其余 30 张都是 9 月 30 日画的；一页 30 张。
  f.drawingStore.items = Array.from({ length: 32 }, (_, n) => ({ id: drawingHex(n + 1) + (n === 1 ? '.jpg' : '.png'), date: ['2026-10-05', '2026-10-04'][n] || '2026-09-30', at: 1000 - n, conversationId: id, messageId: n ? 'assistant_0' : 'assistant_1', title: '画一只猫吧', prompt: n ? '睡着的橘猫 ' + n : '月光下的小木屋', shape: 'square', index: 0 }));
  await f.api.openNotebook('drawings'); await f.settle();
  const book = () => f.api.snapshot().notebook, days = () => f.element('#drawings-list').children, cards = () => days().flatMap(day => day.children[1].children);
  assert.deepEqual(f.drawingStore.reads, ['/api/drawings?limit=30'], 'read once as the notebook opens on this page');
  assert.equal(book().page, 'drawings'); assert.equal(f.element('#notebook-drawings').hidden, false); assert.equal(f.element('#notebook-moments').hidden, true);
  assert.equal(f.element('#notebook-tab-drawings').getAttribute('aria-selected'), 'true');
  assert.deepEqual([book().drawings.count, book().drawings.total, book().drawings.more], [30, 32, true]);
  assert.deepEqual(days().map(day => [day.className, day.dataset.date, day.children[0].textContent, day.children[1].children.length]), [['drawings-day', '2026-10-05', '10月5日 星期一', 1], ['drawings-day', '2026-10-04', '10月4日 星期日', 1], ['drawings-day', '2026-09-30', '9月30日 星期三', 28]], 'grouped by day');
  const [thumb, words, actions] = cards()[0].children, [open, download] = actions.children;
  assert.deepEqual([cards()[0].className, thumb.className, thumb.getAttribute('aria-haspopup'), thumb.children[0].src, thumb.children[0].loading], ['drawing-card', 'drawing-thumb', 'dialog', '/api/uploads/' + drawingHex(1) + '.png', 'lazy']);
  assert.equal(words.textContent, '月光下的小木屋');
  assert.deepEqual([open.textContent, download.textContent, download.href, download.download], ['去看看', '下载', '/api/uploads/' + drawingHex(1) + '.png', '祢豆子的画-2026-10-05.png']);
  assert.equal(cards()[1].children[2].children[1].download, '祢豆子的画-2026-10-04.jpg', 'the file keeps its own kind');
  assert.equal(f.element('#drawings-note').textContent, ''); assert.equal(f.element('#drawings-more').hidden, false);
  // 点小图：页内大图，左右在整本相册里切换（没读到的第二页这时接着读进来）。
  click(cards()[1].children[0]); await f.settle();
  assert.equal(f.element('#image-preview').open, true); assert.equal(f.element('#notebook').open, true, 'the notebook stays open under it');
  assert.equal(f.drawingStore.reads[1], '/api/drawings?limit=30&before=' + encodeURIComponent('971:assistant_0:0'));
  assert.deepEqual(shot(f).imagePreview, { source: 'album', messageId: null, index: 1, count: 32, id: drawingHex(2) + '.jpg', name: '10月4日 星期日 · 睡着的橘猫 1' });
  assert.equal(f.element('#image-preview-count').textContent, '2 / 32');
  pressKey(f, 'ArrowLeft'); assert.equal(shot(f).imagePreview.index, 0);
  pressKey(f, 'ArrowLeft'); assert.deepEqual([shot(f).imagePreview.index, shot(f).imagePreview.id], [31, drawingHex(32) + '.png'], 'before the first comes the last of the whole album');
  click(f.element('#image-preview-next')); assert.equal(shot(f).imagePreview.index, 0);
  f.api.closeImagePreview(); await f.settle(); assert.equal(f.element('#image-preview').open, false); assert.equal(f.element('#notebook').open, true);
  assert.deepEqual([book().drawings.count, f.element('#drawings-more').hidden], [32, true], 'all of it is read now');
  // 去看看：收起小本子，打开那段对话，那条回复滚到眼前、轻轻亮一下。
  click(cards()[0].children[2].children[0]); await f.settle();
  assert.equal(f.element('#notebook').open, false); assert.equal(f.api.snapshot().sessionId, id);
  assert.equal(messageNode(f, 'assistant_1').classList.contains('revealed'), true);
  await f.timer(2400); assert.equal(messageNode(f, 'assistant_1').classList.contains('revealed'), false);
  // 再翻开小本子：从第一页重新读；“再往前翻翻”接着读下一页；翻到别的页再翻回来不再读。
  await f.api.openNotebook('drawings'); await f.settle();
  assert.deepEqual([f.drawingStore.reads.length, book().drawings.count, f.element('#drawings-more').hidden, f.element('#drawings-more').textContent], [3, 30, false, '再往前翻翻']);
  click(f.element('#drawings-more')); await f.settle();
  assert.equal(f.drawingStore.reads.at(-1), '/api/drawings?limit=30&before=' + encodeURIComponent('971:assistant_0:0')); assert.deepEqual([book().drawings.count, f.element('#drawings-more').hidden], [32, true]);
  f.api.setNotebookPage('diary'); f.api.setNotebookPage('drawings'); await f.settle(); assert.equal(f.drawingStore.reads.length, 4);
  // 读不出来：写在这一页上面那行字里。
  f.api.closeNotebook(); f.drawingStore.failures.push({ status: 500, error: '历史记录暂时读不出来。' });
  await f.api.openNotebook('drawings'); await f.settle();
  assert.equal(f.element('#drawings-note').textContent, '历史记录暂时读不出来。'); assert.equal(f.element('#drawings-note').dataset.state, 'error');
  assert.equal(f.warnings.length, 0); f.close();
  // 一张都没有：纸上按她现在的样子写一句。
  const human = fixture(); await human.settle(); await human.api.openNotebook('drawings'); await human.settle();
  assert.equal(human.element('#drawings-note').textContent, '还没给你画过画呢……想看什么，跟我说呀。');
  assert.deepEqual([human.element('#drawings-list').hidden, human.element('#drawings-more').hidden], [true, true]); human.close();
  const demon = fixture({ settings: { PERSONA: 'demon' } }); await demon.settle(); await demon.api.openNotebook('drawings'); await demon.settle();
  assert.equal(demon.element('#drawings-note').textContent, '还…没画过。（拿起小树枝，在地上画了个圈）想看…什么？'); demon.close();
});

// ---- 记进回忆 ----
test('记进回忆 under a finished, saved message opens a small form with its cleaned words filled in; Esc or 取消 closes it; 记下 keeps it with the conversation and message it came from, once', async () => {
  const id = 'c_controller_moment_0001', other = 'c_controller_moment_0002';
  const view = savedView(id, [{ input: '今天面试过了！', output: '（开心地拍手）太好了！我就知道你可以的。**今天**要好好庆祝一下。' }, { input: '谢谢你', output: '', status: 'error' }]);
  const f = fixture({ motion: true, saved: new Map([[id, view], [other, savedView(other, [{ input: '别的对话', output: '别的回复' }])]]) }); await f.settle();
  await f.api.openConversation(id); await f.settle();
  const actionsOf = messageId => messageNode(f, messageId).children.find(node => node.className === 'message-actions').children;
  const remember = messageId => actionsOf(messageId).find(node => node.className.includes('message-moment'));
  const box = messageId => messageNode(f, messageId).children.find(node => node.className === 'moment-inline'), parts = messageId => box(messageId).parts;
  const write = (messageId, title) => { parts(messageId).title.value = title; parts(messageId).title.dispatchEvent({ type: 'input' }); };
  const submit = async messageId => { box(messageId).dispatchEvent({ type: 'submit', preventDefault() {} }); await f.settle(); };
  const detail = '太好了！我就知道你可以的。今天要好好庆祝一下。';
  assert.deepEqual(actionsOf('assistant_0').map(node => node.className), ['message-copy', 'message-copy message-speak', 'message-copy message-moment', 'message-copy message-regenerate', 'message-model']);
  assert.deepEqual(actionsOf('user_0').map(node => node.className), ['message-copy', 'message-copy message-moment', 'message-copy message-edit-start', 'message-model']);
  assert.deepEqual(['user_0', 'assistant_0', 'user_1', 'assistant_1'].map(messageId => remember(messageId).hidden), [false, false, false, true], 'both roles; a failed reply has nothing to keep');
  // 点了：先读一次时间线（知道哪几句已经记过），在那条消息下面展开表单，细节先填好去掉动作和记号的话。
  click(remember('assistant_0')); await f.settle();
  assert.equal(f.momentStore.reads, 1);
  assert.deepEqual(shot(f).messageMoment, { messageId: 'assistant_0', conversationId: id, title: '', detail, busy: false, error: '' });
  assert.equal(box('assistant_0').getAttribute('aria-label'), '记进回忆'); assert.equal(remember('assistant_0').getAttribute('aria-expanded'), 'true');
  assert.deepEqual([parts('assistant_0').title.value, parts('assistant_0').title.maxLength, parts('assistant_0').detail.value, parts('assistant_0').detail.maxLength], ['', 30, detail, 60]);
  assert.equal(parts('assistant_0').save.disabled, true, 'nothing written yet');
  // Esc 收起，什么都没改；“取消”也一样；再点时不再读时间线。
  box('assistant_0').dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} }); await f.settle();
  assert.equal(shot(f).messageMoment, null); assert.equal(box('assistant_0'), undefined); assert.equal(remember('assistant_0').getAttribute('aria-expanded'), 'false');
  click(remember('assistant_0')); await f.settle(); click(parts('assistant_0').cancel); await f.settle();
  assert.equal(shot(f).messageMoment, null); assert.equal(f.momentStore.reads, 1); assert.equal(f.momentStore.posts.length, 0);
  // 没写这一刻是什么时记不了。
  click(remember('assistant_0')); await f.settle(); await f.api.saveMomentDraft(); await f.settle();
  assert.equal(shot(f).messageMoment.error, '先写一句这一刻是什么。'); assert.equal(parts('assistant_0').error.hidden, false); assert.equal(f.momentStore.posts.length, 0);
  // 写了就能记：带着这段对话和这条消息；记好以后收起，输入框上方说一句。
  write('assistant_0', '面试过了'); assert.equal(parts('assistant_0').save.disabled, false); assert.equal(parts('assistant_0').error.hidden, true);
  await submit('assistant_0');
  assert.deepEqual(plain(f.momentStore.posts.at(-1)), { path: '/api/moments/add', body: { title: '面试过了', detail, from: { conversationId: id, messageId: 'assistant_0' } } });
  assert.equal(shot(f).messageMoment, null); assert.equal(box('assistant_0'), undefined);
  assert.equal(shot(f).momentToast, '记进回忆了。'); assert.equal(f.element('#moment-toast').hidden, false);
  // 同一句再点：提醒一句，不再记。
  click(remember('assistant_0')); await f.settle();
  assert.equal(shot(f).momentToast, '这句已经记进回忆了。'); assert.equal(shot(f).messageMoment, null); assert.equal(f.momentStore.posts.length, 1);
  // 在别的对话里点“去看看”：小本子翻到“我们的回忆”，写着来自哪段对话；点一下回到那段对话、那条消息亮一下。
  await f.api.openConversation(other); await f.settle();
  click(f.element('#moment-toast-open')); await f.settle();
  assert.equal(f.element('#moment-toast').hidden, true); assert.equal(f.element('#notebook').open, true); assert.equal(f.api.snapshot().notebook.page, 'moments');
  const row = f.element('#moments-list').children.at(-1), source = row.children.find(node => node.className === 'moment-source');
  assert.equal(row.textContent.startsWith('2026年10月7日记下的这一刻面试过了' + detail + '来自 《今天面试过了！》'), true, row.textContent);
  click(source.children.find(node => node.className.includes('moment-source-link'))); await f.settle();
  assert.equal(f.element('#notebook').open, false); assert.equal(f.api.snapshot().sessionId, id); assert.equal(messageNode(f, 'assistant_0').classList.contains('revealed'), true);
  // 服务说已经记过（比如在别的窗口记的）：也只提醒一句。
  f.momentStore.failures.push({ status: 409, error: '这句已经记进回忆了。' });
  click(remember('user_0')); await f.settle(); assert.equal(parts('user_0').detail.value, '今天面试过了！');
  write('user_0', '告诉她面试过了'); await submit('user_0');
  assert.equal(shot(f).momentToast, '这句已经记进回忆了。'); assert.equal(shot(f).messageMoment, null); assert.equal(box('user_0'), undefined);
  // 被拒绝（比如像是密码）：写在表单里，改了还能再记。
  f.momentStore.failures.push({ status: 400, error: '这里面像是密码、密钥、证件号、卡号或手机号，为了安全不记下来。' });
  click(remember('user_1')); await f.settle(); write('user_1', '密码是 hunter2'); await submit('user_1');
  assert.equal(parts('user_1').error.textContent, '这里面像是密码、密钥、证件号、卡号或手机号，为了安全不记下来。'); assert.equal(parts('user_1').error.hidden, false);
  assert.deepEqual([shot(f).messageMoment.busy, parts('user_1').save.disabled], [false, false]);
  // 换到别的对话：表单收起。输入框上方那句 6 秒后自己收起。
  await f.api.openConversation(other); await f.settle(); assert.equal(shot(f).messageMoment, null);
  await f.timer(6000); assert.equal(f.element('#moment-toast').hidden, true);
  // 那条在别处删掉了（这里还记着记过）：再点时先重新读一次时间线，又可以记了。
  f.momentStore.view.items = f.momentStore.view.items.filter(item => item.messageId !== 'assistant_0');
  await f.api.openConversation(id); await f.settle(); const reads = f.momentStore.reads;
  click(remember('assistant_0')); await f.settle();
  assert.equal(f.momentStore.reads, reads + 1); assert.equal(shot(f).messageMoment?.messageId, 'assistant_0'); assert.notEqual(box('assistant_0'), undefined);
  f.api.cancelMomentDraft(); await f.settle();
  assert.equal(f.warnings.length, 0); f.close();
  // 开场问候在你回话之前还没存进历史：没有“记进回忆”。
  const g = fixture({ status: { greeting: true } }); g.greetingStore.responses.push(greetingReply(1)); await g.settle();
  const greeting = g.element('#messages').children[0];
  assert.equal(greeting.classList.contains('greeting'), true); assert.equal(greeting.momentButton.hidden, true);
  assert.equal(await g.api.beginMomentFromMessage(greeting.record.id), false); assert.equal(g.api.snapshot().messageMoment, null); g.close();
});

test('The 她自己的小日子 switch in Settings saves HER_LIFE alone, goes back when saving fails, and follows what Settings reads', async () => {
  const f = fixture({ status: { herLife: true } }); await f.settle();
  const toggle = f.element('#setting-HER_LIFE'), result = () => f.element('#her-life-result');
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().herLifeSetting.enabled, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().herLifeSetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { HER_LIFE: 'off' }); assert.equal(result().dataset.state, 'ready');
  assert.equal(result().textContent, '已关闭：她不再写自己的小日子，也不会为它发请求。'); assert.equal(f.api.snapshot().herLifeSetting.enabled, false);
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false, 'back to how it was'); assert.equal(result().dataset.state, 'error');
  await f.api.setHerLifeEnabled(true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { HER_LIFE: 'on' }); assert.equal(toggle.checked, true);
  assert.equal(result().textContent, '已打开：她每天会有一两件自己的小事，偶尔和你分享，从下一条消息起。');
  f.settingsStore.settings.HER_LIFE = 'off'; await f.api.loadSettings(); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(f.api.snapshot().herLifeSetting.enabled, false);
  assert.equal(f.warnings.length, 0); f.close();
});

test('The 察觉你最近的状态 switch in Settings saves YOUR_WEEK alone, goes back when saving fails, and follows what Settings reads', async () => {
  const f = fixture({ status: { yourWeek: true } }); await f.settle();
  const toggle = f.element('#setting-YOUR_WEEK'), result = () => f.element('#your-week-result');
  assert.equal(toggle.checked, true); assert.equal(f.api.snapshot().yourWeekSetting.enabled, true);
  toggle.checked = false; toggle.dispatchEvent({ type: 'change' }); assert.equal(f.api.snapshot().yourWeekSetting.saving, true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { YOUR_WEEK: 'off' }); assert.equal(result().dataset.state, 'ready');
  assert.equal(result().textContent, '已关闭：她不再整理你最近一周的状态，也不会为它发请求。'); assert.equal(f.api.snapshot().yourWeekSetting.enabled, false);
  f.settingsFailures.push({ status: 500, error: '无法写入 config.env，请确认文件没有被其他程序锁住。' });
  toggle.checked = true; toggle.dispatchEvent({ type: 'change' }); await f.settle();
  assert.equal(toggle.checked, false, 'back to how it was'); assert.equal(result().dataset.state, 'error');
  await f.api.setYourWeekEnabled(true); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { YOUR_WEEK: 'on' }); assert.equal(toggle.checked, true);
  assert.equal(result().textContent, '已打开：她会留意你最近一周的样子，合适的时候温柔地问一句，从下一条消息起。');
  f.settingsStore.settings.YOUR_WEEK = 'off'; await f.api.loadSettings(); await f.settle();
  assert.equal(toggle.checked, false); assert.equal(f.api.snapshot().yourWeekSetting.enabled, false);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 她记住了，记忆定期整理 ----
test('After a turn she says what she remembered: 不对，忘掉 deletes or reverts it, 撤销 puts it back, 改一下 opens it for editing', async () => {
  const f = fixture(); await f.settle();
  f.memoryStore.items.push(memoryItem('m00000011', '喜欢草莓蛋糕', { category: 'preference' }), memoryItem('m00000012', '名字叫小葵', { category: 'identity' }));
  const toast = () => f.element('#memory-toast'), text = () => f.element('#memory-toast-text').textContent, button = name => f.element('#memory-toast-' + name);
  assert.equal(toast().hidden, true); assert.equal(f.api.snapshot().memory.toast, null);
  assert.equal(f.api.showMemoryToasts([{ op: 'add', id: 'm00000011', content: '喜欢草莓蛋糕', category: 'preference' }, { op: 'delete', id: 'm00000099', content: '以前的事' }, { op: 'update', id: 'm00000012', content: '名字叫小葵', category: 'identity', before: { content: '名字叫葵', category: 'identity' } }]), 2, 'adds and changes only');
  await f.settle();
  assert.equal(toast().hidden, false); assert.equal(text(), '她记住了：你喜欢草莓蛋糕');
  assert.deepEqual(plain(f.api.snapshot().memory.toast), { id: 'm00000011', op: 'add', stage: 'new', text: '她记住了：你喜欢草莓蛋糕', busy: false, queued: 1, canForget: true, canUndo: false });
  assert.deepEqual([button('forget').hidden, button('edit').hidden, button('undo').hidden], [false, false, true]);
  // 不对，忘掉：新记下的删掉；撤销：按删掉时回的快照放回去。
  await f.api.forgetRemembered(); await f.settle();
  assert.deepEqual(f.memoryStore.posts.at(-1), { path: '/api/memory/delete', body: { id: 'm00000011' } });
  assert.equal(f.memoryStore.items.some(item => item.id === 'm00000011'), false);
  assert.equal(text(), '好，忘掉了：你喜欢草莓蛋糕'); assert.deepEqual([button('forget').hidden, button('edit').hidden, button('undo').hidden], [true, true, false]);
  await f.api.undoRemembered(); await f.settle();
  assert.equal(f.memoryStore.posts.at(-1).path, '/api/memory/restore'); assert.equal(f.memoryStore.posts.at(-1).body.item.id, 'm00000011');
  assert.equal(f.memoryStore.items.find(item => item.id === 'm00000011')?.content, '喜欢草莓蛋糕'); assert.equal(text(), '放回去了：你喜欢草莓蛋糕');
  assert.equal(button('undo').hidden, true);
  // 8 秒后下一条：一次修改，忘掉就改回改之前的样子。
  await f.timer(8000);
  assert.equal(text(), '她记住了：你的名字叫小葵');
  await f.api.forgetRemembered(); await f.settle();
  assert.deepEqual(f.memoryStore.posts.at(-1), { path: '/api/memory/update', body: { id: 'm00000012', content: '名字叫葵', category: 'identity', when: null, followUpOn: null } });
  assert.equal(f.memoryStore.items.find(item => item.id === 'm00000012').content, '名字叫葵'); assert.equal(text(), '好，改回原来的了：你的名字叫葵');
  await f.api.undoRemembered(); await f.settle();
  assert.equal(f.memoryStore.items.find(item => item.id === 'm00000012').content, '名字叫小葵');
  await f.timer(8000); assert.equal(toast().hidden, true); assert.equal(f.api.snapshot().memory.toast, null);
  // 没有改之前样子的修改只能“改一下”；失败时提示里说清楚，还能再点。
  f.api.showMemoryToasts([{ op: 'update', id: 'm00000012', content: '名字叫小葵', category: 'identity' }]); await f.settle();
  assert.deepEqual([button('forget').hidden, button('edit').hidden], [true, false]); assert.equal(f.api.snapshot().memory.toast.canForget, false);
  f.api.closeMemoryToast(); await f.settle(); assert.equal(toast().hidden, true);
  f.api.showMemoryToasts([{ op: 'add', id: 'm00000011', content: '喜欢草莓蛋糕', category: 'preference' }]); await f.settle();
  f.memoryStore.failures.push({ status: 500, error: '无法写入记忆文件 data/memory.json，请确认磁盘空间，以及文件没有被其他程序占用。' });
  await f.api.forgetRemembered(); await f.settle();
  assert.equal(text(), '无法写入记忆文件 data/memory.json，请确认磁盘空间，以及文件没有被其他程序占用。'); assert.equal(f.api.snapshot().memory.toast.stage, 'new');
  // 改一下：打开设置的记忆页，读到以后直接修改那一条。
  assert.equal(f.api.editRemembered(), true); await f.settle(); await f.settle();
  assert.equal(toast().hidden, true); assert.equal(f.element('#connection-settings').open, true);
  assert.equal(f.api.snapshot().memory.page, 'memory'); assert.equal(f.api.snapshot().memory.editing?.id, 'm00000011');
  // 排队最多三条。
  f.api.showMemoryToasts([1, 2, 3, 4, 5].map(n => ({ op: 'add', id: 'm0000010' + n, content: '第' + n + '件事', category: 'other' }))); await f.settle();
  assert.equal(text(), '她记住了：你第3件事'); assert.equal(f.api.snapshot().memory.toast.queued, 2);
  assert.equal(f.warnings.length, 0); f.close();
});
test('The memory page says what the daily tidy did and restores a backup after a two-step confirmation; the notebook lists what was archived', async () => {
  const f = fixture(); await f.settle();
  f.memoryStore.items.push(memoryItem('m00000021', '住在上海', { category: 'identity' }));
  f.memoryStore.tidy = { lastDate: '2026-10-14', lastAt: Date.parse('2026-10-14T03:20:00'), result: { merged: 2, updated: 1, archived: 3, before: 40, backup: '20261014-032000' } };
  f.memoryStore.backups = [{ name: '20261014-032000', at: Date.parse('2026-10-14T03:20:00'), count: 40 }, { name: '20261013-031500', at: Date.parse('2026-10-13T03:15:00'), count: 38 }];
  f.memoryStore.backupItems = { '20261014-032000': [memoryItem('m00000021', '住在杭州', { category: 'identity' }), memoryItem('m00000022', '下周有面试', { category: 'event' })] };
  f.memoryStore.archive = [{ id: 'm00000031', content: '10月9日（星期五）有面试', category: 'event', when: '2026-10-09', archivedAt: Date.parse('2026-10-14T03:20:00'), reason: '已经问过' }];
  f.api.openMemory(); await f.settle();
  assert.equal(f.element('#memory-tidy').hidden, false);
  assert.equal(f.element('#memory-tidy-text').textContent, '她每天最多整理一次记忆。上一次是 10月14日 03:20：合并了 2 条重复的，更新了 1 条，把 3 件过去的事收进了小本子的“已经过去的事”。每次改动前都会备份，下面是最近的几份：');
  const rows = () => f.element('#memory-backups').children;
  assert.equal(rows().length, 2); assert.equal(rows()[0].querySelector('.memory-backup-text').textContent, '10月14日 03:20 整理前 · 40 条');
  assert.equal(rows()[0].querySelector('.memory-backup-restore').textContent, '恢复到这一份');
  // 两步：先变成确认条，稍等才能点“恢复”。
  assert.equal(f.api.beginRestoreBackup('20261014-032000'), true);
  assert.equal(rows()[0].querySelector('.memory-backup-text').textContent, '恢复到 10月14日 03:20 那份（40 条）？现在的记忆会先备份一份。');
  assert.equal(rows()[0].querySelector('.memory-backup-yes').disabled, true);
  assert.equal(await f.api.restoreMemoryBackup('20261014-032000'), null, 'not before it is armed');
  await f.timer(450); assert.equal(rows()[0].querySelector('.memory-backup-yes').disabled, false);
  await f.api.restoreMemoryBackup('20261014-032000'); await f.settle();
  assert.deepEqual(f.memoryStore.posts.at(-1), { path: '/api/memory/restore-backup', body: { name: '20261014-032000' } });
  assert.deepEqual(plain(f.api.snapshot().memory.items.map(item => item.content)), ['住在杭州', '下周有面试']);
  assert.equal(f.element('#memory-status').textContent, '已经恢复到 10月14日 03:20 整理前的样子；恢复之前的记忆也备份了一份。');
  assert.equal(f.api.snapshot().memory.restoring, null);
  // 取消：回到原来的按钮。
  f.api.beginRestoreBackup('20261013-031500'); assert.equal(f.api.cancelRestoreBackup(), true);
  assert.equal(rows()[1].querySelector('.memory-backup-restore').textContent, '恢复到这一份');
  // 小本子“她记得的事”：最后是归档的“已经过去的事”，带着那件事的日子。
  await f.api.openNotebook('memory'); await f.settle();
  assert.equal(f.element('#notebook-archive').hidden, false);
  assert.deepEqual(f.element('#notebook-archive-list').children.map(row => row.textContent), ['10月9日（星期五）有面试10月9日 星期五']);
  assert.deepEqual(plain(f.api.snapshot().notebook.memory.archive.map(item => item.content)), ['10月9日（星期五）有面试']);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 快捷回复、出错时用她的口吻 ----
test('Quick replies come from her words by local rules, in each persona\'s way', async () => {
  const f = fixture({ motion: true }); await f.settle();
  const of = (text, who) => plain(f.api.quickRepliesFor(text, who)), labels = (text, who) => of(text, who).items.map(item => item.label);
  assert.deepEqual(labels('今天下班路上累不累呀？', 'human'), ['还好', '有点累', '累坏了']);
  assert.deepEqual(labels('今天下班路上累不累呀？', 'demon'), ['还好', '有点累', '抱抱']);
  assert.deepEqual(labels('晚饭吃了吗', 'human'), ['吃过了', '还没吃', '等会儿吃']);
  assert.deepEqual(labels('今天过得怎么样？', 'demon'), ['挺好的', '还行', '不太好']);
  assert.deepEqual(labels('你在想什么呢？', 'human'), ['嗯嗯', '还好', '有点累'], 'any other question');
  // 讨摸头：括号里写的动作（cuesFrom 认出 invite），或者直接说。
  assert.deepEqual(of('（低下头，讨摸摸）', 'human'), { kind: 'invite', items: [{ label: '摸摸头', pat: true }, { label: '乖～', pat: false }, { label: '嘿嘿', pat: false }] });
  assert.equal(of('那…摸摸头嘛。', 'demon').kind, 'invite');
  assert.deepEqual(labels('晚安，早点睡哦。', 'demon'), ['晚安', '一起睡', '再玩一会儿']);
  assert.deepEqual(labels('写好了：\n\n```js\nconsole.log(1)\n```', 'human'), ['谢谢！', '讲简单一点', '举个例子']);
  assert.deepEqual(labels('（掏出小纸条，认真写下来）\n1. 先复习高数', 'demon'), ['谢谢！', '讲简单一点', '摸摸头']);
  // 不是问句：默认的几个。句末的“呢”不算问，前一段的问句也不算（看最后一段）。
  assert.deepEqual(labels('我在呢。', 'human'), ['嗯嗯', '然后呢？', '哈哈']);
  assert.deepEqual(labels('嗯嗯！（蹭蹭）', 'demon'), ['嗯嗯！', '摸摸头', '然后呢？']);
  assert.equal(of('累不累？\n\n先歇一会儿吧。', 'human').kind, 'default');
  assert.equal(f.warnings.length, 0); f.close();
});
test('Quick replies show above the input once her reply is done: a tap sends it, 摸摸头 pats her head, typing or the switch in Settings hides them', async () => {
  const f = fixture({ motion: true }); await f.settle();
  const box = () => f.element('#quick-replies'), chips = () => box().children.map(button => button.textContent);
  const sent = () => f.calls.filter(call => call.path === '/api/runs').map(call => JSON.parse(call.options.body).message);
  assert.equal(box().hidden, true);
  f.api.setDraft('今天好累'); await f.api.send(); await f.settle(); const id = f.api.snapshot().sessionId;
  advance(f, id, '辛苦啦…今天累不累？'); await f.settle();
  assert.equal(box().hidden, true, 'not while she is still answering');
  advance(f, id, '辛苦啦…今天累不累？', { terminal: true }); await f.settle();
  assert.equal(box().hidden, false); assert.deepEqual(chips(), ['还好', '有点累', '累坏了']);
  assert.equal(f.api.snapshot().quickReplies.kind, 'tired'); assert.equal(f.api.snapshot().quickReplies.visible, true);
  // 草稿里有字时收起，删掉又出来。
  f.api.setDraft('我'); await f.settle(); assert.equal(box().hidden, true);
  f.api.setDraft(''); await f.settle(); assert.equal(box().hidden, false);
  // 换了人设，按她现在的样子给。
  await f.api.setPersona('demon'); await f.settle(); assert.deepEqual(chips(), ['还好', '有点累', '抱抱']);
  await f.api.setPersona('human'); await f.settle();
  // 点一下就发出去；这一条话不再给。
  await f.api.chooseQuickReply('有点累'); await f.settle();
  assert.equal(sent().at(-1), '有点累'); assert.equal(box().hidden, true);
  // 她讨摸头：“摸摸头”直接摸她的头（nezuko:pat），不发消息。
  advance(f, id, '那…摸摸头嘛。', { terminal: true }); await f.settle();
  assert.deepEqual(chips(), ['摸摸头', '乖～', '嘿嘿']);
  const count = sent().length, pats = () => f.windowEvents.filter(event => event.type === 'nezuko:pat').length;
  assert.equal(await f.api.chooseQuickReply('摸摸头'), true); await f.settle();
  assert.equal(pats(), 1); assert.equal(sent().length, count, 'no message'); assert.equal(box().hidden, true);
  // 设置里关掉：只保存这一项，不再出现；打开又回来（别的回复）。
  await f.api.setQuickRepliesEnabled(false); await f.settle();
  assert.deepEqual(plain(f.settingsPosts.at(-1)), { QUICK_REPLIES: 'off' }); assert.equal(f.element('#quick-replies-result').textContent, '已关闭：不再显示快捷回复。');
  f.api.setDraft('还在吗'); await f.api.send(); await f.settle(); advance(f, id, '在呢，你呢？', { terminal: true }); await f.settle();
  assert.equal(box().hidden, true);
  await f.api.setQuickRepliesEnabled(true); await f.settle();
  assert.equal(box().hidden, false); assert.deepEqual(chips(), ['嗯嗯', '还好', '有点累']);
  assert.equal(f.warnings.length, 0); f.close();
});
test('With the motion off, 摸摸头 is sent as words', async () => {
  const f = fixture({ motion: true, reducedMotion: true }); await f.settle();
  f.api.setDraft('你好'); await f.api.send(); await f.settle(); const id = f.api.snapshot().sessionId;
  advance(f, id, '（低下头，讨摸摸）', { terminal: true }); await f.settle();
  await f.api.chooseQuickReply('摸摸头'); await f.settle();
  assert.equal(f.windowEvents.filter(event => event.type === 'nezuko:pat').length, 0);
  assert.equal(JSON.parse(f.calls.filter(call => call.path === '/api/runs').at(-1).options.body).message, '摸摸头');
  f.close();
});
test('A failed reply is told in her voice, with what went wrong under 详细信息 and the retry button as before', async () => {
  const f = fixture(); await f.settle();
  assert.deepEqual(plain(f.api.errorVoice('无法连接模型接口，请检查网络与中转站地址。', 'human')), { kind: 'network', line: '网好像不太好，没连上……点一下“重试这条消息”，我再试一次哦。' });
  assert.deepEqual(plain(f.api.errorVoice('回复等待超时，请稍后重试。', 'demon')), { kind: 'timeout', line: '等不到…（揉揉眼睛）再试一次？' });
  assert.equal(f.api.errorVoice('中转站未接受 API Key，请在设置的“模型和服务”里重新填写（或检查 config.env 中的密钥）。').kind, 'auth');
  assert.equal(f.api.errorVoice('中转站找不到这个接口或模型，请在设置的“模型和服务”里核对接口地址和模型名。').kind, 'model');
  assert.equal(f.api.errorVoice('本轮上下文超过当前模型或渠道支持的范围').kind, 'context');
  assert.equal(f.api.errorVoice('502 Bad Gateway').kind, 'other');
  f.api.setDraft('你好'); await f.api.send(); await f.settle(); const id = f.api.snapshot().sessionId;
  const view = JSON.parse(JSON.stringify(f.saved.get(id)));
  Object.assign(view.messages.at(-1), { status: 'error', content: '', note: '中转站额度不足或请求过于频繁，请检查余额和限额后重试。' }); view.busy = false; view.runId = null;
  f.update(id, view, { terminal: true }); await f.settle();
  const note = f.element('#messages').children.at(-1).querySelector('.response-error');
  assert.equal(note.tagName, 'div'); assert.equal(note.dataset.kind, 'quota');
  assert.equal(note.querySelector('.error-voice').textContent, '中转站说我们问得太勤了，或者额度不够了……歇一会儿再试试好吗？');
  const details = note.querySelector('.error-details');
  assert.equal(details.tagName, 'details'); assert.equal(details.querySelector('summary').textContent, '详细信息');
  assert.equal(details.querySelector('.error-detail').textContent, '中转站额度不足或请求过于频繁，请检查余额和限额后重试。');
  assert.equal(note.querySelector('.retry-message').textContent, '重试这条消息');
  assert.equal(f.api.snapshot().messages.at(-1).note, '中转站额度不足或请求过于频繁，请检查余额和限额后重试。', 'the stored note is as it was');
  // 换了人设，那句话也换成她现在的口吻。
  await f.api.setPersona('demon'); await f.settle();
  assert.equal(note.querySelector('.error-voice').textContent, '问太快了…歇一会儿。（拉拉你的袖子）');
  assert.equal(f.element('#quick-replies').hidden, true, 'no quick replies under a failed reply');
  assert.equal(f.warnings.length, 0); f.close();
});

test('The usage page shows the estimated cost by purpose for today, the last 7 days and this month, this month by model, says why there is no balance, and reloads on demand', async () => {
  const f = fixture(); await f.settle();
  f.usageStore.view = usageView();
  const texts = node => node.children.map(child => child.textContent);
  f.api.openSettings('usage'); await f.settle();
  assert.deepEqual(f.usageStore.reads, ['/api/usage'], 'opening the page reads it once');
  assert.equal(f.element('#usage-page').hidden, false); assert.equal(f.element('#settings-page-general').hidden, true); assert.equal(f.element('#memory-page').hidden, true);
  assert.equal(f.element('#settings-tab-usage').getAttribute('aria-selected'), 'true'); assert.equal(f.element('#settings-tab-memory').getAttribute('aria-selected'), 'false');
  assert.equal(f.api.snapshot().memory.page, 'usage'); assert.equal(f.api.snapshot().usage.loaded, true);
  // 余额：硅基流动查余额的接口停用了，说清楚并给控制台的链接（新窗口打开、不带来源）。
  const detail = f.element('#usage-balance-detail');
  assert.equal(detail.textContent, '硅基流动从 2026-08-14 起停用了查余额的接口，新的还没出来，这里暂时显示不了余额。余额请到硅基流动控制台里看。');
  const link = detail.children.find(child => child.tagName === 'a');
  assert.deepEqual([link.href, link.target, link.rel, link.textContent], ['https://cloud.siliconflow.cn/', '_blank', 'noopener noreferrer', '硅基流动控制台']);
  // 按用途：没有用量的用途（压缩摘要、日记以外的后台小事）不列；她的后台小事下面缩进列出有用量的几项；最后一行合计。
  const rows = f.element('#usage-cost-rows').children;
  assert.deepEqual(rows.map(row => texts(row)), [
    ['聊天（主模型）', '0.05', '0.12', '0.31'], ['聊天（快模型）', '—', '<0.01', '<0.01'], ['她的后台小事', '<0.01', '<0.01', '<0.01'],
    ['开场问候', '<0.01', '<0.01', '<0.01'], ['日记', '—', '<0.01', '<0.01'], ['画画', '0.10 · 1 张', '0.10 · 1 张', '0.10 · 1 张'], ['其他', '—', '—', '320 token'],
  ]);
  assert.deepEqual(rows.map(row => row.className), ['', '', '', 'usage-part', 'usage-part', '', '']);
  assert.deepEqual(texts(f.element('#usage-cost-total').children[0]), ['合计', '0.15', '0.23', '0.42']);
  assert.equal(f.element('#usage-costs').hidden, false); assert.equal(f.element('#usage-empty').hidden, true);
  // 本月按模型：模型名只写最后一段；画画写张数；没有标价的写明。
  assert.deepEqual(f.element('#usage-model-rows').children.map(row => texts(row)), [['Kimi-K2.6', '9', '入 1.2 万 · 出 800', '0.31'], ['Z-Image-Turbo', '1', '画了 1 张', '0.10'], ['gpt-6-astra', '2', '入 300 · 出 20', '没有标价']]);
  assert.equal(f.element('#usage-model-rows').children[0].children[0].title, 'Pro/moonshotai/Kimi-K2.6');
  assert.deepEqual(texts(f.element('#usage-notes')), ['按官网标价估算（硅基流动 2026-10-08 的价格），以硅基流动账单为准。', '有缓存命中的 token 也按输入价算，这部分是按上限估的。', '本月另有 2 次请求没拿到用量（比如中途停止的），只记了次数，没算进花费。', 'gpt-6-astra 没有标价，只记 token 数。']);
  // 刷新：重新读一次用量。
  f.element('#usage-refresh').dispatchEvent({ type: 'click' }); assert.equal(f.element('#usage-refresh').textContent, '正在刷新…'); assert.equal(f.element('#usage-refresh').disabled, true); await f.settle();
  assert.deepEqual(f.usageStore.reads, ['/api/usage', '/api/usage']);
  assert.equal(f.element('#usage-refresh').textContent, '刷新'); assert.equal(f.element('#usage-refresh').disabled, false);
  // 中转站一直查不了余额；没读成时说明原因，上一次的数字留着。
  f.usageStore.view = usageView({ balance: { supported: false, provider: 'zeoapi' } }); await f.api.loadUsage();
  assert.equal(f.element('#usage-balance-detail').textContent, '这个服务商查不了余额。');
  f.usageStore.failures.push({ status: 500, error: '应用历史暂时无法读写，请检查磁盘空间或重启服务。' });
  await assert.rejects(f.api.loadUsage(), /暂时无法读写/);
  assert.match(f.element('#usage-status').textContent, /暂时无法读写/); assert.equal(f.element('#usage-status').dataset.state, 'error'); assert.equal(f.element('#usage-model-rows').children.length, 3, 'the last numbers stay');
  // 还没有用量时：一句说明，表格收起来。
  f.usageStore.view = usageView({ empty: true }); await f.api.loadUsage();
  assert.equal(f.element('#usage-costs').hidden, true); assert.equal(f.element('#usage-empty').hidden, false); assert.equal(f.element('#usage-models').hidden, true); assert.equal(f.element('#usage-models-empty').hidden, false);
  assert.equal(f.element('#usage-status').textContent, '');
  // 五页之间：方向键到头接着另一头，Home、End 到第一页（她）和最后一页（账号）。
  const key = (tab, name) => f.element(tab).dispatchEvent({ type: 'keydown', key: name, preventDefault() {} });
  key('#settings-tab-usage', 'ArrowRight'); await f.settle(); assert.equal(f.api.snapshot().memory.page, 'account'); assert.equal(f.element('#account-page').hidden, false); assert.equal(f.element('#usage-page').hidden, true);
  key('#settings-tab-account', 'ArrowRight'); await f.settle(); assert.equal(f.api.snapshot().memory.page, 'her');
  key('#settings-tab-her', 'ArrowLeft'); await f.settle(); assert.equal(f.api.snapshot().memory.page, 'account');
  key('#settings-tab-account', 'Home'); await f.settle(); assert.equal(f.api.snapshot().memory.page, 'her'); assert.equal(f.element('#settings-page-her').hidden, false);
  key('#settings-tab-her', 'End'); await f.settle(); assert.equal(f.api.snapshot().memory.page, 'account');
  key('#settings-tab-account', 'ArrowLeft'); await f.settle(); assert.equal(f.api.snapshot().memory.page, 'usage'); assert.equal(f.element('#usage-page').hidden, false);
  f.element('#settings-tab-memory').dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(f.element('#usage-page').hidden, true); assert.equal(f.element('#memory-page').hidden, false);
  assert.equal(f.warnings.length, 0); f.close();
});

// ---- 聊天界面少一点工具感：消息下面的操作、技术信息收起来、欢迎页的建议 ----
test('Message actions: “复制” on both sides; the last reply keeps its row; a tap on a message’s words opens its row on a touch screen, one at a time, and a tap elsewhere closes it', async () => {
  const id = 'c_actions_fixture_0001', view = savedView(id, [{ input: '第一问', output: '第一答' }, { input: '第二问', output: '第二答' }]);
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const node = name => messageNode(f, name), words = name => f.window.dispatchEvent({ type: 'nezuko:message-words', detail: { message: node(name) } });
  for (const name of ['user_0', 'assistant_0']) assert.equal(find(node(name), 'message-copy').querySelector('span').textContent, '复制', name);
  assert.equal(find(node('assistant_0'), 'message-copy').getAttribute('aria-label'), '复制这条回复');
  assert.deepEqual(shot(f).messageActions, { touch: true, open: null, latest: 'assistant_1' });
  assert.equal(node('assistant_1').classList.contains('latest-reply'), true); assert.equal(node('assistant_0').classList.contains('latest-reply'), false);
  // 点第一问的字：展开它；点第一答的字：换成它，第一问收起；再点一下第一答：收起。
  words('user_0'); assert.equal(shot(f).messageActions.open, 'user_0'); assert.equal(node('user_0').classList.contains('actions-open'), true);
  words('assistant_0'); assert.equal(shot(f).messageActions.open, 'assistant_0'); assert.equal(node('user_0').classList.contains('actions-open'), false);
  words('assistant_0'); assert.equal(shot(f).messageActions.open, null); assert.equal(node('assistant_0').classList.contains('actions-open'), false);
  // 点在别处：收起。
  assert.equal(f.api.toggleMessageActions('user_0'), 'user_0');
  f.document.dispatchEvent({ type: 'click', target: node('assistant_1') }); assert.equal(shot(f).messageActions.open, null);
  assert.equal(f.api.toggleMessageActions('nope'), null, 'an unknown message opens nothing');
  // 新的一轮回复来了：一直显示的那一行跟着换到最后一条回复。
  const next = JSON.parse(JSON.stringify(f.saved.get(id))); next.messages.push({ id: 'user_2', role: 'user', content: '第三问', status: 'done', runId: 'run_2', turnId: 'run_2' }, { id: 'assistant_2', role: 'assistant', content: '第三答', status: 'done', note: '', runId: 'run_2', turnId: 'run_2' });
  f.update(id, next); await f.api.openConversation(id, true); await f.settle();
  assert.equal(shot(f).messageActions.latest, 'assistant_2'); assert.equal(node('assistant_1').classList.contains('latest-reply'), false);
  f.api.toggleMessageActions('user_2'); f.api.newConversation(); await f.settle();
  assert.deepEqual(shot(f).messageActions, { touch: true, open: null, latest: null });
  assert.equal(f.warnings.length, 0); f.close();
});

test('Technical details fold away: a faint dot while ready, words when something is wrong; the context from 70%; the 用量 switch shows them all the time', async () => {
  const id = 'c_details_fixture_0001', view = savedView(id, [{ input: '第一问', output: '第一答' }]);
  view.context = { tokens: 30000, window: 131072, percent: 23, threshold: 114688, compactions: 0, compaction: true };
  const f = fixture({ saved: new Map([[id, view]]) }); await f.settle(); await f.api.openConversation(id); await f.settle();
  const status = f.element('#api-status'), usage = f.element('#context-usage');
  const reopen = async percent => { const next = JSON.parse(JSON.stringify(f.saved.get(id))); next.context = { ...next.context, tokens: Math.round(percent * 1310.72), percent }; f.update(id, next); await f.api.openConversation(id, true); await f.settle(); };
  assert.equal(shot(f).statusState, 'ready'); assert.equal(status.classList.contains('quiet'), true);
  assert.match(status.getAttribute('aria-label'), /配置就绪（点开设置“模型和服务”）$/); assert.match(status.title, /配置就绪/);
  assert.equal(usage.hidden, true, '23% is not shown'); assert.equal(usage.textContent, '上下文 23%', 'the number is still kept');
  await reopen(76); assert.equal(usage.hidden, false, 'from 70% it shows'); assert.equal(usage.textContent, '上下文 76%');
  await reopen(23);
  // 用量页的开关：只保存这一项，马上生效。
  await f.api.setChatDetailsEnabled(true); await f.settle();
  assert.deepEqual(f.settingsPosts.at(-1), { CHAT_DETAILS: 'on' }); assert.equal(f.document.body.classList.contains('chat-details'), true);
  assert.equal(status.classList.contains('quiet'), false); assert.equal(status.getAttribute('aria-label'), null); assert.equal(usage.hidden, false);
  assert.deepEqual(plain(shot(f).chatDetails), { enabled: true, saving: false, notice: '已打开：每条回复下面一直写着是哪个模型答的，输入框下面写着上下文用了多少和连接状态。', state: 'ready', statusQuiet: false, contextShown: true });
  await f.api.setChatDetailsEnabled(false); await f.settle();
  assert.deepEqual(f.settingsPosts.at(-1), { CHAT_DETAILS: 'off' }); assert.equal(f.document.body.classList.contains('chat-details'), false); assert.equal(status.classList.contains('quiet'), true); assert.equal(usage.hidden, true);
  // 出错时照旧写字。
  f.failures.push(new TypeError('Failed to fetch')); f.api.setDraft('再问一句'); await f.api.send(); await f.settle();
  assert.equal(shot(f).statusState, 'error'); assert.equal(status.classList.contains('quiet'), false);
  // 从别处跳到这个开关：落在“用量”页。
  f.api.openSettings('chat-details'); await f.settle(); assert.equal(shot(f).memory.page, 'usage');
  f.close();
});

test('Welcome suggestions follow the time, the weather, the day and what is going on, in her persona’s words; the same state gives the same ones, and the last one chosen is not first', async () => {
  const f = fixture(); await f.settle();
  const pick = state => plain(f.api.welcomeSuggestionsFor(state)), ids = state => pick(state).map(item => item.id);
  const at = (hour, minute = 0, day = 12) => new Date(2026, 9, day, hour, minute).getTime();
  // 同样的状态出同样的几个；第二天同一个时段两种说法换个先后。
  assert.deepEqual(pick({ at: at(8) }), pick({ at: at(8, 40) }));
  assert.deepEqual(new Set(ids({ at: at(8) })), new Set(['morning', 'plan', 'focus']));
  assert.notEqual(ids({ at: at(8) })[0], ids({ at: at(8, 0, 13) })[0], 'the next day starts with the other one');
  assert.deepEqual(pick({ at: at(8) }).find(item => item.id === 'plan'), { id: 'plan', label: '今天做什么呢', text: '今天要做什么来着？', kind: 'send' });
  assert.deepEqual(ids({ at: at(12, 30) }).slice(0, 1), ['lunch']);
  assert.deepEqual(new Set(ids({ at: at(19) })), new Set(['tired', 'chat', 'focus']));
  assert.deepEqual(new Set(ids({ at: at(23, 30) })), new Set(['story', 'sleepless', 'chat']), 'late at night: no focus');
  assert.equal(pick({ at: at(23, 30) }).find(item => item.id === 'story').text, '给我讲个睡前故事吧');
  // 能画画时多一个只填进输入框的。
  assert.deepEqual(pick({ at: at(15), drawing: true }).find(item => item.id === 'draw'), { id: 'draw', label: '给我画一张', text: '给我画一张', kind: 'fill' });
  assert.equal(ids({ at: at(15), drawing: true, focusing: true }).includes('focus'), false, 'not while focusing');
  // 鬼时期换说法。
  assert.deepEqual(new Set(pick({ at: at(8), persona: 'demon' }).map(item => item.label)), new Set(['早上好呀', '今天去哪玩', '专注 25 分钟']));
  assert.equal(pick({ at: at(23, 30), persona: 'demon' }).find(item => item.id === 'story').text, '给我写个睡前故事吧');
  // 现在的事排在前面，这时最多四个：天气、特别的日子、晚安、今天的提醒。
  for (const [weather, id, label] of [[{ scene: 'rain' }, 'rain', '在下雨呢'], [{ scene: 'storm' }, 'rain', '在下雨呢'], [{ scene: 'snow' }, 'snow', '下雪了'], [{ scene: 'clear', temperature: 34 }, 'hot', '好热'], [{ scene: 'cloudy', temperature: 6, min: -1 }, 'cold', '好冷']]) {
    const list = pick({ at: at(15), weather }); assert.equal(list[0].id, id, JSON.stringify(weather)); assert.equal(list[0].label, label); assert.equal(list.length, 4);
  }
  assert.equal(ids({ at: at(15), weather: { scene: 'clear', temperature: 24, max: 27, min: 18 } }).length, 3, 'an ordinary day: three');
  for (const [day, label, text] of [[{ kind: 'festival', id: 'midautumn', label: '中秋节', short: '中秋节' }, '中秋节快乐', '今天是中秋节呢'], [{ kind: 'birthday', id: 'birthday', label: '你的生日', short: '你的生日' }, '我生日啦', '今天是我的生日！'], [{ kind: 'her-birthday', id: 'her-birthday', label: '我的生日', short: '我的生日' }, '生日快乐', '祢豆子，生日快乐！'], [{ kind: 'anniversary', id: 'days100', label: '我们认识满 100 天的日子', short: '认识满 100 天' }, '纪念日', '今天我们认识满 100 天啦']]) {
    assert.deepEqual(pick({ at: at(10), special: [day] })[0], { id: 'special', label, text, kind: 'send' }, day.kind);
  }
  const night = pick({ at: at(22), goodnight: true });
  assert.deepEqual(night[0], { id: 'goodnight', label: '晚安', text: '', kind: 'goodnight' }); assert.equal(night.some(item => item.id === 'focus'), false);
  assert.equal(ids({ at: at(9), reminders: { today: 2, todos: 0 } }).includes('reminders'), true);
  assert.equal(ids({ at: at(9), reminders: { today: 0, todos: 3 } }).includes('todos'), true);
  // 刚点过的那个下次不排第一。
  const first = ids({ at: at(8) })[0];
  assert.equal(ids({ at: at(8), last: first }).at(-1), first); assert.notEqual(ids({ at: at(8), last: first })[0], first);
  f.close();
});

test('Welcome suggestions on the page: drawn from what the page knows; a send goes out, a fill only fills, focus starts at once; the last choice is remembered', async () => {
  const f = weatherPage({ motion: true, clock: { now: new Date(2026, 9, 12, 12, 30).getTime() }, status: { drawing: true } });
  f.weatherStore.view = { ...JSON.parse(JSON.stringify(RAINY)), weather: { ...JSON.parse(JSON.stringify(RAINY.weather)), scene: 'rain' } };
  await f.settle(); await f.api.loadWeather(); await f.settle();
  const shown = () => f.element('#quick-prompts').children.map(button => [button.dataset.suggestion, button.dataset.kind, button.children.at(-1).textContent]);
  assert.equal(shown()[0][0], 'rain'); assert.deepEqual(shown().map(([id]) => id), shot(f).suggestions.map(item => item.id));
  assert(shown().some(([id, kind, label]) => id === 'draw' && kind === 'fill' && label === '给我画一张'), JSON.stringify(shown()));
  // 只填进输入框，不发；记下刚点过的。
  const runs = f.chats(); assert.equal(await f.api.chooseSuggestion('draw'), true); await f.settle();
  assert.equal(shot(f).draft, '给我画一张'); assert.equal(f.chats(), runs, 'nothing is sent'); assert.equal(f.storage.get('nezuko-suggestion-last'), 'draw');
  // 专注：直接开始 25 分钟；专注中就没有这一个了。
  f.api.setDraft(''); await f.api.chooseSuggestion('focus'); await f.settle();
  assert.equal(shot(f).focus.phase, 'running'); assert.equal(shot(f).focus.minutes, 25); assert.equal(shot(f).suggestions.some(item => item.id === 'focus'), false);
  // 发出去的：和自己打字发一样。
  await f.api.chooseSuggestion('rain'); await f.settle();
  assert.equal(f.chats(), runs + 1); assert.equal(JSON.parse(f.calls.filter(call => call.path === '/api/runs').at(-1).options.body).message, '外面在下雨');
  f.close();
});

// ---- 特别的日子她送你的画 ----
const GIFT_ID = 'c'.repeat(64) + '.png';
test('A greeting with her gift shows the picture under her words, opens it large with 下载, and no card is left on the welcome page', async () => {
  const f = fixture({ status: { greeting: true, drawing: true, drawingSupported: true } }), reply = greetingReply(1, '生日快乐！我给你画了一张画。');
  reply.body.greeting.gift = { id: GIFT_ID, caption: '送你的生日礼物', kind: 'birthday', date: '2026-10-14' }; f.greetingStore.responses.push(reply);
  f.giftStore.view = { enabled: true, supported: true, gift: { date: '2026-10-14', kind: 'birthday', label: '你的生日', caption: '送你的生日礼物', id: GIFT_ID, shape: 'square', at: 5, greeted: true, seen: false, conversationId: null, messageId: null } };
  await f.settle();
  const node = f.element('#messages').children[0];
  assert.equal(shot(f).greeting.status, 'ready'); assert.equal(node.classList.contains('greeting'), true);
  const link = find(node, 'drawing-link'); assert.ok(link, 'the picture is in the greeting'); assert.equal(link.dataset.id, GIFT_ID);
  assert.equal(f.api.openDrawingPreview(node.dataset.messageId, 0), true);
  assert.equal(shot(f).imagePreview.source, 'drawing'); assert.equal(shot(f).imagePreview.id, GIFT_ID);
  const download = f.element('#image-preview-download'); assert.equal(download.hidden, false); assert.match(download.download, /^祢豆子的画-\d{4}-\d{2}-\d{2}\.png$/); assert.equal(download.href, '/api/uploads/' + GIFT_ID);
  f.api.closeImagePreview(); await f.settle();
  assert.equal(shot(f).gift.card, false, 'the greeting gave it: no card');
  f.close();
});

test('Without the greeting a little card on the welcome page shows her picture; opening it shows it large and marks it seen, and the card goes', async () => {
  const f = fixture({ status: { drawing: true, drawingSupported: true } });
  f.giftStore.view = { enabled: true, supported: true, gift: { date: '2026-10-14', kind: 'anniversary', label: '认识满 100 天', caption: '认识满 100 天的礼物', id: GIFT_ID, shape: 'square', at: 5, greeted: false, seen: false, conversationId: null, messageId: null } };
  await f.settle(); await f.api.loadGift(); await f.settle();
  const card = f.element('#gift-card');
  assert.equal(card.hidden, false); assert.equal(f.element('#gift-card-caption').textContent, '认识满 100 天的礼物'); assert.equal(f.element('#gift-card-image').src, '/api/uploads/' + GIFT_ID);
  assert.match(card.getAttribute('aria-label'), /她给你画了一张画：认识满 100 天的礼物/);
  assert.equal(await f.api.openGift(), true); await f.settle();
  assert.equal(shot(f).imagePreview.source, 'gift'); assert.match(shot(f).imagePreview.name, /^认识满 100 天的礼物 · 10月14日/);
  assert.equal(f.element('#image-preview-download').hidden, false);
  assert.deepEqual(f.giftStore.seen, ['2026-10-14']); assert.equal(card.hidden, true, 'seen: the card goes');
  f.api.closeImagePreview(); await f.api.loadGift(); await f.settle(); assert.equal(card.hidden, true, 'and stays gone');
  f.close();
});

test('Her gift in the album says what it was for and has no 去看看 before it is in a conversation; in our moments it has a small picture that opens large', async () => {
  const f = fixture(); await f.settle();
  f.drawingStore.items = [
    { id: GIFT_ID, date: '2026-10-14', at: 9, conversationId: null, messageId: 'gift_20261014', title: '', prompt: '月光下的木桌上，放着一个插着蜡烛的小蛋糕', shape: 'square', gift: { kind: 'birthday', caption: '送你的生日礼物' } },
    { id: 'd'.repeat(64) + '.png', date: '2026-10-13', at: 8, conversationId, messageId: 'assistant_0', title: '画一只猫', prompt: '一只橘猫', shape: 'square' },
  ];
  await f.api.openNotebook('drawings'); await f.settle();
  const cards = f.element('#drawings-list').children.flatMap(day => day.children[1]?.children || []);
  assert.equal(cards.length, 2);
  assert.equal(find(cards[0], 'drawing-gift')?.textContent, '送你的生日礼物'); assert.equal(find(cards[0], 'drawing-open'), null, 'no conversation yet: no 去看看'); assert.ok(find(cards[0], 'drawing-download'));
  assert.equal(find(cards[1], 'drawing-gift'), null); assert.ok(find(cards[1], 'drawing-open'));
  f.api.closeNotebook();
  f.momentStore.view = { items: [{ id: 'mo0000000a', kind: 'gift', label: '她送你的画', date: '2026-10-14', title: '画了一张画送你', detail: '送你的生日礼物：月光下插着蜡烛的小蛋糕', image: GIFT_ID, hidden: false }], hidden: [] };
  await f.api.openNotebook('moments'); await f.settle();
  const row = f.element('#moments-list').children[0], thumb = find(row, 'moment-image');
  assert.ok(thumb, 'a small picture'); assert.equal(thumb.dataset.id, GIFT_ID);
  thumb.dispatchEvent({ type: 'click' }); await f.settle();
  assert.equal(shot(f).imagePreview.source, 'moment'); assert.equal(shot(f).imagePreview.id, GIFT_ID); assert.equal(f.element('#image-preview-download').hidden, false);
  f.close();
});

test('The 特别的日子送你一张画 switch saves GIFTS alone; it is greyed with the reason where nothing can draw or drawing is off', async () => {
  const f = fixture({ status: { gifts: true, drawing: false, drawingSupported: false, provider: 'zeoapi', providerName: '中转站' } }); await f.settle();
  const toggle = f.element('#setting-GIFTS');
  assert.equal(toggle.checked, true); assert.equal(toggle.disabled, true); assert.match(shot(f).giftSetting.unavailable, /^现在接的中转站不能画；换成硅基流动以后可以送。$/);
  assert.equal(f.element('#gift-unavailable-jump').textContent, '去换服务商');
  const off = fixture({ status: { gifts: true, images: false, drawingSupported: true } }); await off.settle();
  assert.equal(off.element('#setting-GIFTS').disabled, true); assert.equal(shot(off).giftSetting.unavailable, '“画画”关着，打开以后才能送。'); assert.equal(off.element('#gift-unavailable-jump').textContent, '去打开');
  off.element('#gift-unavailable-jump').dispatchEvent({ type: 'click', currentTarget: off.element('#gift-unavailable-jump') }); await off.settle();
  assert.equal(shot(off).settings.revealed, '#setting-IMAGES'); off.close();
  const on = fixture({ status: { gifts: true, drawingSupported: true } }); await on.settle();
  assert.equal(on.element('#setting-GIFTS').disabled, false);
  await on.api.setGiftsEnabled(false); await on.settle();
  assert.deepEqual(on.settingsPosts.at(-1), { GIFTS: 'off' }); assert.equal(shot(on).giftSetting.enabled, false); assert.match(shot(on).giftSetting.notice, /已关闭/);
  on.api.openSettings('gifts'); await on.settle(); assert.equal(shot(on).memory.page, 'her'); assert.equal(shot(on).settings.revealed, '#setting-GIFTS');
  on.close(); f.close();
});

test('Her face stays clear while chatting: the chat beside her where there is room, below her chin where there is not, as before when neither fits and on the welcome page', async () => {
  const f = fixture(); await f.settle();
  const body = f.document.body, vars = {}; body.style = { setProperty: (name, value) => { vars[name] = value; } };
  const main = f.element('main'), stage = f.element('.character-stage'), box = f.element('#character-float'), workspace = f.element('.workspace');
  const rect = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });
  const place = () => ['chat-beside', 'chat-below'].filter(name => body.classList.contains(name)).join(' ') || '-';
  // 量好的样子（单位 px）：窗口、主区域、舞台、她的框（宽、高、在舞台里的上边）、工作区的上边。
  const layout = ({ width, height, main: [left, room], stage: stageLeft, box: [boxWidth, boxHeight, boxTop], top }) => {
    Object.assign(f.window, { innerWidth: width, innerHeight: height });
    main.getBoundingClientRect = rect(left, 72, room, height - 72); stage.getBoundingClientRect = rect(stageLeft, 0, width - stageLeft, height);
    Object.assign(box, { offsetWidth: boxWidth, offsetHeight: boxHeight, offsetTop: boxTop }); workspace.getBoundingClientRect = rect(left, top, 600, height - top);
    f.window.dispatchEvent({ type: 'resize' });
  };
  // 1280×800、侧栏开着：欢迎页不动。顶栏 72 高。
  f.document.querySelector('.topbar').getBoundingClientRect = () => ({ left: 0, top: 0, right: 1280, bottom: 72, width: 1280, height: 72 });
  layout({ width: 1280, height: 800, main: [296, 936], stage: -84, box: [667, 1000, -32], top: 72 });
  assert.equal(place(), '-', 'the welcome page stays as it is');
  // 进了对话：她的头往左占 0.215×667 = 143.4、往右占 0.252×667 = 168.1；聊天栏 1280 − 168.1 − 143.4 − 64 − 296 = 608 宽靠左；她的头在聊天栏右边
  // 隔 32px 到窗口右边之间的正中（中线 1095.7 → 1096），舞台从 −84 开始。
  body.classList.add('in-conversation'); f.window.dispatchEvent({ type: 'resize' });
  assert.equal(place(), 'chat-beside'); assert.deepEqual([vars['--chat-col'], vars['--she-x'], vars['--she-left']], ['608px', '1096px', '1180px']);
  // 她的头顶的中间（−32 + 1000×93/1536 = 28.5）挪到顶栏下面 24px：往下 67px。
  assert.equal(vars['--she-drop'], '67px');
  // 1920×1080：聊天栏最宽 760，她更靠右。
  layout({ width: 1920, height: 1080, main: [313, 1542], stage: -84, box: [900, 1350, -43], top: 72 });
  assert.equal(place(), 'chat-beside'); assert.deepEqual([vars['--chat-col'], vars['--she-x'], vars['--she-left'], vars['--she-drop']], ['760px', '1496px', '1580px', '57px']);
  // 1000×768、侧栏开着：聊天栏只剩 402 < 420，放不下；窗口够高，消息区从她下巴下面开始。她先往下挪到头顶的中间在顶栏下面 10px
  // （−23 + 937×93/1536 = 33.7 → 往下 48），下巴 −23 + 937×510/1536 + 48 = 336，下面 8px，减去工作区的上边 72。
  layout({ width: 1000, height: 768, main: [242, 734], stage: -70, box: [625, 937, -23], top: 72 });
  assert.equal(place(), 'chat-below'); assert.deepEqual([vars['--she-drop'], vars['--chat-top']], ['48px', '272px']);
  // 同样宽、侧栏收起：放得下了。
  layout({ width: 1000, height: 768, main: [102, 874], stage: -70, box: [625, 937, -23], top: 72 });
  assert.equal(place(), 'chat-beside'); assert.equal(vars['--chat-col'], '542px');
  // 手机 390×844：下巴以下（她在手机上变小以后量：794 高，上边 0；头顶的中间 48 挪到 82，往下 34）。
  layout({ width: 390, height: 844, main: [16, 358], stage: 0, box: [529, 794, 0], top: 64 });
  assert.equal(place(), 'chat-below'); assert.deepEqual([vars['--she-drop'], vars['--chat-top']], ['34px', '242px']);
  // 又窄又矮（手机横着、900×540 的小窗口）：都放不下，照旧。
  layout({ width: 900, height: 540, main: [30, 840], stage: -70, box: [439, 659, -16], top: 72 });
  assert.equal(place(), '-');
  // 回到欢迎页：照旧。
  layout({ width: 1280, height: 800, main: [296, 936], stage: -84, box: [667, 1000, -32], top: 72 });
  assert.equal(place(), 'chat-beside'); body.classList.remove('in-conversation'); f.window.dispatchEvent({ type: 'resize' }); assert.equal(place(), '-');
  // 你动过页面以后她挪地方才有动画；打开页面时没有。
  assert.equal(body.classList.contains('chat-glide'), false);
  f.window.dispatchEvent({ type: 'pointerdown' }); assert.equal(body.classList.contains('chat-glide'), true);
  assert.equal(f.warnings.length, 0); f.close();
});
