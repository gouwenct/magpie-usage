import { createHash } from 'node:crypto';
import { iso, number, time } from './periods.mjs';
import { laterTerm } from './subscription.mjs';
import { parseProvider } from './vendors.mjs';

export const norm = value => String(value ?? '').trim().toLowerCase();
export const digest = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
// 名称只遮令牌；邮箱要不要打码由隐私开关决定。
export const safeLabel = value => String(value ?? '').replace(/\b(?:sk-|xox[baprs]-|gh[pousr]_|Bearer\s+)[\w.-]{8,}/gi, '•••');
// 套餐变了，旧套餐的整窗估算就不能再用。
export const samePlan = (a, b) => !norm(a) || !norm(b) || norm(a) === norm(b);
export function safeText(value) {
  return safeLabel(String(value ?? '').replace(/[\w.+!#$%&'*=/^?{}|~-]+@[\w.-]+\.[a-z]{2,}/gi, email => {
    const [user, domain] = email.split('@');
    return user.includes('*') ? email : '{{EMAIL_' + digest(norm(email)).slice(0, 8) + '}}';
  }));
}

export function newestWindow(a, b) {
  const diff = (time(b.readAt) || 0) - (time(a.readAt) || 0);
  const locality = Number(b.local) - Number(a.local);
  if (Math.abs(diff) < 30000 && locality) return locality > 0 ? b : a;
  if (diff) return diff > 0 ? b : a;
  const rank = source => String(source).startsWith('direct:') ? 3 : { file: 0, gateway: 1, report: 2 }[source] ?? 0;
  return rank(b.source) >= rank(a.source) ? b : a;
}

export function combineWindows(first, second) {
  const index = new Map(first.map(w => [w.id, w]));
  for (const next of second) {
    const prev = index.get(next.id);
    if (!prev) {
      index.set(next.id, next);
      continue;
    }
    const picked = newestWindow(prev, next);
    const other = picked === next ? prev : next;
    // 自己的估算优先于从同套餐推来的（缓存里可能留有后者）。
    const source = [picked, other].find(w => !w.planMismatch && w.estimate?.basis === 'self');
    const unpriced = picked.unpriced || (!picked.estimate && other.unpriced);
    const estimate = source?.estimate || picked.estimate;
    index.set(next.id, { ...picked, ...(unpriced && { unpriced: true }),
      holdTokens: picked.planMismatch ? undefined : picked.holdTokens ?? other.holdTokens, estimate,
      history: picked.history?.length ? picked.history : other.history,
      trail: picked.trail?.length ? picked.trail : other.resetsAt === picked.resetsAt ? other.trail : picked.trail });
  }
  return [...index.values()];
}

function matchingResets(a, b) {
  const peersOf = w => b.windows.filter(other => other.period === w.period && Number.isFinite(time(other.resetsAt)));
  const comparable = a.windows.filter(w => Number.isFinite(time(w.resetsAt)) && peersOf(w).length);
  // 5 小时窗随两边读数时刻滚动，不能证明是两个席位；有更长的共同窗口时以它为准。
  const longer = comparable.filter(w => w.period !== '5h');
  for (const w of longer.length ? longer : comparable) {
    const peers = peersOf(w);
    const byName = peers.find(other => other.id === w.id);
    if (!(byName ? [byName] : peers).some(other => Math.abs(time(w.resetsAt) - time(other.resetsAt)) <= 300000)) return false;
  }
  return true;
}

// 重置卡是同一库存的快照。零张也是读数，同刻同张数时优先保留逐张日期。
// Magpie 在 Codex 账号一张卡都没有时不返回 resets：成功读到的这种卡没有它，就是用完了（absentIsNone）。
const codexCard = card => /(?:^|\/)(?:codex|chatgpt)$/.test(String(card?.provider || ''));
export function resetReading(card, { absentIsNone = false } = {}) {
  const resets = card?.resets;
  const count = number(resets?.count);
  if (Number.isSafeInteger(count) && count >= 0) return { ...resets, count, readAt: iso(resets.readAt || card.readAt || card.asOf) };
  const readAt = iso(card?.readAt || card?.asOf);
  if (absentIsNone && resets == null && codexCard(card) && readAt && !card.issue && !card.error && !card.readError &&
    Array.isArray(card.windows) && card.windows.length) return { count: 0, readAt };
}
export function newestResets(a, b) {
  if (!a || !b) return b || a;
  const diff = (time(b.readAt) || 0) - (time(a.readAt) || 0);
  const dates = r => (Array.isArray(r.each) && r.each.filter(entry => iso(entry?.until)).length) || Number(Boolean(iso(r.until)));
  const [newer, other] = diff > 0 || !diff && !(a.count === b.count && dates(a) > dates(b)) ? [b, a] : [a, b];
  // 较新的读数只有张数（如 Codex 直读）：张数没变、且已知日期到那时都没过期，说明还是同一批卡，保留逐张日期。
  const known = [...(Array.isArray(other.each) ? other.each.map(entry => time(entry?.until)) : []), time(other.until)].filter(Number.isFinite);
  return newer.count === other.count && !dates(newer) && known.length && known.every(at => at > (time(newer.readAt) || 0))
    ? { ...newer, each: other.each, until: other.until } : newer;
}

function combineAccounts(a, b) {
  return {
    ...a, id: a.id || b.id, alias: a.alias || b.alias, pins: [...new Set([...a.pins, ...b.pins])], providers: [...new Set([...a.providers, ...b.providers])],
    origins: [...new Set([...a.origins, ...b.origins])], on: a.on ?? b.on, directoryEntry: a.directoryEntry || b.directoryEntry,
    refreshTarget: a.refreshTarget && b.refreshTarget && JSON.stringify(a.refreshTarget) !== JSON.stringify(b.refreshTarget)
      ? undefined : a.refreshTarget || b.refreshTarget,
    term: laterTerm(a.term, b.term), directRead: a.directRead || b.directRead, resets: newestResets(a.resets, b.resets),
    tags: [...new Map([...a.tags, ...b.tags].map(t => [t.type + ':' + (t.name || ''), t])).values()],
    windows: combineWindows(a.windows, b.windows),
    lastServedAt: (time(b.lastServedAt) || 0) > (time(a.lastServedAt) || 0) ? b.lastServedAt : a.lastServedAt
  };
}

export const pinReference = pin => 'pin:' + digest(norm(pin));
export const keyFor = a => a.vendor + ':key:' + digest(a.provider + ':' + (norm(a.id) || norm(a.pins[0]) || norm(a.orphanPin) || norm(a.user || a.rawIdentity || a.label)));
export function dedupeAccounts(records, identityKeys = {}, subscripts = {}) {
  const identityKey = a => [a.leaf, norm(a.user), norm(a.plan)].join('|');
  const idsByIdentity = new Map();
  for (const a of records) {
    if (a.kind === 'key' || !a.user || !a.pins.length) continue;
    const ids = idsByIdentity.get(identityKey(a)) || new Set();
    ids.add(norm(a.id || a.pins[0]));
    idsByIdentity.set(identityKey(a), ids);
  }
  const result = [];
  const byPin = a => a.pins.map(pin => identityKeys[pinReference(pin)]).filter(Boolean);
  for (const a of [...records].sort((a, b) => Number(b.local) - Number(a.local) || a.provider.localeCompare(b.provider) ||
    Number(Boolean(byPin(b).length)) - Number(Boolean(byPin(a).length)) ||
    String(a.id || '').localeCompare(String(b.id || '')))) {
    const identity = norm(a.id || a.pins[0]);
    const user = norm(a.user);
    const plan = norm(a.plan);
    const ambiguous = idsByIdentity.get(identityKey(a))?.size > 1;
    const saved = byPin(a)[0];
    if (a.kind === 'key') {
      const key = saved || keyFor(a);
      const previous = result.findIndex(b => b.key === key && b.provider === a.provider);
      if (previous < 0) result.push({ ...a, key });
      else result[previous] = combineAccounts(result[previous], a);
      continue;
    }
    const base = a.vendor + ':acct:' + digest((user || identity || a.provider) + ':' + (plan || 'default'));
    const previous = result.findIndex(b => b.kind !== 'key' && b.base === base &&
      (a.provider === b.provider ? (ambiguous || b.ambiguous ? identity && identity === norm(b.id || b.pins[0]) : true)
        : user && !ambiguous && !b.ambiguous && matchingResets(a, b)));
    if (previous >= 0) {
      const old = result[previous];
      result[previous] = combineAccounts(old, a);
    } else {
      const taken = key => result.some(b => b.key === key);
      const historical = subscripts[a.vendor] || {};
      const legacySeat = base + '#' + digest(a.provider + ':' + identity);
      const suffix = '#' + digest(a.provider + ':' + identity);
      const key = [saved, historical[legacySeat] && legacySeat, base, base + suffix].find(k => k && !taken(k));
      result.push({ ...a, base, ambiguous, key });
    }
  }
  return result;
}

export function displayIdentity(value) {
  return safeLabel(String(value || '').trim().slice(0, 160));
}

export function maskIdentities(accounts) {
  const entries = accounts.map(a => {
    const full = displayIdentity(a.rawIdentity);
    const match = /^([^@\s*]+)@([^@\s]+\.[^@\s]+)$/.exec(full);
    return { full, local: match && [...match[1]], domain: match?.[2], size: 1, suffix: 0, vendor: a.vendor };
  });
  const masked = ({ full, local, domain, size, suffix }) => local
    ? local.slice(0, Math.min(size, Math.max(0, local.length - 1))).join('') + '***' + (suffix ? local.slice(-suffix).join('') : '') + '@' + domain : full;
  while (true) {
    const groups = new Map();
    for (const entry of entries) {
      if (!entry.local) continue;
      const key = entry.vendor + ':' + norm(masked(entry));
      const group = groups.get(key) || [];
      group.push(entry);
      groups.set(key, group);
    }
    let changed = false;
    for (const group of groups.values()) {
      if (new Set(group.map(e => norm(e.full))).size < 2) continue;
      if (group.some(e => e.size < e.local.length - 1 && !e.suffix)) {
        for (const e of group) if (e.size < e.local.length - 1 && !e.suffix) { e.size++; changed = true; }
      } else {
        for (const e of group) if (!e.suffix && e.local.length > 1) {
          e.size = e.local.length - 2;
          e.suffix = 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const distinctShort = new Map();
  return entries.map(e => {
    const short = e.local?.length === 1 && entries.some(peer => peer !== e && peer.vendor === e.vendor &&
      norm(peer.domain) === norm(e.domain) && peer.local?.length === 1 && norm(peer.full) !== norm(e.full));
    if (short && !distinctShort.has(e.full)) distinctShort.set(e.full, distinctShort.size + 1);
    const identityMasked = short ? '***·' + distinctShort.get(e.full) + '@' + e.domain : e.local ? masked(e) :
      e.full.replace(/[\w.+!#$%&'/^=|~-]+@[\w.-]+\.[a-z]{2,}/gi, value => value[0] + '***' + value.slice(value.lastIndexOf('@')));
    return { identity: e.full, identityMasked };
  });
}

export function allocateSubscripts(accounts, config) {
  const subscripts = structuredClone(config.subscripts || {});
  const visible = accounts.filter(a => !(config.hidden || []).includes(a.key));
  const counts = new Map();
  for (const a of visible) counts.set(a.vendor, (counts.get(a.vendor) || 0) + 1);
  return {
    subscripts,
    accounts: accounts.map(a => {
      const bucket = subscripts[a.vendor] ??= {};
      const subscript = bucket[a.key] ??= Math.max(0, ...Object.values(bucket)) + 1;
      return { ...a, subscript, showSubscript: Boolean(config.alwaysSubscript || counts.get(a.vendor) >= 2) };
    })
  };
}
export function identityBase(row) {
  return { ...parseProvider(row.provider), user: row.user || row.identity || '', plan: row.plan || '', id: row.id,
    local: !String(row.provider).includes('/') };
}



