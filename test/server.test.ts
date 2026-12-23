import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ConfigStore } from '../src/config.ts';
import { hashPassword } from '../src/auth.ts';
import { loadTlsCredentials } from '../src/cert.ts';
import { createServer } from '../src/server.ts';
import { ProcessTable } from '../src/procs.ts';
import { DiskTable, DiskListError, DiskActionError } from '../src/disks.ts';
import type { DiskReader } from '../src/disks.ts';
import { SystemMonitor } from '../src/stats.ts';
import { UpdateManager } from '../src/updates.ts';
import type { InstallerProcess } from '../src/updates.ts';

const PASSWORD = 'a-long-test-password';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uniqueArg = () => String(100000 + Math.floor(Math.random() * 900000));

interface Response {
  status: number;
  headers: Record<string, any>;
  text: string;
  json: any;
}

function request(port: number, method: string, urlPath: string, { body, headers = {} }: { body?: unknown; headers?: Record<string, string> } = {}) {
  return new Promise<Response>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      {
        host: '127.0.0.1', port, method, path: urlPath, rejectUnauthorized: false,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode!, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

// Boots a real HTTPS server on a temp dir and logs in. Returns helpers bound to the session.
async function boot(t: TestContext, { server = {}, apps = [], procs, disks, updates, stats }: { server?: object; apps?: object[]; procs?: ProcessTable; disks?: DiskTable; updates?: UpdateManager; stats?: SystemMonitor } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ server: { dataDir: 'data', ...server }, apps }));
  const store = new ConfigStore(file);
  const user = { username: 'mia', passwordHash: await hashPassword(PASSWORD) };
  const srv = createServer({ store, user, procs, disks, updates, stats, tls: loadTlsCredentials(store.config.server.tls, store.config.server.dataDir) });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address() as net.AddressInfo;

  const login = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: PASSWORD } });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const h = { Cookie: cookie, 'X-CSRF-Token': login.json.csrf };
  return {
    port, file, store, login, cookie, csrf: login.json.csrf,
    get: (p: string) => request(port, 'GET', p, { headers: { Cookie: cookie } }),
    send: (method: string, p: string, body?: unknown) => request(port, method, p, { body, headers: h }),
  };
}

function sleeper(t: TestContext) {
  const arg = uniqueArg();
  const child = spawn('sleep', [arg], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return { child, arg, pattern: `sleep ${arg}` };
}

test('auth: public page, protected API, login, CSRF, logout, lockout', async (t) => {
  const { port, login, cookie, csrf, get, send } = await boot(t);

  const page = await request(port, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(page.headers['strict-transport-security'], undefined); // self-signed
  for (const p of ['/api/apps', '/api/dashboard', '/api/processes', '/api/disks', '/api/config', '/api/me']) {
    assert.equal((await request(port, 'GET', p)).status, 401, p);
  }
  assert.equal((await request(port, 'GET', '/../config.json')).status, 404);

  assert.match(login.headers['set-cookie'][0], /^__Host-session=.+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.deepEqual(login.json.features, { killScope: 'any', canEdit: true, updates: false });

  assert.equal((await request(port, 'POST', '/api/login', { body: { username: 'mia', password: 'nope' } })).status, 401);
  assert.equal((await request(port, 'POST', '/api/login', { body: { username: 'x', password: PASSWORD } })).status, 401);
  const xo = await request(port, 'POST', '/api/login', {
    body: { username: 'mia', password: PASSWORD }, headers: { Origin: 'https://evil.example' },
  });
  assert.equal(xo.status, 403);

  // every state-changing verb needs the CSRF token
  const noCsrf = { Cookie: cookie };
  const wrong = { Cookie: cookie, 'X-CSRF-Token': 'wrong' };
  for (const [method, p] of [['POST', '/api/apps/x/start'], ['POST', '/api/apps/x/quit'], ['POST', '/api/processes/1/quit'],
    ['PUT', '/api/config/disk'], ['POST', '/api/disks/refresh'], ['POST', '/api/disks/disk1/refresh'],
    ['POST', '/api/disks/volumes/disk1s2/mount'], ['POST', '/api/disks/volumes/disk1s2/unmount'],
    ['PUT', '/api/config/apps/x'], ['PUT', '/api/config/polling'], ['DELETE', '/api/config/apps/x'], ['POST', '/api/logout']]) {
    assert.equal((await request(port, method, p, { body: {}, headers: noCsrf })).status, 403, `${method} ${p} without token`);
    assert.equal((await request(port, method, p, { body: {}, headers: wrong })).status, 403, `${method} ${p} wrong token`);
  }
  const crossOrigin = await request(port, 'POST', '/api/apps/x/start', {
    body: {}, headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);

  assert.equal((await send('POST', '/api/logout', {})).status, 200);
  assert.equal((await get('/api/apps')).status, 401);

  // lockout: two failures happened above, so three more make five; then even the correct password is refused
  let last!: Response;
  for (let i = 0; i < 3; i++) last = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: 'wrong' } });
  assert.equal(last.status, 401);
  const locked = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: PASSWORD } });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers['retry-after']) > 0);
});

test('start a stopped service and see it come online', async (t) => {
  const appPort = await freePort();
  const { get, send } = await boot(t, {
    apps: [
      {
        id: 'echo', name: 'Echo', check: { type: 'port', port: appPort },
        start: `node -e "require('net').createServer().listen(${appPort},'127.0.0.1');setTimeout(()=>process.exit(),15000)"`,
      },
      { id: 'nostart', name: 'No start', check: { type: 'port', port: await freePort() } },
    ],
  });
  const list = (await get('/api/apps')).json.apps;
  assert.deepEqual(list.map((a: any) => [a.id, a.status, a.canStart, a.canQuit]), [['echo', 'offline', true, false], ['nostart', 'offline', false, false]]);
  assert.deepEqual(list[0].ports, [appPort]); // the port its check watches, even while nothing listens on it

  assert.equal((await send('POST', '/api/apps/nostart/start', {})).status, 400);
  assert.equal((await send('POST', '/api/apps/missing/start', {})).status, 404);
  assert.equal((await send('POST', '/api/apps/echo/quit', { force: true })).status, 400); // no process matcher configured
  assert.equal((await send('POST', '/api/apps/echo/start', {})).status, 202);

  let status;
  for (let i = 0; i < 40 && status !== 'online'; i++) {
    await sleep(250);
    status = (await get('/api/apps')).json.apps[0].status;
  }
  assert.equal(status, 'online');
  assert.equal((await send('POST', '/api/apps/echo/start', {})).status, 409);
});

test('stalled service: unresponsive status, start refused, force quit works', async (t) => {
  const { pattern, child } = sleeper(t);
  const deadPort = await freePort();
  const { get, send } = await boot(t, {
    apps: [{ id: 'hung', name: 'Hung', check: { type: 'port', port: deadPort }, process: { pattern }, start: 'true', startGraceSeconds: 0 }],
  });
  await sleep(200);

  // process is alive but its port never answers -> unresponsive, with process details
  let app = (await get('/api/apps')).json.apps[0];
  assert.equal(app.status, 'unresponsive');
  assert.match(app.detail, /process is still running/);
  assert.equal(app.canQuit, true);
  assert.equal(app.processes[0].pid, child.pid);
  assert.equal((await send('POST', '/api/apps/hung/start', {})).status, 409);

  const quit = await send('POST', '/api/apps/hung/quit', { force: true });
  assert.equal(quit.status, 200);
  assert.deepEqual(quit.json.signalled.map((s: any) => [s.pid, s.signal]), [[child.pid, 'SIGKILL']]);
  await new Promise((r) => (child.signalCode ? r(undefined) : child.once('exit', r)));

  await sleep(1600); // let the cached snapshot expire
  app = (await get('/api/apps')).json.apps[0];
  assert.equal(app.status, 'offline');
});

test('a SIGSTOPped process is reported unresponsive by a process check', async (t) => {
  const { pattern, child } = sleeper(t);
  const { get } = await boot(t, { apps: [{ id: 'p', name: 'P', check: { type: 'process', pattern } }] });
  await sleep(200);
  assert.equal((await get('/api/apps')).json.apps[0].status, 'online');
  process.kill(child.pid!, 'SIGSTOP');
  await sleep(2300); // status results are cached for 2s
  const app = (await get('/api/apps')).json.apps[0];
  assert.equal(app.status, 'unresponsive');
  assert.match(app.detail, /stopped/);
});

test('disk list', async (t) => {
  const reader: DiskReader = {
    list: async () => ({
      AllDisksAndPartitions: [{
        DeviceIdentifier: 'disk9', Size: 1000,
        Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }],
      }],
    }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ MediaName: 'Stick', Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 900, freeBytes: 400 }),
  };
  const { get } = await boot(t, { disks: new DiskTable({ reader }) });
  const res = await get('/api/disks');
  assert.equal(res.status, 200);
  assert.equal(res.json.disks.length, 1);
  const [stick] = res.json.disks[0].volumes;
  assert.deepEqual([stick.name, stick.mounted, stick.mountPoint, stick.usedBytes, stick.freeBytes], ['Stick', true, '/Volumes/Stick', 500, 400]);
});

test('volumes can be mounted and unmounted, and the answer is the drive as it is now', async (t) => {
  let mountPoint: string | undefined = '/Volumes/Stick';
  const tried: string[] = [];
  const reader: DiskReader = {
    list: async () => ({
      AllDisksAndPartitions: [{
        DeviceIdentifier: 'disk9', Size: 1000,
        Partitions: [
          { DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: mountPoint },
          { DeviceIdentifier: 'disk9s2', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Broken' },
        ],
      }],
    }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 900, freeBytes: 400 }),
    setMounted: async (id, mount) => {
      tried.push(`${mount ? 'mount' : 'unmount'} ${id}`);
      if (id === 'disk9s2') throw new DiskActionError('Volume Broken on disk9s2 failed to mount: it needs repair');
      mountPoint = mount ? '/Volumes/Stick' : undefined;
    },
  };
  const { get, send } = await boot(t, { disks: new DiskTable({ reader }) });
  assert.equal((await get('/api/disks')).json.disks[0].volumes[0].mounted, true);

  const off = await send('POST', '/api/disks/volumes/disk9s1/unmount', {});
  assert.equal(off.status, 200);
  assert.deepEqual([off.json.disk.id, off.json.disk.volumes[0].mounted, off.json.disk.volumes[0].mountPoint], ['disk9', false, null]);
  assert.equal((await get('/api/disks')).json.disks[0].volumes[0].mounted, false); // the list has it too

  const on = await send('POST', '/api/disks/volumes/disk9s1/mount', {});
  assert.deepEqual([on.status, on.json.disk.volumes[0].mounted], [200, true]);

  const broken = await send('POST', '/api/disks/volumes/disk9s2/mount', {});
  assert.equal(broken.status, 409);
  assert.match(broken.json.error, /needs repair/);

  assert.equal((await send('POST', '/api/disks/volumes/disk7s1/mount', {})).status, 404); // not in the list
  assert.equal((await send('POST', '/api/disks/volumes/disk9s1/eject', {})).status, 404);
  assert.equal((await send('POST', '/api/disks/volumes/not-a-volume/unmount', {})).status, 404);
  assert.equal((await send('POST', '/api/disks/volumes/disk9s1;reboot/unmount', {})).status, 404);
  assert.deepEqual(tried, ['unmount disk9s1', 'mount disk9s1', 'mount disk9s2']);
});

test('the dashboard tab: the machine, and what counts toward the status', async (t) => {
  const reader: DiskReader = {
    list: async () => ({
      AllDisksAndPartitions: [{
        DeviceIdentifier: 'disk9', Size: 1000,
        Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }],
      }],
    }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ MediaName: 'Stick', Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 1000, freeBytes: 50 }), // 950 used: stormy by default
  };
  const stats = new SystemMonitor({ run: async () => null }); // reads this machine, minus the Mac-only tools
  const apps = [
    { id: 'up', name: 'Up', check: { type: 'process', pattern: 'a-process-that-does-not-exist-up' }, observeOnly: true },
    { id: 'down', name: 'Down', check: { type: 'process', pattern: 'a-process-that-does-not-exist' } },
  ];
  const { get, send } = await boot(t, { apps, disks: new DiskTable({ reader }), stats });

  let res = await get('/api/dashboard');
  assert.equal(res.status, 200);
  assert.equal(res.json.pollSeconds, 5);
  assert.equal(res.json.update, null);
  const { system, status } = res.json;
  assert.ok(system.cores > 0 && system.memory.totalBytes > 0 && system.uptimeSeconds > 0);
  assert.ok(system.cpu.usedPercent >= 0 && system.cpu.usedPercent <= 100);
  assert.equal(system.loadAverage.length, 3);
  assert.equal(typeof system.processCount, 'number');
  // one service counts and is offline; the other is observe only; no drive is tracked yet
  assert.deepEqual(status.services.map((s: any) => [s.id, s.status]), [['down', 'offline']]);
  assert.deepEqual([status.health, status.headline, status.observeOnly, status.disks], ['warning', '1 offline', 1, []]);

  const key = (await get('/api/disks')).json.disks[0].key;
  assert.equal((await send('PUT', '/api/config/disk', { key, limits: null, tracked: true })).status, 200);
  res = await get('/api/dashboard');
  assert.deepEqual(res.json.status.disks, [{ id: key, name: 'Stick', nickname: 'Sti', symbol: 'external', zone: 'stormy', disconnected: false, usedBytes: 950, sizeBytes: 1000, cloudyFromBytes: 800, stormyFromBytes: 950 }]);
  assert.deepEqual([res.json.status.health, res.json.status.headline], ['problem', '1 offline · 1 disk stormy']);

  // a drive's nickname is its own to set, and stands in for its name in the status list
  assert.deepEqual((await get('/api/disks')).json.disks.map((d: any) => [d.nickname, d.customNickname]), [['Sti', false]]);
  const listed = (await get('/api/disks')).json;
  assert.equal(listed.refreshEveryMs, 60 * 60_000);
  await send('PUT', '/api/config/polling', { polling: { disksSeconds: 600 } }); // the disk refresh rate setting, live
  assert.equal((await get('/api/disks')).json.refreshEveryMs, 600_000);
  await send('PUT', '/api/config/polling', { polling: {} });
  assert.ok(Math.abs(listed.refreshedAt - Date.now()) < 60_000, 'the list says when it was last read');
  assert.equal((await send('PUT', '/api/config/disk', { key, limits: null, tracked: true, nickname: 'usb' })).json.nickname, 'usb');
  assert.deepEqual((await get('/api/disks')).json.disks.map((d: any) => [d.nickname, d.customNickname]), [['usb', true]]);
  assert.equal((await get('/api/dashboard')).json.status.disks[0].nickname, 'usb');
  assert.equal((await send('PUT', '/api/config/disk', { key, limits: null, tracked: true, nickname: 'x'.repeat(21) })).status, 400);

  // a drive's symbol: the one that goes with what it is, until another is chosen
  assert.deepEqual((await get('/api/disks')).json.disks.map((d: any) => [d.symbol, d.autoSymbol]), [[null, 'external']]);
  assert.equal((await send('PUT', '/api/config/disk', { key, limits: null, tracked: true, symbol: 'usb' })).json.symbol, 'usb');
  assert.deepEqual((await get('/api/disks')).json.disks.map((d: any) => [d.symbol, d.autoSymbol]), [['usb', 'external']]);
  assert.equal((await send('PUT', '/api/config/disk', { key, limits: null, tracked: true, symbol: 'database' })).status, 400);
  assert.equal((await send('PUT', '/api/config/disk', { key, limits: null, tracked: true, symbol: '' })).json.symbol, null);
});

test('the dashboard tab still answers when the drives can not be read', async (t) => {
  const broken: DiskReader = {
    list: async () => { throw new DiskListError('diskutil is not answering'); },
    apfs: async () => ({}), info: async () => ({}), space: async () => ({ totalBytes: 0, freeBytes: 0 }),
  };
  const { get, store } = await boot(t, { disks: new DiskTable({ reader: broken }), stats: new SystemMonitor({ run: async () => null }) });
  store.config.trackedDisks.add('Stick · 1000'); // as if it had been ticked while the drive could be read
  const res = await get('/api/dashboard');
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.status.health, res.json.status.disks], ['none', []]);
  assert.match(res.json.status.disksError, /diskutil is not answering/);
});

test('disks can be refreshed one at a time or all together', async (t) => {
  let free = 400;
  let connected = ['disk9'];
  const reader: DiskReader = {
    list: async () => ({
      AllDisksAndPartitions: connected.map((id) => ({
        DeviceIdentifier: id, Size: 1000,
        Partitions: [{ DeviceIdentifier: `${id}s1`, Content: 'Apple_HFS', Size: 1000, VolumeName: id, MountPoint: `/Volumes/${id}` }],
      })),
    }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 900, freeBytes: free }),
  };
  const { get, send } = await boot(t, { disks: new DiskTable({ reader }) });
  assert.equal((await get('/api/disks')).json.disks[0].volumes[0].freeBytes, 400);

  free = 50; // remembered for an hour, so the page doesn't see this on its own...
  assert.equal((await get('/api/disks')).json.disks[0].volumes[0].freeBytes, 400);
  const one = await send('POST', '/api/disks/disk9/refresh', {});
  assert.equal(one.status, 200); // ...but a refresh does
  assert.equal(one.json.disk.volumes[0].freeBytes, 50);
  assert.equal((await get('/api/disks')).json.disks[0].volumes[0].freeBytes, 50);

  assert.equal((await send('POST', '/api/disks/disk7/refresh', {})).status, 404); // not connected
  assert.equal((await send('POST', '/api/disks/not-a-disk/refresh', {})).status, 404);

  connected = ['disk9', 'disk10']; // a new drive is only found by refreshing all
  assert.equal((await get('/api/disks')).json.disks.length, 1);
  const all = await send('POST', '/api/disks/refresh', {});
  assert.deepEqual(all.json.disks.map((d: any) => d.id), ['disk9', 'disk10']);
  assert.equal((await get('/api/disks')).json.disks.length, 2);
});

test('a tracked drive that is unplugged stays on the disks tab and the dashboard as it was last read, and is stormy if set to be', async (t) => {
  let connected = true;
  const reader: DiskReader = {
    list: async () => ({
      AllDisksAndPartitions: connected ? [{
        DeviceIdentifier: 'disk9', Size: 1000,
        Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }],
      }] : [],
    }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ MediaName: 'Stick', Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 1000, freeBytes: 700 }),
  };
  const { get, send, file } = await boot(t, { disks: new DiskTable({ reader }), stats: new SystemMonitor({ run: async () => null }) });
  const key = 'Stick · 1000';
  const put = (body: object) => send('PUT', '/api/config/disk', { key, limits: null, ...body });
  assert.equal((await put({ tracked: true, stormyIfDisconnected: 'yes' })).status, 400);
  assert.equal((await put({ tracked: true, stormyIfDisconnected: true })).json.stormyIfDisconnected, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).stormyIfDisconnected, [key]);
  let d = (await get('/api/disks')).json.disks[0];
  assert.deepEqual([d.stormyIfDisconnected, d.disconnected, d.zone], [true, false, 'sunny']);

  connected = false;
  assert.equal((await send('POST', '/api/disks/disk9/refresh', {})).json.disk.disconnected, true); // the refresh button on its card
  const all = (await send('POST', '/api/disks/refresh', {})).json.disks;
  assert.equal(all.length, 1);
  d = all[0];
  assert.deepEqual([d.key, d.disconnected, d.zone, d.usedBytes, d.sizeBytes], [key, true, 'stormy', 300, 1000]);
  assert.deepEqual(d.volumes.map((v: any) => [v.mounted, v.mountPoint, v.canUnmount]), [[false, null, false]]);
  assert.equal(d.checkedAt > 0, true);
  assert.equal((await send('POST', '/api/disks/volumes/disk9s1/mount', {})).status, 404); // not here to mount

  const { status } = (await get('/api/dashboard')).json;
  assert.deepEqual([status.health, status.headline], ['problem', '1 disk stormy']);
  assert.deepEqual([status.disks[0].disconnected, status.disks[0].usedBytes], [true, 300]);

  // with the setting off it is still listed, in the zone it was last read in
  await put({ tracked: true, stormyIfDisconnected: false });
  d = (await get('/api/disks')).json.disks[0];
  assert.deepEqual([d.disconnected, d.stormyIfDisconnected, d.zone, d.usedBytes], [true, false, 'sunny', 300]);
  const off = (await get('/api/dashboard')).json.status;
  assert.deepEqual([off.health, off.disks[0].disconnected, off.disks[0].zone], ['ok', true, 'sunny']);

  // a drive that is no longer tracked is no longer listed, and what was read from it is forgotten
  await put({ tracked: false });
  assert.deepEqual((await get('/api/disks')).json.disks, []);
  await put({ tracked: true });
  assert.deepEqual((await get('/api/disks')).json.disks, []);
});

test('the last-read drives survive a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'seen.json');
  const reader: DiskReader = {
    list: async () => ({ AllDisksAndPartitions: [{ DeviceIdentifier: 'disk9', Size: 1000, Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }] }] }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ MediaName: 'Stick', Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 1000, freeBytes: 700 }),
  };
  const keep = new Set(['Stick · 1000']);
  const before = new DiskTable({ reader });
  before.keepSeenIn(file);
  assert.deepEqual(before.remember(await before.drives(), keep), []);

  const after = new DiskTable({ reader: { ...reader, list: async () => ({ AllDisksAndPartitions: [] }) } });
  after.keepSeenIn(file);
  const [gone] = after.remember(await after.drives(), keep);
  assert.deepEqual([gone.key, gone.usedBytes], ['Stick · 1000', 300]);

  fs.writeFileSync(file, '{ not json');
  const damaged = new DiskTable({ reader });
  damaged.keepSeenIn(file); // a damaged file is the same as none
  assert.deepEqual(damaged.remember([], keep), []);
});

test('disk limits: defaults, custom levels, and the zone the drive is in', async (t) => {
  let used = 700; // of a 1000 byte drive
  const reader: DiskReader = {
    list: async () => ({
      AllDisksAndPartitions: [{
        DeviceIdentifier: 'disk9', Size: 1000,
        Partitions: [{ DeviceIdentifier: 'disk9s1', Content: 'Apple_HFS', Size: 1000, VolumeName: 'Stick', MountPoint: '/Volumes/Stick' }],
      }],
    }),
    apfs: async () => ({ Containers: [] }),
    info: async () => ({ MediaName: 'Stick', Internal: false, BusProtocol: 'USB' }),
    space: async () => ({ totalBytes: 1000, freeBytes: 1000 - used }),
  };
  const { get, send, store, file } = await boot(t, { disks: new DiskTable({ reader }) });
  const stick = async () => (await get('/api/disks')).json.disks[0];

  let d = await stick();
  assert.equal(d.key, 'Stick · 1000');
  assert.deepEqual(d.limits, { cloudy: { percent: 80 }, stormy: { percent: 95 } }); // the defaults
  assert.equal(d.customLimits, false);
  assert.equal(d.tracked, false);
  assert.deepEqual([d.cloudyFromBytes, d.stormyFromBytes, d.usedBytes, d.zone], [800, 950, 700, 'sunny']);

  const limits = { cloudy: { percent: 50 }, stormy: { bytes: 650 } };
  const put = (body: object) => send('PUT', '/api/config/disk', { tracked: false, ...body });
  const bad = await put({ key: d.key, limits: { cloudy: { percent: 90 }, stormy: { bytes: 650 } } });
  assert.equal(bad.status, 400); // 90% of this drive is above 650 bytes
  assert.match(bad.json.error, /higher/);

  assert.equal((await put({ key: d.key, limits })).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).diskLimits, { 'Stick · 1000': limits });
  d = await stick(); // the disk list is remembered, but the limits are not
  assert.equal(d.customLimits, true);
  assert.deepEqual([d.cloudyFromBytes, d.stormyFromBytes, d.zone], [500, 650, 'stormy']); // 700 used

  used = 600;
  d = (await send('POST', '/api/disks/disk9/refresh', {})).json.disk;
  assert.equal(d.zone, 'cloudy');
  used = 100;
  assert.equal((await send('POST', '/api/disks/disk9/refresh', {})).json.disk.zone, 'sunny');

  assert.equal((await put({ key: d.key, limits: null })).status, 200); // back to the defaults
  d = await stick();
  assert.equal(d.customLimits, false);
  assert.equal(d.cloudyFromBytes, 800);

  // tracking is its own setting, kept whatever the limits are
  assert.equal((await put({ key: d.key, limits: null, tracked: true })).status, 200);
  assert.equal((await stick()).tracked, true);
  assert.deepEqual(store.config.trackedDisks, new Set([d.key]));
  assert.equal((await put({ key: d.key, limits: null, tracked: 'yes' })).status, 400);
  assert.equal((await send('PUT', '/api/config/disk', { key: d.key, limits: null })).status, 400); // "tracked" is required
});

test('disk list says why it failed', async (t) => {
  const log = console.error;
  console.error = () => {};
  t.after(() => { console.error = log; });
  const reader: DiskReader = {
    list: async () => { throw new DiskListError('Could not read the disk list: diskutil failed (nope)'); },
    apfs: async () => ({}), info: async () => ({}), space: async () => null,
  };
  const { get } = await boot(t, { disks: new DiskTable({ reader }) });
  const res = await get('/api/disks');
  assert.equal(res.status, 500);
  assert.match(res.json.error, /diskutil failed/);
});

test('process browser and quit by pid', async (t) => {
  const { pattern, child } = sleeper(t);
  const { get, send } = await boot(t, { apps: [{ id: 'sl', name: 'Sleeper', check: { type: 'process', pattern } }] });
  await sleep(200);

  const mine = (await get('/api/processes')).json.processes;
  assert.ok(mine.every((p: any) => p.mine));
  const p = mine.find((x: any) => x.pid === child.pid);
  assert.ok(p, 'sleeper is listed');
  assert.equal(p.killable, true);
  assert.deepEqual(p.monitoredBy, ['sl']);
  assert.match(p.command, /^sleep \d+$/);

  const all = (await get('/api/processes?all=1')).json.processes;
  assert.ok(all.length > mine.length);
  const init = all.find((x: any) => x.pid === 1);
  assert.equal(init.killable, false);
  assert.match(init.protectedReason, /another user/);

  // refused: protected process, reused pid, missing "started"
  assert.equal((await send('POST', '/api/processes/1/quit', { force: true, started: init.started })).status, 409);
  const reused = await send('POST', `/api/processes/${child.pid}/quit`, { force: true, started: 'Mon Jan 1 00:00:00 1990' });
  assert.equal(reused.status, 409);
  assert.match(reused.json.error, /different process/);
  assert.equal((await send('POST', `/api/processes/${child.pid}/quit`, { force: true })).status, 400);
  assert.equal(child.signalCode, null);

  const ok = await send('POST', `/api/processes/${child.pid}/quit`, { force: true, started: p.started });
  assert.equal(ok.status, 200);
  await new Promise((r) => (child.signalCode ? r(undefined) : child.once('exit', r)));
  assert.equal(child.signalCode, 'SIGKILL');
});

test('killScope limits what can be quit', async (t) => {
  const a = sleeper(t);
  const apps = [{ id: 'sl', name: 'Sleeper', check: { type: 'process', pattern: a.pattern } }];

  const scoped = await boot(t, { server: { killScope: 'apps' }, apps });
  await sleep(200);
  const p = (await scoped.get('/api/processes')).json.processes.find((x: any) => x.pid === a.child.pid);
  assert.equal(p.killable, false);
  assert.equal((await scoped.send('POST', `/api/processes/${a.child.pid}/quit`, { force: true, started: p.started })).status, 403);
  assert.equal(a.child.signalCode, null);

  const off = await boot(t, { server: { killScope: 'off' }, apps });
  assert.equal((await off.send('POST', '/api/apps/sl/quit', { force: true })).status, 403);
  assert.equal(a.child.signalCode, null);

  assert.equal((await scoped.send('POST', '/api/apps/sl/quit', { force: true })).status, 200);
  await new Promise((r) => (a.child.signalCode ? r(undefined) : a.child.once('exit', r)));
});

test('editing services from the UI persists', async (t) => {
  const { get, send, file, store } = await boot(t);
  const app = { id: 'web', name: 'Web', check: { type: 'port', port: 3000 }, start: 'echo hi', startGraceSeconds: 10 };

  const saved = await send('PUT', '/api/config/apps/web', { app });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).apps.map((a: any) => a.id), ['web']);
  assert.equal(store.apps.length, 1);
  // visible immediately, no restart needed
  assert.deepEqual((await get('/api/apps')).json.apps.map((a: any) => a.id), ['web']);
  const cfg = (await get('/api/config')).json;
  assert.equal(cfg.apps[0].start, 'echo hi');
  assert.equal(cfg.apps[0].startGraceSeconds, 10);

  // edit in place
  const edited = await send('PUT', '/api/config/apps/web', { app: { ...app, name: 'Web 2', start: '' } });
  assert.equal(edited.status, 200);
  assert.equal(store.apps[0].name, 'Web 2');
  assert.equal(store.apps[0].start, null);

  // invalid input is a 400 and leaves everything alone
  const before = fs.readFileSync(file, 'utf8');
  const bad = await send('PUT', '/api/config/apps/web', { app: { ...app, check: { type: 'port', port: 'x' } } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /port/);
  assert.equal((await send('PUT', '/api/config/apps/web', { app: { ...app, id: 'other' } })).status, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  assert.equal((await send('DELETE', '/api/config/apps/nope', {})).status, 404);
  assert.equal((await send('DELETE', '/api/config/apps/web', {})).status, 200);
  assert.deepEqual((await get('/api/apps')).json.apps, []);
});

test('poll rates are shown to the dashboard and changed live', async (t) => {
  const { get, send, file, store } = await boot(t);
  assert.equal((await get('/api/apps')).json.pollSeconds, 5);
  assert.deepEqual((await get('/api/config')).json.polling, { servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600 });

  const polling = { servicesInAppSeconds: 15, servicesIdleSeconds: 45, disksSeconds: 600 };
  const saved = await send('PUT', '/api/config/polling', { polling });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.polling, polling);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).polling, polling);
  // no restart: the next refresh of any open dashboard sees it
  assert.equal((await get('/api/apps')).json.pollSeconds, 15);
  assert.deepEqual((await get('/api/config')).json.polling, polling);

  const before = fs.readFileSync(file, 'utf8');
  for (const bad of [{ servicesInAppSeconds: 0 }, { servicesIdleSeconds: 'x' }, { servicesIdleSeconds: 7200 }, { disksSeconds: 0 }, { disksSeconds: 90000 }]) {
    const res = await send('PUT', '/api/config/polling', { polling: bad });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /seconds/);
  }
  assert.equal((await send('PUT', '/api/config/polling', {})).status, 200); // nothing given: the defaults
  assert.equal((await get('/api/apps')).json.pollSeconds, 5);
  assert.notEqual(fs.readFileSync(file, 'utf8'), before);
});

test('allowConfigEdit:false makes the config read-only', async (t) => {
  const { send, login } = await boot(t, {
    server: { allowConfigEdit: false },
    apps: [{ id: 'a', name: 'A', check: { type: 'port', port: 9 } }],
  });
  assert.equal(login.json.features.canEdit, false);
  const app = { id: 'b', name: 'B', check: { type: 'port', port: 9 } };
  assert.equal((await send('PUT', '/api/config/apps/b', { app })).status, 403);
  assert.equal((await send('DELETE', '/api/config/apps/a', {})).status, 403);
  assert.equal((await send('PUT', '/api/config/polling', { polling: { servicesInAppSeconds: 9, servicesIdleSeconds: 9 } })).status, 403);
});

test('config changes need a signed-in session with the CSRF token, but no password', async (t) => {
  const { port, cookie, send } = await boot(t);
  const app = { id: 'b', name: 'B', check: { type: 'port', port: 9 } };
  assert.equal((await request(port, 'PUT', '/api/config/apps/b', { body: { app } })).status, 401); // not signed in
  assert.equal((await request(port, 'PUT', '/api/config/apps/b', { body: { app }, headers: { Cookie: cookie } })).status, 403); // no CSRF token
  assert.equal((await send('PUT', '/api/config/apps/b', { app })).status, 200); // signed in: no password asked
});

test('an unreadable process list is reported, not shown as an empty list', async (t) => {
  const broken = new ProcessTable({ runner: async () => ({ stdout: 'garbage\n', stderr: '', pid: 0, ok: true }) });
  const origError = console.error;
  console.error = () => {}; // expected failure; keep test output clean
  t.after(() => { console.error = origError; });
  const { get } = await boot(t, {
    procs: broken,
    apps: [
      { id: 'proc', name: 'Needs ps', check: { type: 'process', name: 'x' } },
      { id: 'port', name: 'Port only', check: { type: 'port', port: await freePort() } },
    ],
  });

  const list = await get('/api/processes');
  assert.equal(list.status, 500);
  assert.match(list.json.error, /Could not read the process list: unrecognised ps output/);

  // the dashboard still works: the process check says "unknown" (not a false "offline"), port checks are unaffected
  const apps = (await get('/api/apps')).json.apps;
  assert.deepEqual(apps.map((a: any) => [a.id, a.status]), [['proc', 'unknown'], ['port', 'offline']]);
  assert.match(apps[0].detail, /Could not read the process list/);
});

// ---------- updates ----------

function updateManager(t: TestContext, { install = true }: { install?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-updsrv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'Server Monitor.app');
  fs.mkdirSync(app);
  const tag = 'v1.3.0';
  const release = {
    tag_name: tag, html_url: `https://github.com/o/r/releases/tag/${tag}`,
    assets: ['a.dmg', 'a.dmg.sha256'].map((name) => ({ name, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${name}` })),
  };
  const started: string[][] = [];
  const updates = new UpdateManager({
    currentVersion: '1.2.2', repository: 'o/r', minGapMs: 0, log: () => {},
    install: install ? { app, pid: 4242, backupDir: path.join(dir, 'prev'), logFile: path.join(dir, 'update.log') } : null,
    fetch: (async () => new Response(JSON.stringify(release), { status: 200 })) as unknown as typeof fetch,
    startInstaller: (args) => { started.push(args); return { once() {}, unref() {} } as InstallerProcess; },
  });
  return { updates, started };
}

test('a server that does not look for updates says so, and refuses to be asked', async (t) => {
  const s = await boot(t);
  assert.equal(s.login.json.features.updates, false);
  assert.equal((await s.get('/api/apps')).json.update, null);
  assert.equal((await s.send('POST', '/api/update/check', {})).status, 404);
  assert.equal((await s.send('POST', '/api/update/install', { version: '1.3.0' })).status, 404);
});

test('the update status rides along with the apps, and checking for updates finds the new version', async (t) => {
  const { updates } = updateManager(t);
  const s = await boot(t, { updates });
  assert.equal(s.login.json.features.updates, true);
  assert.equal((await s.get('/api/me')).json.features.updates, true);

  let apps = await s.get('/api/apps');
  assert.equal(apps.json.update.currentVersion, '1.2.2');
  assert.equal(apps.json.update.available, null, 'nothing has been looked for yet');

  const checked = await s.send('POST', '/api/update/check', {});
  assert.equal(checked.status, 200);
  assert.deepEqual(checked.json.update.available, { version: '1.3.0', releaseNotesUrl: 'https://github.com/o/r/releases/tag/v1.3.0' });
  assert.equal(checked.json.update.canInstall, true);
  apps = await s.get('/api/apps');
  assert.equal(apps.json.update.available.version, '1.3.0', 'every client sees it at its next refresh');
  assert.ok(!apps.text.includes('.dmg'), 'the download links are not sent to clients');
});

test('installing an update starts the updater, once, for the version that was shown', async (t) => {
  const { updates, started } = updateManager(t);
  const s = await boot(t, { updates });
  assert.equal((await s.send('POST', '/api/update/install', { version: '1.3.0' })).status, 409, 'nothing has been found yet');
  await s.send('POST', '/api/update/check', {});

  const wrong = await s.send('POST', '/api/update/install', { version: '1.2.9' });
  assert.equal(wrong.status, 409);
  assert.match(wrong.json.error, /1\.3\.0 is the newest now/);
  assert.equal(started.length, 0);

  const ok = await s.send('POST', '/api/update/install', { version: '1.3.0' });
  assert.equal(ok.status, 202);
  assert.equal(ok.json.update.installing.version, '1.3.0');
  assert.equal(started.length, 1);
  assert.equal((await s.get('/api/apps')).json.update.installing.version, '1.3.0', 'clients can tell it is under way');

  const again = await s.send('POST', '/api/update/install', { version: '1.3.0' });
  assert.equal(again.status, 409);
  assert.equal(started.length, 1);
});

test('an update that this server cannot install is still shown, with the reason, and install is refused', async (t) => {
  const { updates, started } = updateManager(t, { install: false });
  const s = await boot(t, { updates });
  const checked = (await s.send('POST', '/api/update/check', {})).json.update;
  assert.equal(checked.available.version, '1.3.0');
  assert.equal(checked.canInstall, false);
  assert.match(checked.installBlocked, /isn't running inside the Server Monitor app/);
  const refused = await s.send('POST', '/api/update/install', { version: '1.3.0' });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, checked.installBlocked);
  assert.equal(started.length, 0);
});

test('the update routes need a session, and installing needs the CSRF token and JSON', async (t) => {
  const { updates, started } = updateManager(t);
  const s = await boot(t, { updates });
  await s.send('POST', '/api/update/check', {});
  assert.equal((await request(s.port, 'POST', '/api/update/check', { body: {} })).status, 401);
  assert.equal((await request(s.port, 'POST', '/api/update/install', { body: { version: '1.3.0' } })).status, 401);
  const noToken = await request(s.port, 'POST', '/api/update/install', { body: { version: '1.3.0' }, headers: { Cookie: s.cookie } });
  assert.equal(noToken.status, 403);
  const crossSite = await request(s.port, 'POST', '/api/update/install', {
    body: { version: '1.3.0' }, headers: { Cookie: s.cookie, 'X-CSRF-Token': s.csrf, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(started.length, 0);
});

test('server.allowUpdate defaults to on and can be turned off in config.json', async (t) => {
  const on = await boot(t);
  assert.equal(on.store.config.server.allowUpdate, true);
  const off = await boot(t, { server: { allowUpdate: false } });
  assert.equal(off.store.config.server.allowUpdate, false);
});

test('a service that is a Mac app gets its icon; one that is not gets none', { skip: process.platform !== 'darwin' || !fs.existsSync('/System/Applications/Calculator.app') }, async (t) => {
  const { get, port } = await boot(t, {
    apps: [
      { id: 'calc', name: 'Calculator', check: { type: 'port', port: await freePort() }, start: `open -a '/System/Applications/Calculator.app'` },
      { id: 'plain', name: 'Plain', check: { type: 'port', port: await freePort() }, start: 'true' },
    ],
  });
  const list = (await get('/api/apps')).json.apps;
  assert.deepEqual(list.map((a: any) => [a.id, a.icon]), [['calc', true], ['plain', false]]);

  assert.equal((await request(port, 'GET', '/api/apps/calc/icon')).status, 401, 'not for anyone who is not signed in');
  const png = await get('/api/apps/calc/icon');
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-type'], 'image/png');
  assert.match(png.headers['cache-control'], /max-age/);
  assert.equal((await get('/api/apps/plain/icon')).status, 404);
  assert.equal((await get('/api/apps/missing/icon')).status, 404);
});

test('a chosen symbol is saved with the service and shown in its status', async (t) => {
  const { get, send } = await boot(t, { apps: [{ id: 'db', name: 'DB', check: { type: 'port', port: await freePort() } }] });
  assert.equal((await get('/api/apps')).json.apps[0].symbol, null);
  assert.equal((await send('PUT', '/api/config/apps/db', { app: { id: 'db', name: 'DB', check: { type: 'port', port: 5432 }, symbol: 'database' } })).status, 200);
  assert.equal((await get('/api/apps')).json.apps[0].symbol, 'database');
  assert.equal((await get('/api/config')).json.apps[0].symbol, 'database');
  assert.equal((await send('PUT', '/api/config/apps/db', { app: { id: 'db', name: 'DB', check: { type: 'port', port: 5432 }, symbol: 'nope' } })).status, 400);
});
