import { iso, time } from './core/periods.mjs';

export const cadence = {
  quotas: [15000, 120000, 600000], quotaFile: [15000, 120000, 600000],
  accounts: [60000, 300000, 1800000], history: [60000, 300000, 1800000],
  quotaHistoryFile: [60000, 300000, 1800000], report: [300000, Infinity, Infinity],
  usage: [5000, 30000, Infinity], usageFile: [2000, 15000, Infinity],
  direct: [300000, 1800000, Infinity], settings: [15000, 15000, 15000]
};
const delays = [5000, 15000, 45000, 120000];
const tier = mode => mode === 'active' ? 0 : mode === 'none' ? 2 : 1;
export const skipped = (lastError, nextAllowed) => ({ status: 'skipped', lastError, nextAllowed });

export function createScheduler(tasks, { now = Date.now, clock = now === Date.now ? () => performance.now() : now,
  random = Math.random, changed = () => {}, sources = cadence, enabled = () => true } = {}) {
  let mode = 'none';
  let timer;
  let closed = false;
  const jobs = Object.fromEntries(Object.keys(tasks).map(name => [name, { failures: 0, start: -Infinity, until: -Infinity, running: false }]));
  function failure(job, message, nextAllowed) {
    job.ok = false;
    job.status = 'failed';
    job.lastError = message;
    job.failures++;
    const delay = job.failures >= 5 ? 60000 : delays[job.failures - 1] * (0.8 + random() * 0.4);
    job.until = clock() + Math.max(delay, (nextAllowed || 0) - now());
  }
  function run(name, job) {
    job.running = true;
    job.pending = false;
    job.start = clock();
    Promise.resolve().then(tasks[name]).then(result => {
      if (result?.status === 'failed') {
        failure(job, result.lastError, result.nextAllowed);
        return;
      }
      job.status = result?.status || 'success';
      job.lastError = result?.lastError;
      job.failures = 0;
      job.until = result?.nextAllowed ? clock() + Math.max(0, result.nextAllowed - now()) : -Infinity;
      job.ok = result?.status === 'partial' || result?.status === 'skipped' ? null : true;
      if (job.ok) job.lastOkAt = iso(now());
    }, error => {
      failure(job, String(error?.message || '采集失败'));
    }).finally(() => {
      job.running = false;
      if (closed) return;
      if (job.pending && !job.failures) job.start = -Infinity;
      changed();
      if (job.pending) tick();
    });
  }
  function tick() {
    if (closed) return;
    const at = clock();
    for (const [name, job] of Object.entries(jobs)) {
      const interval = sources[name][tier(mode)];
      if (!Number.isFinite(interval) || job.running || !enabled(name, mode)) continue;
      const deadline = job.failures ? job.until : Math.max(job.until, job.start + interval);
      if (at >= deadline) run(name, job);
    }
  }
  return {
    tick,
    start() { if (!timer && !closed) timer = setInterval(tick, 500); tick(); },
    close() { closed = true; clearInterval(timer); },
    setMode(next) { mode = next; tick(); },
    invalidate(names, { immediate = true, recover = false } = {}) {
      for (const name of names) {
        const job = jobs[name];
        if (!job) continue;
        if (recover) { job.failures = 0; job.until = -Infinity; }
        if (job.running) job.pending = true;
        else if (!job.failures) job.start = -Infinity;
      }
      if (immediate) tick();
    },
    health: () => Object.fromEntries(Object.entries(jobs).map(([name, j]) => [name, {
      ok: j.ok ?? null, status: j.status, lastOkAt: j.lastOkAt, lastError: j.lastError, failures: j.failures,
      backoffUntil: j.until > clock() ? iso(now() + Math.ceil(j.until - clock())) : undefined, circuitOpen: j.failures >= 5
    }]))
  };
}

export function refreshInterval(accounts) {
  return accounts.filter(a => a.on && a.vendor === 'anthropic' && a.kind === 'subscription').length >= 3 ? 1800000 : 900000;
}
export function canAutoRefresh({ mode, quotaReads, accounts, now, lastAttempt = -Infinity, lastAuto = -Infinity, ready = true }) {
  return ready && mode === 'active' && quotaReads !== 'asked' && now - Math.max(lastAttempt, lastAuto) >= refreshInterval(accounts)
    && accounts.some(a => a.on === true && (
      a.missingSince != null && now - a.missingSince >= 600000 ||
      a.windows.some(w => !['unlimited', 'balance'].includes(w.kind) && Number.isFinite(time(w.readAt)) && now - time(w.readAt) >= 600000)));
}
export function createRefresh(run, { now = Date.now, clock = now === Date.now ? () => performance.now() : now,
  changed = () => {}, disabled = false, accounts = () => [], initial, save = async () => {} } = {}) {
  const stored = time(initial?.lastAttempt);
  const age = now() - stored;
  const skewed = Number.isFinite(age) && age < -5000;
  let lastWall = Number.isFinite(age) && age >= -5000 && age < 1800000 ? stored : undefined;
  let lastAttempt = lastWall ? clock() - Math.max(0, age) : skewed ? clock() : -Infinity;
  let running = false, lastOkAt, lastError;
  const until = interval => {
    if (!Number.isFinite(lastAttempt) || clock() >= lastAttempt + interval) return undefined;
    return iso(now() + Math.ceil(lastAttempt + interval - clock()));
  };
  function request({ auto = false, mode, quotaReads, ready, target, source } = {}) {
    const at = now();
    const attempt = clock();
    const eligible = accounts();
    const interval = auto ? refreshInterval(eligible) : 30000;
    const nextAllowedAt = until(interval);
    if (disabled || running || nextAllowedAt) return {
      started: false, nextAllowedAt, reason: disabled ? '此调试实例停用刷新' : running ? '刷新进行中' : '刷新冷却中'
    };
    if (auto && !canAutoRefresh({ mode, quotaReads, accounts: eligible, now: at, lastAttempt: at - (attempt - lastAttempt), ready })) {
      return { started: false, reason: '当前无需自动刷新', nextAllowedAt };
    }
    lastAttempt = attempt;
    lastWall = at;
    running = true;
    lastError = undefined;
    Promise.resolve().then(() => save({ lastAttempt: iso(at), nextAllowedAt: iso(at + 30000), nextAutoAt: iso(at + refreshInterval(eligible)) }))
      .then(() => run({ target, source, auto })).then(() => { lastOkAt = iso(now()); }, error => { lastError = String(error?.message || '刷新失败'); })
      .finally(() => { running = false; changed(); });
    changed();
    return { started: true, nextAllowedAt: iso(at + 30000) };
  }
  return {
    request,
    health: () => ({ running, lastAttempt: iso(lastWall), lastOkAt, lastError, nextAllowedAt: until(30000), nextAutoAt: until(refreshInterval(accounts())) })
  };
}




