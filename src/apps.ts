import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runCheck } from './checks.ts';
import type { AppStatus, LastStart, Matcher, ProcessSummary, Status } from './api.ts';
import type { App, ConfigStore } from './config.ts';
import { nicknameOf } from './nickname.ts';
import { processHealth, ProcessListError } from './procs.ts';
import type { Proc, ProcessTable, SignalMatchingResult } from './procs.ts';

const MAX_CACHE_MS = 2000;

interface StartState {
  startedAt: number;
  lastStart: LastStart;
}

// The outcome of a start or quit request: `code` is the HTTP status the dashboard answers with.
type Failure = { ok: false; code: number; error: string };
export type StartResult = Failure | { ok: true; code: 202 };
export type QuitResult = Failure | ({ ok: true; code: 200 } & Extract<SignalMatchingResult, { ok: true }>);

function summarize(p: Proc): ProcessSummary {
  return {
    pid: p.pid,
    name: p.name,
    stat: p.stat,
    flags: p.flags,
    cpu: p.cpu,
    rssKb: p.rssKb,
    etime: p.etime,
    started: p.started,
  };
}

class AppManager {
  store: ConfigStore;
  procs: ProcessTable;
  logDir: string;
  state: Map<string, StartState>;
  cache: Map<string, { at: number; promise: Promise<AppStatus> }>;

  constructor(store: ConfigStore, procs: ProcessTable, dataDir: string) {
    this.store = store; // ConfigStore: apps can change at runtime
    this.procs = procs;
    this.logDir = path.join(dataDir, 'logs');
    this.state = new Map(); // id -> { startedAt, lastStart }
    this.cache = new Map(); // id -> { at, promise }; per app, so asking for only some apps never leaves the others missing
  }

  get(id: string): App | undefined {
    return this.store.apps.find((a) => a.id === id);
  }

  invalidate(): void {
    this.cache.clear();
  }

  // Every app's status, or with `{ countedOnly: true }` only the apps that aren't observe only. The menu bar app
  // polls in the background and asks for just those, so the others are checked only when the dashboard asks.
  async status({ countedOnly = false } = {}): Promise<AppStatus[]> {
    const apps = this.store.apps.filter((app) => !countedOnly || !app.observeOnly);
    return Promise.all(apps.map((app) => this.cachedStatusOf(app)));
  }

  // Long enough that the dashboard and the menu bar polling at about the same moment share one check, short enough
  // that it never hides a fast poll rate: half the quicker of the two intervals, at most 2 seconds.
  cacheMs(): number {
    const { dashboardSeconds, menuBarSeconds } = this.store.polling;
    return Math.min(MAX_CACHE_MS, Math.min(dashboardSeconds, menuBarSeconds) * 500);
  }

  cachedStatusOf(app: App): Promise<AppStatus> {
    const hit = this.cache.get(app.id);
    if (hit && Date.now() - hit.at < this.cacheMs()) return hit.promise;
    const promise = this.statusOf(app);
    this.cache.set(app.id, { at: Date.now(), promise });
    return promise;
  }

  matcherFor(app: App): Matcher | null {
    return app.check.type === 'process' ? app.check : app.process;
  }

  async statusOf(app: App): Promise<AppStatus> {
    const matcher = this.matcherFor(app);
    let procs: Proc[] = [];
    let procError: string | null = null;
    if (matcher) {
      try {
        procs = await this.procs.matching(matcher);
      } catch (err) {
        if (!(err instanceof ProcessListError)) throw err;
        procError = (err as Error).message;
      }
    }
    // A process check can't be evaluated without the process list; say so rather than claiming "offline".
    if (procError && app.check.type === 'process') {
      return {
        id: app.id, name: app.name, nickname: nicknameOf(app), description: app.description, observeOnly: app.observeOnly, status: 'unknown', detail: procError,
        canStart: false, canQuit: false, processes: [], lastStart: null, checkedAt: Date.now(),
      };
    }
    const health = processHealth(procs);

    let online: boolean;
    let detail: string;
    if (app.check.type === 'process') {
      ({ online, detail } = health);
    } else {
      ({ online, detail } = await runCheck(app.check));
    }

    const st = this.state.get(app.id);
    const inGrace = st && Date.now() - st.startedAt < app.startGraceSeconds * 1000 && !st.lastStart.failed;
    let status: Status;
    if (online) status = 'online';
    else if (inGrace) status = 'starting';
    // The process is there but isn't doing its job: this is what you'd force quit.
    else if (health.stalled || health.running.length > 0) status = 'unresponsive';
    else status = 'offline';
    if (status === 'unresponsive' && !health.stalled) detail = `${detail}; process is still running`;

    return {
      id: app.id,
      name: app.name,
      nickname: nicknameOf(app),
      description: app.description,
      observeOnly: app.observeOnly,
      status,
      detail,
      canStart: Boolean(app.start),
      canQuit: health.running.length > 0,
      processes: health.running.slice(0, 10).map(summarize),
      lastStart: st?.lastStart || null,
      checkedAt: Date.now(),
    };
  }

  // Quits every process matching the app's process matcher. Gracefully (SIGTERM) or forcibly (SIGKILL).
  async quit(id: string, force: boolean): Promise<QuitResult> {
    const app = this.get(id);
    if (!app) return { ok: false, code: 404, error: 'Unknown app' };
    const matcher = this.matcherFor(app);
    if (!matcher) {
      return { ok: false, code: 400, error: 'This service has no process to quit. Edit it and set a process to watch.' };
    }
    const result = await this.procs.signalMatching(matcher, force);
    this.invalidate();
    if (!result.ok) return { ok: false, code: 409, error: result.error };
    this.state.delete(id); // no longer "starting"
    return { code: 200, ...result };
  }

  // Runs the configured start command. Only the app id comes from the client; the command is
  // always the one stored in config.json.
  async start(id: string): Promise<StartResult> {
    const app = this.get(id);
    if (!app) return { ok: false, code: 404, error: 'Unknown app' };
    if (!app.start) return { ok: false, code: 400, error: 'No start command configured for this app' };

    this.invalidate();
    const current = await this.statusOf(app);
    if (current.status === 'online') return { ok: false, code: 409, error: 'Already online' };
    if (current.status === 'starting') return { ok: false, code: 409, error: 'Already starting' };
    if (current.status === 'unresponsive') {
      return { ok: false, code: 409, error: 'Process is running but unresponsive. Quit it first, then start it.' };
    }

    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(this.logDir, `${app.id}.log`);
    const fd = fs.openSync(logPath, 'a', 0o600);
    fs.writeSync(fd, `\n--- ${new Date().toISOString()} starting: ${app.start}\n`);

    const st: StartState = { startedAt: Date.now(), lastStart: { at: Date.now(), failed: false, message: 'Start requested' } };
    this.state.set(id, st);

    try {
      const child = spawn('/bin/sh', ['-c', app.start], {
        cwd: app.cwd || undefined,
        detached: true, // outlives the monitor if it restarts
        stdio: ['ignore', fd, fd],
      });
      child.once('error', (err) => {
        st.lastStart = { at: Date.now(), failed: true, message: `Could not run command: ${err.message}` };
      });
      child.once('exit', (code, signal) => {
        // Commands like `open -a` exit right away; a non-zero exit means the launch itself failed.
        if (code !== 0) {
          st.lastStart = {
            at: Date.now(),
            failed: true,
            message: `Start command exited with ${signal ? `signal ${signal}` : `code ${code}`} (see data/logs/${app.id}.log)`,
          };
        } else {
          st.lastStart = { at: Date.now(), failed: false, message: 'Start command finished' };
        }
      });
      child.unref();
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, code: 202 };
  }
}

export { AppManager };
