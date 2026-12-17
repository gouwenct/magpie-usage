import assert from 'node:assert/strict';
import test from 'node:test';
import { describe, keyOf, matchNodes, mergeClasses, steadyNodes } from '../ui/morph.js';
import { axisTicks, createConfig, isLate, trackLabel } from '../ui/state.js';

test('开关立即生效，未确认期间旧配置和旧推送不能翻回去', () => {
  const config = createConfig({ display: 'remaining', showShort: true, view: 'auto' });
  const change = config.begin({ display: 'used' });
  assert.equal(config.value.display, 'used');
  config.receive({ display: 'remaining', view: 'lanes' });
  assert.equal(config.value.display, 'used');
  assert.equal(config.value.view, 'lanes', '其它字段照常更新');
  config.receive({ display: 'used' });
  change.end();
  assert.equal(config.value.display, 'used');
});
test('另一窗口已开启隐私打码时，迟到的启动配置、推送和同毫秒旧快照不能取消打码', () => {
  const config = createConfig({ privacy: false, display: 'remaining' });
  const current = { configRevision: 2, privacy: true, display: 'used' };
  const stale = { configRevision: 1, privacy: false, display: 'remaining' };
  config.receive(current);
  assert.equal(config.receive(stale), false);
  assert.deepEqual(config.value, current);
  assert.equal(config.receive({ ...current, aliases: {} }), true);
  const snapshot = plugin => ({ bootId: 'same', generatedAt: new Date(0).toISOString(), prefs: { plugin } });
  assert.equal(isLate(snapshot(current), snapshot(stale)), true);
  assert.equal(isLate(snapshot(stale), snapshot(current)), false);
});

test('连点以最后一次为准，被盖掉的保存不再发送', () => {
  const config = createConfig({ display: 'remaining', privacy: false });
  const first = config.begin({ display: 'used' }), second = config.begin({ display: 'remaining' });
  const other = config.begin({ privacy: true }), last = config.begin({ display: 'used' });
  assert.deepEqual([first, second, other, last].map(change => change.superseded()), [true, true, false, false]);
  first.end();
  second.end();
  assert.deepEqual(config.value, { display: 'used', privacy: true });
});
test('保存失败回到服务端的值，后面的点击不受影响', () => {
  const config = createConfig({ display: 'remaining', showShort: true });
  const failed = config.begin({ showShort: false }), next = config.begin({ display: 'used' });
  failed.end();
  failed.end();
  assert.deepEqual(config.value, { display: 'used', showShort: true });
  next.end();
  assert.deepEqual(config.value, { display: 'remaining', showShort: true });
});
test('只有开关类字段乐观生效，混合改动必须发送', () => {
  const config = createConfig({ display: 'remaining', hidden: [] });
  const mixed = config.begin({ display: 'used', hidden: ['a'] });
  assert.deepEqual(config.value, { display: 'used', hidden: [] });
  config.begin({ display: 'remaining' });
  assert.equal(mixed.superseded(), false);
});
test('晚到的旧快照忽略，换了服务或时钟回调时照常接受', () => {
  const at = (seconds, bootId = 'a') => ({ bootId, generatedAt: new Date(1.8e12 + seconds * 1000).toISOString() });
  assert.equal(isLate(undefined, at(0)), false);
  assert.equal(isLate(at(10), at(8)), true);
  assert.equal(isLate(at(10), at(10)), false);
  assert.equal(isLate(at(10), at(12)), false);
  assert.equal(isLate(at(10), at(8, 'b')), false);
  assert.equal(isLate(at(600), at(0)), false);
});

test('赛道标签按周期给短名', () => {
  assert.deepEqual(['5h', 'day', 'week', 'month', 'span:14d', 'span:3h', 'credits'].map(trackLabel), ['5H', '1D', '7D', '30D', '14D', '3H', '积分']);
});
test('刻度取整，周期再长也不超过六格', () => {
  const left = (span, unit) => axisTicks(span).map(tick => tick.left / unit);
  assert.deepEqual(left(5 * 3600, 3600), [4, 3, 2, 1]);
  assert.deepEqual(left(86400, 3600), [18, 12, 6]);
  assert.deepEqual(left(7 * 86400, 86400), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual(left(14 * 86400, 86400), [12, 10, 8, 6, 4, 2]);
  assert.deepEqual(left(30 * 86400, 86400), [25, 20, 15, 10, 5]);
  assert.ok(axisTicks(5 * 3600).every(tick => tick.position > 0 && tick.position < 1));
  assert.deepEqual(axisTicks(Infinity), []);
});

const element = (nodeName, attributes = {}) => ({ nodeName, getAttribute: name => attributes[name] ?? null });
const pair = (old, next) => matchNodes(old.map(describe), next.map(describe));
test('节点键优先取稳定标识，操作按钮带上取值', () => {
  assert.equal(keyOf(element('DIV', { 'data-row': 'a|b', 'data-account': 'b' })), 'data-row=a|b');
  assert.notEqual(keyOf(element('BUTTON', { 'data-action': 'view', 'data-value': 'auto' })), keyOf(element('BUTTON', { 'data-action': 'view', 'data-value': 'single' })));
  assert.equal(keyOf(element('SPAN', { class: 'bar' })), '');
});
test('带键节点跟着键走，键或标签不同才新建', () => {
  const row = key => element('DIV', { 'data-row': key });
  assert.deepEqual(pair([row('a'), row('b'), row('c')], [row('c'), row('a'), row('d')]), [2, 0, -1]);
  assert.deepEqual(pair([row('a')], [element('SECTION', { 'data-row': 'a' })]), [-1]);
  assert.deepEqual(pair([element('DIV')], [row('a')]), [-1]);
});
test('无键节点先配同类名的，类名变了仍复用同标签节点', () => {
  const div = name => element('DIV', { class: name });
  assert.deepEqual(pair([div('axis-line'), div('projection')], [div('projection')]), [1]);
  assert.deepEqual(pair([div('fast')], [div('slow')]), [0]);
  assert.deepEqual(pair([{ nodeName: '#text' }, div('x')], [div('x'), { nodeName: '#text' }]), [1, 0]);
});
test('重新排序时只搬动最少的节点', () => {
  assert.deepEqual([...steadyNodes([1, 2, 3, 0])].sort(), [1, 2, 3]);
  assert.deepEqual([...steadyNodes([3, 0, 1, 2])].sort(), [0, 1, 2]);
  assert.deepEqual([...steadyNodes([0, -1, 1])].sort(), [0, 1]);
  assert.equal(steadyNodes([-1, -1]).size, 0);
});
test('更新类名时保留联动与跳转高亮', () => {
  assert.equal(mergeClasses('account-block linked', 'account-block account-off'), 'account-block account-off linked');
  assert.equal(mergeClasses('a highlight linked', 'b'), 'b linked highlight');
  assert.equal(mergeClasses('a old', 'a'), 'a');
});
