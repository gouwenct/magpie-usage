import { creditTicks, layoutTrack, locateWindow } from './core/track.mjs';
import { clamp, DAY, periodLength, periodTitle, time } from './core/periods.mjs';
import { compareWindows } from './core/pace.mjs';
import { accountLabel, brand, compact, duration, escape as e, clockIcon, identityOf, labelOf, cardDate, cardsFor, cardSummary, mark, paceLabel, pct, readLabel, spark, units, wall, windowName } from './format.js';

import { accountSource, historicalWindow, isUrgent, offline, older, paceWindow, showPace, projectionGeometry, rowWindows, speedText, worstWindow } from './core/presentation.mjs';

const windowFor = (a, id) => a?.windows.find(w => w.id === id);
const button = (action, text, title, attrs = '') => '<button type="button" class="control icon-button quiet" data-action="' + action +
  '" aria-label="' + e(title) + '" title="' + e(title) + '" ' + attrs + '>' + text + '</button>';
const contextKey = (lane, account) => lane + '|' + account;
export function laneHTML(lane, state) {
  const { lookup, config, snapshot, offOpen, sort } = state;
  const allowed = lane.rows.filter(row => lookup.has(row.account) && (!state.onlyUrgent || state.hot.has(row.account)));
  if (!allowed.length && lane.kind !== 'favorite') return '';
  const get = row => lookup.get(row.account);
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
    const a = get(row), cards = cardsFor(a, state.now), remaining = pct(primary(row).remainingPct);
    return '<button class="mini-summary" data-action="jump" data-account="' + e(a.key) + '" aria-label="' +
      e([labelOf(a), '剩余 ' + remaining, cardSummary(cards, state.now)].filter(Boolean).join(' · ')) + '">' +
      mark(a, state.now, true, cards) + '<strong>' + remaining + '</strong></button>';
  }).join('') : '';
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
    (lane.collapsed ? '' : (rows.some(primary) ? '<div class="track" data-track role="group" aria-label="距重置时间轨道"></div>' : '') +
    (rows.length ? '<div class="column-head"><span>账号</span><div><span title="竖线是均匀消耗时此刻应有的位置">' + (config.display === 'used' ? '已用额度' : '剩余额度') + '</span><span>重置</span></div><span>速度</span><span>读数</span><span></span></div>' : '') +
    main.map(row => rowHTML(row, get(row), lane, state)).join('') +
    (off.length ? '<button class="off-toggle" data-action="off-fold" aria-expanded="' + offOpen.has(lane.id) + '"><span>' +
      (offOpen.has(lane.id) ? '⌃' : '⌄') + '</span> 已关闭账号 <b>' + off.length + '</b></button>' +
      (offOpen.has(lane.id) ? off.map(row => rowHTML(row, get(row), lane, state)).join('') : '') : '') +
    ((lane.missing || []).map(key => '<div class="missing-member">成员已失效或已隐藏' + (lookup.has(key) ? ' · ' + e(labelOf(lookup.get(key))) : '') +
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
  const identity = config.privacy ? '' : identityOf(a);
  const cards = cardsFor(a, now);
  const reference = paceWindow(windows, a);
  const ticket = cards.length ? '<small class="ticket"><span>重置卡 ' + cards.length + '</span>' +
    (cards[0] == null ? '' : '<span>· 最近 ' + duration(cards[0] - now) + '</span>') + '</small>' : '';
  const identityHTML = '<small class="identity-meta">' + (identity ? '<span class="identity-address" title="' + e(identity) + '">' + e(identity) + '</span>' : '') +
    '<span class="identity-source">' + e(source) + '</span></small>';
  const worst = worstWindow(windows, a);
  const descriptionId = 'status-' + encodeURIComponent(key);
  const description = worst ? windowName(worst) + ' ' + (worst.remainingPct == null ? '' : '剩余 ' + pct(worst.remainingPct) + ' · ') +
    (historicalWindow(a, worst) ? '读数陈旧' : paceLabel(worst, now)[1]) : a.pendingReason || '暂无额度窗口';
  const saved = config.favoriteLanes.filter(f => f.enabled !== false && f.members.includes(a.key));
  const sourceAt = fresh.readAt ? ' · ' + wall(fresh.readAt, now) : '';
  const noKeyQuota = a.kind === 'key' && !windows.length;
  return '<div class="account-block' + (offline(a) ? ' account-off' : '') + '" data-row="' + e(key) + '" data-account="' + e(a.key) + '">' +
    '<div class="account" style="' + brand(a) + '" data-projection="' + e(primary?.id || '') + '">' +
    '<div class="identity"><button class="identity-button" data-action="row" aria-label="' + e([labelOf(a), identity, source, cardSummary(cards, now)].filter(Boolean).join(' · ')) + '" aria-describedby="' + descriptionId + '" aria-expanded="' + open.has(key) + '">' + mark(a, now, false, cards) +
    '<span class="identity-text"><span class="identity-name"><strong>' + accountLabel(a) + '</strong>' + ticket + '</span>' + identityHTML + '</span></button>' +
    '<span class="sr-only" id="' + descriptionId + '">' + e(description) + '</span>' +
    '</div><div class="windows">' + (windows.length ? windows.map(w => windowHTML(w, now, config, historicalWindow(a, w), w === reference ? paceNote(a, w, now) : '')).join('') : '<span class="missing-window">' + (noKeyQuota ? 'Key · 无额度' : '暂无额度窗口') + '</span>') + '</div>' +
    '<div class="row-speed" data-row-speed>' + rowSpeed(a.speed) + '</div>' +
    '<div class="row-read fresh-' + fresh.status + '" title="' + e(fresh.reason + sourceAt) + '">' + (noKeyQuota ? '<small>Key · 无额度</small>' :
      '<strong>' + readLabel(fresh, now) + '</strong>' + (['live', 'fresh'].includes(fresh.status) ? '' : '<small>' + ({ aging: '有延迟', stale: '陈旧', off: '已关闭',
        'partial-stale': '部分陈旧', 'clock-skew': '时间异常', 'expired-pending': '待刷新' }[fresh.status] || '—') + '</small>')) + '</div>' +
    '<div class="row-actions">' + button('star', saved.length ? '★' : '☆',
      saved.length ? '已在「' + saved.map(f => f.title).join('、') + '」' : '管理分组', saved.length ? 'data-saved' : '') + '</div>' +
    '</div>' + (open.has(key) ? details(a, primary, windows, state) : '') + '</div>';
}

export function speedTitle(speed = {}) {
  const lines = [];
  if (speed.outTps > 0) lines.push('出字速度 ' + Math.round(speed.outTps) + ' t/s：近 60 分钟 ' + speed.tpsCount + ' 次回复的中位数，按 输出 ÷（总耗时 − 首字时间）' +
    (speed.ttftMs > 0 ? ' · 首字时间中位数 ' + (speed.ttftMs / 1000).toFixed(1) + ' 秒' : ''));
  if (speed.floorTps > 0) lines.push((speed.outTps > 0 ? '另有' : '') + '下限 ≥' + Math.round(speed.floorTps) + ' t/s：' + speed.floorCount + ' 次回复没有首字时间，按 输出 ÷ 总耗时 估算，实际更快');
  if (!lines.length) lines.push('出字速度：近 60 分钟没有输出 ≥ 100 token 的成功回复');
  if (speed.tpm5 > 0) lines.push('消耗：近 5 分钟 输入 + 输出 每分钟 ' + units(Math.round(speed.tpm5)) + ' token · 缓存读 ' + units(speed.cacheRead) + ' · 缓存写 ' + units(speed.cacheWrite));
  if (speed.attributed === 'inferred') lines.push('推断归属：请求未标明账号，按唯一启用或最近服务的账号归入');
  return lines.join('\n');
}
export function rowSpeed(speed = {}) {
  const value = speedText(speed);
  if (!value.kind && !(speed.tpm5 > 0)) return '<span class="speed-zero">—</span>';
  return '<div class="speed-number" title="' + e(speedTitle(speed)) + '"><strong class="speed-' + (value.kind || 'none') + '">' + value.text + '</strong></div>';
}

function windowHTML(w, now, config, stale, note) {
  const pace = w.pace;
  const used = config.display === 'used';
  const left = w.remainingPct;
  const value = left == null ? null : used ? 100 - left : left;
  const expected = used ? 100 - pace.expectedPct : pace.expectedPct;
  const idled = pace.status === 'idle' && !w.resetsAt && w.period === '5h';
  const expired = pace.status === 'expired-pending' || now > time(w.resetsAt) + 60000;
  const reset = Number.isFinite(time(w.resetsAt));
  const precise = reset ? wall(w.resetsAt, now) : w.runsOutAt ? wall(w.runsOutAt, now) : '';
  const title = expired ? '已过重置点' : idled ? '未开始' : reset ? duration(time(w.resetsAt) - now) : w.runsOutAt ? duration(time(w.runsOutAt) - now) : '—';
  const subtitle = expired ? '' : idled ? '首请求后计时 5h' : w.runsOutAt && !reset ? '批次到期 · ' + precise : precise;
  const absolute = w.kind === 'credit' && w.limit > 0 && w.amount != null ? units(used ? w.amountUsed ?? w.limit - w.amount : w.amount) + ' / ' + units(w.limit) + ' ' + (w.unit || '积分') :
    w.kind === 'balance' && w.amount != null ? units(w.amount) + ' ' + (w.unit || '积分') : w.balanceDisplay || (w.kind === 'unlimited' ? '无限额' : '');
  return '<div class="window-line' + (stale ? ' window-stale' : '') + ' state-' + (expired ? 'expired-pending' : pace.status) + '"><div class="quota">' +
    '<span class="window-name" title="' + e(windowName(w)) + '">' + e(windowName(w)) + '</span>' + (value == null && absolute ?
      '<span class="absolute-only">' + e(absolute) + '</span>' : '<span class="bar' + (pace.status === 'idle' ? ' idle-bar' : '') + '" title="' +
      e(left != null ? '剩余 ' + pct(left) + (Number.isFinite(pace.expectedPct) && pace.status !== 'idle' ? ' · 均匀参考 ' + pct(pace.expectedPct) : '') : '暂无额度') + '">' +
      (value != null ? '<span class="fill" style="width:' + clamp(value) + '%"></span>' : '') +
      (pace.status !== 'idle' && Number.isFinite(expected) ? '<i class="reference" style="left:' + clamp(expected, 0.6, 99.4) + '%"></i>' : '') +
      '</span><strong class="percent">' + pct(value) + (stale && value != null ? clockIcon : '') + '</strong>') +
    '</div><div class="reset"><strong>' + title + '</strong>' + (subtitle ? '<small title="' + e(subtitle) + '">' + e(subtitle) + '</small>' : '') + '</div>' +
    (note || absolute && value != null || w.runsOutAt && w.runsOut > 0 ? '<div class="quota quota-notes"><div>' + note +
    (absolute && value != null ? '<small class="amount">' + e(absolute) + '</small>' : '') +
    (w.runsOutAt && w.runsOut > 0 ? '<small class="amount expense">◷ ' + units(w.runsOut) + ' ' + e(w.unit || '积分') + ' · ' +
      (time(w.runsOutAt) > now ? duration(time(w.runsOutAt) - now) + '后过期' : '已到期') + (w.waste > 0 ? ' · 预计剩 ' + units(w.waste) : '') + '</small>' : '') + '</div></div>' : '') + '</div>';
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
  if (!note && !forecast) return '';
  return '<div><strong>' + e(windowName(w)) + '</strong>' + note +
    (forecast ? '<small>' + e(forecast) + '</small>' : '') + '</div>';
}
function details(a, primary, windows, state) {
  const { now, config } = state;
  const chosen = a.windows.find(w => w.id === state.chartWindows.get(a.key)) || (primary?.trail?.length >= 2 ? primary : a.windows.find(w => w.trail?.length >= 2) || primary);
  const cards = cardsFor(a, now);
  return '<section class="details" aria-label="账号详情"><div class="detail-grid"><div><h3>周期内剩余读数</h3>' +
    (a.windows.length > 1 ? '<select data-chart aria-label="历史窗口">' + a.windows.map(w => '<option value="' + e(w.id) + '"' +
      (chosen === w ? ' selected' : '') + '>' + e(windowName(w)) + '</option>').join('') + '</select>' : '') + trailGraph(chosen, now) +
    '<div class="graph-legend"><span>读数</span><span>均匀参考</span><span>预测</span></div></div><div><h3>近 5 分钟 token 分布</h3>' +
    (a.speed.series60?.some(n => n > 0) ? '<div class="detail-spark" title="近 60 分钟每分钟 输入 + 输出 token">' + spark(a.speed.series60) + '<small>近 60 分钟消耗</small></div>' : '') +
    (a.speed.models?.length ? '<div class="model-list">' + a.speed.models.map(m => '<div><strong>' + e(m.model) + '</strong><small>输入 ' +
      units(m.in) + ' · 输出 ' + units(m.out) + ' · 缓存读 ' + units(m.cacheRead) + ' · 写 ' + units(m.cacheWrite) + ' · ' + compact((m.in + m.out) / 5) + '/分</small></div>').join('') + '</div>' :
      '<p class="muted">暂无可归属的请求</p>') + '</div><div><h3>节奏</h3><div class="pace-list">' +
    (windows.length ? windows.map(w => paceDetail(a, w, now)).join('') : '<small>暂无额度窗口</small>') +
    (cards.length ? '<p>重置卡 ' + cards.length + ' 张 · 到期 ' + cards.map(at => at == null ? '到期时间未知' : cardDate(at, now)).join('、') + '</p>' : '') +
    (a.on !== true ? '<small>' + (a.on === false ? 'Magpie 中已关闭' : '开关状态未知') + '</small>' : '') +
    (a.pendingReason ? '<small>身份待匹配 · ' + e(a.pendingReason) + '</small>' : '') +
    (!config.privacy && !identityOf(a) && /^\{\{EMAIL_/.test(a.identity || '') ? '<button class="text-button" data-action="settings">未设别名 · 设置别名</button>' : '') +
    '</div><div class="detail-actions"><button class="control" data-action="refresh-account">↻ 刷新额度</button>' +
    (a.directRead?.available ? '<button class="control" data-action="' + (a.directRead.enabled ? 'direct-off' : 'direct-on') + '">' +
      (a.directRead.enabled ? '关闭本机直读' : '开启本机直读') + '</button>' : '') +
    '</div>' + (a.directRead?.error ? '<p class="danger-text">' + e(a.directRead.error) + '</p>' : '') +
    '</div></div></section>';
}

function ticksFor(lane, span) {
  if (lane.period === 'credits') return creditTicks.map(({ days, x }) => ({ position: x, label: days === 30 ? '30天+' : days ? days + '天' : '到期' }));
  const step = { '5h': 3600, day: 21600, week: DAY, month: DAY * 5 }[lane.period] || span / 5;
  const result = [{ position: 0, label: '剩 ' + duration(span * 1000) }];
  for (let left = Math.floor((span - 1) / step) * step; left > 0; left -= step) {
    if (span - left > step * .35) result.push({ position: 1 - left / span, label: duration(left * 1000) });
  }
  result.push({ position: 1, label: '重置' });
  return result;
}
export function drawTrack(track, lane, state) {
  const { now, lookup, onlyUrgent, hot } = state;
  const width = track.clientWidth;
  if (!width) return;
  const narrow = innerWidth < 800;
  const left = 34; // 五张卡宽 60px，两端留出半个标记。
  const inner = Math.max(1, width - 2 * left);
  const span = periodLength(lane.period);
  const rows = lane.rows.filter(row => (!onlyUrgent || hot.has(row.account)));
  const items = rows.flatMap(row => {
    const account = lookup.get(row.account);
    const w = windowFor(account, row.primary);
    if (!w || !account) return [];
    // 混合周期的手动单赛道仍按真实剩余时间定位。
    const ownSpan = Number.isFinite(span) ? span : w.spanSec || DAY;
    const loc = locateWindow(w, now, ownSpan);
    // 已过重置点的旧读数不知道当前位置，只在明细显示；还没开始计时的额度放在起点。
    if (loc.zone === 'expired') return [];
    const x = left + (loc.position ?? 0) * inner;
    const windows = rowWindows(account, row);
    const worst = worstWindow(windows, account);
    const status = !worst || historicalWindow(account, worst) ? 'unknown' : worst.pace.status || 'unknown';
    const cards = cardsFor(account, now);
    const numberWidth = account.showSubscript ? 22 + 12 * String(account.subscript).length : 0;
    const width = Math.max(32, numberWidth, Math.min(5, cards.length) * 12) + 4;
    return [{ key: row.account, window: w, windows, status, left: worst?.remainingPct, x, zone: 'axis', cards, width }];
  });
  const { markers, clusters } = layoutTrack(items, narrow);
  const heights = [0, 0, 0];
  for (const m of [...markers, ...clusters]) {
    heights[m.layer] = Math.max(heights[m.layer], 28 + Math.ceil((m.cards?.length || 0) / 5) * 12);
  }
  const physical = (x, layer) => 'left:' + x + 'px;--layer:' + layer + ';--offset:' + heights.slice(0, layer).reduce((a, b) => a + b, 0) + 'px';
  track.style.setProperty('--stack-height', heights.reduce((a, b) => a + b, 0) + 'px');
  track.dataset.start = left;
  track.dataset.width = inner;
  track.dataset.span = Number.isFinite(span) ? span : '';
  track.dataset.clusters = JSON.stringify(clusters.map(c => c.members.map(m => ({ account: m.key, window: m.window.id }))));
  const activeKey = track.querySelector('[tabindex="0"]')?.getAttribute('data-track-key');
  const focused = track.contains(document.activeElement);
  const firstKey = [...markers.map(m => ({ ...m, focusKey: m.key })), ...clusters.map((c, i) => ({ ...c, focusKey: 'cluster-' + i }))]
    .sort((a, b) => a.x - b.x || a.layer - b.layer).map(item => item.focusKey);
  const selected = firstKey.includes(activeKey) ? activeKey : firstKey[0];
  const tab = key => ' data-track-key="' + e(key) + '" tabindex="' + (selected === key ? 0 : -1) + '"';
  track.innerHTML = '<div class="axis-line" style="left:' + left + 'px;width:' + inner + 'px"></div>' +
    ticksFor(lane, span).map(({ position, label }) => '<span class="axis-tick" style="left:' + (left + position * inner) + 'px">' + label + '</span>').join('') +
    markers.map(m => {
      const a = lookup.get(m.key);
      const label = [labelOf(a), cardSummary(m.cards, now), ...(offline(a) ? ['已关闭，显示上次读数'] : a.on === false ? ['Magpie 中已关闭，本机直读'] : []), ...m.windows.map(w => {
        const historical = historicalWindow(a, w);
        return windowName(w) + ' ' + (!historical && w.pace.status === 'exhausted' ? '已用完' :
          (historical ? '上次剩余 ' : '剩余 ') + pct(w.remainingPct)) +
          (w.resetsAt && time(w.resetsAt) > now ? ' · ' + duration(time(w.resetsAt) - now) + '后重置' : '');
      })].filter(Boolean).join(' · ');
      return '<button class="track-marker ' + (m.zone === 'axis' ? 'axis-marker' : 'zone-marker') + '" data-action="jump" data-account="' + e(m.key) +
        '"' + tab(m.key) + ' data-projection="' + e(m.window.id) + '" style="' + physical(m.x, m.layer) + '" aria-label="' + e(label) + '">' + mark(a, now, true, m.cards, label) + '</button>';
    }).join('') + clusters.map((cluster, i) => '<button class="cluster state-' + cluster.status + (cluster.zone === 'axis' ? ' axis-marker' : ' zone-marker') +
      '" data-action="cluster" data-cluster="' + i + '"' + tab('cluster-' + i) + ' aria-label="展开 ' + cluster.members.length + ' 个重叠账号" aria-expanded="false" style="' +
      physical(cluster.x, cluster.layer) + '">+' + cluster.members.length + '</button>').join('') + '<div class="projection" hidden></div><span class="track-clock" hidden></span>';
  if (focused) track.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
}


export function project(track, w, now, anchor) {
  const markup = track?.querySelector('.projection');
  if (!markup) return;
  const badge = track.querySelector('.track-clock');
  const reset = time(w?.resetsAt);
  const start = Number(track.dataset.start);
  const width = Number(track.dataset.width);
  const span = Number(track.dataset.span);
  const empty = time(w?.pace.emptyAt);
  const position = projectionGeometry({ start, width, span, reset, empty, now });
  const showProjection = position?.width > 0 && !older(w?.freshness?.status) && w?.remainingPct !== 0;
  badge.hidden = !anchor?.matches('.track-marker') || !Number.isFinite(reset) || showProjection;
  if (!badge.hidden) {
    badge.textContent = wall(w.resetsAt, now);
    badge.style.left = Math.max(75, Math.min(track.clientWidth - 75, parseFloat(anchor.style.left))) + 'px';
  }
  markup.hidden = !showProjection;
  if (markup.hidden) return;
  markup.style.left = position.left + 'px';
  markup.style.width = position.width + 'px';
  markup.classList.toggle('at-edge', start + width - position.end < 190);
  markup.innerHTML = '<b aria-hidden="true">×</b><span>' + duration(empty - now) + '后耗尽 · 早于重置 ' + duration(reset - empty) + '</span>';
}
