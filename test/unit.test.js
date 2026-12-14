'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { normalize } = require('../src/config');
const { runCheck } = require('../src/checks');
const { hashPassword, verifyPassword, LoginThrottle, SessionStore } = require('../src/auth');

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

test('config rejects bad input', () => {
  const app = { id: 'a', name: 'A', check: { type: 'port', port: 80 } };
  assert.throws(() => normalize({ apps: [{ ...app, id: 'Bad ID' }] }), /id must match/);
  assert.throws(() => normalize({ apps: [app, app] }), /duplicated/);
  assert.throws(() => normalize({ apps: [{ ...app, check: { type: 'port', port: 99999 } }] }), /port/);
  assert.throws(() => normalize({ apps: [{ ...app, check: { type: 'nope' } }] }), /check.type/);
  assert.throws(() => normalize({ apps: [{ ...app, start: '' }] }), /start/);
  assert.equal(normalize({ apps: [app] }).apps[0].start, null);
});

test('port check', async () => {
  const server = net.createServer((s) => s.end());
  const port = await listen(server);
  assert.equal((await runCheck({ type: 'port', host: '127.0.0.1', port })).online, true);
  server.close();
  await new Promise((r) => server.once('close', r));
  assert.equal((await runCheck({ type: 'port', host: '127.0.0.1', port })).online, false);
});

test('http check honours status', async () => {
  const server = http.createServer((req, res) => res.writeHead(req.url === '/ok' ? 200 : 500).end());
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await runCheck({ type: 'http', url: `${base}/ok` })).online, true);
  assert.equal((await runCheck({ type: 'http', url: `${base}/bad` })).online, false);
  assert.equal((await runCheck({ type: 'http', url: `${base}/bad`, expectStatus: 500 })).online, true);
  server.close();
});

test('process check', async () => {
  const child = require('node:child_process').spawn('sleep', ['30']);
  try {
    assert.equal((await runCheck({ type: 'process', name: 'sleep' })).online, true);
    assert.equal((await runCheck({ type: 'process', pattern: 'sleep 30' })).online, true);
  } finally {
    child.kill();
  }
  assert.equal((await runCheck({ type: 'process', name: 'definitely-not-running-xyz' })).online, false);
});

test('password hashing', async () => {
  const hash = await hashPassword('correct horse battery');
  assert.equal(await verifyPassword('correct horse battery', hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('login throttle locks out after free tries', () => {
  const t = new LoginThrottle({ freeTries: 2, baseMs: 1000 });
  t.fail('1.1.1.1');
  assert.equal(t.retryAfterMs('1.1.1.1'), 0);
  t.fail('1.1.1.1');
  assert.ok(t.retryAfterMs('1.1.1.1') > 0);
  assert.equal(t.retryAfterMs('2.2.2.2'), 0);
  t.succeed('1.1.1.1');
  assert.equal(t.retryAfterMs('1.1.1.1'), 0);
});

test('sessions expire', () => {
  const store = new SessionStore(-1);
  const { token } = store.create('u');
  assert.equal(store.get(token), null);
  clearInterval(store.sweeper);
});
