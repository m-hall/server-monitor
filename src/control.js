'use strict';

// A tiny local-only control channel for the macOS menu bar app: plain HTTP over a unix socket.
// There is no password here on purpose; the socket lives in a 0700 directory and is chmod 0600, so only
// the same macOS user can reach it, and that user can already do everything the dashboard can.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { version } = require('../package.json');

function createControlServer({ manager, settings, store, tls, needsSetup = () => false }) {
  const send = (res, status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/status') {
        const apps = await manager.status({ affectingStatus: true }); // the rest are for the dashboard only
        return send(res, 200, {
          version,
          port: settings.port,
          selfSigned: tls.selfSigned,
          needsSetup: needsSetup(),
          pollSeconds: store.polling.menuBarSeconds, // changed from the dashboard; the menu bar app follows it
          apps: apps.map(({ id, name, status, detail, canStart }) => ({ id, name, status, detail, canStart })),
        });
      }
      const m = /^\/apps\/([a-z0-9][a-z0-9_-]{0,63})\/start$/.exec(url.pathname);
      if (req.method === 'POST' && m) {
        const result = await manager.start(m[1]);
        if (result.ok) console.log(`${new Date().toISOString()} start "${m[1]}" requested from the menu bar`);
        return send(res, result.code, result.ok ? { ok: true } : { error: result.error });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error(err);
      return send(res, 500, { error: 'Internal error' });
    }
  });

  let socketPath = null;
  return {
    server,
    listen(file) {
      socketPath = file;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.rmSync(file, { force: true }); // stale socket from a crashed run
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(file, () => {
          fs.chmodSync(file, 0o600);
          resolve();
        });
      });
    },
    close() {
      server.close();
      if (socketPath) fs.rmSync(socketPath, { force: true });
    },
  };
}

module.exports = { createControlServer };
