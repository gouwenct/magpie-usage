
export function retryURL(href) {
  const url = new URL(href);
  const raw = url.searchParams.get('_rc');
  const count = /^[0-9]+$/.test(raw || '') ? Number(raw) : 0;
  if (count >= 2) return;
  url.searchParams.set('_rc', String(count + 1));
  url.searchParams.set('_', String(Date.now()));
  return url.href;
}

// 入口页 boot.js 放在地址 # 后面的返回地址。只认本机 Magpie 的插件页，其它一律不跳。
export function homeURL(href) {
  try {
    const url = new URL(new URLSearchParams(new URL(href).hash.slice(1)).get('home'));
    if (/^(?:https?|wails):$/.test(url.protocol) && ['wails.localhost', 'localhost', '127.0.0.1'].includes(url.hostname) &&
      url.pathname.startsWith('/_magpie/plugin/')) return url.href;
  } catch { /* 没有返回地址 */ }
}

export function connect({ handlers, failed, restarted }) {
  const key = document.querySelector('meta[name=usage-left-key]').content;
  const client = Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('');
  let bootId, stopped = false, visibility = new URLSearchParams(location.search).get('visible') !== '0';
  let focus = true, lastInput = Date.now(), alive = 0, retry = 0, downSince, stream, lastReport = '';
  function recover() {
    if (stopped) return;
    stopped = true;
    stream?.abort();
    const target = retryURL(location.href);
    if (target) location.replace(target);
    else restarted(() => {
      const url = new URL(location.href);
      url.searchParams.delete('_rc');
      url.searchParams.set('_', String(Date.now()));
      location.replace(url.href);
    });
  }
  async function api(path, options = {}) {
    const headers = { ...options.headers, 'x-usage-left-key': key };
    if (options.body) headers['content-type'] = 'application/json';
    const response = await fetch('api/' + path, { ...options, headers, credentials: 'omit', cache: 'no-store' });
    if (response.status === 401) recover();
    if (!response.ok) throw new Error('本地服务 HTTP ' + response.status);
    return response;
  }
  function observe(value) {
    if (value.bootId && bootId && value.bootId !== bootId) recover();
    bootId ||= value.bootId;
  }
  async function loop() {
    while (!stopped) {
      try {
        if (retry && bootId) {
          const ping = await fetch('api/ping', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(4000) });
          const value = ping.ok ? await ping.json() : undefined;
          // 换端口后，旧端口可能已被别的程序占用。
          if (value?.service !== 'magpie-usage-left') throw new Error('不是本插件的服务');
          observe(value);
          if (stopped) return;
        }
        stream = new AbortController();
        const response = await api('stream?client=' + client, { signal: stream.signal });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        let received = false;
        try {
          while (!stopped) {
            const result = await reader.read();
            if (result.done) break;
            alive = Date.now();
            pending += decoder.decode(result.value, { stream: true });
            for (let split; (split = pending.indexOf('\n\n')) !== -1;) {
              const block = pending.slice(0, split);
              pending = pending.slice(split + 2);
              const event = block.split('\n').find(s => s.startsWith('event: '))?.slice(7);
              const raw = block.split('\n').filter(s => s.startsWith('data: ')).map(s => s.slice(6)).join('\n');
              if (event && raw) {
                const value = JSON.parse(raw);
                observe(value);
                if (!stopped) handlers[event]?.(value);
                if (!received) {
                  received = true;
                  retry = 0;
                  downSince = undefined;
                  failed(false);
                  report(true);
                }
              }
            }
          }
        } finally { await reader.cancel().catch(() => {}); }
      } catch { /* 断开后退避重连 */ }
      if (stopped) return;
      failed(true);
      downSince ??= Date.now();
      // 插件重启只断几秒；断这么久多半是端口换了或服务没起来，回入口页会重新读端口，并让 Magpie 启动服务。
      const home = retry >= 4 && Date.now() - downSince >= 30000 && homeURL(location.href);
      if (home) {
        stopped = true;
        return location.replace(home.split('#')[0] + '#from=' + location.port);
      }
      await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 10000][Math.min(retry++, 3)]));
    }
  }
  function report(force = false) {
    if (stopped) return;
    const state = !visibility || document.hidden ? 'hidden' : !focus || Date.now() - lastInput >= 180000 ? 'idle' : 'active';
    if (!force && state === lastReport) return;
    lastReport = state;
    void api('presence', { method: 'POST', body: JSON.stringify({ state, client }), keepalive: true }).catch(() => {});
  }
  function input() { lastInput = Date.now(); focus = true; report(); }
  window.addEventListener('message', event => {
    if (event.source !== parent || event.data?.magpie !== 1) return;
    if (event.data.event === 'visibility') {
      const before = visibility;
      visibility = event.data.data?.visible !== false;
      if (!before && visibility) input();
      report();
    }
    if (event.data.event === 'theme') handlers.theme?.(event.data.data);
  });
  for (const event of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.addEventListener(event, input, { passive: true });
  window.addEventListener('focus', input);
  window.addEventListener('blur', () => { focus = false; report(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && document.hasFocus()) input();
    report();
  });
  setInterval(() => { report(); if (alive && Date.now() - alive > 38000) { alive = 0; stream?.abort(); } }, 5000);
  setInterval(() => report(true), 25000);
  void loop();
  return {
    get: path => api(path).then(r => r.json()),
    put: (path, value) => api(path, { method: 'PUT', body: JSON.stringify(value) }).then(r => r.json()),
    post: (path, value = {}) => api(path, { method: 'POST', body: JSON.stringify(value) }).then(r => r.json()),
    observe
  };
}
