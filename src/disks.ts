import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { DiskDrive, DiskVolume } from './api.ts';

// The parts of `diskutil`'s property lists that we read (they are converted to JSON by `plutil` first).
interface Partition {
  DeviceIdentifier: string;
  Content?: string;
  Size?: number;
  VolumeName?: string;
  MountPoint?: string;
}

interface ApfsVolume {
  DeviceIdentifier: string;
  VolumeName?: string;
  MountPoint?: string;
  MountedSnapshots?: { SnapshotMountPoint?: string; SnapshotBSD?: string }[]; // the sealed system volume is mounted as a snapshot
  CapacityInUse?: number;
}

interface ListedDisk extends Partition {
  Partitions?: Partition[];
  APFSPhysicalStores?: { DeviceIdentifier: string }[]; // present on an APFS container, absent on a real disk
  APFSVolumes?: ApfsVolume[];
}

export interface DiskList {
  AllDisksAndPartitions?: ListedDisk[];
}

export interface ApfsList {
  Containers?: {
    ContainerReference: string;
    CapacityCeiling?: number;
    CapacityFree?: number;
    Volumes?: { DeviceIdentifier: string; Roles?: string[] }[];
  }[];
}

export interface DiskInfo {
  MediaName?: string;
  Internal?: boolean;
  SolidState?: boolean;
  BusProtocol?: string;
  VirtualOrPhysical?: string;
}

export interface Space {
  totalBytes: number;
  freeBytes: number;
}

// Where the facts come from. The real one asks macOS; the tests hand in canned answers.
export interface DiskReader {
  list(): Promise<DiskList>;
  apfs(): Promise<ApfsList>;
  info(id: string): Promise<DiskInfo>;
  space(mountPoint: string): Promise<Space | null>;
}

// Drives rarely change, and reading them costs a few processes. A drive that has just been plugged in or ejected is
// picked up with the refresh buttons instead.
const CACHE_TTL_MS = 60 * 60_000;
const SPACE_TIMEOUT_MS = 3000;

// APFS volumes that macOS creates for itself. They are real, but nobody goes looking for them.
const SYSTEM_ROLES = new Set(['Preboot', 'Recovery', 'Update', 'VM', 'xART', 'Hardware']);
const SYSTEM_PARTITIONS = new Set(['EFI', 'Apple_Boot']);

// Thrown when the disk list can't be read; the message is safe to show to the signed-in user.
class DiskListError extends Error {
  status: number;
  expose: boolean;

  constructor(message: string) {
    super(message);
    this.name = 'DiskListError';
    this.status = 500;
    this.expose = true;
  }
}

function exec(cmd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: 8000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = (stderr || err.message).trim().split('\n')[0];
      reject(new DiskListError(`Could not read the disk list: ${cmd} failed (${why})`));
    });
    if (input !== undefined) child.stdin!.end(input);
  });
}

// `diskutil -plist` answers in XML; plutil turns that into JSON.
async function diskutil<T>(args: string[]): Promise<T> {
  const plist = await exec('diskutil', args);
  return JSON.parse(await exec('plutil', ['-convert', 'json', '-o', '-', '-'], plist)) as T;
}

const macDisks: DiskReader = {
  list: () => diskutil<DiskList>(['list', '-plist']),
  apfs: () => diskutil<ApfsList>(['apfs', 'list', '-plist']),
  info: (id) => diskutil<DiskInfo>(['info', '-plist', id]),
  // statfs on a volume that has stopped answering can hang, which would hang the whole tab.
  async space(mountPoint) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stats = await Promise.race([
        fs.promises.statfs(mountPoint),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), SPACE_TIMEOUT_MS); }),
      ]);
      return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  },
};

const idNumber = (id: string) => Number(/\d+/.exec(id)?.[0] ?? 0);

// Internal drives first, then in the order macOS numbers them.
const byPosition = (a: DiskDrive, b: DiskDrive) => Number(b.internal) - Number(a.internal) || idNumber(a.id) - idNumber(b.id);

// Turns what diskutil said into the drives we show: only real hardware (not mounted disk images such as the Xcode
// simulators), each with its volumes. Sizes of mounted volumes are filled in afterwards, by fillSpace().
function buildDrives(list: DiskList, apfs: ApfsList, infos: Map<string, DiskInfo>, checkedAt = Date.now()): DiskDrive[] {
  const all = list.AllDisksAndPartitions ?? [];
  const containers = new Map<string, ListedDisk>(); // physical partition -> the APFS container stored on it
  for (const disk of all) for (const store of disk.APFSPhysicalStores ?? []) containers.set(store.DeviceIdentifier, disk);
  const apfsContainers = new Map((apfs.Containers ?? []).map((c) => [c.ContainerReference, c]));
  const roles = new Map<string, string[]>();
  for (const c of apfs.Containers ?? []) for (const v of c.Volumes ?? []) roles.set(v.DeviceIdentifier, v.Roles ?? []);

  const apfsVolumes = (container: ListedDisk): DiskVolume[] => {
    const details = apfsContainers.get(container.DeviceIdentifier);
    // a sealed system volume is listed twice: itself, and the snapshot of it that is what's really mounted
    const snapshots = new Set((container.APFSVolumes ?? []).flatMap((v) => (v.MountedSnapshots ?? []).map((s) => s.SnapshotBSD)));
    return (container.APFSVolumes ?? []).filter((v) => !snapshots.has(v.DeviceIdentifier)).map((v) => {
      const mountPoint = v.MountPoint ?? v.MountedSnapshots?.find((s) => s.SnapshotMountPoint)?.SnapshotMountPoint ?? null;
      return {
        id: v.DeviceIdentifier,
        name: v.VolumeName || v.DeviceIdentifier,
        kind: 'APFS',
        mounted: mountPoint !== null,
        mountPoint,
        // APFS volumes of one container share its space, so that is the size (and, unmounted, the free space) to show
        sizeBytes: details?.CapacityCeiling ?? container.Size ?? 0,
        usedBytes: v.CapacityInUse ?? null,
        freeBytes: mountPoint === null ? details?.CapacityFree ?? null : null,
        shared: true,
        system: (roles.get(v.DeviceIdentifier) ?? []).some((r) => SYSTEM_ROLES.has(r)),
      };
    });
  };

  const plainVolume = (p: Partition): DiskVolume => ({
    id: p.DeviceIdentifier,
    name: p.VolumeName || p.Content || p.DeviceIdentifier,
    kind: p.Content || 'Unknown',
    mounted: Boolean(p.MountPoint),
    mountPoint: p.MountPoint || null,
    sizeBytes: p.Size ?? 0,
    usedBytes: null,
    freeBytes: null,
    shared: false,
    system: SYSTEM_PARTITIONS.has(p.Content ?? ''),
  });

  const drives: DiskDrive[] = [];
  for (const disk of all) {
    if (disk.APFSPhysicalStores) continue; // an APFS container: shown under the disk it lives on
    const info = infos.get(disk.DeviceIdentifier) ?? {};
    if (info.BusProtocol === 'Disk Image' || info.VirtualOrPhysical === 'Virtual') continue;

    const volumes: DiskVolume[] = [];
    const seen = new Set<ListedDisk>();
    for (const part of disk.Partitions ?? []) {
      const container = containers.get(part.DeviceIdentifier);
      if (!container) volumes.push(plainVolume(part));
      else if (!seen.has(container)) volumes.push(...apfsVolumes(container)); // a Fusion drive has two partitions, one container
      if (container) seen.add(container);
    }
    // a disk formatted without a partition map is a volume all by itself
    if (!disk.Partitions?.length && (disk.VolumeName || disk.MountPoint)) volumes.push(plainVolume(disk));

    const name = info.MediaName?.trim() || disk.DeviceIdentifier;
    const size = disk.Size ?? 0;
    drives.push({
      id: disk.DeviceIdentifier,
      name,
      sizeBytes: size,
      internal: info.Internal ?? false,
      solidState: info.SolidState ?? null,
      protocol: info.BusProtocol ?? '',
      key: `${name} · ${size}`,
      usedBytes: null, // worked out by fillSpace(), once the volumes have been asked
      usedUnknown: 0,
      checkedAt,
      volumes,
    });
  }
  return drives.sort(byPosition);
}

// What each mounted volume has used and has left, asked of the file system itself, and so what each drive has used.
async function fillSpace(drives: DiskDrive[], reader: DiskReader): Promise<void> {
  const mounted = drives.flatMap((d) => d.volumes).filter((v) => v.mountPoint !== null);
  await Promise.all(mounted.map(async (v) => {
    const space = await reader.space(v.mountPoint!);
    if (!space) return;
    v.freeBytes = space.freeBytes;
    if (v.usedBytes === null) v.usedBytes = Math.max(0, space.totalBytes - space.freeBytes);
    if (!v.shared && space.totalBytes > 0) v.sizeBytes = space.totalBytes;
  }));
  for (const d of drives) {
    d.usedBytes = d.volumes.some((v) => v.usedBytes !== null) ? d.volumes.reduce((sum, v) => sum + (v.usedBytes ?? 0), 0) : null;
    d.usedUnknown = d.volumes.filter((v) => v.usedBytes === null).length;
  }
}

class DiskTable {
  reader: DiskReader;
  cache: { at: number; promise: Promise<DiskDrive[]> } | null;
  lastLoggedAt: number;

  constructor({ reader = macDisks }: { reader?: DiskReader } = {}) {
    this.reader = reader;
    this.cache = null;
    this.lastLoggedAt = 0;
  }

  // Kept for an hour, and shared by everyone who asks in that time.
  drives(): Promise<DiskDrive[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) return this.cache.promise;
    return this.reload();
  }

  // Reads every drive again, which is also how a newly connected one is found.
  reload(): Promise<DiskDrive[]> {
    const entry = { at: Date.now(), promise: this.load() };
    this.cache = entry;
    // a failure must not be remembered for an hour: the next request tries again
    entry.promise.catch(() => { if (this.cache === entry) this.cache = null; });
    return entry.promise;
  }

  // Reads one drive again and puts it in place of what was remembered; the others are left as they were. Resolves to
  // null when that drive is no longer connected.
  async refresh(id: string): Promise<DiskDrive | null> {
    const remembered = await this.drives();
    const [fresh = null] = await this.load(id);
    // Changed in place, in one go after the read: two refreshes at once can't undo each other's result.
    const at = remembered.findIndex((d) => d.id === id);
    if (fresh && at >= 0) remembered[at] = fresh;
    else if (fresh) remembered.push(fresh), remembered.sort(byPosition);
    else if (at >= 0) remembered.splice(at, 1);
    return fresh;
  }

  async load(only?: string): Promise<DiskDrive[]> {
    try {
      return await this.read(only);
    } catch (err) {
      // Logged at most once a minute, in case something keeps asking.
      if (Date.now() - this.lastLoggedAt > 60_000) {
        this.lastLoggedAt = Date.now();
        console.error(`${new Date().toISOString()} ${(err as Error).message}`);
      }
      throw err;
    }
  }

  // All the drives, or just the one called `only`.
  async read(only?: string): Promise<DiskDrive[]> {
    const [list, apfs] = await Promise.all([this.reader.list(), this.reader.apfs()]);
    const ids = (list.AllDisksAndPartitions ?? []).filter((d) => !d.APFSPhysicalStores && (only === undefined || d.DeviceIdentifier === only)).map((d) => d.DeviceIdentifier);
    const infos = new Map<string, DiskInfo>();
    await Promise.all(ids.map(async (id) => {
      try {
        infos.set(id, await this.reader.info(id));
      } catch { /* a disk we can't describe is still listed, under its identifier */ }
    }));
    const drives = buildDrives(list, apfs, infos).filter((d) => only === undefined || d.id === only);
    await fillSpace(drives, this.reader);
    return drives;
  }
}

export { DiskTable, DiskListError, buildDrives };
