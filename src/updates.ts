// Looking for a newer version of Server Monitor on GitHub, and installing it by running bin/update-app.ts, the same
// script the menu bar app's own "Install and Restart" uses. This is what lets the dashboard and the iOS app do both
// for the Mac that runs the server. Only the menu bar app can be replaced this way: it tells the server where it is
// (see updatesFromEnvironment), and without that the server can still look for updates but not install them.
//
// The version rules and the reading of GitHub's answer match macos/Sources/Updates.swift; keep the two in step.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { UpdateStatus } from './api.ts';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'bin', 'update-app.ts');
const AUTOMATIC_CHECK_MS = 24 * 60 * 60_000;
const FIRST_CHECK_DELAY_MS = 15_000; // let the server finish starting before it phones anyone
const MIN_GAP_MS = 10_000; // a person pressing "check" over and over (GitHub allows 60 anonymous calls an hour)
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// ---------- versions ----------

/** A version like 1.2.3 (a leading "v" is fine). A suffix after a hyphen, as in 1.2.0-pre-release, makes it a pre-release. */
export interface Version {
  parts: number[];
  preRelease: string | null;
}

export function parseVersion(text: string): Version | null {
  let rest = String(text).trim().replace(/^[vV]/, '');
  let preRelease: string | null = null;
  const hyphen = rest.indexOf('-');
  if (hyphen >= 0) {
    preRelease = rest.slice(hyphen + 1);
    if (!/^[A-Za-z0-9.-]+$/.test(preRelease)) return null;
    rest = rest.slice(0, hyphen);
  }
  const pieces = rest.split('.');
  if (!pieces.every((piece) => /^[0-9]{1,9}$/.test(piece))) return null;
  return { parts: pieces.map(Number), preRelease };
}

/** Negative when `a` is older than `b`. 1.10.0 is newer than 1.9.0, 1.2 equals 1.2.0, and a pre-release is older than its release. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const difference = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (difference !== 0) return difference;
  }
  if (a.preRelease === b.preRelease) return 0;
  if (a.preRelease === null) return 1;
  if (b.preRelease === null) return -1;
  return a.preRelease.localeCompare(b.preRelease, 'en', { numeric: true }); // pre-release.2 is newer than pre-release
}

// ---------- GitHub's answer ----------

/** The parts of GitHub's "latest release" response that are used. */
export interface GitHubRelease {
  tag_name?: unknown;
  html_url?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

/** A newer release, with what installing it needs. */
export interface Offer {
  version: string;
  releaseNotesUrl: string;
  /** The release's disk image and the SHA-256 published beside it; both are needed to install, neither is shown to clients. */
  dmgUrl: string | null;
  sha256Url: string | null;
}

/** Only https links to github.com, whatever the response says. */
export function trustedUrl(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  try {
    const url = new URL(text);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'github.com' || host.endsWith('.github.com')) ? url.href : null;
  } catch {
    return null;
  }
}

export class CheckError extends Error {}

/** The release if it is newer than `current`, null if not. Throws a CheckError, worded for people, when the answer is unusable. */
export function evaluateRelease(current: string, release: GitHubRelease): Offer | null {
  if (release.draft === true || release.prerelease === true) return null; // "latest" leaves these out; this is for if one comes anyway
  const tag = String(release.tag_name ?? '');
  const latest = parseVersion(tag);
  if (!latest) throw new CheckError(`The newest release is tagged “${tag}”, which isn't a version number.`);
  const installed = parseVersion(current);
  if (!installed) throw new CheckError(`This copy of Server Monitor has an unrecognised version (“${current}”).`);
  if (latest.preRelease !== null || compareVersions(installed, latest) >= 0) return null; // a pre-release is never offered
  const notes = trustedUrl(release.html_url);
  if (!notes) throw new CheckError('The release didn\'t have a usable link.');
  const assets = (Array.isArray(release.assets) ? release.assets : []) as { name?: unknown; browser_download_url?: unknown }[];
  const image = assets.find((a) => typeof a.name === 'string' && a.name.endsWith('.dmg'));
  // the release workflow attaches "<image name>.sha256" next to the image
  const checksum = image && assets.find((a) => a.name === `${image.name}.sha256`);
  return {
    version: tag.replace(/^[vV]/, ''),
    releaseNotesUrl: notes,
    dmgUrl: image ? trustedUrl(image.browser_download_url) : null,
    sha256Url: checksum ? trustedUrl(checksum.browser_download_url) : null,
  };
}

/** Turns an HTTP answer from GitHub into the offer (or null for "nothing newer"). Pure, so it can be tested without a network. */
export function interpretAnswer(status: number, body: string, current: string): Offer | null {
  if (status === 404) return null; // GitHub answers 404 until the first non-draft release
  if (status === 403 || status === 429) throw new CheckError('GitHub is limiting requests from this network right now. Try again later.');
  if (status !== 200) throw new CheckError(`GitHub answered with an error (HTTP ${status}).`);
  let release: unknown;
  try {
    release = JSON.parse(body);
  } catch {
    release = null;
  }
  if (!release || typeof release !== 'object') throw new CheckError('GitHub\'s answer wasn\'t what was expected.');
  return evaluateRelease(current, release as GitHubRelease);
}

// ---------- installing ----------

/** Where the menu bar app is, and where to keep things while it is replaced. All of it comes from the app. */
export interface InstallSetup {
  /** The installed app, e.g. /Applications/Server Monitor.app */
  app: string;
  /** Its process id: the updater quits it just before replacing it. */
  pid: number;
  /** Where the old app is kept until the new one has started properly. */
  backupDir: string;
  /** What the updater says while it works; the last "error: ..." line is the reason for a failure. */
  logFile: string;
}

/** The part of a child process that is used, so tests can stand in for one. */
export interface InstallerProcess {
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  unref?(): void;
}

export type StartInstaller = (args: string[], logFile: string) => InstallerProcess;

/** Why this copy of the app can't replace itself where it is, or null if it can: a real .app, not run from a disk image or macOS's quarantine copy, in a folder this user can write to. */
export function cannotReplaceReason(app: string): string | null {
  const real = (() => { try { return fs.realpathSync(app); } catch { return app; } })();
  if (!app.endsWith('.app') || real.includes('/AppTranslocation/')) {
    return 'This copy of Server Monitor is running from a disk image or a temporary location, so it can\'t replace itself. Move it to Applications and open it from there.';
  }
  try {
    fs.accessSync(path.dirname(app), fs.constants.W_OK);
  } catch {
    return `This Mac's user can't write to ${path.dirname(app)}, so Server Monitor can't replace itself there.`;
  }
  return null;
}

/** The arguments for bin/update-app.ts. */
export function installerArguments(setup: InstallSetup, offer: Offer & { dmgUrl: string; sha256Url: string }): string[] {
  return [SCRIPT, '--app', setup.app, '--pid', String(setup.pid), '--version', offer.version,
    '--dmg-url', offer.dmgUrl, '--sha256-url', offer.sha256Url, '--backup-dir', setup.backupDir];
}

/** The reason the updater gave for failing: the last "error: ..." line of its log. */
export function installerFailure(log: string): string | null {
  const line = log.split(/\r?\n/).reverse().find((l) => l.startsWith('error: '));
  return line ? line.slice('error: '.length) : null;
}

/** Runs the updater as the process that outlives this one: it quits the app (and so this server) partway through. */
const startInstallerProcess: StartInstaller = (args, logFile) => {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = fs.openSync(logFile, 'w', 0o600); // a fresh log for each update
  try {
    return spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log] });
  } finally {
    fs.closeSync(log); // the updater has its own copy
  }
};

// ---------- the manager ----------

export type InstallResult = { ok: true } | { ok: false; code: number; error: string };

export interface UpdateManagerOptions {
  currentVersion: string;
  /** "owner/name" on GitHub. */
  repository: string;
  /** Null when this server can look for updates but not install them (it isn't running inside the menu bar app). */
  install?: InstallSetup | null;
  /** The `server.allowUpdate` setting. */
  allowInstall?: boolean;
  // the rest are for tests
  fetch?: typeof fetch;
  startInstaller?: StartInstaller;
  now?: () => number;
  minGapMs?: number;
  log?: (message: string) => void;
}

export class UpdateManager {
  readonly currentVersion: string;
  readonly repository: string;
  private readonly install_: InstallSetup | null;
  private readonly allowInstall: boolean;
  private readonly fetch: typeof fetch;
  private readonly startInstaller: StartInstaller;
  private readonly now: () => number;
  private readonly minGapMs: number;
  private readonly log: (message: string) => void;

  private offer: Offer | null = null;
  private checkedAt: number | null = null;
  private lastAttemptAt: number | null = null;
  private pending: Promise<void> | null = null;
  private checkError: string | null = null;
  private installError: string | null = null;
  private installing: { version: string; startedAt: number } | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(options: UpdateManagerOptions) {
    this.currentVersion = options.currentVersion;
    this.repository = options.repository;
    this.install_ = options.install ?? null;
    this.allowInstall = options.allowInstall !== false;
    this.fetch = options.fetch ?? fetch;
    this.startInstaller = options.startInstaller ?? startInstallerProcess;
    this.now = options.now ?? Date.now;
    this.minGapMs = options.minGapMs ?? MIN_GAP_MS;
    this.log = options.log ?? ((message) => console.log(`${new Date().toISOString()} ${message}`));
  }

  /** Why the available update can't be installed from here; null if it can. */
  private blockedReason(): string | null {
    const offer = this.offer;
    if (!offer) return null;
    if (!this.allowInstall) return 'Installing updates from here is turned off on this Mac (server.allowUpdate).';
    if (!this.install_) return 'This server isn\'t running inside the Server Monitor app, so it can\'t replace itself. Update it by hand.';
    if (!offer.dmgUrl || !offer.sha256Url) return 'This release has no checksummed disk image to install from automatically. Download it from GitHub.';
    return cannotReplaceReason(this.install_.app);
  }

  get status(): UpdateStatus {
    const blocked = this.installing ? null : this.blockedReason();
    return {
      currentVersion: this.currentVersion,
      checking: this.pending !== null,
      checkedAt: this.checkedAt,
      available: this.offer ? { version: this.offer.version, releaseNotesUrl: this.offer.releaseNotesUrl } : null,
      installing: this.installing,
      canInstall: this.offer !== null && !this.installing && blocked === null,
      installBlocked: blocked,
      error: this.installError ?? this.checkError,
      releasesUrl: `https://github.com/${this.repository}/releases`,
    };
  }

  /**
   * Asks GitHub for the latest release. A check already under way is shared, and one made moments ago answers again
   * without asking. `manual` is a person asking: it also dismisses the last install's failure, which they have now seen.
   */
  async check({ manual = true }: { manual?: boolean } = {}): Promise<UpdateStatus> {
    if (manual) this.installError = null;
    if (this.installing) return this.status; // the updater is fetching the release itself
    if (this.pending) {
      await this.pending;
      return this.status;
    }
    if (this.lastAttemptAt !== null && this.now() - this.lastAttemptAt < this.minGapMs) return this.status;
    this.pending = this.fetchLatest().finally(() => { this.pending = null; });
    await this.pending;
    return this.status;
  }

  private async fetchLatest(): Promise<void> {
    this.lastAttemptAt = this.now();
    try {
      const response = await this.fetch(`https://api.github.com/repos/${this.repository}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `ServerMonitor/${this.currentVersion}` }, // GitHub rejects requests without one
        signal: AbortSignal.timeout(15_000),
      });
      this.offer = interpretAnswer(response.status, await response.text(), this.currentVersion);
      this.checkedAt = this.now();
      this.checkError = null;
    } catch (error) {
      // a failure keeps what was known
      this.checkError = error instanceof CheckError ? error.message : `Couldn't reach GitHub: ${(error as Error).message}`;
    }
  }

  /** Starts installing `version`, which has to be the one on offer. The server is replaced a moment later, when the updater gets that far. */
  install(version: unknown): InstallResult {
    const fail = (code: number, error: string): InstallResult => ({ ok: false, code, error });
    if (this.installing) return fail(409, `Version ${this.installing.version} is already being installed.`);
    const offer = this.offer;
    if (!offer) return fail(409, 'There is no update to install. Check for updates first.');
    if (version !== offer.version) return fail(409, `Version ${offer.version} is the newest now, not ${String(version).slice(0, 40)}. Check for updates again.`);
    const blocked = this.blockedReason();
    if (blocked) return fail(409, blocked);
    const setup = this.install_!;
    const args = installerArguments(setup, offer as Offer & { dmgUrl: string; sha256Url: string });

    let child: InstallerProcess;
    try {
      child = this.startInstaller(args, setup.logFile);
    } catch (error) {
      return fail(500, `Couldn't start the updater: ${(error as Error).message}`);
    }
    this.installError = null;
    this.installing = { version: offer.version, startedAt: this.now() };
    child.unref?.();

    // If the updater succeeds this server is quit before it gets here. It only gets here when the updater gave up
    // while the app was still running, unchanged, or when it couldn't start at all.
    const finished = (reason: string | null) => {
      if (!this.installing) return;
      this.installing = null;
      const log = (() => { try { return fs.readFileSync(setup.logFile, 'utf8'); } catch { return ''; } })();
      this.installError = installerFailure(log) ?? reason ?? `The updater stopped unexpectedly. Its log is at ${setup.logFile}.`;
      this.log(`update to ${offer.version} failed: ${this.installError}`);
    };
    child.once('exit', (code, signal) => finished(code === 0 && !signal ? 'The updater finished, but this server is still the old version.' : null));
    child.once('error', (error) => finished(`Couldn't run the updater: ${error.message}`));
    return { ok: true };
  }

  /** Looks once shortly after the server starts, then daily, for as long as the server runs. A failure is just kept in the status. */
  startAutomaticChecks(): void {
    const run = () => { void this.check({ manual: false }); };
    const first = setTimeout(run, FIRST_CHECK_DELAY_MS);
    const daily = setInterval(run, AUTOMATIC_CHECK_MS);
    first.unref();
    daily.unref();
    this.timers.push(first, daily);
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }
}

/**
 * What the menu bar app tells the server (as environment variables) so it can offer updates: the repository to look in,
 * and, to install them, where the app is. Null when the repository isn't given, which turns the feature off (as
 * removing it from the app's Info.plist hides the app's own "Check for Updates…").
 */
export function updatesFromEnvironment(
  env: NodeJS.ProcessEnv, currentVersion: string, allowInstall: boolean, overrides: Partial<UpdateManagerOptions> = {},
): UpdateManager | null {
  const repository = env.MONITOR_UPDATE_REPOSITORY;
  if (!repository || !REPOSITORY.test(repository)) return null;
  const { MONITOR_APP_BUNDLE: app, MONITOR_APP_PID: pid, MONITOR_UPDATE_BACKUP_DIR: backupDir, MONITOR_UPDATE_LOG: logFile } = env;
  const install = app && backupDir && logFile && Number.isInteger(Number(pid)) && Number(pid) > 1
    ? { app, pid: Number(pid), backupDir, logFile }
    : null;
  return new UpdateManager({ currentVersion, repository, install, allowInstall, ...overrides });
}
