export function gatewayBase(env = process.env) {
  const value = env.MAGPIE_ADDR || env.MAGPIE_GATEWAY || '127.0.0.1:3425';
  try { return new URL(/^https?:\/\//i.test(value) ? value : 'http://' + value).origin; }
  catch { return 'http://127.0.0.1:3425'; }
}
export function createGateway({ base = gatewayBase(), request = fetch } = {}) {
  async function read(path, method = 'GET') {
    let response;
    try {
      response = await request(base + '/v1/magpie/' + path, { method, signal: AbortSignal.timeout(8000), redirect: 'error' });
    } catch {
      throw Object.assign(new Error(method === 'POST' ? '刷新结果未确认，已重新检查保留读数' : 'Magpie 网关请求失败或超时'),
        { unconfirmed: method === 'POST' });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Magpie 网关 HTTP ' + response.status);
    }
    if (method === 'POST') {
      await response.body?.cancel().catch(() => {});
      return;
    }
    try { return await response.json(); }
    catch { throw new Error('Magpie 网关返回了无效 JSON'); }
  }
  return {
    quotas: () => read('quotas?kept=1'),
    report: () => read('quotas'),
    accounts: () => read('accounts'),
    history: () => read('quotas/history'),
    usage: (limit = 200, offset = 0) => read('usage/requests?' + new URLSearchParams({ limit, offset })),
    refresh: target => read('quotas/refresh' + (target ? '?' + new URLSearchParams(target) : ''), 'POST')
  };
}

