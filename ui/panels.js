import { periodLength, periodTitle } from './core/periods.mjs';
import { cycles, withManual } from './core/subscription.mjs';
import { accountLabel, clock, compact, escape as e, identityOf, labelOf, logo, publicAccount, spark, subscriptionOf, subscriptionText, units, wall, windowName } from './format.js';

export const data = (name, value) => ' data-' + name + '="' + e(value) + '"';
export const button = (action, title, text, extra = '') => '<button type="button" class="control" data-action="' + action + '" title="' + e(title) + '"' + extra + '>' + text + '</button>';
const sourceNames = { quotas: '网关保留额度', report: '普通额度报告（含 Key 预算与下游摘要）', quotaFile: '本地额度', accounts: '账号列表', history: '网关历史', quotaHistoryFile: '本地历史',
  usage: '网关用量', usageFile: '本地用量增量', 'direct:claude': '本机直读 · Claude Code', 'direct:codex': '本机直读 · Codex',
  'direct:zcode': '本机直读 · ZCode', 'direct:agy': '本机直读 · Antigravity CLI', settings: 'Magpie 设置' };
const directVendors = [['claude', 'Claude Code'], ['codex', 'Codex'], ['zcode', 'ZCode'], ['agy', 'Antigravity CLI']];

export function createPanels(dialog, getState, save, toast, closePopup) {
  function modal(title, body, footer = '', classes = '') {
    closePopup();
    dialog.className = classes;
    dialog.innerHTML = '<header><h2 id="dialog-title">' + e(title) + '</h2>' +
      '<button class="control icon-button quiet" data-action="close-dialog" aria-label="关闭" title="关闭">×</button></header>' +
      '<div class="dialog-body">' + body + '</div>' + (footer ? '<footer>' + footer + '</footer>' : '');
    if (!dialog.open) dialog.showModal();
  }
  const cancel = button('close-dialog', '取消', '取消');
  function submit(text) { return cancel + '<button class="control accent" type="button" data-save>' + text + '</button>'; }
  function bindSave(form, apply) {
    const save = () => { if (form.reportValidity()) apply(); };
    dialog.querySelector('[data-save]').addEventListener('click', save);
    form.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target.matches('input:not([type=checkbox])') && !event.isComposing) {
        event.preventDefault();
        save();
      }
    });
    form.addEventListener('submit', event => event.preventDefault());
  }

  function favorite(id, account) {
    const { config, snapshot } = getState();
    const record = config.favoriteLanes.find(f => f.id === id);
    if (!record && config.favoriteLanes.length >= 50) return toast('最多可保存 50 个分组');
    const all = snapshot.accounts.filter(a => !a.hidden).map(a => publicAccount(a, config));
    const periods = [...new Set(['week', ...all.flatMap(a => a.windows.map(w => w.period))])].sort((a, b) => periodLength(a) - periodLength(b));
    if (record && !periods.includes(record.period)) periods.push(record.period);
    const selected = record?.period || 'week';
    modal(record ? '编辑分组' : '新建分组',
      '<form id="favorite-form"><label class="field">名称<input name="title" required maxlength="24" placeholder="例如 主力编程池" value="' +
      e(record?.title || '') + '"></label><label class="field">重置周期<select name="period"' + (record ? ' disabled' : '') + '>' +
      periods.map(p => '<option value="' + e(p) + '"' + (selected === p ? ' selected' : '') + '>' + e(periodTitle(p)) + '</option>').join('') +
      '</select></label><fieldset class="member-field"><legend>分组账号</legend><div id="favorite-members"></div></fieldset></form>',
      submit('保存分组'));
    const members = new Set(record?.members || (account ? [account] : []));
    const form = dialog.querySelector('form');
    const target = dialog.querySelector('#favorite-members');
    function draw() {
      const group = form.elements.period.value;
      target.innerHTML = all.map(a => {
        const accountPeriods = [...new Set(a.windows.map(w => w.period))];
        const eligible = accountPeriods.includes(group);
        const identity = identityOf(a, config.privacy);
        const sub = !eligible ? accountPeriods.length ? '仅有 ' + accountPeriods.map(periodTitle).join('、') + ' · 周期不匹配' : '暂无额度窗口'
          : a.on === false ? 'Magpie 中已关闭' : '';
        return '<label class="check-row' + (!eligible ? ' disabled' : '') + '"><input type="checkbox" name="member" value="' + e(a.key) +
          '"' + (members.has(a.key) && eligible ? ' checked' : '') + (!eligible ? ' disabled' : '') + '>' + logo(a) +
          '<span>' + accountLabel(a) + (identity ? '<small>' + e(identity) + '</small>' : '') + (sub ? '<small>' + e(sub) + '</small>' : '') + '</span></label>';
      }).join('') || '<p class="muted">暂无可选账号，可以先保存空分组。</p>';
    }
    draw();
    form.addEventListener('change', event => {
      if (event.target.name === 'period') draw();
      else if (event.target.name === 'member') {
        if (event.target.checked) members.add(event.target.value);
        else members.delete(event.target.value);
      }
    });
    bindSave(form, () => {
      const latest = getState().config.favoriteLanes;
      const title = form.elements.title.value.trim();
      if (!title) return toast('请输入分组名称');
      const missing = record?.members.filter(key => !all.some(a => a.key === key && a.windows.some(w => w.period === record.period))) || [];
      const id = record?.id || Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      const entry = { id, title, period: record?.period || form.elements.period.value, members: [...new FormData(form).getAll('member'), ...missing] };
      dialog.close();
      void save({ view: 'fav:' + id, favoriteLanes: record ? latest.map(f => f.id === id ? entry : f) : [entry, ...latest] });
    });
  }
  function health() {
    const { config, snapshot } = getState();
    const info = snapshot.health;
    const refresh = info.refresh;
    const line = (name, detail, styling = '') => '<div class="diagnostic"><b>' + e(name) + '</b><span class="' + styling + '">' + detail + '</span></div>';
    const status = Object.entries(info.sources || {}).map(([key, source]) => line(sourceNames[key] || key,
      source.ok === true ? '正常 · ' + clock(source.lastOkAt) : source.ok === false ?
        (source.circuitOpen ? '已熔断' : '重试中') + ' · ' + e(source.lastError) + (source.backoffUntil ? ' · ' + clock(source.backoffUntil) : '') : source.lastError ? e(source.lastError) + (source.backoffUntil ? ' · ' + clock(source.backoffUntil) : '') : '等待采集',
      source.ok === false ? 'danger-text' : '')).join('');
    modal('数据源与调度', '<div class="diagnostic-grid">' + status +
      line('额度读取模式', info.quotaReads === 'asked' ? '仅手动读取' : info.quotaReads === 'unknown' ? '设置尚未确认 · 自动读取暂停' : '允许自动读取') +
      line('账号目录', { confirmed: '当前目录已确认', cached: '显示上次成功目录', unknown: '尚未取得' }[info.directory] || '—') +
      (info.clockSkew ? line('服务时钟', '时间跳变，后台外发暂缓') : '') +
      (info.usageGap ? line('速度数据', '近期样本超过回填上限，曲线可能不完整') : '') +
      (info.paths?.tail ? line('JSONL 累计', '坏行 ' + units(info.paths.tail.invalid) + ' · 裁剪 ' + units(info.paths.tail.clippedCount || 0) + ' 次' +
        (info.paths.tail.lastIssueAt ? ' · 最近 ' + wall(info.paths.tail.lastIssueAt) : '')) : '') +
      line('下次允许自动刷新', info.quotaReads === 'asked' ? '—' : refresh?.nextAutoAt ? wall(refresh.nextAutoAt) : '取决于活跃状态与读数时间') +
      line('上次手动或自动刷新', refresh?.lastOkAt ? wall(refresh.lastOkAt) : '—') +
      (refresh?.lastError ? '<p class="danger-text">' + e(refresh.lastError) + '</p>' : '') + (info.storeError ? '<p class="danger-text">' + e(info.storeError) + '</p>' : '') +
      (info.paths && !config.privacy ? line('本地文件', [info.paths.quotas, info.paths.history, info.paths.usage].map(e).join('<br>') +
        '<br>用量文件偏移 ' + units(info.paths.offset) + ' 字节', 'paths') : '') +
      (info.auxiliary?.length ? line('辅助窗口', e([...new Set(info.auxiliary)].map(name => windowName({ name })).join('、'))) : '') + '</div>', '', 'drawer');
  }
  function speed() {
    const view = getState().snapshot.speed;
    const groups = view.unattributed || [];
    modal('实时 token 消耗', '<div class="speed-detail"><strong>消耗 ' + compact(view.totalTpm5) + '/分</strong>' + spark(view.series60) +
      '<div>近 1 分钟 ' + units(view.totalTpm1) + ' · 活跃会话 ' + view.activeSessions + '</div><small>近 5 分钟 输入 + 输出 每分钟 token（不含缓存）· 缓存读 ' +
      units(view.cacheRead) + ' · 写 ' + units(view.cacheWrite) + '</small></div>' + (groups.length ?
      '<h3>待归属流量</h3><div class="model-list">' + groups.flatMap(g => g.models.map(m => '<div><strong>' + e(m.model) +
        (m.agent ? ' <small>（' + e(m.agent) + '）</small>' : '') + '</strong><span>' + units(m.in + m.out) + ' token</span></div>')).join('') + '</div>' : ''));
  }
  function settings() {
    const { config, snapshot } = getState();
    const accounts = snapshot.accounts.map(a => publicAccount(a, config));

    modal('偏好设置', '<form id="settings-form"><section class="settings-section"><h3>显示</h3>' +
      '<label class="check-row"><input type="checkbox" name="always"' + (config.alwaysSubscript ? ' checked' : '') + '>始终显示账号编号</label></section>' +
      '<section class="settings-section"><h3>告警阈值</h3>' +
      '<label class="field">余量告急阈值（%）<input type="number" name="critical" min="1" max="50" value="' + (config.thresholds?.critical ?? 10) + '"></label>' +
      '<label class="field">偏快阈值（百分点）<input type="number" name="fast" min="1" max="50" value="' + (config.thresholds?.fast ?? 10) + '"></label></section>' +
      '<section class="settings-section"><h3>本机直读</h3>' + directVendors.map(([vendor, name]) => {
        const matched = accounts.find(a => a.directRead?.vendor === vendor);
        return '<label class="check-row"><input type="checkbox" name="direct-' + vendor + '"' + (!(config.directOff || []).includes(vendor) ? ' checked' : '') + '>' +
          e(name) + (matched ? ' · ' + e(labelOf(matched)) : ' · 暂无匹配账号') + '</label>';
      }).join('') +
      '<small class="muted">账号在 Magpie 中关闭或读数超过 10 分钟时，用本机命令行工具的登录直接向厂商只读额度。只匹配邮箱唯一一致的账号，不刷新、不保存令牌。</small></section>' +
      '<section class="settings-section"><h3>账号</h3><div class="account-settings">' + accounts.map(a => '<div class="setting-account"' + data('account', a.key) +
        data('vendor', a.vendor) + '>' + logo(a) + '<span>' + accountLabel(a) + (identityOf(a, config.privacy) ? '<small>' + e(identityOf(a, config.privacy)) + '</small>' : '') +
        '</span><input name="alias" maxlength="400" aria-label="' + e(labelOf(a)) +
        ' 的别名" placeholder="别名" value="' + e(config.privacy ? '' : config.aliases[a.key] || '') + '"' + (config.privacy ? ' disabled' : '') +
        '><input name="subscript" type="number" min="1" max="1000000" required value="' + a.subscript + '" aria-label="' + e(labelOf(a)) +
        ' 的编号"><label><input name="visible" type="checkbox"' + (!config.hidden.includes(a.key) ? ' checked' : '') + '>显示</label></div>').join('') +
      '</div></section></form>', submit('保存偏好'));
    const form = dialog.querySelector('form');
    // HTML 的 maxlength 按 UTF-16 计数，单个表情可能占两位。
    form.addEventListener('input', ({ target }) => {
      if (target.name === 'alias') target.setCustomValidity([...target.value.trim()].length > 200 ? '别名最多 200 个字' : '');
    });
    bindSave(form, () => {
      const fields = form.elements;
      const aliases = { ...config.aliases };
      const hidden = config.hidden.filter(key => !snapshot.accounts.some(a => a.key === key));
      const subscripts = structuredClone(config.subscripts);
      for (const member of form.querySelectorAll('.setting-account')) {
        const { account, vendor } = member.dataset;
        const inputs = name => member.querySelector('[name=' + name + ']');
        const alias = inputs('alias').value.trim();
        if (!config.privacy) {
          if (alias) aliases[account] = alias;
          else delete aliases[account];
        }
        if (!inputs('visible').checked) hidden.push(account);
        (subscripts[vendor] ??= {})[account] = Number(inputs('subscript').value);
      }
      if (Object.values(subscripts).some(bucket => new Set(Object.values(bucket)).size !== Object.keys(bucket).length)) return toast('同一模型商的编号必须唯一');
      dialog.close();
      void save({ aliases, hidden, subscripts, alwaysSubscript: fields.always.checked, directOff: directVendors.map(([vendor]) => vendor).filter(vendor => !fields['direct-' + vendor].checked),
        thresholds: { critical: Number(fields.critical.value), fast: Number(fields.fast.value) } });
    });
  }
  function term(key) {
    const { config, snapshot } = getState();
    const account = publicAccount(snapshot.accounts.find(a => a.key === key), config);
    if (!account) return;
    const now = Date.parse(snapshot.serverNow) || Date.now();
    const manual = account.term?.manual, found = subscriptionOf(withManual(account.term), now);
    const auto = found && subscriptionText(found, now);
    modal('订阅到期日', '<form id="term-form"><p class="term-account">' + accountLabel(account) + '</p>' +
      '<label class="field">到期或下次续费的日期<input type="date" name="date" min="2015-01-01" max="2099-12-31" value="' + e(manual?.date || '') + '"></label>' +
      '<label class="field">到期之后<select name="cycle">' + Object.entries(cycles).map(([value, text]) => '<option value="' + value + '"' +
        ((manual?.cycle || 'month') === value ? ' selected' : '') + '>' + text + '</option>').join('') + '</select></label>' +
      '<p class="muted">留空则自动识别。' + (auto ? '目前识别到 ' + e(auto.exact + '（' + auto.basis + '）') : '目前没有识别到日期') + '。</p></form>', submit('保存日期'));
    const form = dialog.querySelector('form');
    bindSave(form, () => {
      const { date, cycle } = form.elements;
      dialog.close();
      void save({ renewal: { account: key, date: date.value, cycle: cycle.value } });
    });
  }
  function remove(favorite) {
    modal('删除分组', '<p>将删除「' + e(favorite.title) + '」。账号和额度记录会保留。</p>',
      cancel + button('confirm-delete', '确认删除', '删除分组', data('favorite', favorite.id)));
  }
  return { favorite, health, speed, settings, term, remove };
}
