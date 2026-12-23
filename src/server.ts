import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import {
  Authenticator, SessionStore, LoginThrottle, hashPassword, saveUser, safeEqual, validateNewLogin,
} from './auth.ts';
import type { Session, User } from './auth.ts';
import type { Dashboard, DiskDrive, DiskDriveStatus, Features, ProcessRow } from './api.ts';
import { AppManager } from './apps.ts';
import type { Tls } from './cert.ts';
import type { ConfigStore } from './config.ts';
import { DiskTable, byPosition } from './disks.ts';
import { summarizeStatus, trackedDisks } from './health.ts';
import { describeDrive } from './limits.ts';
import { ProcessTable, matchesProc } from './procs.ts';
import { SystemMonitor } from './stats.ts';
import type { UpdateManager } from './updates.ts';

// A request body: untrusted, so every field is checked before it is used.
type Json = Record<string, any>;

interface StaticFile {
  type: string;
  body: Buffer | string;
  cache: boolean;
}

interface SendOptions {
  type?: string;
  headers?: http.OutgoingHttpHeaders;
}

export interface MonitorServer extends https.Server {
  manager: AppManager; // used by the local control socket (src/control.ts)
  disks: DiskTable; // so is this
  needsSetup(): boolean;
}

const PUBLIC_DIR = path.resolve(import.meta.dirname, '..', 'public');
const COOKIE = '__Host-session'; // requires Secure + Path=/ + no Domain
const MAX_BODY = 8192;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// The icons never change between releases, and every page asks for them, so let browsers keep them for a day.
const CACHEABLE = new Set(['.png', '.ico', '.svg']);

// The pages' scripts are written in TypeScript, but browsers need JavaScript: strip the types once, as the files are
// loaded. (It leaves every line where it was, so errors in the browser's console still point at the right place.)
function toJavaScript(source: string): string {
  // Node still calls this function experimental and says so on stderr; saying so at every start helps nobody.
  const emitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return stripTypeScriptTypes(source);
  } finally {
    process.emitWarning = emitWarning;
  }
}

function loadStatic(): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  for (const name of fs.readdirSync(PUBLIC_DIR)) {
    const ext = path.extname(name);
    const file = path.join(PUBLIC_DIR, name);
    if (ext === '.ts') {
      files.set(`/${name.slice(0, -3)}.js`, { type: TYPES['.js'], body: toJavaScript(fs.readFileSync(file, 'utf8')), cache: false });
    } else if (TYPES[ext]) {
      files.set(`/${name}`, { type: TYPES[ext], body: fs.readFileSync(file), cache: CACHEABLE.has(ext) });
    }
  }
  files.set('/', files.get('/index.html')!);
  files.set('/setup', files.get('/setup.html')!);
  files.set('/account', files.get('/account.html')!);
  return files;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req: http.IncomingMessage): Promise<Json> {
  const text = await readBody(req);
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

// Browsers submit real <form>s as application/x-www-form-urlencoded; the setup/account pages use real form
// submissions (not fetch) so the browser and the system's password manager recognise them and offer to save.
async function readForm(req: http.IncomingMessage): Promise<Record<string, string>> {
  return Object.fromEntries(new URLSearchParams(await readBody(req)));
}

const isLoopback = (addr: string | undefined): boolean => addr !== undefined && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr);

const ID = '([a-z0-9][a-z0-9_-]{0,63})';
const ROUTES = {
  appStart: new RegExp(`^/api/apps/${ID}/start$`),
  appQuit: new RegExp(`^/api/apps/${ID}/quit$`),
  appIcon: new RegExp(`^/api/apps/${ID}/icon$`),
  disksRefresh: /^\/api\/disks\/refresh$/,
  diskRefresh: /^\/api\/disks\/(disk\d{1,6})\/refresh$/,
  volumeMount: /^\/api\/disks\/volumes\/(disk\d{1,6}(?:s\d{1,6}){0,2})\/(mount|unmount)$/,
  procQuit: /^\/api\/processes\/(\d{1,10})\/quit$/,
  configApp: new RegExp(`^/api/config/apps/${ID}$`),
  configPolling: /^\/api\/config\/polling$/,
  configDisk: /^\/api\/config\/disk$/,
  updateCheck: /^\/api\/update\/check$/,
  updateInstall: /^\/api\/update\/install$/,
};

// `user` is null on a brand-new install. The server then runs in setup mode: the only thing it offers is the
// create-login form, protected by `setupToken` (known only to the app that launched us) and open to this Mac only.
function createServer({ store, user, tls, procs = new ProcessTable(), disks = new DiskTable(), setupToken: initialSetupToken = null, updates = null, stats = new SystemMonitor() }: {
  store: ConfigStore;
  user: User | null;
  tls: Tls;
  procs?: ProcessTable;
  disks?: DiskTable;
  setupToken?: string | null;
  updates?: UpdateManager | null; // null: this server doesn't look for new versions of itself
  stats?: SystemMonitor;
}): MonitorServer {
  const { server: settings } = store.config;
  const statics = loadStatic();
  const auth = new Authenticator(user);
  let setupToken: string | null = initialSetupToken;
  const sessions = new SessionStore(settings.sessionHours * 3600_000);
  const throttle = new LoginThrottle();
  const manager = new AppManager(store, procs, settings.dataDir);
  disks.ttlMs = () => store.polling.disksSeconds * 1000; // the disk refresh rate in the settings, which can change while running
  disks.keepSeenIn(path.join(settings.dataDir, 'disk-memory.json'));
  // HSTS would make a self-signed cert impossible to click through, so only send it with a real one.
  const hsts = !tls.selfSigned;
  const features: Features = { killScope: settings.killScope, canEdit: settings.allowConfigEdit, updates: updates !== null };

  const stamp = () => new Date().toISOString();

  function send(res: http.ServerResponse, status: number, body: unknown, extra: SendOptions = {}): void {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : (body as string | Buffer);
    res.writeHead(status, {
      'Content-Type': isJson ? 'application/json; charset=utf-8' : extra.type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // "same-origin", not "no-referrer": under no-referrer browsers send `Origin: null` on form submissions, which
      // can't be told apart from a hostile sandboxed page. Nothing is sent to other sites either way.
      'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; " +
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...(hsts ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
      ...extra.headers,
    });
    res.end(payload);
  }

  function cookieHeader(value: string, maxAge: number): string {
    return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
  }

  const isJsonRequest = (req: http.IncomingMessage) => String(req.headers['content-type'] || '').startsWith('application/json');
  // Is this request from one of our own pages? Browsers add Sec-Fetch-Site themselves and pages can't forge or
  // strip it, so it wins when present ("same-site" is rejected: another app on localhost:3000 is same-site but
  // not us). Otherwise fall back to Origin, where a literal "null" (sandboxed iframes) is never accepted.
  const sameOrigin = (req: http.IncomingMessage): boolean => {
    const site = req.headers['sec-fetch-site'];
    if (site) return site === 'same-origin';
    const { origin } = req.headers;
    return !origin || origin === `https://${req.headers.host}`;
  };

  // State-changing requests must be JSON, same-origin, and carry the per-session CSRF token.
  function csrfOk(req: http.IncomingMessage, session: Session | null): boolean {
    return isJsonRequest(req) && sameOrigin(req) && session !== null && req.headers['x-csrf-token'] === session.csrf;
  }

  function redirect(res: http.ServerResponse, location: string, headers: http.OutgoingHttpHeaders = {}): void {
    send(res, 303, '', { type: 'text/plain; charset=utf-8', headers: { Location: location, ...headers } });
  }

  const isFormRequest = (req: http.IncomingMessage) => String(req.headers['content-type'] || '').startsWith('application/x-www-form-urlencoded');

  // The first login. Reached by a real form POST from /setup.
  async function handleSetup(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (auth.user) return redirect(res, '/');
    if (req.method === 'GET' || req.method === 'HEAD') {
      const page = statics.get('/setup.html')!;
      return send(res, 200, page.body, { type: page.type });
    }
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { type: 'text/plain; charset=utf-8' });

    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!setupToken || !isLoopback(ip)) {
      return send(res, 403, 'Setup is only available on this Mac, from the Server Monitor app.', { type: 'text/plain; charset=utf-8' });
    }
    if (!isFormRequest(req) || !sameOrigin(req)) return send(res, 400, 'Bad request', { type: 'text/plain; charset=utf-8' });
    if (throttle.retryAfterMs(ip) > 0) return redirect(res, '/setup?e=locked');

    const form = await readForm(req);
    if (!safeEqual(String(form.token || ''), setupToken)) {
      throttle.fail(ip);
      console.warn(`${stamp()} setup attempted with a wrong token from ${ip}`);
      return redirect(res, '/setup?e=token');
    }
    // Back to the form on a mistake: the token is re-attached (as a fragment, which never reaches any server).
    const again = (code: string) => redirect(res, `/setup?e=${code}#t=${encodeURIComponent(setupToken!)}`);
    const username = String(form.username || '').trim();
    const password = String(form.password || '');
    const problem = validateNewLogin(username, password, String(form.confirm || ''));
    if (problem) return again(problem);

    const passwordHash = await hashPassword(password);
    if (auth.user) return redirect(res, '/'); // someone else finished setup while we were hashing
    saveUser(settings.dataDir, username, passwordHash);
    auth.setUser({ username, passwordHash });
    setupToken = null; // single use
    throttle.succeed(ip);
    const s = sessions.create(username);
    console.log(`${stamp()} login created for "${username}"; signed in from ${ip}`);
    return redirect(res, '/', { 'Set-Cookie': cookieHeader(s.token, settings.sessionHours * 3600) });
  }

  // Changing the password/username from the account page (a real form, so password managers offer to update).
  async function handleAccountPost(req: http.IncomingMessage, res: http.ServerResponse, session: Session | null, token: string): Promise<void> {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!session) return redirect(res, '/');
    if (!isFormRequest(req) || !sameOrigin(req)) return send(res, 400, 'Bad request', { type: 'text/plain; charset=utf-8' });
    const form = await readForm(req);
    if (!safeEqual(String(form.csrf || ''), session.csrf)) {
      return send(res, 403, 'Bad CSRF token', { type: 'text/plain; charset=utf-8' });
    }
    if (throttle.retryAfterMs(ip) > 0) return redirect(res, '/account?e=locked');
    if (!(await auth.check(auth.user!.username, String(form.current || '').slice(0, 1025)))) {
      throttle.fail(ip);
      console.warn(`${stamp()} wrong current password on account change from ${ip}`);
      return redirect(res, '/account?e=wrong');
    }
    throttle.succeed(ip);
    const username = String(form.username || '').trim();
    const password = String(form.password || '');
    const problem = validateNewLogin(username, password, String(form.confirm || ''));
    if (problem) return redirect(res, `/account?e=${problem}`);

    const passwordHash = await hashPassword(password);
    saveUser(settings.dataDir, username, passwordHash);
    auth.setUser({ username, passwordHash });
    sessions.destroyExcept(token); // every other device has to sign in again
    console.log(`${stamp()} login changed for "${username}" by ${session.username} from ${ip}`);
    return redirect(res, '/account?ok=1');
  }

  // The limits are looked up each time, not remembered with the disk list, so a change shows straight away.
  // The drives, with when the whole list was last read and how often it is read again (when asked, once that long has passed).
  // A tracked drive that is set to be stormy when unplugged stays in the list, as it was when it was last read.
  const diskList = (drives: DiskDrive[]) => ({
    disks: [...drives.map((d) => withLimits(d)), ...disks.remember(drives, store.keptWhenDisconnected()).map((d) => withLimits(d, true))].sort(byPosition),
    refreshedAt: disks.readAt,
    refreshEveryMs: disks.ttlMs(),
  });
  // The drive of this id, if it is unplugged but set to stay listed: as it was last read.
  const unplugged = async (id: string): Promise<DiskDriveStatus | null> => {
    const gone = disks.remember(await disks.drives(), store.keptWhenDisconnected()).find((d) => d.id === id);
    return gone ? withLimits(gone, true) : null;
  };
  const withLimits = (drive: DiskDrive, disconnected = false): DiskDriveStatus => describeDrive(drive, store.diskLimits(drive.key), store.isTracked(drive.key), store.diskNickname(drive.key), store.diskSymbol(drive.key), store.isStormyIfDisconnected(drive.key), disconnected);

  async function listProcesses(showAll: boolean): Promise<ProcessRow[]> {
    const [all, ports] = await Promise.all([procs.snapshot(), procs.listeningPorts()]);
    const uid = process.getuid!();
    const apps = store.apps;
    return all
      .filter((p) => showAll || p.uid === uid)
      .map((p) => {
        const reason = procs.protectionReason(p);
        return {
          pid: p.pid,
          ppid: p.ppid,
          name: p.name,
          user: p.user,
          mine: p.uid === uid,
          stat: p.stat,
          flags: p.flags,
          cpu: p.cpu,
          rssKb: p.rssKb,
          etime: p.etime,
          started: p.started,
          command: p.command,
          ports: ports.get(p.pid) || [],
          monitoredBy: apps
            .filter((a) => {
              const m = manager.matcherFor(a);
              return m && matchesProc(p, m);
            })
            .map((a) => a.id),
          killable: settings.killScope === 'any' && !reason,
          protectedReason: reason,
        };
      });
  }

  async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const ip = req.socket.remoteAddress ?? 'unknown';
    const token = parseCookies(req.headers.cookie)[COOKIE];
    const session = sessions.get(token);

    if (req.method === 'POST' && url.pathname === '/api/login') {
      // Login has no session yet, so it can't carry a CSRF token; the Origin/content-type checks and
      // SameSite=Strict cookie cover it, and logging in as the attacker is the only thing a forged request could do.
      if (!isJsonRequest(req)) return send(res, 415, { error: 'JSON required' });
      if (!sameOrigin(req)) return send(res, 403, { error: 'Bad origin' });
      if (!auth.user) return send(res, 503, { error: 'No login has been created yet' });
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
        console.warn(`${stamp()} failed login from ${ip}`);
        return send(res, 401, { error: 'Invalid username or password' });
      }
      throttle.succeed(ip);
      const s = sessions.create(auth.user.username);
      console.log(`${stamp()} login from ${ip}`);
      return send(res, 200, { username: auth.user.username, csrf: s.csrf, features }, {
        headers: { 'Set-Cookie': cookieHeader(s.token, settings.sessionHours * 3600) },
      });
    }

    if (!session) return send(res, 401, { error: 'Not logged in' });

    if (req.method === 'GET') {
      if (url.pathname === '/api/me') return send(res, 200, { username: session.username, csrf: session.csrf, features });
      if (url.pathname === '/api/apps') {
        // the poll rate rides along, so every open dashboard follows a change within one refresh
        return send(res, 200, { apps: await manager.status(), pollSeconds: store.polling.servicesInAppSeconds, update: updates?.status ?? null });
      }
      let icon: RegExpExecArray | null;
      if ((icon = ROUTES.appIcon.exec(url.pathname))) {
        const png = await manager.iconOf(icon[1]);
        if (!png) return send(res, 404, { error: 'No icon' });
        // Browsers may keep it for a while: it is the same picture for as long as the app is the same.
        return send(res, 200, png, { type: 'image/png', headers: { 'Cache-Control': 'private, max-age=600' } });
      }
      if (url.pathname === '/api/dashboard') {
        const [system, count, apps, tracked] = await Promise.all([
          stats.read(),
          procs.snapshot().then((all) => all.length, () => null), // the process list may be unreadable; the rest still shows
          manager.status(),
          trackedDisks(store, disks),
        ]);
        const body: Dashboard = {
          system: { ...system, processCount: count },
          status: summarizeStatus(apps, tracked.disks, tracked.error),
          pollSeconds: store.polling.servicesInAppSeconds,
          update: updates?.status ?? null,
        };
        return send(res, 200, body);
      }
      if (url.pathname === '/api/processes') {
        return send(res, 200, { processes: await listProcesses(url.searchParams.get('all') === '1') });
      }
      if (url.pathname === '/api/disks') return send(res, 200, diskList(await disks.drives()));
      if (url.pathname === '/api/config') return send(res, 200, { apps: store.rawApps(), polling: store.polling, canEdit: features.canEdit });
      return send(res, 404, { error: 'Not found' });
    }

    // Everything below changes state.
    if (!['POST', 'PUT', 'DELETE'].includes(req.method!)) return send(res, 405, { error: 'Method not allowed' });
    if (!csrfOk(req, session)) return send(res, 403, { error: 'Bad request origin or CSRF token' });

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      sessions.destroy(token);
      return send(res, 200, { ok: true }, { headers: { 'Set-Cookie': cookieHeader('', 0) } });
    }

    let m: RegExpExecArray | null;
    if (req.method === 'POST' && (m = ROUTES.appStart.exec(url.pathname))) {
      const result = await manager.start(m[1]);
      if (result.ok) console.log(`${stamp()} start "${m[1]}" requested by ${session.username} from ${ip}`);
      return send(res, result.code, result.ok ? { ok: true } : { error: result.error });
    }

    if (req.method === 'POST' && (m = ROUTES.appQuit.exec(url.pathname))) {
      if (settings.killScope === 'off') return send(res, 403, { error: 'Quitting processes is disabled (server.killScope)' });
      const { force } = await readJson(req);
      const result = await manager.quit(m[1], force === true);
      if (result.ok) {
        const list = result.signalled.map((s) => `${s.name}(${s.pid})`).join(' ');
        console.log(`${stamp()} ${force === true ? 'force quit' : 'quit'} app "${m[1]}": ${list} by ${session.username} from ${ip}`);
      }
      return send(res, result.code, result.ok ? { ok: true, signalled: result.signalled, skipped: result.skipped } : { error: result.error });
    }

    if (req.method === 'POST' && ROUTES.updateCheck.test(url.pathname)) {
      if (!updates) return send(res, 404, { error: 'This server doesn\'t look for updates.' });
      const status = await updates.check();
      console.log(`${stamp()} update check by ${session.username} from ${ip}: ${status.available ? `${status.available.version} is available` : status.error ?? 'up to date'}`);
      return send(res, 200, { update: status });
    }

    if (req.method === 'POST' && ROUTES.updateInstall.test(url.pathname)) {
      if (!updates) return send(res, 404, { error: 'This server doesn\'t look for updates.' });
      const { version } = await readJson(req);
      const result = updates.install(version);
      if (!result.ok) return send(res, result.code, { error: result.error });
      console.log(`${stamp()} installing ${updates.status.installing?.version} requested by ${session.username} from ${ip}`);
      return send(res, 202, { update: updates.status });
    }

    if (req.method === 'POST' && ROUTES.disksRefresh.test(url.pathname)) {
      return send(res, 200, diskList(await disks.reload()));
    }

    if (req.method === 'POST' && (m = ROUTES.diskRefresh.exec(url.pathname))) {
      const disk = await disks.refresh(m[1]);
      if (disk) return send(res, 200, { disk: withLimits(disk) });
      const gone = await unplugged(m[1]); // a drive that was set to be kept stays, as it was last read
      return gone ? send(res, 200, { disk: gone }) : send(res, 404, { error: 'That disk is no longer connected' });
    }

    if (req.method === 'POST' && (m = ROUTES.volumeMount.exec(url.pathname))) {
      const mount = m[2] === 'mount';
      const { volume, drive } = await disks.setMounted(m[1], mount);
      console.log(`${stamp()} ${mount ? 'mounted' : 'unmounted'} volume "${volume.name}" (${volume.id}) by ${session.username} from ${ip}`);
      return send(res, 200, { disk: drive ? withLimits(drive) : await unplugged(/^disk\d+/.exec(volume.id)![0]) });
    }

    if (req.method === 'POST' && (m = ROUTES.procQuit.exec(url.pathname))) {
      if (settings.killScope !== 'any') {
        return send(res, 403, { error: 'Quitting arbitrary processes is disabled (server.killScope is not "any")' });
      }
      const { force, started } = await readJson(req);
      if (typeof started !== 'string') return send(res, 400, { error: '"started" is required' });
      const result = await procs.signal(Number(m[1]), { force: force === true, started });
      manager.invalidate();
      if (!result.ok) return send(res, 409, { error: result.error });
      console.log(`${stamp()} ${result.signal} ${result.name}(${result.pid}) by ${session.username} from ${ip}`);
      return send(res, 200, result);
    }

    if (req.method === 'PUT' && ROUTES.configPolling.test(url.pathname)) {
      if (!features.canEdit) return send(res, 403, { error: 'Editing from the web UI is disabled (server.allowConfigEdit)' });
      const body = await readJson(req);
      try {
        const polling = store.setPolling(body.polling);
        console.log(`${stamp()} refresh rates set to services in app ${polling.servicesInAppSeconds}s, services idle ${polling.servicesIdleSeconds}s, disks ${polling.disksSeconds}s by ${session.username} from ${ip}`);
        return send(res, 200, { polling });
      } catch (err) {
        return send(res, 400, { error: (err as Error).message.replace(/^config: /, '') });
      }
    }

    if (req.method === 'PUT' && ROUTES.configDisk.test(url.pathname)) {
      if (!features.canEdit) return send(res, 403, { error: 'Editing from the web UI is disabled (server.allowConfigEdit)' });
      const body = await readJson(req);
      try {
        const size = ((await disks.drives()).find((d) => d.key === body.key) ?? disks.seen.get(body.key))?.sizeBytes ?? null;
        const saved = store.setDisk(body.key, { limits: body.limits ?? null, tracked: body.tracked, stormyIfDisconnected: body.stormyIfDisconnected, nickname: body.nickname, symbol: body.symbol }, size);
        const what = `${saved.limits ? `limits ${JSON.stringify(saved.limits)}` : 'default limits'}, ${saved.tracked ? 'tracked in the menu bar' : 'not tracked'}, ${saved.stormyIfDisconnected ? 'stormy when disconnected' : 'not stormy when disconnected'}, ${saved.nickname ? `nickname "${saved.nickname}"` : 'default nickname'}, ${saved.symbol ? `symbol ${saved.symbol}` : 'automatic symbol'}`;
        console.log(`${stamp()} disk "${body.key}" set to ${what} by ${session.username} from ${ip}`);
        return send(res, 200, saved);
      } catch (err) {
        return send(res, 400, { error: (err as Error).message.replace(/^config: /, '') });
      }
    }

    if ((m = ROUTES.configApp.exec(url.pathname)) && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!features.canEdit) return send(res, 403, { error: 'Editing from the web UI is disabled (server.allowConfigEdit)' });
      const body = await readJson(req);
      try {
        if (req.method === 'PUT') {
          const app = store.upsert(m[1], body.app);
          console.log(`${stamp()} saved service "${m[1]}" (start: ${app.start ? JSON.stringify(app.start) : 'none'}) by ${session.username} from ${ip}`);
          manager.invalidate();
          return send(res, 200, { app });
        }
        if (!store.remove(m[1])) return send(res, 404, { error: 'Unknown service' });
        console.log(`${stamp()} deleted service "${m[1]}" by ${session.username} from ${ip}`);
        manager.invalidate();
        return send(res, 200, { ok: true });
      } catch (err) {
        return send(res, 400, { error: (err as Error).message.replace(/^config: /, '') });
      }
    }
    return send(res, 404, { error: 'Not found' });
  }

  const server = https.createServer(
    { cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' },
    async (req, res) => {
      try {
        const url = new URL(req.url!, 'https://placeholder');
        if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
        if (url.pathname === '/setup') return await handleSetup(req, res);
        if (!auth.user && (url.pathname === '/' || url.pathname === '/index.html')) return redirect(res, '/setup');
        if (url.pathname === '/account' && req.method === 'POST') {
          const token = parseCookies(req.headers.cookie)[COOKIE];
          return await handleAccountPost(req, res, sessions.get(token), token);
        }
        const file = req.method === 'GET' || req.method === 'HEAD' ? statics.get(url.pathname) : null;
        if (!file) return send(res, 404, 'Not found', { type: 'text/plain; charset=utf-8' });
        return send(res, 200, file.body, { type: file.type, headers: file.cache ? { 'Cache-Control': 'public, max-age=86400' } : {} });
      } catch (err) {
        const e = err as Error & { status?: number; expose?: boolean };
        const status = e.status || 500;
        if (status === 500 && !e.expose) console.error(err);
        if (!res.headersSent) send(res, status, { error: status === 500 && !e.expose ? 'Internal error' : e.message });
      }
    },
  );
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.on('close', () => clearInterval(sessions.sweeper));
  return Object.assign(server, { manager, disks, needsSetup: () => !auth.user });
}

export { createServer, isLoopback };
