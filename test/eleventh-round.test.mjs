import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createEngine } from '../lib/engine.mjs';
import { buildSnapshot } from '../lib/core/merge.mjs';
import { validateQuotaData } from '../lib/sources/quota-data.mjs';
import { defaults } from '../lib/store.mjs';

const now = Date.now(), minute = 60000, day = 86400000;
const stamp = offset => new Date(now + offset).toISOString();
const user = ['owner.demo', 'example.com'].join('@');
const seat = (provider = 'codex') => ({ provider, id: 'a', pin: provider + '/a', user, on: true, kind: 'account', plan: 'plus' });
const week = { name: '7 days', remaining: 50, resetsAt: stamp(3 * day) };
const held = { count: 1, until: stamp(8 * day), each: [{ until: stamp(8 * day) }] };
const card = (provider, readAt, extra = {}) => ({ provider, user, plan: 'plus', readAt: stamp(readAt), windows: [week], ...extra });
const cardsOf = account => account.tags.find(t => t.type === 'reset-credit')?.count ?? 0;
const build = data => buildSnapshot({ ...data, gatewayQuotas: validateQuotaData(data.gatewayQuotas || [], 'quotas').data },
  { now, config: defaults, prefs: {}, health: {}, rows: [] }).snapshot.accounts;

test('Magpie 不再返回 resets 的 Codex 卡表示卡已用完，较旧的读数不能把卡留下', () => {
  const accounts = [seat()];
  // 本机较新、远程较旧：远程还记着那张卡。
  assert.equal(cardsOf(build({ accounts, gatewayQuotas: [card('codex', -minute), card('remote-magpie/codex', -10 * minute, { resets: held })] })[0]), 0);
  // 远程更新：卡还在。
  assert.equal(cardsOf(build({ accounts, gatewayQuotas: [card('codex', -10 * minute), card('remote-magpie/codex', -minute, { resets: held })] })[0]), 1);
  // 读取失败或没有额度窗口的卡说明不了什么。
  for (const extra of [{ error: 'x' }, { windows: [] }, { readAt: undefined }]) {
    assert.equal(cardsOf(build({ accounts, gatewayQuotas: [{ ...card('codex', -minute), ...extra }, card('remote-magpie/codex', -10 * minute, { resets: held })] })[0]), 1, JSON.stringify(extra));
  }
  // 本机直读没带张数时不算零张；非 Codex 的卡也照旧。
  const direct = { codex: { provider: 'codex', id: 'a', user, plan: 'plus', readAt: stamp(-minute), windows: [{ name: '7 days', used: 50, resetsAt: stamp(3 * day) }] } };
  assert.equal(cardsOf(build({ accounts, direct, gatewayQuotas: [card('codex', -10 * minute, { resets: held })] })[0]), 1);
  const zcode = [{ ...seat('zcode') }];
  assert.equal(cardsOf(build({ accounts: zcode, gatewayQuotas: [card('zcode', -minute), card('remote-magpie/zcode', -10 * minute, { resets: held })] })[0]), 1);
});

async function eventually(read, message) {
  const end = performance.now() + 6000;
  do { if (read()) return; await wait(20); } while (performance.now() < end);
  assert.fail(message);
}
test('引擎：同一张卡的新读数不带 resets 时清掉缓存里的旧卡，读取失败时保留', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-r11-')), stateDir = join(directory, 'state');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'settings.json'), '{"quotaReads":"asked"}');
  let current = card('codex', -5 * minute, { resets: held }), ticks = 0, reads = 0;
  const gateway = { accounts: async () => ({ data: [seat()] }), quotas: async () => { reads++; return { data: [structuredClone(current)] }; }, history: async () => ({ data: [] }),
    report: async () => ({ data: [] }), usage: async () => ({ rows: [] }), refresh: async () => {} };
  const engine = createEngine({ directory, stateDir, direct: {}, gateway, clock: () => performance.now() + ticks });
  const count = () => engine.snapshot().accounts[0] ? cardsOf(engine.snapshot().accounts[0]) : -1;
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
    await eventually(() => count() === 1 && engine.snapshot().health.directory === 'confirmed', '没有读到重置卡');
    await reread({ ...card('codex', -4 * minute), error: '读取失败' });
    assert.equal(count(), 1, '读取失败不应清掉');
    await reread(card('codex', -3 * minute));
    assert.equal(count(), 0, '用掉最后一张后仍显示');
    await reread(card('codex', -2 * minute, { resets: held }));
    assert.equal(count(), 1, '又有新卡时应显示');
  } finally { await engine.close(); }
});

test('引擎：账号换了套餐，Magpie 不再返回旧套餐的卡时，旧卡和它的重置卡一起删掉', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-r11-')), stateDir = join(directory, 'state');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'settings.json'), '{"quotaReads":"asked"}');
  const other = ['other.demo', 'example.com'].join('@');
  let current = [card('remote-magpie/codex', -5 * minute, { resets: held }), card('remote-magpie/codex', -5 * minute, { user: other, resets: held })], ticks = 0, reads = 0;
  const gateway = { accounts: async () => ({ data: [] }), quotas: async () => { reads++; return { data: structuredClone(current) }; }, history: async () => ({ data: [] }),
    report: async () => ({ data: [] }), usage: async () => ({ rows: [] }), refresh: async () => {} };
  const engine = createEngine({ directory, stateDir, direct: {}, gateway, clock: () => performance.now() + ticks });
  const rows = () => engine.snapshot().accounts.map(a => [a.plan, cardsOf(a)]).sort();
  engine.start();
  try {
    await eventually(() => rows().length === 2, '没有读到两个账号');
    current = [card('remote-magpie/codex', -minute, { plan: 'prolite' }), card('remote-magpie/codex', -minute, { user: other, resets: held })];
    ticks += 31000;
    assert.equal(engine.refresh({}).started, true);
    await eventually(() => reads > 1 && !engine.snapshot().health.refresh.running, '没有重新读取');
    await wait(600);
    assert.deepEqual(rows(), [['plus', 1], ['prolite', 0]], '旧套餐的卡应删掉，别的账号不受影响');
    // Magpie 暂时没返回某个账号时照旧保留。
    current = [card('remote-magpie/codex', 0, { plan: 'prolite' })];
    ticks += 31000;
    engine.refresh({});
    await eventually(() => reads > 2 && !engine.snapshot().health.refresh.running, '没有再次读取');
    await wait(600);
    assert.deepEqual(rows(), [['plus', 1], ['prolite', 0]]);
  } finally { await engine.close(); }
});
