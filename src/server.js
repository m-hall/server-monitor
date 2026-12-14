'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { Authenticator, SessionStore, LoginThrottle } = require('./auth');
const { AppManager } = require('./apps');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const COOKIE = '__Host-session'; // requires Secure + Path=/ + no Domain
const MAX_BODY = 4096;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function loadStatic() {
  const files = new Map();
  for (const name of fs.readdirSync(PUBLIC_DIR)) {
    const type = TYPES[path.extname(name)];
    if (type) files.set(`/${name}`, { type, body: fs.readFileSync(path.join(PUBLIC_DIR, name)) });
  }
  files.set('/', files.get('/index.html'));
  return files;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function createServer({ config, user, tls }) {
  const statics = loadStatic();
  const auth = new Authenticator(user);
  const sessions = new SessionStore(config.server.sessionHours * 3600_000);
  const throttle = new LoginThrottle();
  const manager = new AppManager(config.apps, config.server.dataDir);
  // HSTS would make a self-signed cert impossible to click through, so only send it with a real one.
  const hsts = !tls.selfSigned;

  function send(res, status, body, extra = {}) {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : body;
    res.writeHead(status, {
      'Content-Type': isJson ? 'application/json; charset=utf-8' : extra.type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; " +
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...(hsts ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
      ...extra.headers,
    });
    res.end(payload);
  }

  function cookieHeader(value, maxAge) {
    return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
  }

  // State-changing requests must be JSON, same-origin, and carry the per-session CSRF token.
  function csrfOk(req, session) {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return false;
    const origin = req.headers.origin;
    if (origin && origin !== `https://${req.headers.host}`) return false;
    return Boolean(session) && req.headers['x-csrf-token'] === session.csrf;
  }

  async function handleApi(req, res, url) {
    const ip = req.socket.remoteAddress;
    const token = parseCookies(req.headers.cookie)[COOKIE];
    const session = sessions.get(token);

    if (req.method === 'POST' && url.pathname === '/api/login') {
      // Login has no session yet, so it can't carry a CSRF token; the Origin/content-type checks and
      // SameSite=Strict cookie cover it, and logging in as the attacker is the only thing a forged request could do.
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        return send(res, 415, { error: 'JSON required' });
      }
      if (req.headers.origin && req.headers.origin !== `https://${req.headers.host}`) {
        return send(res, 403, { error: 'Bad origin' });
      }
      const wait = throttle.retryAfterMs(ip);
      if (wait > 0) {
        return send(res, 429, { error: 'Too many attempts. Try again later.' }, {
          headers: { 'Retry-After': String(Math.ceil(wait / 1000)) },
        });
      }
      const body = await readJson(req);
      const ok =
        typeof body.username === 'string' &&
        typeof body.password === 'string' &&
        body.password.length <= 1024 &&
        (await auth.check(body.username, body.password));
      if (!ok) {
        throttle.fail(ip);
        console.warn(`${new Date().toISOString()} failed login from ${ip}`);
        return send(res, 401, { error: 'Invalid username or password' });
      }
      throttle.succeed(ip);
      const s = sessions.create(user.username);
      console.log(`${new Date().toISOString()} login from ${ip}`);
      return send(res, 200, { username: user.username, csrf: s.csrf }, {
        headers: { 'Set-Cookie': cookieHeader(s.token, config.server.sessionHours * 3600) },
      });
    }

    if (!session) return send(res, 401, { error: 'Not logged in' });

    if (req.method === 'GET' && url.pathname === '/api/me') {
      return send(res, 200, { username: session.username, csrf: session.csrf });
    }
    if (req.method === 'GET' && url.pathname === '/api/apps') {
      return send(res, 200, { apps: await manager.status() });
    }

    // Everything below changes state.
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    if (!csrfOk(req, session)) return send(res, 403, { error: 'Bad request origin or CSRF token' });

    if (url.pathname === '/api/logout') {
      sessions.destroy(token);
      return send(res, 200, { ok: true }, { headers: { 'Set-Cookie': cookieHeader('', 0) } });
    }

    const m = /^\/api\/apps\/([a-z0-9_-]+)\/start$/.exec(url.pathname);
    if (m) {
      const result = await manager.start(m[1]);
      if (result.ok) console.log(`${new Date().toISOString()} start "${m[1]}" requested by ${session.username} from ${ip}`);
      return send(res, result.code, result.ok ? { ok: true } : { error: result.error });
    }
    return send(res, 404, { error: 'Not found' });
  }

  const server = https.createServer(
    { cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' },
    async (req, res) => {
      try {
        const url = new URL(req.url, 'https://placeholder');
        if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
        const file = req.method === 'GET' || req.method === 'HEAD' ? statics.get(url.pathname) : null;
        if (!file) return send(res, 404, 'Not found', { type: 'text/plain; charset=utf-8' });
        return send(res, 200, file.body, { type: file.type });
      } catch (err) {
        const status = err.status || 500;
        if (status === 500) console.error(err);
        if (!res.headersSent) send(res, status, { error: status === 500 ? 'Internal error' : err.message });
      }
    },
  );
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.on('close', () => clearInterval(sessions.sweeper));
  return server;
}

module.exports = { createServer };
