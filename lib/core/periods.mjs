export const HOUR = 3600;
export const DAY = HOUR * 24;
export const spans = { '5h': HOUR * 5, day: DAY, week: DAY * 7, month: DAY * 30 };
export const periodTitles = { '5h': '5小时', day: '每日', week: '每周', month: '每月', credits: '积分 / 余额' };
export function periodTitle(period = '') {
  if (periodTitles[period]) return periodTitles[period];
  const match = /^span:(\d+)([dhms])$/.exec(period);
  return match ? '每 ' + match[1] + ' ' + { d: '天', h: '小时', m: '分钟', s: '秒' }[match[2]] : period;
}
export const clamp = (n, min = 0, max = 100) => Math.min(max, Math.max(min, n));
export const number = value => (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) ? Number(value) : undefined;
export function time(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  return typeof value === 'string' && value ? Date.parse(value) : NaN;
}
export const iso = value => Number.isFinite(time(value)) ? new Date(time(value)).toISOString() : undefined;
export function spanSeconds(value) {
  const n = number(value);
  return n > 1e9 ? Math.round(n / 1e9) : n > 0 ? n : undefined;
}
export function periodLength(period) {
  return spans[period] || (period.startsWith('span:') ? parseFloat(period.slice(5)) * ({ d: DAY, h: HOUR, m: 60, s: 1 }[period.at(-1)] || 1) : Infinity);
}
// 无周期的余额放在 credits，有定时窗口时以最长的周期定位。
export function anchorPeriod(account) {
  return account.windows.filter(w => w.period && w.period !== 'credits')
    .sort((a, b) => (b.spanSec || periodLength(b.period)) - (a.spanSec || periodLength(a.period)))[0]?.period || 'credits';
}
function fromSpan(sec) {
  if (Math.abs(sec - spans['5h']) <= 1800) return '5h';
  if (Math.abs(sec - DAY) <= 7200) return 'day';
  if (Math.abs(sec - spans.week) <= 43200) return 'week';
  if (sec >= 27 * DAY && sec <= 32 * DAY) return 'month';
  const [size, unit] = sec >= DAY ? [DAY, 'd'] : sec >= HOUR ? [HOUR, 'h'] : sec >= 60 ? [60, 'm'] : [1, 's'];
  return 'span:' + Math.round(sec / size) + unit;
}
export function classifyPeriod(window, history = []) {
  const { name = '', resetsAt } = window;
  if (!resetsAt && (window.balance != null || window.runsOutAt || window.kind === 'balance')) return { period: 'credits' };
  const explicit = spanSeconds(window.spanSec ?? window.span);
  if (explicit) return { period: fromSpan(explicit), spanSec: explicit };
  const named = /\b5\s*(?:hours?|h)\b/i.test(name) ? '5h'
    : /\b(?:weekly|week|7\s*days?)\b/i.test(name) ? 'week'
    : /\b(?:monthly|month|30\s*days?)\b/i.test(name) ? 'month'
    : /\b(?:daily|today|day|24\s*hours?)\b/i.test(name) ? 'day' : undefined;
  if (named) return { period: named, spanSec: spans[named] };
  const cycles = [...new Set(history.map(p => time(p.resetsAt)).filter(Number.isFinite))].sort((a, b) => b - a);
  const intervals = cycles.slice(1).map((at, i) => (cycles[i] - at) / 1000).filter(delta => delta > 300);
  const sec = intervals[0] || history.slice().reverse().map(p => (time(p.resetsAt) - time(p.start)) / 1000).find(n => n > 0);
  return sec ? { period: fromSpan(sec), spanSec: sec } : { period: 'credits' };
}
