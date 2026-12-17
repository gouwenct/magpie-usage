import { oldReading } from './alerts.mjs';
import { norm } from './dedupe.mjs';
import { compareWindows } from './pace.mjs';
import { clamp, number, periodLength, spans, time } from './periods.mjs';
import { median } from './speed.mjs';

const MINUTE = 60000;
const SHORT = spans['5h'] * 1000;

// 折算率：用满一个 5H 额度会消耗长窗口多少个百分点。读数是整数百分比，累计变化太小时误差很大，不采用。
export const ratioRule = { maxAgeMs: 14 * 86400000, minShort: 30, minLong: 4, alignMs: MINUTE, resetMs: 5 * MINUTE, rise: 1 };
const FULL = 99.5;

const positive = value => {
  const n = number(value);
  return n > 0 ? n : undefined;
};
// Magpie 的整窗估算；未定价（priced: false）时不采用金额。
export function holdsOf(value) {
  const tokens = positive(value?.tokens);
  const cost = value?.priced === false ? undefined : positive(value?.cost);
  return tokens || cost ? { ...(tokens && { tokens }), ...(cost && { cost }) } : undefined;
}

export const timed = w => Boolean(w.period) && w.period !== 'credits' && !['balance', 'unlimited'].includes(w.kind);
export function toPoints(list) {
  return (Array.isArray(list) ? list : []).flatMap(p => {
    const at = time(p?.at), left = number(p?.left), resetsAt = time(p?.resetsAt);
    return Number.isFinite(at) && left != null ? [{ at, left: clamp(left), resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined }] : [];
  }).sort((a, b) => a.at - b.at);
}
// 满额且尚未计时：没有重置时间，或重置时间随读数时刻滚动。
export const unstarted = (p, spanMs) => p.left >= FULL && !(p.resetsAt - p.at < spanMs * .99);
export const sameReset = (a, b, tolerance) => a.resetsAt === b.resetsAt || Math.abs(a.resetsAt - b.resetsAt) <= tolerance;

// 相邻两次读数之间没有跨重置、没有回升。不足 1 个百分点的回升只是取整误差。
function continuous(a, b, spanMs) {
  if (b.left - a.left >= ratioRule.rise || b.at >= a.resetsAt) return false;
  return a.resetsAt != null && sameReset(a, b, ratioRule.resetMs) || unstarted(a, spanMs) && b.at - a.at < spanMs;
}
// 按递增时刻查询曲线。额度没变的一段只存首尾两点，段内任意时刻的值也是已知的。
function curve(points, spanMs) {
  const breaks = [0];
  for (let i = 1; i < points.length; i++) breaks.push(breaks[i - 1] + Number(!continuous(points[i - 1], points[i], spanMs)));
  let i = 0;
  return at => {
    while (i + 1 < points.length && points[i + 1].at <= at) i++;
    const gap = j => points[j] ? Math.abs(points[j].at - at) : Infinity;
    const near = gap(i + 1) < gap(i) ? i + 1 : i;
    const flat = points[i].at <= at && points[i + 1]?.left === points[i].left && breaks[i + 1] === breaks[i];
    if (gap(near) <= ratioRule.alignMs) return { left: points[near].left, segment: breaks[near] };
    if (flat) return { left: points[i].left, segment: breaks[i] };
  };
}
export function consumptionRatio(short, long, now, longSpanMs) {
  const lists = [short, long].map(list => (list || []).filter(p => p.at >= now - ratioRule.maxAgeMs && p.at <= now + MINUTE));
  if (lists.some(list => list.length < 2)) return;
  const curves = [curve(lists[0], SHORT), curve(lists[1], longSpanMs)];
  const used = [0, 0];
  let previous, lowest;
  for (const at of [...new Set(lists.flat().map(p => p.at))].sort((a, b) => a - b)) {
    const found = curves.map(read => read(at));
    if (!found.every(Boolean)) continue;
    if (previous && found.every((p, i) => p.segment === previous[i].segment)) {
      for (const [i, p] of found.entries()) {
        used[i] += Math.max(0, lowest[i] - p.left);
        lowest[i] = Math.min(lowest[i], p.left);
      }
    } else lowest = found.map(p => p.left);
    previous = found;
  }
  if (used[0] >= ratioRule.minShort && used[1] >= ratioRule.minLong) return used[1] / used[0] * 100;
}

// 到长窗口重置前最多还能用几个 5H 窗口，含正在计时的这一个。
export function slotsLeft(short, long, now) {
  const end = time(long.resetsAt), reset = time(short.resetsAt);
  if (!(end > now)) return;
  const counting = reset > now && !unstarted({ left: short.remainingPct, at: time(short.readAt) || now, resetsAt: reset }, SHORT);
  return counting ? 1 + Math.ceil(Math.max(0, end - reset) / SHORT) : Math.ceil((end - now) / SHORT);
}

const slot = w => JSON.stringify([w.period, norm(w.scope?.model), norm(w.scope?.pool)]);
function own(w) {
  if (w?.planMismatch || w?.estimate?.basis !== 'self') return;
  if (!w.unpriced) return w.estimate;
  if (w.estimate.tokens) return { tokens: w.estimate.tokens, basis: 'self' };
}
// 另一账号的同一额度。同周期同范围有多个窗口（如按模型命名的每日桶）时必须同名。
function counterpart(account, window, peer) {
  const peers = a => a.windows.filter(w => timed(w) && slot(w) === slot(window));
  const list = peers(peer);
  return list.find(w => norm(w.name) === norm(window.name)) || (list.length === 1 && peers(account).length === 1 ? list[0] : undefined);
}
function holdsRatio(short, long) {
  const a = own(short), b = own(long);
  const unit = ['tokens', 'cost'].find(k => a?.[k] && b?.[k]);
  return unit && a[unit] / b[unit] * 100;
}
const longWindow = w => timed(w) && (w.spanSec || periodLength(w.period)) > spans['5h'] && w.period !== '5h';
const shortFor = (account, long) => account.windows.filter(w => timed(w) && w.period === '5h' &&
  slot({ ...w, period: long.period }) === slot(long)).sort(compareWindows)[0];

// 给窗口补上整窗估算与「还剩多少个 5H」。可重复执行：只以自己的估算与历史读数为依据重新推导。
// history(账号键, 窗口 id) 返回 toPoints 形状的完整历史。
export function attachEstimates(accounts, now, history = () => undefined) {
  const plans = new Map();
  const planOf = a => norm(a.plan) && a.vendor + '|' + norm(a.plan);
  for (const a of accounts) if (planOf(a)) plans.set(planOf(a), [...plans.get(planOf(a)) || [], a]);
  const peersOf = a => (plans.get(planOf(a)) || []).filter(peer => peer !== a);
  // 历史读数最可靠；整窗估算只按经过 Magpie 的用量外推，误差可达数倍，仅在没有任何历史时使用并标 rough。
  const measured = new Map(), held = new Map();
  for (const a of accounts) for (const long of a.windows.filter(longWindow)) {
    const short = shortFor(a, long);
    if (!short || short.planMismatch || long.planMismatch) continue;
    const span = (long.spanSec || periodLength(long.period)) * 1000;
    measured.set(long, consumptionRatio(history(a.key, short.id), history(a.key, long.id), now, span));
    held.set(long, holdsRatio(short, long));
  }
  const fromPeers = (account, window, read) => median(peersOf(account)
    .map(peer => read(counterpart(account, window, peer))).filter(Boolean));

  return accounts.map(a => ({ ...a, windows: a.windows.map(w => {
    const { estimate: _, shortLeft: __, ...rest } = w;
    if (!timed(w) || w.planMismatch) return rest;
    let estimate = own(w);
    if (!estimate) {
      const tokens = fromPeers(a, w, peer => own(peer)?.tokens);
      const cost = !w.unpriced && fromPeers(a, w, peer => own(peer)?.cost);
      if (tokens || cost) estimate = { ...(tokens && { tokens: Math.round(tokens) }), ...(cost && { cost }), basis: 'plan' };
    }
    const short = longWindow(w) ? shortFor(a, w) : undefined;
    if (!short || short.planMismatch) return { ...rest, ...(estimate && { estimate }) };
    const slots = slotsLeft(short, w, now);
    let ratio;
    if (w.remainingPct != null && !oldReading(w.freshness?.status) && !(now >= time(w.resetsAt))) {
      ratio = [[measured.get(w), 'history'], [fromPeers(a, w, peer => measured.get(peer)), 'plan'],
        [held.get(w), 'holds', true], [fromPeers(a, w, peer => held.get(peer)), 'plan', true]]
        .filter(([value]) => value).map(([value, basis, rough]) => ({ value, basis, rough }))[0];
    }
    // 很小的正数仍有额度，不能舍入为零后显示“已用完”。
    const quotas = ratio && w.remainingPct / ratio.value;
    const shortLeft = { ...(ratio && { quotas: quotas < .1 ? quotas : Math.round(quotas * 10) / 10 }),
      ...(slots != null && { slots }), ...(ratio && { basis: ratio.basis }), ...(ratio?.rough && { rough: true }) };
    return { ...rest, ...(estimate && { estimate }), ...((ratio || slots != null) && { shortLeft }) };
  }) }));
}
