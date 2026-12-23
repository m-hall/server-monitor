import type { DiskDrive, DiskDriveStatus, DiskLimits, SpaceLevel, SpaceZone } from './api.ts';
import { DISK_SYMBOLS } from '../public/symbols.ts';
import { defaultNickname } from './nickname.ts';

// A drive's used space is sunny until it reaches the first level, cloudy until the second, and stormy after that.
// Levels are written as a share of the drive ({ percent }) or as an amount of used space ({ bytes }). Nothing here
// uses Node, so the dashboard's scripts can use it too.

// What every drive is held to until its own limits are set.
export const DEFAULT_LIMITS: DiskLimits = { cloudy: { percent: 80 }, stormy: { percent: 95 } };

export interface Thresholds {
  cloudyFromBytes: number;
  stormyFromBytes: number;
}

export const levelBytes = (level: SpaceLevel, driveBytes: number): number =>
  'percent' in level ? (driveBytes * level.percent) / 100 : level.bytes;

// Where the zones begin on a drive of this size. If the two levels are the wrong way round once they're worked out
// (one is a percentage, and the drive has since been swapped for a smaller one), the lower one is the first.
export function thresholds(limits: DiskLimits, driveBytes: number): Thresholds {
  const [cloudyFromBytes, stormyFromBytes] = [levelBytes(limits.cloudy, driveBytes), levelBytes(limits.stormy, driveBytes)].sort((a, b) => a - b);
  return { cloudyFromBytes, stormyFromBytes };
}

export function zoneFor(usedBytes: number, t: Thresholds): SpaceZone {
  if (usedBytes >= t.stormyFromBytes) return 'stormy';
  if (usedBytes >= t.cloudyFromBytes) return 'cloudy';
  return 'sunny';
}

// Why these levels can't be used, or null if they can. Two levels in the same unit can be compared on their own; a
// percentage and an amount can only be compared once the drive's size is known (`driveBytes`, null when it isn't).
export function orderProblem(limits: DiskLimits, driveBytes: number | null): string | null {
  const { cloudy, stormy } = limits;
  let ordered: boolean;
  if ('percent' in cloudy && 'percent' in stormy) ordered = cloudy.percent < stormy.percent;
  else if ('bytes' in cloudy && 'bytes' in stormy) ordered = cloudy.bytes < stormy.bytes;
  else if (driveBytes === null) return null;
  else ordered = levelBytes(cloudy, driveBytes) < levelBytes(stormy, driveBytes);
  return ordered ? null : 'the stormy level must be higher than the cloudy level';
}

// The symbol for a drive that has none chosen: a disc for a CD or DVD drive, a stack for a RAID set, a drive on a cable
// for anything outside the Mac, and the usual hard disk for the rest.
export function autoDiskSymbol(drive: Pick<DiskDrive, 'optical' | 'raid' | 'internal'>): string {
  if (drive.optical) return 'disc';
  if (drive.raid) return 'raid';
  return drive.internal ? 'disk' : 'external';
}

// A drive with its limits (its own, or the defaults) and the zone those put it in.
// A drive that is not connected (`disconnected`, and so only what was last read from it) is stormy if it is set to be
// (`stormyIfDisconnected`), whatever it had used; otherwise it stays in the zone it was last read in.
export function describeDrive(drive: DiskDrive, custom: DiskLimits | null, tracked: boolean, nickname: string | null = null, symbol: string | null = null, stormyIfDisconnected = false, disconnected = false): DiskDriveStatus {
  const limits = custom ?? DEFAULT_LIMITS;
  const t = thresholds(limits, drive.sizeBytes);
  const known = drive.usedBytes !== null && drive.sizeBytes > 0;
  const zone = disconnected && stormyIfDisconnected ? 'stormy' : known ? zoneFor(drive.usedBytes!, t) : null;
  return { ...drive, limits, customLimits: custom !== null, tracked, stormyIfDisconnected, disconnected, nickname: nickname ?? defaultNickname(drive.name), customNickname: nickname !== null, symbol: symbol !== null && Object.hasOwn(DISK_SYMBOLS, symbol) ? symbol : null, autoSymbol: autoDiskSymbol(drive), zone, ...t };
}
