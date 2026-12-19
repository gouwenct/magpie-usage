import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { connect, homeURL, retryURL } from '../ui/transport.js';

const shell = 'http://wails.localhost/_magpie/plugin/abc123/page/index.html?_o=x';
const page = 'http://127.0.0.1:3537/?theme=dark#' + new URLSearchParams({ home: shell });

// 执行真正的 boot.js，返回它要跳去的地址。
async function boot({ service = '', options = {}, hash = '' } = {}) {
  let target;
  const nodes = { '#message': {}, '#retry': { hidden: true, addEventListener(type, fn) { this.click = fn; } } };
  const context = vm.createContext({ URL, URLSearchParams, TextEncoder, btoa, Date, Promise, setTimeout: () => 0,
    document: { querySelector: name => nodes[name] }, location: { href: shell + hash, hash, replace: value => { target = value; } },
    window: { magpie: { service, ready: Promise.resolve({ dark: true, lang: 'zh-CN' }), options: { get: async () => options } } } });
  vm.runInContext(readFileSync(new URL('../page/boot.js', import.meta.url), 'utf8'), context);
  for (let i = 0; i < 50 && !target; i++) await new Promise(resolve => setImmediate(resolve));
  return { target, nodes, retry: () => { nodes['#retry'].click(); return target; } };
}

test('入口页把自己的地址带给服务页，经 Magpie 转发时不带', async () => {
  const direct = (await boot({ options: { port: 4001 } })).target;
  assert.equal(new URL(direct).origin, 'http://127.0.0.1:4001');
  assert.equal(homeURL(direct), shell);
  assert.doesNotMatch(direct.split('#')[0], /plugin/, '入口地址含口令，不能发给服务');
  const proxied = (await boot({ service: 'https://example.invalid/_magpie/service/t/' })).target;
  assert.equal(new URL(proxied).hash, '');
  assert.equal(homeURL(proxied), undefined);
});

test('断线回来后端口变了就直接连，没变就提示服务未运行，由重试按钮再连', async () => {
  const changed = (await boot({ hash: '#from=3497' })).target;
  assert.equal(new URL(changed).origin, 'http://127.0.0.1:3537');
  assert.equal(homeURL(changed), shell, '返回地址不累积 #from');
  const same = await boot({ hash: '#from=3537' });
  assert.equal(same.target, undefined);
  assert.equal(same.nodes['#retry'].hidden, false);
  assert.match(same.nodes['#message'].textContent, /本地服务未运行（127\.0\.0\.1:3537）/);
  assert.equal(new URL(same.retry()).origin, 'http://127.0.0.1:3537');
});

test('返回地址只认本机 Magpie 的插件页，自愈刷新后仍保留', () => {
  const home = value => homeURL('http://127.0.0.1:3537/#' + new URLSearchParams({ home: value }));
  assert.equal(home(shell), shell);
  assert.equal(home('wails://localhost/_magpie/plugin/t/page/index.html'), 'wails://localhost/_magpie/plugin/t/page/index.html');
  for (const value of ['javascript:alert(1)//_magpie/plugin/', 'https://example.invalid/_magpie/plugin/t/', 'http://127.0.0.1:3425/api/state',
    'data:text/html,x', 'http://127.0.0.1.example.invalid/_magpie/plugin/t/', '/_magpie/plugin/t/', '']) assert.equal(home(value), undefined, value);
  assert.equal(homeURL('http://127.0.0.1:3537/'), undefined);
  assert.equal(homeURL(retryURL(page)), shell);
});

// 用假时钟跑真正的重连循环：先连上一次，之后每次请求按 answer 返回。
async function run(t, href, answer, until) {
  let clock = 1e6, streamed = false, moved, requests = 0;
  const states = [];
  const saved = {};
  const swap = values => { for (const [name, value] of Object.entries(values)) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  } };
  const real = { setImmediate, now: Date.now };
  t.after(() => { Date.now = real.now; for (const [name, old] of Object.entries(saved)) old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]; });
  Date.now = () => clock;
  swap({
    document: { querySelector: () => ({ content: 'key' }), addEventListener() {}, hidden: false, hasFocus: () => true },
    window: { addEventListener() {} }, parent: {}, setInterval: () => 0,
    location: { href, search: '', port: '3537', replace: value => { moved = { to: value, at: clock - 1e6 }; } },
    setTimeout: (fn, ms) => { clock += ms; if (clock - 1e6 < until) real.setImmediate(fn); return 0; },
    fetch: async url => {
      if (url === 'api/presence') return new Response('{}');
      if (url.startsWith('api/stream') && !streamed) {
        streamed = true;
        return new Response('event: ping\ndata: {"bootId":"one"}\n\n');
      }
      requests++;
      return answer(url, clock - 1e6);
    }
  });
  connect({ handlers: {}, failed: value => states.push(value), restarted() {} });
  for (let i = 0; i < 2000 && !moved; i++) await new Promise(resolve => real.setImmediate(resolve));
  return { moved, states, requests };
}
const refused = () => { throw new TypeError('Failed to fetch'); };

test('端口连续断开半分钟以上时回到入口页', async t => {
  const { moved, states } = await run(t, page, refused, 600000);
  assert.equal(moved?.to, shell + '#from=3537');
  assert.ok(moved.at >= 30000 && moved.at <= 45000, '用时 ' + moved.at);
  assert.deepEqual(states.slice(0, 2), [false, true]);
});

test('旧端口被别的程序占用时不当成自己的服务，也会回入口页', async t => {
  const foreign = url => url === 'api/ping' ? Response.json({ ok: true, service: 'page-amp-usage', bootId: 'two' }) : new Response('{}', { status: 401 });
  const { moved } = await run(t, page, foreign, 600000);
  assert.equal(moved?.to, shell + '#from=3537');
});

test('插件短暂重启时原地恢复，不回入口页', async t => {
  const { moved } = await run(t, page, (url, at) => at < 15000 ? refused() : Response.json({ service: 'magpie-usage-left', bootId: 'two' }), 600000);
  assert.equal(new URL(moved.to).origin, 'http://127.0.0.1:3537');
  assert.equal(new URL(moved.to).searchParams.get('_rc'), '1');
  assert.equal(homeURL(moved.to), shell);
});

test('没有返回地址时一直原地重试', async t => {
  const { moved, requests } = await run(t, 'http://127.0.0.1:3537/?theme=dark', refused, 300000);
  assert.equal(moved, undefined);
  assert.ok(requests > 20);
});
