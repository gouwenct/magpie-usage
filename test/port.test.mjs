import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_PORT } from '../lib/server.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

// 3497 与社区仓库的 page-amp-usage 冲突；默认端口须在清单、服务和带路页三处一致。
test('默认端口在清单、服务和带路页一致，且不再是 3497', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(DEFAULT_PORT, 3537);
  assert.equal(pkg.magpie.page.service.port, DEFAULT_PORT);
  assert.equal(pkg.magpie.page.service.option, 'port');
  assert.equal(pkg.magpie.options.port, DEFAULT_PORT);
  assert.match(read('page/boot.js'), new RegExp('port = ' + DEFAULT_PORT + ';'));
  for (const path of ['README.md', 'serve.mjs', 'lib/server.mjs', 'page/boot.js', 'package.json']) assert.doesNotMatch(read(path), /3497/, path);
});
