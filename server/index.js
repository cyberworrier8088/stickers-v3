import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = openDb(join(config.dataDir, 'stickers.db'));
const app = createApp({ config, db });
const server = createServer(app.handle).listen(config.port, () => {
  console.log(`Stickers is at ${config.baseUrl}`);
  app.slack.start();
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    app.slack.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeIdleConnections();
  });
}
