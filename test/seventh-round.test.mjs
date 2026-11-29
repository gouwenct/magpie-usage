import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLanes } from '../lib/core/lanes.mjs';
import { accountSource, isUrgent, quotaLevel, rowWindows } from '../lib/core/presentation.mjs';
import { validateConfig } from '../lib/store.mjs';

const window = (period, status, fresh = 'live') => ({ id: period, period, kind: 'quota', pace: { status }, freshness: { status: fresh } });
const week = window('week', 'slow'), short = window('5h', 'exhausted');
const account = (key, ...windows) => ({ key, windows, on: true });
const mixed = account('mixed', week, short), day = account('day', window('day', 'on-track'));
const group = { id: 'saved', period: 'week', title: '每周', members: ['mixed', 'missing'] };

test('圆点看周窗，5 小时告急或用完仍可筛选告急账号', () => {
  for (const status of ['critical', 'exhausted']) {
    const w = window('5h', status);
    assert.equal(quotaLevel([w, week], mixed), 3);
    assert.equal(isUrgent(w, mixed), true);
  }
  assert.equal(quotaLevel([week, window('week', 'exhausted'), short], mixed), 'out');
});
test('陈旧周窗不会改用新鲜短窗，关闭账号须有实时直读', () => {
  assert.equal(quotaLevel([short, window('week', 'critical', 'stale')], mixed), 'stale');
  assert.equal(quotaLevel([week, short], { on: false }), 'stale');
});
test('无周窗时选最长周期，只有 5 小时则看 5 小时', () => {
  assert.equal(quotaLevel([short, ...day.windows], mixed), 2);
  assert.equal(quotaLevel([short], mixed), 'out');
});
test('自动按锚定周期每账号一次，空窗口可见，分组不影响自动', () => {
  const accounts = [mixed, day, account('empty')];
  const auto = buildLanes(accounts);
  assert.deepEqual(buildLanes(accounts, { favoriteLanes: [group] }), auto);
  assert.deepEqual(auto.lanes.flatMap(l => l.rows.map(r => [r.account, r.primary])), [['day', 'day'], ['mixed', 'week'], ['empty', null]]);
  assert.deepEqual(buildLanes([mixed, account('empty')]), buildLanes([mixed, account('empty')], { view: 'single' }));
  const many = Array.from({ length: 8 }, (_, i) => account('a' + i, week, short));
  assert.deepEqual(buildLanes(many, { favoriteLanes: [group] }), buildLanes(many, { view: 'single' }));
});
test('所有视图显示全部窗口，轨道按选定周期定位，分组仅含合格成员', () => {
  for (const view of ['auto', 'single', 'lanes', 'fav:saved']) {
    const { lanes } = buildLanes([mixed, day], { view, favoriteLanes: [group] });
    const rows = lanes.flatMap(l => l.rows.filter(r => r.account === mixed.key));
    assert.equal(rows.length, view === 'lanes' ? 2 : 1);
    for (const r of rows) assert.deepEqual(rowWindows(mixed, r), [short, week]);
    if (view === 'lanes') assert.deepEqual(rows.map(r => r.primary), ['5h', 'week']);
    if (view === 'fav:saved') {
      assert.equal(lanes.length, 1);
      assert.deepEqual(lanes[0].rows.map(r => r.account), ['mixed']);
      assert.deepEqual(lanes[0].missing, ['missing']);
    }
  }
});
test('配置只放行可用分组视图，找不到分组时回到自动', () => {
  const config = validateConfig({ favoriteLanes: [group], view: 'fav:saved' });
  assert.equal(config.view, 'fav:saved');
  assert.equal(validateConfig({ view: 'fav:missing' }, config).view, 'auto');
  assert.equal(validateConfig({ favoriteLanes: [] }, config).view, 'auto');
});
test('账号来源归并为本机、远程或两者，兼容旧来源', () => {
  for (const [providers, expected] of [[['codex'], '本机'], [['remote-magpie'], '远程'], [['remote-magpie/codex', 'codex'], '本机 · 远程'], [['zai/~keys'], '本机'], [['relay/claude'], '远程']]) {
    assert.equal(accountSource({ providers }), expected);
  }
  assert.equal(accountSource({ origins: ['远端 magpie', '本机'] }), '本机 · 远程');
});
