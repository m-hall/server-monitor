import test, { after } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { UpdateError, acquireLock, backupPath, isTrustedUrl, parseChecksum, runUpdate, stopApp, swapIn } from '../bin/update-app.ts';
import type { UpdateOptions } from '../bin/update-app.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = (t: TestContext) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-up-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A real, ad-hoc signed app bundle. Its executable is a copy of `sleep`, so running it gives a process whose command
// line starts with the bundle's executable path, like the real app's does.
function makeApp(dir: string, version: string, identifier = 'local.ServerMonitor.test'): string {
  const app = path.join(dir, 'Server Monitor.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.copyFileSync('/bin/sleep', path.join(app, 'Contents', 'MacOS', 'ServerMonitor'));
  fs.writeFileSync(
    path.join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleExecutable</key><string>ServerMonitor</string>
<key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  const signed = spawnSync('codesign', ['--force', '--sign', '-', app], { encoding: 'utf8' });
  assert.equal(signed.status, 0, signed.stderr);
  return app;
}

function makeDmg(dir: string, app: string, name: string): { dmg: string; sha: string } {
  const stage = fs.mkdtempSync(path.join(dir, 'stage-'));
  assert.equal(spawnSync('ditto', [app, path.join(stage, 'Server Monitor.app')]).status, 0);
  const dmg = path.join(dir, name);
  const made = spawnSync('hdiutil', ['create', '-volname', 'Test', '-srcfolder', stage, '-format', 'UDZO', '-ov', dmg], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const sha = createHash('sha256').update(fs.readFileSync(dmg)).digest('hex');
  return { dmg, sha };
}

function serve(t: TestContext, files: Record<string, Buffer | string>): Promise<string> {
  const server = http.createServer((req, res) => {
    const body = files[req.url ?? ''];
    if (body === undefined) { res.writeHead(404).end(); return; }
    res.writeHead(200).end(body);
  });
  t.after(() => server.close());
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)));
}

function startApp(t: TestContext, app: string): ChildProcess {
  const child = spawn(path.join(app, 'Contents', 'MacOS', 'ServerMonitor'), ['300'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return child;
}

const exited = (child: ChildProcess) => new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', () => resolve())));

test('isTrustedUrl accepts only https GitHub links', () => {
  assert.ok(isTrustedUrl('https://github.com/o/r/releases/download/v1/a.dmg'));
  assert.ok(isTrustedUrl('https://objects.github.com/x'));
  assert.ok(!isTrustedUrl('http://github.com/o/r'));
  assert.ok(!isTrustedUrl('https://github.com.evil.example/o'));
  assert.ok(!isTrustedUrl('https://notgithub.com/o'));
  assert.ok(!isTrustedUrl('not a url'));
});

test('parseChecksum reads shasum output and checks it is about the right file', () => {
  const hash = 'a'.repeat(64);
  assert.equal(parseChecksum(`${hash}  Server-Monitor-1.0.0-arm64.dmg\n`, 'Server-Monitor-1.0.0-arm64.dmg'), hash);
  assert.equal(parseChecksum(`${hash.toUpperCase()}\n`, 'anything.dmg'), hash, 'a bare hash is accepted, and lower-cased');
  assert.throws(() => parseChecksum(`${hash}  other.dmg\n`, 'Server-Monitor-1.0.0-arm64.dmg'), /other\.dmg/);
  assert.throws(() => parseChecksum('<html>not found</html>', 'a.dmg'), /SHA-256/);
  assert.throws(() => parseChecksum(`${'a'.repeat(63)}  a.dmg`, 'a.dmg'), /SHA-256/);
});

test('backupPath names backups by version and never reuses a name', (t) => {
  const dir = tmp(t);
  assert.equal(backupPath(dir, 'Server Monitor.app', '1.2.0'), path.join(dir, 'Server Monitor 1.2.0.app'));
  fs.mkdirSync(path.join(dir, 'Server Monitor 1.2.0.app'));
  assert.equal(backupPath(dir, 'Server Monitor.app', '1.2.0'), path.join(dir, 'Server Monitor 1.2.0 (2).app'));
});

test('swapIn puts the new app in place and keeps the old one as the backup', (t) => {
  const dir = tmp(t);
  const installed = path.join(dir, 'Apps', 'Server Monitor.app');
  const staged = path.join(dir, 'Apps', '.staged');
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(staged);
  fs.writeFileSync(path.join(installed, 'v'), 'old');
  fs.writeFileSync(path.join(staged, 'v'), 'new');
  const backup = path.join(dir, 'Backups', 'Server Monitor 1.0.0.app');
  swapIn(installed, staged, backup);
  assert.equal(fs.readFileSync(path.join(installed, 'v'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(backup, 'v'), 'utf8'), 'old');
  assert.ok(!fs.existsSync(staged));
});

test('swapIn puts the old app back if the new one can not be moved in', (t) => {
  const dir = tmp(t);
  const installed = path.join(dir, 'Server Monitor.app');
  fs.mkdirSync(installed);
  fs.writeFileSync(path.join(installed, 'v'), 'old');
  const backup = path.join(dir, 'Backups', 'Server Monitor 1.0.0.app');
  assert.throws(() => swapIn(installed, path.join(dir, 'missing'), backup));
  assert.equal(fs.readFileSync(path.join(installed, 'v'), 'utf8'), 'old', 'the old app is back where it was');
  assert.ok(!fs.existsSync(backup));
});

test('stopApp quits the app, and leaves alone a process id that is not the app', async (t) => {
  const dir = tmp(t);
  const app = makeApp(dir, '1.0.0');
  const running = startApp(t, app);
  assert.equal(await stopApp(app, running.pid!, 5000), true);
  await exited(running);
  assert.equal(running.signalCode, 'SIGTERM');

  const bystander = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
  t.after(() => bystander.kill('SIGKILL'));
  assert.equal(await stopApp(app, bystander.pid!, 5000), false);
  await sleep(100);
  assert.equal(bystander.exitCode, null);
  assert.equal(bystander.signalCode, null, 'something else that has the id is not signalled');
});

// Disk images are slow to make, so the ones the tests share are made once.
const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-up-shared-')));
after(() => fs.rmSync(shared, { recursive: true, force: true }));
const images = new Map<string, { dmg: string; sha: string }>();
function image(version: string, identifier?: string) {
  const key = `${version} ${identifier}`;
  if (!images.has(key)) {
    const folder = fs.mkdtempSync(path.join(shared, 'app-'));
    images.set(key, makeDmg(folder, makeApp(folder, version, identifier), `Server-Monitor-${version}-arm64.dmg`));
  }
  return images.get(key)!;
}

// the whole thing, with a real disk image served from a local server
function setup(t: TestContext) {
  const dir = tmp(t);
  const installedDir = path.join(dir, 'Applications');
  fs.mkdirSync(installedDir);
  const installed = makeApp(installedDir, '1.0.0');
  const { dmg, sha } = image('1.1.0');
  const backupDir = path.join(dir, 'Previous Version');
  const launched: string[] = [];
  const deps = { isTrustedUrl: () => true, relaunch: async (app: string) => { launched.push(app); }, quitTimeoutMs: 5000, log: () => {} };
  const options = (base: string, over: Partial<UpdateOptions> = {}): UpdateOptions => ({
    app: installed, pid: 0, version: '1.1.0', backupDir,
    dmgUrl: `${base}/Server-Monitor-1.1.0-arm64.dmg`, sha256Url: `${base}/Server-Monitor-1.1.0-arm64.dmg.sha256`, ...over,
  });
  const versionOf = (app: string) => spawnSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).stdout.trim();
  return { dir, installedDir, installed, dmg, sha, backupDir, launched, deps, options, versionOf };
}

test('runUpdate downloads, stops the old app, installs the new one, keeps the old as a backup and starts it', async (t) => {
  const s = setup(t);
  const running = startApp(t, s.installed);
  const base = await serve(t, {
    '/Server-Monitor-1.1.0-arm64.dmg': fs.readFileSync(s.dmg),
    '/Server-Monitor-1.1.0-arm64.dmg.sha256': `${s.sha}  Server-Monitor-1.1.0-arm64.dmg\n`,
  });

  await runUpdate(s.options(base, { pid: running.pid! }), s.deps);

  await exited(running);
  assert.equal(running.signalCode, 'SIGTERM', 'the old app was asked to quit');
  assert.equal(s.versionOf(s.installed), '1.1.0', 'the new app is where the old one was');
  assert.equal(spawnSync('codesign', ['--verify', '--strict', '--deep', s.installed]).status, 0, 'and its signature is intact');
  assert.deepEqual(fs.readdirSync(s.backupDir), ['Server Monitor 1.0.0.app'], 'the old app was kept, named for its version');
  assert.equal(s.versionOf(path.join(s.backupDir, 'Server Monitor 1.0.0.app')), '1.0.0');
  assert.deepEqual(s.launched, [s.installed], 'the new app was started');
  assert.deepEqual(fs.readdirSync(s.installedDir), ['Server Monitor.app'], 'nothing else is left next to it');
  assert.ok(!spawnSync('hdiutil', ['info'], { encoding: 'utf8' }).stdout.includes(s.dmg), 'the disk image was unmounted');
});

test('a checksum that does not match stops the update before anything is touched', async (t) => {
  const s = setup(t);
  const running = startApp(t, s.installed);
  const base = await serve(t, {
    '/Server-Monitor-1.1.0-arm64.dmg': fs.readFileSync(s.dmg),
    '/Server-Monitor-1.1.0-arm64.dmg.sha256': `${'0'.repeat(64)}  Server-Monitor-1.1.0-arm64.dmg\n`,
  });
  await assert.rejects(runUpdate(s.options(base, { pid: running.pid! }), s.deps), (e: UpdateError) => /checksum/.test(e.message) && !e.appWasStopped);
  await sleep(100);
  assert.equal(running.signalCode, null, 'the app is still running');
  assert.equal(s.versionOf(s.installed), '1.0.0');
  assert.ok(!fs.existsSync(s.backupDir) || fs.readdirSync(s.backupDir).length === 0);
  assert.deepEqual(s.launched, []);
  assert.deepEqual(fs.readdirSync(s.installedDir), ['Server Monitor.app'], 'no staging folder is left behind');
});

test('a disk image holding a different version is refused before the app is stopped', async (t) => {
  const s = setup(t);
  const running = startApp(t, s.installed);
  const base = await serve(t, {
    '/Server-Monitor-1.1.0-arm64.dmg': fs.readFileSync(s.dmg),
    '/Server-Monitor-1.1.0-arm64.dmg.sha256': `${s.sha}  Server-Monitor-1.1.0-arm64.dmg\n`,
  });
  await assert.rejects(runUpdate(s.options(base, { pid: running.pid!, version: '1.5.0' }), s.deps), /version 1\.1\.0, not the 1\.5\.0/);
  await sleep(100);
  assert.equal(running.signalCode, null);
  assert.equal(s.versionOf(s.installed), '1.0.0');
});

test('an app with another bundle identifier is refused', async (t) => {
  const s = setup(t);
  const { dmg, sha } = image('1.1.0', 'com.example.Other');
  const running = startApp(t, s.installed);
  const base = await serve(t, { '/Server-Monitor-1.1.0-arm64.dmg': fs.readFileSync(dmg), '/Server-Monitor-1.1.0-arm64.dmg.sha256': `${sha}  Server-Monitor-1.1.0-arm64.dmg\n` });
  await assert.rejects(
    runUpdate(s.options(base, { pid: running.pid! }), s.deps),
    /com\.example\.Other/,
  );
  assert.equal(running.signalCode, null);
});

test('a download link that is not on GitHub is never fetched', async (t) => {
  const s = setup(t);
  let hits = 0;
  const server = http.createServer((_, res) => { hits++; res.end(); });
  t.after(() => server.close());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  await assert.rejects(runUpdate(s.options(base, { pid: 1234 }), { ...s.deps, isTrustedUrl }), /isn't a GitHub link/);
  assert.equal(hits, 0);
});

test('an app that was quit while the update downloaded is left alone', async (t) => {
  const s = setup(t);
  const bystander = spawn('/bin/sleep', ['300'], { stdio: 'ignore' }); // whatever now has the old app's process id
  t.after(() => bystander.kill('SIGKILL'));
  const base = await serve(t, {
    '/Server-Monitor-1.1.0-arm64.dmg': fs.readFileSync(s.dmg),
    '/Server-Monitor-1.1.0-arm64.dmg.sha256': `${s.sha}  Server-Monitor-1.1.0-arm64.dmg\n`,
  });
  await assert.rejects(runUpdate(s.options(base, { pid: bystander.pid! }), s.deps), (e: UpdateError) => /quit before/.test(e.message) && !e.appWasStopped);
  await sleep(100);
  assert.equal(bystander.signalCode, null);
  assert.equal(s.versionOf(s.installed), '1.0.0');
});

test('acquireLock lets one update run at a time, and takes over from one that died', (t) => {
  const lock = path.join(tmp(t), '.staged.lock');
  const release = acquireLock(lock);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));

  const other = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  fs.writeFileSync(lock, String(other.pid)); // as if another updater (alive) held it
  assert.throws(() => acquireLock(lock), /already under way/);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(other.pid), 'the one that holds it keeps it');

  other.kill('SIGKILL');
  const dead = spawnSync('/bin/sleep', ['0']); // a finished process: its id is no longer running
  fs.writeFileSync(lock, String(dead.pid));
  const again = acquireLock(lock);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid), 'a dead updater\'s lock is taken over');
  again();
  assert.ok(!fs.existsSync(lock), 'giving it up removes it');
  release();
});

test('a second update is refused without disturbing the first one\'s staged copy', async (t) => {
  const s = setup(t);
  const running = startApp(t, s.installed);
  const holder = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  const staged = path.join(s.installedDir, '.Server Monitor.app.update');
  fs.mkdirSync(staged);
  fs.writeFileSync(path.join(s.installedDir, '.Server Monitor.app.update.lock'), String(holder.pid));
  const base = await serve(t, {});

  await assert.rejects(runUpdate(s.options(base, { pid: running.pid! }), s.deps), (e: UpdateError) => /already under way/.test(e.message) && !e.appWasStopped);
  assert.ok(fs.existsSync(staged), 'the other update\'s staged copy is still there');
  assert.ok(fs.existsSync(path.join(s.installedDir, '.Server Monitor.app.update.lock')), 'and so is its lock');
  assert.equal(running.signalCode, null);
});
