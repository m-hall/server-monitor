'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runCheck } = require('./checks');

const CACHE_MS = 2000;

class AppManager {
  constructor(apps, dataDir) {
    this.apps = new Map(apps.map((a) => [a.id, a]));
    this.logDir = path.join(dataDir, 'logs');
    this.state = new Map(); // id -> { startedAt, lastStart }
    this.cache = null; // { at, promise }
  }

  has(id) {
    return this.apps.has(id);
  }

  async status() {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.promise;
    const promise = Promise.all([...this.apps.values()].map((app) => this.statusOf(app)));
    this.cache = { at: Date.now(), promise };
    return promise;
  }

  async statusOf(app) {
    const { online, detail } = await runCheck(app.check);
    const st = this.state.get(app.id) || {};
    const starting =
      !online && st.startedAt && Date.now() - st.startedAt < app.startGraceSeconds * 1000 && !st.lastStart?.failed;
    return {
      id: app.id,
      name: app.name,
      description: app.description,
      status: online ? 'online' : starting ? 'starting' : 'offline',
      detail,
      canStart: Boolean(app.start),
      lastStart: st.lastStart || null,
      checkedAt: Date.now(),
    };
  }

  // Runs the configured start command. Only the app id comes from the client; the command is
  // always the one in config.json.
  async start(id) {
    const app = this.apps.get(id);
    if (!app) return { ok: false, code: 404, error: 'Unknown app' };
    if (!app.start) return { ok: false, code: 400, error: 'No start command configured for this app' };

    this.cache = null;
    const current = await this.statusOf(app);
    if (current.status === 'online') return { ok: false, code: 409, error: 'Already online' };
    if (current.status === 'starting') return { ok: false, code: 409, error: 'Already starting' };

    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(this.logDir, `${app.id}.log`);
    const fd = fs.openSync(logPath, 'a', 0o600);
    fs.writeSync(fd, `\n--- ${new Date().toISOString()} starting: ${app.start}\n`);

    const st = { startedAt: Date.now(), lastStart: { at: Date.now(), failed: false, message: 'Start requested' } };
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

module.exports = { AppManager };
