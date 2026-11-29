import { severity } from './pace.mjs';
import { time } from './periods.mjs';

const sourceNames = { gateway: 'Magpie 网关', report: 'Magpie 额度报告', file: '本机底板', 'direct:claude': '本机 Claude Code 直读',
  'direct:codex': '本机 Codex 直读', 'direct:zcode': '本机 ZCode 直读', 'direct:agy': '本机 Antigravity CLI 直读' };
const fromDirect = w => typeof w.source === 'string' && w.source.startsWith('direct:');
export function windowFreshness(window, now) {
  const age = now - time(window.readAt);
  if (!Number.isFinite(age)) return { status: 'stale', reason: '读数时间未知' };
  if (age < -60000 || age > 365 * 86400000) return { status: 'clock-skew', reason: '读数时间与服务时钟偏差过大' };
  if (now > time(window.resetsAt) + 60000) return { status: 'expired-pending', reason: '原重置点已过，等待新读数' };
  if (window.error || age >= 3600000) return { status: 'stale', reason: window.error || '读数已超过 1 小时' };
  return { status: age >= 900000 ? 'aging' : age >= 180000 ? 'fresh' : 'live',
    reason: '读数来自' + (sourceNames[window.source] ? ' ' + sourceNames[window.source] : '已保存的快照') };
}
export const oldReading = status => ['stale', 'partial-stale', 'expired-pending', 'clock-skew', 'off'].includes(status);
// Magpie 里关闭的账号若有本机直读的新鲜窗口，按正常读数显示，仍保留「已关闭」标签。
export const directLive = (windows, now) => windows.some(w => fromDirect(w) &&
  !oldReading((w.freshness || (now == null ? undefined : windowFreshness(w, now)))?.status ?? 'stale'));
export const historical = (account, window) => account.on === false && !(account.directLive && fromDirect(window)) ||
  oldReading(window.freshness?.status);

export function freshness(account, now) {
  const latest = [...account.windows].filter(w => w.readAt).sort((a, b) => time(a.readAt) - time(b.readAt)).at(-1);
  const readAt = latest?.readAt;
  if (account.on === false && !directLive(account.windows, now)) return { status: 'off', readAt, reason: 'Magpie 中已关闭，显示上次读数' };
  if (!account.windows.length) return { status: account.kind === 'key' ? 'unavailable' : 'stale', reason: account.readIssue || '暂无额度读数' };
  const readings = account.windows.map(w => windowFreshness(w, now));
  const outdated = readings.filter(r => oldReading(r.status));
  if (outdated.length && outdated.length < readings.length) return { status: 'partial-stale', readAt, reason: '部分窗口读数陈旧或已过重置点' };
  const summary = outdated.find(r => r.status === 'clock-skew') || outdated[0] || readings.find(r => r.status === 'aging')
    || readings.find(r => r.status === 'fresh') || readings[0];
  return { ...summary, readAt };
}
export function buildAlerts(accounts) {
  const alerts = [];
  for (const a of accounts) {
    if (a.hidden) continue;
    for (const w of a.windows) {
      const status = w.pace.status;
      const old = historical(a, w);
      if (!old && severity[status] >= 7) alerts.push({ type: status, severity: severity[status], account: a.key, window: w.id });
      if (!old && w.waste > 0) alerts.push({ type: 'waste', severity: 4, account: a.key, window: w.id });
    }
    const status = a.freshness.status;
    if ((a.kind !== 'key' || a.windows.length) && oldReading(status)) alerts.push({
      type: status, severity: status === 'off' ? 2 : 3, account: a.key, reason: a.freshness.reason, directRead: a.directRead?.available && !a.directRead.enabled
    });
  }
  return alerts.sort((a, b) => b.severity - a.severity);
}

