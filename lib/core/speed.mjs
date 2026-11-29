import { matchVendor, parseProvider } from './vendors.mjs';
import { time } from './periods.mjs';
import { safeText } from './dedupe.mjs';

export const retention = 70 * 60000;
const net = row => row.in + row.out;
const int = n => Math.max(0, Number(n) || 0);
function normalize(row) {
  if (!row || typeof row !== 'object') return;
  const at = time(row.t);
  const input = int(row.in), out = int(row.out);
  const cacheRead = int(row.cache_read), cacheWrite = int(row.cache_write);
  if (!Number.isFinite(at) || ['probe', 'mcp'].includes(row.source) || ['model_list', 'provider_test'].includes(row.kind) ||
    !(input || out || cacheRead || cacheWrite)) return;
  const aliases = [['response:', row.response_id], ['rid:', row.rid], ['route:', row.route_id]].filter(([, id]) => id).map(([kind, id]) => kind + id);
  const id = aliases[0] || [new Date(at).toISOString(), row.agent, row.model, input, out, row.ms].join('|');
  if (!aliases.length) aliases.push(id);
  const status = Number(row.status);
  const failed = Boolean(row.err) || /^(error|failed?|cancel)/i.test(String(row.status ?? '')) || (Number.isFinite(status) && status > 0 && (status < 200 || status >= 300));
  return { at, id, aliases, in: input, out, cacheRead, cacheWrite, ms: int(row.ms), ttft: int(row.ttft_ms), failed, account: row.providerAccount,
    provider: row.provider, model: safeText(row.served || row.model || '未知模型'), agent: safeText(row.agent || ''), session: row.session };
}
export function mergeUsage(current, raw, now) {

  const rows = new Map();
  const index = new Map();
  function insert(row) {
    if (!row || now - row.at > retention || row.at > now + 60000) return;
    const aliases = new Set(row.aliases || [row.id]);
    const found = new Set([...aliases].map(alias => index.get(alias)).filter(Boolean));
    let value = row;
    for (const key of found) {
      const old = rows.get(key);
      if (!old) continue;
      const preferred = old.account && !value.account ? old : value;
      value = { ...preferred, ttft: preferred.ttft || old.ttft || value.ttft, session: preferred.session || old.session || value.session };
      for (const alias of old.aliases || [old.id]) aliases.add(alias);
      rows.delete(key);
    }
    value = { ...value, aliases: [...aliases] };
    rows.set(value.id, value);
    for (const alias of aliases) index.set(alias, value.id);
  }
  for (const row of current) insert(row);
  for (const row of raw) insert(normalize(row));
  return [...rows.values()];
}
function owner(row, accounts, now) {
  accounts = accounts.filter(a => !a.pending);
  const vendor = row.provider && row.provider !== 'session-unknown'
    ? parseProvider(row.provider).vendor : matchVendor(row.model) || matchVendor(row.agent) || 'unknown';
  if (row.account) {
    const pin = (row.provider || '') + '/' + row.account;
    const explicit = accounts.filter(a => a.pins.includes(String(row.account)) || a.pins.includes(pin) ||
      (a.providers.includes(row.provider) && (a.id === row.account || a.user === row.account)));
    if (explicit.length === 1) return { key: explicit[0].key, attributed: 'exact' };
    return { vendor, scope: explicit.length ? 'account' : 'top' };
  }
  const candidates = accounts.filter(a => a.vendor === vendor);
  if (candidates.length < 2) return candidates.length ? { key: candidates[0].key, attributed: 'inferred' } : { vendor, scope: 'top' };
  const enabled = candidates.filter(a => a.on);
  const served = candidates.filter(a => now - time(a.lastServedAt) >= 0 && now - time(a.lastServedAt) <= 600000);
  if (enabled.length === 1 && (served.length === 0 || served.length === 1 && served[0] === enabled[0])) return { key: enabled[0].key, attributed: 'inferred' };
  if (served.length === 1 && enabled.length !== 1) return { key: served[0].key, attributed: 'inferred' };
  return { vendor, scope: 'account' };
}
// Magpie「用量」页 agent 速度口径（internal/usage/speed_rank.go）：单次回复 out / 解码秒数，取中位数。
export const speedRule = { minOut: 100, minDecodeMs: 100, maxTps: 10000, windowMs: 3600000, samples: 20 };
export function median(values) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
// 实测返回 { kind: 'decode', value, ttft }；无首字时间返回下限 { kind: 'floor', value }；不合格返回 undefined。
export function replySpeed(row) {
  if (!row || row.failed || !(row.out >= speedRule.minOut) || !(row.ms > 0)) return;
  if (row.ttft > 0) {
    const decode = row.ms - row.ttft;
    if (decode < speedRule.minDecodeMs) return;
    const value = row.out * 1000 / decode;
    return value <= speedRule.maxTps ? { kind: 'decode', value, ttft: row.ttft } : undefined;
  }
  const value = row.out * 1000 / row.ms;
  return value <= speedRule.maxTps ? { kind: 'floor', value } : undefined;
}
// 近 60 分钟内最近 20 次合格回复的中位数；实测与下限分开统计，不混算。
export function speedSummary(rows, now) {
  const recent = rows.filter(row => now - row.at >= 0 && now - row.at < speedRule.windowMs).sort((a, b) => b.at - a.at);
  const decode = [], floor = [];
  for (const row of recent) {
    const reply = replySpeed(row);
    if (!reply) continue;
    const list = reply.kind === 'decode' ? decode : floor;
    if (list.length < speedRule.samples) list.push(reply);
  }
  return { outTps: median(decode.map(r => r.value)), ttftMs: median(decode.map(r => r.ttft)), tpsCount: decode.length,
    floorTps: median(floor.map(r => r.value)), floorCount: floor.length };
}
function metrics(rows, now) {
  const series60 = Array(60).fill(0);
  let tpm1 = 0, tpm5 = 0, tpm15 = 0, cacheRead = 0, cacheWrite = 0, lastAt;
  const models = new Map();
  for (const row of rows) {
    const age = now - row.at;
    if (age < 0) continue;
    lastAt = Math.max(row.at, lastAt || 0);
    if (age < 3600000) series60[59 - Math.floor(age / 60000)] += net(row);
    if (age < 60000) tpm1 += net(row);
    if (age < 900000) tpm15 += net(row) / 15;
    if (age < 300000) {
      tpm5 += net(row) / 5;
      cacheRead += row.cacheRead;
      cacheWrite += row.cacheWrite;
      const key = row.model + '\x00' + row.agent;
      const model = models.get(key) || { model: row.model, agent: row.agent, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
      model.in += row.in;
      model.out += row.out;
      model.cacheRead += row.cacheRead;
      model.cacheWrite += row.cacheWrite;
      model.calls++;
      models.set(key, model);
    }
  }
  return { tpm1, tpm5, tpm15, series60, ...speedSummary(rows, now),
    lastAt, cacheRead, cacheWrite, models: [...models.values()].sort((a, b) => net(b) - net(a)) };
}
export function computeSpeed(rows = [], accounts, now, activity = new Map()) {
  for (const [key, at] of activity) if (now - at > 180 * 60000 || at > now) activity.delete(key);
  const assigned = new Map();
  const unassigned = new Map();
  for (const row of rows) {
    const target = owner(row, accounts, now);
    const group = target.key ? assigned : unassigned;
    const key = target.key || target.vendor + ':' + target.scope;
    const bucket = group.get(key) || { ...target, rows: [], inferred: false };
    bucket.rows.push(row);
    if (target.key && row.at <= now && row.at > (activity.get(target.key) || 0)) activity.set(target.key, row.at);
    bucket.inferred ||= target.attributed === 'inferred';
    group.set(key, bucket);
  }
  const byAccount = new Map(accounts.map(account => {
    const info = assigned.get(account.key);
    return [account.key, { ...metrics(info?.rows || [], now), lastAt: activity.get(account.key), attributed: info ? info.inferred ? 'inferred' : 'exact' : undefined }];
  }));
  const total = metrics(rows, now);
  const unattributed = [...unassigned.values()].map(group => ({ vendor: group.vendor, scope: group.scope, ...metrics(group.rows, now) }))
    .filter(group => group.tpm5 || group.cacheRead || group.cacheWrite);
  const activeSessions = new Set(rows.filter(r => r.session && now - r.at >= 0 && now - r.at < 300000).map(r => r.session)).size;
  return { byAccount, total: { totalTpm5: total.tpm5, totalTpm1: total.tpm1, series60: total.series60, activeSessions,
    cacheRead: total.cacheRead, cacheWrite: total.cacheWrite, unattributed } };
}

