
import { clamp, time } from './periods.mjs';
import { severity } from './pace.mjs';

export const creditTicks = [{ days: 30, x: 0 }, { days: 14, x: .18 }, { days: 7, x: .36 }, { days: 3, x: .58 }, { days: 1, x: .78 }, { days: 0, x: 1 }];
export function creditPosition(days) {
  const d = clamp(days, 0, 30);
  for (let i = 1; i < creditTicks.length; i++) {
    const a = creditTicks[i - 1], b = creditTicks[i];
    if (d >= b.days) return a.x + (b.x - a.x) * (a.days - d) / (a.days - b.days);
  }
}
export function locateWindow(window, now, span) {
  const reset = time(window.resetsAt);
  if (now > reset + 60000) return { zone: 'expired' };
  if (window.period === 'credits') {
    const expiry = (time(window.runsOutAt) - now) / 86400000;
    const burn = window.burnPerDay > 0 ? window.balance / window.burnPerDay : NaN;
    const days = Math.min(...[expiry, burn].filter(Number.isFinite));
    return Number.isFinite(days) ? { zone: 'axis', position: creditPosition(days) } : { zone: 'idle' };
  }
  if (!Number.isFinite(reset) || window.pace?.status === 'idle') return { zone: 'idle' };
  return { zone: 'axis', position: 1 - clamp((reset - now) / (span * 1000), 0, 1) };
}

function priority(a, b) {
  const rank = item => severity[item.status] >= 6 ? severity[item.status] : 0;
  return rank(b) - rank(a) || (a.left ?? 101) - (b.left ?? 101) || a.x - b.x || a.key.localeCompare(b.key);
}
export function layoutTrack(items, narrow = false) {
  const minGap = narrow ? 26 : 32;
  const overlaps = (a, b) => Math.abs(a.x - b.x) < ((a.width || minGap) + (b.width || minGap)) / 2;
  const layers = [[], [], []];
  const clusters = [];
  const axis = items.filter(item => item.zone === 'axis').sort((a, b) => a.x - b.x);
  let group = -1, previous = -Infinity;
  const grouped = axis.map(item => {
    if (item.x - previous > 10) group++;
    previous = item.x;
    return { ...item, group };
  });
  for (const item of grouped.sort(priority)) {
    const layer = layers.findIndex(entries => entries.every(other => !overlaps(other, item)));
    if (layer >= 0) {
      layers[layer].push({ ...item, layer });
      continue;
    }
    const nearby = layers[2].filter(other => overlaps(other, item));
    const same = nearby.filter(other => other.group === item.group);
    const anchor = (same.length ? same : nearby).sort((a, b) => Math.abs(a.x - item.x) - Math.abs(b.x - item.x))[0];
    let cluster = clusters.find(c => c.anchor === anchor.key);
    if (!cluster) {
      cluster = { anchor: anchor.key, x: anchor.x, layer: 2, zone: 'axis', members: [anchor] };
      clusters.push(cluster);
    }
    cluster.members.push(item);
  }
  const markers = layers.flat().filter(item => !clusters.some(c => c.anchor === item.key));
  for (const zone of ['idle', 'expired']) {
    const entries = items.filter(item => item.zone === zone).sort(priority);
    const overflow = entries.length > 2;
    for (const [layer, item] of entries.slice(0, overflow ? 1 : 2).entries()) markers.push({ ...item, layer });
    if (overflow) clusters.push({ anchor: zone, x: entries[0].x, zone, layer: 1, members: entries.slice(1) });
  }
  for (const cluster of clusters) {
    cluster.status = [...cluster.members].sort(priority)[0].status;
    cluster.members.sort((a, b) => (a.left ?? 101) - (b.left ?? 101) || priority(a, b));
  }
  return { markers, clusters };
}
