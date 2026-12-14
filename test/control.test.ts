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

function viaSocket(socketPath: string, method: string, urlPath: string) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = http.request({ socketPath, method, path: urlPath }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end();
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

test('control socket leaves out services that are dashboard only', async (t) => {
  const { socket } = await launch(t, {
    apps: [
      { id: 'shown', name: 'Shown', check: { type: 'port', port: await freePort() } },
      { id: 'hidden', name: 'Hidden', affectsStatus: false, check: { type: 'port', port: await freePort() } },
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
