import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../core/dedupe.mjs';
import { clamp, iso, number, time } from '../core/periods.mjs';
import { termDate } from '../core/subscription.mjs';

const expiryMessage = '本机登录已过期，打开 Claude Code 即可恢复';
const fraction = value => value <= 1 ? value * 100 : value;
function parseWindow(raw, name, model) {
  const explicitPct = number(raw?.percent);
  const utilization = number(raw?.utilization);
  if (explicitPct == null && utilization == null) return;
  return { name, used: clamp(explicitPct ?? fraction(utilization)), resetsAt: iso(raw.resets_at ?? raw.resetsAt),
    scope: model ? { model } : undefined };
}
export function parseClaudeUsage(raw = {}) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const windows = new Map();
  const add = window => { if (window && !windows.has(window.name.toLowerCase())) windows.set(window.name.toLowerCase(), window); };
  for (const entry of Array.isArray(raw.limits) ? raw.limits : []) {
    if (!entry || typeof entry !== 'object') continue;
    const model = entry.scope?.model?.display_name || entry.scope?.model?.id || entry.scope?.model;
    if (entry.kind === 'session') add(parseWindow(entry, '5 hours'));
    if (entry.kind === 'weekly_all') add(parseWindow(entry, '7 days'));
    if (entry.kind === 'weekly_scoped' && typeof model === 'string' && model) add(parseWindow(entry, '7 days (' + model + ')', model));
  }
  add(parseWindow(raw.five_hour, '5 hours'));
  add(parseWindow(raw.seven_day, '7 days'));
  for (const model of ['Opus', 'Sonnet', 'Fable']) {
    if (![...windows.values()].some(w => w.scope?.model?.toLowerCase().includes(model.toLowerCase()))) {
      add(parseWindow(raw['seven_day_' + model.toLowerCase()], '7 days (' + model + ')', model));
    }
  }
  const extra = raw.extra_usage;
  if (extra?.is_enabled === true) {
    const limit = number(extra.monthly_limit), used = number(extra.used_credits);
    const amount = limit != null && used != null ? Math.max(0, limit - used) : undefined;
    const extraWindow = parseWindow(extra, 'Monthly extra usage');
    if (extraWindow || amount != null) add({ name: 'Monthly extra usage', ...extraWindow, kind: 'credit', limit, remainingAmount: amount, amountUsed: used, unit: 'credits' });
  }
  return [...windows.values()];
}

export function createClaudeLocal({ home = homedir(), request = fetch, read = readFile } = {}) {
  let rejectedDigest, nextAllowed = 0;
  const json = async path => JSON.parse(await read(join(home, ...path), 'utf8'));
  // Claude 不提供到期日，只有订阅创建时间。
  async function term() {
    try {
      const { emailAddress, subscriptionCreatedAt } = (await json(['.claude.json'])).oauthAccount || {};
      return { email: typeof emailAddress === 'string' ? emailAddress : undefined, created: termDate(subscriptionCreatedAt) };
    } catch { return {}; }
  }
  const email = async () => (await term()).email;

  async function usage(now, authorize = async () => true) {
    const skipped = (error, nextAllowed) => ({ status: 'skipped', error, nextAllowed });
    const failed = (error, nextAllowed) => ({ status: 'failed', error, nextAllowed });
    if (now < nextAllowed) return skipped('本机直读已限流，30 分钟后重试', nextAllowed);
    let accessToken, expiresAt;
    try { ({ accessToken, expiresAt } = (await json(['.claude', '.credentials.json'])).claudeAiOauth || {}); }
    catch { return skipped('未找到本机 Claude Code 登录凭据'); }
    if (typeof accessToken !== 'string' || !accessToken) return skipped('未找到本机 Claude Code 登录凭据');
    const expiry = typeof expiresAt === 'number' || typeof expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/i.test(expiresAt)
      ? time(expiresAt) : NaN;
    if (!Number.isFinite(expiry) || expiry <= now) return skipped(expiryMessage);
    const tokenDigest = digest(accessToken);
    if (tokenDigest === rejectedDigest) return skipped('本机登录被拒绝，打开 Claude Code 恢复登录');
    if (!await authorize()) return skipped('本机登录或账号已变化，请重新确认');
    try {
      const response = await request('https://api.anthropic.com/api/oauth/usage', {
        headers: { Authorization: 'Bearer ' + accessToken, 'anthropic-beta': 'oauth-2025-04-20' },
        signal: AbortSignal.timeout(10000), redirect: 'error'
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          rejectedDigest = tokenDigest;
          return failed('本机登录被拒绝，打开 Claude Code 恢复登录');
        }
        if (response.status === 429) {
          nextAllowed = now + 1800000;
          return failed('本机直读已限流，30 分钟后重试', nextAllowed);
        }
        return failed('本机直读 HTTP ' + response.status);
      }
      const windows = parseClaudeUsage(await response.json());
      if (!windows.length) return failed('本机直读返回暂无额度窗口');
      rejectedDigest = undefined;
      return { status: 'success', windows, lastAt: iso(now) };
    } catch { return failed('本机直读请求失败或超时'); }
  }
  return { email, term, usage };
}



