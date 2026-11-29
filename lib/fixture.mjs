import { readFile } from 'node:fs/promises';
import { time } from './core/periods.mjs';

const timestamps = new Set(['t', 'at', 'start', 'resetsAt', 'readAt', 'lastServedAt', 'runsOutAt', 'until', 'since', 'prevAt']);
export async function readFixture(path, now) {
  if (!path) return null;
  const fixture = JSON.parse(await readFile(path, 'utf8'));
  const epoch = time(fixture.relativeTo);
  if (!Number.isFinite(epoch) && !fixture.demoIdentities) return fixture;
  const delta = Number.isFinite(epoch) ? now - epoch : 0;
  const identities = Object.fromEntries(Object.entries(fixture.demoIdentities || {}).map(([key, parts]) => [key, parts.join('@')]));
  function shift(value, field) {
    if (Array.isArray(value)) return value.map(v => shift(v, ''));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shift(v, k)]));
    if (typeof value === 'string' && Object.hasOwn(identities, value)) return identities[value];
    const old = timestamps.has(field) ? time(value) : NaN;
    return Number.isFinite(old) ? new Date(old + delta).toISOString() : value;
  }
  return shift(fixture, '');
}


