import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadTlsCredentials, subjectAltNames, validDnsName } from '../src/cert.ts';

const tmpdir = (t: TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cert-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const noInterfaces = {};
const empty = { certFile: null, keyFile: null, altNames: [] };

test('which host names may go into the certificate', () => {
  for (const ok of ['localhost', 'mia-pro5.local', 'Mac-1781445128759.local', 'a', 'a.b.c', 'x'.repeat(63), `${'a'.repeat(63)}.${'b'.repeat(63)}`]) {
    assert.equal(validDnsName(ok), true, ok);
  }
  for (const bad of ['', 'ci/host', "Mia's Mac", 'under_score', 'has space', '-leading.hyphen', 'trailing-.hyphen', 'a..b', '.leading', 'x'.repeat(64), `${'a'.repeat(63)}.`.repeat(5), 'host=1', 'münchen.local', undefined, null, 42]) {
    assert.equal(validDnsName(bad), false, String(bad));
  }
});

test('subject alternative names: what is included and what is left out', () => {
  const interfaces = {
    lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }, { family: 'IPv6', address: '::1', internal: true }],
    en0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }, { family: 'IPv6', address: 'fe80::1%en0', internal: false }],
  };
  // only the fields the code looks at
  const names = (hostname: string, extra: string[] = []) => subjectAltNames(extra, { hostname, interfaces: interfaces as never }).split(',');

  assert.deepEqual(names('mia-pro5.local'), ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1', 'DNS:mia-pro5.local', 'IP:192.168.1.20']);
  // a bad hostname is simply left out (and never breaks creation); the essentials are always there
  for (const bad of ['', 'ci/host', 'x'.repeat(140), "Mia's Mac"]) {
    assert.deepEqual(names(bad), ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1', 'IP:192.168.1.20'], JSON.stringify(bad));
  }
  // user-supplied extras: valid ones in, invalid ones skipped with a warning
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (m: string) => warnings.push(m);
  try {
    assert.deepEqual(names('h.local', ['dashboard.example.com', '10.0.0.5', 'bad name', '']).slice(-2), ['DNS:dashboard.example.com', 'IP:10.0.0.5']);
  } finally { console.warn = realWarn; }
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /bad name/);
});

// the regression: certificate creation used to fail outright for these on every openssl, so the server never started
for (const [label, hostname] of [
  ['an ordinary hostname', 'mia-pro5.local'],
  ['a 140 character hostname', 'runner-'.repeat(20)],
  ['an empty hostname', ''],
  ['a hostname with a slash', 'ci/host'],
  ['a hostname with an apostrophe and a space', "Mia's Mac"],
  ['a hostname with an underscore', 'build_agent_7'],
]) {
  test(`creates a working certificate with ${label}`, (t) => {
    const dir = tmpdir(t);
    const realLog = console.log;
    console.log = () => {};
    let creds!: ReturnType<typeof loadTlsCredentials>;
    try { creds = loadTlsCredentials(empty, dir, { hostname }); } finally { console.log = realLog; }

    assert.equal(creds.selfSigned, true);
    const cert = new crypto.X509Certificate(creds.cert);
    assert.equal(cert.subject, 'CN=Server Monitor');
    assert.equal(cert.checkHost('localhost'), 'localhost', 'valid for https://localhost');
    assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1', 'valid for https://127.0.0.1');
    assert.ok(new Date(cert.validTo).getTime() - Date.now() > 800 * 24 * 3600 * 1000, 'valid for over two years');
    if (/^[A-Za-z0-9.-]+$/.test(hostname) && hostname.length <= 63 && hostname) assert.equal(cert.checkHost(hostname), hostname);
    // and it's genuinely usable: the private key matches the certificate
    assert.ok(cert.checkPrivateKey(crypto.createPrivateKey(creds.key)));
    assert.equal(fs.statSync(path.join(dir, 'tls', 'key.pem')).mode & 0o777, 0o600);
  });
}

test('reuses an existing certificate instead of making a new one', (t) => {
  const dir = tmpdir(t);
  const realLog = console.log;
  console.log = () => {};
  try {
    const first = loadTlsCredentials(empty, dir, {});
    // a broken openssl would fail if it were called again
    const second = loadTlsCredentials(empty, dir, { openssl: '/nonexistent/openssl' });
    assert.equal(second.cert.compare(first.cert), 0);
  } finally { console.log = realLog; }
});

test('when openssl fails, the error says what openssl said', (t) => {
  const dir = tmpdir(t);
  const fake = path.join(dir, 'fake-openssl');
  fs.writeFileSync(fake, '#!/bin/sh\necho "Generating a key" >&2\necho "req: Unknown option: -nodes" >&2\necho "req: use -help for summary" >&2\nexit 1\n', { mode: 0o755 });
  assert.throws(
    () => loadTlsCredentials(empty, path.join(dir, 'data'), { openssl: fake }),
    (err: Error) => /Could not create the dashboard's certificate/.test(err.message)
      && err.message.includes('req: Unknown option: -nodes')
      && err.message.includes('req: use -help for summary'),
  );
  assert.throws(
    () => loadTlsCredentials(empty, path.join(dir, 'data2'), { openssl: '/nonexistent/openssl' }),
    /"\/nonexistent\/openssl" was not found/,
  );
});

test('a certificate you supply yourself is used as is', (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'c.pem'), 'CERT');
  fs.writeFileSync(path.join(dir, 'k.pem'), 'KEY');
  const creds = loadTlsCredentials({ certFile: path.join(dir, 'c.pem'), keyFile: path.join(dir, 'k.pem'), altNames: [] }, dir);
  assert.equal(creds.selfSigned, false);
  assert.equal(creds.cert.toString(), 'CERT');
});

// the point of server.tls.altNames: asking for your domain makes a certificate that is valid for it
test('a name added later gets a new certificate; names it already has do not', (t) => {
  const dir = tmpdir(t);
  const realLog = console.log;
  const logged: string[] = [];
  console.log = (m: string) => logged.push(m);
  let first!: ReturnType<typeof loadTlsCredentials>;
  let again!: ReturnType<typeof loadTlsCredentials>;
  let added!: ReturnType<typeof loadTlsCredentials>;
  try {
    first = loadTlsCredentials(empty, dir, {});
    assert.equal(new crypto.X509Certificate(first.cert).checkHost('your.domain.com'), undefined);

    added = loadTlsCredentials({ ...empty, altNames: ['Your.Domain.com', '10.0.0.5'] }, dir, {});
    const cert = new crypto.X509Certificate(added.cert);
    assert.equal(cert.checkHost('your.domain.com'), 'your.domain.com');
    assert.equal(cert.checkIP('10.0.0.5'), '10.0.0.5');
    assert.equal(cert.checkHost('localhost'), 'localhost', 'the usual names stay');
    assert.ok(cert.checkPrivateKey(crypto.createPrivateKey(added.key)), 'the key was replaced with the certificate');
    assert.equal(fs.statSync(path.join(dir, 'tls', 'key.pem')).mode & 0o777, 0o600);
    assert.notEqual(added.cert.compare(first.cert), 0);
    assert.ok(logged.some((m) => /now also for your\.domain\.com, 10\.0\.0\.5/.test(m)));

    // asking again for the same names (or fewer, or ones that can't be used) leaves it alone
    for (const names of [['your.domain.com', '10.0.0.5'], ['your.domain.com'], [], ['bad name', '']]) {
      again = loadTlsCredentials({ ...empty, altNames: names }, dir, { openssl: '/nonexistent/openssl' });
      assert.equal(again.cert.compare(added.cert), 0, JSON.stringify(names));
    }
  } finally { console.log = realLog; }
});

test('a certificate that cannot be read is left for the server to report, not replaced', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'tls'));
  fs.writeFileSync(path.join(dir, 'tls', 'cert.pem'), 'not a certificate');
  fs.writeFileSync(path.join(dir, 'tls', 'key.pem'), 'not a key');
  const creds = loadTlsCredentials({ ...empty, altNames: ['your.domain.com'] }, dir, { openssl: '/nonexistent/openssl' });
  assert.equal(creds.cert.toString(), 'not a certificate');
});
