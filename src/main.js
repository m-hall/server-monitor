'use strict';

const path = require('node:path');
const { loadConfig } = require('./config');
const { loadUser } = require('./auth');
const { loadTlsCredentials } = require('./cert');
const { createServer } = require('./server');

function main() {
  const configFile = process.env.MONITOR_CONFIG || undefined;
  const config = loadConfig(configFile);
  const user = loadUser(config.server.dataDir);
  if (!user) {
    console.error('No login configured. Run `npm run set-password` first.');
    process.exit(1);
  }
  const tls = loadTlsCredentials(config.server.tls, config.server.dataDir);
  const server = createServer({ config, user, tls });
  const { host, port } = config.server;
  server.listen(port, host, () => {
    console.log(`Server monitor listening on https://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(`Monitoring ${config.apps.length} app(s); data in ${path.resolve(config.server.dataDir)}`);
    if (tls.selfSigned) console.log('Using a self-signed certificate: your browser will warn once; see README.');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}

main();
