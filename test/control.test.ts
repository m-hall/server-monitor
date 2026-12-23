import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hashPassword, saveUser } from '../src/auth.ts';
import { ConfigStore } from '../src/config.ts';
import { createControlServer } from '../src/control.ts';
import { DiskTable } from '../src/disks.ts';
import type { DiskReader } from '../src/disks.ts';
import type { AppManager } from '../src/apps.ts';

const MAIN = path.resolve(import.meta.dirname, '..', 'src', 'main.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const free = portOf(s);
      s.close(() => resolve(free));
    });
  });

function viaSocket(socketPath: string, method: string, urlPath: string, body?: string) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = http.request({ socketPath, method, path: urlPath }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Starts the real src/main.ts the way the macOS app does, in a throwaway directory.
async function launch(t: TestContext, { apps = [], port, env = {} }: { apps?: object[]; port?: number; env?: Record<string, string> } = {}) {
  // short path: unix socket paths are limited to ~104 bytes
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  const listenPort = port || (await freePort());
  fs.writeFileSync(config, JSON.stringify({ server: { host: '127.0.0.1', port: listenPort }, apps }));
  saveUser(path.join(dir, 'data'), 'mia', await hashPassword('a-long-test-password'));
  const socket = path.join(dir, 'control.sock');

  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, MONITOR_CONFIG: config, MONITOR_CONTROL_SOCKET: socket, MONITOR_EXIT_ON_STDIN_CLOSE: '1', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (c) => (output += c));
  child.stderr.on('data', (c) => (output += c));
  const exited = new Promise<Exit>((r) => child.once('exit', (code, signal) => r({ code, signal })));

  for (let i = 0; i < 100 && !fs.existsSync(socket); i++) {
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  return { child, socket, exited, port: listenPort, dir, output: () => output };
}

test('control socket reports status and starts services', async (t) => {
  const appPort = await freePort();
  const { socket, port } = await launch(t, {
    apps: [
      {
        id: 'echo', name: 'Echo', check: { type: 'port', port: appPort },
        start: `node -e "require('net').createServer().listen(${appPort},'127.0.0.1');setTimeout(()=>process.exit(),10000)"`,
      },
      { id: 'nostart', name: 'No start', check: { type: 'port', port: await freePort() } },
    ],
  });

  assert.equal(fs.statSync(socket).mode & 0o777, 0o600); // only this user
  const status = await viaSocket(socket, 'GET', '/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.port, port);
  assert.equal(status.json.selfSigned, true);
  assert.equal(status.json.pollSeconds, 3); // how often the menu bar app should ask (Settings changes it)
  assert.deepEqual(status.json.apps.map((a: any) => [a.id, a.status, a.canStart]), [['echo', 'offline', true], ['nostart', 'offline', false]]);
  assert.equal('processes' in status.json.apps[0], false); // only what the menu needs

  assert.equal((await viaSocket(socket, 'POST', '/apps/nostart/start')).status, 400);
  assert.equal((await viaSocket(socket, 'POST', '/apps/nope/start')).status, 404);
  assert.equal((await viaSocket(socket, 'GET', '/other')).status, 404);
  assert.equal((await viaSocket(socket, 'POST', '/apps/echo/start')).status, 202);

  let state: string | undefined;
  for (let i = 0; i < 40 && state !== 'online'; i++) {
    await sleep(250);
    state = (await viaSocket(socket, 'GET', '/status')).json.apps[0].status;
  }
  assert.equal(state, 'online');
});

test('the menu bar app can set the names for the certificate, and the next start makes it', async (t) => {
  const { socket, dir } = await launch(t);
  assert.deepEqual((await viaSocket(socket, 'GET', '/status')).json.certificateNames, []);

  const set = await viaSocket(socket, 'POST', '/certificate-names', JSON.stringify({ names: ['your.domain.com'] }));
  assert.equal(set.status, 200);
  assert.deepEqual(set.json.names, ['your.domain.com']);
  assert.deepEqual((await viaSocket(socket, 'GET', '/status')).json.certificateNames, ['your.domain.com']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).server.tls, { altNames: ['your.domain.com'] });

  const bad = await viaSocket(socket, 'POST', '/certificate-names', JSON.stringify({ names: ['not a host'] }));
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /not a host name or an IP address/);
  assert.doesNotMatch(bad.json.error, /^config:/);
  assert.equal((await viaSocket(socket, 'POST', '/certificate-names', 'nonsense')).status, 400);
  assert.equal((await viaSocket(socket, 'POST', '/certificate-names', JSON.stringify({}))).status, 400);
  assert.deepEqual((await viaSocket(socket, 'GET', '/status')).json.certificateNames, ['your.domain.com']); // refused means unchanged
});

test('control socket leaves out services that are observe only', async (t) => {
  const { socket } = await launch(t, {
    apps: [
      { id: 'shown', name: 'Shown', check: { type: 'port', port: await freePort() } },
      { id: 'hidden', name: 'Hidden', observeOnly: true, check: { type: 'port', port: await freePort() } },
    ],
  });
  assert.deepEqual((await viaSocket(socket, 'GET', '/status')).json.apps.map((a: any) => a.id), ['shown']);
});

test('closing stdin (the app dying) shuts the server down and removes the socket', async (t) => {
  const { child, socket, exited } = await launch(t);
  assert.ok(fs.existsSync(socket));
  child.stdin.end();
  const result = await Promise.race<Exit | 'timeout'>([exited, sleep(5000).then(() => 'timeout' as const)]);
  assert.notEqual(result, 'timeout', 'server should exit when stdin closes');
  assert.equal((result as Exit).code, 0);
  assert.equal(fs.existsSync(socket), false);
});

test('SIGTERM shuts down cleanly even with an open browser connection', async (t) => {
  const { child, exited, port } = await launch(t);
  const idle = net.connect(port, '127.0.0.1'); // a lingering client, like a browser keep-alive
  idle.on('error', () => {});
  await new Promise((resolve, reject) => { idle.once('connect', resolve); idle.once('error', reject); }); // fail fast, never wait forever
  child.kill('SIGTERM');
  const result = await Promise.race<Exit | 'timeout'>([exited, sleep(5000).then(() => 'timeout' as const)]);
  assert.notEqual(result, 'timeout');
  assert.equal((result as Exit).code, 0);
  idle.destroy();
});

test('exits with code 3 when the port is taken', async (t) => {
  const blocker = net.createServer();
  await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
  t.after(() => blocker.close());
  const { exited, output } = await launch(t, { port: portOf(blocker) });
  const result = await Promise.race<Exit | 'timeout'>([exited, sleep(5000).then(() => 'timeout' as const)]);
  assert.equal((result as Exit).code, 3);
  assert.match(output(), /already in use/);
});

test('exits with code 1 when no login exists yet', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ apps: [] }));
  const child = spawn(process.execPath, [MAIN], { env: { ...process.env, MONITOR_CONFIG: config }, stdio: 'ignore' });
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 1);
});

test('a stale socket file from a crashed run is replaced', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = path.join(dir, 'control.sock');
  fs.writeFileSync(socket, 'stale');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ server: { host: '127.0.0.1', port: await freePort() }, apps: [] }));
  saveUser(path.join(dir, 'data'), 'mia', await hashPassword('a-long-test-password'));
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, MONITOR_CONFIG: config, MONITOR_CONTROL_SOCKET: socket }, stdio: 'ignore',
  });
  t.after(() => child.kill('SIGKILL'));
  let ok = false;
  for (let i = 0; i < 50 && !ok; i++) {
    await sleep(100);
    try { ok = (await viaSocket(socket, 'GET', '/status')).status === 200; } catch { /* not up yet */ }
  }
  assert.ok(ok);
});

test('a fresh install with a setup token starts in setup mode and the app is told so', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  const socket = path.join(dir, 'control.sock');
  const port = await freePort();
  fs.writeFileSync(config, JSON.stringify({ server: { host: '127.0.0.1', port }, apps: [] }));
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, MONITOR_CONFIG: config, MONITOR_CONTROL_SOCKET: socket, MONITOR_SETUP_TOKEN: 'tok-123', MONITOR_EXIT_ON_STDIN_CLOSE: '1' },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  t.after(() => child.kill('SIGKILL'));
  let status: any;
  for (let i = 0; i < 60 && !status; i++) {
    await sleep(100);
    try { status = (await viaSocket(socket, 'GET', '/status')).json; } catch { /* not up yet */ }
  }
  assert.ok(status, 'control socket should be up even before a login exists');
  assert.equal(status.needsSetup, true);

  // finish setup through the real form, then the status flips
  const body = new URLSearchParams({ token: 'tok-123', username: 'mia', password: 'a-long-test-password', confirm: 'a-long-test-password' }).toString();
  const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port, method: 'POST', path: '/setup', rejectUnauthorized: false,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (r) => { r.resume(); r.on('end', () => resolve(r)); });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(res.statusCode, 303);
  assert.equal((await viaSocket(socket, 'GET', '/status')).json.needsSetup, false);
  assert.ok(fs.existsSync(path.join(dir, 'data', 'users.json')));
});

// Two drives on the machine: a 1000 byte stick (400 used) and a 2000 byte backup drive (1900 used).
const drivesReader = (overrides: Partial<DiskReader> = {}): DiskReader => ({
  list: async () => ({
    AllDisksAndPartitions: [
      { DeviceIdentifier: 'disk8', Size: 1000, Partitions: [{ DeviceIdentifier: 'disk8s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }] },
      { DeviceIdentifier: 'disk9', Size: 2000, Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 2000, VolumeName: 'Backup', MountPoint: '/Volumes/Backup' }] },
    ],
  }),
  apfs: async () => ({ Containers: [] }),
  info: async (id) => ({ MediaName: id === 'disk8' ? 'Stick' : 'Backup', Internal: false, BusProtocol: 'USB' }),
  space: async (mountPoint) => (mountPoint === '/Volumes/Stick' ? { totalBytes: 1000, freeBytes: 600 } : { totalBytes: 2000, freeBytes: 100 }),
  ...overrides,
});

// The control socket on its own, with fake services and drives, in a throwaway directory.
async function controlWith(t: TestContext, { config = {}, reader = drivesReader() }: { config?: object; reader?: DiskReader } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ apps: [], ...config }));
  const store = new ConfigStore(file);
  const manager = { status: async () => [{ id: 'a', name: 'A', status: 'online', detail: 'fine', canStart: false }] } as unknown as AppManager;
  const disks = new DiskTable({ reader });
  const control = createControlServer({
    manager, disks, settings: store.config.server, store, tls: { selfSigned: true } as any,
  });
  const socket = path.join(dir, 'control.sock');
  await control.listen(socket);
  t.after(() => control.close());
  return { socket, store, disks };
}

test('control socket tells the menu bar about tracked drives only', async (t) => {
  const { socket } = await controlWith(t, {
    config: {
      trackedDisks: ['Stick · 1000', 'Backup · 2000', 'Gone · 5'],
      diskLimits: { 'Backup · 2000': { cloudy: { percent: 50 }, stormy: { bytes: 1950 } } },
    },
  });
  const { json } = await viaSocket(socket, 'GET', '/status');
  assert.equal(json.apps.length, 1);
  assert.deepEqual(json.disks, [ // a tracked drive that isn't connected is not listed
    { id: 'Stick · 1000', name: 'Stick', nickname: 'Sti', symbol: 'external', zone: 'sunny', disconnected: false, usedBytes: 400, sizeBytes: 1000, cloudyFromBytes: 800, stormyFromBytes: 950 }, // 40% of 1000: under the default 80%
    { id: 'Backup · 2000', name: 'Backup', nickname: 'Bac', symbol: 'external', zone: 'cloudy', disconnected: false, usedBytes: 1900, sizeBytes: 2000, cloudyFromBytes: 1000, stormyFromBytes: 1950 }, // over 50%, under 1950 bytes
  ]);
});

test('control socket leaves untracked drives alone, and does not even read the disks when there are none tracked', async (t) => {
  let reads = 0;
  const { socket, store } = await controlWith(t, { config: { trackedDisks: ['Backup · 2000'] }, reader: drivesReader({ list: async () => { reads += 1; return { AllDisksAndPartitions: [] }; } }) });
  assert.deepEqual((await viaSocket(socket, 'GET', '/status')).json.disks, []);
  assert.equal(reads, 1);

  store.setDisk('Backup · 2000', { limits: null, tracked: false });
  assert.deepEqual((await viaSocket(socket, 'GET', '/status')).json.disks, []);
  assert.equal(reads, 1); // still the one read from before
});

test('a tracked drive that is unplugged stays in the menu bar as stormy, with what was last read from it', async (t) => {
  let unplugged = false;
  const reader = drivesReader({
    list: async () => ({
      AllDisksAndPartitions: [
        { DeviceIdentifier: 'disk8', Size: 1000, Partitions: [{ DeviceIdentifier: 'disk8s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }] },
        ...(unplugged ? [] : [{ DeviceIdentifier: 'disk9', Size: 2000, Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 2000, VolumeName: 'Backup', MountPoint: '/Volumes/Backup' }] }]),
      ],
    }),
  });
  const { socket, store, disks } = await controlWith(t, {
    config: {
      trackedDisks: ['Stick · 1000', 'Backup · 2000'], stormyIfDisconnected: ['Backup · 2000'],
      diskLimits: { 'Backup · 2000': { cloudy: { percent: 50 }, stormy: { bytes: 1950 } } }, // 1900 used: cloudy
    },
    reader,
  });
  const zones = async () => Object.fromEntries((await viaSocket(socket, 'GET', '/status')).json.disks.map((d: any) => [d.id, [d.zone, d.disconnected, d.usedBytes]]));
  assert.deepEqual(await zones(), { 'Stick · 1000': ['sunny', false, 400], 'Backup · 2000': ['cloudy', false, 1900] });

  unplugged = true;
  await disks.reload(); // it is noticed when the list is read again
  assert.deepEqual(await zones(), { 'Stick · 1000': ['sunny', false, 400], 'Backup · 2000': ['stormy', true, 1900] }); // still there, as it was
  assert.equal((await viaSocket(socket, 'GET', '/status')).json.disks[1].usedBytes, 1900);

  // without the setting it is still there, in the zone it was last read in
  store.setDisk('Backup · 2000', { limits: store.diskLimits('Backup · 2000') as any, tracked: true, stormyIfDisconnected: false });
  assert.deepEqual(await zones(), { 'Stick · 1000': ['sunny', false, 400], 'Backup · 2000': ['cloudy', true, 1900] });

  // a drive that is not tracked is simply gone, and what was read from it is forgotten
  store.setDisk('Backup · 2000', { limits: null, tracked: false });
  assert.deepEqual(Object.keys(await zones()), ['Stick · 1000']);
  store.setDisk('Backup · 2000', { limits: null, tracked: true });
  assert.deepEqual(Object.keys(await zones()), ['Stick · 1000']);
});

test('a drive list that is slow or broken does not hold up the services', async (t) => {
  const tracked = { trackedDisks: ['Stick · 1000'] };
  const hung = await controlWith(t, { config: tracked, reader: drivesReader({ list: () => new Promise(() => {}) }) });
  const started = Date.now();
  const slow = await viaSocket(hung.socket, 'GET', '/status');
  assert.ok(Date.now() - started < 2500, 'answered without waiting for diskutil');
  assert.equal(slow.json.apps[0].status, 'online');
  assert.deepEqual(slow.json.disks, []);

  const log = console.error;
  console.error = () => {};
  t.after(() => { console.error = log; });
  const broken = await controlWith(t, { config: tracked, reader: drivesReader({ list: async () => { throw new Error('diskutil failed'); } }) });
  const failed = await viaSocket(broken.socket, 'GET', '/status');
  assert.equal(failed.status, 200);
  assert.equal(failed.json.apps[0].status, 'online');
  assert.deepEqual(failed.json.disks, []);
});

// Signs in to a launched server and asks for /api/apps, as the dashboard and the iOS app do.
function appsOf(port: number) {
  const call = (method: string, urlPath: string, body?: object, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }>((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = https.request({
      host: '127.0.0.1', port, method, path: urlPath, rejectUnauthorized: false,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  return (async () => {
    const login = await call('POST', '/api/login', { username: 'mia', password: 'a-long-test-password' });
    const apps = await call('GET', '/api/apps', undefined, { Cookie: String(login.headers['set-cookie']![0]).split(';')[0] });
    return { features: login.json.features, update: apps.json.update };
  })();
}

test('the menu bar app tells the server where releases are and which app to replace, which turns on updates', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-app-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'Server Monitor.app');
  fs.mkdirSync(app);
  const { port, output } = await launch(t, { env: {
    MONITOR_UPDATE_REPOSITORY: 'o/r', MONITOR_APP_BUNDLE: app, MONITOR_APP_PID: String(process.pid),
    MONITOR_UPDATE_BACKUP_DIR: path.join(dir, 'previous'), MONITOR_UPDATE_LOG: path.join(dir, 'update.log'),
  } });
  const { features, update } = await appsOf(port);
  assert.equal(features.updates, true);
  assert.equal(update.currentVersion, JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')).version);
  assert.equal(update.available, null);
  assert.equal(update.installing, null);
  assert.equal(update.releasesUrl, 'https://github.com/o/r/releases');
  assert.match(output(), /Updates: looking in o\/r; installing from the dashboard on/);
});

test('a server run outside the app (npm start) offers no updates', async (t) => {
  const plain = await launch(t);
  const a = await appsOf(plain.port);
  assert.equal(a.features.updates, false);
  assert.equal(a.update, null);
  assert.doesNotMatch(plain.output(), /Updates:/);
});
