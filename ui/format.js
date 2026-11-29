import { vendorColor, vendorNames } from './core/vendors.mjs';
import { time } from './core/periods.mjs';
import { activeCredits, creditColor, quotaLevel } from './core/presentation.mjs';
export { windowName } from './core/presentation.mjs';

export const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const pct = n => n == null ? '—' : Math.round(n) + '%';
export const units = n => n == null ? '—' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(n);
export const compact = n => n >= 1e6 ? Number((n / 1e6).toFixed(1)) + 'm' : n >= 1000 ? Number((n / 1000).toFixed(1)) + 'k' : String(Math.round(n || 0));
const clockFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
export const clock = t => Number.isFinite(time(t)) ? clockFormatter.format(time(t)) : '—';
export function wall(t, now) {
  const at = time(t);
  if (!Number.isFinite(at)) return '—';
  if (now != null && new Date(at).toDateString() === new Date(now).toDateString()) return '今天 ' + clock(t);
  if (now != null && at >= now && at - now < 86400000) {
    return '明天 ' + clock(t);
  }
  return dateFormatter.format(at);
}
export function duration(ms) {
  const min = Math.max(0, Math.ceil(ms / 60000));
  if (min < 60) return min + '分';
  const hours = Math.floor(min / 60);
  if (hours < 24) return hours + '时' + (min % 60 ? min % 60 + '分' : '');
  return Math.floor(hours / 24) + '天' + (hours % 24 ? hours % 24 + '时' : '');
}
export const vendorLabel = vendor => vendorNames[vendor] || vendor;
const accountName = a => a.label || a.defaultLabel || vendorLabel(a.vendor);
export const labelOf = a => accountName(a) + (a.showSubscript ? ' ' + a.subscript : '');
export const accountLabel = a => escape(accountName(a)) +
  (a.showSubscript ? ' <span class="acct-no" style="' + brand(a) + '">' + a.subscript + '</span>' : '');
export function identityOf(a) {
  const value = a.identityMasked;
  return value && !/^\{\{EMAIL_[^}]*\}\}$/.test(value) ? value : '';
}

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
  if (status === 'critical') return ['▲', time(emptyAt) > now && time(emptyAt) < time(w.resetsAt) ? '提前 ' + duration(time(w.resetsAt) - time(emptyAt)) + ' 用完' : '余量告急'];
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
  return ['live', 'fresh', 'clock-skew'].includes(freshness.status) ? clock(freshness.readAt) : duration(now - at) + '前';
}
