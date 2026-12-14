// The shapes that cross the wire between the server and the dashboard's scripts in public/. Both sides import these
// (as types only, so nothing here exists at run time), which is why this file must not use anything from Node.

// What to look for in the process list: an exact process name, or text anywhere in the command line.
export interface Matcher {
  name?: string;
  pattern?: string;
}

export type KillScope = 'any' | 'apps' | 'off';

// How often each kind of client asks for fresh statuses, in seconds.
export interface Polling {
  dashboardSeconds: number;
  menuBarSeconds: number;
}

export interface Features {
  killScope: KillScope;
  canEdit: boolean;
}

// A service as it is written in config.json, and as the editor sends it back.
export interface StoredApp {
  id: string;
  name: string;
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
  affectsStatus?: boolean;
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
  affectsStatus: boolean;
  status: Status;
  detail: string;
  canStart: boolean;
  canQuit: boolean;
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
}

// One physical drive, with the volumes on it.
export interface DiskDrive {
  id: string; // "disk0"
  name: string; // "APPLE SSD AP2048Z"
  sizeBytes: number;
  internal: boolean;
  solidState: boolean | null;
  protocol: string; // "USB", "Apple Fabric" ...
  checkedAt: number; // when it was last read; the list is remembered for an hour
  volumes: DiskVolume[];
}
