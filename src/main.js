'use strict';

const path = require('node:path');
const { ConfigStore } = require('./config');
const { loadUser } = require('./auth');
const { loadTlsCredentials } = require('./cert');
const { createServer } = require('./server');

function main() {
  const store = new ConfigStore(process.env.MONITOR_CONFIG || undefined);
  const { config } = store;
  const user = loadUser(config.server.dataDir);
  if (!user) {
    console.error('No login configured. Run `npm run set-password` first.');
    process.exit(1);
  }
  const tls = loadTlsCredentials(config.server.tls, config.server.dataDir);
  const server = createServer({ store, user, tls });
  const { host, port } = config.server;
  server.listen(port, host, () => {
    console.log(`Server monitor listening on https://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(`Monitoring ${config.apps.length} service(s); data in ${path.resolve(config.server.dataDir)}`);
    console.log(`Quit scope: ${config.server.killScope}; editing from web UI: ${config.server.allowConfigEdit ? 'on' : 'off'}`);
    if (tls.selfSigned) console.log('Using a self-signed certificate: your browser will warn once; see README.');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}

main();
