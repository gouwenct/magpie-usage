import test from 'node:test';
import assert from 'node:assert/strict';
import { activeCredits, creditColor, isUrgent, paceWindow, showPace } from '../lib/core/presentation.mjs';
import { mergeAccounts } from '../lib/core/merge.mjs';
import { layoutTrack } from '../lib/core/track.mjs';
import { parseCodexUsage } from '../lib/sources/codex-local.mjs';
import { validateQuotaData } from '../lib/sources/quota-data.mjs';

const now = Date.now();
const day = 86_400_000;
const stamp = (offset = 0) => new Date(now + offset).toISOString();
const win = (period, status, remainingPct = 40) => ({ id: period + status, period, remainingPct, pace: { status } });

test('重置卡色阶包含恰好 3 天、7 天，并区分边界后的 1 毫秒', () => {
  const colors = [1, 3 * day, 3 * day + 1, 7 * day, 7 * day + 1].map(ms => creditColor(now + ms, now));
  assert.deepEqual(colors, ['red', 'red', 'yellow', 'yellow', 'green']);
  assert.equal(creditColor(null, now), 'unknown');
});

test('按日期排序，时钟越过到期点时同步扣减张数，相同到期时刻可有多张卡', () => {
  const tag = { count: 5, each: [stamp(day), stamp(-1), stamp(0), stamp(day)] };
  assert.deepEqual(activeCredits(tag, now), [now + day, now + day, null]);
  assert.deepEqual(activeCredits(tag, now + day), [null]);
});

test('零张、无清单、全部过期都不生成圆点；日期缺失或无效显示未知', () => {
  for (const tag of [undefined, { count: 0 }, { count: 1, each: [stamp(0)] }]) assert.deepEqual(activeCredits(tag, now), []);
  assert.deepEqual(activeCredits({ count: 3, each: [null, 'invalid'] }, now), [null, null, null]);
});

test('旧缓存只有最近到期日时最多补一张，已有对应明细时不重复', () => {
  const tag = { count: 3, soonestUntil: stamp(day) };
  assert.deepEqual(activeCredits(tag, now), [now + day, null, null]);
  assert.deepEqual(activeCredits({ ...tag, each: [stamp(day)] }, now), [now + day, null, null]);
});

const card = (provider, offset, resets) => ({ provider, user: 'fixture-seat', kind: 'account', readAt: stamp(offset), resets,
  windows: [{ name: '7 days', remaining: 50, resetsAt: stamp(day) }] });
const read = data => {
  const accounts = mergeAccounts(data, now);
  assert.equal(accounts.length, 1);
  return accounts[0].tags.filter(t => t.type === 'reset-credit');
};
test('本机与远程以较新的整份库存去重，两侧新旧顺序均保留逐张日期', () => {
  for (const [a, b] of [['codex', 'remote-magpie/codex'], ['remote-magpie/codex', 'codex']]) {
    const latest = card(a, -5, { count: 4, each: [{ until: stamp(day) }, { until: stamp(0) }, { until: stamp(day) }, {}] });
    const old = card(b, -10, { count: 8, each: [{ until: stamp(9 * day) }] });
    const clean = validateQuotaData([latest, old], 'quotas').data;
    assert.deepEqual(read({ gatewayQuotas: clean }), [{ type: 'reset-credit', count: 3, soonestUntil: stamp(day), each: [stamp(day), stamp(day)] }]);
  }
});
test('网关和直读同刻以明细为准，更新的直读零张可以清除网关库存', () => {
  const gatewayQuotas = [card('codex', -10, { count: 1, each: [{ until: stamp(day) }] })];
  const direct = resets => ({ codex: card('codex', -10, resets) });
  assert.deepEqual(read({ gatewayQuotas, direct: direct({ count: 1 }) })[0].each, [stamp(day)]);
  const zero = parseCodexUsage({ rate_limit_reset_credits: { available_count: 0 } }, now).resets;
  assert.deepEqual(read({ gatewayQuotas, direct: { codex: card('codex', -5, zero) } }), []);
  assert.deepEqual(read({ gatewayQuotas, direct: { codex: card('codex', -5, { count: 2 }) } })[0].each, []);
});
test('只有 5 小时窗口时不显示节奏，其告急状态仍可筛选', () => {
  const short = win('5h', 'exhausted', 0);
  assert.equal(paceWindow([short]), undefined);
  assert.equal(showPace(short, {}, now), false);
  assert.equal(isUrgent(short, {}), true);
});
test('多个周窗仅选最紧的一窗，没有周窗时回退到最长周期', () => {
  const daily = win('day', 'critical'), monthly = win('month', 'slow'), fortnight = win('span:14d', 'fast');
  const fast = win('week', 'fast'), critical = win('week', 'critical');
  assert.equal(paceWindow([monthly, fast, critical, daily]), critical);
  assert.equal(paceWindow([daily, monthly, fortnight]), monthly);
  assert.equal(paceWindow([daily, fortnight]), fortnight);
  assert.equal(paceWindow([daily]), daily);
});
test('正常、待机、未知、陈旧与已关闭无直读时不占节奏行', () => {
  for (const status of ['on-track', 'idle', 'unknown', 'expired-pending', 'balance', 'unlimited']) {
    assert.equal(showPace(win('week', status), {}, now), false);
  }
  for (const status of ['critical', 'slow', 'fast', 'exhausted']) {
    const w = win('week', status);
    assert.equal(showPace(w, {}, now), true);
    assert.equal(showPace(w, { on: false }, now), false);
    assert.equal(showPace({ ...w, freshness: { status: 'stale' } }, {}, now), false);
  }
});
test('轨道按圆点实际宽度分层，密集的多卡标记不覆盖相邻命中区', () => {
  const items = [0, 35, 76, 100, 108, 109].map((x, i) => ({ key: String(i), zone: 'axis', status: 'slow', x, width: i % 2 ? 36 : 64 }));
  const { markers, clusters } = layoutTrack(items, true);
  for (const a of markers) for (const b of markers) {
    if (a !== b && a.layer === b.layer) assert.ok(Math.abs(a.x - b.x) >= (a.width + b.width) / 2);
  }
  assert.equal(markers.length + clusters.reduce((n, c) => n + c.members.length, 0), items.length);
});

test('较新的只有张数的读数保留逐张日期；张数变了或已有卡过期则不沿用', async () => {
  const { newestResets } = await import('../lib/core/dedupe.mjs');
  const at = hours => new Date(Date.now() + hours * 3600000).toISOString();
  const dated = { count: 2, readAt: at(-1), until: at(5), each: [{ until: at(5) }, { until: at(90) }] };
  const bare = { count: 2, readAt: at(0) };
  for (const pair of [[dated, bare], [bare, dated]]) {
    const kept = newestResets(...pair);
    assert.deepEqual(kept.each, dated.each);
    assert.equal(kept.readAt, bare.readAt);
  }
  assert.equal(newestResets(dated, { count: 1, readAt: at(0) }).each, undefined);
  assert.equal(newestResets(dated, { count: 0, readAt: at(0) }).count, 0);
  assert.equal(newestResets(dated, { count: 2, readAt: at(6) }).each, undefined);
});

test('同邮箱同套餐：周重置一致时，错开的 5 小时读数不把本机与远程拆成两行', async () => {
  const { dedupeAccounts } = await import('../lib/core/dedupe.mjs');
  const at = hours => new Date(Date.now() + hours * 3600000).toISOString();
  const account = (provider, id, five, week) => ({ provider, leaf: 'codex', vendor: 'openai', kind: 'account', local: provider === 'codex', user: 'a@example.com',
    plan: 'plus', id, pins: [provider + '/' + id], providers: [provider], origins: [], tags: [], on: true,
    windows: [{ id: 'f', name: '5h', period: '5h', resetsAt: at(five) }, { id: 'w', name: 'week', period: 'week', resetsAt: at(week) }] });
  assert.equal(dedupeAccounts([account('codex', 'a', -0.2, 100), account('remote-magpie/codex', 'a', 4.9, 100)]).length, 1);
  assert.equal(dedupeAccounts([account('codex', 'a', 4, 100), account('remote-magpie/codex', 'a', 4, 90)]).length, 2);
});
