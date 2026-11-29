import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spans, classifyPeriod, spanSeconds } from '../lib/core/periods.mjs';
import { allocateSubscripts, dedupeAccounts, digest, identityBase } from '../lib/core/dedupe.mjs';
import { buildSnapshot, mergeAccounts } from '../lib/core/merge.mjs';
import { computePace } from '../lib/core/pace.mjs';
import { computeSpeed, mergeUsage } from '../lib/core/speed.mjs';
import { layoutTrack, locateWindow, creditPosition } from '../lib/core/track.mjs';
import { readFixture } from '../lib/fixture.mjs';
import { defaults, validateConfig } from '../lib/store.mjs';

const now = Date.parse('2026-11-28T04:41:00Z');
const hour = 3600000;
const date = h => new Date(now + h * hour).toISOString();
const fixture = async name => readFixture(new URL('fixtures/' + name + '.json', import.meta.url), now);
const fakeAccount = (provider, id, options = {}) => ({
  ...identityBase({ provider, id, user: '{{EMAIL_same}}', plan: 'pro' }),
  kind: 'subscription', on: true, pins: [provider + '/' + id], origins: [provider], providers: [provider], windows: [], tags: [], ...options
});
const quota = (hours, left, other = {}) => ({
  id: '5h:5 hours', period: '5h', spanSec: spans['5h'], remainingPct: left,
  resetsAt: hours == null ? undefined : date(hours), readAt: date(-.02), ...other
});

test('纳秒、秒与窗口名按顺序识别周期', () => {
  assert.equal(spanSeconds(18000000000000), 18000);
  assert.equal(spanSeconds(604800), 604800);
  assert.deepEqual(classifyPeriod({ span: 86400000000000, name: '7 days' }), { period: 'day', spanSec: 86400 });
  assert.equal(classifyPeriod({ name: 'Spend this week' }).period, 'week');
  assert.equal(classifyPeriod({ name: 'Monthly', resetsAt: date(1), balance: 42 }).period, 'month');
  assert.equal(classifyPeriod({ name: 'Monthly', balance: 42 }).period, 'credits');
});
test('周期容差、历史重置间隔与非常规跨度', () => {
  assert.equal(classifyPeriod({ span: 19800 }).period, '5h');
  assert.equal(classifyPeriod({ span: 27 * 86400 }).period, 'month');
  assert.equal(classifyPeriod({ span: 14 * 86400 }).period, 'span:14d');
  assert.equal(classifyPeriod({ name: 'GLM' }, [{ resetsAt: date(0) }, { resetsAt: date(24) }]).period, 'day');
});

test('同 provider 同邮箱的多个 id 保持独立', () => {
  const results = dedupeAccounts([fakeAccount('codex', 'a'), fakeAccount('codex', 'b'), fakeAccount('remote/codex', 'c')]);
  assert.equal(results.length, 3);
  assert.equal(new Set(results.map(a => a.key)).size, 3);
});
test('远端级联解析叶子并记录完整路径', () => {
  const [a] = dedupeAccounts([fakeAccount('m2/m1/codex', 'a')]);
  assert.equal(a.vendor, 'openai');
  assert.deepEqual(a.via, ['m2', 'm1']);
  assert.deepEqual(a.providers, ['m2/m1/codex']);
});
test('远端限额只有可验证的标签才并入裸 Key，下游订阅仍独立', () => {
  const provider = 'remote-magpie';
  const results = mergeAccounts({ accounts: [{ provider, id: 'a', kind: 'key', label: '团队 Key', on: true }],
    report: [{ provider: provider + '/~keys', user: '团队 Key', windows: [{ name: 'Spend this week', remaining: 25 }] }],
    gatewayQuotas: [{ provider: provider + '/codex', id: 'c', user: 'demo', windows: [] }] }, now);
  assert.equal(results.length, 2);
  const key = results.find(a => a.kind === 'key');
  assert.equal(key.vendor, 'magpie');
  assert.equal(key.pins.length, 1);
  assert.equal(key.windows[0].remainingPct, 25);
});
test('同商多个独立 Key 不合并', () => {
  assert.equal(dedupeAccounts(['a', 'b'].map(id => fakeAccount('codex', id, { kind: 'key' }))).length, 2);
});
test('跨路径仅在重置时间差不超过 300 秒时合并，并保留来源', () => {
  const local = fakeAccount('codex', 'a', { windows: [quota(1, 25)] });
  const remote = h => fakeAccount('remote/codex', 'a', { windows: [quota(h, 20)] });
  const ok = dedupeAccounts([local, remote(1 + 300 / 3600)]);
  assert.equal(ok.length, 1);
  assert.deepEqual(ok[0].providers, ['codex', 'remote/codex']);
  assert.equal(dedupeAccounts([local, remote(1 + 301 / 3600)]).length, 2);
});
test('账号下标持久保留空号，单账号可隐藏编号', () => {
  const a = { ...fakeAccount('codex', 'a'), key: 'a' };
  const b = { ...fakeAccount('codex', 'b'), key: 'b' };
  const first = allocateSubscripts([a, b], defaults);
  const second = allocateSubscripts([{ ...a, key: 'c' }], { ...defaults, subscripts: first.subscripts });
  assert.deepEqual(first.accounts.map(a => a.subscript), [1, 2]);
  assert.equal(second.accounts[0].subscript, 3);
  assert.equal(second.accounts[0].showSubscript, false);
});

test('底板保留关闭账号，网关叠加窗口并过滤辅助窗，直读取最新', () => {
  const user = '{{EMAIL_test}}';
  const q = (h, remaining) => ({ provider: 'claude', user, readAt: date(h), windows: [{ name: '7 days', remaining, resetsAt: date(8) }] });
  const data = {
    accounts: { data: [{ provider: 'claude', id: 'a', user, kind: 'account', on: false }] },
    fileQuotas: { ['claude/' + user]: { quota: { ...q(-25, 65), windows: [...q(-25, 65).windows, { name: '5 hours', used: 50, resetsAt: date(-15) }] }, spans: [{ span: 604800000000000 }] } },
    gatewayQuotas: { data: [{ ...q(-.2, 55), windows: [...q(-.2, 55).windows, { name: 'image', text: true }, { name: 'aside', aside: true }] }] },
    direct: q(-.01, 25)
  };
  const [a] = mergeAccounts(data, now, { email: user, available: true, enabled: true });
  assert.equal(a.on, false);
  assert.equal(a.windows.length, 2);
  assert.equal(a.windows.find(w => w.period === '5h').source, 'file');
  assert.equal(a.windows.find(w => w.period === 'week').source, 'direct:claude');
  assert.equal(a.windows.find(w => w.period === 'week').remainingPct, 25);
  assert.equal(a.tags.length, 2);
  assert.equal(a.directRead.enabled, true);
});
test('近同时读取优先本机', () => {
  const a = fakeAccount('codex', 'a', { windows: [quota(1, 25, { local: true, source: 'file', readAt: date(-30 / 3600) })] });
  const b = fakeAccount('remote/codex', 'b', { windows: [quota(1, 20, { local: false, source: 'gateway', readAt: date(-5 / 3600) })] });
  assert.equal(dedupeAccounts([a, b])[0].windows[0].remainingPct, 25);
});

const states = [
  ['unknown', quota(2, undefined)], ['expired-pending', quota(-.1, 50)], ['idle', quota(null, 100)],
  ['exhausted', quota(2, .49)], ['critical', quota(2, 8)], ['fast', quota(3, 45)],
  ['slow', quota(2, 72)], ['on-track', quota(2, 42)]
];
for (const [state, w] of states) test('节奏状态 ' + state, () => assert.equal(computePace(w, now).status, state));
test('停手衰减，当前周期内的斜率优先于 token 换算', () => {
  const w = quota(3, 35, { trail: [{ at: date(-1), left: 70 }, { at: date(-.4), left: 57 }, { at: date(-.05), left: 35 }], holdTokens: 10000 });
  const pace = computePace(w, now, { tpm15: 400, lastAt: now });
  assert.equal(pace.status, 'critical');
  assert.equal(pace.fromSpeed, false);
  assert.ok(pace.burnPctPerHour > 30);
  assert.ok(pace.emptyAt);
  const later = computePace(w, now + .4 * hour);
  assert.equal(later.active, false);
  assert.equal(later.burnPctPerHour, 0);
  assert.equal(later.emptyAt, undefined);
});
test('样本稀疏换算用 holds.tokens 并遵守净口径', () => {
  const pace = computePace(quota(2, 48, { holdTokens: 120000 }), now, { lastAt: now, tpm15: 1000 });
  assert.equal(pace.burnPctPerHour, 50);
  assert.equal(pace.fromSpeed, true);
  assert.equal(pace.expectedPct, 40);
});

const req = (rid, other = {}) => ({ rid, t: date(-.01), model: 'claude-opus', provider: 'session-unknown', in: 10, out: 100,
  ms: 1000, cache_read: 500, cache_write: 400, reasoning: 30, ...other });
const account = (key, vendor = 'anthropic', on = true, served) => ({
  key, vendor, on, lastServedAt: served, pins: ['claude/' + key], providers: ['claude']
});
test('用量噪声过滤、跨源去重和 70 分钟上限', () => {
  const raw = [req('a'), req('a', { provider: 'claude', providerAccount: 'claude/a' }), req('b', { source: 'probe' }),
    req('c', { source: 'mcp' }), req('d', { kind: 'model_list' }), req('e', { kind: 'provider_test' }),
    req('f', { in: 0, out: 0, cache_read: 0, cache_write: 0 }), req('old', { t: date(-2) })];
  const rows = mergeUsage([], raw, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, 'claude/a');
  assert.equal(mergeUsage(rows, [], now + 71 * 60000).length, 0);
});
test('输入加输出、缓存分计、近一分钟和五分钟、出字速度口径', () => {
  const rows = mergeUsage([], [req('d', { ttft_ms: 500 })], now);
  const { total, byAccount } = computeSpeed(rows, [account('a')], now);
  const a = byAccount.get('a');
  assert.deepEqual([a.tpm1, a.tpm5, a.cacheRead, a.cacheWrite, a.outTps, a.ttftMs, a.floorTps], [110, 22, 500, 400, 200, 500, undefined]);
  assert.equal(total.series60[59], 110);
  const floor = computeSpeed(mergeUsage([], [req('e')], now), [account('a')], now).byAccount.get('a');
  assert.deepEqual([floor.outTps, floor.floorTps], [undefined, 100]);
});
test('显式 providerAccount 精确归属', () => {
  const rows = mergeUsage([], [req('a', { provider: 'claude', providerAccount: 'claude/b' })], now);
  const speed = computeSpeed(rows, [account('a'), account('b')], now);
  assert.equal(speed.byAccount.get('b').attributed, 'exact');
  assert.equal(speed.byAccount.get('a').tpm1, 0);
});
test('单账号、唯一启用和最近服务账号推断归属', () => {
  const rows = mergeUsage([], [req('a', { agent: 'codex' })], now);
  for (const accounts of [[account('a', 'anthropic', false)], [account('a'), account('b', 'anthropic', false)],
    [account('a', 'anthropic', true, date(-.1)), account('b')]]) {
    assert.equal(computeSpeed(rows, accounts, now).byAccount.get('a').attributed, 'inferred');
  }
});
test('多个活跃账号进未归属；无账号只进顶栏', () => {
  const rows = mergeUsage([], [req('a'), req('b', { model: 'grok-4' })], now);
  const { byAccount, total } = computeSpeed(rows, [account('a'), account('b')], now);
  assert.equal(byAccount.get('a').tpm1 + byAccount.get('b').tpm1, 0);
  assert.equal(total.totalTpm1, 220);
  assert.deepEqual(total.unattributed.map(g => g.scope), ['account', 'top']);
});

const snap = data => buildSnapshot(data, { now, bootId: 'test', build: '1', config: { ...defaults, ...data.config }, prefs: {}, health: {},
  rows: mergeUsage([], data.usage?.rows || [], now), directStatus: data.directStatus }).snapshot;
test('5 个账号自动进入每周主赛道，5h 和周额度同行', async () => {
  const s = snap(await fixture('single-5'));
  assert.equal(s.accounts.length, 5);
  assert.equal(s.mode, 'single');
  assert.equal(s.lanes[0].period, 'week');
  assert.ok(s.lanes[0].rows.every(r => r.overviewWindows.length === 2));
});
test('15 账号混周期，按周期合并子窗并保持编号', async () => {
  const data = await fixture('lanes-15');
  const s = snap({ ...data, config: { ...data.config, view: 'lanes' } });
  assert.equal(s.accounts.length, 15);
  assert.equal(s.mode, 'lanes');
  assert.ok(s.lanes.every(l => l.kind === 'auto'));
  assert.deepEqual(new Set(s.lanes.map(l => l.period)), new Set(['5h', 'day', 'week', 'month', 'credits', 'span:14d']));
  const weekly = s.lanes.find(l => l.id === 'auto:week');
  const opus = weekly.rows.find(r => r.primary.includes('opus'));
  assert.equal(opus.secondary.length, 1);
  assert.equal(new Set(weekly.rows.map(r => r.account)).size, weekly.rows.length);
  assert.ok(s.lanes.find(l => l.period === 'credits').rows.length >= 2);
});
test('脱敏真实样例完整保留四账号与 ZCode 历史读数', { skip: !existsSync(new URL('fixtures/magpie-redacted.json', import.meta.url)) && '样例不随仓库发布' }, async () => {
  const s = snap(await fixture('magpie-redacted'));
  assert.equal(s.accounts.length, 4);
  const z = s.accounts.find(a => a.providers.includes('zcode'));
  assert.equal(z.freshness.status, 'off');
  assert.ok(z.windows.some(w => ['file', 'gateway'].includes(w.source) && w.remainingPct != null));
});
test('收藏校验只加入包含同周期的账号，旧成员和锁定周期保留', () => {
  const wa = 'openai:acct:' + digest('weekly'), da = 'zhipu:acct:' + digest('daily');
  const accounts = [{ key: wa, windows: [{ period: 'week' }] }, { key: da, windows: [{ period: 'day' }] }];
  const old = { ...defaults, favoriteLanes: [{ id: 'lane', title: '收藏', period: 'week', members: ['old'] }] };
  const next = validateConfig({ favoriteLanes: [{ ...old.favoriteLanes[0], period: 'day', members: [wa, da, 'old'] }] }, old, accounts);
  assert.equal(next.favoriteLanes[0].period, 'week');
  assert.deepEqual(next.favoriteLanes[0].members, [wa, 'old']);
});
test('轨道 3 层按紧急度分配，参与溢出的全部账号留在簇中', () => {
  const items = ['fast', 'on-track', 'critical', 'exhausted', 'slow', 'idle'].map((status, i) => ({
    key: 'a' + i, x: 99 + i, status, left: i ? i * 7 : 30, zone: i === 5 ? 'idle' : 'axis'
  }));
  const narrow = layoutTrack(items, true);
  assert.equal(narrow.markers.find(m => m.layer === 0 && m.zone === 'axis').status, 'exhausted');
  assert.equal(narrow.clusters.length, 1);
  assert.equal(narrow.clusters[0].members.length, 3);
  assert.equal(narrow.clusters[0].status, 'fast');
  assert.equal(narrow.markers.length + narrow.clusters[0].members.length, items.length);
  assert.deepEqual(layoutTrack(items.slice().reverse(), true), narrow);
});
test('余额紧迫轴分段与独立停泊区', () => {
  assert.equal(creditPosition(14), .18);
  assert.equal(creditPosition(3), .58);
  assert.equal(creditPosition(.5), .89);
  assert.equal(locateWindow({ period: 'credits', balance: 100 }, now, Infinity).zone, 'idle');
  assert.equal(locateWindow(quota(-.1, 10), now, 18000).zone, 'expired');
});


