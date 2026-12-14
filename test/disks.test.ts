import test from 'node:test';
import assert from 'node:assert/strict';
import { DiskTable, DiskListError, buildDrives } from '../src/disks.ts';
import type { ApfsList, DiskInfo, DiskList, DiskReader, Space } from '../src/disks.ts';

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

test('disks: results are shared for a moment, and failures reach the caller', async () => {
  let calls = 0;
  const table = new DiskTable({ reader: reader({ list: async () => { calls += 1; return list; } }) });
  await Promise.all([table.drives(), table.drives()]);
  assert.equal(calls, 1);

  const failing = new DiskTable({ reader: reader({ list: async () => { throw new DiskListError('diskutil failed'); } }) });
  const log = console.error;
  console.error = () => {};
  try {
    await assert.rejects(failing.drives(), /diskutil failed/);
  } finally {
    console.error = log;
  }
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
