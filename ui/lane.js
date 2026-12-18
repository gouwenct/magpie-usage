import { tracksHTML } from './track.js';
import { clamp, DAY, periodTitle, time } from './core/periods.mjs';
import { compareWindows } from './core/pace.mjs';
import { accountLabel, bothPct, compact, dual, dualPct, duration, escape as e, clockIcon, estimateText, identityOf, labelOf, cardDate, cardsFor, cardSummary, mark, paceLabel, pct, publicAccount, readLabel, spark, subscriptHTML, subscriptionOf, subscriptionText, units, wall, windowName } from './format.js';

import { accountSource, creditColor, planBadge, planTier, columnTitles, estimateParts, historicalWindow, isUrgent, offline, older, paceWindow, pairWindows, quotaLabel, showPace, rowWindows, shortLeftText, worstWindow } from './core/presentation.mjs';

const windowFor = (a, id) => a?.windows.find(w => w.id === id);
const button = (action, text, title, attrs = '') => '<button type="button" class="control icon-button quiet" data-action="' + action +
  '" aria-label="' + e(title) + '" title="' + e(title) + '" ' + attrs + '>' + text + '</button>';
const shortTitle = w => { const { short, scope } = quotaLabel(w); return short + (scope ? ' ' + scope : ''); };
const contextKey = (lane, account) => lane + '|' + account;
export function laneHTML(lane, state) {
  const { lookup, config, snapshot, offOpen, sort } = state;
  const allowed = lane.rows.filter(row => lookup.has(row.account) && (!state.onlyUrgent || state.hot.has(row.account)));
  if (!allowed.length && lane.kind !== 'favorite') return '';
  const get = row => publicAccount(lookup.get(row.account), config);
  const primary = row => windowFor(get(row), row.primary);
  const flagged = allowed.filter(row => rowWindows(get(row), row).some(w => isUrgent(w, get(row)))).length;
  const ordering = sort.get(lane.id) || 'urgent';
  const rows = [...allowed];
  const compare = (x, y) => (x && y ? compareWindows(x, y) : !x - !y);
  if (ordering === 'reset') rows.sort((a, b) => (time(primary(a)?.resetsAt) || Infinity) - (time(primary(b)?.resetsAt) || Infinity) || compare(primary(a), primary(b)));
  else if (ordering === 'vendor') rows.sort((a, b) => get(a).vendor.localeCompare(get(b).vendor) || get(a).subscript - get(b).subscript);
  else rows.sort((a, b) => compare([...get(a).windows].sort(compareWindows)[0], [...get(b).windows].sort(compareWindows)[0]));
  const fold = rows.filter(row => get(row).on === true && get(row).windows.length).length >= 6;
  const main = fold ? rows.filter(row => !offline(get(row))) : rows;
  const off = fold ? rows.filter(row => offline(get(row))) : [];
  const collapsible = lane.collapsed ? rows.slice(0, 3).filter(primary).map(row => {
    const a = get(row), cards = cardsFor(a, state.now), left = primary(row).remainingPct;
    return '<button class="mini-summary" data-action="jump" data-account="' + e(a.key) + '" aria-label="' +
      e([labelOf(a), bothPct(left), cardSummary(cards, state.now)].filter(Boolean).join(' · ')) + '">' +
      mark(a, state.now, true, cards) + '<strong>' + dualPct(left) + '</strong></button>';
  }).join('') : '';
  const titles = columnTitles(rows.flatMap(row => rowWindows(get(row), row)));
  const even = ' title="竖线是均匀消耗时此刻应有的位置"';
  const groups = config.favoriteLanes.filter(f => f.enabled !== false);
  const index = groups.findIndex(f => 'fav:' + f.id === lane.id);
  const tools = lane.kind === 'favorite' ? button('edit-favorite', '✎', '编辑分组') +
    button('move-left', '←', '左移分组', index <= 0 ? 'disabled' : '') + button('move-right', '→', '右移分组', index >= groups.length - 1 ? 'disabled' : '') +
    button('delete-favorite', '×', '删除分组') : '';
  return '<article class="lane" data-lane="' + e(lane.id) + '">' +
    '<header class="lane-head"><div class="lane-heading">' +
    '<div><h2>' + e(lane.title) + (lane.kind === 'favorite' ? '<span class="period-note">' + e(periodTitle(lane.period)) + '</span>' : '') + '</h2>' +
    '<div class="lane-meta">' + rows.length + ' 账号' + (flagged ? ' <span class="danger-text">· ' + flagged + ' 告急</span>' : '') +
    (lane.kind === 'single' ? ' · 单赛道' : '') + '</div></div></div>' +
    '<div class="lane-tools">' + collapsible + (lane.collapsed || !rows.length ? '' : '<select data-sort aria-label="明细排序" title="明细排序">' +
      [['urgent', '紧急度'], ['reset', '重置时间'], ['vendor', '模型商']].map(([v, text]) => '<option value="' + v + '"' + (ordering === v ? ' selected' : '') + '>' + text + '</option>').join('') + '</select>') +
    tools + button('collapse', lane.collapsed ? '⌄' : '⌃', lane.collapsed ? '展开赛道' : '折叠赛道', 'aria-expanded="' + !lane.collapsed + '"') + '</div></header>' +
    (lane.collapsed ? '' : tracksHTML(lane, rows, state) +
    (rows.length ? '<div class="column-head"><span>账号</span><div><span' + even + '>' + e(titles.short) + '</span><span' + even + '>' + e(titles.long) + '</span><span>重置</span></div><span>读数</span><span></span></div>' : '') +
    main.map(row => rowHTML(row, get(row), lane, state)).join('') +
    (off.length ? '<button class="off-toggle" data-action="off-fold" aria-expanded="' + offOpen.has(lane.id) + '"><span>' +
      (offOpen.has(lane.id) ? '⌃' : '⌄') + '</span> 已关闭账号 <b>' + off.length + '</b></button>' +
      (offOpen.has(lane.id) ? off.map(row => rowHTML(row, get(row), lane, state)).join('') : '') : '') +
    ((lane.missing || []).map(key => '<div class="missing-member">成员已失效或已隐藏' + (lookup.has(key) ? ' · ' + e(labelOf(publicAccount(lookup.get(key), config))) : '') +
      '<button class="control quiet" data-action="remove-missing" data-account="' + e(key) + '">移除</button></div>').join('')) +
    (!rows.length ? state.onlyUrgent && lane.rows.length ? '<p class="empty">分组内没有告急账号</p>' : '<button data-action="edit-favorite" class="empty empty-button">分组暂无可显示的账号 · 选择' + e(periodTitle(lane.period)) + '账号</button>' : '') +
    (lane.kind === 'auto' || lane.kind === 'single' ? unattributed(rows, lookup, snapshot.speed.unattributed || []) : '')) + '</article>';
}

function unattributed(rows, lookup, groups) {
  const vendors = new Set(rows.map(row => lookup.get(row.account).vendor));
  return groups.filter(g => g.scope === 'account' && vendors.has(g.vendor))
    .map(g => '<div class="unattributed" title="当前有多个候选账号。经 Magpie 网关的请求可按账号归属。">ⓘ ' + e(g.vendor === 'anthropic' ? 'Claude' : g.vendor === 'openai' ? 'OpenAI' : g.vendor) +
      ' 直连流量待归属 · <b>消耗 ' + compact(g.tpm5) + '/分</b></div>').join('');
}

function rowHTML(row, a, lane, state) {
  const { now, config, open } = state;
  const primary = windowFor(a, row.primary);
  const windows = rowWindows(a, row);
  const fresh = a.freshness;
  const key = contextKey(lane.id, a.key);
  const source = accountSource(a);
  // 账号列只留名字、套餐铭牌和订阅日期；邮箱、来源和重置卡在悬停提示与详情里。
  const { badge, tier, address, named } = identityParts(a, config);
  const name = named ? labelOf({ ...a, showSubscript: false }) : address;
  const cards = cardsFor(a, now);
  const reference = paceWindow(windows, a);
  const sub = subscriptionOf(a.term, now), term = sub && subscriptionText(sub, now);
  const termHTML = term ? '<small class="term' + (term.level && ' term-' + term.level) + '" title="' + e('订阅到期 ' + term.exact + '\n' + term.basis) + '"><span>订阅 ' + e(term.date) + '</span><span>· <b>' + term.left + '</b></span></small>' : '';
  const worst = worstWindow(windows, a);
  const descriptionId = 'status-' + encodeURIComponent(key);
  const description = worst ? windowName(worst) + ' ' + (worst.remainingPct == null ? '' : bothPct(worst.remainingPct) + ' · ') +
    (historicalWindow(a, worst) ? '读数陈旧' : paceLabel(worst, now)[1]) : a.pendingReason || '暂无额度窗口';
  const saved = config.favoriteLanes.filter(f => f.enabled !== false && f.members.includes(a.key));
  const sourceAt = fresh.readAt ? ' · ' + wall(fresh.readAt, now) : '';
  const noKeyQuota = a.kind === 'key' && !windows.length;
  return '<div class="account-block' + (offline(a) ? ' account-off' : '') + '" data-row="' + e(key) + '" data-account="' + e(a.key) + '">' +
    '<div class="account">' +
    '<div class="identity"><button class="identity-button" data-action="row" aria-label="' + e([labelOf(a), badge, address, source, cardSummary(cards, now), term && '订阅 ' + term.date + ' ' + term.left].filter(Boolean).join(' · ')) + '" aria-describedby="' + descriptionId + '" aria-expanded="' + open.has(key) + '">' + mark(a, now, false, cards) +
    // 第一行编号与铭牌，第二行名字（过长用省略号），第三行订阅；各行都不折行，几个账号之间左边对齐。
    '<span class="identity-text">' + (a.showSubscript || badge ? '<span class="identity-head">' + subscriptHTML(a) +
      (badge ? '<span class="plan-badge plan-' + tier + '" title="' + e(a.plan || badge) + '">' + e(badge) + '</span>' : '') + '</span>' : '') +
    '<strong class="identity-name"' + (named ? '' : ' data-address') + ' title="' + e(name) + '">' + e(name) + '</strong>' + termHTML + '</span></button>' +
    '<span class="sr-only" id="' + descriptionId + '">' + e(description) + '</span>' +
    '</div><div class="windows">' + (windows.length ? pairWindows(windows).map(pair => pairHTML(pair, a, now, reference)).join('') : '<span class="missing-window">' + (noKeyQuota ? 'Key · 无额度' : '暂无额度窗口') + '</span>') + '</div>' +
    '<div class="row-read fresh-' + fresh.status + '" title="' + e(fresh.reason + sourceAt) + '">' + (noKeyQuota ? '<small>Key · 无额度</small>' :
      '<strong>' + readLabel(fresh, now) + '</strong>' + (['live', 'fresh'].includes(fresh.status) ? '' : '<small>' + ({ aging: '有延迟', stale: '陈旧', off: '已关闭',
        'partial-stale': '部分陈旧', 'clock-skew': '时间异常', 'expired-pending': '待刷新' }[fresh.status] || '—') + '</small>')) + '</div>' +
    '<div class="row-actions">' + button('star', saved.length ? '★' : '☆',
      saved.length ? '已在「' + saved.map(f => f.title).join('、') + '」' : '管理分组', saved.length ? 'data-saved' : '') + '</div>' +
    '</div>' + (open.has(key) ? details(a, primary, windows, state) : '') + '</div>';
}

// Magpie 给 Team 席位的账号名带「 · Team」，铭牌已经写明时不再重复。没起名字的账号用邮箱当名字；Key 的名字就是来源。
function identityParts(a, config) {
  const badge = planBadge(a) || (a.kind === 'key' ? 'Key' : '');
  const address = identityOf(a, config.privacy).replace(/ · (\w+)$/, (suffix, word) => badge.toLowerCase().split(' ').includes(word.toLowerCase()) ? '' : suffix);
  return { badge, tier: planTier(a, badge), address, named: a.kind === 'key' || a.label !== a.defaultLabel || !address };
}
// 详情里逐张列出重置卡的到期时间。
function cardsHTML(cards, now) {
  if (!cards.length) return '';
  return '<div class="card-list"><b>重置卡 ' + cards.length + ' 张</b>' + cards.map(at => '<div class="card-item"><i class="card-dot dot-' + creditColor(at, now) + '"></i><span>' +
    (at == null ? '到期时间未知' : e(cardDate(at, now))) + '</span>' + (at == null ? '' : '<small>剩 ' + duration(at - now) + '</small>') + '</div>').join('') + '</div>';
}

// 一对窗口占一行：左短右长，重置列与它们同行。缺的一侧留空位，左右两列在赛道内始终对齐。
function pairHTML({ short, long }, a, now, reference) {
  const cell = (w, side) => w ? quotaHTML(w, side, now, historicalWindow(a, w), w === reference ? paceNote(a, w, now) : '') :
    '<div class="quota quota-' + side + ' quota-none" aria-hidden="true"></div>';
  return '<div class="window-line">' + cell(short, 'short') + cell(long, 'long') +
    '<div class="reset">' + [short, long].filter(Boolean).map(w => resetHTML(w, now, w === short ? 'short' : 'long')).join('') + '</div></div>';
}
const expiredAt = (w, now) => w.pace.status === 'expired-pending' || now > time(w.resetsAt) + 60000;

function quotaHTML(w, side, now, stale, note) {
  const pace = w.pace, left = w.remainingPct;
  const { short, scope } = quotaLabel(w);
  const absolute = amountHTML(w);
  const foot = (absolute ? left == null ? '' : '<small class="amount">' + absolute + '</small>' : estimateHTML(w)) + note;
  // 均匀参考固定在左起「已过时间%」，剩余与已用两种模式下是同一个位置。
  const even = pace.status !== 'idle' && Number.isFinite(pace.expectedPct) ? pace.expectedPct : undefined;
  const tip = windowName(w) + ' ' + bothPct(left) + (left != null && even != null ? ' · 均匀参考 剩余 ' + pct(even) : '') + (stale ? ' · 读数陈旧' : '');
  return '<div class="quota quota-' + side + (stale ? ' window-stale' : '') + ' state-' + (expiredAt(w, now) ? 'expired-pending' : pace.status) + '">' +
    '<div class="quota-head"><span class="window-name" title="' + e(windowName(w)) + '"><b>' + e(short) + '</b>' + (scope ? ' ' + e(scope) : '') + '</span>' +
    (left == null && absolute ? '<strong class="absolute-only">' + absolute + '</strong></div>' :
      '<strong class="percent">' + dualPct(left, ['<small>剩余</small> ', '<small>已用</small> ']) + (stale && left != null ? clockIcon : '') + '</strong></div>' +
      '<div class="bar' + (pace.status === 'idle' ? ' idle-bar' : '') + '" role="img" aria-label="' + e(tip) + '" title="' + e(tip) + '"' +
      (left == null ? '>' : ' style="--left:' + clamp(left) + ';--used:' + (100 - clamp(left)) + '"><span class="fill fill-used"></span><span class="fill fill-left"></span>') +
      (even == null ? '' : '<i class="reference" style="left:' + Number(clamp(100 - even, 0.6, 99.4).toFixed(1)) + '%"></i>') + '</div>') +
    (foot && '<div class="quota-foot">' + foot + '</div>') +
    (w.runsOutAt && w.runsOut > 0 ? '<small class="expense">◷ ' + units(w.runsOut) + ' ' + e(w.unit || '积分') + ' · ' +
      (time(w.runsOutAt) > now ? duration(time(w.runsOutAt) - now) + '后过期' : '已到期') + (w.waste > 0 ? ' · 预计剩 ' + units(w.waste) : '') + '</small>' : '') + '</div>';
}
// 已经有金额的额度直接写金额，不再估算 token。
function amountHTML(w) {
  if (w.kind === 'credit' && w.limit > 0 && w.amount != null) {
    const of = e(' / ' + units(w.limit) + ' ' + (w.unit || '积分'));
    return dual(units(w.amount) + of, units(w.amountUsed ?? w.limit - w.amount) + of);
  }
  return e(w.kind === 'balance' && w.amount != null ? units(w.amount) + ' ' + (w.unit || '积分') : w.balanceDisplay || (w.kind === 'unlimited' ? '无限额' : ''));
}
const estimateBasis = '按 Magpie 的整窗估算 × 当前比例推算；token 为输入+输出，不含缓存；美元按 API 价格折算，不是实际扣费';
function estimateHTML(w) {
  if (['balance', 'unlimited'].includes(w.kind) || !(w.spanSec > 0)) return '';
  const parts = estimateParts(w);
  if (!parts) return '<small class="estimate estimate-none" title="' + (w.estimate ? '暂无额度读数，无法按比例推算' :
    'Magpie 没有提供该账号的整窗估算（远程账号需要远程网关密钥不设账号/模型限制）') + '">预测 —</small>';
  const { remaining, used, total, peer } = parts;
  const sign = peer ? '约 ' : '≈ ';
  const whole = ' <span class="estimate-total">/ ' + e(estimateText(total, '')) + '</span>';
  const title = '剩余 ' + sign + estimateText(remaining) + '，已用 ' + sign + estimateText(used) + '，整窗 ' + sign + estimateText(total) + '\n' +
    estimateBasis + (peer ? '；该账号没有估算，按同套餐的其它账号估算' : '');
  return '<small class="estimate" title="' + e(title) + '">' + dual('<span>' + e(sign + estimateText(remaining)) + '</span>' + whole, '<span>' + e(sign + estimateText(used)) + '</span>' + whole) + '</small>';
}
function resetHTML(w, now, side) {
  const reset = time(w.resetsAt), batch = time(w.runsOutAt);
  const at = t => wall(t, now).replace(/^今天 /, '');
  const [main, sub, tip = ''] = expiredAt(w, now) ? ['已过重置点', ''] :
    w.pace.status === 'idle' && !w.resetsAt && w.period === '5h' ? ['未开始', '首请求后计时', '首次请求后开始计时 5h'] :
      Number.isFinite(reset) ? [duration(reset - now), at(reset), wall(reset, now) + ' 重置'] :
        Number.isFinite(batch) ? [duration(batch - now), '批次到期 · ' + at(batch)] : ['—', ''];
  return '<div class="reset-line reset-' + side + '"' + (tip ? ' title="' + e(tip) + '"' : '') + '><span class="reset-name">' + e(quotaLabel(w).short) + '</span><strong>' + main + '</strong>' +
    (sub ? '<small>' + e(sub) + '</small>' : '') + '</div>';
}

function trailGraph(w, now) {
  if (!w) return '<p class="muted">暂无窗口读数</p>';
  const trail = w.trail || [];
  const end = time(w.resetsAt);
  const start = end - w.spanSec * 1000;
  if (trail.length < 2) return '<p class="muted">当前周期样本不足</p>';
  const first = Number.isFinite(start) ? start : time(trail[0].at);
  const last = Number.isFinite(end) ? end : Math.max(now, time(trail.at(-1).at));
  const x = at => 32 + clamp((at - first) / (last - first), 0, 1) * 324;
  const y = left => 12 + (1 - clamp(left) / 100) * 105;
  const d = trail.map((p, i) => (i ? 'L' : 'M') + x(time(p.at)).toFixed(1) + ' ' + y(p.left).toFixed(1)).join(' ');
  const predict = Number.isFinite(end) && w.remainingPct > 0 && !older(w.freshness?.status) && w.pace.active && w.pace.burnPctPerHour > 0.1 && w.pace.atResetPct != null ?
    '<path class="forecast" d="M' + x(time(trail.at(-1).at)) + ' ' + y(trail.at(-1).left) + 'L356 ' + y(w.pace.atResetPct) + '"/>' : '';
  return '<svg class="trail" viewBox="0 0 368 137" role="img" aria-label="当前周期剩余额度与均匀参考线">' +
    [0, 50, 100].map(n => '<path class="trail-grid" d="M32 ' + y(n) + 'H356"/><text x="0" y="' + (y(n) + 4) + '">' + n + '%</text>').join('') +
    (Number.isFinite(end) ? '<path class="reference-line" d="M32 12L356 117"/>' : '') +
    '<path class="actual-line" d="' + d + '"/>' + predict + '</svg>';
}
function paceNote(a, w, now) {
  return showPace(w, a, now) ? '<span class="pace state-' + w.pace.status + '">' + e(paceLabel(w, now).join(' ')) + '</span>' : '';
}
function paceDetail(a, w, now) {
  const stale = historicalWindow(a, w);
  const pace = w.pace;
  const note = paceNote(a, w, now);
  let forecast = '';
  if (!stale && pace.active && pace.burnPctPerHour > .1 && w.remainingPct > 0) {
    const empty = time(pace.emptyAt), reset = time(w.resetsAt);
    if (empty > now && (!Number.isFinite(reset) || empty < reset)) forecast = '按当前速度预计 ' + wall(w.pace.emptyAt, now) + ' 用完';
    else if (reset > now && Number.isFinite(pace.atResetPct)) forecast = '按当前速度预计重置时剩 ' + pct(pace.atResetPct);
  }
  if (!stale && w.kind === 'balance' && w.balance > 0 && w.burnPerDay > 0) forecast = '按当前速度预计 ' + duration(w.balance / w.burnPerDay * DAY * 1000) + '后用完';
  const budget = shortLeftHTML(w, stale);
  if (!note && !forecast && !budget) return '';
  return '<div><strong title="' + e(windowName(w)) + '">' + e(shortTitle(w)) + '</strong>' + note + budget +
    (forecast ? '<small>' + e(forecast) + '</small>' : '') + '</div>';
}
function shortLeftHTML(w, stale) {
  if (!w.shortLeft) return '';
  const { main, slots, verdict, basis } = shortLeftText(w.shortLeft, quotaLabel(w).short);
  return '<div class="short-left' + (Number.isFinite(w.shortLeft.quotas) ? '' : ' short-left-unknown') + '" title="' + e(basis) + '"><b>' + e(main) + '</b><small>' +
    e([slots, verdict, stale ? '按上次读数' : ''].filter(Boolean).join(' · ')) + '</small></div>';
}
function details(a, primary, windows, state) {
  const { now, config } = state;
  const chosen = a.windows.find(w => w.id === state.chartWindows.get(a.key)) || (primary?.trail?.length >= 2 ? primary : a.windows.find(w => w.trail?.length >= 2) || primary);
  const cards = cardsFor(a, now);
  const sub = subscriptionOf(a.term, now), term = sub && subscriptionText(sub, now);
  return '<section class="details" aria-label="账号详情"><div class="detail-grid"><div><h3>周期内剩余读数</h3>' +
    (a.windows.length > 1 ? '<select data-chart aria-label="历史窗口">' + a.windows.map(w => '<option value="' + e(w.id) + '"' +
      (chosen === w ? ' selected' : '') + '>' + e(shortTitle(w)) + '</option>').join('') + '</select>' : '') + trailGraph(chosen, now) +
    '<div class="graph-legend"><span>读数</span><span>均匀参考</span><span>预测</span></div></div><div><h3>近 5 分钟 token 分布</h3>' +
    (a.speed.series60?.some(n => n > 0) ? '<div class="detail-spark" title="近 60 分钟每分钟 输入 + 输出 token">' + spark(a.speed.series60) + '<small>近 60 分钟消耗</small></div>' : '') +
    (a.speed.models?.length ? '<div class="model-list">' + a.speed.models.map(m => '<div><strong>' + e(m.model) + '</strong><small>输入 ' +
      units(m.in) + ' · 输出 ' + units(m.out) + ' · 缓存读 ' + units(m.cacheRead) + ' · 写 ' + units(m.cacheWrite) + ' · ' + compact((m.in + m.out) / 5) + '/分</small></div>').join('') + '</div>' :
      '<p class="muted">暂无可归属的请求</p>') + '</div><div><h3>节奏</h3><div class="pace-list">' +
    (windows.length ? windows.map(w => paceDetail(a, w, now)).join('') : '<small>暂无额度窗口</small>') +
    cardsHTML(cards, now) +
    (term ? '<p class="term-detail">订阅到期 ' + e(term.exact) + ' · ' + term.left + '</p><small>' + e(term.basis) + '</small>' : '') +
    '<small class="account-line">' + e(['账号 ' + (a.defaultLabel || a.label), identityParts(a, config).address, accountSource(a)].filter(Boolean).join(' · ')) + '</small>' +
    (a.on !== true ? '<small>' + (a.on === false ? 'Magpie 中已关闭' : '开关状态未知') + '</small>' : '') +
    (a.pendingReason ? '<small>身份待匹配 · ' + e(a.pendingReason) + '</small>' : '') +
    (!config.privacy && !identityOf(a, config.privacy) && /^\{\{EMAIL_/.test(a.identity || '') ? '<button class="text-button" data-action="settings">未设别名 · 设置别名</button>' : '') +
    '</div><div class="detail-actions"><button class="control" data-action="refresh-account">↻ 刷新额度</button>' +
    (a.kind === 'key' && !term ? '' : '<button class="control" data-action="term">' + (term ? '修改订阅日期' : '填写订阅日期') + '</button>') +
    (a.directRead?.available ? '<button class="control" data-action="' + (a.directRead.enabled ? 'direct-off' : 'direct-on') + '">' +
      (a.directRead.enabled ? '关闭本机直读' : '开启本机直读') + '</button>' : '') +
    '</div>' + (a.directRead?.error ? '<p class="danger-text">' + e(a.directRead.error) + '</p>' : '') +
    '</div></div></section>';
}
