import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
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
async function open(page, server, theme, count, live = false) {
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
  if (live) {
    const toggle = root(page).locator('#privacy');
    if (await toggle.getAttribute('aria-pressed') === 'false') {
      assert.ok(await root(page).locator('.identity-text small').filter({ hasText: /\*{3}[^@\s]*@/ }).count(), '真实身份未以可读掩码展示');
      await toggle.click();
      await root(page).locator('#privacy[aria-pressed=true]').waitFor();
    }
  } else {
    assert.ok(await root(page).locator('.identity-text small').filter({ hasText: /\*{3}[^@\s]*@example\.com/ }).count(), '缺少合成打码身份');
  }
  await assertPrivate(frame, live);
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

async function assertPrivate(frame, privacy) {
  const safe = await frame.evaluate(hide => {
    const corpus = [document.body.innerText, ...[...document.querySelectorAll('[title], [aria-label]')].map(node =>
      [node.getAttribute('title'), node.getAttribute('aria-label')].join(' '))].join(' ');
    return !/\{\{EMAIL_/.test(corpus) && !/(?:sk-|Bearer\s+)[\w.-]{12,}/.test(corpus) &&
      ![...corpus.matchAll(/([\w.+-]+\**[\w.+-]*|\*{3}[\w.+-]*)@[\w.-]+\.[a-z]+/gi)].some(match => hide || !match[1].includes('***'));
  }, privacy);
  assert.equal(safe, true, '页面文字、提示或无障碍名称有未遮盖标识');
}
async function checkLayout(frame) {
  const errors = await frame.evaluate(() => {
    const issues = [];
    const rect = el => el.getBoundingClientRect();
    for (const lane of document.querySelectorAll('.lane')) {
      const bars = [...lane.querySelectorAll('.bar')].map(rect);
      if (bars.some(b => Math.abs(b.left - bars[0].left) > 1 || Math.abs(b.right - bars[0].right) > 1)) issues.push('进度条未对齐');
      for (const line of lane.querySelectorAll('.window-line')) {
        const reset = line.querySelector('.reset');
        const bar = line.querySelector('.bar'), note = line.querySelector('.pace'), amount = line.querySelector('.amount');
        if (bar) {
          const center = el => rect(el).top + rect(el).height / 2;
          if ([reset.firstElementChild, line.querySelector('.percent')].some(el => Math.abs(center(el) - center(bar)) > 2)) issues.push('数值与进度条错位');
          if (note && Math.abs(rect(note).left - rect(bar).left) > 1) issues.push('节奏与进度条左端错位');
          if (amount && Math.abs(rect(amount).right - rect(line.querySelector('.quota')).right) > 1) issues.push('金额未右对齐');
        }
        if (!line.querySelector('.window-name')) issues.push('缺少窗口名称');
        if ([...reset.children].some(el => rect(el).right > rect(reset).right + 1 || el.scrollWidth > el.clientWidth + 1)) issues.push('重置文字溢出');
      }
    }
    if (document.documentElement.scrollWidth > innerWidth) issues.push('页面横向溢出');
    return [...new Set(issues)];
  });
  assert.deepEqual(errors, []);
}

async function checkSingle(page) {
  const ui = root(page);
  const track = ui.locator('[data-track]');
  const marker = track.locator('[tabindex="0"]');
  await marker.focus();
  const previous = await marker.getAttribute('data-track-key');
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await marker.getAttribute('data-track-key'), previous);
  await ui.locator('.urgent-count').click();
  assert.equal(await ui.locator('.account').count(), 3);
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
  const row = ui.locator('.identity-button').filter({ hasText: '重置卡 7' });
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
    if (theme === 'light') await take(page, 'r8-dot-tooltip-' + (el === row ? 'row' : 'track'), false);
  }
  assert.ok(await ui.locator('.identity-button:not(:has(.card-dots))').count());
  await page.mouse.move(0, 0);
  const name = 'r8-dots-4x-' + theme + '.png';
  const mark = row.locator('.mark');
  await mark.evaluate(el => { el.style.zoom = '4'; });
  try { await mark.screenshot({ path: target(name) }); }
  finally { await mark.evaluate(el => el.style.removeProperty('zoom')); }
  filenames.push(name);
  if (theme === 'light') {
    await row.locator('.card-dot').last().click();
    const details = ui.locator('.account-block:has(.identity-button[aria-expanded=true]) .details');
    await details.waitFor();
    const short = details.locator('.pace-list > div').filter({ hasText: '5小时' });
    assert.equal(await short.locator('.pace').count(), 0);
    assert.match(await short.innerText(), /按当前速度预计/);
    assert.equal(await details.locator('.pace-list').getByText('到期时间未知', { exact: false }).count(), 1);
    await fullHeight(page, frame, 1100);
    await page.mouse.move(0, 0);
    await take(page, 'r8-row-detail', false);
  }
}

async function fullHeight(page, frame, width) {
  const height = Math.ceil(await frame.evaluate(() => document.querySelector('main').getBoundingClientRect().bottom));
  await page.setViewportSize({ width, height });
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function checkGroups(page, frame) {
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
  await ui.locator('#popover label').filter({ hasText: '常用账号' }).locator('input').uncheck();
  await group.locator('.account').nth(1).waitFor({ state: 'detached' });
  await group.getByRole('button', { name: '删除分组' }).click();
  await ui.locator('#dialog [data-action=confirm-delete]').click();
  await views.locator('[data-value=auto][aria-pressed=true]').waitFor();
  await ui.locator('#privacy').click();
  await ui.locator('#privacy[aria-pressed=true]').waitFor();
  await assertPrivate(frame, true);
  assert.ok(await ui.locator('.identity-source').count());
}

try {
  const only = (process.env.USAGE_LEFT_SHOT_ONLY || 'single-5,lanes-15').split(',');
  for (const [name, count] of [['single-5', 5], ['lanes-15', 15], ['live', '\\d+']].filter(([name]) => only.includes(name))) {
    const live = name === 'live';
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
          const frame = await open(page, service, theme, count, live);
          await fullHeight(page, frame, width);
          await take(page, name + '-' + theme + '-' + width, false);
          if (name === 'single-5' && width === 1100) {
            if (theme === 'light') await checkSingle(page);
            await checkDots(page, frame, theme);
          }
        } finally { await page.close(); }
      }
      if (name === 'lanes-15') {
        const page = await browser.newPage({ viewport: { width: 1100, height: 840 }, reducedMotion: 'reduce' });
        page.on('pageerror', error => runtimeErrors.push(error.message));
        try { await checkGroups(page, await open(page, service, 'light', count)); }
        finally { await page.close(); }
      }
    } finally { await service.close(); }
  }
  assert.deepEqual(runtimeErrors, []);
  console.log('已检查 ' + markerHits + ' 个轨道标记，保存 ' + filenames.length + ' 张截图');
} finally { await browser.close(); }
