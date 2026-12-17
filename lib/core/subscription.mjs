import { iso, time } from './periods.mjs';

// 订阅到期日。服务端只收集事实（term），用哪一个、过期后怎样顺延由 subscriptionOf 按当前时刻决定，
// 页面与离线缓存用同一套规则。日期都按本机时区显示。
const DAY = 86400000;
export const cycles = { month: '每月续费', year: '每年续费', none: '到期不续' };

// 9999 年之类的日期表示没有期限，不当作到期日。
export function termDate(value) {
  const at = time(value);
  return at > Date.UTC(2015, 0) && at < Date.UTC(2100, 0) ? iso(at) : undefined;
}
// 手动填写的是日历日期，不带时刻。
export function localDay(date) {
  const [, y, m, d] = /^(20\d\d)-(\d\d)-(\d\d)$/.exec(date || '') || [];
  const at = new Date(y, m - 1, d);
  return at.getMonth() === m - 1 && at.getDate() === Number(d) ? at.getTime() : NaN;
}
export function renewal(value) {
  return Number.isFinite(localDay(value?.date)) ? { date: value.date, cycle: Object.hasOwn(cycles, value.cycle) ? value.cycle : 'month' } : undefined;
}
// 备注名里的「14日」。「30日卡」「7日内」说的是时长，不是日期。
export function aliasDay(text) {
  const day = Number(/(?<!\d)(\d{1,2})\s*日(?!\s*(?:卡|内|会员|试用|体验|额度|套餐|有效|版))/.exec(text || '')?.[1]);
  return day >= 1 && day <= 31 ? day : undefined;
}

// 续费后日期只会往后走，几处都给了日期时取最晚的。
export function laterTerm(a, b) {
  return !a?.until || time(b?.until) > time(a.until) ? b?.until ? b : a : a;
}
export function withManual(term, manual) {
  const { manual: _, ...facts } = term || {};
  if (manual) facts.manual = manual;
  return Object.keys(facts).length ? facts : undefined;
}
export function termFacts({ kind, plan, alias, term, created }, pluginAlias, manual) {
  const facts = {};
  if (!/\bfree\b|免费/i.test(plan || '')) {
    if (term?.until) Object.assign(facts, term);
    if (['subscription', 'plan'].includes(kind)) {
      const day = aliasDay(pluginAlias) ?? aliasDay(alias);
      if (day) facts.day = day;
      if (created) facts.created = created;
    }
  }
  return withManual(facts, manual);
}

const midnight = at => new Date(at).setHours(0, 0, 0, 0);
// 当月没有这一天时取月底。
const onDay = (year, month, day, at = new Date(0, 0)) => new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate()),
  at.getHours(), at.getMinutes(), at.getSeconds()).getTime();
function roll(base, from, months = 1) {
  const start = new Date(base), end = new Date(from);
  const gap = (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth();
  for (let n = Math.max(1, Math.floor(gap / months)); ; n++) {
    const at = onDay(start.getFullYear(), start.getMonth() + n * months, start.getDate(), start);
    if (!(at < from)) return at;
  }
}

// 手填且未过 ＞ 来源给出的有效日期 ＞ 手填后按周期顺延 ＞ 来源的旧日期按月顺延 ＞ 备注名里的日期 ＞ 订阅创建日。
export function subscriptionOf(term, now) {
  if (!term) return;
  const { manual, renew, from = 'magpie', day } = term;
  const today = midnight(now), set = localDay(manual?.date), end = time(term.until), created = time(term.created);
  if (set >= today) return { at: set, source: 'manual', cycle: manual.cycle, dayOnly: true };
  if (end > now) return { at: end, source: from, renew };
  if (set) return manual.cycle === 'none' ? { at: set, source: 'manual', cycle: 'none', dayOnly: true, ended: true } :
    { at: roll(set, today, manual.cycle === 'year' ? 12 : 1), source: 'manual', cycle: manual.cycle, dayOnly: true, approx: true, base: set };
  if (end) return renew === 'off' ? { at: end, source: from, renew, ended: true } : { at: roll(end, now), source: from, approx: true, base: end };
  if (day) {
    const here = new Date(now), at = onDay(here.getFullYear(), here.getMonth(), day);
    return { at: at >= today ? at : onDay(here.getFullYear(), here.getMonth() + 1, day), source: 'alias', approx: true, dayOnly: true };
  }
  if (created) return { at: roll(created, now), source: 'created', approx: true, base: created };
}

const monthDay = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' });
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
export function subscriptionText(sub, now) {
  const days = Math.round((midnight(sub.at) - midnight(now)) / DAY);
  const day = at => (Math.abs(at - now) > 300 * DAY ? new Date(at).getFullYear() + '年' : '') + monthDay.format(at);
  const date = (sub.approx ? '约' : '') + day(sub.at);
  const left = sub.ended ? '已到期' : days > 0 ? '剩 ' + days + ' 天' : '今天';
  const local = sub.source === 'local' ? '本机 Codex 登录信息' : 'Magpie';
  const basis = sub.source === 'manual' ? sub.approx ? '按手动填写的 ' + day(sub.base) + ' 推算，' + cycles[sub.cycle] : '手动填写，' + cycles[sub.cycle] :
    sub.source === 'alias' ? '按备注名里的日期推算，假定每月续费' :
      sub.source === 'created' ? '按订阅创建日 ' + day(sub.base) + ' 推算，假定每月续费' :
        sub.approx ? '按上次见到的 ' + day(sub.base) + ' 推算，续费后的新日期还没取到' :
          '来自 ' + local + '，' + ({ auto: '到期自动续费', off: '到期不再续费' }[sub.renew] || '没有说明到期后是否续费');
  return { date, left, basis, exact: date + ' ' + weekday.format(sub.at) + (sub.dayOnly || sub.approx ? '' : ' ' + clock.format(sub.at)),
    level: sub.ended || days <= 3 ? 'soon' : days <= 7 ? 'near' : '' };
}
