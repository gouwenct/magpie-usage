import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createEngine } from '../lib/engine.mjs';
import { attachEstimates, consumptionRatio, holdsOf, ratioRule, slotsLeft, toPoints } from '../lib/core/estimate.mjs';
import { buildLanes } from '../lib/core/lanes.mjs';
import { buildSnapshot, mergeAccounts } from '../lib/core/merge.mjs';
import { dumpReadings, joinPoints, loadReadings, readingLimits, recordReadings } from '../lib/core/readings.mjs';
import { readFixture } from '../lib/fixture.mjs';
import { validateQuotaData } from '../lib/sources/quota-data.mjs';
import { createStore, defaults, validateConfig } from '../lib/store.mjs';

const now = Date.now(), minute = 60000, hour = 60 * minute, day = 24 * hour, week = 7 * day;
const stamp = (offset = 0) => new Date(now + offset).toISOString();
const mail = name => [name, 'example.com'].join('@');
const user = mail('owner.demo');
const seat = (provider, id, extra = {}) => ({ provider, id, pin: provider + '/' + id, user, on: true, kind: 'account', plan: 'plus', ...extra });
const five = (remaining, extra = {}) => ({ name: '5 hours', remaining, resetsAt: stamp(2 * hour), ...extra });
const seven = (remaining, extra = {}) => ({ name: '7 days', remaining, resetsAt: stamp(50 * hour), ...extra });
const card = (provider, windows, extra = {}) => ({ provider, user, plan: 'plus', readAt: stamp(-minute), windows, ...extra });
const build = (data, config = {}, extra = {}) => buildSnapshot(data, { now, config: { ...defaults, ...config }, prefs: {}, health: {}, rows: [], ...extra });
const longOf = account => account.windows.find(w => w.period === 'week');
const shortOf = account => account.windows.find(w => w.period === '5h');

// 一段 5 小时周期内的对齐读数：两条线各从 a 降到 b。
const drop = (start, [a, b], resetsAt, steps = 4) => Array.from({ length: steps + 1 }, (_, i) => ({
  at: stamp(start + i * hour), left: a + (b - a) * i / steps, resetsAt: stamp(resetsAt) }));
const cycle = (start, short, long) => [drop(start, short, start + 5 * hour), drop(start, long, 50 * hour)];
const ratio = (short, long, at = now) => consumptionRatio(toPoints(short), toPoints(long), at, week);

const gateway = values => ({ accounts: async () => ({ data: [] }), quotas: async () => ({ data: [] }), history: async () => ({ data: [] }),
  report: async () => ({ data: [] }), usage: async () => ({ rows: [] }), refresh: async () => {}, ...values });
const offline = async () => { throw Error('offline'); };
async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-r9-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'settings.json'), '{"quotaReads":"asked"}');
  return directory;
}
async function eventually(read, message) {
  const end = performance.now() + 6000;
  do { if (read()) return; await wait(20); } while (performance.now() < end);
  assert.fail(message);
}

test('showShort 默认开启，只有显式 false 才关闭，并进入快照偏好', async t => {
  assert.equal(defaults.showShort, true);
  for (const value of [undefined, null, 0, 'false', true]) assert.equal(validateConfig({ showShort: value }).showShort, true);
  const off = validateConfig({ showShort: false });
  assert.equal(off.showShort, false);
  assert.equal(validateConfig({ privacy: true }, off).showShort, false);
  const stateDir = await temp(t), fixture = await readFixture(new URL('fixtures/single-5.json', import.meta.url), now);
  const options = { directory: stateDir, stateDir, fixture };
  let engine = createEngine(options);
  engine.start();
  assert.equal(engine.snapshot().prefs.plugin.showShort, true);
  await engine.setConfig({ showShort: false });
  assert.equal(engine.snapshot().prefs.plugin.showShort, false);
  await engine.close();
  engine = createEngine(options);
  engine.start();
  assert.equal(engine.config().showShort, false);
  assert.equal(engine.snapshot().prefs.plugin.showShort, false);
  await engine.close();
  assert.equal(existsSync(join(stateDir, 'readings.json')), false, '样例不落盘读数');
});

test('写盘失败不推送未保存的开关，重试和并发保存保留各自的改动', async t => {
  const stateDir = await temp(t);
  const target = join(stateDir, 'config.json');
  await mkdir(target);
  const updates = [];
  const engine = createEngine({ directory: stateDir, stateDir, fixture: {}, direct: {},
    emit: (type, snapshot) => { if (type === 'snapshot') updates.push(snapshot.prefs.plugin); } });
  t.after(() => engine.close());
  engine.start();
  const before = engine.snapshot().prefs.plugin;
  await assert.rejects(engine.setConfig({ display: 'used', privacy: true }), { status: 500 });
  assert.deepEqual(updates, [before]);
  assert.equal(engine.config().privacy, false);
  assert.equal(engine.config().display, 'remaining');

  await rename(target, join(stateDir, 'blocked'));
  await Promise.all([engine.setConfig({ display: 'used' }), engine.setConfig({ showShort: false })]);
  const saved = JSON.parse(readFileSync(target, 'utf8'));
  assert.equal(saved.display, 'used');
  assert.equal(saved.showShort, false);
  assert.equal(saved.privacy, false);
  assert.deepEqual(engine.config(), { ...saved, configRevision: 2 });
  assert.deepEqual(updates.at(-1), { ...before, configRevision: 2, display: 'used', showShort: false });
  assert.equal(engine.snapshot().health.storeError, undefined);
});

test('short 取无范围里最紧的 5 小时窗口；5 小时赛道与按周期视图为 null', () => {
  const w = (id, period, remainingPct, more) => ({ id, period, remainingPct, pace: { status: 'on-track' }, ...more });
  const accounts = [
    { key: 'a', windows: [w('w', 'week', 50), w('loose', '5h', 80), w('tight', '5h', 30), w('pool', '5h', 5, { scope: { pool: 'P' } })] },
    { key: 'b', windows: [w('w', 'week', 50), w('p1', '5h', 60, { scope: { pool: 'P' } }), w('p2', '5h', 20, { scope: { model: 'M' } })] },
    { key: 'c', windows: [w('w', 'week', 50)] }
  ];
  const group = { id: 'g', period: 'week', title: '组', members: ['a', 'b', 'c'] };
  const shorts = config => buildLanes(accounts, config).lanes.map(l => [l.period, l.rows.map(r => r.short)]);
  for (const view of ['auto', 'single', 'fav:g']) assert.deepEqual(shorts({ view, favoriteLanes: [group] }), [['week', ['tight', 'p2', null]]]);
  for (const [, values] of shorts({ view: 'lanes' })) assert.ok(values.every(v => v === null));
  assert.deepEqual(shorts({ view: 'fav:h', favoriteLanes: [{ ...group, id: 'h', period: '5h' }] }), [['5h', [null, null]]]);
  assert.deepEqual(buildLanes([{ key: 'd', windows: [w('only', '5h', 10)] }, { key: 'e', windows: [] }]).lanes.flatMap(l => l.rows.map(r => r.short)), [null, null]);
});

test('holds 只放行正的有限 tokens 与 cost，未定价时不给金额', () => {
  const clean = holds => validateQuotaData([card('codex', [five(50, { holds })])], 'quotas').data[0].windows[0].holds;
  assert.deepEqual(clean({ tokens: 10, cost: 2, baseCost: 1, priced: true, used: 3, routed: { calls: 1 } }), { tokens: 10, cost: 2 });
  assert.deepEqual(clean({ tokens: 10, cost: 2, priced: false }), { tokens: 10, priced: false });
  assert.deepEqual(clean({ cost: 3, priced: false }), { priced: false });
  assert.deepEqual(clean({ cost: 2 }), { cost: 2 });
  for (const bad of [undefined, null, [], { tokens: 0, cost: -1 }, { tokens: Infinity, cost: NaN }]) assert.equal(clean(bad), undefined);
  assert.equal(holdsOf({ tokens: '' }), undefined);
});

test('整窗估算：自己的优先，同套餐取中位数，跨套餐、跨范围、空套餐与没有依据时不给', () => {
  const accounts = [seat('codex', 'a'), seat('codex', 'b'), seat('codex', 'c'), seat('codex', 'd', { plan: 'PLUS ' }),
    seat('codex', 'e', { plan: 'pro' }), seat('claude', 'f')].map((a, i) => ({ ...a, user: mail('u' + i) }));
  const of = (i, windows) => card(accounts[i].provider, windows, { id: accounts[i].id, user: accounts[i].user, plan: accounts[i].plan });
  const { accounts: list } = build({ accounts, gatewayQuotas: [
    of(0, [seven(50, { holds: { tokens: 100, cost: 1 } })]), of(1, [seven(50, { holds: { tokens: 300 } })]), of(2, [seven(50, { holds: { tokens: 800, cost: 5 } })]),
    of(3, [seven(50), seven(40, { name: '7 days (Opus)', scope: { model: 'Opus' } })]), of(4, [seven(50)]), of(5, [seven(50)])] }).snapshot;
  const at = i => list.find(a => a.pins.includes(accounts[i].pin)).windows;
  assert.deepEqual(at(0)[0].estimate, { tokens: 100, cost: 1, basis: 'self' });
  assert.deepEqual(at(1)[0].estimate, { tokens: 300, basis: 'self' });
  assert.deepEqual(at(3).find(w => !w.scope).estimate, { tokens: 300, cost: 3, basis: 'plan' });
  for (const w of [at(3).find(w => w.scope), at(4)[0], at(5)[0]]) assert.equal('estimate' in w, false);
  const blank = [seat('codex', 'x', { plan: '' }), seat('codex', 'y', { plan: '', user: mail('other') })];
  const none = build({ accounts: blank, gatewayQuotas: [card('codex', [seven(50, { holds: { tokens: 9 } })], { id: 'x', plan: '' }),
    card('codex', [seven(50)], { id: 'y', plan: '', user: mail('other') })] }).snapshot.accounts;
  assert.equal(none.filter(a => a.windows[0].estimate).length, 1);
});

test('同周期有多个同范围窗口时，同套餐回退只对应同名窗口', () => {
  const accounts = [seat('zcode', 'a'), seat('zcode', 'b', { user: mail('b') })];
  const bucket = (name, holds) => ({ name, span: 86400, remaining: 50, resetsAt: stamp(5 * hour), holds });
  const [, b] = build({ accounts, gatewayQuotas: [card('zcode', [bucket('GLM-X', { tokens: 100 }), bucket('GLM-X-Flash', { tokens: 900 })], { id: 'a' }),
    card('zcode', [bucket('GLM-X-Flash'), bucket('GLM-Y')], { id: 'b', user: mail('b') })] }).snapshot.accounts;
  assert.equal(b.windows.find(w => w.name === 'GLM-X-Flash').estimate.tokens, 900);
  assert.equal(b.windows.find(w => w.name === 'GLM-Y').estimate, undefined);
});

test('更新的读数没有 holds 时，来源合并与本机远程合并都保留估算', () => {
  const holds = { tokens: 500, cost: 4 };
  const accounts = [seat('codex', 'a')];
  const direct = { codex: card('codex', [five(40), seven(30)], { id: 'a', readAt: stamp(-1000) }) };
  const [a] = build({ accounts, direct, gatewayQuotas: [card('codex', [five(50, { holds }), seven(50, { holds })], { readAt: stamp(-10 * minute) })] }).snapshot.accounts;
  assert.equal(longOf(a).source, 'direct:codex');
  assert.deepEqual(longOf(a).estimate, { ...holds, basis: 'self' });
  const both = build({ accounts, gatewayQuotas: [card('codex', [seven(50, { holds })], { readAt: stamp(-10 * minute) }),
    card('remote-magpie/codex', [seven(45)])] }).snapshot.accounts;
  assert.equal(both.length, 1);
  assert.deepEqual([longOf(both[0]).remainingPct, longOf(both[0]).estimate.tokens], [45, 500]);
  assert.ok(!JSON.stringify(both).includes('holdTokens'));
});

test('换了套餐后不沿用旧套餐的整窗估算，也不带给同套餐的其它账号', async t => {
  const old = { holds: { tokens: 500, cost: 4 } };
  const direct = plan => ({ codex: card('codex', [seven(30)], { id: 'a', plan, readAt: stamp(-1000) }) });
  const read = plan => longOf(build({ accounts: [seat('codex', 'a')], direct: direct(plan),
    gatewayQuotas: [card('codex', [seven(50, old)], { id: 'a', readAt: stamp(-10 * minute) })] }).snapshot.accounts[0]);
  assert.equal(read('plus').estimate.tokens, 500);
  assert.equal(read('').estimate.tokens, 500, '读数没带套餐名时不算换套餐');
  assert.deepEqual([read('pro').remainingPct, read('pro').estimate], [30, undefined]);

  const directory = await temp(t), stateDir = join(directory, 'state');
  const other = mail('other');
  const world = plan => ({ accounts: [seat('codex', 'a', { plan }), seat('codex', 'b', { plan: 'pro', user: other })], quotas: [
    card('codex', [seven(plan === 'plus' ? 50 : 90, plan === 'plus' ? old : {})], { id: 'a', plan, readAt: stamp(plan === 'plus' ? -5 * minute : -minute) }),
    card('codex', [seven(40)], { id: 'b', plan: 'pro', user: other })] });
  const run = async (plan, remaining) => {
    const engine = createEngine({ directory, stateDir, direct: {}, gateway: gateway({
      accounts: async () => ({ data: world(plan).accounts }), quotas: async () => ({ data: world(plan).quotas }) }) });
    engine.start();
    try {
      const of = id => engine.snapshot().accounts.find(a => a.pins.includes('codex/' + id));
      await eventually(() => engine.snapshot().health.directory === 'confirmed' && of('b') && longOf(of('a'))?.remainingPct === remaining, '没有读到 ' + plan);
      return ['a', 'b'].map(id => longOf(of(id)).estimate);
    } finally { await engine.close(); }
  };
  assert.deepEqual(await run('plus', 50), [{ tokens: 500, cost: 4, basis: 'self' }, undefined]);
  assert.deepEqual(await run('pro', 90), [undefined, undefined]);
});

test('目录先换套餐、旧卡和旧读数晚到时，估算不跨套餐传播', () => {
  const provider = 'codex', readings = new Map();
  const windows = (short, long) => [five(short, { holds: { tokens: 100 } }), seven(long, { holds: { tokens: 1000, cost: 12 } })];
  const old = at => card(provider, windows(at === -80 ? 90 : 50, at === -80 ? 75 : 70), { id: 'a', readAt: stamp(at * minute) });
  const accounts = [seat(provider, 'a')];
  const first = build({ accounts, gatewayQuotas: [old(-80)] }, {}, { readings });
  const config = { identityKeys: first.identityKeys };
  const second = build({ accounts, gatewayQuotas: [old(-10)] }, config, { readings });
  assert.equal(longOf(find(second, 'a')).shortLeft.basis, 'history');

  const other = mail('peer');
  const next = { accounts: [seat(provider, 'a', { plan: 'pro' }), seat(provider, 'b', { plan: 'pro', user: other })],
    gatewayQuotas: [old(-10), card(provider, [five(65), seven(70)], { id: 'b', plan: 'pro', user: other })] };
  const saved = loadReadings(dumpReadings(readings, now), now);
  const mixed = build(next, config, { readings: saved });
  for (const a of mixed.snapshot.accounts) {
    assert.equal(longOf(a).estimate, undefined);
    assert.equal(longOf(a).shortLeft?.quotas, undefined);
  }
  next.gatewayQuotas[0] = card(provider, [five(80), seven(60)], { id: 'a', plan: 'pro' });
  const fresh = build(next, config, { readings: saved });
  assert.equal(longOf(find(fresh, 'a')).shortLeft.quotas, undefined);
  assert.deepEqual(longOf(find(fresh, 'a')).trail.map(p => p.left), [60]);
});

test('未定价时不从旧来源或同套餐恢复美元，仍可估算 token', () => {
  const userB = mail('peer');
  const accounts = [seat('codex', 'a'), seat('codex', 'b', { user: userB })];
  const priced = { holds: { cost: 12, tokens: 1100 } };
  const gatewayQuotas = validateQuotaData([
    card('codex', [seven(60, { holds: { priced: false, cost: 8 } })], { id: 'a' }),
    card('codex', [seven(55, priced)], { id: 'b', user: userB })
  ], 'quotas').data;
  const fileQuotas = [card('codex', [seven(70, { holds: { cost: 6 } })], { id: 'a', readAt: stamp(-5 * minute) })];
  const a = find(build({ accounts, gatewayQuotas, fileQuotas }), 'a');
  assert.deepEqual(longOf(a).estimate, { basis: 'plan', tokens: 1100 });
});

test('折算率：达到两个阈值才采用，读数时间容差 60 秒，只看最近 14 天', () => {
  const start = -20 * hour;
  const [s, l] = cycle(start, [100, 100 - ratioRule.minShort], [60, 60 - ratioRule.minLong]);
  assert.equal(ratio(s, l), ratioRule.minLong / ratioRule.minShort * 100);
  assert.equal(ratio(...cycle(start, [100, 101 - ratioRule.minShort], [60, 50])), undefined);
  assert.equal(ratio(...cycle(start, [100, 20], [60, 60.1 - ratioRule.minLong])), undefined);
  const moved = ms => l.map(p => ({ ...p, at: new Date(Date.parse(p.at) + ms).toISOString() }));
  assert.equal(ratio(s, moved(59000)), ratio(s, l));
  assert.equal(ratio(s, moved(5 * minute)), undefined);
  assert.equal(ratio(s, l, now + 14 * day), undefined);
  assert.equal(ratio(s, []), undefined);
  assert.equal(ratio(undefined, l), undefined);
});

test('折算率剔除跨重置与回升区间，未计时的满额窗口开始计时不算重置', () => {
  const one = cycle(-30 * hour, [100, 50], [80, 70]), two = cycle(-20 * hour, [100, 50], [60, 50]);
  // 两个周期之间每周额度从 70 掉到 60：5 小时窗口跨过重置，这 10 个百分点不知道对应多少，不能计入。
  assert.equal(ratio([...one[0], ...two[0]], [...one[1], ...two[1]]), 20);
  const at = h => stamp(-10 * hour + h * hour), reset = stamp(-6 * hour), long = stamp(50 * hour);
  const line = (values, resetsAt) => values.map((left, i) => ({ at: at(i * .5), left, resetsAt }));
  // 每周额度中途回升的区间，两边都不计。
  assert.equal(ratio(line([100, 60, 40, 10], reset), line([50, 46, 90, 84], long)), 10 / 70 * 100);
  // 5 小时额度被重置卡提前补满。
  assert.equal(ratio(line([60, 20, 100, 60], reset), line([50, 46, 44, 40], long)), 10);
  // 重置时间变了、又不是满额：中间可能重置过。
  const early = line([90, 50, 20], reset);
  early[2].resetsAt = stamp(-4.5 * hour);
  assert.equal(ratio(early, line([50, 46, 40], long)), 10);
  const rolling = [{ at: at(0), left: 100, resetsAt: at(5) }, { at: at(1), left: 100, resetsAt: at(6) }, { at: at(2), left: 60, resetsAt: at(6.5) }];
  assert.equal(ratio(rolling, line([50, 50, 50, 50, 46], long)), 10);
  const bare = [{ at: at(0), left: 100 }, { at: at(2), left: 60, resetsAt: at(6.5) }];
  assert.equal(ratio(bare, line([50, 50, 50, 50, 46], long)), 10);
  // 不到 1 个百分点的来回只是取整误差，不能反复累计。
  assert.equal(ratio(line([100, 90, 80, 70, 60, 50], reset), line([50.4, 50, 50.4, 50, 50.4, 46], long)).toFixed(6), '8.800000');
});

test('中间点被省略的平段仍能对齐，跨 5 小时重置时不会丢掉已知消耗', () => {
  const short = [...drop(-30 * hour, [100, 20], -25 * hour), ...drop(-24 * hour, [100, 20], -19 * hour)];
  const long = [[-30, 50], [-21, 50], [-20, 42]].map(([h, left]) => ({ at: stamp(h * hour), left, resetsAt: stamp(50 * hour) }));
  assert.equal(ratio(short, long), 8 / 160 * 100);
});

const pair = (provider, id, name, windows, extra) => [seat(provider, id, { user: mail(name), ...extra }),
  card(provider, windows, { id, user: mail(name), plan: extra?.plan ?? 'plus' })];
const world = (entries, extra = {}) => ({ accounts: entries.map(e => e[0]), gatewayQuotas: entries.map(e => e[1]), ...extra });
const history = (id, name, [short, long]) => ({ provider: 'codex', id, user: mail(name), lines: [{ name: '5 hours', points: short }, { name: '7 days', points: long }] });
const find = (result, id) => result.snapshot.accounts.find(a => a.pins.includes('codex/' + id));

test('折算依据：自己的历史 ＞ 同套餐历史 ＞ 自己的整窗估算 ＞ 同套餐整窗估算，都没有只给 slots', () => {
  const h = (tokens, cost) => ({ holds: { tokens, cost } });
  const past = cycle(-30 * hour, [100, 20], [80, 72]);
  const entries = [
    pair('codex', 'a', 'a', [five(60, h(10, 9)), seven(55, h(100, 10))]),
    pair('codex', 'b', 'b', [five(60, h(20, 9)), seven(55, h(100, 10))]),
    pair('codex', 'c', 'c', [five(60, h(undefined, 5)), seven(55, h(100, 10))]),
    pair('codex', 'd', 'd', [five(60), seven(55)]),
    pair('codex', 'e', 'e', [five(60), seven(55)], { plan: 'pro' })
  ];
  const slots = 1 + Math.ceil(48 / 5);
  const said = extra => {
    const result = build(world(entries, extra));
    assert.ok(result.snapshot.accounts.every(a => shortOf(a).shortLeft === undefined));
    return ['a', 'b', 'c', 'd', 'e'].map(id => longOf(find(result, id)).shortLeft);
  };
  // 同套餐里有一个账号的历史可用，其它账号都按它折算，不用误差更大的整窗估算。
  const shared = { quotas: 5.5, slots, basis: 'plan' };
  assert.deepEqual(said({ gatewayHistory: [history('a', 'a', past)] }), [{ quotas: 5.5, slots, basis: 'history' }, shared, shared, shared, { slots }]);
  // 没有任何历史。a：Token 10%；b：Token 20%；c：只有金额可比 50%；d：三者中位数 20%；e：没有依据。
  const rough = (quotas, basis) => ({ quotas, slots, basis, rough: true });
  assert.deepEqual(said(), [rough(5.5, 'holds'), rough(2.8, 'holds'), rough(1.1, 'holds'), rough(2.8, 'plan'), { slots }]);
});

test('shortLeft 只给同范围有 5 小时窗口的长窗口；陈旧或已过重置点时不给 quotas', () => {
  const holds = { holds: { tokens: 10 } }, whole = { holds: { tokens: 100 } };
  const one = windows => build(world([pair('codex', 'a', 'a', windows)])).snapshot.accounts[0].windows;
  const scoped = one([five(60, holds), seven(55, { ...whole, scope: { model: 'Opus' } }), { name: 'Monthly', remaining: 70, resetsAt: stamp(20 * day), ...whole },
    { name: '2h', span: 7200, remaining: 70, resetsAt: stamp(hour), ...whole }, { name: '14 days', span: 14 * 86400, remaining: 30, resetsAt: stamp(9 * day), ...whole },
    { name: 'Wallet', kind: 'balance', balance: 5 }]);
  assert.deepEqual(Object.fromEntries(scoped.map(w => [w.period, w.shortLeft?.quotas])),
    { '5h': undefined, week: undefined, month: 7, 'span:2h': undefined, 'span:14d': 3, credits: undefined });
  const stale = one([five(60, holds), seven(55, { ...whole, readAt: stamp(-2 * hour) })]).find(w => w.period === 'week');
  assert.deepEqual(stale.shortLeft, { slots: 11 });
  const past = one([five(60, holds), seven(55, { ...whole, resetsAt: stamp(-1000) })]).find(w => w.period === 'week');
  assert.equal(past.shortLeft, undefined);
  assert.equal(one([seven(55, whole)])[0].shortLeft, undefined);
  const tiny = one([five(60, { holds: { tokens: 25 } }), seven(1, whole)]).find(w => w.period === 'week');
  assert.equal(tiny.shortLeft.quotas, .04);
  assert.equal(one([five(60, holds), seven(0, whole)]).find(w => w.period === 'week').shortLeft.quotas, 0);
});

test('slots：正在计时、尚未计时、5 小时已过期与长窗口重置时间未知', () => {
  const short = (remainingPct, reset, read = 0) => ({ remainingPct, readAt: stamp(read), resetsAt: reset == null ? undefined : stamp(reset) });
  const long = h => ({ resetsAt: h == null ? undefined : stamp(h * hour) });
  assert.equal(slotsLeft(short(40, 2 * hour), long(12), now), 3);
  assert.equal(slotsLeft(short(40, 2 * hour), long(12.1), now), 4);
  assert.equal(slotsLeft(short(40, 2 * hour), long(1), now), 1);
  assert.equal(slotsLeft(short(100, undefined), long(12), now), 3);
  assert.equal(slotsLeft(short(100, 4.5 * hour, -.5 * hour), long(9.8), now), 2, '重置时间随读数滚动，仍按未计时');
  assert.equal(slotsLeft(short(100, 2 * hour), long(12), now), 3);
  assert.equal(slotsLeft(short(40, -minute), long(12), now), 3);
  for (const h of [undefined, 0, -1]) assert.equal(slotsLeft(short(40, 2 * hour), long(h), now), undefined);
});

const reading = (at, left, reset, extra = {}) => ({ id: 'w', name: '7 days', period: 'week', spanSec: 604800, kind: 'quota', remainingPct: left,
  readAt: stamp(at), resetsAt: stamp(reset), freshness: { status: 'live' }, ...extra });
const record = (map, windows, key = 'k', at = now) => recordReadings(map, [{ key, windows }], at);

test('readings：同一读数不重复，平段只留首尾，时钟异常与余额不记', () => {
  const map = new Map();
  const steps = [[-60, 50], [-60, 50], [-50, 50], [-40, 50], [-30, 48], [-20, 48], [-10, 48]];
  const changes = steps.map(([at, left]) => record(map, [reading(at * minute, left, day)]));
  assert.deepEqual(changes, [true, false, true, true, true, true, true]);
  const points = () => map.get('k').get('w').map(p => [(p.at - now) / minute, p.left]);
  assert.deepEqual(points(), [[-60, 50], [-40, 50], [-30, 48], [-10, 48]]);
  assert.equal(record(map, [reading(-50 * minute, 50, day)]), false, '平段内的旧读数不再反复插入');
  assert.equal(record(map, [reading(-35 * minute, 49, day)]), true);
  assert.deepEqual(points().map(p => p[0]), [-60, -40, -35, -30, -10]);
  for (const extra of [{ readAt: stamp(5 * minute) }, { kind: 'balance' }, { period: 'credits' }, { remainingPct: undefined }, { readAt: undefined }]) {
    assert.equal(record(map, [reading(-minute, 10, day, extra)]), false);
  }
  const idle = new Map();
  for (let i = 10; i >= 0; i--) record(idle, [reading(-i * 10 * minute, 100, 5 * hour - i * 10 * minute, { period: '5h', spanSec: 18000 })]);
  assert.equal(idle.get('k').get('w').length, 2, '未计时窗口的重置时间滚动，不占名额');
});

test('readings：每窗口 400 点、35 天、200 个账号，超出丢最旧', () => {
  const map = new Map();
  for (let i = 450; i > 0; i--) record(map, [reading(-i * minute, i % 2 ? 40 : 60, day)]);
  const points = map.get('k').get('w');
  assert.equal(points.length, readingLimits.points);
  assert.equal(points.at(-1).at, now - minute);
  assert.equal(record(map, [reading(-36 * day, 20, day)], 'old'), false);
  assert.equal(Object.keys(dumpReadings(map, now + 36 * day).accounts).length, 0);
  const many = new Map();
  for (let i = 0; i < 205; i++) record(many, [reading(-(i + 1) * minute, 50, day)], 'a' + i);
  assert.equal(many.size, readingLimits.accounts);
  assert.ok(many.has('a0') && !many.has('a204'));
});

test('readings：坏结构、坏点当作没有，正常内容往返一致', () => {
  for (const bad of [undefined, null, 1, 'x', [], {}, { version: 2, accounts: {} }, { version: 1, accounts: [] }, { version: 1, accounts: { a: 1, b: { w: 'x' }, c: { w: [null, 3, {}] } } }]) {
    assert.equal(loadReadings(bad, now).size, 0);
  }
  const mixed = loadReadings({ version: 1, accounts: { a: { w: [{ at: now - 1000, left: 5 }, { at: 'bad', left: 5 }, { at: now - 5000, left: 'x' },
    { at: now + 3 * day, left: 5 }, { at: now - 40 * day, left: 5 }, { at: now - 1000, left: 7 }] } } }, now);
  assert.deepEqual(mixed.get('a').get('w'), [{ at: now - 1000, left: 5, resetsAt: undefined }]);
  // 本机时钟暂时偏慢时，已有记录看起来在未来；两天以内不丢。
  const ahead = loadReadings({ version: 1, accounts: { a: { w: [{ at: now + day, left: 5 }] } } }, now);
  assert.equal(ahead.get('a').get('w').length, 1);
  assert.equal(Object.keys(dumpReadings(ahead, now).accounts).length, 1);
  const map = new Map();
  for (const [at, left] of [[-9, 70], [-5, 60], [-1, 55]]) record(map, [reading(at * hour, left, day)]);
  assert.deepEqual(loadReadings(JSON.parse(JSON.stringify(dumpReadings(map, now))), now), map);
});

test('自记录与网关历史按时间去重合并，进入 trail 与折算率', () => {
  const gatewayPoints = toPoints([{ at: stamp(-3000), left: 50 }, { at: stamp(-hour), left: 60 }]);
  const own = toPoints([{ at: stamp(-hour + 400), left: 61 }, { at: stamp(-2 * hour), left: 70 }]);
  assert.deepEqual(joinPoints(gatewayPoints, own).map(p => p.left), [70, 60, 50]);
  const data = world([pair('codex', 'a', 'a', [five(60), seven(55)])]);
  const [a] = build(data).snapshot.accounts;
  const readings = loadReadings({ version: 1, accounts: { [a.key]: { [longOf(a).id]: [{ at: now - hour, left: 70, resetsAt: now + 50 * hour },
    { at: now - 6 * day, left: 5, resetsAt: now - 5 * day }] } } }, now);
  const [next] = build(data, {}, { readings }).snapshot.accounts;
  assert.deepEqual(longOf(next).trail.map(p => p.left), [70, 55], '上一周期的点不进入 trail');
  assert.ok(longOf(next).pace.burnPctPerHour > 10);
});

test('远程账号没有网关历史，靠自己的记录得到折算率，重启后仍可用', async t => {
  const provider = 'remote-magpie/codex', data = (short, long, at) => ({ gatewayQuotas: [card(provider, [
    five(short, { resetsAt: stamp(3 * hour) }), seven(long)], { readAt: stamp(at) })] });
  const readings = new Map();
  let last;
  for (const [i, [short, long]] of [[98, 70], [80, 67], [55, 63], [38, 60]].entries()) {
    const at = now - (4 - i) * 20 * minute;
    last = buildSnapshot(data(short, long, at - now), { now: at, config: defaults, prefs: {}, health: {}, rows: [], readings }).snapshot;
  }
  assert.deepEqual([longOf(last.accounts[0]).shortLeft.basis, longOf(last.accounts[0]).shortLeft.quotas], ['history', 3.6]);

  const directory = await temp(t), stateDir = join(directory, 'state');
  await createStore(stateDir).write('readings', dumpReadings(readings, now));
  const engine = createEngine({ directory, stateDir, direct: {}, gateway: gateway({ quotas: async () => data(20, 57, -minute).gatewayQuotas }) });
  engine.start();
  try {
    await eventually(() => engine.snapshot().accounts[0] && longOf(engine.snapshot().accounts[0])?.shortLeft?.basis === 'history', '重启后没有用上已存读数');
    const w = longOf(engine.snapshot().accounts[0]);
    assert.equal(w.shortLeft.quotas, 3.4);
    assert.deepEqual(w.trail.map(p => p.left), [70, 67, 63, 60, 57]);
  } finally { await engine.close(); }
  const saved = JSON.parse(readFileSync(join(stateDir, 'readings.json'), 'utf8'));
  const [windows] = Object.values(saved.accounts);
  assert.deepEqual(Object.values(windows).map(points => points.length), [5, 5]);
  assert.ok(!JSON.stringify(saved).includes('@'), '读数文件不含身份');
});

test('readings.json 损坏时照常启动并重新记录；readOnly 不写', async t => {
  const directory = await temp(t), stateDir = join(directory, 'state');
  await createStore(stateDir).write('config', {});
  const file = join(stateDir, 'readings.json');
  for (const readOnly of [true, false]) {
    await writeFile(file, '{"version":1,"accounts":');
    const engine = createEngine({ directory, stateDir, readOnly, direct: {}, gateway: gateway({ quotas: async () => [card('remote-magpie/codex', [five(60), seven(55)])] }) });
    engine.start();
    await eventually(() => engine.snapshot().accounts[0]?.windows.length === 2, '损坏文件影响启动');
    await engine.close();
    if (readOnly) assert.throws(() => JSON.parse(readFileSync(file, 'utf8')));
    else assert.equal(Object.keys(JSON.parse(readFileSync(file, 'utf8')).accounts).length, 1);
  }
});

test('插件别名按 Unicode 字符保留 200 字', () => {
  const alias = '名'.repeat(150) + '🌙'.repeat(50);
  assert.equal(validateConfig({ aliases: { a: alias + '尾' } }).aliases.a, alias);
});

const alias = '私人主力号';
test('备注名：插件别名 ＞ Magpie 备注名 ＞ 默认名，隐私打码时跳过，不影响账号键', () => {
  const accounts = [seat('codex', 'a')];
  const data = (value, extra) => ({ accounts, gatewayQuotas: validateQuotaData([card('codex', [seven(50)], { alias: value }), ...extra || []], 'quotas').data });
  const only = (input, config) => build(input, config).snapshot.accounts;
  const [plain] = only(data());
  const [named] = only(data(alias));
  assert.deepEqual([named.label, named.defaultLabel, named.key], [alias, plain.label, plain.key]);
  assert.equal(only(data(alias), { aliases: { [plain.key]: '插件别名' } })[0].label, '插件别名');
  assert.equal(only(data(alias), { privacy: true, aliases: { [plain.key]: '插件别名' } })[0].label, '插件别名');
  assert.ok(!JSON.stringify(build(data(alias), { privacy: true }).snapshot).includes(alias));
  for (const bad of [5, '  ', null, {}]) assert.equal(only(data(bad))[0].label, plain.label);
  assert.equal(only(data('长'.repeat(200)))[0].label, '长'.repeat(200));
  assert.equal(only(data('长'.repeat(201)))[0].label, '长'.repeat(200) + '…');
  // 不打码时备注名与别名里的邮箱原样显示；打码时别名里的只留首字母。
  const mixed = '备用 ' + user, masked = '备用 o***@example.com';
  assert.equal(only(data(mixed))[0].label, mixed);
  assert.equal(only(data(), { aliases: { [plain.key]: mixed } })[0].label, mixed);
  assert.equal(only(data(mixed), { privacy: true })[0].label, plain.label);
  assert.equal(only(data(mixed), { privacy: true, aliases: { [plain.key]: mixed } })[0].label, masked);
  assert.equal(only({ accounts: validateQuotaData([{ ...accounts[0], alias }], 'accounts').data })[0].label, alias);
  const merged = only(data(undefined, [card('remote-magpie/codex', [seven(50)], { alias })]));
  assert.deepEqual([merged.length, merged[0].label, merged[0].key], [1, alias, plain.key]);
  assert.equal(mergeAccounts(data(alias), now)[0].rawIdentity, user);
});

test('引擎：沿用上次 holds、备注名可清空、估算微动不推快照、隐私打码与离线重启', async t => {
  const directory = await temp(t), stateDir = join(directory, 'state');
  const holds = { tokens: 1000000, cost: 10 };
  let current = card('codex', [five(60, { holds: { tokens: 100000 } }), seven(55, { holds })], { alias, readAt: stamp(-5 * minute) });
  let reads = 0, ticks = 0;
  const events = [];
  const online = gateway({ accounts: async () => ({ data: [seat('codex', 'a')] }), quotas: async () => { reads++; return { data: [structuredClone(current)] }; } });
  const options = { directory, stateDir, direct: {}, clock: () => performance.now() + ticks };
  let engine = createEngine({ ...options, gateway: online, emit: type => events.push(type) });
  const account = () => engine.snapshot().accounts[0];
  const reread = async next => {
    current = next;
    ticks += 31000;
    const before = reads;
    assert.equal(engine.refresh({}).started, true);
    await eventually(() => reads > before && !engine.snapshot().health.refresh.running, '没有重新读取');
    await wait(600);
  };
  engine.start();
  try {
    await eventually(() => account()?.windows.length === 2 && engine.snapshot().health.directory === 'confirmed', '缺少首次读数');
    assert.equal(account().label, alias);
    assert.deepEqual(longOf(account()).estimate, { ...holds, basis: 'self' });
    await wait(500);
    events.length = 0;
    await reread({ ...current, windows: [current.windows[0], seven(55, { holds: { tokens: 1000100, cost: 10.001 } })] });
    assert.equal(events.filter(e => e === 'snapshot').length, 0, '估算的微小变化不应推送快照');
    // 额度没变的新读数会顶掉平段的中间点，只推一次快照。
    for (const at of [-4, -3]) {
      events.length = 0;
      await reread({ ...current, readAt: stamp(at * minute) });
      await wait(2200);
      assert.equal(events.filter(e => e === 'snapshot').length, 1);
    }
    await reread(card('codex', [five(50), seven(50, { holds: { priced: false, cost: 8 } })], { alias, readAt: stamp(-2 * minute) }));
    assert.equal(longOf(account()).estimate?.cost, undefined, '未定价的读数不能沿用上次的金额');
    await reread(card('codex', [five(50), seven(50, { holds: { tokens: 1000100, cost: 10.001 } })], { alias, readAt: stamp(-90000) }));
    await reread(card('codex', [five(50), seven(50)], { alias }));
    assert.deepEqual([longOf(account()).remainingPct, longOf(account()).estimate.tokens], [50, 1000100]);
    await engine.setConfig({ privacy: true });
    assert.ok(!JSON.stringify(engine.snapshot()).includes(alias));
    await engine.setConfig({ privacy: false });
    assert.equal(account().label, alias);
  } finally { await engine.close(); }

  // 只剩最后一次快照：估算仍在；缓存里的备注名在隐私打码时不得显示。
  await rm(join(stateDir, 'sources-checkpoint.json'));
  const boot = async privacy => {
    await createStore(stateDir).write('config', { privacy });
    engine = createEngine({ ...options, gateway: gateway({ accounts: offline, quotas: offline, history: offline }) });
    for (const started of [false, true]) {
      if (started) { engine.start(); await eventually(() => engine.snapshot().health.sources.accounts?.status === 'failed', '未记录离线'); }
      assert.equal(account().label, privacy ? account().defaultLabel : alias);
      assert.equal(JSON.stringify(engine.snapshot()).includes(alias), !privacy);
      assert.equal(longOf(account()).estimate.tokens, 1000100);
      assert.ok(longOf(account()).shortLeft.quotas > 0);
    }
    await engine.close();
  };
  await boot(true);
  await boot(false);

  current = card('codex', [five(50), seven(50)]);
  engine = createEngine({ ...options, gateway: online });
  engine.start();
  try {
    await eventually(() => engine.snapshot().health.directory === 'confirmed' && account().label === account().defaultLabel, 'Magpie 里清空备注名后仍显示旧值');
  } finally { await engine.close(); }
});

test('缓存恢复时身份暂为打码形式，取得真实数据后换成完整值，落盘仍是打码', async t => {
  const directory = await temp(t), stateDir = join(directory, 'state');
  const data = { accounts: [seat('codex', 'a')], gatewayQuotas: [card('codex', [five(60), seven(55)])] };
  const { snapshot } = build(data);
  assert.equal(snapshot.accounts[0].identity, user);
  await createStore(stateDir).write('last-good-snapshot', { version: 1, accounts: snapshot.accounts.map(a => ({ ...a, identity: a.identityMasked })) });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const held = value => async () => { await gate; return { data: value }; };
  const engine = createEngine({ directory, stateDir, direct: {}, gateway: gateway({ accounts: held(data.accounts), quotas: held(data.gatewayQuotas) }) });
  const [cached] = engine.snapshot().accounts;
  assert.equal(cached.identity, cached.identityMasked);
  assert.match(cached.identity, /\*{3}/);
  engine.start();
  try {
    assert.equal(engine.snapshot().accounts[0].identity, cached.identityMasked);
    release();
    await eventually(() => engine.snapshot().accounts[0].identity === user, '真实数据没有换回完整身份');
    assert.equal(engine.snapshot().accounts.length, 1);
    assert.equal(engine.snapshot().accounts[0].identityMasked, cached.identityMasked);
  } finally { await engine.close(); }
  for (const name of ['last-good-snapshot', 'readings']) assert.ok(!readFileSync(join(stateDir, name + '.json'), 'utf8').includes(user), name);
});

test('备注名里的邮箱不写进上次快照；打开隐私打码后重写磁盘上的快照', async t => {
  const directory = await temp(t), stateDir = join(directory, 'state');
  const named = { accounts: async () => ({ data: [seat('codex', 'a')] }), quotas: async () => ({ data: [card('codex', [five(60), seven(55)], { alias: alias + ' ' + user })] }) };
  const engine = createEngine({ directory, stateDir, direct: {}, gateway: gateway(named) });
  const saved = () => readFileSync(join(stateDir, 'last-good-snapshot.json'), 'utf8');
  engine.start();
  try {
    await eventually(() => engine.snapshot().health.directory === 'confirmed' && engine.snapshot().accounts[0]?.windows.length === 2 && existsSync(join(stateDir, 'last-good-snapshot.json')), '没有保存快照');
    assert.equal(engine.snapshot().accounts[0].label, alias + ' ' + user);
    await engine.setConfig({ privacy: true });
    assert.ok(!JSON.stringify(engine.snapshot()).includes(alias));
  } finally { await engine.close(); }
  assert.ok(!saved().includes(alias) && !saved().includes(user));
  assert.ok(!readFileSync(join(stateDir, 'sources-checkpoint.json'), 'utf8').includes(alias));
});

test('合成样例覆盖三种依据、缺项与备注名，重复推导结果不变', async () => {
  const data = await readFixture(new URL('fixtures/lanes-15.json', import.meta.url), now);
  const { snapshot, histories } = build(data, data.config);
  const longs = snapshot.accounts.flatMap(a => a.windows).filter(w => w.shortLeft);
  assert.deepEqual(new Set(longs.map(w => w.shortLeft.basis)), new Set(['history', 'holds', 'plan', undefined]));
  const estimates = snapshot.accounts.flatMap(a => a.windows.map(w => w.estimate));
  assert.ok(estimates.some(e => e?.tokens && !e.cost) && estimates.some(e => e?.cost && !e.tokens) && estimates.some(e => !e));
  assert.equal(snapshot.accounts.find(a => a.pins.includes('codex/demo-3')).label, 'GPT Plus');
  assert.ok(Math.max(...snapshot.accounts.map(a => [...a.label].length)) > 80, '样例应有一个很长的备注名');
  assert.deepEqual(attachEstimates(snapshot.accounts, now, (key, id) => histories.get(key)?.get(id)), snapshot.accounts);
});
