'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KILL_SCOPES = ['any', 'apps', 'off'];
const DEFAULT_GRACE_SECONDS = 30;
// How often each kind of client asks for fresh statuses, in seconds. Changed live from the dashboard's settings.
const DEFAULT_POLLING = { dashboardSeconds: 5, menuBarSeconds: 3 };

function fail(msg) {
  throw new Error(`config: ${msg}`);
}

function isPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');

function validateMatcher(m, where, { required }) {
  if (m === undefined || m === null) {
    if (required) fail(`${where} is required`);
    return null;
  }
  if (typeof m !== 'object') fail(`${where} must be an object`);
  if (str(m.name)) return { name: str(m.name) };
  if (str(m.pattern)) return { pattern: str(m.pattern) };
  return fail(`${where} needs "name" (exact process name) or "pattern" (text in the command line)`);
}

function validateCheck(check, where) {
  if (!check || typeof check !== 'object') fail(`${where}.check must be an object`);
  switch (check.type) {
    case 'port':
      if (!isPort(check.port)) fail(`${where}.check.port must be 1-65535`);
      return { type: 'port', host: str(check.host) || '127.0.0.1', port: check.port };
    case 'http': {
      let url;
      try {
        url = new URL(check.url);
      } catch {
        fail(`${where}.check.url is not a valid URL`);
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        fail(`${where}.check.url must be http or https`);
      }
      if (check.expectStatus !== undefined && !Number.isInteger(check.expectStatus)) {
        fail(`${where}.check.expectStatus must be an integer`);
      }
      return {
        type: 'http',
        url: url.href,
        expectStatus: check.expectStatus,
        insecure: check.insecure === true,
      };
    }
    case 'process':
      return { type: 'process', ...validateMatcher(check, `${where}.check`, { required: true }) };
    default:
      return fail(`${where}.check.type must be "port", "http" or "process"`);
  }
}

function validateApp(app, where, seen) {
  if (!app || typeof app !== 'object') fail(`${where} must be an object`);
  if (typeof app.id !== 'string' || !ID_RE.test(app.id)) {
    fail(`${where}.id must be lowercase letters, digits, "-" or "_" (max 64, not starting with - or _)`);
  }
  if (seen.has(app.id)) fail(`${where}.id "${app.id}" is duplicated`);
  seen.add(app.id);
  if (!str(app.name)) fail(`${where}.name is required`);
  if (app.start !== undefined && app.start !== null && typeof app.start !== 'string') {
    fail(`${where}.start must be a shell command`);
  }
  const grace = app.startGraceSeconds === undefined ? DEFAULT_GRACE_SECONDS : app.startGraceSeconds;
  if (!Number.isFinite(grace) || grace < 0 || grace > 3600) fail(`${where}.startGraceSeconds must be 0-3600`);

  if (app.affectsStatus !== undefined && typeof app.affectsStatus !== 'boolean') fail(`${where}.affectsStatus must be true or false`);

  const check = validateCheck(app.check, where);
  return {
    id: app.id,
    name: str(app.name),
    description: str(app.description),
    check,
    // Only needed for port/http checks; a process check already identifies the process.
    process: check.type === 'process' ? null : validateMatcher(app.process, `${where}.process`, { required: false }),
    start: str(app.start) || null,
    cwd: str(app.cwd) || null,
    startGraceSeconds: grace,
    // true: checked in the background and counted in the menu bar icon. false: checked only when the dashboard
    // asks (that is, while it's open), and left out of the menu bar.
    affectsStatus: app.affectsStatus !== false,
  };
}

// Normalized app -> the compact JSON that is written to config.json.
function serializeApp(app) {
  const out = { id: app.id, name: app.name };
  if (app.description) out.description = app.description;
  const { type, expectStatus, insecure, ...rest } = app.check;
  out.check = { type, ...rest };
  if (expectStatus !== undefined) out.check.expectStatus = expectStatus;
  if (insecure) out.check.insecure = true;
  if (app.process) out.process = app.process;
  if (app.start) out.start = app.start;
  if (app.cwd) out.cwd = app.cwd;
  if (app.startGraceSeconds !== DEFAULT_GRACE_SECONDS) out.startGraceSeconds = app.startGraceSeconds;
  if (!app.affectsStatus) out.affectsStatus = false;
  return out;
}

function validatePolling(polling, where = 'polling') {
  if (polling === undefined || polling === null) return { ...DEFAULT_POLLING };
  if (typeof polling !== 'object' || Array.isArray(polling)) fail(`${where} must be an object`);
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULT_POLLING)) {
    const value = polling[key] === undefined ? fallback : polling[key];
    if (!Number.isInteger(value) || value < 1 || value > 3600) fail(`${where}.${key} must be a whole number of seconds, 1 to 3600`);
    out[key] = value;
  }
  return out;
}

function normalize(raw, baseDir = ROOT) {
  if (!raw || typeof raw !== 'object') fail('top level must be an object');
  const server = raw.server || {};
  const tls = server.tls || {};
  const port = server.port === undefined ? 8443 : server.port;
  if (!isPort(port)) fail('server.port must be 1-65535');
  const killScope = server.killScope === undefined ? 'any' : server.killScope;
  if (!KILL_SCOPES.includes(killScope)) fail(`server.killScope must be one of ${KILL_SCOPES.join(', ')}`);
  if (!Array.isArray(raw.apps)) fail('"apps" must be an array');

  const resolve = (p) => (p ? path.resolve(baseDir, p) : null);
  const seen = new Set();
  return {
    server: {
      host: server.host || '0.0.0.0',
      port,
      sessionHours: Number.isFinite(server.sessionHours) ? server.sessionHours : 12,
      dataDir: resolve(server.dataDir || 'data'),
      // "any": quit any of your processes; "apps": only processes of configured apps; "off": never.
      killScope,
      allowConfigEdit: server.allowConfigEdit !== false,
      tls: {
        certFile: resolve(tls.cert),
        keyFile: resolve(tls.key),
        altNames: Array.isArray(tls.altNames) ? tls.altNames.map(String) : [],
      },
    },
    apps: raw.apps.map((app, i) => validateApp(app, `apps[${i}]`, seen)),
    polling: validatePolling(raw.polling),
  };
}

function readRaw(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`config: cannot read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`config: ${file} is not valid JSON: ${err.message}`);
  }
}

function loadConfig(file = path.join(ROOT, 'config.json')) {
  return normalize(readRaw(file), path.dirname(file));
}

const DEFAULT_RAW = { server: { host: '0.0.0.0', port: 8443 }, apps: [] };

// Holds the live config and persists app edits made from the web UI back to config.json.
class ConfigStore {
  constructor(file = path.join(ROOT, 'config.json')) {
    this.file = file;
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, `${JSON.stringify(DEFAULT_RAW, null, 2)}\n`);
      console.log(`Created ${file}`);
    }
    this.raw = readRaw(file);
    this.config = normalize(this.raw, path.dirname(file));
  }

  get apps() {
    return this.config.apps;
  }

  // Raw (as-stored) app definitions, for pre-filling the editor.
  rawApps() {
    return this.config.apps.map(serializeApp);
  }

  get polling() {
    return this.config.polling;
  }

  // Validates the full candidate config first; nothing changes on disk or in memory if it is invalid.
  write(candidate) {
    const config = normalize(candidate, path.dirname(this.file));
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(candidate, null, 2)}\n`);
    fs.renameSync(tmp, this.file);
    this.raw = candidate;
    this.config = config;
  }

  commit(apps) {
    this.write({ ...this.raw, apps });
  }

  setPolling(input) {
    const polling = validatePolling(input, 'polling');
    this.write({ ...this.raw, polling });
    return polling;
  }

  upsert(id, appInput) {
    if (!appInput || typeof appInput !== 'object') fail('app must be an object');
    if (appInput.id !== id) fail('app.id does not match the URL');
    const candidate = validateApp(appInput, 'app', new Set());
    const apps = this.rawApps();
    const i = apps.findIndex((a) => a.id === id);
    const serialized = serializeApp(candidate);
    if (i >= 0) apps[i] = serialized;
    else apps.push(serialized);
    this.commit(apps);
    return serialized;
  }

  remove(id) {
    const apps = this.rawApps();
    const next = apps.filter((a) => a.id !== id);
    if (next.length === apps.length) return false;
    this.commit(next);
    return true;
  }
}

module.exports = { loadConfig, normalize, serializeApp, ConfigStore, ROOT };
