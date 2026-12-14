// A tiny local-only control channel for the macOS menu bar app: plain HTTP over a unix socket.
// There is no password here on purpose; the socket lives in a 0700 directory and is chmod 0600, so only
// the same macOS user can reach it, and that user can already do everything the dashboard can.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import type { AppManager } from './apps.ts';
import type { ServerSettings, ConfigStore } from './config.ts';
import type { Tls } from './cert.ts';
import type { TrackedDisk } from './api.ts';
import type { DiskTable } from './disks.ts';
import { describeDrive } from './limits.ts';

const { version } = pkg;
const DISKS_WAIT_MS = 1500;

export interface ControlServer {
  server: http.Server;
  listen(file: string): Promise<void>;
  close(): void;
}

function createControlServer({ manager, disks, settings, store, tls, needsSetup = () => false }: {
  manager: AppManager;
  disks: DiskTable;
  settings: ServerSettings;
  store: ConfigStore;
  tls: Tls;
  needsSetup?: () => boolean;
}): ControlServer {
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  };

  // The drives marked as tracked, with the zone each is in. The menu bar asks every few seconds and gives up after a few
  // more, so a slow or broken `diskutil` must never hold up (or fail) the services' status: it just leaves them out.
  async function trackedDisks(): Promise<TrackedDisk[]> {
    if (store.config.trackedDisks.size === 0) return []; // nothing to look at, so nothing is read
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drives = await Promise.race([
        disks.drives(),
        new Promise<null>((resolve) => { timer = setTimeout(resolve, DISKS_WAIT_MS, null); }),
      ]);
      return (drives ?? [])
        .filter((d) => store.isTracked(d.key))
        .map((d) => describeDrive(d, store.diskLimits(d.key), true))
        .map((d) => ({ id: d.key, name: d.name, zone: d.zone, usedBytes: d.usedBytes, sizeBytes: d.sizeBytes }));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/status') {
        const [apps, trackedDrives] = await Promise.all([
          manager.status({ affectingStatus: true }), // the rest are for the dashboard only
          trackedDisks(),
        ]);
        return send(res, 200, {
          version,
          port: settings.port,
          selfSigned: tls.selfSigned,
          needsSetup: needsSetup(),
          pollSeconds: store.polling.menuBarSeconds, // changed from the dashboard; the menu bar app follows it
          apps: apps.map(({ id, name, status, detail, canStart }) => ({ id, name, status, detail, canStart })),
          disks: trackedDrives,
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

  let socketPath: string | null = null;
  return {
    server,
    listen(file: string): Promise<void> {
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

export { createControlServer };
