import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../src/config.ts';
import { hashPassword, loadUser } from '../src/auth.ts';
import { loadTlsCredentials } from '../src/cert.ts';
import { createServer, isLoopback } from '../src/server.ts';

const TOKEN = 'setup-token-abc123';
const PASSWORD = 'a-long-test-password';
const NEW_PASSWORD = 'another-long-password!';

interface Response {
  status: number;
  headers: Record<string, any>;
  text: string;
  json: any;
}

function request(
  port: number,
  method: string,
  urlPath: string,
  { form, json, headers = {} }: { form?: Record<string, string | undefined>; json?: object; headers?: Record<string, string> } = {},
) {
  return new Promise<Response>((resolve, reject) => {
    let payload: string | undefined;
    const h: Record<string, string | number> = { ...headers };
    if (form) { payload = new URLSearchParams(form as Record<string, string>).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
    if (json) { payload = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
    if (payload !== undefined) h['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request({ host: '127.0.0.1', port, method, path: urlPath, rejectUnauthorized: false, headers: h }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode!, headers: res.headers, text, json: body });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function boot(t: TestContext, { withUser = false, setupToken = null }: { withUser?: boolean; setupToken?: string | null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-acct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ server: { dataDir: 'data' }, apps: [] }));
  const store = new ConfigStore(file);
  const dataDir = store.config.server.dataDir;
  const user = withUser ? { username: 'mia', passwordHash: await hashPassword(PASSWORD) } : null;
  const srv = createServer({ store, user, setupToken, tls: loadTlsCredentials(store.config.server.tls, dataDir) });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { srv, port: (srv.address() as import('node:net').AddressInfo).port, dataDir };
}

const cookieOf = (res: Response) => res.headers['set-cookie'][0].split(';')[0];

async function signIn(port: number, password = PASSWORD) {
  const res = await request(port, 'POST', '/api/login', { json: { username: 'mia', password } });
  assert.equal(res.status, 200);
  return { cookie: cookieOf(res), csrf: res.json.csrf };
}

test('setup mode: only the setup page is reachable until a login exists', async (t) => {
  const { srv, port } = await boot(t, { setupToken: TOKEN });
  assert.equal(srv.needsSetup(), true);

  const root = await request(port, 'GET', '/');
  assert.equal(root.status, 303);
  assert.equal(root.headers.location, '/setup');

  const page = await request(port, 'GET', '/setup');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);

  assert.equal((await request(port, 'GET', '/api/apps')).status, 401);
  const login = await request(port, 'POST', '/api/login', { json: { username: 'mia', password: PASSWORD } });
  assert.equal(login.status, 503);
});

test('the pages are forms a browser and password manager recognise', () => {
  const html = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'setup.html'), 'utf8');
  assert.match(html, /<form[^>]*method="post"[^>]*action="\/setup"/);
  assert.match(html, /name="username"[^>]*autocomplete="username"/s);
  assert.equal((html.match(/autocomplete="new-password"/g) || []).length, 2); // password + repeat
  assert.match(html, /type="password"[^>]*autocomplete="new-password"/s);

  const account = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'account.html'), 'utf8');
  assert.match(account, /<form[^>]*method="post"[^>]*action="\/account"/);
  assert.match(account, /autocomplete="current-password"/);
  assert.equal((account.match(/autocomplete="new-password"/g) || []).length, 2);
  assert.match(account, /autocomplete="username"/);
});

test('setup: wrong token is refused, repeatedly wrong locks out', async (t) => {
  const { srv, port, dataDir } = await boot(t, { setupToken: TOKEN });
  const form = { token: 'nope', username: 'mia', password: PASSWORD + 'x', confirm: PASSWORD + 'x' };
  for (let i = 0; i < 4; i++) {
    const res = await request(port, 'POST', '/setup', { form });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/setup?e=token');
  }
  assert.equal(srv.needsSetup(), true);
  assert.equal(loadUser(dataDir), null);

  await request(port, 'POST', '/setup', { form }); // 5th failure locks this address out
  const locked = await request(port, 'POST', '/setup', { form: { ...form, token: TOKEN } });
  assert.equal(locked.headers.location, '/setup?e=locked'); // even the right token is refused while locked
  assert.equal(srv.needsSetup(), true);
});

test('setup is impossible without a token (plain npm start never offers it)', async (t) => {
  const { port } = await boot(t, { setupToken: null });
  const res = await request(port, 'POST', '/setup', { form: { token: '', username: 'mia', password: PASSWORD, confirm: PASSWORD } });
  assert.equal(res.status, 403);
});

test('setup: loopback check', () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.20'), false);
  assert.equal(isLoopback('::ffff:192.168.1.20'), false);
  assert.equal(isLoopback(undefined), false);
});

test('setup: validation errors go back to the form with the token kept in the fragment', async (t) => {
  const { srv, port } = await boot(t, { setupToken: TOKEN });
  const cases: [Record<string, string>, string][] = [
    [{ username: '  ', password: PASSWORD, confirm: PASSWORD }, 'username'],
    [{ username: 'mia', password: 'short', confirm: 'short' }, 'short'],
    [{ username: 'mia', password: PASSWORD, confirm: PASSWORD + 'x' }, 'mismatch'],
  ];
  for (const [fields, code] of cases) {
    const res = await request(port, 'POST', '/setup', { form: { token: TOKEN, ...fields } });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, `/setup?e=${code}#t=${TOKEN}`, code);
  }
  assert.equal(srv.needsSetup(), true);
});

test('setup: creating the login signs you in, is single use, and persists', async (t) => {
  const { srv, port, dataDir } = await boot(t, { setupToken: TOKEN });
  const res = await request(port, 'POST', '/setup', { form: { token: TOKEN, username: ' mia ', password: PASSWORD, confirm: PASSWORD } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, '/');
  assert.match(res.headers['set-cookie'][0], /^__Host-session=.+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.equal(srv.needsSetup(), false);

  const saved = loadUser(dataDir);
  assert.equal(saved!.username, 'mia'); // trimmed
  assert.match(saved!.passwordHash, /^scrypt\$/);
  assert.equal(fs.statSync(path.join(dataDir, 'users.json')).mode & 0o777, 0o600);

  // already signed in via the cookie it set
  assert.equal((await request(port, 'GET', '/api/apps', { headers: { Cookie: cookieOf(res) } })).status, 200);
  // the form is gone and the token can't be replayed to change the password
  const page = await request(port, 'GET', '/setup');
  assert.equal(page.status, 303);
  assert.equal(page.headers.location, '/');
  const replay = await request(port, 'POST', '/setup', { form: { token: TOKEN, username: 'evil', password: NEW_PASSWORD, confirm: NEW_PASSWORD } });
  assert.equal(replay.headers.location, '/');
  assert.equal(loadUser(dataDir)!.username, 'mia');
  // and the normal login works with what was just created
  await signIn(port);
});

test('setup: requires a real form post (JSON and cross-origin are rejected)', async (t) => {
  const { port } = await boot(t, { setupToken: TOKEN });
  const asJson = await request(port, 'POST', '/setup', { json: { token: TOKEN, username: 'mia', password: PASSWORD, confirm: PASSWORD } });
  assert.equal(asJson.status, 400);
  const crossOrigin = await request(port, 'POST', '/setup', {
    form: { token: TOKEN, username: 'mia', password: PASSWORD, confirm: PASSWORD }, headers: { Origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 400);
});

test('account: change password and username, signing out other devices', async (t) => {
  const { port, dataDir } = await boot(t, { withUser: true });
  const a = await signIn(port);
  const b = await signIn(port); // a second device

  const base = { csrf: a.csrf, username: 'mia2', current: PASSWORD, password: NEW_PASSWORD, confirm: NEW_PASSWORD };
  const post = (form: Record<string, string | undefined>, cookie = a.cookie) => request(port, 'POST', '/account', { form, headers: { Cookie: cookie } });

  // refused: no session, missing/wrong CSRF, wrong current password
  assert.equal((await request(port, 'POST', '/account', { form: base })).headers.location, '/');
  assert.equal((await post({ ...base, csrf: undefined })).status, 403);
  assert.equal((await post({ ...base, csrf: 'wrong' })).status, 403);
  assert.equal((await post({ ...base, current: 'not-the-password' })).headers.location, '/account?e=wrong');
  // refused: validation
  assert.equal((await post({ ...base, password: 'short', confirm: 'short' })).headers.location, '/account?e=short');
  assert.equal((await post({ ...base, confirm: 'different-password!' })).headers.location, '/account?e=mismatch');
  assert.equal((await post({ ...base, username: ' ' })).headers.location, '/account?e=username');
  assert.equal(loadUser(dataDir), null); // none of the refused attempts touched the stored login (it only exists in memory here)
  assert.equal((await request(port, 'POST', '/api/login', { json: { username: 'mia', password: PASSWORD } })).status, 200);

  const ok = await post(base);
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/account?ok=1');
  assert.equal(loadUser(dataDir)!.username, 'mia2');

  // this session survives, the other device is signed out
  assert.equal((await request(port, 'GET', '/api/apps', { headers: { Cookie: a.cookie } })).status, 200);
  assert.equal((await request(port, 'GET', '/api/apps', { headers: { Cookie: b.cookie } })).status, 401);
  // old credentials stop working, new ones work
  assert.equal((await request(port, 'POST', '/api/login', { json: { username: 'mia', password: PASSWORD } })).status, 401);
  assert.equal((await request(port, 'POST', '/api/login', { json: { username: 'mia2', password: PASSWORD } })).status, 401);
  assert.equal((await request(port, 'POST', '/api/login', { json: { username: 'mia2', password: NEW_PASSWORD } })).status, 200);
});

test('account: wrong current passwords share the lockout', async (t) => {
  const { port } = await boot(t, { withUser: true });
  const s = await signIn(port);
  const form = { csrf: s.csrf, username: 'mia', current: 'bad', password: NEW_PASSWORD, confirm: NEW_PASSWORD };
  for (let i = 0; i < 5; i++) {
    const res = await request(port, 'POST', '/account', { form, headers: { Cookie: s.cookie } });
    assert.equal(res.headers.location, '/account?e=wrong');
  }
  const locked = await request(port, 'POST', '/account', { form: { ...form, current: PASSWORD }, headers: { Cookie: s.cookie } });
  assert.equal(locked.headers.location, '/account?e=locked');
});

test('the pages are served, and the account page needs no special route handling when signed out', async (t) => {
  const { port } = await boot(t, { withUser: true });
  for (const p of ['/account', '/account.js', '/setup.js', '/']) assert.equal((await request(port, 'GET', p)).status, 200, p);
  assert.equal((await request(port, 'GET', '/setup')).headers.location, '/'); // a login exists: no setup form
});

// What browsers really send on a form submission. Under `Referrer-Policy: no-referrer` that includes `Origin: null`,
// which made the real setup page answer "Bad Request" while curl-based tests (no Origin header at all) passed.
test('browsers can submit the setup form: real browser headers are accepted, hostile ones are not', async (t) => {
  const form = { token: TOKEN, username: 'mia', password: PASSWORD, confirm: PASSWORD };
  const attempt = async (headers: Record<string, string>) => {
    const { port, srv } = await boot(t, { setupToken: TOKEN });
    const res = await request(port, 'POST', '/setup', { form, headers });
    return { res, created: !srv.needsSetup() };
  };

  const page = await boot(t, { setupToken: TOKEN });
  assert.equal((await request(page.port, 'GET', '/setup')).headers['referrer-policy'], 'same-origin');

  // what a browser sends now (the policy is same-origin, so Origin is the real one)
  const real = await attempt({ Origin: 'https://127.0.0.1', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate' });
  assert.equal(real.res.status, 303);
  assert.equal(real.created, true);

  // even if a policy change ever brings back `Origin: null`, Sec-Fetch-Site vouches for it
  const nullButSameOrigin = await attempt({ Origin: 'null', 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(nullButSameOrigin.res.status, 303);
  assert.equal(nullButSameOrigin.created, true);

  // hostile: a sandboxed iframe on another site (Origin: null, cross-site)
  const sandboxed = await attempt({ Origin: 'null', 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(sandboxed.res.status, 400);
  assert.equal(sandboxed.created, false);
  // hostile: another web app on this Mac (localhost:3000 is "same-site" but not our origin)
  const sameSite = await attempt({ Origin: 'https://localhost:3000', 'Sec-Fetch-Site': 'same-site' });
  assert.equal(sameSite.res.status, 400);
  assert.equal(sameSite.created, false);
  // older browser with no Sec-Fetch-Site: a bare "null" Origin is refused rather than guessed at
  const bareNull = await attempt({ Origin: 'null' });
  assert.equal(bareNull.res.status, 400);
  assert.equal(bareNull.created, false);
});

test('browsers can submit the account form with the same headers', async (t) => {
  const { port } = await boot(t, { withUser: true });
  const s = await signIn(port);
  const form = { csrf: s.csrf, username: 'mia', current: PASSWORD, password: NEW_PASSWORD, confirm: NEW_PASSWORD };
  const browser = { Cookie: s.cookie, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', Origin: 'null' };

  const hostile = await request(port, 'POST', '/account', { form, headers: { ...browser, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(hostile.status, 400);
  const ok = await request(port, 'POST', '/account', { form, headers: browser });
  assert.equal(ok.headers.location, '/account?ok=1');
});
