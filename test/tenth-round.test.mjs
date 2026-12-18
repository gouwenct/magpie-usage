import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { createEngine } from '../lib/engine.mjs';
import { buildSnapshot } from '../lib/core/merge.mjs';
import { aliasDay, laterTerm, localDay, subscriptionOf, subscriptionText, termDate, termFacts } from '../lib/core/subscription.mjs';
import { createClaudeLocal } from '../lib/sources/claude-local.mjs';
import { createCodexLocal } from '../lib/sources/codex-local.mjs';
import { validateQuotaData } from '../lib/sources/quota-data.mjs';
import { createStore, defaults, validateConfig } from '../lib/store.mjs';
import { planBadge, planTier } from '../lib/core/presentation.mjs';

const DAY = 86400000;
// 按本机时区构造，测试在任何时区结果相同。
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const iso = at => new Date(at).toISOString();
const ymd = at => { const d = new Date(at); return [d.getFullYear(), d.getMonth() + 1, d.getDate()]; };
const noon = local(2026, 12, 17, 12);
const resolve = (term, now = noon) => { const s = subscriptionOf(term, now); return s && [...ymd(s.at), s.source, Boolean(s.approx), Boolean(s.ended)]; };
const user = ['owner.demo', 'example.com'].join('@');

test('到期日优先级：手填 ＞ 来源日期 ＞ 手填顺延 ＞ 来源顺延 ＞ 备注日期 ＞ 创建日', () => {
  const until = iso(local(2027, 1, 3, 15)), past = iso(local(2026, 12, 3, 15)), created = iso(local(2026, 10, 6));
  const manual = (date, cycle = 'month') => ({ date, cycle });
  const all = { until, day: 14, created };
  assert.deepEqual(resolve({ ...all, manual: manual('2026-12-20') }), [2026, 12, 20, 'manual', false, false]);
  assert.deepEqual(resolve({ ...all, manual: manual('2026-12-10') }), [2027, 1, 3, 'magpie', false, false], '手填日期过了以后，来源的准确日期优先于推算');
  assert.deepEqual(resolve({ ...all, until: past, manual: manual('2026-12-10') }), [2027, 1, 10, 'manual', true, false]);
  assert.deepEqual(resolve({ ...all, until: past }), [2027, 1, 3, 'magpie', true, false]);
  assert.deepEqual(resolve({ day: 14, created }), [2027, 1, 14, 'alias', true, false]);
  assert.deepEqual(resolve({ created }), [2027, 1, 6, 'created', true, false]);
  assert.deepEqual(resolve({ until, from: 'local' }), [2027, 1, 3, 'local', false, false]);
  for (const none of [undefined, {}, { until: 'x' }, { manual: { date: 'x' } }]) assert.equal(subscriptionOf(none, noon), undefined);
});

test('到期不续的不顺延；当天仍算有效，过了当天才顺延', () => {
  assert.deepEqual(resolve({ manual: { date: '2026-12-10', cycle: 'none' }, day: 14 }), [2026, 12, 10, 'manual', false, true]);
  assert.deepEqual(resolve({ until: iso(local(2026, 12, 3)), renew: 'off', day: 14 }), [2026, 12, 3, 'magpie', false, true]);
  assert.deepEqual(resolve({ manual: { date: '2026-12-17', cycle: 'month' } }), [2026, 12, 17, 'manual', false, false]);
  assert.deepEqual(resolve({ manual: { date: '2026-12-17', cycle: 'month' } }, noon + DAY), [2027, 1, 17, 'manual', true, false]);
  assert.deepEqual(resolve({ day: 17 }), [2026, 12, 17, 'alias', true, false]);
  assert.deepEqual(resolve({ day: 17 }, noon + DAY), [2027, 1, 17, 'alias', true, false]);
  assert.deepEqual(resolve({ until: iso(noon - 1000) }), [2027, 1, 17, 'magpie', true, false]);
});

test('顺延按日历月：没有 31 号取月底且不累计偏移，跨年、按年与闰日', () => {
  const from = (date, now, cycle = 'month') => resolve({ manual: { date, cycle } }, now).slice(0, 3);
  assert.deepEqual(from('2026-10-31', local(2026, 11, 2)), [2026, 11, 30]);
  assert.deepEqual(from('2026-10-31', local(2026, 12, 2)), [2026, 12, 31]);
  assert.deepEqual(from('2026-12-31', local(2027, 2, 3)), [2027, 2, 28]);
  assert.deepEqual(from('2026-12-31', local(2027, 3, 1)), [2027, 3, 31]);
  assert.deepEqual(from('2024-02-29', local(2026, 12, 17), 'year'), [2027, 2, 28]);
  assert.deepEqual(from('2024-02-29', local(2027, 6, 1), 'year'), [2028, 2, 29]);
  assert.deepEqual(resolve({ day: 31 }, local(2027, 2, 3)).slice(0, 3), [2027, 2, 28]);
  assert.deepEqual(resolve({ day: 30 }, local(2026, 12, 31)).slice(0, 3), [2027, 1, 30]);
  // 来源日期带时刻，顺延后保留时刻。
  assert.equal(subscriptionOf({ until: iso(local(2026, 11, 17, 18, 30)) }, noon).at, local(2026, 12, 17, 18, 30));
});

test('日期文字：剩余按日历天数计，推算的都带「约」，较远的写年份', () => {
  const said = (term, now = noon) => { const { date, left, level } = subscriptionText(subscriptionOf(term, now), now); return [date, left, level]; };
  const manual = (date, cycle) => ({ manual: { date, cycle: cycle || 'month' } });
  assert.deepEqual(said({ until: iso(local(2027, 1, 3, 1)) }), ['1月3日', '剩 17 天', '']);
  assert.deepEqual(said({ until: iso(local(2027, 1, 3, 1)) }, local(2026, 12, 17, 23, 59)), ['1月3日', '剩 17 天', '']);
  assert.deepEqual(said({ day: 14 }), ['约1月14日', '剩 28 天', '']);
  assert.deepEqual(said(manual('2026-12-24')), ['12月24日', '剩 7 天', 'near']);
  assert.deepEqual(said(manual('2026-12-20')), ['12月20日', '剩 3 天', 'soon']);
  assert.deepEqual(said(manual('2026-12-17')), ['12月17日', '今天', 'soon']);
  assert.deepEqual(said(manual('2026-12-01', 'none')), ['12月1日', '已到期', 'soon']);
  assert.deepEqual(said(manual('2027-12-16', 'year'))[0], '2027年12月16日');
  const basis = term => subscriptionText(subscriptionOf(term, noon), noon).basis;
  assert.match(basis({ until: iso(local(2027, 1, 3)) }), /来自 Magpie，没有说明到期后是否续费/);
  assert.match(basis({ until: iso(local(2027, 1, 3)), renew: 'auto' }), /自动续费/);
  assert.match(basis({ until: iso(local(2027, 1, 3)), from: 'local' }), /本机 Codex/);
  assert.match(basis({ until: iso(local(2026, 12, 3)) }), /上次见到的 12月3日/);
  assert.match(basis({ day: 14 }), /备注名/);
  assert.match(basis({ created: iso(local(2026, 10, 6)) }), /订阅创建日 10月6日/);
});

test('备注名里的日期：只认「N日」，时长类说法不算', () => {
  for (const [text, day] of [['3日 huanglab', 3], ['14日买卡D175', 14], ['12月15日购买', 15], ['备用 21 日', 21]]) assert.equal(aliasDay(text), day, text);
  for (const text of ['30日卡', '7日内到期', '30日会员', '3号机', '32日', '0日', '115日', '日常', '', undefined]) assert.equal(aliasDay(text), undefined, String(text));
});

test('日期校验：占位的远期日期、坏值与不存在的日历日期都丢弃', () => {
  assert.equal(termDate('9999-12-31T00:00:00Z'), undefined);
  for (const bad of [undefined, null, '', 'x', 0, {}, '1970-01-01']) assert.equal(termDate(bad), undefined);
  assert.equal(termDate('2027-01-03T07:13:01+00:00'), '2027-01-03T07:13:01.000Z');
  for (const bad of ['2026-02-30', '2026-13-01', '26-1-1', 'x', undefined]) assert.ok(Number.isNaN(localDay(bad)), String(bad));
  const clean = (until, renew) => validateQuotaData([{ provider: 'codex', user, until, renew, windows: [] }], 'quotas').data[0];
  assert.deepEqual([clean('2027-01-03T07:13:01Z', 'auto').until, clean('2027-01-03T07:13:01Z', 'auto').renew], ['2027-01-03T07:13:01.000Z', 'auto']);
  assert.equal('renew' in clean('2027-01-03T07:13:01Z', 'x'), false);
  assert.equal('until' in clean('9999-12-31T00:00:00Z'), false);
  const saved = validateConfig({ renewals: { a: { date: '2026-12-20', cycle: 'year', extra: 1 }, b: { date: '2026-12-20', cycle: 'constructor' }, c: { date: '2026-02-30' }, d: 1, __proto__: { date: '2026-12-20' } } }).renewals;
  assert.deepEqual(saved, { a: { date: '2026-12-20', cycle: 'year' }, b: { date: '2026-12-20', cycle: 'month' } });
  assert.deepEqual(validateConfig({ privacy: true }, validateConfig({ renewals: saved })).renewals, saved);
});

const now = Date.now();
const at = days => iso(now + days * DAY);
const seat = (provider, id, extra = {}) => ({ provider, id, pin: provider + '/' + id, user, on: true, kind: 'account', plan: 'plus', ...extra });
const card = (provider, extra = {}) => ({ provider, user, plan: 'plus', readAt: iso(now - 60000), windows: [{ name: '7 days', remaining: 50, resetsAt: at(3) }], ...extra });
const build = (data, config = {}) => buildSnapshot(data, { now, config: { ...defaults, ...config }, prefs: {}, health: {}, rows: [] }).snapshot.accounts;

test('合并：几处来源取最晚的日期，免费套餐、Key 与套餐不符的卡不给日期', () => {
  assert.deepEqual(laterTerm({ until: at(5) }, { until: at(9), from: 'local' }), { until: at(9), from: 'local' });
  assert.equal(laterTerm(undefined, { until: undefined }), undefined);
  const accounts = [seat('codex', 'a')];
  const [both] = build({ accounts, gatewayQuotas: [card('codex', { until: at(-20) }), card('remote-magpie/codex', { until: at(10), alias: '3日 备用' })] });
  assert.equal(both.term.until, at(10));
  assert.equal(both.term.day, 3);
  assert.equal(build({ accounts, gatewayQuotas: [card('codex', { id: 'a', plan: 'pro', until: at(10) })] })[0].term, undefined);
  assert.equal(build({ gatewayQuotas: [card('workbuddy', { plan: 'Free plan', alias: '3日', until: at(10) })] })[0].term, undefined);
  assert.equal(termFacts({ kind: 'key', plan: '', alias: '3日' }), undefined);
  assert.deepEqual(termFacts({ kind: 'key', plan: 'GLM Pro', term: { until: at(9), renew: 'auto' } }), { until: at(9), renew: 'auto' });
  const [plain] = build({ accounts });
  const manual = { date: '2027-01-05', cycle: 'month' };
  assert.equal(plain.term, undefined);
  assert.deepEqual(build({ accounts }, { renewals: { [plain.key]: manual } })[0].term, { manual });
  // 重置时间不同，本机与远程各占一行，但订阅是同一份；同邮箱的不同席位不互相借用。
  const rows = build({ accounts, gatewayQuotas: [card('codex', { until: at(10) }), card('remote-magpie/codex', { windows: [{ name: '7 days', remaining: 90, resetsAt: at(6) }] })] });
  assert.deepEqual(rows.map(a => a.term?.until), [at(10), at(10)]);
  const seats = [seat('codex', 'a'), seat('codex', 'b')];
  assert.deepEqual(build({ accounts: seats, gatewayQuotas: [card('codex', { id: 'a', until: at(10) }), card('codex', { id: 'b' })] }).map(a => a.term?.until), [at(10), undefined]);
  // 插件别名里的日期优先于 Magpie 备注名。
  assert.equal(build({ accounts: [seat('codex', 'a', { alias: '3日' })] }, { aliases: { [plain.key]: '9日 主力' } })[0].term.day, 9);
});

const token = claims => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 's'].join('.');
test('本机读取：Codex 取登录信息里的有效期，Claude 只有创建日，不发请求', async () => {
  const request = () => assert.fail('不应联网');
  const codexAuth = claim => JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: token({ email: user, 'https://api.openai.com/auth': claim }) } });
  const codex = text => createCodexLocal({ home: 'x', request, read: async () => text }).term();
  assert.deepEqual(await codex(codexAuth({ chatgpt_subscription_active_until: '2026-12-14T08:00:00+00:00' })), { email: user, until: '2026-12-14T08:00:00.000Z' });
  assert.deepEqual(await codex(codexAuth({})), { email: user, until: undefined });
  assert.equal((await codex('{')).until, undefined);
  const claude = value => createClaudeLocal({ home: 'x', request, read: async () => JSON.stringify(value) });
  const account = { emailAddress: user, subscriptionCreatedAt: '2026-10-06T06:02:44.867998Z' };
  assert.deepEqual(await claude({ oauthAccount: account }).term(), { email: user, created: '2026-10-06T06:02:44.867Z' });
  assert.equal(await claude({ oauthAccount: account }).email(), user);
  assert.equal(await claude({}).email(), undefined);
});

const offline = async () => { throw Error('offline'); };
async function eventually(read, message) {
  const end = performance.now() + 6000;
  do { if (read()) return; await wait(20); } while (performance.now() < end);
  assert.fail(message);
}
test('引擎：日期过后继续沿用、换套餐作废、手填只改一个账号、重启与离线仍在', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-r10-')), stateDir = join(directory, 'state');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'settings.json'), '{"quotaReads":"asked"}');
  let seats = [seat('codex', 'a')], quotas = [card('codex', { until: at(-1) })], localTerm = { email: user, until: at(-32) }, ticks = 0;
  const gateway = values => ({ accounts: async () => ({ data: seats }), quotas: async () => ({ data: structuredClone(quotas) }), history: async () => ({ data: [] }),
    report: async () => ({ data: [] }), usage: async () => ({ rows: [] }), refresh: async () => {}, ...values });
  const reader = { email: async () => user, term: async () => localTerm, usage: async () => ({ status: 'skipped', error: 'x' }) };
  const start = (values, direct = { codex: reader }) => {
    const engine = createEngine({ directory, stateDir, direct, gateway: gateway(values), clock: () => performance.now() + ticks });
    engine.start();
    return engine;
  };
  let engine = start();
  const term = () => engine.snapshot().accounts[0]?.term;
  const reread = async () => {
    ticks += 31000;
    assert.equal(engine.refresh({}).started, true);
    await eventually(() => !engine.snapshot().health.refresh.running, '没有重新读取');
    await wait(700);
  };
  const key = () => engine.snapshot().accounts[0].key;
  try {
    await eventually(() => term()?.until === at(-1), '没有取得来源日期');
    // Magpie 不再返回过期的日期，仍留着用来推算。
    quotas = [card('codex')];
    await reread();
    assert.equal(term().until, at(-1));
    assert.equal(subscriptionOf(term(), now).approx, true);
    localTerm = { email: user, until: at(29) };
    const manual = { date: '2030-05-06', cycle: 'year' };
    await engine.setConfig({ renewal: { account: key(), ...manual } });
    assert.deepEqual([term().manual, engine.config().renewals], [manual, { [key()]: manual }]);
    assert.equal('renewal' in engine.config(), false);
    for (const renewal of [null, 1, {}, { account: 'x', date: '2030-05-06' }, { account: key(), date: '2030-02-30' }]) {
      await assert.rejects(engine.setConfig({ renewal }), { status: 400 });
    }
    assert.deepEqual(engine.config().renewals, { [key()]: manual }, '无效输入不改已保存的日期');
  } finally { await engine.close(); }

  // 只剩缓存：手填日期与上次日期都在，改手填立即生效。
  engine = start({ accounts: offline, quotas: offline, history: offline });
  try {
    assert.equal(term().manual.date, '2030-05-06');
    assert.equal(term().until, at(-1));
    await engine.setConfig({ renewal: { account: key(), date: '' } });
    assert.deepEqual([term().manual, engine.config().renewals], [undefined, {}]);
  } finally { await engine.close(); }

  // 启动后很快取到本机日期；登录换成别的账号时不用它的日期。
  engine = start();
  try {
    await eventually(() => term()?.until === at(29) && term().from === 'local', '没有使用本机登录信息里的日期');
    await engine.setConfig({ directOff: ['codex'] });
    assert.equal(term().until, at(-1), '关掉本机读取后不再使用本机日期');
  } finally { await engine.close(); }

  // 换套餐：旧套餐的日期作废。
  seats = [seat('codex', 'a', { plan: 'pro' })];
  quotas = [card('codex', { id: 'a', plan: 'pro' })];
  engine = start({}, {});
  try {
    await eventually(() => engine.snapshot().accounts[0]?.plan === 'pro' && engine.snapshot().health.directory === 'confirmed', '没有换套餐');
    await wait(600);
    assert.equal(term(), undefined);
  } finally { await engine.close(); }
  assert.ok(!readFileSync(join(stateDir, 'config.json'), 'utf8').includes('@'));
  assert.ok(createStore(stateDir).read('last-good-snapshot'));
});

// 页面里 ./core/ 由服务映射到 lib/core/；测试按同样布局复制一份再导入。
const site = mkdtempSync(join(tmpdir(), 'usage-left-ui10-'));
after(() => rmSync(site, { recursive: true, force: true }));
mkdirSync(join(site, 'core'));
writeFileSync(join(site, 'package.json'), '{"type":"module"}');
for (const [from, to] of [['../ui/', ''], ['../lib/core/', 'core']]) {
  const source = fileURLToPath(new URL(from, import.meta.url));
  for (const name of readdirSync(source)) if (/\.m?js$/.test(name)) writeFileSync(join(site, to, name), readFileSync(join(source, name)));
}
const load = name => import(pathToFileURL(join(site, name)).href);
const { laneHTML } = await load('lane.js');
const { createPanels } = await load('panels.js');
const account = (other = {}) => ({ key: 'openai:acct:1', vendor: 'openai', kind: 'subscription', label: '3日 主力', defaultLabel: 'GPT Plus', identity: user, identityMasked: 'o***@example.com',
  on: true, subscript: 1, showSubscript: false, providers: ['codex'], windows: [], tags: [], speed: {}, freshness: { status: 'live', readAt: iso(noon), reason: '' }, ...other });
const render = (a, config = {}) => laneHTML({ id: 'single', kind: 'single', period: 'week', title: '每周', collapsed: false, rows: [{ account: a.key, primary: null, secondary: [], overviewWindows: [] }] },
  { lookup: new Map([[a.key, a]]), config: { favoriteLanes: [], hidden: [], aliases: {}, ...config }, snapshot: { speed: {} }, now: noon, open: new Set(['single|' + a.key]), offOpen: new Set(), sort: new Map(), chartWindows: new Map(), onlyUrgent: false, hot: new Set() });
const visible = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('账号行与详情显示订阅到期；没有日期时只在详情留填写入口', () => {
  const html = render(account({ term: { until: iso(local(2027, 1, 3, 15, 13)) } }));
  assert.match(visible(html), /订阅 1月3日 · 剩 17 天/);
  assert.match(html, /aria-label="[^"]*订阅 1月3日 剩 17 天"/);
  assert.match(visible(html), /订阅到期 1月3日 周日 15:13 · 剩 17 天 来自 Magpie/);
  assert.match(html, /data-action="term">修改订阅日期/);
  const guessed = render(account({ term: { day: 20 } }), { privacy: true });
  assert.match(guessed, /class="term term-soon"/);
  assert.match(visible(guessed), /订阅 约12月20日 · 剩 3 天/);
  assert.doesNotMatch(guessed, /3日 主力|owner\.demo/);
  const none = render(account());
  assert.doesNotMatch(none, /class="term|订阅到期/);
  assert.match(none, /data-action="term">填写订阅日期/);
  assert.doesNotMatch(render(account({ kind: 'key' })), /data-action="term"/);
});

test('套餐铭牌：ChatGPT 按用量倍数写，其它套餐去掉品牌与 plan', () => {
  const badge = (vendor, plan, more) => planBadge({ vendor, plan, ...more });
  assert.deepEqual(['plus', 'team', 'prolite', 'pro', 'promax', 'self_serve_business_prolite', 'enterprise_cbp_usage_based', 'go', 'free_workspace'].map(p => badge('openai', p)),
    ['Plus', 'Team', 'Pro 5x', 'Pro 20x', 'Pro 500', 'Business', 'Enterprise', 'Go', 'Free']);
  assert.deepEqual(['pro', 'max', 'ultra', 'team'].map(p => badge('anthropic', p)), ['Pro', 'Max 5x', 'Ultra', 'Team']);
  assert.equal(badge('xai', 'pro'), 'Pro');
  assert.equal(badge('zhipu', 'ZCode Start Plan', { providers: ['zcode'] }), 'Start');
  assert.equal(badge('zhipu', 'ZCode Pro', { providers: ['remote-magpie/zcode'] }), 'Pro');
  assert.equal(badge('moonshot', 'Kimi Wallet'), 'Wallet');
  assert.equal(badge('qwen', 'Qwen Plan'), '');
  assert.equal(badge('workbuddy', 'Free plan'), 'Free');
  assert.equal(badge('codearts', '体验版'), '体验版');
  assert.equal(badge('openai', ''), '');
  assert.equal(badge('openai', 'plus', { kind: 'key' }), '');
});

test('铭牌分档：越贵越醒目', () => {
  const tier = (vendor, plan, kind) => planTier({ vendor, plan, kind });
  assert.deepEqual(['free', 'go', 'plus', 'team', 'prolite', 'pro', 'promax', 'enterprise'].map(p => tier('openai', p)), ['t0', 't1', 't1', 't2', 't3', 't4', 't5', 't4']);
  assert.deepEqual(['pro', 'max', 'ultra'].map(p => tier('anthropic', p)), ['t1', 't3', 't4']);
  assert.deepEqual([tier('codearts', '体验版'), tier('zhipu', 'ZCode Pro'), tier('google', 'pro'), tier('google', 'ultra'), tier('zhipu', 'GLM Max'), tier('openai', 'plus', 'key'), tier('openai', '')], ['t0', 't1', 't1', 't4', 't3', 'key', '']);
});

test('订阅日期弹窗：带出已填日期与自动识别结果，只提交这一个账号', () => {
  let click, saved, closed = 0;
  const form = { addEventListener() {}, reportValidity: () => true, elements: { date: { value: '2027-02-01' }, cycle: { value: 'none' } } };
  const dialog = { innerHTML: '', open: false, showModal() {}, close() { closed++; },
    querySelector: selector => selector === '[data-save]' ? { addEventListener: (_, run) => { click = run; } } : form };
  const a = account({ term: { manual: { date: '2027-01-05', cycle: 'year' }, until: iso(local(2027, 1, 3, 15)) } });
  const state = { config: { aliases: {}, privacy: true }, snapshot: { serverNow: iso(noon), accounts: [a] } };
  const panels = createPanels(dialog, () => state, patch => { saved = patch; }, () => {}, () => {});
  panels.term('不存在');
  assert.equal(dialog.innerHTML, '');
  panels.term(a.key);
  assert.match(dialog.innerHTML, /type="date" name="date"[^>]* value="2027-01-05"/);
  assert.match(dialog.innerHTML, /<option value="year" selected>每年续费/);
  assert.match(visible(dialog.innerHTML), /留空则自动识别。目前识别到 1月3日 周日 15:00（来自 Magpie/);
  assert.doesNotMatch(dialog.innerHTML, /3日 主力|owner\.demo/);
  click();
  assert.deepEqual([saved, closed], [{ renewal: { account: a.key, date: '2027-02-01', cycle: 'none' } }, 1]);
});
