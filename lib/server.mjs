import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { createEngine } from './engine.mjs';
import { readFixture } from './fixture.mjs';
import { configDirectory } from './sources/files.mjs';

export const DEFAULT_PORT = 3497;
const service = 'magpie-usage-left';
export const BUILD = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const ui = new URL('../ui/', import.meta.url);
const core = new URL('./core/', import.meta.url);
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', svg: 'image/svg+xml' };
const json = mime.json;
const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'";
const presenceStates = new Set(['active', 'idle', 'hidden']);

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262144) throw Object.assign(new Error('请求内容过大'), { status: 413 });
    chunks.push(chunk);
  }
  try { return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw Object.assign(new Error('无效 JSON'), { status: 400 }); }
}
function staticFile(pathname) {
  if (pathname === '/' || pathname === '/index.html') return new URL('index.html', ui);
  if (/^\/core\/(track|pace|periods|vendors|presentation|subscription)\.mjs$/.test(pathname)) return new URL(pathname.split('/').at(-1), core);
  if (/^\/(?:[a-z-]+\.(?:js|css)|logos\/[a-z-]+\.(?:svg|json))$/.test(pathname)) return new URL(pathname.slice(1), ui);
}

export async function startServer({ port = DEFAULT_PORT, directory: inputDirectory, config, fixture: fixturePath, stateDir, readOnly = false, gateway, claude, direct } = {}) {
  const selected = port == null || port === '' ? NaN : Number(port);
  const target = Number.isInteger(selected) && selected >= 0 && selected < 65536 ? selected : DEFAULT_PORT;
  const directory = config ? resolve(config) : configDirectory(inputDirectory);
  const fixture = await readFixture(fixturePath, Date.now());
  const dataDir = readOnly ? undefined : stateDir ? resolve(stateDir) : fixture ? undefined : join(directory, service);
  const bootId = randomUUID();
  const key = randomBytes(24).toString('base64url');
  const keyBuffer = Buffer.from(key);
  let actualPort = target, stopped = false, takeover, pulse, started = false, anonymous = 0;
  const clients = new Map();
  const streams = new Set();
  const makeEngine = () => createEngine({ directory, stateDir: dataDir, fixture, readOnly, bootId, build: BUILD, emit: broadcast, gateway, claude, direct });
  let engine = makeEngine();

  function broadcast(event, value) {
    if (!streams.size) return;
    const message = 'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n';
    for (const client of streams) {
      if (client.response.writableLength > 1024 * 1024) client.response.destroy();
      else client.response.write(message);
    }
  }
  function updateMode() {
    const now = performance.now();
    for (const [id, client] of clients) if (now - client.at > 75000) clients.delete(id);
    const states = [...clients.values()];
    engine.updateMode(states.some(c => c.state === 'active') ? 'active' : states.some(c => c.state === 'idle') ? 'idle' :
      states.length ? 'hidden' : streams.size ? 'idle' : 'none');
  }
  function ping() {
    return { ok: true, service, build: BUILD, bootId, port: actualPort };
  }
  function cors(req) {
    return req.headers.origin === undefined ? { vary: 'Origin' }
      : { vary: 'Origin', 'access-control-allow-origin': 'null' };
  }
  function send(res, code, data, type = json, headers = {}) {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
    res.end(type === json && !Buffer.isBuffer(data) ? JSON.stringify(data) : data);
  }
  const server = createServer(async (req, res) => {
    const headers = req.headers;
    const localhost = 'localhost:' + actualPort;
    const loopback = '127.0.0.1:' + actualPort;
    if (![localhost, loopback].includes(String(headers.host || '').toLowerCase())) return send(res, 403, { error: 'invalid host' });
    if (headers.origin !== undefined && !['null', 'http://' + localhost, 'http://' + loopback].includes(headers.origin)) {
      return send(res, 403, { error: 'invalid origin' });
    }
    const cc = cors(req);
    try {
      const url = new URL(req.url || '/', 'http://' + loopback);
      const path = url.pathname;
      if (req.method === 'OPTIONS' && path.startsWith('/api/')) {
        res.writeHead(204, { ...cc, 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
          'access-control-allow-headers': 'content-type, x-usage-left-key', 'access-control-max-age': '600' });
        return res.end();
      }
      if (path === '/api/ping' && req.method === 'GET') return send(res, 200, ping(), json, cc);
      if (path.startsWith('/api/')) {
        const supplied = Buffer.from(String(headers['x-usage-left-key'] || ''));
        if (supplied.length !== keyBuffer.length || !timingSafeEqual(supplied, keyBuffer)) return send(res, 401, { error: 'unauthorized' }, json, cc);
        if (path === '/api/snapshot' && req.method === 'GET') return send(res, 200, engine.snapshot(), json, cc);
        if (path === '/api/config' && req.method === 'GET') return send(res, 200, engine.config(), json, cc);
        if (path === '/api/config' && req.method === 'PUT') return send(res, 200, await engine.setConfig(await body(req)), json, cc);
        if (path === '/api/refresh' && req.method === 'POST') {
          return send(res, 200, engine.refresh(await body(req)), json, cc);
        }
        if (path === '/api/presence' && req.method === 'POST') {
          const { state, client } = await body(req) || {};
          if (!presenceStates.has(state)) return send(res, 400, { error: 'invalid presence' }, json, cc);
          const id = typeof client === 'string' && /^[a-z0-9-]{1,64}$/i.test(client) ? client : 'default';
          if (clients.size >= 256 && !clients.has(id)) clients.delete(clients.keys().next().value);
          clients.set(id, { state, at: performance.now() });
          updateMode();
          return send(res, 200, { ok: true }, json, cc);
        }
        if (path === '/api/stream' && req.method === 'GET') {
          const id = url.searchParams.get('client') || 'anon-' + (++anonymous);
          const client = { id, response: res };
          streams.add(client);
          res.on('close', () => {
            streams.delete(client);
            if (![...streams].some(c => c.id === id)) clients.delete(id);
            updateMode();
          });
          res.writeHead(200, { ...cc, 'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' });
          res.write('event: snapshot\ndata: ' + JSON.stringify(engine.snapshot()) + '\n\n');
          updateMode();
          return;
        }
        return send(res, 404, { error: 'not found' }, json, cc);
      }
      const file = req.method === 'GET' ? staticFile(path) : undefined;
      if (!file) return send(res, 404, { error: 'not found' });
      const ext = file.pathname.split('.').at(-1);
      if (ext === 'html') {
        const nav = headers['sec-fetch-mode'] === 'navigate' && [undefined, 'document', 'iframe'].includes(headers['sec-fetch-dest']);
        const localClient = !headers['sec-fetch-mode'] && headers.origin === undefined && !headers['sec-fetch-dest'] &&
          String(headers.accept || '').split(',').some(type => type.trim().split(';')[0] === 'text/html');
        if (!nav && !localClient) return send(res, 403, { error: 'navigation required' });
        const page = await readFile(file, 'utf8');
        const html = page.replace('<head>', '<head>\n<meta name="usage-left-key" content="' + key + '">');
        return send(res, 200, html, mime.html, { 'content-security-policy': policy, 'referrer-policy': 'no-referrer' });
      }
      const asset = await readFile(file).catch(() => undefined);
      return asset ? send(res, 200, asset, mime[ext], cc) : send(res, 404, { error: 'not found' });
    } catch (error) {
      if (res.headersSent) return res.end();
      return send(res, error.status || 500, { error: error.status ? error.message : '本地服务处理失败' }, json, cc);
    }
  });
  function bind() {
    return new Promise((accept, reject) => {
      const onError = error => {
        server.off('listening', onListen);
        if (error.code === 'EADDRINUSE' || error.code === 'EACCES') accept(false);
        else reject(error);
      };
      const onListen = () => {
        server.off('error', onError);
        actualPort = server.address().port;
        accept(true);
      };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(target, '127.0.0.1');
    });
  }
  function activate() {
    if (stopped) {
      server.close();
      return;
    }
    setImmediate(() => {
      if (stopped) return;
      engine.start();
      started = true;
      let ticks = 0;
      pulse = setInterval(() => {
        updateMode();
        if (++ticks % 3 === 0 && streams.size) {
          broadcast('ping', { ...ping(), serverNow: new Date().toISOString() });
          broadcast('health', engine.snapshot().health);
        }
      }, 5000);
    });
  }
  const handle = {
    get port() { return actualPort; }, get listening() { return server.listening; }, reused: false, server,
    async close() {
      stopped = true;
      clearInterval(takeover);
      clearInterval(pulse);
      for (const stream of streams) stream.response.end();
      if (started) await engine.close();
      if (server.listening) await new Promise(done => {
        server.close(done);
        server.closeAllConnections?.();
      });
    }
  };
  const deadline = performance.now() + 3000;
  do {
    if (await bind()) {
      activate();
      return handle;
    }
    const prior = await fetch('http://127.0.0.1:' + target + '/api/ping', { signal: AbortSignal.timeout(400), redirect: 'error' })
      .then(async r => r.ok ? r.json() : null).catch(() => null);
    if (prior?.service === service && prior?.ok && prior?.port === target) {
      handle.reused = true;
      let pending = false;
      takeover = setInterval(async () => {
        if (pending || stopped) return;
        pending = true;
        try {
          if (await bind()) {
            clearInterval(takeover);
            handle.reused = false;
            engine = makeEngine();
            activate();
          }
        } catch { clearInterval(takeover); }
        finally { pending = false; }
      }, 1000);
      return handle;
    }
    if (performance.now() < deadline) await delay(150);
  } while (performance.now() < deadline);
  throw new Error('端口 ' + target + ' 被其它程序占用或无法绑定，请修改插件 port 选项');
}







