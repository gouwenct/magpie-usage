import { connect } from './transport.js';
import { isUrgent } from './core/presentation.mjs';
import { periodTitle, time } from './core/periods.mjs';
import { accountLabel, cardsFor, cardSummary, clock, compact, escape as e, labelOf, loadLogos, mark, pct, spark, windowName } from './format.js';
import { drawTrack, laneHTML, project, rowSpeed } from './lane.js';
import { button, createPanels, data } from './panels.js';

const $ = selector => document.querySelector(selector);
const root = document.documentElement;
const query = new URLSearchParams(location.search);
const appearance = matchMedia('(prefers-color-scheme: dark)');
const popup = $('#popover');
const cardTip = $('#card-tip');
const dialog = $('#dialog');
const lanes = $('#lanes');
let config = { favoriteLanes: [], collapsed: {}, aliases: {}, subscripts: {}, hidden: [], view: 'auto', display: 'remaining' };
let snapshot, skew = 0, prefs = {}, disconnected = false, manualRetry, localNext, toastTimer;
let popupAnchor, popupHover, popupTimer, clusterTimer, refreshPending = false, pinned;
let onlyUrgent = false, hot = new Set();
let configWrites = Promise.resolve();
const open = new Set(), offOpen = new Set(), sort = new Map(), chartWindows = new Map();
let lookup = new Map(), laneIndex = new Map(), cardSignature;
const now = () => Date.now() + skew;
const windowAt = (key, id) => lookup.get(key)?.windows.find(w => w.id === id);
const label = labelOf;
const panels = createPanels(dialog, () => ({ config, snapshot, label }), save, toast, hidePopup);

function tokens(values) {
  for (const key of ['bg', 'fg', 'muted', 'card', 'line', 'accent', 'accent-soft', 'font']) {
    const value = values?.[key];
    const allowed = key === 'font' ? typeof value === 'string' && /^[\w '\-,"\u0080-\uFFFF]+$/.test(value)
      : typeof value === 'string' && CSS.supports('color', value) && !/var\(/i.test(value);
    if (allowed) root.style.setProperty('--magpie-' + key, value);
    else root.style.removeProperty('--magpie-' + key);
  }
}
try {
  const raw = query.get('tokens');
  if (raw) tokens(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw), char => char.charCodeAt(0)))));
} catch { /* 使用内置主题色 */ }
function applyPrefs(value) {
  const previous = prefs.theme;
  prefs = { ...prefs, ...value };
  const selected = prefs.theme === 'system' || !prefs.theme ? appearance.matches ? 'dark' : 'light' : prefs.theme;
  root.dataset.theme = selected === 'dark' ? 'dark' : 'light';
  root.dataset.motion = prefs.reduceMotion ? 'reduce' : 'auto';
  root.lang = prefs.lang || 'zh-CN';
  root.style.fontSize = (14 * (prefs.textSize || 100) / 100) + 'px';
  if (previous && previous !== prefs.theme && value.theme) tokens();
}
applyPrefs({ theme: query.get('theme') || 'system', lang: query.get('lang') || 'zh-CN' });
appearance.addEventListener('change', () => applyPrefs({}));
function updateClock(value) {
  const at = time(value.serverNow);
  if (Number.isFinite(at)) skew = at - Date.now();
}
function acceptSnapshot(value) {
  snapshot = value;
  updateClock(value);
  config = { ...config, ...value.prefs?.plugin };
  const next = { ...value.prefs };
  if (query.has('theme') || !next.theme) delete next.theme;
  applyPrefs(next);
  render();
}
const connection = connect({
  handlers: {
    snapshot: acceptSnapshot, ping: updateClock,
    prefs: value => { applyPrefs(value); render(); },
    theme: value => {
      if (!value) return;
      applyPrefs({ theme: value.dark ? 'dark' : 'light', lang: value.lang || prefs.lang });
      tokens(value.tokens);
    },
    health: value => { if (snapshot) { snapshot.health = value; renderConnection(); refreshButton(); renderHealth(); } },
    speed: acceptSpeed
  },
  failed: value => { disconnected = value; renderConnection(); },
  restarted: callback => { manualRetry = callback; renderConnection(); }
});
void connection.get('snapshot').then(value => {
  connection.observe(value);
  if (!snapshot) acceptSnapshot(value);
}).catch(() => {});
void connection.get('config').then(value => { config = { ...config, ...value }; render(true); }).catch(() => {});
void loadLogos().catch(() => {}).finally(() => render(true));

function toast(message) {
  const node = $('#toast');
  clearTimeout(toastTimer);
  node.hidden = false;
  node.textContent = message;
  toastTimer = setTimeout(() => { node.hidden = true; }, 3800);
}
function renderConnection() {
  const node = $('#connection');
  const value = manualRetry ? '服务已重启，点此重新连接' : disconnected ? '本地服务连接中断，正在重试' :
    snapshot?.health.gatewayDown ? 'Magpie 网关未响应，显示已保存的读数' : '';
  node.hidden = !value;
  node.innerHTML = manualRetry ? '<button class="text-button" data-action="reconnect">' + value + '</button>'
    : value ? '<span aria-hidden="true">!</span> ' + value : '';
}
function refreshButton() {
  const node = $('#refresh');
  const info = snapshot?.health.refresh;
  const next = Math.max(time(info?.nextAllowedAt) || 0, localNext || 0);
  const cooldown = Math.max(0, Math.ceil((next - now()) / 1000));
  const last = info?.lastAttempt ? ' · 上次 ' + clock(info.lastAttempt) : '';
  node.title = cooldown ? '30 秒冷却，' + cooldown + ' 秒后可再刷新' + last : '刷新全部额度（R）' + last;
  node.disabled = refreshPending || info?.running === true || cooldown > 0;
  node.innerHTML = '<span aria-hidden="true">↻</span><span>' + (refreshPending || info?.running ? '刷新中' :
    cooldown ? cooldown + 's' : '刷新') + '</span>' + (!node.disabled && info?.lastOkAt ? '<small>' + clock(info.lastOkAt) + '</small>' : '');
}

function topSpeed() {
  const speed = snapshot.speed;
  assign($('#top-speed'), '<span class="speed-label">消耗</span><strong>' + (speed.totalTpm5 > 0 ? compact(speed.totalTpm5) + '<small>/分</small>' : '—') + '</strong>' +
    (speed.totalTpm5 > 0 ? spark(speed.series60) : ''));
}
function acceptSpeed(value) {
  if (!snapshot) return;
  const { accounts, ...total } = value;
  snapshot.speed = { ...snapshot.speed, ...total };
  const current = new Map(accounts.map(({ account, ...speed }) => [account, speed]));
  for (const a of snapshot.accounts) if (current.has(a.key)) a.speed = current.get(a.key);
  for (const node of document.querySelectorAll('[data-row-speed]')) {
    const speed = current.get(node.closest('[data-account]').dataset.account);
    if (speed) assign(node, rowSpeed(speed));
  }
  topSpeed();
}
function renderHealth() {
  const health = snapshot.health;
  const degraded = health.gatewayDown || Object.values(health.sources || {}).some(s => s.ok === false || s.status === 'partial');
  const reportError = health.sources?.report?.lastError || '';
  const status = health.fixture ? '演示数据' : health.loading ? '读取中' : health.gatewayDown ? '网关离线' :
    reportError.includes('远端未开放下游账号额度') ? '下游未开放 · ' + (reportError.includes('Key 自身预算读取正常') ? 'Key 预算正常' : '检查额度权限') :
      degraded ? '部分来源异常' : '数据正常';
  // 正常、或只是远端不开放下游账号额度时，只留一个圆点，说明放悬停。
  const benign = !health.loading && status === '下游未开放 · Key 预算正常';
  assign($('#health'), '<span class="health-dot' + (degraded && !benign ? ' degraded' : '') + '"></span>' +
    (status === '数据正常' || benign ? '' : '<span>' + status + '</span>'));
  const explanation = Object.values(health.sources || {}).filter(s => s.ok === false || s.status === 'partial').map(s => s.lastError).filter(Boolean).join(' · ');
  $('#health').title = explanation || '查看数据源与调度';
  $('#health').setAttribute('aria-label', status + (explanation ? ' · ' + explanation : ''));
}

const markupCache = new WeakMap();
function assign(node, markup) {
  if (markupCache.get(node) !== markup) {
    node.innerHTML = markup;
    markupCache.set(node, markup);
  }
}
function render(force = false) {
  renderConnection();
  refreshButton();
  if (!snapshot) return;
  lookup = new Map(snapshot.accounts.filter(a => !a.hidden && !config.hidden.includes(a.key)).map(a => [a.key, a]));
  laneIndex = new Map(snapshot.lanes.map(lane => [lane.id, lane]));

  const inView = new Set(snapshot.lanes.flatMap(lane => lane.rows.map(row => row.account)));
  const accounts = [...lookup.values()].filter(a => inView.has(a.key));
  hot = new Set(accounts.filter(a => a.windows.some(w => isUrgent(w, a))).map(a => a.key));
  const shown = accounts.filter(a => !onlyUrgent || hot.has(a.key));
  assign($('#totals'), shown.length + ' 账号 <span>·</span> ' + shown.reduce((n, a) => n + a.windows.length, 0) +
    ' 条额度' + (hot.size || onlyUrgent ? ' <button class="urgent-count" data-action="urgent" aria-pressed="' + onlyUrgent +
      '" title="筛选告急账号"><i></i>' + hot.size + ' 告急</button>' : ''));
  topSpeed();
  const health = snapshot.health;
  renderHealth();
  $('#privacy').setAttribute('aria-pressed', String(config.privacy === true));

  const views = [['auto', '自动'], ['single', '单赛道'], ['lanes', '按周期'], ...config.favoriteLanes.filter(f => f.enabled !== false).map(f => ['fav:' + f.id, f.title])];
  assign($('#filters'), '<div class="segments">' + views.map(([id, name]) =>
    '<button data-action="view"' + data('value', id) + ' aria-pressed="' + (config.view === id) + '">' + e(name) + '</button>').join('') +
    '<button data-action="new-favorite">＋ 新建分组</button></div>');
  const at = now();
  const inventory = JSON.stringify(accounts.map(a => [a.key, cardsFor(a, at)]));
  if (cardSignature !== inventory) {
    cardSignature = inventory;
    if (!popup.hidden) hidePopup();
    showCardTip(null);
    force = true;
  }
  if (!force && (!popup.hidden || lanes.contains(document.activeElement) && !document.activeElement.matches('.identity-button'))) return;
  const active = document.activeElement?.closest('.identity-button')?.closest('[data-row]')?.dataset.row;
  const state = { lookup, config, snapshot, now: at, open, offOpen, sort, chartWindows, onlyUrgent, hot };
  assign(lanes, snapshot.lanes.map(lane => laneHTML(lane, state)).join('') ||
    '<p class="empty">' + (health.loading ? '正在读取额度…' : onlyUrgent ? '当前视图没有告急账号' : shown.length ? '当前没有可显示的赛道' : '暂无可见账号') + '</p>');
  if (active) findRow(active)?.querySelector('.identity-button')?.focus({ preventScroll: true });
  redraw();
}

function redraw() {
  if (!snapshot || !popup.hidden) return;
  for (const track of document.querySelectorAll('[data-track]')) {
    const lane = laneIndex.get(track.closest('[data-lane]').dataset.lane);
    if (!lane) continue;
    drawTrack(track, lane, { now: now(), lookup, onlyUrgent, hot });
    if (pinned?.lane === lane.id) project(track, windowAt(pinned.account, pinned.window), now());
  }
  if (!cardTip.hidden) showCardTip(document.querySelector('[data-card-tip]:hover'));
}
new ResizeObserver(redraw).observe(lanes);
setInterval(refreshButton, 1000);
setInterval(() => render(), 30000);

function save(patch) {
  const operation = configWrites.then(async () => {
    config = { ...config, ...await connection.put('config', patch) };
    acceptSnapshot(await connection.get('snapshot'));
    render(true);
  });
  configWrites = operation.catch(() => {});
  return operation.catch(() => toast('保存失败，请重试'));
}
async function refresh(account, source) {
  if (refreshPending) return;
  if ($('#refresh').disabled) {
    if (account) toast($('#refresh').title);
    return;
  }
  refreshPending = true;
  refreshButton();
  try {
    const result = await connection.post('refresh', account ? { account, source } : {});
    localNext = time(result.nextAllowedAt);
    toast(result.started ? source === 'direct' ? '已请求读取本机额度' : '已请求 Magpie 刷新额度' : result.reason || '暂时无法刷新');
  } catch { toast('刷新请求失败'); }
  finally { refreshPending = false; refreshButton(); }
}
function findRow(key) { return [...lanes.querySelectorAll('[data-row]')].find(el => el.dataset.row === key); }
function jump(key, preferred, windowId) {
  hidePopup();
  if (!lookup.has(key)) return;
  const lane = laneIndex.get(preferred);
  if (!lane) return;
  offOpen.add(lane.id);
  if (windowId) pinned = { lane: lane.id, account: key, window: windowId };
  function locate() {
    render(true);
    const target = findRow(lane.id + '|' + key);
    if (!target) return;
    target.querySelector('.identity-button')?.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: prefs.reduceMotion || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
    target.classList.add('highlight');
    setTimeout(() => target.classList.remove('highlight'), 2000);
  }
  if (lane.collapsed) void save({ collapsed: { ...config.collapsed, [lane.id]: false } }).then(locate);
  else locate();
}
function hidePopup() {
  clearTimeout(popupTimer);
  popupAnchor?.setAttribute('aria-expanded', 'false');
  popupAnchor = undefined;
  popup.hidden = true;
}
function showPopup(anchor, caption, content, hovering = false, down = false) {
  hidePopup();
  const rect = anchor.getBoundingClientRect();
  popupAnchor = anchor;
  popupHover = hovering;
  anchor.setAttribute('aria-expanded', 'true');
  popup.setAttribute('aria-label', caption);
  popup.setAttribute('role', 'region');
  popup.innerHTML = '<header><strong>' + e(caption) + '</strong>' + button('close-popover', '关闭', '×', ' aria-label="关闭浮层"') + '</header>' + content;
  popup.hidden = false;
  const width = popup.offsetWidth, height = popup.offsetHeight;
  const below = rect.bottom + 7 + height <= innerHeight;
  const side = rect.right + width + 14 <= innerWidth ? rect.right + 7 : rect.left - width - 7;
  popup.style.left = Math.max(10, Math.min(innerWidth - width - 10, down && !below ? side : rect.left)) + 'px';
  popup.style.top = Math.max(8, below ? rect.bottom + 7 : down ? Math.min(rect.top, innerHeight - height - 8) : rect.top - height - 7) + 'px';
  if (!hovering) popup.querySelector('button')?.focus({ preventScroll: true });
}
function cluster(anchor, hovering) {
  if (popupAnchor === anchor) {
    clearTimeout(popupTimer);
    if (!hovering) popupHover = false;
    return;
  }
  const track = anchor.closest('[data-track]');
  const lane = track.closest('[data-lane]').dataset.lane;
  const members = JSON.parse(track.dataset.clusters)[Number(anchor.dataset.cluster)];
  showPopup(anchor, members.length + ' 个重叠账号', '<div class="cluster-list">' + members.map(member => {
    const a = lookup.get(member.account), w = windowAt(member.account, member.window);
    if (!a || !w) return '';
    const at = now(), cards = cardsFor(a, at);
    return '<button class="member" data-action="jump"' + data('account', member.account) + data('lane-target', lane) +
      data('projection', member.window) + ' aria-label="' + e([label(a), windowName(w), pct(w.remainingPct), cardSummary(cards, at)].filter(Boolean).join(' · ')) + '">' + mark(a, at, false, cards) + '<span><b>' + accountLabel(a) + '</b><small>' + e(windowName(w)) +
      '</small></span><strong class="state-' + w.pace.status + '">' + pct(w.remainingPct) + '</strong></button>';
  }).join('') + '</div>', hovering, true);
}
function stars(anchor, key) {
  const account = lookup.get(key);
  const rows = config.favoriteLanes.filter(f => f.enabled !== false).map(f => {
    const eligible = account.windows.some(w => w.period === f.period);
    const member = f.members.includes(key);
    return '<label class="check-row"><input type="checkbox" data-star-check' + data('favorite', f.id) + data('account', key) +
      (member ? ' checked' : eligible ? '' : ' disabled') + '><span>' + e(f.title) + (!eligible ? '<small>缺少' + e(periodTitle(f.period)) + '额度</small>' : '') + '</span></label>';
  }).join('');
  showPopup(anchor, '管理分组', '<div class="star-list">' + (rows || (!account.windows.length ? '<small>暂无额度窗口，可先创建空分组。</small>' : '')) + '</div>' + button('new-favorite', '新建分组', '＋ 新建分组', data('account', key)));
}
popup.addEventListener('pointerenter', () => clearTimeout(popupTimer));
popup.addEventListener('pointerleave', () => { if (popupHover) popupTimer = setTimeout(hidePopup, 200); });

document.addEventListener('change', event => {
  const target = event.target;
  const lane = target.closest('[data-lane]')?.dataset.lane;
  if (target.matches('[data-sort]') && lane) { sort.set(lane, target.value); render(true); }
  if (target.matches('[data-chart]')) { chartWindows.set(target.closest('[data-account]').dataset.account, target.value); render(true); }
  if (target.matches('[data-star-check]')) {
    const { favorite, account } = target.dataset;
    hidePopup();
    void save({ favoriteLanes: config.favoriteLanes.map(f => f.id !== favorite ? f : { ...f,
      members: target.checked ? [...new Set([...f.members, account])] : f.members.filter(key => key !== account) }) });
  }
});
document.addEventListener('click', event => {
  showCardTip(null);
  const target = event.target.closest('[data-action]');
  if (!target) {
    if (!popup.contains(event.target)) hidePopup();
    if (event.target === dialog) dialog.close();
    const row = event.target.closest('.account');
    if (row && !event.target.closest('button, select, input, a')) row.querySelector('.identity-button')?.click();
    return;
  }
  const action = target.dataset.action;
  const lane = laneIndex.get(target.closest('[data-lane]')?.dataset.lane);
  const row = target.closest('[data-row]');
  const account = target.dataset.account || row?.dataset.account;
  if (!popup.contains(target) && target !== popupAnchor && action !== 'cluster') hidePopup();
  if (action === 'reconnect') return manualRetry?.();
  if (action === 'close-popover') {
    const anchor = popupAnchor;
    hidePopup();
    anchor?.focus();
    return;
  }
  if (action === 'close-dialog') return dialog.close();
  if (action === 'refresh' || action === 'refresh-account' || action === 'refresh-direct') return void refresh(account, action === 'refresh-direct' ? 'direct' : undefined);
  if (!snapshot) return;

  const favorite = config.favoriteLanes.find(f => 'fav:' + f.id === lane?.id);
  switch (action) {
    case 'jump': return jump(account, target.dataset.laneTarget || lane?.id, target.dataset.projection);
    case 'cluster': return cluster(target, false);
    case 'urgent': onlyUrgent = !onlyUrgent; render(true); return $('[data-action=urgent]')?.focus();
    case 'view': return void save({ view: target.dataset.value });
    case 'privacy': return void save({ privacy: !config.privacy });
    case 'settings': return panels.settings();
    case 'health': return panels.health();
    case 'speed': return panels.speed();
    case 'direct-on':
    case 'direct-off': {
      const vendor = snapshot.accounts.find(a => a.key === account)?.directRead?.vendor;
      return vendor ? void save({ directVendor: vendor, directEnabled: action === 'direct-on' }) : undefined;
    }
    case 'new-favorite': return panels.favorite(undefined, account);
    case 'edit-favorite': return panels.favorite(favorite?.id);
    case 'star': return stars(target, account);
    case 'collapse': return void save({ collapsed: { ...config.collapsed, [lane.id]: !lane.collapsed } });
    case 'off-fold':
      if (offOpen.has(lane.id)) offOpen.delete(lane.id); else offOpen.add(lane.id);
      return render(true);
    case 'row': {
      const key = row.dataset.row;
      if (open.has(key)) open.delete(key); else open.add(key);
      pinned = { lane: lane.id, account, window: row.querySelector('[data-projection]')?.dataset.projection };
      render(true);
      findRow(key)?.querySelector('.identity-button')?.focus({ preventScroll: true });
      return;
    }
    case 'delete-favorite': return panels.remove(favorite);
    case 'confirm-delete':
      dialog.close();
      return void save({ favoriteLanes: config.favoriteLanes.filter(f => f.id !== target.dataset.favorite) });
    case 'remove-missing': return void save({ favoriteLanes: config.favoriteLanes.map(f => f === favorite ?
      { ...f, members: f.members.filter(key => key !== account) } : f) });
    case 'move-left':
    case 'move-right': {
      const next = [...config.favoriteLanes], index = next.indexOf(favorite);
      const displayed = next.filter(f => f.enabled !== false);
      const other = displayed[displayed.indexOf(favorite) + (action === 'move-left' ? -1 : 1)];
      if (!other) return;
      const move = next.indexOf(other);
      [next[index], next[move]] = [next[move], next[index]];
      return void save({ favoriteLanes: next });
    }
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    showCardTip(null);
    const anchor = popupAnchor;
    if (anchor) { hidePopup(); anchor.focus(); }
    pinned = undefined;
    redraw();
  }
  const track = event.target.closest('[data-track]');
  if (track && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    const markers = [...track.querySelectorAll('[data-track-key]')].sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left) ||
      Number(a.style.getPropertyValue('--layer')) - Number(b.style.getPropertyValue('--layer')));
    const index = markers.indexOf(event.target);
    if (index >= 0) {
      event.preventDefault();
      const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
      const next = event.key === 'Home' ? markers[0] : event.key === 'End' ? markers.at(-1) : markers[(index + step + markers.length) % markers.length];
      event.target.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
      projection(next, windowAt(next.dataset.account, next.dataset.projection));
    }
  }
  if (!event.ctrlKey && !event.altKey && !event.metaKey && !dialog.open && !event.target.matches('input, textarea, select, [contenteditable]')) {
    if (event.key.toLowerCase() === 'r') void refresh();
  }
});
function projection(marker, value) {
  const lane = marker.closest('[data-lane]');
  if (lane) project(lane.querySelector('[data-track]'), value, now(), marker);
}
function showCardTip(dot) {
  cardTip.hidden = !dot;
  if (!dot) return;
  cardTip.textContent = dot.dataset.cardTip;
  const r = dot.getBoundingClientRect();
  cardTip.style.left = Math.max(8, Math.min(r.left, innerWidth - cardTip.offsetWidth - 8)) + 'px';
  cardTip.style.top = (r.bottom + cardTip.offsetHeight + 8 < innerHeight ? r.bottom + 3 : Math.max(4, r.top - cardTip.offsetHeight - 3)) + 'px';
}
document.addEventListener('pointerover', event => {
  const dot = event.target.closest('[data-card-tip]');
  showCardTip(dot);
  if (dot) { projection(dot, null); return; }
  const marker = event.target.closest('[data-projection], [data-action=cluster]');
  if (!marker || marker.contains(event.relatedTarget) && !event.relatedTarget?.closest?.('[data-card-tip]')) return;
  if (marker.matches('[data-action=cluster]')) {
    clearTimeout(clusterTimer);
    clusterTimer = setTimeout(() => { if (marker.isConnected) cluster(marker, true); }, 250);
    return;
  }
  projection(marker, windowAt(marker.dataset.account || marker.closest('[data-account]')?.dataset.account, marker.dataset.projection));
});
document.addEventListener('pointerout', event => {
  if (event.target.closest('[data-card-tip]')) showCardTip(null);
  const marker = event.target.closest('[data-projection], [data-action=cluster]');
  if (!marker || marker.contains(event.relatedTarget)) return;
  clearTimeout(clusterTimer);
  if (marker === popupAnchor && popupHover) popupTimer = setTimeout(hidePopup, 220);
  projection(marker, pinned?.lane === marker.closest('[data-lane]')?.dataset.lane ? windowAt(pinned?.account, pinned?.window) : null);
});
window.addEventListener('scroll', () => { showCardTip(null); if (!popup.hidden) hidePopup(); }, { passive: true });
popup.addEventListener('scroll', () => showCardTip(null), { passive: true });
