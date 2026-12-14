import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import type { Check } from './config.ts';

const DEFAULT_TIMEOUT_MS = 3000;

export interface CheckResult {
  online: boolean;
  detail: string;
}

function checkPort({ host, port }: { host: string; port: number }, timeoutMs: number): Promise<CheckResult> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (online: boolean, detail: string) => {
      socket.destroy();
      resolve({ online, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true, `port ${port} accepting connections`));
    socket.once('timeout', () => done(false, `port ${port} timed out`));
    socket.once('error', (err: NodeJS.ErrnoException) => done(false, `port ${port}: ${err.code || err.message}`));
  });
}

function checkHttp({ url, expectStatus, insecure }: { url: string; expectStatus?: number; insecure?: boolean }, timeoutMs: number): Promise<CheckResult> {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(
      url,
      { timeout: timeoutMs, rejectUnauthorized: !insecure, headers: { 'user-agent': 'server-monitor' } },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        const ok = expectStatus === undefined ? status < 400 : status === expectStatus;
        resolve({ online: ok, detail: `HTTP ${status}` });
      },
    );
    req.once('timeout', () => {
      req.destroy();
      resolve({ online: false, detail: 'HTTP request timed out' });
    });
    req.once('error', (err: NodeJS.ErrnoException) => resolve({ online: false, detail: `HTTP: ${err.code || err.message}` }));
  });
}

// Health checks that don't need the process table (process checks are handled in apps.ts).
async function runCheck(check: Exclude<Check, { type: 'process' }>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CheckResult> {
  switch (check.type) {
    case 'port':
      return checkPort(check, timeoutMs);
    case 'http':
      return checkHttp(check, timeoutMs);
    default:
      return { online: false, detail: `unknown check type ${(check as { type: string }).type}` };
  }
}

export { runCheck };
