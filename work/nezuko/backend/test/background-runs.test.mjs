import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';

const testRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp');
await mkdir(testRoot, { recursive: true });
async function eventually(read, predicate, description, timeout = 6000) {
  const end = Date.now() + timeout; let latest;
  do { latest = await read(); if (predicate(latest)) return latest; await delay(20); } while (Date.now() < end);
  assert.fail(`${description}; last value: ${JSON.stringify(latest)}`);
}
async function fixture(t, { limit = 3, timeout = 20 } = {}) {
  const dir = await mkdtemp(path.join(testRoot, 'background-runs-'));
  const configPath = path.join(dir, 'config.env'), indexPath = path.join(dir, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>isolated background test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  const f = { dir, configPath, indexPath, mock, app: null, subscriptions: new Set() };
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=${timeout}\nMAX_CONCURRENT_RUNS=${limit}\n`);
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`;
    const session = await signIn(f.app);
    f.headers = session.headers;
  };
  f.stop = async () => {
    for (const subscription of [...f.subscriptions]) await subscription.close();
    if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); }
    if (f.app) await f.app.historyClosed;
  };
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); assert.equal(response.status, 200, route); return response.json(); };
  f.post = (route, body, options = {}) => fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body), ...options });
  f.run = async (message, { sessionId = randomUUID(), requestId = randomUUID() } = {}) => {
    const response = await f.post('/api/runs', { sessionId, requestId, message, backendId: 'pi' });
    const body = await response.json(); assert.equal(response.status, 202, JSON.stringify(body));
    assert.equal(body.runId, requestId); assert.equal(typeof body.sessionId, 'string');
    return { ...body, input: { sessionId, requestId, message, backendId: 'pi' } };
  };
  f.view = sessionId => f.get(`/api/sessions/${sessionId}`);
  f.partial = run => eventually(() => f.view(run.sessionId), view => view.busy && view.messages.some(message => message.role === 'assistant' && message.runId === run.runId && message.content), 'a live partial reply must be readable');
  f.complete = run => eventually(() => f.view(run.sessionId), view => !view.busy && view.messages.at(-1)?.status === 'done', 'background run must complete and persist');
  f.cancel = async run => { const response = await f.post('/api/cancel', { sessionId: run.sessionId, runId: run.runId }); assert.equal(response.status, 200); return response.json(); };
  f.events = async sessionId => {
    const controller = new AbortController();
    const response = await fetch(`${f.url}/api/sessions/${sessionId}/events`, { headers: f.headers, signal: controller.signal });
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader(), decoder = new TextDecoder(), events = []; let buffer = '', error = null;
    const pumping = (async () => {
      try {
        while (true) {
          const chunk = await reader.read(); if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true }); buffer = buffer.replace(/\r\n/g, '\n');
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const lines = frame.split('\n'), data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (data) events.push({ type: lines.find(line => line.startsWith('event:'))?.slice(6).trim() || 'message', data: JSON.parse(data) });
          }
        }
      } catch (caught) { if (caught.name !== 'AbortError') error = caught; }
    })();
    const subscription = { events,
      async wait(type, predicate = () => true) { return eventually(() => { if (error) throw error; return events.find(event => event.type === type && predicate(event.data)); }, Boolean, `expected ${type} SSE event`); },
      async close() { controller.abort(); await reader.cancel().catch(() => {}); await pumping; f.subscriptions.delete(subscription); }
    };
    f.subscriptions.add(subscription); return subscription;
  };
  t.after(async () => {
    await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve));
    assert(path.resolve(dir).startsWith(path.resolve(testRoot) + path.sep)); await rm(dir, { recursive: true, force: true });
  });
  await f.start(); return f;
}

test('independent conversations run concurrently and each conversation keeps one writer', async t => {
  const f = await fixture(t), a = await f.run('SLOW conversation A'), b = await f.run('SLOW conversation B');
  const [viewA, viewB] = await Promise.all([f.partial(a), f.partial(b)]);
  assert.equal(f.mock.requests.length, 2); assert.equal(viewA.runId, a.runId); assert.equal(viewB.runId, b.runId);
  assert.equal((await f.post('/api/runs', { sessionId: a.sessionId, requestId: randomUUID(), message: 'cannot overlap' })).status, 409);
  await f.cancel(a); assert.equal((await f.view(a.sessionId)).busy, false); assert.equal((await f.view(b.sessionId)).busy, true);
  await f.cancel(b); assert.equal(f.mock.requests.length, 2);
});

test('disconnecting and reconnecting multiple snapshot subscribers never cancels or duplicates a run', async t => {
  const f = await fixture(t), run = await f.run('SLOW shared background'); await f.partial(run);
  const one = await f.events(run.sessionId), two = await f.events(run.sessionId);
  const initial = (await one.wait('snapshot')).data, second = (await two.wait('snapshot')).data;
  assert.equal(initial.runId, run.runId); assert.equal(initial.busy, true); assert.equal(initial.messages.at(-1).content, '你好，');
  assert.equal(second.messages.at(-1).id, initial.messages.at(-1).id); assert(Number.isSafeInteger(initial.revision));
  await one.close(); await two.close(); await delay(120);
  assert.equal(f.mock.requests[0].closed, false, 'observers do not own provider cancellation');
  const reconnected = await f.events(run.sessionId), recovered = (await reconnected.wait('snapshot')).data;
  assert.equal(recovered.messages.length, 2); assert.equal(recovered.messages[1].content, '你好，'); assert.equal(f.mock.requests.length, 1);
  await f.cancel(run); await reconnected.close();
  const saved = await f.view(run.sessionId); assert.equal(saved.busy, false); assert.equal(saved.messages[1].status, 'stopped');
});

test('a run with no subscribers persists, survives restart, and continues with the same context', async t => {
  const f = await fixture(t), run = await f.run('没有订阅也记住月光代号');
  const original = await f.complete(run); assert.equal(original.messages.length, 2);
  await f.stop(); await f.start();
  const reopened = await f.view(run.sessionId); assert.equal(reopened.messages[0].content, '没有订阅也记住月光代号');
  const continued = await f.run('继续上一轮', { sessionId: run.sessionId }); await f.complete(continued);
  assert.equal((await f.view(run.sessionId)).messages.length, 4); assert.equal(f.mock.requests.length, 2);
  assert(JSON.stringify(f.mock.requests.at(-1).payload.input).includes('月光代号'));
});

test('terminal completion events are delivered only after application history is durable', async t => {
  const f = await fixture(t), run = await f.run('完成状态已落盘'); const subscriber = await f.events(run.sessionId);
  await subscriber.wait('snapshot'); await subscriber.wait('done');
  const saved = f.app.application.store.view(run.sessionId);
  assert.equal(saved.busy, false); assert.equal(saved.messages.length, 2); assert.equal(saved.messages[1].status, 'done');
  assert(saved.messages[1].content.includes('流式输出正常')); await subscriber.close();
});

test('the global admission limit rejects new runs but permits an idempotent replay at capacity', async t => {
  const f = await fixture(t, { limit: 2 }), a = await f.run('SLOW limit A'), b = await f.run('SLOW limit B');
  await Promise.all([f.partial(a), f.partial(b)]);
  const retry = await f.post('/api/runs', a.input); assert.equal(retry.status, 202); assert.equal((await retry.json()).runId, a.runId);
  const rejected = await f.post('/api/runs', { sessionId: randomUUID(), requestId: randomUUID(), message: 'over capacity' });
  assert.equal(rejected.status, 429); assert((await rejected.json()).error); assert.equal(f.mock.requests.length, 2);
  assert.equal((await f.view(a.sessionId)).messages.length, 2); assert.equal((await f.view(b.sessionId)).messages.length, 2);
  await f.cancel(a); const admitted = await f.run('capacity released'); await f.complete(admitted); await f.cancel(b);
  assert.equal(f.mock.requests.length, 3);
});

test('run-bound cancellation ignores unknown and late run IDs instead of stopping the next turn', async t => {
  const f = await fixture(t), first = await f.run('SLOW first cancellation'); await f.partial(first);
  assert.equal((await f.post('/api/cancel', { sessionId: first.sessionId })).status, 400);
  assert.equal((await f.view(first.sessionId)).busy, true, 'a request without an expected run cannot cancel a task');
  assert.equal((await f.post('/api/cancel', { sessionId: first.sessionId, runId: randomUUID() })).status, 200);
  assert.equal((await f.view(first.sessionId)).busy, true); assert.equal(f.mock.requests[0].closed, false);
  await f.cancel(first); const next = await f.run('SLOW next cancellation', { sessionId: first.sessionId }); await f.partial(next);
  await f.cancel(first); assert.equal((await f.view(next.sessionId)).runId, next.runId); assert.equal((await f.view(next.sessionId)).busy, true);
  assert.equal(f.mock.requests[1].closed, false); await f.cancel(next);
  const saved = await f.view(next.sessionId); assert.equal(saved.busy, false); assert.equal(saved.messages.length, 4); assert.equal(saved.messages.at(-1).status, 'stopped');
});

test('legacy chat transport disconnect leaves the accepted run executing until explicit cancellation', async t => {
  const f = await fixture(t), sessionId = randomUUID(), runId = randomUUID(), controller = new AbortController();
  const response = await f.post('/api/chat', { sessionId, requestId: runId, message: 'SLOW legacy observer' }, { signal: controller.signal });
  const reader = response.body.getReader(); let text = '';
  while (!text.includes('event: delta')) { const chunk = await reader.read(); assert.equal(chunk.done, false); text += new TextDecoder().decode(chunk.value); }
  controller.abort(); await reader.cancel().catch(() => {}); await delay(120);
  assert.equal(f.mock.requests[0].closed, false); assert.equal((await f.view(sessionId)).busy, true);
  await f.cancel({ sessionId, runId }); assert.equal((await f.view(sessionId)).messages.at(-1).status, 'stopped');
});

test('graceful service shutdown settles background partials and reopening does not replay the model', async t => {
  const f = await fixture(t), run = await f.run('SLOW graceful shutdown'); await f.partial(run);
  await f.stop(); const before = f.mock.requests.length;
  // The provider's peer-socket close event runs on its own HTTP event turn.
  await eventually(() => f.mock.requests[0].closed, Boolean, 'shutdown must close the provider stream', 2000);
  await f.start(); const saved = await f.view(run.sessionId);
  assert.equal(f.mock.requests.length, before); assert.equal(saved.busy, false); assert.equal(saved.messages[1].content, '你好，');
  assert(['stopped', 'interrupted'].includes(saved.messages[1].status));
});

test('background provider errors persist and emit sanitized error state without a false completion', async t => {
  const f = await fixture(t), run = await f.run('FAIL_AUTH background error'), observer = await f.events(run.sessionId);
  await observer.wait('snapshot'); await observer.wait('error');
  const view = await f.view(run.sessionId); assert.equal(view.busy, false); assert.equal(view.messages.at(-1).status, 'error');
  assert(!JSON.stringify({ view, events: observer.events }).includes('mock-local-key')); assert(!observer.events.some(event => event.type === 'done'));
  await observer.close(); const retry = await f.run('恢复正常', { sessionId: run.sessionId }); await f.complete(retry);
});

test('background admission and snapshot streams keep the login, page-token and origin boundary', async t => {
  const f = await fixture(t), id = randomUUID(), body = { sessionId: id, requestId: randomUUID(), message: 'must not execute' };
  assert.equal((await fetch(f.url + '/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 401);
  assert.equal((await fetch(f.url + '/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: f.headers.Cookie }, body: JSON.stringify(body) })).status, 403);
  assert.equal((await f.post('/api/runs', body, { headers: { ...f.headers, Origin: 'https://unrelated.example' } })).status, 403);
  assert.equal((await fetch(`${f.url}/api/sessions/${id}/events`)).status, 401);
  assert.equal((await fetch(`${f.url}/api/sessions/${id}/events`, { headers: { Cookie: f.headers.Cookie } })).status, 403);
  assert.equal(f.mock.requests.length, 0);
});

test('service-owned timeout finishes without any viewer and persists both empty and partial error replies', async t => {
  const f = await fixture(t, { timeout: 1 });
  // TIMEOUT emits protocol setup only; SLOW emits one text chunk before hanging.
  // Poll the store directly so an HTTP view cannot repair or influence either run.
  for (const [prompt, expectedText] of [['TIMEOUT no viewers', ''], ['SLOW timeout with partial', '你好，']]) {
    const run = await f.run(prompt);
    await eventually(() => f.app.application.store.run(run.runId), item => item.status === 'error', 'unobserved timeout must persist an error', 3500);
    const saved = f.app.application.store.view(run.sessionId);
    assert.equal(saved.messages.length, 2); assert.equal(saved.messages[1].status, 'error');
    assert.equal(saved.messages[1].content, expectedText); assert.match(saved.messages[1].note, /超时/);
    await eventually(() => f.app.application.active.has(run.sessionId), value => !value, 'timed-out execution must release its slot');
  }
  assert.equal(f.mock.requests.length, 2); assert.equal(f.app.application.channels.size, 0);
});

test('native completion with a failed app commit emits only error then repairs in the background without a read', async t => {
  const f = await fixture(t), store = f.app.application.store, original = store.reconcile.bind(store);
  let failures = 0;
  store.reconcile = (snapshot, options) => {
    if (snapshot.entries.some(entry => entry.role === 'assistant')) { failures++; throw new Error('Injected app commit gap'); }
    return original(snapshot, options);
  };
  let observer;
  try {
    const run = await f.run('原生完成但应用层提交失败'); observer = await f.events(run.sessionId);
    await observer.wait('error');
    const terminal = observer.events.filter(event => event.type === 'snapshot').at(-1).data;
    assert.equal(terminal.busy, false); assert.equal(terminal.syncPending, true); assert.equal(terminal.runStatus, 'sync_pending');
    assert.equal(f.app.application.active.size, 0); assert(!observer.events.some(event => event.type === 'done')); assert(failures >= 1);
    await observer.close();
    const before = f.mock.requests.length; store.reconcile = original;
    // Do not call service.view(), GET history, or subscribe after restoring the
    // writer: only the queued background reconciliation can fix these DB rows.
    await eventually(() => store.run(run.runId), item => item.status === 'done', 'queued repair must reconcile the native result', 4500);
    const repaired = store.view(run.sessionId);
    assert.equal(repaired.messages.length, 2); assert.equal(repaired.messages[1].status, 'done');
    assert(repaired.messages[1].content.includes('本地协议测试回复')); assert.equal(store.mapping(run.sessionId).needsSync, false);
    assert.equal(f.mock.requests.length, before); assert.equal(before, 1);
  } finally { store.reconcile = original; await observer?.close(); }
});

test('repeated subscription lifecycles and terminal events release brokers, jobs, executions and native slots', async t => {
  const f = await fixture(t), service = f.app.application, adapter = service.registry.get('pi');
  const run = await f.run('SLOW subscription cleanup'); await f.partial(run);
  for (let round = 0; round < 6; round++) {
    const subscribers = await Promise.all([f.events(run.sessionId), f.events(run.sessionId)]);
    await Promise.all(subscribers.map(observer => observer.wait('snapshot')));
    await Promise.all(subscribers.map(observer => observer.close()));
    await eventually(() => service.channels.size, count => count === 0, 'the last departing observer must release its broker');
    assert.equal(service.active.size, 1); assert.equal(service.jobs.size, 1); assert.equal(adapter.slots.size, 1);
  }
  await f.cancel(run);
  const counts = () => ({ channels: service.channels.size, jobs: service.jobs.size, active: service.active.size, slots: adapter.slots.size });
  await eventually(counts, value => Object.values(value).every(count => count === 0), 'cancelled background resources must be released');
  const finished = await f.run('完成后自动释放订阅'), observer = await f.events(finished.sessionId);
  await observer.wait('done');
  await eventually(counts, value => Object.values(value).every(count => count === 0), 'terminal delivery must release all execution and subscription resources');
  await observer.close(); assert.equal(f.mock.requests.length, 2);
});

test('legacy replay of an earlier completed run returns only that run while the next turn is still executing', async t => {
  const f = await fixture(t), first = await f.run('第一轮完整结果'); const firstView = await f.complete(first);
  const second = await f.run('SLOW 第二轮仍在后台', { sessionId: first.sessionId }); await f.partial(second);
  const response = await f.post('/api/chat', first.input, { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200); const text = await response.text();
  const events = text.split('\n\n').filter(frame => frame.includes('data:')).map(frame => ({
    type: frame.match(/event: (.*)/)?.[1], data: JSON.parse(frame.split('\n').find(line => line.startsWith('data:')).slice(5))
  }));
  assert(events.some(event => event.type === 'meta')); const done = events.find(event => event.type === 'done');
  assert(done); assert.equal(done.data.replayed, true); assert.equal(done.data.text, firstView.messages[1].content);
  assert(events.every(event => event.data.runId === first.runId), 'no second-run payload may cross into the first-run replay');
  assert.equal(f.mock.requests.length, 2); const current = await f.view(second.sessionId);
  assert.equal(current.busy, true); assert.equal(current.runId, second.runId); assert.equal(current.messages.length, 4);
  await f.cancel(second);
});
