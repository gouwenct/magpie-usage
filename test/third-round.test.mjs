import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createEngine } from '../lib/engine.mjs';
import { bindKeyCards, buildSnapshot, mergeAccounts, selectDirectAccount } from '../lib/core/merge.mjs';
import { capLongWindowPace } from '../lib/core/pace.mjs';
import { createStore, defaults } from '../lib/store.mjs';
import { canAutoRefresh } from '../lib/scheduler.mjs';
import { usageTail } from '../lib/sources/files.mjs';
import { validateQuotaData } from '../lib/sources/quota-data.mjs';

const epoch = Date.parse('2026-11-28T04:41:00Z'), minute = 60000, hour = 60 * minute;
const stamp = (offset = 0) => new Date(epoch + offset).toISOString();
const user = ['reviewer', 'example.com'].join('@');
const account = (provider, id, extra = {}) => ({ provider, id, pin: provider + '/' + id, user,
  on: true, kind: 'account', plan: 'pro', ...extra });
const key = (provider = 'remote-magpie', id = 'k', label = '预算', on = true) => ({ provider, id,
  pin: provider + '/' + id, kind: 'key', label, on });
const window = (name = '7 days', extra = {}) => ({ name, used: 20, readAt: stamp(), resetsAt: stamp(48 * hour), ...extra });
const card = (provider, windows = [window()], extra = {}) => ({ provider, user, readAt: stamp(), windows, ...extra });
const blank = async () => ({ data: [] });
const gateway = (extra = {}) => ({ accounts: blank, quotas: blank, report: blank, history: blank,
  usage: async () => ({ rows: [] }), refresh: async () => {}, ...extra });
const claude = { email: async () => undefined, usage: async () => assert.fail('unexpected direct read') };
const build = (data, config = defaults) => buildSnapshot(data, { now: epoch, config, health: {}, prefs: {}, rows: [] });
async function eventually(fn, message = '状态未更新') {
  const end = performance.now() + 6000;
  do { if (fn()) return; await wait(20); } while (performance.now() < end);
  assert.fail(typeof message === 'function' ? message() : message);
}
async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-r3-'));
  t.after(async () => {
    const absolute = resolve(directory);
    assert.ok(absolute.startsWith(resolve(tmpdir()) + sep));
    await rm(absolute, { recursive: true, force: true });
  });
  await writeFile(join(directory, 'settings.json'), '{}');
  return directory;
}

test('N1 设置删除及原子替换间隙暂停报告、自动刷新和直读，恢复后解禁', async t => {
  const directory = await temp(t), stateDir = join(directory, 'cache'), path = join(directory, 'settings.json');
  const accounts = [key(), account('claude', 'local'), account('codex', 'missing')];
  const target = build({ accounts }).snapshot.accounts.find(a => a.vendor === 'anthropic').key;
  await createStore(stateDir).write('config', { directClaude: true, directTarget: target });
  let wall = epoch, ticks = 0, reports = 0, posts = 0, direct = 0;
  const engine = createEngine({ directory, stateDir, now: () => wall, clock: () => ticks,
    gateway: gateway({ accounts: async () => ({ data: accounts }), report: async () => { reports++; return { data: [] }; },
      refresh: async () => { posts++; } }),
    claude: { email: async () => user, usage: async () => { direct++; return { lastAt: new Date(wall).toISOString(), windows: [] }; } } });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => reports === 1 && direct >= 1 && engine.snapshot().health.quotaReads === 'auto' &&
      engine.snapshot().health.directory === 'confirmed');
    await unlink(path);
    await eventually(() => engine.snapshot().health.quotaReads === 'unknown');
    const before = [reports, posts, direct];
    wall += 16 * minute; ticks += 16 * minute; await wait(2300);
    assert.deepEqual([reports, posts, direct], before);
    assert.equal(engine.snapshot().health.sources.settings.status, 'failed');
    await writeFile(join(directory, 'settings.next'), '{}');
    await rename(join(directory, 'settings.next'), path);
    await eventually(() => reports === 2 && direct >= 2 && posts === 1, '设置恢复未解禁');
    await unlink(path);
    await eventually(() => engine.snapshot().health.quotaReads === 'unknown');
    const again = [reports, posts, direct];
    wall += 16 * minute; ticks += 16 * minute; await wait(2200);
    assert.deepEqual([reports, posts, direct], again);
  } finally { await engine.close(); }
});

for (const timeout of [false, true]) test('N2 asked 显式刷新' + (timeout ? '超时' : '成功') + '回读 Key 结果，不授予后台许可', async t => {
  const directory = await temp(t);
  await writeFile(join(directory, 'settings.json'), '{"quotaReads":"asked"}');
  let reports = 0, posts = 0, ticks = 0, wall = epoch, used = 20;
  const targets = [];
  const engine = createEngine({ directory, now: () => wall, clock: () => ticks, claude,
    gateway: gateway({ accounts: async () => ({ data: [key()] }),
      report: async () => { reports++; return { data: [card('remote-magpie/~keys',
        [window('Spend this week', { amount: used, limit: 200, unit: 'USD', remaining: 100 - used / 2, readAt: new Date(wall).toISOString() })],
        { kind: 'plan', user: '预算' })] }; },
      refresh: async target => { posts++; targets.push(target); if (timeout) throw Error('刷新结果未确认'); } }) });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => engine.snapshot().accounts.length === 1);
    const id = engine.snapshot().accounts[0].key;
    assert.equal(reports, 0); assert.match(engine.refresh({ account: id }).reason, /全局刷新/);
    assert.equal(engine.refresh({}).started, true);
    await eventually(() => engine.snapshot().accounts[0].windows[0]?.amount === 180 && !engine.snapshot().health.refresh.running);
    assert.equal(reports, 1); assert.deepEqual(targets, [undefined]);
    if (timeout) assert.match(engine.snapshot().health.refresh.lastError, /未确认/);
    wall += 30001; ticks += 30001; used = 40;
    assert.equal(engine.refresh({ account: id }).started, true);
    await eventually(() => engine.snapshot().accounts[0].windows[0]?.amount === 160 && !engine.snapshot().health.refresh.running);
    assert.deepEqual(targets[1], { provider: 'remote-magpie/~keys', user: '预算' });
    wall += 20 * minute; ticks += 20 * minute; await wait(2200);
    assert.equal(reports, 2); assert.equal(posts, 2); assert.equal(engine.snapshot().health.quotaReads, 'asked');
  } finally { await engine.close(); }
});

test('N3 共享 provider/user 的不同席位拒绝行刷新，唯一目标及全局可用', async t => {
  for (const plans of [['pro', 'pro'], ['pro', 'max']]) {
    const accounts = plans.map((plan, i) => account('claude', String(i), { plan, user: i ? user.toUpperCase() : user }));
    const cards = accounts.map(a => card(a.provider, [window()], { id: a.id, plan: a.plan, user: a.user }));
    const merged = mergeAccounts({ accounts, gatewayQuotas: cards }, epoch);
    assert.equal(merged.length, 2); assert.ok(merged.every(a => !a.refreshTarget && /全局/.test(a.refreshReason)));
    assert.ok(mergeAccounts({ accounts, gatewayQuotas: cards.slice(0, 1) }, epoch).every(a => !a.refreshTarget));
    const directory = await temp(t); let posts = 0;
    const engine = createEngine({ directory, claude, gateway: gateway({ accounts: async () => ({ data: accounts }),
      quotas: async () => ({ data: cards }), refresh: async () => { posts++; } }) });
    engine.start();
    try {
      await eventually(() => engine.snapshot().accounts.length === 2);
      assert.match(engine.refresh({ account: engine.snapshot().accounts[0].key }).reason, /多个席位/);
      assert.equal(posts, 0); assert.equal(engine.refresh({}).started, true);
      await eventually(() => posts === 1);
    } finally { await engine.close(); }
  }
  assert.ok(mergeAccounts({ accounts: [account('codex', 'only')], gatewayQuotas: [card('codex')] }, epoch)[0].refreshTarget);
});

for (const mode of ['partial', 'empty', 'missing', 'bad']) test('N4 仅旧快照：' + mode + '文件及二次离线重启保留逐窗底板', async t => {
  const directory = await temp(t), stateDir = join(directory, 'cache');
  const base = build({ accounts: [account('claude', 'old', { on: false })], gatewayQuotas: [card('claude',
    [window('5 hours', { readAt: stamp(-hour), remaining: 50 }), window('7 days', { readAt: stamp(-hour), remaining: 60 })])] }).snapshot;
  await createStore(stateDir).write('last-good-snapshot', base);
  if (mode !== 'missing') await writeFile(join(directory, 'quotas.json'), mode === 'bad' ? '{' : mode === 'empty' ? '{}' :
    JSON.stringify({ old: card('claude', [window('5 hours', { remaining: 40 })]) }));
  const offline = async () => { throw Error('offline'); };
  for (let boot = 0; boot < 2; boot++) {
    const engine = createEngine({ directory, stateDir, now: () => epoch + boot * hour,
      gateway: gateway({ accounts: offline, quotas: offline, history: offline }), claude, readOnly: true });
    engine.start();
    try {
      assert.equal(engine.snapshot().accounts[0].windows.length, 2);
      await eventually(() => engine.snapshot().health.sources.accounts?.status === 'failed');
      const [a] = engine.snapshot().accounts;
      assert.equal(engine.snapshot().accounts.length, 1); assert.equal(a.key, base.accounts[0].key);
      assert.equal(a.on, false); assert.equal(a.windows.length, 2); assert.equal(a.speed.tpm1, 0);
      assert.equal(a.label, base.accounts[0].label); assert.equal(a.plan, base.accounts[0].plan);
      assert.equal(a.windows.find(w => w.period === 'week').readAt, stamp(-hour));
      assert.equal(a.windows.find(w => w.period === '5h').remainingPct, mode === 'partial' ? 40 : 50);
    } finally { await engine.close(); }
  }
});

test('N5 双目录 pin 不因展示去重而得到直读资格，默认开启也不外发', async t => {
  const directory = await temp(t), stateDir = join(directory, 'cache');
  const accounts = [account('claude', 'a', { on: false }), account('anthropic', 'b', { on: false })];
  const merged = mergeAccounts({ accounts }, epoch);
  assert.equal(merged.length, 1); assert.equal(merged[0].pins.length, 2);
  assert.equal(selectDirectAccount(merged, { email: user, directoryReady: true }), undefined);
  let calls = 0;
  const engine = createEngine({ directory, stateDir, claude: { email: async () => user, usage: async () => { calls++; } },
    gateway: gateway({ accounts: async () => ({ data: accounts }) }) });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => engine.snapshot().health.directory === 'confirmed' &&
      /没有/.test(engine.snapshot().health.sources['direct:claude']?.lastError || ''));
    assert.equal(calls, 0); assert.ok(engine.snapshot().accounts.every(a => !a.directRead?.available));
    assert.equal(engine.refresh({ account: merged[0].key, source: 'direct' }).started, false);
  } finally { await engine.close(); }
});

test('N6 普通 provider 的 0/1/2 Key × 0/1/2 plan、迟到、改名、换 Key 与歧义', () => {
  for (const provider of ['zai', 'zcode']) for (let n = 0; n <= 2; n++) for (let m = 0; m <= 2; m++) {
    const accounts = [key(provider, 'a', '甲', false), key(provider, 'b', '乙')].slice(0, n);
    const cards = ['甲', '乙'].slice(0, m).map(user => card(provider, [window()], { kind: 'plan', user }));
    const before = build({ accounts });
    const after = build({ accounts, gatewayQuotas: cards }, { ...defaults, subscripts: before.subscripts, identityKeys: before.identityKeys });
    assert.equal(after.snapshot.accounts.length, Math.max(n, m));
    for (let i = 0; i < n; i++) {
      const old = before.snapshot.accounts.find(a => a.pins.includes(accounts[i].pin));
      const a = after.snapshot.accounts.find(a => a.key === old.key);
      assert.equal(a.subscript, old.subscript); assert.equal(a.on, accounts[i].on);
      assert.equal(a.windows.length, i < m ? 1 : 0);
    }
    assert.equal(after.snapshot.accounts.filter(a => a.pending).length, Math.max(0, m - n));
  }
  const p = 'zai', accounts = [key(p, 'a', '甲')], caps = [card(p, [window()], { kind: 'plan', user: '甲' })];
  const orphan = build({ gatewayQuotas: caps }).snapshot.accounts[0];
  const resolved = build({ accounts, gatewayQuotas: caps }, { ...defaults, aliases: { [orphan.key]: '原别名' },
    favoriteLanes: [{ id: 'fav', title: '收藏', period: 'week', members: [orphan.key] }] });
  assert.equal(resolved.snapshot.accounts[0].label, '原别名');
  assert.deepEqual(resolved.migrated.favoriteLanes[0].members, [resolved.snapshot.accounts[0].key]);
  const bound = bindKeyCards(caps, accounts);
  assert.equal(mergeAccounts({ accounts: [key(p, 'a', '新名称')], gatewayQuotas: bound }, epoch)[0].windows.length, 1);
  const rotated = mergeAccounts({ accounts: [key(p, 'new', '甲')], gatewayQuotas: bound }, epoch);
  assert.equal(rotated.length, 2); assert.equal(rotated.find(a => a.id === 'new').windows.length, 0);
  for (const user of ['', '同名']) {
    const ambiguous = mergeAccounts({ accounts: user ? [key(p, 'a', user), key(p, 'b', user)] : accounts,
      gatewayQuotas: [card(p, [window()], { kind: 'plan', user })] }, epoch);
    assert.ok(ambiguous.some(a => a.pending && !a.refreshTarget && a.pendingReason));
  }
  const sub = mergeAccounts({ accounts: [account('codex', 's')], gatewayQuotas: [card('codex', [window()], { kind: 'plan' })] }, epoch);
  assert.equal(sub.length, 1); assert.equal(sub[0].kind, 'subscription');
});

for (const scope of ['model', 'pool']) test('N7 同名不同' + scope + '保留两窗、耗尽告警及检查点重启', async t => {
  const directory = await temp(t), stateDir = join(directory, 'cache'), accounts = [account('codex', 'a')];
  const cards = [card('codex', [window('7 days', { [scope]: 'A', remaining: 0 }), window('7 days', { [scope]: 'B', remaining: 80 })])];
  const check = (snapshot, offline = false) => {
    assert.equal(snapshot.accounts[0].windows.length, 2);
    assert.equal(new Set(snapshot.accounts[0].windows.map(w => w.id)).size, 2);
    assert.ok(snapshot.accounts[0].windows.some(w => w.remainingPct === 0 && w.pace.status === 'exhausted'));
    assert.ok(snapshot.alerts.some(a => a.type === (offline ? 'stale' : 'exhausted')));
  };
  check(build({ accounts, gatewayQuotas: cards }).snapshot);
  let engine = createEngine({ directory, stateDir, now: () => epoch, claude,
    gateway: gateway({ accounts: async () => ({ data: accounts }), quotas: async () => ({ data: cards }) }) });
  engine.start();
  try { await eventually(() => engine.snapshot().accounts[0]?.windows.length === 2); check(engine.snapshot()); }
  finally { await engine.close(); }
  const offline = async () => { throw Error('offline'); };
  engine = createEngine({ directory, stateDir, now: () => epoch, claude,
    gateway: gateway({ accounts: offline, quotas: offline, history: offline }) });
  engine.start();
  try { await eventually(() => engine.snapshot().health.sources.accounts?.status === 'failed'); check(engine.snapshot(), true); }
  finally { await engine.close(); }
});

test('N7 省略范围时仅继承唯一兼容模型，多池时匿名窗口不能覆盖已知池', () => {
  const accounts = [account('codex', 'a')];
  const single = build({ accounts, fileQuotas: [card('codex', [window('7 days', { remaining: 50 })])],
    gatewayQuotas: [card('codex', [window('7 days', { remaining: 80, readAt: stamp(-10000) })], { model: 'Opus' })] }).snapshot;
  assert.equal(single.accounts[0].windows.length, 1);
  assert.equal(single.accounts[0].windows[0].scope.model, 'Opus');
  assert.equal(single.accounts[0].windows[0].remainingPct, 50);
  const multi = build({ accounts, fileQuotas: [card('codex', [window('7 days', { pool: 'A', remaining: 0 }),
    window('7 days', { pool: 'B', remaining: 80 })])], gatewayQuotas: [card('codex', [window('7 days', { remaining: 90 })])] }).snapshot;
  assert.equal(multi.accounts[0].windows.length, 3);
  assert.ok(multi.alerts.some(a => a.type === 'exhausted'));
});

test('N8 新鲜兄弟窗不阻止未知时间主要窗的有界补读', async t => {
  const directory = await temp(t); let wall = epoch, ticks = 0, posts = 0;
  const engine = createEngine({ directory, now: () => wall, clock: () => ticks, claude,
    gateway: gateway({ accounts: async () => ({ data: [account('codex', 'a')] }),
      quotas: async () => ({ data: [card('codex', [window('5 hours', { readAt: new Date(wall).toISOString() }),
        window('7 days', { readAt: 'unknown' })])] }), refresh: async () => { posts++; } }) });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => engine.snapshot().accounts[0]?.freshness.status === 'partial-stale');
    wall += 9 * minute; ticks += 9 * minute; await wait(2200); assert.equal(posts, 0);
    wall += 2 * minute; ticks += 2 * minute;
    await eventually(() => posts === 1);
    wall += 2 * minute; ticks += 2 * minute; await wait(2200); assert.equal(posts, 1);
    assert.equal(canAutoRefresh({ mode: 'active', quotaReads: 'auto', now: wall,
      accounts: [{ on: true, missingSince: epoch, windows: [{ readAt: 'unknown' }] }] }), true);
  } finally { await engine.close(); }
});

test('N9 普通报告诊断区分下游权限与预算，并丢弃原始敏感错误正文', async t => {
  const directory = await temp(t);
  const input = { data: [card('remote-magpie', [], { kind: 'plan', user: '',
    error: 'remote magpie tells this key none of its quotas ' + user }),
    card('remote-magpie/~keys', [window()], { kind: 'plan', user: '预算' })] };
  const checked = validateQuotaData(input, 'report');
  assert.equal(checked.data[0].issueCode, 'downstream-permission');
  assert.equal(JSON.stringify(checked).includes(user), false);
  const engine = createEngine({ directory, claude, gateway: gateway({ accounts: async () => ({ data: [key()] }), report: async () => input }) });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => engine.snapshot().health.sources.report?.status === 'partial');
    const source = engine.snapshot().health.sources.report;
    assert.match(source.lastError, /remote-magpie.*套餐卡.*权限不足.*远端未开放下游账号额度.*Key 自身预算读取正常/);
    assert.equal(source.lastError.includes(user), false); assert.equal(engine.snapshot().accounts.length, 1);
    assert.equal(engine.snapshot().accounts[0].windows.length, 1);
  } finally { await engine.close(); }
});

test('N10 JSONL 累计坏行和裁剪保留，合法替换解除当前降级', async t => {
  const directory = await temp(t), path = join(directory, 'usage.jsonl'), tail = usageTail(path);
  await writeFile(path, JSON.stringify({ padding: 'x'.repeat(2097200) }) + '\n{bad}\n');
  await tail.read();
  assert.equal(tail.health().currentClipped, true); assert.equal(tail.health().currentInvalid, 1);
  await writeFile(path, JSON.stringify({ t: stamp(), in: 1 }) + '\n'); await tail.read();
  assert.equal(tail.health().currentClipped, false); assert.equal(tail.health().currentInvalid, 0);
  assert.equal(tail.health().invalid, 1); assert.equal(tail.health().clippedCount, 1); assert.ok(tail.health().lastIssueAt);
});

test('前端 N3 周窗预测遵守等待重置和每个短周期用量上限，其他池与未耗尽短窗不封顶', () => {
  const short = { period: '5h', spanSec: 18000, remainingPct: 0, resetsAt: stamp(3 * hour), freshness: { status: 'live' } };
  const long = { period: 'week', spanSec: 604800, remainingPct: 84, resetsAt: stamp(150 * hour),
    trail: [{ at: stamp(-hour), left: 100 }, { at: stamp(), left: 84 }],
    pace: { status: 'critical', burnPctPerHour: 16, emptyAt: stamp(5.25 * hour), atResetPct: 0, active: true } };
  const [, capped] = capLongWindowPace([short, long], epoch);
  assert.equal(capped.pace.cadenceCapped, true); assert.equal(capped.pace.burnPctPerHour, 3.2);
  assert.equal(capped.pace.emptyAt, stamp(28 * hour)); assert.equal(capped.pace.status, 'fast');
  const [, affordable] = capLongWindowPace([short, { ...long, resetsAt: stamp(6 * hour) }], epoch);
  assert.equal(affordable.pace.atResetPct, 68);
  assert.equal(capLongWindowPace([{ ...short, remainingPct: 30 }, long], epoch)[1], long);
  const scoped = { ...long, scope: { pool: 'separate' } };
  assert.equal(capLongWindowPace([short, scoped], epoch)[1], scoped);
});

test('N4 旧快照底板在目录恢复后仍逐窗保留，并跨带目录检查点重启', async t => {
  const directory = await temp(t), stateDir = join(directory, 'cache');
  const original = account('claude', 'restored', { on: false });
  const base = build({ accounts: [original], gatewayQuotas: [card('claude', [window('5 hours', { remaining: 50 }),
    window('7 days', { remaining: 60 })])] }).snapshot;
  base.accounts[0].subscript = 7;
  await createStore(stateDir).write('last-good-snapshot', base);
  await writeFile(join(directory, 'quotas.json'), JSON.stringify({ one: card('claude', [window('5 hours', { remaining: 40 })]) }));
  const offline = async () => { throw Error('offline'); };
  for (let boot = 0; boot < 2; boot++) {
    const engine = createEngine({ directory, stateDir, now: () => epoch + boot * hour, readOnly: true, claude,
      gateway: gateway({ accounts: async () => ({ data: [{ ...original, on: true }] }), quotas: offline, history: offline }) });
    try {
      engine.start();
      await eventually(() => engine.snapshot().health.directory === 'confirmed');
      const [a] = engine.snapshot().accounts;
      assert.equal(a.key, base.accounts[0].key); assert.equal(a.on, true); assert.equal(a.subscript, 7);
      assert.equal(a.windows.length, 2); assert.equal(a.windows.find(w => w.period === 'week').remainingPct, 60);
      await engine.setConfig({ aliases: { [a.key]: '保留的别名' } });
      assert.equal(engine.snapshot().accounts[0].label, '保留的别名');
    } finally { await engine.close(); }
  }
});
