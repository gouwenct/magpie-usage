import { digest, norm } from './dedupe.mjs';
import { sameReset, timed, toPoints, unstarted } from './estimate.mjs';
import { periodLength, time } from './periods.mjs';

// 网关历史只覆盖本机账号，这里自己记下每个账号每个定时窗口的读数。结构：账号键 → 窗口 id → [{ at, left, resetsAt }]。
// total 让文件始终小于 store.read 的大小上限。
export const readingLimits = { points: 400, maxAgeMs: 35 * 86400000, accounts: 200, total: 100000 };
const SAME_READ = 1000;
const RESET_JITTER = 60000;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 账号键可跨套餐保留。每个账号只保存最近确认的套餐摘要，旧版读数没有摘要时仍可使用。
class AccountReadings extends Map {
  constructor(planHash) {
    super();
    this.planHash = planHash;
  }
}

// 额度与重置时间都没变；满额未计时的窗口重置时间会一直滚动，也算没变。
const unchanged = (a, b, spanMs) => a.left === b.left && (sameReset(a, b, RESET_JITTER) || unstarted(a, spanMs) && unstarted(b, spanMs));

function insert(points, point, spanMs) {
  let i = points.length;
  while (i > 0 && points[i - 1].at > point.at) i--;
  if (points[i - 1] && point.at - points[i - 1].at < SAME_READ || points[i] && points[i].at - point.at < SAME_READ) return false;
  points.splice(i, 0, point);
  // 连续没变的一段只留首尾两点。
  for (let j = Math.min(i + 1, points.length - 2); j >= Math.max(1, i - 1); j--) {
    if (unchanged(points[j - 1], points[j], spanMs) && unchanged(points[j - 1], points[j + 1], spanMs)) points.splice(j, 1);
  }
  if (points.length > readingLimits.points) points.splice(0, points.length - readingLimits.points);
  return points.includes(point);
}

// 系统时钟一时偏慢时，已有记录会显得“超前”；两天以内先留着，计算时自会忽略。
const AHEAD = 2 * 86400000;
const lastAt = windows => Math.max(...[...windows.values()].map(points => points.at(-1)?.at ?? 0));
function prune(readings, now) {
  for (const [key, windows] of readings) {
    for (const [id, points] of windows) {
      const kept = points.filter(p => p.at >= now - readingLimits.maxAgeMs && p.at <= now + AHEAD).slice(-readingLimits.points);
      if (!kept.length) windows.delete(id);
      else if (kept.length !== points.length) windows.set(id, kept);
    }
    if (!windows.size) readings.delete(key);
  }
  if (readings.size > readingLimits.accounts) {
    const oldest = [...readings].sort((a, b) => lastAt(a[1]) - lastAt(b[1])).slice(0, readings.size - readingLimits.accounts);
    for (const [key] of oldest) readings.delete(key);
  }
  return readings;
}

export function loadReadings(value, now) {
  const readings = new Map();
  if (value?.version !== 1 || !isRecord(value.accounts)) return readings;
  for (const [key, entries] of Object.entries(value.accounts)) {
    if (!isRecord(entries)) continue;
    const hash = value.plans?.[key];
    const windows = new AccountReadings(typeof hash === 'string' && /^[a-f0-9]{24}$/.test(hash) ? hash : undefined);
    for (const [id, list] of Object.entries(entries)) {
      windows.set(id, toPoints(list).filter((p, i, all) => !i || p.at - all[i - 1].at >= SAME_READ));
    }
    readings.set(key, windows);
  }
  return prune(readings, now);
}

export function dumpReadings(readings, now) {
  prune(readings, now);
  const count = [...readings.values()].reduce((sum, windows) => sum + windows.size, 0);
  const limit = Math.min(readingLimits.points, Math.max(1, Math.floor(readingLimits.total / Math.max(1, count))));
  const plans = Object.fromEntries([...readings].filter(([, windows]) => windows.planHash).map(([key, windows]) => [key, windows.planHash]));
  return { version: 1, plans, accounts: Object.fromEntries([...readings].map(([key, windows]) =>
    [key, Object.fromEntries([...windows].map(([id, points]) => [id, points.slice(-limit)]))])) };
}

// 记下各账号的新读数，返回是否有变化。
export function recordReadings(readings, accounts, now) {
  let changed = false;
  for (const account of accounts) {
    const plan = norm(account.plan);
    const hash = plan ? digest(plan) : undefined;
    const windows = readings.get(account.key) || new AccountReadings(hash);
    if (hash && hash !== windows.planHash) {
      if (windows.planHash) windows.clear();
      windows.planHash = hash;
      changed = true;
    }
    for (const w of account.windows) {
      const at = time(w.readAt), resetsAt = time(w.resetsAt);
      if (w.planMismatch || !timed(w) || w.remainingPct == null || !(at >= now - readingLimits.maxAgeMs && at <= now + 60000)) continue;
      const points = windows.get(w.id) || [];
      const point = { at, left: w.remainingPct, resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined };
      if (!insert(points, point, (w.spanSec || periodLength(w.period)) * 1000)) continue;
      windows.set(w.id, points);
      changed = true;
    }
    if (windows.size) readings.set(account.key, windows);
    else readings.delete(account.key);
  }
  if (readings.size > readingLimits.accounts) prune(readings, now);
  return changed;
}

// 同一次读取两边都有时以网关历史为准。
export function joinPoints(primary, secondary = []) {
  if (!secondary.length) return primary;
  const seen = new Set(primary.flatMap(p => [-1, 0, 1].map(d => Math.round(p.at / SAME_READ) + d)));
  return [...primary, ...secondary.filter(p => !seen.has(Math.round(p.at / SAME_READ)))].sort((a, b) => a.at - b.at);
}
