import { anchorPeriod, clamp, DAY, periodLength, periodTitle, time } from './periods.mjs';
import { severity } from './pace.mjs';
import { vendorNames } from './vendors.mjs';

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

// 隐私打码时，名称、提示等自由文字里的邮箱只留首字符。
export const hideEmails = text => String(text ?? '').replace(/[\w.+!#$%&'*=/^?{}|~-]+@[\w.-]+\.[a-z]{2,}/gi, value => value[0] + '***' + value.slice(value.lastIndexOf('@')));
// 套餐铭牌。ChatGPT 的 prolite 是 Pro 100（Plus 的 5 倍用量），pro 是 Pro 200（20 倍）；Claude 的 max 是 Max 5x。
const planNames = { plus: 'Plus', team: 'Team', go: 'Go', free: 'Free', free_workspace: 'Free', business: 'Business', enterprise: 'Enterprise', ent26: 'Enterprise',
  self_serve_business_prolite: 'Business', self_serve_business_usage_based: 'Business', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro', pro: 'Pro', max: 'Max', ultra: 'Ultra' };
const vendorPlans = { openai: { prolite: 'Pro 5x', pro: 'Pro 20x', promax: 'Pro 500' }, anthropic: { max: 'Max 5x' } };
export function planBadge(account) {
  const raw = String(account?.plan || '').trim();
  if (!raw || account.kind === 'key') return '';
  const id = raw.toLowerCase().replace(/[\s-]+/g, '_');
  const known = vendorPlans[account.vendor]?.[id] || planNames[id] || (id.startsWith('enterprise_cbp_') ? 'Enterprise' : '');
  if (known) return known;
  // 其它来源的套餐名去掉开头的品牌和末尾的 plan：「ZCode Start Plan」写作「Start」。
  const brands = [account.vendor, vendorNames[account.vendor], ...(account.providers || []).map(p => String(p).split('/').at(-1))].filter(Boolean).map(s => s.toLowerCase());
  const words = raw.split(/\s+/);
  const text = (words.length > 1 && brands.includes(words[0].toLowerCase()) ? words.slice(1) : words).join(' ').replace(/\s+plan$/i, '');
  return /^plan$/i.test(text) ? '' : /^[a-z]+$/.test(text) ? text[0].toUpperCase() + text.slice(1) : text;
}
// 铭牌分档：越贵越醒目。free 灰、plus 淡蓝、team 青、5x 紫、20x 金、Pro 500 黑金；Key 单独一类。
export function planTier(account, badge = planBadge(account)) {
  if (account?.kind === 'key') return 'key';
  const text = String(badge || '').toLowerCase();
  if (!text) return '';
  if (/\b500\b/.test(text)) return 't5';
  if (/20x|ultra|enterprise/.test(text)) return 't4';
  // 各家 20 美元左右的 Pro 与 Plus 同档。
  if (/5x|\bmax\b/.test(text)) return 't3';
  if (/team|business/.test(text)) return 't2';
  if (/free|体验|试用|trial/.test(text)) return 't0';
  return 't1';
}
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

const periodShort = { '5h': '5H', day: '1D', week: '7D', month: '30D' };
const plainName = /^(?:\d+\s*(?:hours?|h|days?|d|minutes?)|weekly|daily|monthly)(?:\s*\((.+)\))?$/i;
// 明细里的短名：{ short: '7D', scope: 'Opus' }。没有周期的余额、积分直接用中文名。
export function quotaLabel(w) {
  const own = [w.scope?.model, w.scope?.pool].filter(Boolean).join(' · ');
  const short = periodShort[w.period] || /^span:(\d+[dhms])$/.exec(w.period || '')?.[1].toUpperCase();
  if (!short) return { short: windowName({ ...w, scope: undefined }), scope: own };
  const plain = plainName.exec(w.name || '');
  const name = windowName({ ...w, scope: undefined });
  return { short, scope: own || (plain ? plain[1] || '' : ['额度', periodTitle(w.period)].includes(name) ? '' : name) };
}
const windowLength = w => w.spanSec || periodLength(w.period || 'credits');
// 短于 1 天的定时窗口放左列；更长的窗口、余额和无限额放右列。
const isShort = w => !['balance', 'unlimited'].includes(w.kind) && periodLength(w.period || 'credits') < DAY;
// 同一额度池的短、长窗口配成一行 { short, long }，多出来的继续往下排。顺序只看额度池和周期，不随读数变。
export function pairWindows(windows) {
  const pools = new Map();
  for (const w of windows) {
    const key = quotaLabel(w).scope.toLowerCase();
    if (!pools.has(key)) pools.set(key, { short: [], long: [] });
    pools.get(key)[isShort(w) ? 'short' : 'long'].push(w);
  }
  const order = (a, b) => windowLength(a) - windowLength(b) || String(a.id).localeCompare(String(b.id));
  return [...pools].sort(([a], [b]) => !b - !a || a.localeCompare(b)).flatMap(([, { short, long }]) => {
    short.sort(order);
    long.sort(order);
    return Array.from({ length: Math.max(short.length, long.length) }, (_, i) => ({ short: short[i], long: long[i] }));
  });
}
// 表头：一列里周期全都相同就写周期，否则写统称。余额没有周期，整列只有余额时才写它。
export function columnTitles(windows) {
  const title = (list, mixed) => {
    const timed = new Set(list.filter(w => w.period && w.period !== 'credits').map(w => quotaLabel(w).short));
    return timed.size > 1 ? mixed : [...timed][0] || (list.length ? periodTitle('credits') : '');
  };
  return { short: title(windows.filter(isShort), '短周期'), long: title(windows.filter(w => !isShort(w)), '长周期') };
}

// 整窗估算按当前比例拆成剩余、已用两份。tokens 与 cost 可以只有其一。
export function estimateParts(w) {
  const { tokens, cost, basis } = w.estimate || {};
  if (w.remainingPct == null || !(tokens > 0) && !(cost > 0)) return;
  const left = clamp(w.remainingPct) / 100;
  const part = share => ({ tokens: tokens > 0 ? tokens * share : undefined, cost: cost > 0 ? cost * share : undefined });
  return { remaining: part(left), used: part(1 - left), total: part(1), peer: basis === 'plan' };
}
// 长窗口剩余额度折合多少个满额 5H，以及重置前还排得下几个 5H 窗口。
export function shortLeftText({ quotas, slots, basis, rough } = {}, name = '7D') {
  const known = Number.isFinite(quotas), fits = slots > 0;
  const whole = Math.floor(quotas);
  const amount = known && (quotas > 0 && quotas < .1 ? '剩余少于 0.1' : '还剩约 ' + Number(quotas.toFixed(1)));
  return {
    main: known ? amount + ' 个 5H 额度' + (rough ? '（粗略）' : '') : '5H 额度折算：历史读数不足',
    slots: fits ? '重置前最多还能用 ' + slots + ' 个 5H 窗口' : '',
    verdict: !known || !fits ? '' : quotas <= 0 ? name + ' 额度已用完' : quotas > slots ? '按满额用也用不完' :
      quotas === slots ? '刚好够每个窗口都用满' : whole ? '够用 ' + whole + ' 个满额窗口' : '不够用满 1 个窗口',
    basis: known ? '折算依据：' + ({ history: '本账号历史读数里 5H 与 ' + name + ' 的消耗比例', holds: 'Magpie 的整窗估算',
      plan: '同套餐的其它账号' }[basis] || '未注明') + (rough ? '，误差较大，读数积累后会更准' : '') : '本账号还没有足够的 5H 与 ' + name + ' 同期读数'
  };
}
