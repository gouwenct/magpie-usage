import { anchorPeriod, clamp, DAY, periodTitle, time } from './periods.mjs';
import { severity } from './pace.mjs';

export const older = status => ['off', 'stale', 'partial-stale', 'expired-pending', 'clock-skew'].includes(status);
// 关闭账号有新鲜的本机直读时不再按"已关闭的旧读数"处理（directLive 由服务端判定）。
export const offline = account => account?.on === false && !account?.directLive;
export const fromDirect = window => typeof window?.source === 'string' && window.source.startsWith('direct:');
export const historicalWindow = (account, window) => account?.on === false && !(account?.directLive && fromDirect(window)) ||
  older(window?.freshness?.status);
export const rowWindows = (account, row) => (row.overviewWindows || [row.primary, ...row.secondary])
  .map(id => account?.windows.find(w => w.id === id)).filter(Boolean);
export function worstWindow(windows, account) {
  const rank = w => historicalWindow(account, w) ? -1 : severity[w.pace?.status] ?? -1;
  return [...windows].sort((a, b) => rank(b) - rank(a) || (a.remainingPct ?? 101) - (b.remainingPct ?? 101))[0];
}
export const isUrgent = (window, account) => !historicalWindow(account, window) && severity[window?.pace?.status] >= 7;

export function accountSource(account) {
  const providers = account.providers || [];
  const locations = providers.length ? providers.map(p => /^remote-magpie/i.test(p) || p.replace(/\/~keys$/, '').includes('/') ? '远程' : '本机')
    : (account.origins || []).map(o => /^远/.test(o) ? '远程' : '本机');
  return ['本机', '远程'].filter(location => locations.includes(location)).join(' · ');
}
export function windowName(w) {
  if (!w) return '额度';
  if (w.scope?.model) return w.scope.model;
  // 同一额度池常有 5 小时和每周两窗，名字带上周期才能区分。
  if (w.scope?.pool) return (/^(?:5 hours|7 days|daily)\b/i.test(w.name) ? periodTitle(w.period) + ' · ' : '') + w.scope.pool;
  if (/image generation/i.test(w.name)) return '生图（辅助）';
  if (/^monthly extra usage$/i.test(w.name)) return '每月额外用量';
  const budget = /^(spend|tokens)\s*(today|this week|this month|this cycle|total)?$/i.exec(w.name);
  if (budget) {
    const prefix = { today: '今日', 'this week': '本周', 'this month': '本月', 'this cycle': '本周期', total: '累计' };
    return (prefix[budget[2]?.toLowerCase()] || '累计') + (budget[1].toLowerCase() === 'spend' ? '花费' : ' Token');
  }
  const match = /^(?:5 hours|7 days|weekly|daily|monthly|24 hours|30 days|\d+ days)(?:\s*\((.+)\))?$/i.exec(w.name);
  if (match) return periodTitle(w.period) + (match[1] ? ' · ' + match[1] : '');
  return w.name || periodTitle(w.period) || '额度';
}

export function projectionGeometry({ start, width, span, reset, empty, now }) {
  if (!(span > 0 && reset > empty && empty > now)) return;
  const x = remaining => start + width * (1 - clamp(remaining / (span * 1000), 0, 1));
  const left = x(reset - now);
  const end = x(reset - empty);
  return { left, end, width: end - left };
}
// 缺失的逐张日期（含旧缓存）只能标为未知。汇总的最近日期最多补一张。
export function activeCredits(tag, now) {
  if (!Number.isSafeInteger(tag?.count) || tag.count <= 0) return [];
  const dates = (Array.isArray(tag.each) ? tag.each : []).map(time).filter(Number.isFinite);
  const first = time(tag.soonestUntil);
  if (dates.length < tag.count && Number.isFinite(first) && !dates.includes(first)) dates.push(first);
  dates.sort((a, b) => a - b);
  return dates.slice(0, tag.count).filter(at => at > now).concat(Array(Math.max(0, tag.count - dates.length)).fill(null));
}
export function creditColor(at, now) {
  if (at == null) return 'unknown';
  const days = (at - now) / (DAY * 1000);
  return days <= 3 ? 'red' : days <= 7 ? 'yellow' : 'green';
}
function referencePeriod(windows) {
  return windows.some(w => w.period === 'week') ? 'week' : anchorPeriod({ windows });
}
export function paceWindow(windows, account) {
  const period = referencePeriod(windows);
  if (period === '5h') return;
  return worstWindow(windows.filter(w => w.period === period), account);
}
export const showPace = (w, account, now) => w.period !== '5h' && !historicalWindow(account, w) &&
  !(now > time(w.resetsAt) + 60000) && ['slow', 'fast', 'critical', 'exhausted'].includes(w.pace?.status);

export function quotaLevel(windows = [], account) {
  const list = windows.filter(Boolean);
  if (!list.length || offline(account)) return 'stale';
  const period = referencePeriod(list);
  const candidates = list.filter(w => (w.period || 'credits') === period);
  const exhausted = w => w.pace?.status === 'exhausted' || (w.remainingPct === 0 && w.kind !== 'balance');
  const rank = w => exhausted(w) ? severity.exhausted : severity[w.pace?.status] ?? -1;
  const selected = candidates.sort((a, b) => rank(b) - rank(a) || (a.remainingPct ?? 101) - (b.remainingPct ?? 101))[0];
  const status = selected?.pace?.status;
  if (!selected || historicalWindow(account, selected) || !status || ['unknown', 'expired-pending'].includes(status)) return 'stale';
  if (exhausted(selected)) return 'out';
  if (['critical', 'fast'].includes(status)) return 1;
  if (['slow', 'idle', 'unlimited'].includes(status)) return 3;
  return 2;
}

// 行内出字速度文字：实测中位数优先；只有无首字时间的回复时显示下限 ≥X；都没有为 —。
export function speedText(speed = {}) {
  if (speed.outTps > 0) return { text: Math.round(speed.outTps) + ' t/s', kind: 'decode' };
  if (speed.floorTps > 0) return { text: '≥' + Math.round(speed.floorTps) + ' t/s', kind: 'floor' };
  return { text: '—' };
}
