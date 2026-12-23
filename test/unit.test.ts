import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { normalize, ConfigStore } from '../src/config.ts';
import { defaultNickname } from '../src/nickname.ts';
import { AppManager } from '../src/apps.ts';
import { runCheck } from '../src/checks.ts';
import { ProcessTable, ProcessListError, processHealth, parsePs, parseLsof } from '../src/procs.ts';
import type { Proc } from '../src/procs.ts';
import { hashPassword, verifyPassword, LoginThrottle, SessionStore } from '../src/auth.ts';

const listen = (server: net.Server) => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// the tests give the process table and the app manager only the parts of a process they look at
const asProc = (p: object) => p as Proc;
const fakeProcs = { matching: async () => [] } as unknown as ProcessTable;
const uniqueArg = () => String(100000 + Math.floor(Math.random() * 900000));

function spawnSleeper() {
  const arg = uniqueArg();
  const child = spawn('sleep', [arg], { stdio: 'ignore' });
  return { child, arg };
}

test('config rejects bad input', () => {
  const app = { id: 'a', name: 'A', check: { type: 'port', port: 80 } };
  assert.throws(() => normalize({ apps: [{ ...app, id: 'Bad ID' }] }), /id must be/);
  assert.throws(() => normalize({ apps: [app, app] }), /duplicated/);
  assert.throws(() => normalize({ apps: [{ ...app, check: { type: 'port', port: 99999 } }] }), /port/);
  assert.throws(() => normalize({ apps: [{ ...app, check: { type: 'nope' } }] }), /check.type/);
  assert.throws(() => normalize({ apps: [{ ...app, check: { type: 'process' } }] }), /needs "name"/);
  assert.throws(() => normalize({ apps: [{ ...app, process: {} }] }), /needs "name"/);
  assert.throws(() => normalize({ apps: [{ ...app, start: 5 }] }), /start/);
  assert.throws(() => normalize({ apps: [{ ...app, startGraceSeconds: -1 }] }), /startGraceSeconds/);
  assert.throws(() => normalize({ server: { killScope: 'everything' }, apps: [] }), /killScope/);
  assert.throws(() => normalize({ apps: [{ ...app, observeOnly: 'no' }] }), /observeOnly/);
  assert.throws(() => normalize({ apps: [{ ...app, affectsStatus: 'no' }] }), /affectsStatus/);
  const ok = normalize({ apps: [app] });
  assert.equal(ok.apps[0].start, null);
  assert.equal(ok.server.killScope, 'any');
  assert.equal(ok.server.allowConfigEdit, true);
  assert.equal(ok.apps[0].observeOnly, false); // counted unless you say otherwise
  assert.equal(normalize({ apps: [{ ...app, observeOnly: true }] }).apps[0].observeOnly, true);
  assert.equal(normalize({ apps: [{ ...app, affectsStatus: false }] }).apps[0].observeOnly, true); // the old spelling
});

test('ConfigStore keeps the certificate names, tidied, and refuses ones a certificate cannot hold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-names-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ server: { port: 9443, tls: { cert: 'c.pem', key: 'k.pem' } }, apps: [] }));
    const store = new ConfigStore(file);
    assert.deepEqual(store.setCertificateNames([' Your.Domain.com ', 'your.domain.com', '10.0.0.5']), ['your.domain.com', '10.0.0.5']);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.server, { port: 9443, tls: { cert: 'c.pem', key: 'k.pem', altNames: ['your.domain.com', '10.0.0.5'] } }); // the rest is left alone
    assert.deepEqual(new ConfigStore(file).config.server.tls.altNames, ['your.domain.com', '10.0.0.5']);

    for (const bad of [['not a host'], ['a/b'], [42], ['ok.example', ''], 'your.domain.com', null, Array.from({ length: 21 }, (_, i) => `h${i}.example`)]) {
      assert.throws(() => store.setCertificateNames(bad), /config:/, JSON.stringify(bad));
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved); // refused means untouched

    store.setCertificateNames([]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).server, { port: 9443, tls: { cert: 'c.pem', key: 'k.pem' } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ConfigStore persists edits atomically and rejects invalid ones untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cfg-'));
  const file = path.join(dir, 'config.json');
  try {
    const store = new ConfigStore(file); // creates a default file
    assert.deepEqual(store.apps, []);

    const saved = store.upsert('web', {
      id: 'web', name: ' Web ', description: '', check: { type: 'http', url: 'http://127.0.0.1:3000/' },
      process: { pattern: 'npm start' }, start: ' npm start ', cwd: '', startGraceSeconds: 30,
    });
    assert.deepEqual(saved, {
      id: 'web', name: 'Web',
      check: { type: 'http', url: 'http://127.0.0.1:3000/' },
      process: { pattern: 'npm start' }, start: 'npm start',
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).apps, [saved]);
    assert.equal(new ConfigStore(file).apps[0].name, 'Web'); // survives a reload

    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => store.upsert('bad', { id: 'bad', name: 'x', check: { type: 'port', port: 0 } }), /port/);
    assert.throws(() => store.upsert('web', { id: 'other', name: 'x', check: { type: 'port', port: 1 } }), /does not match/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(store.apps.length, 1);

    assert.equal(store.remove('nope'), false);
    assert.equal(store.remove('web'), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).apps, []);
    assert.deepEqual(fs.readdirSync(dir), ['config.json']); // no temp files left behind
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refresh rates default to 5s (services in app), 3s (services idle) and an hour (disks), and are validated and persisted', () => {
  assert.deepEqual(normalize({ apps: [] }).polling, { servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600 });
  assert.deepEqual(normalize({ apps: [], polling: { servicesIdleSeconds: 30 } }).polling, { servicesInAppSeconds: 5, servicesIdleSeconds: 30, disksSeconds: 3600 });
  for (const bad of [0, -1, 1.5, 3601, '5', null, NaN]) {
    assert.throws(() => normalize({ apps: [], polling: { servicesInAppSeconds: bad } }), /servicesInAppSeconds/, `rejects ${bad}`);
  }
  for (const bad of [0, 86401, 1.5]) assert.throws(() => normalize({ apps: [], polling: { disksSeconds: bad } }), /disksSeconds/, `rejects disks ${bad}`);
  assert.equal(normalize({ apps: [], polling: { disksSeconds: 86400 } }).polling.disksSeconds, 86400); // disks go up to a day
  // a config.json from before the disk rate, with the old names, keeps its rates
  assert.deepEqual(normalize({ apps: [], polling: { dashboardSeconds: 8, menuBarSeconds: 20 } }).polling, { servicesInAppSeconds: 8, servicesIdleSeconds: 20, disksSeconds: 3600 });
  assert.throws(() => normalize({ apps: [], polling: 5 }), /polling must be an object/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cfg-'));
  try {
    const file = path.join(dir, 'config.json');
    const store = new ConfigStore(file);
    store.upsert('a', { id: 'a', name: 'A', check: { type: 'port', port: 80 } });
    assert.deepEqual(store.setPolling({ servicesInAppSeconds: 10, servicesIdleSeconds: 60, disksSeconds: 120 }), { servicesInAppSeconds: 10, servicesIdleSeconds: 60, disksSeconds: 120 });
    assert.deepEqual(store.polling, { servicesInAppSeconds: 10, servicesIdleSeconds: 60, disksSeconds: 120 });
    const reloaded = new ConfigStore(file);
    assert.deepEqual(reloaded.polling, { servicesInAppSeconds: 10, servicesIdleSeconds: 60, disksSeconds: 120 }); // survives a reload
    assert.equal(reloaded.apps.length, 1); // and doesn't disturb the services
    store.upsert('b', { id: 'b', name: 'B', check: { type: 'port', port: 81 } });
    assert.deepEqual(new ConfigStore(file).polling, { servicesInAppSeconds: 10, servicesIdleSeconds: 60, disksSeconds: 120 }); // service edits keep it

    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => store.setPolling({ servicesInAppSeconds: 0, servicesIdleSeconds: 3, disksSeconds: 3600 }), /servicesInAppSeconds/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(store.polling, { servicesInAppSeconds: 10, servicesIdleSeconds: 60, disksSeconds: 120 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('observeOnly is kept in the file only when it is switched on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cfg-'));
  try {
    const store = new ConfigStore(path.join(dir, 'config.json'));
    const app = { id: 'a', name: 'A', check: { type: 'port', port: 80 } };
    assert.equal('observeOnly' in store.upsert('a', app), false);
    assert.equal('observeOnly' in store.upsert('a', { ...app, observeOnly: false }), false);
    assert.equal(store.upsert('a', { ...app, observeOnly: true }).observeOnly, true);
    assert.equal(new ConfigStore(path.join(dir, 'config.json')).apps[0].observeOnly, true); // survives a reload
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a nickname defaults to the first letter of each word, or the first 3 letters of a one-word name', () => {
  assert.equal(defaultNickname('Plex Media Server'), 'PMS');
  assert.equal(defaultNickname('My web app'), 'MWA');
  assert.equal(defaultNickname('Web-App'), 'WA'); // a word is letters and digits, so a dash ends one
  assert.equal(defaultNickname('  Plex   Media '), 'PM');
  assert.equal(defaultNickname('PostgreSQL'), 'Pos');
  assert.equal(defaultNickname('Go'), 'Go');
  assert.equal(defaultNickname('\u00c9cole \u00e9t\u00e9'), '\u00c9\u00c9');
  assert.equal(defaultNickname('???'), '???'); // no words at all
});

test('a service\'s nickname, from an older config file, is ignored and dropped when the file is next saved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-nick-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ apps: [{ id: 'a', name: 'Alpha Beta', nickname: 'ab', check: { type: 'port', port: 80 } }] }));
    const store = new ConfigStore(file);
    assert.equal('nickname' in store.apps[0], false);
    assert.equal('nickname' in store.rawApps()[0], false);
    assert.equal('nickname' in store.upsert('a', { id: 'a', name: 'Alpha Beta', nickname: 'ab', check: { type: 'port', port: 80 } }), false);
    assert.equal('nickname' in JSON.parse(fs.readFileSync(file, 'utf8')).apps[0], false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a drive\'s symbol is kept only while one is chosen, is checked, and is left alone by a save that does not mention it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-disk-symbol-'));
  try {
    const file = path.join(dir, 'config.json');
    const store = new ConfigStore(file);
    const stored = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = 'Stick \u00b7 1000';
    assert.equal(store.diskSymbol(key), null);
    assert.equal(store.setDisk(key, { limits: null, tracked: false, symbol: 'usb' }).symbol, 'usb');
    assert.deepEqual(stored().diskSymbols, { [key]: 'usb' });
    assert.equal(new ConfigStore(file).diskSymbol(key), 'usb'); // survives a restart
    store.setDisk(key, { limits: null, tracked: true }); // says nothing of the symbol: it stays
    assert.equal(store.diskSymbol(key), 'usb');
    store.setDisk(key, { limits: null, tracked: true, symbol: '' }); // Automatic
    assert.equal(store.diskSymbol(key), null);
    assert.equal('diskSymbols' in stored(), false);
    assert.throws(() => store.setDisk(key, { limits: null, tracked: true, symbol: 'database' }), /symbol must be one of/); // a service's, not a drive's
    assert.throws(() => store.setDisk(key, { limits: null, tracked: true, symbol: 5 }), /symbol must be one of/);
    assert.throws(() => normalize({ apps: [], diskSymbols: [] }), /must be an object/);
    assert.throws(() => normalize({ apps: [], diskSymbols: { x: 'nope' } }), /must be one of/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('apps that do not affect the status are only checked when everything is asked for', async (t) => {
  const hits: Record<string, number> = { counted: 0, dashboard: 0 };
  const server = http.createServer((req, res) => {
    hits[req.url!.slice(1)] += 1;
    res.end('ok');
  });
  const port = await listen(server);
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    apps: [
      { id: 'counted', name: 'Counted', check: { type: 'http', url: `http://127.0.0.1:${port}/counted` } },
      { id: 'dashboard', name: 'Dashboard', observeOnly: true, check: { type: 'http', url: `http://127.0.0.1:${port}/dashboard` } },
    ],
  }));
  const manager = new AppManager(new ConfigStore(file), fakeProcs, dir);

  // what the menu bar app asks for, over and over in the background
  const background = await manager.status({ countedOnly: true });
  assert.deepEqual(background.map((a) => [a.id, a.observeOnly]), [['counted', false]]);
  assert.deepEqual(hits, { counted: 1, dashboard: 0 }, 'the observe-only app was not checked');

  // the dashboard asks for everything straight afterwards: it still gets the full list, not the cached subset
  const all = await manager.status();
  assert.deepEqual(all.map((a) => [a.id, a.status, a.observeOnly]), [['counted', 'online', false], ['dashboard', 'online', true]]);
  assert.deepEqual(hits, { counted: 1, dashboard: 1 }, 'the app checked a moment ago was reused, not checked again');
});

test('status results are reused only for as long as the poll rates make sensible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cfg-'));
  try {
    const store = new ConfigStore(path.join(dir, 'config.json'));
    const manager = new AppManager(store, fakeProcs, dir);
    assert.equal(manager.cacheMs(), 1500); // defaults: half of the quicker (3s) interval
    store.setPolling({ servicesInAppSeconds: 1, servicesIdleSeconds: 30 });
    assert.equal(manager.cacheMs(), 500); // a 1s poll isn't answered from a 2s old result
    store.setPolling({ servicesInAppSeconds: 60, servicesIdleSeconds: 30 });
    assert.equal(manager.cacheMs(), 2000); // capped
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('port check', async () => {
  const server = net.createServer((s) => s.end());
  const port = await listen(server);
  assert.equal((await runCheck({ type: 'port', host: '127.0.0.1', port })).online, true);
  server.close();
  await new Promise((r) => server.once('close', r));
  assert.equal((await runCheck({ type: 'port', host: '127.0.0.1', port })).online, false);
});

test('http check honours status', async () => {
  const server = http.createServer((req, res) => res.writeHead(req.url === '/ok' ? 200 : 500).end());
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await runCheck({ type: 'http', url: `${base}/ok` })).online, true);
  assert.equal((await runCheck({ type: 'http', url: `${base}/bad` })).online, false);
  assert.equal((await runCheck({ type: 'http', url: `${base}/bad`, expectStatus: 500 })).online, true);
  server.close();
});

test('parsePs / parseLsof handle spaces in names and padded dates', () => {
  const ps =
    '  501     1   501 mia   Ss   1.5  2048 01:02:03 Mon Dec  4 10:08:00 2026   /Applications/Plex Media Server.app/Contents/MacOS/Plex Media Server\n' +
    '    7   501   501 mia   T    0.0   100    05:00 Mon Dec 14 10:08:00 2026   (zsh)\n' +
    'garbage line\n';
  const cmd = '  501 /Applications/Plex Media Server.app/Contents/MacOS/Plex Media Server -flag\n    7 -zsh\n';
  const procs = parsePs(ps, cmd);
  assert.equal(procs.length, 2);
  assert.equal(procs[0].name, 'Plex Media Server');
  assert.equal(procs[0].command.endsWith('-flag'), true);
  assert.equal(procs[0].started, 'Mon Dec 4 10:08:00 2026');
  assert.deepEqual(procs[1].flags, ['stopped']);

  const ports = parseLsof('p10\nn*:3000\nn[::1]:3000\nn127.0.0.1:8080\np11\nn*:22\n');
  assert.deepEqual(ports.get(10), [3000, 8080]);
  assert.deepEqual(ports.get(11), [22]);
});

test('processHealth', () => {
  const p = (pid: number, flags: string[] = []) => asProc({ pid, flags });
  assert.equal(processHealth([]).online, false);
  assert.match(processHealth([p(1, ['zombie'])]).detail, /zombie/);
  assert.equal(processHealth([p(1, ['stopped'])]).stalled, true);
  assert.equal(processHealth([p(1, ['stopped']), p(2)]).online, true);
  assert.equal(processHealth([p(1), p(2)]).online, true);
});

test('process table finds, protects and signals real processes', async () => {
  const table = new ProcessTable();
  const { child, arg } = spawnSleeper();
  try {
    await sleep(150);
    const found = await table.matching({ pattern: `sleep ${arg}` }, { fresh: true });
    assert.equal(found.length, 1);
    assert.equal(found[0].pid, child.pid);
    assert.equal(found[0].name, 'sleep');
    assert.equal((await table.matching({ name: 'sleep' }, { fresh: true })).some((p) => p.pid === child.pid), true);

    // The monitor and its parents never match, even if their command line contains the pattern.
    const self = await table.matching({ pattern: 'node' }, { fresh: true });
    assert.equal(self.some((p) => p.pid === process.pid || table.ancestors.has(p.pid)), false);

    // Protection rules
    const all = await table.snapshot();
    assert.match(table.protectionReason(all.find((p) => p.pid === 1)!)!, /another user/);
    assert.match(table.protectionReason(all.find((p) => p.pid === process.pid) || asProc({ pid: process.pid, uid: process.getuid!(), name: 'node' }))!, /monitor/);
    assert.match(table.protectionReason(asProc({ pid: 99999, uid: process.getuid!(), name: 'loginwindow' }))!, /protected/);
    assert.equal(table.protectionReason(found[0]), null);

    // pid-reuse guard: wrong start time is refused and nothing is killed
    const refused = await table.signal(child.pid!, { force: true, started: 'Mon Jan 1 00:00:00 1990' });
    assert.ok(!refused.ok);
    assert.match(refused.error, /different process/);
    assert.equal(child.exitCode, null);

    // A stopped process is reported as stalled
    process.kill(child.pid!, 'SIGSTOP');
    await sleep(150);
    const stopped = processHealth(await table.matching({ pattern: `sleep ${arg}` }, { fresh: true }));
    assert.equal(stopped.stalled, true);

    // SIGTERM can't be handled by `sleep`, so it dies; but a stopped process only dies on SIGKILL
    const killed = await table.signal(child.pid!, { force: true, started: found[0].started });
    assert.ok(killed.ok);
    assert.equal(killed.signal, 'SIGKILL');
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r(undefined) : child.once('exit', r)));
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal((await table.signal(child.pid!, {})).ok, false); // already gone
  } finally {
    child.kill('SIGKILL');
  }
});

test('signalMatching reports when nothing matches', async () => {
  const result = await new ProcessTable().signalMatching({ pattern: `nothing-runs-${uniqueArg()}` }, true);
  assert.equal(result.ok, false);
});

test('password hashing', async () => {
  const hash = await hashPassword('correct horse battery');
  assert.equal(await verifyPassword('correct horse battery', hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('login throttle locks out after free tries', () => {
  const t = new LoginThrottle({ freeTries: 2, baseMs: 1000 });
  t.fail('1.1.1.1');
  assert.equal(t.retryAfterMs('1.1.1.1'), 0);
  t.fail('1.1.1.1');
  assert.ok(t.retryAfterMs('1.1.1.1') > 0);
  assert.equal(t.retryAfterMs('2.2.2.2'), 0);
  t.succeed('1.1.1.1');
  assert.equal(t.retryAfterMs('1.1.1.1'), 0);
});

test('sessions expire', () => {
  const store = new SessionStore(-1);
  const { token } = store.create('u');
  assert.equal(store.get(token), null);
  clearInterval(store.sweeper);
});

test('process list works whatever locale the monitor was started in', async () => {
  // ps prints lstart in the user's locale ("Mon 14 Dec ..." in en_CA); we must force the C locale.
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
  try {
    for (const locale of ['en_CA.UTF-8', 'fr_CA.UTF-8', 'de_DE.UTF-8', 'ja_JP.UTF-8']) {
      process.env.LC_ALL = locale;
      process.env.LANG = locale;
      // a new copy of the module for each locale: it reads the environment once, when it is loaded
      const { ProcessTable: Fresh } = (await import(new URL(`../src/procs.ts?${locale}`, import.meta.url).href)) as typeof import('../src/procs.ts');
      const procs = await new Fresh().snapshot();
      assert.ok(procs.length > 10, `${locale}: parsed ${procs.length} processes`);
      assert.ok(procs.some((p) => p.pid === process.pid), `${locale}: sees itself`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('process table reports unreadable ps output instead of returning an empty list', async () => {
  const garbage = new ProcessTable({ runner: async () => ({ stdout: 'lun. 14 déc. nonsense\n', stderr: '', pid: 0, ok: true }) });
  await assert.rejects(garbage.snapshot(), (err: Error) => err instanceof ProcessListError && /unrecognised ps output \(first line: lun\. 14/.test(err.message));

  const broken = new ProcessTable({ runner: async () => ({ stdout: '', stderr: 'ps: Operation not permitted\n', pid: 0, ok: false }) });
  await assert.rejects(broken.snapshot(), /ps failed \(ps: Operation not permitted\)/);
});

test('disk settings in the config: validated, saved, and put back to the defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-limits-'));
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ apps: [] }));
    const store = new ConfigStore(file);
    const key = 'Stick · 1000';
    const stored = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(store.diskLimits(key), null);
    assert.equal(store.isTracked(key), false); // drives are not tracked until you say so

    const limits = { cloudy: { percent: 60 }, stormy: { bytes: 900e9 } };
    assert.deepEqual(store.setDisk(key, { limits, tracked: true }), { limits, tracked: true, stormyIfDisconnected: false, nickname: null, symbol: null });
    assert.deepEqual(store.diskLimits(key), limits);
    assert.equal(store.isTracked(key), true);
    assert.deepEqual(stored().diskLimits, { [key]: limits });
    assert.deepEqual(stored().trackedDisks, [key]);
    const reread = new ConfigStore(file); // survives a restart
    assert.deepEqual(reread.diskLimits(key), limits);
    assert.equal(reread.isTracked(key), true);

    // limits and tracking are separate: a drive can be tracked with the default limits, or have limits and not be tracked
    store.setDisk(key, { limits: null, tracked: true });
    assert.equal(store.diskLimits(key), null);
    assert.equal(store.isTracked(key), true);
    assert.equal('diskLimits' in stored(), false);
    store.setDisk(key, { limits, tracked: false });
    assert.equal(store.isTracked(key), false);
    assert.equal('trackedDisks' in stored(), false);
    assert.deepEqual(store.diskLimits(key), limits);

    // staying listed (and stormy) when unplugged is its own setting too; leaving it out of a save leaves it as it was
    assert.equal(store.isStormyIfDisconnected(key), false);
    assert.equal(store.setDisk(key, { limits, tracked: true, stormyIfDisconnected: true }).stormyIfDisconnected, true);
    assert.deepEqual(stored().stormyIfDisconnected, [key]);
    assert.deepEqual([...store.keptWhenDisconnected()], [key]); // every tracked drive is kept, whatever its setting
    store.setDisk(key, { limits, tracked: true });
    assert.equal(store.isStormyIfDisconnected(key), true);
    assert.equal(new ConfigStore(file).isStormyIfDisconnected(key), true); // survives a restart
    store.setDisk(key, { limits, tracked: false }); // it only counts while the drive is tracked
    assert.equal(store.isStormyIfDisconnected(key), true);
    assert.deepEqual([...store.keptWhenDisconnected()], []);
    assert.throws(() => store.setDisk(key, { limits, tracked: true, stormyIfDisconnected: 'yes' }), /true or false/);
    store.setDisk(key, { limits, tracked: false, stormyIfDisconnected: false });
    assert.equal('stormyIfDisconnected' in stored(), false);

    for (const [bad, message] of [
      [{ cloudy: { percent: 0 }, stormy: { percent: 90 } }, /cloudy.percent/],
      [{ cloudy: { percent: 70 }, stormy: { percent: 101 } }, /stormy.percent/],
      [{ cloudy: { percent: 70 }, stormy: {} }, /percent" or "bytes/],
      [{ cloudy: { percent: 70, bytes: 5 }, stormy: { percent: 90 } }, /not both/],
      [{ cloudy: { bytes: 1.5 }, stormy: { bytes: 9 } }, /whole number/],
      [{ cloudy: { percent: 90 }, stormy: { percent: 70 } }, /higher/],
      [{ cloudy: { percent: 70 } }, /stormy/],
      [[], /must be an object/],
    ] as const) {
      assert.throws(() => store.setDisk(key, { limits: bad as object, tracked: true }), message);
    }
    assert.throws(() => store.setDisk('', { limits, tracked: true }), /drive key/);
    assert.throws(() => store.setDisk(key, { limits, tracked: 'yes' }), /true or false/);
    // a percentage against an amount is checked when the drive's size is known
    assert.throws(() => store.setDisk(key, { limits: { cloudy: { percent: 50 }, stormy: { bytes: 400e9 } }, tracked: true }, 1e12), /higher/);
    assert.deepEqual(store.diskLimits(key), limits); // none of the bad ones were saved
    assert.equal(store.isTracked(key), false);

    store.setDisk(key, { limits: null, tracked: false });
    assert.equal(store.diskLimits(key), null);
    assert.equal('diskLimits' in stored(), false);
    // a key that is also a JavaScript property name is just a name
    store.setDisk('__proto__', { limits, tracked: true });
    assert.deepEqual(store.diskLimits('__proto__'), limits);
    assert.equal(store.isTracked('__proto__'), true);
    // a drive's nickname is kept with its limits, and only while one is chosen; leaving it out of a save leaves it be
    assert.equal(store.diskNickname(key), null);
    assert.equal(store.setDisk(key, { limits: null, tracked: false, nickname: ' Stick ' }).nickname, 'Stick');
    assert.equal(store.diskNickname(key), 'Stick');
    assert.deepEqual(stored().diskNicknames, { [key]: 'Stick' });
    assert.equal(new ConfigStore(file).diskNickname(key), 'Stick'); // survives a restart
    store.setDisk(key, { limits: null, tracked: true });
    assert.equal(store.diskNickname(key), 'Stick');
    store.setDisk(key, { limits: null, tracked: true, nickname: '  ' });
    assert.equal(store.diskNickname(key), null);
    assert.equal('diskNicknames' in stored(), false);
    assert.throws(() => store.setDisk(key, { limits: null, tracked: true, nickname: 5 }), /nickname must be text/);
    assert.throws(() => store.setDisk(key, { limits: null, tracked: true, nickname: 'x'.repeat(21) }), /at most 20/);
    assert.throws(() => normalize({ apps: [], diskNicknames: [] }), /must be an object/);
    assert.throws(() => normalize({ apps: [], diskNicknames: { x: 3 } }), /must be text/);
    assert.throws(() => normalize({ apps: [], diskLimits: { x: { cloudy: { percent: 9 }, stormy: { percent: 5 } } } }), /higher/);
    assert.throws(() => normalize({ apps: [], trackedDisks: 'disk0' }), /list of drives/);
    assert.throws(() => normalize({ apps: [], trackedDisks: [''] }), /drive key/);
    assert.throws(() => normalize({ apps: [], stormyIfDisconnected: 'disk0' }), /stormyIfDisconnected must be a list/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
