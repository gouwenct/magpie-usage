import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createEngine } from '../lib/engine.mjs';
import { buildSnapshot, mergeAccounts } from '../lib/core/merge.mjs';
import { selectDirectAccount } from '../lib/core/direct.mjs';
import { historicalWindow, offline, quotaLevel, windowName } from '../lib/core/presentation.mjs';
import { createCodexLocal, parseCodexUsage } from '../lib/sources/codex-local.mjs';
import { createZcodeLocal, parseZcodeBalance } from '../lib/sources/zcode-local.mjs';
import { createAgyLocal, parseAgyQuota } from '../lib/sources/agy-local.mjs';
import { readWindowsCredential } from '../lib/sources/win-credential.mjs';
import { defaults, validateConfig } from '../lib/store.mjs';

const epoch = Date.parse('2026-11-28T10:40:00Z'), minute = 60000, hour = 60 * minute;
const stamp = (offset = 0) => new Date(epoch + offset).toISOString();
const sec = offset => Math.round((epoch + offset) / 1000);
const mail = name => [name, 'example.com'].join('@');
const user = mail('owner');
const jwt = claims => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const temp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-left-r5-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
};
async function eventually(fn, message = '状态未更新', timeout = 6000) {
  const end = performance.now() + timeout;
  do { if (fn()) return; await wait(20); } while (performance.now() < end);
  assert.fail(message);
}

// 与 2026-11-28 实测 wham/usage 相同的结构（身份字段已去掉）。
const codexSample = {
  plan_type: 'plus', email: user,
  rate_limit: { allowed: false, limit_reached: true,
    primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_after_seconds: 1257, reset_at: sec(21 * minute) },
    secondary_window: { used_percent: 16, limit_window_seconds: 604800, reset_after_seconds: 588057, reset_at: sec(163 * hour) } },
  code_review_rate_limit: null, additional_rate_limits: null,
  credits: { has_credits: false, unlimited: false, balance: '0' },
  rate_limit_reset_credits: { available_count: 3, applicable_available_count: 3 }
};

test('Codex：解析 5 小时/每周窗口、重置时间、重置卡与积分', () => {
  const parsed = parseCodexUsage(codexSample, epoch);
  assert.deepEqual(parsed.windows.map(w => [w.name, w.used, w.resetsAt]), [
    ['5 hours', 100, stamp(21 * minute)], ['7 days', 16, stamp(163 * hour)]]);
  assert.deepEqual(parsed.resets, { count: 3 });
  const credits = parseCodexUsage({ ...codexSample, credits: { has_credits: true, unlimited: false, balance: '28263.2358' },
    rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800, reset_after_seconds: 60 } } }, epoch);
  assert.deepEqual(credits.windows.map(w => w.name), ['7 days', 'Credits']);
  assert.equal(credits.windows[0].resetsAt, stamp(minute));
  assert.equal(credits.windows[1].balance, 28263.2358);
  assert.deepEqual(parseCodexUsage(null).windows, []);
});

test('Codex 读取器：缺失/过期跳过，401 停到令牌变化，429 退避，身份不一致拒收', async () => {
  let auth, calls = [], reply = () => json(codexSample);
  const local = createCodexLocal({ home: 'H', read: async () => { if (!auth) throw Error('missing'); return JSON.stringify(auth); },
    request: async (url, init) => { calls.push({ url, init }); return reply(); } });
  const login = (exp, extra = {}) => ({ auth_mode: 'chatgpt', tokens: { access_token: jwt({ exp: sec(exp) }) + crypto.randomUUID(),
    account_id: 'acct-1', id_token: jwt({ email: user }) }, ...extra });
  assert.equal((await local.usage(epoch)).status, 'skipped');
  assert.equal(await local.email(), undefined);
  auth = login(-minute);
  assert.match((await local.usage(epoch)).error, /已过期.*Codex/);
  auth = { ...login(hour), auth_mode: 'apikey' };
  assert.equal((await local.usage(epoch)).status, 'skipped');
  assert.equal(calls.length, 0);
  auth = login(hour);
  assert.equal(await local.email(), user);
  const ok = await local.usage(epoch);
  assert.equal(ok.status, 'success');
  assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(calls[0].init.headers['ChatGPT-Account-Id'], 'acct-1');
  assert.match(calls[0].init.headers.Authorization, /^Bearer /);
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(!JSON.stringify(ok).includes(auth.tokens.access_token), '结果里不得带令牌');
  reply = () => new Response(null, { status: 401 });
  assert.match((await local.usage(epoch)).error, /被拒绝/);
  assert.match((await local.usage(epoch)).error, /被拒绝/);
  assert.equal(calls.length, 2, '同一令牌被拒后不再外发');
  auth = login(hour);
  reply = () => new Response(null, { status: 429 });
  const limited = await local.usage(epoch);
  assert.equal(limited.nextAllowed, epoch + 30 * minute);
  assert.equal((await local.usage(epoch + minute)).status, 'skipped');
  assert.equal(calls.length, 3);
  reply = () => json({ ...codexSample, email: mail('someone') });
  assert.match((await local.usage(epoch + 31 * minute)).error, /不一致/);
  reply = () => { throw Error('timeout'); };
  assert.match((await local.usage(epoch + 31 * minute)).error, /超时/);
});

const zcodeKey = randomBytes(32);
const seal = text => {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', zcodeKey, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return 'enc:v2:os:' + createHash('sha256').update(zcodeKey).digest('hex').slice(0, 24) + ':' +
    [iv, cipher.getAuthTag(), data].map(b => b.toString('base64url')).join('.');
};
const balance = (plans, balances = []) => ({ code: 0, msg: '', data: { server_time: sec(0), plans, balances } });
const startPlan = balance([{ user_plan_id: 'up1', plan_id: 'p1', name: 'ZCode Start Plan', status: 'active', starts_at: sec(-hour), ends_at: sec(20 * 86400000),
  entitlements: [{ entitlement_id: 'e1', period: 'daily' }] }],
  [{ user_plan_id: 'up1', plan_id: 'p1', entitlement_id: 'e1', show_name: 'GLM-5.3', total_units: 200, used_units: 50, remaining_units: 150,
    period_start: sec(-10 * hour), period_end: sec(14 * hour), capabilities: ['model:glm-5.3'] },
  { user_plan_id: 'old', plan_id: 'p0', show_name: '过期桶', total_units: 1, used_units: 1 }]);

test('ZCode：解析生效中的 Start Plan 额度桶，结束的套餐不出窗口', () => {
  const parsed = parseZcodeBalance(startPlan.data, epoch);
  assert.equal(parsed.active, true);
  assert.equal(parsed.plan, 'ZCode Start Plan');
  assert.deepEqual(parsed.windows.map(w => [w.name, w.used, w.span, w.resetsAt, w.limit]), [['GLM-5.3', 25, 86400, stamp(14 * hour), 200]]);
  const ended = parseZcodeBalance({ server_time: sec(0), plans: [], balances: [] }, epoch);
  assert.equal(ended.active, false);
  assert.deepEqual(ended.windows, []);
});

test('ZCode 读取器：用系统凭据库密钥解出登录，只读余额，401/429/无套餐/缺密钥', async t => {
  const home = await temp(t);
  const dir = join(home, '.zcode', 'v2');
  await mkdir(join(dir, 'runtime', 'provider', 'windows-x86_64', '4.1.2'), { recursive: true });
  const token = jwt({ user_id: 'u', iat: sec(-hour) });
  const file = join(dir, 'credentials.json');
  await writeFile(file, JSON.stringify({ 'oauth:active_provider': seal('zai'), 'oauth:zai:user_info': seal(JSON.stringify({ email: user })),
    zcodejwttoken: seal(token), 'oauth:zai:access_token': seal('other') }));
  let lookups = 0, calls = [], reply = () => json(startPlan), key = zcodeKey;
  const local = createZcodeLocal({ home, credential: async target => {
    lookups++;
    return target === createHash('sha256').update(file).digest('hex') + '.ZCode Credential Encryption' && key
      ? Buffer.from(key.toString('base64url'), 'utf16le') : undefined;
  }, request: async (url, init) => { calls.push({ url, init }); return reply(); } });
  assert.equal(await local.email(), user);
  const ok = await local.usage(epoch);
  assert.equal(ok.status, 'success');
  assert.equal(ok.windows[0].used, 25);
  assert.equal(calls[0].url, 'https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=4.1.2');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + token);
  assert.equal(lookups, 1, '密钥只读一次后缓存在内存');
  reply = () => json(balance([]));
  const none = await local.usage(epoch);
  assert.match(none.error, /没有生效中的 Start Plan/);
  assert.equal(none.nextAllowed, epoch + 30 * minute);
  reply = () => new Response(null, { status: 429 });
  assert.equal((await local.usage(epoch)).nextAllowed, epoch + 30 * minute);
  assert.equal((await local.usage(epoch + minute)).status, 'skipped');
  reply = () => new Response(null, { status: 403 });
  assert.match((await local.usage(epoch + 31 * minute)).error, /被拒绝/);
  const count = calls.length;
  assert.match((await local.usage(epoch + 31 * minute)).error, /被拒绝/);
  assert.equal(calls.length, count);

  const expired = jwt({ user_id: 'u', exp: sec(-minute) });
  await writeFile(file, JSON.stringify({ 'oauth:zai:user_info': seal(JSON.stringify({ email: user })), zcodejwttoken: seal(expired) }));
  assert.match((await local.usage(epoch)).error, /已过期.*ZCode/);
  key = undefined;
  const locked = createZcodeLocal({ home, credential: async () => undefined, request: async () => assert.fail('缺密钥不应外发') });
  assert.match((await locked.usage(epoch)).error, /凭据库/);
  assert.equal(await locked.email(), undefined);
});

// 与 2026-11-28 实测 retrieveUserQuotaSummary 相同的结构。
const agySample = { groups: [{ displayName: 'Claude and GPT models', description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
  buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', resetTime: stamp(7 * 24 * hour), remainingFraction: 1 },
    { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', resetTime: stamp(5 * hour), remainingFraction: 0.25 }] }] };

test('Antigravity CLI：解析额度池的 5 小时/每周窗口，多池按池区分', () => {
  assert.deepEqual(parseAgyQuota(agySample).map(w => [w.name, w.used, w.span, w.scope]), [
    ['7 days', 0, 604800, undefined], ['5 hours', 75, 18000, undefined]]);
  const two = parseAgyQuota({ groups: [...agySample.groups, { displayName: 'Gemini models', buckets: [
    { bucketId: 'g-5h', window: '5h', remainingFraction: 0.5, resetTime: stamp(hour) }, { bucketId: 'off', disabled: true, remainingFraction: 0 },
    { bucketId: 'bad', window: 'weekly', remainingFraction: 2 }] }] });
  assert.deepEqual(two.map(w => w.name), ['7 days (Claude & GPT)', '5 hours (Claude & GPT)', '5 hours (Gemini)']);
  assert.deepEqual(two[2].scope, { pool: 'Gemini' });
  assert.equal(windowName({ ...two[2], period: '5h' }), '5小时 · Gemini');
  assert.deepEqual(parseAgyQuota({}), []);
});

test('Antigravity CLI 读取器：凭据库令牌过期跳过，项目只查一次，401/429', async () => {
  let stored, calls = [], quota = () => json(agySample);
  const entry = (expiry, email = user) => Buffer.from(JSON.stringify({ token: { access_token: 'ya29.' + crypto.randomUUID(), expiry },
    auth_method: 'consumer', id_token_email: email }));
  const local = createAgyLocal({ home: 'H', read: async () => { throw Error('none'); }, credential: async target => target === 'gemini:antigravity' ? stored : undefined,
    request: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), method: init.method });
      return url.endsWith(':loadCodeAssist') ? json({ cloudaicompanionProject: 'proj-1', currentTier: { id: 'free-tier' } }) : quota();
    } });
  assert.match((await local.usage(epoch)).error, /未找到/);
  stored = entry('2026-11-28T02:46:59.0180543-08:00');
  assert.match((await local.usage(Date.parse('2026-11-28T10:46:30Z'))).error, /已过期.*Antigravity/);
  assert.equal(await local.email(), user);
  assert.equal(calls.length, 0);
  const ok = await local.usage(epoch);
  assert.equal(ok.status, 'success');
  assert.deepEqual(calls.map(c => [c.method, c.url.split(':').at(-1), c.body.project]),
    [['POST', 'loadCodeAssist', undefined], ['POST', 'retrieveUserQuotaSummary', 'proj-1']]);
  await local.usage(epoch);
  assert.equal(calls.length, 3, '同一账号的项目号缓存后只读额度');
  quota = () => new Response(null, { status: 401 });
  assert.match((await local.usage(epoch)).error, /被拒绝/);
  assert.match((await local.usage(epoch)).error, /被拒绝/);
  assert.equal(calls.length, 4);
  stored = entry('2026-11-28T03:46:59-08:00');
  quota = () => new Response(null, { status: 429 });
  assert.equal((await local.usage(epoch)).nextAllowed, epoch + 30 * minute);
  assert.equal((await local.usage(epoch + minute)).status, 'skipped');
  assert.equal(calls.length, 5);
});

test('凭据库读取只在 Windows 上拉起进程，失败返回空', async () => {
  assert.equal(await readWindowsCredential('gemini:antigravity', { platform: 'linux', run: () => assert.fail() }), undefined);
  const blob = await readWindowsCredential("a'b", { platform: 'win32', run: (cmd, args, options, done) => {
    assert.equal(cmd, 'powershell.exe');
    assert.match(Buffer.from(args.at(-1), 'base64').toString('utf16le'), /'a''b'/);
    done(null, Buffer.from('hello').toString('base64'));
  } });
  assert.equal(blob.toString(), 'hello');
  assert.equal(await readWindowsCredential('x', { platform: 'win32', run: (c, a, o, done) => done(Error('no')) }), undefined);
});

const seat = (provider, id, extra = {}) => ({ provider, id, pin: provider + '/' + id, user, kind: 'account', on: false, ...extra });

test('直读资格：按厂商 provider 与邮箱唯一匹配，同邮箱多席位拒绝', () => {
  const merged = accounts => mergeAccounts({ accounts }, epoch);
  for (const [vendor, provider, plan] of [['codex', 'codex', 'plus'], ['zcode', 'zcode', 'ZCode Start Plan'], ['agy', 'agy-cli', undefined]]) {
    const one = merged([seat(provider, 'a', { plan }), seat('claude', 'c')]);
    assert.equal(selectDirectAccount(one, { vendor, email: user, directoryReady: true })?.provider, provider);
    assert.equal(selectDirectAccount(one, { vendor, email: mail('other'), directoryReady: true }), undefined);
    assert.equal(selectDirectAccount(one, { vendor, email: user, directoryReady: false }), undefined);
    const two = merged([seat(provider, 'a', { plan }), seat(provider, 'b', { plan: 'other' })]);
    assert.equal(selectDirectAccount(two, { vendor, email: user, directoryReady: true }), undefined);
  }
  // Key 不是本机登录席位。
  assert.equal(selectDirectAccount(merged([{ provider: 'codex', id: 'k', pin: 'codex/k', kind: 'key', label: user }]),
    { vendor: 'codex', email: user, directoryReady: true }), undefined);
  assert.deepEqual(validateConfig({ directOff: ['codex', 'bogus', 'codex'], directClaude: false }).directOff, ['codex']);
  assert.deepEqual(validateConfig({}).directOff, []);
  assert.equal('directClaude' in validateConfig({ directClaude: true }), false);
});

test('关闭账号的新鲜直读窗口按正常读数显示，仍保留关闭状态', () => {
  const data = { accounts: [seat('codex', 'a', { plan: 'plus' })],
    direct: { codex: { provider: 'codex', id: 'a', user, readAt: stamp(-minute), windows: parseCodexUsage(codexSample, epoch).windows, resets: { count: 3 } } } };
  const { snapshot } = buildSnapshot(data, { now: epoch, config: defaults, health: {}, prefs: {}, rows: [],
    directStatus: { directoryReady: true, vendors: { codex: { email: user } } } });
  const [a] = snapshot.accounts;
  assert.equal(a.on, false);
  assert.equal(a.directLive, true);
  assert.equal(a.freshness.status, 'live');
  assert.match(a.freshness.reason, /Codex 直读/);
  assert.ok(a.windows.every(w => w.source === 'direct:codex'));
  assert.equal(a.directRead.vendor, 'codex');
  assert.equal(a.directRead.enabled, true);
  assert.equal(offline(a), false);
  assert.equal(historicalWindow(a, a.windows[0]), false);
  assert.equal(quotaLevel(a.windows, a), 2);
  assert.deepEqual(a.tags.find(t => t.type === 'reset-credit')?.count, 3);
  assert.ok(snapshot.alerts.some(x => x.account === a.key && x.type === 'exhausted'));
  const stale = buildSnapshot({ ...data, direct: {} }, { now: epoch, config: defaults, health: {}, prefs: {}, rows: [] }).snapshot.accounts[0];
  assert.equal(stale.freshness.status, 'off');
  assert.equal(offline(stale), true);
});

const blank = async () => ({ data: [] });
const gatewayStub = extra => ({ accounts: blank, quotas: blank, report: blank, history: blank, usage: async () => ({ rows: [] }), refresh: async () => {}, ...extra });
const reader = (extra = {}) => {
  const state = { calls: 0 };
  return Object.assign(state, { email: async () => user, usage: async now => {
    state.calls++;
    return { status: 'success', lastAt: new Date(now).toISOString(), windows: [{ name: '5 hours', used: 40, resetsAt: new Date(now + 3 * hour).toISOString() }] };
  }, ...extra });
};
async function setup(t, { settings = '{}', accounts, direct, config } = {}) {
  const directory = await temp(t);
  await writeFile(join(directory, 'settings.json'), settings);
  if (config) {
    await mkdir(join(directory, 'state'), { recursive: true });
    await writeFile(join(directory, 'state', 'config.json'), JSON.stringify(config));
  }
  return createEngine({ directory, stateDir: join(directory, 'state'), direct, gateway: gatewayStub({ accounts: async () => ({ data: accounts }) }) });
}

test('引擎：默认开启，关闭账号自动直读各厂商并标注来源；无客户端时暂停', async t => {
  const direct = { codex: reader(), zcode: reader({ costly: true }), agy: reader({ costly: true }) };
  const engine = await setup(t, { accounts: [seat('codex', 'c', { plan: 'plus' }), seat('zcode', 'z', { plan: 'ZCode Start Plan' }), seat('agy-cli', 'g')], direct });
  try {
    engine.start();
    await wait(600);
    assert.equal(direct.codex.calls + direct.zcode.calls + direct.agy.calls, 0, '无客户端（none）时不读');
    engine.updateMode('active');
    await eventually(() => Object.values(direct).every(r => r.calls === 1), '未自动直读');
    await eventually(() => engine.snapshot().accounts.every(a => a.windows[0]?.source?.startsWith('direct:')));
    const snap = engine.snapshot();
    for (const a of snap.accounts) {
      assert.equal(a.on, false); assert.equal(a.directLive, true); assert.equal(a.directRead.enabled, true);
    }
    assert.deepEqual(snap.accounts.map(a => a.windows[0].source).sort(), ['direct:agy', 'direct:codex', 'direct:zcode']);
    assert.ok(['direct:codex', 'direct:zcode', 'direct:agy'].every(k => snap.health.sources[k].ok === true));
    await wait(700);
    assert.ok(Object.values(direct).every(r => r.calls === 1), '5 分钟内不重复读');
  } finally { await engine.close(); }
});

test('引擎：asked 只在点击刷新时直读；用户关掉的厂商不读并显示开启入口', async t => {
  const direct = { codex: reader(), agy: reader({ costly: true }) };
  const engine = await setup(t, { settings: '{"quotaReads":"asked"}', accounts: [seat('codex', 'c'), seat('agy-cli', 'g')], direct,
    config: { directOff: ['agy'] } });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => engine.snapshot().health.directory === 'confirmed' && engine.snapshot().health.quotaReads === 'asked');
    await wait(500);
    assert.equal(direct.codex.calls + direct.agy.calls, 0);
    assert.equal(engine.snapshot().health.sources['direct:agy'].lastError, '已在设置中关闭本机直读');
    assert.equal(engine.refresh({}).started, true);
    await eventually(() => direct.codex.calls === 1 && !engine.snapshot().health.refresh.running, '全局刷新未触发直读');
    assert.equal(direct.agy.calls, 0);
    await engine.setConfig({ directVendor: 'agy', directEnabled: true });
    assert.deepEqual(engine.config().directOff, []);
    await wait(300);
    assert.equal(direct.agy.calls, 0, '开启后 asked 仍不在后台读');
  } finally { await engine.close(); }
});

test('引擎：失败至少隔一个直读周期，邮箱不唯一或不匹配不外发', async t => {
  const failing = reader({ usage: async () => { failing.calls++; return { status: 'failed', error: '本机直读 HTTP 500' }; } });
  const other = reader({ email: async () => mail('someone') });
  const engine = await setup(t, { accounts: [seat('codex', 'c'), seat('zcode', 'a'), seat('zcode', 'b', { plan: 'x' })],
    direct: { codex: failing, zcode: reader(), agy: other } });
  try {
    engine.start(); engine.updateMode('active');
    await eventually(() => engine.snapshot().health.sources['direct:codex']?.status === 'failed');
    const health = engine.snapshot().health.sources;
    assert.ok(Date.parse(health['direct:codex'].backoffUntil) - Date.now() > 4 * minute);
    assert.match(engine.snapshot().accounts.find(a => a.providers.includes('codex')).directRead.error, /500/);
    await eventually(() => /没有/.test(engine.snapshot().health.sources['direct:zcode']?.lastError || ''));
    await eventually(() => /Magpie 目录里没有/.test(engine.snapshot().health.sources['direct:agy']?.lastError || ''));
    await wait(600);
    assert.equal(failing.calls, 1);
    assert.equal(other.calls, 0);
  } finally { await engine.close(); }
});
