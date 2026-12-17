import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { norm } from '../core/dedupe.mjs';
import { clamp, iso, number } from '../core/periods.mjs';
import { termDate } from '../core/subscription.mjs';
import { createGuard, failed, jwtClaims, skipped } from './direct-http.mjs';

// 本机 Codex CLI 直读：~/.codex/auth.json（auth_mode=chatgpt）里的 access_token 与 account_id，
// GET chatgpt.com/backend-api/wham/usage（与 Cindy 相同的端点）。只读，不刷新令牌、不写回 auth.json。
const URL_USAGE = 'https://chatgpt.com/backend-api/wham/usage';

function windowName(seconds) {
  const s = number(seconds);
  if (!s) return;
  if (Math.abs(s - 18000) <= 1800) return '5 hours';
  if (Math.abs(s - 604800) <= 43200) return '7 days';
  if (Math.abs(s - 86400) <= 7200) return 'daily';
  return s % 86400 === 0 ? s / 86400 + ' days' : Math.round(s / 3600) + ' hours';
}
function parseLimit(raw, now, scope) {
  if (!raw || typeof raw !== 'object') return;
  const used = number(raw.used_percent);
  const name = windowName(raw.limit_window_seconds);
  if (used == null || !name) return;
  const resetsAt = iso(number(raw.reset_at)) || (number(raw.reset_after_seconds) != null ? iso(now + number(raw.reset_after_seconds) * 1000) : undefined);
  return { name: scope ? name + ' (' + scope + ')' : name, used: clamp(used), resetsAt, span: number(raw.limit_window_seconds),
    scope: scope ? { model: scope } : undefined };
}
export function parseCodexUsage(raw = {}, now = Date.now()) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const windows = [];
  const add = w => { if (w && !windows.some(x => x.name === w.name)) windows.push(w); };
  add(parseLimit(raw.rate_limit?.primary_window, now));
  add(parseLimit(raw.rate_limit?.secondary_window, now));
  for (const extra of Array.isArray(raw.additional_rate_limits) ? raw.additional_rate_limits : []) {
    const scope = [extra?.limit_name, extra?.metered_feature, extra?.model].find(v => typeof v === 'string' && v.trim());
    if (!scope) continue;
    add(parseLimit(extra.rate_limit?.primary_window, now, scope.trim()));
    add(parseLimit(extra.rate_limit?.secondary_window, now, scope.trim()));
  }
  const credits = raw.credits;
  if (credits?.unlimited === true) windows.push({ name: 'Credits', unlimited: true });
  else if (credits?.has_credits === true && number(credits.balance) != null) {
    windows.push({ name: 'Credits', kind: 'balance', balance: number(credits.balance), unit: 'credits', display: String(number(credits.balance)) });
  }
  const count = number(raw.rate_limit_reset_credits?.available_count);
  return { windows, plan: typeof raw.plan_type === 'string' ? raw.plan_type : undefined, email: raw.email,
    resets: count >= 0 ? { count } : undefined };
}

export function createCodexLocal({ home = homedir(), request = fetch, read = readFile } = {}) {
  const guard = createGuard('Codex');
  async function auth() {
    try { return JSON.parse(await read(join(home, '.codex', 'auth.json'), 'utf8')); } catch { return undefined; }
  }
  const emailOf = value => {
    const tokens = value?.tokens || {};
    const email = jwtClaims(tokens.id_token)?.email || jwtClaims(tokens.access_token)?.['https://api.openai.com/profile']?.email;
    return typeof email === 'string' && email ? email : undefined;
  };
  async function email() {
    const value = await auth();
    return value?.auth_mode === 'chatgpt' || value?.tokens ? emailOf(value) : undefined;
  }
  // 登录信息里的订阅有效期。OpenAI 隔一阵才更新，可能还是上个月的日期。
  async function term() {
    const value = await auth();
    return { email: value && emailOf(value), until: termDate(jwtClaims(value?.tokens?.id_token)?.['https://api.openai.com/auth']?.chatgpt_subscription_active_until) };
  }

  async function usage(now, authorize = async () => true) {
    const value = await auth();
    const token = value?.tokens?.access_token, account = value?.tokens?.account_id;
    if (value?.auth_mode && value.auth_mode !== 'chatgpt') return skipped('Codex 未使用 ChatGPT 登录，无法直读订阅额度');
    if (typeof token !== 'string' || !token || typeof account !== 'string' || !account) return skipped(guard.missing);
    const exp = number(jwtClaims(token)?.exp);
    if (exp != null && exp * 1000 <= now) return skipped(guard.expired);
    const blocked = guard.check(now, token);
    if (blocked) return blocked;
    const expected = emailOf(value);
    if (!await authorize()) return skipped('本机登录或账号已变化，请重新确认');
    const { json, result } = await guard.send(request, URL_USAGE, {
      headers: { Authorization: 'Bearer ' + token, 'ChatGPT-Account-Id': account, Accept: 'application/json' }
    }, now, token);
    if (result) return result;
    const parsed = parseCodexUsage(json, now);
    if (parsed.email && expected && norm(parsed.email) !== norm(expected)) return failed('本机 Codex 返回的账号与登录不一致');
    if (!parsed.windows.length) return failed('本机直读返回暂无额度窗口');
    guard.accepted();
    return { status: 'success', windows: parsed.windows, resets: parsed.resets, lastAt: iso(now) };
  }
  return { email, term, usage };
}
