import { allocateSubscripts, dedupeAccounts, digest, identityBase, keyFor, maskIdentities, newestResets, resetReading, newestWindow, norm, pinReference, safeLabel, safeText, samePlan } from './dedupe.mjs';
import { buildAlerts, directLive, freshness, windowFreshness } from './alerts.mjs';
import { classifyPeriod, clamp, iso, number, time } from './periods.mjs';
import { capLongWindowPace, computePace } from './pace.mjs';
import { activeCredits, hideEmails, planBadge } from './presentation.mjs';
import { buildLanes } from './lanes.mjs';
import { computeSpeed } from './speed.mjs';
import { vendorNames } from './vendors.mjs';
import { fileCards, quotaList, validateQuotaData } from '../sources/quota-data.mjs';
import { relatedWindow, windowKey } from './window-identity.mjs';
import { attachEstimates, holdsOf, toPoints } from './estimate.mjs';
import { joinPoints, recordReadings } from './readings.mjs';
import { laterTerm, termDate, termFacts } from './subscription.mjs';
import { directSource, directStatuses, directVendors, markDirectSeats, selectDirectAccount } from './direct.mjs';

export { selectDirectAccount };

const keyCard = card => card.provider.endsWith('/~keys') || card.kind === 'key' || card.kind === 'balance';
const planFromKey = (card, directory) => card.kind === 'plan' &&
  (card.keyPlan === true || (/^(zai|zcode)$/.test(card.provider.split('/').at(-1)) ||
    directory.some(a => a.provider === card.provider && a.kind === 'key')) &&
    !directory.some(a => a.provider === card.provider && a.kind !== 'key' &&
      (card.id && a.id === card.id || card.pin && (a.pin === card.pin || a.pins?.includes(card.pin)) ||
        card.user && norm(a.user) === norm(card.user))));
const isKeyCard = (card, directory) => keyCard(card) || planFromKey(card, directory);
const readTime = (raw, card) => iso(raw.readAt || raw.asOf || card.readAt || card.asOf);
const byTime = (a, b) => time(a.at) - time(b.at);
const knownTime = value => time(value) || 0;
const routeFields = ['span', 'spanSec', 'aside', 'text', 'model', 'pool', 'scope'];
const errorOf = row => row.issue || (row.error || row.readError ? '来源报告读数失败' : row.readDeferred ? '来源推迟了本次读取' : undefined);
const hasReading = w => w.unlimited === true || w.text === true || w.aside === true || ['amount', 'remainingAmount', 'balance',
  'remaining', 'remainingPct', 'used'].some(k => number(w[k]) != null) || w.kind === 'balance' && w.display;

function walletRate(points, now) {
  const day = 86400000;
  const samples = points.filter(p => now >= time(p.at) && now - time(p.at) <= 7 * day)
    .map(p => ({ at: time(p.at), amount: number(p.balance ?? p.amount ?? p.left) })).filter(p => p.amount != null)
    .sort((a, b) => a.at - b.at);
  const span = (samples.at(-1)?.at - samples[0]?.at) / day;
  if (span < 0.02 || !Number.isFinite(span)) return 0;
  return samples.slice(1).reduce((sum, p, i) => sum + Math.max(0, samples[i].amount - p.amount), 0) / span;
}

const sameCycle = (p, resetsAt) => resetsAt ? Math.abs(time(p.resetsAt) - time(resetsAt)) <= 300000 : !p.resetsAt;

function normalizeWindow(raw, card, points, source, now) {
  const name = safeText(raw.name || '额度');
  const resetsAt = iso(raw.resetsAt);
  const balance = number(raw.balance);
  const limit = number(raw.limit);
  const unit = safeText(raw.unit || '');
  const unlimited = raw.unlimited === true || card.unlimited === true;
  const kind = unlimited ? 'unlimited' : limit > 0 ? 'credit'
    : balance != null || raw.kind === 'balance' || card.kind === 'balance' ? 'balance' : 'quota';
  const { period, spanSec } = classifyPeriod({ ...raw, kind, name, resetsAt }, points);
  const used = number(raw.used);
  const explicitRemaining = number(raw.remainingPct ?? raw.remaining);
  const listedAmount = number(raw.amount);
  const alreadyRemaining = number(raw.remainingAmount ?? raw.balance);
  const amountUsed = number(raw.amountUsed) ?? (kind === 'credit' && alreadyRemaining == null
    ? listedAmount ?? (used === 0 ? 0 : undefined) : undefined);
  const amount = kind === 'credit' ? alreadyRemaining ?? (amountUsed == null ? undefined : Math.max(0, limit - amountUsed))
    : kind === 'balance' ? balance ?? number(raw.remainingAmount) ?? listedAmount : undefined;
  const left = kind === 'balance' || unlimited ? undefined : explicitRemaining ?? (used != null ? 100 - used
    : kind === 'credit' && amount != null ? amount * 100 / limit : undefined);
  const readAt = readTime(raw, card);
  const runsOut = number(raw.runsOut);
  const runsOutAt = iso(raw.runsOutAt);
  const burnPerDay = kind === 'balance' ? number(raw.burnPerDay) ?? walletRate(Array.isArray(raw.samples) ? raw.samples : points, now) : undefined;
  const waste = runsOut > 0 && runsOutAt && time(runsOutAt) > now
    ? Math.max(0, runsOut - (burnPerDay || 0) * (time(runsOutAt) - now) / 86400000) : undefined;
  const trail = kind === 'balance' || unlimited ? [] : points
    .filter(p => sameCycle(p, resetsAt))
    .map(p => ({ at: iso(p.at), left: number(p.left) })).filter(p => p.at && p.left != null && time(p.at) <= now + 60000).sort(byTime);
  if (readAt && time(readAt) <= now + 60000 && left != null && (!trail.length || time(readAt) > time(trail.at(-1).at))) {
    trail.push({ at: readAt, left: clamp(left) });
  }
  const model = safeText(raw.scope?.model || raw.model || card.model);
  const pool = safeText(raw.scope?.pool || raw.pool || card.pool);
  const holds = holdsOf(raw.holds);
  return { id: period + ':' + norm(name) + (unit ? ':' + norm(unit) : '') +
      (model || pool ? ':scope:' + digest(JSON.stringify([model, pool, unit])) : ''),
    name, period, spanSec, kind, remainingPct: left == null ? undefined : clamp(left),
    resetsAt, amount, amountUsed, limit, unit, balance, balanceDisplay: kind === 'balance' ? safeText(raw.display) : undefined,
    runsOutAt, runsOut, burnPerDay, waste, readAt, lastOkAt: readAt, error: errorOf(raw) || errorOf(card), source,
    local: !card.provider.includes('/'), holdTokens: holds?.tokens, trail,
    estimate: holds && { ...holds, basis: 'self' }, history: points,
    ...(raw.holds?.priced === false && { unpriced: true }),
    scope: model || pool ? { model, pool } : undefined };
}

function titleFor(row) {
  const labels = { openai: 'GPT', google: 'Gemini', anthropic: 'Claude' };
  const brand = labels[row.vendor] || vendorNames[row.vendor] || safeText(row.providerName || row.name || row.leaf);
  const plan = safeText(row.plan);
  if (plan && /^(pro|plus|max|team|free|ultra|business|enterprise)$/i.test(plan)) return brand + ' ' + plan[0].toUpperCase() + plan.slice(1);
  // prolite 这类内部名换成铭牌上的叫法。
  const badge = planBadge({ vendor: row.vendor, plan, providers: [row.provider] });
  if (plan && badge && badge !== plan) return brand + ' ' + badge;
  if (plan) return plan;
  if (row.provider === 'remote-magpie') return 'Remote Magpie';
  return row.kind === 'key' ? brand + ' Key' : brand;
}

// Magpie 里给账号起的备注名，只用于显示，不参与身份判断。
function aliasOf(row) {
  const name = typeof row.alias === 'string' ? [...safeLabel(row.alias.trim())] : [];
  return name.length ? name.slice(0, 200).join('') + (name.length > 200 ? '…' : '') : undefined;
}

function initialAccount(row, fromDirectory, pending = false) {
  const base = identityBase(row);
  const kind = keyCard(row) ? 'key'
    : row.kind === 'credits' ? 'credits' : row.kind === 'plan' || /\bplan\b/i.test(row.plan || '') ? 'plan' : 'subscription';
  return { ...row, ...base, on: fromDirectory && typeof row.on === 'boolean' ? row.on : undefined, kind,
    directoryEntry: fromDirectory, pending, alias: aliasOf(row),
    label: titleFor({ ...row, ...base, kind }), maskedLabel: row.maskedLabel, orphanPin: pending ? row.ownerPin : undefined,
    rawIdentity: (kind === 'key' ? row.label || row.user : row.user || row.identity || row.label) || '',
    origins: [row.provider.startsWith('remote-magpie') ? '远端 magpie' : base.origin],
    pins: [row.pin || (row.id ? row.provider + '/' + row.id : '')].filter(Boolean), providers: [row.provider],
    windows: [], tags: [], resets: undefined, observed: new Map(), targets: new Map() };
}


const pinOf = a => a.pins?.[0] || a.pin || (a.id ? a.provider + '/' + a.id : undefined);

export function keyDirectoryMatch(accounts, card) {
  const parent = card.provider.replace(/\/~keys$/, '');
  const peers = accounts.filter(a => a.provider === parent && a.kind === 'key' && !a.pending);

  if (card.ownerPin) return peers.find(a => pinOf(a) === card.ownerPin);
  const matches = card.id || card.pin ? peers.filter(a => card.id && a.id === card.id || card.pin && pinOf(a) === card.pin) :
    peers.filter(a => {
      const label = a.rawIdentity || a.label;
      return label && (norm(card.user) === norm(label) ||
        Boolean(a.maskedLabel && norm(card.user) === norm(label + ' · ' + a.maskedLabel)));
    });
  if (matches.length === 1) return matches[0];
}

export function bindKeyCards(cards, directory) {
  const owners = new Map();
  const uniqueClaims = new Map();
  for (const card of cards) {
    if (!isKeyCard(card, directory) || card.ownerPin) continue;
    const owner = keyDirectoryMatch(directory, card);
    if (!owner || !pinOf(owner)) continue;
    owners.set(card, owner);
    const claims = uniqueClaims.get(owner) || new Set();
    claims.add(card.provider + '|' + norm(card.user));
    uniqueClaims.set(owner, claims);
  }
  return cards.map(card => {
    const owner = owners.get(card);
    const next = planFromKey(card, directory) ? { ...card, keyPlan: true } : card;
    return owner && uniqueClaims.get(owner).size === 1 ? { ...next, ownerPin: pinOf(owner), ownerLabel: owner.label } : next;
  });
}

function pickAccount(accounts, card) {
  if (isKeyCard(card, accounts)) return keyDirectoryMatch(accounts.filter(a => a.directoryEntry), card);
  const peers = accounts.filter(a => a.provider === card.provider && a.kind !== 'key');
  if (card.id || card.pin) {
    const exact = peers.filter(a => card.id && a.id === card.id || card.pin && a.pins.includes(card.pin));
    if (exact.length === 1) return exact[0];
    return;
  }
  const user = norm(card.user);
  if (!user) return;
  const candidates = peers.filter(a => norm(a.user) === user && (!card.plan || !a.plan || norm(a.plan) === norm(card.plan)));
  if (candidates.length === 1) return candidates[0];
}

function historyFor(account, accounts, gateway, file) {
  const peers = accounts.filter(a => a.provider === account.provider && norm(a.user) === norm(account.user));
  const result = new Map();
  for (const [data, source] of [[file, 'file'], [gateway, 'gateway']]) {
    for (const row of quotaList(data)) {
      if (!samePlan(account.plan, row.plan) || row.provider !== account.provider || (row.id || row.pin
        ? !(row.id && row.id === account.id || row.pin && account.pins.includes(row.pin))
        : peers.length !== 1 || norm(row.user) !== norm(account.user))) continue;
      for (const line of quotaList(row.lines)) {
        if (typeof line?.name !== 'string') continue;
        const name = norm(line.name);
        const item = result.get(name) || { name: line.name, points: new Map() };
        for (const point of quotaList(line.points)) {
          if (point && Number.isFinite(time(point.at))) item.points.set(time(point.at), { ...point, source });
        }
        result.set(name, item);
      }
    }
  }
  return result;
}

function attach(account, card, source) {
  if (card.lastServedAt && knownTime(card.lastServedAt) > knownTime(account.lastServedAt)) account.lastServedAt = iso(card.lastServedAt);
  account.alias = aliasOf(card) || account.alias;
  const until = samePlan(account.plan, card.plan) && termDate(card.until);
  if (until) account.term = laterTerm(account.term, { until, ...(card.renew && { renew: card.renew }) });
  const windows = quotaList(card.windows).filter(w => w && typeof w === 'object');
  if (!windows.length && (card.balance != null || card.unlimited === true)) {
    const wallet = typeof card.balance === 'object' ? card.balance || {} : { amount: card.balance, display: card.balance };
    windows.push({ name: '余额', kind: 'balance', unit: wallet.unit || card.unit,
      balance: number(wallet.balance ?? wallet.remaining ?? wallet.amount), display: wallet.display, unlimited: card.unlimited });
  }
  const error = errorOf(card);
  if (error) account.readIssue = error;
  if (!account.pending && ['gateway', 'report'].includes(source) && typeof card.user === 'string' && card.user && !error &&
      (!card.ownerLabel || norm(card.ownerLabel) === norm(account.rawIdentity))) {
    const target = { provider: card.provider.trim(), user: card.user.trim() };
    account.targets.set(JSON.stringify(target), target);
  }
  for (const raw of windows) {
    let id = windowKey(raw, card);
    const next = { raw, card, source, local: !card.provider.includes('/'), readAt: readTime(raw, card) };
    // Some reports omit unit or routing metadata for a window already in the local bottom layer.
    const match = account.observed.has(id) ? undefined : relatedWindow(account.observed, raw, card);
    const old = account.observed.get(id) || match?.[1];
    if (match && match[0] !== id) account.observed.delete(match[0]);
    if (!old) { account.observed.set(id, next); continue; }
    const picked = hasReading(raw) ? newestWindow(old, next) : old;
    const other = picked === next ? old : next;
    const metadata = Object.fromEntries(routeFields.filter(k => other.raw[k] != null).map(k => [k, other.raw[k]]));
    if (picked.raw.text != null || picked.raw.aside != null) { delete metadata.text; delete metadata.aside; }
    const combined = { ...picked, raw: { ...metadata, ...picked.raw, unit: picked.raw.unit || other.raw.unit,
      holds: picked.raw.holds?.priced === false || holdsOf(picked.raw.holds) ? picked.raw.holds :
        samePlan(picked.card.plan, other.card.plan) ? other.raw.holds : undefined,
      scope: { model: picked.raw.scope?.model || picked.raw.model || picked.card.model ||
          other.raw.scope?.model || other.raw.model || other.card.model,
        pool: picked.raw.scope?.pool || picked.raw.pool || picked.card.pool ||
          other.raw.scope?.pool || other.raw.pool || other.card.pool },
      issue: errorOf(next.raw) || errorOf(next.card) || errorOf(picked.raw) } };
    account.observed.delete(id);
    id = windowKey(combined.raw, combined.card);
    account.observed.set(id, combined);
  }
  account.resets = newestResets(account.resets, resetReading(card, { absentIsNone: !source.startsWith('direct:') }));
}

export function mergeAccounts(data, now, directStatus = {}, config = {}) {
  const directory = quotaList(data.accounts).filter(row => typeof row?.provider === 'string');
  const accounts = directory.map(row => initialAccount(row, true));
  const file = Array.isArray(data.fileQuotas) ? data.fileQuotas : fileCards(data.fileQuotas);
  const report = quotaList(data.report).filter(card => typeof card?.provider === 'string' && isKeyCard(card, directory));
  // data.direct 旧形状是单张 Claude 卡，新形状按厂商分卡。
  const directCards = data.direct?.windows ? { claude: data.direct } : data.direct || {};
  const cards = [[file, 'file'], [quotaList(data.gatewayQuotas), 'gateway'], [report, 'report'],
    ...Object.keys(directVendors).map(v => [directCards[v]?.windows ? [directCards[v]] : [], directSource(v)])];
  for (const [values, source] of cards) {
    const keyClaims = new Map();
    for (const card of values) {
      if (typeof card?.provider !== 'string' || !isKeyCard(card, directory)) continue;
      const owner = pickAccount(accounts, card);
      if (!owner) continue;
      const claims = keyClaims.get(owner) || new Set();
      claims.add(card.provider + '|' + norm(card.user));
      keyClaims.set(owner, claims);
    }
    for (const card of values) {
      if (typeof card?.provider !== 'string' || errorOf(card) && !card.user && !card.id && !card.pin) continue;
      let account = pickAccount(accounts, card);
      if (keyClaims.get(account)?.size > 1) account = undefined;
      if (account && isKeyCard(card, directory)) {
        account.keyFromCard = keyFor(initialAccount({ ...card, kind: 'key', ownerPin: undefined }, false, true));
      }
      if (!account) {
        const pending = isKeyCard(card, directory);
        if (!pending && !card.id && !card.pin && accounts.some(a => a.provider === card.provider && norm(a.user) === norm(card.user)
          && (!card.plan || !a.plan || norm(a.plan) === norm(card.plan)))) continue;
        account = accounts.find(a => a.pending && a.provider === card.provider &&
          norm(a.user) === norm(card.user) && norm(a.id || a.pin || a.orphanPin) === norm(card.id || card.pin || card.ownerPin)) || initialAccount(card, false, pending);
        if (pending) account.kind = 'key';
        if (!accounts.includes(account)) accounts.push(account);
      }
      attach(account, card, source);
    }
  }
  const fileHistory = Array.isArray(data.fileHistory) ? data.fileHistory :
    data.fileHistory ? validateQuotaData(data.fileHistory, 'quotaHistoryFile').data : [];
  for (const account of accounts) {
    const history = historyFor(account, accounts, data.gatewayHistory, fileHistory);
    for (const { raw, card, source } of account.observed.values()) {
      const name = norm(raw.name || '额度');
      const uniqueName = [...account.observed.values()].filter(v => norm(v.raw.name || '额度') === name).length === 1;
      const points = uniqueName ? [...(history.get(name)?.points.values() || [])].sort(byTime) : [];
      history.delete(name);
      if (raw.text === true || raw.aside === true || card.text === true || card.aside === true) {
        account.tags.push({ type: 'aux', name: safeText(raw.name || '额度'), display: safeText(raw.display) });
      } else {
        // 目录和额度卡分开更新，套餐不一致时仍可显示读数，但不用于估算。
        const mismatch = !samePlan(account.plan, card.plan);
        const window = normalizeWindow(mismatch ? { ...raw, holds: undefined } : raw, card, mismatch ? [] : points, source, now);
        if (mismatch) window.planMismatch = true;
        account.windows.push(window);
      }
    }
    for (const { name, points } of history.values()) {
      const ordered = [...points.values()].sort(byTime);
      const last = ordered.at(-1);
      if (last) account.windows.push({ ...normalizeWindow({ name, remaining: last.left, resetsAt: last.resetsAt },
        { ...account, readAt: last.at }, ordered, last.source, now), sourceTask: last.source === 'gateway' ? 'history' : 'quotaHistoryFile' });
    }
    if (account.targets.size === 1 && account.directoryEntry) account.refreshTarget = [...account.targets.values()][0];
    if (account.pending) {
      account.pendingReason = '额度卡缺少唯一的目录身份，不能仅按候选数量认领';
    }
    delete account.observed;
    delete account.targets;
  }
  const merged = dedupeAccounts(accounts, config.identityKeys, config.subscripts);
  for (const account of merged) {
    const resets = account.resets;
    if (resets?.count) {
      const cards = activeCredits({ count: resets.count, each: quotaList(resets.each).map(r => r?.until), soonestUntil: resets.until }, now);
      const each = cards.filter(at => at != null).map(iso);
      if (cards.length) account.tags.push({ type: 'reset-credit', count: cards.length, each, soonestUntil: each[0] });
    }
    delete account.resets;
  }
  const targetSeats = new Map();
  for (const a of merged) {
    if (!a.refreshTarget) continue;
    const target = JSON.stringify([norm(a.refreshTarget.provider), norm(a.refreshTarget.user)]);
    const seats = targetSeats.get(target) || new Set();
    seats.add(a.key);
    targetSeats.set(target, seats);
  }
  for (const raw of directory) {
    if (!raw.user || raw.kind === 'key') continue;
    const display = merged.find(a => a.pins.includes(raw.pin || raw.provider + '/' + raw.id));
    if (!display) continue;
    const target = JSON.stringify([norm(raw.provider), norm(raw.user)]);
    const seats = targetSeats.get(target) || new Set();
    seats.add(display.key);
    targetSeats.set(target, seats);
  }
  for (const a of merged) {
    if (!a.refreshTarget) continue;
    const target = JSON.stringify([norm(a.refreshTarget.provider), norm(a.refreshTarget.user)]);
    if (targetSeats.get(target).size > 1) {
      delete a.refreshTarget;
      a.refreshReason = '多个席位共用此刷新目标，无法单独定位；请使用顶栏全局刷新';
    }
  }
  markDirectSeats(directory, merged);
  const statuses = directStatuses(directStatus);
  const directoryReady = directStatus.directoryReady ?? directory.length > 0;
  for (const vendor of Object.keys(directVendors)) {
    const status = statuses[vendor];
    if (!status) continue;
    const selectable = selectDirectAccount(merged, { vendor, email: status.email, directoryReady });
    if (!selectable) continue;
    const { lastAt, error, nextAllowed, targetKey, term } = status;
    if (term && status.enabled !== false) {
      selectable.term = laterTerm(selectable.term, { until: term.until, from: 'local' });
      selectable.created = term.created;
    }
    selectable.directRead = { available: true, vendor, name: directVendors[vendor].name,
      enabled: status.enabled !== false && (!targetKey || targetKey === selectable.key), lastAt, error, nextAllowed };
  }
  // 同一账号在本机与远程各占一行时，订阅是同一份。
  for (const a of merged) {
    if (a.kind === 'key' || a.ambiguous) continue;
    for (const b of merged) if (b !== a && b.base === a.base && !b.ambiguous) {
      a.term = laterTerm(a.term, b.term);
      a.created ||= b.created;
    }
  }
  return merged;
}

export function buildSnapshot(data, { now, bootId, build, config, prefs, health, rows, directStatus, activity, readings }) {
  const merged = mergeAccounts(data, now, directStatus, config);
  const migration = new Map();
  for (const a of merged) {
    if (!a.keyFromCard) continue;
    migration.set(a.keyFromCard, a.key);
    if (merged.filter(other => other.kind === 'key' && other.provider === a.provider).length === 1) {
      migration.set('magpie:key:' + digest(a.provider + '/~keys'), a.key);
    }
  }
  const move = key => migration.get(key) || key;
  const remap = object => {
    const result = { ...object };
    for (const [old, next] of migration) if (old !== next && Object.hasOwn(result, old)) {
      result[next] ??= result[old];
      delete result[old];
    }
    return result;
  };
  const effective = { ...config, aliases: remap(config.aliases), renewals: remap(config.renewals), hidden: [...new Set(config.hidden.map(move))],
    favoriteLanes: config.favoriteLanes.map(f => ({ ...f, members: [...new Set(f.members.map(move))] })),
    subscripts: Object.fromEntries(Object.entries(config.subscripts).map(([vendor, values]) => [vendor, remap(values)])) };
  const numbered = allocateSubscripts(merged, effective);
  const { byAccount, total } = computeSpeed(rows, numbered.accounts, now, activity);
  const identities = maskIdentities(numbered.accounts);
  const identityKeys = { ...config.identityKeys };
  const taskForSource = { file: 'quotaFile', gateway: 'quotas', report: 'report',
    ...Object.fromEntries(Object.keys(directVendors).map(v => [directSource(v), directSource(v)])) };
  // 先记下本次读数再取回历史，否则下一次推导时曲线还会再变一次。
  const recorded = Boolean(readings) && recordReadings(readings, numbered.accounts, now);
  const histories = new Map();
  const accounts = attachEstimates(numbered.accounts.map((a, index) => {
    const speed = byAccount.get(a.key);
    const history = new Map();
    histories.set(a.key, history);
    const windows = capLongWindowPace(a.windows.map(({ local, holdTokens, history: points, ...w }) => {
      const saved = w.planMismatch ? [] : readings?.get(a.key)?.get(w.id) || [];
      const current = toPoints([{ at: w.readAt, left: w.remainingPct, resetsAt: w.resetsAt }]);
      history.set(w.id, w.planMismatch ? [] : joinPoints(joinPoints(toPoints(points), saved), current));
      if (saved.length) w.trail = joinPoints(toPoints(w.trail), saved.filter(p => sameCycle(p, w.resetsAt) && p.at <= now + 60000))
        .map(p => ({ at: iso(p.at), left: p.left }));
      const task = health?.sources?.[w.sourceTask || taskForSource[w.source]];
      const entry = { ...w, error: w.error || (task?.ok === false ? task.lastError : undefined) };
      return { ...entry, freshness: windowFreshness(entry, now),
        pace: computePace({ ...w, holdTokens }, now, speed, config.thresholds), trail: w.trail.slice(-160) };
    }), now);
    const { key, vendor, kind, label, plan, pins, providers, origins, on, subscript, showSubscript, directRead, pending } = a;
    for (const pin of pins) identityKeys[pinReference(pin)] = key;
    return { key, vendor: safeText(vendor), kind, ...identities[index], label: config.privacy === true ? hideEmails(safeLabel(effective.aliases?.[key] || label)) : safeLabel(effective.aliases?.[key] || a.alias || label),
      defaultLabel: safeText(label), plan: safeText(plan), pins: pins.map(safeText), providers: providers.map(safeText), origins: origins.map(safeText),
      on: on ?? null, subscript, showSubscript, windows, tags: a.tags, speed, pending, directRead, hidden: effective.hidden.includes(key),
      term: termFacts(a, effective.aliases?.[key], effective.renewals[key]), directLive: directLive(windows), pendingReason: a.pendingReason, freshness: freshness({ on, windows, kind, readIssue: a.readIssue }, now) };
  }), now, (key, id) => histories.get(key)?.get(id));
  const { mode, lanes } = buildLanes(accounts, effective);
  return { snapshot: { version: 1, build, bootId, serverNow: iso(now), generatedAt: iso(now), mode, accounts, lanes,
    alerts: buildAlerts(accounts), speed: total, prefs, health: { ...health, auxiliary: accounts.flatMap(a => a.tags.filter(t => t.type === 'aux').map(t => t.name)) } },
    subscripts: numbered.subscripts, identityKeys, merged, histories, recorded, migrated: { aliases: effective.aliases, renewals: effective.renewals, hidden: effective.hidden, favoriteLanes: effective.favoriteLanes } };
}
