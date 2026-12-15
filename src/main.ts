import path from 'node:path';
import { ConfigStore } from './config.ts';
import { loadUser } from './auth.ts';
import { loadTlsCredentials } from './cert.ts';
import { createServer } from './server.ts';
import { createControlServer } from './control.ts';
import type { ControlServer } from './control.ts';
import { updatesFromEnvironment } from './updates.ts';
import pkg from '../package.json' with { type: 'json' };

// Exit codes the macOS app understands.
const EXIT_NO_LOGIN = 1;
const EXIT_PORT_IN_USE = 3;

function main(): void {
  const store = new ConfigStore(process.env.MONITOR_CONFIG || undefined);
  const { config } = store;
  const user = loadUser(config.server.dataDir);
  // The macOS app passes a one-time token so a brand-new install can create its login in the browser.
  // Without it (plain `npm start`), a missing login is an error and `npm run set-password` is the way in.
  const setupToken = process.env.MONITOR_SETUP_TOKEN || null;
  if (!user && !setupToken) {
    console.error('No login configured. Run `npm run set-password` first.');
    process.exit(EXIT_NO_LOGIN);
  }
  const tls = loadTlsCredentials(config.server.tls, config.server.dataDir);
  // The menu bar app says (in the environment) where to look for new versions and where it is, which is what lets the
  // dashboard and the iOS app offer "Check for Updates" and "Install and Restart".
  const updates = updatesFromEnvironment(process.env, pkg.version, config.server.allowUpdate);
  const server = createServer({ store, user, tls, setupToken, updates });
  const { host, port } = config.server;

  let control: ControlServer | null = null;
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    if (control) control.close();
    updates?.stop();
    server.close(() => process.exit(0));
    server.closeAllConnections(); // browsers keep connections open, which would stall close()
    setTimeout(() => process.exit(0), 2000).unref();
  };

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use. Is another copy of Server Monitor running?`);
      process.exit(EXIT_PORT_IN_USE);
    }
    console.error(err);
    process.exit(1);
  });

  server.listen(port, host, async () => {
    console.log(`Server monitor listening on https://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(`Monitoring ${config.apps.length} service(s); data in ${path.resolve(config.server.dataDir)}`);
    console.log(`Quit scope: ${config.server.killScope}; editing from web UI: ${config.server.allowConfigEdit ? 'on' : 'off'}`);
    if (tls.selfSigned) console.log('Using a self-signed certificate: your browser will warn once; see README.');
    if (!user) console.log('No login yet: waiting for it to be created from the app (setup mode).');
    if (updates) {
      console.log(`Updates: looking in ${updates.repository}; installing from the dashboard ${config.server.allowUpdate ? 'on' : 'off'}`);
      updates.startAutomaticChecks();
    }

    if (process.env.MONITOR_CONTROL_SOCKET) {
      control = createControlServer({ manager: server.manager, disks: server.disks, settings: config.server, store, tls, needsSetup: () => server.needsSetup() });
      try {
        await control.listen(process.env.MONITOR_CONTROL_SOCKET);
        console.log(`Control socket: ${process.env.MONITOR_CONTROL_SOCKET}`);
      } catch (err) {
        console.error(`Could not open control socket: ${(err as Error).message}`);
      }
    }
  });

  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
  // When launched by the menu bar app, our stdin is a pipe it holds open. If the app dies (even by crash),
  // the pipe closes and we shut down instead of lingering as an orphan.
  if (process.env.MONITOR_EXIT_ON_STDIN_CLOSE) {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
}

main();
