import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { startServer } from '../lib/server.mjs';

test('活跃会话的 JSONL 新请求在 5 秒内经 SSE 更新，设置文件同步 prefs', { timeout: 14000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-left-stream-'));
  const initial = process.env.MAGPIE_ADDR;
  const gateway = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const body = req.url.endsWith('/accounts')
      ? { data: [{ provider: 'claude', id: 'demo', kind: 'account', pin: 'claude/demo', user: '{{EMAIL_demo}}', on: true }] }
      : { data: [], rows: [] };
    res.end(JSON.stringify(body));
  });
  let app;
  let response;
  let stream;
  try {
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    process.env.MAGPIE_ADDR = '127.0.0.1:' + gateway.address().port;
    const log = join(directory, 'usage.jsonl');
    const settings = join(directory, 'settings.json');
    await writeFile(log, '');
    await writeFile(settings, JSON.stringify({ quotaReads: 'asked', theme: 'light' }));
    app = await startServer({ config: directory, port: 0, readOnly: true, direct: {} });
    const url = 'http://127.0.0.1:' + app.port;
    const page = await new Promise((resolve, reject) => get(url + '/', { headers: { 'sec-fetch-mode': 'navigate' } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(body));
      res.on('error', reject);
    }).on('error', reject));
    const headers = { 'x-usage-left-key': page.match(/name="usage-left-key" content="([^"]+)"/)[1] };
    response = await fetch(url + '/api/stream?client=test', { headers, signal: AbortSignal.timeout(12000) });
    stream = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    async function event(predicate) {
      while (true) {
        const match = buffered.indexOf('\n\n');
        if (match >= 0) {
          const block = buffered.slice(0, match);
          buffered = buffered.slice(match + 2);
          const [event, data] = block.split('\n');
          const value = JSON.parse(data.slice(6));
          if (predicate(event.slice(7), value)) return value;
        } else {
          const { value, done } = await stream.read();
          if (done) throw new Error('SSE 提前结束');
          buffered += decoder.decode(value, { stream: true });
        }
      }
    }
    const presence = await fetch(url + '/api/presence', { headers, method: 'POST', body: JSON.stringify({ state: 'active', client: 'test' }) });
    assert.equal(presence.status, 200);
    await event((type, data) => type === 'snapshot' && data.accounts.length === 1);
    const start = performance.now();
    await appendFile(log, JSON.stringify({ t: new Date().toISOString(), provider: 'claude', providerAccount: 'claude/demo',
      model: 'claude-opus', rid: 'demo-stream', in: 360, out: 640, ms: 1000 }) + '\n');
    const next = await event((type, data) => type === 'speed' && data.totalTpm5 > 0);
    assert.equal(next.accounts[0].tpm5, 200);
    assert.ok(performance.now() - start < 5000);
    await writeFile(settings, JSON.stringify({ quotaReads: 'asked', theme: 'dark', textSize: 115, reduceMotion: true }));
    const prefs = await event((type, data) => type === 'prefs' && data.theme === 'dark');
    assert.equal(prefs.textSize, 115);
    assert.equal(prefs.reduceMotion, true);
  } finally {
    await stream?.cancel().catch(() => {});
    await app?.close();
    await new Promise(resolve => { gateway.close(resolve); gateway.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
    if (initial === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = initial;
  }
});



