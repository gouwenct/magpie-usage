import { norm } from './dedupe.mjs';
import { classifyPeriod } from './periods.mjs';

export function windowIdentity(raw, card = {}) {
  const { period } = classifyPeriod(raw);
  return [norm(raw.id || raw.name || '额度'), period, norm(raw.unit),
    norm(raw.scope?.model || raw.model || card.model), norm(raw.scope?.pool || raw.pool || card.pool)];
}
export const windowKey = (raw, card) => JSON.stringify(windowIdentity(raw, card));

// Omitted routing fields may inherit only from a single compatible window.
export function relatedWindow(entries, raw, card = {}) {
  const identity = windowIdentity(raw, card);
  const matches = [...entries].filter(([, old]) => {
    const peer = windowIdentity(old.raw, old.card);
    return identity[0] === peer[0] && identity[1] === peer[1] &&
      identity.slice(2).every((value, i) => !value || !peer[i + 2] || value === peer[i + 2]);
  });
  return matches.length === 1 ? matches[0] : undefined;
}
