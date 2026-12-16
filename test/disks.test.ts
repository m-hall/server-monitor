import test from 'node:test';
import assert from 'node:assert/strict';
import { DiskTable, DiskListError, DiskActionError, buildDrives } from '../src/disks.ts';
import type { ApfsList, DiskInfo, DiskList, DiskReader, RaidList, Space } from '../src/disks.ts';

// An internal drive holding one APFS container (with a sealed system volume, which diskutil lists twice, and an
// unmounted Recovery volume), an external USB drive with a mounted and an unmounted partition, a disk without a
// partition map, and a mounted disk image that must not be listed.
const list: DiskList = {
  AllDisksAndPartitions: [
    {
      DeviceIdentifier: 'disk0', Size: 2_000_000_000_000,
      Partitions: [{ DeviceIdentifier: 'disk0s1', Content: 'Apple_APFS', Size: 1_990_000_000_000 }],
    },
    {
      DeviceIdentifier: 'disk1', Size: 1_990_000_000_000, APFSPhysicalStores: [{ DeviceIdentifier: 'disk0s1' }],
      APFSVolumes: [
        { DeviceIdentifier: 'disk1s1', VolumeName: 'Macintosh HD', CapacityInUse: 15_000_000_000, MountedSnapshots: [{ SnapshotMountPoint: '/', SnapshotBSD: 'disk1s1s1' }] },
        { DeviceIdentifier: 'disk1s1s1', VolumeName: 'Macintosh HD', CapacityInUse: 15_000_000_000, MountPoint: '/' },
        { DeviceIdentifier: 'disk1s2', VolumeName: 'Data', CapacityInUse: 800_000_000_000, MountPoint: '/System/Volumes/Data' },
        { DeviceIdentifier: 'disk1s3', VolumeName: 'Recovery', CapacityInUse: 2_000_000_000 },
      ],
    },
    {
      DeviceIdentifier: 'disk2', Size: 4_000_000_000_000,
      Partitions: [
        { DeviceIdentifier: 'disk2s1', Content: 'EFI', Size: 209_715_200, VolumeName: 'EFI' },
        { DeviceIdentifier: 'disk2s2', Content: 'Microsoft Basic Data', Size: 2_000_000_000_000, VolumeName: 'Backups', MountPoint: '/Volumes/Backups' },
        { DeviceIdentifier: 'disk2s3', Content: 'Microsoft Basic Data', Size: 1_999_000_000_000, VolumeName: 'Archive' },
      ],
    },
    { DeviceIdentifier: 'disk3', Size: 500_000_000_000, Content: 'Apple_HFS', VolumeName: 'Bare', MountPoint: '/Volumes/Bare' },
    {
      DeviceIdentifier: 'disk4', Size: 3_000_000_000,
      Partitions: [{ DeviceIdentifier: 'disk4s1', Content: 'Apple_HFS', Size: 3_000_000_000, VolumeName: 'Installer', MountPoint: '/Volumes/Installer' }],
    },
  ],
};

const apfs: ApfsList = {
  Containers: [{
    ContainerReference: 'disk1', CapacityCeiling: 1_990_000_000_000, CapacityFree: 1_100_000_000_000,
    Volumes: [
      { DeviceIdentifier: 'disk1s1', Roles: ['System'] },
      { DeviceIdentifier: 'disk1s2', Roles: ['Data'] },
      { DeviceIdentifier: 'disk1s3', Roles: ['Recovery'] },
    ],
  }],
};

const infos: Record<string, DiskInfo> = {
  disk0: { MediaName: 'APPLE SSD AP2048Z', Internal: true, SolidState: true, BusProtocol: 'Apple Fabric' },
  disk2: { MediaName: 'My Passport ', Internal: false, SolidState: false, BusProtocol: 'USB' },
  disk3: { MediaName: 'Thumb', Internal: false, BusProtocol: 'USB' },
  disk4: { MediaName: 'Disk Image', Internal: false, BusProtocol: 'Disk Image', VirtualOrPhysical: 'Virtual' },
};

const space: Record<string, Space> = {
  '/': { totalBytes: 1_990_000_000_000, freeBytes: 1_100_000_000_000 },
  '/System/Volumes/Data': { totalBytes: 1_990_000_000_000, freeBytes: 1_100_000_000_000 },
  '/Volumes/Backups': { totalBytes: 1_999_000_000_000, freeBytes: 1_500_000_000_000 },
  '/Volumes/Bare': { totalBytes: 499_000_000_000, freeBytes: 499_000_000_000 },
};

function reader(overrides: Partial<DiskReader> = {}): DiskReader {
  return {
    list: async () => list,
    apfs: async () => apfs,
    info: async (id) => infos[id] ?? {},
    space: async (mountPoint) => space[mountPoint] ?? null,
    ...overrides,
  };
}

test('disks: lists real drives with their volumes, mounted or not', async () => {
  const drives = await new DiskTable({ reader: reader() }).drives();
  assert.deepEqual(drives.map((d) => d.id), ['disk0', 'disk2', 'disk3']); // internal first; the disk image is left out

  const [internal, passport, bare] = drives;
  assert.equal(internal.name, 'APPLE SSD AP2048Z');
  assert.equal(internal.internal, true);
  assert.equal(internal.solidState, true);
  assert.equal(internal.sizeBytes, 2_000_000_000_000);
  assert.deepEqual(internal.volumes.map((v) => v.id), ['disk1s1', 'disk1s2', 'disk1s3']); // the snapshot is not a volume of its own

  const [system, data, recovery] = internal.volumes;
  assert.equal(system.mountPoint, '/'); // mounted as a snapshot
  assert.equal(system.mounted, true);
  assert.equal(system.usedBytes, 15_000_000_000);
  assert.equal(system.freeBytes, 1_100_000_000_000);
  assert.equal(system.sizeBytes, 1_990_000_000_000);
  assert.equal(data.mountPoint, '/System/Volumes/Data');
  assert.equal(data.system, false);
  assert.equal(recovery.mounted, false);
  assert.equal(recovery.mountPoint, null);
  assert.equal(recovery.system, true);
  assert.equal(recovery.freeBytes, 1_100_000_000_000); // an unmounted APFS volume still knows its container's free space
  assert.deepEqual(drives.map((d) => d.optical), [false, false, false]);

  // a drive's key and use: what is filed under, and the sum of its volumes
  assert.equal(internal.key, 'APPLE SSD AP2048Z · 2000000000000');
  assert.equal(internal.usedBytes, 15_000_000_000 + 800_000_000_000 + 2_000_000_000);
  assert.equal(internal.usedUnknown, 0);
  assert.equal(passport.key, 'My Passport · 4000000000000');
  assert.equal(passport.usedBytes, 499_000_000_000); // the unmounted partitions have no known use
  assert.equal(passport.usedUnknown, 2); // the EFI partition and the unmounted one

  assert.equal(passport.name, 'My Passport');
  assert.equal(passport.internal, false);
  assert.equal(passport.protocol, 'USB');
  const [efi, backups, archive] = passport.volumes;
  assert.equal(efi.system, true);
  assert.equal(backups.mounted, true);
  assert.equal(backups.mountPoint, '/Volumes/Backups');
  assert.equal(backups.sizeBytes, 1_999_000_000_000); // what the file system reports, not the partition's size
  assert.equal(backups.freeBytes, 1_500_000_000_000);
  assert.equal(backups.usedBytes, 499_000_000_000);
  assert.equal(archive.mounted, false);
  assert.equal(archive.mountPoint, null);
  assert.equal(archive.usedBytes, null);
  assert.equal(archive.freeBytes, null);
  assert.equal(archive.sizeBytes, 1_999_000_000_000);

  assert.equal(bare.volumes.length, 1); // no partition map: the disk is the volume
  assert.equal(bare.volumes[0].mountPoint, '/Volumes/Bare');
});

test('disks: a mounted volume whose size cannot be read is still listed as mounted', async () => {
  const drives = await new DiskTable({ reader: reader({ space: async () => null }) }).drives();
  const backups = drives[1].volumes[1];
  assert.equal(backups.mounted, true);
  assert.equal(backups.usedBytes, null);
  assert.equal(backups.freeBytes, null);
});

test('disks: a drive diskutil cannot describe is listed under its identifier', async () => {
  const drives = await new DiskTable({ reader: reader({ info: async () => { throw new Error('nope'); } }) }).drives();
  assert.deepEqual(drives.map((d) => d.name), ['disk0', 'disk2', 'disk3', 'disk4']);
});

test('disks: results are remembered for an hour', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  const table = new DiskTable({ reader: reader({ list: async () => { calls += 1; return list; } }) });
  await Promise.all([table.drives(), table.drives()]);
  assert.equal(calls, 1);

  t.mock.timers.tick(59 * 60_000);
  await table.drives();
  assert.equal(calls, 1);
  t.mock.timers.tick(2 * 60_000);
  await table.drives();
  assert.equal(calls, 2);
});

test('disks: how long results are remembered follows the setting, live', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  let ttl = 60_000;
  const table = new DiskTable({ reader: reader({ list: async () => { calls += 1; return list; } }), ttlMs: () => ttl });
  await table.drives();
  t.mock.timers.tick(30_000);
  await table.drives();
  assert.equal(calls, 1);
  ttl = 10_000; // shortened while running: the list is now old enough to be read again
  await table.drives();
  assert.equal(calls, 2);
});

test('disks: a failure is reported, and not remembered', async (t) => {
  t.mock.method(console, 'error', () => {});
  let failing = true;
  const table = new DiskTable({
    reader: reader({ list: async () => { if (failing) throw new DiskListError('diskutil failed'); return list; } }),
  });
  await assert.rejects(table.drives(), /diskutil failed/);
  failing = false;
  assert.equal((await table.drives()).length, 3); // asked again straight away, not an hour later
});

test('disks: refreshing one drive reads only that drive and leaves the others as they were', async () => {
  const asked: string[] = [];
  let backupsFree = 1_500_000_000_000;
  const table = new DiskTable({
    reader: reader({
      info: async (id) => { asked.push(id); return infos[id] ?? {}; },
      space: async (mountPoint) => (mountPoint === '/Volumes/Backups' ? { totalBytes: 1_999_000_000_000, freeBytes: backupsFree } : space[mountPoint] ?? null),
    }),
  });
  const before = await table.drives();
  const internalBefore = before[0];
  asked.length = 0;
  backupsFree = 100;

  const fresh = await table.refresh('disk2');
  assert.deepEqual(asked, ['disk2']);
  assert.equal(fresh?.volumes[1].freeBytes, 100);
  const after = await table.drives();
  assert.deepEqual(after.map((d) => d.id), ['disk0', 'disk2', 'disk3']);
  assert.equal(after[0], internalBefore); // untouched
  assert.equal(after[1].volumes[1].freeBytes, 100);
});

test('disks: refreshing a drive that has been unplugged drops it, and one that has been plugged in adds it', async () => {
  let connected = list;
  const table = new DiskTable({ reader: reader({ list: async () => connected }) });
  await table.drives();

  connected = { AllDisksAndPartitions: list.AllDisksAndPartitions!.filter((d) => d.DeviceIdentifier !== 'disk2') };
  assert.equal(await table.refresh('disk2'), null);
  assert.deepEqual((await table.drives()).map((d) => d.id), ['disk0', 'disk3']);

  connected = list;
  assert.equal((await table.refresh('disk2'))?.id, 'disk2');
  assert.deepEqual((await table.drives()).map((d) => d.id), ['disk0', 'disk2', 'disk3']);
  assert.equal(await table.refresh('disk99'), null);
});

// A reader whose volumes really do come and go: the mount points are what setMounted() changes.
function mountable() {
  const mountPoints = new Map<string, string | undefined>([['disk2s2', '/Volumes/Backups'], ['disk2s3', undefined]]);
  const calls: string[] = [];
  const asked: string[] = [];
  const table = new DiskTable({
    reader: reader({
      list: async () => ({
        AllDisksAndPartitions: list.AllDisksAndPartitions!.map((d) => (d.DeviceIdentifier !== 'disk2' ? d : {
          ...d,
          Partitions: d.Partitions!.map((p) => (mountPoints.has(p.DeviceIdentifier) ? { ...p, MountPoint: mountPoints.get(p.DeviceIdentifier) } : p)),
        })),
      }),
      info: async (id) => { asked.push(id); return infos[id] ?? {}; },
      setMounted: async (id, mount) => {
        calls.push(`${mount ? 'mount' : 'unmount'} ${id}`);
        if (id === 'disk2s3' && mount) throw new DiskActionError('Volume Archive on disk2s3 failed to mount: it needs repair');
        mountPoints.set(id, mount ? `/Volumes/${id}` : undefined);
      },
    }),
  });
  return { table, calls, asked };
}

test('disks: a volume is mounted and unmounted, and its drive is read again to show it', async () => {
  const { table, calls, asked } = mountable();
  const [, passport] = await table.drives();
  assert.deepEqual(passport.volumes.map((v) => [v.id, v.mounted]), [['disk2s1', false], ['disk2s2', true], ['disk2s3', false]]);
  asked.length = 0;

  const off = await table.setMounted('disk2s2', false);
  assert.deepEqual(calls, ['unmount disk2s2']);
  assert.equal(off.volume.name, 'Backups');
  assert.deepEqual(off.drive?.volumes.map((v) => [v.id, v.mounted]), [['disk2s1', false], ['disk2s2', false], ['disk2s3', false]]);
  assert.deepEqual(asked, ['disk2']); // only that drive was read again
  assert.equal((await table.drives())[1].volumes[1].mounted, false);

  const on = await table.setMounted('disk2s2', true);
  assert.deepEqual(calls, ['unmount disk2s2', 'mount disk2s2']);
  assert.equal(on.drive?.volumes[1].mountPoint, '/Volumes/disk2s2');
});

test('disks: a volume that will not mount says why, and an unknown one is not touched', async () => {
  const { table, calls } = mountable();
  await assert.rejects(table.setMounted('disk2s3', true), (err: DiskActionError) => err.status === 409 && /needs repair/.test(err.message));
  await assert.rejects(table.setMounted('disk99s1', true), (err: DiskActionError) => err.status === 404);
  assert.deepEqual(calls, ['mount disk2s3']);
});

test('disks: the volumes macOS runs from are not unmounted, but a reader that cannot mount says so', async () => {
  const { table, calls } = mountable();
  const internal = (await table.drives())[0];
  assert.deepEqual(internal.volumes.map((v) => [v.name, v.mountPoint, v.canUnmount]),
    [['Macintosh HD', '/', false], ['Data', '/System/Volumes/Data', false], ['Recovery', null, true]]);
  assert.deepEqual((await table.drives())[1].volumes.map((v) => v.canUnmount), [true, true, true]);
  await assert.rejects(table.setMounted('disk1s2', false), (err: DiskActionError) => err.status === 403 && /macOS runs from/.test(err.message));
  assert.deepEqual(calls, []);

  const plain = new DiskTable({ reader: reader() }); // the canned reader has no setMounted
  await assert.rejects(plain.setMounted('disk2s2', false), (err: DiskActionError) => err.status === 501);
});

test('disks: a Fusion drive (two partitions, one container) lists its volumes once', () => {
  const fusion: DiskList = {
    AllDisksAndPartitions: [
      { DeviceIdentifier: 'disk0', Size: 1, Partitions: [{ DeviceIdentifier: 'disk0s2', Content: 'Apple_APFS' }, { DeviceIdentifier: 'disk0s3', Content: 'Apple_APFS' }] },
      {
        DeviceIdentifier: 'disk1', APFSPhysicalStores: [{ DeviceIdentifier: 'disk0s2' }, { DeviceIdentifier: 'disk0s3' }],
        APFSVolumes: [{ DeviceIdentifier: 'disk1s1', VolumeName: 'Data', MountPoint: '/Volumes/Data' }],
      },
    ],
  };
  const [drive] = buildDrives(fusion, { Containers: [] }, new Map());
  assert.deepEqual(drive.volumes.map((v) => v.id), ['disk1s1']);
});

// Two external disks mirrored by Apple RAID: the set is a virtual disk with the mounted volume, and the members are
// listed as unmounted Apple_RAID partitions.
const raidList: DiskList = {
  AllDisksAndPartitions: [
    { DeviceIdentifier: 'disk2', Size: 4_000_000_000_000, Partitions: [{ DeviceIdentifier: 'disk2s1', Content: 'EFI', Size: 209_715_200 }, { DeviceIdentifier: 'disk2s2', Content: 'Apple_RAID', Size: 3_999_000_000_000 }] },
    { DeviceIdentifier: 'disk3', Size: 4_000_000_000_000, Partitions: [{ DeviceIdentifier: 'disk3s1', Content: 'EFI', Size: 209_715_200 }, { DeviceIdentifier: 'disk3s2', Content: 'Apple_RAID', Size: 3_999_000_000_000 }] },
    { DeviceIdentifier: 'disk5', Size: 3_999_000_000_000, Partitions: [{ DeviceIdentifier: 'disk5s1', Content: 'Apple_HFS', Size: 3_999_000_000_000, VolumeName: 'Vault', MountPoint: '/Volumes/Vault' }] },
  ],
};
const raidInfos: Record<string, DiskInfo> = {
  disk2: { MediaName: 'WD Red', Internal: false, SolidState: false, BusProtocol: 'USB' },
  disk3: { MediaName: 'WD Red', Internal: false, SolidState: false, BusProtocol: 'USB' },
  disk5: { MediaName: 'AppleRAID Mirror Media', BusProtocol: 'Disk Image', VirtualOrPhysical: 'Virtual', RAIDMaster: true },
};
const raidSet: RaidList = {
  AppleRAIDSets: [{
    DeviceNode: '/dev/disk5', Name: 'Vault', Level: 'Mirror', Status: 'Degraded',
    Members: [{ DevicePath: '/dev/disk2s2' }, { DevicePath: '/dev/disk3s2' }],
  }],
};
const raidReader = (raid: RaidList | null = raidSet) => reader({
  list: async () => raidList,
  info: async (id) => raidInfos[id] ?? {},
  raid: async () => { if (!raid) throw new DiskListError('no appleRAID'); return raid; },
  space: async (mountPoint) => (mountPoint === '/Volumes/Vault' ? { totalBytes: 3_990_000_000_000, freeBytes: 3_000_000_000_000 } : null),
});

test('disks: a RAID set is one drive, with its mounted volume, and its member disks are not listed', async () => {
  const drives = await new DiskTable({ reader: raidReader() }).drives();
  assert.deepEqual(drives.map((d) => d.id), ['disk5']);
  const [set] = drives;
  assert.equal(set.name, 'Vault');
  assert.equal(set.internal, false);
  assert.equal(set.solidState, false);
  assert.equal(set.protocol, 'USB');
  assert.deepEqual(set.raid, { level: 'Mirror', status: 'Degraded', members: 2 });
  assert.equal(set.volumes.length, 1);
  assert.equal(set.volumes[0].mounted, true);
  assert.equal(set.volumes[0].usedBytes, 990_000_000_000);
});

test('disks: a RAID set is found from its own disk when appleRAID cannot be read, and its members are still hidden', async () => {
  const drives = await new DiskTable({ reader: raidReader(null) }).drives();
  assert.deepEqual(drives.map((d) => d.id), ['disk5']);
  assert.equal(drives[0].volumes[0].mounted, true);
  assert.deepEqual(drives[0].raid, { level: null, status: null, members: 0 });
});

test('disks: refreshing a RAID set reads the set, and a member disk is no drive of its own', async () => {
  const table = new DiskTable({ reader: raidReader() });
  assert.equal((await table.refresh('disk5'))?.raid?.members, 2);
  assert.equal(await table.refresh('disk2'), null);
});

test('disks: a CD or DVD drive is known by what it says, or by its name', async () => {
  const optical = async (info: DiskInfo) => {
    const drives = await new DiskTable({
      reader: {
        list: async () => ({ AllDisksAndPartitions: [{ DeviceIdentifier: 'disk7', Size: 700_000_000 }] }),
        apfs: async () => ({}),
        info: async () => info,
        space: async () => null,
      },
    }).drives();
    return drives[0].optical;
  };
  assert.equal(await optical({ MediaName: 'Disc', Internal: false, OpticalDeviceType: 'DVD-ROM' }), true);
  assert.equal(await optical({ MediaName: 'Disc', Internal: false, OpticalMediaType: 'CD-ROM' }), true);
  assert.equal(await optical({ MediaName: 'HL-DT-ST DVDRAM GP50NB40', Internal: false }), true);
  assert.equal(await optical({ MediaName: 'BD-RE BU40N', Internal: false }), true);
  assert.equal(await optical({ MediaName: 'My Passport', Internal: false, SolidState: false }), false);
  assert.equal(await optical({ MediaName: 'ABCDEF SSD', Internal: false }), false, 'letters that merely contain "CD" are no match');
});
