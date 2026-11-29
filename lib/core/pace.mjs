import { clamp, iso, time } from './periods.mjs';

export const severity = { exhausted: 8, critical: 7, fast: 6, 'expired-pending': 5, 'on-track': 4, slow: 3, idle: 2, unknown: 1, balance: 2, unlimited: 0 };
export const compareWindows = (a, b) => {
  const urgent = w => severity[w.pace?.status] >= 6 ? severity[w.pace.status] : 0;
  return urgent(b) - urgent(a) || (a.remainingPct ?? Infinity) - (b.remainingPct ?? Infinity) || (time(a.resetsAt) - time(b.resetsAt)) || a.id.localeCompare(b.id);
};

function regression(points) {
  if (points.length < 2 || (time(points.at(-1).at) - time(points[0].at)) < 300000 || points[0].left - points.at(-1).left < 2) return 0;
  const start = time(points[0].at);
  let weight = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [i, point] of points.entries()) {
    const x = (time(point.at) - start) / 3600000;
    const w = i + 1;
    weight += w;
    sx += w * x;
    sy += w * point.left;
    sxx += w * x * x;
    sxy += w * x * point.left;
  }
  return Math.max(0, (sx * sy - weight * sxy) / (weight * sxx - sx * sx));
}

export function computePace(window, now, speed = {}, thresholds = {}) {
  if (window.kind === 'unlimited') return { status: 'unlimited', active: false };
  if (window.kind === 'balance') return { status: 'balance', active: window.burnPerDay > 0 };
  const reset = time(window.resetsAt);
  const { spanSec, remainingPct: left } = window;
  const hasAxis = Number.isFinite(reset) && spanSec > 0;
  const remainingHours = hasAxis ? Math.max(0, reset - now) / 3600000 : undefined;
  const expectedPct = hasAxis ? clamp(remainingHours * 360000 / spanSec) : undefined;
  const elapsedPct = hasAxis ? 100 - expectedPct : undefined;
  const deltaPct = left != null && hasAxis ? left - expectedPct : undefined;
  const burnRatio = left != null && hasAxis ? (100 - left) / Math.max(elapsedPct, 1) : undefined;
  const short = window.period === '5h';
  const daily = window.period === 'day';
  const cutoff = (short ? 20 : daily ? 90 : 180) * 60000;
  const lookback = (short ? 1 : daily ? 4 : 24) * 3600000;
  const trail = (window.trail || []).filter(p => time(p.at) <= now).sort((a, b) => time(a.at) - time(b.at));
  let lastDrop = -Infinity;
  for (let i = 1; i < trail.length; i++) if (trail[i].left < trail[i - 1].left) lastDrop = time(trail[i].at);
  const active = now - Math.max(lastDrop, speed.lastAt || -Infinity) <= cutoff;
  let burnPctPerHour = 0, fromSpeed = false;
  if (active && left != null) {
    burnPctPerHour = regression(trail.filter(p => now - time(p.at) <= lookback));
    if (!burnPctPerHour && window.holdTokens > 0 && speed.tpm15 > 0) {
      burnPctPerHour = speed.tpm15 * 6000 / window.holdTokens;
      fromSpeed = true;
    }
    if (!burnPctPerHour && elapsedPct >= 10 && left <= 95) burnPctPerHour = (100 - left) / (spanSec / 3600 - remainingHours);
  }
  const hoursToEmpty = burnPctPerHour > 0.1 ? left / burnPctPerHour : undefined;
  const empty = hoursToEmpty == null ? NaN : now + hoursToEmpty * 3600000;
  const atResetPct = left != null && hasAxis ? clamp(left - burnPctPerHour * remainingHours) : undefined;
  let status = 'on-track';
  if (left == null) status = 'unknown';
  else if (now > reset + 60000) status = 'expired-pending';
  else if ((!Number.isFinite(reset) || elapsedPct < 1) && left >= 99.5) status = 'idle';
  else if (left <= 0.5) status = 'exhausted';
  else if ((left <= (thresholds.critical ?? 10) && expectedPct > 5) || (left <= 20 && deltaPct <= -20)
    || (active && hasAxis && empty < reset - Math.max(600, 0.05 * spanSec) * 1000 && hoursToEmpty <= 12)) status = 'critical';
  else if (elapsedPct >= 8 && (deltaPct <= -(thresholds.fast ?? 10) || (burnRatio >= 1.35 && left < 85))) status = 'fast';
  else if ((elapsedPct >= 35 && deltaPct >= 20) || (elapsedPct >= 50 && deltaPct >= 15)) status = 'slow';
  return { elapsedPct, expectedPct, deltaPct, burnRatio, burnPctPerHour, fromSpeed, emptyAt: iso(empty), atResetPct, active, status };
}

export function capLongWindowPace(windows, now) {
  const short = windows.find(w => w.period === '5h' && !w.scope?.model && !w.scope?.pool && w.spanSec > 0 &&
    w.remainingPct <= .5 && time(w.resetsAt) > now && !['stale', 'clock-skew', 'expired-pending'].includes(w.freshness?.status));
  if (!short) return windows;
  const cycleStart = time(short.resetsAt) - short.spanSec * 1000;
  return windows.map(w => {
    if (!(w.spanSec > short.spanSec) || w.scope?.model || w.scope?.pool || !(w.pace.burnPctPerHour > .1) ||
        !(w.remainingPct > 0) || !w.pace.active) return w;
    const samples = (w.trail || []).filter(p => time(p.at) >= cycleStart && time(p.at) <= now);
    // Without a cycle-start sample, total consumption is a conservative upper bound.
    const used = samples.length > 1 ? Math.max(0, samples[0].left - w.remainingPct) : 100 - w.remainingPct;
    if (!(used > 0)) return w;
    const perCycle = used * 100 / Math.max(1, 100 - short.remainingPct);
    const burnPctPerHour = Math.min(w.pace.burnPctPerHour, perCycle * 3600 / short.spanSec);
    const empty = time(short.resetsAt) + Math.max(0, Math.ceil(w.remainingPct / perCycle) - 1) * short.spanSec * 1000;
    const allowance = Math.max(0, Math.ceil((time(w.resetsAt) - time(short.resetsAt)) / (short.spanSec * 1000))) * perCycle;
    return { ...w, pace: { ...w.pace, burnPctPerHour, emptyAt: iso(Math.max(empty, time(w.pace.emptyAt) || 0)),
      atResetPct: clamp(w.remainingPct - allowance), cadenceCapped: true,
      status: w.pace.status === 'critical' && w.remainingPct > 20 ? 'fast' : w.pace.status } };
  });
}


