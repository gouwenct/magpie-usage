import assert from 'node:assert/strict';
import test from 'node:test';
import { computeSpeed, median, mergeUsage, replySpeed, speedSummary } from '../lib/core/speed.mjs';
import { quotaLevel, speedText } from '../lib/core/presentation.mjs';

const now = Date.parse('2026-11-28T04:41:00Z');
const minute = 60000;
let seq = 0;
const raw = (other = {}) => ({ rid: 'r' + seq++, t: new Date(now - minute).toISOString(), provider: 'claude', providerAccount: 'claude/a',
  model: 'claude-opus', in: 10, out: 1000, ms: 11000, ttft_ms: 1000, status: 200, ...other });
const account = { key: 'a', vendor: 'anthropic', on: true, pins: ['claude/a'], providers: ['claude'] };
const speedOf = rows => computeSpeed(mergeUsage([], rows, now), [account], now).byAccount.get('a');

test('Magpie 口径：单次速度 = out / (ms − ttft)，过滤 out < 100、解码窗口 < 100ms、> 10000 t/s 与失败回复', () => {
  const row = (other = {}) => mergeUsage([], [raw(other)], now)[0];
  assert.deepEqual(replySpeed(row()), { kind: 'decode', value: 100, ttft: 1000 });
  assert.equal(replySpeed(row({ out: 99 })), undefined, 'out < 100 不统计');
  assert.equal(replySpeed(row({ ms: 1099, ttft_ms: 1000 })), undefined, '解码窗口 < 100ms 不统计');
  assert.equal(replySpeed(row({ ms: 1100, ttft_ms: 1000 })).value, 10000, '恰好 100ms、10000 t/s 仍统计');
  assert.equal(replySpeed(row({ out: 1001, ms: 1100, ttft_ms: 1000 })), undefined, '> 10000 t/s 不统计');
  assert.equal(replySpeed(row({ status: 500 })), undefined, 'HTTP 失败不统计');
  assert.equal(replySpeed(row({ err: 'overloaded' })), undefined, '带错误不统计');
  assert.equal(replySpeed(row({ status: 'error' })), undefined, '状态文字为错误不统计');
});

test('账号速度取近 60 分钟最近 20 次合格回复的中位数，同时给首字时间中位数', () => {
  assert.equal(median([]), undefined);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  // 解码 10s / 5s / 2s → 100 / 200 / 500 t/s，中位数 200；首字 1s / 2s / 3s → 2s。
  const speed = speedOf([raw({ ms: 11000, ttft_ms: 1000 }), raw({ ms: 7000, ttft_ms: 2000 }), raw({ ms: 5000, ttft_ms: 3000 }),
    raw({ out: 50, ms: 100 }), raw({ t: new Date(now - 61 * minute).toISOString(), ms: 1100 })]);
  assert.deepEqual([speed.outTps, speed.ttftMs, speed.tpsCount], [200, 2000, 3]);
  // 超过 20 次只取最近 20 次：最近 20 次 100 t/s，更早的 5 次 5000 t/s 不影响。
  const many = [...Array.from({ length: 20 }, (_, i) => raw({ t: new Date(now - (i + 1) * 1000).toISOString() })),
    ...Array.from({ length: 5 }, (_, i) => raw({ t: new Date(now - (30 + i) * minute).toISOString(), ms: 1200, ttft_ms: 1000 }))];
  const recent = speedOf(many);
  assert.deepEqual([recent.outTps, recent.tpsCount], [100, 20]);
});

test('无首字时间的回复只给下限 out / ms，与实测分开统计；有实测时优先显示实测', () => {
  const floorOnly = speedOf([raw({ ttft_ms: undefined, ms: 31250 }), raw({ ttft_ms: undefined, ms: 31250 }), raw({ ttft_ms: undefined, out: 80, ms: 1000 })]);
  assert.equal(floorOnly.outTps, undefined);
  assert.equal(Math.round(floorOnly.floorTps), 32);
  assert.equal(floorOnly.floorCount, 2);
  assert.deepEqual(speedText(floorOnly), { text: '≥32 t/s', kind: 'floor' });
  const mixed = speedOf([raw({ ttft_ms: undefined, ms: 100000 }), raw({ ms: 6000, ttft_ms: 1000 })]);
  assert.deepEqual([mixed.outTps, mixed.floorTps], [200, 10], '下限不混入实测中位数');
  assert.deepEqual(speedText(mixed), { text: '200 t/s', kind: 'decode' });
});

test('没有合格回复时速度显示 —，消耗仍按近 5 分钟 in + out 计', () => {
  const speed = speedOf([raw({ out: 20, ms: 900 }), raw({ status: 429 })]);
  assert.deepEqual([speed.outTps, speed.floorTps], [undefined, undefined]);
  assert.deepEqual(speedText(speed), { text: '—' });
  assert.equal(speed.tpm5, (30 + 1010) / 5);
  assert.deepEqual(speedText({}), { text: '—' });
  assert.deepEqual(speedSummary([], now), { outTps: undefined, ttftMs: undefined, tpsCount: 0, floorTps: undefined, floorCount: 0 });
});

test('额度圆点：同周期取最紧窗口，3 富余 · 2 正常 · 1 偏快/告急 · 用完 · 陈旧', () => {
  const w = (status, other = {}) => ({ remainingPct: 50, pace: { status }, freshness: { status: 'live' }, ...other });
  const on = { on: true };
  assert.equal(quotaLevel([w('slow')], on), 3);
  assert.equal(quotaLevel([w('idle'), w('slow')], on), 3);
  assert.equal(quotaLevel([w('on-track')], on), 2);
  assert.equal(quotaLevel([w('slow'), w('on-track')], on), 2, '取最紧的窗口');
  assert.equal(quotaLevel([w('slow'), w('fast')], on), 1);
  assert.equal(quotaLevel([w('critical')], on), 1);
  assert.equal(quotaLevel([w('slow'), w('exhausted', { remainingPct: 0 })], on), 'out', '任一窗口用完就算用完');
  assert.equal(quotaLevel([w('on-track', { remainingPct: 0 })], on), 'out');
  assert.equal(quotaLevel([w('slow')], { on: false }), 'stale', '已关闭');
  assert.equal(quotaLevel([w('slow', { freshness: { status: 'stale' } })], on), 'stale', '读数陈旧');
  assert.equal(quotaLevel([w('exhausted', { remainingPct: 0, freshness: { status: 'stale' } }), w('slow')], on), 'stale', '最紧窗口陈旧时显示空心圈');
  assert.equal(quotaLevel([w('unknown')], on), 'stale');
  assert.equal(quotaLevel([], on), 'stale');
});
