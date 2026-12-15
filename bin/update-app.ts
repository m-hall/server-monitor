#!/usr/bin/env node
// Installs a new version of the macOS app over the running one. The menu bar app starts this (with the Node it
// bundles) when you choose "Install and Restart", then carries on running until this script is ready to swap it out:
//
//   1. download the release's disk image and check it against the checksum published beside it
//   2. open it, and check the app inside is the right one: same bundle id, the version we were told, a valid
//      signature, and the same Developer ID team as the app being replaced
//   3. copy it next to the installed app, so the swap is a rename on one volume
//   4. stop the running app (and anything left over from it)
//   5. move the old app into the backup folder and put the new one in its place, undoing that if it fails
//   6. start the new app
//
// The old app stays in the backup folder: the new app moves it to the Trash itself, once it has started and is
// working. Everything that can fail without harm (1 to 3) happens while the app is still running, so a bad download
// or a folder we can't write to leaves it exactly as it was. The app reads the last "error: ..." line of this script's
// output (its update.log) to tell you what went wrong.
//
// Usage: node update-app.ts --app <installed .app> --pid <its process id> --version <x.y.z>
//                           --dmg-url <https://github.com/...dmg> --sha256-url <https://github.com/...dmg.sha256>
//                           --backup-dir <where the old app is kept>
//
// Only Node's own modules are imported, on purpose: the old app's folder is renamed and deleted while this runs.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export interface UpdateOptions {
  /** The installed app, e.g. /Applications/Server Monitor.app */
  app: string;
  /** Process id of the running app, which is stopped just before it's replaced. */
  pid: number;
  /** The version the disk image should contain. */
  version: string;
  dmgUrl: string;
  sha256Url: string;
  /** Where the old app is kept (created if needed). Each backup is named for the version it holds. */
  backupDir: string;
}

/** What tests replace; the real ones are the defaults in `defaultDeps`. */
export interface UpdateDeps {
  isTrustedUrl: (url: string) => boolean;
  /** Starts the app at this path. */
  relaunch: (app: string) => Promise<void>;
  /** How long a politely asked app gets to quit before it's killed. */
  quitTimeoutMs: number;
  log: (message: string) => void;
}

export class UpdateError extends Error {
  /** True once the app has been stopped, which is when a failure needs the app started again. */
  appWasStopped = false;
}

const EXECUTABLE = 'ServerMonitor';
const DISK_IMAGE_APP = 'Server Monitor.app';
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

/** Only https links to github.com (and its subdomains) are fetched, whatever we're given. */
export function isTrustedUrl(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === 'https:' && (host === 'github.com' || host.endsWith('.github.com'));
}

/** The hash from a `shasum -a 256` line ("<hex>  <file name>"), checking the line is about this file. */
export function parseChecksum(text: string, fileName: string): string {
  for (const line of text.split('\n')) {
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+?))?\s*$/.exec(line.trim());
    if (!match) continue;
    if (match[2] && path.basename(match[2]) !== fileName) {
      throw new UpdateError(`The checksum file is for ${match[2]}, not ${fileName}.`);
    }
    return match[1].toLowerCase();
  }
  throw new UpdateError('The checksum file didn\'t contain a SHA-256 hash.');
}

function run(command: string, args: string[], what: string): string {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || '').trim().split('\n').slice(-3).join(' ');
    throw new UpdateError(`${what} failed${detail ? `: ${detail}` : '.'}`);
  }
  return result.stdout;
}

function plistValue(app: string, key: string): string {
  return run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')], `Reading ${key} from the app`).trim();
}

/** The Developer ID team an app is signed by; null for an ad-hoc signature. */
export function teamIdentifier(app: string): string | null {
  const result = spawnSync('/usr/bin/codesign', ['-dvv', app], { encoding: 'utf8' });
  const match = /^TeamIdentifier=(.+)$/m.exec(result.stderr || '');
  return match && match[1] !== 'not set' ? match[1].trim() : null;
}

async function download(url: string, destination: string, deps: UpdateDeps): Promise<string> {
  if (!deps.isTrustedUrl(url)) throw new UpdateError('The download link isn\'t a GitHub link, so it was not used.');
  const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!response.ok || !response.body) throw new UpdateError(`The download failed (HTTP ${response.status}).`);
  if (new URL(url).protocol === 'https:' && new URL(response.url).protocol !== 'https:') throw new UpdateError('The download was redirected somewhere that isn\'t secure.');
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_DOWNLOAD_BYTES) throw new UpdateError('The download is far bigger than expected, so it was not used.');

  const hash = createHash('sha256');
  let received = 0;
  await pipeline(
    Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        received += chunk.length;
        if (received > MAX_DOWNLOAD_BYTES) throw new UpdateError('The download is far bigger than expected, so it was not used.');
        hash.update(chunk);
        yield chunk;
      }
    },
    fs.createWriteStream(destination),
  );
  return hash.digest('hex');
}

async function fetchText(url: string, deps: UpdateDeps): Promise<string> {
  if (!deps.isTrustedUrl(url)) throw new UpdateError('The checksum link isn\'t a GitHub link, so it was not used.');
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new UpdateError(`Couldn't get the checksum (HTTP ${response.status}).`);
  return response.text();
}

/** Looks the new app over before anything is touched. `where` is only used in messages. */
export function verifyApp(candidate: string, installed: string, version: string, where = 'The downloaded app'): void {
  const identifier = plistValue(candidate, 'CFBundleIdentifier');
  const expectedIdentifier = plistValue(installed, 'CFBundleIdentifier');
  if (identifier !== expectedIdentifier) throw new UpdateError(`${where} is "${identifier}", not "${expectedIdentifier}".`);
  const found = plistValue(candidate, 'CFBundleShortVersionString');
  if (found !== version) throw new UpdateError(`${where} is version ${found}, not the ${version} that was expected.`);
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', candidate], `${where}'s signature check`);
  const team = teamIdentifier(installed);
  if (team && teamIdentifier(candidate) !== team) throw new UpdateError(`${where} isn't signed by the same developer as the installed app.`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  // a process that has quit but not been collected yet still answers signal 0
  return !spawnSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).stdout.trim().startsWith('Z');
}

/** The command line of a process, or '' if there's no such process. */
function commandOf(pid: number): string {
  return spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout.trim();
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid)) {
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
  return true;
}

/** Other processes running from inside the app's folder (the server, if the app died without stopping it). */
function leftovers(app: string): number[] {
  const listing = spawnSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout;
  const found: number[] = [];
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match && Number(match[1]) !== process.pid && match[2].startsWith(app + '/Contents/')) found.push(Number(match[1]));
  }
  return found;
}

/**
 * Quits the app: asks nicely (SIGTERM is how it shuts its server down cleanly), kills it if it takes too long, then
 * does the same to anything still running from its folder. Returns false, having signalled nothing, if the process
 * with this id is no longer the app (it was quit meanwhile, and the id may belong to something else by now).
 */
export async function stopApp(app: string, pid: number, quitTimeoutMs: number): Promise<boolean> {
  if (!commandOf(pid).startsWith(path.join(app, 'Contents', 'MacOS', EXECUTABLE))) return false;
  process.kill(pid, 'SIGTERM');
  if (!(await waitForExit(pid, quitTimeoutMs))) {
    process.kill(pid, 'SIGKILL');
    await waitForExit(pid, 5000);
  }
  const remaining = leftovers(app);
  for (const other of remaining) { try { process.kill(other, 'SIGTERM'); } catch { /* already gone */ } }
  for (const other of remaining) {
    if (!(await waitForExit(other, 5000))) { try { process.kill(other, 'SIGKILL'); } catch { /* already gone */ } }
  }
  return true;
}

/** Moves a folder; across volumes (where a rename isn't possible) it's copied, then removed. */
function moveFolder(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    run('/usr/bin/ditto', [from, to], `Moving ${path.basename(from)}`);
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** A name in `dir` for the backup of an app at this version, that nothing is using yet. */
export function backupPath(dir: string, appName: string, version: string): string {
  const base = path.basename(appName, '.app');
  let candidate = path.join(dir, `${base} ${version}.app`);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${base} ${version} (${n}).app`);
  return candidate;
}

/**
 * Puts `staged` where `installed` is, moving the old app to `backup`. If the new one can't be put in place the old
 * one is put back, so there's always an app at `installed` unless even that fails.
 */
export function swapIn(installed: string, staged: string, backup: string): void {
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  moveFolder(installed, backup);
  try {
    fs.renameSync(staged, installed);
  } catch (error) {
    moveFolder(backup, installed);
    throw error;
  }
}

/**
 * Takes the lock that keeps two updates from running at once (one started from the menu, one from the dashboard or the
 * iOS app, say), which would trample each other's half-copied app. The lock is a file holding the updater's process id;
 * one left by an updater that has since died is taken over. Returns a function that gives the lock up.
 */
export function acquireLock(lockFile: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(lockFile, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new UpdateError(`Couldn't take the update lock: ${(error as Error).message}`);
    }
    const holder = Number(fs.readFileSync(lockFile, 'utf8').trim());
    if (Number.isInteger(holder) && holder > 1 && holder !== process.pid && isRunning(holder)) {
      throw new UpdateError('Another update of Server Monitor is already under way.');
    }
    fs.rmSync(lockFile, { force: true }); // a dead updater's
  }
  throw new UpdateError('Couldn\'t take the update lock.');
}

function showDialog(title: string, message: string): void {
  spawnSync('/usr/bin/osascript', [
    '-e', 'on run argv', '-e', 'display alert (item 1 of argv) message (item 2 of argv) giving up after 300', '-e', 'end run',
    title, message,
  ]);
}

const defaultDeps: UpdateDeps = {
  isTrustedUrl,
  relaunch: async (app) => {
    run('/usr/bin/open', [app], 'Starting the app');
  },
  quitTimeoutMs: 30_000,
  log: (message) => console.log(`${new Date().toISOString()} ${message}`),
};

/** The whole update. Resolves when the new app has been started; rejects with an UpdateError otherwise. */
export async function runUpdate(options: UpdateOptions, overrides: Partial<UpdateDeps> = {}): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const { app, pid, version } = options;
  const parent = path.dirname(app);
  const staged = path.join(parent, `.${path.basename(app)}.update`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'server-monitor-update-'));
  const mountPoint = path.join(work, 'disk');
  let mounted = false;
  let stopped = false;
  let unlock: (() => void) | null = null;

  const cleanUp = () => {
    if (mounted) spawnSync('/usr/bin/hdiutil', ['detach', mountPoint, '-force', '-quiet']);
    mounted = false;
    fs.rmSync(work, { recursive: true, force: true });
    if (unlock) { // the staged copy is only ours to remove while we hold the lock
      fs.rmSync(staged, { recursive: true, force: true });
      unlock();
    }
  };

  try {
    deps.log(`Updating ${app} to ${version}`);
    if (!fs.existsSync(path.join(app, 'Contents', 'Info.plist'))) throw new UpdateError(`${app} isn't an app.`);
    unlock = acquireLock(`${staged}.lock`);
    fs.rmSync(staged, { recursive: true, force: true });

    const fileName = path.basename(new URL(options.dmgUrl).pathname);
    const image = path.join(work, fileName);
    deps.log(`Downloading ${options.dmgUrl}`);
    const actual = await download(options.dmgUrl, image, deps);
    const expected = parseChecksum(await fetchText(options.sha256Url, deps), fileName);
    if (actual !== expected) throw new UpdateError('The download doesn\'t match its checksum, so it was not installed.');
    deps.log('Download verified');

    fs.mkdirSync(mountPoint);
    run('/usr/bin/hdiutil', ['attach', image, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mountPoint], 'Opening the disk image');
    mounted = true;
    const source = path.join(mountPoint, DISK_IMAGE_APP);
    if (!fs.existsSync(source)) throw new UpdateError(`${DISK_IMAGE_APP} isn't in the disk image.`);
    verifyApp(source, app, version);

    // ditto keeps the signature and extended attributes intact. Copying into the app's own folder first proves we can
    // write there, and means the swap below is a rename on one volume.
    run('/usr/bin/ditto', [source, staged], `Copying the new app into ${parent}`);
    verifyApp(staged, app, version, 'The copied app');
    spawnSync('/usr/bin/hdiutil', ['detach', mountPoint, '-quiet']);
    mounted = false;
    fs.mkdirSync(options.backupDir, { recursive: true, mode: 0o700 }); // fails here, not after the app has been stopped
    const backup = backupPath(options.backupDir, path.basename(app), plistValue(app, 'CFBundleShortVersionString'));
    deps.log('New version ready');

    // From here on the old app is gone, so a failure has to start something again.
    try {
      if (!(await stopApp(app, pid, deps.quitTimeoutMs))) {
        throw new UpdateError('Server Monitor was quit before the update was installed, so nothing was changed.');
      }
      stopped = true;
      deps.log('Stopped the running app');
      swapIn(app, staged, backup);
    } catch (error) {
      if (stopped) {
        const failure = error instanceof UpdateError ? error : new UpdateError(`Replacing the app failed: ${(error as Error).message}`);
        failure.appWasStopped = true;
        throw failure;
      }
      throw error;
    }
    deps.log(`Installed ${version}; the old app is in ${options.backupDir}`);
    await deps.relaunch(app);
    deps.log('Started the new app');
  } finally {
    cleanUp();
  }
}

function parseArguments(argv: string[]): UpdateOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new UpdateError(`Unexpected argument "${argv[i]}".`);
    values.set(argv[i].slice(2), argv[i + 1]);
  }
  const need = (name: string) => {
    const value = values.get(name);
    if (!value) throw new UpdateError(`Missing --${name}.`);
    return value;
  };
  const pid = Number(need('pid'));
  if (!Number.isInteger(pid) || pid <= 1) throw new UpdateError('--pid must be a process id.');
  return { app: need('app'), pid, version: need('version'), dmgUrl: need('dmg-url'), sha256Url: need('sha256-url'), backupDir: need('backup-dir') };
}

async function main(): Promise<void> {
  process.on('SIGHUP', () => {}); // the terminal the app was started from may go away while we work
  let options: UpdateOptions | undefined;
  try {
    options = parseArguments(process.argv.slice(2));
    await runUpdate(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`error: ${message}`);
    process.exitCode = 1;
    if (error instanceof UpdateError && error.appWasStopped && options) {
      // The app is no longer running: say so, and bring back whichever version is in place.
      showDialog('Server Monitor couldn\'t be updated', `${message}\n\nIt is being started again.`);
      spawnSync('/usr/bin/open', [options.app]);
    }
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) await main();
