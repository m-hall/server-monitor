import type { AppStatus, Health, StatusSummary, TrackedDisk } from './api.ts';
import type { ConfigStore } from './config.ts';
import type { DiskTable } from './disks.ts';
import { describeDrive } from './limits.ts';

// How a server is doing overall, by the rule the menu bar icon follows (macos/Sources/Model.swift) and the iOS app
// follows too (ios/ServerMonitor/Core/Summary.swift): the worst of the services that count and the tracked drives. A
// stormy drive is a problem like an unresponsive service, and a cloudy one is a warning like an offline service. Only
// the services not set to "observe only" count.

const STATES = ['online', 'starting', 'offline', 'unresponsive', 'unknown'] as const;
const ZONES = ['sunny', 'cloudy', 'stormy', 'unknown'] as const;

export function overallHealth(services: Pick<AppStatus, 'status'>[], disks: Pick<TrackedDisk, 'zone'>[]): Health {
  if (services.length === 0 && disks.length === 0) return 'none';
  const states = new Set(services.map((s) => s.status));
  const zones = new Set(disks.map((d) => d.zone ?? 'unknown'));
  if (states.has('unresponsive') || zones.has('stormy')) return 'problem';
  if (states.has('offline') || states.has('starting') || zones.has('cloudy')) return 'warning';
  if (states.has('unknown') || zones.has('unknown')) return 'unknown';
  return 'ok';
}

// "3 online · 1 unresponsive · 1 disk stormy"
export function headline(services: Pick<AppStatus, 'status'>[], disks: Pick<TrackedDisk, 'zone'>[]): string {
  const parts: string[] = [];
  for (const state of STATES) {
    const n = services.filter((s) => s.status === state).length;
    if (n > 0) parts.push(`${n} ${state}`);
  }
  for (const zone of ZONES) {
    const n = disks.filter((d) => (d.zone ?? 'unknown') === zone).length;
    if (n > 0) parts.push(`${n} ${n === 1 ? 'disk' : 'disks'} ${zone}`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Nothing counts toward the status';
}

// Everything the Dashboard tab says about the status, from every service (counted or not) and the tracked drives.
export function summarizeStatus(apps: AppStatus[], disks: TrackedDisk[], disksError: string | null = null): StatusSummary {
  const counted = apps.filter((a) => !a.observeOnly);
  return {
    health: overallHealth(counted, disks),
    headline: headline(counted, disks),
    services: counted.map(({ id, name, symbol, icon, ports, status, detail }) => ({ id, name, symbol, icon, ports, status, detail })),
    disks,
    observeOnly: apps.length - counted.length,
    disksError,
  };
}

const DISKS_WAIT_MS = 1500;

// The drives marked as tracked, with the zone each is in. Whoever asks does so every few seconds and gives up after a few
// more, so a slow or broken `diskutil` must never hold up (or fail) the services' status: the drives are left out, and
// `error` says why.
export async function trackedDisks(store: ConfigStore, disks: DiskTable): Promise<{ disks: TrackedDisk[]; error: string | null }> {
  if (store.config.trackedDisks.size === 0) return { disks: [], error: null }; // nothing to look at, so nothing is read
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drives = await Promise.race([
      disks.drives(),
      new Promise<null>((resolve) => { timer = setTimeout(resolve, DISKS_WAIT_MS, null); }),
    ]);
    if (drives === null) return { disks: [], error: 'The drives are still being read.' };
    const gone = disks.remember(drives, store.keptWhenDisconnected()); // unplugged, but to be shown as they were
    return {
      disks: [...drives.map((d) => [d, false] as const), ...gone.map((d) => [d, true] as const)]
        .filter(([d]) => store.isTracked(d.key))
        .map(([d, disconnected]) => describeDrive(d, store.diskLimits(d.key), true, store.diskNickname(d.key), store.diskSymbol(d.key), store.isStormyIfDisconnected(d.key), disconnected))
        .map((d) => ({ id: d.key, name: d.name, nickname: d.nickname, symbol: d.symbol ?? d.autoSymbol, zone: d.zone, disconnected: d.disconnected, usedBytes: d.usedBytes, sizeBytes: d.sizeBytes, cloudyFromBytes: d.cloudyFromBytes, stormyFromBytes: d.stormyFromBytes })),
      error: null,
    };
  } catch (err) {
    return { disks: [], error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
