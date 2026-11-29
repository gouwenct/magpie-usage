import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../core/dedupe.mjs';
import { clamp, iso, number, time } from '../core/periods.mjs';
import { createGuard, failed, skipped } from './direct-http.mjs';
import { readWindowsCredential } from './win-credential.mjs';

// 本机 Antigravity CLI（agy）直读：agy 用 go-keyring 把 Google 登录存在系统凭据库
// （服务 gemini、用户 antigravity；Windows 为通用凭据 gemini:antigravity），值为
// {"token":{access_token,expiry,…},"id_token_email":…}；无凭据库时存在 ~/.gemini/antigravity-cli/antigravity-oauth-token。
// 只用现有 access_token 调 cloudcode-pa 的 loadCodeAssist（取项目）与 retrieveUserQuotaSummary（额度池），
// 不刷新令牌、不写回凭据。
const BASE = 'https://cloudcode-pa.googleapis.com/v1internal:';
const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'antigravity/1.5 usage-left' };

const windowOf = (bucket, id, label) => {
  const value = String(bucket.window || '').toLowerCase() || (id + ' ' + label).toLowerCase();
  if (/^(5h|five[_ -]?hours?|session)$/.test(value) || !bucket.window && /5h|five[ _-]hour/.test(value)) return { name: '5 hours', span: 18000 };
  if (/^(weekly|week|7d|seven[_ -]?days?)$/.test(value) || !bucket.window && /weekly|week|7d/.test(value)) return { name: '7 days', span: 604800 };
  if (/^(daily|day|1d|24h)$/.test(value) || !bucket.window && /daily|1d/.test(value)) return { name: 'daily', span: 86400 };
  return { name: label || id };
};
const poolOf = group => String(group?.displayName || group?.display_name || group?.name || 'Quota').trim()
  .replace(/\s+models$/i, '').replace(/\s+and\s+/gi, ' & ');

// retrieveUserQuotaSummary → 每个额度池（Claude & GPT、Gemini…）各自的 5 小时 / 每周窗口。
export function parseAgyQuota(raw = {}) {
  const windows = [];
  const groups = (Array.isArray(raw?.groups) ? raw.groups : []).filter(g => g && typeof g === 'object');
  // 只有一个额度池时窗口不带池名，否则按池区分（"5小时 · Gemini"）。
  const several = new Set(groups.map(poolOf)).size > 1;
  for (const group of groups) {
    const pool = poolOf(group);
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) continue;
      const id = String(bucket.bucketId || bucket.bucket_id || bucket.id || '');
      const label = String(bucket.displayName || bucket.display_name || '');
      const fraction = number(bucket.remainingFraction ?? bucket.remaining_fraction ?? bucket.remaining?.remainingFraction);
      if (fraction == null || fraction < 0 || fraction > 1) continue;
      const { name, span } = windowOf(bucket, id, label);
      windows.push({ name: several ? name + ' (' + pool + ')' : name, used: clamp(Math.round((1 - fraction) * 1e6) / 1e4),
        resetsAt: iso(bucket.resetTime || bucket.reset_time), span, scope: several ? { pool } : undefined });
    }
  }
  return windows;
}

function parseStored(text) {
  let value = String(text || '').replace(/\0+$/, '').trim();
  if (value.startsWith('go-keyring-base64:')) value = Buffer.from(value.slice(18), 'base64').toString('utf8');
  else if (value.startsWith('go-keyring-encoded:')) value = Buffer.from(value.slice(19), 'hex').toString('utf8');
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch { return undefined; }
}

export function createAgyLocal({ home = homedir(), request = fetch, read = readFile, credential = readWindowsCredential,
  now: clock = Date.now } = {}) {
  const guard = createGuard('Antigravity CLI');
  const projects = new Map();
  let cached, cachedAt = -Infinity;
  async function stored(fresh = false) {
    if (!fresh && clock() - cachedAt < 60000) return cached;
    let value;
    const blob = await credential('gemini:antigravity');
    for (const encoding of ['utf8', 'utf16le']) {
      value = blob && parseStored(blob.toString(encoding));
      if (value) break;
    }
    if (!value) {
      try { value = parseStored(await read(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')); } catch {}
    }
    cached = value;
    cachedAt = clock();
    return value;
  }
  async function email() {
    const value = (await stored())?.id_token_email;
    return typeof value === 'string' && value ? value : undefined;
  }

  async function usage(now, authorize = async () => true) {
    const value = await stored(true);
    const token = value?.token?.access_token;
    if (typeof token !== 'string' || !token) return skipped(guard.missing);
    const expiry = time(value.token.expiry);
    if (!Number.isFinite(expiry) || expiry <= now + 60000) return skipped(guard.expired);
    const blocked = guard.check(now, token);
    if (blocked) return blocked;
    if (!await authorize()) return skipped('本机登录或账号已变化，请重新确认');
    const headers = { ...HEADERS, Authorization: 'Bearer ' + token };
    const who = digest(value.id_token_email || token);
    let project = projects.get(who);
    if (project === undefined) {
      const { json, result } = await guard.send(request, BASE + 'loadCodeAssist', { method: 'POST', headers,
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }) }, now, token);
      if (result) return result;
      const id = typeof json?.cloudaicompanionProject === 'string' ? json.cloudaicompanionProject : json?.cloudaicompanionProject?.id;
      project = typeof id === 'string' ? id : '';
      projects.set(who, project);
    }
    const { json, result } = await guard.send(request, BASE + 'retrieveUserQuotaSummary', { method: 'POST', headers,
      body: JSON.stringify(project ? { project } : {}) }, now, token);
    if (result) return result;
    const windows = parseAgyQuota(json);
    if (!windows.length) return failed('本机直读返回暂无额度窗口');
    guard.accepted();
    return { status: 'success', windows, lastAt: iso(now) };
  }
  // costly：取邮箱要拉起凭据库读取进程，引擎只在直读任务里调用。
  return { email, usage, costly: true };
}
