import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// The subject is only a label: browsers match the alternative names. Putting the machine's hostname here made
// certificate creation fail outright on machines with a very long (over 64 characters), empty or odd hostname.
const SUBJECT = '/CN=Server Monitor';

// A hostname we're willing to put in a certificate: letters, digits and hyphens in dot-separated labels of at most
// 63 characters, 253 in all. Anything else (empty, spaces, slashes, underscores...) is left out rather than
// breaking certificate creation.
const DNS_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const DNS_NAME = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})*$`);
const validDnsName = (name: unknown): boolean => typeof name === 'string' && name.length <= 253 && DNS_NAME.test(name);

// What may be asked for as an extra name: a host name or an IP address, tidied (trimmed, host names in lower case).
// Returns null for anything that couldn't go in a certificate.
function tidyName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (net.isIP(trimmed)) return trimmed;
  return validDnsName(trimmed) ? trimmed.toLowerCase() : null;
}

function subjectAltNames(
  extra: string[] = [],
  { hostname = os.hostname(), interfaces = os.networkInterfaces() }: { hostname?: string; interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]> } = {},
): string {
  const names = new Set(['localhost', '127.0.0.1', '::1']);
  if (validDnsName(hostname)) names.add(hostname);
  for (const addrs of Object.values(interfaces)) {
    for (const a of addrs || []) if (!a.internal && a.family === 'IPv4' && net.isIPv4(a.address)) names.add(a.address);
  }
  for (const name of extra) {
    const tidy = tidyName(name);
    if (tidy) names.add(tidy);
    else console.warn(`Ignoring server.tls.altNames entry ${JSON.stringify(name)}: not a valid host name or IP address`);
  }
  return [...names].map((n) => (net.isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(',');
}

function generate({ cert, key, altNames, hostname, openssl }: { cert: string; key: string; altNames: string[]; hostname?: string; openssl: string }): void {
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
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer | string };
    const said = String(e.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
    const why = e.code === 'ENOENT' ? `"${openssl}" was not found` : said || e.message;
    throw new Error(`Could not create the dashboard's certificate (${openssl} failed: ${why})`);
  }
}

export interface Tls {
  cert: Buffer;
  key: Buffer;
  selfSigned: boolean;
}

// The extra names the certificate on disk doesn't cover yet (it was made before they were asked for). A certificate
// that can't be read counts as covering everything, so a damaged file is reported by the server, not silently replaced.
function missingNames(certPem: Buffer, extra: string[]): string[] {
  let cert: crypto.X509Certificate;
  try { cert = new crypto.X509Certificate(certPem); } catch { return []; }
  return extra
    .map(tidyName)
    .filter((name): name is string => name !== null)
    .filter((name) => (net.isIP(name) ? cert.checkIP(name) : cert.checkHost(name, { subject: 'never' })) === undefined);
}

// Uses the user's own cert/key if configured, otherwise creates a self-signed one: once, and again whenever
// `altNames` asks for a name the existing one lacks (so adding your domain to the settings is all it takes).
// `options` exists for tests: { hostname, openssl }.
function loadTlsCredentials(
  { certFile, keyFile, altNames }: { certFile: string | null; keyFile: string | null; altNames: string[] },
  dataDir: string,
  options: { hostname?: string; openssl?: string } = {},
): Tls {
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
  const exists = fs.existsSync(cert) && fs.existsSync(key);
  const missing = exists ? missingNames(fs.readFileSync(cert), altNames) : [];
  if (!exists || missing.length) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    generate({ cert, key, altNames, hostname: options.hostname, openssl: options.openssl || 'openssl' });
    fs.chmodSync(key, 0o600);
    console.log(exists
      ? `Made a new self-signed certificate in ${dir}, now also for ${missing.join(', ')}`
      : `Generated self-signed certificate in ${dir}`);
  }
  return { cert: fs.readFileSync(cert), key: fs.readFileSync(key), selfSigned: true };
}

export { loadTlsCredentials, subjectAltNames, tidyName, validDnsName };
