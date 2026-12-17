import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { safeLabel, safeText } from './core/dedupe.mjs';
import { renewal } from './core/subscription.mjs';

export const defaults = {
  favoriteLanes: [], subscripts: {}, aliases: {}, renewals: {}, hidden: [], collapsed: {}, view: 'auto',
  display: 'remaining', showShort: true, privacy: false, alwaysSubscript: false, directOff: [], identityKeys: {}, thresholds: {}
};
export const directVendorIds = ['claude', 'codex', 'zcode', 'agy'];
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const entries = value => Object.entries(object(value));
const keyPattern = /^[\w.:-]+(?:#[a-f0-9]+)?$/;
const validKey = value => typeof value === 'string' && value.length <= 160 && keyPattern.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const uniqueKeys = list => Array.isArray(list) ? [...new Set(list.filter(validKey))].slice(0, 500) : [];
const validPeriod = value => typeof value === 'string' && /^(5h|day|week|month|credits|span:\d+[dhms])$/.test(value);
export function validateConfig(value, previous = defaults, accounts) {
  const raw = { ...previous, ...object(value) };
  const old = new Map(previous.favoriteLanes.map(f => [f.id, f]));
  const favorites = new Map();
  for (const f of (Array.isArray(raw.favoriteLanes) ? raw.favoriteLanes : []).slice(0, 50)) {
    if (!validKey(f?.id) || !validPeriod(f.period) || typeof f.title !== 'string' || !f.title.trim()) continue;
    const saved = old.get(f.id);
    const period = saved?.period || f.period;
    let members = uniqueKeys(f.members);
    if (accounts) members = members.filter(key => saved?.members.includes(key) || accounts.some(a => a.key === key && a.windows.some(w => w.period === period)));
    favorites.set(f.id, { id: f.id, title: safeText([...f.title.trim()].slice(0, 24).join('')), period, members, enabled: f.enabled !== false });
  }
  return {
    favoriteLanes: [...favorites.values()],
    subscripts: Object.fromEntries(entries(raw.subscripts).filter(([vendor]) => validKey(vendor)).map(([vendor, bucket]) => {
      const next = new Map();
      const used = new Set();
      for (const [id, number] of entries(bucket)) {
        if (!validKey(id) || !Number.isSafeInteger(number) || number < 1 || number > 1000000 || used.has(number)) continue;
        used.add(number);
        next.set(id, number);
      }
      return [vendor, Object.fromEntries(next)];
    })),
    aliases: Object.fromEntries(entries(raw.aliases).filter(([key, v]) => validKey(key) && typeof v === 'string' && v.trim()).map(([key, v]) => [key, safeLabel([...v.trim()].slice(0, 200).join(''))])),
    renewals: Object.fromEntries(entries(raw.renewals).filter(([key]) => validKey(key)).map(([key, v]) => [key, renewal(v)]).filter(([, v]) => v).slice(-500)),
    hidden: uniqueKeys(raw.hidden),
    collapsed: Object.fromEntries(entries(raw.collapsed).filter(([key]) => validKey(key)).map(([key, v]) => [key, v === true])),
    view: (['single', 'lanes'].includes(raw.view) || (typeof raw.view === 'string' && raw.view.startsWith('fav:') && favorites.get(raw.view.slice(4))?.enabled)) ? raw.view : 'auto',
    display: raw.display === 'used' ? 'used' : 'remaining',
    showShort: raw.showShort !== false, privacy: raw.privacy === true, alwaysSubscript: raw.alwaysSubscript === true,
    // 本机直读默认开启；这里只记用户关掉的厂商。旧版的 directClaude/directTarget 授权字段不再使用。
    directOff: Array.isArray(raw.directOff) ? [...new Set(raw.directOff.filter(v => directVendorIds.includes(v)))] : [],
    identityKeys: Object.fromEntries(entries(raw.identityKeys).filter(([key, value]) => /^pin:[a-f0-9]{24}$/.test(key) && validKey(value)).slice(-4000)),
    thresholds: Object.fromEntries(entries(raw.thresholds).filter(([key, v]) => ['critical', 'fast'].includes(key) && Number.isFinite(v) && v >= 1 && v <= 50))
  };
}

export function createStore(directory) {
  const queue = new Map();
  const path = name => join(directory, name + '.json');
  function read(name, fallback) {
    if (!directory) return fallback;
    try {
      const file = path(name);
      return statSync(file).size <= 8 * 1024 * 1024 ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
    }
    catch { return fallback; }
  }
  function write(name, value) {
    if (!directory) return Promise.resolve();
    const data = JSON.stringify(value);
    const previous = queue.get(name) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = path(name) + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, data, { mode: 0o600 });
        await rename(temp, path(name));
      } finally {
        await rm(temp, { force: true });
      }
    });
    queue.set(name, next);
    return next;
  }
  return { read, write, flush: () => Promise.allSettled([...queue.values()]) };
}
