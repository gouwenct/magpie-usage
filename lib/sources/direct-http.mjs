import { digest } from '../core/dedupe.mjs';

// 本机直读共用的只读请求守卫：401/403 记住令牌摘要直到令牌变化，429 退避 30 分钟，超时 10 秒。
// 令牌只在内存里用于请求头和摘要比较，不写日志、不进入返回值。
export const BACKOFF = 1800000;
export const skipped = (error, nextAllowed) => ({ status: 'skipped', error, nextAllowed });
export const failed = (error, nextAllowed) => ({ status: 'failed', error, nextAllowed });

export function jwtClaims(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return undefined;
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? value : undefined;
  } catch { return undefined; }
}

export function createGuard(app) {
  const rejected = `本机登录被拒绝，打开 ${app} 恢复登录`;
  const limited = '本机直读已限流，30 分钟后重试';
  let rejectedDigest, nextAllowed = 0;
  return {
    expired: `本机登录已过期，打开 ${app} 即可恢复`,
    missing: `未找到本机 ${app} 登录凭据`,
    // 请求前检查：限流期与已被拒绝的同一令牌都不外发。
    check(now, token) {
      if (now < nextAllowed) return skipped(limited, nextAllowed);
      if (digest(token) === rejectedDigest) return skipped(rejected);
    },
    async send(request, url, init, now, token) {
      let response;
      try {
        response = await request(url, { ...init, signal: AbortSignal.timeout(10000), redirect: 'error' });
      } catch { return { result: failed('本机直读请求失败或超时') }; }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          rejectedDigest = digest(token);
          return { result: failed(rejected) };
        }
        if (response.status === 429) {
          nextAllowed = now + BACKOFF;
          return { result: failed(limited, nextAllowed) };
        }
        return { result: failed('本机直读 HTTP ' + response.status) };
      }
      try { return { json: await response.json() }; }
      catch { return { result: failed('本机直读返回无法解析') }; }
    },
    accepted() { rejectedDigest = undefined; }
  };
}
