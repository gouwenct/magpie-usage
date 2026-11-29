import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createClaudeLocal, parseClaudeUsage } from '../lib/sources/claude-local.mjs';
import { usageTail } from '../lib/sources/files.mjs';
import { canAutoRefresh, createRefresh, createScheduler } from '../lib/scheduler.mjs';
import { startServer } from '../lib/server.mjs';
import { retryURL } from '../ui/transport.js';

const epoch = Date.parse('2026-11-28T04:41:00Z');
const tick = () => new Promise(resolve => setImmediate(resolve));
const fixture = fileURLToPath(new URL('fixtures/single-5.json', import.meta.url));

test('调度器在 active、idle、无客户端间切换', async () => {
  let time = epoch, quotas = 0, usage = 0, file = 0;
  const jobs = createScheduler({ quotas: () => quotas++, usage: () => usage++, usageFile: () => file++ }, { now: () => time });
  jobs.tick();
  await tick();
  assert.deepEqual([quotas, usage, file], [1, 0, 0]);
  jobs.setMode('active');
  await tick();
  assert.deepEqual([quotas, usage, file], [1, 1, 1]);
  time += 2000;
  jobs.tick();
  await tick();
  assert.deepEqual([quotas, usage, file], [1, 1, 2]);
  time += 3000;
  jobs.tick();
  await tick();
  assert.deepEqual([quotas, usage, file], [1, 2, 3]);
  jobs.setMode('idle');
  time += 15000;
  jobs.tick();
  await tick();
  assert.deepEqual([quotas, usage, file], [1, 2, 4]);
  jobs.setMode('none');
  time += 600000;
  jobs.tick();
  await tick();
  assert.deepEqual([quotas, usage, file], [2, 2, 4]);
  jobs.close();
});
test('quotaReads=asked 与后台禁自动刷新，三个 Claude 延长冷却', () => {
  const accounts = Array.from({ length: 3 }, () => ({ on: true, vendor: 'anthropic', kind: 'subscription', windows: [{ readAt: new Date(epoch - 660000).toISOString() }] }));
  const input = { mode: 'active', accounts, now: epoch, lastAttempt: epoch - 1800000 };
  assert.ok(canAutoRefresh(input));
  assert.equal(canAutoRefresh({ ...input, quotaReads: 'asked' }), false);
  assert.equal(canAutoRefresh({ ...input, mode: 'idle' }), false);
  assert.equal(canAutoRefresh({ ...input, mode: 'none' }), false);
  assert.equal(canAutoRefresh({ ...input, lastAttempt: epoch - 1799999 }), false);
  assert.equal(canAutoRefresh({ ...input, ready: false }), false);
});
test('手动刷新单飞并执行 30 秒冷却', async () => {
  let time = epoch, finish, calls = 0;
  const refresh = createRefresh(() => new Promise(resolve => { finish = resolve; calls++; }), { now: () => time });
  assert.ok(refresh.request().started);
  assert.equal(refresh.request().reason, '刷新进行中');
  await tick();
  assert.equal(calls, 1);
  finish();
  await tick();
  time += 29000;
  assert.equal(refresh.request().reason, '刷新冷却中');
  assert.ok(refresh.request({ auto: true, quotaReads: 'asked' }).started === false);
  time += 1000;
  assert.ok(refresh.request().started);
  await tick();
  finish();
});
test('失败独立退避、连败五次熔断并半开恢复', async () => {
  let time = epoch, fail = true, attempts = 0, healthy = 0;
  const scheduler = createScheduler({ quotas() { attempts++; if (fail) throw Error('offline'); }, quotaFile() { healthy++; } },
    { now: () => time, random: () => .5 });
  scheduler.setMode('active');
  await tick();
  for (const [i, delay] of [5000, 15000, 45000, 120000, 60000, 60000].entries()) {
    assert.equal(scheduler.health().quotas.failures, i + 1);
    assert.equal(scheduler.health().quotas.circuitOpen, i >= 4);
    assert.equal(Date.parse(scheduler.health().quotas.backoffUntil), time + delay);
    time += delay - 1;
    scheduler.tick();
    await tick();
    assert.equal(attempts, i + 1);
    time++;
    if (i === 5) fail = false;
    scheduler.tick();
    await tick();
  }
  assert.ok(healthy > 1);
  assert.equal(scheduler.health().quotas.ok, true);
  assert.equal(scheduler.health().quotas.circuitOpen, false);
  scheduler.close();
});
test('Claude usage 兼容 limits 百分数、新旧 utilization 与模型范围', () => {
  const a = parseClaudeUsage({
    limits: [{ kind: 'session', percent: 1 }, { kind: 'weekly_scoped', utilization: .61, scope: { model: { display_name: 'Opus' } } }],
    five_hour: { utilization: 95 }, seven_day: { utilization: 25 }, seven_day_opus: { utilization: 85 },
    seven_day_sonnet: { utilization: .4 }, extra_usage: { is_enabled: true, monthly_limit: 1000, used_credits: 400 }
  });
  assert.deepEqual(a.map(w => w.used), [1, 61, 25, 40, undefined]);
  assert.deepEqual(a.filter(w => w.scope).map(w => w.scope.model), ['Opus', 'Sonnet']);
  assert.equal(a.at(-1).remainingAmount, 600);
});
const secret = () => crypto.randomUUID();
test('过期 Claude 凭据不发请求', async () => {
  const claude = createClaudeLocal({
    read: async () => JSON.stringify({ claudeAiOauth: { accessToken: secret(), expiresAt: epoch - 1 } }),
    request() { assert.fail('不得调用上游'); }
  });
  const result = await claude.usage(epoch);
  assert.match(result.error, /已过期/);
});
test('Claude 429 退避 30 分钟，拒绝时等待凭据变化', async () => {
  let current = secret(), replies = 0;
  const claude = createClaudeLocal({
    read: async () => JSON.stringify({ claudeAiOauth: { accessToken: current, expiresAt: epoch + 7200000 } }),
    request: async () => {
      const status = [429, 403, 200][replies++];
      return new Response(status === 200 ? JSON.stringify({ five_hour: { utilization: .45 } }) : null, { status });
    }
  });
  assert.equal((await claude.usage(epoch)).nextAllowed, epoch + 1800000);
  await claude.usage(epoch + 1799999);
  assert.equal(replies, 1);
  assert.match((await claude.usage(epoch + 1800000)).error, /被拒绝/);
  await claude.usage(epoch + 1800001);
  assert.equal(replies, 2);
  current = secret();
  assert.equal((await claude.usage(epoch + 1800002)).windows[0].used, 45);
});
test('JSONL 尾读处理部分行、追加、重复轮询与截断', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-left-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.jsonl');
  const tail = usageTail(path);
  assert.deepEqual(await tail.read(), []);
  await writeFile(path, '{"one":1}\n{"two":');
  assert.deepEqual(await tail.read(), [{ one: 1 }]);
  assert.deepEqual(await tail.read(), []);
  await appendFile(path, '2}\n');
  assert.deepEqual(await tail.read(), [{ two: 2 }]);
  await writeFile(path, '{"three":3}\n');
  assert.deepEqual(await tail.read(), [{ three: 3 }]);
});

async function ready(server) {
  const url = 'http://127.0.0.1:' + server.port;
  const html = await new Promise((accept, reject) => get(url + '/', { headers: { 'sec-fetch-mode': 'navigate' } }, response => {
    let content = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { content += chunk; });
    response.on('end', () => accept(content));
    response.on('error', reject);
  }).on('error', reject));
  const key = html.match(/name="usage-left-key" content="([^"]+)"/)?.[1];
  assert.ok(key);
  return { url, headers: { 'x-usage-left-key': key, Origin: 'null' } };
}
test('服务只允许回环 Host、匹配 Origin，并只向导航交付页面口令', async t => {
  const app = await startServer({ port: 0, fixture });
  t.after(() => app.close());
  const { url, headers } = await ready(app);
  // Node fetch 会覆盖 Host，所以用 http 请求验证 Host 白名单。
  const { request } = await import('node:http');
  const invalidHost = await new Promise((resolve, reject) => request(url + '/api/ping', { headers: { Host: 'foreign.invalid' } },
    res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end());
  assert.equal(invalidHost, 403);
  assert.equal((await fetch(url + '/api/ping', { headers: { Origin: 'https://foreign.invalid' } })).status, 403);
  assert.equal((await fetch(url + '/', { headers: { Origin: 'null' } })).status, 403);
  assert.equal((await fetch(url + '/api/snapshot')).status, 401);
  const reply = await fetch(url + '/api/snapshot', { headers });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('access-control-allow-origin'), 'null');
  assert.equal((await reply.json()).accounts.length, 5);
  const preflight = await fetch(url + '/api/config', { method: 'OPTIONS', headers: { Origin: 'null' } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-methods'), /PUT/);
  assert.equal((await fetch(url + '/logos/manifest.json', { headers: { Origin: 'null' } }).then(r => r.json())).anthropic.color, '#D97757');
});
test('SSE 返回初始快照并响应 config，重启时旧口令失效', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-left-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = await startServer({ fixture, port: 0, stateDir: dir });
  t.after(() => app.close());
  const { url, headers } = await ready(app);
  const controller = new AbortController();
  const stream = await fetch(url + '/api/stream', { headers, signal: controller.signal });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.getReader();
  const initial = new TextDecoder().decode((await reader.read()).value);
  assert.match(initial, /^event: snapshot/m);
  const result = await fetch(url + '/api/config', { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ privacy: true, view: 'fav:weekly', favoriteLanes: [{ id: 'weekly', title: '每周', period: 'week', members: [] }] }) }).then(r => r.json());
  assert.equal(result.privacy, true);
  const event = new TextDecoder().decode((await reader.read()).value);
  assert.match(event, /"privacy":true/);
  controller.abort();
  const other = await startServer({ fixture, port: 0, stateDir: dir });
  t.after(() => other.close());
  const next = await ready(other);
  assert.equal((await fetch(next.url + '/api/config', { headers })).status, 401);
  assert.equal(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')).privacy, true);
  assert.equal((await fetch(next.url + '/api/config', { headers: next.headers }).then(r => r.json())).view, 'fav:weekly');
  const removed = await fetch(next.url + '/api/config', { method: 'PUT', headers: next.headers,
    body: JSON.stringify({ favoriteLanes: [] }) }).then(r => r.json());
  assert.equal(removed.view, 'auto');
});
test('端口重叠时先复用本插件，旧实例退出后重新绑定', async t => {
  const app = await startServer({ fixture, port: 0 });
  t.after(() => app.close());
  const next = await startServer({ fixture, port: app.port });
  t.after(() => next.close());
  assert.ok(next.reused);
  assert.equal(next.listening, false);
  const endpoint = 'http://127.0.0.1:' + app.port + '/api/ping';
  const boot = (await fetch(endpoint).then(r => r.json())).bootId;
  await app.close();
  for (let i = 0; i < 20 && !next.listening; i++) await sleep(100);
  assert.equal(next.listening, true);
  assert.notEqual((await fetch(endpoint).then(r => r.json())).bootId, boot);
});
test('外部端口占用返回可操作的端口错误', async t => {
  const app = createServer((req, res) => res.end('foreign'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  await assert.rejects(startServer({ fixture, port: app.address().port }), /被其它程序占用/);
});
test('跨两次刷新用 _rc 自愈并保留代理路径，第三次交给重连按钮', () => {
  const one = retryURL('https://example.invalid/_magpie/service/demo/?theme=dark');
  const two = retryURL(one);
  assert.equal(new URL(one).searchParams.get('_rc'), '1');
  assert.equal(new URL(two).searchParams.get('_rc'), '2');
  assert.equal(new URL(two).pathname, '/_magpie/service/demo/');
  assert.equal(retryURL(two), undefined);
});


