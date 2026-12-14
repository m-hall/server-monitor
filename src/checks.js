'use strict';

const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 3000;

function checkPort({ host, port }, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (online, detail) => {
      socket.destroy();
      resolve({ online, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true, `port ${port} accepting connections`));
    socket.once('timeout', () => done(false, `port ${port} timed out`));
    socket.once('error', (err) => done(false, `port ${port}: ${err.code || err.message}`));
  });
}

function checkHttp({ url, expectStatus, insecure }, timeoutMs) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(
      url,
      { timeout: timeoutMs, rejectUnauthorized: !insecure, headers: { 'user-agent': 'server-monitor' } },
      (res) => {
        res.resume();
        const status = res.statusCode;
        const ok = expectStatus === undefined ? status < 400 : status === expectStatus;
        resolve({ online: ok, detail: `HTTP ${status}` });
      },
    );
    req.once('timeout', () => {
      req.destroy();
      resolve({ online: false, detail: 'HTTP request timed out' });
    });
    req.once('error', (err) => resolve({ online: false, detail: `HTTP: ${err.code || err.message}` }));
  });
}

function checkProcess({ name, pattern }, timeoutMs) {
  const args = name ? ['-x', '--', name] : ['-f', '--', pattern];
  return new Promise((resolve) => {
    execFile('pgrep', args, { timeout: timeoutMs }, (err, stdout) => {
      if (!err) {
        const count = stdout.trim().split('\n').filter(Boolean).length;
        resolve({ online: true, detail: `${count} matching process${count === 1 ? '' : 'es'}` });
      } else if (err.code === 1) {
        resolve({ online: false, detail: 'no matching process' });
      } else {
        resolve({ online: false, detail: `pgrep failed: ${err.message}` });
      }
    });
  });
}

async function runCheck(check, timeoutMs = DEFAULT_TIMEOUT_MS) {
  switch (check.type) {
    case 'port':
      return checkPort(check, timeoutMs);
    case 'http':
      return checkHttp(check, timeoutMs);
    case 'process':
      return checkProcess(check, timeoutMs);
    default:
      return { online: false, detail: `unknown check type ${check.type}` };
  }
}

module.exports = { runCheck };
