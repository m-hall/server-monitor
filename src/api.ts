// The shapes that cross the wire between the server and the dashboard's scripts in public/. Both sides import these
// (as types only, so nothing here exists at run time), which is why this file must not use anything from Node.

// What to look for in the process list: an exact process name, or text anywhere in the command line.
export interface Matcher {
  name?: string;
  pattern?: string;
}

export type KillScope = 'any' | 'apps' | 'off';

// How often things are checked, in seconds.
export interface Polling {
  servicesInAppSeconds: number; // services, while a dashboard or the iOS app is open (and the only rate for observe only ones)
  servicesIdleSeconds: number; // services that count toward the status, checked by the menu bar app the whole time it runs
  disksSeconds: number; // how long the list of drives is remembered before it is read in full again
}

export interface Features {
  killScope: KillScope;
  canEdit: boolean;
  updates: boolean; // this server looks for new versions of itself (see UpdateStatus)
}

// A newer version of Server Monitor than the one this server is running.
export interface AvailableUpdate {
  version: string;
  releaseNotesUrl: string; // a GitHub page
}

// Where this server stands on updates. It rides along with every /api/apps answer, so each open dashboard and app
// notices a new version (or an install under way) within one refresh.
export interface UpdateStatus {
  currentVersion: string;
  checking: boolean;
  checkedAt: number | null; // when the last check worked; null until one has
  available: AvailableUpdate | null;
  installing: { version: string; startedAt: number } | null; // set while the updater runs; the server restarts at the end of it
  canInstall: boolean; // the update can be installed from here, by this server replacing itself
  installBlocked: string | null; // why not, when there is an update that can't be (else null)
  error: string | null; // why the last check or install failed
  releasesUrl: string; // every release, for "View Releases"
}

// A service as it is written in config.json, and as the editor sends it back.
export interface StoredApp {
  id: string;
  name: string;
  symbol?: string; // left out for the app's own icon (if it is an app); else the id of one of public/symbols.ts
  description?: string;
  check: {
    type: 'port' | 'http' | 'process';
    host?: string;
    port?: number;
    url?: string;
    expectStatus?: number;
    insecure?: boolean;
    name?: string;
    pattern?: string;
  };
  process?: Matcher;
  start?: string;
  cwd?: string;
  startGraceSeconds?: number;
  observeOnly?: boolean;
}

export type Status = 'online' | 'starting' | 'unresponsive' | 'offline' | 'unknown';

export interface LastStart {
  at: number;
  failed: boolean;
  message: string;
}

export interface ProcessSummary {
  pid: number;
  name: string;
  stat: string;
  flags: string[];
  cpu: number;
  rssKb: number;
  etime: string;
  started: string;
}

export interface AppStatus {
  id: string;
  name: string;
  description: string;
  observeOnly: boolean;
  status: Status;
  detail: string;
  symbol: string | null; // the symbol chosen for it (an id from public/symbols.ts), which is shown instead of any app icon
  icon: boolean; // the service is a Mac app whose icon can be fetched from /api/apps/<id>/icon
  canStart: boolean;
  canQuit: boolean;
  ports: number[]; // the port its check watches, and any its running processes listen on, lowest first
  processes: ProcessSummary[];
  lastStart: LastStart | null;
  checkedAt: number;
}

// One row of the dashboard's process list.
export interface ProcessRow extends ProcessSummary {
  ppid: number;
  user: string;
  mine: boolean;
  command: string;
  ports: number[];
  monitoredBy: string[];
  killable: boolean;
  protectedReason: string | null;
}

// One volume (or partition) on a disk. APFS volumes share their container's space, so for them `sizeBytes` is the
// whole container's and `usedBytes` is only what this volume holds.
export interface DiskVolume {
  id: string;
  name: string;
  kind: string; // "APFS", or the partition's type (e.g. "Microsoft Basic Data")
  mounted: boolean;
  mountPoint: string | null;
  sizeBytes: number;
  usedBytes: number | null; // null when it is not mounted and the size of its contents is unknown
  freeBytes: number | null;
  shared: boolean;
  system: boolean; // macOS's own housekeeping volumes (Preboot, Recovery, EFI ...)
  canUnmount: boolean; // false for the volumes macOS itself runs from (the startup volume and everything under /System)
}

// One physical drive, with the volumes on it.
export interface DiskDrive {
  id: string; // "disk0"
  name: string; // "APPLE SSD AP2048Z"
  sizeBytes: number;
  internal: boolean;
  solidState: boolean | null;
  protocol: string; // "USB", "Apple Fabric" ...
  raid: { level: string | null; status: string | null; members: number } | null; // set when this is a RAID set: one drive, however many disks it is made of
  optical: boolean; // a CD or DVD drive, or the disc in one
  key: string; // what the drive's limits are filed under: macOS names no drive, so this is its model and size
  usedBytes: number | null; // what all its volumes hold (null when no volume says)
  usedUnknown: number; // how many volumes could not say, because they are not mounted
  checkedAt: number; // when it was last read; the list is remembered for an hour
  volumes: DiskVolume[];
}

// When a drive starts to fill up: a level is a share of the drive, or an amount of used space.
export type SpaceLevel = { percent: number } | { bytes: number };

// Sunny from empty to `cloudy`, cloudy from there to `stormy`, stormy from there to full.
export interface DiskLimits {
  cloudy: SpaceLevel;
  stormy: SpaceLevel;
}

export type SpaceZone = 'sunny' | 'cloudy' | 'stormy';

// A drive as the dashboard sees it: what was read from it, and where that puts it among its limits.
export interface DiskDriveStatus extends DiskDrive {
  limits: DiskLimits; // the ones set for this drive, or the defaults
  customLimits: boolean; // false: `limits` are the defaults
  tracked: boolean; // shown in the menu bar, and counted in the colour of its icon
  stormyIfDisconnected: boolean; // when it is tracked and is unplugged, it counts as stormy (rather than in the zone it was last read in)
  disconnected: boolean; // not connected now: this is what was read from it the last time it was (`checkedAt`); stormy if `stormyIfDisconnected`
  nickname: string; // the one that was chosen, or the default
  customNickname: boolean; // false: `nickname` is the default
  symbol: string | null; // the symbol chosen for it (an id from DISK_SYMBOLS in public/symbols.ts); null: `autoSymbol` is used
  autoSymbol: string; // the one that goes with what the Mac says it is
  zone: SpaceZone | null; // null when the drive's use is not known
  cloudyFromBytes: number; // the limits worked out for this drive's size
  stormyFromBytes: number;
}

// A tracked drive as the menu bar app is told about it (over the local control socket).
export interface TrackedDisk {
  id: string; // the drive's key
  name: string;
  nickname: string;
  symbol: string; // the one to show for it: the one chosen, or the one that goes with what it is (an id from DISK_SYMBOLS in public/symbols.ts)
  zone: SpaceZone | null; // null when its use is not known
  disconnected: boolean; // not connected now: the rest is what was read from it the last time it was, and its zone is stormy if it is set to be
  usedBytes: number | null;
  sizeBytes: number;
  cloudyFromBytes: number; // the limits worked out for this drive's size
  stormyFromBytes: number;
}

// How the machine itself is doing, as the dashboard's first tab shows it. Percentages are of the whole machine (all its
// cores together); anything that can't be read on this machine is null rather than a made-up zero.
export interface SystemStats {
  hostname: string;
  system: string; // "macOS 15.2"
  chip: string | null; // "Apple M4 Pro"
  cores: number;
  uptimeSeconds: number;
  loadAverage: [number, number, number]; // over the last 1, 5 and 15 minutes
  processCount: number | null;
  cpu: { usedPercent: number; userPercent: number; systemPercent: number };
  memory: {
    totalBytes: number;
    usedBytes: number; // what Activity Monitor calls "Memory Used": app + wired + compressed
    appBytes: number | null;
    wiredBytes: number | null;
    compressedBytes: number | null;
    cachedBytes: number | null; // files kept in memory for speed; given back when something needs the space
    swapUsedBytes: number | null;
    swapTotalBytes: number | null;
  };
  network: {
    inBytesPerSecond: number;
    outBytesPerSecond: number;
    inTotalBytes: number; // since the Mac started
    outTotalBytes: number;
  } | null; // Wi-Fi and Ethernet together (not loopback or VPN tunnels, whose traffic is also on those); null when it can't be read
  sampledAt: number;
}

// How a server is doing overall: the colour of the dot on the menu bar icon, and of the one beside the server in the
// iOS app's list.
export type Health = 'none' | 'ok' | 'warning' | 'problem' | 'unknown';

// Everything that counts toward that: the services not set to "observe only", and the drives marked as tracked.
export interface StatusSummary {
  health: Health;
  headline: string; // "3 online · 1 unresponsive · 1 disk stormy"
  services: Pick<AppStatus, 'id' | 'name' | 'symbol' | 'icon' | 'ports' | 'status' | 'detail'>[];
  disks: TrackedDisk[];
  observeOnly: number; // services left out of the status
  disksError: string | null; // why the tracked drives are missing from `disks`, when they are
}

// What the Dashboard tab shows (`GET /api/dashboard`).
export interface Dashboard {
  system: SystemStats;
  status: StatusSummary;
  pollSeconds: number; // as in /api/apps
  update: UpdateStatus | null;
}
