import { get } from 'node:http';
import plugin from '../index.mjs';

const [directory, port = '3497'] = process.argv.slice(2);
if (!directory) throw new Error('用法：smoke-host.mjs <Magpie 数据目录> [端口]');
process.env.USAGE_LEFT_READ_ONLY = '1';
const start = performance.now();
await plugin.server({ directory }, { port: Number(port) });
const listenMs = Math.round(performance.now() - start);
const base = 'http://127.0.0.1:' + port;
const ping = await fetch(base + '/api/ping').then(r => r.json());
const page = await new Promise((resolve, reject) => get(base, { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' } }, res => {
  res.setEncoding('utf8');
  let html = '';
  res.on('data', part => { html += part; });
  res.on('end', () => resolve(html));
  res.on('error', reject);
}).on('error', reject));
const key = page.match(/name="usage-left-key" content="([^"]+)"/)?.[1];
if (!key || ping.service !== plugin.id) throw new Error('模拟宿主启动失败');
const headers = { 'x-usage-left-key': key, Origin: 'null' };
await fetch(base + '/api/presence', { method: 'POST', headers, body: JSON.stringify({ client: 'bun-smoke', state: 'active' }) });
let snapshot;
const deadline = Date.now() + 10000;
do {
  snapshot = await fetch(base + '/api/snapshot', { headers }).then(r => r.json());
  if (snapshot.accounts?.length && !snapshot.health.loading && snapshot.health.directory === 'confirmed' &&
      (!snapshot.accounts.some(a => a.kind === 'key' && a.on === true && /magpie|remote/.test(a.providers[0])) ||
        snapshot.health.quotaReads === 'asked' || snapshot.health.sources.report?.status)) break;
  await new Promise(resolve => setTimeout(resolve, 150));
} while (Date.now() < deadline);
if (!snapshot.accounts?.length || snapshot.health.directory !== 'confirmed') throw new Error('模拟宿主未取得账号');
console.log(JSON.stringify({ runtime: process.versions.bun ? 'Bun ' + process.versions.bun : 'Node ' + process.versions.node,
  listening: ping.ok, listenMs, port: ping.port, accountCount: snapshot.accounts.length, remoteKeyWindows: snapshot.accounts.filter(a => a.kind === 'key').reduce((n, a) => n + a.windows.length, 0), firstReadMs: Math.round(performance.now() - start) }));
process.exit(0);



