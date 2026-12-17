import { connect } from './transport.js';
import { isUrgent } from './core/presentation.mjs';
import { periodTitle, time } from './core/periods.mjs';
import { accountLabel, bothPct, cardsFor, cardSummary, clock, compact, dualPct, escape as e, labelOf, loadLogos, mark, publicAccount, spark, windowName } from './format.js';
import { laneHTML } from './lane.js';
import { drawTrack, project, trackWindow } from './track.js';
import { morph } from './morph.js';
import { createConfig, isLate } from './state.js';
import { button, createPanels, data } from './panels.js';

const $ = selector => document.querySelector(selector);
const root = document.documentElement;
const query = new URLSearchParams(location.search);
const appearance = matchMedia('(prefers-color-scheme: dark)');
const popup = $('#popover');
const cardTip = $('#card-tip');
const dialog = $('#dialog');
const lanes = $('#lanes');
const settings = createConfig({ favoriteLanes: [], collapsed: {}, aliases: {}, subscripts: {}, hidden: [], view: 'auto', display: 'remaining', showShort: true });
let config = settings.value;
let snapshot, skew = 0, prefs = {}, disconnected = false, manualRetry, localNext, toastTimer;
let popupAnchor, popupHover, popupTimer, clusterTimer, refreshPending = false, renderSkipped = false, pinned;
let hoverLink, focusLink, unlinkTimer;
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
// 跟「剩余 / 已用」「5H 赛道」有关的显示全由根元素属性决定，切换时不重建任何节点。
function applyConfig() {
  const exposed = !config.privacy;
  config = settings.value;
  root.dataset.display = config.display === 'used' ? 'used' : 'remaining';
  root.dataset.short = config.showShort === false ? 'off' : 'on';
  for (const node of document.querySelectorAll('[data-action=display]')) node.setAttribute('aria-pressed', String(node.dataset.value === root.dataset.display));
  $('#short-toggle').setAttribute('aria-pressed', String(root.dataset.short === 'on'));
  $('#privacy').setAttribute('aria-pressed', String(config.privacy === true));
  // 另一个窗口开了打码时，已经打开的面板和浮层里还是明文，直接关掉。
  if (exposed && config.privacy) { dialog.close(); hidePopup(); }
}
function acceptConfig(value) {
  settings.receive(value);
  applyConfig();
}
function updateClock(value) {
  const at = time(value.serverNow);
  if (Number.isFinite(at)) skew = at - Date.now();
}
function acceptSnapshot(value) {
  if (isLate(snapshot, value)) return;
  snapshot = value;
  updateClock(value);
  acceptConfig(value.prefs?.plugin);
  const next = { ...value.prefs };
  if (query.has('theme') || !next.theme) delete next.theme;
  applyPrefs(next);
  render();
}
const connection = connect({
  handlers: {
    snapshot: acceptSnapshot, ping: updateClock,
    prefs: value => { applyPrefs(value); acceptConfig(value.plugin); render(); },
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
// 启动时别的窗口可能已经改过设置。完整配置还带有别名和编号，过期时需要重新读取。
async function loadConfig() {
  let values = await connection.get('config');
  while (!settings.receive(values)) values = await connection.get('config');
  applyConfig();
  render(true);
}
configWrites = loadConfig().catch(() => {});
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
  assign(node, manualRetry ? '<button class="text-button" data-action="reconnect">' + value + '</button>'
    : value ? '<span aria-hidden="true">!</span> ' + value : '');
}
function refreshButton() {
  const node = $('#refresh');
  const info = snapshot?.health.refresh;
  const next = Math.max(time(info?.nextAllowedAt) || 0, localNext || 0);
  const cooldown = Math.max(0, Math.ceil((next - now()) / 1000));
  const last = info?.lastAttempt ? ' · 上次 ' + clock(info.lastAttempt) : '';
  node.title = cooldown ? '30 秒冷却，' + cooldown + ' 秒后可再刷新' + last : '刷新全部额度（R）' + last;
  node.disabled = refreshPending || info?.running === true || cooldown > 0;
  assign(node, '<span aria-hidden="true">↻</span><span>' + (refreshPending || info?.running ? '刷新中' :
    cooldown ? cooldown + 's' : '刷新') + '</span>' + (!node.disabled && info?.lastOkAt ? '<small>' + clock(info.lastOkAt) + '</small>' : ''));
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
  if (markupCache.get(node) === markup) return;
  const active = document.activeElement;
  morph(node, markup);
  markupCache.set(node, markup);
  if (active !== document.activeElement && node.contains(active)) active.focus({ preventScroll: true });
}
function render(force = false) {
  renderConnection();
  refreshButton();
  if (!snapshot) return;
  lookup = new Map(snapshot.accounts.filter(a => !a.hidden && !config.hidden.includes(a.key)).map(a => [a.key, publicAccount(a, config)]));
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
  const shortToggle = $('#short-toggle');
  shortToggle.hidden = ![...lookup.values()].some(a => a.windows.some(w => w.period === '5h'));
  shortToggle.disabled = !snapshot.lanes.some(lane => !lane.collapsed && lane.rows.some(row => row.short && lookup.has(row.account)));
  shortToggle.title = shortToggle.disabled ? '当前视图没有单独的 5H 赛道' : '显示或隐藏 5 小时额度赛道';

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
  if (!force && !popup.hidden) { renderSkipped = true; return; }
  const active = document.activeElement, activeRow = lanes.contains(active) && active.closest('[data-row]')?.dataset.row;
  const state = { lookup, config, snapshot, now: at, open, offOpen, sort, chartWindows, onlyUrgent, hot };
  assign(lanes, snapshot.lanes.map(lane => laneHTML(lane, state)).join('') ||
    '<p class="empty">' + (health.loading ? '正在读取额度…' : onlyUrgent ? '当前视图没有告急账号' : shown.length ? '当前没有可显示的赛道' : '暂无可见账号') + '</p>');
  // 焦点所在的控件没了，就退回同一行的账号按钮。
  if (activeRow && !active.isConnected) findRow(activeRow)?.querySelector('.identity-button')?.focus({ preventScroll: true });
  if (popupAnchor) {
    if (popupAnchor.isConnected) popupAnchor.setAttribute('aria-expanded', 'true');
    else hidePopup();
  }
  redraw();
  // 首屏先按配置摆好，再放开过渡动画。
  if ('boot' in root.dataset) requestAnimationFrame(() => requestAnimationFrame(() => { delete root.dataset.boot; }));
}

function redraw() {
  if (!snapshot) return;
  if (!popup.hidden) return showLink();
  for (const track of document.querySelectorAll('[data-track]')) {
    const lane = laneIndex.get(track.closest('[data-lane]').dataset.lane);
    if (!lane) continue;
    drawTrack(track, lane, { now: now(), lookup, onlyUrgent, hot });
  }
  showLink();
  if (!cardTip.hidden) showCardTip(document.querySelector('[data-card-tip]:hover'));
}
// 赛道收放只改高度，宽度变了才需要重排标记。
let lanesWidth;
new ResizeObserver(() => {
  if (lanesWidth === lanes.clientWidth) return;
  lanesWidth = lanes.clientWidth;
  redraw();
}).observe(lanes);
setInterval(refreshButton, 1000);
setInterval(() => render(), 30000);

// 开关类改动先生效再排队保存；失败时撤掉这次改动，界面回到服务端的值。
function save(patch) {
  const change = settings.begin(patch);
  applyConfig();
  if ('privacy' in patch) render(true);
  const operation = configWrites.then(async () => {
    try {
      if (change.superseded()) return;
      settings.receive(await connection.put('config', patch));
      await connection.get('snapshot').then(acceptSnapshot, () => {});
    } finally {
      change.end();
      applyConfig();
      render(true);
    }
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
function jump(key, preferred) {
  hidePopup();
  if (!lookup.has(key)) return;
  const lane = laneIndex.get(preferred);
  if (!lane) return;
  offOpen.add(lane.id);
  pinned = { lane: lane.id, account: key };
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
  popup.replaceChildren();
  if (!renderSkipped) return;
  renderSkipped = false;
  queueMicrotask(() => render());
}
// 关闭后不把账号信息留在页面里。
dialog.addEventListener('close', () => { if (!dialog.open) dialog.replaceChildren(); });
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
      ' aria-label="' + e([label(a), windowName(w), bothPct(w.remainingPct), cardSummary(cards, at)].filter(Boolean).join(' · ')) + '">' + mark(a, at, false, cards) + '<span><b>' + accountLabel(a) + '</b><small>' + e(windowName(w)) +
      '</small></span><strong class="state-' + w.pace.status + '">' + dualPct(w.remainingPct) + '</strong></button>';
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
    case 'jump': return jump(account, target.dataset.laneTarget || lane?.id);
    case 'cluster': return cluster(target, false);
    case 'urgent': onlyUrgent = !onlyUrgent; render(true); return $('[data-action=urgent]')?.focus();
    case 'view': return void save({ view: target.dataset.value });
    case 'display': return target.dataset.value === root.dataset.display ? undefined : void save({ display: target.dataset.value });
    case 'short': return void save({ showShort: root.dataset.short === 'off' });
    case 'privacy': return void save({ privacy: !config.privacy });
    case 'settings': return panels.settings();
    case 'term': return panels.term(account);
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
      pinned = { lane: lane.id, account };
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
    }
  }
  if (!event.ctrlKey && !event.altKey && !event.metaKey && !dialog.open && !event.target.matches('input, textarea, select, [contenteditable]')) {
    if (event.key.toLowerCase() === 'r') void refresh();
  }
});
// 双向联动：指到（或键盘聚焦到）标记、明细行、重叠账号任一处，同一赛道卡里对应的几处一起高亮。
const clusterMembers = node => JSON.parse(node.closest('[data-track]').dataset.clusters)[Number(node.dataset.cluster)]?.map(m => m.account) || [];
const accountsAt = node => node.matches('.cluster') ? clusterMembers(node) : [node.dataset.account];
function linkOf(node) {
  const target = node.closest('[data-track-key], .member, .account-block');
  if (!target) return popup.contains(node) && popupAnchor?.matches('.cluster') ? linkOf(popupAnchor) : undefined;
  return { lane: target.dataset.laneTarget || target.closest('[data-lane]').dataset.lane, accounts: accountsAt(target),
    track: target.closest('[data-track]')?.dataset.trackKind, quiet: Boolean(node.closest('[data-card-tip]')) };
}
function hover(next) {
  clearTimeout(unlinkTimer);
  if (next) {
    if (JSON.stringify(next) === JSON.stringify(hoverLink)) return;
    hoverLink = next;
    showLink();
  } else if (hoverLink) {
    // 标记之间有空隙，稍等再熄灭，快速划过时不闪。
    unlinkTimer = setTimeout(() => { hoverLink = undefined; showLink(); }, 100);
  }
}
// 节点更新、赛道重画之后都会重新套用，因此状态只看变量，不看页面。
function showLink() {
  const link = hoverLink || (document.activeElement === document.body ? undefined : focusLink), linked = new Set();
  for (const card of lanes.querySelectorAll('[data-lane]')) {
    const lane = laneIndex.get(card.dataset.lane);
    if (!lane) continue;
    const accounts = link?.lane === lane.id ? link.accounts : [];
    for (const key of accounts) {
      const row = findRow(lane.id + '|' + key) || lane.rows.some(r => r.account === key) && card.querySelector('.off-toggle');
      if (row) linked.add(row);
    }
    const single = accounts.length === 1 ? accounts[0] : undefined;
    const shown = single ? link.quiet ? undefined : single : pinned?.lane === lane.id ? pinned.account : undefined;
    const row = shown && lane.rows.find(r => r.account === shown);
    for (const track of card.querySelectorAll('[data-track]')) {
      const markers = [...track.querySelectorAll('[data-track-key]')];
      if (accounts.length) for (const marker of markers) if (accountsAt(marker).some(key => accounts.includes(key))) linked.add(marker);
      const anchor = single && link.track === track.dataset.trackKind ? markers.find(m => m.dataset.account === single) : undefined;
      project(track, row && windowAt(shown, trackWindow(track, row)), now(), anchor);
    }
  }
  for (const node of lanes.querySelectorAll('.linked')) if (!linked.has(node)) node.classList.remove('linked');
  for (const node of linked) node.classList.add('linked');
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
  // 触屏没有悬停，联动会残留。
  if (event.pointerType !== 'touch') hover(linkOf(event.target));
  const marker = event.target.closest('[data-action=cluster]');
  if (!marker || marker.contains(event.relatedTarget)) return;
  clearTimeout(clusterTimer);
  clusterTimer = setTimeout(() => { if (marker.isConnected) cluster(marker, true); }, 250);
});
document.addEventListener('pointermove', event => {
  if (focusLink && !hoverLink && event.pointerType === 'mouse') hover(linkOf(event.target));
});
document.addEventListener('pointerout', event => {
  if (event.target.closest('[data-card-tip]')) showCardTip(null);
  if (!event.relatedTarget) hover();
  const marker = event.target.closest('[data-action=cluster]');
  if (!marker || marker.contains(event.relatedTarget)) return;
  clearTimeout(clusterTimer);
  if (marker === popupAnchor && popupHover) popupTimer = setTimeout(hidePopup, 220);
});
document.addEventListener('focusin', event => {
  focusLink = event.target.matches(':focus-visible') ? linkOf(event.target) : undefined;
  if (focusLink) hoverLink = undefined;
  showLink();
});
document.addEventListener('focusout', event => {
  if (event.relatedTarget || !focusLink) return;
  focusLink = undefined;
  showLink();
});
window.addEventListener('scroll', () => { showCardTip(null); if (!popup.hidden) hidePopup(); }, { passive: true });
popup.addEventListener('scroll', () => showCardTip(null), { passive: true });
