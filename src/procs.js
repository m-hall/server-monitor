'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

const SNAPSHOT_TTL_MS = 1500;
const PORTS_TTL_MS = 10_000;

// Processes that are never killable from the web UI, even though they may belong to you:
// killing them logs you out or takes down the session.
const PROTECTED_NAMES = new Set(['launchd', 'loginwindow', 'WindowServer', 'kernel_task', 'sshd']);

const PS_RE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/;

// ps formats `lstart` according to the locale (e.g. "Mon 14 Dec ..." in en_CA, "lun. 14 déc. ..." in fr_CA),
// so always run it in the C locale or the output can't be parsed.
const FIXED_LOCALE_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C' };

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024, env: FIXED_LOCALE_ENV }, (err, stdout, stderr) => {
      resolve({ stdout: stdout || '', stderr: stderr || '', pid: child.pid, ok: !err, error: err });
    });
  });
}

// Thrown when the process list can't be read; the message is safe to show to the signed-in user.
class ProcessListError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProcessListError';
    this.status = 500;
    this.expose = true;
  }
}

function flagsFor(stat) {
  const flags = [];
  if (stat.startsWith('T')) flags.push('stopped');
  if (stat.startsWith('Z')) flags.push('zombie');
  if (stat.startsWith('U')) flags.push('uninterruptible');
  return flags;
}

function parsePs(psOut, commandOut) {
  const commands = new Map();
  for (const line of commandOut.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) commands.set(Number(m[1]), m[2]);
  }
  const procs = [];
  for (const line of psOut.split('\n')) {
    const m = PS_RE.exec(line);
    if (!m) continue;
    const comm = m[10].trim();
    const pid = Number(m[1]);
    procs.push({
      pid,
      ppid: Number(m[2]),
      uid: Number(m[3]),
      user: m[4],
      stat: m[5],
      flags: flagsFor(m[5]),
      cpu: Number(m[6]),
      rssKb: Number(m[7]),
      etime: m[8],
      started: m[9].replace(/\s+/g, ' '),
      name: path.basename(comm),
      path: comm,
      command: commands.get(pid) || comm,
    });
  }
  return procs;
}

function parseLsof(out) {
  const ports = new Map();
  let pid = null;
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid !== null) {
      const port = Number(line.slice(line.lastIndexOf(':') + 1));
      if (Number.isInteger(port)) {
        const list = ports.get(pid) || [];
        if (!list.includes(port)) list.push(port);
        ports.set(pid, list);
      }
    }
  }
  return ports;
}

// Summarises the processes matched by an app's process matcher into a health verdict.
function processHealth(procs) {
  const running = procs.filter((p) => !p.flags.includes('zombie'));
  if (running.length === 0) {
    return {
      online: false,
      stalled: false,
      running,
      detail: procs.length ? 'only a zombie process remains' : 'no matching process',
    };
  }
  if (running.every((p) => p.flags.includes('stopped'))) {
    return { online: false, stalled: true, running, detail: 'process is stopped (SIGSTOP)' };
  }
  const pids = running.map((p) => p.pid).slice(0, 5).join(', ');
  return {
    online: true,
    stalled: false,
    running,
    detail: `${running.length} process${running.length === 1 ? '' : 'es'} (pid ${pids})`,
  };
}

function matchesProc(proc, matcher) {
  if (matcher.name) return proc.name === matcher.name;
  if (matcher.pattern) return proc.command.includes(matcher.pattern);
  return false;
}

class ProcessTable {
  constructor({ runner = run } = {}) {
    this.runner = runner;
    this.lastLoggedAt = 0;
    this.cache = null;
    this.portsCache = null;
    this.ancestors = new Set([process.pid]);
  }

  // Cached for a moment so many viewers and many apps share one `ps` call.
  snapshot({ fresh = false } = {}) {
    if (!fresh && this.cache && Date.now() - this.cache.at < SNAPSHOT_TTL_MS) return this.cache.promise;
    const promise = this.load();
    this.cache = { at: Date.now(), promise };
    return promise;
  }

  async load() {
    try {
      return await this.read();
    } catch (err) {
      // Logged at most once a minute: the dashboard polls every few seconds.
      if (Date.now() - this.lastLoggedAt > 60_000) {
        this.lastLoggedAt = Date.now();
        console.error(`${new Date().toISOString()} ${err.message}`);
      }
      throw err;
    }
  }

  async read() {
    const [a, b] = await Promise.all([
      this.runner('ps', ['-axwwo', 'pid=,ppid=,uid=,user=,stat=,pcpu=,rss=,etime=,lstart=,comm=']),
      this.runner('ps', ['-axwwo', 'pid=,command=']),
    ]);
    if (!a.ok && !a.stdout.trim()) {
      const why = (a.stderr || (a.error && a.error.message) || 'unknown error').trim().split('\n')[0];
      throw new ProcessListError(`Could not read the process list: ps failed (${why})`);
    }
    const own = new Set([a.pid, b.pid]); // our own `ps` children would otherwise match patterns
    const procs = parsePs(a.stdout, b.stdout).filter((p) => !own.has(p.pid));
    if (procs.length === 0) {
      const sample = (a.stdout.split('\n').find((l) => l.trim()) || '(no output)').trim().slice(0, 120);
      throw new ProcessListError(`Could not read the process list: unrecognised ps output (first line: ${sample})`);
    }
    this.ancestors = this.computeAncestors(procs);
    return procs;
  }

  // The monitor and everything above it (the shell or launchd that started it) must stay alive.
  computeAncestors(procs) {
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const set = new Set([process.pid]);
    let cur = byPid.get(process.pid);
    while (cur && cur.ppid > 0 && !set.has(cur.ppid)) {
      set.add(cur.ppid);
      cur = byPid.get(cur.ppid);
    }
    return set;
  }

  async matching(matcher, { fresh = false } = {}) {
    const procs = await this.snapshot({ fresh });
    return procs.filter((p) => !this.ancestors.has(p.pid) && matchesProc(p, matcher));
  }

  async listeningPorts() {
    if (this.portsCache && Date.now() - this.portsCache.at < PORTS_TTL_MS) return this.portsCache.map;
    const { stdout } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn']);
    const map = parseLsof(stdout);
    this.portsCache = { at: Date.now(), map };
    return map;
  }

  // Why this process may not be signalled from the web UI, or null if it may be.
  protectionReason(proc) {
    if (proc.uid !== process.getuid()) return 'belongs to another user';
    if (proc.pid <= 1 || this.ancestors.has(proc.pid)) return 'this is the monitor or its parent';
    if (PROTECTED_NAMES.has(proc.name)) return 'protected system process';
    return null;
  }

  // `started` is the start time the caller saw; it guards against the pid having been reused.
  async signal(pid, { force = false, started } = {}) {
    const proc = (await this.snapshot({ fresh: true })).find((p) => p.pid === pid);
    if (!proc) return { ok: false, error: 'Process no longer exists' };
    if (started !== undefined && proc.started !== started) {
      return { ok: false, error: 'That pid now belongs to a different process; refresh and try again' };
    }
    return this.signalProc(proc, force);
  }

  signalProc(proc, force) {
    const reason = this.protectionReason(proc);
    if (reason) return { ok: false, error: `Refusing to signal ${proc.name} (${proc.pid}): ${reason}` };
    try {
      process.kill(proc.pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch (err) {
      return { ok: false, error: `Could not signal ${proc.name} (${proc.pid}): ${err.code || err.message}` };
    }
    this.cache = null;
    return { ok: true, pid: proc.pid, name: proc.name, signal: force ? 'SIGKILL' : 'SIGTERM' };
  }

  async signalMatching(matcher, force) {
    const procs = (await this.matching(matcher, { fresh: true })).filter((p) => !p.flags.includes('zombie'));
    if (procs.length === 0) return { ok: false, error: 'No matching process is running' };
    const results = procs.map((p) => this.signalProc(p, force));
    const done = results.filter((r) => r.ok);
    if (done.length === 0) return { ok: false, error: results[0].error };
    return { ok: true, signalled: done, skipped: results.filter((r) => !r.ok).map((r) => r.error) };
  }
}

module.exports = { ProcessTable, ProcessListError, matchesProc, processHealth, parsePs, parseLsof, PROTECTED_NAMES };
