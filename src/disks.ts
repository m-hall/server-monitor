import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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

// `diskutil appleRAID list`: each software RAID set is a virtual disk of its own, built from a partition on each of
// its member disks. The members are left as they are, so macOS lists them as unmounted "Apple_RAID" partitions.
export interface RaidList {
  AppleRAIDSets?: {
    DeviceNode?: string; // "/dev/disk5"
    DeviceIdentifier?: string;
    Name?: string;
    Level?: string; // "Mirror", "Stripe", "Concatenated"
    Status?: string; // "Online", "Degraded", "Rebuilding" ...
    Members?: { DevicePath?: string; DeviceNode?: string; DeviceIdentifier?: string }[];
  }[];
}

export interface DiskInfo {
  MediaName?: string;
  Internal?: boolean;
  SolidState?: boolean;
  BusProtocol?: string;
  VirtualOrPhysical?: string;
  RAIDMaster?: boolean; // this is the virtual disk of a RAID set
  OpticalDeviceType?: string; // "DVD-ROM" ... : only a CD/DVD/Blu-ray drive says
  OpticalMediaType?: string;
  OpticalDriveType?: Record<string, unknown> | string;
}

export interface Space {
  totalBytes: number;
  freeBytes: number;
}

// Where the facts come from. The real one asks macOS; the tests hand in canned answers.
export interface DiskReader {
  list(): Promise<DiskList>;
  apfs(): Promise<ApfsList>;
  raid?(): Promise<RaidList>;
  info(id: string): Promise<DiskInfo>;
  space(mountPoint: string): Promise<Space | null>;
  // Mounts or unmounts one volume (never forced). Rejects with a DiskActionError that says why it didn't work.
  setMounted?(volumeId: string, mount: boolean): Promise<void>;
}

// Drives rarely change, and reading them costs a few processes. A drive that has just been plugged in or ejected is
// picked up with the refresh buttons instead.
export const CACHE_TTL_MS = 60 * 60_000; // the default; the server sets it from the disk refresh rate in its settings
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

// Thrown when a volume can't be mounted or unmounted; the message (diskutil's own, mostly) is safe to show to the signed-in user.
class DiskActionError extends Error {
  status: number;
  expose: boolean;

  constructor(message: string, status = 409) {
    super(message);
    this.name = 'DiskActionError';
    this.status = status;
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
  raid: () => diskutil<RaidList>(['appleRAID', 'list', '-plist']),
  info: (id) => diskutil<DiskInfo>(['info', '-plist', id]),
  // Unmounting can take a while: macOS asks the programs using the volume, and flushes what it holds.
  setMounted: (volumeId, mount) => new Promise<void>((resolve, reject) => {
    execFile('diskutil', [mount ? 'mount' : 'unmount', volumeId], { timeout: 60_000 }, (err, stdout, stderr) => {
      if (!err) return resolve();
      // diskutil explains itself, on stdout or on stderr ("Volume X on disk2s2 failed to unmount: dissented by PID 123 (Finder)")
      const why = [stderr, stdout].map((text) => text.trim().split('\n')[0]).find(Boolean);
      reject(new DiskActionError(why || `Could not ${mount ? 'mount' : 'unmount'} ${volumeId}: diskutil failed (${err.message})`));
    });
  }),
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

// A CD, DVD or Blu-ray drive: it says so, or its model's name does ("HL-DT-ST DVDRAM GP50NB40").
const OPTICAL_NAME = /DVD|\bCD-?(ROM|R|RW|DA)?\b|BLU-?RAY|\bBD-/i;
function isOptical(info: DiskInfo, name: string): boolean {
  return Boolean(info.OpticalDeviceType || info.OpticalMediaType || info.OpticalDriveType) || OPTICAL_NAME.test(info.MediaName ?? name);
}

// The startup volume and the ones under /System (Data, Preboot, VM ...) are what macOS runs from; diskutil would refuse
// to unmount them, and they are not offered.
const canUnmount = (mountPoint: string | null) => mountPoint !== '/' && !mountPoint?.startsWith('/System/');

const idNumber = (id: string) => Number(/\d+/.exec(id)?.[0] ?? 0);

// Internal drives first, then in the order macOS numbers them.
const byPosition = (a: DiskDrive, b: DiskDrive) => Number(b.internal) - Number(a.internal) || idNumber(a.id) - idNumber(b.id);

// "/dev/disk2s2" -> "disk2s2"
const bsdName = (path: string) => path.replace(/^\/dev\//, '');
const wholeDisk = (id: string) => /^disk\d+/.exec(id)?.[0] ?? id;
const isRaidMember = (p: Partition) => (p.Content ?? '').startsWith('Apple_RAID');

interface RaidSetFacts {
  id: string; // the set's virtual disk
  name: string | null;
  level: string | null;
  status: string | null;
  members: Set<string>; // the partitions it is built from
}

// The RAID sets, by the identifier of their virtual disk. A set is known from `diskutil appleRAID list`, and, for one
// that list leaves out, from its disk saying so.
function raidSets(list: DiskList, raid: RaidList, infos: Map<string, DiskInfo>): Map<string, RaidSetFacts> {
  const sets = new Map<string, RaidSetFacts>();
  for (const set of raid.AppleRAIDSets ?? []) {
    const id = bsdName(set.DeviceIdentifier ?? set.DeviceNode ?? '');
    if (!id) continue;
    const members = new Set((set.Members ?? []).map((m) => bsdName(m.DeviceIdentifier ?? m.DevicePath ?? m.DeviceNode ?? '')).filter(Boolean));
    sets.set(id, { id, name: set.Name?.trim() || null, level: set.Level ?? null, status: set.Status ?? null, members });
  }
  for (const disk of list.AllDisksAndPartitions ?? []) {
    if (!sets.has(disk.DeviceIdentifier) && infos.get(disk.DeviceIdentifier)?.RAIDMaster) {
      sets.set(disk.DeviceIdentifier, { id: disk.DeviceIdentifier, name: null, level: null, status: null, members: new Set() });
    }
  }
  return sets;
}

// Turns what diskutil said into the drives we show: only real hardware (not mounted disk images such as the Xcode
// simulators), each with its volumes. The disks of a RAID set are shown as the one drive that the set is. Sizes of mounted volumes are filled in afterwards, by fillSpace().
function buildDrives(list: DiskList, apfs: ApfsList, infos: Map<string, DiskInfo>, checkedAt = Date.now(), raid: RaidList = {}): DiskDrive[] {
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
        canUnmount: canUnmount(mountPoint),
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
    canUnmount: canUnmount(p.MountPoint || null),
  });

  const sets = raidSets(list, raid, infos);
  const memberParts = new Set<string>([...sets.values()].flatMap((set) => [...set.members]));
  for (const disk of all) for (const part of disk.Partitions ?? []) if (isRaidMember(part)) memberParts.add(part.DeviceIdentifier);
  const isMember = (p: Partition) => memberParts.has(p.DeviceIdentifier);
  // a disk whose only contents are RAID members (and the EFI partition beside them) is shown as part of its set
  const memberDisks = new Set(all.filter((d) => !d.APFSPhysicalStores && (d.Partitions ?? []).some(isMember)
    && (d.Partitions ?? []).every((p) => isMember(p) || SYSTEM_PARTITIONS.has(p.Content ?? ''))).map((d) => d.DeviceIdentifier));
  const memberDisksOf = (set: RaidSetFacts) => [...new Set([...set.members].map(wholeDisk))].filter((id) => infos.has(id) || all.some((d) => d.DeviceIdentifier === id));

  const drives: DiskDrive[] = [];
  for (const disk of all) {
    if (disk.APFSPhysicalStores) continue; // an APFS container: shown under the disk it lives on
    if (memberDisks.has(disk.DeviceIdentifier)) continue; // shown as the RAID set it belongs to
    const info = infos.get(disk.DeviceIdentifier) ?? {};
    const set = sets.get(disk.DeviceIdentifier);
    if (!set && (info.BusProtocol === 'Disk Image' || info.VirtualOrPhysical === 'Virtual')) continue;

    const volumes: DiskVolume[] = [];
    const seen = new Set<ListedDisk>();
    for (const part of disk.Partitions ?? []) {
      if (isMember(part)) continue; // a RAID member that shares its disk with other volumes: the set stands for it
      const container = containers.get(part.DeviceIdentifier);
      if (!container) volumes.push(plainVolume(part));
      else if (!seen.has(container)) volumes.push(...apfsVolumes(container)); // a Fusion drive has two partitions, one container
      if (container) seen.add(container);
    }
    // an APFS container made straight on a disk with no partition map (as on a RAID set)
    const whole = containers.get(disk.DeviceIdentifier);
    if (whole && !seen.has(whole)) volumes.push(...apfsVolumes(whole));
    // a disk formatted without a partition map is a volume all by itself
    else if (!disk.Partitions?.length && (disk.VolumeName || disk.MountPoint)) volumes.push(plainVolume(disk));

    const size = disk.Size ?? 0;
    let name = info.MediaName?.trim() || disk.DeviceIdentifier;
    let [internal, solidState, protocol] = [info.Internal ?? false, info.SolidState ?? null, info.BusProtocol ?? ''];
    let raidInfo: DiskDrive['raid'] = null;
    if (set) {
      // the set's own disk knows little: what it is made of says where it lives, and how fast
      const members = memberDisksOf(set).map((id) => infos.get(id)).filter((i): i is DiskInfo => i !== undefined);
      name = set.name || disk.VolumeName?.trim() || volumes.find((v) => !v.system)?.name || name;
      if (members.length > 0) {
        internal = members.every((m) => m.Internal);
        solidState = members.every((m) => m.SolidState === true) ? true : members.some((m) => m.SolidState === false) ? false : null;
        protocol = [...new Set(members.map((m) => m.BusProtocol).filter(Boolean))].join(', ');
      } else {
        protocol = '';
      }
      raidInfo = { level: set.level, status: set.status, members: set.members.size || memberDisksOf(set).length };
    }
    drives.push({
      id: disk.DeviceIdentifier,
      name,
      sizeBytes: size,
      internal,
      solidState,
      protocol,
      raid: raidInfo,
      optical: isOptical(info, name),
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

// A drive that has been unplugged, as it was when it was last read: what is on its card is a memory, so none of its volumes
// are mounted (and none can be mounted or unmounted).
function asDisconnected(drive: DiskDrive): DiskDrive {
  return { ...drive, volumes: drive.volumes.map((v) => ({ ...v, mounted: false, mountPoint: null, canUnmount: false })) };
}

class DiskTable {
  reader: DiskReader;
  cache: { at: number; promise: Promise<DiskDrive[]> } | null;
  lastLoggedAt: number;
  // The drives that are to stay listed when they are unplugged (see remember()), by key, as they were last read. Kept in
  // this file, so they are still there after the server restarts.
  seen: Map<string, DiskDrive>;
  seenFile: string | null;
  // How long the list is remembered, asked each time so a change of setting counts straight away.
  ttlMs: () => number;

  constructor({ reader = macDisks, ttlMs = () => CACHE_TTL_MS }: { reader?: DiskReader; ttlMs?: () => number } = {}) {
    this.reader = reader;
    this.ttlMs = ttlMs;
    this.cache = null;
    this.lastLoggedAt = 0;
    this.seen = new Map();
    this.seenFile = null;
  }

  // Where the last-read drives are kept (see remember()). They are loaded now, once; a missing or damaged file is the same
  // as one with no drives in it.
  keepSeenIn(file: string): void {
    this.seenFile = file;
    this.seen = new Map();
    try {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, DiskDrive>;
      for (const [key, drive] of Object.entries(stored)) if (drive && typeof drive === 'object' && drive.key === key && Array.isArray(drive.volumes)) this.seen.set(key, drive);
    } catch { /* nothing remembered yet */ }
  }

  // Remembers each of the drives in `keep` (keys) that is listed now, forgets the ones that are not in `keep` any more, and
  // answers with the drives in `keep` that were seen before but are not listed now: unplugged, shown as they were last read.
  remember(drives: DiskDrive[], keep: Set<string>): DiskDrive[] {
    let changed = false;
    for (const key of [...this.seen.keys()]) {
      if (!keep.has(key)) changed = this.seen.delete(key) || changed;
    }
    const listed = new Set(drives.map((d) => d.key));
    for (const drive of drives) {
      if (!keep.has(drive.key)) continue;
      const before = this.seen.get(drive.key);
      if (before && before.checkedAt === drive.checkedAt && before.id === drive.id) continue; // as already remembered
      this.seen.set(drive.key, drive);
      changed = true;
    }
    if (changed) this.saveSeen();
    return [...this.seen.values()].filter((d) => !listed.has(d.key)).map(asDisconnected).sort(byPosition);
  }

  saveSeen(): void {
    if (!this.seenFile) return;
    try {
      fs.mkdirSync(path.dirname(this.seenFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.seenFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.seen)));
      fs.renameSync(tmp, this.seenFile);
    } catch (err) {
      console.error(`${new Date().toISOString()} Could not save the drives that were last seen: ${(err as Error).message}`);
    }
  }

  // When the whole list was last read (null before the first time, or after a read that failed).
  get readAt(): number | null {
    return this.cache?.at ?? null;
  }

  // Kept for the disk refresh rate (an hour unless changed), and shared by everyone who asks in that time.
  drives(): Promise<DiskDrive[]> {
    if (this.cache && Date.now() - this.cache.at < this.ttlMs()) return this.cache.promise;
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

  // Mounts or unmounts one volume, then reads its drive again. Resolves to the volume as it was listed and to the drive
  // as it is now (null if it has gone). Only volumes that were listed can be asked for: the list is what says they exist.
  async setMounted(volumeId: string, mount: boolean): Promise<{ volume: DiskVolume; drive: DiskDrive | null }> {
    const owner = (await this.drives()).find((d) => d.volumes.some((v) => v.id === volumeId));
    const volume = owner?.volumes.find((v) => v.id === volumeId);
    if (!owner || !volume) throw new DiskActionError('That volume is not in the disk list; refresh the disks first', 404);
    if (!mount && !volume.canUnmount) throw new DiskActionError(`${volume.name} is part of what macOS runs from, so it can't be unmounted`, 403);
    if (!this.reader.setMounted) throw new DiskActionError('This server can not mount or unmount volumes', 501);
    try {
      await this.reader.setMounted(volumeId, mount);
    } finally {
      // Read again even when it failed: a volume that was only half there is better shown as it is. Errors here are
      // not the ones to report.
      await this.refresh(owner.id).catch(() => {});
    }
    return { volume, drive: (await this.drives()).find((d) => d.id === owner.id) ?? null };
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
    // a machine with no RAID sets (or without the tool) simply has none
    const [list, apfs, raid] = await Promise.all([this.reader.list(), this.reader.apfs(), this.reader.raid?.().catch((): RaidList => ({})) ?? ({} as RaidList)]);
    // the disks to describe: all of them, or the one asked for and, if that is a RAID set, the disks it is made of
    const wanted = new Set<string>();
    if (only !== undefined) {
      wanted.add(only);
      for (const set of raid.AppleRAIDSets ?? []) {
        if (bsdName(set.DeviceIdentifier ?? set.DeviceNode ?? '') !== only) continue;
        for (const m of set.Members ?? []) wanted.add(wholeDisk(bsdName(m.DeviceIdentifier ?? m.DevicePath ?? m.DeviceNode ?? '')));
      }
    }
    const ids = (list.AllDisksAndPartitions ?? []).filter((d) => !d.APFSPhysicalStores && (only === undefined || wanted.has(d.DeviceIdentifier))).map((d) => d.DeviceIdentifier);
    const infos = new Map<string, DiskInfo>();
    await Promise.all(ids.map(async (id) => {
      try {
        infos.set(id, await this.reader.info(id));
      } catch { /* a disk we can't describe is still listed, under its identifier */ }
    }));
    const drives = buildDrives(list, apfs, infos, Date.now(), raid).filter((d) => only === undefined || d.id === only);
    await fillSpace(drives, this.reader);
    return drives;
  }
}

export { DiskTable, DiskListError, DiskActionError, buildDrives, byPosition };
