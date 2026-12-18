import { vendorColor, vendorNames } from './core/vendors.mjs';
import { time } from './core/periods.mjs';
import { activeCredits, creditColor, hideEmails, quotaLevel } from './core/presentation.mjs';
export { windowName } from './core/presentation.mjs';
export { subscriptionOf, subscriptionText } from './core/subscription.mjs';

export const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const pct = n => n == null ? '—' : Math.round(n) + '%';
export const units = n => n == null ? '—' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(n);
export const compact = n => n >= 1e6 ? Number((n / 1e6).toFixed(1)) + 'm' : n >= 1000 ? Number((n / 1000).toFixed(1)) + 'k' : String(Math.round(n || 0));
const clockFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
export const clock = t => Number.isFinite(time(t)) ? clockFormatter.format(time(t)) : '—';
export function wall(t, now) {
  const at = time(t);
  if (!Number.isFinite(at)) return '—';
  if (now != null && new Date(at).toDateString() === new Date(now).toDateString()) return '今天 ' + clock(t);
  if (now != null && at >= now && at - now < 86400000) {
    return '明天 ' + clock(t);
  }
  return weekday.format(at) + ' ' + clock(t);
}
// 2d3h24m：为零的单位省略，不足一分钟按一分钟。
export function duration(ms) {
  const min = Math.max(0, Math.ceil(ms / 60000));
  const parts = [[Math.floor(min / 1440), 'd'], [Math.floor(min / 60) % 24, 'h'], [min % 60, 'm']];
  return parts.filter(([n]) => n).map(([n, unit]) => n + unit).join('') || '0m';
}
// 估计出来的或较早的时长，满一天后不必精确到分。
const roughly = ms => duration(ms >= 86400000 ? Math.round(ms / 3600000) * 3600000 : ms);
// 剩余 / 已用两份内容都写进页面，由 <html data-display> 决定显示哪份，切换时不重绘。
export const dual = (remaining, used) => '<span class="dual"><span class="when-remaining">' + remaining + '</span><span class="when-used">' + used + '</span></span>';
// 已用由取整后的剩余反推，两个数相加总是 100。
const usedPct = left => 100 - Math.round(left) + '%';
export const dualPct = (left, before = ['', '']) => left == null ? '—' : dual(before[0] + pct(left), before[1] + usedPct(left));
export const bothPct = left => left == null ? '暂无读数' : '剩余 ' + pct(left) + '，已用 ' + usedPct(left);
const wholeDollars = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const usd = n => !(n > 0) ? '$0' : n < .01 ? '<$0.01' : n < 99.995 ? '$' + n.toFixed(2) : '$' + wholeDollars.format(n);
export const estimateText = ({ tokens, cost }, unit = ' token') => [tokens == null ? '' : compact(tokens) + unit, cost == null ? '' : usd(cost)].filter(Boolean).join(' · ');
const vendorLabel = vendor => vendorNames[vendor] || vendor;
const accountName = a => a.label || a.defaultLabel || vendorLabel(a.vendor);
export const labelOf = a => accountName(a) + (a.showSubscript ? ' ' + a.subscript : '');
export const subscriptHTML = a => a.showSubscript ? '<span class="acct-no" style="' + brand(a) + '">' + a.subscript + '</span>' : '';
export const accountLabel = (a, name = accountName(a)) => escape(name) + (a.showSubscript ? ' ' + subscriptHTML(a) : '');
export function identityOf(a, privacy) {
  const value = privacy ? a.identityMasked : a.identity || a.identityMasked;
  return value && !/^\{\{EMAIL_[^}]*\}\}$/.test(value) ? value : '';
}
// 打码一开就不显示 Magpie 备注名，不等服务端的新快照；插件别名是用户在这里起的，只遮其中的邮箱。
export const publicAccount = (a, { privacy, aliases }) => !privacy || !a ? a : { ...a, label: hideEmails(aliases?.[a.key] || a.defaultLabel || vendorLabel(a.vendor)), defaultLabel: hideEmails(a.defaultLabel),
  pendingReason: a.pendingReason && hideEmails(a.pendingReason), directRead: a.directRead?.error ? { ...a.directRead, error: hideEmails(a.directRead.error) } : a.directRead };

export let logos = {};
export async function loadLogos() {
  const response = await fetch('logos/manifest.json', { credentials: 'omit' });
  if (response.ok) logos = await response.json();
}
export function brand(a) {
  const values = logos[a.vendor] || {};
  const color = values.color || vendorColor(a.vendor);
  return '--brand-light:' + color + ';--brand-dark:' + (values.colorDark || color) + (values.mono ? ';--badge-ink-dark:#191a1c' : '');
}
export function logo(a, title) {
  const item = logos[a.vendor];
  const letter = escape(vendorLabel(a.vendor).slice(0, 1).toUpperCase());
  return '<span' + (title ? ' title="' + escape(title) + '"' : '') + ' class="logo' + (item?.mono ? ' mono' : '') + (item?.darkPlate ? ' dark-plate' : '') + '" style="' + brand(a) + '" aria-hidden="true">' +
    (item?.file ? '<img src="logos/' + escape(item.file) + '" alt="">' : '<span class="logo-letter">' + letter + '</span>') + '</span>';
}

export const clockIcon = '<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';

export const cardsFor = (a, now) => activeCredits(a.tags?.find(t => t.type === 'reset-credit'), now);
const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' });
const monthDay = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
export function cardDate(at, now) {
  const year = new Date(at).getFullYear();
  return (year === new Date(now).getFullYear() ? '' : year + '年') + monthDay.format(at) + ' ' + weekday.format(at) + ' ' + clock(at);
}
export function cardSummary(cards, now) {
  return cards.length ? '重置卡 ' + cards.length + ' 张' + (cards[0] == null ? '，到期时间未知' : '，最近 ' + cardDate(cards[0], now) + ' 到期') : '';
}
export function mark(a, now, number = true, cards = cardsFor(a, now), title) {
  const dim = ['out', 'stale'].includes(quotaLevel(a.windows, a));
  const dots = cards.map((at, i) => {
    const tip = '重置卡 ' + (i + 1) + '/' + cards.length + ' · ' + (at == null ? '到期时间未知' : cardDate(at, now) + ' 到期 · 剩 ' + duration(at - now));
    return '<i class="card-dot dot-' + creditColor(at, now) + '" data-card-tip="' + escape(tip) + '"></i>';
  }).join('');
  return '<span class="mark' + (dim ? ' dim-logo' : '') + '" aria-hidden="true">' + logo(a, title) +
    (dots ? '<span class="card-dots" style="--cols:' + Math.min(5, cards.length) + '">' + dots + '</span>' : '') +
    (number && a.showSubscript ? '<small class="mark-no">' + escape(a.subscript) + '</small>' : '') + '</span>';
}
export function spark(values = [], cls = '') {
  if (!values.some(n => n > 0)) return '';
  const max = Math.max(1, ...values);
  const path = values.map((n, i) => (i ? 'L' : 'M') + (1 + i * 70 / Math.max(1, values.length - 1)).toFixed(2) + ' ' + (17 - n * 14 / max).toFixed(2)).join(' ');
  return '<svg class="spark ' + cls + '" width="72" height="21" viewBox="0 0 72 21" aria-hidden="true"><path class="spark-fill" d="' + path + 'L71 20H1Z"/><path class="spark-line" d="' + path + '"/></svg>';
}
export function paceLabel(w, now) {
  const { status, deltaPct, emptyAt } = w.pace;
  if (status === 'exhausted') return ['!', '已用完'];
  if (status === 'critical') return ['▲', time(emptyAt) > now && time(emptyAt) < time(w.resetsAt) ? '提前 ' + roughly(time(w.resetsAt) - time(emptyAt)) + ' 用完' : '余量告急'];
  if (status === 'fast') return ['↗', '偏快 ' + (deltaPct < 0 ? '−' : '+') + Math.round(Math.abs(deltaPct)) + '%'];
  if (status === 'slow') return ['↘', '偏慢 +' + Math.round(deltaPct) + '%'];
  if (status === 'idle') return ['', '未使用'];
  if (status === 'expired-pending') return ['◷', '待刷新'];
  if (status === 'unlimited') return ['', '无限额'];
  if (status === 'balance') return ['', w.burnPerDay > 0 ? units(w.burnPerDay) + ' /天' : '余额 · 无消耗'];
  if (status === 'unknown') return ['', '无读数'];
  return ['', '正常'];
}
export function readLabel(freshness, now) {
  const at = time(freshness.readAt);
  if (!Number.isFinite(at)) return '—';
  return ['live', 'fresh', 'clock-skew'].includes(freshness.status) ? clock(freshness.readAt) : roughly(now - at) + '前';
}
