
import { parseArgs } from 'node:util';
import { startServer } from './lib/server.mjs';

try {
  const { values } = parseArgs({ options: { port: { type: 'string' }, config: { type: 'string' },
    fixture: { type: 'string' }, 'read-only': { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('node serve.mjs [--port 3497] [--config <目录>] [--fixture <JSON 文件>] [--read-only]');
  } else {
    const handle = await startServer({ ...values, readOnly: values['read-only'] || process.env.USAGE_LEFT_READ_ONLY === '1',
      stateDir: process.env.USAGE_LEFT_STATE_DIR });
    console.log('剩余usage ' + (handle.reused ? '复用 ' : '') + 'http://127.0.0.1:' + handle.port + '/');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await handle.close(); });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
