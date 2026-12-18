import { join } from 'node:path';
import { createGateway, gatewayBase } from './sources/gateway.mjs';
import { jsonFile, magpiePrefs, usageTail, watchSettings } from './sources/files.mjs';
import { createClaudeLocal } from './sources/claude-local.mjs';
import { createCodexLocal } from './sources/codex-local.mjs';
import { createZcodeLocal } from './sources/zcode-local.mjs';
import { createAgyLocal } from './sources/agy-local.mjs';
import { directSource, directVendors } from './core/direct.mjs';
import { quotaList, record, validateQuotaData } from './sources/quota-data.mjs';
import { bindKeyCards, buildSnapshot, mergeAccounts, selectDirectAccount } from './core/merge.mjs';
import { buildAlerts, freshness, windowFreshness } from './core/alerts.mjs';
import { buildLanes } from './core/lanes.mjs';
import { computePace } from './core/pace.mjs';
import { mergeUsage, retention } from './core/speed.mjs';
import { norm, pinReference, safeText, samePlan } from './core/dedupe.mjs';
import { hideEmails } from './core/presentation.mjs';
import { combineWindows, newestResets, resetReading } from './core/dedupe.mjs';
import { attachEstimates } from './core/estimate.mjs';
import { dumpReadings, loadReadings } from './core/readings.mjs';
import { relatedWindow, windowKey } from './core/window-identity.mjs';
import { iso, time } from './core/periods.mjs';
import { renewal as validRenewal, withManual } from './core/subscription.mjs';
import { cadence, createRefresh, createScheduler, skipped } from './scheduler.mjs';
import { createStore, validateConfig } from './store.mjs';

const json = JSON.stringify;
const MINUTE = 60000;
const cardKey = row => json([row.provider, row.ownerPin || row.id || row.pin || norm(row.user), row.ownerPin || row.id || row.pin ? '' : norm(row.plan)]);
const pointKey = p => time(p.at);
const sourceNames = { quotas: 'gatewayQuotas', report: 'report', quotaFile: 'fileQuotas',
  history: 'gatewayHistory', quotaHistoryFile: 'fileHistory', accounts: 'accounts' };

function retainSource(previous, current, isHistory, now) {
  const cards = new Map(previous.map(card => [cardKey(card), card]));
  for (const next of current) {
    const key = cardKey(next);
    const old = cards.get(key);
    if (!old || isHistory && !samePlan(old.plan, next.plan)) { cards.set(key, next); continue; }
    if (isHistory) {
      const lines = new Map(old.lines.map(line => [line.name, line]));
      for (const line of next.lines) {
        const points = new Map(lines.get(line.name)?.points.map(p => [pointKey(p), p]));
        for (const p of line.points) points.set(pointKey(p), p);
        lines.set(line.name, { ...line, points: [...points.values()].sort((a, b) => pointKey(a) - pointKey(b)).slice(-640) });
      }
      cards.set(key, { ...old, ...next, lines: [...lines.values()] });
    } else {
      const keep = samePlan(old.plan, next.plan);
      const windows = new Map(old.windows.map(w => [windowKey(w, old), { ...w, holds: keep ? w.holds : undefined,
        scope: w.scope || { model: w.model || old.model, pool: w.pool || old.pool },
        readAt: w.readAt || w.asOf || old.readAt || old.asOf }]));
      for (const w of next.windows) {
        const wk = windowKey(w, next);
        const related = windows.has(wk) ? undefined : relatedWindow(new Map([...windows].map(([key, raw]) => [key, { raw, card: old }])), w, next);
        const prior = windows.get(wk) || related?.[1].raw;
        // 新读数没带整窗估算时沿用上一次的。
        const merged = { ...prior, ...w, holds: w.holds || prior?.holds, scope: w.scope || prior?.scope || { model: w.model || next.model, pool: w.pool || next.pool } };
        const identity = windowKey(merged, next);
        if (related) windows.delete(related[0]);
        const readAt = w.readAt || w.asOf || next.readAt || next.asOf;
        const at = time(readAt), previousAt = time(prior?.readAt);
        if (prior && (w.issue || next.issue || at > now + MINUTE && previousAt <= now + MINUTE ||
          Number.isFinite(previousAt) && (!Number.isFinite(at) || previousAt > at))) {
          windows.set(identity, { ...prior, holds: prior.holds || w.holds, issue: w.issue || next.issue || (at > now + MINUTE ? '来源读数时间超前' : prior.issue) });
        } else windows.set(identity, { ...merged, readAt });
      }
      // 备注名在 Magpie 里清空后，正常的新卡不再带它；读取失败的卡才沿用旧值。
      // 到期日过了或登录失效时 Magpie 不再返回它，留着上次的用来推算；换了套餐就作废。
      const term = next.until || !keep ? next : old;
      cards.set(key, { ...old, ...next, alias: next.alias ?? (next.issue ? old.alias : undefined), until: term.until, renew: term.renew, windows: [...windows.values()],
        resets: newestResets(resetReading(old), resetReading(next, { absentIsNone: true })), balance: next.balance ?? old.balance });
    }
  }
  // 同一账号换了套餐后，Magpie 只返回新套餐的卡；旧套餐那张不会再更新，连同它的重置卡一起删掉。
  const seen = new Map(current.map(card => [cardKey(card), card]));
  for (const [key, card] of cards) {
    if (seen.has(key) || card.id || card.pin || card.ownerPin || !norm(card.user)) continue;
    if (current.some(next => next.provider === card.provider && !next.id && !next.pin && norm(next.user) === norm(card.user) && !samePlan(next.plan, card.plan))) cards.delete(key);
  }
  return [...cards.values()].slice(-500);
}

function cachedAccounts(cache, now, { aliases, privacy, renewals }) {
  return quotaList(cache?.accounts).map(a => {
    const speed = { tpm1: 0, tpm5: 0, series60: Array(60).fill(0), models: [] };
    const windows = quotaList(a.windows).map(w => ({ ...w, freshness: windowFreshness(w, now), pace: computePace(w, now, speed) }));
    // 缓存的 label 可能是 Magpie 备注名，隐私打码时退回默认名。
    return { ...a, label: aliases[a.key] || privacy && a.defaultLabel || a.label,
      identity: a.identityMasked || safeText(a.identity), identityMasked: a.identityMasked || safeText(a.identity),
      term: withManual(a.term, renewals[a.key]), speed, windows, directRead: undefined, freshness: freshness({ ...a, windows }, now) };
  });
}
const emptySpeed = () => ({ totalTpm5: 0, totalTpm1: 0, series60: Array(60).fill(0), activeSessions: 0, unattributed: [] });
const semanticHealth = health => json({ ...health,
  sources: Object.fromEntries(Object.entries(health.sources || {}).map(([name, source]) => [name, { ...source, lastOkAt: undefined }])) });
// 估算值随每次用量小幅浮动，只按两位有效数字判断是否变化。
const rough = value => value && Number(value.toPrecision(2));
const semanticWindow = w => ({ ...w, estimate: w.estimate && { ...w.estimate, tokens: rough(w.estimate.tokens), cost: rough(w.estimate.cost) }, waste: w.waste == null ? undefined : Math.round(w.waste),
  pace: { status: w.pace.status, prediction: w.pace.active && w.pace.burnPctPerHour > 0.1, fromSpeed: w.pace.fromSpeed,
    deltaPct: Math.round(w.pace.deltaPct), emptyAt: Math.floor(time(w.pace.emptyAt) / MINUTE), atResetPct: Math.round(w.pace.atResetPct) } });

export function createEngine({ directory, stateDir, fixture, readOnly, bootId, build, now = Date.now,
  clock = now === Date.now ? () => performance.now() : now, emit = () => {}, gateway = createGateway(), claude, direct }) {
  // 只传 claude 替身时（旧测试）只启用 Claude；都不传时启用全部四个本机读取器。
  const readers = direct || (claude ? { claude } : { claude: createClaudeLocal(), codex: createCodexLocal(), zcode: createZcodeLocal(), agy: createAgyLocal() });
  const vendors = Object.keys(readers).filter(v => directVendors[v] && readers[v]);
  const store = createStore(stateDir);
  const cached = fixture ? undefined : store.read('last-good-snapshot', undefined);
  const checkpoint = fixture ? undefined : store.read('sources-checkpoint', undefined);
  const supplied = fixture?.version === 1 ? fixture : fixture?.snapshot;
  const implied = supplied ? {
    ...supplied.prefs?.plugin,
    collapsed: supplied.prefs?.plugin?.collapsed ?? Object.fromEntries(supplied.lanes.map(l => [l.id, l.collapsed])),
    favoriteLanes: supplied.prefs?.plugin?.favoriteLanes ?? supplied.lanes.filter(l => l.kind === 'favorite').map(l => ({
      id: l.id.replace(/^fav:/, ''), period: l.period, title: l.title, members: [...l.rows.map(r => r.account), ...(l.missing || [])]
    }))
  } : {};
  let config = validateConfig({ ...implied, ...fixture?.config, ...store.read('config', {}) });
  const data = fixture ? { ...fixture } : { ...checkpoint?.data };
  if (!data.direct || data.direct.windows) data.direct = data.direct?.windows ? { claude: data.direct } : {};
  const missing = new Map(Object.entries(checkpoint?.missing || {}).filter(([, at]) => now() - at >= 0 && now() - at < 86400000));
  const activity = new Map();
  const sourceStatus = {};
  const diskChanges = new Set();
  let settings = fixture?.settings || {};
  let prefs = { ...magpiePrefs(settings), ...supplied?.prefs };
  let rows = [];
  let mode = 'none';
  let closed = false, settingsReady = Boolean(fixture), directoryReady = Boolean(fixture), lastSaved = -Infinity;
  let debounce, pulse, stopWatching, storeError, previous, previousHealth, previousSpeed;
  const reportAge = now() - time(checkpoint?.reportAttempt);
  let reportAt = reportAge >= 0 && reportAge < 5 * MINUTE ? clock() - reportAge : -Infinity;
  let reportAttempt = checkpoint?.reportAttempt;
  let lastUsageAt = -Infinity, usageGap = false, changedDirectoryAt, manualReportStatus;
  const directEpoch = Object.fromEntries(vendors.map(v => [v, 0]));
  const directBusy = new Set();
  let lastClockSample = { wall: now(), ticks: clock() }, clockBlockedUntil = -Infinity;
  let resolved = [];
  const readings = loadReadings(fixture ? undefined : store.read('readings', undefined), now());
  let readingsChanged = false;
  const recorded = (key, id) => readings.get(key)?.get(id);
  const initial = attachEstimates(cachedAccounts(cached, now(), config), now(), recorded);
  if (initial.length) {
    const identityKeys = Object.fromEntries(initial.flatMap(a => (a.pins || []).map(pin => [pinReference(pin), a.key])));
    const subscripts = structuredClone(config.subscripts);
    for (const a of initial) {
      const bucket = subscripts[a.vendor] ??= {};
      if (a.subscript && !Object.values(bucket).includes(a.subscript)) bucket[a.key] ??= a.subscript;
    }
    config = validateConfig({ identityKeys: { ...identityKeys, ...config.identityKeys }, subscripts }, config);
  }
  let snapshot = { version: 1, ...buildLanes(initial, config), accounts: initial, alerts: buildAlerts(initial),
    speed: emptySpeed(), prefs, health: { loading: true, cached: Boolean(initial.length) }, generatedAt: iso(now()),
    build, bootId, serverNow: iso(now()) };
  // 每个厂商的本机登录邮箱与最近一次直读状态；样例可用 directStatus 预置 Claude 的状态。
  const directState = Object.fromEntries(vendors.map(v => [v, v === 'claude' && fixture?.directStatus ? { ...fixture.directStatus } : {}]));
  const quotaFile = jsonFile(join(directory, 'quotas.json'));
  const historyFile = jsonFile(join(directory, 'quota-history.json'));
  const settingsFile = jsonFile(join(directory, 'settings.json'), { required: true });
  const tail = usageTail(join(directory, 'usage.jsonl'));

  function persist(name, value) {
    return store.write(name, value).catch(() => { storeError = '无法保存插件数据'; });
  }
  function change() {
    if (closed || debounce) return;
    debounce = setTimeout(() => { debounce = undefined; publish(); }, 400);
  }
  function clockHealthy() {
    const next = { wall: now(), ticks: clock() };
    if (Math.abs((next.wall - lastClockSample.wall) - (next.ticks - lastClockSample.ticks)) > MINUTE) {
      clockBlockedUntil = next.ticks + 10 * MINUTE;
    }
    lastClockSample = next;
    return next.ticks >= clockBlockedUntil;
  }
  function allowed() { return clockHealthy() && settingsReady && settings.quotaReads !== 'asked'; }
  async function readSettings() {
    try {
      const next = await settingsFile();
      if (!record(next) || next.quotaReads != null && !['auto', 'asked'].includes(next.quotaReads)) throw Error('设置结构无效');
      settings = next;
      settingsReady = true;
      return next;
    } catch (error) { settingsReady = false; throw error; }
  }
  async function automaticAllowed() {
    try { await readSettings(); } catch { return false; }
    return allowed();
  }
  const directEnabled = v => !config.directOff.includes(v);
  function directContext() {
    return { directoryReady, vendors: Object.fromEntries(vendors.map(v => [v, { ...directState[v],
      enabled: directEnabled(v) && directState[v].enabled !== false }])) };
  }
  function currentAccounts() {
    return mergeAccounts(data, now(), directContext(), config);
  }
  function directCandidate(v, email) {
    return selectDirectAccount(currentAccounts(), { vendor: v, email, directoryReady });
  }
  // 登录变化或用户关闭该厂商：丢弃在途结果与旧直读卡。
  function dropDirect(v, email = directState[v].email) {
    directEpoch[v]++;
    delete data.direct[v];
    directState[v] = { email };
  }
  async function collect(name, read) {
    const slot = sourceNames[name];
    try {
      const { data: values, invalid } = validateQuotaData(await read(), name);
      if (closed) return skipped('服务已关闭');
      let next;
      if (name === 'accounts') {
        const wasReady = directoryReady;
        directoryReady = !invalid;
        if (directoryReady && !wasReady) queueMicrotask(() => { scheduler.invalidate(directTasks, { immediate: false }); trackLogins().catch(() => {}); });
        if (directoryReady) {
          changedDirectoryAt = iso(now());
          const previousDirectory = quotaList(data.accounts);
          for (const slot of ['gatewayQuotas', 'gatewayHistory']) {
            if (!Array.isArray(data[slot])) continue;
            const matches = (row, account) => row.provider === account.provider &&
              (row.id || row.pin ? row.id === account.id || row.pin && row.pin === account.pin :
                row.user && norm(row.user) === norm(account.user));
            const kept = data[slot].filter(row => !previousDirectory.some(a => matches(row, a)) || values.some(a => matches(row, a)));
            if (kept.length !== data[slot].length) { data[slot] = kept; diskChanges.add(slot); }
          }
          next = values;
          for (const quotaSlot of ['gatewayQuotas', 'report', 'fileQuotas']) {
            if (!Array.isArray(data[quotaSlot])) continue;
            const bound = bindKeyCards(data[quotaSlot], next);
            if (json(bound) !== json(data[quotaSlot])) { data[quotaSlot] = bound; diskChanges.add(quotaSlot); }
          }
        } else {
          const known = new Map(quotaList(data.accounts).map(a => [cardKey(a), a]));
          for (const value of values) known.set(cardKey(value), value);
          next = [...known.values()];
        }
      } else {
        const keySource = directoryReady && ['report', 'quotas', 'quotaFile'].includes(name);
        const directory = quotaList(data.accounts);
        const previous = quotaList(data[slot]);
        next = retainSource(keySource ? bindKeyCards(previous, directory) : previous,
          keySource ? bindKeyCards(values, directory) : values, name === 'history' || name === 'quotaHistoryFile', now());
      }
      if (json(next) !== json(data[slot])) { data[slot] = next; diskChanges.add(slot); }
      const errors = values.filter(v => v.issue);
      const result = invalid || errors.length ? { status: 'partial', lastError: [
        invalid ? '跳过 ' + invalid + ' 条结构错误记录' : '', ...errors.map(card =>
          safeText(card.provider.split('/').at(-1)) + ' · ' + (card.kind === 'plan' ? '套餐卡' : '账号摘要') + ' · ' +
          (card.issueCode === 'downstream-permission' ? '权限不足：远端未开放下游账号额度；' +
            (values.some(v => v.provider === card.provider + '/~keys' && !v.issue && v.windows.length) ? 'Key 自身预算读取正常' : 'Key 预算状态见独立额度卡') :
            '读取失败：影响此卡的额度读数'))].filter(Boolean).join(' · ') }
        : { status: 'success' };
      sourceStatus[name] = result.status;
      return result;
    } catch (error) {
      sourceStatus[name] = 'failed';
      if (name === 'accounts') directoryReady = false;
      throw error;
    }
  }
  const wantsReport = () => allowed() && directoryReady && quotaList(data.accounts).some(a => a.kind === 'key' && a.on === true);

  // 本机直读（§C5，第五轮起默认开启）：账号在 Magpie 关闭或其读数陈旧 > 10 分钟，且本机登录邮箱与
  // 已确认目录里唯一的原始席位精确匹配时才外发；请求前后用同一资格结果核对（N5）。
  const directTasks = vendors.map(directSource);
  const directName = v => directVendors[v].name;
  async function readDirect(v, options = {}) {
    const result = await performDirect(v, options);
    directState[v] = { ...directState[v], error: result.status === 'success' ? undefined : result.lastError,
      nextAllowed: result.nextAllowed, status: result.status };
    return result;
  }
  function needsDirect(account, at) {
    if (account.on === false) return true;
    const major = account.windows.filter(w => !w.scope?.model && !w.scope?.pool && w.kind !== 'balance' && w.kind !== 'unlimited');
    return !major.length || !major.every(w => at - time(w.readAt) < 10 * MINUTE &&
      at - time(w.readAt) >= -MINUTE && !(at > time(w.resetsAt)) && !w.error);
  }
  async function performDirect(v, { manual = false, force = false, target } = {}) {
    const reader = readers[v];
    if (readOnly || fixture || !reader) return skipped('本机直读未开启');
    if (!directEnabled(v)) return skipped('已在设置中关闭本机直读');
    if (!manual && !await automaticAllowed()) return skipped('设置尚未确认，或只允许手动读取');
    if (!directoryReady) return skipped('账号目录尚未确认');
    if (!hasSeat(v)) return skipped('Magpie 目录里没有对应的本机 ' + directName(v) + ' 账号');
    if (directBusy.has(v)) return skipped('本机直读进行中');
    directBusy.add(v);
    try {
      const email = await reader.email();
      if (norm(email) !== norm(directState[v].email)) dropDirect(v, email);
      const epoch = directEpoch[v];
      if (!email) return skipped('未找到本机 ' + directName(v) + ' 登录');
      const at = now();
      const account = directCandidate(v, email);
      if (!account) return skipped('没有与本机 ' + directName(v) + ' 登录唯一匹配的 Magpie 账号');
      if (target && target !== account.key) return skipped('本机登录与目标账号不一致');
      if (!force && !needsDirect(account, at)) return skipped('Magpie 读数仍新鲜');
      const { key, directSeat } = account;
      const stillAllowed = async () => {
        if (closed || epoch !== directEpoch[v] || !directEnabled(v) || !(manual || await automaticAllowed())) return false;
        if (norm(await reader.email()) !== norm(email)) return false;
        const again = directCandidate(v, email);
        return again?.key === key && again.directSeat === directSeat;
      };
      const result = await reader.usage(at, stillAllowed);
      if (!await stillAllowed()) {
        if (!closed && epoch === directEpoch[v]) dropDirect(v, await reader.email());
        return skipped('本机登录或账号已变化，请重新确认');
      }
      if (result.status !== 'success') {
        // 失败时也至少隔一个直读周期再试，避免调度器的短退避连续打厂商接口。
        const nextAllowed = result.nextAllowed ?? (result.status === 'skipped' ? undefined : at + 5 * MINUTE);
        return { status: result.status || 'failed', lastError: result.error || '本机直读失败', nextAllowed };
      }
      directState[v] = { ...directState[v], email, lastAt: result.lastAt };
      data.direct[v] = { provider: account.provider, id: account.id, user: account.user, plan: account.plan,
        readAt: result.lastAt, windows: result.windows, resets: result.resets };
      return { status: 'success' };
    } finally {
      directBusy.delete(v);
    }
  }
  function directVendorFor(key) {
    return vendors.find(v => directState[v].email && directCandidate(v, directState[v].email)?.key === key);
  }
  // 用户点击的刷新：不受 asked 限制，读取所有关闭或陈旧的可直读账号。
  async function manualDirect(target) {
    const list = target ? [directVendorFor(target)].filter(Boolean) : vendors;
    const results = await Promise.all(list.map(v => readDirect(v, { manual: true, force: Boolean(target), target })));
    return results;
  }
  // 读文件即可取得邮箱的厂商在这里跟踪登录切换和订阅日期；需要拉起凭据库读取的（costly）留到直读任务里。
  async function trackLogins() {
    if (readOnly || fixture) return;
    for (const v of vendors) {
      const reader = readers[v];
      if (reader.costly || !hasSeat(v)) continue;
      const { email, ...dates } = reader.term ? await reader.term() : { email: await reader.email() };
      if (closed) return;
      if (norm(email) !== norm(directState[v].email)) {
        dropDirect(v, email);
        scheduler.invalidate([directSource(v)], { immediate: false });
      }
      const term = directEnabled(v) && (dates.until || dates.created) ? dates : undefined;
      if (json(term) === json(directState[v].term)) continue;
      directState[v] = { ...directState[v], term };
      change();
    }
  }
  const scheduler = createScheduler({
    quotas: () => collect('quotas', gateway.quotas),
    quotaFile: () => collect('quotaFile', quotaFile),
    accounts: () => collect('accounts', gateway.accounts),
    history: () => collect('history', gateway.history),
    quotaHistoryFile: () => collect('quotaHistoryFile', historyFile),
    report: async () => {
      if (mode !== 'active' || !await automaticAllowed() || !wantsReport()) return skipped('当前暂停普通额度报告');
      manualReportStatus = undefined;
      reportAt = clock();
      reportAttempt = iso(now());
      diskChanges.add('reportAttempt');
      return collect('report', gateway.report);
    },
    usage: async () => {
      const backfill = clock() - lastUsageAt >= 5 * MINUTE;
      const limit = backfill ? 250 : 200;
      let more, offset = 0;
      do {
        const result = await gateway.usage(limit, offset);
        if (!Array.isArray(result?.rows)) throw Error('逐请求用量结构无效');
        rows = mergeUsage(rows, result.rows, now());
        offset += result.rows.length;
        more = result.rows.length === limit && now() - time(result.rows.at(-1)?.t) < retention;
      } while (backfill && !closed && mode !== 'none' && more && offset < 1000);
      if (backfill || more) usageGap = Boolean(more);
      lastUsageAt = clock();
    },
    usageFile: async () => {
      const incoming = await tail.read();
      rows = mergeUsage(rows, incoming, now());
      const { missing, currentInvalid, currentClipped } = tail.health();
      if (missing) return skipped('尚未取得 usage.jsonl');
      if (currentInvalid || currentClipped) return { status: 'partial', lastError: '用量 JSONL 有跳过的记录或积压' };
    },
    settings: async () => {
      const wasReady = settingsReady;
      const next = await readSettings();
      if (!wasReady) scheduler.invalidate(['report', ...directTasks], { immediate: false });
      const nextPrefs = magpiePrefs(next);
      const changed = json(nextPrefs) !== json(prefs);
      settings = next;
      prefs = nextPrefs;
      if (changed && !closed) emit('prefs', { ...prefs, plugin: pluginPrefs() });
      await trackLogins();
    },
    ...Object.fromEntries(vendors.map(v => [directSource(v), () => readDirect(v)]))
  }, { changed: change, now, clock, sources: { ...cadence, ...Object.fromEntries(directTasks.map(name => [name, cadence.direct])) },
    enabled: name => name !== 'report' || Boolean(gateway.report && clock() - reportAt >= 5 * MINUTE && wantsReport()) });

  const refresh = createRefresh(async ({ target, source, auto }) => {
    if (auto && (!await automaticAllowed() || !directoryReady || mode !== 'active')) throw Error('当前自动刷新已暂停');
    if (source === 'direct') {
      const [result] = await manualDirect(target);
      if (!result) throw Error('此账号没有可用的本机直读');
      if (result.status !== 'success') throw Error(result.lastError);
      return;
    }
    const sources = ['quotas', 'quotaFile', 'history', 'quotaHistoryFile'];
    // 顶栏全局刷新同时补读关闭或陈旧的本机直读账号（asked 下这是唯一的直读时机）。
    const directRead = !auto && !target ? manualDirect().catch(() => {}) : undefined;
    try { await gateway.refresh(target); }
    finally {
      await directRead;
      // A user gesture grants only this result read; it never changes the background gate.
      if (!auto && gateway.report && !closed) {
        try {
          const result = await collect('report', gateway.report);
          manualReportStatus = { ...result, ok: result.status === 'success' ? true : null,
            lastOkAt: result.status === 'success' ? iso(now()) : undefined };
        } catch {
          manualReportStatus = { status: 'failed', ok: false, lastError: '手动刷新后的普通额度报告读取失败，保留上次读数' };
        }
      }
      scheduler.invalidate(sources);
    }
  }, { now, clock, disabled: Boolean(fixture || readOnly), changed: change, accounts: () => refreshAccounts(),
    initial: store.read('refresh-cooldown', undefined), save: value => store.write('refresh-cooldown', value) });

  function refreshAccounts() {
    return snapshot.accounts.filter(a => resolved.some(entry => entry.key === a.key && entry.directoryEntry))
      .map(a => ({ ...a, missingSince: missing.get(a.key) }));
  }
  // 同一次服务启动中，配置响应和推送按保存顺序比较，不依赖系统时钟。
  let configRevision = 0;
  const clientConfig = () => ({ ...config, configRevision });
  function pluginPrefs() {
    const { display, showShort, privacy, view, favoriteLanes, collapsed, hidden, alwaysSubscript, directOff } = config;
    return { configRevision, display, showShort, privacy, view, favoriteLanes, collapsed, hidden, alwaysSubscript, directOff };
  }
  function hasSeat(v) {
    return directoryReady && currentAccounts().some(a => a.directVendor === v && a.directSeat);
  }
  function checkpointSources(at) {
    if (fixture || !diskChanges.size && !readingsChanged) return;
    if (!diskChanges.has('privacy') && clock() - lastSaved < 30000) return;
    lastSaved = clock();
    if (readingsChanged && clockHealthy()) {
      readingsChanged = false;
      void persist('readings', dumpReadings(readings, at));
    }
    if (!diskChanges.size) return;
    const sources = {};
    for (const slot of Object.values(sourceNames)) {
      if (data[slot] == null) continue;
      // 保留归并所需的账号字段。打码时不缓存备注，其他时候也遮住备注中的邮箱。
      sources[slot] = Array.isArray(data[slot]) ? data[slot].map(card => card?.alias
        ? { ...card, alias: config.privacy ? undefined : hideEmails(card.alias) } : card) : data[slot];
    }
    void persist('sources-checkpoint', { at: iso(at), directoryAt: changedDirectoryAt || checkpoint?.directoryAt,
      data: sources,
      status: sourceStatus, missing: Object.fromEntries(missing), reportAttempt });
    if (directoryReady && sourceStatus.quotas === 'success') {
      void persist('last-good-snapshot', { version: 1, accounts: snapshot.accounts.map(a => ({ ...a, label: hideEmails(a.label), identity: a.identityMasked,
        speed: undefined, directRead: undefined })) });
    }
    diskChanges.clear();
  }
  // 构建快照时也可能保存账号编号。等本次设置写完再合并，避免旧配置覆盖新值。
  let savingConfig = false, configError;
  let configWrites = Promise.resolve();
  function publish() {
    if (closed || savingConfig) return;
    try { buildAndPublish(); }
    catch {
      storeError ||= '合并额度时发现无效数据，保留上次快照';
      if (snapshot.health.storeError !== storeError) {
        snapshot = { ...snapshot, health: { ...snapshot.health, storeError } };
        emit('health', snapshot.health);
      }
    }
  }
  function buildAndPublish() {
    const at = now();
    rows = mergeUsage(rows, [], at);
    const health = { sources: fixture ? {} : scheduler.health(), quotaReads: settingsReady ? settings.quotaReads || 'auto' : 'unknown',
      directory: directoryReady ? 'confirmed' : quotaList(data.accounts).length ? 'cached' : 'unknown', clockSkew: !clockHealthy(),
      refresh: refresh.health(), gateway: gatewayBase(), fixture: Boolean(fixture), storeError: configError || storeError, usageGap,
      paths: fixture ? undefined : { quotas: safeText(join(directory, 'quotas.json')), history: safeText(join(directory, 'quota-history.json')),
        usage: safeText(join(directory, 'usage.jsonl')), offset: tail.offset(), tail: tail.health() } };
    if (manualReportStatus) health.sources.report = { ...health.sources.report, ...manualReportStatus };
    for (const v of vendors) {
      const name = directSource(v), state = directState[v], source = health.sources[name];
      if (!directEnabled(v)) health.sources[name] = { ...source, ok: null, status: 'skipped', lastError: '已在设置中关闭本机直读' };
      else if (state.status) health.sources[name] = { ...source, status: state.status,
        ok: state.status === 'success' ? true : state.status === 'failed' ? false : null,
        lastOkAt: state.lastAt, lastError: state.error, backoffUntil: iso(state.nextAllowed) || source?.backoffUntil };
    }
    health.gatewayDown = !fixture && ['quotas', 'accounts', 'history'].every(k => health.sources[k]?.ok === false);
    health.loading = !fixture && !data.fileQuotas && !data.gatewayQuotas && !data.accounts &&
      ['quotas', 'accounts'].some(k => health.sources[k]?.ok == null);
    const finalPrefs = { ...prefs, plugin: pluginPrefs() };
    let next;
    if (supplied) {
      const accounts = supplied.accounts.map(a => ({ ...a, hidden: config.hidden.includes(a.key), showSubscript: config.alwaysSubscript || a.showSubscript,
        term: withManual(a.term, config.renewals[a.key]), label: config.aliases[a.key] || a.defaultLabel || a.label }));
      next = { ...supplied, ...buildLanes(accounts, config), accounts, alerts: buildAlerts(accounts), prefs: finalPrefs,
        health: { ...supplied.health, ...health }, bootId, build, serverNow: iso(at), generatedAt: iso(at) };
    } else {
      const result = buildSnapshot(data, { now: at, bootId, build, config, prefs: finalPrefs, health, rows, activity, directStatus: directContext(),
        readings: fixture ? undefined : readings });
      next = result.snapshot;
      resolved = result.merged;
      if (result.recorded && !readOnly) readingsChanged = true;
      if (json(config.subscripts) !== json(result.subscripts) || json(config.identityKeys) !== json(result.identityKeys) ||
          Object.entries(result.migrated).some(([key, value]) => json(config[key]) !== json(value))) {
        config = { ...config, ...result.migrated, subscripts: result.subscripts, identityKeys: result.identityKeys };
        void persist('config', config);
      }
      if (!fixture && initial.length) {
        const fresh = new Map(next.accounts.map(a => [a.key, a]));
        const knownDirectory = directoryReady || checkpoint?.data?.accounts != null;
        for (const old of cachedAccounts(cached, at, config)) {
          const partial = fresh.get(old.key);
          if (knownDirectory && !resolved.some(a => a.directoryEntry && a.key === old.key)) continue;
          if (!partial) {
            // Legacy keys can differ when a file did not include its directory id.
            const compatible = (a, b) => a.vendor === b.vendor && a.kind === b.kind &&
              (!a.plan || !b.plan || a.plan === b.plan) && a.identityMasked === b.identityMasked;
            const candidates = [...fresh.values()].filter(a => compatible(a, old));
            if (candidates.length === 1 && initial.filter(a => compatible(a, candidates[0])).length === 1) {
              fresh.delete(candidates[0].key); fresh.set(old.key, candidates[0]);
              result.histories.set(old.key, result.histories.get(candidates[0].key));
            }
          }
          const latest = partial || fresh.get(old.key);
          const previous = old.windows.filter(w => !latest?.tags.some(t => t.type === 'aux' && norm(t.name) === norm(w.name)));
          const identity = w => json([w.period, norm(w.name), norm(w.unit), norm(w.scope?.model), norm(w.scope?.pool)]);
          const baseline = previous.map(w => {
            const peers = latest?.windows.filter(next => identity(w) === identity(next)) || [];
            return { ...w, ...(peers.length === 1 && { id: peers[0].id }), ...(!samePlan(old.plan, latest?.plan) && { estimate: undefined }) };
          });
          const windows = latest ? combineWindows(baseline, latest.windows) : baseline;
          const combined = latest ? { ...old, ...latest, key: old.key, on: knownDirectory ? latest.on : old.on,
            subscript: latest.key === old.key ? latest.subscript : old.subscript,
            plan: knownDirectory ? latest.plan : old.plan || latest.plan, label: config.aliases[old.key] ||
              (knownDirectory || latest.label !== latest.defaultLabel ? latest.label : old.label),
            defaultLabel: knownDirectory ? latest.defaultLabel : old.defaultLabel,
            term: withManual(directoryReady ? latest.term : { ...(samePlan(old.plan, latest.plan) && old.term), ...latest.term },
              config.renewals[old.key] || config.renewals[latest.key]),
            pins: [...new Set([...(old.pins || []), ...(latest.pins || [])])], windows } : old;
          fresh.set(old.key, { ...combined, freshness: freshness(combined, at) });
        }
        const accounts = attachEstimates([...fresh.values()], at, (key, id) => result.histories.get(key)?.get(id) || recorded(key, id));
        next = { ...next, ...buildLanes(accounts, config), accounts, alerts: buildAlerts(accounts), health: { ...next.health, cached: true } };
      }
      if (!fixture && directoryReady) {
        const missingNow = new Set();
        for (const a of next.accounts) {
          const knownQuotaKey = a.kind !== 'key' || resolved.some(entry => entry.key === a.key && entry.refreshTarget);
          const trackable = a.windows.filter(w => !['balance', 'unlimited'].includes(w.kind));
          if (a.on !== true || !knownQuotaKey || a.windows.length && !trackable.length ||
            trackable.length && trackable.every(w => Number.isFinite(time(w.readAt)) && at - time(w.readAt) >= -MINUTE)) continue;
          missingNow.add(a.key);
          if (!missing.has(a.key)) { missing.set(a.key, at); diskChanges.add('missing'); }
        }
        for (const key of missing.keys()) if (!missingNow.has(key)) { missing.delete(key); diskChanges.add('missing'); }
      }
    }
    const { accounts, lanes, alerts, prefs: display, mode: view } = next;
    const signature = json({ accounts: accounts.map(a => ({ ...a, speed: undefined, windows: a.windows.map(semanticWindow) })), lanes, alerts, display, view });
    const healthSignature = semanticHealth(next.health);
    const speed = { ...next.speed, accounts: accounts.map(a => ({ account: a.key, ...a.speed })) };
    const speedSignature = json(speed);
    snapshot = next;
    if (signature !== previous) { previous = signature; emit('snapshot', snapshot); }
    else if (healthSignature !== previousHealth) emit('health', next.health);
    if (mode !== 'none' && speedSignature !== previousSpeed) emit('speed', speed);
    previousHealth = healthSignature;
    previousSpeed = speedSignature;
    checkpointSources(at);
  }

  async function saveConfig(value) {
    const { identityKeys, directTarget, directSeat, directAccount, directClaude, directVendor, directEnabled: turnOn, renewal, ...patch } = record(value) ? value : {};
    // 行内开关按厂商修改，设置面板直接给 directOff 数组。
    if (directVendor !== undefined) {
      if (!directVendors[directVendor] || typeof turnOn !== 'boolean') throw Object.assign(Error('无效的直读开关'), { status: 400 });
      const off = new Set(patch.directOff ?? config.directOff);
      if (turnOn) off.delete(directVendor); else off.add(directVendor);
      patch.directOff = [...off];
    }
    // 单个账号的订阅日期，留空表示改回自动识别。
    if (renewal !== undefined) {
      const { account, date } = record(renewal) ? renewal : {};
      if (!snapshot.accounts.some(a => a.key === account) || date && !validRenewal(renewal)) throw Object.assign(Error('无效的订阅日期'), { status: 400 });
      patch.renewals = { ...config.renewals };
      delete patch.renewals[account];
      if (date) patch.renewals[account] = validRenewal(renewal);
    }
    const before = config;
    const next = validateConfig(patch, before, snapshot.accounts);
    savingConfig = true;
    try {
      await store.write('config', next);
    } catch {
      configError = '无法保存插件设置';
      change();
      throw Object.assign(new Error(configError), { status: 500 });
    } finally {
      savingConfig = false;
    }
    configError = undefined;
    config = next;
    configRevision++;
    if (before.privacy !== config.privacy) diskChanges.add('privacy');
    const turnedOn = [];
    for (const v of vendors) {
      const was = !before.directOff.includes(v), is = directEnabled(v);
      if (was && !is) dropDirect(v);
      if (!was && is) turnedOn.push(v);
    }
    publish();
    if (!closed && !readOnly && !fixture && turnedOn.length) scheduler.invalidate(turnedOn.map(directSource));
    return clientConfig();
  }

  function updateMode(next) {
    if (mode === next) return;
    mode = next;
    if (!fixture && pulse) scheduler.setMode(mode);
  }
  return {
    start() {
      if (fixture) {
        rows = mergeUsage([], data.usage?.rows || data.usage || [], now());
        publish();
        return;
      }
      // Render saved real inputs before the first round of probes returns.
      publish();
      stopWatching = watchSettings(directory, () => {
        settingsReady = false;
        scheduler.invalidate(['settings'], { recover: true });
      });
      scheduler.start();
      pulse = setInterval(() => {
        if (mode === 'active' && !readOnly) refresh.request({ auto: true, mode, quotaReads: settings.quotaReads, ready: allowed() && directoryReady });
        if (mode !== 'none' || rows.length || diskChanges.size || readingsChanged) change();
      }, 2000);
      scheduler.setMode(mode);
    },
    snapshot: () => ({ ...snapshot, serverNow: iso(now()) }),
    config: clientConfig,
    setConfig(value) {
      // 多个窗口可能同时提交，后一次修改以最近成功保存的配置为准。
      const saved = configWrites.then(() => saveConfig(value));
      configWrites = saved.catch(() => {});
      return saved;
    },
    refresh(value) {
      if (!record(value) || value.account !== undefined && (typeof value.account !== 'string' || !value.account) ||
        value.source !== undefined && value.source !== 'direct') return { started: false, reason: '无效的刷新目标' };
      const vendor = value.account && directoryReady ? directVendorFor(value.account) : undefined;
      if (value.source === 'direct') {
        if (!value.account || !vendor || !directEnabled(vendor)) return { started: false, reason: '本机直读未开启或目标已变化' };
        return refresh.request({ target: value.account, source: 'direct' });
      }
      const account = value.account && currentAccounts().find(a => a.key === value.account);
      // Magpie 已关闭的账号：行内刷新改走本机直读。
      if (account?.on === false && vendor && directEnabled(vendor)) return refresh.request({ target: value.account, source: 'direct' });
      if (value.account && (!directoryReady || !account?.refreshTarget || account.on !== true)) {
        return { started: false, reason: account?.on === false ? '此账号已在 Magpie 中关闭' : account?.refreshReason ||
          '无法定位唯一的 Magpie 额度卡；请使用顶栏全局刷新取得结果' };
      }
      return refresh.request({ target: account?.refreshTarget });
    },
    updateMode,
    async close() {
      closed = true;
      scheduler.close();
      stopWatching?.();
      clearTimeout(debounce);
      clearInterval(pulse);
      await configWrites;
      if (diskChanges.size || readingsChanged) { lastSaved = -Infinity; checkpointSources(now()); }
      await store.flush();
    }
  };
}
