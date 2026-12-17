import { creditTicks, layoutTrack, locateWindow } from './core/track.mjs';
import { DAY, periodLength, time } from './core/periods.mjs';
import { cardsFor, cardSummary, duration, escape as e, labelOf, mark, pct, wall, windowName } from './format.js';
import { historicalWindow, offline, older, projectionGeometry, rowWindows, worstWindow } from './core/presentation.mjs';
import { axisTicks, trackLabel } from './state.js';
import { morph } from './morph.js';

const windowFor = (a, id) => a?.windows.find(w => w.id === id);
// 一张赛道卡里有长、短两条赛道：短赛道看 5 小时窗口，长赛道看主窗口。
const isShort = track => track.dataset.trackKind === 'short';
export const trackWindow = (track, row) => isShort(track) ? row?.short : row?.primary;
const trackPeriod = (track, lane) => isShort(track) ? '5h' : lane.period;

// 赛道容器的标记。内容由 drawTrack 填充；lane.js 只负责放置。是否收起短赛道由 <html data-short> 决定。
export function tracksHTML(lane, rows, state) {
  const has = field => rows.some(row => windowFor(state.lookup.get(row.account), row[field]));
  const track = (kind, period) => '<div class="track" data-track data-track-kind="' + kind + '"' + (period === '5h' ? ' data-tone="short"' : '') + ' data-keep="children" role="group" aria-label="' +
    e(trackLabel(period)) + ' 赛道，按距重置时间排列"></div>';
  const short = has('short') ? '<div class="track-fold"><div class="track-fold-inner">' + track('short', '5h') + '</div></div>' : '';
  const long = has('primary') ? track('long', lane.period) : '';
  return short || long ? '<div class="tracks">' + short + long + '</div>' : '';
}

function ticksFor(period) {
  if (period === 'credits') return creditTicks.map(({ days, x }) => ({ position: x, label: days === 30 ? '30d+' : days ? days + 'd' : '到期' }));
  const span = periodLength(period);
  return [{ position: 0, label: Number.isFinite(span) ? '剩 ' + duration(span * 1000) : '起点' },
    ...axisTicks(span).map(({ position, left }) => ({ position, label: duration(left * 1000) })), { position: 1, label: '重置' }];
}
export function drawTrack(track, lane, state) {
  const { now, lookup, onlyUrgent, hot } = state;
  const width = track.clientWidth;
  if (!width) return;
  const short = isShort(track), period = trackPeriod(track, lane);
  const narrow = innerWidth < 800;
  const left = 34; // 五张卡宽 60px，两端留出半个标记。
  const inner = Math.max(1, width - 2 * left);
  const span = periodLength(period);
  const rows = lane.rows.filter(row => (!onlyUrgent || hot.has(row.account)));
  const items = rows.flatMap(row => {
    const account = lookup.get(row.account);
    const w = windowFor(account, trackWindow(track, row));
    if (!w || !account) return [];
    // 混合周期的手动单赛道仍按真实剩余时间定位。
    const ownSpan = Number.isFinite(span) ? span : w.spanSec || DAY;
    const loc = locateWindow(w, now, ownSpan);
    // 已过重置点的旧读数不知道当前位置，只在明细显示；还没开始计时的额度放在起点。
    if (loc.zone === 'expired') return [];
    const x = left + (loc.position ?? 0) * inner;
    const windows = rowWindows(account, row);
    const worst = short ? w : worstWindow(windows, account);
    const status = !worst || historicalWindow(account, worst) ? 'unknown' : worst.pace.status || 'unknown';
    const cards = short ? [] : cardsFor(account, now); // 重置卡只在主赛道画一次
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
  const first = track.dataset.start === undefined;
  if (first) track.style.transition = 'none';
  track.style.setProperty('--stack-height', heights.reduce((a, b) => a + b, 0) + 'px');
  track.dataset.start = left;
  track.dataset.width = inner;
  track.dataset.span = Number.isFinite(span) ? span : '';
  track.dataset.clusters = JSON.stringify(clusters.map(c => c.members.map(m => ({ account: m.key, window: m.window.id }))));
  const activeKey = track.querySelector('[tabindex="0"]')?.getAttribute('data-track-key');
  const focused = track.contains(document.activeElement);
  const clusterKey = c => 'cluster:' + c.anchor;
  const firstKey = [...markers.map(m => ({ ...m, focusKey: m.key })), ...clusters.map(c => ({ ...c, focusKey: clusterKey(c) }))]
    .sort((a, b) => a.x - b.x || a.layer - b.layer).map(item => item.focusKey);
  const selected = firstKey.includes(activeKey) ? activeKey : firstKey[0];
  const tab = key => ' data-track-key="' + e(key) + '" tabindex="' + (selected === key ? 0 : -1) + '"';
  morph(track, '<span class="track-label" aria-hidden="true">' + e(trackLabel(period)) + '</span>' +
    '<div class="axis-line" style="left:' + left + 'px;width:' + inner + 'px"></div>' +
    ticksFor(period).map(({ position, label }) => '<span class="axis-tick" style="left:' + (left + position * inner) + 'px">' + label + '</span>').join('') +
    markers.map(m => {
      const a = lookup.get(m.key);
      const label = [labelOf(a), cardSummary(m.cards, now), ...(offline(a) ? ['已关闭，显示上次读数'] : a.on === false ? ['Magpie 中已关闭，本机直读'] : []), ...m.windows.map(w => {
        const historical = historicalWindow(a, w);
        return windowName(w) + ' ' + (!historical && w.pace.status === 'exhausted' ? '已用完' :
          (historical ? '上次剩余 ' : '剩余 ') + pct(w.remainingPct)) +
          (w.resetsAt && time(w.resetsAt) > now ? ' · ' + duration(time(w.resetsAt) - now) + '后重置' : '');
      })].filter(Boolean).join(' · ');
      return '<button class="track-marker axis-marker" data-action="jump" data-account="' + e(m.key) +
        '"' + tab(m.key) + ' style="' + physical(m.x, m.layer) + '" aria-label="' + e(label) + '">' + mark(a, now, true, m.cards, label) + '</button>';
    }).join('') + clusters.map((cluster, i) => '<button class="cluster state-' + cluster.status + ' axis-marker" data-action="cluster" data-cluster="' + i + '"' + tab(clusterKey(cluster)) + ' aria-label="展开 ' + cluster.members.length + ' 个重叠账号" aria-expanded="false" style="' +
      physical(cluster.x, cluster.layer) + '">+' + cluster.members.length + '</button>').join('') +
    '<div class="projection" data-keep hidden></div><span class="track-clock" data-keep hidden></span>');
  if (focused && !track.contains(document.activeElement)) track.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
  if (first) { void track.offsetHeight; track.style.transition = ''; }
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
    morph(badge, e(wall(w.resetsAt, now)));
    badge.style.left = Math.max(75, Math.min(track.clientWidth - 75, parseFloat(anchor.style.left))) + 'px';
  }
  markup.hidden = !showProjection;
  if (markup.hidden) return;
  markup.style.left = position.left + 'px';
  markup.style.width = position.width + 'px';
  markup.classList.toggle('at-edge', start + width - position.end < 190);
  morph(markup, '<b aria-hidden="true">×</b><span>' + duration(empty - now) + '后耗尽 · 早于重置 ' + duration(reset - empty) + '</span>');
}
