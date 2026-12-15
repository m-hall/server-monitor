import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UpdateManager, cannotReplaceReason, compareVersions, evaluateRelease, installerFailure, interpretAnswer, parseVersion, updatesFromEnvironment,
} from '../src/updates.ts';
import type { GitHubRelease, InstallSetup, InstallerProcess, UpdateManagerOptions } from '../src/updates.ts';

const tmp = (t: TestContext) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-upd-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const v = (text: string) => parseVersion(text)!;
const newer = (a: string, b: string) => compareVersions(v(a), v(b)) > 0;

function release(tag: string, extra: Partial<GitHubRelease> = {}): GitHubRelease {
  const dmg = `Server-Monitor-${tag.replace(/^v/, '')}-arm64.dmg`;
  return {
    tag_name: tag,
    html_url: `https://github.com/o/r/releases/tag/${tag}`,
    assets: [
      { name: dmg, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${dmg}` },
      { name: `${dmg}.sha256`, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${dmg}.sha256` },
    ],
    ...extra,
  };
}

test('versions compare by number, not text, and a pre-release is older than its release', () => {
  assert.ok(newer('1.10.0', '1.9.0'));
  assert.ok(newer('v2.0.0', '1.99.99'));
  assert.equal(compareVersions(v('1.2'), v('1.2.0')), 0);
  assert.ok(newer('1.2.0', '1.2.0-pre-release'));
  assert.ok(newer('1.2.0-pre-release.2', '1.2.0-pre-release'));
  assert.ok(newer('1.2.0-pre-release.10', '1.2.0-pre-release.9'));
  for (const bad of ['', 'latest', '1.x', '1..2', '1.2.0-', '1.2.0-a b', '1.2.3.4e5', '-1']) assert.equal(parseVersion(bad), null, bad);
});

test('a release is offered only when it is newer, stable, and linked to GitHub', () => {
  const offer = evaluateRelease('1.2.2', release('v1.3.0'))!;
  assert.equal(offer.version, '1.3.0');
  assert.equal(offer.releaseNotesUrl, 'https://github.com/o/r/releases/tag/v1.3.0');
  assert.equal(offer.dmgUrl, 'https://github.com/o/r/releases/download/v1.3.0/Server-Monitor-1.3.0-arm64.dmg');
  assert.equal(offer.sha256Url, `${offer.dmgUrl}.sha256`);

  assert.equal(evaluateRelease('1.3.0', release('v1.3.0')), null, 'the same version');
  assert.equal(evaluateRelease('1.4.0', release('v1.3.0')), null, 'an older one');
  assert.equal(evaluateRelease('1.2.2', release('v1.3.0-pre-release')), null, 'a pre-release is never offered');
  assert.equal(evaluateRelease('1.2.2', release('v1.3.0', { prerelease: true })), null);
  assert.equal(evaluateRelease('1.2.2', release('v1.3.0', { draft: true })), null);
  assert.throws(() => evaluateRelease('1.2.2', release('nightly')), /isn't a version number/);
  assert.throws(() => evaluateRelease('dev', release('v1.3.0')), /unrecognised version/);
  assert.throws(() => evaluateRelease('1.2.2', release('v1.3.0', { html_url: 'https://evil.example/x' })), /usable link/);
});

test('an image or checksum that is not on GitHub, or that is missing, is not used to install', () => {
  const elsewhere = release('v1.3.0', { assets: [
    { name: 'a.dmg', browser_download_url: 'https://evil.example/a.dmg' },
    { name: 'a.dmg.sha256', browser_download_url: 'https://github.com/o/r/a.dmg.sha256' },
  ] });
  const a = evaluateRelease('1.2.2', elsewhere)!;
  assert.equal(a.dmgUrl, null);
  assert.equal(a.sha256Url, 'https://github.com/o/r/a.dmg.sha256');

  const noChecksum = evaluateRelease('1.2.2', release('v1.3.0', { assets: [{ name: 'a.dmg', browser_download_url: 'https://github.com/o/r/a.dmg' }] }))!;
  assert.equal(noChecksum.sha256Url, null);
  assert.equal(evaluateRelease('1.2.2', release('v1.3.0', { assets: undefined }))!.dmgUrl, null);
});

test('GitHub\'s answers become offers or sentences a person can read', () => {
  assert.equal(interpretAnswer(200, JSON.stringify(release('v1.3.0')), '1.2.2')!.version, '1.3.0');
  assert.equal(interpretAnswer(404, '{}', '1.2.2'), null, 'no releases yet');
  for (const status of [403, 429]) assert.throws(() => interpretAnswer(status, '', '1.2.2'), /limiting requests/);
  assert.throws(() => interpretAnswer(500, '', '1.2.2'), /HTTP 500/);
  for (const body of ['<html>', 'null', '"x"']) assert.throws(() => interpretAnswer(200, body, '1.2.2'), /wasn't what was expected/);
});

test('installerFailure is the last error line of the updater\'s log', () => {
  assert.equal(installerFailure('a\nerror: first\nb\nerror: The checksum is wrong.\n'), 'The checksum is wrong.');
  assert.equal(installerFailure('Updating\nDownloading\n'), null);
});

// ---------- the manager ----------

class FakeInstaller extends EventEmitter implements InstallerProcess {
  unref() {}
}

function answer(status: number, body: unknown): typeof fetch {
  return (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as typeof fetch;
}

function manager(t: TestContext, options: Partial<UpdateManagerOptions> = {}) {
  const dir = tmp(t);
  const app = path.join(dir, 'Apps', 'Server Monitor.app');
  fs.mkdirSync(app, { recursive: true });
  const install: InstallSetup = { app, pid: 4242, backupDir: path.join(dir, 'Previous Version'), logFile: path.join(dir, 'logs', 'update.log') };
  const started: { args: string[]; logFile: string; child: FakeInstaller }[] = [];
  const logged: string[] = [];
  const updates = new UpdateManager({
    currentVersion: '1.2.2',
    repository: 'o/r',
    install,
    fetch: answer(200, release('v1.3.0')),
    minGapMs: 0,
    log: (m) => logged.push(m),
    startInstaller: (args, logFile) => {
      const child = new FakeInstaller();
      started.push({ args, logFile, child });
      return child;
    },
    ...options,
  });
  return { updates, install, started, logged, dir };
}

test('a check finds the newer release and shows what installing it needs', async (t) => {
  const { updates } = manager(t);
  assert.deepEqual(updates.status.available, null);
  assert.equal(updates.status.checkedAt, null);

  const status = await updates.check();
  assert.deepEqual(status.available, { version: '1.3.0', releaseNotesUrl: 'https://github.com/o/r/releases/tag/v1.3.0' });
  assert.equal(status.currentVersion, '1.2.2');
  assert.equal(status.canInstall, true);
  assert.equal(status.installBlocked, null);
  assert.equal(status.error, null);
  assert.equal(status.checking, false);
  assert.equal(status.releasesUrl, 'https://github.com/o/r/releases');
  assert.ok(status.checkedAt! > 0);
  assert.ok(!JSON.stringify(status).includes('.dmg'), 'the download links stay on the server');
});

test('a check asks GitHub for the repository\'s latest release, and says who is asking', async (t) => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const { updates } = manager(t, { fetch: (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string> });
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch });
  await updates.check();
  assert.equal(seen[0].url, 'https://api.github.com/repos/o/r/releases/latest');
  assert.equal(seen[0].headers['User-Agent'], 'ServerMonitor/1.2.2');
});

test('up to date, no releases yet, and failures are all told apart; a failure keeps what was known', async (t) => {
  let respond: typeof fetch = answer(200, release('v1.2.2'));
  const { updates } = manager(t, { fetch: ((...args: Parameters<typeof fetch>) => respond(...args)) as typeof fetch });
  let status = await updates.check();
  assert.equal(status.available, null);
  assert.ok(status.checkedAt);

  respond = answer(404, {});
  status = await updates.check();
  assert.equal(status.available, null);
  assert.equal(status.error, null);

  respond = answer(200, release('v1.3.0'));
  assert.equal((await updates.check()).available!.version, '1.3.0');

  respond = answer(429, '');
  status = await updates.check();
  assert.match(status.error!, /limiting requests/);
  assert.equal(status.available!.version, '1.3.0', 'the offer is kept');

  respond = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  assert.match((await updates.check()).error!, /Couldn't reach GitHub: fetch failed/);

  respond = answer(200, release('v1.3.0'));
  status = await updates.check();
  assert.equal(status.error, null, 'a check that works clears the error');
});

test('checks made at the same time share one request, and ones made moments apart do not hit GitHub again', async (t) => {
  let calls = 0;
  let release_: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release_ = resolve; });
  const fetcher = (async () => { calls++; await gate; return new Response(JSON.stringify(release('v1.3.0')), { status: 200 }); }) as unknown as typeof fetch;
  const { updates } = manager(t, { fetch: fetcher, minGapMs: 60_000 });

  const first = updates.check();
  const second = updates.check();
  assert.equal(updates.status.checking, true);
  release_();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.available!.version, '1.3.0');
  assert.deepEqual(a, b);

  await updates.check();
  assert.equal(calls, 1, 'asked again straight away: answered from what was just found');
});

test('installing starts the updater with the release\'s image and checksum, for the app that is running', async (t) => {
  const { updates, started, install, logged } = manager(t);
  await updates.check();
  assert.deepEqual(updates.install('1.3.0'), { ok: true });

  assert.equal(started.length, 1);
  const args = started[0].args;
  assert.match(args[0], /bin\/update-app\.ts$/);
  assert.deepEqual(args.slice(1), [
    '--app', install.app, '--pid', '4242', '--version', '1.3.0',
    '--dmg-url', 'https://github.com/o/r/releases/download/v1.3.0/Server-Monitor-1.3.0-arm64.dmg',
    '--sha256-url', 'https://github.com/o/r/releases/download/v1.3.0/Server-Monitor-1.3.0-arm64.dmg.sha256',
    '--backup-dir', install.backupDir,
  ]);
  assert.equal(started[0].logFile, install.logFile);

  const status = updates.status;
  assert.equal(status.installing!.version, '1.3.0');
  assert.equal(status.canInstall, false, 'one install at a time');
  assert.equal(status.installBlocked, null, 'and that is not "blocked"');
  assert.deepEqual(updates.install('1.3.0'), { ok: false, code: 409, error: 'Version 1.3.0 is already being installed.' });
  assert.equal(started.length, 1);
  assert.deepEqual(logged, []);
});

test('only the version that was shown can be installed', async (t) => {
  const { updates, started } = manager(t);
  assert.deepEqual(updates.install('1.3.0'), { ok: false, code: 409, error: 'There is no update to install. Check for updates first.' });
  await updates.check();
  for (const wrong of ['1.9.9', undefined, 1.3, null, '1.3.0 ']) {
    const result = updates.install(wrong);
    assert.equal(result.ok, false);
    assert.equal((result as { code: number }).code, 409);
  }
  assert.match((updates.install('1.9.9') as { error: string }).error, /1\.3\.0 is the newest now/);
  assert.equal(started.length, 0);
});

test('an update that can\'t be installed from here says why', async (t) => {
  const reasons = async (options: Partial<UpdateManagerOptions>, release_ = release('v1.3.0')) => {
    const { updates, started } = manager(t, { fetch: answer(200, release_), ...options });
    const status = await updates.check();
    assert.equal(status.canInstall, false);
    assert.ok(status.available, 'it is still on offer, for the release notes');
    const result = updates.install('1.3.0');
    assert.equal(result.ok, false);
    assert.equal((result as { code: number }).code, 409);
    assert.equal((result as { error: string }).error, status.installBlocked);
    assert.equal(started.length, 0);
    return status.installBlocked!;
  };
  assert.match(await reasons({ allowInstall: false }), /server\.allowUpdate/);
  assert.match(await reasons({ install: null }), /isn't running inside the Server Monitor app/);
  assert.match(await reasons({}, release('v1.3.0', { assets: [] })), /no checksummed disk image/);
  const noChecksum = release('v1.3.0');
  (noChecksum.assets as unknown[]).pop();
  assert.match(await reasons({}, noChecksum), /no checksummed disk image/);
});

test('a failed install is reported, from the updater\'s own words, and clears when someone asks again', async (t) => {
  const { updates, started, install, logged } = manager(t);
  await updates.check();
  updates.install('1.3.0');
  fs.mkdirSync(path.dirname(install.logFile), { recursive: true });
  fs.writeFileSync(install.logFile, 'Downloading\nerror: The download doesn\'t match its checksum, so it was not installed.\n');
  started[0].child.emit('exit', 1, null);

  let status = updates.status;
  assert.equal(status.installing, null);
  assert.equal(status.error, 'The download doesn\'t match its checksum, so it was not installed.');
  assert.equal(status.canInstall, true, 'it can be tried again');
  assert.match(logged[0], /1\.3\.0 failed/);

  await updates.check({ manual: false });
  assert.ok(updates.status.error, 'a check nobody asked for does not hide it');
  status = await updates.check();
  assert.equal(status.error, null, 'a check someone asked for does');

  updates.install('1.3.0');
  fs.writeFileSync(install.logFile, 'Downloading\n'); // the updater starts each update with a fresh log
  started[1].child.emit('exit', null, 'SIGKILL');
  assert.match(updates.status.error!, /stopped unexpectedly\. Its log is at /);
  started[1].child.emit('exit', 1, null); // a second report changes nothing
  assert.equal(updates.status.installing, null);
});

test('an updater that can\'t be started is reported at once or when it fails to run', async (t) => {
  const broken = manager(t, { startInstaller: () => { throw new Error('ENOSPC'); } });
  await broken.updates.check();
  assert.deepEqual(broken.updates.install('1.3.0'), { ok: false, code: 500, error: 'Couldn\'t start the updater: ENOSPC' });
  assert.equal(broken.updates.status.installing, null);

  const { updates, started } = manager(t);
  await updates.check();
  updates.install('1.3.0');
  started[0].child.emit('error', new Error('spawn ENOENT'));
  assert.equal(updates.status.installing, null);
  assert.equal(updates.status.error, 'Couldn\'t run the updater: spawn ENOENT');
});

test('nothing asks GitHub while an update is being installed', async (t) => {
  let calls = 0;
  const { updates } = manager(t, { fetch: (async () => { calls++; return new Response(JSON.stringify(release('v1.3.0')), { status: 200 }); }) as unknown as typeof fetch });
  await updates.check();
  updates.install('1.3.0');
  await updates.check();
  assert.equal(calls, 1);
});

test('cannotReplaceReason: only a real .app in a folder this user can write to can replace itself', (t) => {
  const dir = tmp(t);
  const app = path.join(dir, 'Server Monitor.app');
  fs.mkdirSync(app);
  assert.equal(cannotReplaceReason(app), null);
  assert.match(cannotReplaceReason(path.join(dir, 'server-monitor'))!, /disk image or a temporary location/);
  fs.mkdirSync(path.join(dir, 'AppTranslocation', 'x', 'd'), { recursive: true });
  const translocated = path.join(dir, 'AppTranslocation', 'x', 'd', 'Server Monitor.app');
  fs.mkdirSync(translocated);
  assert.match(cannotReplaceReason(translocated)!, /disk image or a temporary location/);

  if (process.getuid?.() !== 0) {
    const locked = path.join(dir, 'locked');
    fs.mkdirSync(locked);
    const inside = path.join(locked, 'Server Monitor.app');
    fs.mkdirSync(inside);
    fs.chmodSync(locked, 0o555);
    try {
      assert.match(cannotReplaceReason(inside)!, /can't write to/);
    } finally {
      fs.chmodSync(locked, 0o755); // before the folder is removed
    }
  }
});

test('the menu bar app\'s environment decides whether updates are offered, and whether they can be installed', async (t) => {
  assert.equal(updatesFromEnvironment({}, '1.2.2', true), null, 'no repository: the feature is off');
  assert.equal(updatesFromEnvironment({ MONITOR_UPDATE_REPOSITORY: 'not a repository' }, '1.2.2', true), null);
  assert.equal(updatesFromEnvironment({ MONITOR_UPDATE_REPOSITORY: 'o/r/extra' }, '1.2.2', true), null);

  const dir = tmp(t);
  const app = path.join(dir, 'Server Monitor.app');
  fs.mkdirSync(app);
  const env = { MONITOR_UPDATE_REPOSITORY: 'o/r', MONITOR_APP_BUNDLE: app, MONITOR_APP_PID: '123',
    MONITOR_UPDATE_BACKUP_DIR: path.join(dir, 'prev'), MONITOR_UPDATE_LOG: path.join(dir, 'update.log') };
  const canInstall = async (variables: NodeJS.ProcessEnv) => {
    const updates = updatesFromEnvironment(variables, '1.2.2', true, { fetch: answer(200, release('v1.3.0')) })!;
    assert.equal(updates.repository, 'o/r');
    assert.equal(updates.currentVersion, '1.2.2');
    return (await updates.check()).canInstall;
  };
  assert.equal(await canInstall(env), true);
  // a description of the app that is incomplete or nonsense means updates are looked for but not installed
  assert.equal(await canInstall({ MONITOR_UPDATE_REPOSITORY: 'o/r' }), false, 'run outside the app');
  assert.equal(await canInstall({ ...env, MONITOR_APP_PID: '1' }), false);
  assert.equal(await canInstall({ ...env, MONITOR_APP_PID: 'abc' }), false);
  assert.equal(await canInstall({ ...env, MONITOR_UPDATE_LOG: '' }), false);
  const off = updatesFromEnvironment(env, '1.2.2', false, { fetch: answer(200, release('v1.3.0')) })!;
  assert.equal((await off.check()).canInstall, false, 'server.allowUpdate is off');
});
