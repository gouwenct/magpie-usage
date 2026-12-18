
(async () => {
  const bridge = window.magpie;
  const message = document.querySelector('#message');
  const retry = document.querySelector('#retry');
  const bounded = promise => Promise.race([promise, new Promise(resolve => setTimeout(resolve, 1500))]);
  let theme, port = 3537;
  try {
    theme = await bounded(bridge?.ready);
    const options = await bounded(bridge?.options?.get?.());
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value <= 65535) port = value;
  } catch { /* 使用默认端口 */ }
  const address = /^https?:\/\//i.test(bridge?.service || '') ? bridge.service : 'http://127.0.0.1:' + port + '/';
  const url = new URL(address);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  url.searchParams.set('theme', theme?.dark ? 'dark' : 'light');
  url.searchParams.set('lang', theme?.lang || 'zh-CN');
  url.searchParams.set('_', String(Date.now()));
  if (theme?.tokens && typeof theme.tokens === 'object') {
    const bytes = new TextEncoder().encode(JSON.stringify(theme.tokens));
    url.searchParams.set('tokens', btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')));
  }
  url.searchParams.set('visible', bridge?.visible === false ? '0' : '1');
  function connect() {
    retry.hidden = true;
    message.textContent = '正在连接本地服务…';
    setTimeout(() => {
      message.textContent = '本地服务未运行（127.0.0.1:' + port + '）。端口被占用时可修改插件 port 选项。';
      retry.hidden = false;
    }, 5000);
    location.replace(url.href);
  }
  retry.addEventListener('click', connect);
  connect();
})();
