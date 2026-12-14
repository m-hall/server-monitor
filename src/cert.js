'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');

function subjectAltNames(extra) {
  const names = new Set(['localhost', os.hostname(), '127.0.0.1', '::1']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (!a.internal && a.family === 'IPv4') names.add(a.address);
  }
  for (const n of extra) names.add(n);
  return [...names].map((n) => (net.isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(',');
}

// Uses the user's own cert/key if configured, otherwise creates (once) a self-signed one.
function loadTlsCredentials({ certFile, keyFile, altNames }, dataDir) {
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
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', key, '-out', cert, '-days', '825',
        '-subj', `/CN=${os.hostname()}`,
        '-addext', `subjectAltName=${subjectAltNames(altNames)}`,
      ],
      { stdio: 'ignore' },
    );
    fs.chmodSync(key, 0o600);
    console.log(`Generated self-signed certificate in ${dir}`);
  }
  return { cert: fs.readFileSync(cert), key: fs.readFileSync(key), selfSigned: true };
}

module.exports = { loadTlsCredentials };
