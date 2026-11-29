
import { startServer } from './lib/server.mjs';

let instance;
export default {
  id: 'magpie-usage-left',
  async server(input = {}, options = {}) {
    instance ??= startServer({ directory: input.directory, port: options.port,
      stateDir: process.env.USAGE_LEFT_STATE_DIR, readOnly: process.env.USAGE_LEFT_READ_ONLY === '1' });
    try { await instance; }
    catch (error) { instance = undefined; throw error; }
    return {};
  }
};
