'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { normalize } = require('../src/config');
const { hashPassword } = require('../src/auth');
const { loadTlsCredentials } = require('../src/cert');
const { createServer } = require('../src/server');

function request(port, method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      {
        host: '127.0.0.1', port, method, path: urlPath, rejectUnauthorized: false,
        headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test('end to end: auth, CSRF, lockout, start', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const appPort = await freePort();
  const config = normalize({
    server: { dataDir },
    apps: [
      {
        id: 'echo',
        name: 'Echo',
        check: { type: 'port', port: appPort },
        // starts a tiny TCP listener that exits on its own after a while
        start: `node -e "require('net').createServer().listen(${appPort},'127.0.0.1');setTimeout(()=>process.exit(),15000)"`,
      },
      { id: 'nostart', name: 'No start', check: { type: 'port', port: await freePort() } },
    ],
  }, dataDir);
  const user = { username: 'mia', passwordHash: await hashPassword('a-long-test-password') };
  const server = createServer({ config, user, tls: loadTlsCredentials(config.server.tls, dataDir) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();

  // static page is public and carries security headers; API is not
  const page = await request(port, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(page.headers['strict-transport-security'], undefined); // self-signed
  assert.equal((await request(port, 'GET', '/api/apps')).status, 401);
  assert.equal((await request(port, 'GET', '/../config.json')).status, 404);

  // bad credentials
  const bad = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: 'nope' } });
  assert.equal(bad.status, 401);
  assert.equal((await request(port, 'POST', '/api/login', { body: { username: 'x', password: 'a-long-test-password' } })).status, 401);
  // cross-origin login attempt rejected
  const xo = await request(port, 'POST', '/api/login', {
    body: { username: 'mia', password: 'a-long-test-password' },
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(xo.status, 403);

  // good login
  const login = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: 'a-long-test-password' } });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0];
  assert.match(cookie, /^__Host-session=.+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  const auth = { Cookie: cookie.split(';')[0] };
  const csrf = login.json.csrf;

  const list = await request(port, 'GET', '/api/apps', { headers: auth });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.apps.map((a) => [a.id, a.status, a.canStart]), [['echo', 'offline', true], ['nostart', 'offline', false]]);

  // start requires CSRF token
  assert.equal((await request(port, 'POST', '/api/apps/echo/start', { body: {}, headers: auth })).status, 403);
  assert.equal((await request(port, 'POST', '/api/apps/echo/start', { body: {}, headers: { ...auth, 'X-CSRF-Token': 'wrong' } })).status, 403);
  const withCsrf = { ...auth, 'X-CSRF-Token': csrf };
  assert.equal((await request(port, 'POST', '/api/apps/nostart/start', { body: {}, headers: withCsrf })).status, 400);
  assert.equal((await request(port, 'POST', '/api/apps/missing/start', { body: {}, headers: withCsrf })).status, 404);

  // real start
  assert.equal((await request(port, 'POST', '/api/apps/echo/start', { body: {}, headers: withCsrf })).status, 202);
  let online = false;
  for (let i = 0; i < 40 && !online; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const apps = (await request(port, 'GET', '/api/apps', { headers: auth })).json.apps;
    online = apps[0].status === 'online';
  }
  assert.ok(online, 'app should come online after start');
  assert.equal((await request(port, 'POST', '/api/apps/echo/start', { body: {}, headers: withCsrf })).status, 409);

  // logout invalidates the session
  assert.equal((await request(port, 'POST', '/api/logout', { body: {}, headers: withCsrf })).status, 200);
  assert.equal((await request(port, 'GET', '/api/apps', { headers: auth })).status, 401);

  // lockout after repeated failures (even correct password is refused while locked)
  let last;
  for (let i = 0; i < 6; i++) {
    last = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: 'wrong' } });
  }
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers['retry-after']) > 0);
  const locked = await request(port, 'POST', '/api/login', { body: { username: 'mia', password: 'a-long-test-password' } });
  assert.equal(locked.status, 429);
});
