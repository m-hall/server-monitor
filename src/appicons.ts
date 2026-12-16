import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Matcher } from './api.ts';

// Finds the Mac app a service belongs to, so the dashboard can show that app's own icon beside it. Nothing here is
// configured: the app is worked out from what is already known about the service, in this order.
//   1. a running process whose program lives inside an app (/Applications/Plex.app/Contents/MacOS/Plex ...)
//   2. the start command: `open -a Plex`, `open /Applications/Plex.app`
//   3. the process name, when an app of that name is installed
// A service that is no app at all (a web server, a database) simply has no icon.

const ICON_SIZE = 128; // shown at 28 px or so, so twice that is sharp on a retina screen
const LOOKUP_TTL_MS = 60_000; // installed apps change rarely; looking in the folders at every poll would be wasteful

// Where `open -a Name` looks, more or less.
const APP_FOLDERS = ['/Applications', '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities', path.join(os.homedir(), 'Applications')];

// Draws the icon Finder shows for a file, whatever way the app keeps it (an .icns file or an asset catalog), as a PNG
// at the file's full size. A bare `iconForFile` answers with a generic document icon for a path that doesn't exist.
const DRAW_ICON = `
ObjC.import('AppKit');
function run(argv) {
  const image = $.NSWorkspace.sharedWorkspace.iconForFile(argv[0]);
  const rep = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
  rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).writeToFileAtomically(argv[1], true);
}`;

function exec(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10_000 }, (err) => (err ? reject(err) : resolve()));
  });
}

// The icon of the app at `bundle`, as a PNG; null when it can't be made (not on macOS, no such app ...).
async function drawIcon(bundle: string): Promise<Buffer | null> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-monitor-icon-'));
  try {
    const full = path.join(dir, 'full.png');
    const small = path.join(dir, 'small.png');
    await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', DRAW_ICON, bundle, full]);
    await exec('/usr/bin/sips', ['-Z', String(ICON_SIZE), full, '--out', small]);
    return fs.readFileSync(small);
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// "/Applications/Plex.app/Contents/MacOS/Plex" -> "/Applications/Plex.app". It is the outermost app that counts: a
// browser's helper apps live inside the browser's own.
function bundleOfPath(file: string): string | null {
  const m = /^(\/.*?\.app)(?:\/|$)/.exec(file);
  return m ? m[1] : null;
}

// Splits a shell command into words, the way a shell would for the simple commands a start command is made of.
function words(command: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command))) {
    const [, double, single, bare] = m;
    out.push((double ?? single ?? bare).replace(/\\(.)/g, '$1'));
  }
  return out;
}

const untilde = (p: string): string => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);

class AppIcons {
  folders: string[];
  lookups: Map<string, { at: number; bundle: string | null }>;
  pngs: Map<string, Promise<Buffer | null>>;

  constructor({ folders = APP_FOLDERS }: { folders?: string[] } = {}) {
    this.folders = folders;
    this.lookups = new Map();
    this.pngs = new Map();
  }

  // The app that `open -a <name>` would open: an installed one, or null.
  installed(name: string): string | null {
    const hit = this.lookups.get(name);
    if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.bundle;
    let bundle: string | null = null;
    if (name && !name.includes('/') && !name.startsWith('.')) {
      const folder = this.folders.find((dir) => this.isBundle(path.join(dir, name.endsWith('.app') ? name : `${name}.app`)));
      if (folder) bundle = path.join(folder, name.endsWith('.app') ? name : `${name}.app`);
    }
    this.lookups.set(name, { at: Date.now(), bundle });
    return bundle;
  }

  isBundle(bundle: string): boolean {
    try {
      return fs.statSync(path.join(bundle, 'Contents', 'Info.plist')).isFile();
    } catch {
      return false;
    }
  }

  // The app named by a start command like `open -a 'Plex Media Server'` or `open ~/Applications/Foo.app`.
  fromCommand(command: string | null | undefined): string | null {
    if (!command) return null;
    const list = words(command);
    for (let i = 0; i < list.length; i++) {
      const word = untilde(list[i]);
      const bundle = bundleOfPath(word);
      if (bundle && this.isBundle(bundle)) return bundle;
      if (list[i] === '-a' && list[i + 1]) {
        const named = untilde(list[i + 1]);
        const found = named.includes('/') ? (this.isBundle(named) ? named : null) : this.installed(named);
        if (found) return found;
      }
    }
    return null;
  }

  // The app a service belongs to: `programs` are the paths of its running processes; `matcher` and `start` are as
  // configured. The first of them to lead to an installed app wins.
  bundleFor({ programs, matcher, start }: { programs: string[]; matcher: Matcher | null | undefined; start: string | null | undefined }): string | null {
    for (const program of programs) {
      const bundle = bundleOfPath(program);
      if (bundle) return bundle;
    }
    return this.fromCommand(start) ?? (matcher?.name ? this.installed(matcher.name) : null);
  }

  // The icon of the app at `bundle`, as a PNG. Made once per app and version of it, since drawing takes a moment.
  png(bundle: string): Promise<Buffer | null> {
    let real: string;
    let stamp: number;
    try {
      // Through any symlink: Finder draws a shortcut arrow over the icon of an alias, as it does for Safari's stub.
      real = fs.realpathSync(bundle);
      stamp = fs.statSync(path.join(real, 'Contents', 'Info.plist')).mtimeMs;
    } catch {
      return Promise.resolve(null);
    }
    const key = `${real}@${stamp}`;
    let made = this.pngs.get(key);
    if (!made) {
      made = drawIcon(real);
      this.pngs.set(key, made);
    }
    return made;
  }
}

export { AppIcons, bundleOfPath, words };
