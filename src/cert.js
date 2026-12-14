'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');

// The subject is only a label: browsers match the alternative names. Putting the machine's hostname here made
// certificate creation fail outright on machines with a very long (over 64 characters), empty or odd hostname.
const SUBJECT = '/CN=Server Monitor';

// A hostname we're willing to put in a certificate: letters, digits and hyphens in dot-separated labels of at most
// 63 characters, 253 in all. Anything else (empty, spaces, slashes, underscores...) is left out rather than
// breaking certificate creation.
const DNS_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const DNS_NAME = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})*$`);
const validDnsName = (name) => typeof name === 'string' && name.length <= 253 && DNS_NAME.test(name);

function subjectAltNames(extra = [], { hostname = os.hostname(), interfaces = os.networkInterfaces() } = {}) {
  const names = new Set(['localhost', '127.0.0.1', '::1']);
  if (validDnsName(hostname)) names.add(hostname);
  for (const addrs of Object.values(interfaces)) {
    for (const a of addrs || []) if (!a.internal && a.family === 'IPv4' && net.isIPv4(a.address)) names.add(a.address);
  }
  for (const name of extra) {
    if (net.isIP(name) || validDnsName(name)) names.add(name);
    else console.warn(`Ignoring server.tls.altNames entry ${JSON.stringify(name)}: not a valid host name or IP address`);
  }
  return [...names].map((n) => (net.isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(',');
}

function generate({ cert, key, altNames, hostname, openssl }) {
  try {
    execFileSync(
      openssl,
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', key, '-out', cert, '-days', '825',
        '-subj', SUBJECT,
        '-addext', `subjectAltName=${subjectAltNames(altNames, hostname === undefined ? {} : { hostname })}`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } catch (err) {
    // Say what openssl said: a bare "exit status 1" is impossible to diagnose from a log.
    const said = String(err.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
    const why = err.code === 'ENOENT' ? `"${openssl}" was not found` : said || err.message;
    throw new Error(`Could not create the dashboard's certificate (${openssl} failed: ${why})`);
  }
}

// Uses the user's own cert/key if configured, otherwise creates (once) a self-signed one.
// `options` exists for tests: { hostname, openssl }.
function loadTlsCredentials({ certFile, keyFile, altNames }, dataDir, options = {}) {
  if (certFile && keyFile) {
    return {
      cert: fs.readFileSync(certFile),
      key: fs.readFileSync(keyFile),
      selfSigned: false,
    };
  }

  const dir = path.join(dataDir, 'tls');
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  if (!fs.existsSync(cert) || !fs.existsSync(key)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    generate({ cert, key, altNames, hostname: options.hostname, openssl: options.openssl || 'openssl' });
    fs.chmodSync(key, 0o600);
    console.log(`Generated self-signed certificate in ${dir}`);
  }
  return { cert: fs.readFileSync(cert), key: fs.readFileSync(key), selfSigned: true };
}

module.exports = { loadTlsCredentials, subjectAltNames, validDnsName };
