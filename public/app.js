'use strict';

const POLL_MS = 5000;
const $ = (id) => document.getElementById(id);
let csrf = null;
let timer = null;

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') showLogin();
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

function showLogin() {
  clearTimeout(timer);
  csrf = null;
  $('dashboard').hidden = true;
  $('login').hidden = false;
  $('login-form').password.value = '';
}

function showDashboard() {
  $('login').hidden = true;
  $('dashboard').hidden = false;
  refresh();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function render(apps) {
  const list = $('apps');
  list.replaceChildren(
    ...apps.map((app) => {
      const li = el('li', `card app ${app.status}`);
      const info = el('div', 'info');
      info.append(el('div', 'name', app.name));
      if (app.description) info.append(el('div', 'sub', app.description));
      info.append(el('div', 'sub', app.detail));
      if (app.lastStart && app.lastStart.failed) info.append(el('div', 'sub failed', app.lastStart.message));

      const right = el('div');
      right.append(el('div', 'state', app.status));
      if (app.status === 'offline' && app.canStart) {
        const btn = el('button', 'primary', 'Start');
        btn.type = 'button';
        btn.addEventListener('click', () => startApp(app, btn));
        right.append(btn);
      }
      li.append(el('span', 'dot'), info, right);
      return li;
    }),
  );
  $('updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

function banner(message) {
  $('banner').textContent = message || '';
  $('banner').hidden = !message;
}

async function refresh() {
  clearTimeout(timer);
  try {
    render((await api('/api/apps')).apps);
    banner('');
  } catch (err) {
    if (err.status !== 401) banner(`Cannot reach the server: ${err.message}`);
  }
  if (!$('dashboard').hidden) timer = setTimeout(refresh, POLL_MS);
}

async function startApp(app, btn) {
  btn.disabled = true;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/start`, { method: 'POST', body: {} });
    banner('');
  } catch (err) {
    banner(`Could not start ${app.name}: ${err.message}`);
  }
  refresh();
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  $('login-error').textContent = '';
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: { username: form.username.value, password: form.password.value },
    });
    csrf = data.csrf;
    showDashboard();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } finally {
    showLogin();
  }
});

(async () => {
  try {
    csrf = (await api('/api/me')).csrf;
    showDashboard();
  } catch {
    showLogin();
  }
})();
