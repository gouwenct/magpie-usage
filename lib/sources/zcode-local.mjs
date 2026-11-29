import { createDecipheriv, createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { clamp, iso, number } from '../core/periods.mjs';
import { createGuard, failed, jwtClaims, skipped } from './direct-http.mjs';
import { readWindowsCredential } from './win-credential.mjs';

// 本机 ZCode 桌面应用直读：~/.zcode/v2/credentials.json 的值按 ZCode 自己的方式加密
// （enc:v1 为机器用户种子；enc:v2:os 的 32 字节密钥在系统凭据库「ZCode Credential Encryption」，
// 账号为 credentials.json 绝对路径的 sha256；enc:v2:env 取 ZCODE_CREDENTIAL_SECRET）。
// 解出 zcodejwttoken 后只 GET Start Plan 余额（与社区插件 opencode-zcode-auth 相同的端点），只读，不写回。
const ZCODE = 'https://zcode.z.ai';
const V2 = /^enc:v2:(os|env):([a-f0-9]{24}):([A-Za-z0-9_.-]+)$/;
const SERVICE = 'ZCode Credential Encryption';
const SEMVER = /^\d+\.\d+\.\d+$/;
const sha = value => createHash('sha256').update(value).digest();
const keyHash = key => sha(key).toString('hex').slice(0, 24);
const semverOrder = (a, b) => {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
function open(key, payload) {
  const parts = payload.split('.');
  if (!key || key.length !== 32 || parts.length !== 3) return null;
  try {
    const [iv, tag, data] = parts.map(p => Buffer.from(p.replace(/=+$/, ''), 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch { return null; }
}

const periodSeconds = value => {
  const text = String(value || '').toLowerCase();
  if (/^p?1?d$|day|daily/.test(text)) return 86400;
  if (/week|^p7d$|^p1w$/.test(text)) return 604800;
  if (/month|^p1m$/.test(text)) return 2592000;
  const hours = /^(?:pt)?(\d+)h$/.exec(text);
  return hours ? Number(hours[1]) * 3600 : undefined;
};
const seconds = value => {
  const n = number(value);
  return n > 0 ? (n > 1e11 ? n / 1000 : n) : undefined;
};
const bucketModels = bucket => (Array.isArray(bucket.capabilities) ? bucket.capabilities : [])
  .map(c => String(c ?? '').trim()).filter(c => c.startsWith('model:') || c && !c.includes(':'))
  .map(c => c.replace(/^model:/, '').trim()).filter(Boolean);

// Start Plan 余额 → 归一化窗口：仅取生效中的套餐的未过期额度桶。
export function parseZcodeBalance(data = {}, now = Date.now()) {
  data = data && typeof data === 'object' ? data : {};
  const at = seconds(data.server_time) || now / 1000;
  const status = p => String(p?.status ?? '').trim().toLowerCase();
  const plans = (Array.isArray(data.plans) ? data.plans : []).filter(p => p && typeof p === 'object');
  const live = plans.filter(p => status(p) === 'active' && !(seconds(p.starts_at) > at) && !(seconds(p.ends_at) <= at));
  const same = (x, p) => x.user_plan_id && p.user_plan_id ? x.user_plan_id === p.user_plan_id : String(x.plan_id ?? '') === String(p.plan_id ?? '');
  const several = new Set(live.map(p => p.name || '')).size > 1;
  const windows = [];
  for (const bucket of Array.isArray(data.balances) ? data.balances : []) {
    if (!bucket || typeof bucket !== 'object') continue;
    const owner = live.find(p => same(bucket, p));
    if (!owner || seconds(bucket.expires_at) <= at) continue;
    const total = number(bucket.total_units), left = number(bucket.remaining_units);
    let used = number(bucket.used_units);
    if (total == null && used == null && left == null) continue;
    if (used == null) used = total != null && left != null ? total - left : 0;
    const models = bucketModels(bucket);
    const base = [bucket.show_name, models.join(', '), 'Credits'].find(v => typeof v === 'string' && v.trim()).trim();
    const name = several && owner.name ? base + ' · ' + owner.name : base;
    let span;
    for (const e of Array.isArray(owner.entitlements) ? owner.entitlements : []) {
      if (String(e?.entitlement_id ?? '') === String(bucket.entitlement_id ?? '')) span = periodSeconds(e.period);
    }
    const start = seconds(bucket.period_start), end = seconds(bucket.period_end);
    if (!span && start && end > start) span = Math.round(end - start);
    const reset = end > at ? end : seconds(bucket.expires_at);
    const spent = left != null ? left <= 0 : total != null && used >= total;
    windows.push({ name, used: total > 0 ? clamp(spent ? 100 : used * 100 / total) : spent ? 100 : 0, amountUsed: used,
      limit: total > 0 ? total : undefined, unit: total > 0 ? 'units' : undefined,
      resetsAt: reset ? iso(reset * 1000) : undefined, span });
  }
  const plan = live.map(p => typeof p.name === 'string' && p.name.trim()).find(Boolean);
  return { windows, plan, active: live.length > 0 };
}

export function createZcodeLocal({ home = homedir(), request = fetch, read = readFile, list = readdir,
  credential = readWindowsCredential, env = process.env, platform = process.platform, username } = {}) {
  const guard = createGuard('ZCode');
  const settingDir = join(home, '.zcode', 'v2');
  const osKeys = new Map();
  let keyMissUntil = 0;
  const json = async path => { try { return JSON.parse(await read(path, 'utf8')); } catch { return undefined; } };
  async function dataDir() {
    const moved = (await json(join(settingDir, 'setting.json')))?.dataBaseDir;
    return typeof moved === 'string' && moved.trim() && isAbsolute(moved.trim()) ? join(moved.trim(), '.zcode', 'v2') : settingDir;
  }
  function v1Key() {
    let name = username;
    if (name == null) { try { name = userInfo().username; } catch { name = ''; } }
    name = String(name).slice(String(name).lastIndexOf('\\') + 1);
    return sha(env.ZCODE_CREDENTIAL_SECRET || `zcode-credential-fallback:${platform}:${home}:${name}`);
  }
  async function osKey(hash, files) {
    if (osKeys.has(hash)) return osKeys.get(hash);
    if (Date.now() < keyMissUntil) return null;
    for (const file of files) {
      const blob = await credential(createHash('sha256').update(file).digest('hex') + '.' + SERVICE);
      for (const encoding of ['utf16le', 'utf8']) {
        const text = blob?.toString(encoding).replace(/\0+$/, '');
        if (!/^[A-Za-z0-9_-]{43}$/.test(text || '')) continue;
        const key = Buffer.from(text, 'base64url');
        if (key.length === 32) osKeys.set(keyHash(key), key);
      }
      if (osKeys.has(hash)) return osKeys.get(hash);
    }
    // 凭据库读不到时 10 分钟内不再拉起读取进程。
    keyMissUntil = Date.now() + 600000;
    return null;
  }
  async function decrypt(value, files) {
    if (typeof value !== 'string') return null;
    if (!value.startsWith('enc:')) return value;
    const v2 = V2.exec(value);
    if (v2) {
      const [, source, hash, payload] = v2;
      const key = source === 'os' ? await osKey(hash, files) : env.ZCODE_CREDENTIAL_SECRET ? sha(env.ZCODE_CREDENTIAL_SECRET) : null;
      return key && keyHash(key) === hash ? open(key, payload) : null;
    }
    return value.startsWith('enc:v1:') ? open(v1Key(), value.slice(7)) : null;
  }
  async function login() {
    const dir = await dataDir();
    const store = await json(join(dir, 'credentials.json'));
    if (!store || typeof store !== 'object') return {};
    const files = [...new Set([join(settingDir, 'credentials.json'), join(dir, 'credentials.json')])];
    const active = await decrypt(store['oauth:active_provider'], files);
    let email;
    for (const family of [...new Set([active, 'zai', 'zai_cn', 'bigmodel'])].filter(f => ['zai', 'zai_cn', 'bigmodel'].includes(f))) {
      const text = await decrypt(store[`oauth:${family}:user_info`], files);
      try { email = JSON.parse(text || '{}').email; } catch {}
      if (typeof email === 'string' && email) break;
      email = undefined;
    }
    const jwt = String(await decrypt(store.zcodejwttoken, files) || '').replace(/^Bearer\s+/i, '').trim();
    return { email, jwt, dir, locked: !jwt && typeof store.zcodejwttoken === 'string' };
  }
  async function appVersion(dir) {
    const root = join(dir, 'runtime', 'provider');
    const names = [];
    for (const platformDir of await list(root).catch(() => [])) names.push(...await list(join(root, platformDir)).catch(() => []));
    const installed = names.filter(n => SEMVER.test(n)).sort(semverOrder).pop();
    return installed && semverOrder(installed, '4.0.0') > 0 ? installed : '4.0.0';
  }
  const device = () => {
    const h = createHash('sha256').update('usage-left-zcode-device\0' + home).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };

  async function usage(now, authorize = async () => true) {
    const { jwt, dir, locked } = await login();
    if (!jwt) return skipped(locked ? '无法打开本机 ZCode 登录（系统凭据库未给出 ZCode 密钥）' : guard.missing);
    const exp = number(jwtClaims(jwt)?.exp);
    if (exp != null && exp * 1000 <= now) return skipped(guard.expired);
    const blocked = guard.check(now, jwt);
    if (blocked) return blocked;
    if (!await authorize()) return skipped('本机登录或账号已变化，请重新确认');
    const version = await appVersion(dir);
    const { json: body, result } = await guard.send(request, `${ZCODE}/api/v1/zcode-plan/billing/balance?app_version=${version}`, {
      headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/json', 'User-Agent': 'ZCode/' + version, 'X-Device-Mid': device() }
    }, now, jwt);
    if (result) return result;
    const code = body?.code == null ? '0' : String(body.code);
    if (code !== '0' && code !== '200') return failed('ZCode 返回错误码 ' + code.slice(0, 8));
    const parsed = parseZcodeBalance(body?.data, now);
    if (!parsed.active) return failed('ZCode 返回没有生效中的 Start Plan（已结束或未开始），保留上次读数', now + 1800000);
    if (!parsed.windows.length) return failed('本机直读返回暂无额度窗口');
    guard.accepted();
    return { status: 'success', windows: parsed.windows, plan: parsed.plan, lastAt: iso(now) };
  }
  return { email: async () => (await login()).email, usage, costly: true };
}
