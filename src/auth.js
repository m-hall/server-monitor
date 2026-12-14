'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 64 };
const SCRYPT_MAXMEM = 128 * SCRYPT.N * SCRYPT.r * 2;
const MIN_PASSWORD_LENGTH = 12;

function scrypt(password, salt, { N, r, p, keylen }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

// Stored format: scrypt$N$r$p$saltBase64$hashBase64
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    keylen: expected.length,
  });
  return crypto.timingSafeEqual(key, expected);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function usersFile(dataDir) {
  return path.join(dataDir, 'users.json');
}

function loadUser(dataDir) {
  try {
    const user = JSON.parse(fs.readFileSync(usersFile(dataDir), 'utf8'));
    if (typeof user.username === 'string' && typeof user.passwordHash === 'string') return user;
  } catch {
    // fall through
  }
  return null;
}

function saveUser(dataDir, username, passwordHash) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const file = usersFile(dataDir);
  fs.writeFileSync(file, JSON.stringify({ username, passwordHash }, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

// Verifies credentials in roughly constant time whether or not the username is right.
class Authenticator {
  constructor(user) {
    this.user = user;
    this.dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));
  }

  async check(username, password) {
    const userOk = safeEqual(username, this.user.username);
    const passOk = await verifyPassword(password, userOk ? this.user.passwordHash : await this.dummyHash);
    return userOk && passOk;
  }
}

class SessionStore {
  constructor(ttlMs) {
    this.ttlMs = ttlMs;
    this.sessions = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  create(username) {
    const token = crypto.randomBytes(32).toString('base64url');
    const csrf = crypto.randomBytes(16).toString('base64url');
    this.sessions.set(token, { username, csrf, expires: Date.now() + this.ttlMs });
    return { token, csrf };
  }

  get(token) {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expires < Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    session.expires = Date.now() + this.ttlMs; // sliding expiry
    return session;
  }

  destroy(token) {
    this.sessions.delete(token);
  }

  sweep() {
    const now = Date.now();
    for (const [token, s] of this.sessions) if (s.expires < now) this.sessions.delete(token);
  }
}

// Per-IP lockout: the 5th failed attempt locks that IP out for 30s, doubling per further failure up to 15 min.
class LoginThrottle {
  constructor({ freeTries = 5, baseMs = 30_000, maxMs = 15 * 60_000 } = {}) {
    Object.assign(this, { freeTries, baseMs, maxMs });
    this.entries = new Map();
  }

  retryAfterMs(ip) {
    const e = this.entries.get(ip);
    if (!e) return 0;
    return Math.max(0, e.until - Date.now());
  }

  fail(ip) {
    const e = this.entries.get(ip) || { count: 0, until: 0 };
    e.count += 1;
    if (e.count >= this.freeTries) {
      const lock = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(e.count - this.freeTries, 20));
      e.until = Date.now() + lock;
    }
    e.last = Date.now();
    this.entries.set(ip, e);
    if (this.entries.size > 10_000) this.prune();
  }

  succeed(ip) {
    this.entries.delete(ip);
  }

  prune() {
    const cutoff = Date.now() - this.maxMs * 2;
    for (const [ip, e] of this.entries) if (e.last < cutoff) this.entries.delete(ip);
  }
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  hashPassword,
  verifyPassword,
  loadUser,
  saveUser,
  Authenticator,
  SessionStore,
  LoginThrottle,
};
