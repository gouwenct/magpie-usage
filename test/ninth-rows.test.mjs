import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { columnTitles, estimateParts, pairWindows, quotaLabel, shortLeftText } from '../lib/core/presentation.mjs';

// 页面里 ./core/ 由服务映射到 lib/core/；测试按同样布局复制一份再导入，Node 与 Bun 都能跑。
const site = mkdtempSync(join(tmpdir(), 'usage-left-ui-'));
after(() => rmSync(site, { recursive: true, force: true }));
mkdirSync(join(site, 'core'));
writeFileSync(join(site, 'package.json'), '{"type":"module"}');
for (const [from, to] of [['../ui/', ''], ['../lib/core/', 'core']]) {
  const source = fileURLToPath(new URL(from, import.meta.url));
  for (const name of readdirSync(source)) if (/\.m?js$/.test(name)) writeFileSync(join(site, to, name), readFileSync(join(source, name)));
}
const load = name => import(pathToFileURL(join(site, name)).href);
const { bothPct, compact, dualPct, duration, estimateText, identityOf, paceLabel, publicAccount, readLabel, usd } = await load('format.js');
const { laneHTML } = await load('lane.js');
const { createPanels } = await load('panels.js');

const now = Date.parse('2026-12-16T04:00:00Z');
const hour = 3600000;
const at = hours => new Date(now + hours * hour).toISOString();
const spans = { '5h': 18000, day: 86400, week: 604800, month: 2592000, 'span:14d': 1209600 };
const names = { '5h': '5 hours', day: 'Daily', week: '7 days', month: 'Monthly', 'span:14d': '14 days' };
const win = (period, other = {}) => ({ id: period + ':' + (other.scope?.pool || other.scope?.model || other.name || ''), name: names[period], period, kind: 'quota',
  spanSec: spans[period], remainingPct: 33, resetsAt: at(3.4), trail: [], freshness: { status: 'live' },
  pace: { status: 'on-track', expectedPct: 40, deltaPct: -7 }, ...other });
const person = (windows, other = {}) => ({ key: 'openai:acct:1', vendor: 'openai', kind: 'subscription', label: '3日 huanglab', defaultLabel: 'GPT Plus',
  identity: 'huanglab-ai1@example.com', identityMasked: 'h***@example.com', on: true, subscript: 1, showSubscript: false, providers: ['codex'],
  windows, tags: [], speed: {}, freshness: { status: 'live', readAt: at(-.1), reason: '读数来自 Magpie 网关' }, ...other });
function render(account, { config = {}, lane = {}, open = false } = {}) {
  const primary = account.windows.find(w => w.period !== '5h') || account.windows[0];
  const record = { id: 'single', kind: 'single', period: 'week', title: '每周主赛道', collapsed: false,
    rows: [{ account: account.key, primary: primary?.id ?? null, secondary: [], overviewWindows: account.windows.map(w => w.id) }], ...lane };
  return laneHTML(record, { lookup: new Map([[account.key, account]]), config: { favoriteLanes: [], hidden: [], aliases: {}, display: 'remaining', ...config },
    snapshot: { speed: {} }, now, open: new Set(open ? ['single|' + account.key] : []), offOpen: new Set(), sort: new Map(), chartWindows: new Map(), onlyUrgent: false, hot: new Set() });
}
const layout = windows => pairWindows(windows).map(({ short, long }) => [short?.id, long?.id]);
const identity = html => visible(/<span class="identity-text">.*?<\/button>/s.exec(html)[0]).trim();
const visible = html => html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/\s+/g, ' ');

test('同一额度池的 5H 与更长窗口配成一行，只有长窗口时左列留空', () => {
  const five = win('5h'), week = win('week'), month = win('month');
  assert.deepEqual(layout([week, five]), [[five.id, week.id]]);
  assert.deepEqual(layout([week]), [[undefined, week.id]]);
  assert.deepEqual(layout([five]), [[five.id, undefined]]);
  assert.deepEqual(layout([month, week, five]), [[five.id, week.id], [undefined, month.id]], '多出来的长窗口继续排右列');
  assert.deepEqual(layout([win('day'), win('span:14d')]), [[undefined, 'day:'], [undefined, 'span:14d:']], '1 天及以上都在右列');
  assert.deepEqual(layout([win('span:3h', { spanSec: 10800 }), week]), [['span:3h:', week.id]]);
  assert.deepEqual(layout([]), []);
});

test('多个额度池各占一行，顺序不随读数变化；模型专用窗口不与通用 5H 混在一行', () => {
  const gemini = { pool: 'Gemini' }, claude = { pool: 'Claude' };
  const pools = [win('5h', { scope: gemini }), win('5h', { scope: claude }), win('week', { scope: gemini }), win('week', { scope: claude })];
  const expected = [['5h:Claude', 'week:Claude'], ['5h:Gemini', 'week:Gemini']];
  assert.deepEqual(layout(pools), expected);
  assert.deepEqual(layout([...pools].reverse()), expected);
  const opus = win('week', { id: 'opus', name: '7 days (Opus)', scope: { model: 'Opus' } });
  assert.deepEqual(layout([opus, win('week'), win('5h')]), [['5h:', 'week:'], [undefined, 'opus']]);
});

test('余额、无限额、无周期积分放右列；带金额的 5H 仍在左列', () => {
  const balance = win('credits', { name: '余额', kind: 'balance', spanSec: undefined, remainingPct: undefined });
  const unlimited = win('5h', { id: 'free', kind: 'unlimited' });
  assert.deepEqual(layout([balance, win('week'), win('5h')]), [['5h:', 'week:'], [undefined, balance.id]]);
  assert.deepEqual(layout([unlimited]), [[undefined, 'free']]);
  assert.deepEqual(layout([win('5h', { kind: 'credit', limit: 200, amount: 10 })]), [['5h:', undefined]]);
});

test('短名与表头', () => {
  const label = (period, other) => { const { short, scope } = quotaLabel(win(period, other)); return [short, scope]; };
  assert.deepEqual(label('5h'), ['5H', '']);
  assert.deepEqual(label('day'), ['1D', '']);
  assert.deepEqual(label('week', { name: 'Weekly' }), ['7D', '']);
  assert.deepEqual(label('month'), ['30D', '']);
  assert.deepEqual(label('span:14d'), ['14D', '']);
  assert.deepEqual(label('week', { name: '7 days (Opus)' }), ['7D', 'Opus']);
  assert.deepEqual(label('5h', { scope: { pool: 'Gemini' } }), ['5H', 'Gemini']);
  assert.deepEqual(label('day', { name: 'GLM-5.3' }), ['1D', 'GLM-5.3']);
  assert.deepEqual(label('week', { name: 'Spend this week' }), ['7D', '本周花费']);
  assert.deepEqual(label('credits', { name: '预付余额', kind: 'balance' }), ['预付余额', '']);
  const balance = win('credits', { name: '余额', kind: 'balance' });
  assert.deepEqual(columnTitles([win('5h'), win('week'), win('week', { scope: { pool: 'Claude' } }), balance]), { short: '5H', long: '7D' });
  assert.deepEqual(columnTitles([win('week'), win('month')]), { short: '', long: '长周期' });
  assert.deepEqual(columnTitles([balance]), { short: '', long: '积分 / 余额' });
});

test('token、美元与时长格式', () => {
  assert.deepEqual([1300000, 412345, 900, 0].map(compact), ['1.3m', '412.3k', '900', '0']);
  assert.deepEqual([0, .004, .01, 9.3, 99.99, 99.996, 1312.5, 1234567].map(usd), ['$0', '<$0.01', '$0.01', '$9.30', '$99.99', '$100', '$1,313', '$1,234,567']);
  assert.equal(estimateText({ tokens: 1300000, cost: 9.3 }), '1.3m token · $9.30');
  assert.equal(estimateText({ tokens: 1300000 }), '1.3m token');
  assert.equal(estimateText({ cost: 9.3 }), '$9.30');
  assert.equal(duration((2 * 24 + 3) * hour + 24 * 60000), '2d3h24m');
  assert.equal(duration(3 * hour), '3h');
  assert.equal(duration(0), '0m');
  assert.equal(readLabel({ status: 'stale', readAt: at(-.1) }, now), '6m前');
  assert.equal(readLabel({ status: 'stale', readAt: at(-25.02) }, now), '1d1h前');
  assert.deepEqual(paceLabel(win('week', { resetsAt: at(50), pace: { status: 'critical', emptyAt: at(17) } }), now), ['▲', '提前 1d9h 用完']);
});

test('剩余、已用两个百分比都写出，相加恒为 100', () => {
  for (const left of [0, .4, 33.5, 66.5, 99.6, 100]) {
    const [remaining, used] = [...dualPct(left).matchAll(/(\d+)%/g)].map(m => Number(m[1]));
    assert.equal(remaining + used, 100, String(left));
  }
  assert.equal(dualPct(undefined), '—');
  assert.equal(bothPct(33), '剩余 33%，已用 67%');
});

test('估算按当前比例拆成剩余与已用；缺省、同套餐与只有一项的情形', () => {
  const estimate = { tokens: 1700000, cost: 12.08, basis: 'self' };
  const parts = estimateParts(win('week', { remainingPct: 75, estimate }));
  assert.deepEqual([parts.remaining.tokens, parts.used.tokens, parts.total.tokens, parts.peer], [1275000, 425000, 1700000, false]);
  assert.equal(parts.remaining.cost.toFixed(2), '9.06');
  assert.equal(estimateParts(win('week')), undefined);
  assert.equal(estimateParts(win('week', { estimate, remainingPct: undefined })), undefined);
  assert.equal(estimateParts(win('week', { estimate: { cost: 5, basis: 'plan' } })).remaining.tokens, undefined);

  const html = render(person([win('week', { remainingPct: 75, estimate })]));
  assert.match(html, /class="when-remaining"><span>≈ 1\.3m token · \$9\.06<\/span> <span class="estimate-total">\/ 1\.7m · \$12\.08/);
  assert.match(html, /class="when-used"><span>≈ 425k token · \$3\.02<\/span>/);
  assert.match(html, /token 为输入\+输出，不含缓存；美元按 API 价格折算，不是实际扣费/);
  const peer = render(person([win('week', { remainingPct: 75, estimate: { ...estimate, basis: 'plan' } })]));
  assert.match(peer, /约 1\.3m token/);
  assert.match(peer, /按同套餐的其它账号估算/);
  const missing = render(person([win('week')]));
  assert.match(missing, /预测 —/);
  assert.match(missing, /Magpie 没有提供该账号的整窗估算（远程账号需要远程网关密钥不设账号\/模型限制）/);
});

test('已有金额的额度写金额不写估算；过期积分保留', () => {
  const credit = render(person([win('month', { kind: 'credit', remainingPct: 92.345, limit: 200, amount: 184.69, unit: 'USD', estimate: { tokens: 5, cost: 1 } })]));
  assert.match(credit, /when-remaining">184\.69 \/ 200 USD<\/span><span class="when-used">15\.31 \/ 200 USD/);
  assert.doesNotMatch(credit, /预测|token/);
  const wallet = win('credits', { name: '余额', kind: 'balance', spanSec: undefined, remainingPct: undefined, resetsAt: undefined, amount: 1050, unit: '积分',
    runsOut: 300, runsOutAt: at(14 * 24), waste: 122, pace: { status: 'balance' } });
  const text = visible(render(person([wallet])));
  assert.match(text, /余额 1,050 积分/);
  assert.match(text, /300 积分 · 14d后过期 · 预计剩 122/);
  assert.match(text, /14d 批次到期/);
  assert.match(visible(render(person([win('week', { kind: 'unlimited', remainingPct: undefined, resetsAt: undefined, pace: { status: 'unlimited' } })]))), /7D 无限额/);
});

test('长窗口折合的 5H 额度：各分支文案', () => {
  const said = value => { const { main, slots, verdict } = shortLeftText(value); return [main, slots, verdict]; };
  assert.deepEqual(said({ quotas: 4.2, slots: 12, basis: 'history' }), ['还剩约 4.2 个 5H 额度', '重置前最多还能用 12 个 5H 窗口', '够用 4 个满额窗口']);
  assert.deepEqual(said({ quotas: 14, slots: 12 })[2], '按满额用也用不完');
  assert.deepEqual(said({ quotas: 12, slots: 12 })[2], '刚好够每个窗口都用满');
  assert.deepEqual(said({ quotas: .6, slots: 3 })[2], '不够用满 1 个窗口');
  assert.deepEqual(said({ quotas: .04, slots: 3 }), ['剩余少于 0.1 个 5H 额度', '重置前最多还能用 3 个 5H 窗口', '不够用满 1 个窗口']);
  assert.deepEqual(said({ quotas: 0, slots: 3 }), ['还剩约 0 个 5H 额度', '重置前最多还能用 3 个 5H 窗口', '7D 额度已用完']);
  assert.deepEqual(said({ slots: 12 }), ['5H 额度折算：历史读数不足', '重置前最多还能用 12 个 5H 窗口', '']);
  assert.deepEqual(said({ quotas: 2, slots: 0 }), ['还剩约 2 个 5H 额度', '', '']);
  assert.match(shortLeftText({ quotas: 1, slots: 2, basis: 'history' }).basis, /本账号历史读数/);
  assert.match(shortLeftText({ quotas: 1, slots: 2, basis: 'holds' }).basis, /Magpie 的整窗估算/);
  assert.match(shortLeftText({ quotas: 1, slots: 2, basis: 'plan' }).basis, /同套餐/);
  for (const basis of ['holds', 'plan']) {
    const rough = shortLeftText({ quotas: 4.2, slots: 12, basis, rough: true });
    assert.equal(rough.main, '还剩约 4.2 个 5H 额度（粗略）');
    assert.match(rough.basis, /误差较大/);
    assert.doesNotMatch(shortLeftText({ quotas: 4.2, slots: 12, basis }).basis, /误差较大/);
  }
});

test('详情里没有节奏结论时仍显示折合的 5H 额度数；没有 shortLeft 不显示', () => {
  const account = other => person([win('5h'), win('week', { resetsAt: at(60), ...other })]);
  const html = visible(render(account({ shortLeft: { quotas: 4.2, slots: 12, basis: 'history' } }), { open: true }));
  assert.match(html, /7D 还剩约 4\.2 个 5H 额度 重置前最多还能用 12 个 5H 窗口 · 够用 4 个满额窗口/);
  assert.doesNotMatch(visible(render(account({}), { open: true })), /个 5H/);
});

test('重置列每个窗口一行，倒计时与时刻分开；状态文字保留', () => {
  const html = render(person([win('5h'), win('week', { resetsAt: at(51.4) })]));
  assert.match(html, /reset-name">5H<\/span><strong>3h24m<\/strong><small>/);
  assert.match(html, /reset-name">7D<\/span><strong>2d3h24m<\/strong><small>周[一二三四五六日] \d\d:\d\d</);
  assert.match(visible(render(person([win('5h', { resetsAt: at(-1), pace: { status: 'expired-pending' } })]))), /5H 已过重置点/);
  assert.match(visible(render(person([win('5h', { resetsAt: undefined, remainingPct: 100, pace: { status: 'idle' } })]))), /5H 未开始 首请求后计时/);
});

test('进度条两层互补，均匀参考固定在已过时间处', () => {
  const html = render(person([win('week')]));
  assert.match(html, /--left:33;--used:67/);
  assert.match(html, /class="reference" style="left:60%"/);
  assert.match(html, /aria-label="每周 剩余 33%，已用 67% · 均匀参考 剩余 40%"/);
});

test('HTML 不随 display 或 showShort 变化，不再有速度列', () => {
  const account = person([win('5h', { estimate: { tokens: 4e5, cost: 2.6, basis: 'self' } }), win('week', { shortLeft: { slots: 3 } }),
    win('month', { kind: 'credit', limit: 200, amount: 66 })], { speed: { outTps: 88, tpm5: 1200 } });
  for (const lane of [{}, { collapsed: true }]) {
    const expected = render(account, { lane, open: true });
    assert.equal(render(account, { lane, open: true, config: { display: 'used', showShort: false } }), expected);
    assert.match(expected, /when-remaining.*when-used/s);
    assert.doesNotMatch(expected, /t\/s|data-row-speed|速度<\/span>/);
  }
});

test('默认显示完整身份；隐私打码开启后任何文字与提示都没有完整邮箱', () => {
  const account = person([win('week')]);
  assert.equal(identityOf(account, false), 'huanglab-ai1@example.com');
  assert.equal(identityOf(account, true), 'h***@example.com');
  for (const privacy of [true, false]) assert.equal(identityOf({ identity: '{{EMAIL_1}}', identityMasked: '{{EMAIL_1}}' }, privacy), '');
  const open = render(account);
  assert.match(open, /aria-label="3日 huanglab · huanglab-ai1@example\.com · 本机"/);
  assert.match(visible(render(account, { open: true })), /账号 GPT Plus · huanglab-ai1@example\.com · 本机/);
  const named = { ...account, label: '备用 huanglab-ai1@example.com', pendingReason: '与 huanglab-ai1@example.com 待匹配' };
  const hidden = render(named, { config: { privacy: true }, open: true });
  assert.doesNotMatch(hidden, /huanglab-ai1@/);
  // 服务端的新快照还没到时，Magpie 备注名也立即不显示；插件别名照常显示，只遮其中的邮箱。
  assert.doesNotMatch(hidden, /备用/);
  assert.match(visible(hidden), /h\*\*\*@example\.com 每周.*账号 GPT Plus · h\*\*\*@example\.com · 本机/);
  const aliased = render(named, { config: { privacy: true, aliases: { [named.key]: '主力 huanglab-ai1@example.com' } }, open: true });
  assert.doesNotMatch(aliased, /huanglab-ai1@|备用/);
  assert.match(visible(aliased), /主力 h\*\*\*@example\.com 每周.*账号 GPT Plus · h\*\*\*@example\.com · 本机/);
  assert.equal(publicAccount(named, { privacy: false, aliases: {} }), named);
});

test('账号名末尾的「 · Team」在铭牌已写明时不重复，其它后缀保留', () => {
  const team = { identity: 'demo@example.com · Team', identityMasked: 'd***@example.com · Team', label: 'GPT Team', defaultLabel: 'GPT Team' };
  assert.equal(identity(render(person([win('week')], { ...team, plan: 'team' }))), 'Team demo@example.com');
  assert.equal(identity(render(person([win('week')], { ...team, plan: 'plus' }))), 'Plus demo@example.com · Team');
});

test('账号列只有名字、套餐铭牌和订阅；没起名的用邮箱当名字，邮箱与来源移到详情', () => {
  const row = other => render(person([win('week')], { plan: 'plus', tags: [{ type: 'reset-credit', count: 1, each: [at(200)] }], ...other }));
  const named = row();
  assert.equal(identity(named), 'Plus 3日 huanglab');
  assert.match(identity(row({ term: { until: at(24 * 20) } })), /^Plus 3日 huanglab 订阅 \d+月\d+日 · 剩 \d+ 天$/);
  assert.match(named, /class="card-dot dot-/, 'Logo 下的重置卡圆点保留');
  assert.match(named, /aria-label="[^"]*重置卡 1 张/);
  assert.doesNotMatch(named, /class="(?:ticket|identity-meta|identity-source)/);
  const unnamed = row({ label: 'GPT Plus' });
  assert.match(unnamed, /<span class="identity-head"><span class="plan-badge plan-t1" title="plus">Plus<\/span><\/span><strong class="identity-name" data-address title="huanglab-ai1@example\.com">huanglab-ai1@example\.com<\/strong>/);
  const masked = render(person([win('week')], { plan: 'plus', label: 'GPT Plus' }), { config: { privacy: true } });
  assert.match(masked, /<strong class="identity-name" data-address title="h\*\*\*@example\.com">h\*\*\*@example\.com<\/strong>/);
  const key = render(person([win('week')], { kind: 'key', plan: '', label: 'Gemini Key', defaultLabel: 'Gemini Key', identity: 'AQ.A...oA-A' }));
  assert.match(key, /<span class="plan-badge plan-key" title="Key">Key<\/span><\/span><strong class="identity-name" title="Gemini Key">Gemini Key<\/strong>/);
  // 有编号时编号在铭牌左边。
  assert.match(row({ showSubscript: true, subscript: 3 }), /<span class="identity-head"><span class="acct-no"[^>]*>3<\/span><span class="plan-badge plan-t1"/);
  // 详情逐张列出重置卡的到期时间。
  const open = render(person([win('week')], { tags: [{ type: 'reset-credit', count: 2, each: [at(30)] }] }), { open: true });
  assert.match(visible(open), /重置卡 2 张 \d+月\d+日 周. \d\d:\d\d 剩 1d6h 到期时间未知/);
});

test('偏好设置不再包含额度显示，保存时也不提交 display', () => {
  const account = person([win('week')]);
  let click, saved;
  const field = value => ({ value, checked: true });
  const form = { addEventListener() {}, reportValidity: () => true, querySelectorAll: () => [],
    elements: { always: field(), critical: field('10'), fast: field('10'), 'direct-claude': field(), 'direct-codex': field(), 'direct-zcode': field(), 'direct-agy': field() } };
  const dialog = { innerHTML: '', open: false, showModal() {}, close() {},
    querySelector: selector => selector === '[data-save]' ? { addEventListener: (_, run) => { click = run; } } : form };
  const state = privacy => ({ config: { aliases: {}, hidden: [], subscripts: {}, directOff: [], display: 'used', privacy }, snapshot: { accounts: [account] } });
  let privacy = false;
  createPanels(dialog, () => state(privacy), value => { saved = value; }, () => {}, () => {}).settings();
  assert.doesNotMatch(dialog.innerHTML, /额度显示|name="display"/);
  assert.match(dialog.innerHTML, /huanglab-ai1@example\.com/);
  click();
  assert.equal(Object.hasOwn(saved, 'display'), false);
  assert.equal(saved.alwaysSubscript, true);
  privacy = true;
  createPanels(dialog, () => state(privacy), () => {}, () => {}, () => {}).settings();
  assert.match(dialog.innerHTML, /h\*\*\*@example\.com/);
  assert.doesNotMatch(dialog.innerHTML, /huanglab-ai1@/);
});
