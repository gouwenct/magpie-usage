import { anchorPeriod, periodLength, periodTitle } from './periods.mjs';
import { compareWindows } from './pace.mjs';

export { anchorPeriod } from './periods.mjs';

function lane(id, kind, period, title, members, config) {
  const rows = members.map(account => {
    const windows = [...account.windows].sort((a, b) => periodLength(a.period) - periodLength(b.period) || compareWindows(a, b));
    const matching = windows.filter(w => w.period === period);
    // 赛道本身就是 5 小时、或按周期分栏时，不再单列 5H 赛道。
    const five = period === '5h' || config.view === 'lanes' ? [] : windows.filter(w => w.period === '5h');
    const short = five.find(w => !w.scope?.model && !w.scope?.pool) || five[0];
    const primary = matching[0] || windows.find(w => w.period === anchorPeriod(account));
    return { account: account.key, primary: primary?.id ?? null, short: short?.id ?? null, secondary: matching.slice(1).map(w => w.id), overviewWindows: windows.map(w => w.id) };
  });
  return { id, kind, period, title, rows, collapsed: Boolean(config.collapsed?.[id]) };
}

export function buildLanes(accounts, config = {}) {
  const visible = accounts.filter(a => !a.hidden);
  const anchors = new Map();
  for (const account of visible) {
    const period = account.windows.length ? anchorPeriod(account) : null;
    if (!anchors.has(period)) anchors.set(period, []);
    anchors.get(period).push(account);
  }
  const periodsWithWindows = [...anchors.keys()].filter(Boolean);
  const mode = periodsWithWindows.length <= 1 ? 'single' : 'lanes';
  const group = config.favoriteLanes?.find(f => f.enabled !== false && config.view === 'fav:' + f.id);
  if (group) {
    const members = visible.filter(a => group.members.includes(a.key) && a.windows.some(w => w.period === group.period));
    const selected = lane(config.view, 'favorite', group.period, group.title, members, config);
    selected.missing = group.members.filter(key => !members.some(a => a.key === key));
    return { mode, lanes: [selected] };
  }
  if (config.view === 'single' || (mode === 'single' && config.view !== 'lanes')) {
    const period = periodsWithWindows.sort((a, b) => anchors.get(b).length - anchors.get(a).length || periodLength(a) - periodLength(b))[0] || 'week';
    return { mode, lanes: [lane('single', 'single', period, periodTitle(period) + '主赛道', visible, config)] };
  }
  const byPeriod = config.view === 'lanes';
  const periods = byPeriod ? new Set(visible.flatMap(a => a.windows.map(w => w.period))) : anchors.keys();
  const lanes = [...periods].filter(Boolean).sort((a, b) => periodLength(a) - periodLength(b)).map(period =>
    lane('auto:' + period, 'auto', period, periodTitle(period), byPeriod ? visible.filter(a => a.windows.some(w => w.period === period)) : anchors.get(period), config));
  if (anchors.has(null)) lanes.push(lane('unavailable', 'auto', 'credits', '无额度窗口', anchors.get(null), config));
  return { mode, lanes };
}
