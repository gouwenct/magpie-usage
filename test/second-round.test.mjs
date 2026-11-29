import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createEngine } from '../lib/engine.mjs';
import { bindKeyCards, buildSnapshot, mergeAccounts, selectDirectAccount } from '../lib/core/merge.mjs';
import { maskIdentities, pinReference } from '../lib/core/dedupe.mjs';
import { isUrgent, projectionGeometry, rowWindows, windowName, worstWindow } from '../lib/core/presentation.mjs';
import { locateWindow } from '../lib/core/track.mjs';
import { periodTitle } from '../lib/core/periods.mjs';
import { computeSpeed, mergeUsage } from '../lib/core/speed.mjs';
import { createClaudeLocal, parseClaudeUsage } from '../lib/sources/claude-local.mjs';
import { createGateway } from '../lib/sources/gateway.mjs';
import { usageTail } from '../lib/sources/files.mjs';
import { validateQuotaData } from '../lib/sources/quota-data.mjs';
import { createRefresh, createScheduler, canAutoRefresh, refreshInterval } from '../lib/scheduler.mjs';
import { createStore, defaults } from '../lib/store.mjs';
import { startServer } from '../lib/server.mjs';

const epoch = Date.parse('2026-11-28T04:41:00Z');
const minute = 60000;
const hour = 60 * minute;
const stamp = (offset = 0) => new Date(epoch + offset).toISOString();
const addr = (name, domain = 'example.com') => [name, domain].join('@');
const user = addr('alice.dev');
const row = (provider, id, options = {}) => ({ provider, id, pin: provider + '/' + id, user, on: true, plan: 'pro', kind: 'account', ...options });
const window = (name = '7 days', props = {}) => ({ name, used: 25, resetsAt: stamp(27 * hour), ...props });
const card = (provider, windows, more = {}) => ({ provider, user, readAt: stamp(-minute), windows, ...more });
const keyRow = (provider, id, label, on = true, maskedLabel) => ({ provider, id, pin: provider + '/' + id,
  kind: 'key', label, on, maskedLabel });
const report = (provider, name, windows, more) => card(provider + '/~keys', windows, { kind: 'plan', user: name, ...more });
const snapshot = (data, config = defaults, now = epoch) => buildSnapshot(data, { config, now, rows: [],
  directStatus: data.directStatus, prefs: {}, health: {} });
const empty = async () => ({ data: [] });
const temp = async t => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-r2-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  await writeFile(join(directory, 'settings.json'), '{}');
  return directory;
};
const gatewayStub = (values = {}) => ({ accounts: empty, quotas: empty, history: empty, report: empty,
  usage: async () => ({ rows: [] }), refresh: async () => {}, ...values });
const claudeStub = (values = {}) => ({ email: async () => undefined, usage: async () => assert.fail('Unexpected direct read'), ...values });
const state = e => e.snapshot();
const snapAccount = (e, provider) => state(e).accounts.find(a => a.providers.includes(provider));
async function eventually(read, message, timeout = 5000) {
  const end = performance.now() + timeout;
  do {
    const result = read();
    if (result) return result;
    await wait(20);
  } while (performance.now() < end);
  assert.fail(message);
}

test('普通额度报告映射 USD 和 Token 的用量、剩余量、取整、零量和超额', () => {
  const p = 'remote-magpie';
  const limits = [
    ['Spend this week', 'USD', 20, 200, 10, 90, 180, 90],
    ['Tokens this week', 'tokens', 0, 1000, 0, 100, 1000, 100],
    ['Omitted zero', 'USD', undefined, 200, 0, 100, 200, 100],
    ['Rounded amount', 'USD', 0.02, 200, 0, 100, 199.98, 100],
    ['Over limit', 'USD', 215, 200, 100, 0, 0, 0],
    ['Only used', 'tokens', 25, 100, 40, undefined, 75, 60],
    ['Only amount', 'USD', 60, 200, undefined, undefined, 140, 70]
  ];
  const data = { accounts: [keyRow(p, 'a', '团队')], report: [report(p, '团队', limits.map(([name, unit, amount, limit, used, remaining]) =>
    ({ name, unit, amount, limit, used, remaining, resetsAt: stamp(3 * dayMs) })))] };
  const result = snapshot(data).snapshot;
  assert.equal(result.accounts.length, 1);
  for (const [name, , amount, , used, , expectedAmount, expectedPct] of limits) {
    const w = result.accounts[0].windows.find(w => w.name === name);
    assert.equal(w.amount, expectedAmount);
    assert.equal(w.amountUsed, amount ?? (used === 0 ? 0 : undefined));
    assert.equal(w.remainingPct, expectedPct);
  }
  assert.ok(result.alerts.some(a => a.type === 'exhausted'));
});
const dayMs = 24 * hour;

test('钱包、无限额、卡级余额与 Claude 额外用量完整保留', () => {
  const p = 'deepseek';
  const accounts = [keyRow(p, 'x', '钱包'), keyRow(p, 'y', '旧钱包'), row('claude', 'c')];
  const gatewayQuotas = [
    card(p, [window('Wallet', { amount: 25, used: 0, remaining: 100, unit: 'USD' }), window('Unlimited', { unlimited: true })], { kind: 'balance', user: '钱包' }),
    card(p, [], { kind: 'balance', user: '旧钱包', balance: '25 元' }),
    card('claude', parseClaudeUsage({ extra_usage: { is_enabled: true, monthly_limit: 1000, used_credits: 400 } }))
  ];
  const { snapshot: result } = snapshot({ accounts, gatewayQuotas });
  assert.equal(result.accounts.length, 3);
  const all = result.accounts.flatMap(a => a.windows);
  assert.equal(all.find(w => w.name === 'Wallet').amount, 25);
  assert.equal(all.find(w => w.name === 'Wallet').remainingPct, undefined);
  assert.equal(all.find(w => w.name === 'Unlimited').pace.status, 'unlimited');
  assert.equal(all.find(w => w.name === 'Unlimited').pace.emptyAt, undefined);
  assert.equal(all.find(w => w.name === '余额').balanceDisplay, '25 元');
  const extra = all.find(w => w.name === 'Monthly extra usage');
  assert.deepEqual([extra.amountUsed, extra.amount, extra.remainingPct], [400, 600, 60]);
});

test('0/1/2 裸 Key、级联路径、重名、换 Key、同尾号均不会认错卡', () => {
  const p = 'edge/remote-magpie';
  const caps = [report(p, '团队甲', [window('Spend this week')]), report(p, '团队乙', [window('Tokens this week')])];
  for (let count = 0; count <= 2; count++) {
    const accounts = [keyRow(p, 'x', '团队甲', false), keyRow(p, 'y', '团队乙')].slice(0, count);
    const results = mergeAccounts({ accounts, report: caps }, epoch);
    assert.equal(results.length, 2);
    assert.equal(results.filter(a => a.pending).length, 2 - count);
    if (count) assert.equal(results.find(a => a.id === 'x').on, false);
  }
  const same = [keyRow(p, 'x', '共享'), keyRow(p, 'y', '共享')];
  assert.equal(mergeAccounts({ accounts: same, report: [report(p, '共享 · sk-…1234', [window()])] }, epoch).filter(a => a.pending).length, 1);
  same[0].maskedLabel = 'sk-proj-…1234';
  same[1].maskedLabel = 'sk-other-…1234';
  const matched = mergeAccounts({ accounts: same, report: [report(p, '共享 · sk-proj-…1234', [window()])] }, epoch);
  assert.equal(matched.find(a => a.id === 'x').windows.length, 1);
  assert.equal(matched.find(a => a.id === 'y').windows.length, 0);
  const masked = keyRow(p, 'unnamed', 'sk-…1234');
  assert.equal(mergeAccounts({ accounts: [masked], report: [report(p, masked.label, [window()])] }, epoch).length, 1);
  const renamed = keyRow(p, 'x', '新名称');
  const changed = mergeAccounts({ accounts: [renamed], report: [report(p, '旧名称', [window()], { id: 'different' })] }, epoch);
  assert.ok(changed.some(a => a.pending && !a.refreshTarget));
  assert.equal(changed.find(a => a.id === 'x').windows.length, 0);
});

test('卡后到保留裸 Key 编号，目录后到迁移已证实的收藏和别名', () => {
  const p = 'remote-magpie';
  const accounts = [keyRow(p, 'x', '唯一身份')];
  const caps = [report(p, '唯一身份', [window('Spend this week')])];
  const before = snapshot({ accounts });
  const after = snapshot({ accounts, report: caps }, { ...defaults, identityKeys: before.identityKeys, subscripts: before.subscripts });
  assert.equal(after.snapshot.accounts[0].key, before.snapshot.accounts[0].key);
  assert.equal(after.snapshot.accounts[0].subscript, before.snapshot.accounts[0].subscript);
  const orphan = snapshot({ report: caps }).snapshot.accounts[0];
  const resolved = snapshot({ report: caps, accounts }, { ...defaults, aliases: { [orphan.key]: '新别名' },
    favoriteLanes: [{ id: 'weekly', title: '每周', period: 'week', members: [orphan.key] }] });
  const [detail] = resolved.snapshot.accounts;
  assert.equal(detail.label, '新别名');
  assert.deepEqual(resolved.migrated.favoriteLanes[0].members, [detail.key]);
  const pinned = bindKeyCards(caps, accounts);
  const renamed = mergeAccounts({ accounts: [keyRow(p, 'x', '新名称')], report: pinned }, epoch);
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].windows.length, 1);
  assert.equal(renamed[0].refreshTarget, undefined);
  const rotated = mergeAccounts({ accounts: [keyRow(p, 'different', '唯一身份')], report: pinned }, epoch);
  assert.equal(rotated.find(a => a.id === 'different').windows.length, 0);
  assert.equal(rotated.filter(a => a.pending).length, 1);
});

test('同邮箱第二席出现时保持原编号和收藏，显式非目录 id 保留，匿名历史不重用', () => {
  const a = row('codex', 'z'), b = row('codex', 'a');
  const first = snapshot({ accounts: [a] });
  const [old] = first.snapshot.accounts;
  const second = snapshot({ accounts: [a, b], gatewayQuotas: [card('codex', [window()], { id: 'c' })],
    gatewayHistory: [{ provider: 'codex', user, lines: [{ name: '7 days', points: [{ at: stamp(-hour), left: 99, resetsAt: stamp(27 * hour) }] }] }] },
  { ...defaults, identityKeys: first.identityKeys, subscripts: first.subscripts, aliases: { [old.key]: '原席位' } });
  assert.equal(second.snapshot.accounts.length, 3);
  assert.equal(second.identityKeys[pinReference(a.pin)], old.key);
  assert.equal(second.snapshot.accounts.find(a => a.key === old.key).label, '原席位');
  assert.equal(second.snapshot.accounts.find(a => a.key === old.key).subscript, old.subscript);
  assert.equal(second.snapshot.accounts.flatMap(a => a.windows).flatMap(w => w.trail).length, 1);
});

test('同模型商自适应遮盖，可见身份与 Key 标识分开，短邮箱仍有隐藏字符', () => {
  const values = ['alice', 'alina', 'ava', 'a1', 'a2'].map(name => ({ vendor: 'openai', rawIdentity: addr(name) }));
  values.push({ vendor: 'anthropic', rawIdentity: user }, { vendor: 'magpie', rawIdentity: 'sk-…1638' });
  const masks = maskIdentities(values);
  assert.ok(masks[0].identityMasked.startsWith('alic***'));
  assert.ok(masks[1].identityMasked.startsWith('alin***'));
  assert.ok(masks[2].identityMasked.startsWith('av***'));
  assert.ok(masks[5].identityMasked.startsWith('a***'));
  assert.ok(masks.every((row, i) => i === 6 || row.identityMasked !== row.identity));
  assert.equal(masks[6].identityMasked, 'sk-…1638');
  assert.notEqual(masks[3].identityMasked, masks[4].identityMasked);
});

test('spans 路由、辅助版本切换、pool 与归零重置券分流', () => {
  const provider = 'codex';
  const accounts = [row(provider, 'a')];
  const fileQuotas = { first: { quota: card(provider, [window('图像窗'), window('7 days')], { resets: { count: 4 } }),
    spans: [{ aside: true, model: 'Image' }, { span: 604800000000000 }] } };
  const gatewayQuotas = [card(provider, [window('7 days', { aside: true }), window('5 hours')],
    { readAt: stamp(), pool: '共享池', resets: { count: 0 } })];
  const [a] = mergeAccounts({ accounts, fileQuotas, gatewayQuotas }, epoch);
  assert.deepEqual(a.windows.map(w => w.name), ['5 hours']);
  assert.deepEqual(a.tags.map(t => t.name).sort(), ['7 days', '图像窗'].sort());
  assert.equal(a.windows[0].scope.pool, '共享池');
});

test('窗口分开报告陈旧与时钟异常，回填采用较新的历史来源', () => {
  const accounts = [row('codex', 'a')];
  const history = (name, at) => ({ name, points: [{ at, left: 61, resetsAt: stamp(27 * hour) }] });
  const data = { accounts, gatewayQuotas: [card('codex', [
    window('5 hours'), window('7 days', { readAt: stamp(-4 * hour) }), window('Future', { readAt: stamp(dayMs) })])],
    gatewayHistory: [{ provider: 'codex', user, lines: [history('Gateway only', stamp(-5 * minute)), history('Newest', stamp(-9 * minute))] }],
    fileHistory: [{ provider: 'codex', user, lines: [history('Newest', stamp(-7 * minute))] }] };
  const [a] = snapshot(data).snapshot.accounts;
  assert.equal(a.freshness.status, 'partial-stale');
  assert.equal(a.windows.find(w => w.name === '7 days').freshness.status, 'stale');
  assert.equal(a.windows.find(w => w.name === 'Future').freshness.status, 'clock-skew');
  assert.equal(a.windows.find(w => w.name === 'Gateway only').source, 'gateway');
  assert.equal(a.windows.find(w => w.name === 'Newest').source, 'file');
});

test('来源结构校验保留有效局部记录，并区分合法空结果', () => {
  assert.throws(() => validateQuotaData({ data: {} }, 'quotas'), /结构/);
  assert.throws(() => validateQuotaData([], 'quotaFile'), /结构/);
  assert.deepEqual(validateQuotaData({ data: [] }, 'accounts'), { data: [], invalid: 0 });
  const checked = validateQuotaData({ data: [card('codex', [window(), null]), { provider: 'x', windows: {} }] }, 'quotas');
  assert.equal(checked.invalid, 2);
  assert.equal(checked.data[0].windows.length, 1);
});

test('投射从轨道标记出发，耗尽点在前方；行环和告警取最严重结果', () => {
  const reset = epoch + 2 * hour, empty = epoch + 30 * minute;
  const geometry = projectionGeometry({ start: 30, width: 900, span: 18000, reset, empty, now: epoch });
  assert.ok(geometry.width > 0);
  assert.equal(geometry.left, 30 + 900 * locateWindow({ period: '5h', resetsAt: reset }, epoch, 18000).position);
  assert.ok(geometry.left < geometry.end);
  assert.equal(projectionGeometry({ start: 30, width: 900, span: 18000, reset, empty: reset, now: epoch }), undefined);
  const week = { id: 'week', remainingPct: 24, pace: { status: 'on-track' } };
  const short = { id: '5h', remainingPct: 0, pace: { status: 'exhausted' } };
  const account = { on: true, windows: [week, short] };
  assert.equal(worstWindow(rowWindows(account, { primary: 'week', overviewWindows: ['5h', 'week'] }), account), short);
  assert.equal(worstWindow(rowWindows(account, { primary: 'week', secondary: ['5h'] }), account), short);
  assert.equal(isUrgent(short, account), true);
  assert.equal(isUrgent(short, { ...account, on: false }), false);
});

test('窗口、辅助字段与非常规周期名称统一中文化', () => {
  const names = [
    ['5 hours', '5h', '5小时'], ['7 days', 'week', '每周'], ['Weekly', 'week', '每周'], ['Daily', 'day', '每日'],
    ['Monthly', 'month', '每月'], ['14 days', 'span:14d', '每 14 天'], ['Image generation', null, '生图（辅助）'],
    ['Monthly extra usage', 'month', '每月额外用量'], ['Spend this week', 'week', '本周花费'],
    ['Tokens this week', 'week', '本周 Token'], ['7 days (Opus)', 'week', '每周 · Opus']
  ];
  for (const [name, period, expected] of names) assert.equal(windowName({ name, period }), expected);
  assert.equal(windowName({ scope: { pool: 'GLM-5.3' } }), 'GLM-5.3');
  assert.equal(periodTitle('span:2h'), '每 2 小时');
});




test('离线重启经过缺失、截断、合法空和部分恢复仍保留账号与最后好读数', async t => {
  const directory = await temp(t);
  const stateDir = join(directory, 'cache');
  const accounts = [row('claude', 'a', { on: false }), row('codex', 'b'), row('zcode', 'c')];
  const base = card('claude', [window('7 days', { resetsAt: stamp(2 * hour) })]);
  await writeFile(join(directory, 'quotas.json'), JSON.stringify({ one: base }));
  let now = epoch, online = true, malformed = false;
  const read = value => async () => { if (!online) throw Error('offline'); return structuredClone(value); };
  const gateway = gatewayStub({ accounts: read({ data: accounts }), history: read({ data: [] }),
    quotas: async () => read(malformed ? { data: {} } : { data: [card('codex', [window()])] })(),
    usage: read({ rows: [{ t: stamp(-1000), rid: 'boot-test', provider: 'codex', in: 20, out: 100 }] }) });
  let engine;
  async function boot() {
    engine = createEngine({ directory, stateDir, readOnly: true, now: () => now, gateway, claude: claudeStub() });
    engine.start();
    engine.updateMode('active');
  }
  try {
    await boot();
    await eventually(() => state(engine).accounts.length === 3 && state(engine).speed.totalTpm5 > 0, '未写入有效快照');
    const prior = snapAccount(engine, 'claude');
    await engine.close();
    now += 7 * hour;
    online = false;
    const q = join(directory, 'quotas.json');
    await unlink(q);
    for (const content of [undefined, '{', JSON.stringify({ one: { ...base, windows: {} } }), '{}',
      JSON.stringify({ one: { ...base, readAt: stamp(-30 * minute) } })]) {
      if (content !== undefined) await writeFile(q, content);
      await boot();
      assert.equal(state(engine).accounts.length, 3, '离线首屏应有三账号');
      await eventually(() => state(engine).health.sources.accounts?.status === 'failed', '未记录网关离线');
      assert.equal(state(engine).accounts.length, 3);
      assert.equal(state(engine).speed.totalTpm5, 0);
      const restored = snapAccount(engine, 'claude');
      assert.equal(restored.on, false);
      assert.equal(restored.key, prior.key);
      assert.equal(restored.windows[0].readAt, prior.windows[0].readAt);
      assert.equal(restored.windows[0].freshness.status, 'expired-pending');
      await engine.close();
    }
    online = true;
    malformed = true;
    await boot();
    await eventually(() => state(engine).health.sources.accounts?.ok && state(engine).health.sources.quotas?.status === 'failed', '未报告单来源坏数据');
    assert.equal(snapAccount(engine, 'codex').windows.length, 1);
    assert.equal(JSON.parse(await readFile(join(stateDir, 'last-good-snapshot.json'), 'utf8')).accounts.length, 3);
  } finally { await engine?.close(); }
});

test('有效空目录可确认移除，局部目录错误不能确认移除', async t => {
  const directory = await temp(t);
  let now = epoch, mode = 0;
  const gateway = gatewayStub({ accounts: async () => ({ data: mode === 0 ? [row('codex', 'a'), row('zcode', 'b')] :
    mode === 1 ? [row('codex', 'a'), { provider: 'zcode', on: 'bad' }] : [] }) });
  const engine = createEngine({ directory, now: () => now, gateway, claude: claudeStub(), readOnly: true });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => state(engine).accounts.length === 2, '未读到目录');
    mode = 1; now += 61000;
    await eventually(() => state(engine).health.sources.accounts.status === 'partial', '目录未进入部分状态');
    assert.equal(state(engine).accounts.length, 2);
    mode = 2; now += 61000;
    await eventually(() => state(engine).health.directory === 'confirmed', '目录未恢复');
    assert.equal(state(engine).accounts.length, 0);
  } finally { await engine.close(); }
});

test('普通报告只在活跃与明确允许时读取，并按 5 分钟节流', async t => {
  const directory = await temp(t);
  const settings = join(directory, 'settings.json');
  await writeFile(settings, '{"quotaReads":"asked"}');
  let now = epoch, calls = 0;
  const p = 'remote-magpie';
  const gateway = gatewayStub({ accounts: async () => ({ data: [keyRow(p, 'k', '预算')] }),
    report: async () => { calls++; return { data: [report(p, '预算', [window('Spend this week')])] }; } });
  const engine = createEngine({ directory, now: () => now, gateway, claude: claudeStub(), readOnly: true });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => state(engine).health.quotaReads === 'asked' && state(engine).accounts.length === 1, '读取设置失败');
    assert.equal(calls, 0);
    engine.updateMode('hidden');
    await writeFile(settings, '{"quotaReads":"auto"}');
    await eventually(() => state(engine).health.quotaReads === 'auto', '未恢复允许自动读');
    assert.equal(calls, 0);
    engine.updateMode('active');
    await eventually(() => snapAccount(engine, p)?.windows.length === 1, '报告没有补入远端 Key');
    assert.equal(calls, 1);
    now += 5 * minute - 1;
    engine.updateMode('idle'); engine.updateMode('active');
    await wait(80);
    assert.equal(calls, 1);
    now++;
    await eventually(() => calls === 2, '未在合法冷却之后补读');
  } finally { await engine.close(); }
});

test('自动补读缺窗、三个订阅与三个 Key、跨启动冷却与手动边界', async () => {
  const account = { on: true, vendor: 'anthropic', windows: [], missingSince: epoch };
  const input = { mode: 'active', quotaReads: 'auto', accounts: [account] };
  assert.equal(canAutoRefresh({ ...input, now: epoch + 10 * minute - 1 }), false);
  assert.equal(canAutoRefresh({ ...input, now: epoch + 10 * minute }), true);
  assert.equal(canAutoRefresh({ ...input, now: epoch + 10 * minute, ready: false }), false);
  assert.equal(refreshInterval(Array(3).fill({ ...account, kind: 'subscription' })), 30 * minute);
  assert.equal(refreshInterval(Array(3).fill({ ...account, kind: 'key' })), 15 * minute);
  let clock = epoch, initial, calls = 0;
  const newRefresh = () => createRefresh(() => { calls++; }, { now: () => clock, initial, save: async attempt => { initial = attempt; } });
  assert.equal(newRefresh().request().started, true);
  await wait(0);
  assert.equal(calls, 1);
  clock += 29999;
  const r = newRefresh();
  assert.equal(r.request().started, false);
  assert.equal(r.health().nextAllowedAt, stamp(30000));
  clock++;
  assert.equal(r.request().started, true);
  await wait(0);
  assert.equal(calls, 2);
});

test('设置失效暂停后台外发，初次缺读数超十分钟后补读', async t => {
  const directory = await temp(t);
  const file = join(directory, 'settings.json');
  let now = epoch, refreshed = 0;
  const engine = createEngine({ directory, now: () => now, claude: claudeStub(),
    gateway: gatewayStub({ accounts: async () => ({ data: [row('codex', 'a')] }), refresh: async () => { refreshed++; } }) });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => state(engine).health.quotaReads === 'auto' && snapAccount(engine, 'codex'), '未取得账号和设置');
    await writeFile(file, '{');
    await eventually(() => state(engine).health.quotaReads === 'unknown', '坏设置仍保留旧授权');
    now += 11 * minute;
    await wait(2200);
    assert.equal(refreshed, 0);
    await writeFile(file, '{}');
    await eventually(() => refreshed === 1, '有效设置恢复后仍未补读');
  } finally { await engine.close(); }
});

async function api(server) {
  const origin = 'http://127.0.0.1:' + server.port;
  const html = await new Promise((resolve, reject) => get(origin, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' } }, res => {
    let value = '';
    res.setEncoding('utf8');
    res.on('data', part => { value += part; });
    res.on('end', () => resolve(value));
  }).on('error', reject));
  const key = html.match(/name="usage-left-key" content="([^"]+)"/)?.[1];
  const request = (name, value) => fetch(origin + '/api/' + name, { method: value === undefined ? 'GET' : 'POST',
    headers: { 'x-usage-left-key': key }, body: value === undefined ? undefined : JSON.stringify(value) }).then(r => r.json());
  return request;
}
test('HTTP 行刷新只发送已定位的 provider/user，未匹配与歧义无外发，顶栏才全局', async t => {
  const directory = await temp(t);
  const p = 'remote-magpie';
  const calls = [];
  const wire = createGateway({ base: 'http://localhost', request: async (url, request) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, method: request.method, provider: parsed.searchParams.get('provider'),
      userMatched: parsed.searchParams.get('user') === user });
    if (request.method === 'POST') return new Response(null, { status: 204 });
    if (parsed.pathname.endsWith('/accounts')) return Response.json({ data: [row('codex', 'a'), keyRow(p, 'k', '另一个')] });
    if (parsed.pathname.endsWith('/quotas')) return Response.json({ data: [card('codex', [window()]),
      ...(parsed.search ? [] : [report(p, '待匹配', [window()])])] });
    if (parsed.pathname.endsWith('/requests')) return Response.json({ rows: [] });
    return Response.json({ data: [] });
  } });
  const first = await startServer({ port: 0, config: directory, gateway: wire, claude: claudeStub() });
  try {
    const call = await api(first);
    let data;
    const end = performance.now() + 4000;
    do { data = await call('snapshot'); if (data.accounts.length) break; await wait(30); } while (performance.now() < end);
    assert.equal(data.accounts.length, 2);
    const key = data.accounts.find(a => a.providers.includes('codex')).key;
    assert.equal((await call('refresh', { account: '未知' })).started, false);
    assert.equal((await call('refresh', { account: data.accounts.find(a => a.kind === 'key').key })).started, false);
    assert.equal((await call('refresh', { account: key })).started, true);
    assert.equal((await call('refresh', {})).started, false);
    await eventually(() => calls.some(c => c.method === 'POST'), '未发送定向刷新');
    assert.deepEqual(calls.filter(c => c.method === 'POST'), [{ path: '/v1/magpie/quotas/refresh', method: 'POST',
      provider: 'codex', userMatched: true }]);
  } finally { await first.close(); }
  const second = await startServer({ port: 0, config: directory, stateDir: join(directory, 'global'), gateway: wire, claude: claudeStub() });
  try {
    const call = await api(second);
    assert.equal((await call('refresh', {})).started, true);
    await eventually(() => calls.filter(c => c.method === 'POST').length === 2, '未发送全局刷新');
    assert.equal(calls.filter(c => c.method === 'POST')[1].provider, null);
  } finally { await second.close(); }
});



test('直读资格兼顾缓存目录、唯一身份、同身份多 plan 和不同 id', () => {
  const a = row('claude', 'a', { on: false });
  const accountList = (accounts = [a]) => mergeAccounts({ accounts }, epoch);
  assert.equal(selectDirectAccount(accountList(), { email: user, directoryReady: false }), undefined);
  assert.equal(selectDirectAccount(accountList(), { email: addr('other'), directoryReady: true }), undefined);
  assert.equal(selectDirectAccount(accountList(), { email: user, directoryReady: true }).id, 'a');
  for (const plan of ['pro', 'max']) {
    const accounts = accountList([a, row('claude', 'b', { plan })]);
    assert.equal(selectDirectAccount(accounts, { email: user, directoryReady: true }), undefined);
  }
});

test('asked 禁止后台直读，手动刷新可读，关闭厂商或更换登录时丢弃在途结果', async t => {
  const directory = await temp(t);
  await writeFile(join(directory, 'settings.json'), '{"quotaReads":"asked"}');
  const stateDir = join(directory, 'state');
  let login = user;
  const gateway = gatewayStub({ accounts: async () => ({ data: [row('claude', 'c', { on: false })] }) });
  const [a] = snapshot({ accounts: [row('claude', 'c', { on: false })] }).snapshot.accounts;
  let finish, calls = 0;
  const claude = claudeStub({ email: async () => login, usage: () => new Promise(resolve => { calls++; finish = resolve; }) });
  const engine = createEngine({ directory, stateDir, claude, gateway });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => snapAccount(engine, 'claude')?.directRead?.enabled, '默认未开启本机直读');
    await wait(300);
    assert.equal(calls, 0, 'asked 下后台读取不应调用厂商');
    assert.equal(engine.refresh({ account: a.key, source: 'direct' }).started, true);
    await eventually(() => calls === 1, '手动请求未读取');
    await engine.setConfig({ directVendor: 'claude', directEnabled: false });
    assert.deepEqual(engine.config().directOff, ['claude']);
    finish({ status: 'success', windows: [window()], lastAt: stamp() });
    await eventually(() => !state(engine).health.refresh.running, '未结束刷新');
    assert.equal(snapAccount(engine, 'claude').windows.length, 0);
    assert.equal(snapAccount(engine, 'claude').directRead.enabled, false);
    assert.equal(engine.refresh({ account: a.key, source: 'direct' }).started, false);
  } finally { await engine.close(); }

  const restarted = createEngine({ directory, stateDir: join(directory, 'new-state'), claude, gateway });
  try {
    restarted.start(); restarted.updateMode('active');
    await eventually(() => snapAccount(restarted, 'claude')?.directRead?.enabled, '未找到直读入口');
    // Magpie 已关闭的账号，行内刷新改走本机直读。
    assert.equal(restarted.refresh({ account: a.key }).started, true);
    await eventually(() => calls === 2, '行内刷新未发起直读');
    login = addr('other');
    finish({ status: 'success', windows: [window()], lastAt: stamp() });
    await eventually(() => !state(restarted).health.refresh.running, '未结束刷新');
    assert.equal(snapAccount(restarted, 'claude').windows.length, 0);
  } finally { await restarted.close(); }
});

test('有一个主要窗口陈旧仍允许直读，并把 429 计入统一健康', async t => {
  const directory = await temp(t);
  const stateDir = join(directory, 'state');
  const accounts = [row('claude', 'c', { on: false })];
  let calls = 0;
  const claude = claudeStub({ email: async () => user, usage: async () => {
    calls++;
    return { status: 'failed', error: '本机直读已限流', nextAllowed: epoch + 30 * minute };
  } });
  const quotas = card('claude', [window('5 hours'), window('7 days', { readAt: stamp(-2 * hour) })]);
  const engine = createEngine({ directory, stateDir, now: () => epoch, claude,
    gateway: gatewayStub({ accounts: async () => ({ data: accounts }), quotas: async () => ({ data: [quotas] }) }) });
  try {
    engine.start();
    await eventually(() => state(engine).health.directory === 'confirmed' && snapAccount(engine, 'claude')?.windows.length === 2, '缺少原读数');
    engine.updateMode('active');
    await eventually(() => state(engine).health.sources['direct:claude']?.status === 'failed', '健康面板未收到直读失败');
    assert.equal(calls, 1);
    assert.equal(state(engine).health.sources['direct:claude'].lastOkAt, undefined);
    assert.equal(Date.parse(state(engine).health.sources['direct:claude'].backoffUntil), epoch + 30 * minute);
    assert.match(snapAccount(engine, 'claude').directRead.error, /限流/);
  } finally { await engine.close(); }
});

test('主要窗口都新鲜和同身份双席位均不会自动发请求', async t => {
  const directory = await temp(t);
  const accounts = [row('claude', 'c')];
  const stateDir = join(directory, 'state');
  let calls = 0, now = epoch;
  const claude = claudeStub({ email: async () => user, usage: async () => { calls++; return { status: 'failed', error: 'unexpected' }; } });
  const engine = createEngine({ directory, stateDir, now: () => now, claude,
    gateway: gatewayStub({ accounts: async () => ({ data: accounts }), quotas: async () => ({ data: [card('claude', [window('5 hours'), window()])] }) }) });
  try {
    engine.start();
    await eventually(() => state(engine).health.directory === 'confirmed' && snapAccount(engine, 'claude')?.windows.length === 2, '缺少目录读数');
    engine.updateMode('active');
    await eventually(() => state(engine).health.sources['direct:claude']?.lastError === 'Magpie 读数仍新鲜', '新鲜窗未跳过直读');
    assert.equal(calls, 0);
    accounts.push(row('claude', 'another', { plan: 'max' }));
    now += minute + 1000;
    await eventually(() => state(engine).accounts.length === 2 && state(engine).accounts.every(a => !a.directRead?.available), '新增席位后仍有直读资格');
    assert.equal(calls, 0);
  } finally { await engine.close(); }
});

test('直读缺失、畸形日期、401/403、令牌变化以及 500 返回对应状态', async () => {
  let expiresAt, calls = 0, token = '', status = 401;
  const local = createClaudeLocal({
    read: async () => JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } }),
    request: async () => { calls++; return new Response(null, { status }); }
  });
  assert.equal((await local.usage(epoch)).status, 'skipped');
  token = crypto.randomUUID();
  for (const invalid of [undefined, '9999', '明年', epoch - 1]) {
    expiresAt = invalid;
    assert.equal((await local.usage(epoch)).status, 'skipped');
  }
  assert.equal(calls, 0);
  expiresAt = epoch + hour;
  assert.equal((await local.usage(epoch)).status, 'failed');
  assert.equal((await local.usage(epoch)).status, 'skipped');
  token = crypto.randomUUID(); status = 403;
  assert.match((await local.usage(epoch)).error, /被拒绝/);
  token = crypto.randomUUID(); status = 500;
  assert.equal((await local.usage(epoch)).status, 'failed');
  assert.equal(calls, 3);
});

test('刷新结果无法确认时仍补读 kept，并将状态写入健康', async t => {
  const directory = await temp(t);
  let reads = 0;
  const gateway = gatewayStub({ accounts: async () => ({ data: [row('codex', 'a')] }),
    quotas: async () => { reads++; return { data: [card('codex', [window()])] }; },
    refresh: async () => { throw Error('刷新结果未确认，已重新检查保留读数'); } });
  const engine = createEngine({ directory, gateway, claude: claudeStub() });
  try {
    engine.start();
    await eventually(() => snapAccount(engine, 'codex')?.windows.length === 1, '缺少基础读数');
    assert.equal(engine.refresh({ account: snapAccount(engine, 'codex').key }).started, true);
    await eventually(() => state(engine).health.refresh.lastError?.includes('未确认') && reads >= 2, '超时刷新未补读');
  } finally { await engine.close(); }
});

test('SSE 速度跨源别名去重，并保留超过明细期限的账号最后活动', () => {
  const config = defaults;
  const { merged } = snapshot({ accounts: [row('codex', 'a')] }, config);
  const common = { t: stamp(-1000), in: 100, out: 50, provider: 'codex', providerAccount: 'codex/a' };
  const rows = mergeUsage([], [{ ...common, response_id: 'uno', rid: 'dos', route_id: 'tres' },
    { ...common, rid: 'dos' }, { ...common, route_id: 'tres' }], epoch);
  assert.equal(rows.length, 1);
  const activity = new Map();
  assert.equal(computeSpeed(rows, merged, epoch, activity).total.totalTpm1, 150);
  const future = epoch + 100 * minute;
  const speed = computeSpeed(mergeUsage(rows, [], future), merged, future, activity);
  assert.equal(speed.total.totalTpm5, 0);
  assert.equal(speed.byAccount.get(merged[0].key).lastAt, epoch - 1000);
  assert.equal(computeSpeed([], merged, epoch + 181 * minute, activity).byAccount.get(merged[0].key).lastAt, undefined);
});

test('尾读识别保留半行的覆盖、先截断后变长以及轮换，统计坏行', async t => {
  const dir = await temp(t);
  const path = join(dir, 'usage.jsonl');
  const tail = usageTail(path);
  assert.deepEqual(await tail.read(), []);
  assert.equal(tail.health().missing, true);
  await writeFile(path, '{"row":1}\n{"half":');
  assert.deepEqual(await tail.read(), [{ row: 1 }]);
  await writeFile(path, '{"new":22}\ninvalid\n{"another":2}\n');
  assert.deepEqual(await tail.read(), [{ new: 22 }, { another: 2 }]);
  assert.equal(tail.health().invalid, 1);
  assert.equal(tail.health().lag, 0);
  await rename(path, path + '.old');
  await writeFile(path, '{"rotated":true}\n');
  assert.deepEqual(await tail.read(), [{ rotated: true }]);
});

test('采集中 invalidation 完成后补读，墙钟回拨不延迟下一次', async () => {
  let mono = 0, now = epoch, finish, calls = 0;
  const scheduler = createScheduler({ quotas: () => {
    calls++;
    if (calls === 1) return new Promise(resolve => { finish = resolve; });
  } }, { now: () => now, clock: () => mono });
  try {
    scheduler.setMode('active');
    await wait(0);
    scheduler.invalidate(['quotas']);
    assert.equal(calls, 1);
    finish();
    await eventually(() => calls === 2, '运行中的 invalidation 丢失');
    now -= hour;
    mono += 15000;
    scheduler.tick();
    await eventually(() => calls === 3, '墙钟回拨阻断了采集');
  } finally { scheduler.close(); }
});




test('长时间无客户端后限制回填页数，达到容量时标注速度缺样', async t => {
  const directory = await temp(t);
  let now = epoch, saturated = false;
  const calls = [];
  const gateway = gatewayStub({ usage: async (limit, offset) => {
    calls.push({ limit, offset });
    return { rows: saturated ? Array.from({ length: limit }, (_, i) => ({ t: stamp(10 * minute - i),
      provider: 'codex', rid: 'backfill-' + (offset + i), out: 1 })) : [] };
  } });
  const engine = createEngine({ directory, now: () => now, readOnly: true, gateway, claude: claudeStub() });
  try {
    engine.start();
    await wait(550);
    assert.equal(calls.length, 0);
    engine.updateMode('active');
    await eventually(() => calls.length === 1, '首个活跃客户端未请求回填');
    engine.updateMode('hidden');
    engine.updateMode('none');
    now += 10 * minute;
    saturated = true;
    engine.updateMode('active');
    await eventually(() => state(engine).health.usageGap, '未标注有界回填后的缺样');
    assert.deepEqual(calls.slice(1).map(c => c.offset), [0, 250, 500, 750]);
    assert.ok(state(engine).speed.totalTpm5 > 0);
  } finally { await engine.close(); }
});

test('固定额度输入只发送一次业务快照，健康和速度可独立更新', async t => {
  const directory = await temp(t);
  let wall = epoch, ticks = 0, total = 0;
  const events = [];
  const gateway = gatewayStub({ accounts: async () => ({ data: [row('codex', 'a')] }),
    quotas: async () => ({ data: [card('codex', [window('7 days', { used: 0 })])] }),
    usage: async () => ({ rows: total ? [{ t: stamp(), provider: 'codex', out: total, rid: 'stable' }] : [] }) });
  const engine = createEngine({ directory, now: () => wall, clock: () => ticks, readOnly: true, gateway, claude: claudeStub(),
    emit: (type, value) => events.push({ type, value }) });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => snapAccount(engine, 'codex')?.windows.length, '初次额度快照未发布');
    events.length = 0;
    total = 350; wall += 16000; ticks += 16000;
    await eventually(() => events.some(e => e.type === 'speed' && e.value.totalTpm5 === 70), '仅速度变化未产生增量');
    assert.equal(events.filter(e => e.type === 'snapshot').length, 0);
    await writeFile(join(directory, 'settings.json'), '{');
    await eventually(() => events.some(e => e.type === 'health' && e.value.quotaReads === 'unknown'), '健康变化未独立发布');
    assert.equal(events.filter(e => e.type === 'snapshot').length, 0);
  } finally { await engine.close(); }
});

test('墙钟异常时暂停自动外发，即使仍有陈旧窗口和有效设置', async t => {
  const directory = await temp(t);
  let now = epoch, clock = 0, requests = 0;
  const p = 'remote-magpie';
  const gateway = gatewayStub({
    accounts: async () => ({ data: [row('codex', 'a'), keyRow(p, 'k', '预算')] }),
    quotas: async () => ({ data: [card('codex', [window()], { readAt: stamp(-hour) })] }),
    report: async () => { requests++; return { data: [] }; }, refresh: async () => { requests++; }
  });
  const engine = createEngine({ directory, now: () => now, clock: () => clock, gateway, claude: claudeStub() });
  try {
    engine.start();
    await eventually(() => state(engine).health.directory === 'confirmed' && state(engine).health.quotaReads === 'auto', '初始设置未读取');
    now += 2 * hour;
    engine.updateMode('active');
    await eventually(() => state(engine).health.clockSkew, '未检测到非单调墙钟');
    await wait(1800);
    assert.equal(requests, 0);
  } finally { await engine.close(); }
});

