'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function fail(msg) {
  throw new Error(`config: ${msg}`);
}

function isPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function validateCheck(check, where) {
  if (!check || typeof check !== 'object') fail(`${where}.check must be an object`);
  switch (check.type) {
    case 'port':
      if (!isPort(check.port)) fail(`${where}.check.port must be 1-65535`);
      return { type: 'port', host: check.host || '127.0.0.1', port: check.port };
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
      if (typeof check.name === 'string' && check.name) {
        return { type: 'process', name: check.name };
      }
      if (typeof check.pattern === 'string' && check.pattern) {
        return { type: 'process', pattern: check.pattern };
      }
      return fail(`${where}.check needs "name" (exact process name) or "pattern"`);
    default:
      return fail(`${where}.check.type must be "port", "http" or "process"`);
  }
}

function validateApp(app, i, seen) {
  const where = `apps[${i}]`;
  if (!app || typeof app !== 'object') fail(`${where} must be an object`);
  if (typeof app.id !== 'string' || !ID_RE.test(app.id)) {
    fail(`${where}.id must match ${ID_RE} (lowercase letters, digits, - and _)`);
  }
  if (seen.has(app.id)) fail(`${where}.id "${app.id}" is duplicated`);
  seen.add(app.id);
  if (typeof app.name !== 'string' || !app.name) fail(`${where}.name is required`);
  if (app.start !== undefined && (typeof app.start !== 'string' || !app.start.trim())) {
    fail(`${where}.start must be a non-empty shell command`);
  }
  return {
    id: app.id,
    name: app.name,
    description: typeof app.description === 'string' ? app.description : '',
    check: validateCheck(app.check, where),
    start: app.start ? app.start.trim() : null,
    cwd: typeof app.cwd === 'string' ? app.cwd : null,
    startGraceSeconds: Number.isFinite(app.startGraceSeconds) ? app.startGraceSeconds : 30,
  };
}

function normalize(raw, baseDir = ROOT) {
  if (!raw || typeof raw !== 'object') fail('top level must be an object');
  const server = raw.server || {};
  const tls = server.tls || {};
  const port = server.port === undefined ? 8443 : server.port;
  if (!isPort(port)) fail('server.port must be 1-65535');
  if (!Array.isArray(raw.apps)) fail('"apps" must be an array');

  const resolve = (p) => (p ? path.resolve(baseDir, p) : null);
  const seen = new Set();
  return {
    server: {
      host: server.host || '0.0.0.0',
      port,
      sessionHours: Number.isFinite(server.sessionHours) ? server.sessionHours : 12,
      dataDir: resolve(server.dataDir || 'data'),
      tls: {
        certFile: resolve(tls.cert),
        keyFile: resolve(tls.key),
        altNames: Array.isArray(tls.altNames) ? tls.altNames.map(String) : [],
      },
    },
    apps: raw.apps.map((app, i) => validateApp(app, i, seen)),
  };
}

function loadConfig(file = path.join(ROOT, 'config.json')) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`config: cannot read ${file}: ${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`config: ${file} is not valid JSON: ${err.message}`);
  }
  return normalize(raw, path.dirname(file));
}

module.exports = { loadConfig, normalize, ROOT };
