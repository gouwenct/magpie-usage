import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGateway } from '../lib/sources/gateway.mjs';
import { norm, safeText } from '../lib/core/dedupe.mjs';

const [directory] = process.argv.slice(2);
if (!directory) throw new Error('用法：verify-live.mjs <Magpie 数据目录>');
const url = 'http://127.0.0.1:3497';
const gateway = createGateway();
const alreadyRunning = await fetch(url + '/api/ping', { signal: AbortSignal.timeout(600) }).then(() => true).catch(() => false);
if (alreadyRunning) throw new Error('验证需要空闲的 3497 端口');
const child = spawn(process.execPath, [fileURLToPath(new URL('../serve.mjs', import.meta.url)), '--port', '3497', '--config', directory, '--read-only'],
  { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
const exited = once(child, 'exit');
const start = performance.now();
const skips = new Map();
const skip = reason => skips.set(reason, (skips.get(reason) || 0) + 1);
const compareKey = w => norm(w.name) + '|' + norm(w.unit);
try {
  const [line] = await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('服务进程提前退出'); })]);
  assert.match(line.toString(), /127.0.0.1:3497/);
  const boundMs = Math.round(performance.now() - start);
  const page = await new Promise((resolve, reject) => get(url, { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' } }, res => {
    res.setEncoding('utf8');
    let html = '';
    res.on('data', part => { html += part; });
    res.on('end', () => resolve(html));
    res.on('error', reject);
  }).on('error', reject));
  const key = page.match(/name="usage-left-key" content="([^"]+)"/)?.[1];
  if (!key) throw new Error('未取得页面口令');
  const headers = { 'x-usage-left-key': key, Origin: 'null' };
  const presence = await fetch(url + '/api/presence', { headers, method: 'POST', body: JSON.stringify({ client: 'verify-live', state: 'active' }) });
  assert.equal(presence.status, 200);
  const { data: directoryRows } = await gateway.accounts();
  const settings = await readFile(join(directory, 'settings.json'), 'utf8').then(JSON.parse).catch(() => null);
  const canReport = Boolean(settings && settings.quotaReads !== 'asked');
  const needsReport = canReport && directoryRows.some(a => a.kind === 'key' && a.on && /magpie|remote/.test(a.provider));
  let snapshot;
  for (let i = 0; i < 80; i++) {
    snapshot = await fetch(url + '/api/snapshot', { headers }).then(r => r.json());
    const { sources } = snapshot.health;
    if (sources?.accounts?.ok && sources?.quotas?.ok && sources?.quotaHistoryFile?.ok &&
        (!needsReport || sources.report?.status === 'success' || sources.report?.status === 'partial')) break;
    await sleep(125);
  }
  const { accounts } = snapshot;
  assert.equal(new Set(accounts.map(a => a.key)).size, accounts.length, '出现重复展示键');
  const accountFor = raw => accounts.filter(a => a.pins.includes(safeText(raw.pin)));
  const matchedKeys = new Set();
  for (const raw of directoryRows) {
    const matches = accountFor(raw);
    assert.equal(matches.length, 1, '每个目录 pin 应恰好映射到一个产品账号');
    assert.equal(matches[0].on, raw.on, '开启状态不一致');
    matchedKeys.add(matches[0].key);
    if (raw.user?.includes('@')) assert.ok(/\*{3}[^@\s]*@/.test(matches[0].identityMasked || '') &&
      matches[0].identityMasked !== raw.user, '邮箱应同时提供隐私打码用的部分打码形式');
    if (!raw.on && matches[0].windows.length) assert.ok(matches[0].freshness.status === 'off' &&
      matches[0].windows.some(w => Number.isFinite(Date.parse(w.readAt))), '已关闭账号应保留旧读数和关闭原因');
  }
  for (const extra of accounts.filter(a => !matchedKeys.has(a.key))) {
    assert.ok(extra.pending || extra.windows.some(w => w.source === 'file'), '出现无法由目录或本机底板解释的账号');
    skip(extra.pending ? '额外待匹配 Key 卡' : '仅本机底板账号');
  }
  const { data: kept } = await gateway.quotas();
  const report = needsReport ? (await gateway.report()).data.filter(c => c.provider.endsWith('/~keys')) : [];
  if (!needsReport) skip(canReport ? '目录没有开启的远端 Key' : '设置暂停自动普通额度报告');
  const expected = new Map();
  const remote = new Set();
  const remoteWindows = [];
  for (const card of [...kept, ...report]) {
    if (card.error && !card.windows?.length) { skip('上游卡无有效读数'); continue; }
    const keyCard = card.provider.endsWith('/~keys') || ['balance', 'key'].includes(card.kind);
    const provider = card.provider.replace(/\/~keys$/, '');
    const owners = directoryRows.filter(a => a.provider === provider && (card.id || card.pin
      ? card.id === a.id || card.pin === a.pin
      : keyCard ? norm(a.label) === norm(card.user) : norm(a.user) === norm(card.user)));
    if (owners.length !== 1) { skip('上游卡没有唯一目录身份'); continue; }
    const [account] = accountFor(owners[0]);
    const windows = expected.get(account.key) || new Map();
    for (const w of card.windows || []) {
      if (w.text || w.aside) { skip('辅助窗口'); continue; }
      windows.set(compareKey(w), { w, card });
      if (keyCard && /week/i.test(w.name)) remote.add(account.key);
    }
    expected.set(account.key, windows);
  }
  if (needsReport) assert.ok(remote.size && ['success', 'partial'].includes(snapshot.health.sources.report?.status), '普通报告应为远端 Key 提供周额度');
  let compared = 0;
  for (const account of accounts) {
    const wanted = expected.get(account.key) || new Map();
    const actual = new Map(account.windows.map(w => [compareKey(w), w]));
    assert.equal(actual.size, account.windows.length, '账号有重复窗口');
    for (const [key, { w, card }] of wanted) {
      const copy = actual.get(key);
      assert.ok(copy, '插件缺少上游额度窗口');
      if (!copy.readAt || Date.parse(copy.readAt) !== Date.parse(w.readAt || card.readAt)) {
        skip('报告与快照的原读数时刻不同');
        continue;
      }
      if (w.unlimited) assert.equal(copy.kind, 'unlimited');
      else if (w.balance != null && !(w.limit > 0)) assert.equal(copy.remainingPct, undefined);
      else if (w.remaining != null || w.used != null) assert.equal(copy.remainingPct, Math.max(0, Math.min(100, w.remaining ?? 100 - w.used)));
      if (w.limit > 0 && (w.amount != null || w.used === 0) && w.balance == null) assert.equal(copy.amount, Math.max(0, w.limit - (w.amount || 0)));
      if (w.resetsAt) assert.equal(Date.parse(copy.resetsAt), Date.parse(w.resetsAt));
      compared++;
      if (remote.has(account.key) && /week/i.test(w.name)) remoteWindows.push({ unit: w.unit, remainingPct: copy.remainingPct,
        remainingAmount: copy.amount, limit: copy.limit });
    }
    for (const [key, w] of actual) {
      if (wanted.has(key)) continue;
      assert.ok(['file', 'gateway'].includes(w.source) && w.readAt || account.pending, '出现无法解释的额外窗口');
      skip(w.source === 'file' ? '本机底板保留窗' : '历史回填或较早云端窗口');
    }
  }
  assert.ok(compared > 0, '没有比对到相同读数时刻的有效窗口');
  console.log(JSON.stringify({ boundMs, readyMs: Math.round(performance.now() - start), directoryCount: directoryRows.length,
    accountCount: accounts.length, comparedWindows: compared, remoteWeeklyAccounts: remote.size, remoteWindows, skipped: Object.fromEntries(skips),
    accounts: accounts.map(a => ({ provider: a.providers[0], freshness: a.freshness.status, windows: a.windows.length,
      sources: [...new Set(a.windows.map(w => w.source))] })) }, null, 2));
} finally {
  child.kill();
  await exited;
}




