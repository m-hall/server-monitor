import os from 'node:os';
import { execFile } from 'node:child_process';
import type { SystemStats } from './api.ts';

// What the dashboard's first tab shows about the machine: CPU, memory, network, load and uptime. CPU use and network
// speed are the change in a counter over a stretch of time, so each read is compared with the one before it. Everything
// comes from macOS's own tools (`vm_stat`, `sysctl`, `netstat`), run only when someone asks.

export interface CpuTimes {
  user: number;
  system: number;
  idle: number;
}

// The counters of one moment.
export interface Sample {
  at: number;
  cpu: CpuTimes;
  net: { interfaces: string[]; inBytes: number; outBytes: number } | null;
}

export type CommandRunner = (cmd: string, args: string[]) => Promise<string | null>;

export interface StatsSources {
  run: CommandRunner; // a command's output, or null when it can't be run or fails
  cpuTimes(): CpuTimes;
  totalMemory(): number;
  now(): number;
  pause(ms: number): Promise<void>;
}

const CACHE_MS = 1000; // everyone watching shares one read, and reads never get closer together than this
const STALE_MS = 30_000; // a counter this old says little about now, so a read takes a fresh one to compare with
const FIRST_WINDOW_MS = 500; // how long a read with nothing to compare with watches for

// The traffic of the Mac's own network ports (Wi-Fi, Ethernet, Thunderbolt adapters): "en0", "en1" ... Tunnels
// (utun*) and bridges carry what these already count, and loopback is the Mac talking to itself.
const COUNTED_INTERFACE = /^en\d+$/;

const MAC_ADDRESS = /^[0-9a-f]{1,2}(:[0-9a-f]{1,2}){5}$/i;

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

function cpuTimes(): CpuTimes {
  const total: CpuTimes = { user: 0, system: 0, idle: 0 };
  for (const { times } of os.cpus()) {
    total.user += times.user + times.nice;
    total.system += times.sys + times.irq;
    total.idle += times.idle;
  }
  return total;
}

// `vm_stat`: "Pages free:   85487." lines, after a header that says how big a page is.
export function parseVmStat(out: string): { pageSize: number; pages: Map<string, number> } | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages = new Map<string, number>();
  for (const line of out.split('\n')) {
    const m = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line);
    if (m) pages.set(m[1], Number(m[2]));
  }
  return { pageSize, pages };
}

export interface MemoryBreakdown {
  appBytes: number;
  wiredBytes: number;
  compressedBytes: number;
  cachedBytes: number;
}

// The same split Activity Monitor draws: app memory is what programs allocated (less what the system may take back),
// and "used" is that plus wired and compressed. Cached files are not counted as used.
export function memoryFromVmStat(out: string): MemoryBreakdown | null {
  const parsed = parseVmStat(out);
  if (!parsed) return null;
  const { pageSize, pages } = parsed;
  const get = (name: string) => pages.get(name);
  const [anonymous, purgeable, wired, compressor, fileBacked] = [
    get('Anonymous pages'), get('Pages purgeable'), get('Pages wired down'), get('Pages occupied by compressor'), get('File-backed pages'),
  ];
  if (anonymous === undefined || wired === undefined) return null;
  return {
    appBytes: Math.max(0, anonymous - (purgeable ?? 0)) * pageSize,
    wiredBytes: wired * pageSize,
    compressedBytes: (compressor ?? 0) * pageSize,
    cachedBytes: ((fileBacked ?? 0) + (purgeable ?? 0)) * pageSize,
  };
}

// `sysctl -n vm.swapusage`: "total = 2048.00M  used = 418.12M  free = 1629.88M  (encrypted)"
export function parseSwap(out: string): { totalBytes: number; usedBytes: number } | null {
  const units: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  const read = (name: string): number | null => {
    const m = new RegExp(`${name} = ([\\d.]+)([KMGT])`).exec(out);
    return m ? Number(m[1]) * units[m[2]] : null;
  };
  const [totalBytes, usedBytes] = [read('total'), read('used')];
  return totalBytes === null || usedBytes === null ? null : { totalBytes: Math.round(totalBytes), usedBytes: Math.round(usedBytes) };
}

// `netstat -ib`: one "<Link#n>" row per network port holds its byte counts; the rows after it repeat them for each
// address the port has. After the link there may be a hardware address, then packets, errors and bytes in, then the same
// out. (Counted ports are Wi-Fi and Ethernet only: see COUNTED_INTERFACE.)
export function parseNetstat(out: string): NonNullable<Sample['net']> | null {
  const interfaces: string[] = [];
  let inBytes = 0;
  let outBytes = 0;
  for (const line of out.split('\n')) {
    const cells = line.trim().split(/\s+/);
    const link = cells.findIndex((c) => /^<Link#\d+>$/.test(c));
    if (link < 0 || !COUNTED_INTERFACE.test(cells[0])) continue;
    let rest = cells.slice(link + 1);
    if (rest.length > 0 && MAC_ADDRESS.test(rest[0])) rest = rest.slice(1);
    const counts = rest.map(Number);
    if (counts.length < 6 || counts.slice(0, 6).some((n) => !Number.isFinite(n))) continue;
    interfaces.push(cells[0]);
    inBytes += counts[2];
    outBytes += counts[5];
  }
  return interfaces.length === 0 ? null : { interfaces, inBytes, outBytes };
}

const percent = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0);

// How much of the time between two samples the CPU spent on programs (user) and on the system, as a share of all cores.
export function cpuBetween(from: CpuTimes, to: CpuTimes): SystemStats['cpu'] {
  const [user, system, idle] = [to.user - from.user, to.system - from.system, to.idle - from.idle];
  const total = user + system + idle;
  if (total <= 0) return { usedPercent: 0, userPercent: 0, systemPercent: 0 };
  return { usedPercent: percent(user + system, total), userPercent: percent(user, total), systemPercent: percent(system, total) };
}

class SystemMonitor {
  sources: StatsSources;
  previous: Sample | null;
  cache: { at: number; promise: Promise<SystemStats> } | null;
  fixed: Promise<{ system: string; chip: string | null }> | null;

  constructor(sources: Partial<StatsSources> = {}) {
    this.sources = {
      run,
      cpuTimes,
      totalMemory: os.totalmem,
      now: Date.now,
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...sources,
    };
    this.previous = null;
    this.cache = null;
    this.fixed = null;
  }

  // Cached for a moment, so many viewers share one read (and the speed is worked out over a sensible stretch).
  read(): Promise<SystemStats> {
    const { now } = this.sources;
    if (this.cache && now() - this.cache.at < CACHE_MS) return this.cache.promise;
    const promise = this.load();
    const entry = { at: now(), promise };
    this.cache = entry;
    promise.catch(() => { if (this.cache === entry) this.cache = null; });
    return promise;
  }

  async sample(): Promise<Sample> {
    const { run: runCommand, cpuTimes: readCpu, now } = this.sources;
    const out = await runCommand('netstat', ['-ib']);
    return { at: now(), cpu: readCpu(), net: out === null ? null : parseNetstat(out) };
  }

  // The things about this Mac that never change while it runs.
  describeMachine(): Promise<{ system: string; chip: string | null }> {
    this.fixed ??= (async () => {
      const [version, chip] = await Promise.all([
        this.sources.run('sw_vers', ['-productVersion']),
        this.sources.run('sysctl', ['-n', 'machdep.cpu.brand_string']),
      ]);
      return { system: version?.trim() ? `macOS ${version.trim()}` : `${os.type()} ${os.release()}`, chip: chip?.trim() || os.cpus()[0]?.model || null };
    })();
    return this.fixed;
  }

  async load(): Promise<SystemStats> {
    const { run: runCommand, now, pause } = this.sources;
    let before = this.previous;
    if (!before || now() - before.at > STALE_MS) {
      before = await this.sample();
      await pause(FIRST_WINDOW_MS);
    }
    const [after, vm, swapOut, machine] = await Promise.all([
      this.sample(),
      runCommand('vm_stat', []),
      runCommand('sysctl', ['-n', 'vm.swapusage']),
      this.describeMachine(),
    ]);
    this.previous = after;

    const totalBytes = this.sources.totalMemory();
    const breakdown = vm === null ? null : memoryFromVmStat(vm);
    const swap = swapOut === null ? null : parseSwap(swapOut);
    const usedBytes = breakdown
      ? breakdown.appBytes + breakdown.wiredBytes + breakdown.compressedBytes
      : totalBytes - os.freemem(); // anywhere but a Mac, where "free" is all there is to go on
    const seconds = Math.max(0.001, (after.at - before.at) / 1000);
    const rate = (to: number, from: number) => (to >= from ? (to - from) / seconds : 0); // a counter that went down was reset

    const [one, five, fifteen] = os.loadavg();
    return {
      hostname: os.hostname(),
      system: machine.system,
      chip: machine.chip,
      cores: os.cpus().length,
      uptimeSeconds: Math.round(os.uptime()),
      loadAverage: [one, five, fifteen],
      processCount: null, // the server knows the process list, not this
      cpu: cpuBetween(before.cpu, after.cpu),
      memory: {
        totalBytes,
        usedBytes: Math.min(totalBytes, Math.max(0, usedBytes)),
        appBytes: breakdown?.appBytes ?? null,
        wiredBytes: breakdown?.wiredBytes ?? null,
        compressedBytes: breakdown?.compressedBytes ?? null,
        cachedBytes: breakdown?.cachedBytes ?? null,
        swapUsedBytes: swap?.usedBytes ?? null,
        swapTotalBytes: swap?.totalBytes ?? null,
      },
      network: after.net && {
        inBytesPerSecond: before.net ? rate(after.net.inBytes, before.net.inBytes) : 0,
        outBytesPerSecond: before.net ? rate(after.net.outBytes, before.net.outBytes) : 0,
        inTotalBytes: after.net.inBytes,
        outTotalBytes: after.net.outBytes,
      },
      sampledAt: after.at,
    };
  }
}

export { SystemMonitor };
