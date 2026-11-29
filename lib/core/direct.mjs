import { norm, pinReference } from './dedupe.mjs';

// 本机直读的厂商：provider 只认本机目录里原生的这几种登录；名称用于提示文案。
export const directVendors = {
  claude: { name: 'Claude Code', provider: /^(claude|anthropic)$/ },
  codex: { name: 'Codex', provider: /^(codex|chatgpt)$/ },
  zcode: { name: 'ZCode', provider: /^zcode$/ },
  agy: { name: 'Antigravity CLI', provider: /^(agy-cli|antigravity)$/ }
};
export const directSource = vendor => 'direct:' + vendor;
export const isDirectSource = source => typeof source === 'string' && source.startsWith('direct:');
export const vendorForProvider = provider => Object.keys(directVendors).find(v => directVendors[v].provider.test(String(provider || '')));
const seatKinds = ['account', 'subscription'];

// 旧调用只传 Claude 的状态；新调用为 { directoryReady, vendors: { claude: {...}, codex: {...} } }。
export function directStatuses(status = {}) {
  return status.vendors || { claude: status };
}

// 原始目录里每个厂商按邮箱唯一的本机席位，才能拿到 directSeat；展示去重不能证明席位唯一（N5）。
export function markDirectSeats(directory, merged) {
  for (const [vendor, spec] of Object.entries(directVendors)) {
    const seats = directory.filter(a => spec.provider.test(a.provider) && seatKinds.includes(a.kind) && a.user);
    for (const seat of seats) {
      if (seats.filter(a => norm(a.user) === norm(seat.user)).length !== 1) continue;
      const pin = seat.pin || seat.provider + '/' + seat.id;
      const display = merged.find(a => a.pins.includes(pin));
      if (display) { display.directSeat = pinReference(pin); display.directVendor = vendor; }
    }
  }
}

export function selectDirectAccount(accounts, { vendor = 'claude', email, directoryReady } = {}) {
  const spec = directVendors[vendor];
  if (!spec || !email || !directoryReady) return;
  const matches = accounts.filter(a => a.local && a.kind !== 'key' && a.providers?.some(p => spec.provider.test(p)) &&
    norm(a.user) === norm(email));
  if (matches.length === 1 && matches[0].directoryEntry && matches[0].directSeat && matches[0].directVendor === vendor &&
      spec.provider.test(matches[0].provider)) return matches[0];
}
