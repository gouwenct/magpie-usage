import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Magpie 要求插件页 10 秒内经桥接脚本发出 hello，否则显示"此页面停止工作"
test('带路页在 boot.js 之前加载 Magpie 桥接脚本', async () => {
  const html = await readFile(new URL('../page/index.html', import.meta.url), 'utf8');
  const bridge = html.indexOf('src="_magpie/bridge.js"');
  const boot = html.indexOf('src="boot.js"');
  assert.ok(bridge >= 0, '缺少 _magpie/bridge.js');
  assert.ok(boot > bridge, 'bridge.js 必须在 boot.js 之前');
});
