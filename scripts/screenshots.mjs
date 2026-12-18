import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from '../lib/server.mjs';

const [directory] = process.argv.slice(2);
const port = Number(process.env.USAGE_LEFT_SHOT_PORT) || 3498;
assert.ok([3498, 3499].includes(port), '联调端口应为 3498 或 3499');
const browserPath = process.env.USAGE_LEFT_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(existsSync);
if (!browserPath) throw new Error('请设置 USAGE_LEFT_BROWSER 指向 Chrome 或 Edge');
const output = new URL('../../docs/screenshots/', import.meta.url);
const fixtures = new URL('../test/fixtures/', import.meta.url);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const filenames = [];
const runtimeErrors = [];
let markerHits = 0;
const root = page => page.frameLocator('iframe');
const target = name => fileURLToPath(new URL(name, output));
async function take(page, name, fullPage = true) {
  await page.screenshot({ path: target(name + '.png'), fullPage, animations: 'disabled' });
  filenames.push(name + '.png');
}
// 样例里的完整邮箱和 Magpie 备注名。备注名在页面上可能截短，只比较开头。
async function samplesOf(name) {
  const data = JSON.parse(await readFile(new URL(name + '.json', fixtures), 'utf8'));
  const quotas = [...data.gatewayQuotas.data, ...Object.values(data.fileQuotas).map(entry => entry.quota)];
  const aliases = quotas.map(quota => quota.alias).filter(Boolean).map(alias => [...alias].slice(0, 8).join(''));
  assert.ok(aliases.length, '样例缺少备注名');
  return { emails: Object.values(data.demoIdentities).map(parts => parts.join('@')), aliases, all: name === 'single-5' };
}
async function open(page, server, theme, count, samples) {
  const url = 'http://127.0.0.1:' + server.port + '/?theme=' + theme + '&lang=zh-CN';
  // 保持与 Magpie 相同的 opaque origin。
  const parent = 'http://127.0.0.1:' + server.port + '/__preview';
  await page.route(parent, route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style><iframe sandbox="allow-scripts" src="' + url + '"></iframe>'
  }), { times: 1 });
  page.setDefaultTimeout(12000);
  await page.goto(parent);
  await root(page).locator('#totals').getByText(new RegExp(count + ' 账号')).waitFor();
  await root(page).locator('.track .mark').first().waitFor();
  await root(page).locator('.logo img').first().waitFor();
  const iframe = await page.locator('iframe').elementHandle();
  const frame = await iframe.contentFrame();
  await frame.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map(image => image.decode()));
  });
  assert.equal(await frame.evaluate(() => window.origin), 'null');
  assert.equal(await frame.evaluate(() => document.documentElement.dataset.theme), theme);
  assert.equal(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '横向溢出');
  if (samples) await assertPrivate(frame, false, samples);
  else {
    const toggle = root(page).locator('#privacy');
    if (await toggle.getAttribute('aria-pressed') === 'false') {
      await assertPrivate(frame, false);
      await setting(page, toggle);
    }
    await assertPrivate(frame, true);
  }
  assert.equal(await root(page).locator('#overview, #alerts, .vendors, #next-reset, #skip-urgent').count(), 0);
  await checkLayout(frame);
  markerHits += await assertMarkerCenters(frame);
  return frame;
}

async function assertMarkerCenters(frame) {
  const result = await frame.evaluate(() => {
    const markers = [...document.querySelectorAll('.track-marker')];
    let checked = 0;
    for (const marker of markers) {
      marker.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = marker.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (hit?.closest('.track-marker') !== marker) return { checked, failed: true };
      for (const dot of marker.querySelectorAll('.card-dot')) {
        const d = dot.getBoundingClientRect();
        if (d.width !== 12 || d.height !== 12 || document.elementFromPoint(d.x + 6, d.y + 6) !== dot) return { checked, failed: true };
      }
      checked++;
    }
    scrollTo(0, 0);
    return { checked, failed: false };
  });
  assert.equal(result.failed, false, '轨道标记中心被其他元素拦截，已检查 ' + result.checked + ' 个');
  assert.ok(result.checked > 0);
  return result.checked;
}

// 打码关闭：身份完整可见。打码开启：文字、提示、无障碍名称和整份 HTML 都不含完整邮箱与备注名。
// 失败信息只说位置，不带内容，真实数据也能用。
async function assertPrivate(frame, hidden, samples) {
  assert.equal(await frame.evaluate(() => document.querySelector('#privacy').getAttribute('aria-pressed')), String(hidden));
  const issues = await frame.evaluate(({ hidden, samples }) => {
    const found = new Set();
    const read = name => [...document.querySelectorAll('[' + name + ']')].map(node => node.getAttribute(name)).join('\n');
    const key = document.querySelector('meta[name=usage-left-key]').content;
    const places = { 页面文字: document.body.innerText, title: read('title'), 'aria-label': read('aria-label'),
      outerHTML: document.documentElement.outerHTML.replaceAll(key, '') };
    const full = text => [...text.matchAll(/([^\s"'<>()（）·，]+)@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi)].some(match => !match[1].includes('***'));
    for (const [place, text] of Object.entries(places)) {
      if (text.includes('{{EMAIL_')) found.add(place + '有邮箱占位符');
      if (/(?:sk-|Bearer\s+)[\w.-]{12,}/.test(text)) found.add(place + '有疑似令牌');
      if (hidden && full(text)) found.add(place + '有完整邮箱');
      if (hidden && samples?.emails.some(email => text.includes(email))) found.add(place + '有样例邮箱');
      if (hidden && samples?.aliases.some(alias => text.includes(alias))) found.add(place + '有备注名');
    }
    // 账号列只给没起名字的账号显示邮箱，起了名的邮箱在悬停提示和详情里。
    const shown = [...document.querySelectorAll('.identity-name [data-address]')];
    if (!shown.length) found.add('没有显示身份');
    if (hidden && !shown.some(node => /\*{3}[^@\s]*@/.test(node.innerText))) found.add('打码身份不可读');
    if (document.querySelector('.identity-meta, .ticket')) found.add('账号列仍有旧的说明行');
    if (!hidden) {
      const { 页面文字: text, 'aria-label': labels } = places;
      if (!full(text) || !full(labels)) found.add('默认状态没有完整邮箱');
      if (shown.some(node => {
        const r = node.getBoundingClientRect(), box = node.closest('.identity').getBoundingClientRect();
        return !r.width || r.right > box.right + 1 || r.bottom > box.bottom + 1;
      })) found.add('身份被裁切');
      // 真实数据里可能有上游本来就打了码的账号，逐个核对只用于样例。
      if (samples) {
        const name = node => node.innerText.replace(/\s*\d+$/, '').trim();
        if (shown.some(node => !samples.emails.includes(name(node)) || !node.closest('.identity-button').getAttribute('aria-label').includes(name(node)))) found.add('身份不是完整样例邮箱');
        const buttons = [...document.querySelectorAll('.identity-button')].map(b => b.getAttribute('aria-label'));
        if (buttons.some(label => !samples.emails.some(email => label.includes(email)))) found.add('有账号的提示里没有身份');
        const every = samples.all ? 'every' : 'some';
        if (!samples.emails[every](email => labels.includes(email))) found.add('缺少样例邮箱');
        if (!samples.aliases[every](alias => text.includes(alias))) found.add('缺少备注名');
      }
    }
    return [...found];
  }, { hidden, samples });
  assert.deepEqual(issues, [], '隐私打码' + (hidden ? '开启' : '关闭') + '时身份显示有误');
}
async function checkLayout(frame) {
  const errors = await frame.evaluate(() => {
    const issues = new Set();
    const rect = el => el.getBoundingClientRect();
    const off = (a, b, limit = 1) => Math.abs(a - b) > limit;
    const middle = el => rect(el).top + rect(el).height / 2;
    for (const lane of document.querySelectorAll('.lane')) {
      for (const side of ['short', 'long']) {
        const bars = [...lane.querySelectorAll('.quota-' + side + ' .bar')].map(rect);
        if (bars.some(b => off(b.left, bars[0].left) || off(b.right, bars[0].right))) issues.add(side + ' 列进度条未对齐');
      }
      const resets = [...lane.querySelectorAll('.reset')].map(rect);
      if (resets.some(r => off(r.left, resets[0].left))) issues.add('重置列未对齐');
      const heads = [...lane.querySelectorAll('.column-head > div > span')], first = lane.querySelector('.window-line');
      if (first && (heads.length !== 3 || heads.some((head, i) => off(rect(head).left, rect(first.children[i]).left)))) issues.add('列标题与内容错位');
      if (/速度|消耗/.test(lane.querySelector('.column-head')?.textContent)) issues.add('速度列仍在');
      for (const row of lane.querySelectorAll('.account')) if (row.children.length !== 4) issues.add('账号行列数不对');
      for (const line of lane.querySelectorAll('.window-line')) {
        const [short, long, reset] = line.children;
        if (line.children.length !== 3 || !short.matches('.quota-short') || !long.matches('.quota-long') || !reset.matches('.reset')) { issues.add('额度行结构不对'); continue; }
        // 空位高度为 0，只比左右。
        if (![short, long].some(q => q.matches('.quota-none')) && off(rect(short).top, rect(long).top) || rect(short).right > rect(long).left) issues.add('5H 与 7D 不在同一行');
        if (rect(long).right > rect(reset).left) issues.add('重置列与额度重叠');
        const pair = [short, long].map(q => q.querySelector('.bar')).filter(Boolean);
        if (pair.length === 2 && off(rect(pair[0]).top, rect(pair[1]).top)) issues.add('同一行的两根进度条不等高');
        const quotas = [short, long].filter(q => !q.matches('.quota-none'));
        if (!quotas.length || reset.children.length !== quotas.length) issues.add('重置与窗口数量不符');
        for (const quota of quotas) {
          const box = rect(quota), name = quota.querySelector('.window-name'), bar = quota.querySelector('.bar');
          const value = quota.querySelector('.percent, .absolute-only');
          if (!name?.textContent.trim()) issues.add('缺少窗口名称');
          if (!value) { issues.add('缺少额度数值'); continue; }
          if (rect(name).right > rect(value).left || off(middle(name), middle(value), 2)) issues.add('窗口名称与数值错位');
          if (off(rect(value).right, box.right)) issues.add('数值未右对齐');
          if (bar) {
            const b = rect(bar);
            if (off(b.left, box.left) || off(b.right, box.right) || b.height > 8) issues.add('进度条尺寸不对');
            if (rect(name).bottom > b.top + 1 || rect(value).bottom > b.top + 1) issues.add('百分比不在进度条上方');
            if ([...quota.querySelectorAll('.quota-foot')].some(foot => rect(foot).top < b.bottom - 1)) issues.add('预测不在进度条下方');
          }
          const pace = quota.querySelector('.pace'), estimate = quota.querySelector('.estimate, .amount'), expense = quota.querySelector('.expense');
          if (pace && off(rect(pace).right, box.right)) issues.add('节奏未右对齐');
          if (pace && estimate && rect(estimate).right > rect(pace).left) issues.add('预测与节奏重叠');
          if ([...quota.querySelectorAll('.estimate .dual > * > :first-child')].some(el => el.scrollWidth > el.clientWidth + 1)) issues.add('预测数值被截断');
          if (expense && (off(rect(expense).left, box.left) || expense.scrollWidth > expense.clientWidth + 1)) issues.add('过期积分错位或溢出');
        }
        if ([reset, ...reset.querySelectorAll('*')].some(el => rect(el).right > rect(reset).right + 1 || el.clientWidth && el.scrollWidth > el.clientWidth + 1)) issues.add('重置文字溢出');
      }
    }
    if (document.documentElement.scrollWidth > innerWidth) issues.add('页面横向溢出');
    return [...issues];
  });
  assert.deepEqual(errors, []);
}

// 点开关，并等到保存后的快照也应用完。
async function setting(page, control) {
  const saved = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/snapshot');
  await control.click();
  await (await saved).finished();
  await page.waitForTimeout(60);
  await page.mouse.move(0, 0);
}
const savedConfig = frame => frame.evaluate(() => fetch('api/config', { credentials: 'omit', cache: 'no-store',
  headers: { 'x-usage-left-key': document.querySelector('meta[name=usage-left-key]').content } }).then(r => r.json()));
// 记住现有节点并监听增删，之后用 assertSteady 确认没有重建。
const watchNodes = frame => frame.evaluate(() => {
  const lanes = document.querySelector('#lanes');
  const changes = [], observer = new MutationObserver(records => changes.push(...records));
  observer.observe(lanes, { childList: true, subtree: true });
  window.steady = { images: [...lanes.querySelectorAll('.logo img')], count: () => { changes.push(...observer.takeRecords()); return changes.length; } };
});
async function assertSteady(frame, action) {
  const result = await frame.evaluate(() => {
    const images = [...document.querySelectorAll('#lanes .logo img')], { images: before, count } = window.steady;
    return { changes: count(), images: before.length > 0 && images.length === before.length && images.every((image, i) => image === before[i] && image.complete && image.naturalWidth > 0) };
  });
  assert.deepEqual(result, { changes: 0, images: true }, action + '时重建了节点');
}
async function assertDisplay(frame, display) {
  const result = await frame.evaluate(display => {
    const issues = new Set(), used = display === 'used', rect = el => el.getBoundingClientRect();
    const near = (a, b) => Math.abs(a - b) <= .6;
    const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    if (document.documentElement.dataset.display !== display) issues.add('根元素状态不对');
    for (const button of document.querySelectorAll('[data-action=display]')) {
      if (button.getAttribute('aria-pressed') !== String(button.dataset.value === display)) issues.add('按钮状态不对');
    }
    const lines = [];
    let checked = 0;
    for (const bar of document.querySelectorAll('#lanes .bar')) {
      const line = bar.querySelector('.reference');
      lines.push(line ? rect(line).left : null);
      const layers = { used: bar.querySelector('.fill-used'), left: bar.querySelector('.fill-left') };
      if (!layers.used) continue;
      const box = rect(bar), usedPct = Number(bar.style.getPropertyValue('--used')), split = box.left + box.width * usedPct / 100;
      const shown = rect(used ? layers.used : layers.left), other = rect(used ? layers.left : layers.used);
      if (!near(shown.left, used ? box.left : split) || !near(shown.right, used ? split : box.right)) issues.add('填充层锚点或宽度不对');
      if (other.width > .6) issues.add('另一层没有收回');
      const [left, spent] = ['.when-remaining', '.when-used'].map(name => bar.closest('.quota').querySelector('.percent ' + name));
      if (visible(spent) !== used || visible(left) === used) issues.add('百分比没有跟着切换');
      if (parseInt(left.textContent.match(/\d+/)) + parseInt(spent.textContent.match(/\d+/)) !== 100) issues.add('剩余与已用相加不是 100');
      checked++;
    }
    return { issues: [...issues], lines, checked };
  }, display);
  assert.deepEqual(result.issues, [], '显示「' + display + '」时进度条有误');
  assert.ok(result.checked && result.lines.some(Number.isFinite), '没有可检查的进度条或竖线');
  return result.lines;
}
async function checkDisplay(page, frame) {
  const ui = root(page);
  const before = await assertDisplay(frame, 'remaining');
  await watchNodes(frame);
  await setting(page, ui.locator('[data-action=display][data-value=used]'));
  const after = await assertDisplay(frame, 'used');
  await assertSteady(frame, '切到已用');
  assert.equal(after.length, before.length);
  after.forEach((x, i) => assert.ok(x === before[i] || Math.abs(x - before[i]) <= .5, '切换后竖线移动'));
  await checkLayout(frame);
  await take(page, 'r9-used', false);
  // 连点：同一刻连点和边保存边点各一轮，以最后一次为准，之后不得再翻回去。
  for (const [gap, sequence] of [[0, ['remaining', 'used', 'remaining', 'used', 'remaining', 'used']], [25, ['remaining', 'used', 'remaining', 'used', 'remaining']]]) {
    const final = sequence.at(-1);
    await frame.evaluate(async ({ gap, sequence }) => {
      for (const value of sequence) {
        if (gap) await new Promise(resolve => setTimeout(resolve, gap));
        document.querySelector('[data-action=display][data-value=' + value + ']').click();
      }
      window.flips = 0;
      let current = document.documentElement.dataset.display;
      window.flipWatch = new MutationObserver(() => {
        if (current !== document.documentElement.dataset.display) { current = document.documentElement.dataset.display; window.flips++; }
      });
      window.flipWatch.observe(document.documentElement, { attributeFilter: ['data-display'] });
    }, { gap, sequence });
    await assertDisplay(frame, final);
    for (let i = 0; (await savedConfig(frame)).display !== final; i++) {
      assert.ok(i < 40, '连点后保存的不是最后一次选择');
      await page.waitForTimeout(50);
    }
    await page.waitForTimeout(400);
    await assertDisplay(frame, final);
    assert.equal((await savedConfig(frame)).display, final, '连点后保存的状态又变了');
    assert.equal(await frame.evaluate(() => { window.flipWatch.disconnect(); return window.flips; }), 0, '连点后显示来回跳动');
  }
  await assertSteady(frame, '连点切换');
}
async function checkShortTrack(page, frame) {
  const toggle = root(page).locator('#short-toggle');
  const state = () => frame.evaluate(() => {
    const folds = [...document.querySelectorAll('.track-fold')], previous = document.activeElement;
    const markers = folds.flatMap(fold => [...fold.querySelectorAll('[data-track-key]')]);
    const focusable = markers.filter(marker => { marker.focus({ preventScroll: true }); return document.activeElement === marker; }).length;
    document.activeElement?.blur();
    if (previous !== document.body) previous?.focus({ preventScroll: true });
    const long = document.querySelector('[data-track-kind=long]');
    return { heights: folds.map(fold => fold.getBoundingClientRect().height), markers: markers.length, focusable,
      stops: folds.map(fold => fold.querySelectorAll('[tabindex="0"]').length), pressed: document.querySelector('#short-toggle').getAttribute('aria-pressed'),
      longTop: long.getBoundingClientRect().top, longHeight: long.getBoundingClientRect().height };
  });
  const before = await state();
  assert.equal(before.pressed, 'true');
  assert.ok(before.heights.length && before.heights.every(height => height > 40) && before.markers > 1, '5H 赛道没有显示');
  assert.equal(before.focusable, before.markers);
  assert.ok(before.stops.every(count => count === 1), '每条赛道应只有一个 Tab 停靠点');
  await watchNodes(frame);
  await setting(page, toggle);
  const closed = await state();
  assert.equal(closed.pressed, 'false');
  assert.ok(closed.heights.every(height => height === 0), '5H 赛道收起后仍占高度');
  assert.equal(closed.focusable, 0, '5H 赛道收起后仍可聚焦');
  assert.equal(closed.longHeight, before.longHeight);
  assert.ok(Math.abs(before.longTop - closed.longTop - before.heights[0]) <= 1, '主赛道没有上移补位');
  await checkLayout(frame);
  await setting(page, toggle);
  assert.deepEqual(await state(), before, '再次打开后 5H 赛道没有恢复');
  await assertSteady(frame, '收放 5H 赛道');
}
async function checkLinks(page, frame) {
  const ui = root(page);
  await page.mouse.move(0, 0);
  const expected = account => frame.evaluate(account => {
    const result = ['row'];
    for (const track of document.querySelectorAll('[data-track]')) {
      const clusters = JSON.parse(track.dataset.clusters);
      for (const node of track.querySelectorAll('[data-track-key]')) {
        if (node.matches('.cluster') ? clusters[node.dataset.cluster].some(member => member.account === account) : node.dataset.account === account) result.push(track.dataset.trackKind);
      }
    }
    return result.sort().join();
  }, account);
  const linked = async (account, want, action) => {
    const read = () => frame.evaluate(account => [...document.querySelectorAll('.linked')].map(node => {
      if (node.matches('.account-block')) return node.dataset.account === account ? 'row' : '其它行';
      const track = node.closest('[data-track]'), kind = track?.dataset.trackKind;
      if (node.matches('.cluster')) return JSON.parse(track.dataset.clusters)[node.dataset.cluster].some(member => member.account === account) ? kind : '其它重叠组';
      return node.matches('.track-marker') && node.dataset.account === account ? kind : '其它标记';
    }).sort().join(), account);
    let found = await read();
    for (let i = 0; found !== want && i < 20; i++) { await page.waitForTimeout(25); found = await read(); }
    assert.equal(found, want, action);
  };
  const accounts = await ui.locator('.account-block').evaluateAll(rows => rows.map(row => row.dataset.account));
  let both = 0;
  for (const account of accounts) {
    const want = await expected(account);
    if (want === 'long,row,short') both++;
    const at = '[data-account="' + account + '"]';
    await ui.locator('.account-block' + at + ' .row-read').hover();
    await linked(account, want, '悬停明细行后联动不对');
    await page.mouse.move(0, 0);
    await linked(account, '', '移开明细行后仍有高亮');
    for (const kind of ['short', 'long']) {
      const marker = ui.locator('[data-track-kind=' + kind + '] .track-marker' + at);
      if (!await marker.count()) continue;
      await marker.locator('.logo').hover();
      await linked(account, want, '悬停 ' + kind + ' 赛道标记后联动不对');
      await page.mouse.move(0, 0);
      await linked(account, '', '移开标记后仍有高亮');
    }
  }
  assert.ok(both > 0, '没有账号同时出现在两条赛道');
  const first = ui.locator('[data-track-kind=short] .track-marker').first();
  await first.hover();
  await first.focus();
  await page.keyboard.press('ArrowRight');
  const focused = await frame.evaluate(() => document.activeElement.dataset.account);
  assert.ok(focused && focused !== await first.getAttribute('data-account'), '方向键没有移到下一账号');
  await linked(focused, await expected(focused), '鼠标静止时高亮应跟随键盘');
  await frame.evaluate(() => document.activeElement.blur());
  const row = ui.locator('.account-block').filter({ has: ui.locator('.identity-button[aria-label^="GPT Plus 1"]') });
  const account = await row.getAttribute('data-account');
  await row.locator('.row-read').hover();
  await linked(account, 'long,row,short', '截图账号应同时出现在两条赛道');
  const background = node => getComputedStyle(node).backgroundColor;
  assert.notEqual(await row.locator('.account').evaluate(background), await ui.locator('.account-block:not(.linked) .account').first().evaluate(background), '联动行没有高亮背景');
  await take(page, 'r9-linked', false);
  await page.mouse.move(0, 0);
  await linked(account, '', '移开明细行后仍有高亮');
}
// 打码开启后展开详情、打开设置与分组对话框，都不能露出完整身份。
async function checkPrivacy(page, frame, samples) {
  const ui = root(page);
  // 先在不打码时开关一次设置，弹窗里的完整账号名不能留到打码之后。
  await ui.locator('[data-action=settings]').first().click();
  await ui.locator('#dialog[open]').waitFor();
  await ui.locator('#dialog [data-action=close-dialog]').first().click();
  await setting(page, ui.locator('#privacy'));
  await assertPrivate(frame, true, samples);
  const row = ui.locator('.identity-button').last();
  await row.click();
  await ui.locator('.details').waitFor();
  await assertPrivate(frame, true, samples);
  await row.click();
  for (const action of ['settings', 'new-favorite']) {
    await ui.locator('[data-action=' + action + ']').click();
    await ui.locator('#dialog[open]').waitFor();
    await assertPrivate(frame, true, samples);
    await ui.locator('#dialog [data-action=close-dialog]').first().click();
  }
  await checkLayout(frame);
  await setting(page, ui.locator('#privacy'));
  await assertPrivate(frame, false, samples);
}

// 填写、打码时查看、清除订阅日期。
async function checkTerm(page, frame, samples) {
  const ui = root(page);
  const row = ui.locator('.account-block').filter({ has: ui.locator('.identity-button[aria-label^="GPT Plus 1"]') });
  const shown = () => row.locator('.term').innerText();
  const edit = async (date, cycle) => {
    await row.locator('[data-action=term]').click();
    await ui.locator('#dialog[open]').waitFor();
    await ui.locator('#dialog [name=date]').fill(date);
    if (cycle) await ui.locator('#dialog [name=cycle]').selectOption(cycle);
    await setting(page, ui.locator('#dialog [data-save]'));
    assert.equal(await ui.locator('#dialog[open]').count(), 0, '保存后弹窗没有关闭');
  };
  const before = await shown();
  assert.match(before, /^订阅 \d+月\d+日\s*· 剩 1[678] 天$/);
  assert.match(await ui.locator('.account-block').filter({ has: ui.locator('.identity-button[aria-label^="GPT Plus 2"]') }).locator('.term').innerText(), /^订阅 约/, '过期的日期应按月顺延');
  await row.locator('.identity-button').click();
  await edit('2099-12-30', 'year');
  assert.match(await shown(), /^订阅 2099年12月30日/);
  await setting(page, ui.locator('#privacy'));
  await row.locator('[data-action=term]').click();
  await ui.locator('#dialog[open]').waitFor();
  assert.equal(await ui.locator('#dialog [name=date]').inputValue(), '2099-12-30');
  assert.equal(await ui.locator('#dialog [name=cycle]').inputValue(), 'year');
  await assertPrivate(frame, true, samples);
  await take(page, 'r10-term-dialog', false);
  await ui.locator('#dialog [data-action=close-dialog]').first().click();
  await setting(page, ui.locator('#privacy'));
  await edit('');
  assert.equal(await shown(), before, '清空后应恢复自动识别');
  await checkLayout(frame);
  await row.locator('.identity-button').click();
}

async function checkSingle(page) {
  const ui = root(page);
  const track = ui.locator('[data-track-kind=long]');
  const marker = track.locator('[tabindex="0"]');
  await marker.focus();
  const previous = await marker.getAttribute('data-track-key');
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await marker.getAttribute('data-track-key'), previous);
  await ui.locator('.urgent-count').click();
  assert.equal(await ui.locator('.account').count(), 2);
  await ui.locator('.urgent-count').click();
  await track.locator('.track-marker[aria-label^="GPT Plus 1"] .logo').hover();
  await track.locator('.projection').waitFor();
  const direct = ui.locator('.account-off').first();
  await direct.locator('.identity-button').click();
  assert.equal(await direct.locator('.account [data-action=direct-on]').count(), 0);
  await direct.locator('.details .detail-actions').waitFor();
  await direct.locator('.identity-button').click();
}

async function checkDots(page, frame, theme) {
  const ui = root(page);
  const row = ui.locator('.identity-button[aria-label*="重置卡 7 张"]');
  const marker = ui.locator('.track-marker').filter({ has: ui.locator('.card-dot:nth-child(7)') });
  for (const el of [row, marker]) {
    assert.match(await el.getAttribute('aria-label'), /重置卡 7 张，最近 .* 到期/);
    assert.deepEqual(await el.locator('.card-dot').evaluateAll(dots => dots.map(d => d.className.split(' ').at(-1))),
      ['dot-red', 'dot-yellow', 'dot-yellow', 'dot-green', 'dot-green', 'dot-green', 'dot-unknown']);
    const dot = el.locator('.card-dot').nth(1);
    await dot.hover();
    const tip = ui.locator('#card-tip');
    await tip.waitFor();
    assert.match(await tip.innerText(), /重置卡 2\/7 · .* 到期 · 剩 /);
    assert.equal(await tip.evaluate(t => t.getBoundingClientRect().right <= innerWidth), true);
    if (theme === 'light') await take(page, 'r9-dot-tooltip-' + (el === row ? 'row' : 'track'), false);
  }
  assert.ok(await ui.locator('.identity-button:not(:has(.card-dots))').count());
  await page.mouse.move(0, 0);
  const name = 'r9-dots-4x-' + theme + '.png';
  const mark = row.locator('.mark');
  await mark.evaluate(el => { el.style.zoom = '4'; });
  try { await mark.screenshot({ path: target(name) }); }
  finally { await mark.evaluate(el => el.style.removeProperty('zoom')); }
  filenames.push(name);
  if (theme === 'light') {
    await row.locator('.card-dot').last().click();
    const details = ui.locator('.account-block:has(.identity-button[aria-expanded=true]) .details');
    await details.waitFor();
    const entry = name => details.locator('.pace-list > div').filter({ has: ui.locator('strong').getByText(name, { exact: true }) });
    assert.equal(await entry('5H').locator('.pace').count(), 0);
    assert.match(await entry('5H').innerText(), /按当前速度预计/);
    assert.doesNotMatch(await entry('5H').innerText(), /5H 额度/);
    assert.match(await entry('7D').locator('.short-left').innerText(), /还剩约 [\d.]+ 个 5H 额度/);
    assert.equal(await details.locator('.pace-list').getByText('到期时间未知', { exact: false }).count(), 1);
    await fullHeight(page, frame, 1100);
    await page.mouse.move(0, 0);
    await take(page, 'r9-row-detail', false);
  }
}

async function fullHeight(page, frame, width) {
  const height = Math.ceil(await frame.evaluate(() => document.querySelector('main').getBoundingClientRect().bottom));
  await page.setViewportSize({ width, height });
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function checkGroups(page, frame, samples) {
  const ui = root(page);
  const views = ui.locator('#filters');
  await views.getByRole('button', { name: '按周期' }).click();
  await ui.locator('[data-lane="auto:5h"] .window-name').first().waitFor();
  await checkLayout(frame);
  await views.getByRole('button', { name: '＋ 新建分组' }).click();
  const form = ui.locator('#favorite-form');
  assert.equal(await form.locator('select').inputValue(), 'week');
  assert.ok(await form.locator('[name=member]:disabled').count());
  await form.locator('[name=title]').fill('常用账号');
  await form.locator('[name=member]:enabled').nth(0).check();
  await form.locator('[name=member]:enabled').nth(1).check();
  await ui.getByRole('button', { name: '保存分组' }).click();
  const group = ui.locator('.lane').filter({ has: ui.getByRole('heading', { name: /常用账号/ }) });
  await group.waitFor();
  assert.equal(await ui.locator('.lane').count(), 1);
  assert.equal(await group.locator('.account').count(), 2);
  await group.getByRole('button', { name: '右移分组' }).click();
  await group.locator('[data-action=move-right]:disabled').waitFor();
  await group.getByRole('button', { name: '左移分组' }).click();
  await group.locator('[data-action=move-left]:disabled').waitFor();
  await group.getByRole('button', { name: '编辑分组' }).click();
  assert.ok(await form.locator('select').isDisabled());
  await ui.getByRole('button', { name: '取消' }).click();
  await group.locator('[data-action=star]').first().click();
  await ui.locator('#popover label').filter({ hasText: '常用账号' }).locator('input:checked').click();
  await group.locator('.account').nth(1).waitFor({ state: 'detached' });
  await group.getByRole('button', { name: '删除分组' }).click();
  await ui.locator('#dialog [data-action=confirm-delete]').click();
  await views.locator('[data-value=auto][aria-pressed=true]').waitFor();
  await setting(page, ui.locator('#privacy'));
  await assertPrivate(frame, true, samples);
  assert.ok(await ui.locator('.plan-badge').count());
}

try {
  const only = (process.env.USAGE_LEFT_SHOT_ONLY || 'single-5,lanes-15').split(',');
  for (const [name, count] of [['single-5', 5], ['lanes-15', 15], ['live', '\\d+']].filter(([name]) => only.includes(name))) {
    const live = name === 'live';
    const samples = live ? undefined : await samplesOf(name);
    const livePort = live && Number(process.env.USAGE_LEFT_SHOT_LIVE_PORT);
    if (livePort) assert.ok([3498, 3499].includes(livePort), '联调端口应为 3498 或 3499');
    if (live && !directory && !livePort) throw new Error('真实数据截图需要指定 Magpie 数据目录');
    const service = livePort ? { port: livePort, reused: false, close: async () => {} } : await startServer({ port, config: directory || fileURLToPath(fixtures), readOnly: true,
      fixture: live ? undefined : fileURLToPath(new URL(name + '.json', fixtures)) });
    try {
      assert.equal(service.reused, false, '截图端口已占用');
      for (const theme of ['light', 'dark']) for (const width of [720, 1100, 1440]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: 'reduce' });
        page.on('pageerror', error => runtimeErrors.push(error.message));
        try {
          const frame = await open(page, service, theme, count, samples);
          await fullHeight(page, frame, width);
          await take(page, name + '-' + theme + '-' + width, false);
          if (name === 'lanes-15') assert.ok(await root(page).locator('.expense').count(), '缺少过期积分');
          if (name === 'single-5' && width === 1100) {
            if (theme === 'light') {
              await checkDisplay(page, frame);
              await checkShortTrack(page, frame);
              await checkLinks(page, frame);
              await checkPrivacy(page, frame, samples);
              await checkTerm(page, frame, samples);
              await checkSingle(page);
            }
            await checkDots(page, frame, theme);
          }
        } finally { await page.close(); }
      }
      if (name === 'lanes-15') {
        const page = await browser.newPage({ viewport: { width: 1100, height: 840 }, reducedMotion: 'reduce' });
        page.on('pageerror', error => runtimeErrors.push(error.message));
        try { await checkGroups(page, await open(page, service, 'light', count, samples), samples); }
        finally { await page.close(); }
      }
    } finally { await service.close(); }
  }
  assert.deepEqual(runtimeErrors, []);
  console.log('已检查 ' + markerHits + ' 个轨道标记，保存 ' + filenames.length + ' 张截图');
} finally { await browser.close(); }
