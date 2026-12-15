// A real Server Monitor server on a temporary folder, for the iOS app's tests (ios/test.sh) and for trying the app in
// the simulator. It prints one line of JSON, {"port", "fingerprint", "username", "password", "pid"}, when it is ready,
// and runs until it is stopped. It uses this Mac's real process list and disks; the services are made up.
//
//   node ios/Tests/fixture-server.ts [port]

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hashPassword } from '../../src/auth.ts';
import { loadTlsCredentials } from '../../src/cert.ts';
import { ConfigStore } from '../../src/config.ts';
import { createServer } from '../../src/server.ts';

const USERNAME = 'mia';
const PASSWORD = 'a-long-test-password';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-ios-'));
const configFile = path.join(dir, 'config.json');
fs.writeFileSync(configFile, JSON.stringify({
  server: { dataDir: 'data' },
  apps: [
    // a process this one started and keeps running (the monitor never counts itself, or the processes above it)
    { id: 'always-on', name: 'Always on', description: 'Runs as long as the fixture does', check: { type: 'process', pattern: 'sleep 3999' } },
    // nothing listens here, so it is offline until started
    { id: 'idle-port', name: 'Idle port', check: { type: 'port', port: 1 }, start: 'sleep 3017', process: { pattern: 'sleep 3017' }, startGraceSeconds: 0 },
    { id: 'dashboard-only', name: 'Only on the dashboard', check: { type: 'port', port: 2 }, affectsStatus: false },
  ],
}));

const alwaysOn = spawn('sleep', ['3999'], { stdio: 'ignore' });
const store = new ConfigStore(configFile);
const tls = loadTlsCredentials(store.config.server.tls, store.config.server.dataDir);
const user = { username: USERNAME, passwordHash: await hashPassword(PASSWORD) };
const server = createServer({ store, user, tls });

const wanted = Number(process.argv[2] || 0);
await new Promise<void>((resolve) => server.listen(wanted, '0.0.0.0', resolve));
const { port } = server.address() as net.AddressInfo;
const fingerprint = new crypto.X509Certificate(tls.cert).fingerprint256.replaceAll(':', '');
console.log(JSON.stringify({ port, fingerprint, username: USERNAME, password: PASSWORD, pid: process.pid }));

const stop = () => {
  alwaysOn.kill();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
