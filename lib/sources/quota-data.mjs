import { number, time } from '../core/periods.mjs';
import { holdsOf } from '../core/estimate.mjs';
import { termDate } from '../core/subscription.mjs';

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const quotaList = value => Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
export const fileCards = file => Object.entries(record(file) ? file : {}).flatMap(([key, value]) => {
  const q = value?.quota || value;
  if (!record(q)) return [];
  const slash = key.lastIndexOf('/');
  return [{
    ...q, provider: q.provider || (slash >= 0 ? key.slice(0, slash) : key),
    user: q.user || (slash >= 0 ? key.slice(slash + 1) : ''), readAt: q.readAt || value.at,
    windows: Array.isArray(q.windows) ? q.windows.map((w, i) => record(w) ? {
      ...w, ...Object.fromEntries(['span', 'aside', 'text', 'model', 'pool'].flatMap(k =>
        w[k] == null && value.spans?.[i]?.[k] != null ? [[k, value.spans[i][k]]] : []))
    } : w) : q.windows
  }];
});

const cardFields = ['provider', 'id', 'pin', 'name', 'label', 'providerName', 'user', 'plan', 'kind', 'maskedLabel',
  'alias', 'on', 'readAt', 'asOf', 'lastServedAt', 'pool', 'model', 'aside', 'text', 'unlimited', 'balance', 'unit'];
const windowFields = ['id', 'name', 'kind', 'amount', 'amountUsed', 'remainingAmount', 'balance', 'limit',
  'remaining', 'remainingPct', 'used', 'unlimited', 'unit', 'resetsAt', 'span', 'spanSec', 'runsOut',
  'runsOutAt', 'readAt', 'asOf', 'burnPerDay', 'model', 'pool', 'aside', 'text', 'display'];
const primitive = (value, fields) => Object.fromEntries(fields.filter(k =>
  ['string', 'number', 'boolean'].includes(typeof value[k])).map(k => [k, value[k]]));
const identityValid = row => record(row) && ['id', 'pin', 'user', 'label', 'plan', 'kind'].every(k => row[k] == null || typeof row[k] === 'string')
  && typeof row.provider === 'string' && Boolean(row.provider.trim());
const issue = row => row.error || row.readError ? '来源报告读数失败' : row.readDeferred ? '来源推迟了本次读取' : undefined;
const points = (list, bad) => {
  if (!Array.isArray(list)) { bad(); return []; }
  return list.flatMap(p => record(p) && Number.isFinite(time(p.at)) && number(p.left ?? p.balance ?? p.amount) != null
    ? [primitive(p, ['at', 'left', 'start', 'resetsAt', 'balance', 'amount'])] : (bad(), []));
};

export function validateQuotaData(value, source) {
  const file = source === 'quotaFile' || source === 'quotaHistoryFile';
  if (file ? !record(value) : !Array.isArray(value) && !Array.isArray(value?.data)) throw Error('额度来源的返回结构无效');
  let invalid = 0;
  const bad = () => invalid++;
  let rows = file ? fileCards(value) : quotaList(value);
  if (source === 'quotaHistoryFile') rows = Object.entries(value).map(([key, lines]) => {
    const sep = key.indexOf('|');
    return { provider: sep < 0 ? key : key.slice(0, sep), user: sep < 0 ? '' : key.slice(sep + 1),
      lines: record(lines) ? Object.entries(lines).map(([name, points]) => ({ name, points })) : lines };
  });
  const data = rows.flatMap(row => {
    if (!identityValid(row)) { bad(); return []; }
    const clean = primitive(row, cardFields);
    if (typeof clean.alias !== 'string' || !clean.alias.trim()) delete clean.alias;
    if (source === 'accounts') {
      if (typeof row.on !== 'boolean' || !(row.id || row.pin) || !['account', 'key', 'subscription', 'plan'].includes(row.kind)) {
        bad(); return [];
      }
      return [clean];
    }
    if (source === 'history' || source === 'quotaHistoryFile') {
      if (!Array.isArray(row.lines)) { bad(); return []; }
      return [{ ...clean, lines: row.lines.flatMap(line => {
        if (!record(line) || typeof line.name !== 'string' || !line.name.trim()) { bad(); return []; }
        return [{ name: line.name, points: points(line.points, bad) }];
      }) }];
    }
    if (row.windows != null && !Array.isArray(row.windows)) { bad(); return []; }
    const until = termDate(row.until);
    return [{ ...clean, ...(until && { until, ...(['auto', 'off'].includes(row.renew) && { renew: row.renew }) }), issue: issue(row), issueCode: /remote magpie tells this key none of its quotas/i.test(String(row.error || row.readError || ''))
      ? 'downstream-permission' : issue(row) ? 'read-failed' : undefined, windows: (row.windows || []).flatMap(w => {
      if (!record(w) || (w.name != null && typeof w.name !== 'string')) { bad(); return []; }
      return [{ ...primitive(w, windowFields), issue: issue(w),
        scope: record(w.scope) ? primitive(w.scope, ['model', 'pool']) : undefined,
        holds: w.holds?.priced === false ? { ...holdsOf(w.holds), priced: false } : holdsOf(w.holds),
        samples: w.samples == null ? undefined : points(w.samples, bad) }];
    }), resets: record(row.resets) ? { ...primitive(row.resets, ['count', 'until']),
      each: quotaList(row.resets.each).filter(record).map(r => primitive(r, ['until'])) } : undefined,
    balance: record(row.balance) ? primitive(row.balance, ['amount', 'balance', 'remaining', 'unit', 'display']) : clean.balance }];
  });
  if (source === 'quotaFile') invalid += Object.keys(value).length - rows.length;
  return { data, invalid };
}


