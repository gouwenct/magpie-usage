// 不依赖浏览器和 core 的纯逻辑：配置的乐观合并、赛道标签与刻度。
const instant = ['display', 'showShort', 'privacy'];

// 点击立即生效：未确认的改动盖在服务端配置上面，后点的盖住先点的；撤掉改动即回到服务端的值。
export function createConfig(initial) {
  let base = initial;
  const pending = [];
  return {
    get value() { return Object.assign({}, base, ...pending); },
    receive(values) {
      if (values?.configRevision < base.configRevision) return false;
      base = { ...base, ...values };
      return true;
    },
    begin(patch) {
      const names = Object.keys(patch), entry = {};
      for (const name of names) if (instant.includes(name)) entry[name] = patch[name];
      pending.push(entry);
      return {
        // 排队期间又点了同一个开关，这次就不必再发。
        superseded() {
          const later = pending.slice(pending.indexOf(entry) + 1);
          return names.every(name => name in entry && later.some(next => name in next));
        },
        end() {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
        }
      };
    }
  };
}
// 快照和保存结果走不同连接，晚到的旧快照不能盖掉新的；差得太多说明服务端时钟被调过，照常接受。
export function isLate(current, next) {
  if (current?.bootId !== next?.bootId) return false;
  const before = current?.prefs?.plugin?.configRevision, after = next?.prefs?.plugin?.configRevision;
  if (before != null && after != null && before !== after) return after < before;
  const gap = Date.parse(current?.generatedAt) - Date.parse(next?.generatedAt);
  return gap > 0 && gap < 60000;
}

const labels = { '5h': '5H', day: '1D', week: '7D', month: '30D', credits: '积分' };
export function trackLabel(period = '') {
  const match = /^span:(\d+)([dhms])$/.exec(period);
  return labels[period] || (match ? match[1] + { d: 'D', h: 'H', m: '分', s: '秒' }[match[2]] : period);
}
// 起点与重置点之间的整数刻度，left 为距重置的秒数。
const steps = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 432000, 604800, 864000];
export function axisTicks(span) {
  if (!Number.isFinite(span)) return [];
  const step = steps.find(size => span / size <= 7) || span / 5;
  const result = [];
  for (let left = (Math.ceil(span / step) - 1) * step; left > 0; left -= step) {
    if (span - left > step * .35) result.push({ position: 1 - left / span, left });
  }
  return result;
}
