import test from 'node:test';
import assert from 'node:assert/strict';
import { SystemMonitor, cpuBetween, memoryFromVmStat, parseNetstat, parseSwap } from '../src/stats.ts';
import type { CommandRunner, CpuTimes } from '../src/stats.ts';
import { headline, overallHealth, summarizeStatus } from '../src/health.ts';
import type { AppStatus, TrackedDisk } from '../src/api.ts';

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    85487.
Pages active:                                1799632.
Pages wired down:                             354298.
Pages purgeable:                               82606.
"Translation faults":                     2271326758.
File-backed pages:                           1955744.
Anonymous pages:                             1646107.
Pages occupied by compressor:                  92312.
`;

const NETSTAT = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                       2097730     0 3512310500  2097730     0 3512310500     0
lo0        16384 127           localhost        2097730     - 3512310500  2097730     - 3512310500     -
gif0*      1280  <Link#2>                             0     0          0        0     0          0     0
utun4      1380  <Link#9>                          1000     0     900000     1000     0     800000     0
en0        1500  <Link#10>   3a:e4:53:65:47:f4  50000     0  100000000    40000     0   20000000     0
en0        1500  192.168.1     192.168.1.20       50000     -  100000000    40000     -   20000000     -
en1        1500  <Link#11>   3a:e4:53:65:47:f5      5     0       2000        7     0       3000     0
`;

test('memory is split the way Activity Monitor splits it', () => {
  const m = memoryFromVmStat(VM_STAT)!;
  assert.equal(m.appBytes, (1646107 - 82606) * 16384); // anonymous pages, less what can be given back
  assert.equal(m.wiredBytes, 354298 * 16384);
  assert.equal(m.compressedBytes, 92312 * 16384);
  assert.equal(m.cachedBytes, (1955744 + 82606) * 16384);
  assert.equal(memoryFromVmStat('nothing like vm_stat'), null);
});

test('swap is read in bytes', () => {
  assert.deepEqual(parseSwap('total = 2048.00M  used = 418.12M  free = 1629.88M  (encrypted)'), {
    totalBytes: 2048 * 1024 ** 2, usedBytes: Math.round(418.12 * 1024 ** 2),
  });
  assert.deepEqual(parseSwap('total = 1.50G  used = 0.00M  free = 1.50G'), { totalBytes: 1.5 * 1024 ** 3, usedBytes: 0 });
  assert.equal(parseSwap(''), null);
});

test('network counts the Ethernet and Wi-Fi ports once each', () => {
  assert.deepEqual(parseNetstat(NETSTAT), { interfaces: ['en0', 'en1'], inBytes: 100002000, outBytes: 20003000 });
  assert.equal(parseNetstat('lo0 16384 <Link#1> 1 0 2 1 0 2 0'), null);
  assert.equal(parseNetstat(''), null);
});

test('CPU use is the change between two samples', () => {
  const from: CpuTimes = { user: 100, system: 50, idle: 850 };
  const cpu = cpuBetween(from, { user: 130, system: 60, idle: 910 });
  assert.deepEqual(cpu, { usedPercent: 40, userPercent: 30, systemPercent: 10 });
  assert.deepEqual(cpuBetween(from, from), { usedPercent: 0, userPercent: 0, systemPercent: 0 });
});

function fakeMachine() {
  let clock = 1_000_000;
  let cpu: CpuTimes = { user: 0, system: 0, idle: 0 };
  let traffic = { inBytes: 1000, outBytes: 500 };
  const commands: string[] = [];
  const run: CommandRunner = async (cmd) => {
    commands.push(cmd);
    if (cmd === 'netstat') return `en0 1500 <Link#4> aa:bb:cc:dd:ee:ff 1 0 ${traffic.inBytes} 1 0 ${traffic.outBytes} 0\n`;
    if (cmd === 'vm_stat') return VM_STAT;
    if (cmd === 'sysctl') return 'total = 2048.00M  used = 100.00M  free = 1948.00M\n';
    if (cmd === 'sw_vers') return '15.2\n';
    return null;
  };
  const monitor = new SystemMonitor({
    run, now: () => clock, cpuTimes: () => cpu, totalMemory: () => 64 * 1024 ** 3, // more than the memory in VM_STAT, whatever machine this runs on
    pause: async (ms) => { clock += ms; cpu = { user: cpu.user + ms / 10, system: cpu.system, idle: cpu.idle + ms * 0.9 }; traffic = { inBytes: traffic.inBytes + ms, outBytes: traffic.outBytes }; },
  });
  return {
    monitor, commands,
    advance(ms: number, change: { cpu: CpuTimes; inBytes: number; outBytes: number }) {
      clock += ms;
      cpu = { user: cpu.user + change.cpu.user, system: cpu.system + change.cpu.system, idle: cpu.idle + change.cpu.idle };
      traffic = { inBytes: traffic.inBytes + change.inBytes, outBytes: traffic.outBytes + change.outBytes };
    },
  };
}

test('a first read watches for a moment, and later reads compare with the one before', async () => {
  const { monitor, advance, commands } = fakeMachine();
  const first = await monitor.read();
  assert.equal(first.system, 'macOS 15.2');
  assert.equal(first.cpu.usedPercent, 10); // what the 500 ms pause made
  assert.equal(first.network!.inBytesPerSecond, 1000); // 500 bytes in half a second
  assert.equal(first.network!.outBytesPerSecond, 0);
  assert.equal(first.memory.swapTotalBytes, 2048 * 1024 ** 2);
  assert.equal(first.memory.usedBytes, first.memory.appBytes! + first.memory.wiredBytes! + first.memory.compressedBytes!);

  assert.equal(await monitor.read(), first); // read again at once: shared, nothing is run again
  const ran = commands.length;
  assert.equal(await monitor.read(), first);
  assert.equal(commands.length, ran);

  advance(5000, { cpu: { user: 250, system: 250, idle: 4500 }, inBytes: 10_000, outBytes: 50_000 });
  const second = await monitor.read();
  assert.equal(second.cpu.usedPercent, 10);
  assert.equal(second.cpu.systemPercent, 5);
  assert.equal(second.network!.inBytesPerSecond, 2000);
  assert.equal(second.network!.outBytesPerSecond, 10_000);
  assert.equal(second.network!.outTotalBytes, 50_500);
  assert.equal(commands.filter((c) => c === 'sw_vers').length, 1); // what never changes is asked for once
});

test('a counter that went down (the network was reset) is not a negative speed', async () => {
  const { monitor, advance } = fakeMachine();
  await monitor.read();
  advance(5000, { cpu: { user: 0, system: 0, idle: 5000 }, inBytes: -900, outBytes: -400 });
  const after = await monitor.read();
  assert.equal(after.network!.inBytesPerSecond, 0);
  assert.equal(after.network!.outBytesPerSecond, 0);
});

test('the machine can be read when its tools are missing', async () => {
  const monitor = new SystemMonitor({ run: async () => null });
  const stats = await monitor.read();
  assert.equal(stats.network, null);
  assert.equal(stats.memory.appBytes, null);
  assert.equal(stats.memory.swapUsedBytes, null);
  assert.ok(stats.memory.totalBytes > 0 && stats.memory.usedBytes <= stats.memory.totalBytes);
  assert.ok(stats.cores > 0);
});

const app = (id: string, status: AppStatus['status'], observeOnly = false): AppStatus => ({
  id, name: id.toUpperCase(), description: '', observeOnly, status, detail: `${id} is ${status}`, symbol: null, icon: false, canStart: false, canQuit: false,
  ports: [], processes: [], lastStart: null, checkedAt: 0,
});
const disk = (id: string, zone: TrackedDisk['zone']): TrackedDisk => ({ id, name: id, nickname: id.slice(0, 1), symbol: 'disk', zone, disconnected: false, usedBytes: 1, sizeBytes: 10, cloudyFromBytes: 8, stormyFromBytes: 9 });

test('the overall status is the worst of what counts, as the menu bar icon has it', () => {
  assert.equal(overallHealth([], []), 'none');
  assert.equal(overallHealth([{ status: 'online' }], [{ zone: 'sunny' }]), 'ok');
  assert.equal(overallHealth([{ status: 'online' }, { status: 'starting' }], []), 'warning');
  assert.equal(overallHealth([{ status: 'online' }], [{ zone: 'cloudy' }]), 'warning');
  assert.equal(overallHealth([{ status: 'offline' }, { status: 'unknown' }], []), 'warning');
  assert.equal(overallHealth([{ status: 'online' }, { status: 'unresponsive' }], []), 'problem');
  assert.equal(overallHealth([{ status: 'online' }], [{ zone: 'stormy' }, { zone: 'cloudy' }]), 'problem');
  assert.equal(overallHealth([{ status: 'online' }, { status: 'unknown' }], []), 'unknown');
  assert.equal(overallHealth([], [{ zone: null }]), 'unknown');
});

test('the status summary leaves out observe-only services', () => {
  const summary = summarizeStatus(
    [app('web', 'online'), app('db', 'unresponsive'), app('web2', 'online'), app('toy', 'offline', true)],
    [disk('ssd', 'cloudy'), disk('usb', 'stormy')],
  );
  assert.equal(summary.health, 'problem');
  assert.equal(summary.headline, '2 online · 1 unresponsive · 1 disk cloudy · 1 disk stormy');
  assert.deepEqual(summary.services.map((s) => s.id), ['web', 'db', 'web2']);
  assert.equal(summary.observeOnly, 1);
  assert.equal(summary.disksError, null);

  const nothing = summarizeStatus([app('toy', 'offline', true)], [], 'The drives are still being read.');
  assert.equal(nothing.health, 'none');
  assert.equal(nothing.headline, 'Nothing counts toward the status');
  assert.equal(nothing.disksError, 'The drives are still being read.');
  assert.equal(headline([{ status: 'online' }], [{ zone: null }]), '1 online · 1 disk unknown');
});
